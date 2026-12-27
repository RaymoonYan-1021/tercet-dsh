/** 基线：每次开工前核对项目最新的样子；同一个分支写回以后接着干、用户自己动过项目、撤销，都要对。 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, unlinkSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { sameAs, takeSnapshot } from './baseline.js'
import { Delivery } from './delivery.js'
import { runWriteback } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadRecord } from './types.js'
import { text } from './testing/read.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const put = (dir: string, name: string, text: string | Buffer) => writeFileSync(join(dir, name), text)
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-base-')); process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

/** 每一项各用各的项目，可以同时跑。 */
async function rig(folder = 'live') {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, folder), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'old.txt', 'v1\n')
  const host: FakeHost = fakeHost(work)
  const service = new ThreadsService(host.ctx, { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }, host.projects, host.threads)
  const delivery = new Delivery(service), pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  let n = 0
  const files = () => Object.fromEntries(readdirSync(live).filter(f => !f.startsWith('.')).map(f => [f, readFileSync(join(live, f), 'utf8')]))
  const branch = async () => {
    const name = 'b' + ++n, wt = join(work, '.agents', 'worktrees', 'thread', name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: git(work, 'rev-parse', 'main').trim(), repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now }
    await host.threads.put(t.id, t)
    return { id: name, wt }
  }
  const ship = async (id: string) => {
    const said = await delivery.deliver(id, summary, signal), r = await runWriteback(service, id, 'Apply')
    await service.withProjectLock(pid, async () => undefined) // 写回后会在后台先换好基线，等它做完再往下
    return { said, ...r, count: /改动：(.*?)。/.exec(said)?.[1], status: host.threads.get(id)!.status as string }
  }
  const open = (id: string, slow?: () => void) => service.refreshBaseline(host.threads.get(id)!, signal, slow)
  return { live, work, host, service, delivery, pid, files, branch, ship, open }
}

