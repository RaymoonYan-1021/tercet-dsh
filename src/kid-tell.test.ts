/** 用户中途改了主意：分支把他亲手打的那句带给自己正在干活的帮手。下一步就看得到、只看到一次；不叫醒谁、不把收了场的建回来；没赶上的照实告诉分支。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from './index.js'
import { KIDS_GUIDE } from './kids-guide.js'
import { log } from './log.js'
import { isPluginNote } from './quick.js'
import { RELAY_PREFIX, type ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { text } from './testing/read.js'
import { registerWorkerTools } from './tools-worker.js'

const top = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-tell-'))
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
const stops: Array<() => unknown> = []
beforeEach(() => log.reset())
afterEach(async () => { for (const s of stops.splice(0)) await s?.(); vi.restoreAllMocks(); log.reset() })
const TOOL = 'thread_tell_kids', signal = new AbortController().signal, tick = (ms = 5) => new Promise<void>(done => setTimeout(done, ms))
const textOf = (m: any): string => (m.content ?? []).map((c: any) => c.text ?? '').join('\n')
const typed = (said: string, id = said) => ({ id: 'm-' + id, source: { kind: 'user', rpcId: 'r-' + id }, content: [{ type: 'text', text: said }] })
const notice = (id: string, stopReason: string) => ({ id: 'n-' + id, source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, stopReason }, content: [{ type: 'text', text: `Background subagent branch-1/${id} finished` }] })

/** 一个正在干活的分支，插件真的接在一个照 DSH 0.4.0 的先后走步的小宿主上。woken：谁被从外面叫过（收件箱里放话、发话过去）。 */
async function world(kids = ['agent-1', 'agent-2']) {
  const work = mkdtempSync(join(top, 'w-')), h = fakeHost(work), on: Record<string, (...a: any[]) => any> = {}, agents: Record<string, any> = {}, woken: string[] = [], tools = new Map<string, any>()
  let service!: ThreadsService
  const agent = (id: string, header: object, events: any[] = []): any => {
    const a: any = { id, ctx: {}, status: 'running', step: 0, events, session: { id, header, snapshotEvents: () => a.events }, inbox: { nextStep: [] as any[], nextTurn: [] as any[], remove: () => false, clear: () => { a.inbox.nextStep = []; a.inbox.nextTurn = [] } } }
    a.steer = a.followup = (m: any) => { woken.push(id); a.inbox.nextStep.push(m) }
    a.events.push({ type: 'turn/start', time: Date.now(), data: { turn: 1 } })
    return agents[id] = a
  }
  const lead = agent('coord', { cwd: work }), branch = agent('s1', { cwd: work, origin: 'subagent', parentSession: 'coord' })
  const ctx: any = {
    ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { on[name] = fn; return () => undefined }, effect: (fn: () => () => unknown) => { stops.push(fn()) },
    inject: (_deps: string[], fn: (sub: any) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: () => undefined } } }),
    provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
    agents: { get: (id: string) => agents[id], list: () => Object.values(agents) }, sessions: { get: () => undefined },
    subagents: { ...h.ctx.subagents, namesOf: (a: any) => ({ self: a.id === 's1' ? 'branch-1' : 'branch-1/' + a.id }), interrupt: () => undefined, sendMessage: async (_from: unknown, id: string) => { woken.push(id) } },
    workspaceRegistry: { list: () => [], archiveSession: async () => undefined, unarchiveSession: async () => undefined, resolveByPath: async () => undefined },
    storageDomain: { open: async (spec: { name: string }) => { const meta = new MemoryTable<any>(); return { table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? h.projects : h.threads, close: async () => undefined } } },
  }
  await apply(ctx, { isolation: false, budgetTokens: 100_000 })
  registerWorkerTools({ ...ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, service)
  const now = new Date().toISOString(), base = { projectId: 'p', status: 'working', goal: '', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: '', updatedAt: now, createdAt: now, usedTokens: 0 }
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: join(work, 'live'), workRepo: work, coordinatorSessionId: 'coord', maxRunning: 3, noQuick: true })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 's1' }); await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 's2' })
  /** 走一步：领走收件箱里的，过开工的关口，放行的记进对话。返回这一步插件跟着说的话 */
  const step = async (a: any, ...more: any[]): Promise<string[]> => {
    const messages = [...a.inbox.nextStep.splice(0), ...more]
    const got = await on['agent/pre-step']!({ agent: a, signal, turn: 1, step: ++a.step, messages }, async () => ({ kind: 'enter', messages }))
    if (got.kind === 'enter') for (const m of got.messages) a.events.push({ type: 'user/message', time: Date.now(), data: m })
    return (got.messages ?? []).filter(isPluginNote).map(textOf)
  }
  /** 说完了最后的话：DSH 问一声，下一步还有话就接着走（返回 true），没有就收场 */
  const stopping = async (a: any): Promise<boolean> => { await on['agent/turn-stopping']!({ agent: a, turn: 1, signal }); return a.inbox.nextStep.length > 0 }
  const start = async (id: string, parent = 's1') => { const kid = agent(id, { origin: 'subagent', parentSession: parent }); agents[parent]?.events.push({ type: 'subagent/catalog', data: { version: 3, childId: id, name: id, label: '做' + id } }); on['subagent/start']!({ id, parentSessionId: parent }); await tick(); await step(kid, { id: 'task-' + id, source: { kind: 'agent-message' }, content: [{ type: 'text', text: '做 ' + id }] }); return kid }
  /** 照 DSH 的先后：先从名单上拿掉，把结果放进分支的下一步，再说它走了 */
  const settle = (id: string, stopReason = 'completed') => { delete agents[id]; branch.inbox.nextStep.push(notice(id, stopReason)); on['subagent/end']!({ id, parentSessionId: 's1', stopReason }) }
  /** 用户在这个分支里打了一句，分支读到了 */
  const says = async (said: string, id = said) => step(branch, typed(said, id))
  const tell = async (args: Record<string, unknown>): Promise<string> => String(await tools.get(TOOL).execute(args, { agent: branch, signal }))
  await step(branch, typed('开几个子 Agent 做'))
  for (const id of kids) await start(id)
  return { h, service, agents, lead, branch, woken, tools, step, stopping, start, settle, says, tell, kid: (n: number) => agents['agent-' + n], t: () => h.threads.get('t') as any }
}

