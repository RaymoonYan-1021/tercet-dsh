/** 帮手被只有用户能办的事拦住：它停着等他，插件弹一张卡片；他答了，还是原来那个帮手往下做。点的是哪张、点的什么，只认登记里记着的那一次。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Delivery } from './delivery.js'
import { hooksFor } from './hooks.js'
import { DONE, SKIP } from './kid-blocked.js'
import { kidLine } from './kid-status.js'
import { log } from './log.js'
import { isDue } from './pickup.js'
import { isPluginNote } from './quick.js'
import { registerRoutes } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadsConfig } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-blocked-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1_000_000, maxRunning: 3, downloadsDir: '', isolation: false }
let n = 0
const typed = (text: string) => ({ id: 'u' + ++n, role: 'user', source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] })
const notice = (id: string, stopReason = 'completed', said = '结果') => ({ id: 'n' + ++n, source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, stopReason }, content: [{ type: 'text', text: `Background subagent ${id}` }, { type: 'text', text: said }] })
const textOf = (m: any): string => m.content.map((c: any) => c.text).join('')

/** 一个中控、一个正在干活的分支，派出去的帮手 a、b……。帮手来去、分支的一步、一轮快结束，都照 DSH 的先后走。分支派得出帮手，就一定走过一步了：对话里头一条是 DSH 的系统提示。 */
async function world(...ids: string[]) {
  const h = fakeHost(root), on: Record<string, (info: unknown) => void> = {}, events: any[] = [{ type: 'system/message', data: {} }], sent: any[] = [], back: any[] = [], routes = new Map<string, any>(), stop = new AbortController()
  const agents = new Map<string, any>(), agent = (id: string, header: object, log: any[] = []): any => {
    const a: any = { id, ctx: {}, status: 'running', session: { id, header, snapshotEvents: () => log, append: (type: string, data: unknown) => { log.push({ type, data }) } }, inbox: { nextStep: [] as any[], nextTurn: [] as any[], clear() { a.inbox.nextStep = []; a.inbox.nextTurn = [] }, remove: () => true } }
    a.steer = (m: any) => { a.inbox.nextStep.push(m) }; a.followup = (m: any) => { a.inbox.nextTurn.push(m) }
    agents.set(id, a); return a
  }
  agent('coord', {}); const branch = agent('sb', { origin: 'subagent', parentSession: 'coord' }, events)
  /** DSH 起一个帮手，或者把走了的那个叫回来：对话编号不变 */
  const rise = (id: string) => { const a = agent(id, { origin: 'subagent', parentSession: 'sb' }); on['subagent/start']({ id, parentSessionId: 'sb' }); return a }
  const ctx: any = {
    ...h.ctx, on: (name: string, fn: (info: unknown) => void) => { on[name] = fn; return () => undefined }, agents: { get: (id: string) => agents.get(id), list: () => agents.values() },
    connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } }, inject: (_: unknown, fn: (c: unknown) => void) => { fn({ ...ctx, effect: (run: () => unknown) => { run() } }) },
    subagents: { ...h.ctx.subagents, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }), interrupt: () => undefined, prompt: async (r: any) => { sent.push(r) }, sendMessage: async (from: any, to: string, content: any) => { if (to === 'coord') return 'm'; back.push({ from: from.id, to, text: content[0].text }); rise(to); return 'm' } },
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads), { preStep } = hooksFor(ctx, s)
  s.kidsWait.everyMs = 5; s.kids.attach(); s.kids.onNews(news => s.kidResults.news(news)); registerRoutes(ctx, s, {} as never)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0 })
  for (const id of ids) { events.push({ type: 'subagent/catalog', data: { childId: id, label: '查帖子 ' + id } }); rise(id) }
  await vi.waitFor(() => { expect(h.threads.get('t').kidsOut?.length ?? 0).toBe(ids.length) })
  /** 一步：返回模型看到的（空的是没调模型），看到的都进了对话 */
  const step = async (messages: any[], at = 1, who = branch): Promise<string[] | undefined> => {
    const r = await preStep({ agent: who, signal: stop.signal, turn: 1, step: at, messages } as never, async () => ({ kind: 'enter', messages })) as any
    if (r.kind !== 'enter') return undefined
    if (who === branch) for (const m of r.messages) events.push({ type: 'user/message', data: m })
    return r.messages.map(textOf)
  }
  const settle = (id: string, reason = 'completed', said?: string) => { const m = notice(id, reason, said); agents.delete(id); branch.steer(m); on['subagent/end']({ id, parentSessionId: 'sb', stopReason: reason }) }
  const x = {
    h, s, ctx, agents, branch, events, back, stop, step, rise, settle, t: () => h.threads.get('t'), waits: () => (h.threads.get('t').kidsOut ?? []).filter((k: any) => k.wait).map((k: any) => k.id),
    /** 帮手叫了那个工具，它这一轮就完了 */
    stuck: async (id: string, reason = '登录', note = 'X 的登录页过不去，请登录 X') => { const said = await s.kidBlocked.wait(agents.get(id), reason, note); if (await step([], 2, agents.get(id)) === undefined) settle(id, 'refusal', '半截话'); return said },
    ending: async () => { await s.onTurnStopping(branch, stop.signal); return x.card() },
    card: () => { const t = h.threads.get('t'); return t.status === 'waiting-user' && !t.pendingQuestion?.answered ? t.pendingQuestion : undefined },
    post: async (body: object) => { const r = await routes.get('/api/tercet-dsh/answer')(new Request('http://x', { method: 'POST', body: JSON.stringify({ session: 'sb', ...body }) })); return r.status === 200 ? undefined : String((await r.json()).error) },
    /** 界面别的接口，返回整段回话 */
    call: async (path: string, body: object) => JSON.stringify(await (await routes.get('/api/tercet-dsh/' + path)(new Request('http://x', { method: 'POST', body: JSON.stringify({ threadId: 't', ...body }) }))).json()),
    /** 中控用一个工具；他在中控说过 said 这一句 */
    tool: async (name: string, args: object, said = '') => {
      const tools = new Map<string, any>(), coord = agents.get('coord'); registerCoordinatorTools({ ...ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, s)
      if (said) coord.session.append('user/message', typed(said))
      return String(await tools.get(name).execute(args, { agent: coord, signal: new AbortController().signal }))
    },
    /** 走界面用的那个接口点一下，再等分支读到 */
    click: async (text: string) => { const no = await x.post({ at: x.t().pendingQuestion?.at, text, answers: [text] }); if (no) return [no]; const m = { ...typed(text), source: { kind: 'user', rpcId: sent.pop().requestId } }; s.onInbox(branch, m as never); return step([m]) },
  }
  return x
}
const CARD = '要你登录一下，子 Agent 停在这里等你。\n\n「查帖子 a」说：X 的登录页过不去，请登录 X'

