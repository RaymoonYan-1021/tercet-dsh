/** 断了的帮手叫回来接着做：DSH 关了、断网这类断的，插件自己接上时叫回原来那几个；用户打了字的，由分支看他的话用工具叫；他叫停的、交付过的、断过两次的不叫。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { BUDGET_BACK_TEXT } from './budget.js'
import { hooksFor } from './hooks.js'
import { log } from './log.js'
import { PICK_UP_TEXT } from './pickup.js'
import { TASK_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadsConfig } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-back-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1_000_000, maxRunning: 3, downloadsDir: '', isolation: false }
let n = 0
const typed = (text: string) => ({ id: 'u' + ++n, source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] })
/** 插件经中控发给分支的：DSH 在前面另加一块“谁发来的” */
const fromLead = (text: string) => ({ id: 'l' + ++n, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }] })
const pickUp = () => fromLead(TASK_PREFIX + PICK_UP_TEXT), goOn = () => fromLead(TASK_PREFIX + '用户点了“接着做”。先看清单和任务书还差什么，做完并验证，再交付；真做不下去，就用 thread_ask_user 说清楚卡在哪。')
const textOf = (m: any): string => m.content.map((c: any) => c.text).join('')
const ev = (type: string, data: any = {}) => ({ type, time: Date.now(), data })
const wrote = (path: string) => { const id = 'c' + ++n; return [ev('step/start'), ev('tool/call', { callId: id, name: 'write', arguments: JSON.stringify({ file_path: path }) }), ev('tool/result', { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'ok' }] } })] }

/** 一个分支和它派出去的帮手。对话记录、登记留在盘上（records、h），boot 是 DSH 又起来了：内存里的都没了。 */
async function world(...ids: string[]) {
  const h = fakeHost(root), events: any[] = [{ type: 'system/message', data: {} }], records: Record<string, any[]> = {}, calls: Array<{ to: string; text: string }> = [], refuse: Record<string, string[]> = {}
  const x: any = { h, events, records, calls, refuse, t: () => h.threads.get('t'), alive: () => [...x.agents.keys()].filter((id: string) => ids.includes(id)).sort() }
  const boot = async (): Promise<void> => {
    const on: Record<string, (info: any) => void> = {}, agents = new Map<string, any>(), tools = new Map<string, any>()
    const agent = (id: string, header: object, logged: any[]): any => {
      const a: any = { id, ctx: {}, status: 'running', session: { id, header, snapshotEvents: () => logged }, inbox: { nextStep: [] as any[], nextTurn: [] as any[], clear() { a.inbox.nextStep = []; a.inbox.nextTurn = [] }, remove: () => true } }
      a.steer = (m: any) => { a.inbox.nextStep.push(m) }; a.followup = (m: any) => { a.inbox.nextTurn.push(m) }
      agents.set(id, a); return a
    }
    agent('coord', {}, [])
    const rise = (id: string): void => { agent(id, { origin: 'subagent', parentSession: 'sb' }, records[id] ??= []); records[id].push(ev('turn/start')); on['subagent/start']({ id, parentSessionId: 'sb' }) }
    const settle = (id: string, stopReason = 'completed', reason: object = { kind: stopReason }): void => {
      records[id].push(ev('turn/end', { reason })); agents.delete(id)
      x.branch.steer({ id: 'n' + ++n, source: { kind: 'subagent-settled', senderSessionId: id, stopReason }, content: [{ type: 'text', text: id + ' 的结果' }] })
      on['subagent/end']({ id, parentSessionId: 'sb', stopReason })
    }
    const ctx: any = {
      ...h.ctx, on: (name: string, fn: any) => { on[name] = fn; return () => undefined }, agents: { get: (id: string) => agents.get(id), list: () => agents.values() }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
      get: (name: string) => name === 'sessionPersistence' ? { stat: async () => ({ header: { origin: 'subagent', parentSession: 'sb' } }) } : name === 'sessionController' ? { events: async (r: any) => ({ records: records[r.address.childSessionId].map(event => ({ event })) }) } : h.ctx.get(name),
      subagents: {
        ...h.ctx.subagents, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }), interrupt: (id: string) => { if (agents.has(id)) queueMicrotask(() => settle(id, 'aborted', { kind: 'aborted', reason: { kind: 'user' } })) },
        sendMessage: async (from: any, to: string, content: any) => { expect(from).toBe(x.branch); calls.push({ to, text: content[0].text }); const code = refuse[to]?.shift(); if (code) throw Object.assign(new Error(code), { code }); rise(to); return 'm' },
      },
    }
    const s = new ThreadsService(ctx, { ...config }, h.projects, h.threads), { preStep } = hooksFor(ctx, s)
    s.kids.attach(); s.dispatch.attach(); s.kids.onNews(news => s.kidResults.news(news)); s.kids.onNews(news => s.kidProgress.news(news)); s.kidBack.againMs = 5; registerWorkerTools(ctx, s)
    let stop = new AbortController()
    Object.assign(x, {
      s, agents, tools, rise, settle,
      /** 分支开一轮：给它看的都进了对话，返回插件说的和领到的，一条一条 */
      open: async (...messages: any[]) => { stop = new AbortController(); x.branch = agent('sb', { origin: 'subagent', parentSession: 'coord' }, events); events.push(ev('turn/start', { turn: ++n })); return x.step(1, ...messages) },
      step: async (at = 2, ...more: any[]) => {
        await new Promise(done => setTimeout(done, 3)) // 记录里的时间只到毫秒：叫回来之前和之后送到的，要分得出先后
        const messages = [...x.branch.inbox.nextStep, ...more]; x.branch.inbox.nextStep = []
        const r = await preStep({ agent: x.branch, signal: stop.signal, turn: n, step: at, messages } as never, async () => ({ kind: 'enter', messages })) as any
        if (r.kind !== 'enter') return ''
        for (const m of r.messages) events.push(ev('user/message', m))
        return r.messages.map(textOf).join('\n====\n')
      },
      /** 分支这一轮收场：照 index.ts 闲下来时的先后，帮手跟着停 */
      close: async (reason: object = { kind: 'completed' }) => {
        if ((reason as any).kind === 'aborted') stop.abort()
        events.push(ev('turn/end', { reason })); x.branch.status = 'idle'; const b = x.branch
        s.kids.stopAll(x.t()); await Promise.all([s.kidResults.settle(b), s.kidProgress.settle(b), s.turnOver(b)]); agents.delete('sb')
        await vi.waitFor(() => expect(x.alive()).toEqual([])); await new Promise(done => setTimeout(done, 15))
      },
      /** 它想好了、说了一步：这以前给它看的都算看过了 */
      acts: () => { events.push(ev('assistant/message')) },
      tool: async (name: string, args: object) => x.acts() ?? String(await tools.get(name).execute(args, { agent: x.branch, signal: stop.signal })),
    })
  }
  x.boot = boot; await boot()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0 })
  await x.open(typed('派子 Agent 做')); x.acts()
  for (const id of ids) { events.push(ev('subagent/catalog', { childId: id, name: id, label: '写第 ' + id + ' 页' })); x.rise(id); records[id].push(...wrote(`src/${id}.ts`)) }
  await vi.waitFor(() => { expect(x.t().kidsOut?.length ?? 0).toBe(ids.length) }); await x.step()
  return x
}
const OFFLINE = { kind: 'error', error: { code: 'TRANSPORT', message: '断网' } }

