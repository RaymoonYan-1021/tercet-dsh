/** 让派子 Agent、又没说几个时最多派几个：每个项目自己定（「项目设置」）。说了几个的、没让派的、卡片上写着数的，都不受它影响。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hooksFor } from './hooks.js'
import { registerRoutes } from './routes.js'
import { KID_TOOL, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
let root = '', n = 0, clock = 0
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kids-unsaid-')); clock = Date.now() - 100_000 })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const event = (type: string, data: unknown) => ({ type, time: clock += 10, data }) as { type: string; time: number; data: any }
const message = (text: string, rpc = 'r' + ++n) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc }, content: [{ type: 'text', text }] })

/** 一个中控、一个分支。话照 DSH 的先后走：进收件箱、开一步（hooks）、进对话记录。 */
async function setup() {
  const h = fakeHost(root), own = [event('system/message', {})], room: ReturnType<typeof event>[] = [], sent: any[] = [], tools = new Map<string, any>(), routes = new Map<string, any>()
  const chat = (id: string, log: typeof own) => ({ id, header: {}, snapshotEvents: () => log, append: (type: string, data: unknown) => { log.push(event(type, data)) } })
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, session: chat('coord', room) },
    sb: { id: 'sb', ctx: {}, status: 'running', inbox: { nextStep: [], nextTurn: [] }, session: chat('sb', own) },
  }
  const ctx: any = {
    ...h.ctx, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } }, inject: (_: unknown, fn: (c: unknown) => void) => { fn({ ...ctx, effect: (run: () => unknown) => { run() } }) },
    subagents: { ...h.ctx.subagents, prompt: async (r: any) => { sent.push(r) }, sendMessage: async (_from: unknown, to: string, content: any) => { sent.push({ to, content }); return 'm' } },
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads), { preStep } = hooksFor(ctx, s)
  registerCoordinatorTools(ctx, s); registerRoutes(ctx, s, {} as never)
  const now = new Date(clock - 1000).toISOString(), base = { projectId: 'p', status: 'working', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' }
  for (const id of ['p', 'q']) await h.projects.put(id, { id, name: id, liveFolder: root, workRepo: root, coordinatorSessionId: id === 'p' ? 'coord' : 'other', maxRunning: 8 })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 'so', status: 'written-back' })
  const post = async (path: string, body: unknown): Promise<any> => (await routes.get('/api/tercet-dsh/' + path)(new Request('http://x/api/tercet-dsh/' + path, { method: 'POST', body: JSON.stringify(body) }))).json()
  const step = async (messages: any[]): Promise<string[] | undefined> => {
    const r = await preStep({ agent: agents.sb, signal, turn: 1, step: 1, messages }, async () => ({ kind: 'enter', messages })) as any
    if (r.kind !== 'enter') return undefined
    for (const m of r.messages) own.push(event('user/message', m))
    return r.messages.map((m: any) => m.content.map((c: any) => c.text).join(''))
  }
  const deliver = async (m: any) => { s.onInbox(agents.sb, m); return step([m]) }, question = () => { const t = h.threads.get('t'); return t.status === 'waiting-user' ? t.pendingQuestion?.items[0] : undefined }
  let calls = 0
  /** 分支再派一个：放行了的，照 DSH 记成派成了。没放行的给出原因。 */
  const send = (): string => {
    const callId = 'k' + ++calls, may = s.mayDispatch(agents.sb, callId)
    if (!may.ok) return may.reason
    own.push(event('tool/call', { name: KID_TOOL, callId }), event('tool/result', { message: { toolCallId: callId, isError: false } })); return ''
  }
  return {
    h, tell: (text: string) => deliver(message(text)), card: () => question()?.question.split('\n')[0], options: () => question()?.options.map((o: any) => o.label), send,
    /** 一口气派 k 个，派成几个。 */
    go: (k = 20) => Array.from({ length: k }, send).filter(why => !why).length,
    click: async (label: string) => { await post('answer', { session: 'sb', at: h.threads.get('t').pendingQuestion?.at, text: label, answers: [label] }); return deliver(message(label, sent.pop().requestId)) },
    /** 他在中控打一句，中控照这句转给分支。 */
    order: async (text: string) => {
      room.push(event('user/message', message(text, 'c' + ++n)))
      await tools.get('thread_message').execute({ name: 'branch-1', message: '照做', quote: text }, { agent: agents.coord, signal })
      return step([{ id: 'x' + ++n, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message:' }, sent.pop().content[0]] }])
    },
    set: (patch: object, projectId = 'p') => post('project-settings', { projectId, ...patch }),
    /** k 个别的分支的子 Agent 正占着位置。 */
    busy: (k: number) => { for (const id of Object.keys(agents)) if (id.startsWith('kid')) delete agents[id]; for (let i = 0; i < k; i++) agents['kid' + i] = { id: 'kid' + i, status: 'running', session: { id: 'kid' + i, header: { origin: 'subagent', parentSession: 'so' } } } },
  }
}
const UNSAID = ['派几个子 agent 去查', '派子 agent 并行做', '每个文件派一个子 agent']

describe('没说派几个时，最多派几个', () => {
  it('没改过的还是 3；改成几就是几，说给分支的、卡片上的跟着变；中控转来的也一样；别的项目不变', async () => {
    const x = await setup()
    for (const said of UNSAID) { await x.tell(said); expect(x.go()).toBe(3) }
    expect(await x.set({})).toMatchObject({ kids: { now: 3, usual: 3, choices: [1, 2, 3, 5] } })
    for (const [most, what] of [[5, '价格'], [1, '标题'], [2, '链接']] as const) {
      expect((await x.set({ kidsUnsaid: most })).kids.now).toBe(most)
      for (const said of UNSAID) { await x.tell(said); expect(x.go()).toBe(most); expect(x.send()).toContain(`最多派 ${most} 个帮手`) }
      await x.order('让导出派几个子 agent 去查' + what); expect(x.go()).toBe(most)
      expect(await x.tell('能不能派几个子 agent 去查')).toBeUndefined(); expect(x.card()).toBe(`要这个分支派 ${most} 个子 Agent 一起做吗？`)
      expect((await x.click(`派 ${most} 个`))?.[1]).toContain(`最多 ${most} 个`); expect(x.go()).toBe(most)
    }
    expect((await x.set({}, 'q')).kids.now).toBe(3)
  })
  it('说了几个还是几个，没让派的一个都不派，说不派的当场作数', async () => {
    const x = await setup(); await x.set({ kidsUnsaid: 5 })
    for (const [said, want] of [['派 2 个子 agent 去做', 2], ['派 7 个子 agent 去做', 7], ['派子 agent 做，最多 4 个', 4], ['把标题改成深蓝', 0], ['派几个子 agent 去查，算了，不要派了', 0]] as const) { await x.tell(said); expect([said, x.go()]).toEqual([said, want]) }
  })
  it('派到一半改了，照现在的算：调小了不再派新的，调大了还能接着派；卡片上写着几个的，照卡片', async () => {
    const x = await setup(); await x.tell(UNSAID[0]!); expect(x.go(2)).toBe(2)
    await x.set({ kidsUnsaid: 1 }); expect(x.send()).toContain('最多派 1 个帮手'); await x.set({ kidsUnsaid: 5 }); expect(x.go()).toBe(3)
    const y = await setup(); await y.tell('能不能派几个子 agent 去查'); expect(y.options()[0]).toBe('派 3 个')
    await y.set({ kidsUnsaid: 5 }); await y.click('派 3 个'); expect(y.go(2)).toBe(2); await y.set({ kidsUnsaid: 1 }); expect(y.go()).toBe(1)
    const z = await setup(); z.busy(7); expect(await z.tell(UNSAID[0]!)).toBeUndefined(); expect(z.options()[0]).toBe('有空位了，派 3 个')
    await z.set({ kidsUnsaid: 5 }); z.busy(0); expect((await z.click('有空位了，派 3 个'))?.[1]).toContain('最多 3 个'); expect(z.go()).toBe(3)
  })
  it('能选到几个跟着项目的上限（分支自己占一个）；上限后来调低了，用放得下的最大一档，调回去又是他选的那个', async () => {
    const x = await setup(), kids = async (patch: object) => { const { now, choices } = (await x.set(patch)).kids; return [now, choices.at(-1)] }
    expect(await kids({ maxAgents: 16 })).toEqual([3, 12]); expect(await kids({ kidsUnsaid: 12 })).toEqual([12, 12]); expect(await kids({ maxAgents: 8 })).toEqual([5, 5])
    await x.tell(UNSAID[0]!); expect(x.go()).toBe(5); expect(await kids({ maxAgents: 12 })).toEqual([8, 8]); expect(await kids({ maxAgents: 32 })).toEqual([12, 16])
  })
  it('乱填的、超过上限的退回，什么都不改；选回 3 和没选过一样', async () => {
    const x = await setup(); await x.set({ kidsUnsaid: 2 })
    for (const bad of [0, 4, 8, -1, '5', true, null, [5], {}]) expect([bad, (await x.set({ kidsUnsaid: bad, icon: 'blocks' })).ok]).toEqual([bad, false])
    expect(x.h.projects.get('p')).toMatchObject({ kidsUnsaid: 2 }); expect(x.h.projects.get('p')).not.toHaveProperty('icon')
    await x.set({ kidsUnsaid: 3 }); expect(x.h.projects.get('p')).not.toHaveProperty('kidsUnsaid')
  })
})
