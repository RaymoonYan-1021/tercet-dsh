/** 失败了又重试的、自动压缩问的，每一次都算、只算一次。记录的样子照真的 DSH 0.3 写（2026-12-26 在测试用的 DSH 里抄下来的）。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lookTurnOf } from './firstlook.js'
import { BUDGET_EXHAUSTED, ThreadsService } from './service.js'
import { sessionParts } from './session-usage.js'
import { kidCame, kidGone, kidSpent, ownSpent, stepsIn, totalOf } from './spent.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { countKid, countLostKids, projectUsage } from './usage.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-retry-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

type Logged = { type: string; time: number; data: any }
const now = Date.now()
/** 一次用了 fresh + hit + out */
const usage = (fresh: number, hit = 0, out = 0) => ({ inputTokens: fresh, outputTokens: out, totalTokens: fresh + hit + out, ...hit ? { cacheReadTokens: hit } : {} })
const stream = (u: object | undefined, reason: object) => [{ type: 'text-chunks', time0: 1, index: 0, dt: [0], texts: ['说到一半'] }, ...u ? [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: u } }] : [], { type: 'chunk', time: 1, chunk: { type: 'finish', reason } }]
const ok = (u: object): Logged => ({ type: 'assistant/message', time: now, data: { turn: 1, step: 1, usage: u, message: { content: [] }, stream: stream(u, { kind: 'stop' }) } })
const failed = (u?: object): Logged => ({ type: 'assistant/attempt', time: now, data: { turn: 1, step: 1, stream: stream(u, { kind: 'error', failure: { code: 'TRANSPORT' } }) } })
const again = (retry: number): Logged[] => [{ type: 'llm/retry', time: now, data: { turn: 1, step: 1, retry } }, { type: 'llm/retry-started', time: now, data: { turn: 1, step: 1, retry } }]
const squeezed = (u?: object): Logged[] => [{ type: 'compaction/start', time: now, data: {} }, ...u ? [{ type: 'compaction/summary', time: now, data: { summary: [], llmStreamCall: true, usage: u } }] : [], { type: 'compaction/end', time: now, data: {} }]
const sum = (events: Logged[]) => totalOf(stepsIn(events))

describe('一段记录里一共问了几次模型', () => {
  it('失败一次、失败几次、一直没成，每一次都算；没报用量的（服务器直接拒绝）不算', () => {
    expect(stepsIn([failed(usage(10, 40, 5)), ...again(1), ok(usage(12, 48, 6))])).toEqual([{ at: now, used: 55, hit: 40 }, { at: now, used: 66, hit: 48 }])
    expect(sum([failed(usage(50)), ...again(1), failed(usage(50)), ...again(2), failed(), ...again(3), failed(usage(0)), ...again(4), ok(usage(60))])).toBe(160) // 两次一模一样也是两次
    expect(sum([failed(usage(50)), ...again(1), failed(usage(51)), ...again(2), failed(usage(52))])).toBe(153)
  })
  it('答成的那一次，用量在记录上和 stream 里各写了一遍：只算一遍；stream 里报了几回的，后一回是到那时为止的总数，只取最后一回', () => {
    expect(sum([ok(usage(60, 30))])).toBe(90)
    const two = failed(usage(70)); two.data.stream.unshift({ type: 'chunk', time: 1, chunk: { type: 'usage', usage: usage(20) } }); expect(sum([two])).toBe(70)
    const bare = ok(usage(60)); delete bare.data.usage; expect(sum([bare])).toBe(60) // 只在 stream 里写了
  })
  it('自动压缩问的那一次也算；没压成的 DSH 没留用量；上下文放不下、压缩完重问的，失败的那一次和重问的那一次都算', () => {
    expect(sum([ok(usage(60)), ...squeezed(usage(10, 40, 3)), ok(usage(20))])).toBe(133); expect(sum([ok(usage(60)), ...squeezed()])).toBe(60)
    expect(sum([failed(usage(2000)), ...squeezed(usage(50)), ok(usage(10))])).toBe(2060)
  })
  it('认不出的记录不出错，也不算', () => {
    expect(stepsIn([{ type: 'assistant/attempt' }, { type: 'assistant/attempt', data: { stream: 'x' } }, { type: 'assistant/attempt', data: { stream: [null, { type: 'chunk' }] } }, { type: 'compaction/summary' }, { type: 'llm/retry-started', data: { usage: usage(9) } }])).toEqual([])
  })
  it('新建项目后先看的那一遍，上限也按每一次算', () => {
    expect(lookTurnOf([{ type: 'turn/start', data: {} }, { type: 'user/message', data: { id: 'ask' } }, { type: 'step/start', data: {} }, failed(usage(500)), ...again(1), ok(usage(600))] as never, 'ask')).toMatchObject({ steps: 1, tokens: 1100 })
  })
})