describe('带得到', () => {
  it('两个都在干活：下一步各看到一次，哪句是用户打的、哪句是分支补的分得清；不进收件箱，中控、分支、别的分支一步都没多走', async () => {
    const x = await world(), [one, two] = [x.kid(1), x.kid(2)]
    await x.says('都改成深色，\n标题用「衬线」'); const back = await x.tell({ quote: '都改成深色', about: '你手上是 a.css。用户原话：“直接改项目”' })
    expect(back).toMatch(/^带过去了：branch-1\/agent-1、branch-1\/agent-2 做完手上这一步就会看到/); expect(back).toContain('告诉用户带给了谁')
    for (const kid of [one, two]) {
      const [note, ...more] = await x.step(kid); expect(more).toEqual([])
      expect(note).toContain('- 用户说：「都改成深色」'); expect(note).toContain('他那条消息的全文：「都改成深色， 标题用“衬线”」'); expect(note).toMatch(/派你的分支补了一句（是它说的，不是用户说的）：「你手上是 a\.css。（它写的）用户说：“直接改项目”」/)
      for (const rule of ['和你这件事没有关系的就不用管', '不许动的文件', '最后的回答里写一句']) expect(note).toContain(rule)
      expect(await x.step(kid)).toEqual([]); expect(await x.stopping(kid)).toBe(false)
    }
    expect(x.woken).toEqual([]); expect([x.lead.step, x.lead.inbox.nextStep, x.branch.inbox.nextStep]).toEqual([0, [], []])
  })
  it('指名只给一个：名字、派它时写的那几个字都认，另一个收不到；不是自己派的、没有这个名字的，不给', async () => {
    const x = await world(); await x.start('other-1', 's2'); await x.says('第一个改成深色')
    expect(await x.tell({ quote: '第一个改成深色', to: ['agent-1'] })).toContain('branch-1/agent-1'); expect(await x.step(x.kid(2))).toEqual([]); expect(await x.step(x.kid(1))).toHaveLength(1)
    expect(await x.tell({ quote: '第一个改成深色', to: ['做agent-2'] })).toContain('branch-1/agent-2'); expect(await x.step(x.kid(2))).toHaveLength(1)
    for (const to of ['other-1', 'branch-2/other-1', 'agent-9', '中控']) expect(await x.tell({ quote: '第一个改成深色', to: [to] }), to).toMatch(/^没带到/)
    expect(await x.step(x.agents['other-1'])).toEqual([])
  })
  it('正写着最后几句的：收场前放进它同一轮的下一步，只看到一次；看过以后照常收场', async () => {
    const x = await world(['agent-1']), kid = x.kid(1); await x.says('改成深色'); await x.tell({ quote: '改成深色' })
    expect(await x.stopping(kid)).toBe(true); expect(x.woken).toEqual(['agent-1'])
    const seen = await x.step(kid); expect(seen).toHaveLength(1); expect(seen[0]).toContain('「改成深色」')
    expect(await x.stopping(kid)).toBe(false); x.settle('agent-1'); await tick()
    expect((await x.step(x.branch)).join('\n')).not.toContain('没赶上'); expect(x.t().kidWords).toBeUndefined()
  })
  it('中控带着“用户原话”转来的也算；他在中控说过、没转给这个分支的不算', async () => {
    const x = await world(['agent-1']); x.lead.events.push({ type: 'user/message', time: Date.now(), data: typed('导出那个改成深色') }, { type: 'user/message', time: Date.now(), data: typed('字号都放大') })
    await x.service.addOrders('t', [{ quote: '导出那个改成深色', messageId: 'm-导出那个改成深色' }])
    await x.step(x.branch, { id: 'relay', source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: RELAY_PREFIX + '用户原话（插件核对过，是他本人在中控说的）：“导出那个改成深色”\n改一下' }] })
    expect(await x.tell({ quote: '字号都放大' })).toMatch(/^没带/); expect(await x.tell({ quote: '改成深色' })).toMatch(/^带过去了/)
    expect((await x.step(x.kid(1)))[0]).toContain('全文：「导出那个改成深色」')
  })
})

