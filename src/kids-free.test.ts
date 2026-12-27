/**
 * 活比帮手多时先分堆（派之前就告诉分支最多几个），和「项目设置」里“分支自己定派不派”的开关：
 * 关着和原来一样，开着也不超过定的数、不盖过他说的不派。怎么说才算在 consent.test.ts，许可别的规矩在 may-dispatch.test.ts。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clausesOf, kidsRefused } from './consent.js'
import { hooksFor } from './hooks.js'
import { registerRoutes } from './routes.js'
import { KID_TOOL, TASK_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
let root = '', n = 0, clock = 0
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kids-free-')); clock = Date.now() - 100_000 })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const event = (type: string, data: unknown) => ({ type, time: clock += 10, data }) as { type: string; time: number; data: any }
const message = (text: string, rpc = 'r' + ++n) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc }, content: [{ type: 'text', text }] })
const coordinated = (text: unknown) => ({ id: 'x' + ++n, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message:' }, typeof text === 'string' ? { type: 'text', text } : text] })

/** 一个中控、一个分支。话照 DSH 的先后走：进收件箱、开一步（hooks）、进对话记录。free：开关开着。 */
async function setup(free = false) {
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
  const start = () => new ThreadsService(ctx, config, h.projects, h.threads), s = start(), { preStep } = hooksFor(ctx, s)
  registerCoordinatorTools(ctx, s); registerRoutes(ctx, s, {} as never)
  const now = new Date(clock - 1000).toISOString(), base = { projectId: 'p', status: 'working', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.projects.put('p', { id: 'p', name: 'p', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8, ...free ? { kidsFree: true } : {} })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 'so', status: 'written-back' })
  const post = async (path: string, body: unknown): Promise<any> => (await routes.get('/api/tercet-dsh/' + path)(new Request('http://x/api/tercet-dsh/' + path, { method: 'POST', body: JSON.stringify(body) }))).json()
  /** 分支看到的插件提示；停在卡片那里的是 undefined。 */
  const step = async (messages: any[], at = 1): Promise<string[] | undefined> => {
    const r = await preStep({ agent: agents.sb, signal, turn: 1, step: at, messages }, async () => ({ kind: 'enter', messages })) as any
    if (r.kind !== 'enter') return undefined
    for (const m of r.messages) own.push(event('user/message', m))
    return r.messages.filter((m: any) => !messages.includes(m)).map((m: any) => m.content.map((c: any) => c.text).join(''))
  }
  const deliver = async (m: any) => { s.onInbox(agents.sb, m); return step([m]) }, question = () => { const t = h.threads.get('t'); return t.status === 'waiting-user' ? t.pendingQuestion?.items[0] : undefined }
  let calls = 0
  /** 分支再派一个：放行了的，照 DSH 记成派成了。没放行的给出原因。 */
  const send = (by = s): string => {
    const callId = 'k' + ++calls, may = by.mayDispatch(agents.sb, callId)
    if (!may.ok) return may.reason
    own.push(event('tool/call', { name: KID_TOOL, callId }), event('tool/result', { message: { toolCallId: callId, isError: false } })); return ''
  }
  const x = {
    h, s, own, room, agents, start, step, send, tell: (text: string, rpc?: string) => deliver(message(text, rpc)), card: () => question()?.question.split('\n')[0],
    /** 一口气派 20 个，派成几个。 */
    go: (by = s) => Array.from({ length: 20 }, () => send(by)).filter(why => !why).length,
    click: async (label: string) => { await post('answer', { session: 'sb', at: h.threads.get('t').pendingQuestion?.at, text: label, answers: [label] }); return deliver(message(label, sent.pop().requestId)) },
    /** 他在中控打一句，中控照这句（或其中一段）转给分支。 */
    order: async (text: string, quote = text) => {
      room.push(event('user/message', message(text, 'c' + ++n)))
      await tools.get('thread_message').execute({ name: 'branch-1', message: '照做', quote }, { agent: agents.coord, signal })
      return step([coordinated(sent.pop().content[0])])
    },
    set: (patch: object) => post('project-settings', { projectId: 'p', ...patch }),
    /** 有 k 个子 Agent 正占着位置：of 是哪个分支派的（so 是别的分支，sb 是这个）。 */
    busy: (k: number, of = 'so') => { const log = [event('system/message', {})]; for (const id of Object.keys(agents)) if (id.startsWith('kid')) delete agents[id]; for (let i = 0; i < k; i++) agents['kid' + i] = { id: 'kid' + i, status: 'running', session: { id: 'kid' + i, header: { origin: 'subagent', parentSession: of }, snapshotEvents: () => log } } },
    /** 分支系统提示旁边挂着的、讲“你自己也能定”的那一段。 */
    told: (): string => { const got = new Map<string, any>(); s.mountWorkerTools({ ...ctx, on: () => () => undefined, effect: (f: () => unknown) => { f() }, get: (k: string) => k === 'systemPrompt' ? { context: (c: any) => { got.set(c.name, c); return () => undefined } } : undefined } as never); return got.get('tercet-dsh:kids-free').text({ agent: { id: 'sb' } }) },
  }
  return x
}
const UNSAID = '派几个子 agent 去查', PLAIN = '把这几页都改成深蓝'

