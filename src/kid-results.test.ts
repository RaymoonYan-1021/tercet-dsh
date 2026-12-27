/** 分支停下，它的帮手一个都不留，也绝不再把它叫起来；没做完的，下次开工时说清楚；要动副本的都等它们走；删分支连它们的对话一起删。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Delivery } from './delivery.js'
import { apply } from './index.js'
import { isKidNotice, unfinishedText } from './kid-results.js'
import { log } from './log.js'
import { isPluginNote, pluginNote } from './quick.js'
import { deletedSessionIds, deleteSession } from './routes.js'
import { BUDGET_EXHAUSTED, type ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'

const top = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-results-'))
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
beforeEach(() => log.reset())
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const tick = (ms = 5) => new Promise<void>(done => setTimeout(done, ms))
const textOf = (m: any): string => (m.content ?? []).map((c: any) => c.text ?? '').join('\n')
const human = (text: string, id = text) => ({ id, source: { kind: 'user', rpcId: 'r-' + id }, content: [{ type: 'text', text }] })
const fromLead = (text: string, id = text) => ({ id, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }] })

/** 照 DSH 源码（dsh-agent-loop 的 agent.ts、dsh-subagent 的 manager.ts）里收发、停止、收场的先后做的一棵小树：一轮什么时候结束由考题说。 */
class Host {
  agents: Record<string, any> = {}
  on: Record<string, (...a: any[]) => any> = {}
  /** 帮手叫停以后多久才走 */
  leaving = 2
  agent(id: string, header: Record<string, unknown>, events: any[] = []): any {
    const host = this, queues = { nextStep: [] as any[], nextTurn: [] as any[] }
    class Agent {
      id = id; ctx = {}; status = 'idle'; turns = 0; stop = new AbortController(); latched = false; events = events
      session = { id, header, snapshotEvents: () => this.events }
      inbox = { get nextStep() { return queues.nextStep }, get nextTurn() { return queues.nextTurn }, clear: () => { queues.nextStep = []; queues.nextTurn = [] },
        remove: (x: string) => { const n = queues.nextStep.length + queues.nextTurn.length; queues.nextStep = queues.nextStep.filter(m => m.id !== x); queues.nextTurn = queues.nextTurn.filter(m => m.id !== x); return queues.nextStep.length + queues.nextTurn.length < n } }
      steer(m: any) { this.send(m, 'nextStep') }
      followup(m: any) { this.send(m, 'nextTurn') }
      send(m: any, to: 'nextStep' | 'nextTurn') {
        const late = this.status === 'running' && this.stop.signal.aborted
        queues[late ? 'nextTurn' : to].push(m)
        if (this.status !== 'running') this.run(); else if (late) this.latched = true
      }
      run() { this.turns++; this.stop = new AbortController(); this.latched = false; this.set('running'); this.events.push({ type: 'turn/start', data: { turn: this.turns } }) }
      set(status: string) { this.status = status; host.on['agent/status']?.({ agent: this, status }) }
      /** 这一轮收场：先记下来，再闲下来；停止之后又有人叫过它、收件箱里还有话的，马上又开一轮；什么都没有的，DSH 把它收走 */
      end(reason: unknown = { kind: 'completed' }) {
        this.events.push({ type: 'turn/end', data: { reason } }); this.set('idle')
        if (this.latched && queues.nextStep.length + queues.nextTurn.length) this.run()
        else if (!(queues.nextStep.length + queues.nextTurn.length)) delete host.agents[id]
      }
    }
    return this.agents[id] = new Agent()
  }
  kid(id: string): any {
    const a = this.agent(id, { origin: 'subagent', parentSession: 's1', delegationDepth: 2 }); a.run()
    this.on['subagent/start']({ id, parentSessionId: 's1' }); return a
  }
  /** 帮手收场：先不占名额，再把结果送给还在的分支（闲着就叫醒它），最后才说它走了 */
  settle(id: string, stopReason: string, said = '') {
    delete this.agents[id]
    const branch = this.agents.s1
    if (branch) branch[branch.status === 'idle' ? 'followup' : 'steer'](notice(id, stopReason, said))
    this.on['subagent/end']({ id, parentSessionId: 's1', stopReason })
  }
  interrupt = (id: string) => {
    const a = this.agents[id]
    if (!a || a.stop.signal.aborted) return
    a.stop.abort()
    setTimeout(() => { if (id === 's1') a.end({ kind: 'aborted', reason: { kind: 'user' } }); else this.settle(id, 'aborted') }, id === 's1' ? 1 : this.leaving)
  }
}
const notice = (id: string, stopReason: string, said = ''): any => ({ id: 'n-' + id, source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, stopReason }, content: [{ type: 'text', text: `Background subagent branch-1/${id} ${stopReason === 'completed' ? 'finished' : 'was stopped before it finished.'}` }, ...said ? [{ type: 'text', text: said }] : []] })