describe('记到分支头上', () => {
  type T = { usedTokens: number; kidTokens?: number; kidsCounted?: Record<string, number>; usageSplit?: ThreadRecord['usageSplit'] }
  it('以前记过、漏了失败那几次的分支：再数一遍时补上一次，以后不再变；帮手已经走了的不补，也不会算两遍', () => {
    const own = [failed(usage(10, 40)), ...again(1), ok(usage(12, 48))], before: T = { usedTokens: 260, kidTokens: 200, usageSplit: { own: { hit: 48, fresh: 12, days: {} }, kids: { hit: 150, fresh: 50, days: {} } } }
    const t = ownSpent(before, stepsIn(own)); expect(t).toMatchObject({ usedTokens: 310, kidTokens: 200, usageSplit: { own: { hit: 88, fresh: 22 }, kids: { hit: 150, fresh: 50 } } })
    expect(ownSpent(t, stepsIn(own))).toBe(t)
    const kid = [failed(usage(100)), ...again(1), ok(usage(200))], gone = kidGone(t, 'k', stepsIn(kid)); expect(gone).toBe(t)
    const back = kidGone(kidCame(t, 'k', sum(kid)), 'k', stepsIn([...kid, failed(usage(7)), ...again(1), ok(usage(8))])); expect(back.usedTokens).toBe(325) // 又把它叫起来：只加新的
  })
  it('更新时还没走的帮手：以前漏的补上一次，总数和拆开的加起来还是一样', () => {
    const log = [ok(usage(20, 80)), failed(usage(10, 40)), ...again(1), ok(usage(12, 48))], t = kidSpent({ usedTokens: 160, kidTokens: 160, kidsCounted: { k: 160 }, usageSplit: { kids: { hit: 128, fresh: 32, days: {} } } } as T, 'k', stepsIn(log))
    expect(t).toMatchObject({ usedTokens: 210, kidTokens: 210, kidsCounted: { k: 210 } }); expect(t.usageSplit!.kids!.hit + t.usageSplit!.kids!.fresh).toBe(210); expect(kidSpent(t, 'k', stepsIn(log))).toBe(t)
  })
})

/** 一个分支 a（对话 sa）和它的项目。logs 是每个对话的记录，live 里有的才算开着；DSH 自己的四样总数由 host 给。 */
async function setup() {
  const h = fakeHost(root), logs: Record<string, Logged[]> = { coord: [], sa: [] }, live = new Set(['sa']), parents: Record<string, string> = { sa: 'coord', k: 'sa' }, host: Record<string, object> = {}
  const agent = (id: string) => live.has(id) ? { id, ctx: {}, status: 'running', session: { id, header: parents[id] ? { origin: 'subagent', parentSession: parents[id] } : {}, snapshotEvents: () => logs[id] } } : undefined
  const services: Record<string, unknown> = {
    sessionController: {
      projections: async ({ sessionId }: { sessionId: string }) => ({ values: { tokenUsage: host[sessionId] ?? {} } }),
      events: async ({ address: a }: any) => { const id = a.childSessionId ?? a.sessionId; if (parents[id] !== a.parentSessionId) throw Object.assign(new Error('要带上级'), { code: 'session/agent-busy' }); return { records: logs[id]!.map(event => ({ event })) } },
    },
    sessionPersistence: { stat: async (id: string) => ({ header: parents[id] ? { origin: 'subagent', parentSession: parents[id] } : {} }) },
  }
  const ctx = { ...h.ctx, agents: { get: agent, list: () => [...live].map(agent) }, sessions: { get: (id: string) => agent(id)?.session }, get: (n: string) => services[n] }
  let s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('a', { id: 'a', projectId: 'p', name: 'branch-a', title: '任务', sessionId: 'sa', status: 'working', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: 0, createdAt: 'x', updatedAt: 'x' })
  return { ctx, logs, live, host, get s() { return s }, t: () => h.threads.get('a') as ThreadRecord, page: () => projectUsage(s, 'p'), step: (id: string) => s.beforeStep(agent(id) as never, new AbortController().signal, []), kid: (kind: 'started' | 'settled') => countKid(s, { kind, branchId: 'a', kidId: 'k', agent: agent('k') as never }), restart: () => { live.clear(); s = new ThreadsService(ctx as never, config, h.projects, h.threads) } }
}

