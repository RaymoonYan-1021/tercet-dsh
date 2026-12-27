/** 一个分支一共用了多少：自己的加帮手的。在干活的、走了的都算，重启不丢、不算两遍、从不变小；预算照这个总数拦，分支和帮手都拦。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUDGET_BACK_TEXT } from './budget.js'
import type { KidNews } from './kids.js'
import { log } from './log.js'
import { stateFor } from './routes.js'
import { BUDGET_EXHAUSTED, ThreadsService } from './service.js'
import { dayOf, DAYS_KEPT, kidCame, kidGone, kidSpent, ownSpent, splitOf, stepsIn, type Step } from './spent.js'
import { BUDGET_NEAR_TEXT } from './stuck.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { countKid, countLostKids, projectUsage } from './usage.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-spent-')) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })

/** 一个分支 a，已经用了 100。used 里写每个对话记录里一共用了多少；agents 里有的才算在内存里。 */
async function setup() {
  const h = fakeHost(root), used: Record<string, number | null> = { coord: 0, sa: 100 }, agents: Record<string, any> = {}
  const open = (id: string, header: Record<string, unknown> = {}) => (agents[id] = { id, ctx: {}, status: 'running', session: { id, header, snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { totalTokens: used[id] ?? 0 } } }] } })
  open('sa')
  const ctx = { ...h.ctx, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) }, get: (n: string) => n === 'sessionController' ? { projections: async () => ({ values: { tokenUsage: {} } }), events: async ({ address: a }: any) => { const n = used[a.childSessionId ?? a.sessionId]; return n === null ? {} : { records: [{ event: { type: 'assistant/message', data: { usage: { totalTokens: n ?? 0 } } } }] } } } : undefined }
  /** DSH（插件）重新起来：登记还在，内存里的都没了 */
  const start = () => new ThreadsService(ctx as never, config, h.projects, h.threads)
  let s = start()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('a', { id: 'a', projectId: 'p', name: 'branch-a', title: '任务', sessionId: 'sa', status: 'working', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: 100, createdAt: 'x', updatedAt: 'x' })
  const news = (kind: KidNews['kind'], id: string, more: object = { agent: agents[id] }) => countKid(s, { kind, branchId: 'a', kidId: id, ...more })
  return {
    h, used, agents, news, get s() { return s }, t: () => h.threads.get('a') as ThreadRecord,
    come: async (id: string) => { open(id, { origin: 'subagent', parentSession: 'sa' }); await news('started', id) },
    leave: async (id: string) => { const agent = agents[id]; delete agents[id]; await news('settled', id, { agent }) },
    step: (id: string, claimed: any[] = []) => s.beforeStep(agents[id], new AbortController().signal, claimed),
    restart: () => { for (const id of Object.keys(agents)) delete agents[id]; s = start() }, reload: () => { s = start() }, open,
    deleted: async () => { await s.forgetThread(h.threads.get('a')); return h.projects.get('p').usageGone?.branches },
  }
}