describe.runIf(process.platform === 'win32')('同一个分支写回以后接着干', () => {
  it.concurrent('再改自己交过的新文件、改原有的文件：照样能写回，数目只算这一次的', async ({ expect }) => {
    const { files, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, 'a.txt', '第一版\n'); put(b.wt, 'old.txt', 'v2\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 1 个，删除 0 个' })
    put(b.wt, 'a.txt', '第二版\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, status: 'written-back', count: '新增 0 个，修改 1 个，删除 0 个' })
    put(b.wt, 'old.txt', 'v3\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 0 个，修改 1 个，删除 0 个' })
    expect(files()).toEqual({ 'a.txt': '第二版\n', 'old.txt': 'v3\n' })
  }, 120_000)

  it.concurrent('交过的文件改名：旧名字从项目里去掉，不留两份；同一分钟里交两次，包也不会互相打架', async ({ expect }) => {
    const { files, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, 'ABC.txt', '内容\n'); await ship(b.id)
    renameSync(join(b.wt, 'ABC.txt'), join(b.wt, '好运.txt'))
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 1 个' })
    expect(files()).toEqual({ '好运.txt': '内容\n', 'old.txt': 'v1\n' })
  }, 120_000)

  it.concurrent('你自己删掉的文件：开工前就从副本里去掉并告诉它，之后写回也不会把它变回来', async ({ expect }) => {
    const { live, files, branch, ship, open } = await rig()
    const b = await branch()
    put(b.wt, 'ABC.docx', Buffer.from([80, 75, 0, 1])); await ship(b.id)
    unlinkSync(join(live, 'ABC.docx')); put(live, '我加的.txt', '我\n')
    const note = await open(b.id)
    expect(note).toContain('没有了：ABC.docx'); expect(note).toContain('新增了：我加的.txt')
    expect(existsSync(join(b.wt, 'ABC.docx'))).toBe(false); expect(text(b.wt, '我加的.txt')).toBe('我\n')
    expect(await open(b.id)).toBe('')
    put(b.wt, '别的.txt', 'x\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' })
    expect(Object.keys(files()).sort()).toEqual(['old.txt', '别的.txt', '我加的.txt'].sort())
  }, 120_000)

  it.concurrent('撤销第二次写回：只退回第二次的，第一次写回的还在；撤销的改动留在分支里，还能接着改再交', async ({ expect }) => {
    const { service, files, branch, ship, open } = await rig()
    const b = await branch()
    put(b.wt, '第一次.txt', '1\n'); await ship(b.id)
    put(b.wt, '第二次.txt', '2\n'); await ship(b.id)
    expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true)
    expect(files()).toEqual({ 'old.txt': 'v1\n', '第一次.txt': '1\n' })
    expect(await open(b.id)).toBe('')
    expect(text(b.wt, '第二次.txt')).toBe('2\n')
    put(b.wt, '第三次.txt', '3\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 2 个，修改 0 个，删除 0 个' })
    expect(Object.keys(files())).toHaveLength(4)
  }, 120_000)

  it.concurrent('撤销时没能同步：先记着，下次开工补上，改动不会跟着项目一起没了', async ({ expect }) => {
    const { host, service, files, branch, ship, open } = await rig()
    const b = await branch()
    put(b.wt, 'n.txt', 'n\n'); await ship(b.id)
    const sync = service.syncLocked; service.syncLocked = (async () => { throw new Error('同步不了') }) as never
    try { expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true) } finally { service.syncLocked = sync }
    expect(host.threads.get(b.id)!.package).toMatchObject({ undone: true })
    await open(b.id)
    expect(text(b.wt, 'n.txt')).toBe('n\n'); expect(host.threads.get(b.id)!.package.undone).toBeUndefined()
    expect(await ship(b.id)).toMatchObject({ ok: true }); expect(files()).toHaveProperty(['n.txt'])
  }, 120_000)

  it.concurrent('旧版插件写回过的分支：第一次开工时补上新基线，你后来删的文件不会变回来', async ({ expect }) => {
    const { live, host, files, branch, ship, open } = await rig()
    const b = await branch()
    put(b.wt, 'asdzxc.txt', '1\n'); await ship(b.id)
    // 变回 0.2.4 留下的样子：没有记新基线，副本也停在旧的地方
    const t = host.threads.get(b.id)!, { landed: _, ...pkg } = t.package
    git(b.wt, 'reset', '-q', '--hard', pkg.head); await host.threads.put(b.id, { ...t, package: pkg, basedOn: undefined, toMerge: undefined })
    unlinkSync(join(live, 'asdzxc.txt'))
    expect(await open(b.id)).toContain('没有了：asdzxc.txt')
    put(b.wt, '新的.txt', '2\n'); expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' })
    expect(files()).not.toHaveProperty(['asdzxc.txt'])
  }, 120_000)

  it.concurrent('干活途中写回了上一个包：交下一次时只算新的', async ({ expect }) => {
    const { host, service, delivery, pid, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, '一.txt', '1\n'); await delivery.deliver(b.id, summary, signal)
    put(b.wt, '二.txt', '2\n') // 还在干活
    const live0 = service.liveAgent.bind(service); service.liveAgent = (() => ({ status: 'running' })) as never
    try { expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(true); await service.withProjectLock(pid, async () => undefined) } finally { service.liveAgent = live0 }
    expect(host.threads.get(b.id)!.toMerge).toHaveLength(1)
    expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' })
  }, 120_000)

  it.concurrent('没写回的改动和你自己的改动撞了：不替它合，告诉它先合好；副本保持原样', async ({ expect }) => {
    const { live, delivery, files, branch, ship, open } = await rig()
    const b = await branch()
    put(b.wt, 'old.txt', '分支改的\n'); put(live, 'old.txt', '你改的\n')
    const note = await open(b.id)
    expect(note).toContain('- old.txt'); expect(note).toContain('thread_merge_main'); expect(text(b.wt, 'old.txt')).toBe('分支改的\n')
    expect(await delivery.mergeMain(b.id)).toContain('1 个文件冲突'); expect(text(b.wt, 'old.txt')).toContain('<<<<<<<')
    expect(await open(b.id)).toBe('') // 正在解决冲突，不打扰
    put(b.wt, 'old.txt', '两边都有\n'); expect(await ship(b.id)).toMatchObject({ ok: true }); expect(files()).toEqual({ 'old.txt': '两边都有\n' })
  }, 120_000)

  it.concurrent('在确认卡片上点了写回，还排着队等锁：反悔了、那道门不让过，项目里一个字节都没动，那一版还在；让过的照常写', async ({ expect }) => {
    const { service, delivery, pid, files, branch } = await rig(), b = await branch(), was = files()
    put(b.wt, 'old.txt', 'v2\n'); await delivery.deliver(b.id, summary, signal)
    let free = () => undefined as void; const held = service.withProjectLock(pid, () => new Promise<void>((r) => { free = r })), stop = new AbortController(), order: string[] = []
    const waiting = runWriteback(service, b.id, 'Apply', undefined, { signal: stop.signal, begin: async () => { order.push('begin') } }); setTimeout(() => stop.abort(new Error('你说了先不要')), 3000)
    await expect(waiting).rejects.toThrow('你说了先不要'); free(); await held; await service.withProjectLock(pid, async () => undefined); expect([order, files(), service.threads.get(b.id)!.status]).toEqual([[], was, 'packaged'])
    await expect(runWriteback(service, b.id, 'Apply', undefined, { signal, begin: async () => { throw new Error('情况变了') } })).rejects.toThrow('情况变了'); expect([files(), service.threads.get(b.id)!.status]).toEqual([was, 'packaged'])
    expect((await runWriteback(service, b.id, 'Apply', undefined, { signal, begin: async () => { order.push('begin'); expect(files()).toEqual(was) } })).ok).toBe(true); expect(order).toEqual(['begin']); expect(files()).toEqual({ 'old.txt': 'v2\n' })
  }, 120_000)

  it.concurrent('文件正被 Word 之类的程序开着：什么都不写，说清是哪个；关掉就能写', async ({ expect }) => {
    const { live, service, files, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, 'old.txt', 'v2\n')
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(live, 'old.txt')}','Open','ReadWrite','Read'); 'held'; Start-Sleep 60`])
    try {
      await new Promise(done => holder.stdout.once('data', done))
      const r = await ship(b.id)
      expect(r).toMatchObject({ ok: false, status: 'packaged' }); expect(r.output).toContain('正被别的程序开着'); expect(r.output).toContain('old.txt')
    } finally { holder.kill() }
    await new Promise(done => setTimeout(done, 300))
    expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(true); expect(files()).toEqual({ 'old.txt': 'v2\n' })
  }, 120_000)

  it.concurrent('写到一半出错：这一次动过的全部放回去，不留半套，也不说成撞车；同名文件夹挡着时一个都不写', async ({ expect }) => {
    const { live, files, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, 'a.txt', 'a\n'); put(b.wt, 'old.txt', 'v2\n'); mkdirSync(join(b.wt, 'zz')); put(join(b.wt, 'zz'), 'x.txt', 'x\n'); put(live, 'zz', '你的文件\n')
    const r = await ship(b.id)
    expect(r).toMatchObject({ ok: false, status: 'packaged' }); expect(r.output).toContain('已经全部放回原样')
    expect(files()).toEqual({ 'old.txt': 'v1\n', zz: '你的文件\n' })
    const c = await branch()
    put(c.wt, 'dir', 'x'); mkdirSync(join(live, 'dir'))
    expect(await ship(c.id)).toMatchObject({ ok: false, status: 'conflict' }); expect(readdirSync(join(live, 'dir'))).toEqual([])
  }, 120_000)

  it.concurrent('写回以后没有新改动：不再出一个包；状态也不变', async ({ expect }) => {
    const { host, delivery, branch, ship } = await rig()
    const b = await branch()
    put(b.wt, 'a.txt', 'a\n'); await ship(b.id)
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow('没有可交付的东西'); expect(host.threads.get(b.id)!.status).toBe('written-back')
  }, 120_000)

  it.concurrent('一个分支删掉了另一个分支交过的文件：原来那个分支再交，不会把它变回来', async ({ expect }) => {
    const { files, branch, ship, open } = await rig()
    const a = await branch(); put(a.wt, 'a.txt', 'a\n'); await ship(a.id)
    const b = await branch(); unlinkSync(join(b.wt, 'a.txt')); await ship(b.id)
    expect(await open(a.id)).toContain('没有了：a.txt'); put(a.wt, 'c.txt', 'c\n'); await ship(a.id)
    expect(files()).toEqual({ 'old.txt': 'v1\n', 'c.txt': 'c\n' })
  }, 120_000)

  it.concurrent('写到一半 DSH 被关掉：再写一次、再撤销，每个文件都回到原来的样子', async ({ expect }) => {
    const { live, host, service, files, branch, delivery } = await rig(), b = await branch()
    for (const n of ['1', '2', '3', '4']) put(live, n + '.txt', '原' + n)
    await service.syncMain(host.projects.get(host.threads.get(b.id)!.projectId)); await service.refreshBaseline(host.threads.get(b.id)!, signal)
    for (const n of ['1', '2', '3', '4']) put(b.wt, n + '.txt', '新' + n)
    await delivery.deliver(b.id, summary, signal); await runWriteback(service, b.id, 'Check')
    // 照真的脚本来，写完两个就断
    const pkg = host.threads.get(b.id)!.package, dir = join(pkg.zipPath, '..', pkg.name), broken = join(dir, 'broken.ps1'), source = readFileSync(join(dir, 'writeback.ps1'), 'utf8')
    const line = "    foreach ($e in @($plan | Where-Object { $_.type -ne 'D' })) {"
    expect(source).toContain(line); writeFileSync(broken, source.replace(line, '    $n = 0\n' + line + '\n      if (++$n -gt 2) { [Environment]::Exit(9) }'))
    expect(spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', broken, '-Project', live, '-Mode', 'Apply']).status).toBe(9)
    expect(Object.values(files()).filter(x => x.startsWith('新'))).toHaveLength(2)
    expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(true); expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true)
    expect(files()).toEqual({ '1.txt': '原1', '2.txt': '原2', '3.txt': '原3', '4.txt': '原4', 'old.txt': 'v1\n' })
  }, 120_000)

  it.concurrent('项目里本来就有一模一样的文件：写回后再撤销，不会把你自己的删掉', async ({ expect }) => {
    const { live, files, branch, ship, service } = await rig(), b = await branch()
    put(b.wt, '报告.txt', '一样\n'); put(live, '报告.txt', '一样\n')
    expect(await ship(b.id)).toMatchObject({ ok: true }); expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true); expect(files()).toHaveProperty(['报告.txt'], '一样\n')
    // 写回 → 撤销 → 你自己放了一样的 → 再写回、再撤销
    put(b.wt, '二.txt', '二\n'); await ship(b.id); await runWriteback(service, b.id, 'Undo'); expect(files()).not.toHaveProperty(['二.txt'])
    put(live, '二.txt', '二\n'); await runWriteback(service, b.id, 'Apply'); expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true); expect(files()).toHaveProperty(['二.txt'], '二\n')
  }, 120_000)

  it.concurrent('文件换成同名文件夹、文件名只改大小写：都写得进去，也撤销得回来', async ({ expect }) => {
    const { live, branch, ship, service } = await rig(), b = await branch(), names = () => readdirSync(live).filter(f => !f.startsWith('.')).sort()
    put(b.wt, 'notes', '笔记\n'); put(b.wt, 'Readme.txt', '说明\n'); await ship(b.id); expect(names()).toEqual(['Readme.txt', 'notes', 'old.txt'].sort())
    unlinkSync(join(b.wt, 'notes')); mkdirSync(join(b.wt, 'notes')); put(join(b.wt, 'notes'), 'a.txt', 'a\n'); renameSync(join(b.wt, 'Readme.txt'), join(b.wt, 'README.txt'))
    expect(await ship(b.id)).toMatchObject({ ok: true, status: 'written-back' })
    expect(names()).toEqual(['README.txt', 'notes', 'old.txt'].sort()); expect(text(join(live, 'notes'), 'a.txt')).toBe('a\n'); expect(text(live, 'README.txt')).toBe('说明\n')
    put(join(live, 'notes'), '我的.txt', '我\n'); expect((await runWriteback(service, b.id, 'Undo')).output).toContain('我的.txt'); unlinkSync(join(live, 'notes', '我的.txt'))
    const undo = await runWriteback(service, b.id, 'Undo'); expect(undo.ok, undo.output).toBe(true)
    expect(names()).toEqual(['Readme.txt', 'notes', 'old.txt'].sort()); expect(text(live, 'notes')).toBe('笔记\n')
  }, 120_000)

  it.concurrent('项目的忽略规则挡住了刚写回的文件：照样算写回了，能撤销，之后还能接着交', async ({ expect }) => {
    const { live, branch, ship } = await rig(), b = await branch()
    put(b.wt, 'out.log', '1\n'); await ship(b.id); put(b.wt, '.gitignore', '*.log\n'); put(b.wt, 'x.txt', 'x\n')
    expect(await ship(b.id)).toMatchObject({ ok: true, status: 'written-back' })
    put(b.wt, 'y.txt', 'y\n'); expect(await ship(b.id)).toMatchObject({ ok: true, status: 'written-back' }); expect(text(live, 'out.log')).toBe('1\n'); expect(text(b.wt, 'out.log')).toBe('1\n')
  }, 120_000)

  it.concurrent('副本里的文件被别的程序开着、换不了基线：放回原样、说明白，之后不会盖掉你在项目里的改动', async ({ expect }) => {
    const { live, host, files, branch, ship, open } = await rig(), b = await branch()
    put(live, 'big.txt', '原来\n'); put(live, 'z.txt', '原来\n'); await open(b.id)
    put(live, 'big.txt', '你改的\n'); put(live, 'z.txt', '你改的\n')
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(b.wt, 'big.txt')}','Open','Read','Read'); 'held'; Start-Sleep 60`])
    await new Promise(done => holder.stdout.once('data', done))
    try { expect(await open(b.id)).toContain('没能核对最新基线') } finally { holder.kill() }
    await new Promise(done => setTimeout(done, 400))
    expect(await open(b.id)).toContain('改过了：big.txt'); expect(host.threads.get(b.id)!.moving).toBeUndefined()
    expect([text(b.wt, 'big.txt'), text(b.wt, 'z.txt')]).toEqual(['你改的\n', '你改的\n'])
    put(b.wt, 'n.txt', 'n\n'); expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' }); expect(files()).toMatchObject({ 'big.txt': '你改的\n', 'z.txt': '你改的\n' })
  }, 120_000)

  it.concurrent('路径里有中文引号也能写回；放在 .agents 里的文件写不回去，出包时就说', async ({ expect }) => {
    const { live, delivery, branch, ship } = await rig('客户的‘新’资料'), b = await branch()
    put(b.wt, 'a.txt', 'a\n'); expect(await ship(b.id)).toMatchObject({ ok: true }); expect(text(live, 'a.txt')).toBe('a\n')
    mkdirSync(join(b.wt, '.agents')); put(join(b.wt, '.agents'), 's.md', 's\n'); await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow('.agents/s.md')
  }, 120_000)

  it.concurrent('考一：刚写回、还没核对完的几秒里你又存了一次：以你存的为准，分支下次交付不会盖掉', async ({ expect }) => {
    const { live, service, files, branch, ship, open } = await rig(), b = await branch()
    put(b.wt, 'old.txt', '分支改的\n'); put(b.wt, '一.txt', '1\n')
    const sync = service.syncLocked.bind(service); let first = true
    service.syncLocked = ((...a: Parameters<typeof sync>) => { if (first && text(live, '一.txt')) { first = false; put(live, 'old.txt', '分支改的\n你又加的\n'); unlinkSync(join(live, '一.txt')) } return sync(...a) }) as never
    expect(await ship(b.id)).toMatchObject({ ok: true, status: 'written-back' }); expect(first).toBe(false); service.syncLocked = sync
    await open(b.id); expect(text(b.wt, 'old.txt')).toBe('分支改的\n你又加的\n'); expect(text(b.wt, '一.txt')).toBeUndefined()
    put(b.wt, 'n.txt', 'n\n'); expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' })
    expect(files()).toEqual({ 'old.txt': '分支改的\n你又加的\n', 'n.txt': 'n\n' })
  }, 120_000)

  it.concurrent('考二：撤销以后你又亲手改了同一个文件：不会被分支悄悄盖掉，会说撞上了', async ({ expect }) => {
    const { live, service, delivery, files, branch, ship, open } = await rig(), b = await branch()
    put(b.wt, 'old.txt', '分支改的\n'); put(b.wt, 'n.txt', 'n\n'); await ship(b.id)
    const sync = service.syncLocked; service.syncLocked = (async () => { throw new Error('同步不了') }) as never
    try { expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true) } finally { service.syncLocked = sync }
    expect(files()).toEqual({ 'old.txt': 'v1\n' }); put(live, 'old.txt', '你写的\n')
    const note = await open(b.id); expect(note).toContain('- old.txt'); expect(note).toContain('thread_merge_main')
    expect(text(b.wt, 'n.txt')).toBe('n\n'); expect(text(b.wt, 'old.txt')).toBe('分支改的\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow('old.txt'); expect(files()).toEqual({ 'old.txt': '你写的\n' })
    expect(await delivery.mergeMain(b.id)).toContain('1 个文件冲突'); put(b.wt, 'old.txt', '你写的\n分支改的\n')
    expect(await ship(b.id)).toMatchObject({ ok: true }); expect(files()).toEqual({ 'old.txt': '你写的\n分支改的\n', 'n.txt': 'n\n' })
  }, 120_000)

  it.concurrent('考三：换基线时 DSH 被强行关掉、留下了锁：重开以后照样能开工、能交付', async ({ expect }) => {
    const { live, work, host, branch, ship, open } = await rig(), b = await branch(), admin = join(work, '.git', 'worktrees', b.id)
    await open(b.id); await host.threads.put(b.id, { ...host.threads.get(b.id)!, moving: git(b.wt, 'rev-parse', 'HEAD').trim() })
    put(admin, 'index.lock', ''); put(join(work, '.git', 'refs', 'heads', 'thread'), b.id + '.lock', ''); put(live, 'x.txt', 'x\n')
    ;(Delivery as unknown as { unlocked: Set<string> }).unlocked.delete(admin) // 重开 DSH
    expect(await open(b.id)).toContain('新增了：x.txt'); expect(host.threads.get(b.id)!.moving).toBeUndefined()
    put(b.wt, 'n.txt', 'n\n'); expect(await ship(b.id)).toMatchObject({ ok: true })
  }, 120_000)

  it.concurrent('考四：只改过大小写的文件，之后再改内容也写得回去；文件夹换成同名文件也行，都撤销得回来', async ({ expect }) => {
    const { live, work, service, branch, ship } = await rig(), b = await branch(), names = () => readdirSync(live).filter(f => !f.startsWith('.')).sort()
    put(b.wt, 'Readme.txt', '说明\n'); mkdirSync(join(b.wt, 'notes')); put(join(b.wt, 'notes'), 'a.txt', 'a\n'); await ship(b.id)
    renameSync(join(b.wt, 'Readme.txt'), join(b.wt, 'README.txt')); expect(await ship(b.id)).toMatchObject({ ok: true })
    expect(git(work, 'ls-files').split('\n')).toContain('README.txt')
    put(b.wt, 'README.txt', '第二版\n'); expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 0 个，修改 1 个，删除 0 个' }); expect(text(live, 'README.txt')).toBe('第二版\n')
    rmSync(join(b.wt, 'notes'), { recursive: true }); put(b.wt, 'notes', '成了文件\n')
    const r = await ship(b.id); expect(r, r.output).toMatchObject({ ok: true, status: 'written-back' }); expect(text(live, 'notes')).toBe('成了文件\n')
    const undo = await runWriteback(service, b.id, 'Undo'); expect(undo.ok, undo.output).toBe(true); expect(text(join(live, 'notes'), 'a.txt')).toBe('a\n'); expect(names()).toEqual(['README.txt', 'notes', 'old.txt'].sort())
    // 文件夹里有你自己的东西：不写
    put(join(live, 'notes'), '我的.txt', '我\n'); expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(false); expect(text(join(live, 'notes'), '我的.txt')).toBe('我\n')
  }, 120_000)

  it.concurrent('考五：分支自己合主线合到一半失败：放回原样，半套内容不会算成它的改动', async ({ expect }) => {
    const { live, host, delivery, files, branch, ship, open } = await rig(), b = await branch()
    for (const n of ['a.txt', 'big.txt', 'z.txt']) put(live, n, '原来\n')
    await open(b.id); for (const n of ['a.txt', 'big.txt', 'z.txt']) put(live, n, '你改的\n')
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(b.wt, 'big.txt')}','Open','Read','Read'); 'held'; Start-Sleep 60`])
    await new Promise(done => holder.stdout.once('data', done))
    try { await expect(delivery.mergeMain(b.id)).rejects.toThrow() } finally { holder.kill() }
    await new Promise(done => setTimeout(done, 400)); put(live, 'a.txt', '原来\n')
    await open(b.id); expect(host.threads.get(b.id)!.moving).toBeUndefined(); expect(text(b.wt, 'a.txt')).toBe('原来\n')
    put(b.wt, 'n.txt', 'n\n'); expect(await ship(b.id)).toMatchObject({ ok: true, count: '新增 1 个，修改 0 个，删除 0 个' }); expect(files()['a.txt']).toBe('原来\n')
  }, 120_000)

  it.concurrent('考六：点写回的同时它又交了新的一版：不写旧的，也不会把新的标成已写回', async ({ expect }) => {
    const { host, service, delivery, files, branch } = await rig(), b = await branch()
    put(b.wt, '一.txt', '1\n'); await delivery.deliver(b.id, summary, signal)
    const lock = service.withProjectLock.bind(service); let swapped = false
    service.withProjectLock = (async (...a: Parameters<typeof lock>) => { if (!swapped) { swapped = true; put(b.wt, '二.txt', '2\n'); service.withProjectLock = lock; await delivery.deliver(b.id, summary, signal) } return lock(...a) }) as never
    const r = await runWriteback(service, b.id, 'Apply'); expect(swapped).toBe(true); expect(r.ok, r.output).toBe(false); expect(r.output).toContain('新的一版')
    expect(host.threads.get(b.id)!.status).toBe('packaged'); expect(files()).toEqual({ 'old.txt': 'v1\n' })
    expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(true); expect(Object.keys(files()).sort()).toEqual(['old.txt', '一.txt', '二.txt'].sort())
  }, 120_000)

  it.concurrent('考七：开工时没换好基线、它照样干了一轮：交付时说清楚去哪里取回，不当成“没有改动”', async ({ expect }) => {
    const { host, work, delivery, branch, ship } = await rig(), b = await branch()
    await host.threads.put(b.id, { ...host.threads.get(b.id)!, moving: git(b.wt, 'rev-parse', 'HEAD').trim() }); put(b.wt, '这一轮.txt', '辛苦写的\n')
    const said = await delivery.deliver(b.id, summary, signal).then(() => '', e => String(e.message)); const saved = /git show ([0-9a-f]+):/.exec(said)?.[1]
    expect(saved, said).toBeTruthy(); expect(git(work, 'show', saved + ':这一轮.txt')).toBe('辛苦写的\n')
    put(b.wt, '这一轮.txt', '辛苦写的\n'); expect(await ship(b.id)).toMatchObject({ ok: true })
  }, 120_000)

  it.concurrent('考九：文件连读都不让读时说清是哪个，不说成撞车；副本里 Word 的临时文件不会写进项目', async ({ expect }) => {
    const { live, service, files, delivery, branch, open } = await rig(), b = await branch()
    put(b.wt, 'old.txt', 'v2\n'); put(b.wt, '~$报告.docx', 'x'); await delivery.deliver(b.id, summary, signal)
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(live, 'old.txt')}','Open','ReadWrite','None'); 'held'; Start-Sleep 60`])
    await new Promise(done => holder.stdout.once('data', done))
    try { const r = await runWriteback(service, b.id, 'Apply'); expect(r.ok).toBe(false); expect(r.output).toContain('正被别的程序开着'); expect(service.threads.get(b.id)!.status).toBe('packaged') } finally { holder.kill() }
    await new Promise(done => setTimeout(done, 400))
    expect((await runWriteback(service, b.id, 'Apply')).ok).toBe(true); expect(files()).toEqual({ 'old.txt': 'v2\n' })
    put(live, 'x.txt', 'x\n'); expect(await open(b.id)).toContain('新增了：x.txt') // 只剩临时文件没提交，照样能换基线
  }, 120_000)

  it.concurrent('考八：断电后同步的记号成了空文件：照样收拾得好，项目不会卡死', async ({ expect }) => {
    const { live, work, host, service, pid } = await rig(), project = host.projects.get(pid)
    put(join(work, '.git'), 'tercet-dsh-syncing', ''); put(live, 'x.txt', 'x\n')
    await service.syncMain(project); expect(git(work, 'status', '--porcelain', '--', '.', ':(exclude).agents')).toBe(''); expect(text(work, 'x.txt')).toBe('x\n')
  }, 120_000)
})

