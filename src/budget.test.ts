/** 每个分支的预算上限：统一管所有分支的那一个（只有用户在页面上能改），给某一个单独定的（中控照用户的话改），两样怎么合在一起。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BUDGET_BACK_SOON, BUDGET_BACK_TEXT, BUDGET_CHOICES, BUDGET_DEFAULT, BUDGET_ONE_MAX, budgetOf, isDone, settleBudget } from './budget.js'
import { registerRoutes, stateFor } from './routes.js'
import { BUDGET_EXHAUSTED, TASK_PREFIX, ThreadsService } from './service.js'
import { nod } from './testing/nod.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { projectUsage } from './usage.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const M = 1_000_000
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: BUDGET_DEFAULT, maxRunning: 3, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-budget-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

async function setup() {
  const h = fakeHost(root), tools = new Map<string, any>(), routes = new Map<string, (r: Request) => Promise<Response>>(), sent: Array<{ to: string; text: string }> = [], agents: Record<string, any> = {}, events: any[] = [], logs: Record<string, any[]> = {}
  const agent = (id: string, own: any[], status = 'idle') => ({ id, ctx: {}, status, session: { id, header: {}, snapshotEvents: () => own } })
  agents.coord = agent('coord', events)
  const ctx = {
    ...h.ctx, agents: { get: (id: string) => agents[id] }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    get: (n: string) => n === 'modelController' ? { catalog: async () => ({ routableProviders: [], groups: [] }) } : undefined,
    subagents: { ...h.ctx.subagents, sendMessage: async (_f: unknown, to: string, c: any) => { sent.push({ to, text: c[0].text }); return 'm' } },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  registerCoordinatorTools(ctx as never, s)
  registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, s)
  await h.projects.put('p', { id: 'p', name: '演示', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  const now = new Date().toISOString()
  /** 开着的分支：used 是它对话记录里一共用了多少 */
  const put = async (id: string, used: number, more: Partial<ThreadRecord> = {}) => {
    logs[id] = [{ type: 'assistant/message', data: { usage: { totalTokens: used } } }]
    agents['s-' + id] = agent('s-' + id, logs[id])
    await h.threads.put(id, { id, projectId: 'p', name: 'branch-' + id, title: '任务' + id, sessionId: 's-' + id, status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: used, createdAt: now, updatedAt: now, ...more })
  }
  const t = (id: string) => h.threads.get(id) as ThreadRecord
  /** 它这会儿的上限；还没完成的，看的是它要动的那一刻 */
  const limit = (id: string) => s.budgetOf(t(id))
  const save = async (body: Record<string, unknown>): Promise<any> => (await routes.get('/api/tercet-dsh/project-settings')!(new Request('http://x/', { method: 'POST', body: JSON.stringify({ projectId: 'p', ...body }) }))).json()
  let n = 0
  const say = async (name: string, args: Record<string, unknown>, quote = `第${++n}句：把任务a的预算改一下`) => { events.push({ type: 'user/message', data: { id: 'm' + n, source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text: quote }] } }); return nod(s, String(await tools.get(name).execute({ quote, ...args }, { agent: agents.coord, signal }))) }
  const step = (id: string, claimed: any[] = []) => s.beforeStep(agents['s-' + id], signal, claimed)
  return { h, s, tools, sent, agents, logs, put, t, limit, save, say, step, project: () => h.projects.get('p') }
}