describe('插件自己接上的那一轮：原来那几个叫回来', () => {
  it('DSH 被强行结束：还是原来的编号，分支只要等；对帮手说的自己说得全；做完一个的不数两遍；都做完了才算完，不再当成没做完', async () => {
    const x = await world('a', 'b', 'c'); x.settle('c'); await x.step(); await x.boot()
    const told = await x.open(pickUp())
    expect(x.calls.map((c: any) => c.to)).toEqual(['a', 'b']); expect(x.alive()).toEqual(['a', 'b'])
    for (const say of ['先重新看一眼现在的样子', '写到一半的可能不完整', '成没成', '从停下的地方接着做', '做好的不用重做', '范围和规矩都没变', '写最后的回答']) expect(x.calls[0].text).toContain(say)
    expect(x.calls[0].text).not.toMatch(/重启|断网|限流|分钟|小时/)
    expect(told).toMatch(/2 个帮手（branch-1\/a、branch-1\/b）.*叫回来.*还是原来那几个，做到哪都记得.*你不要去做.*插件等它们/); expect(told).not.toMatch(/不会再回来|归你|thread_kids_back|都停下了/)
    expect(x.s.kidProgress.view(x.t())).toMatchObject({ total: 3, done: 1, doing: 2, cut: 0 }); expect(x.s.kidProgress.view(x.t()).lines[0].what).toContain('刚接着做')
    expect(await x.tool('thread_done', { changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: '好了', checks: [] })).toContain('还有 2 个没做完')
    x.settle('a'); x.settle('b'); expect(await x.step()).toContain('都停下了'); await x.close(); expect(x.t().kidsOut).toBeUndefined()
    expect(await x.open(typed('再看看'))).not.toContain('帮手'); expect(x.calls).toHaveLength(2)
  })
  it('分支自己断网停了、帮手跟着停：到点再试、用户点“接着做”都叫回来；同一个最多两次，第三次归分支', async () => {
    const x = await world('a')
    for (const how of [pickUp, goOn]) { await x.close(OFFLINE); expect(await x.open(how())).toContain('还是原来那几个'); expect(x.alive()).toEqual(['a']); x.records.a.push(...wrote('src/more.ts')) }
    await x.close(OFFLINE); const told = await x.open(pickUp())
    expect(x.calls).toHaveLength(2); expect(x.alive()).toEqual([]); expect(told).toMatch(/1 个帮手（branch-1\/a）没做完就停下了.*不会再回来/); expect(told).not.toContain('thread_kids_back')
  })
  it('叫回来了、它一步都没走成又断了（网还没通）：不算次数，网通了照样叫回来', async () => {
    const x = await world('a')
    for (let i = 0; i < 4; i++) { await x.close(OFFLINE); expect(await x.open(pickUp())).toContain('还是原来那几个'); expect(x.alive()).toEqual(['a']) }
    x.settle('a'); expect(await x.step()).toContain('都停下了')
  })
  it('原地打转、插件结束了的：DSH 说的也是下一步没放行，可不能叫回来接着转', async () => {
    const x = await world('a'); vi.spyOn(x.s.kidStuck, 'over').mockReturnValue({ steps: 9, idle: 8, tried: ['「命令 npm test」'] })
    x.settle('a', 'refusal', { kind: 'aborted', reason: { kind: 'refusal' } }); const told = await x.step()
    expect(told).toContain('原地打转'); expect(told).not.toContain('thread_kids_back'); expect(await x.tool('thread_kids_back', { kids: ['a'] })).toContain('叫不回来'); expect(x.calls).toHaveLength(0)
  })
  it('帮手出错的那条通知分支刚领到，还没来得及想，自己也断网停了：照样叫回来；那时用户还有话没办的，不自动叫，由分支看着办', async () => {
    for (const words of [[], [typed('标题改成蓝色')]]) {
      const x = await world('a'); x.settle('a', 'error', OFFLINE); await x.step(2, ...words); await x.close(OFFLINE); const told = await x.open(pickUp())
      expect(x.calls).toHaveLength(words.length ? 0 : 1); expect(told.includes('叫回来接着做了')).toBe(!words.length); expect(await x.tool('thread_kids_back', { kids: ['a'] })).toContain(words.length ? '叫回来了' : '正在做')
    }
  })
  it('位置满了的、叫不回来的：照实说归分支，写明做到哪；DSH 一时读不到的再叫一次，叫成了就不算', async () => {
    const x = await world('a', 'b', 'c'); await x.boot(); x.refuse.a = ['NOT_RESUMABLE']; x.refuse.b = ['NOT_RESUMABLE', 'NOT_RESUMABLE']; x.refuse.c = ['ACTIVATION_LIMIT_REACHED']
    const told = await x.open(pickUp()); expect(x.alive()).toEqual(['a']); expect(x.calls.map((c: any) => c.to)).toEqual(['a', 'b', 'c', 'a', 'b'])
    expect(told).toMatch(/branch-1\/c.*满了/); expect(told).toMatch(/归你[^]*- branch-1\/b（派它做「写第 b 页」）：.*写过「src\/b\.ts」/); expect(told).not.toMatch(/- branch-1\/a/)
    x.settle('a'); await x.step(); await x.close(); expect(x.t().kidsOut).toBeUndefined()
  })
})