describe('总数', () => {
  it('纯账：多出来的才加；走了划掉名字、数留着；走两次、数变小、读不到都不会少，也不会多算', () => {
    type T = { usedTokens: number; kidTokens?: number; kidsCounted?: Record<string, number> }
    const upTo = (used: number): Step[] => [{ used, hit: 0 }]
    let t: T = { usedTokens: 100 }
    t = kidCame(t, 'k', 0); t = kidSpent(t, 'k', upTo(30)); t = kidSpent(t, 'k', upTo(50)); expect(t).toMatchObject({ usedTokens: 150, kidTokens: 50, kidsCounted: { k: 50 } })
    expect(kidSpent(t, 'k', upTo(50))).toBe(t); expect(kidSpent(t, 'k', upTo(10))).toBe(t); expect(kidCame(t, 'k', 0)).toBe(t)
    t = ownSpent(t, upTo(120)); expect(t.usedTokens).toBe(170); expect(ownSpent(t, upTo(90))).toBe(t); expect(ownSpent(t, undefined)).toBe(t)
    expect(kidGone(t, 'k', null)).toMatchObject({ usedTokens: 170, kidTokens: 50 }); expect(kidGone(t, 'k', null)).not.toHaveProperty('kidsCounted')
    t = kidGone(t, 'k', upTo(60)); expect(t).toMatchObject({ usedTokens: 180, kidTokens: 60 }); expect(t).not.toHaveProperty('kidsCounted'); expect(kidGone(t, 'k', upTo(60))).toBe(t)
    // 走了以后用户又把它叫起来：以前那 60 不再算一遍
    t = kidCame(t, 'k', 60); t = kidGone(kidSpent(t, 'k', upTo(75)), 'k', upTo(80)); expect(t).toMatchObject({ usedTokens: 200, kidTokens: 80 })
  })
  it('在干活的、走了的都算进来；登记里只多一个数，走了的不留名字；右栏和“使用情况”页是同一个数，右栏的先后不变', async () => {
    const x = await setup(); await x.come('k1'); await x.come('k2')
    x.used.k1 = 40; x.used.k2 = 70; expect([await x.step('k1'), await x.step('k2')]).toEqual(['enter', 'enter'])
    expect(x.t()).toMatchObject({ usedTokens: 210, kidTokens: 110, updatedAt: 'x' })
    x.used.k1 = 60; await x.leave('k1'); expect(x.t()).toMatchObject({ usedTokens: 230, kidTokens: 130, kidsCounted: { k2: 70 } }) // 最后一步后面没有下一步，走的时候补上
    x.used.sa = 150; await x.s.countUsage(x.agents.sa); expect(x.t()).toMatchObject({ usedTokens: 280, updatedAt: 'x' }) // 分支自己的一轮说完了
    x.used.k2 = 90; await x.leave('k2'); expect(x.t()).toMatchObject({ usedTokens: 300, kidTokens: 150 }); expect(x.t()).not.toHaveProperty('kidsCounted')
    const page = await projectUsage(x.s, 'p'); expect(page.branches[0]).toMatchObject({ used: 300, kids: 150 })
    expect(stateFor(x.s, 'coord').threads[0].usedTokens).toBe(300)
  })
  it('几个帮手同时走一步：一个都不漏', async () => {
    const x = await setup(), ids = ['k1', 'k2', 'k3', 'k4']
    for (const id of ids) { await x.come(id); x.used[id] = 25 }
    await Promise.all(ids.map(id => x.step(id))); expect(x.t().usedTokens).toBe(200)
  })
  it('重启以后不变小，分支再走一步也不变小；上次没算完的那一步补上，只补一次', async () => {
    const x = await setup(); await x.come('k'); x.used.k = 40; await x.step('k'); x.used.k = 65 // 这一步刚用掉，还没来得及记，DSH 就没了
    x.restart(); x.open('sa'); expect(await x.step('sa')).toBe('enter'); expect(x.t().usedTokens).toBe(140)
    await countLostKids(x.s); expect(x.t()).toMatchObject({ usedTokens: 165, kidTokens: 65 }); expect(x.t()).not.toHaveProperty('kidsCounted')
    await countLostKids(x.s); x.used.sa = 110; await x.step('sa'); expect(x.t().usedTokens).toBe(175)
  })
  it('重启后读不到它用了多少：写进日志，名字划掉，总数不动；对话没了的也不动', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined), x = await setup()
    await x.come('k'); x.used.k = 40; await x.step('k'); x.used.k = null
    x.restart(); await countLostKids(x.s); expect(x.t().usedTokens).toBe(140); expect(x.t()).not.toHaveProperty('kidsCounted'); expect(warn).toHaveBeenCalledTimes(1)
  })
  it('只是插件重新装上，帮手还在干活：不算两遍，也不当成走了；走的时候没有对话在手，照存下来的补', async () => {
    const x = await setup(); await x.come('k'); x.used.k = 40; await x.step('k')
    x.reload(); await countLostKids(x.s); expect(x.t().kidsCounted).toEqual({ k: 40 })
    x.used.k = 55; await x.step('k'); expect(x.t().usedTokens).toBe(155)
    x.used.k = 60; delete x.agents.k; await x.news('settled', 'k', {}); expect(x.t()).toMatchObject({ usedTokens: 160, kidTokens: 60 })
  })
  it('删掉派过帮手的分支：走了的、还在干活没来得及记的，都留在项目的那一笔里', async () => {
    const x = await setup(); await x.come('k1'); await x.come('k2'); x.used.k1 = 40; await x.leave('k1'); x.used.k2 = 30; await x.step('k2'); x.used.k2 = 35; x.used.sa = 120
    expect(await x.deleted()).toBe(195); expect((await projectUsage(x.s, 'p')).gone.branches).toBe(195)
    await x.news('settled', 'k2', { agent: x.agents.k2 }) // 分支没了以后它才走：不出错
  })
})

