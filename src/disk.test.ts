/** 磁盘不能越用越多：旧的写回包、备份、用不着的副本、存了很久的样子，照规矩收；认不准是自己的，一样都不删。真 git、真 PowerShell。 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { compactStamp, Delivery } from './delivery.js'
import { sizeOf } from './disk.js'
import { log } from './log.js'
import { deleteSession, runWriteback } from './routes.js'
import { setWorkRoot, ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadRecord } from './types.js'
import { text } from './testing/read.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
const DAY = 86_400_000
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-disk-')); process.env.DSH_HOME = join(top, 'home'); mkdirSync(join(top, 'home')); setWorkRoot(join(top, 'wr')); log.setDir(join(top, 'logs')) })
afterAll(async () => { await log.flush(); log.setDir(''); setWorkRoot(undefined); try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })
const logged = async () => { await log.flush(); return readdirSync(join(top, 'logs')).map(f => readFileSync(join(top, 'logs', f), 'utf8')).join('') }

/** 每一项各用各的项目，可以同时跑。工作仓库放在插件的工作根里，项目文件夹在别处。回收站用一个文件夹顶替，不往真的回收站里放东西。 */
async function rig() {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(top, 'wr', basename(root)), dl = join(root, 'dl'), bin = join(root, 'bin')
  for (const d of [live, work, dl, bin]) mkdirSync(d, { recursive: true })
  put(live, 'old.txt', 'v1\n')
  const host: FakeHost = fakeHost(work)
  // 真的 DSH 有“把副本建回来”的接口。这里考的都用不着建：收走以后再建回来的事在 copy-away.test.ts
  ;(host.ctx as any).get = (name: string) => name === 'worktrees' ? { restore: async () => { throw new Error('这里不该去建副本') } } : undefined
  const service = new ThreadsService(host.ctx, { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }, host.projects, host.threads)
  const recycled: string[] = []
  service.recyclePath = async (dir: string) => { recycled.push(dir); renameSync(dir, join(bin, basename(dir))); return dir }
  service.disk.settleMs = 0; service.roster.memo = { ids: [] } // 上一次的名单：什么都还没有
  const delivery = new Delivery(service), pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  let n = 0
  const copyAt = (name: string) => join(work, '.agents', 'worktrees', 'thread', name)
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = 'b' + ++n, wt = copyAt(name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: git(work, 'rev-parse', 'main').trim(), repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(t.id, t)
    return { id: name, wt }
  }
  /** 出一个包，并像点“先看改动”那样把它解开；返回它在磁盘上的三样东西。 */
  const pack = async (id: string) => {
    await delivery.deliver(id, summary, signal)
    await runWriteback(service, id, 'Check')
    const p = host.threads.get(id)!.package!
    return { name: p.name as string, zip: join(dl, p.name + '.zip'), folder: join(dl, p.name), backup: join(dl, 'tercet-dsh-backup', p.name) }
  }
  const apply = async (id: string) => {
    const r = await runWriteback(service, id, 'Apply')
    await service.withProjectLock(pid, async () => undefined) // 写回后会在后台先换好基线，等它做完再往下
    return r
  }
  const tidy = async (later = 0) => { await service.disk.sweep(Date.now() + later); await service.disk.idle() }
  return { root, live, work, dl, bin, host, service, delivery, pid, branch, pack, apply, tidy, recycled, copyAt }
}