/** 一个正在干活、派了帮手的分支，插件真的接在 DSH 上。tables 是上一次留下的登记（DSH 重启）。 */
async function world(more: Record<string, unknown> = {}, tables?: { projects: MemoryTable<any>; threads: MemoryTable<any> }) {
  const work = mkdtempSync(join(top, 'w-')), h = fakeHost(work), dsh = new Host(), stops: Array<() => unknown> = [], routes: Record<string, any> = {}, tools = new Map<string, any>(), said: any[] = [], tasks: any[] = []
  const projects = tables?.projects ?? h.projects, threads = tables?.threads ?? h.threads
  let service!: ThreadsService
  const lead = dsh.agent('coord', { cwd: work }, said)
  lead.followup = lead.steer = (m: unknown) => { tasks.push(m) }
  const ctx: any = {
    ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { dsh.on[name] = fn; return () => undefined }, effect: (fn: () => () => unknown) => { stops.push(fn()) },
    inject: (_deps: string[], fn: (sub: any) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: any) => { routes[r.path] = r.fetch } } } }),
    provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
    agents: { get: (id: string) => dsh.agents[id], list: () => Object.values(dsh.agents) },
    sessions: { get: () => undefined },
    subagents: { ...h.ctx.subagents, interrupt: dsh.interrupt, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }) },
    workspaceRegistry: { list: () => [], archiveSession: async () => undefined, unarchiveSession: async () => undefined, resolveByPath: async () => undefined },
    storageDomain: { open: async (spec: { name: string }) => { const meta = new MemoryTable<any>(); return { table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? projects : threads, close: async () => undefined } } },
  }
  await apply(ctx, { isolation: false, budgetTokens: 100_000 })
  service.settleMs = 0
  if (!tables) {
    await projects.put('p', { id: 'p', name: 'n', liveFolder: join(work, 'live'), workRepo: work, coordinatorSessionId: 'coord', maxRunning: 3, noQuick: true })
    await threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 's1', status: 'working', goal: '', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: '', updatedAt: new Date().toISOString(), createdAt: '2026-01-01T00:00:00Z', usedTokens: 0, ...more })
  }
  const header = { cwd: work, origin: 'subagent', parentSession: 'coord' }
  /** DSH 开始分支的一步：领走收件箱里的，交给插件，放行了、又没被停下的记进对话。during 在插件看过以后、记进对话之前 */
  const step = async (n = 1, a = dsh.agents.s1, during?: () => void) => {
    const claimed = [...a.inbox.nextStep]; for (const m of claimed) a.inbox.remove(m.id)
    if (n === 1 && a.inbox.nextTurn.length) { claimed.push(a.inbox.nextTurn[0]); a.inbox.remove(claimed.at(-1).id) }
    const got = await dsh.on['agent/pre-step']({ agent: a, signal: a.stop.signal, turn: a.turns, step: n, messages: claimed }, async () => ({ kind: 'enter', messages: claimed }))
    during?.()
    if (got.kind === 'enter' && !a.stop.signal.aborted) for (const m of got.messages) a.events.push({ type: 'user/message', data: m })
    return got as { kind: string; messages?: any[] }
  }
  /** 分支开工，派出这几个帮手 */
  const working = async (...kids: string[]) => { const b = dsh.agent('s1', header); b.followup(human('开几个子 Agent 做')); await step(); for (const k of kids) dsh.kid(k); await tick(); return b }
  const notes = (got: { messages?: any[] }) => (got.messages ?? []).filter(isPluginNote).map(textOf).filter(x => x.includes('帮手'))
  return { h, dsh, ctx, service, routes, tools, said, work, projects, threads, step, working, notes, header, t: () => threads.get('t'), alive: () => service.kids.alive(threads.get('t')).map(k => k.id),
    /** 等分支和帮手（stuck 里的除外）都停稳，再多等一会儿看有没有谁又动起来 */
    still: async (...stuck: string[]) => { await vi.waitFor(() => { expect(Object.values(dsh.agents).filter(a => a.id !== 'coord' && a.status === 'running').map(a => a.id)).toEqual(stuck) }, { timeout: 5000 }); await tick(40) },
    close: async () => { for (const s of stops) await s?.() } }
}
type World = Awaited<ReturnType<typeof world>>
const using = async (x: World, fn: (x: World) => Promise<void>) => { try { await fn(x) } finally { await x.close(); await tick() } }