describe('一个分支的上限是多少（budgetOf）', () => {
  const rec = (more: Partial<ThreadRecord>) => ({ status: 'working', ...more }) as ThreadRecord
  it('默认 2,000万；以前开的一律记着 1,000万，升级后跟着项目；记得更多的是单独追加过的，照旧', () => {
    expect(BUDGET_DEFAULT).toBe(20 * M)
    expect(readFileSync(join(process.cwd(), 'cordis.patch.yml'), 'utf8')).toContain('budgetTokens: ' + BUDGET_DEFAULT) // 真正生效的是这个文件里写的
    expect(budgetOf(rec({}), 20 * M)).toBe(20 * M)
    expect(budgetOf(rec({ budgetTokens: 10 * M }), 20 * M)).toBe(20 * M)
    expect(budgetOf(rec({ budgetTokens: 15 * M }), 20 * M)).toBe(15 * M)
    expect(budgetOf(rec({ budgetTokens: 15 * M }), 'none')).toBe(15 * M)
  })
  it('单独定过的，比项目的多、少都照单独定的；项目无限制时别的没有上限', () => {
    for (const cap of [10 * M, 100 * M, 'none'] as const) expect([budgetOf(rec({ budgetOwn: 5 * M }), cap), budgetOf(rec({ budgetOwn: 800 * M }), cap)]).toEqual([5 * M, 800 * M])
    expect(budgetOf(rec({}), 'none')).toBeNull()
  })
  it('已完成的停在标成已完成时的数；写回了、交了结论但没标成已完成的，和右栏一样不算已完成，照现在的；又动起来的，照现在的', () => {
    expect(budgetOf(rec({ status: 'resolved', budgetTokens: 10 * M }), 50 * M)).toBe(10 * M) // 以前完成的
    for (const status of ['written-back', 'reported'] as const) {
      expect(isDone(rec({ status }))).toBe(false)
      expect(budgetOf(rec({ status, budgetSettled: 10 * M }), 50 * M)).toBe(50 * M) // 0.2.31 以前这时候就记了一个数：不再算
      const idle = rec({ status, budgetSettled: 10 * M }); settleBudget(rec({}), idle, 20 * M); expect(idle).not.toHaveProperty('budgetSettled')
    }
    const next = rec({ status: 'resolved' }); settleBudget(rec({ status: 'written-back' }), next, 20 * M)
    expect(isDone(next)).toBe(true); expect(budgetOf(next, 50 * M)).toBe(20 * M); expect(budgetOf(next, 50 * M, true)).toBe(50 * M)
    settleBudget(next, next, 50 * M); expect(next.budgetSettled).toBe(20 * M) // 已经是已完成的再存一次：不重记
    const again = { ...next, status: 'working' as const }; settleBudget(next, again, 50 * M); expect(again).not.toHaveProperty('budgetSettled')
    const free = rec({ status: 'resolved' }); settleBudget(rec({}), free, 'none'); expect(budgetOf(free, 20 * M)).toBeNull()
  })
})

