/** 不在对话记录里的那几次问模型（先回一句、起标题、没压成的压缩）：当场记，只记一次，重新数记录、重启都不变。请求和记录的样子照真的 DSH 0.3 写（2026-12-26 在测试用的 DSH 里抄下来的）。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log } from './log.js'
import { deleteSession } from './routes.js'
import { BUDGET_EXHAUSTED, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { branchParts, countKid, countLostKids, projectUsage } from './usage.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-aside-')) })
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

type Logged = { type: string; time: number; data: any }
const settle = () => new Promise(r => setTimeout(r, 5))
/** 一次用了 fresh + hit + out */
const usage = (fresh: number, hit = 0, out = 0) => ({ inputTokens: fresh, outputTokens: out, totalTokens: fresh + hit + out, ...hit ? { cacheReadTokens: hit } : {} })
const ok = (u: object): Logged => ({ type: 'assistant/message', time: Date.now(), data: { usage: u } })
const chunks = (u?: object, kind = 'stop') => [{ type: 'text-delta', text: '好' }, ...u ? [{ type: 'usage', usage: u }] : [], { type: 'finish', reason: { kind } }]

/** 一个项目：中控 coord、分支 a（对话 sa）、它的帮手 k。ask 是 DSH 问一次模型：先过插件听着的 llm/stream，再到服务商。 */
async function setup(more: Partial<ThreadRecord> = {}) {
  const h = fakeHost(root), logs: Record<string, Logged[]> = { coord: [], sa: [], k: [] }, live = new Set(['coord', 'sa', 'k']), parents: Record<string, string> = { sa: 'coord', k: 'sa' }
  let heard: Array<[string, (...a: any[]) => any]> = []
  const agent = (id: string) => live.has(id) ? { id, ctx: {}, status: 'running', session: { id, header: parents[id] ? { origin: 'subagent', parentSession: parents[id] } : {}, snapshotEvents: () => logs[id], deriveMessages: () => [] } } : undefined
  const llm = { next: [] as any[], async *stream() { yield* llm.next } }
  const services: Record<string, unknown> = { llm, sessionController: {
    projections: async ({ sessionId }: { sessionId: string }) => { const all = (logs[sessionId] ?? []).map(e => e.data.usage ?? {}), of = (k: string) => all.reduce((n, u) => n + (u[k] ?? 0), 0); return { values: { tokenUsage: { uncachedInputTokens: of('inputTokens'), outputTokens: of('outputTokens'), cacheReadTokens: of('cacheReadTokens') }, subagentCatalog: sessionId === 'sa' ? [{ id: 'k' }] : [] } } },
    events: async ({ address: a }: any) => ({ records: (logs[a.childSessionId ?? a.sessionId] ?? []).map(event => ({ event })) }),
  } }
  const ctx = { ...h.ctx, emit: () => undefined, on: (name: string, fn: () => any) => { heard.push([name, fn]); return () => undefined }, agents: { get: agent, list: () => [...live].map(agent) }, sessions: { get: (id: string) => agent(id)?.session }, get: (n: string) => services[n] }
  let s!: ThreadsService
  const open = () => { heard = []; s = new ThreadsService(ctx as never, config, h.projects, h.threads); s.aside.attach(); (s as any).quickModel = async () => ({ provider: 'p', model: 'm', reasoningEffort: '' }) }
  open()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('a', { id: 'a', projectId: 'p', name: 'branch-a', title: '任务', sessionId: 'sa', status: 'working', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: 0, createdAt: 'x', updatedAt: 'x', ...more })
  const event = (id: string, type: string, data: object = {}) => { const e = { type, time: Date.now(), data }; logs[id]!.push(e); for (const [n, fn] of heard) if (n === 'session/event') fn({ id }, e) }
  const stream = (request: object, given: object[]) => heard.filter(([n]) => n === 'llm/stream').reduceRight<() => AsyncIterable<any>>((next, [, fn]) => () => fn(request, next), () => (async function* () { yield* given })())()
  const ask = async (sessionId: string | undefined, purpose: string | undefined, given: object[]) => { const got: unknown[] = []; for await (const c of stream({ sessionId, purpose, messages: [] }, given)) got.push(c); await settle(); return got }
  /** 压缩一次：里面依次问几回；kept 是最后写进记录的那一回，没有就是没压成 */
  const squeeze = async (id: string, asks: object[], kept?: object, compactionId = String(Math.random())) => {
    event(id, 'compaction/start', { compactionId }); for (const u of asks) await ask(id, 'compaction', chunks(u))
    if (kept) event(id, 'compaction/summary', { compactionId, llmStreamCall: true, usage: { ...kept } })
    event(id, 'compaction/end', { compactionId, ...kept ? {} : { error: '没压成' } }); await settle()
  }
  /** 页面上每一处加起来都是同一个数 */
  const page = async () => { const v = await projectUsage(s, 'p'), total = v.branches.reduce((n, b) => n + b.used, 0) + (v.coordinator ?? 0) + v.gone.branches + v.gone.coordinator; expect(v.split.hit + v.split.fresh + v.split.unknown).toBe(total); expect(v.days.today).toBe(total); return { ...v, total } }
  return { h, logs, live, llm, ask, stream, squeeze, page, get s() { return s }, agent, t: () => h.threads.get('a') as ThreadRecord, p: () => h.projects.get('p'), step: () => s.beforeStep(agent('sa') as never, new AbortController().signal, []), count: () => s.countUsage(agent('sa') as never), restart: () => open() }
}

