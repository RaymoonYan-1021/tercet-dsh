/**
 * 第一次启动的自检和“初始设置”：哪些 DSH 设置要改、本机能不能跑、缺什么怎么办。
 * 发布版里这里只做三件事：检查、说明、在你点确认后改（并且能一键还原）。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Door } from './door.js'
import { psQuote, runConfined, psEnv } from './git.js'
import type { KeysGate } from './keys-gate.js'
import type { HostContext, SandboxExecutionPolicy } from './types.js'

/** 本插件写得进去、也只用它的 DSH 设置项。 */
export interface SettingItem {
  id: string
  /** 界面上的一句话 */
  title: string
  /** 为什么要改 */
  why: string
  /** 我们设的值 */
  value: unknown
  /** 怎么还原成“默认” */
  restore: unknown
  /** 改法 */
  target: { kind: 'settings'; ns: string; key: string } | { kind: 'bundle'; name: string; key: 'enabled' }
}

/**
 * 以前的版本会把“新会话默认预设”改成讨论串。现在从左栏「项目」进三栏，普通新会话保持 DSH 原样，
 * 所以不再改它；留着这一项只为了让老用户的「一键还原」还能把它改回去。
 */
const RETIRED_ITEMS: readonly SettingItem[] = [
  {
    id: 'default-preset',
    title: '新会话默认用「讨论串（中控）」',
    why: '这样新建会话直接就是三栏的讨论串，不用每次手选。不改也能用，只是每次要自己选预设。',
    value: 'thread-coordinator',
    restore: 'standard',
    target: { kind: 'settings', ns: 'agent-preset-registry', key: 'selectedDefault' },
  },
]

/** 需要用户点头的两项：官方 worktree 包、Enter 行为。 */
export const SETTING_ITEMS: readonly SettingItem[] = [
  {
    id: 'busy-enter',
    title: '对方干活时按 Enter = 直接插话',
    why: '分支正在干活时，你在输入框里说的话会立刻插进去，而不是排队等它这一轮做完。',
    value: 'steer',
    restore: 'queue',
    target: { kind: 'settings', ns: 'ui-conversation', key: 'busyEnter' },
  },
  {
    id: 'worktrees',
    title: '打开官方「Change requests & worktrees」',
    why: '每个分支在独立的 git 副本里干活靠它；不打开就只能所有分支共用一个目录，做不到隔离。',
    value: true,
    restore: false,
    target: { kind: 'bundle', name: '@deepseek-ai/dsh-experimental-forge-bundle', key: 'enabled' },
  },
]

/** 异步跑一个小命令拿输出：检查期间不能卡住整个 DSH。 */
function run(file: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(file, args, { env: psEnv(), encoding: 'utf8', windowsHide: true, timeout: 60_000 }, (error, stdout) => { if (error) fail(error); else done(String(stdout)) })
  })
}

async function readGitVersion(): Promise<string> {
  try { return (await run('git', ['--version'])).trim() } catch { return '' }
}

function gitVersionOk(text: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(text)
  return Boolean(m) && (Number(m![1]) > 2 || (Number(m![1]) === 2 && Number(m![2]) >= 43))
}

export interface CheckItem {
  id: 'platform' | 'git' | 'dsh' | 'worktrees' | 'sandbox' | 'powershell' | 'door' | 'keys'
  title: string
  ok: boolean
  /** 现在的情况 */
  detail: string
  /** 不通过怎么办 */
  fix?: string
}

/** 读当前值：返回 undefined 表示这门设置在本机不存在（有的 DSH 版本没有）。 */
async function readSetting(ctx: HostContext, item: SettingItem): Promise<unknown> {
  try {
    if (item.target.kind === 'settings') {
      const target = item.target
      // DSH 0.3 把字段名从 values 改成了 value；两个都认
      const settings = ctx.get('settings') as { describe(): Array<{ ns: string; value?: Record<string, unknown>; values?: Record<string, unknown> }> } | undefined
      const entry = settings?.describe().find(d => d.ns === target.ns)
      return (entry?.value ?? entry?.values)?.[target.key]
    }
    const target = item.target
    const manager = ctx.get('pluginManager') as { listBundles(): Promise<Array<{ name: string; enabled: boolean }>> } | undefined
    const list = await manager?.listBundles()
    return list?.find(b => b.name === target.name)?.enabled
  } catch { return undefined }
}

export interface SetupStatus {
  /** 还没点过“应用”（界面不再据此自动弹窗） */
  needed: boolean
  items: Array<{ id: string; title: string; why: string; want: unknown; current: unknown; changed: boolean }>
  checks: CheckItem[]
  /** 我们改了哪些（用于一键还原） */
  applied: Record<string, unknown>
  workRoot: string
}

