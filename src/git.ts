/**
 * Every git command this package runs goes through the official sandbox under the
 * coordinator session's policy, exactly like the official worktree service
 * (dsh-experimental-worktree src/process.ts runCommand): resolve the executable,
 * confine the argv, spawn through ctx.subprocess with inherited GIT_* selectors
 * removed, and always pass -c core.hooksPath=/dev/null -c core.fsmonitor=false so a
 * thread that tampers with .git cannot get its hooks run outside the sandbox.
 */
import { log } from './log.js'
import type { HostContext, SandboxExecutionPolicy } from './types.js'

const GIT_ENV: Record<string, undefined> = Object.fromEntries([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
].map(key => [key, undefined]))

/**
 * 起系统自带的 PowerShell（5.1）时拿掉 PSModulePath。
 * DSH 是从 PowerShell 7 里启动的，这一项就跟着传下来，7 的模块排在前面：5.1 拿到 7 的 Expand-Archive，写回的包一个都解不开（报“找不到 ExtractToDirectory 的重载”）。
 * 要整个拿掉，5.1 会自己照系统里的设置重新排；不能给空的：给了空的，算文件指纹（Get-FileHash）那一步会坏。
 */
const PS_ENV = { PSModulePath: undefined }
const isPowerShell = (program: string): boolean => /(?:^|[\\/])powershell(?:\.exe)?$/i.test(program)
/** 不经过 runConfined、自己起 powershell.exe 的，环境用这一份。 */
export const psEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'))

export interface RunOptions {
  signal?: AbortSignal
  allowedExitCodes?: readonly number[]
  env?: Record<string, string | undefined>
  timeoutMs?: number
  maxOutputBytes?: number
  /** 退出码不对、超时都不抛，把已有的输出照样交回来（超时的 timedOut 是 true，被停掉的没有退出码，记成 -1）。调用的人自己喊停的仍然抛 */
  lenient?: boolean
  /** 真要起进程的那一下才叫（程序找到了、沙箱也套好了），等它做完才起；它抛错就不起。要在“起了”之前先记一笔的用它（新副本的准备命令） */
  starting?: () => Promise<void>
}

export interface RunResult { stdout: string; stderr: string; exitCode: number; timedOut?: boolean }

export class GitCommandError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly stderr: string) {
    super(message)
    this.name = 'GitCommandError'
  }
}

/** Run one argv (no shell) confined under `policy`, collecting stdout/stderr. */
export async function runConfined(
  ctx: HostContext,
  policy: SandboxExecutionPolicy,
  cwd: string,
  argv: readonly [string, ...string[]],
  options: RunOptions = {},
): Promise<RunResult> {
  const started = Date.now()
  try {
    const result = await runOnce(ctx, policy, cwd, argv, options)
    if (Date.now() - started > 10_000) log.info('命令', `跑了 ${Math.round((Date.now() - started) / 1000)} 秒：${argv.slice(0, 8).join(' ')}`, { cwd, exitCode: result.exitCode })
    return result
  } catch (error) {
    if (!options.signal?.aborted) log.error('命令', `没跑成：${argv.slice(0, 8).join(' ')}`, error, { argv, cwd, 沙箱: policy.mode, 毫秒: Date.now() - started })
    throw error
  }
}

async function runOnce(
  ctx: HostContext,
  policy: SandboxExecutionPolicy,
  cwd: string,
  argv: readonly [string, ...string[]],
  options: RunOptions = {},
): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? 300_000
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024 * 1024
  const allowed = options.allowedExitCodes ?? [0]
  const timer = AbortSignal.timeout(timeoutMs)
  const control = options.signal ? AbortSignal.any([options.signal, timer]) : timer
  control.throwIfAborted()
  const program = await ctx.subprocess.resolveExecutable(argv[0], undefined, control)
  const command = [program, ...argv.slice(1)]
  const wrapped = policy.mode === 'danger-full-access'
    ? command
    : (await ctx.sandbox.confine(command, policy, control)).argv
  control.throwIfAborted()
  if (options.starting) { await options.starting(); control.throwIfAborted() }
  const child = ctx.subprocess.spawn({
    argv: wrapped,
    cwd,
    signal: control,
    graceMs: 3_000,
    env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1', ...isPowerShell(argv[0]) ? PS_ENV : {}, ...options.env },
    stdio: { stdin: 'ignore', stdout: { maxBytes: maxOutputBytes }, stderr: { maxBytes: 1024 * 1024 } },
  })
  try {
    const outcome = await child.done
    if (!options.lenient || options.signal?.aborted) control.throwIfAborted()
    const out = child.collected.stdout!.readFrom(0)
    const err = child.collected.stderr!.readFrom(0).text
    if (options.lenient) return { stdout: out.text, stderr: err, exitCode: outcome.exitCode ?? -1, ...timer.aborted ? { timedOut: true } : {} }
    if (outcome.exitCode === null || !allowed.includes(outcome.exitCode)) {
      throw new GitCommandError(
        `命令失败（${outcome.signal ?? outcome.exitCode}）：${argv.slice(0, 6).join(' ')} …\n${err.trim()}`,
        outcome.exitCode, err,
      )
    }
    if (out.lossy) throw new Error(`命令输出超过 ${maxOutputBytes} 字节：${argv.slice(0, 6).join(' ')}`)
    return { stdout: out.text, stderr: err, exitCode: outcome.exitCode }
  } finally {
    child.terminate()
    await child.waitForExit()
  }
}

/** git with the hook/fsmonitor overrides the official worktree service always uses. */
export function runGit(
  ctx: HostContext,
  policy: SandboxExecutionPolicy,
  cwd: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return runConfined(ctx, policy, cwd, ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], options)
}

/** 写进 PowerShell 单引号里的一段字。PowerShell 把中文的 ‘ ’ 也当单引号，都要写成两个。 */
export const psQuote = (text: string) => `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
