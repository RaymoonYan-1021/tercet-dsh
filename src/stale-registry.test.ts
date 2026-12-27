/**
 * 登记（DSH 数据目录 storages 下那几个文件）退回旧的、丢了、读不出来的时候，插件自己不能把用户的东西删掉。
 * 每一项造的都是“登记这么写、盘上其实那样”，然后跑每天的清理，再把登记放回正确的，看东西还在不在、还能不能接着用。真 git。
 * 新加一条会自动删、自动清空的路，在这里加一项。清空工作仓库那一条在 projects.test.ts，记忆的留底在 memory.test.ts，稿子在 drafts.test.ts，准备命令在 prepare.test.ts。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Delivery } from './delivery.js'
import { PICKED } from './disk.js'
import { log } from './log.js'
import { pointRef, POINTS } from './rewind.js'
import { runWriteback } from './routes.js'
import { setWorkRoot, ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadRecord } from './types.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const signal = new AbortController().signal, summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }, DAY = 86_400_000
const put = (dir: string, name: string, text: string) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text) }
const text = (dir: string, name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-stale-')); process.env.DSH_HOME = join(top, 'home'); mkdirSync(join(top, 'home')); setWorkRoot(join(top, 'wr')); log.setDir(join(top, 'logs')) })
afterAll(async () => { await log.flush(); log.setDir(''); setWorkRoot(undefined); try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })
const logged = async () => { await log.flush(); return readdirSync(join(top, 'logs')).map(f => readFileSync(join(top, 'logs', f), 'utf8')).join('') }

/** 每一项各用各的项目，可以同时跑。out/ 是项目里被忽略的（分支做出来的视频之类，git 管不到）。 */
let rigs = 0
async function rig() {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(top, 'wr', basename(root)), dl = join(root, 'dl'), bin = join(root, 'bin'), tag = 'g' + ++rigs
  for (const d of [live, work, dl, bin]) mkdirSync(d, { recursive: true })
  put(live, '.gitignore', 'out/\n'); put(live, 'app.txt', 'v1\n'); put(live, 'lib/a.txt', 'a\n')
  const host: FakeHost = fakeHost(work)
  ;(host.ctx as any).get = (name: string) => name === 'worktrees' ? { restore: async () => { throw new Error('这里不该让 DSH 去建副本') } } : undefined
  const boot = () => { const s = new ThreadsService(host.ctx, { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }, host.projects, host.threads); s.recyclePath = async (dir: string) => { renameSync(dir, join(bin, basename(dir))); return dir }; s.disk.settleMs = 0; s.roster.memo = { ids: [] }; return s }
  const service = boot(), delivery = new Delivery(service), pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  let n = 0
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = tag + 'b' + ++n, wt = join(work, '.agents', 'worktrees', 'thread', name), main = git(work, 'rev-parse', 'main').trim(), now = new Date().toISOString()
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    await host.threads.put(name, { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1000, usedTokens: 0, createdAt: now, updatedAt: now, ...extra } as ThreadRecord)
    return { id: name, wt }
  }
  const t = (id: string): ThreadRecord => host.threads.get(id)!, patch = (id: string, p: Partial<ThreadRecord>) => host.threads.put(id, { ...t(id), ...p } as ThreadRecord)
  const tidy = async (days = 0) => { await service.disk.sweep(Date.now() + days * DAY); await service.disk.idle() }
  const head = (id: string) => git(work, 'rev-parse', 'thread/' + id).trim(), refs = (under: string) => git(work, 'for-each-ref', '--format=%(refname)', under).split('\n').filter(Boolean)
  /** 分支在副本里干了一阵：交过一笔，又写了没提交的，还做了一个 git 管不到的视频。 */
  const lived = (b: { wt: string }) => { put(b.wt, '交过的.txt', '1\n'); git(b.wt, 'add', '-A'); git(b.wt, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', '交付'); put(b.wt, 'app.txt', '改到一半\n'); put(b.wt, 'out/片子.mp4', '三天才做出来的\n') }
  const all = (b: { wt: string }) => [text(b.wt, '交过的.txt'), text(b.wt, 'app.txt'), text(b.wt, 'out/片子.mp4'), text(b.wt, 'lib/a.txt')], ALL = ['1\n', '改到一半\n', '三天才做出来的\n', 'a\n']
  return { root, live, work, dl, host, boot, service, delivery, pid, branch, t, patch, tidy, head, refs, lived, all, ALL }
}

describe.runIf(process.platform === 'win32')('登记退回了旧的：分支的副本一样都不少', () => {
  it.concurrent('登记里早就标成已完成、满一天了，盘上它后来又重新启用、干过活：不收，视频和没提交的都在；真歇着的照收', async ({ expect }) => {
    const r = await rig(), b = await r.branch({ status: 'resolved', resolvedFrom: 'working', updatedAt: ago(3) }), idle = await r.branch({ status: 'resolved', resolvedFrom: 'working' })
    r.lived(b); r.lived(idle); const tip = r.head(b.id)
    await r.tidy(); expect(r.all(b)).toEqual(r.ALL); expect([r.t(b.id).copyAway, r.head(b.id)]).toEqual([undefined, tip])
    expect(await logged()).toContain(`${b.id}：标成已完成以后，副本里又有人写过文件，不收`)
    await r.tidy(2); expect(r.all(b)).toEqual(r.ALL); expect(readdirSync(idle.wt)).toEqual([]); expect(r.t(idle.id).copyAway).toBeTruthy()
  }, 240_000)

  it.concurrent('登记里记着副本收走了，原处却是完整的、后来又干过活的：清理不碰它；重新启用就照现在的样子接着用，不挪走、不重建', async ({ expect }) => {
    const r = await rig(), b = await r.branch({ status: 'resolved', resolvedFrom: 'working', updatedAt: ago(3) })
    await r.patch(b.id, { copyAway: { head: r.head(b.id) } }); r.lived(b); const tip = r.head(b.id)
    await r.tidy(); expect(r.all(b)).toEqual(r.ALL)
    expect(await r.service.reopenThread(r.t(b.id))).toMatchObject({ ok: true }); expect(r.all(b)).toEqual(r.ALL)
    expect([r.t(b.id).copyAway, r.t(b.id).savedAside, r.head(b.id), r.refs('refs/tercet-dsh/saved/')]).toEqual([undefined, undefined, tip, []])
    expect(await logged()).toContain(`${b.id}：副本能用了（登记里记着收走了，可它是完整的`)
  }, 240_000)

  it.concurrent('登记旧的那一阵收走了副本，后来登记放回了新的（没记着收走、还在干活）：原处只剩空文件夹，看得出不能用，用之前先放回来', async ({ expect }) => {
    const r = await rig(), b = await r.branch(), good = { ...r.t(b.id) }
    put(b.wt, '没提交的.txt', '写了一半\n'); await r.patch(b.id, { status: 'resolved', resolvedFrom: 'working' }); await r.tidy(2); expect(readdirSync(b.wt)).toEqual([])
    await r.host.threads.put(b.id, good); expect(r.service.disk.away(r.t(b.id))).toBe(true)
    expect(await r.service.disk.bringBack(b.id)).toBe(''); expect([text(b.wt, '没提交的.txt'), text(b.wt, 'app.txt'), r.t(b.id).copyAway, r.service.disk.away(r.t(b.id))]).toEqual(['写了一半\n', 'v1\n', undefined, false])
  }, 240_000)

  it.concurrent('登记里一周没动静，副本里这一周其实有人写过：不自动收进“已完成”，一天之内不再重看；真没动静的照收', async ({ expect }) => {
    const r = await rig(), b = await r.branch({ updatedAt: ago(8) }), empty = await r.branch({ updatedAt: ago(8), worktreePath: undefined })
    r.lived(b); expect(await r.service.resolveStale()).toBe(1); expect([r.t(b.id).status, r.t(empty.id).status]).toEqual(['working', 'resolved'])
    expect(await logged()).toContain(`${b.id}：登记里一周没动静，可它的副本这一周有人写过文件，不收`)
    expect(await r.service.resolveStale(Date.now() + 3600_000)).toBe(0); expect(await r.service.resolveStale(Date.now() + 9 * DAY)).toBe(1); expect(r.t(b.id).status).toBe('resolved')
  }, 240_000)

  it.concurrent('登记里写着换基线换到一半，盘上早就换好、又交过两次：不照旧登记放回去，交过的都还在分支上；真换到一半的照旧放回去', async ({ expect }) => {
    const r = await rig(), b = await r.branch(), old = r.head(b.id)
    r.lived(b); git(b.wt, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qam', '又交了一次'); const tip = r.head(b.id)
    await r.patch(b.id, { moving: old }); await r.service.refreshBaseline(r.t(b.id), signal)
    expect([r.head(b.id), r.t(b.id).moving, text(b.wt, 'app.txt'), text(b.wt, '交过的.txt'), r.refs('refs/tercet-dsh/saved/')]).toEqual([tip, undefined, '改到一半\n', '1\n', []])
    // 真的停在换之前的那个提交上：存一份，放回去
    put(b.wt, 'app.txt', '合到一半留下的\n'); await r.patch(b.id, { moving: tip }); await r.service.refreshBaseline(r.t(b.id), signal)
    expect([r.head(b.id), r.t(b.id).moving, text(b.wt, 'app.txt')]).toEqual([tip, undefined, '改到一半\n']); expect(git(r.work, 'show', r.refs('refs/tercet-dsh/saved/')[0] + ':app.txt')).toBe('合到一半留下的\n')
  }, 240_000)

  it.concurrent('移除项目，删到一半 DSH 被关掉：项目那一笔最先没，剩下的分支不会被当成没人用的，副本原样在工作仓库里', async ({ expect }) => {
    const r = await rig(), a = await r.branch(), b = await r.branch(); r.lived(a); r.lived(b)
    const del = r.host.threads.delete.bind(r.host.threads); let left = 1
    r.host.threads.delete = (id: string) => left-- > 0 ? del(id) : new Promise<never>(() => undefined)
    void r.service.removeProject(r.pid); for (let i = 0; i < 200 && left >= 0; i++) await new Promise(done => setTimeout(done, 20))
    expect([r.host.projects.get(r.pid), r.t(a.id), Boolean(r.t(b.id))]).toEqual([undefined, undefined, true])
    const again = r.boot(); await again.reconcile(); await again.disk.sweep(Date.now() + 3 * DAY); await again.disk.idle(); await again.resolveStale(); expect([r.all(a), r.all(b)]).toEqual([r.ALL, r.ALL])
  }, 240_000)

  it.concurrent('挪开以后没来得及看就断了，登记里又找不到这个分支：只被用户自己的忽略清单挡着的文件也另存一份，再删', async ({ expect }) => {
    const r = await rig(), list = join(r.root, 'mine.txt'), config = join(r.root, 'gitconfig'), run = r.host.ctx.subprocess.spawn
    writeFileSync(list, '*.local\n'); writeFileSync(config, `[core]\n\texcludesFile = ${list.replace(/\\/g, '/')}\n`); r.host.ctx.subprocess.spawn = (spec: any) => run({ ...spec, env: { ...spec.env, GIT_CONFIG_GLOBAL: config } })
    const aside = join(r.work, '.agents', 'worktrees', '_aside', `ghost-${Date.now()}`); put(aside, '我记的.local', '别丢\n'); put(aside, 'app.txt', 'v1\n')
    await r.tidy(); expect(existsSync(aside)).toBe(false); const saved = r.refs('refs/tercet-dsh/saved/'); expect(saved).toHaveLength(1); expect(git(r.work, 'show', saved[0] + ':我记的.local')).toBe('别丢\n')
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('登记里没有人认的 git 名字、解开的包', () => {
  it.concurrent('退回用的、挑文件时挂的：比登记知道的还新，就是登记旧了，留着；登记知道、又不用了的当天清', async ({ expect }) => {
    const r = await rig(), b = await r.branch({ updatedAt: ago(1) }), names = [pointRef(b.id, 3), PICKED + b.id], commit = git(r.work, 'commit-tree', 'main^{tree}', '-m', '样子').trim()
    for (const name of names) git(r.work, 'update-ref', name, commit)
    await r.tidy(); expect([...r.refs(POINTS), ...r.refs(PICKED)]).toEqual(names)
    await r.patch(b.id, { updatedAt: new Date(Date.now() + 1000).toISOString() }); await r.tidy(2); expect([...r.refs(POINTS), ...r.refs(PICKED)]).toEqual([])
  }, 240_000)

  it.concurrent('登记里没有这个分支：副本文件夹还在就一直留着，不在的放满 30 天才清；他亲手删的分支，当场就去掉', async ({ expect }) => {
    const r = await rig(), lost = await r.branch(), his = await r.branch(), commit = git(r.work, 'commit-tree', 'main^{tree}', '-m', '样子').trim()
    git(r.work, 'worktree', 'lock', lost.wt) // 没有分支在用的副本收不收是另一条规矩，这里不让它掺进来
    for (const id of [lost.id, his.id, 'ghost']) for (const name of [pointRef(id, 0), PICKED + id]) git(r.work, 'update-ref', name, commit)
    await r.service.forgetThread(r.t(his.id)); await r.service.disk.idle(); expect(r.refs('refs/tercet-dsh/').filter(x => x.includes(his.id))).toEqual([])
    await r.host.threads.delete(lost.id); await r.tidy(2); expect(r.refs('refs/tercet-dsh/')).toHaveLength(4)
    await r.tidy(32); expect(r.refs('refs/tercet-dsh/')).toEqual([PICKED + lost.id, pointRef(lost.id, 0)])
  }, 240_000)

  it.concurrent('旧的写回包解开的文件夹：他往里放过文件、改过里面的，整个留着；原样没动过的照删', async ({ expect }) => {
    const r = await rig()
    const twice = async (between: (folder: string) => void) => {
      const b = await r.branch(); put(b.wt, 'app.txt', '第一版\n'); put(b.wt, 'new/名字 带空格.txt', '新的\n'); await r.delivery.deliver(b.id, summary, signal); await runWriteback(r.service, b.id, 'Check')
      const name = r.t(b.id).package!.name, folder = join(r.dl, name); expect(existsSync(join(folder, 'files', 'app.txt'))).toBe(true); between(folder)
      put(b.wt, 'app.txt', '第二版\n'); await r.delivery.deliver(b.id, summary, signal); await r.service.disk.idle(); expect([existsSync(join(r.dl, name + '.zip')), r.t(b.id).diskPackages]).toEqual([false, undefined]); return folder
    }
    expect(existsSync(await twice(() => undefined))).toBe(false); expect(existsSync(await twice(f => writeFileSync(join(f, 'files', 'Thumbs.db'), 'x')))).toBe(false)
    const added = await twice(f => writeFileSync(join(f, '我的笔记.txt'), '他写的')); expect([text(added, '我的笔记.txt'), text(added, 'files/app.txt')]).toEqual(['他写的', '第一版\n'])
    const edited = await twice(f => writeFileSync(join(f, 'files', 'app.txt'), '他改过的\n')); expect([text(edited, 'files/app.txt'), existsSync(join(edited, 'manifest.json'))]).toEqual(['他改过的\n', true])
    expect(await logged()).toContain('解开的文件夹里有后来放进去、改过的文件，没有删')
  }, 300_000)
})
