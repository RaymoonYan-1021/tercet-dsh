/**
 * 新建项目：工作仓库在后面备。
 * 点了“创建”，项目先登记、中控的对话先开好，人马上能进去（service.createProjectAt）；建 git 仓库、把项目文件复制进去在这里接着做。
 * 登记里有 setup 就是还没备好，备好了才拿掉。没备好之前：
 *  - 中控的第一步在这里等（wait），所以它说话时项目一定是全的；备不成的照样让它开口，由它把原因告诉用户（service.coordinatorSetupContext）；
 *    等的时候他的话放在哪、被打断了怎么办，见 heard.ts；
 *  - 要用主线的（开分支、同步、核对基线）都先过 built：在项目锁里，没备好就当场备好，备不成就照实报错；
 *  - DSH 关掉再打开，过几秒自己接着备（index.ts），先打开那个项目的当场就备。备到一半的不接着用，清空重来：里面除了抄来的东西什么都没有。
 *    是不是真的只备到一半，当场从盘上看（evidence.ts），登记里写着“没备好”不算数：登记退回到刚建项目那一会儿，仓库里可能已经有分支做的东西。有就一样都不清，算没备成。
 */
import { appendFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Unclear, workIn } from './evidence.js'
import { GitCommandError, runConfined } from './git.js'
import { log } from './log.js'
import { UserFacingError, workRoot, type ThreadsService } from './service.js'
import type { SandboxExecutionPolicy, ThreadProject } from './types.js'
import { isInside, NO_GIT, parseGitVersion, versionAtLeast } from './util.js'

const MODULE = '建项目'
/** 登记里写着没备好，仓库里却已经有东西了：不清，这样告诉他。 */
export const IN_USE = '这个项目的工作仓库里已经有分支做的东西，没有清空重建，什么都没删。多半是 DSH 里存的项目记录退回了以前的样子。要接着在这个文件夹上干活：移除这个项目（不要勾“同时把工作仓库放进回收站”），再用同一个文件夹新建一次；原来的工作仓库留在磁盘上，里面的东西都在'
/** 仓库里的记录读不出来（备到一半断电了），分不清有没有做过的东西：也不清，可不能说成“已经有东西”。 */
export const UNCLEAR = '这个项目的工作仓库里，记录读不出来了（多半是上次备到一半断电），分不清里面有没有做过的东西，所以没有清空重建。移除这个项目（不要勾“同时把工作仓库放进回收站”），再用同一个文件夹新建一次就好；原来的工作仓库留在磁盘上'

/** 都做完再说：有一个没成也等别的走完（不然接着删文件夹会和还在跑的撞上），然后把第一个错报出去。 */
async function together<T extends readonly unknown[]>(jobs: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const done = await Promise.allSettled(jobs)
  for (const r of done) if (r.status === 'rejected') throw r.reason
  return done.map(r => (r as PromiseFulfilledResult<unknown>).value) as unknown as T
}

/** git 够不够新，一次运行里看过一次就行。 */
let gitChecked = false
async function checkGit(service: ThreadsService, policy: SandboxExecutionPolicy, cwd: string, signal?: AbortSignal): Promise<void> {
  if (gitChecked) return
  const text = (await runConfined(service.ctx, policy, cwd, ['git', '--version'], { signal })).stdout, version = parseGitVersion(text)
  if (!version || !versionAtLeast(version, [2, 43, 0])) throw new UserFacingError(`git 版本太低（${text.trim()}），需要不低于 2.43`)
  gitChecked = true
}

/** 没备成的原因，说给用户听的：能认出来的几种写清楚该怎么办，别的只说一句，原文在日志里。 */
export function whyNotReady(error: unknown): string {
  if (error instanceof UserFacingError) return error.message
  if (error instanceof Unclear) return UNCLEAR
  const e = error as { name?: string; code?: unknown; message?: unknown } | undefined, text = `${e?.name ?? ''} ${String(e?.code ?? '')} ${String(e?.message ?? error)}`
  if (/ExecutableNotFound|spawn git ENOENT|was not found on PATH/i.test(text)) return NO_GIT
  if (/ENOSPC|no space left|not enough space/i.test(text)) return '磁盘满了，项目文件复制不下。腾出些地方再试'
  if (error instanceof GitCommandError) {
    const file = /unable to index file '([^'\n]+)'/.exec(text)?.[1] ?? /open\("([^"\n]+)"\)/.exec(text)?.[1]
    // git 连自己的 .git 都写不了：是放工作仓库的地方写不进去，不是项目里的文件读不了
    if (!file && /[\\/\s'"]\.git(?:[\\/][^\n:]*)?['"]?: permission denied/i.test(text)) return '放工作仓库的文件夹写不进去，和你项目里的文件无关。完全退出 DeepSeek Harness（右下角托盘图标右键退出）再打开，回来点“再试一次”；还是不行，看看是不是被杀毒软件拦着'
    if (/permission denied|unable to index file|being used by another process/i.test(text)) return `项目文件夹里${file ? `的“${file}”` : '有文件'}读不了：可能正被别的程序占着，或者没有权限。关掉占着它的程序再试`
    return '用 git 复制项目文件时出错了，详细原因在日志里'
  }
  if (/\b(EBUSY|EPERM|EACCES|ENOTEMPTY)\b/.test(text)) return '工作仓库里有文件正被别的程序占着，清不掉。关掉占着它的程序（编辑器、同步盘、杀毒软件）再试'
  return '出了意料之外的错，详细原因在日志里'
}