describe('从头走一遍', () => {
  it('分支一步失败一次再成：总数是两次的和，页面和预算看的是同一个数；重启以后不变', async () => {
    const x = await setup(); x.logs.sa.push(failed(usage(20, 180)), ...again(1), ok(usage(30, 270)))
    await x.s.countUsage(x.ctx.agents.get('sa') as never); expect(x.t().usedTokens).toBe(500)
    const before = await x.page(); expect(before.branches[0]!.used).toBe(500); expect(before.split).toEqual({ hit: 450, fresh: 50, unknown: 0 }); expect(before.days.today).toBe(500)
    x.restart(); expect(await x.page()).toEqual(before); x.live.add('sa'); expect(await x.step('sa')).toBe('enter'); expect(x.t().usedTokens).toBe(500)
    x.logs.sa.push(failed(usage(500))); expect(await x.step('sa')).toBe('reject'); expect(x.t()).toMatchObject({ usedTokens: 1000, failure: BUDGET_EXHAUSTED }) // 一直没成的那一次也占预算
  })
  it('帮手失败过的也算到分支头上，只算一次；还没来得及记 DSH 就没了，起来以后补上', async () => {
    const x = await setup(); x.logs.sa.push(ok(usage(100))); x.logs.k = []; x.live.add('k'); await x.kid('started')
    x.logs.k.push(failed(usage(10, 40)), ...again(1), ok(usage(60))); await x.step('k'); expect(x.t()).toMatchObject({ usedTokens: 210, kidTokens: 110 })
    x.logs.k.push(failed(usage(5)), ...again(1), failed(usage(6))); x.restart(); await countLostKids(x.s); expect(x.t()).toMatchObject({ usedTokens: 221, kidTokens: 121 }); expect(x.t()).not.toHaveProperty('kidsCounted')
    await countLostKids(x.s); expect(x.t().usedTokens).toBe(221); expect((await x.page()).split).toEqual({ hit: 40, fresh: 181, unknown: 0 })
  })
  it('中控的、分支明细：DSH 自己那份少算了压缩和压缩前失败的那一次，照记录补齐；记录读不到时用 DSH 的', async () => {
    const x = await setup(), log = [failed(usage(1000, 1000, 40)), ...squeezed(usage(10, 40, 3)), ok(usage(9, 0, 1))]; x.logs.coord.push(...log); x.logs.sa.push(...log)
    x.host.coord = x.host.sa = { uncachedInputTokens: 9, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const all = { input: 1019, hit: 1040, write: 0, output: 44 }; expect(await sessionParts(x.ctx as never, 'coord')).toEqual(all); expect(await sessionParts(x.ctx as never, 'sa')).toEqual(all)
    const v = await x.page(); expect([v.coordinator, v.days.today]).toEqual([2103, 2103])
    x.live.clear(); expect(await sessionParts(x.ctx as never, 'sa')).toEqual(all) // 没开着的分支：先问是谁开出它的
    x.logs.sa = undefined as never; expect(await sessionParts(x.ctx as never, 'sa')).toEqual({ input: 9, hit: 0, write: 0, output: 1 })
  })
})