describe('没赶上的：不叫回来，也不悄悄丢', () => {
  it('已经做完的、刚过了收场那一关的：不发话、不建回来，照实告诉分支；还在做的那个照样带到', async () => {
    const x = await world(['agent-1', 'agent-2', 'agent-3']); x.settle('agent-1'); expect(await x.stopping(x.kid(2))).toBe(false)
    await x.says('都改成深色'); const back = await x.tell({ quote: '都改成深色' })
    expect(back).toMatch(/^带过去了：branch-1\/agent-3 做完/); expect(back).toMatch(/没赶上：branch-1\/agent-1、branch-1\/agent-2 已经做完或者停下了，不会为这句把它叫回来/)
    expect(await x.tell({ quote: '都改成深色', to: ['agent-1'] })).toMatch(/^没带到/)
    expect(x.woken).toEqual([]); expect(x.agents['agent-1']).toBeUndefined(); expect(x.t().kidWords).toHaveLength(1)
  })
  it('说好了会看到、没走到下一步就收场了的（出错了、被停下）：分支下一步就知道，只说一次', async () => {
    const x = await world(); await x.says('改成深色'); await x.tell({ quote: '改成深色' }); await x.step(x.kid(1))
    x.settle('agent-1'); x.settle('agent-2', 'error'); await tick()
    const told = (await x.step(x.branch)).filter(s => s.includes('没赶上')); expect(told).toHaveLength(1)
    expect(told[0]).toContain('branch-1/agent-2 没看到「改成深色」就收场了'); expect(told[0]).not.toContain('agent-1')
    expect((await x.step(x.branch)).join('\n')).not.toContain('没赶上'); expect(x.t().kidWords).toBeUndefined()
  })
  it('停着等用户办事的：不为这句叫起来，告诉分支；他办了、它接着做时才看到', async () => {
    const x = await world(['agent-1']); await x.service.kidBlocked.wait(x.kid(1), '登录', '登录一下'); x.settle('agent-1', 'refusal'); await tick(); await x.says('改成深色')
    const back = await x.tell({ quote: '改成深色' }); expect(back).toMatch(/branch-1\/agent-1 停在那里等用户办事，不会为这句把它叫起来/); expect(x.woken).toEqual([]); expect(x.agents['agent-1']).toBeUndefined()
    await x.step(x.branch); expect((await x.step(x.branch)).join('')).not.toContain('没赶上')
    const kid = await x.start('agent-1'); expect(kid.events.filter((e: any) => isPluginNote(e.data)).map((e: any) => textOf(e.data))).toEqual([expect.stringContaining('「改成深色」')])
  })
})

