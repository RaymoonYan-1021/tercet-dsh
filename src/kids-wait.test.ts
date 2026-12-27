/** 分支等它的帮手：没做完，这一轮不关、不能交付、不催；用户的话和停止马上放行；没有帮手的一刻也不多等。帮手看得到用户定的规矩。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { apply as kidEntry } from './entry-kid.js'
import { hooksFor } from './hooks.js'
import { log } from './log.js'
import { registerWorkerTools } from './tools-worker.js'
import { changeNotesText, ordersText } from './orchestrate.js'
import { callsOff as callsOffIn, clausesOf } from './consent.js'
import { RELAY_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'
const callsOff = (said: string) => callsOffIn(clausesOf(said))

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kids-wait-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms)), signal = new AbortController().signal
const task = { type: 'user/message', data: { id: 'task', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '【中控安排】做导出' }] } }
const says = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const typed = (text: string) => ({ id: 'u-' + text, role: 'user', source: { kind: 'user', rpcId: 'r-' + text }, content: [{ type: 'text', text }] })
const result = (id: string, stopReason = 'completed') => ({ id: 'n-' + id, role: 'user', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, stopReason }, content: [{ type: 'text', text: `Background subagent branch-1/${id} finished` }] })

/** 一个有任务书、正在干活的分支，说了句“派出去了”就要停；live 里是它的帮手。 */
async function setup(thread: Record<string, unknown> = {}, kidIds: string[] = ['agent-1', 'agent-2']) {
  const h = fakeHost(root), on: Record<string, (info: unknown) => void> = {}, steered: any[] = [], stopped: string[] = [], events: any[] = [{ type: 'turn/start', data: { turn: 1 } }, task, says('派出去了，等结果')]
  const agents = new Map<string, any>(), branch: any = { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: { origin: 'subagent', parentSession: 'coord' }, snapshotEvents: () => events }, inbox: { nextStep: [] as unknown[], nextTurn: [] as unknown[] }, steer: (m: any) => { steered.push(m) } }
  agents.set('coord', { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } }); agents.set('sb', branch)
  const ctx: any = {
    ...h.ctx, on: (name: string, fn: (info: unknown) => void) => { on[name] = fn; return () => undefined },
    agents: { get: (id: string) => agents.get(id), list: () => agents.values() }, subagents: { ...h.ctx.subagents, interrupt: (id: string) => { stopped.push(id) }, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }) },
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads)
  s.kidsWait.everyMs = 5; s.kids.attach()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, budgetTokens: 1000, ...thread })
  const start = (id: string, calls: string[] = []) => {
    const kid: any = { id, ctx: {}, status: 'running', session: { id, header: { origin: 'subagent', parentSession: 'sb' }, snapshotEvents: () => calls.map(name => ({ type: 'tool/call', data: { name } })) }, inbox: { nextStep: [], nextTurn: [], clear: () => { kid.inbox.nextStep = []; kid.inbox.nextTurn = [] } } }
    agents.set(id, kid); on['subagent/start']({ id, parentSessionId: 'sb' }); return kid
  }
  /** 照 DSH 的先后：先从名单上拿掉，过一会儿才把结果放进分支的收件箱，再说它走了 */
  const leave = (id: string) => { agents.delete(id) }
  const settle = (id: string, tell = true) => { leave(id); if (tell) branch.inbox.nextStep.push(result(id)); on['subagent/end']({ id, parentSessionId: 'sb', stopReason: 'completed' }) }
  for (const id of kidIds) start(id)
  /** DSH：这一轮快结束了。over() 看它放没放行 */
  const stopping = (sig: AbortSignal = signal) => { let done = false; const end = s.onTurnStopping(branch, sig).then(() => { done = true }); return { end, over: () => done } }
  return { h, s, ctx, agents, branch, events, steered, stopped, start, leave, settle, stopping, t: () => h.threads.get('t') }
}

const enter = (x: Awaited<ReturnType<typeof setup>>, n: number, messages: unknown[]) => hooksFor(x.ctx, x.s).preStep({ agent: x.branch, signal, turn: 2, step: n, messages } as never, async () => ({ kind: 'enter', messages })) as Promise<any>
/** 走一遍开工的关口，返回跟着这一步交给它的插件提示。 */
async function step(x: Awaited<ReturnType<typeof setup>>, n: number, messages: unknown[]) {
  const got = await enter(x, n, messages)
  expect(got.kind).toBe('enter')
  return got.messages.filter((m: any) => m.source.kind.startsWith('plugin')).map((m: any) => m.content[0].text) as string[]
}