describe('分支停下，它的帮手一个都不留', () => {
  const ways: Array<[string, (x: World) => unknown, unknown?]> = [
    ['用户按了停止（DSH 自己停的，不经过插件）', x => x.dsh.interrupt('s1')],
    ['中控照用户的话停', x => x.service.stopThread(x.t(), x.dsh.agents.coord)],
    ['暂停项目', x => x.service.setPaused('p', true)],
    ['归档项目', x => x.service.setArchived('p', true)],
    ['标成已完成', x => x.service.completeThread(x.t(), 'user')],
    ['预算用完：下一步不放行', async (x) => { x.dsh.agents.s1.events.push({ type: 'assistant/message', data: { usage: { totalTokens: 200_000 } } }); expect(await x.step(2)).toEqual({ kind: 'reject' }); expect(x.t().failure).toBe(BUDGET_EXHAUSTED); x.dsh.agents.s1.end({ kind: 'blocked' }) }],
    ['出错了', x => x.dsh.agents.s1.end({ kind: 'error', error: { message: '断网', code: 'TRANSPORT' } })],
    ['这一轮说完了', x => x.dsh.agents.s1.end()],
  ]
  for (const [how, stop] of ways) it(how + '：两个帮手都停，分支不会又动起来，登记里记着它们没做完', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b')
    expect(x.alive()).toEqual(['a', 'b'])
    await stop(x); await x.still()
    expect(x.alive()).toEqual([]); expect(b.turns).toBe(1); expect(b.inbox.nextTurn).toEqual([])
    expect(x.t().kidsOut).toMatchObject([{ id: 'a', name: 'branch-1/a', left: { why: 'stopped' } }, { id: 'b', name: 'branch-1/b', left: { why: 'stopped' } }])
  })))
  it('没停成的那个（DSH 报错）记日志，别的照样停；它的下一步也开不了工。分支没在干活时，用户在帮手自己的对话里跟它说话也一样，不算分支派的', () => world().then(x => using(x, async () => {
    await x.working('a', 'bad')
    const real = x.ctx.subagents.interrupt, errors = vi.spyOn(log, 'error')
    x.ctx.subagents.interrupt = (id: string) => { if (id === 'bad') throw new Error('停不下'); real(id) }
    real('s1'); await x.still('bad')
    expect(x.alive()).toEqual(['bad']); expect(errors.mock.calls.some(c => String(c[1]).includes('没能停下 branch-1 的一个帮手'))).toBe(true)
    expect(await x.step(2, x.dsh.agents.bad)).toEqual({ kind: 'reject' })
    const before = x.t().kidsOut, again = x.dsh.kid('a'); await tick()
    expect(await x.step(1, again)).toEqual({ kind: 'reject' }); expect(x.t().kidsOut).toEqual(before)
  })))
  it('分支正干着，帮手照常开工', () => world().then(x => using(x, async () => { await x.working('a'); expect(await x.step(1, x.dsh.agents.a)).toMatchObject({ kind: 'enter' }) })))
})