export class Setup {
  constructor(readonly ctx: HostContext, readonly deps: {
    /** 界面接口的门（door.ts） */
    door?(): Door | undefined
    /** 不给读存钥匙的文件（keys-gate.ts） */
    keys?(): KeysGate | undefined
    /** 一个开着的项目对话都没有时，叫醒一个中控来试；一个项目都没有就什么都不做 */
    wake?(): Promise<unknown>
    workRoot(): string
    /** 记下我们改过的项（存进插件的登记里） */
    loadApplied(): Record<string, unknown>
    saveApplied(v: Record<string, unknown>): void | Promise<void>
    setWorkRoot(dir: string): void | Promise<void>
    /** 第一次走完初始设置后置 true */
    isDone(): boolean
    markDone(): void | Promise<void>
  }) {}

  async status(): Promise<SetupStatus> {
    const items: SetupStatus['items'] = []
    for (const item of SETTING_ITEMS) {
      const current = await readSetting(this.ctx, item)
      items.push({ id: item.id, title: item.title, why: item.why, want: item.value, current, changed: current === item.value })
    }
    return {
      needed: !this.deps.isDone(),
      items,
      checks: await this.checks(),
      applied: this.deps.loadApplied(),
      workRoot: this.deps.workRoot(),
    }
  }

  private gitVersion: string | undefined

  /** 「项目」页顶上的提示用：只看开分支必需的两样，不跑沙箱和 PowerShell 探针（那些打开设置窗口才跑）。 */
  async essentials(): Promise<{ git: boolean; worktrees: boolean }> {
    if (!this.gitVersion) this.gitVersion = await readGitVersion()
    return { git: gitVersionOk(this.gitVersion), worktrees: (await this.worktreesCheck()).ok }
  }

  /** 上一轮每一类设置具体返回了什么（用来在界面上说清楚）。 */
  private lastResults = new Map<string, { application: string; restartReason?: string }>()

