/**
 * 写回前挑文件：只写挑出来的，没挑的留在分支里，下一版里正好是它们；撤销、被拒后插件自己合、做到一半 DSH 被关掉，都和整包写回一样靠得住。
 * 全都勾着时和原来一模一样。真 git、真 PowerShell。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, it as test, type TestContext } from 'vitest'
import { Delivery } from './delivery.js'
import { boardText, isStale, leftUnwritten, waitingFor } from './orchestrate.js'
import { deleteWarnings, registerRoutes, runWriteback } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { nod } from './testing/nod.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: '改了说明，加了一个文件，删了一个，改了一个名字', reason: 'r', verify: 'v', risks: 'k', plain: '说明里第二行换了说法' }
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
const text = (dir: string, name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined
/** 九行的文件：分支改第 2 行，用户改第 8 行，git 合得上；都改第 2 行就合不上。 */
const DOC = Array.from({ length: 9 }, (_, i) => `第${i + 1}行\n`).join('')
const line = (doc: string, n: number, to: string) => doc.replace(`第${n}行\n`, to + '\n')
const MINE = line(DOC, 2, '分支改的第2行'), YOURS = line(DOC, 8, '你改的第8行'), BOTH = line(MINE, 8, '你改的第8行')
/** 文件夹里的每个文件和内容（不看 .git）。 */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[relative(dir, p).replace(/\\/g, '/')] = readFileSync(p, 'utf8') } }
  walk(dir); return out
}
const sha = (path: string) => createHash('sha1').update(readFileSync(path)).digest('hex')
let top = '', home: string | undefined
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-pick-')); home = process.env.DSH_HOME; process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home; try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

type Routes = Map<string, (r: Request) => Promise<Response>>
/** 这一项考题用到的几个项目怎么收尾（考题是同时跑的，各记各的）。 */
const using = new AsyncLocalStorage<Array<() => Promise<void>>>()
/** 每一项考题，成没成都等它自己起的事全做完才算完：后台换基线、清旧包、停在闸上的检查命令、还没回来的请求。不然它们会接着往已经删掉的文件夹里写，也拖慢别的考题。 */
const it = {
  concurrent: (name: string, run: (context: TestContext) => Promise<void>, ms: number) => test.concurrent(name, context => using.run([], async () => {
    try { await run(context) } finally { for (const close of using.getStore()!) await close() }
  }), ms),
}
/**
 * 一条会停住的检查命令：副本外面有“关上”的记号（gate.on）时停住，等测试放行（go.flag，最多两分钟）；没有记号时马上通过。不往副本里添东西。
 */
const gate = (root: string): string => `if (Test-Path -LiteralPath '${join(root, 'gate.on')}') { New-Item -ItemType File -Force -Path '${join(root, 'started.flag')}' | Out-Null; $n = 0; while (-not (Test-Path -LiteralPath '${join(root, 'go.flag')}') -and $n -lt 2400) { Start-Sleep -Milliseconds 50; $n++ } }`
const until = async (ok: () => boolean, what: string) => { for (let n = 0; !ok(); n++) { if (n > 3600) throw new Error('等不到：' + what); await new Promise(done => setTimeout(done, 50)) } }
interface Spec { argv: readonly string[] }
interface Sandbox { confine(argv: readonly string[], ...rest: unknown[]): Promise<{ argv: string[] }> }
interface Subprocess { resolveExecutable(command: string): Promise<string>; spawn(spec: Spec): { done: Promise<unknown> } }
/** 一次开着的 DSH：dead 是被关掉了。 */
interface Life { dead: boolean }
interface Started { service: ThreadsService; delivery: Delivery; routes: Routes; life: Life }
/** 每一项各用各的项目，可以同时跑。check：这个项目的检查命令。 */
async function rig(check?: (root: string) => string) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'doc.txt', DOC); put(live, 'old.txt', 'v1\n'); put(live, 'gone.txt', '要删的\n'); put(live, 'name.txt', '名字\n')
  const host = fakeHost(work), pending = new Set<Promise<unknown>>(), started: Started[] = []
  /** 还没做完的事记着，收尾时等它。 */
  const track = <T>(work: Promise<T>): Promise<T> => { pending.add(work); void work.catch(() => undefined).finally(() => pending.delete(work)); return work }
  /** 开一次 DSH。life.dead 以后它就什么命令都起不了了（被关掉了），不会在重开的那一个干活时冒出来。命令都经过 host.ctx，考题在那里拦得到。 */
  const start = (): Started => {
    const life: Life = { dead: false }, alive = () => { if (life.dead) throw new Error('DSH 被关掉了') }
    const sandbox = host.ctx.sandbox as unknown as Sandbox, sub = host.ctx.subprocess as unknown as Subprocess
    const ctx = {
      ...host.ctx, sandbox: { confine: async (...args: Parameters<Sandbox['confine']>) => { alive(); return sandbox.confine(...args) } },
      subprocess: { resolveExecutable: async (command: string) => { alive(); return sub.resolveExecutable(command) }, spawn: (spec: Spec) => { alive(); const child = sub.spawn(spec); void track(child.done.catch(() => undefined)); return child } },
    }
    const service = new ThreadsService(ctx as never, config, host.projects, host.threads), routes: Routes = new Map()
    service.roster.memo = { ids: [] }
    // 不往真的回收站里放东西
    service.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }
    registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, service)
    const one = { service, delivery: new Delivery(service), routes, life }
    started.push(one); return one
  }
  const first = start(), { service, delivery } = first
  const pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl, ...check ? { checkCommand: check(root) } : {} }, signal)).project.id
  let n = 0
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = 'b' + ++n, wt = join(work, '.agents', 'worktrees', 'thread', name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: git(work, 'rev-parse', 'main').trim(), repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(t.id, t)
    return { id: name, wt }
  }
  /** 分支改四样并交付：改 doc.txt 第 2 行、加 new.txt、删 gone.txt、把 name.txt 改名成 renamed.txt（包里是一删一加）。 */
  const four = async (extra: Partial<ThreadRecord> = {}) => {
    const b = await branch(extra)
    put(b.wt, 'doc.txt', MINE); put(b.wt, 'new.txt', '新加的\n'); unlinkSync(join(b.wt, 'gone.txt')); renameSync(join(b.wt, 'name.txt'), join(b.wt, 'renamed.txt'))
    await delivery.deliver(b.id, summary, signal)
    return b
  }
  const rec = (id: string): ThreadRecord => host.threads.get(id)!
  const post = (path: string, body: object, by: Routes = first.routes): Promise<Record<string, any>> => track(by.get('/api/tercet-dsh/' + path)!(new Request('http://x/api/tercet-dsh/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).then(r => r.json() as Promise<Record<string, any>>))
  /** 在界面上去掉几个文件以后点“确认写回”。 */
  const writeOnly = (id: string, only: string[], by?: Routes, seen: { name: string; head: string } = rec(id).package!) => post('write-picked', { threadId: id, pkg: seen.name, head: seen.head, only }, by)
  const click = (id: string, mode: 'Check' | 'Apply' | 'Undo', by = service) => track(runWriteback(by, id, mode))
  /** 等后台的事做完：写回后先换基线、清旧包。 */
  const settled = async (by = service) => { await by.withProjectLock(pid, async () => undefined); await by.disk.idle() }
  /** 副本现在的样子：在哪个提交上、有没有没提交的、合没合到一半、每个文件的内容。 */
  const copy = (b: { id: string; wt: string }) => ({ dirty: git(b.wt, 'status', '--porcelain'), merging: spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: b.wt }).status === 0, files: tree(b.wt) })
  /** 手上这一版的改动清单，写成“类型 路径”。 */
  const listed = (id: string) => (rec(id).package!.changes ?? []).map(c => `${c.type} ${c.path}`)
  /** 下载文件夹里现在有什么（备份那个文件夹里的也列出来）。 */
  const inDl = () => readdirSync(dl).flatMap(name => name === 'tercet-dsh-backup' ? readdirSync(join(dl, name)).map(x => 'backup/' + x) : [name]).sort()
  using.getStore()!.push(async () => {
    if (check) put(root, 'go.flag', '')
    while (pending.size) await Promise.allSettled([...pending])
    // 排在锁上的（写回后换基线）、后台清理的：做一件可能又带出一件，来回等到都没有了
    for (let quiet = 0; quiet < 2; quiet++) for (const by of started) { await settled(by.service); while (pending.size) { quiet = 0; await Promise.allSettled([...pending]) } }
  })
  return { root, live, work, dl, host, service, delivery, routes: first.routes, life: first.life, pending, pid, start, branch, four, rec, post, writeOnly, click, settled, copy, listed, inDl }
}

/** 从哪一刻起什么都做不了：跑到某条 git、某条 PowerShell，或者要往登记里记某一笔的那一下。next 是那一笔记下以后的样子。 */
interface Kill { git?: (argv: readonly string[]) => boolean; shell?: (argv: readonly string[]) => boolean; record?: (next: ThreadRecord, cur: ThreadRecord) => boolean }
/** 做 action，做到 kill 说的那一刻 DSH 被关掉（从那起 git、PowerShell、改登记都不成，后台的清理也不再跑），然后重开：返回重开以后的那一套。 */
async function killedAt(r: Awaited<ReturnType<typeof rig>>, action: () => Promise<unknown>, kill: Kill) {
  const sandbox = r.host.ctx.sandbox as unknown as Sandbox, sub = r.host.ctx.subprocess as unknown as Subprocess, life = r.life
  const confine = sandbox.confine.bind(sandbox), spawn = sub.spawn.bind(sub), update = r.service.updateThread.bind(r.service)
  const gone = () => new Error('DSH 被关掉了'), die = () => { life.dead = true; r.service.disk.packagesSoon = () => undefined }
  sandbox.confine = async (argv, ...rest) => { if (!life.dead && kill.git?.(argv)) die(); if (life.dead) throw gone(); return confine(argv, ...rest) }
  sub.spawn = (spec) => { if (!life.dead && spec.argv.some(a => /powershell/i.test(a)) && kill.shell?.(spec.argv)) die(); if (life.dead) throw gone(); return spawn(spec) }
  r.service.updateThread = (async (id: string, patch: Partial<ThreadRecord> | ((t: ThreadRecord) => ThreadRecord)) => {
    const cur = r.rec(id)
    if (!life.dead && kill.record?.(typeof patch === 'function' ? patch(cur) : { ...cur, ...patch }, cur)) die()
    if (life.dead) throw gone()
    return update(id, patch)
  }) as never
  // 关掉的那一刻还有命令在跑：等它们都停了再重开，不然两边同时动一个副本
  try { await action().catch(() => undefined); while (r.pending.size) await Promise.allSettled([...r.pending]); await r.settled() } finally { sandbox.confine = confine; sub.spawn = spawn }
  if (!life.dead) throw new Error('没有走到要关掉的那一步')
  return r.start()
}