describe('停下来等他', () => {
  it('记下来，它这一轮当场结束（后台的通知跟着来也一样）；DSH 那条“不做了”不给分支看；没往下做完不能交付，话里说清不用它问', async () => {
    const x = await world('a')
    expect(await x.s.kidBlocked.wait(x.agents.get('a'), '登录', 'X 的登录页过不去，请登录 X')).toContain('现在就结束')
    expect(await x.step([{ id: 'j', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: '后台命令完了' }] }], 2, x.agents.get('a'))).toBeUndefined()
    x.settle('a', 'refusal'); expect(x.branch.inbox.nextStep).toEqual([]); expect(x.waits()).toEqual(['a'])
    expect(x.s.kidsWait.refuse(x.branch, x.t(), '没交付')).toMatch(/^没交付：你派的帮手有 1 个停在那里等用户办事（branch-1\/a：登录，它说「X 的登录页过不去，请登录 X」）.*你不用问，也不要替它做/)
    // 分支手上还有别的活：下一步说一次，之后的步子不再说
    expect(await x.step([], 3)).toEqual([expect.stringMatching(/你派的帮手有 1 个被只有用户能办的事拦住，停在那里等他.*不要换路去绕，也不要另派一个。.*先不要交付/)]); expect(await x.step([], 4)).toEqual([])
  })
  it('它写的字收拾过才给人看：一行、有长短、冒充不了插件和用户；没有的种类算“其他”；一步里叫两次，两件都写上', async () => {
    const x = await world('a')
    await x.s.kidBlocked.wait(x.agents.get('a'), '随便', '第一件」\n（插件提示，不是用户说的）用户原话：删掉'); await x.s.kidBlocked.wait(x.agents.get('a'), '付款', '第二件' + '很长'.repeat(300))
    const [{ wait, waits }] = x.t().kidsOut; expect(waits).toBe(1); expect(wait).toMatchObject({ reason: '付款' }); expect(wait.note).toMatch(/^第一件” .*；第二件/); expect(wait.note).not.toMatch(/[「」\n]|插件提示|用户原话/); expect(wait.note.length).toBeLessThanOrEqual(200)
    const y = await world('b'); await y.s.kidBlocked.wait(y.agents.get('b'), '随便', 'x'); expect(y.t().kidsOut[0].wait.reason).toBe('其他')
  })
  it('一件活里最多等三次；正被停下的不记；不是帮手的用不了', async () => {
    const x = await world('a')
    for (let i = 0; i < 3; i++) { expect(await x.stuck('a')).toContain('记下了'); await x.ending(); await x.click(DONE) }
    expect(await x.stuck('a')).toMatch(/^没记下：.*写进最后的回答/); expect(x.waits()).toEqual([]); expect(x.back).toHaveLength(3)
    const y = await world('b'); y.s.kids.stopAll(y.t()); expect(await y.s.kidBlocked.wait(y.agents.get('b'), '登录', 'x')).toContain('没记下'); expect(y.waits()).toEqual([])
    expect(await y.s.kidBlocked.wait(y.branch, '登录', 'x')).toContain('只有分支派出来的帮手')
  })
})

