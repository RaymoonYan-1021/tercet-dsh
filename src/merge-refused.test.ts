/**
 * 写回时项目里有别的改动：不是同一处的，插件自己合好、出新的一版，等你看过再写；
 * 合不上、检查没过、做到一半出了事，副本一点不动，照旧算撞车，“在最新代码上重做”照样能用。真 git、真 PowerShell。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Delivery } from './delivery.js'
import { registerRoutes, runWriteback } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { text } from './testing/read.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: '改了第 2 行', reason: 'r', verify: 'v', risks: 'k', plain: '说明里第二行换了说法' }
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
/** 九行的文件：分支改第 2 行，用户改第 8 行，git 合得上；都改第 2 行就合不上。 */
const DOC = Array.from({ length: 9 }, (_, i) => `第${i + 1}行\n`).join('')
const line = (doc: string, n: number, to: string) => doc.replace(`第${n}行\n`, to + '\n')
const MINE = line(DOC, 2, '分支改的第2行'), YOURS = line(DOC, 8, '你改的第8行'), BOTH = line(MINE, 8, '你改的第8行')
/** 文件夹里的每个文件和内容（不看 .git）。 */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[relative(dir, p)] = readFileSync(p, 'utf8') } }
  walk(dir); return out
}
const until = async (ok: () => boolean, what: string) => { for (let n = 0; !ok(); n++) { if (n > 1200) throw new Error('等不到：' + what); await new Promise(done => setTimeout(done, 50)) } }
/**
 * 一条会停住的检查命令：项目里的新改动合进副本以后（副本里有了 mine.txt）第一次跑时停住，等测试放行（最多两分钟）；别的时候马上通过。
 * 记号放在副本外面，不往副本里添东西。
 */
const gate = (root: string, later = '', passed = ''): string => `if (Test-Path mine.txt) { if (-not (Test-Path -LiteralPath '${join(root, 'started.flag')}')) { New-Item -ItemType File -Force -Path '${join(root, 'started.flag')}' | Out-Null; $n = 0; while (-not (Test-Path -LiteralPath '${join(root, 'go.flag')}') -and $n -lt 2400) { Start-Sleep -Milliseconds 50; $n++ }; ${passed} } else { ${later} } }`
/** 同上；later 是以后每次跑时做的事，passed 是第一次被放行以后做的事。 */
const gated = (later: string, passed = '') => (root: string): string => gate(root, later, passed)
let top = '', home: string | undefined
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-merge-')); home = process.env.DSH_HOME; process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home; try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

/** 每一项各用各的项目，可以同时跑。 */
async function rig(options: { check?: string | ((root: string) => string) } = {}) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'doc.txt', DOC); put(live, 'old.txt', 'v1\n')
  const host = fakeHost(work), sent: string[] = []
  host.ctx.subagents.sendMessage = async (_from, to, content) => { sent.push(`${to}：${content[0].text}`); return 'm' }
  const start = (): { service: ThreadsService; delivery: Delivery } => {
    const service = new ThreadsService(host.ctx, config, host.projects, host.threads)
    // 不往真的回收站里放东西
    service.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }
    return { service, delivery: new Delivery(service) }
  }
  const { service, delivery } = start(), check = typeof options.check === 'function' ? options.check(root) : options.check
  const pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl, ...check ? { checkCommand: check } : {} }, signal)).project.id
  let n = 0
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = 'b' + ++n, wt = join(work, '.agents', 'worktrees', 'thread', name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: git(work, 'rev-parse', 'main').trim(), repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(t.id, t)
    return { id: name, wt }
  }
  /** 分支改了第 2 行并交付；然后（出包以后）用户在项目里动了手。返回这时的包名和副本停在哪。 */
  const refusedCase = async (user: () => void, extra: Partial<ThreadRecord> = {}) => {
    const b = await branch(extra)
    put(b.wt, 'doc.txt', MINE)
    await delivery.deliver(b.id, summary, signal)
    user()
    return { ...b, pkg: host.threads.get(b.id)!.package!.name as string, head: host.threads.get(b.id)!.package!.head as string }
  }
  /** 你在项目里改了同一个文件的另一处，还加了一个文件：git 合得上。 */
  const mergeable = (extra: Partial<ThreadRecord> = {}) => refusedCase(() => { put(live, 'doc.txt', YOURS); put(live, 'mine.txt', '我加的\n') }, extra)
  /** 副本现在的样子：在哪个提交上、它的分支指着哪、有没有没提交的、合没合到一半、每个文件的内容。 */
  const copy = (b: { id: string; wt: string }) => ({ head: git(b.wt, 'rev-parse', 'HEAD').trim(), tip: git(work, 'rev-parse', `thread/${b.id}`).trim(), dirty: git(b.wt, 'status', '--porcelain'), merging: spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: b.wt }).status === 0, files: tree(b.wt) })
  const rec = (id: string): ThreadRecord => host.threads.get(id)!
  const click = (id: string, mode: 'Check' | 'Apply' | 'Undo', by = service, stop?: AbortSignal) => runWriteback(by, id, mode, stop)
  /** 等后台的事做完：写回后先换基线、清旧包。 */
  const settled = async (by = service) => { await by.withProjectLock(pid, async () => undefined); await by.disk.idle() }
  /** 那条会停住的检查命令开始跑了；放它过去。 */
  const started = () => until(() => existsSync(join(root, 'started.flag')), '检查命令开始跑'), go = () => put(root, 'go.flag', '')
  return { root, live, work, dl, host, service, delivery, pid, sent, start, branch, refusedCase, mergeable, copy, rec, click, settled, started, go }
}