describe('停下的分支不会被帮手的结果叫起来', () => {
  it('有一份结果留在收件箱里、用户还有一句话排着：停下以后拿掉的只有结果，那句话原样留着，别的帮手收场也不替他把它发出去', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b', 'c')
    x.dsh.settle('a', 'completed', 'A 查到了'); b.followup(human('还有一件事')); b.steer(pluginNote('过时的提示', '提示')); b.steer(fromLead('【中控安排】先看看'))
    expect(b.inbox.nextStep).toHaveLength(3)
    // b 在分支正被停下、还没停稳的时候收场：DSH 会记着“有人叫过”，一停稳就开新的一轮。c 在停稳以后才收场
    x.dsh.leaving = 20
    x.dsh.interrupt('s1'); x.dsh.settle('b', 'completed', 'B 也好了'); await x.still()
    expect(b.turns).toBe(1); expect(b.status).toBe('idle'); expect(x.alive()).toEqual([])
    expect([...b.inbox.nextStep, ...b.inbox.nextTurn].map(textOf)).toEqual(['Agent lead sent a message: \n【中控安排】先看看', '还有一件事'])
    expect(x.t().kidsOut.map((k: any) => [k.id, k.result])).toEqual([['a', 'Background subagent branch-1/a finished\nA 查到了'], ['b', 'Background subagent branch-1/b finished\nB 也好了'], ['c', undefined]])
  })))
  it('正在干活时一条都不拦；没读到就停了的不算读到；用户、中控的话什么时候都不拦', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b')
    x.dsh.settle('a', 'completed', 'A 好了'); expect(b.inbox.nextStep.map((m: any) => m.id)).toEqual(['n-a'])
    expect((await x.step(2)).messages!.filter(m => !isPluginNote(m)).map(m => m.id)).toEqual(['n-a'])
    x.dsh.settle('b', 'aborted'); expect(b.inbox.nextStep, '不是跟着分支停的（用户单独停了这一个），照说').toHaveLength(1); await x.step(3); b.end(); await x.still()
    expect(x.t().kidsOut, '两个都读到了，一停就划掉').toBeUndefined()
    const c = await x.working('c'); c.followup(human('排着')); x.dsh.interrupt('s1'); await x.still(); expect(c.turns).toBe(1)
    c.followup(human('接着做')); expect(c.turns).toBe(2)
  })))
  it('DSH 换了办法、拦不住：写进日志；只为一份结果开的一轮不放行，结果留着；和用户的话一起领到的照常放行', () => world().then(x => using(x, async () => {
    const errors = vi.spyOn(log, 'error'), b = x.dsh.agent('s1', x.header); b.followup(human('做')); await x.step(); Object.defineProperty(b, 'steer', { value: undefined })
    x.dsh.kid('a'); await tick(); expect(errors.mock.calls.some(c => String(c[1]).includes('没能拦住帮手给停着的分支送结果'))).toBe(true)
    b.inbox.nextTurn.push(notice('a', 'completed', '结果')); expect(await x.step()).toEqual({ kind: 'reject' }); await tick()
    expect(x.t().kidsOut).toMatchObject([{ id: 'a', result: expect.stringContaining('结果') }])
    b.inbox.nextStep.push(notice('z', 'completed')); b.inbox.nextTurn.push(human('接着')); expect(await x.step()).toMatchObject({ kind: 'enter' })
  })))
})