describe.runIf(process.platform === 'win32')('工作仓库里没有这个副本的记录', () => {
  it('开工前核对、写回后顺手换基线，都只是一次普通的失败：没有哪条命令的失败没人接（DSH 遇到没人接的失败会整个退出）', async ({ expect }) => {
    const { live, work, delivery, branch, open } = await rig(), b = await branch()
    git(work, 'worktree', 'remove', '--force', b.wt) // 文件夹和 git 里的记录都没了，登记还指着它
    put(live, 'new.txt', '项目动过\n') // 项目动过，核对时才会去看副本
    const escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
    process.on('unhandledRejection', onEscape)
    try {
      expect(await open(b.id)).toContain('没能核对最新基线（工作仓库里没有这个副本的记录')
      await expect(delivery.refresh(b.id, signal, { idle: true })).rejects.toThrow('工作仓库里没有这个副本的记录')
      await new Promise(done => setTimeout(done, 200))
      expect(escaped).toEqual([])
    } finally { process.off('unhandledRejection', onEscape) }
  }, 60_000)
})

describe('项目动过没有', () => {
  it.concurrent('没动过就不跑 git；增、删、改、改名、空目录里加文件都看得出；Word 的临时文件不进主线', async ({ expect }) => {
    const { live, service, branch, open, work } = await rig()
    const b = await branch(), run = service.git.bind(service); let n = 0
    service.git = ((...a: Parameters<typeof run>) => { n++; return run(...a) }) as never
    mkdirSync(join(live, '空')); await open(b.id)
    const quiet = async () => { n = 0; await open(b.id); return n === 0 }
    expect(await quiet()).toBe(true)
    for (const act of [() => put(live, 'n.txt', '1'), () => put(live, 'n.txt', '2'), () => renameSync(join(live, 'n.txt'), join(live, 'm.txt')), () => put(join(live, '空'), 'k.txt', 'k'), () => unlinkSync(join(live, 'm.txt'))]) {
      await new Promise(done => setTimeout(done, 20)); act()
      expect(await quiet()).toBe(false); expect(await quiet()).toBe(true)
    }
    expect(text(b.wt, '空/k.txt')).toBe('k')
    put(live, '~$文档.docx', 'x'); await open(b.id); expect(existsSync(join(b.wt, '~$文档.docx'))).toBe(false)
    // 旧版已经记进主线的：下一次同步去掉，之后又能马上看出“没动过”
    git(work, 'add', '-f', '~$旧.docx'.replace(/^/, () => { put(work, '~$旧.docx', 'x'); return '' })); git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '旧版记进来的'); put(live, 'q.txt', 'q')
    await open(b.id); expect(git(work, 'ls-files')).not.toContain('旧.docx'); expect(await quiet()).toBe(true)
  }, 120_000)

  it.concurrent('同步做到一半 DSH 被关掉：下一次先收拾好再同步，项目不会卡死；删掉的文件也不会留在工作仓库里', async ({ expect }) => {
    const { live, work, host, service, pid } = await rig(), project = host.projects.get(pid), run = service.git.bind(service)
    for (const at of ['commit', 'read-tree', 'reset']) {
      put(live, '要删的.txt', at); await service.syncMain(project)
      unlinkSync(join(live, '要删的.txt')); put(live, 'new.txt', at)
      service.git = ((...a: Parameters<typeof run>) => a[2][0] === at ? Promise.reject(new Error('被关掉了')) : run(...a)) as never
      await expect(service.syncMain(project)).rejects.toThrow('被关掉了'); service.git = run
      await service.syncMain(project)
      expect(git(work, 'status', '--porcelain', '--', '.', ':(exclude).agents')).toBe(''); expect(existsSync(join(work, '要删的.txt'))).toBe(false); expect(text(work, 'new.txt')).toBe(at)
    }
  }, 120_000)

  it.concurrent('核对时点停止：在排队就马上停，不等前面的；已经开始同步的做完这一套，不留半截', async ({ expect }) => {
    const { live, service, host, pid, branch } = await rig(), b = await branch(), stop = new AbortController()
    let release = () => {}
    const holder = service.withProjectLock(pid, () => new Promise<void>(done => { release = done }))
    const began = Date.now(), waiting = service.refreshBaseline(host.threads.get(b.id)!, stop.signal)
    setTimeout(() => stop.abort(new Error('停')), 50)
    await expect(waiting).rejects.toThrow('停'); expect(Date.now() - began).toBeLessThan(1500); release(); await holder
    put(live, 'x.txt', '1'); const mid = new AbortController(), run = service.git.bind(service)
    service.git = ((...a: Parameters<typeof run>) => { if (a[2].includes('add')) mid.abort(new Error('停')); return run(...a) }) as never
    await expect(service.refreshBaseline(host.threads.get(b.id)!, mid.signal)).rejects.toThrow('停'); service.git = run
    expect(await service.refreshBaseline(host.threads.get(b.id)!, signal)).toContain('新增了：x.txt')
  }, 60_000)

  it.concurrent('同步时正在变的文件不算看准，下次重新同步', async ({ expect }) => {
    const { live } = await rig()
    put(live, 'now.txt', '1'); const snap = await takeSnapshot(live, ['now.txt', 'old.txt'], Date.now() - 60_000)
    expect(await sameAs(live, snap)).toBe(false)
    expect(await sameAs(live, await takeSnapshot(live, ['now.txt', 'old.txt'], Date.now() + 1000))).toBe(true)
  })

  it.concurrent('要同步的时候才叫外面先回一句；同步不了不挡着干活，但会说明白', async ({ expect }) => {
    const { work, service, branch, open } = await rig()
    const b = await branch(); let asked = 0
    await open(b.id, () => { asked++ })
    const sync = service.latestMain; service.latestMain = (async () => { await new Promise(done => setTimeout(done, 700)); return { head: git(work, 'rev-parse', 'main').trim(), synced: true } }) as never
    try { asked = 0; await open(b.id, () => { asked++ }); expect(asked).toBe(1) } finally { service.latestMain = sync }
    service.latestMain = (async () => { throw new Error('项目文件夹不见了') }) as never
    try { expect(await open(b.id)).toContain('没能核对最新基线（项目文件夹不见了') } finally { service.latestMain = sync }
  }, 60_000)
})