describe('统一管所有分支的上限', () => {
  it('能选的就是这几档，不在里面的不收；选回默认的等于没选', async () => {
    const x = await setup()
    expect(BUDGET_CHOICES).toEqual([10 * M, 20 * M, 30 * M, 50 * M, 100 * M, 500 * M])
    for (const budget of [5 * M, 12345, -1, 0, 'abc', null, true, 1e12]) expect(await x.save({ budget }), String(budget)).toMatchObject({ ok: false })
    expect(x.project()).not.toHaveProperty('budgetTokens')
    expect((await x.save({ budget: 30 * M })).ok).toBe(true); expect(x.project().budgetTokens).toBe(30 * M)
    await x.save({ budget: 20 * M }); expect(x.project()).not.toHaveProperty('budgetTokens')
  })
  it('一改，还没完成的当场都变（写回了、有结论了但没标成已完成的也算）；单独定过的（多的、少的）和已完成的不动；页面和右栏读到的是同一个数', async () => {
    const x = await setup()
    await x.put('a', 3 * M); await x.put('b', 3 * M, { budgetTokens: 10 * M }); await x.put('more', 3 * M, { budgetOwn: 800 * M }); await x.put('less', 3 * M, { budgetOwn: 5 * M }); await x.put('end', 3 * M); await x.put('back', 3 * M, { status: 'written-back' }); await x.put('told', 3 * M, { status: 'reported' })
    await x.s.updateThread('end', { status: 'resolved' })
    const all = () => ['a', 'b', 'more', 'less', 'end', 'back', 'told'].map(x.limit)
    expect(all()).toEqual([20 * M, 20 * M, 800 * M, 5 * M, 20 * M, 20 * M, 20 * M])
    await x.save({ budget: 50 * M }); expect(all()).toEqual([50 * M, 50 * M, 800 * M, 5 * M, 20 * M, 50 * M, 50 * M])
    await x.save({ budget: 10 * M }); expect(all()).toEqual([10 * M, 10 * M, 800 * M, 5 * M, 20 * M, 10 * M, 10 * M])
    const shown = Object.fromEntries((await projectUsage(x.s, 'p')).branches.map(b => [b.id, b])), side = Object.fromEntries(stateFor(x.s, 'coord').threads.map(t => [t.id, t.budgetTokens]))
    expect(Object.keys(side).map(id => shown[id].budget)).toEqual(Object.values(side))
    expect(['a', 'b', 'more', 'less', 'end'].map(id => shown[id].own ?? false)).toEqual([false, false, true, true, false])
    // 以后新开的也照它：登记里不写数，读的时候才算
    await x.put('new', 0); expect(x.limit('new')).toBe(10 * M)
  })
  it('调低到比用掉的少：不当场停谁，下一步停下来问；调高以后自己接着做，说清是预算加了，不去叫醒中控', async () => {
    const x = await setup(); await x.put('a', 15 * M)
    expect(await x.step('a')).toBe('enter')
    await x.save({ budget: 10 * M }); expect(x.t('a').status).toBe('working')
    expect(await x.step('a')).toBe('reject'); expect(x.t('a')).toMatchObject({ status: 'waiting-user', failure: BUDGET_EXHAUSTED })
    await new Promise(r => setTimeout(r, 5)); x.sent.length = 0
    await x.save({ budget: 30 * M })
    expect(x.t('a')).toMatchObject({ status: 'working', lastWords: BUDGET_BACK_SOON }); expect(x.t('a').failure).toBeUndefined()
    await x.s.pickUpDue()
    expect(x.sent).toEqual([{ to: 's-a', text: TASK_PREFIX + BUDGET_BACK_TEXT }])
    expect(await x.step('a', [{ content: [{ type: 'text', text: x.sent[0].text }], source: { kind: 'agent-message' } }])).toBe('enter'); expect(x.t('a').stopped).toBeUndefined()
  })
  it('好几个一起停着的，一次叫一个；加了还是不够的、单独定过的不叫；项目暂停着的，继续以后才叫', async () => {
    const x = await setup(), out = { status: 'waiting-user' as const, failure: BUDGET_EXHAUSTED }
    await x.put('a', 25 * M, out); await x.put('b', 25 * M, out); await x.put('big', 45 * M, out); await x.put('own', 6 * M, { ...out, budgetOwn: 5 * M })
    await x.h.projects.update('p', (p: any) => ({ ...p, paused: true }))
    await x.save({ budget: 30 * M })
    expect(['a', 'b', 'big', 'own'].map(id => x.t(id).status)).toEqual(['working', 'working', 'waiting-user', 'waiting-user'])
    await x.s.pickUpDue(); expect(x.sent).toEqual([])
    await x.h.projects.update('p', (p: any) => ({ ...p, paused: undefined }))
    await x.s.pickUpDue(); expect(x.sent).toHaveLength(1); await x.s.pickUpDue(); expect(x.sent.map(m => m.to).sort()).toEqual(['s-a', 's-b'])
  })
  it('用完的时候正好在问用户：调高以后问题重新摆出来，等他答，不去叫它接着做', async () => {
    const x = await setup()
    await x.put('a', 25 * M, { status: 'waiting-user', failure: BUDGET_EXHAUSTED, pendingQuestion: { question: 'q', options: [], at: 1, answered: true }, asked: [{ at: 1, items: [], answers: ['A'] }] })
    await x.save({ budget: 50 * M })
    expect(x.t('a')).toMatchObject({ status: 'waiting-user', pendingQuestion: { question: 'q' }, asked: [{ at: 1, items: [] }] })
    expect(x.t('a').failure).toBeUndefined(); expect(x.t('a').pendingQuestion!.answered).toBeUndefined()
    await x.s.pickUpDue(); expect(x.sent).toEqual([])
  })
  it('无限制：没带确认的一律不收；开了以后不提醒、不停，单独定过的照自己的；改回一个数等于调低', async () => {
    const x = await setup(); await x.put('a', 900 * M); await x.put('own', 4.5 * M, { budgetOwn: 5 * M })
    for (const extra of [{}, { confirmed: false }, { confirmed: 'true' }, { confirmed: 1 }]) { expect((await x.save({ budget: 'none', ...extra })).error).toContain('先确认'); expect(x.project()).not.toHaveProperty('budgetTokens') }
    expect((await x.save({ budget: 'none', confirmed: true })).ok).toBe(true); expect(x.project().budgetTokens).toBe('none')
    expect([x.limit('a'), x.limit('own')]).toEqual([null, 5 * M])
    expect(await x.step('a')).toBe('enter'); expect(x.s.takeNotes('s-a')).toEqual([])
    expect(await x.step('own')).toBe('enter'); expect(x.s.takeNotes('s-own')).toHaveLength(1) // 自己的那份还是八成提醒
    x.logs.own[0].data.usage.totalTokens = 5 * M; expect(await x.step('own')).toBe('reject')
    const view = await projectUsage(x.s, 'p'); expect(view.cap.now).toBeNull(); expect(view.branches.find(b => b.id === 'a')).toEqual({ id: 'a', title: '任务a', used: 900 * M, budget: null })
    expect(JSON.parse(JSON.stringify(x.project())).budgetTokens).toBe('none') // 存盘再读回来还是它
    await x.save({ budget: 500 * M }); expect(await x.step('a')).toBe('reject')
  })
  it('没有一个给模型用的工具能改它', async () => {
    const x = await setup()
    for (const [name, tool] of x.tools) if (name !== 'thread_budget') expect(JSON.stringify(tool.parameters ?? {}), name).not.toMatch(/budget|预算/i)
    await x.put('a', 0)
    await x.say('project_settings', { paused: true, budget: 'none', budgetTokens: 500 * M, confirmed: true })
    await x.say('thread_budget', { name: 'branch-a', setTokens: 30 * M })
    expect(x.project()).not.toHaveProperty('budgetTokens')
  })
})

