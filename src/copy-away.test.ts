/**
 * 已完成分支的副本：收走腾地方，再用到时照它的 git 分支建回来，核对过才给用（disk.ts 的 releaseDone、bringBack）。真 git、真 PowerShell。
 * 上一回做这件事又拿掉了，是因为 DSH 建副本不是一下子的事：建到一半留下的半个副本被当成好的，替分支提交时缺的文件都成了“删掉的”，出的包就是删掉项目里的全部文件。
 * 所以这里每一处会断的地方都断一次（DSH 被关掉 = 那一步之后再没有任何一步），重开以后照常用一遍，看包里是不是只有它改的。
 * 收走只清空，文件夹自己留着，建回来是插件在里面原地放（DSH 把“这个分支能写它的副本”记在文件夹上，换一个文件夹就写不进去了）；文件夹自己也没了的，才让 DSH 建在别处再挪过来。两条路各断一遍。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Delivery } from './delivery.js'
import { hooksFor } from './hooks.js'
import { log } from './log.js'
import { copyFolderId } from './prepare.js'
import { deleteSession, deleteWarnings, runWriteback, stateFor } from './routes.js'
import { setWorkRoot, ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadProject, ThreadRecord } from './types.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const signal = new AbortController().signal
const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const put = (dir: string, name: string, text: string) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text) }
const text = (dir: string, name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined
const DAY = 86_400_000
/** 永远等不到：照“DSH 在这里被关掉了”用，后面的代码一行都不会再跑。 */
const never = new Promise<never>(() => undefined)
/** 项目里 git 管的文件。 */
const TRACKED = ['.gitignore', 'app.txt', 'lib/a.txt', 'lib/b.txt']
/** 副本的文件夹现在什么样。“空的”就是收走以后的样子：文件夹自己留着，里面什么都没有。 */
const stateOf = (path: string): '没有' | '空的' | '半个' | '完整' => !existsSync(path) ? '没有' : !readdirSync(path).length ? '空的' : ['.git', ...TRACKED].every(f => existsSync(join(path, f))) ? '完整' : '半个'
let top = '', rigs = 0
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-away-')); process.env.DSH_HOME = join(top, 'home'); mkdirSync(join(top, 'home')); setWorkRoot(join(top, 'wr')); log.setDir(join(top, 'logs')) })
afterAll(async () => { await log.flush(); log.setDir(''); setWorkRoot(undefined); try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })
const logged = async () => { await log.flush(); return readdirSync(join(top, 'logs')).map(f => readFileSync(join(top, 'logs', f), 'utf8')).join('') }

/** 建副本做到哪一步被关掉（DSH 建在别处、插件在留着的空文件夹里放，都是这几步）：folder = 只有个空文件夹；killed = git worktree add 真的被杀在半路，它自己那把“正在建”的锁还在；registered = 登记了、一个文件还没放；half = 文件放了一半、索引还没写；done = 都放好了，还没核对。 */
type Stage = '' | 'folder' | 'killed' | 'registered' | 'half' | 'done'
const REAL_GIT = join(git('.', '--exec-path').trim(), 'git.exe')
const flat = (path: string) => path.replace(/\\/g, '/').toLowerCase()
/** 工作仓库里这个副本的 git 管理目录。 */
const adminsOf = (work: string, path: string) => {
  const root = join(work, '.git', 'worktrees')
  return (existsSync(root) ? readdirSync(root) : []).map(n => join(root, n)).filter((a) => { try { return flat(readFileSync(join(a, 'gitdir'), 'utf8').trim()) === flat(join(path, '.git')) } catch { return false } })
}
/** 真的起一个 git worktree add，它的锁还在、分支刚写上的那一刻杀掉。没赶上的收拾掉重来（只去掉登记和 .git，文件夹自己不换）。 */
async function killAdd(work: string, path: string, branch: string): Promise<void> {
  const admin = join(work, '.git', 'worktrees', basename(path))
  for (let i = 0; i < 60; i++) {
    const child = spawn(REAL_GIT, ['--work-tree', work, 'worktree', 'add', '--no-checkout', '--', path, branch], { cwd: work, stdio: 'ignore' }), over = new Promise(done => child.once('exit', done))
    // 不让出线程地盯着：从写上分支到去掉锁只有十几毫秒。进程自己没了就不盯了
    for (const until = Date.now() + 5000; Date.now() < until;) {
      try { if (readFileSync(join(admin, 'HEAD'), 'utf8').includes(branch)) break } catch { /* 还没写到 */ }
      try { process.kill(child.pid!, 0) } catch { break }
    }
    // 只拿自己手上的句柄杀，不按进程号杀：进程号会被系统重新发给别人
    child.kill()
    await over
    if (existsSync(join(admin, 'locked')) && existsSync(join(admin, 'HEAD'))) return
    rmSync(admin, { recursive: true, force: true }); rmSync(join(path, '.git'), { force: true }); mkdirSync(path, { recursive: true })
  }
  throw new Error('没能把 git worktree add 杀在半路')
}

/**
 * 每一项各用各的项目，可以同时跑。项目里 app.txt、lib/a.txt、lib/b.txt 是 git 管的；.env、deps/、made/ 被忽略规则挡着。
 * 文件夹没了的，照 DSH 的 worktrees.restore 一步步建（原处有东西就拒绝 → 去掉旧登记 → 建文件夹 → 登记、不放文件 → 放文件）；留着空文件夹的，插件自己跑 git worktree add。
 * 两条路用同一套开关：建不了、卡住、断在哪一步、建的时候别处出了什么事。
 */