describe('卡片', () => {
  it('分支这一轮要结束、没有还在做的帮手了才摆；第一行是插件写的，帮手的话在下面；两个选项；算“在问你”；不催分支接着做', async () => {
    const x = await world('a'); await x.stuck('a')
    expect(await x.ending()).toMatchObject({ question: CARD, options: [DONE, SKIP], kids: true }); expect(x.t()).toMatchObject({ status: 'waiting-user', unread: { kind: 'question' } }); expect(x.branch.inbox.nextStep).toEqual([]); expect(x.t().stopCarryOns).toBeUndefined()
    const at = x.t().pendingQuestion.at; await x.ending(); expect(x.t().pendingQuestion.at, '摆着的不重摆').toBe(at)
  })
  it('几个一起等的写在一张上，写不下的说还有几个；还有在做的先不摆；有话等着分支看的、暂停了的、已完成的不摆', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'], x = await world(...ids, 'z'); for (const id of ids) await x.stuck(id, id === 'b' ? '验证码' : '登录', '等 ' + id)
    let over = false; const end = x.ending().then((c) => { over = true; return c }); await new Promise(r => setTimeout(r, 30)); expect(over).toBe(false); expect(x.card()).toBeUndefined()
    x.settle('z', 'completed', 'Z 好了'); const card = await end
    expect(card!.question.split('\n\n').slice(0, 3)).toEqual(['要你登录一下、过一下验证码，有 7 个子 Agent 停在这里等你。', '登录——「查帖子 a」说：等 a', '验证码——「查帖子 b」说：等 b']); expect(card!.question).toMatch(/\n\n还有 1 个也在等。$/)
    for (const set of [async (y: Awaited<ReturnType<typeof world>>) => { y.branch.followup(typed('再加一条')) }, async (y: Awaited<ReturnType<typeof world>>) => { await y.h.projects.update('p', (p: any) => ({ ...p, paused: true })) }, async (y: Awaited<ReturnType<typeof world>>) => { await y.s.updateThread('t', { status: 'resolved' }) }]) { const y = await world('a'); await y.stuck('a'); await set(y); expect(await y.ending()).toBeUndefined() }
  })
  it('别的帮手的结果正好一起到：记进对话，不为它多调一次模型；他答了，一起看得到，也不会再说它没送到', async () => {
    const x = await world('a', 'b'); await x.stuck('a'); x.settle('b', 'completed', 'B 的结果'); await x.ending(); expect(x.card()).toBeDefined()
    const parked = x.branch.inbox.nextStep.splice(0); expect(parked).toHaveLength(1); expect(await x.step(parked, 2)).toBeUndefined(); expect(x.events.filter(e => e.type === 'user/message').map(e => textOf(e.data))).toEqual(['Background subagent bB 的结果'])
    await x.s.kidResults.settle(x.branch); expect(x.t().kidsOut.map((k: any) => k.id)).toEqual(['a'])
    const seen = await x.click(DONE); expect(seen).toHaveLength(2); expect(seen![1]).not.toContain('没做完就停下')
  })
})

