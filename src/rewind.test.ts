/**
 * 分支里退回上一版：把副本里的文件放回用户某条消息之前的样子（只退文件）。真 git、真 PowerShell。
 * 最要紧的几条：退回去以后出的包不能把项目里后来的改动盖回去；退之前的样子一样不丢、能撤销；断在哪一步，重开以后副本都不是半套；磁盘有上限。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect as check, it } from 'vitest'
import { Delivery, inTheWay } from './delivery.js'
import { hooksFor } from './hooks.js'
import { apply } from './index.js'
import { ordersText, waitingFor } from './orchestrate.js'
import { failureText } from './pickup.js'
import { isPluginNote } from './quick.js'
import { backText, expirePoints, pinnedRefs, pointRef, POINTS, POINTS_KEEP_MS, POINTS_MAX, pointsEnd, refusal, rewindView, type RewindPoint } from './rewind.js'
import { runWriteback, stateFor } from './routes.js'
import { RELAY_PREFIX, ThreadsService, userOrder, verifyUserQuote } from './service.js'
import { fakeHost, MemoryTable, type FakeHost } from './testing/fake-host.js'
import type { ThreadProject, ThreadRecord, ThreadsConfig } from './types.js'
import { text } from './testing/read.js'
import { HANDS_OFF } from './util.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const DAY = 86_400_000
const put = (dir: string, name: string, text: string) => { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text) }
/** 一个文件夹里现在的全部文件（.git 和插件自己的文件夹除外）：路径 → 内容。 */
const snap = (dir: string, under = ''): Record<string, string> => Object.fromEntries(readdirSync(join(dir, under)).filter(n => n !== '.git' && n !== '.tercet-dsh').flatMap((n): Array<[string, string]> => {
  const path = under ? `${under}/${n}` : n
  return statSync(join(dir, path)).isDirectory() ? Object.entries(snap(dir, path)) : [[path, readFileSync(join(dir, path), 'utf8')]]
}))
/** 用户在分支里亲手发的一条。 */
const said = (id: string, words = '接着改') => ({ id, role: 'user', source: { kind: 'user', rpcId: 'r-' + id }, content: [{ type: 'text', text: words }] })
/** 一条卡住的 git：一直不回来，除非带着的“停下”信号到了（已经到了就马上停，和真的 git 一样）。 */
const stuckGit = (options: { signal?: AbortSignal } | undefined) => new Promise<never>((_, stop) => {
  const s = options?.signal, quit = () => stop(s!.reason)
  if (s?.aborted) quit(); else s?.addEventListener('abort', quit)
})
/** 这一步 DSH 被关掉了：永远不回来。 */
const hang = () => new Promise<never>(() => undefined)
const until = async (ready: () => boolean) => { for (let i = 0; i < 1500 && !ready(); i++) await new Promise(done => setTimeout(done, 20)); check(ready()).toBe(true) }
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-rewind-')); process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

/** 每一项各用各的项目，可以同时跑。 */
const GATE_FOR_TESTS = 120_000
async function rig() {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'old.txt', 'v1\n'); put(live, 'both.txt', '一\n二\n三\n四\n五\n'); put(live, 'gone.txt', '你以后会删\n'); put(live, '.gitignore', 'cache/\n')
  const host: FakeHost = fakeHost(work), agents = new Map<string, unknown>(), known = host.ctx.agents.get
  ;(host.ctx as any).agents = { get: (id: string) => agents.get(id) ?? known(id) }
  /** 插件发给分支的话、叫醒中控的话 */
  const sent: Array<{ to: string; text: string }> = [], woke: string[] = []
  ;(host.ctx.subagents as any).sendMessage = async (_from: unknown, to: string, c: Array<{ text: string }>) => { sent.push({ to, text: c[0].text }); return 'm' }
  agents.set(host.agent.id, { ...host.agent, status: 'idle', followup: (m: any) => { woke.push(m.content[0].text) }, steer: (m: any) => { woke.push(m.content[0].text) } })
  /** 用同一份登记、同一块磁盘起一个 service：再起一个，就是重新打开了 DSH。 */
  // 存退回点最多等多久：这里放宽到两分钟。别的测试并排跑、机器很忙时，真 git 存一次会慢过产品里的 20 秒，点就被放弃，后面的“再退一次”跟着白白挂掉；专门考这个时限的两条自己另设
  const boot = () => { const s = new ThreadsService(host.ctx, config, host.projects, host.threads); s.disk.settleMs = 0; s.roster.memo = { ids: [] }; s.rewind.gateMs = GATE_FOR_TESTS; (Delivery as any).unlocked.clear(); return s }
  const service = boot(), pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  let n = 0
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const name = 'b' + ++n, wt = join(work, '.agents', 'worktrees', 'thread', name)
    git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
    const now = new Date().toISOString(), main = git(work, 'rev-parse', 'main').trim()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: `thread/${name}`, baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(t.id, t)
    return { id: name, wt }
  }
  const rec = (id: string): ThreadRecord => host.threads.get(id)!
  const patch = (id: string, p: Record<string, unknown>) => host.threads.put(id, { ...rec(id), ...p })
  /** 用户发了一条消息，分支新的一轮开始：核对基线，告诉它退回过，记一个点；等点存完（相当于它第一次用工具之前那一下）。返回插件要告诉它的话。 */
  const turn = async (id: string, message: string, s = service) => {
    const note = [await s.refreshBaseline(rec(id), signal), await s.rewindNote(rec(id), [said(message) as never])].filter(Boolean).join('\n')
    await s.rewind.settled(id)
    return note
  }
  const refs = () => git(work, 'for-each-ref', '--format=%(refname)', POINTS).split('\n').filter(Boolean)
  const view = (id: string, s = service) => s.rewind.view(rec(id))
  const offeredIds = (id: string, s = service) => (view(id, s)?.points ?? []).map(p => p.id)
  /** 交付，返回包里的改动：路径 → A / M / D。 */
  const pack = async (id: string, s = service) => { await new Delivery(s).deliver(id, summary, signal); return Object.fromEntries(rec(id).package!.changes!.map(c => [c.path, c.type])) }
  const apply = async (id: string, s = service) => { const r = await runWriteback(s, id, 'Apply'); await s.withProjectLock(pid, async () => undefined); return r }
  return { root, live, work, dl, host, agents, sent, woke, service, boot, pid, branch, rec, patch, turn, refs, view, offeredIds, pack, apply }
}