/**
 * 在一个空的工作仓库里建好 git 仓库，把项目文件夹现在的样子提交成第一版主线。返回建好时的 git 设置（以后每次同步拿它核对有没有人动过）、主线和文件数。
 * 不收拾失败留下的：叫它的人知道该删哪个文件夹。
 */
export async function makeRepo(service: ThreadsService, project: ThreadProject, policy: SandboxExecutionPolicy, signal?: AbortSignal): Promise<{ gitConfigBaseline: string; head: string; files: number }> {
  const repo = project.workRepo, git = join(repo, '.git')
  // 分支名一定存成一个个小文件：有哪些分支，evidence.ts 不跑 git 也看得到
  await together([checkGit(service, policy, repo, signal), service.git(policy, repo, ['init', '-b', 'main'], { signal, env: { GIT_DEFAULT_REF_FORMAT: 'files' } })])
  // 四项设置直接写进刚建的配置文件，和 git config 写的一样（四条命令换成一次写文件）；写得对不对，由下面读回来的那一份说了算
  appendFileSync(join(git, 'config'), '[core]\n\tautocrlf = false\n\tlongpaths = true\n[user]\n\tname = tercet-dsh\n\temail = tercet-dsh@localhost\n')
  mkdirSync(join(git, 'info'), { recursive: true })
  writeFileSync(join(git, 'info', 'attributes'), '* -text -filter -export-ignore -export-subst\n')
  mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true })
  writeFileSync(join(repo, '.agents', 'worktrees', '.gitignore'), '*\n')
  // 读设置和第一次提交互不相干：提交不改设置
  const [config, first] = await together<[{ stdout: string }, { head: string; files: number }]>([
    service.git(policy, repo, ['config', '--local', '--list'], { signal }),
    service.firstCommit(project, policy, signal),
  ])
  return { gitConfigBaseline: config.stdout, ...first }
}

export class Ready {
  private jobs = new Map<string, { abort: AbortController; done: Promise<void> }>()
  /** 正在移除的项目：不许再备，等着的也不放行 */
  private going = new Set<string>()

  constructor(private readonly service: ThreadsService) {}

  /** 在后面备（正备着的不重来）。不等它；出错只记在登记和日志里。 */
  begin(projectId: string): void {
    if (this.jobs.has(projectId) || this.going.has(projectId) || !this.service.projects.get(projectId)?.setup) return
    const abort = new AbortController()
    const done = this.run(projectId, abort.signal).catch((error) => {
      if (!abort.signal.aborted) return this.failed(projectId, error)
    }).catch(error => log.warn(MODULE, '没能把“没备成”记进登记', error)).finally(() => { this.jobs.delete(projectId) })
    this.jobs.set(projectId, { abort, done })
  }

  private async run(projectId: string, signal: AbortSignal): Promise<void> {
    const service = this.service, project = service.projects.get(projectId)!, at = Date.now()
    // 跑 git 的沙箱照中控对话的来，要它开着
    await service.coordinatorAgent(project)
    // 停止信号不交给锁：交给它就不等里面停稳了，移除项目要等 git 真停下才能动文件夹
    await service.withProjectLock(projectId, () => { signal.throwIfAborted(); return this.built(project, signal) })
    log.info(MODULE, `「${project.name}」的工作仓库备好了（${Math.round((Date.now() - at) / 100) / 10} 秒）`)
    // 文件夹里已经有东西的：让中控自己先看一遍（只看不改、有上限）。用户已经开口的不看
    service.firstLook.begin(projectId)
  }