async function rig(settings: Partial<ThreadProject> = {}) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(top, 'wr', basename(root)), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d, { recursive: true })
  put(live, '.gitignore', 'deps/\n.env\nmade/\n'); put(live, 'app.txt', 'v1\n'); put(live, 'lib/a.txt', 'a\n'); put(live, 'lib/b.txt', 'b\n'); put(live, '.env', 'KEY=用户的\n')
  const host: FakeHost = fakeHost(work)
  const world = {
    /** 让 DSH 建了几次、插件在留着的空文件夹里放了几次（没成的也算） */
    restores: 0, fills: 0,
    stage: '' as Stage, broken: '', missing: false, reached: () => undefined as void,
    /** 建副本卡住不回来。deaf：喊停也不理；polite：喊停就停下、报错 */
    hang: '' as '' | 'deaf' | 'polite',
    /** 每次建在哪里、收到的停止信号 */
    at: [] as string[], stops: [] as Array<AbortSignal | undefined>,
    /** 用户自己的 git 设置文件（只给这个项目的命令用） */
    gitConfig: '',
    /** 正建着的时候做这件事：during 还没动手，after 原地放的那条 git worktree add 跑完了、插件还没核对 */
    during: undefined as undefined | (() => unknown), after: undefined as undefined | (() => unknown),
  }
  /** 两条路动手之前都先过这里。 */
  const begin = async (path: string, stop?: AbortSignal) => {
    world.at.push(path); world.stops.push(stop)
    if (world.broken) throw new Error(world.broken)
    await world.during?.()
    if (world.hang === 'deaf') await never
    if (world.hang === 'polite') await new Promise<never>((_, no) => { stop?.addEventListener('abort', () => { no(new Error('worktree command aborted')) }, { once: true }) })
  }
  const entry = (path: string): string[] | undefined => git(work, 'worktree', 'list', '--porcelain').toLowerCase().split('\n\n').map(b => b.split('\n')).find(b => b[0] === 'worktree ' + flat(path))
  const registered = (path: string) => entry(path) !== undefined
  const known = (branch: string) => spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], { cwd: work }).status === 0
  /** 一步步建一个副本。做到 stage 就停在那里、返回 false：那一刻被关掉，磁盘上留下的就是这个样子。 */
  const make = async (path: string, branch: string, baseCommit: string, stage: Stage): Promise<boolean> => {
    mkdirSync(path, { recursive: true })
    if (stage === 'folder') return false
    if (stage === 'killed') { await killAdd(work, path, branch); return false }
    git(work, '--work-tree', work, 'worktree', 'add', '--no-checkout', ...known(branch) ? ['--', path, branch] : ['-b', branch, '--', path, baseCommit])
    if (stage === 'registered') return false
    // git 是先把文件一个个写出来，最后才写索引：断在中间，就是有几个文件、没有索引
    if (stage === 'half') { for (const f of TRACKED.slice(0, 2)) put(path, f, git(path, 'show', 'HEAD:' + f)); return false }
    git(path, '--work-tree', path, 'reset', '--hard', '-q', '--no-recurse-submodules', 'HEAD')
    return stage !== 'done'
  }
  const restore = async (_agent: unknown, req: { path: string; branch: string; baseCommit: string }, stop?: AbortSignal) => {
    world.restores++
    await begin(req.path, stop)
    if (existsSync(req.path)) throw new Error('worktree path already exists: ' + req.path)
    if (!flat(req.path).startsWith(flat(join(work, '.agents', 'worktrees')) + '/')) throw new Error('worktree restoration must use a canonical directory inside the configured pool of the source checkout root')
    const old = entry(req.path), stage = world.stage, exists = known(req.branch)
    if (old?.some(line => line === 'locked' || line.startsWith('locked '))) throw new Error('worktree is locked: ' + req.path)
    if (old) git(work, 'worktree', 'remove', '--', req.path)
    if (!await make(req.path, req.branch, req.baseCommit, stage)) { world.stage = ''; world.reached(); return never }
    return { path: req.path, branchRecreated: !exists }
  }
  ;(host.ctx as any).get = (name: string) => name === 'worktrees' ? world.missing ? {} : { restore } : undefined

  // “DSH 在这里被关掉”：登记写到某一笔、跑到某条命令的时候，这一步之后的代码再也不往下走
  let updateKill: { when: (before: ThreadRecord, after: ThreadRecord) => boolean; how: 'before' | 'after'; reached: () => void } | undefined
  let spawnKill: { when: (argv: string[]) => boolean; how: 'before' | 'after'; reached: () => void } | undefined
  const update = host.threads.update.bind(host.threads)
  let writes = 0
  host.threads.update = async (key: string, fn: (v: any) => any) => {
    const cur = host.threads.get(key)
    if (cur === undefined) return update(key, fn)
    const next = fn(cur), rule = updateKill
    if (next !== cur) writes++
    if (!rule || !rule.when(cur, next)) { const written = await update(key, () => next); seen.update?.(cur, next); return written }
    updateKill = undefined
    if (rule.how === 'after') await update(key, () => next)
    rule.reached()
    return never
  }
  const run = host.ctx.subprocess.spawn
  const commands: string[][] = [], seen: { command?: (argv: string[]) => void; update?: (before: ThreadRecord, after: ThreadRecord) => void } = {}
  host.ctx.subprocess.spawn = (spec: any) => {
    commands.push(spec.argv)
    seen.command?.(spec.argv)
    if (world.gitConfig) spec = { ...spec, env: { ...spec.env, GIT_CONFIG_GLOBAL: world.gitConfig } }
    const rule = spawnKill
    if (!rule || !rule.when(spec.argv)) return run(spec)
    spawnKill = undefined
    if (rule.how === 'before') { rule.reached(); return { collected: {}, done: never, terminate: () => undefined, waitForExit: async () => true } as never }
    const handle = run(spec)
    return { ...handle, done: handle.done.then(() => { rule.reached(); return never }) }
  }
  const kill = {
    /** 登记写到这一笔时被关掉。before：这一笔没写上；after：写上了，后面的再没做。 */
    update: (when: (before: ThreadRecord, after: ThreadRecord) => boolean, how: 'before' | 'after') => new Promise<void>((reached) => { updateKill = { when, how, reached } }),
    /** 跑到这条命令时被关掉。before：没跑；after：跑完了，后面的再没做。 */
    spawn: (when: (argv: string[]) => boolean, how: 'before' | 'after') => new Promise<void>((reached) => { spawnKill = { when, how, reached } }),
    /** 建副本建到这一步被关掉（DSH 建的、插件原地放的都算）。 */
    build: (stage: Stage) => new Promise<void>((reached) => { world.stage = stage; world.reached = reached }),
  }

  const boot = () => {
    const service = new ThreadsService(host.ctx, { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }, host.projects, host.threads)
    service.disk.settleMs = 0; service.roster.memo = { ids: [] }
    // “先回用户一句”要调模型，这里不考它
    service.quickReply = (() => undefined) as never
    // 插件在留着的空文件夹里放回来，第一条命令就是 git worktree add：也过那一套开关。不断在半路的，跑的就是它自己那条真命令
    const run = service.git.bind(service)
    service.git = async (policy, cwd, args, options) => {
      if (args[0] !== 'worktree' || args[1] !== 'add') return run(policy, cwd, args, options)
      world.fills++
      const [path, name] = args.slice(-2), stage = world.stage
      await begin(path, options?.signal)
      if (stage) { await make(path, name, 'main', stage); world.stage = ''; world.reached(); return never }
      const ran = await run(policy, cwd, args, options)
      await world.after?.()
      return ran
    }
    return service
  }
  const s = { service: boot() }
  /** 重开 DSH：内存里的都没了，登记和磁盘上的照旧。 */
  const restart = async () => { updateKill = spawnKill = undefined; world.stage = ''; s.service = boot(); await s.service.reconcile(); return s.service }
  const pid = (await s.service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  if (Object.keys(settings).length) await host.projects.update(pid, (p: ThreadProject) => ({ ...p, ...settings }))
  // 分支的名字每个项目都不一样：几项考题同时跑，日志写在一处，照名字找才不会找到别人的
  let n = 0
  const tag = 'k' + ++rigs
  const copyAt = (name: string) => join(work, '.agents', 'worktrees', 'thread', name)
  const t = (id: string): ThreadRecord => host.threads.get(id)!
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = tag + 'b' + ++n, wt = copyAt(name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString()
    const record: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: git(work, 'rev-parse', 'main').trim(), repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1000, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(record.id, record)
    return { id: name, wt }
  }
  /** 一个已完成的分支（用户点的“标记为已完成”）。 */
  const done = async (extra: Partial<ThreadRecord> = {}) => { const b = await branch(extra); await s.service.completeThread(t(b.id), 'user'); return b }
  /** 过了 days 天以后的那一次清理。同一个项目一天只清一遍，所以每次要比上一次晚一天以上。 */
  const tidy = async (days: number) => { await s.service.disk.sweep(Date.now() + days * DAY); await s.service.disk.idle() }
  /** 一个已完成、副本已经收走的分支：登记里记着，文件夹留着、是空的，工作仓库里没有它的登记。 */
  const away = async (days = 2) => { const b = await done(); await tidy(days); if (stateOf(b.wt) !== '空的' || registered(b.wt) || !t(b.id).copyAway) throw new Error('副本没收走'); return b }
  /** 收走以后，留着的空文件夹也没了（用户手动删的；以前的版本收走时本来就不留）：这时候才轮到 DSH 建在别处再挪过来。 */
  const bare = async (days = 2) => { const b = await away(days); rmdirSync(b.wt); return b }
  /** 副本文件夹没了（被人删了、以前的版本收的），登记里没有一笔。 */
  const lose = (b: { wt: string }) => { rmSync(b.wt, { recursive: true, force: true }); git(work, 'worktree', 'prune') }
  /** 发布过的那一版直接在副本原来的位置上建，建到一半被关掉：原处留下半个副本，登记里没有任何记号。 */
  const leave = async (b: { id: string; wt: string }, stage: Stage) => { lose(b); await make(b.wt, 'thread/' + b.id, t(b.id).baseCommit!, stage) }
  const head = (id: string) => git(work, 'rev-parse', 'thread/' + id).trim()
  /** 它的 git 分支上比起点少了哪些文件。 */
  const deleted = (id: string) => git(work, '-c', 'core.quotePath=false', 'diff', '--no-renames', '--diff-filter=D', '--name-only', `main...thread/${id}`).trim()
  /** 让 DSH 建了几次、在留着的空文件夹里放了几次。 */
  const builds = () => [world.restores, world.fills]
  /** 挪到一边还没删的、没建完的都在这几个文件夹里；都收拾干净了就是空的。 */
  const bins = () => ['_aside', '_released', '_new'].flatMap((bin) => { const at = join(work, '.agents', 'worktrees', bin); return existsSync(at) ? readdirSync(at).map(n => bin + '/' + n) : [] })
  const saves = () => git(work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/saved/').trim().split('\n').filter(Boolean)
  const tree = (id: string) => git(work, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'thread/' + id).trim().split('\n').sort()
  /** 这个分支的会话。step：它的一步，过每一步开始前的关口；返回放没放行、交给它的插件提示。 */
  const agentOf = (id: string) => {
    const events: Array<{ type: string; data: unknown }> = []
    const agent = { id: 's-' + id, status: 'running', ctx: {}, session: { id: 's-' + id, header: { cwd: work }, snapshotEvents: () => events } }
    const get = host.ctx.agents.get.bind(host.ctx.agents)
    ;(host.ctx.agents as any).get = (sid: string) => sid === agent.id ? agent : get(sid)
    const step = async (turn: number, stop = signal) => {
      const said = { id: 'm' + turn, role: 'user', content: [{ type: 'text', text: '接着做' }], source: { kind: 'user', rpcId: 'r' + turn } }
      const decision = await hooksFor(s.service.ctx, s.service).preStep({ agent: agent as never, signal: stop, turn, step: 1, messages: [said] }, async () => ({ kind: 'enter', messages: [said] })) as { kind: string; messages?: Array<{ content: Array<{ text: string }>; source: { kind: string } }> }
      if (decision.kind === 'enter') for (const m of decision.messages ?? []) events.push({ type: 'user/message', data: m })
      return { kind: decision.kind, notes: (decision.messages ?? []).filter(m => m.source.kind !== 'user').map(m => m.content.map(c => c.text).join('')) }
    }
    return { agent, step }
  }
  /**
   * 用户照常用它一遍：已完成的先重新启用，说一句话（过开工的关口），它改一个文件，交付。
   * 返回这次的包相对项目改了什么。副本要是半个的，这里就会多出一堆“删除”。
   */
  const useIt = async (b: { id: string; wt: string }, turn = 1) => {
    if (t(b.id).status === 'resolved') { const r = await s.service.reopenThread(t(b.id)); if (!r.ok) throw new Error(r.message) }
    const { agent, step } = agentOf(b.id), entered = await step(turn)
    if (entered.kind !== 'enter') throw new Error('这一步没放行：' + (t(b.id).failure ?? ''))
    agent.status = 'idle'
    put(b.wt, 'lib/a.txt', '这一轮改的\n')
    await new Delivery(s.service).deliver(b.id, summary, signal)
    return { changes: t(b.id).package!.changes!.map(c => c.type + ' ' + c.path).sort(), notes: entered.notes }
  }
  return { root, live, work, dl, host, s, pid, world, kill, restart, branch, done, away, bare, tidy, t, head, tree, agentOf, useIt, registered, commands, seen, writes: () => writes, lose, leave, deleted, saves, builds, bins }
}

type Rig = Awaited<ReturnType<typeof rig>>
type Branch = { id: string; wt: string }

describe.runIf(process.platform === 'win32')('已完成分支的副本：收走，再用到时建回来', () => {
  it.concurrent('用户亲手标成已完成：没交付的新建、修改、删除当场存进它的 git 分支，留一句话；收走、重新启用以后还是那个样子，删掉的不回来。自动收起的不存', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.branch(), auto = await r.branch()
    put(b.wt, 'app.txt', '改了没交付\n'); put(b.wt, 'new.txt', '新的\n'); rmSync(join(b.wt, 'lib/b.txt'))
    await s.service.completeThread(t(b.id), 'user'); await s.service.kept()
    const done = t(b.id)
    expect(done.doneNote).toBe('没交付的改动存下了（新增 1、修改 1、删除 1），重新启用时还是现在的样子。')
    expect([git(b.wt, 'status', '--porcelain').trim(), r.tree(b.id)]).toEqual(['', ['.gitignore', 'app.txt', 'lib/a.txt', 'new.txt']])
    // 界面上“已完成”那一行的灰字靠这一项
    expect(stateFor(s.service, 's-' + b.id).threads.find(x => x.id === b.id)).toMatchObject({ status: 'resolved', doneNote: done.doneNote })
    await r.tidy(2)
    expect([stateOf(b.wt), Boolean(t(b.id).copyAway)], '和它的 git 分支一个样了，照常收').toEqual(['空的', true])
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true, message: expect.not.stringContaining('不完整') })
    expect([text(b.wt, 'app.txt'), text(b.wt, 'new.txt'), existsSync(join(b.wt, 'lib/b.txt')), t(b.id).doneNote, git(b.wt, 'status', '--porcelain').trim()], '删掉的没回来').toEqual(['改了没交付\n', '新的\n', false, undefined, ''])
    // 一周没动静自动收起的（不是用户看着点的）不存：缺的文件到底是它删的还是副本坏了，这时候分不清
    rmSync(join(auto.wt, 'lib/b.txt'))
    await s.service.completeThread(t(auto.id), 'self'); await s.service.kept()
    expect([t(auto.id).doneNote, git(auto.wt, 'status', '--porcelain').trim()]).toEqual([undefined, 'D lib/b.txt'])
  }, 300_000)

  it.concurrent('已完成满一天才收；没提交的、新建的先替它提交，被忽略的文件不留。只是打开看不会建；重新启用照它的 git 分支放回来，一样不少，接着干、交付都对', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done(), other = await r.branch()
    put(b.wt, 'app.txt', '改了没提交\n'); put(b.wt, 'new/加的.txt', '新文件\n'); put(b.wt, 'deps/lib.js', '装的依赖\n')
    put(other.wt, 'mine.txt', '别的分支没提交的\n')
    const before = t(b.id).updatedAt
    await r.tidy(0.5)
    expect([stateOf(b.wt), t(b.id).copyAway], '还不到一天').toEqual(['完整', undefined])
    await r.tidy(2)
    expect([stateOf(b.wt), r.registered(b.wt), r.bins()], '清空了，文件夹自己留着').toEqual(['空的', false, []])
    expect(t(b.id)).toMatchObject({ status: 'resolved', copyAway: { head: r.head(b.id) }, updatedAt: before, worktreePath: b.wt })
    // 没提交的都在它的 git 分支里了；被忽略的（装的依赖）没有：界面上那行灰字就是这么写的
    expect([git(r.work, 'show', `thread/${b.id}:app.txt`), git(r.work, 'show', `thread/${b.id}:new/加的.txt`)]).toEqual(['改了没提交\n', '新文件\n'])
    expect(r.tree(b.id)).toEqual([...TRACKED, 'new/加的.txt'].sort())
    // 别的分支（没完成的）一点没动，登记里指着的副本照旧不收
    expect([text(other.wt, 'mine.txt'), t(other.id).copyAway, git(other.wt, 'status', '--porcelain').trim()]).toEqual(['别的分支没提交的\n', undefined, '?? mine.txt'])
    expect(await logged()).toMatch(new RegExp(`收走了 ${b.id} 的副本（已完成满一天，再用到它时会建回来）[\\s\\S]*?替它提交到了 thread/${b.id}`))
    // 界面：已完成的分支底下那行灰字靠这一项；只是打开来看，不会把副本建回来
    expect(stateFor(s.service, 's-' + b.id).threads.find(x => x.id === b.id)).toMatchObject({ status: 'resolved', copyAway: true })
    expect(stateFor(s.service, 'coordinator-session').threads.find(x => x.id === other.id)).not.toHaveProperty('copyAway')
    expect(await deleteWarnings(s.service, { threadId: b.id })).toEqual([])
    expect([r.builds(), stateOf(b.wt)]).toEqual([[0, 0], '空的'])
    // 重新启用：放回来、核对过，才回到空闲
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([r.builds(), t(b.id).status, t(b.id).copyAway, r.registered(b.wt), git(b.wt, 'status', '--porcelain')]).toEqual([[0, 1], 'working', undefined, true, ''])
    expect([text(b.wt, 'app.txt'), text(b.wt, 'new/加的.txt'), text(b.wt, 'lib/b.txt'), text(b.wt, 'deps/lib.js')]).toEqual(['改了没提交\n', '新文件\n', 'b\n', undefined])
    expect(stateFor(s.service, 's-' + b.id).threads.find(x => x.id === b.id)).not.toHaveProperty('copyAway')
    expect('copyAway' in t(b.id), '登记里那一笔连键一起去掉，和从来没收过的一个样').toBe(false)
    expect((await r.useIt(b)).changes).toEqual(['A new/加的.txt', 'M app.txt', 'M lib/a.txt'])
    expect(r.tree(b.id)).toEqual([...TRACKED, 'new/加的.txt'].sort())
    expect(r.builds(), '已经在原处的副本不会再建').toEqual([0, 1])
  }, 240_000)

  it.concurrent('收走、再放回来，从头到尾是同一个文件夹：DSH 记在它上面的“这个分支能写”一直在，放回来的每个文件都跟着有；空着的时候每天的清理不动它', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done(), folder = copyFolderId(b.wt), WHO = '*S-1-5-32-546'
    // 照 DSH 那样在文件夹上记一条权限（给谁不要紧，这里给 Guests），里面新写出来的文件都跟着有
    execFileSync('icacls', [b.wt, '/grant', `${WHO}:(OI)(CI)(M)`], { stdio: 'ignore' })
    const allowed = (path: string) => spawnSync('icacls', [path, '/findsid', WHO], { encoding: 'utf8' }).stdout.toLowerCase().includes(path.toLowerCase())
    for (const round of [1, 2]) {
      put(b.wt, 'lib/a.txt', `第 ${round} 回改的\n`)
      await r.tidy(4 * round - 2)
      expect([stateOf(b.wt), copyFolderId(b.wt), Boolean(t(b.id).copyAway)], '收走了').toEqual(['空的', folder, true])
      const writes = r.writes()
      await r.tidy(4 * round)
      expect([stateOf(b.wt), copyFolderId(b.wt), r.writes(), r.bins()], '空着的那个文件夹，下一次清理不动').toEqual(['空的', folder, writes, []])
      expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
      expect([stateOf(b.wt), copyFolderId(b.wt), t(b.id).copyAway, r.registered(b.wt), git(b.wt, 'status', '--porcelain'), text(b.wt, 'lib/a.txt')], '放回来了').toEqual(['完整', folder, undefined, true, '', `第 ${round} 回改的\n`])
      expect([b.wt, ...['.git', ...TRACKED].map(f => join(b.wt, f))].filter(path => !allowed(path)), '没有一个文件丢了权限').toEqual([])
      await s.service.completeThread(t(b.id), 'user')
    }
    expect(r.builds()).toEqual([0, 2])
  }, 240_000)

  it.concurrent('有一样东西说副本正用着、还要用，就不收；拿不准是不是它自己的、存不全的，也不收。每一样单独考', async ({ expect }) => {
    const r = await rig(), { s, t, host } = r, control = await r.done()
    const kept = new Map<string, { id: string; wt: string }>()
    /** 一个已完成的分支，副本里有没提交的东西，登记上再加一样“还用着”的记号。 */
    const state = async (why: string, patch: (x: ThreadRecord) => Partial<ThreadRecord> = () => ({})) => {
      const b = await r.done()
      put(b.wt, 'w.txt', '没提交的\n')
      await host.threads.update(b.id, (x: ThreadRecord) => ({ ...x, ...patch(x) }))
      kept.set(why, b)
      return b
    }
    const working = await r.branch(); put(working.wt, 'w.txt', '没提交的\n'); kept.set('没标成已完成', working)
    await state('完成还不到一天', () => ({ updatedAt: new Date(Date.now() + 1.5 * DAY).toISOString() }))
    await state('换基线换到一半', x => ({ moving: x.baseCommit }))
    await state('还有没合进副本的基线', x => ({ toMerge: [{ commit: x.baseCommit!, main: x.baseCommit! }] }))
    await state('撤销了写回、还没算回来', x => ({ package: { name: 'x', zipPath: join(r.dl, 'x.zip'), base: x.baseCommit!, head: x.baseCommit!, paths: [], undone: true } }))
    await state('插件替它合进来的还没出成包', x => ({ mergedAhead: { pkg: 'x', before: x.baseCommit!, head: x.baseCommit! } }))
    await state('上次退出时正做到一半', () => ({ pickUp: { midTurn: true } }))
    await state('重启后等着接上', () => ({ pickUp: { cutOff: true } }))
    await state('出错后等着到点再试', () => ({ pickUp: { retries: 1, retryAt: Date.now() + 30 * DAY } }))
    await state('登记里没记着起点，建不回来', () => ({ baseCommit: undefined }))
    // 正干着的、有话排着等它的
    const agents = new Map<string, unknown>(), get = host.ctx.agents.get.bind(host.ctx.agents)
    ;(host.ctx.agents as any).get = (id: string) => agents.get(id) ?? get(id)
    const running = await state('正在干活'), queued = await state('有话排着等它')
    agents.set('s-' + running.id, { id: 's-' + running.id, status: 'running', ctx: {}, session: { id: 's-' + running.id, header: {} } })
    agents.set('s-' + queued.id, { id: 's-' + queued.id, status: 'idle', ctx: {}, session: { id: 's-' + queued.id, header: {} }, inbox: { nextTurn: [{}] } })
    // 审查它的分支还没交结论
    const reviewer = await r.branch({ kind: 'research' })
    await state('审查它的分支还没交结论', () => ({ reviewedBy: reviewer.id }))
    // 插件正替它合着、准备命令正跑着（都只记在内存里）
    const merging = await state('插件正替它合着'), preparing = await state('准备命令正跑着')
    ;(Delivery as any).checking.set(r.pid + '\n' + merging.id, { stop: new AbortController(), taken: false })
    ;(s.service.prep as any).running.add(preparing.id)
    // 副本的样子不对：不在自己的分支上、合并到一半、里面另有一个 git 仓库、里面有 Word 开着文档时的临时文件（git 不收它）
    const detached = await state('副本不在它自己的分支上'); git(detached.wt, 'checkout', '-q', '--detach')
    const half = await state('副本合并到一半'); git(half.wt, 'merge', '-q', '--no-commit', '--no-ff', git(r.work, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', '旁边的一次提交').trim())
    const nest = await state('副本里另有一个 git 仓库'); mkdirSync(join(nest.wt, 'sub')); git(join(nest.wt, 'sub'), 'init', '-q'); put(join(nest.wt, 'sub'), 'inner.txt', '里面那个仓库的\n')
    git(join(nest.wt, 'sub'), 'add', '-A'); git(join(nest.wt, 'sub'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'inner')
    const office = await state('副本里有 git 不收的临时文件'); put(office.wt, '~$报告.docx', 'Word 的临时文件')
    // 认不准是它自己的：登记里还有别的分支也指着这个副本；登记的位置不在这个项目放副本的地方
    const shared = await state('别的分支也指着它'), twin = await r.branch()
    await host.threads.update(twin.id, (x: ThreadRecord) => ({ ...x, worktreePath: shared.wt }))
    const outside = join(r.root, '别处'); put(outside, 'mine.txt', '用户的\n')
    const elsewhere = await state('登记的位置不在放副本的地方'); await host.threads.update(elsewhere.id, (x: ThreadRecord) => ({ ...x, worktreePath: outside }))
    try { await r.tidy(2) } finally { (Delivery as any).checking.delete(r.pid + '\n' + merging.id) }
    // 没有这些记号的那一个收走了：说明这一遍确实清过
    expect([stateOf(control.wt), Boolean(t(control.id).copyAway)]).toEqual(['空的', true])
    for (const [why, b] of kept) {
      expect([why, existsSync(b.wt), t(b.id).copyAway, text(b.wt, 'w.txt')], why).toEqual([why, true, undefined, '没提交的\n'])
    }
    expect(text(outside, 'mine.txt')).toBe('用户的\n')
    // 照 resting 就不该动的：连“替它提交”都没做，分支上一个提交都没多
    for (const why of ['没标成已完成', '完成还不到一天', '换基线换到一半', '还有没合进副本的基线', '上次退出时正做到一半', '正在干活', '有话排着等它', '审查它的分支还没交结论', '插件正替它合着', '准备命令正跑着', '副本不在它自己的分支上', '副本合并到一半', '别的分支也指着它']) {
      expect(git(r.work, 'log', '--format=%s', `main..thread/${kept.get(why)!.id}`).trim(), why).toBe('')
    }
    const said = await logged()
    for (const line of [`${detached.id}：副本不在它自己的分支上，先不收`, `${half.id}：副本合并到一半，先不收`, `${nest.id}：副本里有嵌套的 git 仓库，存不进去，先不收`, `${office.id}：副本里还有 git 没收下的东西`, `没有收 ${shared.id} 的副本：登记里还有别的分支也指着它`, `没有收 ${elsewhere.id} 的副本：不在这个项目放副本的地方`]) expect(said).toContain(line)
  }, 300_000)

  it.concurrent('项目暂停、归档、讨论串在 DSH 里归档着、主线同步到一半、这个 DSH 没有建回来的接口、讨论串没打开：都不收；都没有了才收', async ({ expect }) => {
    const r = await rig(), { t, host } = r, b = await r.done()
    const still = () => [stateOf(b.wt), t(b.id).copyAway]
    await host.projects.update(r.pid, (p: ThreadProject) => ({ ...p, paused: true }))
    await r.tidy(2); expect(still(), '暂停').toEqual(['完整', undefined])
    await host.projects.update(r.pid, (p: ThreadProject) => ({ ...p, paused: undefined, archived: true }))
    await r.tidy(4); expect(still(), '归档').toEqual(['完整', undefined])
    await host.projects.update(r.pid, (p: ThreadProject) => ({ ...p, archived: undefined }))
    ;(host.ctx.workspaceRegistry as any).archivedSessionIds = ['coordinator-session']
    await r.tidy(5.5); expect(still(), '讨论串在 DSH 里归档着').toEqual(['完整', undefined])
    delete (host.ctx.workspaceRegistry as any).archivedSessionIds
    writeFileSync(join(r.work, '.git', 'tercet-dsh-syncing'), '')
    await r.tidy(7); expect(still(), '同步到一半').toEqual(['完整', undefined])
    rmSync(join(r.work, '.git', 'tercet-dsh-syncing'))
    r.world.missing = true
    await r.tidy(8.5); expect(still(), '没有建回来的接口').toEqual(['完整', undefined])
    expect(await logged()).toContain('这个 DSH 没有把副本建回来的接口（worktrees.restore），已完成分支的副本先都留着')
    r.world.missing = false
    const sessions = host.ctx.sessions.get.bind(host.ctx.sessions), agents = host.ctx.agents.get.bind(host.ctx.agents)
    ;(host.ctx.sessions as any).get = () => undefined; (host.ctx.agents as any).get = () => undefined
    try { await r.tidy(10) } finally { (host.ctx.sessions as any).get = sessions; (host.ctx.agents as any).get = agents }
    expect(still(), '讨论串没打开').toEqual(['完整', undefined])
    await r.tidy(12)
    expect([stateOf(b.wt), Boolean(t(b.id).copyAway)]).toEqual(['空的', true])
  }, 240_000)

  it.concurrent('副本里有东西正被别的程序开着、挪不走：已经挪开的放回去，登记里那一笔划掉，副本原样留着照常能用；等它停了下一次再收', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done(), folder = copyFolderId(b.wt)
    put(b.wt, 'w.txt', '没提交的\n')
    // 开着的是 lib：按名字排在它前面的（.git、app.txt）都已经挪开了，得放回来
    const busy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { cwd: join(b.wt, 'lib'), stdio: 'ignore' })
    try {
      await new Promise(done => setTimeout(done, 1500))
      await r.tidy(2)
      expect([stateOf(b.wt), t(b.id).copyAway, text(b.wt, 'w.txt'), r.registered(b.wt), git(b.wt, 'status', '--porcelain'), r.bins()]).toEqual(['完整', undefined, '没提交的\n', true, '', []])
      expect(await logged()).toContain(`${b.id}：副本里有文件正被别的程序开着，这次没收，下次再试`)
      // 照常能用：不用建
      expect(await s.service.disk.bringBack(b.id)).toBe('')
      expect(r.builds()).toEqual([0, 0])
    } finally { busy.kill(); await new Promise(done => busy.once('exit', done)) }
    await r.tidy(4)
    expect([stateOf(b.wt), copyFolderId(b.wt), Boolean(t(b.id).copyAway), git(r.work, 'show', `thread/${b.id}:w.txt`)]).toEqual(['空的', folder, true, '没提交的\n'])
  }, 240_000)

  it.concurrent('没有这一项以前的登记一个字都不动：没完成的、完成不到一天的、这个 DSH 建不回来的；副本好好的分支，用的时候不多跑一条命令、不多写一笔', async ({ expect }) => {
    const r = await rig(), { s, host } = r, working = await r.branch(), fresh = await r.done(), old = await r.done()
    put(working.wt, 'w.txt', 'x\n'); put(old.wt, 'w.txt', 'x\n')
    await host.threads.update(fresh.id, (x: ThreadRecord) => ({ ...x, updatedAt: new Date(Date.now() + 1.5 * DAY).toISOString() }))
    r.world.missing = true
    const before = JSON.stringify([...host.threads.entries()]), writes = r.writes()
    await r.tidy(2)
    expect(JSON.stringify([...host.threads.entries()])).toBe(before)
    expect(r.writes()).toBe(writes)
    expect(JSON.stringify([...host.threads.entries()])).not.toContain('copyAway')
    // 副本在原处、登记里没有那一笔：要用它的时候什么都不做
    r.world.missing = false
    const ran = r.commands.length
    for (const b of [working, fresh, old]) expect(await s.service.disk.bringBack(b.id)).toBe('')
    expect([r.commands.length, r.writes(), r.builds()]).toEqual([ran, writes, [0, 0]])
  }, 240_000)
})