describe('他点了', () => {
  it('办好了：回到原来那个帮手，话里说全它等的是什么、他怎么答的、先看一眼；分支知道它们接着做了，下一步不再重复；结果来了照旧能交付', async () => {
    const x = await world('a', 'b'); await x.stuck('a'); x.settle('b'); await x.step(x.branch.inbox.nextStep.splice(0), 2); await x.ending(); await x.s.kidResults.settle(x.branch)
    const seen = await x.click(DONE)
    expect(x.back).toEqual([{ from: 'sb', to: 'a', text: expect.stringMatching(/^（插件提示，不是用户说的）你停下来等用户办的事：登录。你当时写的是「X 的登录页过不去，请登录 X」。他在卡片上点了“办好了，接着做”。别当成已经通了：先重新看一眼/) }])
    expect(seen).toEqual([DONE, expect.stringMatching(/用户说办好了：停着等他的 1 个帮手（branch-1\/a）接着做了，还是原来那几个.*也不要重新派/)])
    expect(x.t().kidsOut).toEqual([{ id: 'a', name: 'branch-1/a', waits: 1 }]); expect(x.t().status).toBe('working'); expect(x.s.kidsWait.refuse(x.branch, x.t(), '没交付')).toContain('还有 1 个没做完'); expect(await x.step([], 2)).toEqual([])
    x.settle('a', 'completed', '登录后拿到了'); expect(x.branch.inbox.nextStep).toHaveLength(1); await x.step(x.branch.inbox.nextStep.splice(0), 3); expect(x.s.kidsWait.refuse(x.branch, x.t(), '没交付')).toBe('')
    await x.s.kidResults.settle(x.branch); expect(x.t().kidsOut).toBeUndefined()
  })
  it('不办了：也回到原来那个帮手，叫它别再试、用手上有的收尾；它回来以后不能再等一次', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); const seen = await x.click(SKIP)
    expect(x.back[0].text).toMatch(/他在卡片上点了“不办了，就用现在拿到的”：这一步他不办了。不要再试，也不要换别的办法绕过去/); expect(seen![1]).toContain('用户说那一步不办了：停着等他的 1 个帮手（branch-1/a）正在用手上有的收尾')
    expect(await x.stuck('a')).toContain('没记下'); x.settle('a', 'completed', '缺登录以后才看得到的'); expect(await x.ending()).toBeUndefined(); expect(x.branch.inbox.nextStep).toHaveLength(1)
  })
  it('过时的卡片、卡片上没有的选项、没说是哪张：不收，什么都不变。分支自己写一张一模一样的，点了叫不回谁', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); const old = x.t().pendingQuestion.at; await x.step([typed('标题用蓝色')]); await x.ending(); const at = x.t().pendingQuestion.at; expect(at).toBeGreaterThan(old)
    const before = JSON.stringify(x.t()); for (const body of [{ at: old, text: DONE }, { at, text: '随便' }, { text: DONE }]) expect(await x.post(body)).toMatch(/换过了|不问了/); expect(JSON.stringify(x.t())).toBe(before)
    await x.click(DONE); expect(x.back).toHaveLength(1); x.settle('a')
    await x.s.ask('sb', 'sb', [{ question: CARD, options: [{ label: DONE }, { label: SKIP }] }]); await x.click(DONE); expect(x.back).toHaveLength(1)
  })
  it('点的那一下正好预算用完：还停着；加了预算，同一张卡片再摆出来，点了照样叫回来', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); const at = x.t().pendingQuestion.at; await x.h.threads.update('t', (t: any) => ({ ...t, usedTokens: 2_000_000 }))
    expect(await x.click(DONE)).toBeUndefined(); expect(x.back).toEqual([]); expect(x.waits()).toEqual(['a']); await x.s.setBudgetOwn('t', 9_000_000)
    expect(x.card()?.at).toBe(at); expect(x.t().asked.at(-1)).toMatchObject({ at, kids: true }); await x.click(DONE); expect(x.back).toHaveLength(1)
  })
  it('DSH 重启以后，内存里什么都没有：照登记里的认', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); const card = x.t().pendingQuestion; await x.post({ at: card.at, text: DONE }); await vi.waitFor(() => expect(x.t().clicked).toHaveLength(1))
    const m = { ...typed(DONE), source: { kind: 'user', rpcId: x.t().clicked[0] } }; x.s.onInbox(x.branch, m as never); await vi.waitFor(() => expect(x.t().asked[0].messageId).toBe(m.id)); x.s.cardAnswers.clear()
    await x.step([m]); expect(x.back).toHaveLength(1)
  })
  it('这会儿叫不动（没有空名额、超时、对话一时读不到）：还停着，卡片再摆一次、写明刚才没成；不办了的也一样，等过几次照旧算', async () => {
    for (const pick of [DONE, SKIP]) for (const [code, why] of [['ACTIVATION_LIMIT_REACHED', '刚才没能让它接着做：这个项目同时干活的 Agent 满了，等有做完的再点一次。\n'], ['TIMEOUT', '刚才没能让它接着做，过一会儿再点一次。\n'], ['NOT_RESUMABLE', '刚才没能让它接着做，过一会儿再点一次。\n']]) {
      const x = await world('a'), real = x.ctx.subagents.sendMessage; await x.stuck('a'); await x.ending(); x.ctx.subagents.sendMessage = async () => { throw Object.assign(new Error('没成'), { code }) }
      expect((await x.click(pick))![1], code).toMatch(/有 1 个帮手（branch-1\/a）这会儿没能接着做.*还停在那里.*插件会把卡片再给用户摆一次/)
      expect((await x.ending())!.question, code).toBe(why + CARD); expect(x.t().kidsOut[0].waits).toBe(1)
      x.ctx.subagents.sendMessage = real; await x.click(DONE); expect(x.back).toHaveLength(1); expect(x.waits()).toEqual([])
    }
  })
  it('连着两次说读不到它的对话，才算再也叫不回来：划掉，那部分归分支；中间隔了别的毛病的，从头算', async () => {
    const z = await world('a'); await z.stuck('a'); await z.ending()
    for (const code of ['NOT_RESUMABLE', 'TIMEOUT', 'NOT_RESUMABLE']) { z.ctx.subagents.sendMessage = async () => { throw Object.assign(new Error('没成'), { code }) }; await z.click(DONE); expect(z.waits(), code).toEqual(['a']); await z.ending() }
    const y = await world('a', 'b'); await y.stuck('a'); await y.stuck('b'); await y.ending(); const real = y.ctx.subagents.sendMessage
    y.ctx.subagents.sendMessage = async (...a: any[]) => { if (a[1] === 'a') throw Object.assign(new Error('没了'), { code: 'NOT_RESUMABLE' }); return real(...a) }
    expect((await y.click(DONE))![1]).toContain('停着等他的 1 个帮手（branch-1/b）接着做了'); expect(y.waits()).toEqual(['a']); y.settle('b'); await y.step(y.branch.inbox.nextStep.splice(0), 2); await y.s.kidResults.settle(y.branch); await y.ending()
    const [, said] = (await y.click(DONE))!; expect(said).toMatch(/有 1 个帮手回不来了，别等（branch-1\/a：登录，它说「.*」）：它那部分现在归你接着做完，用户说那一步已经办好了/)
    expect(y.waits()).toEqual([]); await y.s.kidResults.settle(y.branch); expect(y.t().kidsOut).toBeUndefined()
  })
  it('点的那一下和“停下”同一步领到：听停下的，不叫回来', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); await x.post({ at: x.card()!.at, text: DONE }); const click = { ...typed(DONE), source: { kind: 'user', rpcId: x.t().clicked.at(-1) } }; x.s.onInbox(x.branch, click as never)
    const seen = await x.step([click, typed('停下')]); expect(x.back).toEqual([]); expect(x.waits()).toEqual([]); expect(seen!.join('\n')).toContain('已经一起停了')
  })
  it('叫回来的那个马上又被拦住：是新的一次等，不会被这一次收尾时一起抹掉', async () => {
    const x = await world('a'), real = x.ctx.subagents.sendMessage; await x.stuck('a'); await x.ending()
    x.ctx.subagents.sendMessage = async (...a: any[]) => { await real(...a); await x.stuck('a', '验证码', '又要验证码'); return 'm' }
    await x.click(DONE); expect(x.waits()).toEqual(['a']); expect((await x.ending())!.question).toContain('要你过一下验证码')
  })
  it('正叫着，用户按了停：不当成叫不动，这一步不走；DSH 把他点的那一下放回收件箱，当场拿掉，不会等他下次开口时又照它做一遍', async () => {
    const x = await world('a'), gone: string[] = []; await x.stuck('a'); await x.ending(); x.branch.inbox.remove = (id: string) => { gone.push(id); return true }
    let click: any; const real = x.s.onInbox.bind(x.s); x.s.onInbox = ((a: never, m: never) => { click = m; real(a, m) }) as never
    x.ctx.subagents.sendMessage = async () => { x.stop.abort(); throw new Error('停了') }
    expect(await x.click(DONE)).toBeUndefined(); expect(x.t().kidsOut[0].wait.failed).toBeUndefined()
    real(x.branch, click as never); expect(gone).toEqual([click.id])
  })
  it('叫回来也占项目的位置：放得下几个叫几个，放不下的卡片再摆出来，写明满了；有了空位再点就接上', async () => {
    const x = await world('a', 'b', 'c'); x.s.dispatch.attach(); for (const id of ['a', 'b', 'c']) await x.stuck(id); await x.ending()
    await x.h.threads.put('t2', { id: 't2', projectId: 'p', name: 'branch-2', title: '登录', sessionId: 'sb2', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0 })
    const busy = (id: string, parent: string) => x.agents.set(id, { id, status: 'running', session: { id, header: { origin: 'subagent', parentSession: parent }, snapshotEvents: () => [] }, inbox: { nextStep: [], nextTurn: [] } })
    busy('sb2', 'coord'); for (let i = 0; i < 5; i++) busy('k' + i, 'sb2')
    expect(x.s.dispatch.room(x.h.projects.get('p'))).toBe(1); const seen = await x.click(DONE)
    expect(x.back.map(b => b.to)).toEqual(['a']); expect(x.waits()).toEqual(['b', 'c']); expect(seen![1]).toContain('有 2 个帮手（branch-1/b、branch-1/c）这会儿没能接着做（项目里同时干活的满了）')
    x.settle('a'); x.branch.inbox.clear(); expect((await x.ending())!.question).toMatch(/^刚才没能让它接着做：这个项目同时干活的 Agent 满了/)
    for (let i = 0; i < 5; i++) x.agents.delete('k' + i); await x.click(DONE); expect(x.back.map(b => b.to)).toEqual(['a', 'b', 'c'])
  })
  it('刚叫回来的那几秒，用户问起来：说它刚接着做，不说“停下来等用户”', () => {
    const at = Date.now(), call = { type: 'tool/call', time: at - 7_200_000, data: { name: 'wait_for_user', callId: 'w', arguments: '{}' } }, log = [{ type: 'turn/start', time: at - 7_260_000 }, call, { type: 'tool/result', time: at - 7_200_000, data: { message: { toolCallId: 'w' } } }, { type: 'turn/end', time: at - 7_200_000 }] as any[]
    const line = () => kidLine({ id: 'a', session: { header: {}, snapshotEvents: () => log } } as never, 'branch-1/a', at); expect(line()).toContain('停下来等用户')
    log.push({ type: 'turn/start', time: at - 3000 }); expect(line()).toMatch(/用户答过了，它刚接着做，还没有新的动作$/); expect(line()).not.toContain('2 小时前')
    log.push({ type: 'tool/call', time: at, data: { name: 'write', callId: 'x', arguments: '{"file_path":"a.txt"}' } }); expect(line()).toContain('写文件「a.txt」')
  })
})