describe('起标题', () => {
  it('记到那个对话头上：中控的、分支的都算；干活的每一步、没说是哪个对话的、不是项目里的都不算；原样转交', async () => {
    const x = await setup(), title = chunks(usage(200, 100, 7))
    expect(await x.ask('coord', 'session-title', title)).toEqual(title); expect((await x.page()).coordinator).toBe(307)
    await x.ask('sa', 'session-title', chunks(usage(20, 0, 1))); expect(x.t()).toMatchObject({ usedTokens: 21, updatedAt: 'x' })
    for (const [id, purpose] of [['sa', undefined], ['coord', undefined], [undefined, 'session-title'], ['别的', 'session-title']] as const) await x.ask(id, purpose, chunks(usage(500)))
    await x.ask('coord', 'session-title', chunks()); await x.ask('coord', 'session-title', chunks(usage(0))); expect((await x.page()).total).toBe(328)
  })
  it('重新数记录、重启以后都不变，也不会再加一遍', async () => {
    const x = await setup(); x.logs.sa!.push(ok(usage(40, 60))); x.logs.coord!.push(ok(usage(10))); await x.ask('sa', 'session-title', chunks(usage(5, 15, 2))); await x.ask('coord', 'session-title', chunks(usage(3)))
    await x.count(); expect(x.t().usedTokens).toBe(122); const before = await x.page(); expect(before).toMatchObject({ total: 135, split: { hit: 75, fresh: 60, unknown: 0 } })
    await x.count(); await x.step(); x.restart(); expect(await x.page()).toEqual(before); await x.step(); await x.count(); expect(await x.page()).toEqual(before)
    x.logs.sa!.push(ok(usage(8))); await x.count(); expect(x.t().usedTokens).toBe(130)
    expect(await branchParts(x.s, 'a')).toEqual({ state: 'ok', input: 53, hit: 75, write: 0, output: 2 })
  })
  it('先记没进记录的、后数记录，和反过来一样；以前只有总数的分支也一样', async () => {
    const x = await setup({ usedTokens: 100 }); x.logs.sa!.push(ok(usage(100))); await x.ask('sa', 'session-title', chunks(usage(9))); expect(x.t().usedTokens).toBe(109)
    expect((await x.page()).total).toBe(109); x.logs.sa!.push(ok(usage(1))); await x.count(); expect((await x.page()).total).toBe(110)
  })
  it('用量报过以后断掉、不等说完就走的也算；同一份过两回只算一回；记的时候出错不挡着答话', async () => {
    const x = await setup(), u = usage(50)
    for await (const c of x.stream({ sessionId: 'sa', purpose: 'session-title' }, chunks(u)) as AsyncIterable<any>) if (c.type === 'usage') break
    await settle(); expect(x.t().usedTokens).toBe(50); await x.ask('sa', 'session-title', chunks(u)); expect(x.t().usedTokens).toBe(50)
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined); vi.spyOn(x.h.threads, 'update').mockRejectedValue(new Error('盘满了'))
    expect(await x.ask('sa', 'session-title', chunks(usage(1)))).toHaveLength(3); expect(warn).toHaveBeenCalledTimes(1)
    vi.spyOn(x.s, 'threadOfSession').mockImplementation(() => { throw new Error('登记读不出来') }); expect(await x.ask('sa', 'session-title', chunks(usage(1)))).toHaveLength(3)
  })
})