/** 登记里记着“副本收走了”的时候，替分支提交、合并的每一条路都得拒绝，它的 git 分支一步都不能动。原处有没有文件夹、是不是半个，都一样。 */
async function refusesAll(r: Rig, b: Branch, expect: (value: unknown, message?: string) => any) {
  const { s, t } = r, delivery = new Delivery(s.service), before = r.head(b.id), record = JSON.stringify(t(b.id))
  expect(Boolean(t(b.id).copyAway), '登记里记着收走了').toBe(true)
  expect(s.service.prep.owes(t(b.id))).toBe(true)
  // 分支自己合主线、闲时换基线、开工时换基线、看副本里有没有没提交的
  await expect(delivery.mergeMain(b.id)).rejects.toThrow(/副本/)
  expect(await delivery.refresh(b.id, signal, { idle: true })).toEqual({ main: '', moved: false, changes: [], clash: [] })
  await expect(delivery.refresh(b.id, signal)).rejects.toThrow(/副本/)
  await expect(delivery.dirty(t(b.id))).rejects.toThrow(/副本收走了，还没建回来/)
  expect([r.head(b.id), JSON.stringify(t(b.id))], '它的 git 分支和登记都没动').toEqual([before, record])
}

describe.runIf(process.platform === 'win32')('收到一半、建到一半 DSH 被关掉：要么还是“收走了”，要么是核对过的副本，绝没有能照着提交的半个副本', () => {
  /** 收走副本的每一步：断在这一步，重开以后登记里有没有“收走了”那一笔、原处的文件夹什么样。after：断了以后把磁盘摆成那一刻的样子。 */
  const RELEASE: Array<{ at: string; arm: (r: Rig) => Promise<void>; after?: (r: Rig, b: Branch) => void; marked: boolean; folder: ReturnType<typeof stateOf> }> = [
    { at: '替它提交到一半（文件加进去了，提交还没做）', arm: r => r.kill.spawn(argv => argv.includes('收走副本前保存'), 'before'), marked: false, folder: '完整' },
    { at: '提交完了、核对过了，登记里“收走了”那一笔还没写上', arm: r => r.kill.update((a, b) => !a.copyAway && Boolean(b.copyAway), 'before'), marked: false, folder: '完整' },
    { at: '“收走了”写上了，里面的东西还没挪', arm: r => r.kill.update((a, b) => !a.copyAway && Boolean(b.copyAway), 'after'), marked: true, folder: '完整' },
    {
      at: '里面的东西挪到一半', arm: r => r.kill.update((a, b) => !a.copyAway && Boolean(b.copyAway), 'after'), marked: true, folder: '半个',
      after: (r, b) => { const to = join(r.work, '.agents', 'worktrees', '_aside', `${b.id}-${Date.now()}`); mkdirSync(to, { recursive: true }); for (const n of ['.git', '.gitignore', 'app.txt']) renameSync(join(b.wt, n), join(to, n)) },
    },
    { at: '里面的东西都挪走了，工作仓库里的登记还没去掉', arm: r => r.kill.spawn(argv => argv.some(a => a.startsWith('--work-tree=') && flat(a).includes('/_aside/')), 'after'), marked: true, folder: '空的' },
    { at: '登记去掉了，挪走的东西还没删', arm: r => new Promise<void>((reached) => { (r.s.service.disk as any).erase = () => { reached(); return never } }), marked: true, folder: '空的' },
  ]
  for (const k of RELEASE) {
    it.concurrent(`收副本时断在：${k.at}`, async ({ expect }) => {
      const r = await rig(), { s, t } = r, b = await r.done(), folder = copyFolderId(b.wt)
      put(b.wt, 'w.txt', '没提交的\n'); put(b.wt, 'deps/lib.js', '装的依赖\n')
      const hit = k.arm(r)
      void s.service.disk.sweep(Date.now() + 2 * DAY)
      await hit
      k.after?.(r, b)
      await r.restart()
      expect([Boolean(t(b.id).copyAway), stateOf(b.wt), t(b.id).status]).toEqual([k.marked, k.folder, 'resolved'])
      if (k.marked) await refusesAll(r, b, expect)
      // 重开以后用户照常用它
      const used = await r.useIt(b)
      expect(used.changes).toEqual(['A w.txt', 'M lib/a.txt'])
      expect(r.tree(b.id)).toEqual([...TRACKED, 'w.txt'].sort())
      expect([t(b.id).copyAway, text(b.wt, 'app.txt'), text(b.wt, 'lib/b.txt'), text(b.wt, 'w.txt')]).toEqual([undefined, 'v1\n', 'b\n', '没提交的\n'])
      // 还在原处的那个核对得上，就接着用，不重放；清空了的、只剩一半的才放。不管哪样，文件夹自己没换过
      expect([r.builds(), copyFolderId(b.wt)]).toEqual([[0, k.folder === '完整' ? 0 : 1], folder])
      expect(r.saves(), '它的分支上没有的东西一样都没有，不用另存；装的依赖也不能因为忽略规则先挪走了就混进去').toEqual([])
      // 挪到一边没删完的，下一次清理时删掉
      await s.service.disk.sweep(Date.now() + 4 * DAY); await s.service.disk.idle()
      expect(r.bins()).toEqual([])
      expect(stateOf(b.wt), '正用着的副本不收').toBe('完整')
    }, 300_000)
  }

  it.concurrent('收到一半（“收走了”写上了、文件夹还在）以后没人用它：下一次清理核对过那个文件夹，接着收完', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done()
    put(b.wt, 'w.txt', '没提交的\n')
    const hit = r.kill.update((a, c) => !a.copyAway && Boolean(c.copyAway), 'after')
    void s.service.disk.sweep(Date.now() + 2 * DAY)
    await hit
    await r.restart()
    expect([Boolean(t(b.id).copyAway), stateOf(b.wt)]).toEqual([true, '完整'])
    await r.tidy(4)
    expect([Boolean(t(b.id).copyAway), stateOf(b.wt), r.registered(b.wt), git(r.work, 'show', `thread/${b.id}:w.txt`)]).toEqual([true, '空的', false, '没提交的\n'])
    expect((await r.useIt(b)).changes).toEqual(['A w.txt', 'M lib/a.txt'])
  }, 300_000)

  const repairs = (argv: string[]) => argv.includes('worktree') && argv.includes('repair')
  /**
   * 把副本建回来的每一步。folder：断的那一刻原处的文件夹什么样；builds：重开以后照常用它，前后一共让 DSH 建了几次、在原处放了几次（已经完整、登记也对的，核对过就接着用）。
   * 留着空文件夹的（平常都是这样），插件在里面原地放，断在半路原处就是半个：靠登记里那一笔挡着。
   */
  const IN_PLACE = [
    { at: '路清好了，git worktree add 还没起', arm: (r: Rig) => r.kill.build('folder'), folder: '空的', builds: [0, 2] },
    { at: 'git worktree add 真的被杀在半路（它自己那把“正在建”的锁还在）', arm: (r: Rig) => r.kill.build('killed'), folder: '半个', builds: [0, 2] },
    { at: '登记了副本，一个文件都还没放', arm: (r: Rig) => r.kill.build('registered'), folder: '半个', builds: [0, 2] },
    { at: '文件放到一半', arm: (r: Rig) => r.kill.build('half'), folder: '半个', builds: [0, 2] },
    { at: '都放好了，还没核对', arm: (r: Rig) => r.kill.build('done'), folder: '完整', builds: [0, 1] },
    { at: '核对过了，那一笔正要划掉', arm: (r: Rig) => r.kill.update((a, b) => Boolean(a.copyAway) && !b.copyAway, 'before'), folder: '完整', builds: [0, 1] },
  ]
  /** 文件夹自己也没了的，DSH 建在别处（_new），核对过了才整个挪到原来的位置：原来的位置上有文件夹，就一定是完整的。 */
  const ELSEWHERE = [
    { at: 'DSH 只建了个空文件夹', arm: (r: Rig) => r.kill.build('folder'), folder: '没有', builds: [2, 0] },
    { at: 'git worktree add 真的被杀在半路（它自己那把“正在建”的锁还在）', arm: (r: Rig) => r.kill.build('killed'), folder: '没有', builds: [2, 0] },
    { at: 'DSH 登记了副本，一个文件都还没放', arm: (r: Rig) => r.kill.build('registered'), folder: '没有', builds: [2, 0] },
    { at: 'DSH 文件放到一半', arm: (r: Rig) => r.kill.build('half'), folder: '没有', builds: [2, 0] },
    { at: 'DSH 都放好了，插件还没核对', arm: (r: Rig) => r.kill.build('done'), folder: '没有', builds: [2, 0] },
    // 工作仓库不认得挪过来的这一个：清空，在原处重放
    { at: '核对过、挪到原来的位置了，工作仓库里的登记还没跟着改', arm: (r: Rig) => r.kill.spawn(repairs, 'before'), folder: '完整', builds: [1, 1] },
    { at: '登记也改好了，还没划掉那一笔', arm: (r: Rig) => r.kill.spawn(repairs, 'after'), folder: '完整', builds: [1, 0] },
    { at: '那一笔正要划掉', arm: (r: Rig) => r.kill.update((a, b) => Boolean(a.copyAway) && !b.copyAway, 'before'), folder: '完整', builds: [1, 0] },
  ]
  for (const k of [...IN_PLACE.map(x => ({ ...x, kept: true })), ...ELSEWHERE.map(x => ({ ...x, kept: false }))]) {
    it.concurrent(`${k.kept ? '在留着的空文件夹里放回来' : '文件夹自己也没了，建回来'}时断在：${k.at}`, async ({ expect }) => {
      const r = await rig(), { s, t } = r, b = await (k.kept ? r.away() : r.bare()), tip = r.head(b.id), folder = copyFolderId(b.wt)
      const hit = k.arm(r)
      void s.service.reopenThread(t(b.id))
      await hit
      await r.restart()
      // 断的那一刻：登记还记着“收走了”，还是“已完成”。原处的文件夹不管长什么样，都没有一条路能照它提交
      expect([Boolean(t(b.id).copyAway), stateOf(b.wt), t(b.id).status]).toEqual([true, k.folder, 'resolved'])
      if (k.kept) expect(flat(r.world.at[0])).toBe(flat(b.wt)); else expect(flat(r.world.at[0])).toContain('/.agents/worktrees/_new/')
      await refusesAll(r, b, expect)
      const used = await r.useIt(b)
      expect(used.changes, '包里只有它这一轮改的那一个文件，没有一个“删除”').toEqual(['M lib/a.txt'])
      expect(r.tree(b.id)).toEqual(TRACKED)
      expect([t(b.id).copyAway, r.builds(), r.head(b.id) === tip]).toEqual([undefined, k.builds, false])
      if (k.kept) expect(copyFolderId(b.wt), '文件夹自己没换过').toBe(folder)
      expect(git(r.work, 'log', '--format=%s', `${tip}..thread/${b.id}`).trim().split('\n'), '它的分支上只多了这一轮交付的那一个提交').toHaveLength(1)
      // 半个副本里没有它的分支上没有的东西：什么都不用另存
      expect(r.saves()).toEqual([])
      // 没建完的那一个连同它在工作仓库里的登记都收拾掉了，只剩用着的这一个
      await s.service.disk.idle()
      expect([r.bins(), adminsOf(r.work, b.wt).length, readdirSync(join(r.work, '.git', 'worktrees')).length]).toEqual([[], 1, 1])
    }, 300_000)
  }

  it.concurrent('副本不在了、登记里又没记着（别人删的、以前的版本收的）：先记下“不能用”再建；记完就断、收拾半个副本到一半又断，重开以后都接得上', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done()
    rmSync(b.wt, { recursive: true, force: true }); git(r.work, 'worktree', 'prune')
    // ① 先记下再动手：记完就断
    let hit = r.kill.update((a, c) => !a.copyAway && Boolean(c.copyAway), 'after')
    void s.service.reopenThread(t(b.id))
    await hit
    await r.restart()
    expect([t(b.id).copyAway, existsSync(b.wt), r.world.restores]).toEqual([{ head: r.head(b.id) }, false, 0])
    await refusesAll(r, b, expect)
    // ② 这回 DSH 文件放到一半断了
    hit = r.kill.build('half')
    void s.service.reopenThread(t(b.id))
    await hit
    await r.restart()
    // ③ 再来：把没建完的那一个挪走以后、去掉它的登记之前又断了
    hit = r.kill.spawn(argv => argv.includes('worktree') && argv.includes('remove'), 'before')
    void s.service.reopenThread(t(b.id))
    await hit
    await r.restart()
    expect([Boolean(t(b.id).copyAway), existsSync(b.wt), existsSync(r.world.at[0]), r.registered(r.world.at[0])]).toEqual([true, false, false, true])
    await refusesAll(r, b, expect)
    expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
    expect([r.tree(b.id), t(b.id).copyAway]).toEqual([TRACKED, undefined])
  }, 300_000)

  it.concurrent('原样重演上一回出事的那一幕：重新启用时副本建到一半 DSH 被关掉，重开后再点重新启用、接着干、交付——包里不能出现“删除”', async ({ expect }) => {
    const r = await rig(), { t } = r, b = await r.done()
    // 发布过的那一版直接建在原来的位置上，登记里什么都不记
    await r.leave(b, 'registered')
    await r.restart()
    // 这时候原处有个文件夹、工作仓库也认得它，里面一个文件都没有：照它提交，就是“删掉项目里的全部文件”
    expect([existsSync(b.wt), r.registered(b.wt), readdirSync(b.wt), t(b.id).copyAway]).toEqual([true, true, ['.git'], undefined])
    const used = await r.useIt(b)
    expect(used.changes).toEqual(['M lib/a.txt'])
    expect(t(b.id).package!.changes!.filter(c => c.type === 'D')).toEqual([])
    expect(r.tree(b.id)).toEqual(TRACKED)
  }, 300_000)

  it.concurrent('登记里记着收走了、原处却有半个副本（换回过旧版，旧版直接在原处建、建到一半被关掉）：清理时挪走，不照它提交；再用到它时照分支建回来', async ({ expect }) => {
    const r = await rig(), { t } = r, b = await r.away(), tip = r.head(b.id)
    await r.leave(b, 'half')
    expect(readdirSync(b.wt).sort()).toEqual(['.git', ...TRACKED.slice(0, 2)].sort())
    await r.tidy(4)
    expect([stateOf(b.wt), r.registered(b.wt), Boolean(t(b.id).copyAway), r.head(b.id)]).toEqual(['空的', false, true, tip])
    expect(git(r.work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/saved/').trim()).toBe('')
    expect(await logged()).toContain(`${b.id}：原来的位置上是一个不完整、或者和它的 git 分支对不上的副本`)
    expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('建不回来：看得见、不伤东西；建得回来了再说一句就好', () => {
  it.concurrent('副本建不了、原处还留着半个：重新启用没成、还是“已完成”；让它开工、交付、重新出包、插件自己合，都不放行，原因写在分支上，它的 git 分支一步没动', async ({ expect }) => {
    const r = await rig(), { s, t, host } = r, b = await r.branch()
    const escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
    process.on('unhandledRejection', onEscape)
    try {
      // 它交过一版，然后标成已完成、副本收走
      put(b.wt, 'app.txt', 'v2\n')
      await new Delivery(s.service).deliver(b.id, summary, signal)
      const pkg = t(b.id).package!.name
      await s.service.completeThread(t(b.id), 'user'); await r.tidy(2)
      await r.leave(b, 'half')
      r.world.broken = '现在建不了副本'
      const tip = r.head(b.id), delivery = new Delivery(s.service)
      await refusesAll(r, b, expect)
      // 重新启用：没成，什么都没变
      const again = await s.service.reopenThread(t(b.id))
      expect(again).toEqual({ ok: false, message: `「${b.id}」的副本现在用不了，没能建回来（现在建不了副本）。` })
      expect([t(b.id).status, Boolean(t(b.id).copyAway), stateOf(b.wt)], '半个副本已经挪走，登记照旧').toEqual(['resolved', true, '空的'])
      // 中控照用户的话撤销、重新出包这类不经过“重新启用”的路：状态不是“已完成”了，副本还是没回来
      await host.threads.update(b.id, (x: ThreadRecord) => ({ ...x, status: 'packaged', resolvedFrom: undefined }))
      await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow('没能建回来（现在建不了副本）。建回来之前这个分支不开工；再跟它说一句，插件就再试一次。')
      await expect(delivery.repackage(b.id, signal)).rejects.toThrow('没能建回来')
      // 写回被拒、插件想自己合：副本不在，不合
      expect(await s.service.withProjectLock(r.pid, () => delivery.mergeRefused(b.id, pkg))).toBe(false)
      // 用户对它说话：这一步不放行，原因写在分支上（和“卡住了”摆在同一个地方），手上那一版留着
      const { step } = r.agentOf(b.id)
      expect((await step(1)).kind).toBe('reject')
      expect(t(b.id)).toMatchObject({ status: 'waiting-user', askedFrom: 'packaged', failure: `卡住了：「${b.id}」的副本现在用不了，没能建回来（现在建不了副本）。建回来之前这个分支不开工；再跟它说一句，插件就再试一次。` })
      expect([t(b.id).package!.name, r.head(b.id), Boolean(t(b.id).copyAway), t(b.id).package!.mergeTried]).toEqual([pkg, tip, true, undefined])
      // 一次用一次试，不自己一遍遍重来
      const tries = r.builds()
      await new Promise(done => setTimeout(done, 300))
      expect(r.builds()).toEqual(tries)
      // 建得了了：再跟它说一句就建回来，接着干
      r.world.broken = ''
      expect((await step(2)).kind).toBe('enter')
      expect([t(b.id).copyAway, t(b.id).status, text(b.wt, 'app.txt'), git(b.wt, 'status', '--porcelain')]).toEqual([undefined, 'packaged', 'v2\n', ''])
      await new Promise(done => setTimeout(done, 200))
      expect(escaped).toEqual([])
      // 重新启用、交付、重新出包、开工各试了一次：一次最多记一行（一分钟里同样的失败，日志只记头一行）
      const lines = (await logged()).split(`${b.id}：副本没能建回来，登记照旧记着它不能用`).length - 1
      expect([lines >= 1, lines <= 4]).toEqual([true, true])
    } finally { process.off('unhandledRejection', onEscape) }
  }, 300_000)

  it.concurrent('“文件夹在”不算数：登记记着收走了的时候，原处的文件夹要和它的 git 分支一模一样才接着用；少一个文件、多一个文件、没停在分支上、没有登记，都挪走重建', async ({ expect }) => {
    const r = await rig(), { s, t } = r
    let days = 0
    /** 一个副本已经收走的分支，原处由 make 摆出一个文件夹；返回要用它时在原处重放了几次。 */
    const shape = async (make: (b: { id: string; wt: string }) => void) => {
      const b = await r.away(days += 2), folder = copyFolderId(b.wt)
      make(b)
      const before = r.world.fills
      expect(await s.service.disk.bringBack(b.id)).toBe('')
      expect([t(b.id).copyAway, r.registered(b.wt), git(b.wt, 'status', '--porcelain'), stateOf(b.wt), copyFolderId(b.wt)], '用之前一定是核对过的，文件夹还是那一个').toEqual([undefined, true, '', '完整', folder])
      return { b, rebuilt: r.world.fills - before }
    }
    const whole = (b: { id: string; wt: string }) => { git(r.work, 'worktree', 'add', '-q', b.wt, 'thread/' + b.id) }
    expect((await shape(whole)).rebuilt, '一模一样：接着用').toBe(0)
    // 分支往前走过（旧版在里面干过活、提交过），副本跟着在最新的提交上、干干净净：也是一模一样
    const ahead = await shape((b) => { whole(b); put(b.wt, 'later.txt', '后来加的\n'); git(b.wt, 'add', '-A'); git(b.wt, 'commit', '-qm', '后来的提交') })
    expect([ahead.rebuilt, text(ahead.b.wt, 'later.txt')]).toEqual([0, '后来加的\n'])
    expect(await logged()).toContain(`${ahead.b.id}：副本收走以后它的 git 分支动过，以现在的为准`)
    expect((await shape((b) => { whole(b); rmSync(join(b.wt, 'lib', 'b.txt')) })).rebuilt, '索引是全的，少了一个文件').toBe(1)
    const more = await shape((b) => { whole(b); put(b.wt, '多的.txt', '多出来的\n') })
    expect([more.rebuilt, text(more.b.wt, '多的.txt'), git(r.work, 'show', `${t(more.b.id).savedAside}:多的.txt`)], '多出来的另存着，不在建回来的副本里').toEqual([1, undefined, '多出来的\n'])
    expect((await shape((b) => { whole(b); git(b.wt, 'checkout', '-q', '--detach') })).rebuilt, '没停在自己的分支上').toBe(1)
    expect((await shape((b) => { mkdirSync(b.wt, { recursive: true }); for (const f of TRACKED) put(b.wt, f, git(r.work, 'show', `thread/${b.id}:${f}`)) })).rebuilt, '文件都在，工作仓库不认得它').toBe(1)
    expect(r.world.restores).toBe(0)
  }, 300_000)

  it.concurrent('它的 git 分支不在了：不建（它做过的都在那个分支里，从起点另开一个不是它），说清楚；被停下的也不算建好了', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away(), c = await r.away(4)
    git(r.work, 'branch', '-q', '-D', 'thread/' + b.id)
    expect(await s.service.reopenThread(t(b.id))).toEqual({ ok: false, message: `「${b.id}」的副本现在用不了，没能建回来（它的 git 分支 thread/${b.id} 不在了）。` })
    expect([stateOf(b.wt), r.builds(), t(b.id).status, Boolean(t(b.id).copyAway)]).toEqual(['空的', [0, 0], 'resolved', true])
    expect(spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/thread/' + b.id], { cwd: r.work }).status).not.toBe(0)
    // 还没轮到就被停下
    const stop = new AbortController(); stop.abort()
    expect(await s.service.reopenThread(t(c.id), stop.signal)).toMatchObject({ ok: false, message: expect.stringContaining('被停下了') })
    expect([stateOf(c.wt), t(c.id).status, Boolean(t(c.id).copyAway)]).toEqual(['空的', 'resolved', true])
    expect(await s.service.reopenThread(t(c.id))).toMatchObject({ ok: true })
  }, 240_000)

  it.concurrent('原处的文件夹里有它的 git 分支上没有的东西：不照它提交，另存一份，建回来以后开工时告诉它去哪里取', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away(), tip = r.head(b.id)
    // 登记记着收走了，原处却有一个用过的副本（比如换回过没有这一项的旧版，旧版照老办法建回来、干过活）
    git(r.work, 'worktree', 'add', '-q', b.wt, 'thread/' + b.id)
    put(b.wt, 'extra/新写的.txt', '还没提交的活\n'); put(b.wt, 'app.txt', '改到一半\n'); rmSync(join(b.wt, 'lib', 'b.txt'))
    await refusesAll(r, b, expect)
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    // 建回来的是分支的样子，一样不少；多出来的另存着，分支没动
    expect([text(b.wt, 'app.txt'), text(b.wt, 'lib/b.txt'), text(b.wt, 'extra/新写的.txt'), r.head(b.id), t(b.id).copyAway]).toEqual(['v1\n', 'b\n', undefined, tip, undefined])
    const saved = t(b.id).savedAside!
    expect([git(r.work, 'show', `${saved}:extra/新写的.txt`), git(r.work, 'show', `${saved}:app.txt`), git(r.work, 'show', `${saved}:lib/b.txt`)], '缺的文件不算删掉的').toEqual(['还没提交的活\n', '改到一半\n', 'b\n'])
    expect(git(r.work, 'for-each-ref', '--format=%(objectname)', 'refs/tercet-dsh/saved/').trim()).toBe(saved)
    const { step } = r.agentOf(b.id), entered = await step(1)
    expect(entered.kind).toBe('enter')
    expect(entered.notes.join('\n')).toContain(`git diff HEAD ${saved.slice(0, 12)} --stat`)
    expect(t(b.id).savedAside).toBeUndefined()
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('副本收走以后照常能做的事', () => {
  it.concurrent('新副本要带的本地文件、准备命令：建回来的副本再做一遍（被忽略的文件收走时没留）', async ({ expect }) => {
    const r = await rig({ copyFiles: ['.env'], copySetup: 'New-Item -ItemType Directory -Force made | Out-Null; Add-Content -LiteralPath made/ran.txt -Value ran' }), { s, t } = r
    const b = await r.branch()
    const setups = () => r.commands.filter(argv => argv.includes('-Command') && argv.some(a => a.includes('made/ran.txt'))).length
    await s.service.prep.ensure(b.id, signal)
    expect([text(b.wt, '.env'), text(b.wt, 'made/ran.txt')?.trim(), setups(), t(b.id).copyPrep]).toEqual(['KEY=用户的\n', 'ran', 1, { dir: copyFolderId(b.wt), step: 'done' }])
    await s.service.completeThread(t(b.id), 'user')
    await r.tidy(2)
    expect([stateOf(b.wt), Boolean(t(b.id).copyAway)]).toEqual(['空的', true])
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([text(b.wt, 'app.txt'), text(b.wt, '.env'), existsSync(join(b.wt, 'made'))], '建回来的副本里只有 git 管的').toEqual(['v1\n', undefined, false])
    const { step } = r.agentOf(b.id)
    expect((await step(1)).kind).toBe('enter')
    expect([text(b.wt, '.env'), text(b.wt, 'made/ran.txt')?.trim(), setups(), t(b.id).copyPrep]).toEqual(['KEY=用户的\n', 'ran', 2, { dir: copyFolderId(b.wt), step: 'done' }])
  }, 300_000)

  it.concurrent('写回过的分支副本收走以后照样能撤销（撤销用不着副本）；撤销完它不再是“已完成”，副本这就建回来，撤销掉的改动还是它的，能再交、再写回', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.branch()
    put(b.wt, 'app.txt', 'v2\n'); put(b.wt, 'new.txt', '新的\n')
    await new Delivery(s.service).deliver(b.id, summary, signal)
    expect(await runWriteback(s.service, b.id, 'Apply')).toMatchObject({ ok: true, status: 'written-back' })
    await s.service.withProjectLock(r.pid, async () => undefined) // 写回后会在后台先换好基线，等它做完再往下
    await s.service.completeThread(t(b.id), 'user')
    await r.tidy(2)
    expect([stateOf(b.wt), Boolean(t(b.id).copyAway), text(r.live, 'app.txt')]).toEqual(['空的', true, 'v2\n'])
    // 中控照用户的话撤销（已完成的分支在界面上没有撤销的按钮）
    expect(await runWriteback(s.service, b.id, 'Undo')).toMatchObject({ ok: true, status: 'packaged' })
    expect([text(r.live, 'app.txt'), text(r.live, 'new.txt')]).toEqual(['v1\n', undefined])
    // 撤销的那一下副本还收着（没用到它）；撤销完它成了“包已出”，不等人叫就建回来（在后台，等它建完再看）
    while (t(b.id).copyAway) await new Promise(done => setTimeout(done, 50))
    expect([stateOf(b.wt), t(b.id).copyAway, r.builds(), git(b.wt, 'status', '--porcelain'), t(b.id).toMerge?.length]).toEqual(['完整', undefined, [0, 1], '', 1])
    // 再跟它说话：撤销留下的基线照常合进去，不用再建
    const used = await r.useIt(b)
    expect([r.builds(), t(b.id).copyAway]).toEqual([[0, 1], undefined])
    expect(used.changes).toEqual(['A new.txt', 'M app.txt', 'M lib/a.txt'])
    expect(await runWriteback(s.service, b.id, 'Apply')).toMatchObject({ ok: true })
    expect([text(r.live, 'app.txt'), text(r.live, 'new.txt'), text(r.live, 'lib/a.txt'), text(r.live, 'lib/b.txt')]).toEqual(['v2\n', '新的\n', '这一轮改的\n', 'b\n'])
  }, 300_000)

  it.concurrent('撤销以后副本一时建不回来：撤销照样算数，没有哪一步的失败没人接；它开工时再试，建回来接着干', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.branch()
    const escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
    process.on('unhandledRejection', onEscape)
    try {
      put(b.wt, 'app.txt', 'v2\n')
      await new Delivery(s.service).deliver(b.id, summary, signal)
      expect(await runWriteback(s.service, b.id, 'Apply')).toMatchObject({ ok: true })
      await s.service.withProjectLock(r.pid, async () => undefined)
      await s.service.completeThread(t(b.id), 'user'); await r.tidy(2)
      r.world.broken = '现在建不了副本'
      expect(await runWriteback(s.service, b.id, 'Undo')).toMatchObject({ ok: true, status: 'packaged' })
      await s.service.withProjectLock(r.pid, async () => undefined)
      await new Promise(done => setTimeout(done, 200))
      expect([text(r.live, 'app.txt'), t(b.id).status, stateOf(b.wt), Boolean(t(b.id).copyAway), r.builds(), escaped]).toEqual(['v1\n', 'packaged', '空的', true, [0, 1], []])
      r.world.broken = ''
      expect((await r.useIt(b)).changes).toEqual(['M app.txt', 'M lib/a.txt'])
      expect([r.builds(), t(b.id).copyAway]).toEqual([[0, 2], undefined])
    } finally { process.off('unhandledRejection', onEscape) }
  }, 300_000)

  it.concurrent('登记里没记着收走、又没标成已完成的分支，文件夹不见了（被人删了）：和以前一样，它开工时插件不替它建，登记一个字不动；标成已完成再重新启用才建，建回来是核对过的。中控让副本收着的分支重新出包：先建回来', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.branch(), c = await r.branch()
    rmSync(b.wt, { recursive: true, force: true }); git(r.work, 'worktree', 'prune')
    const before = JSON.stringify(t(b.id)), writes = r.writes()
    expect(await s.service.disk.bringBack(b.id)).toBe('')
    expect(await s.service.prep.ensure(b.id, signal)).toBeUndefined()
    expect([existsSync(b.wt), r.builds(), JSON.stringify(t(b.id)), r.writes()]).toEqual([false, [0, 0], before, writes])
    await s.service.completeThread(t(b.id), 'user')
    expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
    expect([r.builds(), 'copyAway' in t(b.id), r.tree(b.id)]).toEqual([[1, 0], false, TRACKED])
    // 交过一版的分支标成已完成、副本收走；撤销之类让它不再是“已完成”以后，中控让它重新出包
    put(c.wt, 'app.txt', 'v2\n')
    await new Delivery(s.service).deliver(c.id, summary, signal)
    const first = t(c.id).package!.name
    await s.service.completeThread(t(c.id), 'user'); await r.tidy(2)
    expect([stateOf(c.wt), Boolean(t(c.id).copyAway)]).toEqual(['空的', true])
    await r.host.threads.update(c.id, (x: ThreadRecord) => ({ ...x, status: 'packaged', resolvedFrom: undefined }))
    await new Delivery(s.service).repackage(c.id, signal)
    expect([r.builds(), 'copyAway' in t(c.id), t(c.id).package!.name === first, t(c.id).package!.paths, git(c.wt, 'status', '--porcelain')]).toEqual([[1, 1], false, false, ['app.txt'], ''])
  }, 300_000)

  it.concurrent('两处同时要用它、正收着的时候要用它：只建一次，不会一边收一边用', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away()
    const got = await Promise.all([s.service.disk.bringBack(b.id), s.service.disk.bringBack(b.id), s.service.reopenThread(t(b.id))])
    expect([got, r.builds(), t(b.id).copyAway]).toEqual([['', '', { ok: true, message: `「${b.id}」已重新启用，可以继续发消息了。` }], [0, 1], undefined])
    // 正替它提交、准备收走的那几秒里，用户点了“重新启用”
    const c = await r.done()
    put(c.wt, 'w.txt', '没提交的\n')
    let reopened: Promise<{ ok: boolean }> | undefined
    r.seen.command = (argv) => { if (!reopened && argv.includes('收走副本前保存')) reopened = s.service.reopenThread(t(c.id)) }
    try { await r.tidy(4) } finally { r.seen.command = undefined }
    expect(await reopened).toMatchObject({ ok: true })
    expect([t(c.id).status, t(c.id).copyAway, existsSync(c.wt), text(c.wt, 'w.txt'), git(c.wt, 'status', '--porcelain')]).toEqual(['working', undefined, true, '没提交的\n', ''])
  }, 300_000)

  it.concurrent('删掉副本已经收走的分支：照常删；原处留着半个副本的，不照它提交，它的 git 分支一步没动', async ({ expect }) => {
    const r = await rig(), { s, t, host } = r, gone = await r.away(), half = await r.away(4)
    await r.leave(half, 'half')
    const tips = [r.head(gone.id), r.head(half.id)]
    for (const b of [gone, half]) await deleteSession(s.service, 's-' + b.id)
    await s.service.disk.idle()
    expect([host.threads.get(gone.id), host.threads.get(half.id), existsSync(gone.wt), existsSync(half.wt), r.registered(half.wt)]).toEqual([undefined, undefined, false, false, false])
    expect([r.head(gone.id), r.head(half.id)]).toEqual(tips)
    expect(r.tree(half.id)).toEqual(TRACKED)
    expect(await logged()).toMatch(new RegExp(`收走了 ${half.id} 的副本（分支已删除）[\\s\\S]*?没有替它提交`))
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('登记里没有记号的副本：完不完整由替它提交的那一处自己看，看不出完整的绝不照它提交', () => {
  const wipe = (b: Branch, keep: string[] = []) => { for (const n of readdirSync(b.wt)) if (!keep.includes(n)) rmSync(join(b.wt, n), { recursive: true, force: true }) }
  /** 原来的位置上留着什么：前四种是发布过的旧版建到一半被关掉（它直接建在原处），后三种是人动过。 */
  const SHAPES: Array<{ what: string; set: (r: Rig, b: Branch) => unknown }> = [
    { what: 'DSH 只建了个空文件夹', set: (r, b) => r.leave(b, 'folder') },
    { what: 'git worktree add 被杀在半路', set: (r, b) => r.leave(b, 'killed') },
    { what: '登记了副本，一个文件都还没放', set: (r, b) => r.leave(b, 'registered') },
    { what: '文件放到一半', set: (r, b) => r.leave(b, 'half') },
    { what: '用户把里面的东西全删了，只剩个空文件夹', set: (_r, b) => wipe(b) },
    { what: '用户把里面的文件全删了，.git 还在', set: (_r, b) => wipe(b, ['.git']) },
    { what: '用户删了其中两个文件', set: (_r, b) => { rmSync(join(b.wt, 'app.txt')); rmSync(join(b.wt, 'lib', 'b.txt')) } },
  ]
  for (const k of SHAPES) {
    it.concurrent(`${k.what}：满一天的清理不提交、不收、原样留着；清理过没有都一样，重新启用时另存一份、照它的 git 分支重建，包里只有它改的`, async ({ expect }) => {
      const r = await rig(), { t, s } = r, swept = await r.done(), direct = await r.done()
      for (const b of [swept, direct]) { await k.set(r, b); put(b.wt, 'mine.txt', '没提交的新文件\n') }
      const use = async (b: Branch) => {
        const used = await r.useIt(b)
        expect([used.changes, r.tree(b.id), r.deleted(b.id)], '包里、它的 git 分支上都没有一个“删除”').toEqual([['M lib/a.txt'], TRACKED, ''])
        expect([t(b.id).copyAway, r.registered(b.wt), adminsOf(r.work, b.wt).length, text(b.wt, 'app.txt'), text(b.wt, 'lib/b.txt')]).toEqual([undefined, true, 1, 'v1\n', 'b\n'])
        // 原来那个文件夹里有、它的分支上没有的：另存着，开工时告诉它去哪里取
        const saved = r.saves().filter(x => x.includes(`/${b.id}-`))
        expect(saved).toHaveLength(1)
        expect([git(r.work, 'show', saved[0] + ':mine.txt'), git(r.work, 'diff', '--diff-filter=D', '--name-only', 'thread/' + b.id, saved[0])]).toEqual(['没提交的新文件\n', ''])
        expect(used.notes.join('\n')).toContain('git diff HEAD ' + git(r.work, 'rev-parse', saved[0]).slice(0, 12))
      }
      await use(direct)
      // 满一天的清理：分支上一个提交都不多，登记不动，文件夹原样
      const before = [r.head(swept.id), t(swept.id), readdirSync(swept.wt).sort()]
      await r.tidy(2)
      expect([r.head(swept.id), t(swept.id), readdirSync(swept.wt).sort()]).toEqual(before)
      expect(await logged()).toContain(`${swept.id}：副本不完整`)
      await use(swept)
      await s.service.disk.idle()
      expect([r.bins(), r.builds()], '文件夹都还在：都是在原处重放的').toEqual([[], [0, 2]])
    }, 300_000)
  }

  it.concurrent('这样的副本所属的分支删掉了、DSH 又马上被关掉（“没核对过”只在内存里）：以后照删的时候记下的那一笔收，照样不照它提交；里面多出来的另存一份再收走', async ({ expect }) => {
    const r = await rig(), { host, s } = r, all: Array<{ b: Branch; tip: string; what: string }> = []
    for (const k of SHAPES) for (const lost of [true, false]) {
      const b = await r.done(), tip = r.head(b.id)
      await k.set(r, b); put(b.wt, 'mine.txt', '没提交的新文件\n')
      all.push({ b, tip, what: `${k.what}（${lost ? '删掉以后 DSH 马上被关掉' : '删掉以后照常收'}）` })
      // 删登记的那一下以后 DSH 就没了：排着的“稍后收走”也没了。副本在哪是删登记之前记下的（threadGone），重开以后靠它
      if (lost) { await host.projects.update(r.pid, (p: ThreadProject) => ({ ...p, copiesLeft: [...p.copiesLeft ?? [], { path: b.wt, name: b.id, branch: `thread/${b.id}` }] })); await host.threads.delete(b.id) } else await s.service.forgetThread(r.t(b.id))
    }
    await s.service.disk.idle()
    await r.restart(); await r.tidy(2)
    for (const { b, tip, what } of all) {
      expect([what, r.head(b.id), r.tree(b.id), existsSync(b.wt), r.registered(b.wt), adminsOf(r.work, b.wt).length], what).toEqual([what, tip, TRACKED, false, false, 0])
      const saved = r.saves().filter(x => x.includes(`/${b.id}-`))
      expect([what, saved.length, git(r.work, 'show', saved[0] + ':mine.txt'), git(r.work, 'show', saved[0] + ':lib/b.txt')], what).toEqual([what, 1, '没提交的新文件\n', 'b\n'])
    }
  }, 300_000)

  it.concurrent('不经过“重新启用”就不再是已完成的（撤销了它的写回）、换回旧版重新启用过的：开工之前一样先看副本完不完整', async ({ expect }) => {
    const r = await rig(), { s, t } = r, undone = await r.branch(), old = await r.branch()
    put(undone.wt, 'app.txt', 'v2\n')
    await new Delivery(s.service).deliver(undone.id, summary, signal)
    expect(await runWriteback(s.service, undone.id, 'Apply')).toMatchObject({ ok: true })
    await s.service.withProjectLock(r.pid, async () => undefined)
    await s.service.completeThread(t(undone.id), 'user')
    // 旧版重新启用它时副本建到一半被关掉，还是“已完成”
    await r.leave(undone, 'half')
    expect(await runWriteback(s.service, undone.id, 'Undo')).toMatchObject({ ok: true, status: 'packaged' })
    expect((await r.useIt(undone)).changes).toEqual(['M app.txt', 'M lib/a.txt'])
    // 旧版重新启用建到一半被关掉，重开以后又点了一次：旧版看文件夹在就算数，它已经是“干活中”了
    await r.leave(old, 'registered')
    expect((await r.useIt(old)).changes).toEqual(['M lib/a.txt'])
    expect([r.deleted(undone.id), r.deleted(old.id), r.tree(old.id)]).toEqual(['', '', TRACKED])
  }, 300_000)

  it.concurrent('完整的副本重新启用时原样接着用：没提交的改动、新文件、装的依赖都在；正合并着的（对方删了的文件本来就没有）、换基线换到一半的也不重建', async ({ expect }) => {
    const r = await rig(), { s, t } = r, plain = await r.branch(), merging = await r.branch(), moving = await r.branch()
    put(plain.wt, 'app.txt', '改了没提交\n'); put(plain.wt, 'new.txt', '新的\n'); put(plain.wt, 'deps/lib.js', '装的依赖\n')
    put(merging.wt, 'app.txt', '它改的\n')
    put(r.live, 'app.txt', '用户改的\n'); rmSync(join(r.live, 'lib', 'b.txt'))
    expect(await new Delivery(s.service).mergeMain(merging.id)).toContain('有 1 个文件冲突')
    expect([existsSync(join(merging.wt, 'lib', 'b.txt')), r.head(merging.id)]).toEqual([false, git(merging.wt, 'rev-parse', 'HEAD').trim()])
    // 换基线换到一半被关掉：有的文件还没写出来，登记里记着要放回哪里
    await r.host.threads.update(moving.id, (x: ThreadRecord) => ({ ...x, moving: r.head(moving.id) })); rmSync(join(moving.wt, 'lib', 'a.txt'))
    for (const b of [plain, merging, moving]) {
      await s.service.completeThread(t(b.id), 'user')
      const status = git(b.wt, 'status', '--porcelain')
      expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
      expect([t(b.id).status, t(b.id).copyAway, git(b.wt, 'status', '--porcelain')]).toEqual(['working', undefined, status])
    }
    expect([r.builds(), r.saves(), text(plain.wt, 'deps/lib.js')]).toEqual([[0, 0], [], '装的依赖\n'])
    expect(git(merging.wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').trim()).toMatch(/^[0-9a-f]{40}$/)
    // 换到一半的照原来的办法放回去
    expect((await r.agentOf(moving.id).step(1)).kind).toBe('enter')
    expect([text(moving.wt, 'lib/a.txt'), t(moving.id).moving]).toEqual(['a\n', undefined])
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('工作仓库里留着旧的登记、旧的锁：收拾得掉，不会从此再也重新启用不了', () => {
  it.concurrent('git worktree add 被杀在半路，它自己那把“正在建”的锁还在：文件夹还在的、不在了的，头一次重新启用就建得回来；只写到一半的残登记也收拾掉', async ({ expect }) => {
    const r = await rig(), { s, t } = r, whole = await r.done(), bare = await r.done(), broken = await r.done(), released = await r.done()
    await r.leave(whole, 'killed')
    await r.leave(bare, 'killed'); rmSync(bare.wt, { recursive: true, force: true })
    // 杀得更早：管理目录里只有锁和位置，git 自己都不认它
    await r.leave(broken, 'folder')
    const stub = join(r.work, '.git', 'worktrees', broken.id); mkdirSync(stub, { recursive: true })
    writeFileSync(join(stub, 'locked'), 'initializing\n'); writeFileSync(join(stub, 'gitdir'), join(broken.wt, '.git').replace(/\\/g, '/') + '\n')
    // 正收着的时候也一样：文件夹挪走了、登记没去掉，锁还在
    await r.tidy(2)
    expect([stateOf(released.wt), Boolean(t(released.id).copyAway)]).toEqual(['空的', true])
    for (const b of [whole, bare, broken]) {
      expect(await s.service.reopenThread(t(b.id)), b.id).toMatchObject({ ok: true })
      expect([adminsOf(r.work, b.wt).length, existsSync(join(adminsOf(r.work, b.wt)[0], 'locked'))]).toEqual([1, false])
      expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
    }
    expect(r.builds(), '文件夹不在了的那一个才让 DSH 建').toEqual([1, 2])
  }, 300_000)

  it.concurrent('用户自己上的锁（git worktree lock）不解：不收它；文件夹不在了、锁还在的不重建，说清楚；他解开了就照常', async ({ expect }) => {
    const r = await rig(), { s, t } = r, here = await r.done(), lost = await r.done(), tip = r.head(here.id)
    put(here.wt, 'w.txt', '没提交的\n')
    git(r.work, 'worktree', 'lock', '--reason', '我在用', here.wt); git(r.work, 'worktree', 'lock', lost.wt)
    await r.tidy(2)
    expect([stateOf(here.wt), t(here.id).copyAway, r.head(here.id), stateOf(lost.wt)]).toEqual(['完整', undefined, tip, '完整'])
    expect(await logged()).toContain(`没有收 ${here.id} 的副本：它在 git 里上了锁（git worktree lock，写的理由是：我在用）`)
    rmSync(lost.wt, { recursive: true, force: true })
    expect(await s.service.reopenThread(t(lost.id))).toMatchObject({ ok: false, message: expect.stringContaining('上了锁') })
    expect([existsSync(join(adminsOf(r.work, here.wt)[0], 'locked')), existsSync(join(adminsOf(r.work, lost.wt)[0], 'locked')), t(lost.id).status]).toEqual([true, true, 'resolved'])
    git(r.work, 'worktree', 'unlock', here.wt); git(r.work, 'worktree', 'unlock', lost.wt)
    // 不完整的副本登记里还有别的分支也指着：不挪，那个分支可能正用着
    const shared = await r.done(), twin = await r.branch()
    await r.host.threads.update(twin.id, (x: ThreadRecord) => ({ ...x, worktreePath: shared.wt })); rmSync(join(shared.wt, 'app.txt'))
    expect(await s.service.reopenThread(t(shared.id))).toMatchObject({ ok: false, message: expect.stringContaining('还有别的分支也指着这个副本') })
    expect([readdirSync(shared.wt).sort(), t(shared.id).copyAway]).toEqual([['.git', '.gitignore', 'lib'], undefined])
    expect(await s.service.reopenThread(t(lost.id))).toMatchObject({ ok: true })
    await r.tidy(4)
    expect([stateOf(here.wt), git(r.work, 'show', `thread/${here.id}:w.txt`), text(lost.wt, 'app.txt')]).toEqual(['空的', '没提交的\n', 'v1\n'])
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('收走时一样都不能悄悄丢', () => {
  it.concurrent('只改了大小写的文件名（Windows 上 git 看不出来）：收之前记成改名，建回来还是新名字，交付时也是', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done(), gone = await r.done()
    for (const x of [b, gone]) { renameSync(join(x.wt, 'app.txt'), join(x.wt, 'App.txt')); renameSync(join(x.wt, 'lib'), join(x.wt, 'Lib')) }
    await s.service.forgetThread(t(gone.id))
    await r.tidy(2)
    expect([stateOf(b.wt), stateOf(gone.wt)]).toEqual(['空的', '没有'])
    const NEW = ['.gitignore', 'App.txt', 'Lib/a.txt', 'Lib/b.txt']
    expect([r.tree(b.id), r.tree(gone.id)]).toEqual([NEW, NEW])
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([readdirSync(b.wt).sort(), readdirSync(join(b.wt, 'Lib')).sort()]).toEqual([['.git', '.gitignore', 'App.txt', 'Lib'], ['a.txt', 'b.txt']])
  }, 300_000)

  it.concurrent('核对完、挪走之前又写进来的文件：挪走以后再看一眼，多出来的另存一份，再用它时告诉它去哪里取', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done()
    // “收走了”刚记上、还没挪的那一下，别的程序往里写了
    r.seen.update = (a, c) => { if (!a.copyAway && c.copyAway) put(c.worktreePath!, 'late.txt', '挪走前刚写的\n') }
    await r.tidy(2)
    r.seen.update = undefined
    expect(stateOf(b.wt)).toBe('空的')
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    const saved = t(b.id).savedAside!
    expect([git(r.work, 'show', saved + ':late.txt'), r.tree(b.id)]).toEqual(['挪走前刚写的\n', TRACKED])
    expect((await r.agentOf(b.id).step(1)).notes.join('\n')).toContain(`git diff HEAD ${saved.slice(0, 12)} --stat`)
  }, 300_000)

  it.concurrent('挪走以后、看那一眼之前 DSH 被关掉：挪开的文件夹不直接删，下一次清理先看过，多出来的另存一份再删', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.done(), aside = join(r.work, '.agents', 'worktrees', '_aside')
    r.seen.update = (a, c) => { if (!a.copyAway && c.copyAway) put(c.worktreePath!, 'late.txt', '挪走前刚写的\n') }
    const hit = r.kill.spawn(argv => argv.some(a => a.startsWith('--work-tree=') && flat(a).includes('/_aside/')), 'before')
    void s.service.disk.sweep(Date.now() + 2 * DAY)
    await hit
    r.seen.update = undefined
    await r.restart()
    expect([stateOf(b.wt), Boolean(t(b.id).copyAway), readdirSync(aside).length, r.saves()]).toEqual(['空的', true, 1, []])
    await r.tidy(4)
    expect([readdirSync(aside), readdirSync(join(r.work, '.agents', 'worktrees', '_released')), r.saves().length]).toEqual([[], [], 1])
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([git(r.work, 'show', t(b.id).savedAside! + ':late.txt'), r.tree(b.id)]).toEqual(['挪走前刚写的\n', TRACKED])
  }, 300_000)

  it.concurrent('看过是完整的、正要替它提交的那一会儿里文件被删了：不提交，分支上一步不动；里面有读不了的文件夹：不当成没有，不收，读得了再收', async ({ expect }) => {
    const r = await rig(), { t } = r, b = await r.done(), shut = await r.done(), tip = r.head(b.id), secret = join(shut.wt, 'secret')
    put(b.wt, 'mine.txt', '没提交的\n'); put(shut.wt, 'secret/x.txt', '读不了的\n')
    r.seen.command = (argv) => { if (argv.includes('add') && argv.includes('-A') && argv.some(a => flat(a) === '--work-tree=' + flat(b.wt))) for (const f of ['app.txt', 'lib/b.txt']) rmSync(join(b.wt, f), { force: true }) }
    const deny = (how: string[]) => execFileSync('icacls', [secret, ...how], { stdio: 'ignore' })
    deny(['/deny', '*S-1-1-0:(OI)(CI)(RD)'])
    try { await r.tidy(2) } finally { deny(['/remove:d', '*S-1-1-0']); r.seen.command = undefined }
    expect([r.head(b.id), t(b.id).copyAway, text(b.wt, 'mine.txt')]).toEqual([tip, undefined, '没提交的\n'])
    expect(await logged()).toContain(`${b.id}：副本不完整（少了 2 个 git 管着的文件：app.txt、lib/b.txt）`)
    expect([text(shut.wt, 'secret/x.txt'), t(shut.id).copyAway]).toEqual(['读不了的\n', undefined])
    expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
    await r.tidy(4)
    expect([stateOf(shut.wt), git(r.work, 'show', `thread/${shut.id}:secret/x.txt`)]).toEqual(['空的', '读不了的\n'])
  }, 300_000)

  it.concurrent('用户自己的 git 设置改不了“干不干净”：设了不显示新文件的，新文件照样先存进分支；只被他自己的忽略清单挡着的，不收；放回来也不受影响，一个字节不差', async ({ expect }) => {
    const r = await rig(), { s, t } = r, fresh = await r.done(), hidden = await r.done(), blind = await r.done(), ignore = join(r.root, 'ignore')
    writeFileSync(ignore, '*.log\n')
    r.world.gitConfig = join(r.root, 'gitconfig')
    writeFileSync(r.world.gitConfig, `[status]\n\tshowUntrackedFiles = no\n\tbranch = true\n\tshort = true\n[diff]\n\tignoreSubmodules = all\n[core]\n\texcludesFile = ${ignore.replace(/\\/g, '/')}\n\tautocrlf = true\n\tuntrackedCache = true\n\tcheckStat = minimal\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = no-such-program\n`)
    put(fresh.wt, 'new/没提交.txt', '新写的\n'); put(hidden.wt, 'mine.log', '项目的忽略规则里没有它\n')
    git(blind.wt, 'update-index', '--skip-worktree', 'app.txt'); put(blind.wt, 'app.txt', '改了，git 不说\n')
    await r.tidy(2)
    expect([stateOf(fresh.wt), git(r.work, 'show', `thread/${fresh.id}:new/没提交.txt`)]).toEqual(['空的', '新写的\n'])
    expect(await s.service.disk.bringBack(fresh.id)).toBe('')
    expect([text(fresh.wt, 'app.txt'), text(fresh.wt, 'new/没提交.txt')]).toEqual(['v1\n', '新写的\n'])
    expect([text(hidden.wt, 'mine.log'), t(hidden.id).copyAway, r.head(hidden.id)]).toEqual(['项目的忽略规则里没有它\n', undefined, git(r.work, 'rev-parse', 'main').trim()])
    // 在 git 里标成了“不看它的改动”的文件改过：git 说干净，其实不是
    expect([text(blind.wt, 'app.txt'), t(blind.id).copyAway, r.head(blind.id)]).toEqual(['改了，git 不说\n', undefined, git(r.work, 'rev-parse', 'main').trim()])
    expect(await logged()).toContain(`${blind.id}：副本不完整（有 1 个文件在 git 里标成了不看它的改动：app.txt）`)
    // 不完整、要重建的：他自己的忽略清单挡着的那个也另存着
    rmSync(join(hidden.wt, 'app.txt'))
    expect(await s.service.reopenThread(t(hidden.id))).toMatchObject({ ok: true, message: expect.stringContaining('它原来的副本不完整') })
    expect([text(hidden.wt, 'app.txt'), git(r.work, 'show', t(hidden.id).savedAside! + ':mine.log')]).toEqual(['v1\n', '项目的忽略规则里没有它\n'])
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('准备命令和收走', () => {
  it.concurrent('只是还没准备过的新副本照常收（重新启用又没开工就收起来的，不会一直留着）；准备命令正跑着、跑到一半被打断的不收', async ({ expect }) => {
    const r = await rig({ copyFiles: ['.env'], copySetup: 'New-Item -ItemType Directory -Force made | Out-Null' }), { s, t, host } = r
    const again = await r.done(), running = await r.done(), cut = await r.done(), elsewhere = await r.done()
    ;(s.service.prep as any).running.add(running.id)
    for (const x of [cut, elsewhere]) await host.threads.update(x.id, (v: ThreadRecord) => ({ ...v, copyPrep: { dir: x === cut ? copyFolderId(x.wt) : '别的文件夹', step: 'setup', starts: 1, at: Date.now() } }))
    await r.tidy(2)
    expect([again, running, cut, elsewhere].map(x => stateOf(x.wt)), '说的是别的文件夹的那一笔不算').toEqual(['空的', '完整', '完整', '空的'])
    // 建回来、没开过工、又标成已完成：满一天照样收
    expect(await s.service.reopenThread(t(again.id))).toMatchObject({ ok: true })
    expect(s.service.prep.owes(t(again.id))).toBe(true)
    await s.service.completeThread(t(again.id), 'user')
    await r.tidy(4)
    expect([stateOf(again.wt), Boolean(t(again.id).copyAway)]).toEqual(['空的', true])
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('工作仓库不在现在的工作根里（换过位置）', () => {
  it('清理一概不动；它的分支自己要用的，不在了、不完整了照样建得回来', async ({ expect }) => {
    const r = await rig(), { s, t } = r, lost = await r.done(), short = await r.done(), idle = await r.done()
    r.lose(lost); rmSync(join(short.wt, 'app.txt'))
    setWorkRoot(join(r.root, '另一个工作根'))
    try {
      await r.tidy(2)
      expect([stateOf(idle.wt), t(idle.id).copyAway]).toEqual(['完整', undefined])
      for (const b of [lost, short]) expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
      expect(await s.service.reopenThread(t(idle.id))).toMatchObject({ ok: true })
      expect(r.builds()).toEqual([1, 1])
    } finally { setWorkRoot(join(top, 'wr')) }
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('建副本慢、卡住、中途情况变了', () => {
  for (const kept of [true, false]) {
    const how = kept ? '在留着的空文件夹里放' : '文件夹也没了，让 DSH 建', none = kept ? '空的' : '没有'
    it.concurrent(`${how}，卡住不回来：不占着项目的锁，别的分支照常开工；到点就不等了，说清楚；以后好了再点就行`, async ({ expect }) => {
      const r = await rig(), { s, t } = r, b = await (kept ? r.away() : r.bare()), other = await r.branch()
      s.service.disk.makeMs = 4000; s.service.disk.graceMs = 200
      r.world.hang = 'deaf'
      let ended = false
      const began = Date.now(), reopened = s.service.reopenThread(t(b.id)).finally(() => { ended = true })
      while (!r.world.stops.length) await new Promise(done => setTimeout(done, 20))
      // 正卡着：别的分支开工、排队拿锁都不等它
      expect((await r.agentOf(other.id).step(1)).kind).toBe('enter')
      expect([ended, r.world.stops[0]!.aborted]).toEqual([false, false])
      expect(await reopened).toMatchObject({ ok: false, message: expect.stringContaining('还没建好') })
      expect([Date.now() - began < 30_000, r.world.stops[0]!.aborted, t(b.id).status, Boolean(t(b.id).copyAway), stateOf(b.wt)]).toEqual([true, true, 'resolved', true, none])
      r.world.hang = ''; s.service.disk.makeMs = 600_000
      expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
      expect(r.builds()).toEqual(kept ? [0, 2] : [2, 0])
    }, 300_000)

    it.concurrent(`${how}，叫它的那一方喊停：马上不等了，停止的信号交到了正做着的那一步手里；再叫一次照常建回来`, async ({ expect }) => {
      const r = await rig(), { s, t } = r, b = await (kept ? r.away() : r.bare()), stop = new AbortController()
      r.world.hang = 'polite'
      const asked = s.service.disk.bringBack(b.id, stop.signal)
      while (!r.world.stops.length) await new Promise(done => setTimeout(done, 20))
      expect(r.world.stops[0]!.aborted).toBe(false)
      const at = Date.now(); stop.abort()
      expect(await asked).toBe(`「${b.id}」的副本现在用不了，没能建回来（被停下了）。`)
      expect([Date.now() - at < 1000, r.world.stops[0]!.aborted, Boolean(t(b.id).copyAway)]).toEqual([true, true, true])
      r.world.hang = ''
      expect([await s.service.disk.bringBack(b.id), t(b.id).copyAway, r.builds()]).toEqual(['', undefined, kept ? [0, 2] : [2, 0]])
    }, 300_000)

    it.concurrent(`${how}，正做着的时候：分支删掉了、它的 git 分支没了、原来的位置上又有了东西——都不算建好了，留下的收拾干净，没有哪一步的失败没人接`, async ({ expect }) => {
      const r = await rig(), { s, t, host } = r, get = kept ? r.away : r.bare, removed = await get(2), branchless = await get(4), taken = await get(6)
      const escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
      process.on('unhandledRejection', onEscape)
      try {
        r.world.during = () => s.service.forgetThread(t(removed.id))
        expect(await s.service.disk.bringBack(removed.id)).toContain('没能建回来')
        r.world.during = undefined
        // 收拾它和放文件正好撞上的，留下的那一个以后当成没人用的副本收走
        await s.service.disk.idle(); await r.tidy(8)
        expect([existsSync(removed.wt), r.registered(removed.wt), host.threads.get(removed.id), r.tree(removed.id)]).toEqual([false, false, undefined, TRACKED])
        // DSH 看分支不在，会从起点另开一个同名的：不是原来那个，不能留着让下一次当成是它。原地放的，git 找不到分支，根本放不了
        r.world.during = () => git(r.work, 'branch', '-q', '-D', 'thread/' + branchless.id)
        expect(await s.service.disk.bringBack(branchless.id)).toContain(kept ? '没能建回来' : '不是一个')
        r.world.during = undefined
        await s.service.disk.idle()
        expect(await s.service.disk.bringBack(branchless.id)).toContain('不在了')
        expect([stateOf(branchless.wt), Boolean(t(branchless.id).copyAway)]).toEqual([none, true])
        r.world.during = () => put(taken.wt, 'x.txt', '别的程序写的\n')
        expect(await s.service.disk.bringBack(taken.id)).toContain(kept ? '没能建回来' : '又有了东西')
        r.world.during = undefined
        expect([text(taken.wt, 'x.txt'), Boolean(t(taken.id).copyAway)]).toEqual(['别的程序写的\n', true])
        const folder = copyFolderId(taken.wt)
        expect([await s.service.disk.bringBack(taken.id), git(r.work, 'show', t(taken.id).savedAside! + ':x.txt'), stateOf(taken.wt), copyFolderId(taken.wt)]).toEqual(['', '别的程序写的\n', '完整', folder])
        await s.service.disk.idle()
        expect([r.bins(), readdirSync(join(r.work, '.git', 'worktrees')).length, escaped]).toEqual([[], 1, []])
      } finally { process.off('unhandledRejection', onEscape) }
    }, 300_000)

    it.concurrent(`${how}，做到一半 DSH 被关掉、以后没人再用它：没建完的由每天的清理收拾掉，连同它的登记和锁`, async ({ expect }) => {
      const r = await rig(), { s, t } = r, b = await (kept ? r.away() : r.bare()), tip = r.head(b.id), folder = copyFolderId(b.wt)
      for (const [i, stage] of (['folder', 'killed', 'half'] as const).entries()) {
        const hit = r.kill.build(stage)
        void s.service.reopenThread(t(b.id))
        await hit
        await r.restart()
        await r.tidy(4 + 2 * i)
        const regs = join(r.work, '.git', 'worktrees')
        expect([stage, r.bins(), existsSync(regs) ? readdirSync(regs) : [], stateOf(b.wt), copyFolderId(b.wt), Boolean(t(b.id).copyAway), r.head(b.id)]).toEqual([stage, [], [], none, folder, true, tip])
      }
    }, 300_000)
  }

  it.concurrent('在留着的空文件夹里放好了、还没核对的那一会儿，正好轮到每天的清理：不能把正放着的又收走，这一次照样建得回来', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away()
    r.world.after = () => s.service.disk.sweep(Date.now() + 4 * DAY)
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    r.world.after = undefined
    expect([stateOf(b.wt), t(b.id).copyAway, r.registered(b.wt), r.builds()]).toEqual(['完整', undefined, true, [0, 1]])
  }, 240_000)

  it.concurrent('在留着的空文件夹里放，git 放到一半出错收场（磁盘满了之类）：登记照旧记着收走了，文件夹还是那一个、没被 git 顺手删掉；好了以后照常放回来', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away(), folder = copyFolderId(b.wt), tip = r.head(b.id)
    // 磁盘写不满，用一个 Windows 写不出来的文件名（太长）代替：git 放到它就出错
    const list = git(r.work, 'ls-tree', tip) + `100644 blob ${git(r.work, 'rev-parse', tip + ':app.txt').trim()}\t${'x'.repeat(300)}.txt\n`
    const tree = execFileSync('git', ['mktree'], { cwd: r.work, encoding: 'utf8', input: list }).trim()
    git(r.work, 'update-ref', 'refs/heads/thread/' + b.id, git(r.work, 'commit-tree', tree, '-p', tip, '-m', '写不出来的').trim())
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: false, message: expect.stringContaining('没能建回来') })
    expect([t(b.id).status, Boolean(t(b.id).copyAway), copyFolderId(b.wt)]).toEqual(['resolved', true, folder])
    git(r.work, 'update-ref', 'refs/heads/thread/' + b.id, tip)
    expect((await r.useIt(b)).changes).toEqual(['M lib/a.txt'])
    expect([r.builds(), copyFolderId(b.wt)]).toEqual([[0, 2], folder])
  }, 240_000)

  it.concurrent('git worktree add 被杀得最早（只来得及上锁，连副本在哪都没写）：再放回来以后，那半截登记也收拾掉了，不一直留着', async ({ expect }) => {
    const r = await rig(), { s, t } = r, b = await r.away(), regs = join(r.work, '.git', 'worktrees')
    put(regs, b.id + '/locked', 'initializing\n')
    expect(await s.service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    await s.service.disk.idle(); await r.tidy(4)
    expect([stateOf(b.wt), readdirSync(regs)]).toEqual(['完整', [b.id]])
  }, 240_000)
})