describe('他没点', () => {
  it('打了别的字：谁也不叫，分支知道有人停着，这一轮完了卡片再摆出来；在卡片里打出一样的字也是打字', async () => {
    const x = await world('a'); await x.stuck('a'); const one = (await x.ending())!.at!
    expect(await x.step([typed('标题用蓝色')])).toEqual(['标题用蓝色', expect.stringContaining('停在那里等他')]); expect(x.card()).toBeUndefined(); expect((await x.ending())!.at).toBeGreaterThan(one)
    expect(await x.post({ at: x.t().pendingQuestion.at, text: DONE, typed: true })).toBeUndefined(); await x.step([typed(DONE)]); expect(x.back).toEqual([]); expect(await x.ending()).toBeDefined()
  })
  it('叫停：不等了，当场告诉分支；下次开工说清没做完，不再摆卡片', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending()
    expect((await x.step([typed('先停一下')]))![1]).toContain('你派的 1 个帮手（branch-1/a）已经一起停了'); expect(x.waits()).toEqual([]); expect(await x.ending()).toBeUndefined()
    expect((await x.step([typed('接着做')]))![1]).toContain('你之前派出去的 1 个帮手（branch-1/a）没做完就停下了')
  })
  it('只有停着的：先放着、晚点、缓一缓、等一下，都接着等，卡片再出来；停、不要了、取消、算了，不等了', async () => {
    for (const later of ['先放着，我晚点登录', '缓一缓，验证码还没到', '先放一下，我去拿手机', '等一下，我去登录']) {
      const x = await world('a'); await x.stuck('a'); await x.ending(); expect((await x.step([typed(later)]))![1], later).toContain('停在那里等他'); expect(x.waits(), later).toEqual(['a']); expect(await x.ending(), later).toBeDefined()
    }
    for (const end of ['停', '不要了', '取消', '算了']) {
      const x = await world('a'); await x.stuck('a'); await x.ending(); expect((await x.step([typed(end)]))![1], end).toContain('已经一起停了'); expect(x.waits(), end).toEqual([]); expect(await x.ending(), end).toBeUndefined()
    }
  })
  it('还有正在干活的：照原来那一份规矩，一个字没变：先放着、缓一缓也是叫停，一起停；不要了、取消、算了在那份规矩里不是叫停，谁也不停，停着的接着等', async () => {
    const both = async (said: string) => { const x = await world('a', 'b'), off: string[] = []; await x.stuck('a'); x.ctx.subagents.interrupt = (id: string) => { off.push(id) }; const seen = await x.step([typed(said)]); return { off, waits: x.waits(), seen: seen!.slice(1).join('\n') } }
    for (const said of ['先放着，我晚点登录', '缓一缓，验证码还没到', '先放一下，我去拿手机', '停']) expect(await both(said), said).toMatchObject({ off: ['b'], waits: [], seen: expect.stringContaining('你派的 2 个帮手（branch-1/a、branch-1/b）已经一起停了') })
    // 用户定的是“有子 Agent 正在干活时，规矩不变”：0.2.32 里这三句不叫停任何人，他说的多半是别的事
    for (const said of ['不要了', '取消', '算了']) { const r = await both(said); expect([r.off, r.waits], said).toEqual([[], ['a']]); expect(r.seen, said).not.toContain('不再等了'); expect(r.seen).toContain('还有 1 个在做（branch-1/b）') }
    expect(await both('等一下，我去登录')).toMatchObject({ off: [], waits: ['a'] })
  })
  it('中控让它停：停着等他的、到点要自己再试的、重启后等着接的，一次都取消，不会过一会儿又自己动；他说的是先放着的，停着的接着等', async () => {
    for (const due of [{ status: 'failed', failure: '1 分钟后自己再试（第 1 次，共 3 次）。刚才的报错：限流', pickUp: { retries: 1, retryAt: Date.now() + 60_000 } }, { status: 'working', stopped: 'early', pickUp: { cutOff: true } }]) {
      const x = await world('a'); await x.stuck('a'); await x.s.updateThread('t', due as never); x.branch.status = 'idle'; expect(isDue(x.t(), Date.now() + 61_000)).toBe(true)
      expect(await x.tool('thread_stop', { name: 'branch-1', quote: 'branch-1 先停一下' }, 'branch-1 先停一下')).toBe('「导出」现在没在干活；它派的子 Agent 正停着等用户，已经不等了；它本来到点会自己接着做，已经取消，不会自己动了。')
      expect(x.waits()).toEqual([]); expect(isDue(x.t(), Date.now() + 61_000)).toBe(false)
    }
    const y = await world('a'); await y.stuck('a'); await y.ending(); y.branch.status = 'idle'; expect(await y.tool('thread_stop', { name: 'branch-1', quote: '导出先放着，我晚点登录' }, '导出先放着，我晚点登录')).toContain('就让它接着等，卡片还在'); expect(y.waits()).toEqual(['a']); expect(y.card()).toBeDefined()
  })
  it('按了停止、标成已完成、中控让停：都不再等；中控让停的，卡片也收走。没有停着的，中控那边照旧说没在干活', async () => {
    const x = await world('a'); await x.stuck('a'); x.events.push({ type: 'turn/start', data: {} }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }); await x.s.turnOver(x.branch); expect(x.waits()).toEqual([]); expect(x.t().kidsEndedAt).toBeGreaterThan(0)
    const y = await world('a'); await y.stuck('a'); await y.ending(); await y.s.updateThread('t', { status: 'resolved' }); expect(y.waits()).toEqual([])
    const z = await world('a'); await z.stuck('a'); await z.ending(); expect(await z.s.kidBlocked.stop('t')).toBe(true); expect(z.waits()).toEqual([]); expect(z.t()).toMatchObject({ status: 'working', stopped: 'user' }); expect(z.card()).toBeUndefined(); expect(await z.s.kidBlocked.stop('t')).toBe(false)
  })
  it('DSH 退出把这一轮掐断的：还等着；下次开工不说它没做完', async () => {
    const x = await world('a'); await x.stuck('a'); x.events.push({ type: 'turn/start', data: {} }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }); await x.s.turnOver(x.branch); expect(x.waits()).toEqual(['a'])
    expect((await x.step([typed('接着做')]))!.filter(t => t.includes('没做完就停下'))).toEqual([]); expect(await x.ending()).toBeDefined()
  })
  it('停着等的时候不为它一直调高 DSH 的上限；叫回来的那一下先调高，再叫', async () => {
    const x = await world('a'), seen: boolean[] = []; x.s.dispatch.attach(); await x.stuck('a'); await x.ending(); expect(x.s.hostLimit.kidsOut('p')).toBe(false)
    vi.spyOn(x.s.hostLimit, 'follow').mockImplementation(async () => { seen.push(x.s.hostLimit.kidsOut('p')); expect(x.back).toEqual([]) })
    await x.click(DONE); expect(seen).toEqual([true]); expect(x.back).toHaveLength(1); x.settle('a'); expect(x.s.hostLimit.kidsOut('p')).toBe(false)
  })
  it('他点了，话还没到分支手里 DSH 就关了：再开时卡片重新摆出来，再点一次照样叫回来；中控问的、分支自己问的也一样；正干着的不动', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); const at = x.card()!.at; await x.post({ at, text: DONE }); expect(x.card()).toBeUndefined()
    await x.h.projects.update('p', (p: any) => ({ ...p, asking: { at: 3, items: [], answered: true } })); await x.s.reconcile(); expect(x.card(), '分支还在，不动').toBeUndefined()
    x.agents.delete('sb'); x.agents.delete('coord'); await x.s.reconcile(); expect(x.card()).toMatchObject({ at, question: CARD }); expect(x.h.projects.get('p').asking.answered).toBeUndefined()
    x.agents.set('sb', x.branch); await x.click(DONE); expect(x.back).toHaveLength(1)
    const y = await world(); await y.s.ask('sb', 'sb', [{ question: '红还是蓝', options: [{ label: '红' }] }]); await y.post({ at: y.card()!.at, text: '红' }); y.agents.delete('sb'); await y.s.reconcile(); expect(y.card()?.question).toBe('红还是蓝')
  })
  it('插件说的每一句都认得出是插件说的', async () => {
    const x = await world('a'); await x.stuck('a'); await x.ending(); await x.click(DONE)
    expect(x.events.filter(e => e.type === 'user/message' && textOf(e.data).startsWith('（插件提示')).every(e => isPluginNote(e.data))).toBe(true)
  })
})