describe.runIf(process.platform === 'win32')('记点', () => {
  it.concurrent('用户的话开了新的一轮：副本是干净的，点就是它所在的提交，不多存；有没提交的，整个存成一个提交，没进 git 的新文件也在里面，被忽略的不在', async ({ expect }) => {
    const { work, branch, rec, turn, refs } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    expect(rec(b.id).rewindPoints).toMatchObject([{ ids: ['m1'], commit: git(b.wt, 'rev-parse', 'HEAD').trim(), base: rec(b.id).basedOn }])
    expect(rec(b.id).rewindPoints![0].slot).toBeUndefined(); expect(refs()).toEqual([])
    put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'new.txt', '新的\n'); put(b.wt, 'cache/big.bin', '装的依赖\n')
    const head = git(b.wt, 'rev-parse', 'HEAD').trim()
    // 上次存到一半被关掉留下的锁，不挡这一次
    writeFileSync(join(work, '.git', 'worktrees', 'b1', 'tercet-dsh-point-index.lock'), '')
    await turn(b.id, 'm2')
    const p = rec(b.id).rewindPoints![1]
    expect(p).toMatchObject({ ids: ['m2'], slot: 0 }); expect(refs()).toEqual([pointRef('b1', 0)])
    expect(git(work, 'rev-parse', pointRef('b1', 0)).trim()).toBe(p.commit); expect(git(work, 'rev-parse', p.commit + '^').trim()).toBe(head)
    expect(git(work, 'ls-tree', '-r', '--name-only', p.commit).split('\n').filter(Boolean).sort()).toEqual(['.gitignore', 'both.txt', 'gone.txt', 'new.txt', 'old.txt'])
    expect(git(work, 'show', p.commit + ':old.txt')).toBe('v2\n')
    // 副本一点没动：所在的提交、索引都是原样，没进 git 的新文件还是没进 git
    expect(git(b.wt, 'rev-parse', 'HEAD').trim()).toBe(head); expect(git(b.wt, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M old.txt', '?? new.txt'])
    expect(readdirSync(join(work, '.git', 'worktrees', 'b1')).filter(n => n.startsWith('tercet-dsh-'))).toEqual([])
  }, 120_000)

  it.concurrent('存点不碰副本自己的索引：开工时还没进 git 的文件，它后来写进 .gitignore，交付时照样不进包', async ({ expect }) => {
    const { branch, turn, pack, offeredIds } = await rig(), b = await branch()
    put(b.wt, 'build/out.bin', '生成的\n'); put(b.wt, 'src.txt', '源码\n')
    await turn(b.id, 'm1'); expect(offeredIds(b.id)).toEqual(['m1'])
    put(b.wt, '.gitignore', 'cache/\nbuild/\n')
    expect(await pack(b.id)).toEqual({ '.gitignore': 'M', 'src.txt': 'A' })
  }, 120_000)

  it.concurrent('不拦着这一轮开始：开工那一下不等 git，存的时候它的工具先等着；中控转来的用户原话也记，别的消息开的头不记', async ({ expect }) => {
    const { host, service, branch, rec } = await rig(), b = await branch()
    put(b.wt, 'old.txt', 'v2\n')
    expect(await service.rewindNote(rec(b.id), [said('m1') as never])).toBe('')
    // 这一步已经放行了，样子还在后台存：这时它去用工具要先等（settled）
    expect(service.rewind.isSaving(b.id)).toBe(true); expect(rec(b.id).rewindPoints).toBeUndefined()
    await service.rewind.settled(b.id)
    expect(rec(b.id).rewindPoints).toHaveLength(1); expect(service.rewind.isSaving(b.id)).toBe(false)
    const relay = { id: 'a1', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coordinator-session' }, content: [{ type: 'text', text: 'Agent coord sent a message: ' }, { type: 'text', text: RELAY_PREFIX + ordersText([{ quote: '把标题改成蓝色' }]) + '\n照这句做' }] }
    await service.rewindNote(rec(b.id), [relay as never]); await service.rewind.settled(b.id)
    expect(rec(b.id).rewindPoints!.map(p => p.ids)).toEqual([['m1'], ['a1']])
    // 中控的安排、插件自己的话、没有编号的：都不是用户的话开的头
    for (const m of [{ id: 'task', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '【中控安排】接着做' }] }, { id: 'n', source: { kind: 'plugin:tercet-dsh' }, content: [] }, { source: { kind: 'user' }, content: [] }]) await service.rewindNote(rec(b.id), [m as never])
    await service.rewind.settled(b.id); expect(rec(b.id).rewindPoints).toHaveLength(2)
    // 只调查的分支不改文件，不记
    const r = await branch({ kind: 'research' }); await service.rewindNote(host.threads.get(r.id)!, [said('m1') as never]); await service.rewind.settled(r.id)
    expect(host.threads.get(r.id)!.rewindPoints).toBeUndefined()
  }, 120_000)

  it.concurrent('存不成不影响干活：这一轮照常开始，只是这条消息之前退不回去；存得太慢就不等了，那个点不算', async ({ expect }) => {
    const { service, branch, rec, offeredIds } = await rig(), b = await branch()
    put(b.wt, 'old.txt', 'v2\n')
    const real = service.git.bind(service)
    service.git = ((...a: Parameters<typeof real>) => a[2].includes('write-tree') ? Promise.reject(new Error('磁盘满了')) : real(...a)) as never
    expect(await service.rewindNote(rec(b.id), [said('m1') as never])).toBe(''); await service.rewind.settled(b.id)
    expect(offeredIds(b.id)).toEqual([])
    // 存得太慢：到点放行，存到一半的那条命令停下，不在后台没完没了地跑；这个点不算数（它的工具可能已经动过文件）
    service.git = ((...a: Parameters<typeof real>) => a[2].includes('write-tree') ? stuckGit(a[3]) : real(...a)) as never
    service.rewind.gateMs = 300
    await service.rewindNote(rec(b.id), [said('m2') as never]); await service.rewind.settled(b.id)
    expect(service.rewind.isSaving(b.id)).toBe(false); await until(() => !(service.rewind as any).saving.has(b.id))
    expect(offeredIds(b.id)).toEqual([])
    service.git = real; service.rewind.gateMs = GATE_FOR_TESTS
    // 刚慢过一次：歇一阵，这期间开工不存，它的工具也就不用等
    await service.rewindNote(rec(b.id), [said('m3') as never]); expect(service.rewind.isSaving(b.id)).toBe(false); expect(offeredIds(b.id)).toEqual([])
    service.rewind.restMs = 0
    await service.rewindNote(rec(b.id), [said('m4') as never]); await service.rewind.settled(b.id); expect(offeredIds(b.id)).toEqual(['m4'])
  }, 120_000)

  it.concurrent('一个分支最多留 20 个点、20 个 ref：格子轮着用，新的顶掉最旧的；顶掉的那条消息不再给退', async ({ expect }) => {
    const { service, branch, rec, refs, offeredIds } = await rig(), b = await branch()
    for (let i = 1; i <= POINTS_MAX + 5; i++) { put(b.wt, 'old.txt', `第 ${i} 版\n`); await service.rewindNote(rec(b.id), [said('m' + i) as never]); await service.rewind.settled(b.id) }
    expect(rec(b.id).rewindPoints).toHaveLength(POINTS_MAX); expect(refs()).toHaveLength(POINTS_MAX)
    expect(offeredIds(b.id)).toEqual(Array.from({ length: POINTS_MAX }, (_, i) => 'm' + (i + 6)))
    // 留下的每个点都还取得到当时的样子
    for (const p of rec(b.id).rewindPoints!) expect(git(b.wt, 'show', p.commit + ':old.txt')).toBe(`第 ${p.ids[0].slice(1)} 版\n`)
    await service.rewind.back(b.id, 'm6'); expect(text(b.wt, 'old.txt')).toBe('第 6 版\n')
    await expect(service.rewind.back(b.id, 'm5')).rejects.toThrow('退不回去')
    // 撤销用的那一份另占一格，再没有别的
    expect(refs()).toHaveLength(POINTS_MAX + 1)
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('退回和撤销', () => {
  it.concurrent('退到一条消息之前：文件回到那时的样子，多出来的去掉、删掉的回来，副本所在的提交不动；撤销一次，退之前没提交的、没进 git 的都回来', async ({ expect }) => {
    const { service, branch, rec, turn, view } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'new.txt', '第一轮加的\n'); put(b.wt, 'cache/dep.bin', '装的依赖\n')
    await turn(b.id, 'm2')
    const before2 = snap(b.wt)
    put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'both.txt')); put(b.wt, 'sub/deep.txt', '第二轮加的\n'); put(b.wt, 'cache/dep.bin', '又装了一次\n')
    const latest = snap(b.wt), head = git(b.wt, 'rev-parse', 'HEAD').trim()
    expect(view(b.id)).toEqual({ points: [{ id: 'm1' }, { id: 'm2' }] })
    expect(await service.rewind.back(b.id, 'm2')).toEqual({ withdrew: false })
    // 被忽略的文件不跟着退
    expect(snap(b.wt)).toEqual({ ...before2, 'cache/dep.bin': '又装了一次\n' }); expect(git(b.wt, 'rev-parse', 'HEAD').trim()).toBe(head)
    // 和那时一样：改过的还是没提交的改动，新文件还是没进 git，索引里什么都没多
    expect(git(b.wt, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M old.txt', '?? new.txt'])
    expect(rec(b.id)).toMatchObject({ rewound: { id: 'm2' }, status: 'working' }); expect(rec(b.id).rewinding).toBeUndefined()
    expect(view(b.id)).toEqual({ points: [{ id: 'm1' }, { id: 'm2' }], back: { id: 'm2', undo: true } })
    expect(await service.rewind.undo(b.id)).toEqual({ undone: true })
    expect(snap(b.wt)).toEqual(latest); expect(git(b.wt, 'rev-parse', 'HEAD').trim()).toBe(head)
    expect(rec(b.id).rewound).toBeUndefined(); expect(view(b.id)).toEqual({ points: [{ id: 'm1' }, { id: 'm2' }] })
    await expect(service.rewind.undo(b.id)).rejects.toThrow('撤销不了')
    // 再退到第一条之前：就是刚开分支时的样子
    await service.rewind.back(b.id, 'm1')
    expect(snap(b.wt)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v1\n', 'both.txt': '一\n二\n三\n四\n五\n', 'gone.txt': '你以后会删\n', 'cache/dep.bin': '又装了一次\n' })
  }, 120_000)

  it.concurrent('连着退两次再撤销：回到第一次退之前；它接着干了就撤销不了，插件只告诉它一次，这一轮记的点就是退回以后的样子', async ({ expect }) => {
    const { service, branch, rec, turn, view } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n'); put(b.wt, 'extra.txt', '最新的\n')
    const latest = snap(b.wt)
    await service.rewind.back(b.id, 'm2'); await service.rewind.back(b.id, 'm1')
    expect(text(b.wt, 'old.txt')).toBe('v1\n'); expect(rec(b.id).rewound!.id).toBe('m1')
    await service.rewind.undo(b.id); expect(snap(b.wt)).toEqual(latest)
    // 再退一次，然后它接着干活了
    await service.rewind.back(b.id, 'm2')
    const note = await turn(b.id, 'm3')
    expect(note).toMatch(/^（插件提示，不是用户说的）用户把你副本里的文件退回到了/); expect(note).toContain('先重新读要用到的文件')
    expect(rec(b.id).rewound).toMatchObject({ id: 'm2', told: true }); expect(rec(b.id).rewound!.from).toBeUndefined()
    expect(view(b.id)!.back).toEqual({ id: 'm2' })
    await expect(service.rewind.undo(b.id)).rejects.toThrow('已经撤销不了')
    put(b.wt, 'old.txt', 'v9\n')
    expect(await turn(b.id, 'm4')).toBe('')
    await service.rewind.back(b.id, 'm3'); expect(text(b.wt, 'old.txt')).toBe('v2\n'); expect(text(b.wt, 'extra.txt')).toBeUndefined()
  }, 120_000)

  it.concurrent('手上有一版等着写回：退到它交付之后的点，这一版留着；退到交付之前，这一版收回，写回的按钮不再指着它，压缩包清掉；撤销退回包也不回来，要重新交付', async ({ expect }) => {
    const { dl, service, branch, rec, patch, turn, view, pack } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'a.txt', '交付的\n')
    expect(await pack(b.id)).toEqual({ 'a.txt': 'A' })
    const first = rec(b.id).package!.name, zip = join(dl, first + '.zip')
    expect(existsSync(zip)).toBe(true)
    await turn(b.id, 'm2'); put(b.wt, 'a.txt', '交付以后又改的\n')
    expect(view(b.id)).toEqual({ points: [{ id: 'm1', withdraws: true }, { id: 'm2' }] })
    expect(await service.rewind.back(b.id, 'm2')).toEqual({ withdrew: false })
    expect(rec(b.id)).toMatchObject({ status: 'packaged', package: { name: first } }); expect(text(b.wt, 'a.txt')).toBe('交付的\n')
    // 交了这一版以后又交过结论：版收回了，结论跟着不算，不然等着它的分支会当它做完了
    await patch(b.id, { report: '另外看了一处' }); expect(waitingFor({ after: [b.id] }, [rec(b.id)])).toHaveLength(1)
    expect(await service.rewind.back(b.id, 'm1')).toEqual({ withdrew: true })
    expect(rec(b.id)).toMatchObject({ status: 'working', stopped: 'user', rewound: { id: 'm1', withdrew: true } })
    expect([rec(b.id).package, rec(b.id).summary, text(b.wt, 'a.txt')]).toEqual([undefined, undefined, undefined])
    expect(rec(b.id).report).toBeUndefined(); expect(waitingFor({ after: [b.id] }, [rec(b.id)])).toHaveLength(1)
    await service.disk.idle()
    expect(existsSync(zip)).toBe(false); expect(rec(b.id).diskPackages).toBeUndefined()
    await expect(runWriteback(service, b.id, 'Apply')).rejects.toThrow('还没有写回包')
    // 撤销：文件回到第一次退之前，包不回来；下一轮告诉它要重新交付
    await service.rewind.undo(b.id); expect(text(b.wt, 'a.txt')).toBe('交付以后又改的\n'); expect(rec(b.id).package).toBeUndefined(); expect(view(b.id)!.back).toBeUndefined()
    const note = await turn(b.id, 'm3'); expect(note).toContain('又撤销了'); expect(note).toContain('重新调用 thread_done 交付')
    expect(await pack(b.id)).toEqual({ 'a.txt': 'A' }); expect(rec(b.id).status).toBe('packaged')
    expect(git(b.wt, 'show', rec(b.id).package!.head + ':a.txt')).toBe('交付以后又改的\n'); expect(existsSync(join(dl, rec(b.id).package!.name + '.zip'))).toBe(true)
    // 正问着用户问题的：问题留着，包照样收回，答完不会回到“包已出”
    const c = await branch(); await turn(c.id, 'm1'); put(c.wt, 'c.txt', 'c\n'); await pack(c.id)
    await patch(c.id, { status: 'waiting-user', askedFrom: 'packaged', pendingQuestion: { question: '红还是蓝', options: [], at: 1 } })
    expect(await service.rewind.back(c.id, 'm1')).toEqual({ withdrew: true })
    expect(rec(c.id)).toMatchObject({ status: 'waiting-user', pendingQuestion: { question: '红还是蓝' } }); expect([rec(c.id).package, rec(c.id).askedFrom]).toEqual([undefined, undefined])
  }, 180_000)

  it.concurrent('这些时候都不给退，界面上也不出现：正在干活、有话排着、刚叫它接着做、已完成、项目暂停或归档、副本正在换基线或等着换、上次同步没做完、合并到一半', async ({ expect }) => {
    const { work, live, host, agents, service, pid, branch, rec, patch, turn, offeredIds } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    const before = snap(b.wt), session = { id: 's-b1', header: {} }
    const refused = async (why: string, reason: RegExp, set: () => unknown, unset: () => unknown) => {
      await set()
      expect(offeredIds(b.id), why).toEqual([])
      await expect(service.rewind.back(b.id, 'm1'), why).rejects.toThrow(reason)
      await expect(service.rewind.undo(b.id), why).rejects.toThrow(reason)
      expect(snap(b.wt), why).toEqual(before)
      await unset()
      expect(offeredIds(b.id), why + '（过后）').toEqual(['m1'])
    }
    const project = (p: Record<string, unknown>) => host.projects.put(pid, { ...host.projects.get(pid), ...p })
    await refused('正在干活', /等它停下/, () => agents.set('s-b1', { id: 's-b1', status: 'running', session }), () => agents.delete('s-b1'))
    await refused('有话排着', /等它停下/, () => agents.set('s-b1', { id: 's-b1', status: 'idle', session, inbox: { nextStep: [], nextTurn: [said('q')] } }), () => agents.delete('s-b1'))
    await refused('刚叫它接着做', /等它停下/, () => (service as any).woken.set(b.id, Date.now()), () => (service as any).woken.delete(b.id))
    await refused('这一轮还没收场', /等它停下/, () => { agents.set('s-b1', { id: 's-b1', status: 'idle', session }); return patch(b.id, { pickUp: { midTurn: true } }) }, () => { agents.delete('s-b1'); return patch(b.id, { pickUp: undefined }) })
    // 记号没划掉、可它的 Agent 早就收走了（记账那一下出过错）：不能就此一直不给退
    await patch(b.id, { pickUp: { midTurn: true } }); expect(offeredIds(b.id)).toEqual(['m1']); await patch(b.id, { pickUp: undefined })
    await refused('已完成', /重新启用/, () => patch(b.id, { status: 'resolved', resolvedFrom: 'working' }), () => patch(b.id, { status: 'working', resolvedFrom: undefined }))
    await refused('项目暂停', /继续/, () => project({ paused: true }), () => project({ paused: undefined }))
    await refused('项目归档', /恢复/, () => project({ archived: true }), () => project({ archived: undefined }))
    const midway = /开工核对一次/
    await refused('正在换基线', midway, () => patch(b.id, { moving: 'abc' }), () => patch(b.id, { moving: undefined }))
    await refused('等着换基线', midway, () => patch(b.id, { toMerge: [{ commit: 'x', main: 'y' }] }), () => patch(b.id, { toMerge: undefined }))
    await refused('撤销写回还没同步', midway, () => patch(b.id, { package: { name: 'k', zipPath: 'z', base: 'a', head: 'b', paths: [], undone: true } }), () => patch(b.id, { package: undefined }))
    await refused('提前合进了别的改动', midway, () => patch(b.id, { mergedAhead: ['x'] }), () => patch(b.id, { mergedAhead: undefined }))
    await refused('正在出包', midway, () => patch(b.id, { status: 'packaging' }), () => patch(b.id, { status: 'working' }))
    await refused('上次同步没做完', midway, () => writeFileSync(join(work, '.git', 'tercet-dsh-syncing'), ''), () => unlinkSync(join(work, '.git', 'tercet-dsh-syncing')))
    // 副本不在它自己那个 git 分支的最新提交上：登记上看不出来，动手之前看副本时拦下
    const head = git(b.wt, 'rev-parse', 'HEAD').trim(), other = git(work, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', '别处来的').trim()
    git(b.wt, 'checkout', '-q', '--detach'); git(work, 'update-ref', 'refs/heads/thread/b1', other)
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow(midway); expect(snap(b.wt)).toEqual(before)
    git(work, 'update-ref', 'refs/heads/thread/b1', head); git(b.wt, 'checkout', '-q', 'thread/b1'); expect(snap(b.wt)).toEqual(before)
    // 合并到一半、冲突还没解决：登记上看不出来，动手之前看副本时拦下
    const point = rec(b.id).rewindPoints!
    put(live, 'old.txt', '你改的\n')
    expect(await new Delivery(service).mergeMain(b.id)).toContain('1 个文件冲突')
    expect(rec(b.id).rewindPoints).toBeUndefined() // 开始合新基线，以前的点就不算了
    await patch(b.id, { rewindPoints: point })
    const merging = snap(b.wt)
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('合并到一半'); expect(snap(b.wt)).toEqual(merging)
  }, 180_000)

  it.concurrent('等着自己再试的：退了就不再自己动；插件放着、它还没读到的提示也拿掉', async ({ expect }) => {
    const { agents, service, branch, rec, patch, turn } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    await patch(b.id, { status: 'failed', failure: failureText('对方服务器出错', 0, 60_000), pickUp: { retries: 1, retryAt: Date.now() + 60_000 } })
    const removed: string[] = [], parked = { id: 'n1', source: { kind: 'plugin:tercet-dsh' }, content: [] }
    agents.set('s-b1', { id: 's-b1', status: 'idle', session: { id: 's-b1', header: {} }, inbox: { nextStep: [], nextTurn: [parked], remove: (id: string) => { removed.push(id); return true } } })
    await service.rewind.back(b.id, 'm1')
    expect(text(b.wt, 'old.txt')).toBe('v1\n'); expect(removed).toEqual(['n1'])
    expect(rec(b.id).failure).toBe('中途出错停下了：对方服务器出错'); expect(rec(b.id).pickUp?.retryAt).toBeUndefined()
    await service.pickUpDue(Date.now() + 3_600_000); expect(rec(b.id).status).toBe('failed')
  }, 120_000)
})

describe.runIf(process.platform === 'win32')('退回去以后，出的包不能把项目里后来的改动盖回去', () => {
  it.concurrent('副本换过基线：之前的点不再给；硬要照旧基线上的样子退，核对时拦下；换基线以后的点照常退，出的包不带回你删的文件、不盖掉你改的', async ({ expect }) => {
    const { live, host, service, branch, rec, turn, offeredIds, pack, apply } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    put(b.wt, 'both.txt', '分支改了第一行\n二\n三\n四\n五\n'); put(b.wt, 'mine.txt', '分支加的\n')
    await turn(b.id, 'm2')
    const stale = rec(b.id).rewindPoints!.find(p => p.ids.includes('m2'))!
    // 你在项目里删了一个文件，改了分支也改过的那个文件，又加了一个
    unlinkSync(join(live, 'gone.txt')); put(live, 'both.txt', '一\n二\n三\n四\n你改了第五行\n'); put(live, 'yours.txt', '你加的\n')
    expect(await turn(b.id, 'm3')).toContain('没有了：gone.txt')
    expect(text(b.wt, 'both.txt')).toBe('分支改了第一行\n二\n三\n四\n你改了第五行\n'); expect(text(b.wt, 'gone.txt')).toBeUndefined()
    expect(offeredIds(b.id)).toEqual(['m3'])
    await expect(service.rewind.back(b.id, 'm2')).rejects.toThrow('退不回去')
    put(b.wt, 'mine.txt', '第三轮又改了\n'); put(b.wt, 'third.txt', '第三轮加的\n')
    const before = snap(b.wt)
    // 登记乱了、旧点看起来还能用：照它退，gone.txt 会回来，你改的第五行会没。动手之前核对两边是不是照同一条主线来的，拦下；副本一个字不动，这个点划掉
    await host.threads.put(b.id, { ...rec(b.id), rewindPoints: [{ ...stale, base: rec(b.id).basedOn! }, ...rec(b.id).rewindPoints!] })
    expect(offeredIds(b.id)).toEqual(['m2', 'm3'])
    await expect(service.rewind.back(b.id, 'm2')).rejects.toThrow('退不回去')
    expect(snap(b.wt)).toEqual(before); expect(offeredIds(b.id)).toEqual(['m3']); expect(rec(b.id).rewound).toBeUndefined()
    // 退到换基线以后的那条消息之前
    await service.rewind.back(b.id, 'm3')
    expect(snap(b.wt)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v1\n', 'both.txt': '分支改了第一行\n二\n三\n四\n你改了第五行\n', 'mine.txt': '分支加的\n', 'yours.txt': '你加的\n' })
    await turn(b.id, 'm4')
    expect(await pack(b.id)).toEqual({ 'both.txt': 'M', 'mine.txt': 'A' })
    expect((await apply(b.id)).ok).toBe(true)
    expect(snap(live)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v1\n', 'both.txt': '分支改了第一行\n二\n三\n四\n你改了第五行\n', 'mine.txt': '分支加的\n', 'yours.txt': '你加的\n' })
  }, 180_000)

  it.concurrent('项目动过、副本还没来得及换基线时退回：下一轮开工照常换到最新基线，出的包同样不带回你删的文件、不盖掉你改的', async ({ expect }) => {
    const { live, service, branch, turn, offeredIds, pack, apply } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    put(b.wt, 'both.txt', '分支改了第一行\n二\n三\n四\n五\n'); put(b.wt, 'mine.txt', '分支加的\n')
    await turn(b.id, 'm2')
    put(b.wt, 'mine.txt', '后来又改\n'); unlinkSync(join(b.wt, 'old.txt'))
    unlinkSync(join(live, 'gone.txt')); put(live, 'both.txt', '一\n二\n三\n四\n你改了第五行\n')
    expect(offeredIds(b.id)).toEqual(['m1', 'm2'])
    await service.rewind.back(b.id, 'm2')
    expect([text(b.wt, 'mine.txt'), text(b.wt, 'old.txt'), text(b.wt, 'gone.txt')]).toEqual(['分支加的\n', 'v1\n', '你以后会删\n'])
    const note = await turn(b.id, 'm3')
    expect(note).toContain('没有了：gone.txt'); expect(note).toContain('用户把你副本里的文件退回到了')
    expect(text(b.wt, 'gone.txt')).toBeUndefined(); expect(text(b.wt, 'both.txt')).toBe('分支改了第一行\n二\n三\n四\n你改了第五行\n')
    expect(await pack(b.id)).toEqual({ 'both.txt': 'M', 'mine.txt': 'A' })
    expect((await apply(b.id)).ok).toBe(true)
    expect(snap(live)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v1\n', 'both.txt': '分支改了第一行\n二\n三\n四\n你改了第五行\n', 'mine.txt': '分支加的\n' })
  }, 180_000)

  it.concurrent('写回过：之前的点都不再给（已经写回的那一版要用“撤销写回”）；写回以后的点照常，那一版和它的“撤销写回”不动；撤销写回以后，之前的点同样不算，那次退回也不能再撤销', async ({ expect }) => {
    const { live, service, branch, rec, turn, view, offeredIds, pack, apply } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'a.txt', '1\n'); await pack(b.id)
    await turn(b.id, 'm2')
    expect(offeredIds(b.id)).toEqual(['m1', 'm2'])
    expect((await apply(b.id)).ok).toBe(true)
    const written = rec(b.id).package!.name
    expect(rec(b.id).status).toBe('written-back'); expect(rec(b.id).rewindPoints).toBeUndefined(); expect(view(b.id)).toBeUndefined()
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('退不回去'); expect(text(live, 'a.txt')).toBe('1\n'); expect(text(b.wt, 'a.txt')).toBe('1\n')
    await turn(b.id, 'm3'); put(b.wt, 'a.txt', '2\n')
    await turn(b.id, 'm4'); put(b.wt, 'a.txt', '3\n')
    expect(view(b.id)).toEqual({ points: [{ id: 'm3' }, { id: 'm4' }] })
    expect(await service.rewind.back(b.id, 'm4')).toEqual({ withdrew: false })
    expect(text(b.wt, 'a.txt')).toBe('2\n'); expect(rec(b.id)).toMatchObject({ status: 'written-back', package: { name: written } })
    expect((await runWriteback(service, b.id, 'Undo')).ok).toBe(true)
    expect(text(live, 'a.txt')).toBeUndefined(); expect(view(b.id)).toEqual({ points: [], back: { id: 'm4' } })
    expect([rec(b.id).rewindPoints, rec(b.id).rewound!.from]).toEqual([undefined, undefined])
    // 副本还等着换到撤销后的基线：这会儿什么都不给动
    await expect(service.rewind.undo(b.id)).rejects.toThrow('这会儿退不了'); await expect(service.rewind.back(b.id, 'm3')).rejects.toThrow('这会儿退不了')
    await turn(b.id, 'm5')
    await expect(service.rewind.undo(b.id)).rejects.toThrow('已经撤销不了'); await expect(service.rewind.back(b.id, 'm3')).rejects.toThrow('退不回去')
    // 撤销的改动留在分支里，退回过的也还是退回过的样子
    expect(text(b.wt, 'a.txt')).toBe('2\n')
  }, 180_000)
})

describe.runIf(process.platform === 'win32')('退到一半 DSH 被关掉', () => {
  type Rig = Awaited<ReturnType<typeof rig>>
  /** 在哪一步关掉。arm 返回“已经停在那一步了没有”。 */
  const kills: Array<[string, (x: Rig, wt: string) => () => boolean]> = [
    ['退之前的样子存好了、还没记下“正在换”', ({ host }) => {
      let hit = false
      const update = host.threads.update.bind(host.threads)
      host.threads.update = ((key: string, fn: (v: any) => any) => { if (fn(host.threads.get(key)).rewinding && !host.threads.get(key).rewinding) { hit = true; return hang() } return update(key, fn) }) as never
      return () => { if (hit) host.threads.update = update; return hit }
    }],
    ['记下了“正在换”、文件一个还没动', ({ service }) => {
      let hit = false
      const real = service.git.bind(service)
      service.git = ((...a: Parameters<typeof real>) => { if (a[2].includes('read-tree')) { hit = true; return hang() } return real(...a) }) as never
      return () => hit
    }],
    ['文件换到一半：有的换了、有的没换，git 的锁还留着', ({ service, work }, wt) => {
      let hit = false
      const real = service.git.bind(service)
      service.git = ((...a: Parameters<typeof real>) => {
        if (!a[2].includes('read-tree')) return real(...a)
        put(wt, 'kept.txt', '留着\n'); writeFileSync(join(work, '.git', 'worktrees', 'b1', 'index.lock'), '')
        hit = true
        return hang()
      }) as never
      return () => hit
    }],
    ['文件都换完了、索引还没放回去', ({ service }) => {
      let moved = false, hit = false
      const real = service.git.bind(service)
      service.git = ((...a: Parameters<typeof real>) => { if (moved && a[2].includes('reset')) { hit = true; return hang() } return real(...a).then((r) => { if (a[2].includes('read-tree')) moved = true; return r }) }) as never
      return () => hit
    }],
    ['文件都换完了、登记还没改', ({ service }) => {
      let moved = false, hit = false
      const real = service.git.bind(service), update = service.updateThread.bind(service)
      service.git = ((...a: Parameters<typeof real>) => real(...a).then((r) => { if (a[2].includes('read-tree')) moved = true; return r })) as never
      service.updateThread = ((...a: Parameters<typeof update>) => { if (moved) { hit = true; return hang() } return update(...a) }) as never
      return () => hit
    }],
  ]
  for (const [where, arm] of kills) it.concurrent(`${where}：重开以后副本整个是退之前的样子，登记对得上，照常开工、交付；再退一次也退得成`, async ({ expect }) => {
    const x = await rig(), { service, boot, branch, rec, turn, pack, offeredIds } = x, b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'kept.txt', '留着\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'kept.txt')); put(b.wt, 'late.txt', '后来加的\n')
    const latest = snap(b.wt), stopped = arm(x, b.wt)
    void service.rewind.back(b.id, 'm2').catch(() => undefined)
    await until(stopped)
    // 重新打开 DSH：先收拾，再照常开工
    const again = boot(); await again.reconcile()
    expect(await turn(b.id, 'm3', again)).toBe('')
    expect(snap(b.wt)).toEqual(latest)
    expect([rec(b.id).rewinding, rec(b.id).rewound]).toEqual([undefined, undefined]); expect(offeredIds(b.id, again)).toEqual(['m1', 'm2', 'm3'])
    expect(await pack(b.id, again)).toEqual({ 'old.txt': 'M', 'late.txt': 'A' })
    expect(git(b.wt, 'show', rec(b.id).package!.head + ':old.txt')).toBe('v3\n'); expect(git(b.wt, 'show', rec(b.id).package!.head + ':late.txt')).toBe('后来加的\n')
    expect(await again.rewind.back(b.id, 'm2')).toEqual({ withdrew: true })
    expect(snap(b.wt)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v2\n', 'both.txt': '一\n二\n三\n四\n五\n', 'gone.txt': '你以后会删\n', 'kept.txt': '留着\n' })
  }, 180_000)

  it.concurrent('连着退的第二次断在半路：重开以后是第一次退完的样子，登记还是第一次的；那一次照样能撤销，回到最开始', async ({ expect }) => {
    const x = await rig(), { service, boot, branch, rec, turn, view } = x, b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'kept.txt', '留着\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'kept.txt')); put(b.wt, 'late.txt', '后来加的\n')
    const latest = snap(b.wt)
    await service.rewind.back(b.id, 'm2')
    const first = snap(b.wt), stopped = kills[3][1](x, b.wt)
    void service.rewind.back(b.id, 'm1').catch(() => undefined)
    await until(stopped)
    expect(text(b.wt, 'old.txt')).toBe('v1\n') // 第二次的文件已经换完了，只差收尾
    const again = boot(); await again.reconcile()
    expect(await again.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(snap(b.wt)).toEqual(first); expect(rec(b.id).rewinding).toBeUndefined()
    expect(view(b.id, again)).toEqual({ points: [{ id: 'm1' }, { id: 'm2' }], back: { id: 'm2', undo: true } })
    await again.rewind.undo(b.id); expect(snap(b.wt)).toEqual(latest)
  }, 180_000)

  it.concurrent('文件换到一半没换成（有文件正被别的程序开着）：当场放回原样、说明白；放不回去就记着，这期间不许交付，开工时叫它先别改文件；能放了，再点一次先放回去再退', async ({ expect }) => {
    const { work, service, branch, rec, turn, offeredIds } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'kept.txt', '留着\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'kept.txt')); put(b.wt, 'late.txt', '后来加的\n')
    const latest = snap(b.wt), real = service.git.bind(service)
    /** 换文件那条命令只做了一点就出错；times 是坏几次。 */
    const breaks = (times: number) => { service.git = ((...a: Parameters<typeof real>) => { if (!a[2].includes('read-tree') || times-- <= 0) return real(...a); put(b.wt, 'kept.txt', '留着\n'); return Promise.reject(new Error('unable to unlink old.txt')) }) as never }
    breaks(1)
    await expect(service.rewind.back(b.id, 'm2')).rejects.toThrow('副本还是原来的样子')
    expect(snap(b.wt)).toEqual(latest); expect([rec(b.id).rewinding, rec(b.id).rewound]).toEqual([undefined, undefined])
    breaks(Infinity)
    await expect(service.rewind.back(b.id, 'm2')).rejects.toThrow('停在半路')
    expect(rec(b.id).rewinding).toBeDefined(); expect(rec(b.id).rewound).toBeUndefined(); expect(text(b.wt, 'kept.txt')).toBe('留着\n')
    await expect(new Delivery(service).deliver(b.id, summary, signal)).rejects.toThrow('放不回原样')
    expect(await service.refreshBaseline(rec(b.id), signal)).toContain('先不要改文件')
    // 这一轮开工时不记点：副本现在是半套
    await service.rewindNote(rec(b.id), [said('m3') as never]); await service.rewind.settled(b.id); expect(rec(b.id).rewindPoints!.map(p => p.ids[0])).toEqual(['m1', 'm2'])
    // 叫它别改它还是写了一个文件：放回原样之前先存一份，这个文件不会就此没了
    put(b.wt, 'model.txt', '半路上写的\n')
    service.git = real
    expect(offeredIds(b.id)).toEqual(['m1', 'm2'])
    await service.rewind.back(b.id, 'm2')
    expect(snap(b.wt)).toEqual({ '.gitignore': 'cache/\n', 'old.txt': 'v2\n', 'both.txt': '一\n二\n三\n四\n五\n', 'gone.txt': '你以后会删\n', 'kept.txt': '留着\n' }); expect(rec(b.id).rewinding).toBeUndefined()
    const halves = git(work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/saved/').split('\n').filter(Boolean)
    expect(git(work, 'show', halves.sort().at(-1) + ':model.txt')).toBe('半路上写的\n')
    // 撤销回到的是这一次退之前：它半路上写的那个新文件没人动过，还在
    await service.rewind.undo(b.id); expect(snap(b.wt)).toEqual({ ...latest, 'model.txt': '半路上写的\n' })
  }, 180_000)

  it.concurrent('副本里的文件真的被别的程序开着（真 git）：读都读不了的，一点不动就说；读得了、换不掉的，换到一半放回原样；关掉以后再点就成', async ({ expect }) => {
    const { service, branch, rec, turn } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    const start = snap(b.wt)
    put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'both.txt', '分支改过\n'); put(b.wt, 'extra.txt', '新加的\n'); unlinkSync(join(b.wt, 'gone.txt'))
    const latest = snap(b.wt)
    /** 另一个程序开着 both.txt；share 是它许别人做什么。 */
    const held = async (share: string, fn: () => Promise<void>) => {
      const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(b.wt, 'both.txt')}','Open','Read','${share}'); 'held'; Start-Sleep 90`])
      await new Promise(done => holder.stdout.once('data', done))
      try { await fn() } finally { holder.kill(); await new Promise(done => setTimeout(done, 400)) }
      expect(snap(b.wt)).toEqual(latest); expect([rec(b.id).rewinding, rec(b.id).rewound]).toEqual([undefined, undefined])
    }
    await held('None', async () => { await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('副本一点没动') })
    await held('Read', async () => { await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('副本还是原来的样子') })
    await service.rewind.back(b.id, 'm1'); expect(snap(b.wt)).toEqual(start)
    await service.rewind.undo(b.id); expect(snap(b.wt)).toEqual(latest)
  }, 180_000)

  it.concurrent('退回以后副本里的文件又被别人动过：不撤销，免得盖掉；退之前的样子不在了：撤销不了，说清楚', async ({ expect }) => {
    const { work, service, branch, rec, turn, view } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    await service.rewind.back(b.id, 'm1'); expect(view(b.id)!.back).toEqual({ id: 'm1', undo: true })
    put(b.wt, 'hand.txt', '你自己放进来的\n')
    await expect(service.rewind.undo(b.id)).rejects.toThrow('又变过'); expect(text(b.wt, 'hand.txt')).toBe('你自己放进来的\n'); expect(text(b.wt, 'old.txt')).toBe('v1\n')
    // 会被拒绝的撤销，界面上不再给；退之前的样子照样留着
    expect(view(b.id)!.back).toEqual({ id: 'm1' }); expect(rec(b.id).rewound!.from).toBeDefined()
    unlinkSync(join(b.wt, 'hand.txt'))
    // 工作仓库被清理过，退之前存的那一份没了
    git(work, 'update-ref', '-d', pointRef('b1', 'undo')); git(work, 'reflog', 'expire', '--expire=now', '--all'); git(work, 'gc', '--prune=now', '--quiet')
    await expect(service.rewind.undo(b.id)).rejects.toThrow('已经不在了')
    expect(rec(b.id).rewound!.from).toBeUndefined(); expect(view(b.id)!.back).toEqual({ id: 'm1' }); expect(text(b.wt, 'old.txt')).toBe('v1\n')
  }, 120_000)
})

describe.runIf(process.platform === 'win32')('磁盘', () => {
  it.concurrent('磁盘清理：30 天以前的点从登记里划掉；没有点指着的 ref 清掉；登记里没有了的分支，它的放满 30 天才清；正在存点的分支这一次不动', async ({ expect }) => {
    const { work, host, service, branch, rec, patch, turn, refs, offeredIds } = await rig(), a = await branch(), b = await branch()
    for (const x of [a, b]) { put(x.wt, 'old.txt', 'v2\n'); await turn(x.id, 'm1'); put(x.wt, 'old.txt', 'v3\n'); await turn(x.id, 'm2'); put(x.wt, 'old.txt', 'v4\n') }
    expect(refs()).toEqual([pointRef('b1', 0), pointRef('b1', 1), pointRef('b2', 0), pointRef('b2', 1)])
    // b1 的第一个点是 31 天以前的；b2 整个分支删了
    await patch(a.id, { rewindPoints: rec(a.id).rewindPoints!.map((p, i) => i ? p : { ...p, at: new Date(Date.now() - POINTS_KEEP_MS - DAY).toISOString() }) })
    await host.threads.delete(b.id)
    // 登记里最近一次动静比这些 ref 晚：登记是新的，说不用了就是真的不用了
    await patch(a.id, { updatedAt: new Date(Date.now() + 1000).toISOString() })
    await service.disk.sweep(); await service.disk.idle()
    expect(refs()).toEqual([pointRef('b1', 1), pointRef('b2', 0), pointRef('b2', 1)]); expect(offeredIds(a.id)).toEqual(['m2'])
    // 登记里没有的分支，可能只是登记退回过旧的：这里让时间过去，用 git 直接去掉，别的考法在 stale-registry.test.ts
    for (const slot of [0, 1]) git(work, 'update-ref', '-d', pointRef('b2', slot))
    await service.rewind.back(a.id, 'm2'); expect(text(a.wt, 'old.txt')).toBe('v3\n')
    // 撤销用的那一份：还能撤销就留着；正在存点的分支，它名下认不出的 ref 这一次也不动
    git(work, 'update-ref', pointRef('b1', 7), 'main')
    ;(service.rewind as any).saving.set(a.id, { done: Promise.resolve(), late: false })
    await service.disk.sweep(Date.now() + 2 * DAY); await service.disk.idle()
    expect(refs()).toEqual([pointRef('b1', 1), pointRef('b1', 7), pointRef('b1', 'undo')])
    ;(service.rewind as any).saving.delete(a.id)
    await service.disk.sweep(Date.now() + 4 * DAY); await service.disk.idle()
    expect(refs()).toEqual([pointRef('b1', 1), pointRef('b1', 'undo')])
    await service.rewind.undo(a.id); expect(text(a.wt, 'old.txt')).toBe('v4\n')
    await service.disk.sweep(Date.now() + 6 * DAY); await service.disk.idle()
    expect(refs()).toEqual([pointRef('b1', 1)])
  }, 180_000)
})

describe.runIf(process.platform === 'win32')('真出过的六处', () => {
  const names = (dir: string) => readdirSync(dir).filter(n => n !== '.git').sort()
  const savedRefs = (work: string) => git(work, 'for-each-ref', '--format=%(refname)', 'refs/tercet-dsh/saved/').split('\n').filter(Boolean).sort()

  it.concurrent('一、退完要核对：它建了文件又把它写进 .gitignore，退到那之前这个文件就不算被忽略了，会留在副本里混进下一个包。不退，副本放回原样，说出是哪个；删掉它就能退，也撤销得回来', async ({ expect }) => {
    const { work, service, branch, rec, turn, view, pack } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    const start = snap(b.wt)
    put(b.wt, '.env', 'KEY=1\n'); put(b.wt, 'node_modules/pkg/index.js', '装的依赖，只此一份\n'); put(b.wt, '.gitignore', 'cache/\n.env\nnode_modules/\n'); put(b.wt, 'x.txt', 'x\n')
    const before = snap(b.wt)
    const why = await service.rewind.back(b.id, 'm1').then(() => '', (e: Error) => e.message)
    expect(why).toContain('副本还是原来的样子'); expect(why).toContain('.env'); expect(why).toContain('node_modules/')
    // 多出来的只是列出来：没有把它们读进 git（装的依赖动辄几万个文件）
    expect(() => git(work, 'cat-file', '-e', git(b.wt, 'hash-object', 'node_modules/pkg/index.js').trim())).toThrow()
    expect(snap(b.wt)).toEqual(before); expect([rec(b.id).rewound, rec(b.id).rewinding]).toEqual([undefined, undefined])
    expect(view(b.id)).toEqual({ points: [{ id: 'm1' }] })
    expect(git(b.wt, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M .gitignore', '?? x.txt'])
    unlinkSync(join(b.wt, '.env')); rmSync(join(b.wt, 'node_modules'), { recursive: true })
    const rest = Object.fromEntries(Object.entries(before).filter(([path]) => path !== '.env' && !path.startsWith('node_modules/')))
    await service.rewind.back(b.id, 'm1'); expect(snap(b.wt)).toEqual(start); expect(view(b.id)!.back).toEqual({ id: 'm1', undo: true })
    await service.rewind.undo(b.id); expect(snap(b.wt)).toEqual(rest)
    expect(await pack(b.id)).toEqual({ '.gitignore': 'M', 'x.txt': 'A' })
  }, 180_000)

  it.concurrent('一、副本里有嵌套的 git 仓库：它里面的文件存不下来，所以这一轮不记点；要退也不退，不会说成退成了', async ({ expect }) => {
    const { service, branch, rec, turn, refs, offeredIds } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    const sub = join(b.wt, 'sub')
    mkdirSync(sub); git(sub, 'init', '-q'); put(sub, 'a.txt', '1\n'); git(sub, 'add', '-A'); git(sub, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'x')
    put(b.wt, 'old.txt', 'v2\n')
    await turn(b.id, 'm2')
    expect(offeredIds(b.id)).toEqual(['m1']); expect(refs()).toEqual([])
    const before = snap(b.wt)
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('嵌套的 git 仓库')
    expect(snap(b.wt)).toEqual(before); expect([rec(b.id).rewound, rec(b.id).rewinding]).toEqual([undefined, undefined]); expect(refs()).toEqual([])
  }, 120_000)

  it.concurrent('一、上一次退回还能撤销时副本又被别人动过：不再退，撤销用的那一份不会被别的样子顶掉', async ({ expect }) => {
    const { work, service, branch, rec, turn, view } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n')
    await service.rewind.back(b.id, 'm2')
    const kept = rec(b.id).rewound!.from!
    expect(git(work, 'rev-parse', pointRef('b1', 'undo')).trim()).toBe(kept)
    put(b.wt, 'hand.txt', '你自己放进来的\n')
    const now = snap(b.wt)
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow('又变过')
    expect(snap(b.wt)).toEqual(now); expect(git(work, 'rev-parse', pointRef('b1', 'undo')).trim()).toBe(kept); expect(rec(b.id).rewound).toMatchObject({ id: 'm2', from: kept })
    expect(view(b.id)!.back).toEqual({ id: 'm2' })
    // 它接着干了以后，这次的样子就是新的“退之前”，照常能退
    await turn(b.id, 'm3'); put(b.wt, 'old.txt', 'v4\n')
    await service.rewind.back(b.id, 'm3'); expect(snap(b.wt)).toEqual(now)
  }, 120_000)

  it.concurrent('二、那时算数、现在被忽略着的文件和文件夹：照着退会盖掉它们，撤销也回不来。不退，说出是哪些，一个字不动', async ({ expect }) => {
    const { service, branch, rec, turn } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    put(b.wt, '.env', '旧的\n'); put(b.wt, 'cfg', '那时是个文件\n')
    await turn(b.id, 'm2')
    put(b.wt, '.gitignore', 'cache/\n.env\ncfg/\n'); put(b.wt, '.env', '新的密钥\n'); unlinkSync(join(b.wt, 'cfg')); put(b.wt, 'cfg/secret.env', '机密\n')
    const before = snap(b.wt)
    const why = await service.rewind.back(b.id, 'm2').then(() => '', (e: Error) => e.message)
    expect(why).toContain('副本一点没动'); expect(why).toContain('.env'); expect(why).toContain('cfg')
    expect(snap(b.wt)).toEqual(before); expect([rec(b.id).rewound, rec(b.id).rewinding]).toEqual([undefined, undefined])
    // 退到更早（那时还没有这两样）：它们会变成不被忽略的、留在副本里，同样不退
    await expect(service.rewind.back(b.id, 'm1')).rejects.toThrow(/副本还是原来的样子[\s\S]*\.env/)
    expect(snap(b.wt)).toEqual(before); expect([rec(b.id).rewound, rec(b.id).rewinding]).toEqual([undefined, undefined])
  }, 120_000)

  it.concurrent('二、换到一半断了，那时 .gitignore 已经换成了那边的，把这边一个还没来得及删的文件盖成了“被忽略的”：它本来就是该在的那个文件，照样放得回原样，不会从此卡死', async ({ expect }) => {
    const { service, boot, branch, rec, turn } = await rig(), b = await branch()
    put(b.wt, '.gitignore', 'cache/\n*.log\n')
    await turn(b.id, 'm1') // 那时：日志是被忽略的
    put(b.wt, '.gitignore', 'cache/\n'); put(b.wt, 'out.log', '这一行要留着\n') // 现在：不忽略了，out.log 是算数的文件
    const latest = snap(b.wt), real = service.git.bind(service)
    let hit = false
    service.git = ((...a: Parameters<typeof real>) => { if (!a[2].includes('read-tree') || !a[2].includes('-u')) return real(...a); put(b.wt, '.gitignore', 'cache/\n*.log\n'); hit = true; return hang() }) as never
    void service.rewind.back(b.id, 'm1').catch(() => undefined)
    await until(() => hit)
    const again = boot(); await again.reconcile()
    expect(await again.refreshBaseline(rec(b.id), signal)).toBe('')
    expect(snap(b.wt)).toEqual(latest); expect(rec(b.id).rewinding).toBeUndefined()
    expect(await again.rewind.back(b.id, 'm1')).toEqual({ withdrew: false }); expect(text(b.wt, 'out.log')).toBeUndefined()
  }, 180_000)

  it.concurrent('三、等着写回的那一版收回以后，审查它的那一次作废：查出要改的不交给它、不把它叫起来，也不去叫中控；重新交付以后请的审查照常。用户让停的分支，审查也不把它叫起来', async ({ expect }) => {
    const { host, service, sent, woke, branch, rec, patch, turn, pack } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'a.txt', '1\n'); await pack(b.id)
    const reviewer = async (id: string, of: string) => {
      const now = new Date().toISOString()
      await host.threads.put(id, { ...rec(of), id, name: id, title: '审查', sessionId: 's-' + id, kind: 'research', reviewOf: of, status: 'working', package: undefined, worktreePath: undefined, rewindPoints: undefined, rewound: undefined, createdAt: now, updatedAt: now })
      await service.updateThread(of, { reviewedBy: id })
    }
    const found = { verdict: 'fix' as const, findings: [{ title: '空列表会白屏', where: 'a.txt', when: '列表是空的', effect: '一片白', kind: 'fix' as const }, { title: '要不要留旧接口', where: 'a.txt', when: '升级时', effect: '旧客户端连不上', kind: 'ask' as const }] }
    const quiet = () => new Promise(done => setTimeout(done, 60))
    await reviewer('r1', b.id)
    expect(await service.rewind.back(b.id, 'm1')).toEqual({ withdrew: true })
    expect([rec(b.id).reviewedBy, rec(b.id).reviewFixRounds]).toEqual([undefined, undefined])
    sent.length = 0; woke.length = 0
    expect(await service.submitReport(rec('r1'), '看完了', found)).toMatchObject({ handed: 'void' }); await quiet()
    expect(sent).toEqual([]); expect(woke).toEqual([])
    expect(rec(b.id)).toMatchObject({ status: 'working', stopped: 'user' }); expect(rec('r1')).toMatchObject({ status: 'reported', reviewResult: { handed: 'void' } })
    expect(service.coordinatorBoard('coordinator-session')).toContain('审查作废')
    // 重新交付以后另请的审查：照常交给它
    await turn(b.id, 'm2'); put(b.wt, 'a.txt', '2\n'); await pack(b.id); await quiet(); await reviewer('r2', b.id)
    expect(await service.submitReport(rec('r2'), '看完了', found)).toMatchObject({ handed: 'sent' }); await quiet()
    expect(sent.map(m => m.to)).toEqual(['s-b1']); expect(woke).toHaveLength(1)
    // 用户让停的分支：不替他把它叫起来，改由中控告诉他
    const c = await branch(); await patch(c.id, { stopped: 'user' }); await reviewer('r3', c.id)
    sent.length = 0
    expect(await service.submitReport(rec('r3'), '看完了', { verdict: 'fix', findings: [found.findings[0]] })).toMatchObject({ handed: 'cannot' }); await quiet()
    expect(sent).toEqual([]); expect(rec(c.id).reviewFixRounds).toBeUndefined()
  }, 180_000)

  it.concurrent('四、上次退回没做完、又放不回原样时它照样改了文件：交付时不悄悄丢掉，不出包，告诉它改的东西存在哪；等到开工时才放回去的，也一样告诉它', async ({ expect }) => {
    const { work, service, branch, rec, turn, pack } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n'); put(b.wt, 'kept.txt', '留着\n')
    await turn(b.id, 'm2'); put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'kept.txt')); put(b.wt, 'late.txt', '后来加的\n')
    const latest = snap(b.wt), real = service.git.bind(service)
    /** 退到一半卡住：换文件那条命令一直不成，放也放不回去。然后它不听劝，改了一个旧文件、加了一个新文件。 */
    const stuck = async () => {
      service.git = ((...a: Parameters<typeof real>) => a[2].includes('read-tree') && a[2].includes('-u') ? Promise.reject(new Error('unable to unlink old.txt')) : real(...a)) as never
      await expect(service.rewind.back(b.id, 'm2')).rejects.toThrow('停在半路')
      expect(rec(b.id).rewinding).toBeDefined()
      put(b.wt, 'old.txt', 'v9\n'); put(b.wt, 'model.txt', '半路上写的\n')
      service.git = real
    }
    await stuck()
    const said = await new Delivery(service).deliver(b.id, summary, signal).then(() => '', (e: Error) => e.message)
    expect(said).toContain('上次把文件退回去没做完'); expect(said).toContain('git show'); expect(said).toContain('补好以后再调用一次')
    expect([rec(b.id).status, rec(b.id).package, rec(b.id).rewinding]).toEqual(['working', undefined, undefined])
    // 副本放回了退之前的样子；它改的旧文件存着，新加的文件没人动
    expect(snap(b.wt)).toEqual({ ...latest, 'model.txt': '半路上写的\n' })
    const half = savedRefs(work).at(-1)!
    expect(git(work, 'show', half + ':old.txt')).toBe('v9\n'); expect(said).toContain(git(work, 'rev-parse', half).trim().slice(0, 12))
    // 照着补回去，再交就成
    put(b.wt, 'old.txt', 'v9\n')
    expect(await pack(b.id)).toEqual({ 'old.txt': 'M', 'late.txt': 'A', 'model.txt': 'A' })
    // 另一回：等到下一轮开工才放得回去，开工时告诉它
    put(b.wt, 'old.txt', 'v3\n'); unlinkSync(join(b.wt, 'model.txt'))
    await stuck()
    const note = await service.refreshBaseline(rec(b.id), signal)
    expect(note).toMatch(/^（插件提示，不是用户说的）上次把文件退回去没做完/); expect(note).toContain('git show'); expect(rec(b.id).rewinding).toBeUndefined()
    expect(text(b.wt, 'old.txt')).toBe('v3\n')
    // 只是断在半路、没人再动过的：放回去就完了，不用说什么（见“退到一半 DSH 被关掉”那几项）
  }, 240_000)

  it.concurrent('五、只改了大小写的文件名也退得回去，撤销又改回来；改名以后开的一轮，点里记的是改过的名字', async ({ expect }) => {
    const { service, branch, turn, pack } = await rig(), b = await branch()
    await turn(b.id, 'm1')
    renameSync(join(b.wt, 'old.txt'), join(b.wt, 'tmp.txt')); renameSync(join(b.wt, 'tmp.txt'), join(b.wt, 'OLD.txt'))
    expect(names(b.wt)).toContain('OLD.txt')
    await service.rewind.back(b.id, 'm1')
    expect(names(b.wt)).toContain('old.txt'); expect(names(b.wt)).not.toContain('OLD.txt')
    await expect(new Delivery(service).deliver(b.id, summary, signal)).rejects.toThrow('没有可交付的东西')
    await service.rewind.undo(b.id)
    expect(names(b.wt)).toContain('OLD.txt'); expect(names(b.wt)).not.toContain('old.txt')
    await turn(b.id, 'm2'); put(b.wt, 'x.txt', 'x\n')
    await service.rewind.back(b.id, 'm2')
    expect(names(b.wt)).toContain('OLD.txt'); expect(text(b.wt, 'x.txt')).toBeUndefined()
    expect(await pack(b.id)).toEqual({ 'old.txt': 'D', 'OLD.txt': 'A' })
  }, 180_000)

  it.concurrent('六、存样子的时候 git 卡死、叫它停也停不下来：只等一次，同时等着的一起放行；之后谁来都不再等，“停下”的信号到了这一次的每一条命令，不算“正在存”，不挡着退回', async ({ expect }) => {
    const { service, branch, rec, turn, offeredIds } = await rig(), b = await branch()
    await turn(b.id, 'm1'); put(b.wt, 'old.txt', 'v2\n')
    const real = service.git.bind(service), seen: Array<AbortSignal | undefined> = []
    // git status 一直不回来，叫它停也不停。记下这一次存样子的每一条命令带的“停下”信号
    service.git = ((...a: Parameters<typeof real>) => { seen.push(a[3]?.signal); return a[2].includes('status') ? hang() : real(...a) }) as never
    service.rewind.gateMs = 2000
    await service.rewindNote(rec(b.id), [said('m2') as never])
    // 两处先后来等：第一处等满了不等了，第二处跟着一起放行，不用自己再等满
    const first = Date.now(), one = service.rewind.settled(b.id)
    await new Promise(done => setTimeout(done, 1000))
    const second = Date.now(); await Promise.all([one, service.rewind.settled(b.id)])
    expect(Date.now() - first).toBeGreaterThanOrEqual(1900); expect(Date.now() - second).toBeLessThan(1800) // 第二处是 1 秒以后才来的：跟着第一处一起放行（再等 1 秒左右），没有自己再等满 2 秒
    const again = Date.now(); await service.rewind.settled(b.id); await service.rewind.settled(b.id); expect(Date.now() - again).toBeLessThan(1000) // 已经晚过一次：后来的当场放行，不再等 2 秒
    expect(service.rewind.isSaving(b.id)).toBe(false)
    // 看一眼副本的那五条命令（四条一起问的，加上分大小写再看的一条）都带着信号，都被叫停了
    expect(seen).toHaveLength(5); expect(seen.every(signal => signal?.aborted === true)).toBe(true)
    service.git = real
    expect(offeredIds(b.id)).toEqual(['m1'])
    await service.rewind.back(b.id, 'm1'); expect(text(b.wt, 'old.txt')).toBe('v1\n')
  }, 120_000)
})

describe('规矩（不跑 git）', () => {
  const base: ThreadRecord = { id: 't', projectId: 'p', sessionId: 's', name: 'branch-1', title: 't', goal: 'g', writeScopes: [], worktreePath: 'w', branch: 'thread/branch-1', basedOn: 'm0', provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: 'x', updatedAt: 'x' }
  const pkg = (name: string, more: Record<string, unknown> = {}) => ({ name, zipPath: 'z', base: 'a', head: 'b', paths: [], ...more })
  const project = { id: 'p', name: 'n' } as ThreadProject
  const point = (id: string, more: Partial<RewindPoint> = {}): RewindPoint => ({ ids: [id], commit: 'c-' + id, base: 'm0', at: new Date().toISOString(), ...more })

  it('以前的点什么时候作废：副本开始合新基线、合好了、写回或撤销留下了要换的基线、刚写回、刚撤销写回；交付、提问、收起、重新启用都不算', () => {
    const t = { ...base }, held = { ...base, status: 'packaged' as const, package: pkg('k1') }, landed = { ...base, status: 'written-back' as const, package: pkg('k1', { landed: 'l1' }) }
    const ends: Array<[string, ThreadRecord, ThreadRecord]> = [
      ['开始把新基线合进副本', t, { ...t, moving: 'h0' }],
      ['换到了新基线', t, { ...t, basedOn: 'm1' }],
      ['写回后等着换基线', held, { ...held, toMerge: [{ commit: 'l1', main: 'm1' }] }],
      ['刚写回（新基线还没记上）', held, { ...held, status: 'written-back' }],
      ['刚写回', held, landed],
      ['写回了新的一版', landed, { ...base, status: 'written-back', package: pkg('k2', { landed: 'l2' }) }],
      ['撤销写回：记下了', { ...landed, status: 'packaged' }, { ...landed, status: 'packaged', package: pkg('k1', { landed: 'l1', undone: true }) }],
      ['撤销写回：基线记号去掉了', { ...landed, status: 'packaged' }, { ...held }],
      ['副本重建了', t, { ...t, worktreePath: 'w2' }],
    ]
    for (const [why, before, next] of ends) check(pointsEnd(before, next), why).toBe(true)
    const stays: Array<[string, ThreadRecord, ThreadRecord]> = [
      ['交付了', t, held],
      ['又交了一版', held, { ...held, package: pkg('k2') }],
      ['换基线换完了（记号去掉）', { ...t, moving: 'h0' }, t],
      ['写回后接着问用户', landed, { ...landed, status: 'waiting-user', askedFrom: 'written-back' }],
      ['写回后答完问题', { ...landed, status: 'waiting-user', askedFrom: 'written-back' }, landed],
      ['写回后收起来', landed, { ...landed, status: 'resolved', resolvedFrom: 'written-back' }],
      ['写回后又交了一版（上一版早就写回了）', landed, { ...base, status: 'packaged', package: pkg('k2') }],
      ['撤销写回：先改了状态', landed, { ...landed, status: 'packaged' }],
      ['换好了等着的基线', { ...landed, toMerge: [{ commit: 'l1', main: 'm1' }] }, { ...landed, toMerge: [] }],
      ['停下、出错', t, { ...t, status: 'failed', failure: 'x' }],
    ]
    for (const [why, before, next] of stays) check(pointsEnd(before, next), why).toBe(false)
  })

  it('要写的位置上有没有被忽略的文件挡着：就是它、它是装着要写的文件的文件夹、它在要写成文件的位置下面，都算；大小写不同也算', () => {
    check(inTheWay(['.env', 'cfg/', 'node_modules/', 'logs/a.log', 'Other/x'], ['.ENV', 'cfg', 'src/a.ts', 'node_modules/pkg/index.js', 'logs'])).toEqual(['.env', 'cfg/', 'node_modules/', 'logs/a.log'])
    check(inTheWay(['build/', 'tmp.txt', 'src/gen/'], ['src/a.ts', 'buildx/a', 'tmp.txt2'])).toEqual([])
  })

  it('界面拿到的：只有现在真能退的点；会收回等着写回的那一版的标出来；最近那次退回还能不能撤销', () => {
    const t: ThreadRecord = { ...base, status: 'packaged', package: pkg('k2'), rewindPoints: [point('a'), point('b', { pkg: 'k1' }), point('c', { pkg: 'k2' }), point('old', { base: 'm-1' })], rewound: { id: 'b', at: 'x', to: 'c-b', from: 'u' } }
    check(rewindView(t, project, false)).toEqual({ points: [{ id: 'a', withdraws: true }, { id: 'b', withdraws: true }, { id: 'c' }], back: { id: 'b', undo: true } })
    // 这会儿不能退：点一个不给，那行字留着，撤销也不给
    check(rewindView(t, project, true)).toEqual({ points: [], back: { id: 'b' } })
    check(rewindView({ ...t, rewound: { ...t.rewound!, told: true, from: undefined } }, project, false)!.back).toEqual({ id: 'b' })
    check(rewindView({ ...t, rewindPoints: undefined, rewound: undefined }, project, false)).toBeUndefined()
    // 手上这一版已经写回了：在它之前的点不给
    const w: ThreadRecord = { ...t, status: 'written-back', package: pkg('k2', { landed: 'l' }), rewound: undefined }
    check(rewindView(w, project, false)).toEqual({ points: [{ id: 'c' }] })
    check(refusal(t, undefined, false)).not.toBe(''); check(refusal({ ...t, rewinding: { from: 'u', to: 's' } }, project, false)).toBe('')
  })

  it('30 天以前的点划掉；还能撤销的那次退回，它退到的那个点先留着', () => {
    const now = Date.now(), old = new Date(now - POINTS_KEEP_MS - DAY).toISOString(), fresh = new Date(now).toISOString()
    const t: ThreadRecord = { ...base, rewindPoints: [point('a', { at: old, slot: 3 }), point('b', { at: old }), point('c', { at: fresh, slot: 4 })], rewound: { id: 'a', at: fresh, to: 'c-a', from: 'u' } }
    check(expirePoints(t, now).rewindPoints!.map(p => p.ids[0])).toEqual(['a', 'c'])
    check(pinnedRefs(t)).toEqual([pointRef('branch-1', 3), pointRef('branch-1', 4), pointRef('branch-1', 'undo')])
    const told = { ...t, rewound: { ...t.rewound!, from: undefined, told: true as const } }
    check(expirePoints(told, now).rewindPoints!.map(p => p.ids[0])).toEqual(['c']); check(pinnedRefs(told)).toEqual([pointRef('branch-1', 3), pointRef('branch-1', 4)])
    // 退了以后一个月没再理它：撤销也过期
    const stale = expirePoints({ ...t, rewound: { ...t.rewound!, at: old } }, now)
    check(stale.rewound).toEqual({ id: 'a', at: old, to: 'c-a', from: undefined }); check(stale.rewindPoints!.map(p => p.ids[0])).toEqual(['c'])
    // 退到一半还没放回去的：放回去要用的样子一个都不动，撤销用的那一份也留着
    const half = { ...t, rewound: { ...t.rewound!, at: old }, rewinding: { from: 'u', to: 'c-a' } }
    check(expirePoints(half, now)).toBe(half); check(pinnedRefs({ ...half, rewound: undefined })).toContain(pointRef('branch-1', 'undo'))
    check(expirePoints({ ...t, rewindPoints: [point('c', { at: fresh })], rewound: undefined }, now)).toEqual({ ...t, rewindPoints: [point('c', { at: fresh })], rewound: undefined })
  })
})

describe('告诉分支', () => {
  /** 一个闲着的分支，用户刚把它的文件退回过；对话记录照 DSH 的样子造。 */
  async function setup(rewound: Record<string, unknown>) {
    const root = mkdtempSync(join(top, 'n-')), h = fakeHost(root), events: any[] = [{ type: 'turn/start', data: { turn: 1 } }]
    const agents: Record<string, any> = {
      coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } },
      sb: { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => events }, inbox: { nextStep: [], nextTurn: [] } },
    }
    const s = new ThreadsService({ ...h.ctx, agents: { get: (id: string) => agents[id] } } as never, { ...config, isolation: false }, h.projects, h.threads)
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: new Date().toISOString(), createdAt: 'x', usedTokens: 0, budgetTokens: 1000, rewound })
    const { preStep } = hooksFor(s.ctx, s)
    /** 新的一轮第一步：返回这一步交给模型的全部消息，并照 DSH 那样记进对话。 */
    const step = async (message: any) => {
      const got = await preStep({ agent: agents.sb, signal, turn: 2, step: 1, messages: [message] } as never, async () => ({ kind: 'enter', messages: [message] })) as { kind: string; messages: any[] }
      for (const m of got.messages) events.push({ type: 'user/message', data: m })
      return got.messages
    }
    return { h, s, agents, events, step, t: () => h.threads.get('t') }
  }

  it('副本退到一半还没放回去的：它停下时不催它接着做（工具都不放行，催也没用）；放回去以后照常催', async () => {
    const { h, s, agents, t } = await setup({ id: 'u1', at: 'x', to: 'c1', told: true })
    const steered: unknown[] = []
    agents.sb.steer = (m: unknown) => { steered.push(m) }
    await h.threads.put('t', { ...t(), rewinding: { from: 'a', to: 'b' } })
    await s.onTurnStopping(agents.sb, signal); check(steered).toEqual([])
    await h.threads.put('t', { ...t(), rewinding: undefined })
    await s.onTurnStopping(agents.sb, signal); check(steered).toHaveLength(1)
  })

  it('退回以后它下一轮开工：插件告诉它一次，带着那条消息开头的几个字；这句话标着是插件说的，摘里面的字当命令、当授权都不认', async () => {
    const { s, agents, step, t } = await setup({ id: 'u1', at: 'x', to: 'c1', from: 'c0', said: '把标题改成蓝色，其余不动' })
    const got = await step(said('u2', '接着做吧'))
    check(got).toHaveLength(2)
    const note = got[1]
    check(isPluginNote(note)).toBe(true); check(note.source.rpcId).toBeUndefined(); check(note.source.summary).toBe('文件退回过')
    check(note.content[0].text).toBe(backText(t().rewound)); check(note.content[0].text).toMatch(/^（插件提示，不是用户说的）用户把你副本里的文件退回到了他那条消息「把标题改成蓝色，其余不动」之前的样子/)
    check(t().rewound).toMatchObject({ told: true }); check(t().rewound.from).toBeUndefined()
    // 只说一次
    check(await step(said('u3', '再看看'))).toHaveLength(1)
    // 这句话里的字（连同里面引的用户旧话）不是用户在这里亲手打的命令
    for (const quote of ['把标题改成蓝色，其余不动', '从那以后你对文件做的改动都不在了', '先重新读要用到的文件']) {
      check(userOrder(agents.sb, quote).ok, quote).toBe(false)
      check(verifyUserQuote(agents.sb, quote, { purpose: 'any' }).ok, quote).toBe(false)
      check(s.verifyForThread(agents.sb, t(), quote, { purpose: 'change' }).ok, quote).toBe(false)
    }
    check(userOrder(agents.sb, '接着做吧').ok).toBe(true)
    check(s.humanWords(agents.sb.session.snapshotEvents())).toEqual(['接着做吧', '再看看'])
  })

  it('收回过等着写回的那一版：告诉它要重新交付；退了又撤销的，只说包收回了；别的消息开的头也照样告诉', async () => {
    const withdrawn = await setup({ id: 'u1', at: 'x', to: 'c1', from: 'c0', withdrew: true })
    const task = { id: 'a1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '【中控安排】接着做' }] }
    const first = (await withdrawn.step(task))[1].content[0].text
    check(first).toContain('他早先一条消息之前的样子'); check(first).toContain('那一版也已经收回'); check(first).toContain('重新调用 thread_done 交付')
    const undone = await setup({ id: 'u1', at: 'x', to: 'c1', withdrew: true, undone: true })
    const second = (await undone.step(said('u2')))[1].content[0].text
    check(second).toContain('又撤销了：文件还是你上次留下的样子'); check(second).toContain('重新调用 thread_done 交付'); check(second).not.toContain('都不在了')
  })

  it('界面的接口只给正开着的这个分支带上能退的点', async () => {
    const { h, s } = await setup({ id: 'u1', at: 'x', to: 'c1', from: 'c0' })
    await h.threads.put('o', { ...h.threads.get('t'), id: 'o', sessionId: 'so', name: 'branch-2' })
    const mine = stateFor(s, 'sb').threads, both = stateFor(s, 'coord').threads
    check(mine.find(x => x.id === 't')!.rewind).toEqual({ points: [], back: { id: 'u1' } }); check(mine.find(x => x.id === 'o')!.rewind).toBeUndefined()
    check(both.map(x => x.rewind)).toEqual([undefined, undefined])
  })

  it('接在 DSH 上：界面的接口登记上了，说得清为什么不行；这一轮开工前的样子还没存完，分支的工具先等着，存完才放行', async () => {
    const root = mkdtempSync(join(top, 'w-')), h = fakeHost(root), meta = new MemoryTable<any>(), listeners = new Map<string, (...a: any[]) => unknown>(), routes = new Map<string, (request: Request) => Promise<Response>>(), disposers: Array<() => unknown> = []
    let service: ThreadsService | undefined
    const sb = { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => [] } }
    const ctx: any = {
      ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { listeners.set(name, fn); return () => undefined }, effect: (fn: () => () => unknown) => { disposers.push(fn()) },
      provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
      agents: { get: (id: string) => id === 'sb' ? sb : undefined },
      storageDomain: { open: async (spec: { name: string }) => ({ table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? h.projects : h.threads, close: async () => undefined }) },
    }
    ctx.inject = (_deps: string[], fn: (sub: any) => void) => fn({ effect: ctx.effect, connection: { fetch: { register: (spec: { path: string; fetch: (request: Request) => Promise<Response> }) => { routes.set(spec.path, spec.fetch); return () => undefined } } } })
    await apply(ctx, {})
    try {
      await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
      await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, budgetTokens: 1000 })
      const post = async (body: unknown) => { const r = await routes.get('/api/tercet-dsh/rewind')!(new Request('http://dsh/api/tercet-dsh/rewind', { method: 'POST', body: JSON.stringify(body) })); return { status: r.status, ...await r.json() as { ok: boolean; error?: string } } }
      check(await post({ threadId: 'nope', messageId: 'm' })).toEqual({ status: 400, ok: false, error: '找不到这个分支' })
      check(await post({ threadId: 't', undo: true })).toMatchObject({ status: 400, ok: false, error: check.stringContaining('等它停下') })
      sb.status = 'idle'
      check(await post({ threadId: 't', messageId: 'm' })).toMatchObject({ status: 400, ok: false, error: check.stringContaining('这会儿退不了') })
      // 工具放行之前先等正在存的点；写文档的、只看的碰不到副本，不等（写文档时大纲早就出来了，却要干等好几秒）
      let release = () => undefined as void, passed = false
      ;(service!.rewind as any).saving.set('t', { done: new Promise<void>((done) => { release = done }), late: false, stop: new AbortController(), dropped: new Promise<void>(() => undefined), release: () => undefined })
      const call = (name: string, args: object, next = async () => ({ kind: 'allow' })) => listeners.get('tools/pre-execute')!({ name, arguments: args, agent: sb }, next)
      for (const name of [...HANDS_OFF].filter(n => /^thread_/.test(n))) check(await call(name, {}), name).toEqual({ kind: 'allow' })
      check(await call('read', { file_path: 'a.txt' })).toEqual({ kind: 'allow' })
      const going = ['thread_done', 'todo_write', 'mcp__别的插件__run'].map(name => call(name, {}, async () => { passed = true; return { kind: 'allow' } }))
      await new Promise(done => setTimeout(done, 60)); check(passed).toBe(false)
      release(); check(await Promise.all(going)).toEqual(going.map(() => ({ kind: 'allow' }))); check(passed).toBe(true)
      // 名单里没有会写副本、跑命令、交付的
      for (const name of ['write', 'edit', 'pwsh', 'bash', 'cua_run_code', 'subagent', 'thread_done', 'thread_report', 'thread_complete', 'thread_merge_main', 'job_kill']) check(HANDS_OFF.has(name), name).toBe(false)
      // 上次退回没做完、还没放回原样（四）：它的工具一律不放行，副本这时是半套
      await h.threads.put('t', { ...h.threads.get('t'), rewinding: { from: 'a', to: 'b' } })
      check(await listeners.get('tools/pre-execute')!({ name: 'write', arguments: { file_path: 'a.txt' }, agent: sb }, async () => ({ kind: 'allow' }))).toMatchObject({ kind: 'deny', reason: check.stringContaining('放回原样') })
      await h.threads.put('t', { ...h.threads.get('t'), rewinding: undefined })
      // 不是分支的对话不等
      check(await listeners.get('tools/pre-execute')!({ name: 'read', arguments: {}, agent: { id: 'chat', session: { id: 'chat', header: {} } } }, async () => ({ kind: 'allow' }))).toEqual({ kind: 'allow' })
    } finally { for (const stop of disposers) await stop?.() }
  })
})