describe('总数拆开', () => {
  const at = (h: number, m = 0, s = 0, ms = 0) => new Date(2026, 11, 26, h, m, s, ms).getTime(), D = { yesterday: '2026-12-25', today: '2026-12-26' }
  const step = (used: number, hit: number, when: number): Step => ({ used, hit, at: when })
  type T = { usedTokens: number; kidTokens?: number; kidsCounted?: Record<string, number>; usageSplit?: ThreadRecord['usageSplit'] }
  const known = (t: T) => { const all = [t.usageSplit?.own, t.usageSplit?.kids]; return { split: all.reduce((n, x) => n + (x ? x.hit + x.fresh : 0), 0), dated: all.reduce((n, x) => n + Object.values(x?.days ?? {}).reduce((a, b) => a + b, 0), 0) } }

  it('一步算在它说完的那一天，照电脑自己的日子，半夜零点换', () => {
    vi.useFakeTimers({ now: at(12) })
    expect([at(0) - 1, at(0), at(23, 59, 59, 999), at(24)].map(x => dayOf(x))).toEqual([D.yesterday, D.today, D.today, '2026-12-27'])
    expect([dayOf(at(0), 1), dayOf(at(23, 59), 1), dayOf(at(3), 26)]).toEqual([D.yesterday, D.yesterday, '2026-11-30'])
    // 零点以前开始、零点以后说完的那一步，DSH 记的是说完的时间
    expect(splitOf([step(100, 90, at(0) - 1), step(40, 30, at(0))])).toEqual({ hit: 120, fresh: 20, days: { [D.yesterday]: 100, [D.today]: 40 } })
  })
  it('只留 31 天，一共多少不变；没写时间的步不算进哪一天', () => {
    vi.useFakeTimers({ now: at(12) })
    const steps = Array.from({ length: 40 }, (_, i) => step(10, 7, at(12) - i * 86_400_000)), t = ownSpent({ usedTokens: 0 } as T, [...steps, { used: 5, hit: 0 }])
    expect(t.usedTokens).toBe(405); expect(t.usageSplit!.own).toMatchObject({ hit: 280, fresh: 125 }); expect(Object.keys(t.usageSplit!.own!.days)).toHaveLength(DAYS_KEPT)
    vi.setSystemTime(at(12) + 5 * 86_400_000); let k = kidSpent(kidCame(t, 'k', 0), 'k', steps); expect(Object.keys(k.usageSplit!.kids!.days)).toHaveLength(DAYS_KEPT - 5)
    vi.setSystemTime(at(12) + 20 * 86_400_000); k = kidSpent(k, 'k', [...steps, step(1, 0, Date.now())]); expect(Object.keys(k.usageSplit!.kids!.days)).toHaveLength(DAYS_KEPT - 20 + 1); expect(k.usageSplit!.kids).toMatchObject({ hit: 280, fresh: 121 })
  })
  it('什么时候记、记几遍、帮手走了又回来、中间重启过，拆开的加起来都正好是总数，每一天的也对', () => {
    vi.useFakeTimers({ now: at(23, 59) + 3_600_000 })
    for (let round = 0; round < 60; round++) {
      let seed = round * 7919 + 1; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
      const logs: Record<string, Step[]> = { own: [], a: [], b: [] }; let t: T = { usedTokens: 0 }, now = at(20)
      for (let i = 0; i < 80; i++) {
        const who = ['own', 'a', 'b'][rnd(3)]!, used = 1 + rnd(500); now += rnd(10) * 60_000
        logs[who]!.push(step(used, rnd(used + 1), now))
        if (who !== 'own' && t.kidsCounted?.[who] === undefined) t = kidCame(t, who, logs[who]!.slice(0, -1).reduce((n, s) => n + s.used, 0)) // 它又被叫起来了
        for (let n = rnd(3); n > 0; n--) t = who === 'own' ? ownSpent(t, logs.own) : rnd(4) && t.kidsCounted?.[who] !== undefined ? kidSpent(t, who, logs[who]!) : kidGone(t, who, logs[who]!)
        t = structuredClone(t); expect(known(t)).toEqual({ split: t.usedTokens, dated: t.usedTokens })
      }
      t = ownSpent(kidGone(kidGone(t, 'a', logs.a!), 'b', logs.b!), logs.own)
      const all = splitOf([...logs.own!, ...logs.a!, ...logs.b!]), days: Record<string, number> = {}
      for (const x of [t.usageSplit!.own!, t.usageSplit!.kids!]) for (const [d, n] of Object.entries(x.days)) days[d] = (days[d] ?? 0) + n
      expect({ hit: t.usageSplit!.own!.hit + t.usageSplit!.kids!.hit, fresh: t.usageSplit!.own!.fresh + t.usageSplit!.kids!.fresh, days }).toEqual(all); expect(t.usedTokens).toBe(all.hit + all.fresh)
    }
  })
  it('以前只记了总数的：自己的对话还在，从头拆开，总数不动；以前的帮手用的拆不开，后来的才拆', () => {
    vi.useFakeTimers({ now: at(12) })
    let t: T = { usedTokens: 700, kidTokens: 200 }; const own = [step(300, 250, at(0) - 1), step(200, 150, at(1))]
    t = ownSpent(t, own); expect(t).toEqual({ usedTokens: 700, kidTokens: 200, usageSplit: { own: { hit: 400, fresh: 100, days: { [D.yesterday]: 300, [D.today]: 200 } } } }); expect(ownSpent(t, own)).toBe(t)
    t = kidSpent(kidCame(t, 'k', 60), 'k', [step(60, 50, at(1)), step(40, 30, at(2))]); expect(t.usedTokens).toBe(740); expect(t.usageSplit!.kids).toEqual({ hit: 30, fresh: 10, days: { [D.today]: 40 } }); expect(known(t).split).toBe(540)
    expect(ownSpent({ usedTokens: 0 } as T, [])).toEqual({ usedTokens: 0 }) // 新分支还没用过，不用写
  })
  it('一步用了多少：DSH 给了总数就用总数，没给就四样加起来；重读前文的不会比这一步还多', () => {
    const e = (usage: object, more: object = {}) => ({ type: 'assistant/message', time: 5, data: { usage }, ...more })
    expect(stepsIn([e({ totalTokens: 100, inputTokens: 10, cacheReadTokens: 80, outputTokens: 10 }), e({ inputTokens: 1, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 4000 }), e({ totalTokens: 7, cacheReadTokens: 9 }), e({}), e({ totalTokens: 3 }, { type: 'user/message' }), { type: 'assistant/message', data: {} }]))
      .toEqual([{ at: 5, used: 100, hit: 80 }, { at: 5, used: 4321, hit: 300 }, { at: 5, used: 7, hit: 7 }])
  })
})