describe('给某一个分支单独定', () => {
  it('加、改大、缩小、改回跟着项目都行；是多少就多少，不用在那几档里；没有“不限”', async () => {
    const x = await setup(); await x.put('a', 3 * M)
    await x.say('thread_budget', { name: 'branch-a', addTokens: 5 * M }); expect(x.limit('a')).toBe(25 * M)
    await x.say('thread_budget', { name: 'branch-a', setTokens: 5 * M }); expect(x.limit('a')).toBe(5 * M) // 比最低一档少
    await x.save({ budget: 100 * M }); expect(x.limit('a')).toBe(5 * M)
    await x.say('thread_budget', { name: 'branch-a', setTokens: 800 * M }); expect(x.limit('a')).toBe(800 * M) // 比最高一档多
    await x.save({ budget: 10 * M }); expect(x.limit('a')).toBe(800 * M)
    expect(await x.say('thread_budget', { name: 'branch-a', followProject: true })).toContain('跟着项目'); expect(x.limit('a')).toBe(10 * M); expect(x.t('a')).not.toHaveProperty('budgetOwn')
    // 写错单位、多写了零、没写、写了两样、想要不限：都不改
    for (const bad of [{ setTokens: 500 }, { setTokens: BUDGET_ONE_MAX + 1 }, { addTokens: BUDGET_ONE_MAX }, {}, { addTokens: 1, setTokens: 5 * M }, { setTokens: -1 }, { setTokens: 'none' }, { setTokens: Infinity }]) { await x.say('thread_budget', { name: 'branch-a', ...bad }); expect(x.t('a'), JSON.stringify(bad)).not.toHaveProperty('budgetOwn') }
    expect(x.tools.get('thread_budget').description).toMatch(/500万、8亿都可以/)
  })
  it('以前追加过的，也能改回跟着项目、也能缩小', async () => {
    const x = await setup(); await x.put('a', 0, { budgetTokens: 15 * M })
    expect(x.limit('a')).toBe(15 * M)
    await x.say('thread_budget', { name: 'branch-a', setTokens: 12 * M }); expect(x.limit('a')).toBe(12 * M)
    await x.say('thread_budget', { name: 'branch-a', followProject: true }); expect(x.limit('a')).toBe(20 * M)
  })
  it('缩小到比用掉的少：下一步停下来问；再加够了，照平时那样由中控传话接着做', async () => {
    const x = await setup(); await x.put('a', 8 * M)
    expect(await x.say('thread_budget', { name: 'branch-a', setTokens: 5 * M })).toContain('停下来问用户')
    expect(await x.step('a')).toBe('reject'); expect(x.t('a').failure).toBe(BUDGET_EXHAUSTED)
    expect(await x.say('thread_budget', { name: 'branch-a', addTokens: 1 * M })).toContain('比这个多') // 加了还是不够
    expect(await x.say('thread_budget', { name: 'branch-a', addTokens: 10 * M })).toContain('插件会让它自己接着做')
    expect(await x.step('a')).toBe('enter'); expect(x.t('a')).toMatchObject({ status: 'working' })
  })
  it('项目是无限制时：不用追加；能单独限制一个', async () => {
    const x = await setup(); await x.put('a', 8 * M); await x.save({ budget: 'none', confirmed: true })
    expect(await x.say('thread_budget', { name: 'branch-a', addTokens: 5 * M })).toContain('没有上限'); expect(x.limit('a')).toBeNull()
    await x.say('thread_budget', { name: 'branch-a', setTokens: 9 * M }); expect(x.limit('a')).toBe(9 * M)
  })
})