describe('分支收场：DSH 自己给中控送的那条通知，送进去之前就不收', () => {
  /** 中控是真的会被叫起来的那种；分支开工、收场都照 DSH 的先后来 */
  const room = () => world().then((x) => {
    const lead = x.dsh.agent('coord', { cwd: 'w' })
    const starts = () => x.dsh.on['subagent/start']({ id: 's1', parentSessionId: 'coord' })
    const settles = (stopReason = 'completed', id = 's1') => lead[lead.status === 'idle' ? 'followup' : 'steer'](notice(id, stopReason, '答完了'))
    return { ...x, lead, starts, settles, waiting: () => [...lead.inbox.nextStep, ...lead.inbox.nextTurn].map((m: any) => m.id) }
  })
  it('中控闲着：一轮都不开，收件箱里也不留；分支再开工几次、怎么收场的都一样', () => room().then(x => using(x, async () => {
    for (const how of ['completed', 'aborted', 'error', 'refusal']) { x.starts(); x.settles(how); await tick() }
    expect([x.lead.turns, x.lead.status, x.waiting()]).toEqual([0, 'idle', []]); expect(x.projects.get('p').turnNotes).toBeUndefined()
  })))
  it('用户的话、分支回报、插件的请求照旧叫得醒；中控正说着时也不收那条通知，别的照收，先后不变', () => room().then(x => using(x, async () => {
    x.starts(); x.settles(); x.lead.followup(human('看一下进度')); expect([x.lead.turns, x.waiting().length]).toEqual([1, 1])
    const report = { id: 'r1', source: { kind: 'agent-message', senderSessionId: 's1' }, content: [{ type: 'text', text: '【分支回报】停在半路' }] }, second = human('第二句')
    x.settles(); x.lead.steer(report); x.settles(); x.lead.followup(second); expect(x.waiting().slice(0, 1)).toEqual(['r1']); expect(x.waiting().at(-1)).toBe(second.id); expect(x.waiting()).toHaveLength(3)
    x.lead.inbox.clear(); x.lead.end(); const next = x.dsh.agent('coord', { cwd: 'w' }); x.starts(); next.followup(pluginNote('先看一遍', '请求')); expect(next.turns).toBe(1)
  })))
  it('分支已经不在登记里的子 Agent 收场，照 DSH 的办', () => room().then(x => using(x, async () => { x.starts(); x.settles('completed', '不是分支'); expect(x.lead.turns).toBe(1) })))
  it('DSH 换了办法、拦不住：写进日志，不抛错；那一轮照旧在第一步拒绝，记成空轮次', () => room().then(x => using(x, async () => {
    const errors = vi.spyOn(log, 'error'); Object.defineProperty(x.lead, 'steer', { value: undefined }); x.starts()
    expect(errors.mock.calls.some(c => String(c[1]).includes('没能拦住 DSH 自己的“子助手完成”通知'))).toBe(true)
    x.lead.inbox.nextTurn.push(notice('s1', 'completed')); x.lead.turns = 4; expect(await x.step(1, x.lead)).toEqual({ kind: 'reject' }); expect(x.projects.get('p').turnNotes.silent).toEqual([4])
  })))
  it('排着没人读的话重新送时，收件箱里夹着一条收场通知也不碍事', () => room().then(x => using(x, async () => {
    const mine = human('还在吗'); x.starts(); x.lead.inbox.nextTurn.push(mine); x.lead.inbox.nextTurn.push(notice('s1', 'completed'))
    x.service.wakeIfStuck(x.lead); await new Promise(done => setTimeout(done, 1300)); expect(x.lead.turns).toBe(1); expect(x.waiting()).toContain(mine.id)
  })))
})