describe('活比帮手多：先分堆再派', () => {
  it('他让派、没说几个：读到这句话的那一步就告诉它最多几个、多了怎么分，只说这一次；中控转来的一样；没让派的不说', async () => {
    const x = await setup()
    for (const [most, tell] of [[3, () => x.tell(UNSAID)], [5, () => x.tell('每个文件派一个子 agent')], [2, () => x.order('让导出派几个子 agent 去查价格')]] as const) {
      await x.set({ kidsUnsaid: most }); const seen = await tell()
      expect(seen).toHaveLength(1); expect(seen![0]).toContain(`最多派 ${most} 个帮手`); expect(seen![0]).toContain(`平均分成 ${most} 堆`); expect(seen![0]).toContain('有几件派几个')
      expect(await x.step([], 2)).toEqual([]); expect(x.go()).toBe(most)
    }
    await x.set({ kidsUnsaid: 1 }); expect((await x.tell(UNSAID))![0]).not.toContain('平均')
    expect(await x.tell(PLAIN)).toEqual([])
  })
  it('现在放得下的更少，照放得下的说；他说了几个的照他的数，不提“少派几个”；点了卡片的也说怎么分', async () => {
    const x = await setup(); x.busy(5); expect((await x.tell(UNSAID))![0]).toContain('平均分成 2 堆'); x.busy(0)
    const named = (await x.tell('派 4 个子 agent 去查'))![0]!; expect(named).toContain('平均分成 4 堆'); expect(named).not.toContain('有几件派几个'); expect(x.go()).toBe(4)
    await x.tell('能不能派几个子 agent 去查'); const go = (await x.click('派 3 个'))![0]!; expect(go).toContain('最多 3 个'); expect(go).toContain('平均分成 3 堆')
  })
  it('派过以后他只改了那句的错字：不再说一遍，免得又派一批', async () => {
    const x = await setup(); await x.tell('派几个子 agent 去查登陆', 'r1'); expect(x.go()).toBe(3)
    await x.h.threads.update('t', (t: any) => ({ ...t, edits: [{ id: 'm-r1', text: '派几个子 agent 去查登录', before: ['派几个子 agent 去查登陆'], sent: [{ rpc: 'r1e', id: 'm-r1e' }] }] }))
    expect((await x.tell('派几个子 agent 去查登录', 'r1e'))!.join()).not.toContain('堆'); expect(x.go()).toBe(0)
  })
  it('派够了还来：正在做的不能再加活，剩下的怎么办说清楚；都做完了的，不说还在做', async () => {
    const x = await setup(); await x.tell(UNSAID); x.go(); x.busy(3, 'sb'); expect(x.send()).toMatch(/最多派 3 个帮手.*正在做.*不能再给它们加活.*等它们的结果/)
    x.busy(0); expect(x.send()).toMatch(/最多派 3 个帮手.*你自己做/); expect(x.send()).not.toContain('正在做')
  })
})