describe('用户打了字的那一轮：由分支看他的话定', () => {
  it('插件不替他叫；告诉分支哪几个能叫、用哪个工具；叫了一个就只回来一个，带不了话；再断的照样认得出', async () => {
    const x = await world('a', 'b'); await x.boot(); const told = await x.open(typed('先把标题改成蓝色'))
    expect(x.calls).toEqual([]); expect(told).toMatch(/2 个帮手（branch-1\/a、branch-1\/b）没做完就停下了.*能叫回来.*thread_kids_back/)
    expect(x.tools.get('thread_kids_back').parameters).toMatchObject({ required: ['kids'], properties: { kids: { type: 'array' } } }); expect(Object.keys(x.tools.get('thread_kids_back').parameters.properties)).toEqual(['kids'])
    expect(await x.tool('thread_kids_back', { kids: ['zz'] })).toContain('没有派过叫')
    const [one, two] = await Promise.all([x.tool('thread_kids_back', { kids: ['branch-1/a'] }), x.tool('thread_kids_back', { kids: ['a'] })])
    expect(one).toContain('叫回来了'); expect(two).toContain('正在做'); expect(x.calls.map((c: any) => c.to)).toEqual(['a']); expect(await x.step()).not.toContain('还有 1 个在做')
    // 又断了一次：一个叫回来过、一个上次没叫，都没弄丢
    await x.boot(); expect(await x.open(pickUp())).toContain('1 个帮手（branch-1/a）'); expect(x.calls.map((c: any) => c.to)).toEqual(['a', 'a'])
    expect(await x.tool('thread_kids_back', { kids: ['b'] })).toContain('叫回来了')
  })
  it('分支还在干活、单独一个断网停了：跟着结果告诉它能叫回来；叫回来以后又断，不当成已经读过结果', async () => {
    const x = await world('a', 'b'); x.settle('a', 'error', OFFLINE); x.settle('b', 'error', { kind: 'error', error: { code: 'QUOTA' } })
    const told = await x.step(); expect(told).toMatch(/branch-1\/a 是.*能叫回来.*thread_kids_back/); expect(told).not.toMatch(/branch-1\/b[^\n]*能叫回来/)
    expect(await x.tool('thread_kids_back', { kids: ['a', 'b'] })).toMatch(/叫回来了[^]*叫不回来：branch-1\/b/); await x.boot()
    await x.open(pickUp()); expect(x.calls.map((c: any) => c.to)).toEqual(['a', 'a'])
  })
  it('预算用完停的：加了预算，插件不自己叫，告诉分支能叫', async () => {
    const x = await world('a'); await x.close({ kind: 'blocked' }); const told = await x.open(fromLead(TASK_PREFIX + BUDGET_BACK_TEXT))
    expect(x.calls).toEqual([]); expect(told).toContain('thread_kids_back'); expect(await x.tool('thread_kids_back', { kids: ['a'] })).toContain('叫回来了')
  })
  it('被别的分支问话叫起来的那一轮用不了', async () => {
    const x = await world('a'); await x.boot(); await x.open(typed('看看')); vi.spyOn(x.s.asks, 'quietIn').mockReturnValue('to')
    expect(await x.tool('thread_kids_back', { kids: ['a'] })).toMatch(/^没叫/); expect(x.s.asks.refuses(x.branch, 'thread_kids_back', { kids: ['a'] })).toBeTruthy(); expect(x.calls).toEqual([])
  })
})