describe('没做完的，下次开工时说清楚', () => {
  it('停过以后用户又说话：没做完的说清别等、先看留下了什么；做完了没读到的把结果补上；DSH 那条英文的不重复给；说过一次就划掉', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b')
    x.dsh.settle('a', 'completed', 'A 的结论'); x.dsh.interrupt('s1'); await x.still()
    const next = x.dsh.agents.s1 ?? x.dsh.agent('s1', x.header, b.events)
    next.inbox.nextStep.push(notice('b', 'aborted')); next.followup(human('接着做'))
    const got = await x.step(1, next), told = x.notes(got)
    expect(told).toHaveLength(1); expect(told[0]).toMatch(/^（插件提示，不是用户说的）你之前派出去的 1 个帮手（branch-1\/b）没做完就停下了.*别等.*先看清它们在副本里留下了什么/)
    expect(told[0]).toContain('有 1 个是做完了的'); expect(told[0]).toContain('A 的结论')
    expect(got.messages!.some(isKidNotice)).toBe(false); expect(got.messages![0].id).toBe('接着做')
    next.end(); await x.still(); expect(x.t().kidsOut).toBeUndefined()
    next.followup(human('再说一句')); expect(x.notes(await x.step(1, next))).toEqual([])
  })))
  it('这句话还没进它的对话就又被停下了：不算说过，下次再说', () => world().then(x => using(x, async () => {
    const b = await x.working('a'); x.dsh.interrupt('s1'); await x.still()
    const again = x.dsh.agent('s1', x.header, b.events); again.followup(human('接着'))
    expect(x.notes(await x.step(1, again, () => again.stop.abort()))).toHaveLength(1); again.end({ kind: 'aborted', reason: { kind: 'user' } }); await x.still()
    expect(x.t().kidsOut).toMatchObject([{ id: 'a', told: expect.any(String) }])
    const third = x.dsh.agent('s1', x.header, b.events); third.followup(human('再接着')); expect(x.notes(await x.step(1, third))).toHaveLength(1)
  })))
  it('DSH 退出（没有任何收场的通知）、再打开：插件叫它接着做时一起说；上次已经读到结果的不提', () => world().then(async (x) => {
    const b = await x.working('a', 'b', 'c'); x.dsh.settle('a', 'completed', 'A 好了'); await x.step(2); const events = b.events
    expect(x.t().pickUp).toMatchObject({ midTurn: true }); await x.close()
    await using(await world({}, x), async (y) => {
      await vi.waitFor(() => expect(y.t().pickUp).toMatchObject({ cutOff: true }))
      const back = y.dsh.agent('s1', y.header, events); back.followup(fromLead('【中控安排】刚才被打断了'))
      const told = y.notes(await y.step(1, back)); expect(told).toHaveLength(1); expect(told[0]).toContain('2 个帮手（branch-1/b、branch-1/c）没做完就停下了')
    })
  }))
  it('两轮紧挨着、帮手还在干：不说它没做完，也不在它们写着的时候换基线；走了的那个照说', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b'), refresh = vi.spyOn(Delivery.prototype, 'refresh').mockRejectedValue(new Error('不该动副本'))
    ;(x.service.config as any).isolation = true; await x.threads.put('t', { ...x.t(), worktreePath: x.work, branch: 'thread/branch-1' })
    x.dsh.settle('b', 'aborted'); b.followup(human('第二件')); b.turns++
    const told = x.notes(await x.step()); expect(told).toHaveLength(2); expect(told[0]).toMatch(/刚收场的帮手[^]*branch-1\/b[^]*没做完/); expect(told[1]).toContain('还有 1 个在做（branch-1/a）'); expect(refresh).not.toHaveBeenCalled(); expect(x.alive()).toEqual(['a'])
    x.dsh.settle('a', 'completed'); b.followup(human('第三件')); await x.step(); expect(refresh).toHaveBeenCalledTimes(1)
  })))
  it('刚停下马上又说话：上一轮的帮手还没走干净，等它们走了才动副本', () => world().then(x => using(x, async () => {
    const b = await x.working('a'); x.dsh.leaving = 300; let left: string[] | undefined
    vi.spyOn(x.service.prep, 'ensure').mockImplementation(async () => { left = x.alive(); return undefined })
    x.dsh.interrupt('s1'); await vi.waitFor(() => expect(b.status).toBe('idle')); expect(x.alive()).toEqual(['a'])
    const next = x.dsh.agent('s1', x.header, b.events); next.followup(human('接着'))
    expect(x.notes(await x.step(1, next))).toHaveLength(1); expect(left).toEqual([])
    expect(next.inbox.nextStep, '它这时才送来的“被停下了”不收，不为它多走一步').toEqual([])
  })))
  it('预算用完的那一步正好领到两份：做完的那份没读到，留着；被预算拦下的算没做完。加了预算以后一句话说清，只说一次', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b'); b.events.push({ type: 'assistant/message', data: { usage: { totalTokens: 200_000 } } })
    expect(await x.step(1, x.dsh.agents.b)).toEqual({ kind: 'reject' }); x.dsh.settle('a', 'completed', 'A 好了'); x.dsh.settle('b', 'refusal')
    expect(await x.step(2)).toEqual({ kind: 'reject' }); b.end({ kind: 'blocked' }); await x.still()
    await x.service.setBudgetOwn('t', 900_000); const next = x.dsh.agent('s1', x.header, b.events); next.followup(human('预算加了，接着做'))
    const got = await x.step(1, next), told = x.notes(got); expect(told).toHaveLength(1); expect(told[0]).toContain('1 个帮手（branch-1/b）没做完就停下了'); expect(told[0]).toContain('A 好了'); expect(got.messages!.some(isKidNotice)).toBe(false)
  })))
  it('用户打字叫停（帮手跟着停，分支这一轮还开着）：当场那一句说过了，下次开工不再说；它们各自的“被停下了”不当成没读到', () => world().then(x => using(x, async () => {
    const b = await x.working('a', 'b'); x.dsh.leaving = 60; b.followup(human('先停一下')); b.turns++
    const told = x.notes(await x.step()); expect(told).toHaveLength(1); expect(told[0]).toContain('你派的 2 个帮手（branch-1/a、branch-1/b）已经一起停了')
    await vi.waitFor(() => expect(x.alive()).toEqual([])); await x.step(2); b.end(); await x.still(); expect(x.t().kidsOut).toBeUndefined()
    const next = x.dsh.agent('s1', x.header, b.events); next.followup(human('接着做')); expect(x.notes(await x.step(1, next))).toEqual([])
  })))
  it('那句话：只有没做完的、只有补结果的都说得通；太长的结果截断', async () => {
    expect(unfinishedText([{ id: 'a', name: '' }])).toContain('你之前派出去的 1 个帮手没做完就停下了')
    expect(unfinishedText([{ id: 'a', name: 'x', result: 'R' }])).toBe('（插件提示，不是用户说的）你之前派出去的帮手里，有 1 个做完了的，结果当时没送到你这里，补在下面：\n\nR')
    await using(await world(), async (x) => { const b = await x.working('a'); x.service.kidResults.missed(b, notice('a', 'completed', 'x'.repeat(9000))); await tick(); expect(x.t().kidsOut[0].result.length).toBeLessThan(4100); expect(x.t().kidsOut[0].result).toMatch(/中间省略 \d+ 字/) })
  })
})