/** 从哪一刻起什么都做不了。half：那一刻副本里已经有文件换了一半；record：新包出好了、正要记进登记的那一下。 */
interface Kill { dies: (argv: readonly string[], wt: string, seen: { merged: boolean }) => boolean; half?: boolean; record?: boolean }
/** 点写回，做到 kill 说的那一刻 DSH 被关掉（从那起 git、检查命令、改登记都不成），然后重开：返回重开以后的那一套。 */
async function killedAt(r: Awaited<ReturnType<typeof rig>>, b: { id: string; wt: string; pkg: string }, kill: Kill) {
  const sandbox = r.host.ctx.sandbox as unknown as { confine(argv: readonly string[], ...rest: unknown[]): Promise<{ argv: string[] }> }
  const confine = sandbox.confine.bind(sandbox), update = r.service.updateThread.bind(r.service), seen = { merged: false }
  let dead = false
  sandbox.confine = async (argv, ...rest) => {
    if (!dead && kill.dies(argv, b.wt, seen)) { dead = true; if (kill.half) put(b.wt, 'doc.txt', '换到一半的内容\n') }
    if (dead) throw new Error('DSH 被关掉了')
    if (argv.includes('--no-edit')) seen.merged = true
    return confine(argv, ...rest)
  }
  r.service.updateThread = (async (id: string, patch: unknown) => {
    if (kill.record && typeof patch === 'object' && patch && (patch as ThreadRecord).package && (patch as ThreadRecord).package!.name !== b.pkg) dead = true
    if (dead) throw new Error('DSH 被关掉了')
    return update(id, patch as never)
  }) as never
  await r.click(b.id, 'Apply').catch(() => undefined)
  sandbox.confine = confine
  if (!dead) throw new Error('没有走到要关掉的那一步')
  return r.start()
}