describe('开关关着（没开过）', () => {
  it('和原来一样：没让派的一个都不派，客气问的弹卡片，照灰字发的请他自己打；分支不知道有这回事', async () => {
    const x = await setup(); await x.tell(PLAIN); expect(x.go()).toBe(0); expect(x.told()).toBe('')
    expect(await x.tell('能不能派 3 个子 agent 去查')).toBeUndefined(); expect(x.card()).toBe('要这个分支派 3 个子 Agent 一起做吗？')
    const y = await setup(); await y.h.threads.update('t', (t: any) => ({ ...t, guesses: [{ text: UNSAID, turn: 1 }] })); expect((await y.tell(UNSAID))![0]).toContain('灰字'); expect(y.go()).toBe(0)
  })
  it('只有页面上能开：开了记下来，关掉就不留；乱填的不认；一关当场不再派', async () => {
    const x = await setup(); expect((await x.set({})).kids.free).toBe(false); expect((await x.set({ kidsFree: 'yes' })).kids.free).toBe(false)
    expect((await x.set({ kidsFree: true })).kids.free).toBe(true); await x.tell(PLAIN); expect(x.send()).toBe('')
    expect((await x.set({ kidsFree: false })).kids.free).toBe(false); expect(x.h.projects.get('p')).not.toHaveProperty('kidsFree'); expect(x.send()).toContain('没派'); expect(x.told()).toBe('')
  })
})