describe('预算照总数拦', () => {
  const settled = (id: string) => ({ id: 'm-' + id, content: [{ type: 'text', text: id + ' 的结果' }], source: { kind: 'subagent-settled', senderSessionId: id } })
  const texts = (notes: any[]) => notes.map(n => n.content[0].text)
  it('光是帮手就用到了上限：它们的下一步都不放行，分支照平时那样停下来问；加了预算就接着做（谁没做完、交回来的结果怎么补给它，见 kid-results.test.ts）', async () => {
    const x = await setup(); await x.come('k1'); await x.come('k2')
    x.used.k1 = 500; expect(await x.step('k1')).toBe('enter'); x.used.k2 = 399; expect(await x.step('k2')).toBe('enter')
    x.used.k2 = 400; expect(await x.step('k2')).toBe('reject'); expect(await x.step('k1')).toBe('reject'); expect(x.t()).toMatchObject({ usedTokens: 1000, status: 'working' })
    await x.leave('k1'); await x.leave('k2')
    expect(await x.step('sa', [settled('k1'), settled('k2')])).toBe('reject'); expect(x.t()).toMatchObject({ status: 'waiting-user', failure: BUDGET_EXHAUSTED })
    await x.s.setBudgetOwn('a', 5000); expect(await x.step('sa', [{ content: [{ type: 'text', text: BUDGET_BACK_TEXT }], source: { kind: 'agent-message' } }])).toBe('enter')
    expect(x.t()).toMatchObject({ status: 'working', usedTokens: 1000 }); expect(x.s.takeNotes('sa')).toEqual([])
  })
  it('分支自己刚用的那一步，帮手开工前也看得到；单独加了预算，在干活的帮手当场照新的', async () => {
    const x = await setup(); await x.come('k'); x.used.k = 100; x.used.sa = 900
    expect(await x.step('k')).toBe('reject'); await x.s.setBudgetOwn('a', 2000); expect(await x.step('k')).toBe('enter')
  })
  it('用到八成的提醒照总数；没派过帮手的分支和以前一样', async () => {
    const x = await setup(); await x.come('k'); x.used.k = 700; await x.leave('k')
    expect(await x.step('sa')).toBe('enter'); expect(texts(x.s.takeNotes('sa'))).toEqual([BUDGET_NEAR_TEXT]); expect((await projectUsage(x.s, 'p')).branches[0].near).toBe(true)
    const y = await setup(); expect(await y.step('sa')).toBe('enter'); expect(y.s.takeNotes('sa')).toEqual([]); expect((await projectUsage(y.s, 'p')).branches[0]).toEqual({ id: 'a', title: '任务', used: 100, budget: 1000 })
  })
})