describe.runIf(process.platform === 'win32')('写回包和备份', () => {
  it.concurrent('出了新的一版：旧的压缩包和解开的文件夹就删，只留手上这一版', async ({ expect }) => {
    const { dl, host, service, branch, pack, tidy } = await rig(), b = await branch()
    put(b.wt, 'a.txt', '第一版\n')
    const first = await pack(b.id)
    expect(existsSync(first.zip) && existsSync(join(first.folder, 'manifest.json'))).toBe(true)
    put(b.wt, 'a.txt', '第二版\n')
    const second = await pack(b.id)
    await service.disk.idle()
    expect([existsSync(first.zip), existsSync(first.folder)]).toEqual([false, false])
    expect([existsSync(second.zip), existsSync(second.folder)]).toEqual([true, true])
    expect(host.threads.get(b.id)!.diskPackages).toBeUndefined()
    // 整个清一遍也不会动手上这一版
    await tidy()
    expect([existsSync(second.zip), existsSync(second.folder)]).toEqual([true, true])
    expect(await logged()).toContain(`清掉了写回包 ${first.name}`)
    // 旧包清掉以后名字空出来了，但同名的备份还在的话不能再用这个名字：撤销时会拿错备份
    const c = await branch()
    for (const at of [0, 60_000]) mkdirSync(join(dl, 'tercet-dsh-backup', `live-${c.id}-${compactStamp(new Date(Date.now() + at))}`), { recursive: true })
    put(c.wt, 'c.txt', 'c\n')
    expect((await pack(c.id)).name).toMatch(/-2$/)
  }, 180_000)

  it.concurrent('写回过、还能撤销的那一版留着，清一遍以后照样能撤销；又写回了新的一版才清，备份进回收站', async ({ expect }) => {
    const { live, bin, host, service, branch, pack, apply, tidy, recycled } = await rig(), b = await branch()
    put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'a.txt', '新的\n')
    const first = await pack(b.id)
    expect(await apply(b.id)).toMatchObject({ ok: true })
    expect(text(join(first.backup), 'old.txt')).toBe('v1\n')
    await tidy()
    expect([existsSync(first.zip), existsSync(first.folder), existsSync(first.backup)]).toEqual([true, true, true])
    expect(await runWriteback(service, b.id, 'Undo')).toMatchObject({ ok: true })
    expect([text(live, 'old.txt'), text(live, 'a.txt')]).toEqual(['v1\n', undefined])
    expect(await apply(b.id)).toMatchObject({ ok: true, status: 'written-back' })
    // 接着改，出了第二版但还没写回：第一版是撤销要用的，一样都不能少
    put(b.wt, 'a.txt', '又改了\n')
    const second = await pack(b.id)
    await tidy(2 * DAY)
    expect(host.threads.get(b.id)!.diskPackages).toEqual([{ name: first.name, zipPath: first.zip, undoable: true }])
    expect([existsSync(first.zip), existsSync(first.folder), existsSync(first.backup)]).toEqual([true, true, true])
    expect(recycled).toEqual([])
    // 第二版也写回了：第一版用不着了，压缩包和文件夹删掉，备份放进回收站
    expect(await apply(b.id)).toMatchObject({ ok: true })
    await service.disk.idle()
    expect([existsSync(first.zip), existsSync(first.folder), existsSync(first.backup)]).toEqual([false, false, false])
    expect(recycled).toEqual([first.backup])
    expect(text(join(bin, first.name), 'old.txt')).toBe('v1\n')
    expect([existsSync(second.zip), existsSync(second.backup)]).toEqual([true, true])
    expect(host.threads.get(b.id)!.diskPackages).toBeUndefined()
    // 手上这一版照样能撤销
    expect(await runWriteback(service, b.id, 'Undo')).toMatchObject({ ok: true })
    expect(text(live, 'a.txt')).toBe('新的\n')
  }, 300_000)
})