describe('要动副本的，看的是“还有没有人在动”，不只看分支自己', () => {
  it('分支停了、帮手还没走：写回、挑着写回、写回剩下的、换基线、退回、收副本、移除项目都等；走了就行', () => world({ status: 'packaged', package: { name: 'k', zipPath: 'k.zip', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'M' }] } }).then(x => using(x, async () => {
    const post = async (path: string, body: unknown) => { const r = await x.routes['/api/tercet-dsh/' + path](new Request('http://x/', { method: 'POST', body: JSON.stringify(body) })); return JSON.stringify(await r.json()) }
    registerCoordinatorTools({ get: () => undefined, tools: { register: (d: any) => { x.tools.set(d.name, d); return () => undefined } } } as never, x.service)
    const tool = (name: string, args: unknown) => x.tools.get(name).execute(args, { agent: x.dsh.agents.coord, signal: new AbortController().signal })
    x.dsh.kid('a')
    const delivery = new Delivery(x.service), busy = '正在干活', old = { ...x.t(), status: 'resolved', updatedAt: '2026-01-01T00:00:00Z', worktreePath: x.work, branch: 'b', baseCommit: 'c', repositoryRoot: x.work }
    const resting = () => (x.service.disk as any).resting(old, x.projects.get('p'), Date.now())
    expect(x.service.inUse(x.t())).toBe(true)
    for (const mode of ['Apply', 'Undo']) expect(await post('writeback', { threadId: 't', mode })).toContain(busy)
    expect(await post('write-picked', { threadId: 't' })).toContain(busy); expect(await post('pack-rest', { threadId: 't' })).toContain(busy)
    expect(await tool('thread_package', { name: 'branch-1' })).toContain(busy); expect(await tool('thread_writeback', { name: 'branch-1', action: 'apply', quote: '写回 branch-1' })).toContain(busy)
    expect((delivery as any).busy(x.t())).toBe(true); expect((x.service.rewind as any).busy(x.t())).toBe(true); expect(resting()).toBe(false)
    await expect(x.service.removeProject('p')).rejects.toThrow('还有分支在干活')
    vi.spyOn(delivery as any, 'handOver').mockResolvedValue(undefined); vi.spyOn(x.service, 'policyFor').mockReturnValue({} as never)
    expect(await delivery.refresh('t', new AbortController().signal, { idle: true })).toMatchObject({ main: '', moved: false })
    delete x.dsh.agents.a; expect(x.service.inUse(x.t()), '刚从名单上拿掉、DSH 还没说它走了：再等一下').toBe(true)
    x.dsh.settle('a', 'completed')
    expect(x.service.inUse(x.t())).toBe(false); expect((delivery as any).busy(x.t())).toBe(false); expect((x.service.rewind as any).busy(x.t())).toBe(false); expect(resting()).toBe(true)
  })))
  it('标成已完成：等帮手也走了才存没交付的改动', () => world().then(x => using(x, async () => {
    ;(x.service.config as any).isolation = true; await x.threads.put('t', { ...x.t(), worktreePath: x.work, branch: 'thread/branch-1' })
    const b = x.dsh.agent('s1', x.header); b.run(); x.dsh.kid('a'); x.dsh.leaving = 300; let left: string[] | undefined
    vi.spyOn(Delivery.prototype, 'keep').mockImplementation(async () => { left = x.alive(); return { added: 1, changed: 0, deleted: 0 } as never })
    await x.service.completeThread(x.t(), 'user'); await x.service.kept()
    expect(left).toEqual([]); expect(x.t().doneNote).toContain('存下了')
  })))
})

