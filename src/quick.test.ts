/** 干活时发消息：先马上回一句、长命令转后台、中控固定最低思考档。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hooksFor } from './hooks.js'
import { TIDY_SUMMARY, TIDY_TEXT } from './memory-tidy.js'
import { Nudge } from './nudge.js'
import { lowestEffort } from './orchestrate.js'
import { PICK_UP_TEXT } from './pickup.js'
import { CALL_PREFIX } from './asks.js'
import { answerKind, askText, noteText, pluginNote, QuickReplies, wantsQuickReply, wholeSteps, type Arrival, type QuickReply } from './quick.js'
import { registerRoutes } from './routes.js'
import { RELAY_PREFIX, REPORT_PREFIX, TASK_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const text = (role: string, t: string) => ({ role, content: [{ type: 'text', text: t }] })
const call = { role: 'assistant', content: [{ type: 'text', text: '我跑一下测试' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"npm test"}' }] }
/** 用户从输入框发的一条（DSH 记的样子：来源 user，带着那一次的 rpcId） */
const typed = (id: string, said = '把标题改成蓝色', rpcId = 'rpc-' + id) => ({ id, role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text: said }] })
/** 别的 Agent 发来的一条，照 DSH 的样子：前面多一块“Agent … sent a message: ” */
const agentSaid = (said: string) => ({ id: 'a1', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message: ' }, { type: 'text', text: said }] })
/** DSH 自己放进对话的一条 */
const fromHost = (kind: string) => ({ id: 'h1', role: 'user', source: { kind }, content: [{ type: 'text', text: 'The working directory changed.' }] })

describe('先马上回一句', () => {
  const setup = (chunks: unknown[], ms = 0) => {
    const asked: any[] = [], saved: QuickReply[] = []
    const llm = { stream: async function* (o: any) { asked.push(o); for (const c of chunks) { if (ms) await sleep(ms); if (o.signal.aborted) return; yield c } } }
    const agent: any = { id: 'a', session: { id: 'a', deriveMessages: () => [text('user', '修 bug'), call], requestHeader: () => ({ tools: [{ name: 'pwsh' }] }) } }
    const q = new QuickReplies({ get: () => llm } as never, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'off' }), async (_id, r) => { saved.push(r) })
    return { q, agent, asked, saved }
  }
  const message = { id: 'm1', content: [{ type: 'text', text: '做到哪了？' }] }
  it('带着同一段对话去问，半截的工具调用不带进去；说完存下来，并告诉干活那条线已经答过什么', async () => {
    const x = setup([{ type: 'text-delta', text: '正在跑测试，' }, { type: 'text-delta', text: '还没出结果。' }, { type: 'finish', reason: { kind: 'stop' } }])
    x.q.start(x.agent, message); x.q.start(x.agent, message); await sleep(10)
    expect(x.asked).toHaveLength(1)
    expect(x.asked[0].messages).toHaveLength(2); expect(x.asked[0].messages[1].content[0].text).toContain('npm test'); expect(x.asked[0].tools).toEqual([{ name: 'pwsh' }])
    expect(x.saved).toMatchObject([{ messageId: 'm1', text: '正在跑测试，还没出结果。', done: true }])
    const notes: any[] = await x.q.settle('a', [message])
    expect(notes).toHaveLength(1); expect(notes[0].content[0].text).toBe(noteText(x.saved[0])); expect(x.q.listFor('a')).toEqual([])
  })
  it('没回成就当没这回事：不存、不插话、不影响干活', async () => {
    const x = setup([{ type: 'finish', reason: { kind: 'error', failure: { message: '额度没了' } } }])
    x.q.start(x.agent, message); await sleep(10)
    expect(x.saved).toEqual([]); expect(await x.q.settle('a', [message])).toEqual([]); expect(x.q.listFor('a')).toEqual([])
  })
  it('干活那条线先看到了、这边一个字还没有：不等，作罢', async () => {
    const x = setup([{ type: 'text-delta', text: '太晚了' }], 1800)
    x.q.start(x.agent, message)
    expect(await x.q.settle('a', [message])).toEqual([]); await sleep(500); expect(x.saved).toEqual([])
  })
  it('刚问过问题、用户多半还没看到：写明白，免得把他的话当成回答', async () => {
    const x = setup([{ type: 'text-delta', text: '好' }, { type: 'finish', reason: { kind: 'stop' } }])
    x.q.askedOf = () => 'TXT 叫什么名字？'
    x.q.start(x.agent, { id: 'm2', content: [{ type: 'text', text: '注意，是这个 闫' }] }); await sleep(10)
    const ask = x.asked[0].messages.at(-1).content[0].text
    expect(ask).toContain('你几秒前刚问了用户「TXT 叫什么名字？」'); expect(ask).toContain('多半是在改他前面那句话里写错的地方')
  })
  it('对话都完整时原样带上', () => { expect(wholeSteps([text('user', 'x'), call, { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1' }] }]).messages).toHaveLength(3) })
})

describe('长命令转后台', () => {
  const jobs = () => { const calls: number[] = []; return { calls, wait: (_id: string, ms: number): Promise<{ status?: string }> => { calls.push(ms); return ms === 1 ? Promise.resolve({ status: 'running' }) : sleep(200).then(() => ({ status: 'completed' })) } } }
  it('消息到了就提前结束等待；没消息、别人的对话都照旧；卸下后还原', async () => {
    const n = new Nudge(), j = jobs(), original = j.wait, off = n.attach(j, id => id === 'mine', 10)
    const mine = (j.wait as any)('x', 60_000, 'mine'), other = (j.wait as any)('y', 60_000, 'other')
    n.wake('mine'); n.wake('other')
    expect((await mine).status).toBe('running'); expect((await other).status).toBe('completed'); expect(j.calls).toEqual([60_000, 60_000, 1])
    off(); expect(j.wait).toBe(original)
  })
  it('接口没有了就不接管', () => { expect(() => new Nudge().attach({} as never, () => true)()).not.toThrow() })
})

it('中控的思考强度取最低的一档', () => {
  expect(lowestEffort(['off', 'low', 'high', 'max'])).toBe('low'); expect(lowestEffort(['minimal', 'low'])).toBe('minimal'); expect(lowestEffort(['high', 'max'])).toBe('high'); expect(lowestEffort(['off'])).toBe('')
})

it('闲着时来的消息：不说成“正在干活”，免得它把以前做完的事又当成没做完的；只说这一条', () => {
  const idle = askText('检查一下项目文件夹', '', 0, '', true), busy = askText('检查一下项目文件夹', 'pwsh x')
  expect(idle).toContain('你现在闲着'); expect(idle).not.toContain('在你干活时'); expect(busy).toContain('在你干活时')
  for (const text of [idle, busy]) expect(text).toContain('前面做过的、提过的不要带进来')
  const reply = { messageId: 'm', said: '检查一下', text: '好', at: '', done: true }
  expect(noteText({ ...reply, idle: true })).toContain('还在核对最新基线'); expect(noteText(reply)).toContain('你正在干活')
})

describe('哪种消息先回一句：只回用户刚在输入框里亲手打的新要求', () => {
  /** 它一分钟前问了个问题，还没人答 */
  const asking = { askedAt: 100_000 }
  const note = (said: string) => pluginNote(said, '插件提示') as never
  const rows: Array<[string, Parameters<typeof wantsQuickReply>[0], Arrival, boolean]> = [
    ['用户在输入框里新打的一句', typed('m1'), {}, true],
    ['用户改了之前发的一条（改后的是重新送进来的）', typed('m1'), { edited: true }, true],
    ['它正问着，问题刚出来几秒这句就到了：他还没看到问题，不是回答', typed('m1'), { ...asking, arrivedAt: 101_000 }, true],
    ['它正问着，这句是提问之前发的、一直排着队', typed('m1'), { ...asking, arrivedAt: 90_000 }, true],
    ['它正问着，他回头改了之前的一条：不是回答', typed('m1'), { ...asking, arrivedAt: 400_000, edited: true }, true],
    ['它正问着，问题摆出来一会儿以后在输入框里答的', typed('m1', '用第二种'), { ...asking, arrivedAt: 160_000 }, false],
    ['它正问着，这句什么时候到的不知道（到了以后 DSH 重启过）：照回答算', typed('m1', '用第二种'), asking, false],
    ['问题还摆着，它却正干着别的活（中控转来了话、主线变了）：他在输入框里打的这句照回，不然不知道收没收到', typed('m1', '顺便把标题也改了'), { ...asking, arrivedAt: 160_000, working: true }, true],
    ['它正干着别的活时在卡片上答的：仍然不回', typed('m1', '做一组问答卡片'), { ...asking, carded: true, working: true }, false],
    ['在卡片上点的选项：这次运行里记着', typed('m1', '做一组问答卡片'), { carded: true }, false],
    ['在卡片上点的选项：DSH 重启过，只剩登记里存的 clicked', typed('m1', '做一组问答卡片', 'click-2'), { clicked: ['click-1', 'click-2'] }, false],
    ['在卡片里自己打的字：这次运行里记着', typed('m1', '都不要，改成表格'), { carded: true }, false],
    ['在卡片里自己打的字：DSH 重启过，只剩登记里记的“回答是哪条消息”', typed('m9', '都不要，改成表格'), { asked: [{}, { messageId: 'm9' }] }, false],
    ['几个问题一张卡片一起答的', typed('m1', '> 做成哪种？\n问答卡片\n\n> 要不要封面？\n要', 'click-3'), { clicked: ['click-3'] }, false],
    ['会弹“派不派帮手”卡片的一句（客气地问能不能派几个）：卡片就是回话，不先答应下来', typed('m1', '能不能派 5 个子 agent 去做'), { willAsk: true }, false],
    ['它正干着活时来的、会弹卡片的也一样', typed('m1', '能不能派 5 个子 agent 去做'), { willAsk: true, working: true }, false],
    ['在插件弹的“派不派帮手”卡片上点的', typed('m1', '派 5 个', 'click-4'), { clicked: ['click-4'] }, false],
    ['点了草稿卡片底部的一条：点出来的，不是打的字', typed('m1', '补充明确的验收标准', 'draft-pick:d1:0'), { clicked: ['draft-pick:d1:0'] }, false],
    ['点了草稿卡片底部的一条，它正干着别的活、登记里也已经记不下这一次了：仍然不回', typed('m1', '补充明确的验收标准', 'draft-pick:d1:0'), { carded: true, working: true }, false],
    ['卡片上答了以后又在输入框里打的一句（问题已经答过）', typed('m2'), { clicked: ['click-1'], asked: [{ messageId: 'm1' }] }, true],
    ['讨论串换到工作仓库时，插件替他重新送过去的旧话', typed('m1'), { resent: true }, false],
    ['来源写着 user、却不是从输入框发的（没有 rpcId）', { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '改成蓝色' }] }, {}, false],
    ['DSH 开了分享时来客发的', { id: 'm1', source: { kind: 'user', rpcId: 'r1', principal: { kind: 'share-viewer' } }, content: [{ type: 'text', text: '改成蓝色' }] } as never, {}, false],
    ['只有图片、文件，没有文字', { id: 'm1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'image' }] }, {}, false],
    ['没有编号的', { source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '改成蓝色' }] }, {}, false],
    ['DSH 的“重试”（一条空消息）', { id: 'm1', source: { kind: 'retry', rpcId: 'r1' }, content: [] }, {}, false],
    ['用户点了“接着做”（话是经中控发给分支的）', agentSaid(TASK_PREFIX + '用户点了“接着做”。先看清单和任务书还差什么，做完并验证，再交付。'), {}, false],
    ['出错后到点自己再试、DSH 重启后自己接上', agentSaid(TASK_PREFIX + PICK_UP_TEXT), {}, false],
    ['没交付就要停下，插件让它接着做的那句', note('（插件提示，不是用户说的）你还没交付就要停下了。'), {}, false],
    ['插件的其他提示（已核对最新基线、已经先回了一句……）', note('（插件提示，不是用户说的）没有了：ABC.docx'), {}, false],
    ['用户在“记忆”页点了“让中控整理”：点出来的，不是打的字', pluginNote(TIDY_TEXT, TIDY_SUMMARY) as never, {}, false],
    ['插件的提示，DSH 0.3 以前的写法', { id: 'n1', source: { kind: 'plugin', plugin: 'tercet-dsh', form: 'notice' }, content: [{ type: 'text', text: '（插件提示，不是用户说的）……' }] } as never, {}, false],
    ['中控开分支时的第一条任务、后来的安排', agentSaid(TASK_PREFIX + '做导出'), {}, false],
    ['中控转来的用户原话', agentSaid(RELAY_PREFIX + '用户原话（照抄）：\n改成蓝色'), {}, false],
    ['叫它起来答别的分支一句问话的那一声（asks.ts）', agentSaid(CALL_PREFIX + '（叫你）#a-1'), {}, false],
    ['中控转来的“主线变了”', agentSaid(RELAY_PREFIX + '主线变了：分支 branch-2 的改动已经写回主线。'), {}, false],
    ['分支给中控的回报', agentSaid(REPORT_PREFIX + 'branch-1 做完了，写回包已出好'), {}, false],
    ['定时的', fromHost('schedule'), {}, false],
    ...['subagent-settled', 'working-directory', 'runtime-context', 'repeat-tool-reminder', 'todo-reminder', 'tool-jobs', 'tool-registry', 'model-selection', 'session-auto-resume', 'team-message', 'user-question-reply']
      .map(kind => [`DSH 自己放进去的（${kind}）`, fromHost(kind), {}, false] as [string, Parameters<typeof wantsQuickReply>[0], Arrival, boolean]),
    ['项目关掉了“先回一句”，或者暂停了：新打的也不回', typed('m1'), { off: true }, false],
  ]
  it.each(rows)('%s', (_kind, message, known, reply) => { expect(wantsQuickReply(message, known)).toBe(reply) })
  it('不是用户亲手打的，登记里再怎么记也不回', () => {
    const everything: Arrival = { ...asking, arrivedAt: 101_000, edited: true }
    for (const m of [agentSaid(TASK_PREFIX + '做导出'), note('（插件提示，不是用户说的）……'), fromHost('schedule'), fromHost('subagent-settled')]) expect(wantsQuickReply(m, everything)).toBe(false)
  })
  it('是不是在回答问题只有一份规矩：卡片上答的不看先后；输入框里发的看它什么时候到的', () => {
    const m = typed('m1')
    expect(answerKind(m, {})).toBe('')
    expect(answerKind(m, { ...asking, arrivedAt: 104_999 })).toBe('early'); expect(answerKind(m, { ...asking, arrivedAt: 105_000 })).toBe('answer')
    expect(answerKind(m, { ...asking, arrivedAt: 400_000, edited: true })).toBe('early'); expect(answerKind(m, asking)).toBe('answer')
    // 卡片上答的：刚问完就点了也是回答；后面又问了新的也不改
    for (const known of [{ carded: true }, { clicked: ['rpc-m1'] }, { asked: [{ messageId: 'm1' }] }]) expect(answerKind(m, { ...known, ...asking, arrivedAt: 100_001 })).toBe('card')
    expect(answerKind(agentSaid(RELAY_PREFIX + '用户原话（照抄）：\n用第二种'), asking)).toBe('')
  })
})

describe('先回一句：两处都走同一份规矩（干活时到的、开工核对基线慢了的）', () => {
  const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
  const signal = new AbortController().signal
  const enter = (messages: unknown[]) => async () => ({ kind: 'enter', messages })
  const items = [{ question: '做成哪种？', options: [{ label: '做一组问答卡片' }, { label: '做成表格' }] }]
  /** 分支一分钟前问了用户、还在等 */
  const waiting = (at: number) => ({ status: 'waiting-user', pendingQuestion: { question: '做成哪种？', options: ['做一组问答卡片', '做成表格'], at, items }, asked: [{ at, items }] })
  let root = ''
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-quick-')) })
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

  /** 一个项目、一个分支。open() 相当于 DSH 启动一次：登记是存下来的那一份，插件这次运行里记的从头开始。 */
  async function world() {
    const h = fakeHost(root), inbox: any[] = []
    const agents: Record<string, any> = {
      coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } },
      sb: { id: 'sb', ctx: {}, status: 'idle', session: { id: 'sb', header: {}, snapshotEvents: () => [], deriveMessages: () => [] } },
    }
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '问答卡片', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: new Date().toISOString(), createdAt: 'x', usedTokens: 0, budgetTokens: 1000 })
    const open = () => {
      const asks: string[] = [], routes = new Map<string, (r: Request) => Promise<Response>>()
      const llm = { stream: async function* (o: any) { asks.push(o.messages.at(-1).content[0].text); yield { type: 'text-delta', text: '好' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
      /** DSH 把输入框（或卡片）来的话放进那个对话的收件箱，并通知插件 */
      const deliver = (to: string, r: { requestId: string; content: unknown[] }) => { const m = { id: 'msg' + (inbox.length + 1), role: 'user', source: { kind: 'user', rpcId: r.requestId }, content: r.content }; inbox.push(m); s.onInbox(agents[to], m as never) }
      const controller = { create: async () => { agents.next = { id: 'next', ctx: {}, status: 'running', session: { id: 'next', header: { cwd: root }, snapshotEvents: () => [] } }; return { sessionId: 'next' } }, prompt: async (r: any) => { deliver(r.sessionId, r) } }
      const ctx: any = {
        ...h.ctx, agents: { get: (id: string) => agents[id] }, get: (n: string) => n === 'llm' ? llm : n === 'sessionController' ? controller : undefined,
        subagents: { ...h.ctx.subagents, prompt: async (r: any) => { deliver(r.childSessionId, r) } },
        inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } } }),
      }
      const s = new ThreadsService(ctx, config, h.projects, h.threads)
      registerRoutes(ctx, s)
      const answer = async (body: object) => (await routes.get('/api/tercet-dsh/answer')!(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>
      return { s, answer, asks, started: vi.spyOn(s.quick, 'start'), preStep: hooksFor(ctx, s).preStep }
    }
    return { h, agents, inbox, open }
  }
  /** 开工先核对基线，这一次慢（DSH 刚重启后的头一轮就是这样）；during 是核对的那几秒里发生的事 */
  const slowBaseline = (s: ThreadsService, during: () => unknown = () => undefined) => { s.refreshBaseline = (async (_t: unknown, _s: unknown, slow: () => void) => { slow(); await during(); return '' }) as never }

  it('重启 DSH 以后在卡片上点了选项：不当成新要求先回一句，这一轮照常开始（用户日志里 20:09 那一次）', async () => {
    const w = await world(), at = Date.now() - 60_000
    await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(at) }))
    const { s, answer, started, preStep } = w.open()
    expect(await answer({ session: 'sb', text: '做一组问答卡片', at, answers: ['做一组问答卡片'] })).toEqual({ ok: true })
    const [clicked] = w.inbox
    slowBaseline(s); w.agents.sb.status = 'running'
    expect(await preStep({ agent: w.agents.sb, signal, turn: 1, step: 1, messages: [clicked] } as never, enter([clicked]))).toEqual({ kind: 'enter', messages: [clicked] })
    expect(started).not.toHaveBeenCalled()
    // 别的一样没少：问题收走了，分支回到干活，回答记在那一次提问上
    const t = w.h.threads.get('t')
    expect(t).toMatchObject({ status: 'working', clicked: [clicked.source.rpcId], asked: [{ at, answers: ['做一组问答卡片'], messageId: clicked.id }] }); expect(t.pendingQuestion).toBeUndefined()
  })

  it('答完还没读到就退出了 DSH、重开以后才读到：这次运行里什么都没记，照登记里存的也认得出是回答', async () => {
    // 点的选项；点的选项、但退出前没来得及记下“回答是哪条消息”（登记里只有 clicked）；在卡片里自己打的字（登记里只有“回答是哪条消息”）
    for (const [n, body] of [{ text: '做一组问答卡片' }, { text: '做一组问答卡片' }, { text: '都不要，改成表格', typed: true }].entries()) {
      const w = await world(), at = Date.now() - 60_000
      await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(at) }))
      expect(await w.open().answer({ session: 'sb', at, ...body })).toEqual({ ok: true }); await sleep(5)
      if (n === 1) await w.h.threads.update('t', (t: any) => ({ ...t, asked: t.asked.map(({ messageId: _lost, ...a }: any) => a) }))
      const [answered] = w.inbox, again = w.open()
      slowBaseline(again.s); w.agents.sb.status = 'running'
      expect(await again.preStep({ agent: w.agents.sb, signal, turn: 1, step: 1, messages: [answered] } as never, enter([answered]))).toMatchObject({ kind: 'enter' })
      expect(again.started, n + body.text).not.toHaveBeenCalled(); expect(w.h.threads.get('t').status).toBe('working')
    }
  })

  it('开工核对基线慢了：新打的、改过的先回；问题摆出来一会儿以后在输入框里答的不回，刚问完就到的照旧回', async () => {
    const w = await world(), { s, started, preStep } = w.open(), now = Date.now()
    slowBaseline(s); w.agents.sb.status = 'running'
    const open = async (messages: any[], thread: object = { status: 'working' }) => {
      await w.h.threads.update('t', (t: any) => ({ ...t, pendingQuestion: undefined, edits: undefined, ...thread })); started.mockClear()
      await preStep({ agent: w.agents.sb, signal, turn: 1, step: 1, messages } as never, enter(messages))
      return started.mock.calls.map(c => [c[1].id, c[2]])
    }
    expect(await open([typed('n1')])).toEqual([['n1', true]])
    expect(await open([agentSaid(TASK_PREFIX + '做导出'), typed('n2'), fromHost('working-directory')])).toEqual([['n2', true]])
    // 改了之前发的一条：照旧先回，带着以前怎么写的；它正问着时改的也不算回答，照旧回
    const fixed = { edits: [{ id: 'n1', text: '把标题改成红色', before: ['把标题改成蓝色'], sent: [{ rpc: 'rpc-e1' }] }] }
    expect(await open([typed('e1', '把标题改成红色')], { status: 'working', ...fixed })).toEqual([['e1', true]]); expect(started.mock.calls[0][3]).toEqual(['把标题改成蓝色'])
    expect(await open([typed('e2', '把标题改成红色', 'rpc-e1')], { ...waiting(now - 60_000), ...fixed })).toEqual([['e2', true]])
    // 到的时间没记下（重启过）的照回答算；问题刚出来两秒就到的不是回答
    expect(await open([typed('n3', '用第二种')], waiting(now - 60_000))).toEqual([])
    s.onInbox({ ...w.agents.sb, status: 'idle' }, typed('n4', '标题打错了') as never)
    expect(await open([typed('n4', '标题打错了')], waiting(Date.now() - 2000))).toEqual([['n4', true]])
    expect(s.quick.askedOf('n4')).toBe('做成哪种？')
    // 关掉了这一项、项目暂停了：都不回
    for (const off of [{ noQuick: true }, { paused: true }]) { await w.h.projects.update('p', (p: any) => ({ ...p, noQuick: undefined, paused: undefined, ...off })); expect(await open([typed('n5')])).toEqual([]) }
  })

  /** 分支和中控都在干活；arrive 是 DSH 把一条消息放进收件箱，返回先回了几句 */
  async function busy() {
    const w = await world(), { s, answer, started } = w.open(), wake = vi.spyOn(s.nudge, 'wake')
    w.agents.sb.status = 'running'; w.agents.coord.status = 'running'
    const arrive = (to: string, m: unknown) => { started.mockClear(); wake.mockClear(); s.onInbox(w.agents[to], m as never); return started.mock.calls.length }
    return { w, s, answer, started, wake, arrive }
  }

  it('干活时到的：用户新打的先回；中控和插件放进来的、DSH 自己的通知不回，该让路的长命令照样让路', async () => {
    const { arrive, wake } = await busy()
    expect(arrive('sb', typed('n1'))).toBe(1); expect(wake).toHaveBeenCalledWith('sb')
    expect(arrive('coord', typed('n2'))).toBe(1); expect(wake).toHaveBeenCalledWith('coord')
    // 中控的安排（点“接着做”、自己再试、重启后接上都是这样到的）和转来的用户原话：不回，长命令照样让路
    for (const said of [TASK_PREFIX + '用户点了“接着做”。', TASK_PREFIX + PICK_UP_TEXT, RELAY_PREFIX + '用户原话（照抄）：\n改成蓝色']) { expect(arrive('sb', agentSaid(said)), said).toBe(0); expect(wake).toHaveBeenCalledWith('sb') }
    expect(arrive('sb', pluginNote('（插件提示，不是用户说的）你还没交付就要停下了。', '还没交付，接着做'))).toBe(0)
    expect(arrive('coord', agentSaid(REPORT_PREFIX + 'branch-1 做完了'))).toBe(0)
    expect(arrive('sb', agentSaid(CALL_PREFIX + '（叫你）#a-1'))).toBe(0); expect(wake).not.toHaveBeenCalled() // 叫它答一句问话的那一声：不回，也不打断它正等着的命令
    for (const kind of ['subagent-settled', 'working-directory', 'schedule', 'session-auto-resume', 'tool-jobs', 'retry']) expect(arrive('sb', fromHost(kind)), kind).toBe(0)
  })

  it('干活时在卡片上答的（分支的、中控的；点的、在卡片里打的）：不回，长命令照样让路；答完再打的新要求照旧回', async () => {
    const { w, answer, started, wake, arrive } = await busy(), now = Date.now()
    // 照 DSH 的存储：过一会儿才写好。消息到的那一刻，登记里还没有“回答是哪条消息”，在卡片里打的字只有这次运行里记着
    for (const table of [w.h.projects, w.h.threads]) { const update = table.update.bind(table); table.update = async (key: string, fn: (v: any) => any) => { await sleep(1); return update(key, fn) } }
    // 分支正问着，又被“主线变了”叫起来干着活
    await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(now - 60_000) })); started.mockClear(); wake.mockClear()
    expect(await answer({ session: 'sb', text: '做一组问答卡片', at: now - 60_000 })).toEqual({ ok: true })
    expect(started).not.toHaveBeenCalled(); expect(wake).toHaveBeenCalledWith('sb')
    for (const [n, body] of [{ text: 'A' }, { text: '都不要', typed: true }].entries()) {
      await w.h.projects.update('p', (p: any) => ({ ...p, asking: { at: now - 30_000 + n, items }, asked: [{ at: now - 30_000 + n, items }] })); started.mockClear(); wake.mockClear()
      expect(await answer({ session: 'coord', at: now - 30_000 + n, ...body })).toEqual({ ok: true })
      expect(started, body.text).not.toHaveBeenCalled(); expect(wake).toHaveBeenCalledWith('coord')
      expect(arrive('coord', typed('c' + n))).toBe(1)
    }
  })

  it('问题还摆着、它却正干着别的活：在输入框里打的话照回（它要过一会儿才读到）；刚问完两秒就到的照旧回，并告诉它别当成回答', async () => {
    const { w, s, wake, arrive } = await busy()
    await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(Date.now() - 60_000) }))
    expect(arrive('sb', typed('n1', '用第二种'))).toBe(1); expect(wake).toHaveBeenCalledWith('sb')
    await w.h.projects.update('p', (p: any) => ({ ...p, asking: { at: Date.now() - 30_000, items } }))
    expect(arrive('coord', typed('c1', '用第二种'))).toBe(1); expect(wake).toHaveBeenCalledWith('coord')
    await w.h.projects.update('p', (p: any) => ({ ...p, asking: { at: Date.now() - 2000, items } }))
    expect(arrive('coord', typed('c2', '注意，是这个 闫'))).toBe(1); expect(s.quick.askedOf('c2')).toBe('做成哪种？')
  })

  it('回答没先回一句，可核对基线的那几秒里他又发来一句：那一句知道他刚答了什么；核对完、或被停下以后就不再提', async () => {
    const w = await world(), at = Date.now() - 60_000
    await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(at) }))
    const { s, answer, asks, preStep } = w.open()
    ;(s as any).quickModel = async () => ({ provider: 'p', model: 'm', reasoningEffort: '' })
    await answer({ session: 'sb', text: '做一组问答卡片', at }); w.agents.sb.status = 'running'
    const [clicked] = w.inbox
    slowBaseline(s, async () => { s.onInbox(w.agents.sb, typed('n1', '对了，文件名用中文') as never); await sleep(5) })
    await preStep({ agent: w.agents.sb, signal, turn: 1, step: 1, messages: [clicked] } as never, enter([clicked]))
    expect(asks).toHaveLength(1); expect(asks[0]).toContain('你现在闲着'); expect(asks[0]).toContain('你马上要办的是他前面几秒发的：\n做一组问答卡片')
    await s.quick.settle('sb', [typed('n1')] as never)
    s.onInbox(w.agents.sb, typed('n2', '封面用蓝色') as never); await sleep(5)
    expect(asks).toHaveLength(2); expect(asks[1]).toContain('在你干活时'); expect(asks[1]).not.toContain('做一组问答卡片')
    await s.quick.settle('sb', [typed('n2')] as never)
    // 核对到一半被用户停下：这一轮没开成，记着的那句也不留到以后
    await w.h.threads.update('t', (t: any) => ({ ...t, ...waiting(at + 1) })); await answer({ session: 'sb', text: '做成表格', at: at + 1 })
    const stop = new AbortController(), again = w.inbox.at(-1)
    s.refreshBaseline = (async (_t: unknown, _s: unknown, slow: () => void) => { slow(); stop.abort(new Error('用户按了停')); throw stop.signal.reason }) as never
    expect(await preStep({ agent: w.agents.sb, signal: stop.signal, turn: 2, step: 1, messages: [again] } as never, enter([again]))).toEqual({ kind: 'reject' })
    s.onInbox(w.agents.sb, typed('n3', '算了，先做封面') as never); await sleep(5)
    expect(asks).toHaveLength(3); expect(asks[2]).toContain('在你干活时'); expect(asks[2]).not.toContain('做成表格')
  })

  it('先回一句这一块出了错：这一轮照常开始（核对基线时是定时器里叫它的，错漏出去 DSH 会整个退出）', async () => {
    const w = await world(), { s, preStep } = w.open(), said = typed('n1')
    s.quickReply = (() => { throw new Error('先回一句坏了') }) as never; slowBaseline(s); w.agents.sb.status = 'running'
    expect(await preStep({ agent: w.agents.sb, signal, turn: 1, step: 1, messages: [said] } as never, enter([said]))).toEqual({ kind: 'enter', messages: [said] })
  })

  it('讨论串换到工作仓库：插件把他更早说过的话重新送过去，旧话不先回；刚说的那句照旧', async () => {
    const w = await world(), { s, started } = w.open()
    const said = (n: number, words: string) => ({ type: 'user/message', data: { id: 'old' + n, source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text: words }] } })
    const old = { id: 'old', ctx: {}, status: 'running', session: { id: 'old', header: { cwd: root }, snapshotEvents: () => [said(1, '先看看这个文件夹'), said(2, '再列一下有哪些表')] } }
    await s.handoffCoordinator(old as never, w.h.projects.get('p'), true, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '把导出做了' }] }])
    expect(w.inbox.map(m => m.content[0].text)).toEqual(['先看看这个文件夹', '再列一下有哪些表', '把导出做了'])
    expect(started.mock.calls.map(c => (c[1] as any).content[0].text)).toEqual(['把导出做了'])
  })
})