describe.runIf(process.platform === 'win32')('副本', () => {
  it.concurrent('删掉分支：副本收走，没提交的也存进了它的 git 分支；它的包清掉，备份进回收站', async ({ expect }) => {
    const { work, host, service, branch, pack, apply, recycled, pid } = await rig(), b = await branch(), other = await branch()
    put(b.wt, 'a.txt', '交过的\n')
    const first = await pack(b.id)
    expect(await apply(b.id)).toMatchObject({ ok: true })
    put(b.wt, 'later.txt', '还没提交的\n'); put(b.wt, 'a.txt', '交完又改了\n')
    // 被忽略的文件（装的依赖之类）不进 git，跟着副本一起没了：提示里就是这么写的
    put(b.wt, '.gitignore', 'deps/\n'); mkdirSync(join(b.wt, 'deps')); put(join(b.wt, 'deps'), 'lib.js', '装的依赖\n')
    put(other.wt, 'mine.txt', '别的分支的\n')
    await deleteSession(service, 's-' + b.id)
    await service.disk.idle()
    expect(host.threads.get(b.id)).toBeUndefined()
    expect(existsSync(b.wt)).toBe(false)
    expect(git(work, 'worktree', 'list')).not.toContain('thread/' + b.id)
    expect(git(work, 'show', `thread/${b.id}:later.txt`)).toBe('还没提交的\n')
    expect(git(work, 'show', `thread/${b.id}:a.txt`)).toBe('交完又改了\n')
    expect(git(work, 'ls-tree', '-r', '--name-only', `thread/${b.id}`).trim().split('\n').sort()).toEqual(['.gitignore', 'a.txt', 'later.txt', 'old.txt'])
    expect([existsSync(first.zip), existsSync(first.folder), existsSync(first.backup)]).toEqual([false, false, false])
    expect(recycled).toEqual([first.backup])
    expect(host.projects.get(pid)!.diskLeft).toBeUndefined()
    // 别的分支一点没动
    expect(text(other.wt, 'mine.txt')).toBe('别的分支的\n')
    expect(await logged()).toMatch(new RegExp(`收走了 ${b.id} 的副本（分支已删除）[\\s\\S]*?替它提交到了 thread/${b.id}`))
  }, 240_000)

  it.concurrent('没有分支在用的副本（以前留下的）：没提交的存进 git 再收走；刚建的、登记里有名字的不动；删的时候不顺着联接删到项目文件夹里去', async ({ expect }) => {
    const { live, work, host, service, branch, tidy, copyAt, pid } = await rig()
    const old = copyAt('old1'), stray = copyAt('stray'), claimed = copyAt('starting1'), kept = await branch(), done = await branch()
    // 已完成、放满一天的分支：登记还在，不算“没有分支在用”，照它自己的规矩收（没提交的先替它提交，登记里记下收走了）
    put(done.wt, 'mine.txt', '已完成分支没提交的\n')
    await host.threads.put(done.id, { ...host.threads.get(done.id)!, status: 'resolved', resolvedFrom: 'working', updatedAt: new Date().toISOString() })
    git(work, 'worktree', 'add', '-q', '-b', 'thread/old1', old, 'main')
    put(old, 'left.txt', '删分支时留下的\n')
    mkdirSync(join(old, 'node_modules'))
    symlinkSync(live, join(old, 'node_modules', 'to-live'), 'junction')
    mkdirSync(stray); put(stray, 'half.txt', '建到一半留下的\n')
    mkdirSync(claimed); put(claimed, 'x.txt', '正在建\n')
    // 里面另有一个 git 仓库的：它的内容存不进外面这个仓库，不能收
    const nest = copyAt('nest1')
    git(work, 'worktree', 'add', '-q', '-b', 'thread/nest1', nest, 'main')
    mkdirSync(join(nest, 'sub')); git(join(nest, 'sub'), 'init', '-q'); put(join(nest, 'sub'), 'inner.txt', '里面那个仓库的\n')
    git(join(nest, 'sub'), 'add', '-A'); git(join(nest, 'sub'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'inner')
    await host.threads.put('starting1', { ...host.threads.get(kept.id)!, id: 'starting1', name: 'starting1', sessionId: 's-starting1', worktreePath: undefined, status: 'starting' })
    // 以前出包失败留下的临时文件、上次没删干净的副本
    const pool = join(work, '.agents', 'worktrees')
    mkdirSync(join(pool, '_packages', '失败的那次'), { recursive: true }); put(join(pool, '_packages', '失败的那次'), 'x.zip', 'zip')
    mkdirSync(join(pool, '_released', 'gone-1'), { recursive: true }); put(join(pool, '_released', 'gone-1'), 'f.txt', '已经存进 git 的')
    await tidy()
    expect([existsSync(old), existsSync(stray)], '刚出现的先不动：可能正在建').toEqual([true, true])
    await tidy(2 * DAY)
    expect([existsSync(old), existsSync(stray)]).toEqual([false, false])
    expect([existsSync(claimed), existsSync(kept.wt), text(join(nest, 'sub'), 'inner.txt')]).toEqual([true, true, '里面那个仓库的\n'])
    expect([readdirSync(done.wt), git(work, 'show', `thread/${done.id}:mine.txt`), Boolean(host.threads.get(done.id)!.copyAway), host.threads.get(kept.id)!.copyAway], '已完成的那个只清空，文件夹自己留着').toEqual([[], '已完成分支没提交的\n', true, undefined])
    expect(await logged()).toContain('nest1：副本里有嵌套的 git 仓库，存不进去，先不收')
    expect(git(work, 'show', 'thread/old1:left.txt')).toBe('删分支时留下的\n')
    const saved = git(work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/saved/').trim().split('\n').filter(r => r.includes('/stray-'))
    expect(saved).toHaveLength(1)
    expect(git(work, 'show', `${saved[0]}:half.txt`)).toBe('建到一半留下的\n')
    expect(text(live, 'old.txt'), '项目文件夹一个字节都没动').toBe('v1\n')
    expect([readdirSync(join(pool, '_released')), readdirSync(join(pool, '_packages'))]).toEqual([[], []])
    expect(service.disk.usage(pid)!.copies).toBe(await sizeOf(join(work, '.agents', 'worktrees')))
  }, 240_000)

  it.concurrent('没人认领的副本里有 git 管不到的文件：没提交的照样先存进 git，副本留在原处，放多久都不收，写明几份、多大；那几样拿走了才收', async ({ expect }) => {
    const { work, service, tidy, copyAt, pid } = await rig(), whole = copyAt('whole1'), half = copyAt('half1')
    git(work, 'worktree', 'add', '-q', '-b', 'thread/whole1', whole, 'main'); put(whole, '.gitignore', 'out/\n'); put(whole, 'a.txt', '没提交的\n'); mkdirSync(join(whole, 'out')); put(join(whole, 'out'), '片子.mp4', '只有这一份')
    // 不完整的：git 不认得它了，忽略规则也缺了，照它的分支看得出多了什么
    git(work, 'worktree', 'add', '-q', '-b', 'thread/half1', half, 'main'); put(half, '.gitignore', 'out/\n'); git(half, 'add', '-A'); git(half, 'commit', '-qm', 'rules'); mkdirSync(join(half, 'out')); put(join(half, 'out'), '图.png', '也只有这一份'); rmSync(join(half, '.git')); rmSync(join(half, '.gitignore'))
    await tidy(2 * DAY); await tidy(90 * DAY)
    expect([text(join(whole, 'out'), '片子.mp4'), text(join(half, 'out'), '图.png')]).toEqual(['只有这一份', '也只有这一份']); expect(git(work, 'show', 'thread/whole1:a.txt')).toBe('没提交的\n')
    expect(await logged()).toMatch(/没有收 whole1 的副本：登记里没有分支认领它，里面又有 git 管不到的文件，留在原处[\s\S]*?out\//)
    const at = Date.now; try { Date.now = () => at() + 2 * DAY; await (service.disk as any).measure(service.projects.get(pid)) } finally { Date.now = at }
    expect(service.disk.usage(pid)!.loose).toEqual({ count: 2, bytes: await sizeOf(whole) + await sizeOf(half) })
    for (const d of [whole, half]) rmSync(join(d, 'out'), { recursive: true }); await tidy(120 * DAY); expect([existsSync(whole), existsSync(half)]).toEqual([false, false])
  }, 240_000)

  it.concurrent('登记退回旧的、缺了几个分支：没人认领的、已完成的副本这一次都不收；登记回来了照常收；插件自己删的、头一次没有名单的分得清', async ({ expect }) => {
    const { work, host, service, branch, tidy, copyAt } = await rig(), a = await branch(), gone = await branch(), done = await branch(), old = copyAt('older1'), long = new Date().toISOString()
    git(work, 'worktree', 'add', '-q', '-b', 'thread/older1', old, 'main'); await host.threads.put(done.id, { ...host.threads.get(done.id)!, status: 'resolved', resolvedFrom: 'working', updatedAt: long }); await service.roster.note()
    await service.forgetThread(host.threads.get(gone.id)!); await service.disk.idle(); expect([service.roster.why(), existsSync(gone.wt)]).toEqual(['', false]) // 插件自己删的不算少了
    const was = host.threads.get(a.id)!; await host.threads.delete(a.id); expect(service.roster.why()).toContain('少了 1 个'); await tidy(2 * DAY); await tidy(40 * DAY)
    expect([existsSync(a.wt), existsSync(old), text(done.wt, 'old.txt')]).toEqual([true, true, 'v1\n'])
    await host.threads.put(a.id, was); await tidy(60 * DAY); expect([existsSync(a.wt), existsSync(old), readdirSync(done.wt)]).toEqual([true, false, []])
    service.roster.memo = undefined; expect(service.roster.why()).toContain('还没有上一次的名单'); await service.roster.note(); expect(service.roster.why()).toBe('')
  }, 240_000)

  it.concurrent('删分支删得慢（正在留一份大文件），收副本的那一下登记还没删掉：不划掉“他亲手删的”那一笔，下次照样收；登记没删成、分支还在用的才划', async ({ expect }) => {
    const { host, service, branch, tidy, pid } = await rig(), a = await branch(), b = await branch(), left = () => host.projects.get(pid)!.copiesLeft?.map((x: { name: string }) => x.name); put(a.wt, '.gitignore', 'deps/\n'); mkdirSync(join(a.wt, 'deps')); put(join(a.wt, 'deps'), 'lib.js', '装的依赖\n')
    for (const x of [a, b]) await service.disk.threadGone(host.threads.get(x.id)!); await service.disk.idle(); expect([existsSync(a.wt), left()]).toEqual([true, [a.id, b.id]])
    await host.threads.delete(a.id); await tidy(2 * DAY); expect([existsSync(a.wt), existsSync(b.wt), left()]).toEqual([false, true, undefined])
  }, 240_000)

  it.concurrent('副本里有程序还开着：整个原样留着、不会删到一半，等它停了下次再收', async ({ expect }) => {
    const { work, host, service, branch, tidy } = await rig(), b = await branch()
    put(b.wt, 'a.txt', '没提交的\n')
    const busy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { cwd: b.wt, stdio: 'ignore' })
    try {
      await new Promise(done => setTimeout(done, 1500))
      await service.forgetThread(host.threads.get(b.id)!)
      await service.disk.idle()
      expect([text(b.wt, 'a.txt'), text(b.wt, 'old.txt')]).toEqual(['没提交的\n', 'v1\n'])
      expect(git(work, 'worktree', 'list')).toContain('thread/' + b.id)
      expect(await logged()).toContain(`${b.id}：副本里有文件正被别的程序开着，这次没收，下次再试`)
    } finally { busy.kill(); await new Promise(done => busy.once('exit', done)) }
    // 登记已经删了，它成了没有分支在用的副本：下一次清理时收走
    await tidy(2 * DAY)
    expect(existsSync(b.wt)).toBe(false)
    expect(git(work, 'show', `thread/${b.id}:a.txt`)).toBe('没提交的\n')
  }, 240_000)

  it.concurrent('删掉整个讨论串：它开出的分支一样照规矩收，改动都在 git 分支里，项目登记还在', async ({ expect }) => {
    const { work, host, service, branch, pack, pid } = await rig(), a = await branch(), b = await branch()
    put(a.wt, 'a.txt', '甲\n'); put(b.wt, 'b.txt', '乙，没提交\n')
    const first = await pack(a.id)
    const r = await deleteSession(service, host.agent.id)
    await service.disk.idle()
    expect(r.notes.join()).toContain('分支的改动都留在工作仓库的 git 分支里')
    expect([...host.threads.entries()]).toHaveLength(0)
    expect(host.projects.get(pid)).toMatchObject({ id: pid })
    expect([existsSync(a.wt), existsSync(b.wt), existsSync(first.zip), existsSync(first.folder)]).toEqual([false, false, false, false])
    expect([git(work, 'show', `thread/${a.id}:a.txt`), git(work, 'show', `thread/${b.id}:b.txt`)]).toEqual(['甲\n', '乙，没提交\n'])
  }, 240_000)

  it.concurrent('存下来的样子：30 天以前的清掉，每个分支最新的一份一直留；一天只清一遍', async ({ expect }) => {
    const { work, tidy } = await rig()
    const tree = git(work, 'rev-parse', 'main^{tree}').trim()
    const save = (name: string, daysAgo: number) => {
      const date = new Date(Date.now() - daysAgo * DAY).toISOString()
      const commit = execFileSync('git', ['commit-tree', tree, '-m', name], { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } }).trim()
      git(work, 'update-ref', 'refs/tercet-dsh/saved/' + name, commit)
    }
    const names = () => git(work, 'for-each-ref', '--format=%(refname:lstrip=3)', 'refs/tercet-dsh/saved/').trim().split('\n').sort()
    save('branch-1-20250101-0000', 400); save('branch-1-20250301-0000', 300); save('branch-2-20250101-0000', 400); save('b3-20260101-0000', 90); save('b3-20260601-0000-2', 3)
    await tidy()
    expect(names()).toEqual(['b3-20260601-0000-2', 'branch-1-20250301-0000', 'branch-2-20250101-0000'])
    save('branch-1-20240101-0000', 700)
    await tidy(DAY / 2)
    expect(names(), '今天清过了，不再清').toContain('branch-1-20240101-0000')
    await tidy(2 * DAY)
    expect(names()).toEqual(['b3-20260601-0000-2', 'branch-1-20250301-0000', 'branch-2-20250101-0000'])
    // 清完让 git 自己整理的那一步也没出错
    expect(await logged()).not.toContain('清存了很久的样子这次没做成')
  }, 180_000)
})

describe.runIf(process.platform === 'win32')('认不准是自己的，一样都不删', () => {
  it('记下的包不在这个项目放包的地方、名字对不上、同名文件夹不是解开的包：都不删，并写进日志', async ({ expect }) => {
    const { root, dl, host, service, branch } = await rig(), b = await branch()
    const elsewhere = join(root, '用户自己的文件夹')
    mkdirSync(join(elsewhere, 'evil', 'files'), { recursive: true }); mkdirSync(join(elsewhere, 'tercet-dsh-backup', 'evil'), { recursive: true })
    put(elsewhere, 'evil.zip', 'zip'); put(join(elsewhere, 'evil'), 'manifest.json', '{}'); put(join(elsewhere, 'tercet-dsh-backup', 'evil'), 'keep.txt', '备份')
    put(dl, 'report.zip', '用户自己的压缩包'); put(dl, 'own.zip', '插件出的')
    mkdirSync(join(dl, 'own')); put(join(dl, 'own'), '我的文档.txt', '同名文件夹，但不是解开的包')
    await service.updateThread(b.id, { diskPackages: [{ name: 'evil', zipPath: join(elsewhere, 'evil.zip') }, { name: 'x', zipPath: join(dl, 'report.zip') }, { name: '..', zipPath: join(dl, '...zip') }, { name: 'own', zipPath: join(dl, 'own.zip') }] })
    await service.disk.sweep(); await service.disk.idle()
    expect([existsSync(join(elsewhere, 'evil.zip')), existsSync(join(elsewhere, 'evil', 'manifest.json')), existsSync(join(elsewhere, 'tercet-dsh-backup', 'evil', 'keep.txt'))]).toEqual([true, true, true])
    expect(existsSync(join(dl, 'report.zip'))).toBe(true)
    expect([existsSync(join(dl, 'own.zip')), text(join(dl, 'own'), '我的文档.txt')]).toEqual([false, '同名文件夹，但不是解开的包'])
    expect(host.threads.get(b.id)!.diskPackages, '认不准的不再记着，免得每次都试').toBeUndefined()
    const said = await logged()
    for (const line of ['没有清写回包 evil：不在这个项目放写回包的文件夹里', '没有清写回包 x：记下的位置和包的名字对不上', '没有清写回包 ..：包的名字不对', 'own：同名的文件夹不像是解开的写回包，没动']) expect(said).toContain(line)
  }, 120_000)

  it('登记的副本不在工作仓库里、指到了项目文件夹、工作仓库不在插件放工作仓库的地方：都不收，并写进日志', async ({ expect }) => {
    const { root, live, work, host, service, branch, tidy, copyAt } = await rig()
    const outside = join(root, '别处'), a = await branch(), b = await branch(), c = await branch()
    mkdirSync(outside); put(outside, 'mine.txt', '用户的\n')
    for (const [id, path] of [[a.id, outside], [b.id, live]] as const) await host.threads.put(id, { ...host.threads.get(id)!, worktreePath: path })
    // 删掉的分支：登记的路径不对，就什么都不动
    await service.forgetThread(host.threads.get(a.id)!); await service.forgetThread(host.threads.get(b.id)!)
    await service.disk.idle()
    expect([text(outside, 'mine.txt'), text(live, 'old.txt'), existsSync(copyAt(a.id))]).toEqual(['用户的\n', 'v1\n', true])
    // 工作仓库不在插件的工作根里（比如以后换过位置）：删掉的分支、没有分支在用的副本，一个都不收
    setWorkRoot(join(root, '另一个工作根'))
    try { await service.forgetThread(host.threads.get(c.id)!); await tidy(2 * DAY) } finally { setWorkRoot(join(top, 'wr')) }
    expect([existsSync(c.wt), existsSync(copyAt(a.id))]).toEqual([true, true])
    expect(git(work, 'worktree', 'list')).toContain('thread/' + c.id)
    const said = await logged()
    expect(said).toContain(`没有收 ${a.id} 的副本：不在这个项目放副本的地方`)
    expect(said).toContain(`没有收 ${c.id} 的副本：这个项目的工作仓库不在插件自己放工作仓库的地方`)
  }, 180_000)

  it('登记没删成的分支（存储出错）：副本不收，不会变成登记着副本、副本却没了的坏分支', async ({ expect }) => {
    const { work, host, service, branch, tidy } = await rig(), b = await branch()
    put(b.wt, 'a.txt', '没提交的\n')
    const remove = host.threads.delete.bind(host.threads)
    host.threads.delete = async () => { throw new Error('存储坏了') }
    try { await expect(service.forgetThread(host.threads.get(b.id)!)).rejects.toThrow('存储坏了') } finally { host.threads.delete = remove }
    await service.disk.idle()
    await tidy(2 * DAY)
    expect([text(b.wt, 'a.txt'), host.threads.get(b.id)!.worktreePath, git(work, 'worktree', 'list').includes('thread/' + b.id)]).toEqual(['没提交的\n', b.wt, true])
    expect(await logged()).toContain(`没有收 ${b.id} 的副本：登记里的分支 ${b.id} 还在用它`)
  }, 120_000)
})