describe('这一轮不关，等帮手做完', () => {
  it('全走完才放行，结果留着下一步一起领；不催、不记“没交付就停”；一个先做完，不为它多走一步', async () => {
    const x = await setup(), w = x.stopping()
    await sleep(30); expect(w.over()).toBe(false); expect(x.s.kidsWait.holds('sb')).toBe(true)
    x.settle('agent-1'); await sleep(30); expect(w.over()).toBe(false)
    x.settle('agent-2'); await w.end
    expect(x.branch.inbox.nextStep).toHaveLength(2); expect(x.steered).toEqual([]); expect(x.t().stopCarryOns).toBeUndefined(); expect(x.s.kidsWait.holds('sb')).toBe(false)
  })
  it('没有帮手的一刻也不多等，照旧催；别的分支的帮手不关它的事', async () => {
    const x = await setup({}, []); x.agents.set('other', { id: 'other', status: 'running', session: { header: { origin: 'subagent', parentSession: 'someone' } } })
    const timer = vi.spyOn(globalThis, 'setTimeout'); await x.stopping().end
    expect(timer).not.toHaveBeenCalled(); expect(x.steered).toHaveLength(1)
  })
  it('催过一次以后才派的帮手也等：催没催过不影响等', async () => {
    const x = await setup({ stopCarryOns: 1 }), w = x.stopping()
    await sleep(20); expect(w.over()).toBe(false); x.settle('agent-1'); x.settle('agent-2'); await w.end
  })
  it('用户按了停：马上放行，什么话都不放进去', async () => {
    const x = await setup(), stop = new AbortController(), w = x.stopping(stop.signal)
    x.s.kidsWait.everyMs = 60_000; await sleep(20); const at = Date.now(); stop.abort(); await w.end
    expect(Date.now() - at).toBeLessThan(500); expect(x.steered).toEqual([]); expect(x.t().stopCarryOns).toBeUndefined()
  })
  it('有话到了马上放行（用户的、中控转来的、到点的提醒、后台命令的结果），这时不催；帮手的结果、目录变了的通知不算', async () => {
    for (const [kind, where] of [['user', 'nextTurn'], ['user', 'nextStep'], ['agent-message', 'nextStep'], ['schedule', 'nextTurn'], ['tool-jobs', 'nextStep']] as const) {
      const x = await setup(), w = x.stopping(); await sleep(15); expect(w.over(), kind).toBe(false)
      x.branch.inbox[where].push({ id: 'm', source: { kind } }); await w.end; expect(x.steered, kind).toEqual([]); expect(x.t().stopCarryOns).toBeUndefined()
    }
    const x = await setup(), w = x.stopping()
    x.branch.inbox.nextTurn.push(result('agent-0')); x.branch.inbox.nextStep.push({ id: 'd', source: { kind: 'working-directory' } }); await sleep(30); expect(w.over()).toBe(false)
    x.settle('agent-1'); x.settle('agent-2'); await w.end
  })
  it('帮手刚从名单上拿掉、结果还没放进来的那一下：接着等；一直没说它走了的，过一阵不再等，记一行日志，照旧催', async () => {
    const x = await setup({}, ['agent-1']), w = x.stopping()
    x.leave('agent-1'); await sleep(30); expect(w.over()).toBe(false); x.settle('agent-1'); await w.end; expect(x.branch.inbox.nextStep).toHaveLength(1)
    const warn = vi.spyOn(log, 'warn'), y = await setup({}, ['agent-1']); y.s.kids.lostMs = 30
    const v = y.stopping(); y.leave('agent-1'); await v.end
    expect(warn.mock.calls.filter(c => String(c[1]).includes('一直没说它走了'))).toHaveLength(1); expect(y.steered).toHaveLength(1)
  })
  it('这个 DSH 列不出名单：靠它报的开始和结束也等得住', async () => {
    const x = await setup({}, []); delete x.ctx.agents.list; x.start('agent-1')
    const w = x.stopping(); await sleep(20); expect(w.over()).toBe(false); x.settle('agent-1'); await w.end; expect(x.branch.inbox.nextStep).toHaveLength(1)
  })
  it('停着不动、还有话没读的帮手自己走不了：等一会儿替它清掉；还在干活的不动', async () => {
    const x = await setup(), w = x.stopping(); x.s.kidsWait.parkedMs = 40
    const [one, two] = ['agent-1', 'agent-2'].map(id => x.agents.get(id)); one.status = 'idle'; one.inbox.nextStep = [{ id: 'late' }]; two.inbox.nextStep = [{ id: 'busy' }]
    await sleep(15); expect(one.inbox.nextStep).toHaveLength(1)
    await sleep(80); expect(one.inbox.nextStep).toEqual([]); expect(two.inbox.nextStep).toHaveLength(1); expect(w.over()).toBe(false)
    x.settle('agent-1'); x.settle('agent-2'); await w.end
  })
  it('没有任务书的分支，帮手替它写了文件、它没交付就要停：照样催；帮手只是查了查，不催', async () => {
    for (const [calls, times] of [[['read', 'write'], 1], [['read', 'pwsh'], 0]] as const) {
      const x = await setup({ goal: '' }, []); x.events[1] = { type: 'user/message', data: typed('开一个子 Agent 做') }
      x.start('agent-1', [...calls]); x.settle('agent-1'); x.events.push({ type: 'user/message', data: x.branch.inbox.nextStep.pop() }, says('都做完了'))
      await x.stopping().end; expect(x.steered, String(calls)).toHaveLength(times)
    }
  })
  it('等着的时候用户说了话：马上就看得到，不另外先回一句；没在等的照旧先回', async () => {
    const x = await setup(), quick = vi.spyOn(x.s.quick, 'start').mockImplementation(() => undefined), w = x.stopping()
    await sleep(10); x.s.onInbox(x.branch, typed('做到哪了')); expect(quick).not.toHaveBeenCalled()
    x.branch.inbox.nextTurn.push(typed('做到哪了')); await w.end; x.s.onInbox(x.branch, typed('再快点')); expect(quick).toHaveBeenCalledTimes(1)
  })
})