describe('删掉分支，帮手的对话一起删', () => {
  it('删分支、删整个中控对话：先停下它和帮手、等走干净，再删它们的对话；干过活早就走了的帮手也删；别的对话不动', async () => {
    for (const lead of [false, true]) await using(await world(), async (x) => {
      const home = mkdtempSync(join(top, 'home-')), before = process.env.DSH_HOME, dir = (id: string) => join(home, 'sessions', '--ws--', id)
      process.env.DSH_HOME = home
      try {
        for (const id of ['s1', 'a', 'gone', 'coord', 'other']) { mkdirSync(dir(id), { recursive: true }); writeFileSync(join(dir(id), 'log'), 'x') }
        const told: string[] = []; x.ctx.emit = (_e: string, id: string) => { told.push(id) }
        const b = await x.working('a'), get = x.ctx.get
        x.ctx.get = (n: string) => n === 'sessionController' ? { projections: async (r: any) => r.sessionId === 's1' ? { values: { subagentCatalog: [{ id: 'gone' }, { id: 'a' }] } } : { values: {} } } : get(n)
        await deleteSession(x.service, lead ? 'coord' : 's1')
        expect(b.stop.signal.aborted).toBe(true); expect(x.dsh.agents.a).toBeUndefined(); expect(b.turns).toBe(1); expect(x.t()).toBeUndefined()
        expect(['s1', 'a', 'gone', 'coord', 'other'].filter(id => existsSync(dir(id)))).toEqual(lead ? ['other'] : ['coord', 'other'])
        expect([...deletedSessionIds()].sort()).toEqual(['a', ...lead ? ['coord'] : [], 'gone', 's1']); expect([...told].sort()).toEqual([...deletedSessionIds()].sort())
      } finally { if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before }
    })
  })
  it('DSH 说不出派过哪些：写日志，登记里记着的照删，分支照样删得掉', () => world().then(x => using(x, async () => {
    const warn = vi.spyOn(log, 'warn'); await x.threads.put('t', { ...x.t(), kidsOut: [{ id: 'k9', name: 'x' }] })
    x.ctx.get = (n: string) => n === 'sessionController' ? { projections: async () => { throw new Error('读不了') } } : undefined
    expect(await x.service.emptyOut([x.t()])).toEqual(['k9']); expect(warn.mock.calls.some(c => String(c[1]).includes('派过哪些帮手'))).toBe(true)
    x.ctx.get = (n: string) => n === 'sessionController' ? { projections: () => new Promise(() => undefined) } : undefined
    expect(await x.service.kids.chats(x.t(), 20)).toEqual(['k9'])
  })))
})