  private async failed(projectId: string, error: unknown): Promise<void> {
    const project = this.service.projects.get(projectId)
    if (!project?.setup) return
    log.warn(MODULE, `「${project.name}」的工作仓库没备成`, error)
    await this.service.projects.update(projectId, p => p.setup ? { ...p, setup: { ...p.setup, failed: whyNotReady(error) } } : p)
  }

  /** 要用主线之前：没备好的当场备好，返回最新的登记。要在项目锁里调用。 */
  async built(project: ThreadProject, signal?: AbortSignal): Promise<ThreadProject> {
    const service = this.service, now = service.projects.get(project.id) ?? project
    if (!now.setup) return now
    if (this.going.has(now.id)) throw new UserFacingError('这个项目正在移除')
    if (now.setup.failed) await service.projects.update(now.id, p => p.setup ? { ...p, setup: { at: p.setup.at } } : p)
    try {
      await this.clear(now)
      const made = await makeRepo(service, now, service.policyFor(now), signal)
      return await service.projects.update(now.id, ({ setup: _, ...p }) => ({ ...p, gitConfigBaseline: made.gitConfigBaseline }))
    } catch (error) {
      if (!signal?.aborted) await this.failed(now.id, error)
      throw error
    }
  }

  /**
   * 开始备之前清空：上次断在半路的（备到一半、清到一半都算），剩下的全清掉，清不干净就是没备成，下次接着清。
   * 是不是断在半路的只看盘上（workIn），不看登记：有主线以外的分支、有副本、主线上不止起始那一次提交，就是已经用起来了，一样都不清；看不清的也不清。
   * 只动工作根里面的。用异步的 rm：git 的文件是只读的，DSH 带的那版 Node（24）的 rmSync 删不掉。
   */
  private async clear(project: ThreadProject): Promise<void> {
    const root = realpathSync.native(workRoot())
    if (!isInside(root, project.workRepo) || isInside(project.workRepo, root)) throw new UserFacingError(`工作仓库 ${project.workRepo} 不在工作根里，不敢清空重来：请移除这个项目再新建`)
    mkdirSync(project.workRepo, { recursive: true })
    const left = readdirSync(project.workRepo), seen = left.length ? workIn(project.workRepo) : []
    if (seen.length) {
      log.warn(MODULE, `「${project.name}」登记里写着还没备好，可它的工作仓库里已经有东西了：没有清空，什么都没删`, undefined, { 看到的: seen, 工作仓库: project.workRepo })
      throw new UserFacingError(IN_USE)
    }
    // 主线那一笔最先删：清到一半断了，下次看到的是“还没有提交”，照样认得出是没备完的
    if (left.includes('.git')) await rm(join(project.workRepo, '.git', 'refs', 'heads', 'main'), { force: true, maxRetries: 5, retryDelay: 200 })
    for (const name of left) await rm(join(project.workRepo, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }

  /** 等它备好（没在备的叫它备）。备不成、被停下也只是回来：要紧的地方自己看登记里还有没有 setup。 */
  async wait(projectId: string, signal?: AbortSignal): Promise<void> {
    this.begin(projectId)
    const job = this.jobs.get(projectId)
    if (!job || signal?.aborted) return
    let stop = () => {}
    const stopped = new Promise<void>((resolve) => { stop = resolve; signal?.addEventListener('abort', stop, { once: true }) })
    try { await Promise.race([job.done, stopped]) } finally { signal?.removeEventListener('abort', stop) }
  }

  /** 正在移除：等着备好的那一步醒过来，也不放行。 */
  leaving(projectId: string): boolean { return this.going.has(projectId) }

  /** 项目要移除了：不许再备，正备着的停下来，等它真的停稳。移除完（或者没移除成）要叫 stopped。 */
  async stop(projectId: string): Promise<void> {
    this.going.add(projectId)
    const job = this.jobs.get(projectId)
    if (!job) return
    job.abort.abort()
    await job.done
  }

  /** 移除那一边做完了。没移除成、项目还在的，接着备；等的时候被挡下的那几句话重新送。 */
  stopped(projectId: string): void {
    this.going.delete(projectId)
    const project = this.service.projects.get(projectId)
    if (!project?.setup) return
    if (!project.setup.failed) this.begin(projectId)
    void log.run(MODULE, '把没备好时他说的话重新送给中控', () => this.service.heard.resume(this.service.ctx.agents.get(project.coordinatorSessionId)))
  }

  /** 插件卸掉。 */
  dispose(): void { for (const job of this.jobs.values()) job.abort.abort() }
}