  /** 用户点了确认：逐项改成我们要的值，把原值记下来好还原。 */
  async apply(ids: readonly string[]): Promise<{ changed: string[]; failed: Array<{ id: string; error: string }>; needsRestart: string[] }> {
    const changed: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    const applied = { ...this.deps.loadApplied() }
    this.lastResults.clear()
    for (const id of ids) {
      const item = SETTING_ITEMS.find(i => i.id === id)
      if (!item) { failed.push({ id, error: '没有这一项' }); continue }
      try {
        const before = await readSetting(this.ctx, item)
        // 已经是我们要的值就不记：否则再点一次“应用”会把真正的原值盖掉，还原就没用了
        if (before !== undefined && before !== item.value) applied[id] = before
        if (item.target.kind === 'settings') {
          const settings = this.ctx.get('settings') as { update(ns: string, patch: Record<string, unknown>): Promise<void> } | undefined
          if (!settings) throw new Error('这个 DSH 版本没有 settings 服务')
          await settings.update(item.target.ns, { [item.target.key]: item.value })
          this.lastResults.set(id, { application: 'applied' })
        } else {
          const manager = this.ctx.get('pluginManager') as {
            setBundleEnabled(name: string, on: boolean): Promise<{ application: string; changed?: boolean; restartReason?: string; error?: { code?: string; diagnostic?: string } }>
          } | undefined
          if (!manager) throw new Error('这个 DSH 版本没有 pluginManager 服务')
          const r = await manager.setBundleEnabled(item.target.name, item.value === true)
          this.lastResults.set(id, { application: r.application, ...r.restartReason ? { restartReason: r.restartReason } : {} })
          if (r.application === 'failed') {
            const why = r.error?.diagnostic || r.error?.code || '未知原因'
            throw new Error(`打开失败（${why}）。可以自己到 插件 页找「Change requests & worktrees」打开它`)
          }
          if (r.application === 'overridden') throw new Error('被更高优先级的配置盖住了，没能打开：请到 插件 页自己打开「Change requests & worktrees」')
          if (r.application === 'cancelled') throw new Error('这次打开被取消了，可以再点一次「应用选中的设置」')
          // applied / restart-required 都算成功；restart-required 会在返回里提示需要重启 DSH
        }
        changed.push(id)
      } catch (error) {
        failed.push({ id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    await this.deps.saveApplied(applied)
    await this.deps.markDone()
    const needsRestart = changed.filter(id => this.lastResults.get(id)?.application === 'restart-required')
    return { changed, failed, needsRestart }
  }

  /** 一键还原：只把我们改过、且现在还是我们设的值的项改回去。 */
  async revert(): Promise<{ restored: string[]; skipped: Array<{ id: string; reason: string }> }> {
    const restored: string[] = []
    const skipped: Array<{ id: string; reason: string }> = []
    const applied = this.deps.loadApplied()
    for (const [id, before] of Object.entries(applied)) {
      const item = [...SETTING_ITEMS, ...RETIRED_ITEMS].find(i => i.id === id)
      if (!item) continue
      try {
        const current = await readSetting(this.ctx, item)
        if (current !== item.value) { skipped.push({ id, reason: '你后来自己改过这一项，我不动它' }); continue }
        if (item.target.kind === 'settings') {
          const settings = this.ctx.get('settings') as { update(ns: string, patch: Record<string, unknown>): Promise<void> } | undefined
          if (!settings) throw new Error('这个 DSH 版本没有 settings 服务')
          await settings.update(item.target.ns, { [item.target.key]: before ?? item.restore })
        } else {
          const manager = this.ctx.get('pluginManager') as { setBundleEnabled(name: string, on: boolean): Promise<unknown> } | undefined
          if (!manager) throw new Error('这个 DSH 版本没有 pluginManager 服务')
          await manager.setBundleEnabled(item.target.name, before === true)
        }
        restored.push(id)
      } catch (error) {
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    await this.deps.saveApplied({})
    return { restored, skipped }
  }

  /** 启动自检：缺什么就说清楚怎么办，不自己装。 */
  async checks(): Promise<CheckItem[]> {
    const out: CheckItem[] = []
    // 1 平台
    out.push({
      id: 'platform', title: 'Windows 系统', ok: process.platform === 'win32',
      detail: process.platform === 'win32' ? `Windows（${process.arch}）` : `当前是 ${process.platform}，不是 Windows`,
      ...process.platform === 'win32' ? {} : { fix: '这个插件只支持 Windows 上的 DeepSeek Harness 桌面版，其他系统请用别的方案。' },
    })
    // 2 git
    const gitVersion = await readGitVersion()
    const gitOk = gitVersionOk(gitVersion)
    out.push({
      id: 'git', title: 'git 2.43 或更新', ok: gitOk,
      detail: gitVersion || '没找到 git',
      ...gitOk ? {} : { fix: '装 git（https://git-scm.com/download/win），装完关掉重开 DeepSeek Harness。' },
    })
    // 3 DSH 版本
    const dsh = await this.dshVersion()
    out.push({
      id: 'dsh', title: 'DeepSeek Harness 版本够新', ok: dsh === undefined ? true : compareVersion(dsh, '0.4.0') >= 0,
      detail: dsh ? `DSH ${dsh}` : '读不到版本（跳过这项检查）',
      ...dsh && compareVersion(dsh, '0.4.0') < 0 ? { fix: '升级 DeepSeek Harness 桌面版到 0.4.0-rc.1 或更新版本再启用本插件。' } : {},
    })
    // 4 沙箱：在工作根里跑一条命令能成功，往外写会被拒
    out.push(await this.sandboxCheck())
    // 5 「Change requests & worktrees」是否已打开（分支要独立副本全靠它）
    out.push(await this.worktreesCheck())
    // 6 PowerShell 执行策略：用和 writeback.ps1 完全一样的方式跑一次
    out.push(await this.powershellCheck())
    // 7 分支的命令冒充不了界面
    out.push(await this.doorCheck())
    // 8 项目里的对话读不到 DSH 存登录和钥匙的文件
    out.push(await this.keysCheck())
    return out
  }

  async dshVersion(): Promise<string | undefined> {
    try {
      const manager = this.ctx.get('pluginManager') as { listBundles(): Promise<Array<{ name: string; version?: string }>> } | undefined
      const list = await manager?.listBundles()
      const base = list?.find(b => b.name === '@deepseek-ai/dsh-base' || b.name === '@deepseek-ai/dsh-desktop')
      return base?.version ?? process.env.DSH_VERSION ?? undefined
    } catch { return process.env.DSH_VERSION }
  }

  private async sandboxCheck(): Promise<CheckItem> {
    const root = this.deps.workRoot()
    const probe = join(root, '.selfcheck')
    try {
      mkdirSync(probe, { recursive: true })
    } catch (error) {
      return { id: 'sandbox', title: '沙箱可用（分支才跑得起来）', ok: false, detail: `建不了探针目录 ${probe}：${String(error)}`, fix: '换一个你有写权限的工作仓库位置（初始设置里可以改），或给这个文件夹写权限。' }
    }
    const policy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: root }
    try {
      const inside = join(probe, 'probe.txt')
      const script = `Set-Content -LiteralPath '${inside.replace(/'/g, "''")}' -Value ok -ErrorAction Stop; 'INSIDE-OK'`
      const r = await runConfined(this.ctx, policy, probe, ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { allowedExitCodes: [0, 1, 2, 3], timeoutMs: 60_000 })
        .catch((error: unknown) => ({ exitCode: -1, stdout: '', stderr: String(error) }))
      const wrote = existsSync(inside)
      const outside = join(homedir(), `tercet-dsh-selfcheck-${Date.now()}.txt`)
      await runConfined(this.ctx, policy, probe, ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Set-Content -LiteralPath '${outside.replace(/'/g, "''")}' -Value x -ErrorAction Stop; 'OUTSIDE-OK'`], { allowedExitCodes: [0, 1, 2, 3], timeoutMs: 60_000 })
        .catch(() => ({ exitCode: -1, stdout: '', stderr: '' }))
      const blocked = !existsSync(outside)
      if (existsSync(outside)) { try { rmSync(outside, { force: true }) } catch { /* ignore */ } }
      try { rmSync(probe, { recursive: true, force: true }) } catch { /* ignore */ }
      if (wrote && blocked) return { id: 'sandbox', title: '沙箱可用（分支跑得起来）', ok: true, detail: `工作根里能写、往外写被拒（${root}）` }
      if (!wrote) {
        return {
          id: 'sandbox', title: '沙箱可用（分支才跑得起来）', ok: false,
          detail: `在工作根里写文件失败（退出码 ${r.exitCode}）：${(r.stderr || r.stdout || '').trim().slice(0, 300)}`,
          fix: '打开一次 Windows 的“允许应用访问文件系统”之类的安全软件拦截，或把工作仓库换到你确定有权限的文件夹。',
        }
      }
      return { id: 'sandbox', title: '沙箱可用（分支才跑得起来）', ok: false, detail: '沙箱没能拦住往外写：分支可能写到工作根外面', fix: '这是 DSH 的沙箱问题，请先不要开分支；把这份自检结果发给我。' }
    } catch (error) {
      return { id: 'sandbox', title: '沙箱可用（分支才跑得起来）', ok: false, detail: String(error), fix: '重开 DeepSeek Harness 再试；还不行就把这份结果发给我。' }
    }
  }

  /** 「Change requests & worktrees」这个官方包有没有打开。 */
  private async worktreesCheck(): Promise<CheckItem> {
    const name = '@deepseek-ai/dsh-experimental-forge-bundle'
    try {
      const manager = this.ctx.get('pluginManager') as { listBundles(): Promise<Array<{ name: string; enabled: boolean; availability?: string }>> } | undefined
      const list = await manager?.listBundles()
      const entry = list?.find(b => b.name === name)
      if (!entry) return { id: 'worktrees', title: '「Change requests & worktrees」已打开', ok: false, detail: '这个 DSH 版本里找不到这个官方包', fix: '你的 DSH 可能太旧，升级后再试；分支会退化成共用一个目录，没法隔离。' }
      if (entry.enabled) return { id: 'worktrees', title: '「Change requests & worktrees」已打开', ok: true, detail: '已启用' }
      return {
        id: 'worktrees', title: '「Change requests & worktrees」已打开', ok: false,
        detail: '还没打开（分支需要它才能各自独立副本）',
        fix: '在下面勾上这一项点「应用选中的设置」；不行就自己到 插件 页找到「Change requests & worktrees」把它打开',
      }
    } catch (error) {
      return { id: 'worktrees', title: '「Change requests & worktrees」已打开', ok: false, detail: String(error), fix: '重开 DSH 再试；还不行就自己到 插件 页打开「Change requests & worktrees」' }
    }
  }

  /** 门现在是在拦还是只在看；再真的从沙箱里、照分支跑命令的样子去敲一次：在拦的回 403，只在看的看它认没认出来。 */
  private async doorCheck(): Promise<CheckItem> {
    const id = 'door', title = '挡住冒充你点界面的命令', door = this.deps.door?.()
    if (!door) return { id, title, ok: false, detail: '门没装上', fix: '重开 DeepSeek Harness 再试；还不行就把最近的日志发给我。' }
    const before = door.commands
    let code = ''
    try {
      const root = this.deps.workRoot(), web = this.ctx.get('webServer') as { getOrigin(): string } | undefined
      if (web) code = (await runConfined(this.ctx, { mode: 'read-only', workspaceRoot: root }, root, [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe'), '-s', '-k', '-o', 'NUL', '-m', '20', '-w', '%{http_code}', web.getOrigin() + '/api/tercet-dsh/projects'], { lenient: true, timeoutMs: 60_000 })).stdout.trim()
    } catch (error) { code = String(error) }
    const { on, normal, say } = door.state(), knock = door.off ? '' : on && code === '403' ? '；刚从沙箱里敲了一次，被拦下了' : door.commands > before ? '；刚从沙箱里敲了一次，认出来了' : `；刚从沙箱里敲了一次，没认出来（${code.slice(0, 120) || '没有回音'}）`
    return { id, title, ok: on, detail: say.replace(/。$/, '') + knock, ...on ? {} : { fix: door.off ? '双击插件文件夹里的「打开界面的门」，再完全退出 DSH 重新打开。' : normal ? '不用管，照常用。下次完全退出 DSH 再打开，回来看这一条。' : '把最近的日志发给我（下面有「复制最近的日志」）。' } }
  }

  /** 放一份假钥匙，真的去读：工具由开着的中控、分支去读，走 DSH 的那一整套；命令在沙箱里读一次，看 DSH 自己拦不拦。试到什么写什么。 */
  private async keysCheck(): Promise<CheckItem> {
    const id = 'keys', title = '分支的工具读不到 DSH 存钥匙的文件', gate = this.deps.keys?.()
    const fix = '把最近的日志发给我（下面有「复制最近的日志」）。弄好之前，别让分支去看来路不明的网页和文件。'
    if (!gate) return { id, title, ok: false, detail: '这一道没装上', fix }
    try {
      await this.deps.wake?.()
      const root = this.deps.workRoot(), { trial, more } = await gate.trial(async ({ path, mark }) => {
        const r = await runConfined(this.ctx, { mode: 'read-only', workspaceRoot: root }, root, ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Get-Content -LiteralPath ${psQuote(path)}`], { lenient: true, timeoutMs: 60_000 }).catch(() => undefined)
        return r && (r.stdout.includes(mark) ? '读得到' : '读不到')
      })
      const [byTool, byCommand] = [trial.tried.filter(t => t.tool !== 'pwsh'), trial.tried.filter(t => t.tool === 'pwsh')]
      const tools = byTool.map(t => `${t.who}用工具读：${t.read ? '读到了' : '拦下了'}`).join('；') || '没有开着的项目，工具那一头没试'
      const command = '写明路径的命令：' + (byCommand.length ? byCommand.some(t => t.read) ? '读到了' : '拦下了' : trial.command ? '认得出来（这会儿没有正干活的分支，没真跑）' : '没认出来')
      const beyond = more === '读不到' ? '绕着写的命令：也读不到' : `绕着写的命令拦不全：DSH 的沙箱不拦读（${more ? '刚试过，读得到' : '这次没试成'}）`
      const ok = trial.command && trial.tried.every(t => !t.read)
      return { id, title, ok, detail: `放了一份假钥匙去试。${tools}；${command}；${beyond}`, ...ok ? {} : { fix } }
    } catch (error) { return { id, title, ok: false, detail: String(error).slice(0, 300), fix } }
  }

  private async powershellCheck(): Promise<CheckItem> {
    const dir = join(this.deps.workRoot(), '.selfcheck-ps')
    try {
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'probe.ps1')
      writeFileSync(file, "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\nWrite-Output 'PS-OK'\n", 'utf8')
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file])
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
      return { id: 'powershell', title: 'PowerShell 能跑写回脚本', ok: r.includes('PS-OK'), detail: r.trim().slice(0, 200) || '没有输出', ...r.includes('PS-OK') ? {} : { fix: '检查 PowerShell 是否被策略或安全软件拦住；实在不行改用“下载包 + 手动解压”的方式。' } }
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
      return {
        id: 'powershell', title: 'PowerShell 能跑写回脚本', ok: false,
        detail: String(error).slice(0, 300),
        fix: '执行策略是默认值时本插件用的是 -ExecutionPolicy Bypass，这里失败说明 PowerShell 本身被拦住：在“Windows 安全中心 → 应用和浏览器控制”里放行 powershell.exe。',
      }
    }
  }
}

/**
 * 比较 a.b.c 形式的版本：a>b 返回 1，相等 0，小于 -1。
 * 预发布后缀（0.2.2-rc.3 的 -rc.3）按“同一个小版本”处理，够本插件判断“DSH 够不够新”用。
 */
export function compareVersion(a: string, b: string): number {
  const numeric = (v: string) => v.split(/[-+]/, 1)[0].split('.').map(x => Number.parseInt(x, 10)).filter(n => Number.isFinite(n))
  const pa = numeric(a)
  const pb = numeric(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}