describe('开关开着', () => {
  it('没让派也能派，到数就停，DSH 重开也不从头数；他又说了一句，才算新的；上一批还在外面的也占数', async () => {
    const x = await setup(true); expect(x.told()).toContain('最多派 3 个'); expect(await x.tell(PLAIN)).toEqual([])
    expect(x.go()).toBe(3); expect(x.send()).toContain('已经派够'); expect(x.go(x.start())).toBe(0)
    x.own.push(event('turn/end', { turn: 1, reason: { kind: 'completed' } }), event('turn/start', { turn: 2 })); await x.step([coordinated(TASK_PREFIX + '用户点了“接着做”。')]); expect(x.go()).toBe(0)
    x.busy(2, 'sb'); await x.tell('做到哪了'); expect(x.go()).toBe(1); x.busy(0); await x.tell('标题也改'); expect(x.go()).toBe(3)
    await x.set({ kidsUnsaid: 5 }); expect(x.told()).toContain('最多派 5 个'); expect(x.go()).toBe(2)
  })
  it('他说了几个的照他的；客气问的直接派，不弹卡片；要的数放不下，照样弹', async () => {
    const x = await setup(true); await x.tell('派 2 个子 agent 去查'); expect(x.go()).toBe(2)
    const seen = await x.tell('能不能派 4 个子 agent 去查'); expect(seen![0]).toContain('平均分成 4 堆'); expect(x.card()).toBeUndefined(); expect(x.go()).toBe(4)
    x.busy(5); expect(await x.tell('能不能派 6 个子 agent 去查')).toBeUndefined(); expect(x.card()).toContain('只放得下 2 个'); expect(x.go()).toBe(0)
    await x.click('不派，它自己做'); expect(x.go()).toBe(0); await x.tell(PLAIN); expect(x.go()).toBe(0)
  })
  it('他说不派，这件活就一直不派：后面又说了别的也一样，直到他又让派，或者交付了、开始下一件', async () => {
    for (const said of ['别派子 agent 了', '标题改大点，不要派子 agent']) {
      const x = await setup(true); await x.tell(PLAIN); expect(x.send()).toBe(''); await x.tell(said); expect(x.go()).toBe(0); await x.tell('标题再大一点'); expect(x.go()).toBe(0); expect(x.go(x.start())).toBe(0)
      await x.tell('派 2 个子 agent 去做'); expect(x.go()).toBe(2); await x.tell('标题再大一点'); expect(x.go()).toBe(3)
    }
    const y = await setup(true); await y.tell('别派子 agent，把首页改了'); await y.s.updateThread('t', { status: 'reported', report: '改完了' }); expect(y.go()).toBe(0)
    clock = Date.now() + 1000; await y.tell(PLAIN); expect(y.go()).toBe(3)
    // 光是叫它停一停的，他接着说话就行；还没读到的、在中控说的，当场算
    const z = await setup(true); await z.tell(PLAIN); await z.tell('先停一下'); expect(z.go()).toBe(0); await z.tell('接着做'); expect(z.send()).toBe('')
    z.agents.sb.inbox.nextTurn.push(message('不要再派了')); expect(z.go()).toBe(0); z.agents.sb.inbox.nextTurn.length = 0; z.room.push(event('user/message', message('导出别再派子 agent 了', 'c9'))); expect(z.go()).toBe(0)
  })
  it('中控转来的活：没提的能派；他那条里写着不派的，中控没摘进来也不派', async () => {
    const x = await setup(true); await x.order('让导出把标题改成深蓝'); expect(x.go()).toBe(3)
    const y = await setup(true); await y.order('让导出把标题改成深蓝，不要派子 agent', '把标题改成深蓝'); expect(y.go()).toBe(0); await y.tell('再加一行说明'); expect(y.go()).toBe(0)
  })
  it('没有他的话的：插件替中控派的活（点了“开始”、审查）从那条任务书数起；什么都没派给它的不行', async () => {
    const x = await setup(true); expect(x.go()).toBe(0); await x.step([coordinated(TASK_PREFIX + '把三个页面改成深蓝')]); expect(x.go()).toBe(3); expect(x.go()).toBe(0)
  })
  it('停过了、交付了，到此为止；不是有人说话开的一轮（到点的提醒这类）、被问话叫起来的一轮，不派', async () => {
    const x = await setup(true); await x.tell(PLAIN); await x.h.threads.update('t', (t: any) => ({ ...t, kidsEndedAt: Date.now() })); expect(x.go()).toBe(0)
    const y = await setup(true); await y.tell(PLAIN); expect(y.send()).toBe(''); y.own.push(event('turn/start', { turn: 2 }), event('user/message', { id: 's1', source: { kind: 'schedule' }, content: [{ type: 'text', text: '到点了' }] })); expect(y.go()).toBe(0)
    const z = await setup(true); await z.tell(PLAIN); (z.s.asks as any).quietIn = () => 'to'; expect(z.go()).toBe(0)
  })
  it('照灰字发的让派：不再请他自己打一句，最多还是定的数；他早先说过不派的，照旧请他自己打', async () => {
    const guess = (x: Awaited<ReturnType<typeof setup>>) => x.h.threads.update('t', (t: any) => ({ ...t, guesses: [{ text: '派 5 个子 agent 去查', turn: 1 }] }))
    const x = await setup(true); await guess(x); const seen = (await x.tell('派 5 个子 agent 去查'))!; expect(seen.join()).not.toContain('灰字'); expect(seen[0]).toContain('最多派 3 个帮手'); expect(x.go()).toBe(3)
    const y = await setup(true); await y.tell('别派子 agent 了'); await guess(y); expect((await y.tell('派 5 个子 agent 去查'))![0]).toContain('灰字'); expect(y.go()).toBe(0)
  })
})

it('说的是不派子 Agent，还是只叫它停一停', () => {
  for (const [said, no] of [['别派子 agent 了', true], ['不要再派了', true], ['把子 agent 都停掉', true], ['先停一下', false], ['等等', false], ['把标题改成深蓝', false], ['派 3 个子 agent', false]] as const) expect([said, kidsRefused(clausesOf(said))]).toEqual([said, no])
})