describe.runIf(process.platform === 'win32')('写回时项目里有别的改动', () => {
  it.concurrent('你只动了包里没有的文件：本来就不算撞车，照常写回，不多出一版', async ({ expect }) => {
    const { live, refusedCase, rec, click } = await rig()
    const b = await refusedCase(() => put(live, 'mine.txt', '我加的\n'))
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true, status: 'written-back' })
    expect(rec(b.id).package).toMatchObject({ name: b.pkg }); expect(rec(b.id).package).not.toHaveProperty('mergedIn')
    expect(tree(live)).toMatchObject({ 'doc.txt': MINE, 'mine.txt': '我加的\n' })
  }, 180_000)

  it.concurrent('同一个文件的不同地方（另外还动了别的文件）：插件自己合好出新的一版，这次不动项目；再点一次才写；撤销回到你自己改完的样子', async ({ expect }) => {
    const { live, dl, host, service, sent, mergeable, copy, rec, click, settled } = await rig()
    const checks = [{ item: '验收1', ok: true, evidence: '打开看过第 2 行' }]
    const b = await mergeable({ checks, level: 'standard' })
    // 交付时那一次“做完了”的提醒先取走，后面数的才是这一次的
    service.noticeDelay = 0; await service.takeNotices('页面')
    const before = tree(live), unread = rec(b.id).unread, told = sent.length
    expect(unread).toMatchObject({ kind: 'packaged' })
    const r = await click(b.id, 'Apply')
    // merged：界面靠它认出这不是“没写成”
    expect(r).toMatchObject({ ok: false, status: 'packaged', merged: true }); expect(r.output).toContain('出了新的一版'); expect(r.output).toContain('没有动项目')
    // 界面靠这几个词决定出不出“在最新代码上重做”：这不是撞车，不能带上
    expect(r.output).not.toMatch(/冲突|conflict|被改过/)
    expect(tree(live)).toEqual(before)
    const t = rec(b.id), pkg = t.package!
    expect(pkg.name).not.toBe(b.pkg)
    expect(pkg).toMatchObject({ mergedIn: true, plain: summary.plain, paths: ['doc.txt'] }); expect(pkg).not.toHaveProperty('mergeTried')
    expect(t).toMatchObject({ status: 'packaged', summary, checks, level: 'standard' }); expect([t.moving, t.mergedAhead]).toEqual([undefined, undefined])
    // 副本里是两边的改动，提交好了，正好是新包的样子
    expect(copy(b)).toMatchObject({ head: pkg.head, tip: pkg.head, dirty: '', merging: false, files: { 'doc.txt': BOTH, 'mine.txt': '我加的\n' } })
    // 不算它新做完了一次：不提醒、不叫中控，“还没看”的记号也不动。只请它自己照合好的样子核对一轮（landings.ts）
    expect(t.unread).toEqual(unread); expect(sent.slice(told)).toHaveLength(1); expect(sent.at(-1)).toMatch(/^s-b1：.*请你核对一轮/s); expect(r.output).toContain('核对一轮'); expect(await service.takeNotices('页面')).toEqual([])
    // 交付说明里照实写着这一版是谁出的；分支当时写的那句话还在
    const out = mkdtempSync(join(tmpdir(), 'note-'))
    try {
      spawnSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${pkg.zipPath}' -DestinationPath '${out}' -Force`])
      const note = readFileSync(join(out, pkg.name, '交付说明.md'), 'utf8')
      expect(note).toContain('插件把项目里别的改动合进来以后重新出的'); expect(note).toContain(summary.plain)
    } finally { rmSync(out, { recursive: true, force: true }) }
    // 旧的那一版清掉了
    await settled()
    expect([existsSync(join(dl, b.pkg + '.zip')), existsSync(join(dl, b.pkg))]).toEqual([false, false]); expect(rec(b.id).diskPackages).toBeUndefined()
    // 它下次开工，会听说副本里多了什么
    expect(await service.refreshBaseline(rec(b.id), signal)).toContain('mine.txt')
    // 再点一次：这回写进去了，你自己改的都在
    expect(await click(b.id, 'Check')).toMatchObject({ ok: true })
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(tree(live)).toEqual({ ...before, 'doc.txt': BOTH })
    expect((await click(b.id, 'Undo')).ok).toBe(true)
    expect(tree(live)).toEqual(before)
    expect(host.threads.get(b.id)!.status).toBe('packaged')
  }, 300_000)

  it.concurrent('点“写回到项目”先做的那次检查就合：出了新的一版；再检查就过了', async ({ expect }) => {
    const { live, delivery, refusedCase, rec, click } = await rig()
    const b = await refusedCase(() => put(live, 'doc.txt', YOURS))
    const r = await click(b.id, 'Check')
    expect(r).toMatchObject({ ok: false, status: 'packaged', merged: true }); expect(r.output).toContain('出了新的一版')
    expect(rec(b.id).package).toMatchObject({ mergedIn: true }); expect(text(live, 'doc.txt')).toBe(YOURS)
    // 中控让它把这一版重新打一遍：还是插件合出来的那一版，“分支没验证过”这句不能丢
    const merged = rec(b.id).package!.name
    await delivery.repackage(b.id, signal)
    expect(rec(b.id).package).toMatchObject({ mergedIn: true }); expect(rec(b.id).package!.name).not.toBe(merged)
    expect(await click(b.id, 'Check')).toMatchObject({ ok: true })
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true }); expect(text(live, 'doc.txt')).toBe(BOTH)
  }, 240_000)

  it.concurrent('改到了同一行：照旧算撞车，副本和原来一模一样，只试这一次；“在最新代码上重做”照样能用', async ({ expect }) => {
    const { live, host, service, delivery, sent, refusedCase, copy, rec, click } = await rig()
    const clash = line(DOC, 2, '你也改了第2行')
    const b = await refusedCase(() => put(live, 'doc.txt', clash))
    const before = copy(b), run = service.git.bind(service); let trials = 0
    service.git = ((...a: Parameters<typeof run>) => { if (a[2].includes('merge-tree')) trials++; return run(...a) }) as never
    // 先是检查：试了一次没合上，状态不变，说的还是原来那些话
    const check = await click(b.id, 'Check')
    expect(check).toMatchObject({ ok: false, status: 'packaged' }); expect(check).not.toHaveProperty('merged'); expect(check.output).toContain('有冲突，整包不写'); expect(check.output).toContain('doc.txt')
    expect(trials).toBe(1); expect(copy(b)).toEqual(before)
    expect(rec(b.id).package).toMatchObject({ name: b.pkg, mergeTried: true }); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
    // 再点多少次也不再试
    const apply = await click(b.id, 'Apply')
    expect(apply).toMatchObject({ ok: false }); expect(apply.output).toContain('有冲突，整包不写')
    expect(trials).toBe(1); expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg } }); expect(copy(b)).toEqual(before); expect(text(live, 'doc.txt')).toBe(clash)
    service.git = run
    // 右栏的“在最新代码上重做”：交给模型去合
    const routes = new Map<string, (r: Request) => Promise<Response>>()
    registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, service)
    const redo = await routes.get('/api/tercet-dsh/redo')!(new Request('http://x/api/tercet-dsh/redo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: b.id }) }))
    expect(await redo.json()).toEqual({ ok: true })
    expect(rec(b.id)).toMatchObject({ status: 'working', redo: true }); expect(sent.at(-1)).toContain('在最新代码上重做')
    expect(await delivery.mergeMain(b.id)).toContain('1 个文件冲突')
    put(b.wt, 'doc.txt', line(DOC, 2, '两边的都要'))
    await delivery.deliver(b.id, summary, signal)
    expect(host.threads.get(b.id)!.package).not.toHaveProperty('mergedIn')
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true, status: 'written-back' }); expect(text(live, 'doc.txt')).toBe(line(DOC, 2, '两边的都要'))
  }, 300_000)

  it.concurrent('你删掉了它改过的文件，或者它删掉了你改过的文件：都算撞车，不替你做主，副本一点不动', async ({ expect }) => {
    const { live, delivery, branch, refusedCase, copy, rec, click } = await rig()
    const b = await refusedCase(() => unlinkSync(join(live, 'doc.txt')))
    const before = copy(b)
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: false })
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg, mergeTried: true } }); expect(copy(b)).toEqual(before)
    expect(existsSync(join(live, 'doc.txt'))).toBe(false)
    // 反过来：它要删 old.txt，你在出包以后改了 old.txt
    const c = await branch()
    unlinkSync(join(c.wt, 'old.txt'))
    await delivery.deliver(c.id, summary, signal)
    put(live, 'old.txt', '你改过的\n')
    const pkg = rec(c.id).package!.name, was = copy(c)
    const r = await click(c.id, 'Apply')
    expect(r.ok).toBe(false); expect(r.output).toContain('要删除，但内容已经被改过')
    expect(rec(c.id)).toMatchObject({ status: 'conflict', package: { name: pkg, mergeTried: true } }); expect(copy(c)).toEqual(was)
    expect(text(live, 'old.txt')).toBe('你改过的\n')
  }, 300_000)

  it.concurrent('合得上、但合好以后检查命令没过：照旧算撞车，副本放回原样，不给它升档', async ({ expect }) => {
    // 你加的文件一进副本，检查就不过
    const { live, service, mergeable, copy, rec, click } = await rig({ check: 'if (Test-Path mine.txt) { exit 1 }' })
    const b = await mergeable({ level: 'light', checkFailures: 0 })
    const before = copy(b), was = rec(b.id)
    let raised = 0
    service.escalate = (async () => { raised++; return '' }) as never
    const r = await click(b.id, 'Apply')
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged'); expect(r.output).toContain('有冲突，整包不写')
    expect(copy(b)).toEqual(before)
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg, mergeTried: true }, level: 'light', model: 'm', checkFailures: 0 })
    expect([rec(b.id).moving, rec(b.id).mergedAhead, rec(b.id).basedOn, rec(b.id).unseen]).toEqual([undefined, undefined, was.basedOn, was.unseen]); expect(raised).toBe(0)
    expect(tree(live)).toMatchObject({ 'doc.txt': YOURS })
  }, 240_000)

  it.concurrent('挡住写回的文件主线看不到（被忽略规则挡着）：没有东西可合，不出新的一版，免得一遍遍白点', async ({ expect }) => {
    const { live, work, delivery, branch, copy, rec, click } = await rig(), b = await branch()
    put(b.wt, 'notes.log', '分支写的\n')
    await delivery.deliver(b.id, summary, signal)
    writeFileSync(join(work, '.git', 'info', 'exclude'), '*.log\n'); put(live, 'notes.log', '你自己的\n')
    const pkg = rec(b.id).package!.name, before = copy(b)
    expect(await click(b.id, 'Check')).toMatchObject({ ok: false, status: 'packaged' })
    expect(rec(b.id).package).toMatchObject({ name: pkg, mergeTried: true }); expect(rec(b.id).mergedAhead).toBeUndefined(); expect(copy(b)).toEqual(before)
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: false }); expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: pkg } }); expect(text(live, 'notes.log')).toBe('你自己的\n')
  }, 240_000)

  it.concurrent('拿不准的时候不合：它正在干活、项目暂停着、副本里有没交付的活、审查让它改还没改完；条件好了再点，照样能合', async ({ expect }) => {
    const { live, host, service, pid, refusedCase, copy, rec, click } = await rig()
    const b = await refusedCase(() => put(live, 'doc.txt', YOURS))
    const untouched = async () => { const before = copy(b), r = await click(b.id, 'Check'); expect(r).toMatchObject({ ok: false, status: 'packaged' }); expect(r.output).toContain('有冲突，整包不写'); expect(rec(b.id).package).toEqual(expect.objectContaining({ name: b.pkg })); expect(rec(b.id).package).not.toHaveProperty('mergeTried'); expect(copy(b)).toEqual(before) }
    const live0 = service.liveAgent.bind(service)
    service.liveAgent = (() => ({ status: 'running' })) as never
    try { await untouched() } finally { service.liveAgent = live0 }
    await service.setPaused(pid, true); await untouched(); await service.setPaused(pid, false)
    // 交付以后它又写了东西，还没提交
    put(b.wt, 'draft.txt', '写到一半\n'); await untouched(); expect(text(b.wt, 'draft.txt')).toBe('写到一半\n')
    // 提交了，但没有交付
    git(b.wt, 'add', '-A'); git(b.wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '还没交付的'); await untouched()
    git(b.wt, 'reset', '-q', '--hard', rec(b.id).package!.head)
    // 审查查出要改的，已经交给它了
    await host.threads.put('rv', { ...rec(b.id), id: 'rv', name: 'rv', sessionId: 's-rv', kind: 'research', reviewOf: b.id, status: 'reported', package: undefined, worktreePath: undefined, reviewResult: { verdict: 'fix', findings: [], handed: 'sent', pkg: b.pkg } } as ThreadRecord)
    await host.threads.update(b.id, t => ({ ...t, reviewedBy: 'rv' })); await untouched()
    await host.threads.update('rv', t => ({ ...t, reviewResult: { ...t.reviewResult, handed: 'spent' } }))
    // 都好了：这才合
    expect((await click(b.id, 'Check')).output).toContain('出了新的一版'); expect(rec(b.id).package).toMatchObject({ mergedIn: true })
  }, 300_000)

  it.concurrent('工作仓库里没有这个副本的记录：不合，照旧算撞车；从头到尾没有一个失败是没人接的（那会让 DSH 整个退出）', async ({ expect }) => {
    const { live, work, refusedCase, rec, click } = await rig()
    const b = await refusedCase(() => put(live, 'doc.txt', YOURS))
    rmSync(join(work, '.git', 'worktrees', b.id), { recursive: true, force: true })
    const escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
    process.on('unhandledRejection', onEscape); process.on('uncaughtException', onEscape)
    try {
      const check = await click(b.id, 'Check')
      expect(check).toMatchObject({ ok: false, status: 'packaged' }); expect(check.output).toContain('有冲突，整包不写')
      expect(await click(b.id, 'Apply')).toMatchObject({ ok: false })
      expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg } }); expect(rec(b.id).package).not.toHaveProperty('mergeTried')
      // 没人接的失败要过一拍才报出来
      await new Promise(done => setTimeout(done, 300))
      expect(escaped).toEqual([])
    } finally { process.off('unhandledRejection', onEscape); process.off('uncaughtException', onEscape) }
    expect(text(live, 'doc.txt')).toBe(YOURS)
  }, 240_000)

  it.concurrent('直接改项目的分支：和以前一模一样，插件不替它合', async ({ expect }) => {
    const { live, service, delivery, branch, copy, rec } = await rig(), b = await branch({ direct: true })
    put(b.wt, 'doc.txt', MINE)
    // 出包和写回之间你动了手：交付时同步主线的那一下之后
    const sync = service.syncLocked.bind(service); let first = true
    service.syncLocked = (async (...a: Parameters<typeof sync>) => { const r = await sync(...a); if (first) { first = false; put(live, 'doc.txt', YOURS) } return r }) as never
    const said = await delivery.deliver(b.id, summary, signal)
    expect(said).toContain('没能直接改到项目文件夹'); expect(said).toContain('有冲突，整包不写')
    const t = rec(b.id)
    expect(t).toMatchObject({ status: 'conflict', direct: true }); expect(t.package).not.toHaveProperty('mergeTried'); expect(t.package).not.toHaveProperty('mergedIn'); expect(t.mergedAhead).toBeUndefined()
    expect(copy(b)).toMatchObject({ head: t.package!.head, dirty: '', files: { 'doc.txt': MINE } }); expect(text(live, 'doc.txt')).toBe(YOURS)
  }, 240_000)

  it.concurrent('以前写回过、还能撤销的那一版不受影响：被顶掉的旧包清了，它的压缩包和备份都在，照样撤销得回来', async ({ expect }) => {
    const { live, dl, delivery, branch, rec, click, settled } = await rig(), b = await branch()
    put(b.wt, 'a.txt', '第一版\n')
    await delivery.deliver(b.id, summary, signal)
    const first = rec(b.id).package!.name
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true }); await settled()
    put(b.wt, 'doc.txt', MINE)
    await delivery.deliver(b.id, summary, signal)
    const second = rec(b.id).package!.name
    put(live, 'doc.txt', YOURS)
    expect((await click(b.id, 'Apply')).output).toContain('出了新的一版'); await settled()
    const third = rec(b.id).package!
    expect(third).toMatchObject({ mergedIn: true, paths: ['doc.txt'] })
    expect(rec(b.id).diskPackages).toEqual([{ name: first, zipPath: join(dl, first + '.zip'), undoable: true }])
    expect([existsSync(join(dl, second + '.zip')), existsSync(join(dl, second))]).toEqual([false, false])
    expect([existsSync(join(dl, first + '.zip')), existsSync(join(dl, first, 'writeback.ps1')), existsSync(join(dl, 'tercet-dsh-backup', first))]).toEqual([true, true, true])
    // 照交付说明里的命令撤销第一版：真的撤销得回来
    const undo = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dl, first, 'writeback.ps1'), '-Project', live, '-Mode', 'Undo'], { encoding: 'utf8' })
    expect(undo.status, undo.stdout + undo.stderr).toBe(0); expect(existsSync(join(live, 'a.txt'))).toBe(false)
  }, 300_000)

  it.concurrent('往副本里合的那一下别的分支要等；合完就放开，它看到的是完整的主线和你现在的项目', async ({ expect }) => {
    const { live, work, service, branch, mergeable, copy, rec, click } = await rig()
    const other = await branch()
    const b = await mergeable()
    const run = service.git.bind(service)
    let others: Promise<string> | undefined
    // 正合到一半（git merge 那一下）：另一个分支来开工
    service.git = ((...a: Parameters<typeof run>) => { if (a[2].includes('--no-edit') && !others) others = service.refreshBaseline(rec(other.id), signal); return run(...a) }) as never
    expect(await click(b.id, 'Apply')).toMatchObject({ merged: true })
    service.git = run
    // 别的分支看到的是你现在的项目，一样不多、一样不少
    expect(await others!).toContain('doc.txt'); expect(tree(other.wt)).toEqual(tree(live)); expect(copy(other)).toMatchObject({ dirty: '', merging: false })
    expect(git(work, 'status', '--porcelain', '--', '.', ':(exclude).agents')).toBe(''); expect(text(work, 'doc.txt')).toBe(YOURS)
    expect(copy(b)).toMatchObject({ head: rec(b.id).package!.head, dirty: '', merging: false, files: { 'doc.txt': BOTH } })
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('检查命令不占着项目的锁，也停得下来', () => {
  it.concurrent('检查正跑着：别的分支照常开工，锁是空着的；跑完才出新的一版', async ({ expect }) => {
    const { live, service, pid, branch, mergeable, copy, rec, click, started, go } = await rig({ check: gate })
    const other = await branch()
    const b = await mergeable()
    const clicking = click(b.id, 'Apply')
    await started()
    // 合好了、记上了，手上还是原来那一版
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.pkg }, mergedAhead: { pkg: b.pkg, before: b.head, head: copy(b).head } }); expect(copy(b).head).not.toBe(b.head)
    // 这时候别的分支开工，不用等检查跑完
    expect(await service.refreshBaseline(rec(other.id), signal)).toContain('doc.txt'); expect(tree(other.wt)).toEqual(tree(live))
    let free = false
    await service.withProjectLock(pid, async () => { free = true }); expect(free).toBe(true)
    expect(rec(b.id).package).toMatchObject({ name: b.pkg })
    go()
    expect(await clicking).toMatchObject({ ok: false, merged: true, status: 'packaged' })
    const pkg = rec(b.id).package!
    expect(pkg).toMatchObject({ mergedIn: true, head: copy(b).head }); expect(pkg.name).not.toBe(b.pkg); expect(rec(b.id).mergedAhead).toBeUndefined()
  }, 300_000)

  it.concurrent('检查正跑着，它自己开工了：检查当场停下，副本归它、合进来的留着不放回；中控再让它出包，包上写明没验证过', async ({ expect }) => {
    const { service, delivery, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const clicking = click(b.id, 'Apply')
    await started()
    const merged = copy(b)
    // 用户给它发了话：它这一轮开工，第一件事核对基线
    expect(await service.refreshBaseline(rec(b.id), signal)).toContain('mine.txt')
    // 检查没人放行就结束了：是被停下的
    const r = await clicking
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged'); expect(r.output).toContain('有冲突，整包不写')
    expect(copy(b)).toEqual(merged)
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg }, mergedAhead: { head: merged.head } })
    // 它什么都没交付；中控让它重新出包（thread_package）
    await delivery.repackage(b.id, signal)
    const pkg = rec(b.id).package!
    expect(pkg).toMatchObject({ mergedIn: true, head: merged.head }); expect(rec(b.id)).toMatchObject({ status: 'packaged' }); expect(rec(b.id).mergedAhead).toBeUndefined()
  }, 300_000)

  it.concurrent('合进来以后它自己交付了（验证过了）：记号划掉，包上不写“没验证过”', async ({ expect }) => {
    const { service, delivery, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const clicking = click(b.id, 'Check')
    await started()
    await service.refreshBaseline(rec(b.id), signal)
    expect(await clicking).toMatchObject({ ok: false, status: 'packaged' }); expect(rec(b.id).mergedAhead).toBeTruthy()
    put(b.wt, 'more.txt', '它接着写的\n')
    await delivery.deliver(b.id, summary, signal)
    const pkg = rec(b.id).package!
    expect(pkg).not.toHaveProperty('mergedIn'); expect(pkg.head).toBe(copy(b).head); expect(pkg.paths.sort()).toEqual(['doc.txt', 'more.txt']); expect(rec(b.id).mergedAhead).toBeUndefined()
  }, 300_000)

  it.concurrent('检查正跑着，让写回的那一轮被停下了：检查停下，副本放回原样；不算撞车，也不算试过，再来一次照样合', async ({ expect }) => {
    const { root, service, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const before = copy(b), stop = new AbortController()
    const clicking = click(b.id, 'Apply', service, stop.signal)
    await started()
    expect(copy(b).head).not.toBe(before.head); expect(rec(b.id).package).toMatchObject({ mergeTried: true })
    stop.abort()
    const r = await clicking
    expect(r).toMatchObject({ ok: false, again: true, status: 'packaged' }); expect(r).not.toHaveProperty('merged'); expect(r.output).toContain('被停下了'); expect(existsSync(join(root, 'go.flag'))).toBe(false)
    expect(copy(b)).toEqual(before)
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.pkg } }); expect(rec(b.id).package).not.toHaveProperty('mergeTried'); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
    // 再来一次：那条检查命令这回不停了
    expect(await click(b.id, 'Apply')).toMatchObject({ merged: true }); expect(rec(b.id).package).toMatchObject({ mergedIn: true })
  }, 300_000)

  it.concurrent('检查正跑着，项目暂停了：检查停下，副本放回原样，不算撞车也不算试过', async ({ expect }) => {
    const { service, pid, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const before = copy(b), clicking = click(b.id, 'Check')
    await started()
    await service.setPaused(pid, true)
    const r = await clicking
    expect(r).toMatchObject({ ok: false, again: true, status: 'packaged' }); expect(r).not.toHaveProperty('merged'); expect(r.output).toContain('被停下了')
    expect(copy(b)).toEqual(before); expect(rec(b.id).package).toMatchObject({ name: b.pkg }); expect(rec(b.id).package).not.toHaveProperty('mergeTried'); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
  }, 300_000)

  it.concurrent('检查正跑着，让它停下（中控让停、收起、删除都走这里）：检查当场停下，副本放回原样，不算撞车；没在合的时候照旧说它没在干活', async ({ expect }) => {
    const { service, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const before = copy(b), clicking = click(b.id, 'Apply')
    await started()
    expect(service.stopThread(rec(b.id), 'user')).toBe(true)
    const r = await clicking
    expect(r).toMatchObject({ ok: false, again: true }); expect(r).not.toHaveProperty('merged')
    expect(copy(b)).toEqual(before)
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.pkg } }); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
    expect(service.stopThread(rec(b.id), 'user')).toBe(false)
  }, 300_000)

  it.concurrent('检查正跑着，项目被收起来了（没人专门叫它停）：一秒之内自己发现，检查停下，副本放回原样', async ({ expect }) => {
    const { host, pid, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const before = copy(b), clicking = click(b.id, 'Check')
    await started()
    await host.projects.update(pid, (p: Record<string, unknown>) => ({ ...p, archived: true }))
    expect(await clicking).toMatchObject({ ok: false, again: true, status: 'packaged' })
    expect(copy(b)).toEqual(before); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
  }, 300_000)

  it.concurrent('检查正跑着，中控正好让它重新出包（thread_package）：出来的包写明没验证过，副本和包对得上', async ({ expect }) => {
    const { delivery, mergeable, copy, rec, click, started } = await rig({ check: gate })
    const b = await mergeable()
    const clicking = click(b.id, 'Apply')
    await started()
    const merged = copy(b).head
    await delivery.repackage(b.id, signal)
    const r = await clicking
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged')
    const pkg = rec(b.id).package!
    expect(pkg).toMatchObject({ mergedIn: true, head: merged }); expect(pkg.name).not.toBe(b.pkg)
    expect(rec(b.id)).toMatchObject({ status: 'packaged' }); expect(rec(b.id).mergedAhead).toBeUndefined(); expect(copy(b)).toMatchObject({ head: pkg.head, dirty: '', merging: false })
  }, 300_000)

  it.concurrent('检查命令在副本里留下了没进 git 的文件：不碍事，照样出新的一版，包里不带它', async ({ expect }) => {
    const { mergeable, copy, rec, click } = await rig({ check: 'if (Test-Path mine.txt) { Set-Content -LiteralPath left.tmp -Value x }' })
    const b = await mergeable()
    expect(await click(b.id, 'Apply')).toMatchObject({ merged: true })
    expect(rec(b.id).package).toMatchObject({ mergedIn: true, paths: ['doc.txt'], head: copy(b).head }); expect(existsSync(join(b.wt, 'left.tmp'))).toBe(true)
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('合到一半 DSH 被关掉', () => {
  const CLICK = '再点一次写回', AGAIN = '中控让它重新出包'
  /** 从哪一刻起什么都做不了（git、检查命令、改登记都不成）。left：重开时登记里剩下的是哪种记号。only：只接这一种后续，记号一样的几种断法走的是同一条路。 */
  const KILLS: Array<Kill & { at: string; only?: string; left: '' | 'moving' | 'mergedAhead'; check?: string; dropCheck?: boolean }> = [
    { at: '同步主线到一半', only: CLICK, left: '', dies: argv => argv.includes('commit') && argv.some(a => a.startsWith('同步：')) },
    { at: '在库里试合的时候', only: AGAIN, left: '', dies: argv => argv.includes('merge-tree') },
    { at: '合到一半（文件换了一些）', left: 'moving', dies: argv => argv.includes('--no-edit'), half: true },
    { at: '刚合完、还没记上', only: CLICK, left: 'moving', dies: (argv, _wt, seen) => seen.merged && !argv.includes('--no-edit') },
    { at: '合好记上了、检查命令正跑着', left: 'mergedAhead', check: 'Write-Output ok', dies: argv => argv.includes('Write-Output ok') },
    { at: '包出好了、还没记下', only: CLICK, left: 'mergedAhead', dies: () => false, record: true },
    { at: '检查没过、正把副本往回放', only: AGAIN, left: 'moving', check: 'if (Test-Path mine.txt) { exit 1 }', dropCheck: true, dies: (argv, wt) => argv.includes('reset') && argv.includes(`--work-tree=${wt}`) },
  ]
  for (const kill of KILLS) for (const next of kill.only ? [kill.only] : [CLICK, AGAIN]) it.concurrent(`${kill.at}，重开以后${next}：手上那一版和副本对得上，包里有没验证过的合并就一定写明；最后都写得回去`, async ({ expect }) => {
    const r0 = await rig({ check: kill.check }), { live, host, pid, mergeable, copy, rec, click } = r0
    const b = await mergeable()
    // 重开 DSH：手上还是原来那一版，包还在；项目一个字没动；登记里剩下的记号是预料中的那一种
    const again = await killedAt(r0, b, kill)
    if (kill.dropCheck) await host.projects.update(pid, (p: Record<string, unknown>) => ({ ...p, checkCommand: undefined }))
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.pkg, head: b.head, mergeTried: true } }); expect(existsSync(rec(b.id).package!.zipPath)).toBe(true)
    expect([rec(b.id).moving ? 'moving' : '', rec(b.id).mergedAhead ? 'mergedAhead' : ''].filter(Boolean).join()).toBe(kill.left)
    expect(tree(live)).toMatchObject({ 'doc.txt': YOURS, 'mine.txt': '我加的\n' })
    // 用户再做一件事
    if (next === CLICK) {
      const r = await click(b.id, 'Apply', again.service)
      // 合好了只差出包的接着做完；别的放回原样、照旧算撞车，不会自己再合一遍
      expect(Boolean(r.merged)).toBe(kill.left === 'mergedAhead'); expect(rec(b.id).status).toBe(kill.left === 'mergedAhead' ? 'packaged' : 'conflict')
    } else {
      // 放回原样时有东西要说的，这一次先说（抛出来），不出包
      await again.delivery.repackage(b.id, signal).catch(() => undefined)
    }
    // 不变的规矩：手上那一版就是副本停着的地方；包里有分支没验证过的合并，包上一定写着
    const pkg = rec(b.id).package!, now = copy(b)
    expect(now).toMatchObject({ head: pkg.head, dirty: '', merging: false }); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
    expect(Boolean(pkg.mergedIn)).toBe(pkg.head !== b.head)
    expect(pkg.head !== b.head).toBe(kill.left === 'mergedAhead')
    expect(now.files['doc.txt']).toBe(pkg.mergedIn ? BOTH : MINE)
    // 接着往下：怎么都写得回去，你改的都在
    let r = await click(b.id, 'Apply', again.service)
    if (r.merged) r = await click(b.id, 'Apply', again.service)
    if (!r.ok) {
      // 照老办法重做：同步、它开工、合主线、交付
      await again.service.syncMain(host.projects.get(pid))
      await again.service.updateThread(b.id, { status: 'working', failure: undefined, redo: true })
      await again.service.refreshBaseline(rec(b.id), signal)
      expect(await again.delivery.mergeMain(b.id)).toContain('没有冲突')
      await again.delivery.deliver(b.id, summary, signal)
      expect(rec(b.id).package).not.toHaveProperty('mergedIn')
      r = await click(b.id, 'Apply', again.service)
    }
    expect(r).toMatchObject({ ok: true, status: 'written-back' })
    expect(tree(live)).toMatchObject({ 'doc.txt': BOTH, 'mine.txt': '我加的\n' })
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('它自己用过副本以后，合进来的只用来标包；往回放从不丢它的东西', () => {
  /** 你在项目里删了 old.txt、改了说明的另一处、加了一个文件：合进副本以后，副本里就没有 old.txt 了。 */
  const deleted = (live: string) => () => { unlinkSync(join(live, 'old.txt')); put(live, 'doc.txt', YOURS); put(live, 'mine.txt', '我加的\n') }

  /** 它干了一半停下、没交付时留在副本里的：新写的文件（一个正是合的时候删掉的那个），或者改了一半的提交过的文件。 */
  const LEFT: Record<string, Record<string, string>> = { '新写了文件（有一个正是合的时候删掉的）': { 'old.txt': '它新写的\n', 'notes.txt': '它的笔记\n' }, '改了提交过的文件': { 'mine.txt': '我加的\n它接着改的\n' } }
  for (const [what, files] of Object.entries(LEFT)) it.concurrent(`合进来以后它开过工、${what}、没交付：再点写回不接着上次做，更不往回放，它写的一个字不丢`, async ({ expect }) => {
    // 检查命令第一次停住，以后每次都不过
    const { live, service, refusedCase, copy, rec, click, started } = await rig({ check: gated('exit 1') })
    const b = await refusedCase(deleted(live))
    const clicking = click(b.id, 'Check')
    await started()
    expect(existsSync(join(b.wt, 'old.txt'))).toBe(false)
    // 你在这个分支里发了话：它开工了
    await service.refreshBaseline(rec(b.id), signal)
    expect(await clicking).toMatchObject({ ok: false, status: 'packaged' })
    for (const [name, content] of Object.entries(files)) put(b.wt, name, content)
    const mine = copy(b)
    // 再点写回。接着上次做的话，这回检查不过，副本会被放回合之前：old.txt 就被盖成旧的，没处找
    const r = await click(b.id, 'Apply')
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged')
    expect(copy(b)).toEqual(mine); expect(mine.files).toMatchObject(files)
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg }, mergedAhead: { handed: true } })
  }, 300_000)

  it.concurrent('检查到一半 DSH 被关掉，重开以后它先干了一轮活：再点写回同样不接着做、不往回放', async ({ expect }) => {
    const r0 = await rig({ check: root => `if (Test-Path mine.txt) { if (Test-Path -LiteralPath '${join(root, 'fail.flag')}') { exit 1 }; Write-Output ok }` }), { root, live, refusedCase, copy, rec, click } = r0
    const b = await refusedCase(deleted(live))
    const again = await killedAt(r0, b, { dies: argv => argv.some(a => a.includes('Write-Output ok')) })
    expect(rec(b.id).mergedAhead).toMatchObject({ pkg: b.pkg }); expect(rec(b.id).mergedAhead).not.toHaveProperty('handed')
    // 重开以后没有哪一次“正合着”记在内存里，它开工时一样要记下：副本它用过了
    await again.service.refreshBaseline(rec(b.id), signal)
    put(b.wt, 'old.txt', '它新写的\n'); put(root, 'fail.flag', '')
    const mine = copy(b)
    const r = await click(b.id, 'Apply', again.service)
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged')
    expect(copy(b)).toEqual(mine); expect(text(b.wt, 'old.txt')).toBe('它新写的\n')
    expect(rec(b.id).mergedAhead).toMatchObject({ handed: true })
  }, 300_000)

  it.concurrent('往回放的时候，副本里有没进 git 的文件正好挡在要放回的路径上：一个文件都不动，合进来的留着；不挡路的照常放回，文件还在', async ({ expect }) => {
    // 检查命令自己写了一个 old.txt（合的时候删掉的那个），然后不过
    const a = await rig({ check: 'if (Test-Path mine.txt) { Set-Content -LiteralPath old.txt -Value made-by-check; exit 1 }' })
    const b = await a.refusedCase(deleted(a.live))
    expect(await a.click(b.id, 'Apply')).toMatchObject({ ok: false })
    expect(text(b.wt, 'old.txt')).toContain('made-by-check'); expect(a.copy(b).files).toMatchObject({ 'doc.txt': BOTH, 'mine.txt': '我加的\n' })
    expect(a.rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg, mergeTried: true }, mergedAhead: { before: b.head, handed: true } }); expect(a.rec(b.id).moving).toBeUndefined()
    // 留下的文件不挡路
    const c = await rig({ check: 'if (Test-Path mine.txt) { Set-Content -LiteralPath extra.tmp -Value made-by-check; exit 1 }' })
    const d = await c.refusedCase(deleted(c.live))
    expect(await c.click(d.id, 'Apply')).toMatchObject({ ok: false })
    expect(text(d.wt, 'extra.tmp')).toContain('made-by-check'); expect(c.copy(d)).toMatchObject({ head: d.head, files: { 'doc.txt': MINE, 'old.txt': 'v1\n' } })
    expect(c.rec(d.id)).toMatchObject({ status: 'conflict', package: { name: d.pkg, mergeTried: true } }); expect([c.rec(d.id).moving, c.rec(d.id).mergedAhead]).toEqual([undefined, undefined])
  }, 300_000)

  it.concurrent('放回去到一半 DSH 被关掉、副本里还留着没进 git 的文件（有一个正挡在要放回的路径上）：再点写回时照记号放回去，那些文件先存起来；它下次开工会听说去哪里取，只说一次', async ({ expect }) => {
    const r0 = await rig({ check: 'if (Test-Path mine.txt) { Set-Content -LiteralPath left.tmp -Value from-check; Set-Content -LiteralPath old.txt -Value from-check; exit 1 }' }), { live, work, refusedCase, copy, rec, click } = r0
    const b = await refusedCase(deleted(live))
    const again = await killedAt(r0, b, { dies: (argv, wt) => argv.includes('reset') && argv.includes(`--work-tree=${wt}`) })
    expect(rec(b.id).moving).toBe(b.head); expect([text(b.wt, 'left.tmp'), text(b.wt, 'old.txt')].join()).toMatch(/from-check\s+,from-check/)
    expect(await click(b.id, 'Apply', again.service)).toMatchObject({ ok: false })
    // 放回去了，手上那一版和副本对得上；副本里不只是当初那一版，这一次不由插件再合
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg, head: b.head } }); expect(copy(b)).toMatchObject({ head: b.head, dirty: '', files: { 'old.txt': 'v1\n' } }); expect(rec(b.id).moving).toBeUndefined()
    const note = await again.service.refreshBaseline(rec(b.id), signal), saved = /git show ([0-9a-f]+):/.exec(note)?.[1]
    expect(note).toContain('放回之前的内容都存着'); expect(saved, note).toBeTruthy()
    for (const path of ['left.tmp', 'old.txt']) expect(git(work, 'show', `${saved}:${path}`)).toContain('from-check')
    expect(await again.service.refreshBaseline(rec(b.id), signal)).not.toContain('放回之前的内容都存着')
  }, 300_000)

  it.concurrent('检查命令改了提交过的文件（排版工具、锁文件这一类）：不出包也不放回，它改的一个字不丢；算撞车，合进来的留在副本里；照老办法重做，照样写得回去', async ({ expect }) => {
    const { live, host, service, delivery, pid, mergeable, copy, rec, click } = await rig({ check: 'if (Test-Path mine.txt) { Set-Content -LiteralPath old.txt -Value edited-by-check }' })
    const b = await mergeable()
    const r = await click(b.id, 'Apply')
    expect(r.ok).toBe(false); expect(r).not.toHaveProperty('merged'); expect(r).not.toHaveProperty('again')
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { name: b.pkg, mergeTried: true }, mergedAhead: { before: b.head, head: copy(b).head, handed: true } })
    expect(copy(b).files).toMatchObject({ 'doc.txt': BOTH, 'mine.txt': '我加的\n' }); expect(text(b.wt, 'old.txt')).toContain('edited-by-check')
    // 用户点“在最新代码上重做”：同步、它开工、合主线、交付。它自己交付的，包上不写“没验证过”
    await service.syncMain(host.projects.get(pid))
    await service.updateThread(b.id, { status: 'working', failure: undefined, redo: true })
    await service.refreshBaseline(rec(b.id), signal)
    expect(await delivery.mergeMain(b.id)).toContain('没有冲突')
    await delivery.deliver(b.id, summary, signal)
    expect(rec(b.id).package).not.toHaveProperty('mergedIn'); expect(rec(b.id).mergedAhead).toBeUndefined()
    expect(await click(b.id, 'Apply')).toMatchObject({ ok: true, status: 'written-back' })
    expect(tree(live)).toMatchObject({ 'doc.txt': BOTH, 'mine.txt': '我加的\n' }); expect(text(live, 'old.txt')).toContain('edited-by-check')
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('停得住、不误伤、不白白用掉那一次', () => {
  it.concurrent('检查过了、出包那一步正排队等锁的时候让它停下、项目也暂停了：不出新的一版', async ({ expect }) => {
    const { root, service, pid, mergeable, copy, rec, click, started, go } = await rig({ check: root => gate(root, '', `New-Item -ItemType File -Force -Path '${join(root, 'done.flag')}' | Out-Null`) })
    const b = await mergeable()
    const before = copy(b), clicking = click(b.id, 'Apply')
    await started()
    // 别的事正占着项目的锁
    let release = (): void => undefined
    const holding = service.withProjectLock(pid, () => new Promise<void>((done) => { release = done }))
    go()
    await until(() => existsSync(join(root, 'done.flag')), '检查命令跑完'); await new Promise(done => setTimeout(done, 2000))
    expect(service.stopThread(rec(b.id), 'user')).toBe(true)
    await service.setPaused(pid, true)
    release(); await holding
    const r = await clicking
    expect(r).toMatchObject({ ok: false, again: true }); expect(r).not.toHaveProperty('merged'); expect(r.output).toContain('被停下了')
    expect(rec(b.id).package).toMatchObject({ name: b.pkg }); expect(rec(b.id).package).not.toHaveProperty('mergedIn')
    expect(copy(b)).toEqual(before); expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
  }, 300_000)

  it.concurrent('插件正合着，又从别处来了一次（另一个窗口点的、让中控写回的）：只说正在合、等一下，不算撞车，也不打断前一次', async ({ expect }) => {
    const { mergeable, rec, click, started, go } = await rig({ check: gate })
    const b = await mergeable()
    const first = click(b.id, 'Apply')
    await started()
    for (const mode of ['Apply', 'Check'] as const) {
      const second = await click(b.id, mode)
      expect(second).toMatchObject({ ok: false, again: true, status: 'packaged' }); expect(second).not.toHaveProperty('merged'); expect(second.output).toContain('正在把项目里的新改动合进这个分支')
      expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.pkg } })
    }
    go()
    expect(await first).toMatchObject({ ok: false, merged: true }); expect(rec(b.id).package).toMatchObject({ mergedIn: true })
  }, 300_000)

  it.concurrent('交过来的停止信号一进来就是断的（宿主的毛病，不是谁让停）：当它没有，照常合、照常出新的一版', async ({ expect }) => {
    const { service, mergeable, rec, click } = await rig()
    const b = await mergeable()
    expect(await click(b.id, 'Apply', service, AbortSignal.abort())).toMatchObject({ ok: false, merged: true })
    expect(rec(b.id).package).toMatchObject({ mergedIn: true })
  }, 240_000)

  it.concurrent('两段之间记号没了：“正合着”的登记照样划掉，不会从此每次都说正在合', async ({ expect }) => {
    const { host, service, delivery, pid, mergeable, rec, click } = await rig()
    const b = await mergeable()
    expect(await service.withProjectLock(pid, () => delivery.mergeRefused(b.id, b.pkg))).toBe(true)
    await host.threads.update(b.id, t => ({ ...t, mergedAhead: undefined }))
    const done = await delivery.packMerged(rec(b.id))
    expect((Delivery as unknown as { checking: Map<string, unknown> }).checking.has(pid + '\n' + b.id)).toBe(false); expect(done).toBe('')
    expect((await click(b.id, 'Check')).output).toContain('有冲突，整包不写')
  }, 240_000)
})