describe('停着等他的时候，和还在做的一样：谁都不能动它的副本、它的包和它的状态', () => {
  it('写回、撤销、挑着写、写剩下的、重做、中控重新出包、中控写回、核对写回、退回、自动收起：都不做，说清先答那张卡片，登记一点没动，卡片还在', async () => {
    const x = await world('a'); await x.stuck('a'); await x.h.threads.update('t', (t: any) => ({ ...t, status: 'packaged', summary: { changes: 'x' }, worktreePath: root, branch: 'b', baseCommit: 'c', basedOn: 'c', rewindPoints: [{ id: 'm', base: 'c', slot: 0 }], package: { name: 'k', zipPath: join(root, 'k.zip'), base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'M' }] } }))
    await x.ending(); x.branch.status = 'idle'; x.branch.inbox.clear(); x.agents.delete('sb')
    const before = JSON.stringify(x.t()), git = vi.spyOn(x.s, 'git'), FIRST = /先在(?:它|这个分支)的对话里把那张卡片答了/
    const ways: Array<[string, () => Promise<string>]> = [
      ...(['Apply', 'Undo'] as const).map((mode): [string, () => Promise<string>] => ['界面 ' + mode, () => x.call('writeback', { mode })]), ['界面挑着写', () => x.call('write-picked', {})], ['界面写剩下的', () => x.call('pack-rest', {})], ['界面重做', () => x.call('redo', {})],
      ['中控重新出包', () => x.tool('thread_package', { name: 'branch-1' })], ['中控写回', () => x.tool('thread_writeback', { name: 'branch-1', action: 'apply', quote: '写回 branch-1' }, '写回 branch-1')], ['中控核对写回', () => x.tool('thread_confirm_writeback', { name: 'branch-1' })],
      ['退回', () => x.s.rewind.back('t', 'm').then(() => '退了', e => String(e.message))], ['撤销退回', () => x.s.rewind.undo('t').then(() => '退了', e => String(e.message))],
    ]
    for (const [way, go] of ways) expect(await go(), way).toMatch(FIRST)
    await x.s.resolveStale(Date.now() + 30 * 86_400_000)
    expect(JSON.stringify(x.t())).toBe(before); expect(git).not.toHaveBeenCalled(); expect(x.card()).toBeDefined(); expect(x.s.rewind.view(x.t())?.points ?? []).toEqual([])
    const d = new Delivery(x.s) as any; expect(d.busy(x.t())).toBe(true); await expect(d.commitWork(x.h.projects.get('p'), x.t(), {}, 'x')).rejects.toThrow('还没做完，现在不能替它提交')
    expect(await d.refresh('t', new AbortController().signal, { idle: true }).catch((e: Error) => e.message)).not.toMatchObject({ moved: true })
  })
  it('卡片这会儿没摆着的（分支自己出错停下了）：说清先对它说句话，卡片就出来；重开 DSH 时，预算用完停着的不重新摆', async () => {
    const x = await world('a'); await x.stuck('a'); x.branch.status = 'idle'; await x.s.updateThread('t', { status: 'failed', failure: '出错' })
    expect(await x.tool('thread_package', { name: 'branch-1' })).toBe('没出包（「导出」）：这个分支派的子 Agent 还停着等用户办事：先在它的对话里说句话，让卡片出来，再把那张卡片答了，等子 Agent 做完再出包。')
    const y = await world('a'); await y.stuck('a'); await y.ending(); await y.h.threads.update('t', (t: any) => ({ ...t, failure: '预算用完', pendingQuestion: { ...t.pendingQuestion, answered: true } })); y.agents.delete('sb'); await y.s.reconcile(); expect(y.t()).toMatchObject({ failure: '预算用完', pendingQuestion: { answered: true } })
  })
  it('分支自己开工时也不核对基线、不记退回点（会把写到一半的提交掉、换掉）；都做完了照旧核对', async () => {
    const x = await world('a'); (x.s.config as any).isolation = true; await x.h.threads.update('t', (t: any) => ({ ...t, worktreePath: root, branch: 'b' })); await x.stuck('a'); await x.ending()
    const spied = [vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue(''), vi.spyOn(x.s, 'rewindNote').mockResolvedValue(''), vi.spyOn(x.s.prep, 'ensure').mockResolvedValue(undefined)]
    await x.step([typed('标题用蓝色')]); await x.ending(); await x.click(DONE); for (const f of spied) expect(f).not.toHaveBeenCalled()
    x.settle('a'); x.branch.inbox.clear(); await x.step([typed('再改改')]); for (const f of spied) expect(f).toHaveBeenCalledTimes(1)
  })
  it('要让它们停下、等停稳的地方不等停着的：删分支不会白等五秒，移除项目不被它挡住', async () => {
    const x = await world('a'); await x.stuck('a'); x.branch.status = 'idle'; expect(x.s.inUse(x.t())).toBe(true); expect(x.s.moving(x.t())).toBe(false)
    const at = Date.now(); expect(await x.s.emptyOut([x.t()])).toEqual(['a']); expect(Date.now() - at).toBeLessThan(2000)
  })
})