describe('每一步开始时', () => {
  const HANDED = '交给它们的就归它们'
  it('刚派出去，紧接着的一步说一次：归它们做，自己别也做一遍；之后的步子不再说；又派了一批，再说一次', async () => {
    const x = await setup({ worktreePath: root }); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue('')
    const [said, ...more] = await step(x, 2, [])
    expect(more).toEqual([]); expect(said).toMatch(/^（插件提示，不是用户说的）你派的帮手还有 2 个在做（branch-1\/agent-1、branch-1\/agent-2）。交给它们的就归它们：你不要自己也做一遍，也不要提前替它们查、替它们核对。/)
    expect(said).toContain('就现在结束这一轮')
    expect(await step(x, 3, [])).toEqual([]); expect(await step(x, 4, [])).toEqual([])
    x.start('agent-3'); expect(await step(x, 5, [])).toEqual([expect.stringMatching(/还有 3 个在做.*交给它们的就归它们/)]); expect(await step(x, 6, [])).toEqual([])
    // 他中途说了话，另开的一轮：只提一句还在做，不把派出去时的那句再说一遍
    const [again] = await step(x, 1, [typed('做到哪了')]); expect(again).toContain('还有 3 个在做'); expect(again).not.toContain(HANDED)
  })
  it('没派帮手的分支、正被叫停的帮手，都没有这句；新分支一开工就派，紧接着的一步正好领到“工作目录变了”（会被筛掉），这句照样在那一步', async () => {
    const none = await setup({ worktreePath: root }, []); none.agents.set('other', { id: 'other', status: 'running', session: { header: { origin: 'subagent', parentSession: 'someone' } } })
    expect(await step(none, 2, [])).toEqual([])
    const off = await setup({ worktreePath: root }); off.s.kids.stopAll(off.t()); expect(await step(off, 2, [])).toEqual([])
    const x = await setup({ worktreePath: root }), moved = { id: 'd', role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text: `Working directory changed to "${root}"` }] }
    expect(await step(x, 2, [moved])).toEqual([expect.stringContaining(HANDED)]); expect(await step(x, 3, [])).toEqual([])
  })
  it('结果来了：还有没做完的说还剩哪几个，都没有了说怎么收尾；平常的一步什么都不加', async () => {
    const x = await setup({ worktreePath: root }); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue(''); await step(x, 2, [])
    x.settle('agent-1'); const [left] = await step(x, 3, [result('agent-1')])
    expect(left).toMatch(/^（插件提示，不是用户说的）你派的帮手还有 1 个在做（branch-1\/agent-2）。.*也不要替它们做/); expect(left).not.toContain(HANDED)
    expect(await step(x, 4, [])).toEqual([])
    x.settle('agent-2'); expect(await step(x, 5, [result('agent-2')])).toEqual([expect.stringMatching(/没有还在做的。交付之前你自己核对一遍：改了文件的，看过改动/)])
    expect(await step(x, 6, [])).toEqual([]); expect(await step(x, 1, [typed('再改改')])).toEqual([])
  })
  it('只调查的分支，都做完了：叫它把结果合起来、不重查，不提看改动、跑验证', async () => {
    const x = await setup({ worktreePath: root, kind: 'research' }); await step(x, 2, []); x.settle('agent-1'); x.settle('agent-2')
    const [end, ...more] = await step(x, 3, [result('agent-1'), result('agent-2')]); expect(more).toEqual([])
    expect(end).toMatch(/没有还在做的。把它们的结果合成你的结论：有疑问的、缺的、互相矛盾的才再查，它们查过的不要重查。没做完、出错、被停下的，你接着查完。$/)
    expect(end).not.toMatch(/git|改动|文件|验证/); expect(await step(x, 4, [])).toEqual([])
  })
  it('等着时用户说了话，另开的这一轮：告诉它帮手还在做，不核对基线、不记退回点（那会把它们写到一半的搅乱）；都走完了照旧核对', async () => {
    const x = await setup({ worktreePath: root }), base = vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue(''), point = vi.spyOn(x.s, 'rewindNote').mockResolvedValue(''), prep = vi.spyOn(x.s.prep, 'ensure').mockResolvedValue(undefined)
    expect(await step(x, 1, [typed('做到哪了')])).toEqual([expect.stringContaining('还有 2 个在做')])
    for (const f of [base, point, prep]) expect(f).not.toHaveBeenCalled()
    x.settle('agent-1'); x.settle('agent-2'); x.branch.inbox.nextStep = []
    await step(x, 1, [typed('接着做')]); for (const f of [base, point, prep]) expect(f).toHaveBeenCalledTimes(1)
  })
})