type Rig = Awaited<ReturnType<typeof rig>>
/** 该成的没成时，把它说的原话也露出来：只看见 ok 是 false，不知道为什么。 */
const heard = <T extends object>(got: T): [T, string] => [got, JSON.stringify(got)]
const ALL = ['M doc.txt', 'D gone.txt', 'D name.txt', 'A new.txt', 'A renamed.txt']
const START = { 'doc.txt': DOC, 'old.txt': 'v1\n', 'gone.txt': '要删的\n', 'name.txt': '名字\n' }
/** 分支交的那一版整个写进去以后项目的样子。 */
const DONE = { 'doc.txt': MINE, 'old.txt': 'v1\n', 'new.txt': '新加的\n', 'renamed.txt': '名字\n' }

describe.runIf(process.platform === 'win32')('写回前挑文件', () => {
  it.concurrent('全都勾着：登记、压缩包一个字节都不变，写回以后和原来一样只记一个新基线', async ({ expect }) => {
    const { live, dl, four, rec, writeOnly, settled, listed, inDl } = await rig()
    const b = await four(), before = structuredClone(rec(b.id)), zip = sha(before.package!.zipPath), files = inDl()
    expect(listed(b.id)).toEqual(ALL)
    // 界面上全勾着时走的是原来的接口；就算带着“全都要”走了挑文件的接口，也什么都不重出
    const r = await writeOnly(b.id, before.package!.paths)
    expect(r).toMatchObject({ ok: true, status: 'written-back' })
    const after = rec(b.id)
    expect(after.package).toEqual({ ...before.package, landed: after.package!.landed }); expect(after.package).not.toHaveProperty('pickedFrom')
    expect(sha(before.package!.zipPath)).toBe(zip); expect(after.diskPackages).toBeUndefined()
    // 写回前没有多出任何包；等着换过去的新基线只有写回的那一个
    expect(inDl().filter(x => x.endsWith('.zip'))).toEqual(files); expect(after.toMerge?.length ?? 0).toBeLessThanOrEqual(1)
    expect(leftUnwritten(after)).toBe(0)
    await settled(); expect(tree(live)).toEqual(DONE); expect(existsSync(join(dl, before.package!.name + '.zip'))).toBe(true)
  }, 240_000)

  it.concurrent('只写挑出来的两个：别的一个都不动；没挑的留在副本里，下一版里正好是它们（删除的、改名的一半也一样）；写回剩下的、撤销都对', async ({ expect }) => {
    const { live, work, dl, service, delivery, four, rec, post, writeOnly, click, settled, copy, listed, inDl } = await rig()
    const b = await four(), whole = rec(b.id).package!
    const r = await writeOnly(b.id, ['doc.txt', 'renamed.txt'])
    expect(r, r.output).toMatchObject({ ok: true, status: 'written-back' })
    // 项目里只变了挑的那两个：要删的还在，改名前的那个还在，新加的没进来
    expect(tree(live)).toEqual({ ...START, 'doc.txt': MINE, 'renamed.txt': '名字\n' })
    const picked = rec(b.id).package!
    expect(picked.name).not.toBe(whole.name); expect(listed(b.id)).toEqual(['M doc.txt', 'A renamed.txt'])
    expect(picked).toMatchObject({ base: whole.base, plain: summary.plain, pickedFrom: { whole: whole.head } })
    expect(picked.pickedFrom!.left.map(c => `${c.type} ${c.path}`)).toEqual(['D gone.txt', 'D name.txt', 'A new.txt'])
    expect(leftUnwritten(rec(b.id))).toBe(3)
    await settled()
    // 分支交的那一版清掉了，下载文件夹里只有写进去的这一版和它的备份
    expect(inDl()).toEqual([picked.name, picked.name + '.zip', 'backup/' + picked.name].sort()); expect(rec(b.id).diskPackages).toBeUndefined()
    // 副本换到了新基线：写了的和项目一样，没挑的改动还在；挑文件时挂的那个名字也用完去掉了
    expect(rec(b.id).toMerge ?? []).toEqual([]); expect(git(work, 'for-each-ref', 'refs/tercet-dsh/picked').trim()).toBe('')
    expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE })
    // 交付说明里照实写着这一版只是一部分
    const out = mkdtempSync(join(tmpdir(), 'note-'))
    try {
      spawnSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${picked.zipPath}' -DestinationPath '${out}' -Force`])
      const note = readFileSync(join(out, picked.name, '交付说明.md'), 'utf8')
      expect(note).toContain('只有用户挑出来的 2 个文件，另外 3 个他没挑'); expect(note).not.toContain('已在副本里跑过并通过')
      expect(Object.keys(tree(join(out, picked.name, 'files'))).sort()).toEqual(['doc.txt', 'renamed.txt'])
    } finally { rmSync(out, { recursive: true, force: true }) }
    // 写回剩下的：出成新的一版，不写进项目；里面正好是没挑的那三个
    const mid = tree(live)
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true, status: 'packaged' })
    expect(tree(live)).toEqual(mid)
    expect(listed(b.id)).toEqual(['D gone.txt', 'D name.txt', 'A new.txt']); expect(rec(b.id).package).not.toHaveProperty('pickedFrom')
    // 这一版顶掉了只写过一部分的那一版：记一笔，写回前的确认里要说“先写的那一部分不能撤销了”
    expect(rec(b.id).package).toMatchObject({ rest: true })
    // 出好了：你没在看这个分支的话，和别的“包出好了”一样记着“还没看”（撤销写回也是从“已写回”回到“包已出”，那不算新的事）
    expect(rec(b.id).unread).toMatchObject({ kind: 'packaged' })
    await settled()
    // 上一次写回的那一版还留着（和“写回以后又交了新的一版”一个规矩），它的备份也在
    expect(rec(b.id).diskPackages).toEqual([{ name: picked.name, zipPath: picked.zipPath, undoable: true }]); expect(existsSync(join(dl, 'tercet-dsh-backup', picked.name))).toBe(true)
    expect(...heard(await click(b.id, 'Check'))).toMatchObject({ ok: true })
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(tree(live)).toEqual(DONE)
    const rest = rec(b.id).package!
    expect(inDl()).toEqual([rest.name, rest.name + '.zip', 'backup/' + rest.name].sort())
    // 撤销第二次：只退回剩下的那三个，先写的两个还在
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(mid); expect(rec(b.id).unread).toBeUndefined()
    await settled(); expect(await service.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(copy(b)).toMatchObject({ dirty: '', files: DONE })
    // 还没写就让它重新出一次包：先写回的那一部分还是撤销不了，这一笔跟着走；写进去以后它自己再交付，就不再记
    await delivery.repackage(b.id, signal); expect(rec(b.id).package).toMatchObject({ rest: true })
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); await settled()
    put(b.wt, 'more.txt', '后来加的\n'); await delivery.deliver(b.id, summary, signal); expect(rec(b.id).package).not.toHaveProperty('rest')
  }, 400_000)

  it.concurrent('刚记成“已写回”、新基线还没记上的那一下：已经是“只写了一部分”，提醒照实说，等它的分支不会趁这一下开工', async ({ expect }) => {
    const { service, pid, host, branch, four, rec, writeOnly } = await rig()
    const b = await four(), next = await branch({ status: 'queued', after: [b.id] })
    // 记下每一笔登记刚写完时的样子，和那一刻有没有分支排得上
    const seen: Array<{ landed: boolean; left: number; free: string[] }> = [], update = service.updateThread.bind(service)
    service.updateThread = (async (id: string, patch: never) => {
      const done = await update(id, patch)
      if (id === b.id && done.status === 'written-back') seen.push({ landed: Boolean(done.package?.landed), left: leftUnwritten(done), free: [rec(next.id)].filter(x => !waitingFor(x, [done, x]).length).map(x => x.id) })
      return done
    }) as never
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'renamed.txt']))).toMatchObject({ ok: true, status: 'written-back' })
    // 至少看到过“已写回、新基线还没记上”的那一下；从头到尾都是还有三个没写、没有分支排得上
    expect(seen.some(s => !s.landed)).toBe(true); expect(seen.every(s => s.left === 3 && !s.free.length), JSON.stringify(seen)).toBe(true)
    expect(await service.launchQueued(service.projects.get(pid)!, host.agent)).toEqual([]); expect(rec(next.id).status).toBe('queued')
    const told = (await service.takeNotices('页面')).filter(n => n.threadId === b.id && n.kind === 'written-back')
    expect(told.map(n => n.body)).toEqual(['已写回你挑的那一部分，另外 3 个文件没写，还在分支里'])
  }, 300_000)

  it.concurrent('撤销只写了一部分的写回：项目回到写之前，写了的和没挑的都还是分支没写回的改动；再挑、都勾上重出，和分支交的那一版一样', async ({ expect }) => {
    const { live, work, service, delivery, four, rec, writeOnly, click, settled, copy, listed, inDl } = await rig()
    const b = await four(), whole = structuredClone(rec(b.id).package!), before = tree(live)
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'gone.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(tree(live)).toEqual({ 'doc.txt': MINE, 'old.txt': 'v1\n', 'name.txt': '名字\n' })
    const picked = rec(b.id).package!
    const undo = await click(b.id, 'Undo'); expect(undo.ok, undo.output).toBe(true)
    expect(tree(live)).toEqual(before)
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: picked.name, pickedFrom: { whole: whole.head } } }); expect(rec(b.id).package!.landed).toBeUndefined()
    // 它下次开工：副本里五样改动都在，一样没少
    expect(await service.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE }); expect(rec(b.id).toMerge ?? []).toEqual([])
    // 撤销以后改主意，五个都要：照分支交的那一版原样重出（清单、起点、停在哪都一样），挂的名字也去掉了
    expect(...heard(await writeOnly(b.id, whole.paths))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const again = rec(b.id).package!
    expect({ ...again, name: '', zipPath: '', landed: '' }).toEqual({ ...whole, name: '', zipPath: '', landed: '' })
    expect(tree(live)).toEqual(DONE)
    expect(git(work, 'for-each-ref', 'refs/tercet-dsh/picked').trim()).toBe('')
    expect(inDl()).toEqual([again.name, again.name + '.zip', 'backup/' + again.name].sort())
    // 之后它接着干、再交付：只算新的
    put(b.wt, 'more.txt', '后来加的\n'); await delivery.deliver(b.id, summary, signal)
    expect(listed(b.id)).toEqual(['A more.txt'])
  }, 400_000)

  it.concurrent('撤销以后换一种挑法再写：先前写过又撤销的、这次没挑的，都留在分支里；写回剩下的正好是这次没挑的', async ({ expect }) => {
    const { live, four, rec, post, writeOnly, click, settled, copy, listed } = await rig()
    const b = await four(), start = tree(live)
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'gone.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(start)
    // 这次换成另外三个：上一回挑的 doc.txt、gone.txt 这回不写
    expect(...heard(await writeOnly(b.id, ['name.txt', 'new.txt', 'renamed.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(tree(live)).toEqual({ 'doc.txt': DOC, 'old.txt': 'v1\n', 'gone.txt': '要删的\n', 'new.txt': '新加的\n', 'renamed.txt': '名字\n' })
    expect(rec(b.id).package!.pickedFrom!.left.map(c => c.path)).toEqual(['doc.txt', 'gone.txt'])
    expect(rec(b.id).toMerge ?? []).toEqual([]); expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE })
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true, status: 'packaged' })
    expect(listed(b.id)).toEqual(['M doc.txt', 'D gone.txt'])
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual(DONE)
  }, 400_000)

  it.concurrent('撤销以后分支自己再交付：写过又撤销的、当初没挑的，全在新的一版里', async ({ expect }) => {
    const { live, delivery, four, rec, writeOnly, click, settled, listed } = await rig()
    const b = await four(), before = tree(live)
    expect(...heard(await writeOnly(b.id, ['new.txt']))).toMatchObject({ ok: true }); await settled()
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(before)
    await delivery.deliver(b.id, summary, signal)
    expect(listed(b.id)).toEqual(ALL); expect(rec(b.id).package).not.toHaveProperty('pickedFrom')
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual(DONE)
  }, 300_000)

  it.concurrent('没挑的那个文件，出包以后你自己在项目里改了别处：写回不受它挡；你的改动合进副本，下一版不会把它盖掉', async ({ expect }) => {
    const { live, four, rec, post, writeOnly, click, settled, copy } = await rig()
    const b = await four()
    put(live, 'doc.txt', YOURS)
    // 整包写会被拒（doc.txt 变了）；只写别的四个，写得进去
    expect(...heard(await writeOnly(b.id, ['gone.txt', 'name.txt', 'new.txt', 'renamed.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(text(live, 'doc.txt')).toBe(YOURS)
    expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: { ...DONE, 'doc.txt': BOTH } })
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true })
    const change = rec(b.id).package!.changes!
    expect(change.map(c => `${c.type} ${c.path}`)).toEqual(['M doc.txt'])
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual({ ...DONE, 'doc.txt': BOTH })
  }, 300_000)

  it.concurrent('没挑的那个文件，你在项目里改到了同一行：不会悄悄盖掉谁的，照旧交给分支去合；手上写回过的那一版和“撤销写回”都还在', async ({ expect }) => {
    const { live, service, four, rec, post, writeOnly, click, settled } = await rig()
    const b = await four(), clash = line(DOC, 2, '你也改了第2行')
    put(live, 'doc.txt', clash)
    expect(...heard(await writeOnly(b.id, ['new.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    // 副本没合上：它自己的改动原样留着，等着合的还记着
    expect(text(b.wt, 'doc.txt')).toBe(MINE); expect(rec(b.id).toMerge?.length).toBeGreaterThan(0)
    expect(await service.refreshBaseline(rec(b.id), signal)).toContain('doc.txt')
    const r = await post('pack-rest', { threadId: b.id })
    expect(r.ok).toBe(false); expect(r.error).toContain('剩下的没出成'); expect(r.error).toContain('doc.txt'); expect(r.error).not.toMatch(/thread_/)
    expect(rec(b.id)).toMatchObject({ status: 'written-back' }); expect(leftUnwritten(rec(b.id))).toBe(4); expect(text(live, 'doc.txt')).toBe(clash)
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(text(live, 'new.txt')).toBeUndefined(); expect(text(live, 'doc.txt')).toBe(clash)
  }, 300_000)

  it.concurrent('写回一部分以后，你改了没挑的文件、别的分支也写回了：剩下的那一版还是正好那几个，写进去以后谁的改动都在', async ({ expect }) => {
    const { live, delivery, branch, four, rec, post, writeOnly, click, settled, listed } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['new.txt', 'renamed.txt', 'name.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    // 另一个分支改了别的文件并写回；你自己又改了没挑的 doc.txt 的第 8 行
    const other = await branch()
    put(other.wt, 'old.txt', 'v2\n'); await delivery.deliver(other.id, summary, signal)
    expect(...heard(await click(other.id, 'Apply'))).toMatchObject({ ok: true }); await settled()
    put(live, 'doc.txt', YOURS)
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true })
    expect(listed(b.id)).toEqual(['M doc.txt', 'D gone.txt'])
    // 出这一版以后才同步到你改的那一下：写回被拒，插件自己合好再出一版（第 4 项的老路），再点才写
    const first = await click(b.id, 'Apply')
    if (!first.ok) { expect(first).toMatchObject({ merged: true }); expect(listed(b.id)).toEqual(['M doc.txt', 'D gone.txt']); expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }) }
    expect(tree(live)).toEqual({ 'doc.txt': BOTH, 'old.txt': 'v2\n', 'new.txt': '新加的\n', 'renamed.txt': '名字\n' })
  }, 400_000)

  it.concurrent('挑的那几个里有文件被你改了：照旧由插件自己合、出整个副本的新一版，挑的作废；拿旧的那一版再点，什么都不写', async ({ expect }) => {
    const { live, four, rec, writeOnly, click, settled, copy, listed, inDl } = await rig()
    const b = await four(), whole = structuredClone(rec(b.id).package!)
    put(live, 'doc.txt', YOURS); put(live, 'mine.txt', '我加的\n')
    const before = tree(live)
    const r = await writeOnly(b.id, ['doc.txt', 'new.txt'])
    expect(r).toMatchObject({ ok: false, status: 'packaged', merged: true }); expect(r.output).toContain('出了新的一版')
    expect(tree(live)).toEqual(before)
    const merged = rec(b.id).package!
    expect(merged).toMatchObject({ mergedIn: true }); expect(merged).not.toHaveProperty('pickedFrom'); expect(listed(b.id)).toEqual(ALL)
    // 他去掉的勾没带过来（这一版里又是全部文件）：记一笔，跟着“插件合好了”那句话说一次；重新挑过就不再说
    expect(merged).toMatchObject({ pickLost: true }); expect(merged).not.toHaveProperty('rest')
    // 让中控写回时，中控听到的那一句里也有；看板上也写着
    expect(r.output).toContain('先前去掉的勾没有带过来'); expect(boardText([rec(b.id)], () => false, () => undefined)).toContain('去掉的勾没有带过来')
    expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: { ...DONE, 'doc.txt': BOTH, 'mine.txt': '我加的\n' } })
    expect([rec(b.id).moving, rec(b.id).mergedAhead]).toEqual([undefined, undefined])
    await settled()
    // 分支交的那一版、照挑的出的那一版都清掉了，只剩合出来的这一版
    expect(inDl()).toEqual([merged.name + '.zip']); expect(merged.head).not.toBe(whole.head)
    // 界面还开着旧的那一版的确认：再点也不写，更不会拿旧的勾去写新的一版。新的一版可能用回了旧的包名（旧包清掉以后名字空出来了），所以连停在哪个提交一起认
    const stale = await writeOnly(b.id, ['doc.txt', 'new.txt'], undefined, whole)
    expect(stale).toMatchObject({ ok: false, output: Delivery.NEWER_VERSION }); expect(tree(live)).toEqual(before); expect(rec(b.id).package!.name).toBe(merged.name)
    // 在新的一版上重新挑
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'new.txt']))).toMatchObject({ ok: true, status: 'written-back' })
    expect(tree(live)).toEqual({ ...before, 'doc.txt': BOTH, 'new.txt': '新加的\n' }); expect(leftUnwritten(rec(b.id))).toBe(3); expect(rec(b.id).package).not.toHaveProperty('pickLost')
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(before)
  }, 400_000)

  it.concurrent('挑的文件和你改到了同一行：合不上，照旧算撞车，项目和副本都没动', async ({ expect }) => {
    const { live, four, rec, writeOnly, copy } = await rig()
    const b = await four(), clash = line(DOC, 2, '你也改了第2行'), was = copy(b)
    put(live, 'doc.txt', clash)
    const before = tree(live), r = await writeOnly(b.id, ['doc.txt'])
    expect(r.ok).toBe(false); expect(r.output).toContain('有冲突，整包不写')
    expect(rec(b.id)).toMatchObject({ status: 'conflict', package: { mergeTried: true, pickedFrom: {} } }); expect(tree(live)).toEqual(before); expect(copy(b)).toEqual(was)
  }, 240_000)

  it.concurrent('拆不开的两条不让拆：只改了大小写的名字、文件变成文件夹；不认识的文件、一个都没挑也不行。都不动登记和项目', async ({ expect }) => {
    const { live, branch, delivery, rec, writeOnly, inDl } = await rig()
    const b = await branch()
    renameSync(join(b.wt, 'name.txt'), join(b.wt, 'tmp.txt')); renameSync(join(b.wt, 'tmp.txt'), join(b.wt, 'NAME.txt'))
    unlinkSync(join(b.wt, 'gone.txt')); mkdirSync(join(b.wt, 'gone.txt')); put(join(b.wt, 'gone.txt'), 'inner.txt', '里面\n')
    put(b.wt, 'old.txt', 'v2\n')
    await delivery.deliver(b.id, summary, signal)
    const before = structuredClone(rec(b.id)), files = inDl(), project = tree(live), paths = before.package!.paths
    expect(paths.sort()).toEqual(['NAME.txt', 'gone.txt', 'gone.txt/inner.txt', 'name.txt', 'old.txt'].sort())
    for (const [only, why] of [[['NAME.txt', 'old.txt'], '只改了大小写'], [['gone.txt/inner.txt'], '文件和文件夹'], [['gone.txt', 'old.txt'], '文件和文件夹'], [['old.txt', '没有这个.txt'], '对不上'], [[], '对不上']] as Array<[string[], string]>) {
      const r = await writeOnly(b.id, only)
      expect(r.ok, only.join()).toBe(false); expect(r.output, only.join()).toContain(why); expect(r.output).toContain('没有动项目')
    }
    expect(rec(b.id)).toEqual(before); expect(inDl()).toEqual(files); expect(tree(live)).toEqual(project)
    // 成对的一起挑就行
    expect(...heard(await writeOnly(b.id, ['NAME.txt', 'name.txt', 'gone.txt', 'gone.txt/inner.txt']))).toMatchObject({ ok: true, status: 'written-back' })
    expect(readdirSync(live).sort()).toEqual(['NAME.txt', 'doc.txt', 'gone.txt', 'old.txt'].sort()); expect(tree(live)).toMatchObject({ 'gone.txt/inner.txt': '里面\n', 'old.txt': 'v1\n' })
  }, 300_000)

  it.concurrent('不能挑的时候不挑：直接改项目的、正在干活的、不是“包已出”的、写到一半的那一版。整包写回照旧能用', async ({ expect }) => {
    const { live, dl, service, four, host, rec, writeOnly, click } = await rig()
    const b = await four(), before = structuredClone(rec(b.id)), start = tree(live)
    const refusedAs = async (patch: Partial<ThreadRecord>, why: string) => {
      await host.threads.put(b.id, { ...before, ...patch })
      const r = await writeOnly(b.id, ['doc.txt'])
      expect(r.ok, why).toBe(false); expect(r.output).toContain(why); expect(rec(b.id).package).toEqual(before.package); expect(tree(live)).toEqual(start)
    }
    await refusedAs({ direct: true }, '直接改项目')
    await refusedAs({ status: 'conflict' }, '不能挑着写')
    await refusedAs({ redo: true }, '不能挑着写')
    await refusedAs({ pickUp: { midTurn: true } as never }, '正在干活')
    await host.threads.put(b.id, before)
    const live0 = service.liveAgent.bind(service); service.liveAgent = (() => ({ status: 'running' })) as never
    try { expect(await writeOnly(b.id, ['doc.txt'])).toMatchObject({ ok: false, output: '这个分支正在干活，等它停下再写回。' }) } finally { service.liveAgent = live0 }
    // 这一版的写回脚本已经动过手（写到一半 DSH 被关掉了）：先让它写完，不然已经写进去的再也撤销不了
    const backup = join(dl, 'tercet-dsh-backup', before.package!.name)
    mkdirSync(backup, { recursive: true }); put(backup, '.tercet-dsh-applied.txt', 'doc.txt\n')
    const r = await writeOnly(b.id, ['doc.txt'])
    expect(r.ok).toBe(false); expect(r.output).toContain('已经往项目里写过一部分'); expect(rec(b.id)).toEqual(before)
    rmSync(backup, { recursive: true, force: true })
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(live)).toEqual(DONE)
  }, 300_000)

  it.concurrent('写到一半出错、脚本已经把动过的全放回去了：不算“写过一部分”，照样能去掉几个再写；清单读不出来的才当成写过', async ({ expect }) => {
    const { live, dl, branch, delivery, rec, writeOnly, click } = await rig()
    const b = await branch()
    mkdirSync(join(b.wt, 'notes')); put(join(b.wt, 'notes'), 'x.txt', '记的\n'); put(b.wt, 'new.txt', '新加的\n')
    await delivery.deliver(b.id, summary, signal)
    // 项目里有个就叫 notes 的文件：检查时看不出来，真写的时候才发现建不了这个文件夹，脚本把已经写的放回去
    put(live, 'notes', '我的笔记\n')
    const before = tree(live), name = rec(b.id).package!.name, backup = join(dl, 'tercet-dsh-backup', name), list = join(backup, '.tercet-dsh-applied.txt')
    expect(...heard(await click(b.id, 'Check'))).toMatchObject({ ok: true })
    const failed = await click(b.id, 'Apply')
    expect(failed.ok, failed.output).toBe(false); expect(failed.output).toContain('已经全部放回原样'); expect(tree(live)).toEqual(before); expect(rec(b.id).status).toBe('packaged')
    // 脚本留下的：备份文件夹在，“写过哪些”的清单没有
    expect([existsSync(backup), existsSync(list)]).toEqual([true, false])
    // 清单在、可是读不出来（这里拿一个文件夹占着它的名字）：拿不准，当成写过，不让挑
    mkdirSync(list)
    const unsure = await writeOnly(b.id, ['new.txt'])
    expect(unsure.ok).toBe(false); expect(unsure.output).toContain('已经往项目里写过一部分'); expect(rec(b.id).package!.name).toBe(name)
    rmSync(list, { recursive: true })
    // 清单没有：脚本动手之前先写清单，全放回去了才删掉它，所以项目里没有这一版写的东西，能挑
    const r = await writeOnly(b.id, ['new.txt'])
    expect(r, r.output).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(live)).toEqual({ ...before, 'new.txt': '新加的\n' })
    expect(rec(b.id).package!.pickedFrom!.left.map(c => c.path)).toEqual(['notes/x.txt'])
  }, 300_000)

  it.concurrent('交付以后它又接着改了要写的那个文件：只写一部分也不会和自己撞上，后改的留在副本里；没交付的活插件不替它交，等它自己交付时一起带上', async ({ expect }) => {
    const { live, delivery, four, rec, post, writeOnly, click, settled, copy, listed } = await rig()
    const b = await four(), later = line(MINE, 2, '分支后来又改的第2行')
    put(b.wt, 'doc.txt', later)
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'new.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(text(live, 'doc.txt')).toBe(MINE)
    expect(rec(b.id).toMerge ?? []).toEqual([]); expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: { ...DONE, 'doc.txt': later } })
    // 副本里有它交付以后又改、还没交付的东西：“写回剩下的”不替它交出去，手上写回过的那一版照旧
    const held = structuredClone(rec(b.id).package)
    const r = await post('pack-rest', { threadId: b.id })
    expect(r.ok).toBe(false); expect(r.error).toContain('还没交付'); expect(r.error).not.toContain('多半'); expect(rec(b.id)).toMatchObject({ status: 'written-back', package: held }); expect(text(b.wt, 'doc.txt')).toBe(later)
    // 它自己交付：新的一版里是后改的那一处，加上当初没挑的三个
    await delivery.deliver(b.id, summary, signal)
    expect(listed(b.id)).toEqual(['M doc.txt', 'D gone.txt', 'D name.txt', 'A renamed.txt']); expect(rec(b.id).package).not.toHaveProperty('pickedFrom')
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual({ ...DONE, 'doc.txt': later })
  }, 300_000)

  it.concurrent('写回一部分以后还没来得及换基线就撤销了，这期间它又改了写过的文件：撤销后副本照样合得上，写了的、没挑的、后改的都在', async ({ expect }) => {
    const { live, service, delivery, four, rec, click, settled, copy } = await rig()
    const b = await four(), later = line(MINE, 2, '分支后来又改的第2行'), start = tree(live)
    expect(await delivery.pick(b.id, rec(b.id).package!, ['doc.txt', 'new.txt'])).toHaveProperty('name')
    // 写的那一下它正好开工了：写回后先换基线的那一步让开，等着换的两个都还记着
    const live0 = service.liveAgent.bind(service); service.liveAgent = (() => ({ status: 'running' })) as never
    try { expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); await settled() } finally { service.liveAgent = live0 }
    expect(rec(b.id).toMerge).toHaveLength(2); expect(rec(b.id).toMerge![0]).toEqual({ commit: rec(b.id).package!.pickedFrom!.join, main: '' })
    put(b.wt, 'doc.txt', later)
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(start)
    // 撤销以后等着换的：先是“副本认得那个提交”的那一个，再是撤销留下的
    expect(rec(b.id).toMerge).toHaveLength(2); expect(rec(b.id).toMerge![0].commit).toBe(rec(b.id).package!.pickedFrom!.join)
    expect(await service.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(rec(b.id).toMerge ?? []).toEqual([]); expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: { ...DONE, 'doc.txt': later } })
  }, 300_000)

  it.concurrent('撤销只写了一部分的写回以后，你又亲手改了写过的那个文件的同一行：不会被分支悄悄盖掉，会说撞上了；它合好再交，五样改动都在', async ({ expect }) => {
    const { live, service, delivery, four, rec, writeOnly, click, settled, listed } = await rig()
    const b = await four(), clash = line(DOC, 2, '你也改了第2行')
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'new.txt']))).toMatchObject({ ok: true }); await settled()
    const sync = service.syncLocked; service.syncLocked = (async () => { throw new Error('同步不了') }) as never
    try { expect((await click(b.id, 'Undo')).ok).toBe(true) } finally { service.syncLocked = sync }
    expect(rec(b.id).package).toMatchObject({ undone: true }); expect(text(live, 'doc.txt')).toBe(DOC)
    put(live, 'doc.txt', clash)
    const note = await service.refreshBaseline(rec(b.id), signal)
    expect(note).toContain('- doc.txt'); expect(note).toContain('thread_merge_main')
    expect([text(b.wt, 'doc.txt'), text(b.wt, 'new.txt'), text(b.wt, 'renamed.txt'), text(b.wt, 'gone.txt')]).toEqual([MINE, '新加的\n', '名字\n', undefined])
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow('doc.txt'); expect(text(live, 'doc.txt')).toBe(clash)
    expect(await delivery.mergeMain(b.id)).toContain('1 个文件冲突')
    const both = line(clash, 8, '分支合的时候加的第8行'); put(b.wt, 'doc.txt', both)
    await delivery.deliver(b.id, summary, signal)
    expect(listed(b.id)).toEqual(ALL); expect(rec(b.id).package).not.toHaveProperty('pickedFrom')
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual({ ...DONE, 'doc.txt': both })
  }, 400_000)

  it.concurrent('挑了没写就放着、挑了又改主意：下载文件夹里始终只有手上这一版，没有没人管的包；删掉分支以后一个不留', async ({ expect }) => {
    const { live, work, service, delivery, four, host, rec, writeOnly, settled, listed, inDl } = await rig()
    const b = await four(), whole = structuredClone(rec(b.id).package!), start = tree(live)
    // 照挑的出了一版，还没写（页面关了）
    expect(await delivery.pick(b.id, whole, ['doc.txt'])).toMatchObject({ name: rec(b.id).package!.name }); await settled()
    const one = rec(b.id).package!
    expect(inDl()).toEqual([one.name + '.zip']); expect(rec(b.id)).toMatchObject({ status: 'packaged' }); expect(rec(b.id).diskPackages).toBeUndefined(); expect(tree(live)).toEqual(start)
    expect(one.pickedFrom!.left).toHaveLength(4)
    // 又换了一种挑法，还是没写
    expect(await delivery.pick(b.id, one, ['doc.txt', 'new.txt'])).toMatchObject({ name: rec(b.id).package!.name }); await settled()
    const two = rec(b.id).package!
    expect(inDl()).toEqual([two.name + '.zip']); expect(listed(b.id)).toEqual(['M doc.txt', 'A new.txt']); expect(two.pickedFrom).toMatchObject({ whole: whole.head })
    expect(git(work, 'for-each-ref', '--format=%(objectname)', 'refs/tercet-dsh/picked').trim()).toBe(two.pickedFrom!.join)
    // 拿上一种挑法再来（界面没刷新）：不认
    expect(await delivery.pick(b.id, one, ['doc.txt'])).toEqual({ refused: Delivery.NEWER_VERSION }); expect(rec(b.id).package!.name).toBe(two.name)
    // 最后都勾上写进去：和整包写回一样
    expect(...heard(await writeOnly(b.id, whole.paths))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const done = rec(b.id).package!
    expect(inDl()).toEqual([done.name, done.name + '.zip', 'backup/' + done.name].sort()); expect(tree(live)).toEqual(DONE)
    expect(git(work, 'for-each-ref', 'refs/tercet-dsh/picked').trim()).toBe('')
    service.disk.settleMs = 0
    await service.forgetThread(host.threads.get(b.id)!); await service.disk.idle()
    expect(inDl()).toEqual([])
  }, 300_000)

  it.concurrent('写回剩下的：分支里其实已经没有没写回的了，就把“还有几个没写”收走；出包那一步出了错，手上写回过的那一版和“撤销写回”都还在', async ({ expect }) => {
    const { live, dl, root, service, four, rec, post, writeOnly, click, settled } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'gone.txt', 'name.txt', 'renamed.txt']))).toMatchObject({ ok: true }); await settled()
    expect(leftUnwritten(rec(b.id))).toBe(1)
    // 下载文件夹不见了（移动硬盘拔了）：出不成，但状态不能掉成“干活中”
    const away = join(root, 'dl-away')
    renameSync(dl, away)
    const failed = await post('pack-rest', { threadId: b.id })
    renameSync(away, dl)
    expect(failed.ok).toBe(false); expect(failed.error).toContain('剩下的没出成'); expect(failed.error).toContain('下载文件夹不存在')
    expect(rec(b.id)).toMatchObject({ status: 'written-back' }); expect(leftUnwritten(rec(b.id))).toBe(1)
    // 你自己在项目里放了一样的 new.txt，它开工时核对过基线：分支里没有没写回的了
    put(live, 'new.txt', '新加的\n')
    expect(await service.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true, message: '分支里已经没有没写回的改动了。', status: 'written-back' })
    expect(leftUnwritten(rec(b.id))).toBe(0); expect(rec(b.id).package!.pickedFrom!.left).toEqual([])
    // 没有可写的了，再点就说没有；撤销照样只退回当初写的那四个
    expect((await post('pack-rest', { threadId: b.id })).error).toContain('没有挑剩下')
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual({ ...START, 'new.txt': '新加的\n' })
  }, 300_000)

  it.concurrent('写回一部分以后，你把刚写进去的那一行又改了：副本里没有它没交付的东西，剩下的照样出得来，里面正好是没挑的', async ({ expect }) => {
    const { live, four, rec, post, writeOnly, click, settled, copy, listed } = await rig()
    const b = await four(), yours = line(MINE, 2, '你把刚写进去的第2行又改了')
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'new.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    put(live, 'doc.txt', yours)
    const r = await post('pack-rest', { threadId: b.id })
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, status: 'packaged' }); expect(listed(b.id)).toEqual(['D gone.txt', 'D name.txt', 'A renamed.txt'])
    // 你后改的那一行合进了副本，没有被分支的盖掉
    expect(copy(b)).toMatchObject({ dirty: '', merging: false, files: { ...DONE, 'doc.txt': yours } })
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(live)).toEqual({ ...DONE, 'doc.txt': yours }); expect(rec(b.id).package).toMatchObject({ rest: true })
  }, 300_000)

  it.concurrent('改名的那一对只挑了“删掉旧名字”的那一半：剩下的照样出得来，新名字那一半在里面', async ({ expect }) => {
    const { live, four, post, writeOnly, click, settled, listed } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'name.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(tree(live)).toEqual({ 'doc.txt': MINE, 'old.txt': 'v1\n', 'gone.txt': '要删的\n' })
    const r = await post('pack-rest', { threadId: b.id })
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, status: 'packaged' }); expect(listed(b.id)).toEqual(['D gone.txt', 'A new.txt', 'A renamed.txt'])
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual(DONE)
  }, 300_000)

  it.concurrent('改名的那一对只挑了一半写回、撤销了，再换一种挑法（还是只挑那一半）写回：副本里没有它没交付的东西，剩下的照样出得来', async ({ expect }) => {
    const { live, four, post, writeOnly, click, settled, listed } = await rig()
    const b = await four(), start = tree(live)
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'name.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect((await click(b.id, 'Undo')).ok).toBe(true); expect(tree(live)).toEqual(start)
    expect(...heard(await writeOnly(b.id, ['name.txt', 'new.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const r = await post('pack-rest', { threadId: b.id })
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, status: 'packaged' }); expect(listed(b.id)).toEqual(['M doc.txt', 'D gone.txt', 'A renamed.txt'])
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual(DONE)
  }, 400_000)

  /** 整包写回以后项目又变了：变的是什么、怎么撤销；返回最后项目里比分支交的多出来的样子。 */
  const changes: Array<[string, (r: Rig, id: string) => Promise<Record<string, string>>]> = [
    ['你改了别的文件', async (r, id) => { put(r.live, 'old.txt', '你改的\n'); await r.click(id, 'Undo'); return { 'old.txt': '你改的\n' } }],
    ['别的分支写回了', async (r, id) => {
      const other = await r.branch(); put(other.wt, 'old.txt', 'v2\n'); await r.delivery.deliver(other.id, summary, signal)
      await r.click(other.id, 'Apply'); await r.settled(); await r.click(id, 'Undo'); return { 'old.txt': 'v2\n' }
    }],
    ['撤销以后、同步之前你又改了写过的那个文件的别处', async (r, id) => {
      const sync = r.service.syncLocked; r.service.syncLocked = (async () => { throw new Error('同步不了') }) as never
      try { await r.click(id, 'Undo') } finally { r.service.syncLocked = sync }
      put(r.live, 'doc.txt', YOURS); await r.service.refreshBaseline(r.rec(id), signal); return { 'doc.txt': BOTH }
    }],
  ]
  for (const [what, change] of changes) it.concurrent(`整包写回以后${what}、撤销、再挑着写：分支里没有没交付的东西，剩下的照样出得来（撤销时插件自己造的那几个提交不算分支后来做的）`, async ({ expect }) => {
    const r = await rig(), b = await r.four()
    expect(...heard(await r.click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); await r.settled()
    const also = await change(r, b.id); expect(r.rec(b.id).status).toBe('packaged'); expect(tree(r.live)).toEqual({ ...START, ...also, ...'doc.txt' in also ? { 'doc.txt': YOURS } : {} }); await r.settled()
    expect(...heard(await r.writeOnly(b.id, ['new.txt', 'renamed.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await r.settled()
    expect(...heard(await r.post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(['M doc.txt', 'D gone.txt', 'D name.txt'])
    expect(...heard(await r.click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(r.live)).toEqual({ ...DONE, ...also })
  }, 400_000)

  it.concurrent('剩下的那一版整个写回、撤销、再挑着写：再点“写回剩下的”照样出得来，正好是这回没挑的', async ({ expect }) => {
    const { live, four, post, writeOnly, click, settled, listed } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'renamed.txt']))).toMatchObject({ ok: true }); await settled()
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true }); expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); await settled()
    put(live, 'old.txt', '你改的\n'); expect((await click(b.id, 'Undo')).ok).toBe(true); await settled()
    expect(...heard(await writeOnly(b.id, ['gone.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const rest = await post('pack-rest', { threadId: b.id })
    expect(rest, JSON.stringify(rest)).toMatchObject({ ok: true, status: 'packaged' }); expect(listed(b.id)).toEqual(['D name.txt', 'A new.txt'])
    expect(...heard(await click(b.id, 'Apply'))).toMatchObject({ ok: true }); expect(tree(live)).toEqual({ ...DONE, 'old.txt': '你改的\n' })
  }, 500_000)

  it.concurrent('副本里有一次合并，照原样再合一遍对不上，插件也不认得它：说没能确认，不说是它又改过；手上那一版照旧', async ({ expect }) => {
    const { four, rec, post, writeOnly, settled } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const held = structuredClone(rec(b.id).package), at = (x: string) => git(b.wt, 'rev-parse', x).trim()
    put(b.wt, 'new.txt', '合的时候另外写的\n'); git(b.wt, 'add', '-A')
    git(b.wt, 'reset', '-q', '--hard', git(b.wt, 'commit-tree', git(b.wt, 'write-tree').trim(), '-p', at('HEAD'), '-p', at('main'), '-m', '合并').trim())
    const r = await post('pack-rest', { threadId: b.id })
    expect(r.ok).toBe(false); expect(r.error).toContain('没能确认'); expect(r.error).not.toContain('还没交付的改动'); expect(rec(b.id)).toMatchObject({ status: 'written-back', package: held })
  }, 300_000)

  it.concurrent('检查命令在副本里留下了没被忽略的文件：插件分不清是不是它要交的，不替它出，话里也不说是它改的；它自己交付就都带上', async ({ expect }) => {
    const { delivery, four, rec, post, writeOnly, click, settled, listed } = await rig(() => 'Set-Content -LiteralPath check-out.log -Value 1')
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'new.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const held = structuredClone(rec(b.id).package)
    const r = await post('pack-rest', { threadId: b.id })
    expect(r.ok).toBe(false); expect(r.error).toContain('还没交付'); expect(r.error).toContain('检查命令留下了文件'); expect(r.error).not.toContain('多半')
    expect(rec(b.id)).toMatchObject({ status: 'written-back', package: held }); expect(leftUnwritten(rec(b.id))).toBe(3)
    await delivery.deliver(b.id, summary, signal)
    expect(listed(b.id)).toEqual(['A check-out.log', 'D gone.txt', 'D name.txt', 'A renamed.txt'])
    expect((await click(b.id, 'Check')).ok).toBe(true)
  }, 300_000)

  it.concurrent('审查查出要改的已经交给它、它还没交新的一版：不替它出剩下的（包名一换，界面会以为它改过一轮了）；它交了以后照常', async ({ expect }) => {
    const { host, four, rec, post, writeOnly, settled, listed } = await rig()
    const b = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt', 'renamed.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const held = structuredClone(rec(b.id).package!)
    await host.threads.put('rv', { ...rec(b.id), id: 'rv', name: 'rv', sessionId: 's-rv', kind: 'research', reviewOf: b.id, status: 'reported', package: undefined, worktreePath: undefined, reviewResult: { verdict: 'fix', findings: [], handed: 'sent', pkg: held.name } } as never)
    await host.threads.update(b.id, (t: ThreadRecord) => ({ ...t, reviewedBy: 'rv' }))
    const no = await post('pack-rest', { threadId: b.id })
    expect(no.ok).toBe(false); expect(no.error).toContain('审查查出要改的已经交给它了'); expect(rec(b.id)).toMatchObject({ status: 'written-back', package: held })
    await host.threads.update('rv', (t: ThreadRecord) => ({ ...t, reviewResult: { ...t.reviewResult!, handed: 'spent' } }) as ThreadRecord)
    expect(...heard(await post('pack-rest', { threadId: b.id }))).toMatchObject({ ok: true, status: 'packaged' }); expect(listed(b.id)).toEqual(['D gone.txt', 'D name.txt', 'A new.txt'])
  }, 300_000)

  it.concurrent('删掉只写回了一部分的分支：先提醒还有几个文件没写进项目、会跟着分支没了；全写了的不提', async ({ expect }) => {
    const { service, host, four, rec, writeOnly, click, settled } = await rig()
    const b = await four(), all = await four()
    expect(...heard(await writeOnly(b.id, ['doc.txt']))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    const warned = await deleteWarnings(service, { threadId: b.id })
    expect(warned).toHaveLength(1); expect(warned[0]).toContain('只写回了一部分，另外 4 个文件没写进项目（删掉以后它们跟着分支一起收走，不能再点写回）'); expect(warned[0]).toContain('b1')
    // 你把它标成已完成了，没写的那几个也还是会跟着没
    await host.threads.put(b.id, { ...rec(b.id), status: 'resolved', resolvedFrom: 'written-back' })
    expect((await deleteWarnings(service, { threadId: b.id }))[0]).toContain('另外 4 个文件没写进项目')
    // 全写了的：没有这一句
    expect(...heard(await click(all.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); await settled()
    expect(await deleteWarnings(service, { threadId: all.id })).toEqual([])
  }, 300_000)

  it.concurrent('挑文件时挂的那个名字不留在库里：挑了没写、分支又交了新的一版，去掉；挑了没写就删掉分支，去掉；每天清理时没人认的也去掉，还用着的留着', async ({ expect }) => {
    const { work, service, delivery, four, host, rec, settled } = await rig()
    const refs = () => git(work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/picked').trim().split('\n').filter(Boolean)
    const a = await four(), b = await four(), c = await four()
    for (const x of [a, b, c]) expect(await delivery.pick(x.id, rec(x.id).package!, ['new.txt'])).toHaveProperty('name')
    await settled(); expect(refs()).toEqual(['refs/tercet-dsh/picked/b1', 'refs/tercet-dsh/picked/b2', 'refs/tercet-dsh/picked/b3'])
    // a：挑了没写，它自己又交了新的一版
    put(a.wt, 'more.txt', '后来加的\n'); await delivery.deliver(a.id, summary, signal); await settled()
    expect(rec(a.id).package).not.toHaveProperty('pickedFrom'); expect(refs()).toEqual(['refs/tercet-dsh/picked/b2', 'refs/tercet-dsh/picked/b3'])
    // b：挑了没写就删掉
    service.disk.settleMs = 0
    await service.forgetThread(host.threads.get(b.id)!); await service.disk.idle()
    expect(refs()).toEqual(['refs/tercet-dsh/picked/b3'])
    // 每天清理：指的不是手上那一版的清掉；登记里没有的分支，放满 30 天才清（登记可能退回过旧的）；c 还用着的不动
    await host.threads.put(a.id, { ...rec(a.id), updatedAt: new Date(Date.now() + 1000).toISOString() } as never)
    const stray = git(work, 'rev-parse', 'main').trim()
    git(work, 'update-ref', 'refs/tercet-dsh/picked/ghost', stray); git(work, 'update-ref', 'refs/tercet-dsh/picked/b1', stray)
    await service.disk.sweep(Date.now() + 3 * 86_400_000); await service.disk.idle()
    expect(refs()).toEqual(['refs/tercet-dsh/picked/b3', 'refs/tercet-dsh/picked/ghost'])
    await service.disk.sweep(Date.now() + 33 * 86_400_000); await service.disk.idle()
    expect(refs()).toEqual(['refs/tercet-dsh/picked/b3']); expect(git(work, 'rev-parse', 'refs/tercet-dsh/picked/b3').trim()).toBe(rec(c.id).package!.pickedFrom!.join)
  }, 400_000)

  it.concurrent('界面开着旧的那一版、勾都没动就点确认：这期间另一处已经挑成了别的一版，不写，说“已经是新的一版了”；不带是哪一版的请求和原来一样', async ({ expect }) => {
    const { live, delivery, four, rec, post } = await rig()
    const b = await four(), whole = structuredClone(rec(b.id).package!)
    // 另一个窗口挑成了只写一个文件的那一版（还没写）
    expect(await delivery.pick(b.id, whole, ['doc.txt'])).toHaveProperty('name')
    for (const mode of ['Check', 'Apply', 'Undo']) {
      const stale = await post('writeback', { threadId: b.id, mode, pkg: whole.name, head: whole.head })
      expect(stale, mode).toMatchObject({ ok: false, again: true, newer: true, status: 'packaged' }); expect(stale.output).toContain('它手上已经是新的一版了，这次什么都没动')
    }
    // 去掉了几个勾再点的也一样
    expect(await post('write-picked', { threadId: b.id, pkg: whole.name, head: whole.head, only: ['new.txt'] })).toMatchObject({ ok: false, again: true, newer: true, output: Delivery.NEWER_VERSION })
    expect(tree(live)).toEqual(START); expect(rec(b.id).status).toBe('packaged')
    // 点的时候还是那一版、排队等着写的这一会儿里别处换了的：一样不写、一样的话
    const seen = rec(b.id).package!, swap = delivery.pick(b.id, seen, ['doc.txt', 'new.txt']), late = await post('writeback', { threadId: b.id, mode: 'Apply', pkg: seen.name, head: seen.head })
    expect(await swap).toHaveProperty('name'); expect(late).toMatchObject({ ok: false, again: true, newer: true, status: 'packaged', output: Delivery.NEWER_VERSION }); expect(tree(live)).toEqual(START)
    expect(await delivery.pick(b.id, rec(b.id).package!, ['doc.txt'])).toHaveProperty('name')
    // 带着现在这一版的：照常
    const now = rec(b.id).package!
    expect(...heard(await post('writeback', { threadId: b.id, mode: 'Check', pkg: now.name, head: now.head }))).toMatchObject({ ok: true })
    // 不带是哪一版的（旧的界面、命令行）：和原来一样，写的是手上这一版
    expect(...heard(await post('writeback', { threadId: b.id, mode: 'Apply' }))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(live)).toEqual({ ...START, 'doc.txt': MINE })
  }, 300_000)

  it.concurrent('正解压、正检查的时候别处换了一版、旧的包也清掉了：不管断在哪一步，都说“已经是新的一版”，不说包被改过，也不甩一段报错；什么都没写', async ({ expect }) => {
    // 在第几次起 PowerShell 的那一下换；skip：那一次什么都不做就回来（解压完、还没核对，解开的文件夹就没了）
    const steps: Array<[string, 'Check' | 'Apply', number, boolean]> = [
      ['检查，解压之前', 'Check', 1, false], ['写回，解压之前', 'Apply', 1, false], ['检查，解压完还没核对', 'Check', 1, true], ['写回，解压完还没核对', 'Apply', 1, true], ['检查，脚本正要跑', 'Check', 2, false],
    ]
    for (const [what, mode, at, skip] of steps) {
      const r = await rig(), b = await r.four(), whole = structuredClone(r.rec(b.id).package!), sub = r.host.ctx.subprocess as unknown as Subprocess, find = sub.resolveExecutable.bind(sub), spawn = sub.spawn.bind(sub)
      let shells = 0, idle = false
      sub.resolveExecutable = async (command) => {
        if (!/powershell/i.test(command) || ++shells !== at) return find(command)
        expect(await r.delivery.pick(b.id, whole, ['doc.txt']), what).toHaveProperty('name'); await r.settled()
        expect(existsSync(whole.zipPath), what).toBe(false); idle = skip
        return find(command)
      }
      sub.spawn = (spec) => { const argv = idle ? ['powershell.exe', '-NoProfile', '-Command', 'exit 0'] : spec.argv; idle = false; return spawn({ ...spec, argv }) }
      const got = await r.post('writeback', { threadId: b.id, mode, pkg: whole.name, head: whole.head })
      expect(shells, what).toBeGreaterThanOrEqual(at); expect(got, what + JSON.stringify(got)).toMatchObject({ ok: false, again: true, newer: true, output: Delivery.NEWER_VERSION, status: 'packaged' })
      expect(tree(r.live), what).toEqual(START); expect(r.rec(b.id).package!.pickedFrom!.left, what).toHaveLength(4)
    }
  }, 500_000)

  it.concurrent('看某个文件的改动：名字里有方括号、星号的，只给这一个文件的，不会把名字像它的别的文件也带出来', async ({ expect }) => {
    const { branch, delivery, post } = await rig()
    const b = await branch()
    put(b.wt, '[id].txt', '方括号的\n'); put(b.wt, 'i.txt', '字母 i 的\n'); put(b.wt, 'd.txt', '字母 d 的\n')
    await delivery.deliver(b.id, summary, signal)
    const shown = await post('diff', { threadId: b.id, path: '[id].txt' })
    expect(shown.ok).toBe(true); expect(shown.diff).toContain('+方括号的'); expect(shown.diff).not.toContain('字母')
    expect((await post('diff', { threadId: b.id, path: 'i.txt' })).diff).toContain('+字母 i 的')
  }, 240_000)

  it.concurrent('让中控写回一版先前挑过、还没写的：写的就是你挑的那几个，照实说另外几个没写', async ({ expect }) => {
    const { live, host, service, delivery, four, rec } = await rig()
    const b = await four(), tools = new Map<string, any>(), events: object[] = []
    ;(host.agent.session as any).snapshotEvents = () => events
    registerCoordinatorTools({ ...host.ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, service)
    expect(await delivery.pick(b.id, rec(b.id).package!, ['doc.txt'])).toHaveProperty('name')
    events.push({ type: 'user/message', data: { id: 'm1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '把 b1 写回项目' }] } })
    const told = String(await tools.get('thread_writeback').execute({ name: 'b1', action: 'apply', quote: '把 b1 写回项目' }, { agent: host.agent, signal }))
    expect(tree(live)).toEqual(START) // 只摆了卡片，他没点，一个字节都没写
    const said = await nod(service, told)
    expect(said).toContain('已写回项目，改了 1 个文件'); expect(said).toContain('他先前只挑了这几个，另外 4 个没写进去，还留在分支里')
    expect(tree(live)).toEqual({ ...START, 'doc.txt': MINE }); expect(rec(b.id)).toMatchObject({ status: 'written-back' })
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('写回前挑文件，做到一半 DSH 被关掉', () => {
  /** 重开以后：副本里五样改动都在；写回剩下的，新的一版里正好是没挑的那几个；写进去以后项目就是分支交的样子。 */
  const finish = async (r: Awaited<ReturnType<typeof rig>>, by: ReturnType<Awaited<ReturnType<typeof rig>>['start']>, b: { id: string; wt: string }, rest: string[], expect: (x: unknown, m?: string) => any) => {
    await r.settled(by.service)
    expect(await by.service.refreshBaseline(r.rec(b.id), signal)).toBe('')
    expect(r.copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE }); expect(r.rec(b.id).toMerge ?? []).toEqual([]); expect(r.rec(b.id).moving).toBeUndefined()
    const packed = await r.post('pack-rest', { threadId: b.id }, by.routes)
    expect(packed, JSON.stringify(packed)).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(rest)
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); await r.settled(by.service)
    expect(tree(r.live)).toEqual(DONE)
    const last = r.rec(b.id).package!
    expect(r.inDl()).toEqual([last.name, last.name + '.zip', 'backup/' + last.name].sort())
  }
  const PICK = ['doc.txt', 'renamed.txt'], REST = ['D gone.txt', 'D name.txt', 'A new.txt'], PARTLY = { ...START, 'doc.txt': MINE, 'renamed.txt': '名字\n' }

  it.concurrent('照挑的出包，刚开始造那个提交就被关掉：登记、项目、下载文件夹都没变；再点一次照常', async ({ expect }) => {
    const r = await rig(), b = await r.four(), before = structuredClone(r.rec(b.id)), files = r.inDl()
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { git: argv => argv.includes('commit-tree') })
    expect(r.rec(b.id)).toEqual(before); expect(r.inDl()).toEqual(files); expect(tree(r.live)).toEqual(START)
    expect(...heard(await r.writeOnly(b.id, PICK, by.routes))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(PARTLY)
    await finish(r, by, b, REST, expect)
  }, 400_000)

  it.concurrent('压缩包放进了下载文件夹，还没记成手上那一版就被关掉：手上还是分支交的那一版；整包写回以后，多出来的那个包被清掉', async ({ expect }) => {
    const r = await rig(), b = await r.four(), whole = structuredClone(r.rec(b.id).package!)
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { record: (next, cur) => next.package?.name !== cur.package?.name })
    expect(r.rec(b.id).package).toEqual(whole); expect(r.rec(b.id).status).toBe('packaged'); expect(tree(r.live)).toEqual(START)
    // 多出来的那个包在账上记着，文件也确实在
    const stray = r.rec(b.id).diskPackages!
    expect(stray).toHaveLength(1); expect(r.inDl()).toEqual([whole.name + '.zip', stray[0].name + '.zip'].sort())
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); await r.settled(by.service)
    expect(tree(r.live)).toEqual(DONE); expect(r.rec(b.id).diskPackages).toBeUndefined()
    expect(r.inDl()).toEqual([whole.name, whole.name + '.zip', 'backup/' + whole.name].sort())
  }, 400_000)

  it.concurrent('挑的那一版记下了、写回脚本还没跑就被关掉：项目没动，手上是挑出来的那一版；照原样确认，写的就是当初挑的', async ({ expect }) => {
    const r = await rig(), b = await r.four()
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { shell: argv => argv.some(a => a.includes('-Mode Apply')) })
    expect(tree(r.live)).toEqual(START); expect(r.rec(b.id)).toMatchObject({ status: 'packaged' }); expect(r.listed(b.id)).toEqual(['M doc.txt', 'A renamed.txt'])
    expect(r.rec(b.id).package!.pickedFrom!.left.map(c => c.path)).toEqual(['gone.txt', 'name.txt', 'new.txt'])
    await r.settled(by.service); expect(r.inDl().filter(x => x.endsWith('.zip'))).toEqual([r.rec(b.id).package!.name + '.zip'])
    expect(...heard(await r.click(b.id, 'Check', by.service))).toMatchObject({ ok: true })
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(PARTLY)
    await finish(r, by, b, REST, expect)
  }, 400_000)

  it.concurrent('脚本写完了、还没记成“已写回”就被关掉：再点一次认出已经写过；撤销照样退得回去；重新写、写回剩下的都对', async ({ expect }) => {
    const r = await rig(), b = await r.four()
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { record: (next, cur) => next.status === 'written-back' && cur.status !== 'written-back' })
    expect(tree(r.live)).toEqual(PARTLY); expect(r.rec(b.id)).toMatchObject({ status: 'packaged' }); expect(r.rec(b.id).package!.landed).toBeUndefined()
    // 这时候想换一种挑法：不让，先把这一版写完（不然已经写进去的两个再也撤销不了）
    const again = await r.writeOnly(b.id, ['doc.txt'], by.routes)
    expect(again.ok).toBe(false); expect(again.output).toContain('已经往项目里写过一部分'); expect(tree(r.live)).toEqual(PARTLY)
    const retry = await r.click(b.id, 'Apply', by.service)
    expect(retry, retry.output).toMatchObject({ ok: true, status: 'written-back' }); expect(retry.output).toContain('已经写过')
    expect((await r.click(b.id, 'Undo', by.service)).ok).toBe(true); expect(tree(r.live)).toEqual(START)
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(PARTLY)
    await finish(r, by, b, REST, expect)
  }, 500_000)

  it.concurrent('记成了“已写回”、新基线还没记下就被关掉：重开以后照样是“只写了一部分”，等它的接着等，不用它先开工就能写回剩下的', async ({ expect }) => {
    const r = await rig(), b = await r.four()
    const next = await r.branch({ status: 'queued', after: [b.id] })
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { record: (n, cur) => Boolean(n.package?.landed) && !cur.package?.landed })
    expect(tree(r.live)).toEqual(PARTLY); expect(r.rec(b.id)).toMatchObject({ status: 'written-back' }); expect(r.rec(b.id).package!.landed).toBeUndefined()
    // 新基线没记上，可它只写了一部分这件事不能跟着没了：还有三个没写，等它的分支接着等，放多久都不自动收起
    const all = [r.rec(b.id), r.rec(next.id)]
    expect(leftUnwritten(r.rec(b.id))).toBe(3); expect(waitingFor(r.rec(next.id), all).map(t => t.id)).toEqual([b.id]); expect(isStale({ ...r.rec(b.id), updatedAt: '2020-01-01T00:00:00Z' }, false)).toBe(false)
    expect(await by.service.launchQueued(by.service.projects.get(r.pid)!, r.host.agent)).toEqual([]); expect(r.rec(next.id).status).toBe('queued')
    // 直接点“写回剩下的”：先补上新基线，再出剩下的那一版
    const packed = await r.post('pack-rest', { threadId: b.id }, by.routes)
    expect(packed, JSON.stringify(packed)).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(REST)
    expect(r.copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE })
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(DONE)
  }, 400_000)

  it.concurrent('记成了“已写回”、新基线还没记下就被关掉，重开以后撤销：项目回到写之前，五样改动都还是分支没写回的', async ({ expect }) => {
    const r = await rig(), b = await r.four()
    const by = await killedAt(r, () => r.writeOnly(b.id, PICK), { record: (n, cur) => Boolean(n.package?.landed) && !cur.package?.landed })
    expect(leftUnwritten(r.rec(b.id))).toBe(3)
    expect((await r.click(b.id, 'Undo', by.service)).ok).toBe(true); expect(tree(r.live)).toEqual(START); expect(leftUnwritten(r.rec(b.id))).toBe(0)
    expect(await by.service.refreshBaseline(r.rec(b.id), signal)).toBe('')
    expect(r.copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE }); expect(r.rec(b.id).toMerge ?? []).toEqual([])
    await by.delivery.deliver(b.id, summary, signal); expect(r.listed(b.id)).toEqual(ALL)
  }, 400_000)

  it.concurrent('写回后换基线，合到一半被关掉：重开以后副本先放回去再接着换，没挑的还在', async ({ expect }) => {
    const r = await rig(), b = await r.four()
    let merges = 0
    const by = await killedAt(r, async () => { await r.writeOnly(b.id, PICK); await r.settled() }, { git: argv => argv.includes('--no-edit') && ++merges === 2 })
    expect(tree(r.live)).toEqual(PARTLY); expect(r.rec(b.id)).toMatchObject({ status: 'written-back' }); expect(r.rec(b.id).toMerge?.length).toBeGreaterThan(0)
    await finish(r, by, b, REST, expect)
  }, 400_000)
})

describe.runIf(process.platform === 'win32')('只写了一部分以后，写回剩下的：出到一半', () => {
  const PICK = ['doc.txt', 'renamed.txt'], REST = ['D gone.txt', 'D name.txt', 'A new.txt']
  /** 一个只写回了两个文件的分支；held 是它手上写回过的那一版。 */
  const partly = async (r: Rig, expect: (x: unknown) => any) => {
    const b = await r.four()
    expect(...heard(await r.writeOnly(b.id, PICK))).toMatchObject({ ok: true, status: 'written-back' }); await r.settled()
    return { ...b, held: structuredClone(r.rec(b.id).package!) }
  }
  const close = (r: Rig) => put(r.root, 'gate.on', ''), open = (r: Rig) => put(r.root, 'go.flag', '')
  const started = (r: Rig) => until(() => existsSync(join(r.root, 'started.flag')), '检查命令开始跑')
  const rest = (r: Rig, id: string, by = r.routes) => r.post('pack-rest', { threadId: id }, by)
  /** 什么都没变：还是“已写回”，手上还是写回过的那一版，还有三个没写；没有被当成干到一半、停在半路的活。 */
  const intact = (r: Rig, b: { id: string; held: object }, expect: (x: unknown) => any) => {
    const t = r.rec(b.id)
    expect(t).toMatchObject({ status: 'written-back', package: b.held }); expect(leftUnwritten(t)).toBe(3)
    expect([t.stopped, t.failure, t.lastWords, t.pickUp?.cutOff, t.pickUp?.midTurn]).toEqual([undefined, undefined, undefined, undefined, undefined])
  }

  it.concurrent('检查命令正跑着：状态一直是“已写回”，手上一直是那一版；这时再点一次（别的窗口）只说正在出，不另起一次；放行以后出成新的一版', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    close(r)
    const one = rest(r, b.id), two = await rest(r, b.id)
    expect(two.ok).toBe(false); expect(two.error).toContain('正在出')
    await started(r); intact(r, b, expect)
    expect((await rest(r, b.id)).error).toContain('正在出'); intact(r, b, expect)
    // 这时别的窗口点了检查、写回：照实说正在出剩下的那一版，不说成“正在合项目里的新改动”
    for (const got of [await r.post('writeback', { threadId: b.id, mode: 'Check' }), await r.post('writeback', { threadId: b.id, mode: 'Apply' }), await r.writeOnly(b.id, ['doc.txt'])]) {
      expect(got).toMatchObject({ ok: false, again: true, status: 'written-back' }); expect(got.output).toContain('正在替这个分支出剩下的那一版'); expect(got.output).not.toContain('合进')
    }
    intact(r, b, expect)
    open(r)
    expect(await one).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(REST); expect(r.rec(b.id).package).toMatchObject({ rest: true })
    expect(...heard(await r.click(b.id, 'Apply'))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(DONE)
  }, 400_000)

  it.concurrent('检查命令正跑着，让它停下、暂停项目：检查当场停下，什么都没变，“撤销写回”还在', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    close(r)
    let going = rest(r, b.id); await started(r)
    expect(r.service.stopThread(r.rec(b.id), 'user')).toBe(true)
    let got = await going
    expect(got.ok).toBe(false); expect(got.error).toContain('停下了'); intact(r, b, expect)
    rmSync(join(r.root, 'started.flag')); going = rest(r, b.id); await started(r)
    await r.service.setPaused(r.pid, true); got = await going
    expect(got.ok).toBe(false); expect(got.error).toContain('停下了'); intact(r, b, expect)
    expect((await rest(r, b.id)).error).toContain('暂停'); await r.service.setPaused(r.pid, false)
    expect((await r.click(b.id, 'Undo')).ok).toBe(true); expect(tree(r.live)).toEqual(START)
  }, 400_000)

  for (const [what, act] of [
    ['让它停下', async (r, id) => { if (!r.service.stopThread(r.rec(id), 'user')) throw new Error('说没有可停的') }], ['暂停项目', r => r.service.setPaused(r.pid, true)], ['标成已完成', (r, id) => r.service.completeThread(r.rec(id), 'user')],
  ] as Array<[string, (r: Rig, id: string) => Promise<unknown>]>) it.concurrent(`正在打压缩包、正要记下新的一版的时候${what}：照停；原来什么样还是什么样，“撤销写回”还在，下载文件夹里没有多出来的包`, async ({ expect }) => {
    for (const moment of ['打包时', '放进下载文件夹前']) {
      const r = await rig(), b = await partly(r, expect), files = r.inDl(), sandbox = r.host.ctx.sandbox as unknown as Sandbox, confine = sandbox.confine.bind(sandbox), update = r.service.updateThread.bind(r.service)
      let acted = false
      const now = async () => { acted = true; await act(r, b.id) }
      if (moment === '打包时') sandbox.confine = async (argv, ...rest) => { if (!acted && argv.includes('archive')) await now(); return confine(argv, ...rest) }
      // 已经在账上记下、这就要放压缩包、记成新的一版了
      else r.service.updateThread = (async (id: string, patch: never) => { const out = await update(id, patch); if (!acted && out.diskPackages?.length) await now(); return out }) as never
      const got = await rest(r, b.id); r.service.updateThread = update; await r.settled()
      expect(acted, moment).toBe(true); expect(got.ok, moment + JSON.stringify(got)).toBe(false); expect(got.error, moment).toContain('停下了')
      const t = r.rec(b.id), temp = join(r.work, '.agents', 'worktrees', '_packages')
      expect(t, moment).toMatchObject({ package: b.held, ...what === '标成已完成' ? { status: 'resolved', resolvedFrom: 'written-back' } : { status: 'written-back' } }); expect(t.diskPackages, moment).toBeUndefined()
      expect(r.inDl(), moment).toEqual(files); expect(readdirSync(temp), moment).toEqual([])
      if (what === '标成已完成') continue
      if (what === '暂停项目') await r.service.setPaused(r.pid, false)
      expect((await r.click(b.id, 'Undo')).ok, moment).toBe(true); expect(tree(r.live), moment).toEqual(START)
    }
  }, 500_000)

  it.concurrent('新的一版已经定下来、正往登记里存的那一下才让它停：晚了，说没有可停的，出好的就是出好了，不会两头都说', async ({ expect }) => {
    const r = await rig(), b = await partly(r, expect), table = r.host.threads as unknown as { update(id: string, fn: (t: ThreadRecord) => ThreadRecord): Promise<ThreadRecord> }, update = table.update.bind(table)
    const stopped: boolean[] = []
    table.update = async (id, fn) => update(id, (cur) => { const next = fn(cur); if (next.package?.name !== cur.package?.name) stopped.push(r.service.stopThread(cur, 'user')); return next })
    expect(...heard(await rest(r, b.id))).toMatchObject({ ok: true, status: 'packaged' }); expect(stopped).toEqual([false]); expect(r.listed(b.id)).toEqual(REST)
  }, 300_000)

  it.concurrent('还在准备副本、检查命令没开始跑的时候让它停下：也停得住，不会接着往下出；这时撤销了又去写回、插件正替它合着的，也让开，不顶掉那一次', async ({ expect }) => {
    const r = await rig(), b = await partly(r, expect), ensure = r.service.prep.ensure.bind(r.service.prep)
    // 准备副本这一步停住：等到被叫停，或者测试放行
    let entered = false, pass = () => {}
    const held = () => { entered = false; r.service.prep.ensure = (async (_id: string, stop: AbortSignal) => { entered = true; await new Promise<void>((done, fail) => { pass = done; stop.addEventListener('abort', () => fail(new Error('停下了')), { once: true }) }) }) as never }
    held(); let going = rest(r, b.id); await until(() => entered, '开始准备副本')
    expect(r.service.stopThread(r.rec(b.id), 'user')).toBe(true)
    let got = await going; expect(got.ok).toBe(false); expect(got.error).toContain('停下了'); intact(r, b, expect)
    // 停过以后登记划掉了：没在出，也就没有可停的
    expect(r.service.stopThread(r.rec(b.id), 'user')).toBe(false)
    held(); going = rest(r, b.id); await until(() => entered, '开始准备副本')
    const checking = (Delivery as unknown as { checking: Map<string, unknown> }).checking, key = r.pid + '\n' + b.id, other = { stop: new AbortController(), taken: false }
    checking.set(key, other); r.service.prep.ensure = ensure; pass()
    got = await going; expect(got.ok).toBe(false); intact(r, b, expect); expect(checking.get(key)).toBe(other); checking.delete(key)
    // 都过去以后照常
    expect(...heard(await rest(r, b.id))).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(REST)
  }, 400_000)

  it.concurrent('检查命令正跑着，它自己开工了：插件让开，不出包；它的副本和手上那一版都没动', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    close(r)
    const going = rest(r, b.id); await started(r)
    expect(await r.service.refreshBaseline(r.rec(b.id), signal)).toBe('')
    const got = await going
    expect(got.ok).toBe(false); expect(got.error).toContain('停下了'); intact(r, b, expect)
    expect(r.copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE })
  }, 400_000)

  it.concurrent('检查命令正跑着，审查查出要改的刚交给它：这一次作罢，手上那一版的名字不换（界面靠它认“改没改过一轮”）', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    await r.host.threads.put('rv', { ...r.rec(b.id), id: 'rv', name: 'rv', sessionId: 's-rv', kind: 'research', reviewOf: b.id, status: 'reported', package: undefined, worktreePath: undefined, reviewResult: { verdict: 'fix', findings: [] } } as never)
    await r.host.threads.update(b.id, (t: ThreadRecord) => ({ ...t, reviewedBy: 'rv' }))
    close(r)
    const going = rest(r, b.id); await started(r)
    await r.host.threads.update('rv', (t: ThreadRecord) => ({ ...t, reviewResult: { ...t.reviewResult!, handed: 'sent', pkg: b.held.name } }) as ThreadRecord)
    // 没让开的话，检查命令要等到自己到时间才放行，那时就出成了
    const got = await going
    expect(got.ok, JSON.stringify(got)).toBe(false); expect(got.error).toContain('停下了'); intact(r, b, expect)
  }, 400_000)

  it.concurrent('检查命令正跑着，别的窗口点了撤销：撤销照做，插件这一次作罢，不会在撤销以后又出一版', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    close(r)
    const going = rest(r, b.id); await started(r)
    expect((await r.click(b.id, 'Undo')).ok).toBe(true)
    const got = await going
    expect(got.ok).toBe(false); expect(tree(r.live)).toEqual(START)
    expect(r.rec(b.id)).toMatchObject({ status: 'packaged', package: { name: b.held.name } }); expect(r.rec(b.id).package).not.toHaveProperty('rest')
  }, 400_000)

  it.concurrent('检查命令刚起 DSH 就被关掉：重开以后还是“已写回”、能撤销，不会被当成干到一半的活自己接上；再点一次照常出', async ({ expect }) => {
    const r = await rig(gate), b = await partly(r, expect)
    close(r)
    const by = await killedAt(r, () => rest(r, b.id), { shell: argv => argv.some(a => a.includes('gate.on')) })
    await by.service.reconcile(); intact(r, b, expect)
    rmSync(join(r.root, 'gate.on'))
    const again = await rest(r, b.id, by.routes)
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(REST)
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(DONE)
  }, 400_000)

  it.concurrent('正在打压缩包时 DSH 被关掉：重开以后手上还是写回过的那一版，撤销照样退得回去，五样改动都还在分支里', async ({ expect }) => {
    const r = await rig(), b = await partly(r, expect)
    const by = await killedAt(r, () => rest(r, b.id), { git: argv => argv.includes('archive') })
    await by.service.reconcile(); intact(r, b, expect)
    expect((await r.click(b.id, 'Undo', by.service)).ok).toBe(true); expect(tree(r.live)).toEqual(START)
    expect(await by.service.refreshBaseline(r.rec(b.id), signal)).toBe('')
    expect(r.copy(b)).toMatchObject({ dirty: '', merging: false, files: DONE })
  }, 400_000)

  it.concurrent('新的一版就差记进登记时 DSH 被关掉：重开以后手上还是写回过的那一版；再点一次出成新的一版，写进去以后项目就是分支交的样子', async ({ expect }) => {
    const r = await rig(), b = await partly(r, expect)
    const by = await killedAt(r, () => rest(r, b.id), { record: (next, cur) => next.package?.name !== cur.package?.name })
    await by.service.reconcile(); intact(r, b, expect)
    // 压缩包已经放进下载文件夹了、却没成为手上那一版：账上记着，清理时收走，不留没人管的文件；写回过的那一版和它的备份还在
    expect(r.inDl().filter(x => x.endsWith('.zip'))).toHaveLength(2)
    by.service.disk.packagesSoon(r.pid); await by.service.disk.idle()
    expect(r.inDl()).toEqual([b.held.name, b.held.name + '.zip', 'backup/' + b.held.name].sort()); expect(r.rec(b.id).diskPackages).toBeUndefined()
    expect(...heard(await rest(r, b.id, by.routes))).toMatchObject({ ok: true, status: 'packaged' }); expect(r.listed(b.id)).toEqual(REST)
    expect(...heard(await r.click(b.id, 'Apply', by.service))).toMatchObject({ ok: true, status: 'written-back' }); expect(tree(r.live)).toEqual(DONE)
  }, 400_000)
})