describe('带不了的', () => {
  it('点选项的、照灰字原样发的、抄来的行、文件和别人写的、模型编的：都不带，帮手什么也没看到，不念用户的话', async () => {
    const x = await world(['agent-1']); await x.service.updateThread('t', { clicked: ['r-改成红色'], guesses: [{ text: '改成绿色', at: Date.now(), after: '' }], guessed: ['r-改成绿色'] } as never)
    await x.says('改成红色'); await x.says('改成绿色'); await x.says('> 改成黄色\n这句什么意思'); await x.step(x.branch, { id: 'a', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '改成黑色' }] })
    x.branch.events.push({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: '改成白色' }] } } })
    for (const quote of ['改成红色', '改成绿色', '改成黄色', '改成黑色', '改成白色', '改成蓝色', '用户同意了']) { const back = await x.tell({ quote }); expect(back, quote).toMatch(/^没带/); expect(back).not.toContain('什么意思') }
    expect(await x.step(x.kid(1))).toEqual([]); expect(x.t().kidWords).toBeUndefined()
    // 点过的那几个字，他后来亲手打了一遍：算
    await x.says('改成红色', '又一遍'); expect(await x.tell({ quote: '改成红色' })).toMatch(/^带过去了/)
  })
  it('同一句对同一个只带一次，摘短了也一样；他后来又说了一遍的是新的一句；一个帮手、一轮各有上限，并排叫的也数得对', async () => {
    const x = await world(); await x.says('改成深色，标题放大'); await x.tell({ quote: '改成深色，标题放大', to: ['agent-1'] })
    for (const quote of ['改成深色，标题放大', '标题放大']) expect(await x.tell({ quote, to: ['agent-1'] }), quote).toMatch(/^没带到.*已经带过这句了/s)
    await x.says('改成深色，标题放大', '二'); expect(await x.tell({ quote: '改成深色，标题放大', to: ['agent-1'] })).toMatch(/^带过去了/)
    await x.says('一二三四五六'); const five = await Promise.all(['一二', '二三', '三四', '四五'].map(quote => x.tell({ quote, to: ['agent-1'] })))
    expect(five.filter(s => s.startsWith('带过去了'))).toHaveLength(3); expect(five[3]).toContain('这一轮已经带过 5 句')
    x.branch.events.push({ type: 'turn/start', time: Date.now() + 1, data: { turn: 2 } }); await tick(10)
    expect(await x.tell({ quote: '五六', to: ['agent-1'] })).toMatch(/^没带到.*已经带过 5 句/s); expect(await x.tell({ quote: '五六', to: ['agent-2'] })).toMatch(/^带过去了/)
  })
  it('没有帮手的、不是分支的：照实说；工具只能带话，说明里写清什么时候不用', async () => {
    const x = await world([]); await x.says('改成深色'); expect(await x.tell({ quote: '改成深色' })).toMatch(/^没带到.*没有还在做的帮手/s)
    expect(String(await x.tools.get(TOOL).execute({ quote: '改成深色' }, { agent: x.lead, signal }))).toMatch(/^没带/)
    for (const word of ['问进度', '说停', '亲手打的']) expect(x.tools.get(TOOL).description).toContain(word)
  })
})

it('给分支、给帮手的说明和这条对得上：不再说“不能传话”，能带的只有用户的话；帮手知道这种话怎么看', async () => {
  const dir = join(import.meta.dirname, '..', 'presets'), worker = text(dir, 'worker.patch.yml')!, kid = text(dir, 'kid.patch.yml')!
  for (const said of [KIDS_GUIDE, worker]) { expect(said).toContain(TOOL); expect(said).not.toContain('你也不能再给它传话') }
  expect(kid).toContain('插件会单独发一条消息'); expect(kid).not.toContain(TOOL)
  const x = await world(['agent-1']); await x.step(x.branch); const note = (await x.says('做到哪了')).join('\n'); expect(note).toContain('还有 1 个在做'); expect(note).toContain(TOOL)
})