describe('用户打字叫停', () => {
  it('一开口就是停下、别做了的才算；只是提到、说做完以后再停的不算（认错了，它们做到一半的就白做了）', () => {
    for (const yes of ['先停一下，我看看', '停下', '先停一下我看看', '都停下吧', '让帮手停掉', '好，先停一停', '别做了', '不用做了。', '暂停', '这个先放一放', '缓一缓', '这块先不做了', '停一下，先把第一个改成红色', '停！', '都停了吧', '等一下，先停', '停掉所有子 agent', '把帮手都停了']) expect(callsOff(yes), yes).toBe(true)
    for (const no of ['做到哪了', '停止按钮改成红色', '暂停按钮放左边', '做完以后先停下给我看', '先别交付，做完告诉我', '注册、登录等等都要', '等一下，再加个按钮', '不用做第三个了', '不要做成红色', '把“停下”改成“暂停”', '开 3 个子 Agent 做，做完先停下', '不要停，接着做', '要不要停一下？', '不要再派了', '等等', '点一下暂停', '不要停掉子 agent']) expect(callsOff(no), no).toBe(false)
    const long = '先都'.repeat(4000), at = Date.now(); callsOff(long); expect(Date.now() - at).toBeLessThan(200)
  })
  it('帮手当场一起停，告诉分支；它们各自的“被停下了”不再为它多走一步；别的帮手的结果照样给', async () => {
    const x = await setup({ worktreePath: root }); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue('')
    expect(await step(x, 1, [typed('先停一下，我看看')])).toEqual([expect.stringMatching(/你派的 2 个帮手（branch-1\/agent-1、branch-1\/agent-2）已经一起停了/)])
    expect(x.stopped).toEqual(['agent-1', 'agent-2'])
    x.settle('agent-1'); x.settle('agent-2')
    expect(await enter(x, 2, [result('agent-1', 'aborted'), result('agent-2', 'aborted')])).toEqual({ kind: 'enter', messages: [] }) // 一轮快结束时领到空的，DSH 就收这一轮
    x.start('agent-3'); x.settle('agent-3'); expect(await step(x, 2, [result('agent-3')])).toEqual([expect.stringContaining('没有还在做的')])
    // 转来的也算；只领到这样一条的一轮，不开
    x.start('agent-4'); const relay = { id: 'a', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: RELAY_PREFIX + ordersText([{ quote: '导出先停一下', whole: '导出先停一下，登录接着做' }]) + '\n先停' }] }
    await x.s.addOrders('t', [{ quote: '导出先停一下', messageId: 'c' }]); await step(x, 1, [relay]); expect(x.stopped.at(-1)).toBe('agent-4'); x.settle('agent-4'); expect(await enter(x, 1, [result('agent-4', 'aborted')])).toEqual({ kind: 'reject' })
    // 正好在叫停的那一下做完了的：结果照样给它看，但不让它接着做
    x.start('agent-5'); await step(x, 1, [typed('先停下')]); x.settle('agent-5'); expect(await step(x, 2, [result('agent-5')])).toEqual([expect.stringMatching(/叫停以后才到的.*不要接着做/)])
  })
  it('看改动时提的几条意见里，前一条有没关上的 ```，后一条说停：照样停；引用来的、代码块里的“停下”不算', async () => {
    const x = await setup({ worktreePath: root }); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue('')
    for (const text of ['> 先停一下\n\n做到哪了', '```\n> build\n停下\n```\n这什么意思']) { await step(x, 1, [typed(text)]); expect(x.stopped, text).toEqual([]) }
    const notes = typed(changeNotesText([{ path: 'a.ts', line: 1, text: '停下', comment: '看这段 ```' }, { path: 'b.ts', comment: '停，都别做了' }])); await x.s.threads.update('t', cur => ({ ...cur, noted: [notes.source.rpcId] }))
    await step(x, 1, [notes]); expect(x.stopped).toEqual(['agent-1', 'agent-2'])
  })
  it('中控转来的话里，引号里是别人写的“停下”：不算；引号后面他自己说停的：算。DSH 开了分享时来客说的不算', async () => {
    const x = await setup({ worktreePath: root }); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue('')
    const relay = async (quote: string) => { await x.s.addOrders('t', [{ quote, messageId: 'c-' + quote }]); await step(x, 1, [{ id: 'a-' + quote, role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Agent coord sent a message: ' }, { type: 'text', text: RELAY_PREFIX + ordersText([{ quote }]) + '\n照做' }] }]) }
    await relay('导出接着做：网页上写着“停下”，照网页的样式改'); await relay('按钮上写“全部停下”，颜色用红的')
    const guest = typed('停下'); await step(x, 1, [{ ...guest, source: { ...guest.source, principal: { kind: 'share-viewer' } } }]); expect(x.stopped).toEqual([])
    await relay('我看到“加载中”几个字了，停下'); expect(x.stopped).toEqual(['agent-1', 'agent-2'])
  })
  it('没有帮手时，说停下和以前一样；只是问一句，帮手不受影响', async () => {
    const x = await setup({ worktreePath: root }, []); vi.spyOn(x.s, 'refreshBaseline').mockResolvedValue('')
    expect(await step(x, 1, [typed('先停一下')])).toEqual([]); x.start('agent-1'); await step(x, 1, [typed('做到哪了')]); expect(x.stopped).toEqual([])
  })
})

describe('帮手没做完，不能收尾', () => {
  it('交付、交结论、合主线、问用户、标完成都退回，一句话说清还差哪几个，登记一点没动；结果到了还没看的也先不收；看完就放行', async () => {
    const x = await setup({ worktreePath: join(root, 'copy'), branch: 'thread/branch-1' }), tools = new Map<string, any>()
    registerWorkerTools({ ...x.ctx, tools: { register: (d: any) => { tools.set(d.name, d); return () => undefined } } }, x.s)
    const did = [vi.spyOn(x.s, 'deliver').mockResolvedValue('交了'), vi.spyOn(x.s, 'submitReport').mockResolvedValue({} as never), vi.spyOn(x.s, 'completeThread').mockResolvedValue({} as never), vi.spyOn(x.s, 'recordUserOverride').mockResolvedValue({ ok: false, message: '' })]
    const args: Record<string, Record<string, unknown>> = {
      thread_done: { changes: 'a', reason: 'b', verify: 'c', risks: '无', plain: 'd', checks: [] }, thread_report: { report: '查完了', checks: [] }, thread_merge_main: {}, thread_ask_user: { questions: [{ question: '红还是蓝', options: [] }] }, thread_complete: { quote: '做完就标完成' },
    }
    const run = (name: string) => tools.get(name).execute(args[name], { agent: x.branch, signal }) as Promise<string>, before = JSON.stringify(x.t())
    for (const name of Object.keys(args)) expect(await run(name), name).toMatch(/^没[^：]{1,2}：你派的帮手还有 2 个没做完（branch-1\/agent-1、branch-1\/agent-2），先等它们的结果。/)
    x.settle('agent-1'); x.settle('agent-2')
    for (const name of Object.keys(args)) expect(await run(name), name).toMatch(/^没[^：]{1,2}：帮手的结果刚到/)
    for (const f of did) expect(f).not.toHaveBeenCalled()
    expect(JSON.stringify(x.t())).toBe(before); expect(x.s.justAsked.size).toBe(0)
    // 领走以后就放行；排在下一轮的结果这一轮里等不到，不能拿它一直挡着
    x.branch.inbox.nextTurn = x.branch.inbox.nextStep; x.branch.inbox.nextStep = []
    expect(await run('thread_done')).toBe('交了'); expect(await run('thread_ask_user')).toContain('已向用户提问')
  })
})

describe('帮手看得到什么', () => {
  const note = (id: string, text: string, by: string, more = {}) => ({ id, text, by, at: '2026-12-25T00:00:00.000Z', ...more })
  it('用户定的规矩和分支看的一字不差；中控和分支记的不给；它没有的工具一个都不提；不是帮手的什么都没有', async () => {
    const x = await setup({ direct: true, overrides: [{ rule: '文件名用小写', quote: '大写也行', at: 'x', messageId: 'm1|a|relax:文件名用小写' }, { rule: '交付方式：直接改项目', quote: '直接改项目', at: 'x', messageId: 'm2|b|direct:' }] })
    await x.h.projects.update('p', (p: any) => ({ ...p, goal: '做稳导出', instructions: '文件名用小写\n注释写中文', protectedPaths: ['docs/keep.txt'], memory: [note('m1', '别动首页', '用户写的', { detail: '首页是外包做的' }), note('m2', '测试要先建库', '分支记的：branch-2')] }))
    const seen = x.s.kidSection('agent-1'), branch = x.s.instructionsSection('sb')
    expect(seen.split('\n')[0]).toBe('你是分支 branch-1 派出来的帮手：和它用同一份副本，做完把结果交回给它。下面是用户定的，它要守，你也要守。')
    for (const same of ['【规矩1】文件名用小写\n【规矩2】注释写中文', '- docs/keep.txt', '- 文件名用小写（用户原话：“大写也行”）']) { expect(seen).toContain(same); expect(branch).toContain(same) }
    expect(seen).toContain('做稳导出'); expect(seen).toContain('（用户写的，2026-12-25）别动首页')
    expect(seen).not.toMatch(/thread_|project_|checks|有详情|建库|直接改项目/); expect(branch).toContain('直接改项目')
    // 内容一变，DSH 就再往对话里记一遍：分支改名、又登记别的都不影响
    await x.s.updateThread('t', { title: '换了名字', usedTokens: 5 }); expect(x.s.kidSection('agent-2')).toBe(seen)
    for (const id of ['sb', 'coord', 'nobody', undefined]) expect(x.s.kidSection(id)).toBe('')
    const bare = await setup(); expect(bare.s.kidSection('agent-1')).toBe('你是分支 branch-1 派出来的帮手：和它用同一份副本，做完把结果交回给它。')
  })
  it('帮手模式里本包的那一块：挂这一段，装一个停下来等用户的工具，别的没有', async () => {
    const x = await setup(), hung: any[] = [], tool = vi.fn()
    kidEntry({ ...x.ctx, tools: { register: tool }, effect: (fn: () => unknown) => { fn() }, get: (n: string) => n === 'tercet' ? x.s : n === 'systemPrompt' ? { context: (c: unknown) => { hung.push(c); return () => undefined } } : undefined })
    expect(tool.mock.calls.map(([t]) => t.name)).toEqual(['wait_for_user']); expect(hung.map(c => c.name)).toEqual(['tercet-dsh:kid']); expect(hung[0].text({ agent: { id: 'agent-1' } })).toContain('branch-1')
  })
})