describe('不叫的', () => {
  const never: Array<[string, (x: any) => Promise<unknown>]> = [
    ['他按了停止', async x => x.close({ kind: 'aborted', reason: { kind: 'user' } })],
    ['他打字说停', async (x) => { await x.step(2, typed('先停一下')); await vi.waitFor(() => expect(x.alive()).toEqual([])); await x.boot() }],
    ['他单独停了这一个', async (x) => { x.settle('a', 'aborted', { kind: 'aborted', reason: { kind: 'user' } }); await new Promise(done => setTimeout(done, 15)); await x.boot() }],
    ['那件活已经交付了', async (x) => { await x.boot(); await x.s.updateThread('t', { status: 'packaged', package: { name: 'k', zipPath: 'k', base: 'a', head: 'b', paths: ['f'], changes: [] } }) }],
    ['它自己出的错，不是临时的', async (x) => { x.settle('a', 'error', { kind: 'error', error: { code: 'QUOTA' } }); await x.boot() }],
    ['它其实做完了', async (x) => { x.records.a.push(ev('turn/end', { reason: { kind: 'completed' } })); await x.boot() }],
  ]
  for (const [why, go] of never) it(why + '：点“接着做”也不叫，分支用工具也叫不动', async () => {
    const x = await world('a'); await go(x); const told = await x.open(goOn())
    expect(x.calls).toEqual([]); expect(told).not.toContain('thread_kids_back'); expect(await x.tool('thread_kids_back', { kids: ['a'] })).toMatch(/叫不回来/); expect(x.calls).toEqual([])
  })
  it('副本刚被他退回过：不自动叫，分支看着办', async () => {
    const x = await world('a'); await x.boot(); await x.h.threads.put('t', { ...x.t(), rewound: { id: 'm', at: new Date().toISOString(), to: 'c1' } })
    expect(await x.open(goOn())).toContain('thread_kids_back'); expect(x.calls).toEqual([])
  })
})