describe('压缩', () => {
  it('没压成的当场算；压成的在记录里，不在这里再算；试了几回才成的，前面几回算在这里', async () => {
    const x = await setup(); await x.squeeze('sa', [usage(50, 40, 3)]); expect(x.t().usedTokens).toBe(93)
    await x.squeeze('sa', [usage(10)], usage(10)); expect(x.t().usedTokens).toBe(93); await x.count(); expect(x.t().usedTokens).toBe(103)
    await x.squeeze('sa', [usage(7), usage(7)], usage(7)); await x.count(); expect(x.t().usedTokens).toBe(117) // 两回一模一样：一回在记录里，一回在这里
    await x.squeeze('sa', [usage(1, 0, 4), usage(6)], usage(6)); await x.squeeze('coord', [usage(300)]); await x.count(); expect(x.t().usedTokens).toBe(128); expect((await x.page()).coordinator).toBe(300)
    const before = await x.page(); x.restart(); await x.count(); expect(await x.page()).toEqual(before)
  })
  it('还没收场时先不定；不在一次压缩里却说是压缩的，分不清进不进记录，不算、写日志', async () => {
    const x = await setup(), warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    await x.ask('sa', 'compaction', chunks(usage(9))); expect(x.t().usedTokens).toBe(0); expect(warn).toHaveBeenCalledTimes(1)
  })
  it('帮手没压成的，算在分支里帮手的那一份；帮手走了、重启以后都不再加；明细对得上', async () => {
    const x = await setup(), kid = (kind: 'started' | 'settled') => countKid(x.s, { kind, branchId: 'a', kidId: 'k', agent: x.agent('k') as never })
    await kid('started'); x.logs.k!.push(ok(usage(30, 70))); await x.squeeze('k', [usage(5, 20, 1)]); expect(x.t()).toMatchObject({ usedTokens: 26, kidTokens: 26 })
    await kid('settled'); expect(x.t()).toMatchObject({ usedTokens: 126, kidTokens: 126 }); expect(await branchParts(x.s, 'a')).toMatchObject({ kids: { input: 35, hit: 90, write: 0, output: 1 } })
    x.restart(); await countLostKids(x.s); x.logs.sa!.push(ok(usage(4))); await x.count(); expect((await x.page()).total).toBe(130)
  })
})

describe('先马上回一句', () => {
  const said = (id: string) => ({ id, content: [{ type: 'text', text: '做到哪了？' }] })
  it('记到那个对话头上，拦预算的也看得到；干活那条线先看到了、这一句不用了的，照样算，但不存、不说', async () => {
    const x = await setup(); x.llm.next = chunks(usage(100, 800, 30)); x.s.quick.start(x.agent('sa') as never, said('m1')); x.s.quick.start(x.agent('coord') as never, said('m2')); await settle()
    expect(x.t()).toMatchObject({ usedTokens: 930, quick: [{ messageId: 'm1' }], usageSplit: { aside: { hit: 800, fresh: 130, output: 30 } } }); expect((await x.page()).coordinator).toBe(930)
    expect(await x.step()).toBe('enter')
    x.s.quick.start(x.agent('sa') as never, said('m3')); (x.s.quick as any).live.get('sa').get('m3').dropped = true; await settle()
    expect(x.t().usedTokens).toBe(1860); expect(x.t().quick).toHaveLength(1); expect(await x.step()).toBe('reject'); expect(x.t().failure).toBe(BUDGET_EXHAUSTED)
  })
  it('没回成、但报了用量的也算', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const x = await setup(); x.llm.next = [{ type: 'usage', usage: usage(60) }, { type: 'finish', reason: { kind: 'error' } }]; x.s.quick.start(x.agent('sa') as never, said('m1')); await settle(); expect(x.t().usedTokens).toBe(60)
  })
})

describe('删掉以后', () => {
  it('删分支：总数不变；正删着、删完以后才答完的，加到项目那一笔里', async () => {
    const x = await setup(); x.logs.sa!.push(ok(usage(10, 90))); await x.ask('sa', 'session-title', chunks(usage(7))); await x.squeeze('k', [usage(3)]); await x.count(); expect((await x.page()).total).toBe(110)
    const note = x.s.aside.meter('sa')!, going = x.s.forgetThread(x.t()); note(usage(1)); await going; note(usage(2, 5)); await settle()
    expect(x.t()).toBeUndefined(); expect(await x.page()).toMatchObject({ total: 118, gone: { branches: 118 }, split: { hit: 95, fresh: 23 } })
  })
  it('删中控对话：没进记录的一起并进项目那一笔，只并一次', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const x = await setup(); x.logs.coord!.push(ok(usage(100))); await x.ask('coord', 'session-title', chunks(usage(7, 20))); expect((await x.page()).coordinator).toBe(127); for (const id of ['sa', 'k']) x.live.delete(id)
    await deleteSession(x.s, 'coord'); expect(x.p().usageGone).toMatchObject({ coordinator: 127, split: { hit: 20, fresh: 107 } }); expect(x.p()).not.toHaveProperty('coordinatorAside')
    x.logs.coord = []; expect((await x.page()).total).toBe(127)
  })
})
