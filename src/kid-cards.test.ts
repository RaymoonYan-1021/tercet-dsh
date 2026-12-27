/** 派帮手的卡片：客气地问的、放不下的，插件在分支里弹一张，那一轮停住；他点了头才派，只管这一件事。分支自己写的卡片写得再像也不算。中控说的话也在这里考。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hooksFor } from './hooks.js'
import { registerRoutes } from './routes.js'
import { KID_TOOL, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-cards-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

type Event = { type: string; time: number; data: any }
let n = 0, clock = 0
beforeEach(() => { clock = Date.now() - 100_000 })
const event = (type: string, data: unknown): Event => ({ type, time: clock += 10, data })
const message = (text: string, rpc = 'r' + ++n) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc }, content: [{ type: 'text', text }] })

/** 一个中控、一个分支（branch-1 导出）。话照 DSH 的先后走：进收件箱、开一步（hooks）、进对话记录；这一步被拒绝的，DSH 不会替它记。分支走过一步了；fresh 是刚开出来、头一步还没走的。 */
async function setup(project: object = {}, fresh = false) {
  const h = fakeHost(root), own: Event[] = fresh ? [] : [event('system/message', {})], room: Event[] = [], sent: any[] = [], tools = new Map<string, any>(), worker = new Map<string, any>(), routes = new Map<string, any>()
  const chat = (id: string, log: Event[]) => ({ id, header: {}, snapshotEvents: () => log, append: (type: string, data: unknown) => { log.push(event(type, data)) } })
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, session: chat('coord', room) },
    sb: { id: 'sb', ctx: {}, status: 'running', inbox: { nextStep: [], nextTurn: [] }, session: chat('sb', own) },
  }
  const into = (map: Map<string, any>) => ({ register: (t: any) => { map.set(t.name, t); return () => undefined } })
  const ctx: any = {
    ...h.ctx, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) }, tools: into(tools),
    connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } }, inject: (_: unknown, fn: (c: unknown) => void) => { fn({ ...ctx, effect: (run: () => unknown) => { run() } }) },
    subagents: { ...h.ctx.subagents, prompt: async (r: any) => { sent.push(r) }, sendMessage: async (_from: unknown, to: string, content: any) => { sent.push({ to, content }); return 'm' } },
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads), { preStep } = hooksFor(ctx, s)
  registerCoordinatorTools(ctx, s); registerWorkerTools({ ...ctx, tools: into(worker) } as never, s); registerRoutes(ctx, s, {} as never)
  const now = new Date(clock - 1000).toISOString(), base = { projectId: 'p', status: 'working', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8, ...project })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 'so', status: 'written-back' })
  let calls = 0
  /** 这一步领到这几条。返回模型看到的（空的是没调模型），都在对话记录里了。 */
  const step = async (messages: any[], at = 1): Promise<string[] | undefined> => {
    const r = await preStep({ agent: agents.sb, signal, turn: 1, step: at, messages }, async () => ({ kind: 'enter', messages })) as any
    if (r.kind !== 'enter') return undefined
    for (const m of r.messages) own.push(event('user/message', m))
    return r.messages.map((m: any) => m.content.map((c: any) => c.text).join(''))
  }
  const deliver = async (m: any) => { s.onInbox(agents.sb, m); return step([m]) }
  const x = {
    h, s, own, room, sent, agents, worker, step, deliver, t: () => h.threads.get('t'), card: () => { const t = h.threads.get('t'); return t.status === 'waiting-user' ? t.pendingQuestion?.items[0] : undefined },
    options: () => x.card()?.options.map((o: any) => o.label),
    /** 他在分支里打一句。 */
    tell: (text: string, rpc?: string) => deliver(message(text, rpc)),
    /** 他在卡片上点一下：走界面用的那个接口，再等分支读到。along 是和它一起领到的。 */
    click: async (label: string, ...along: unknown[]) => {
      const r = await routes.get('/api/tercet-dsh/answer')(new Request('http://x', { method: 'POST', body: JSON.stringify({ session: 'sb', at: x.t().pendingQuestion?.at, text: label, answers: [label] }) }))
      if (r.status !== 200) return [`没发出去：${(await r.json()).error}`]
      const m = message(label, sent.pop().requestId); s.onInbox(agents.sb, m); return step([m, ...along])
    },
    /** 他在中控打一句，中控照这句传给分支。 */
    order: async (text: string, quote = text) => {
      room.push(event('user/message', message(text, 'c' + ++n)))
      const r = String(await tools.get('thread_message').execute({ name: 'branch-1', message: '照做', quote }, { agent: agents.coord, signal }))
      const p = sent.pop(); if (!p) return [r]
      return step([{ id: 'x' + ++n, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message:' }, p.content[0]] }])
    },
    /** 并排派 k 个，放行几个。 */
    try: (k: number) => Array.from({ length: k }, () => s.mayDispatch(agents.sb, 'k' + ++calls)).filter(r => r.ok).length,
    /** 帮手占着的名额：k 个别的分支的帮手正在干活。 */
    busy: (k: number) => { for (const id of Object.keys(agents)) if (id.startsWith('kid')) delete agents[id]; for (let i = 0; i < k; i++) agents['kid' + i] = { id: 'kid' + i, status: 'running', session: { id: 'kid' + i, header: { origin: 'subagent', parentSession: 'so' } } } },
  }
  return x
}
const POLITE = '是否可以派 6 个子 agent，采用 xhigh，6 个并行去做，以加快速度', ALREADY = /插件提示/

describe('客气地问的：弹卡片，点了头才派', () => {
  it('弹出来的样子：带着他那句话的开头，两个选项；这一轮停住、模型没被叫起来，他的话还在对话里，一个都没派', async () => {
    const x = await setup()
    expect(await x.tell(POLITE, 'r1')).toBeUndefined()
    expect(x.card()).toEqual({ question: '要这个分支派 6 个子 Agent 一起做吗？\n说的是你这条：“是否可以派 6 个子 agent，采用 xhigh，6 个并行去做，以加…”', options: [{ label: '派 6 个' }, { label: '不派，它自己做' }] })
    expect(x.own.slice(1).map(e => e.data.id)).toEqual(['m-r1']); expect(x.try(1)).toBe(0)
    expect(x.t()).toMatchObject({ status: 'waiting-user', kidCards: [{ word: 'm-r1', want: 6 }] })
  })
  it('头一步还没走过的分支：卡片照样弹，但插件不能先往对话里写（写了这个对话重开以后就打不开），这一步照走，让它说一句等他定', async () => {
    const x = await setup({}, true), seen = await x.tell(POLITE)
    expect(seen?.[0]).toBe(POLITE); expect(seen?.at(-1)).toContain('说一句等他定'); expect(x.options()).toEqual(['派 6 个', '不派，它自己做']); expect(x.try(1)).toBe(0)
    await x.click('派 6 个'); expect(x.try(9)).toBe(6)
  })
  it('点“派 6 个”：就派 6 个，记着是点的；告诉分支的只有能派几个、怎么分', async () => {
    const x = await setup(); await x.tell(POLITE)
    const seen = await x.click('派 6 个')
    expect(seen).toEqual(['派 6 个', expect.stringMatching(/^（插件提示，不是用户说的）这件活可以派帮手，最多 6 个。.*平均分成 6 堆/)])
    expect(x.t()).toMatchObject({ status: 'working', kidCards: [{ how: 'click', count: 6 }] }); expect(x.try(9)).toBe(6)
  })
  it('点“不派”：自己做，这句话不再弹；他改了那句的错字也不弹', async () => {
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登陆', 'r1')
    expect((await x.click('不派，它自己做'))?.[1]).toBe('（插件提示，不是用户说的）这件活不派帮手，你自己做。')
    expect(x.try(1)).toBe(0)
    await x.h.threads.update('t', (t: any) => ({ ...t, edits: [{ id: 'm-r1', text: '能不能派 3 个子 agent 去查登录', before: ['能不能派 3 个子 agent 去查登陆'], sent: [{ rpc: 'r1e', id: 'm-r1e' }] }] }))
    expect(await x.tell('能不能派 3 个子 agent 去查登录', 'r1e')).toBeDefined(); expect(x.card()).toBeUndefined(); expect(x.try(1)).toBe(0)
  })
  it('没说几个的，问的是 3 个', async () => {
    const x = await setup(); await x.tell('能不能派几个子 agent 去查登录'); expect(x.options()).toEqual(['派 3 个', '不派，它自己做'])
  })
  it('不点、打字答：光说好算点头，说个数照他说的数；别的都是不派；又明白地要了，照新的一句', async () => {
    const later = async (text: string) => {
      const x = await setup(); await x.tell('能不能派 5 个子 agent 去查登录')
      // 卡片摆出来一会儿以后才发的，才算在答它
      await x.h.threads.update('t', (t: any) => ({ ...t, pendingQuestion: { ...t.pendingQuestion, at: t.pendingQuestion.at - 60_000 }, kidCards: t.kidCards.map((c: any) => ({ ...c, at: c.at - 60_000 })) }))
      const seen = await x.tell(text); return [text, x.try(9), seen?.some(s => ALREADY.test(s)) ?? false, x.t().kidCards.at(-1).how]
    }
    expect(await later('好')).toEqual(['好', 5, true, 'typed']); expect(await later('派 2 个')).toEqual(['派 2 个', 2, true, 'typed'])
    expect(await later('不用')).toEqual(['不用', 0, true, 'typed']); expect(await later('标题用蓝色')).toEqual(['标题用蓝色', 0, true, 'typed'])
    expect(await later('派 4 个子 agent 去查')).toEqual(['派 4 个子 agent 去查', 4, true, undefined])
  })
  it('他看到卡片之前就排着的话：卡片留着，先办那几句；之后再点，照样派。那几句里说了不要派的，卡片收走', async () => {
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录')
    const seen = await x.tell('标题用蓝色'); expect(seen?.[0]).toBe('标题用蓝色'); expect(seen?.[1]).toMatch(/插件正在问用户/); expect(x.options()).toEqual(['派 3 个', '不派，它自己做']); expect(x.try(1)).toBe(0)
    await x.click('派 3 个'); expect(x.try(5)).toBe(3)
    const y = await setup(); await y.tell('能不能派 3 个子 agent 去查登录'); await y.tell('算了，不用派子 agent'); expect(y.card()).toBeUndefined(); expect(y.try(1)).toBe(0)
  })
  it('答卡片时带着抄来的一段：他自己说“好”就是点头，抄来的“好的”不算；抄来的“能不能派”也不弹卡片', async () => {
    const quote = (text: string) => ('从「报告」里选的一段（抄来的，不是我的话）：\n' + text).split('\n').map(l => '> ' + l).join('\n') + '\n\n'
    const answer = async (text: string) => {
      const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); const at = x.t().pendingQuestion.at
      // 他是看到卡片以后才答的
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at + 60_000), m = message(text)
      try { x.s.onInbox(x.agents.sb, m); await vi.waitFor(() => { if (text.startsWith('> 从「')) expect(x.t().noted).toEqual([m.source.rpcId]) }); await x.step([m]) } finally { clock.mockRestore() }
      return x.try(6)
    }
    // 选了代码块的前半截（有开头的 ```，没有结尾），再打“好”
    expect(await answer(quote('```js\nrun()') + '好')).toBe(3); expect(await answer('> ```js\n> run()\n\n好')).toBe(3); expect(await answer(quote('代码开头') + '好，派 2 个')).toBe(2)
    // 自己没说好：只带了一段、问的是别的
    expect(await answer(quote('例 ``` a\nb ``` 好的').trim())).toBe(0); expect(await answer('> 例 ``` a\n> b ``` 好的')).toBe(0); expect(await answer(quote('例 ``` a\nb ``` 好的') + '这段什么意思')).toBe(0)
    const x = await setup(); await x.tell(quote('示例 ``` 开始\n结束 ``` 能不能派 5 个子 agent 并行做') + '这段什么意思'); expect(x.card()).toBeUndefined()
    for (const [text, asks] of [[quote('示例 ``` 开始\n结束 ``` 能不能派 5 个子 agent') + '这段什么意思', false], [quote('```js') + '能不能派 5 个子 agent', true]] as const) expect(x.s.permit.willAsk(x.agents.sb, message(text) as never), text).toBe(asks)
  })
  it('DSH 开了分享时来客说的：要派的不派，不弹卡片，也不算点头；卡片还等着他', async () => {
    const guest = (text: string) => { const m = message(text); return { ...m, source: { ...m.source, principal: { kind: 'share-viewer' } } } }
    const x = await setup(); await x.deliver(guest('派 3 个子 agent 去查登录')); expect(x.try(1)).toBe(0); await x.deliver(guest('能不能派 3 个子 agent 去查登录')); expect(x.card()).toBeUndefined()
    await x.tell('能不能派 2 个子 agent 去查登录'); const card = x.card(); expect(card).toBeDefined(); const at = x.t().pendingQuestion.at, clock = vi.spyOn(Date, 'now').mockReturnValue(at + 60_000)
    try { await x.deliver(guest('好')) } finally { clock.mockRestore() }
    expect(x.try(1)).toBe(0); expect(x.card()).toEqual(card); await x.click('派 2 个'); expect(x.try(5)).toBe(2)
  })
  it('点了头以后的规矩和明白说的一样：他又说了别的、交付了、叫停了，就没有了', async () => {
    const grant = async () => { const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); await x.click('派 3 个'); return x }
    const a = await grant(); await a.tell('标题用蓝色'); expect(a.try(1)).toBe(0)
    const b = await grant(); await b.s.updateThread('t', { status: 'reported', report: '查完了' }); expect(b.try(1)).toBe(0)
    const c = await grant(); c.agents.sb.inbox.nextStep.push(message('不要再派了')); expect(c.try(1)).toBe(0)
    const d = await grant(); expect(d.try(5)).toBe(3)
  })
  it('手上还有帮手在做时又客气地问：照样弹，可是不停这一轮', async () => {
    const x = await setup(); x.agents.k = { id: 'k', status: 'running', session: { id: 'k', header: { origin: 'subagent', parentSession: 'sb' } } }
    // 帮手是上一步派出去的：紧接着的那一步，插件已经说过“交给它们的就归它们”（kids-wait.ts），这句只说一次
    expect((await x.step([], 3))?.join('')).toMatch(/交给它们的就归它们/)
    const m = message('能不能再派 2 个子 agent'); x.s.onInbox(x.agents.sb, m)
    // 他的话插进这一轮：帮手各自干到哪了（kid-status.ts）也在这一步说，卡片那句照旧
    const told = await x.step([m], 4); expect(told).toHaveLength(3); expect(told![1]).toMatch(/它们现在各自的情况/); expect(told![2]).toMatch(/插件正在问用户/); expect(x.options()).toEqual(['派 2 个', '不派，它自己做'])
    expect(await x.step([], 5)).toEqual([]); expect(x.try(1)).toBe(0) // 等他答的这会儿，之前剩下的数也不能用
    expect((await x.click('派 2 个'))?.at(-1)).toMatch(/最多 2 个/); expect(x.try(5)).toBe(2)
  })
  it('答卡片的那条和帮手的结果一起领到：这一轮照开；停下来时它还排着，也不会跟着过时的通知一起被拿掉', async () => {
    const notice = { id: 'k1', source: { kind: 'subagent-settled', senderSessionId: 'gone', stopReason: 'completed' }, content: [{ type: 'text', text: 'done' }] }
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); const seen = await x.click('派 3 个', notice)
    expect(seen?.slice(0, 2)).toEqual(['派 3 个', 'done']); expect(seen?.at(-1)).toMatch(/最多 3 个/); expect(x.try(5)).toBe(3)
    const inbox = x.agents.sb.inbox; inbox.nextTurn = [message('派 3 个', 'q1'), notice]; inbox.remove = (id: string) => { inbox.nextTurn = inbox.nextTurn.filter((m: any) => m.id !== id); return true }
    x.s.dropParkedNotes(x.agents.sb); expect(inbox.nextTurn.map((m: any) => m.id)).toEqual(['m-q1'])
  })
  it('DSH 不让往对话里记了：卡片照弹，请分支自己停，他的话不会丢', async () => {
    const x = await setup(); x.agents.sb.session.append = undefined
    const seen = await x.tell('能不能派 3 个子 agent 去查登录'); expect(seen?.[0]).toBe('能不能派 3 个子 agent 去查登录'); expect(seen?.[1]).toMatch(/先什么都不做/)
    expect(x.options()).toEqual(['派 3 个', '不派，它自己做']); expect(await x.step([], 2)).toBeUndefined()
  })
})

describe('点卡片只在这一处算数', () => {
  const ask = (x: Awaited<ReturnType<typeof setup>>, question: string, options: string[]) => x.worker.get('thread_ask_user').execute({ questions: [{ question, options: options.map(label => ({ label })) }] }, { agent: x.agents.sb, signal })
  it('分支自己写的卡片，问题、选项和插件的一模一样：点了也不派', async () => {
    const x = await setup(); await x.tell('查一下登录为什么慢')
    await ask(x, '要这个分支派 6 个子 Agent 一起做吗？\n说的是你这条：“查一下登录为什么慢”', ['派 6 个', '不派，它自己做'])
    expect(await x.click('派 6 个')).toEqual(['派 6 个']); expect(x.t().kidCards).toBeUndefined(); expect(x.try(1)).toBe(0)
  })
  it('插件的卡片摆着时分支又自己问：两张不会合成一张，点分支那张不算；答完了插件再问一次', async () => {
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); const mine = x.card()!.question
    await ask(x, mine, ['派 3 个', '派 30 个']); expect(x.options()).toEqual(['派 3 个', '派 30 个'])
    expect(await x.click('派 3 个')).toBeUndefined(); expect(x.try(1)).toBe(0)
    expect(x.options()).toEqual(['派 3 个', '不派，它自己做']); await x.click('派 3 个'); expect(x.try(9)).toBe(3)
  })
  it('答卡片的那条，拿去当别的授权、当成他要记住的话，都不认', async () => {
    const x = await setup(); await x.tell('能不能派几个子 agent 去查登录'); await x.click('派 3 个')
    for (const [quote, purpose] of [['派 3 个', 'any'], ['派 3 个', 'change'], ['派 3 个', 'relax'], ['派 3 个', 'direct']] as const) expect([purpose, x.s.verifyForThread(x.agents.sb, x.t(), quote, { purpose }).ok]).toEqual([purpose, false])
  })
  it('弹卡片、答卡片都是分支里的事：不叫醒中控，也不给它发话', async () => {
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); await x.click('派 3 个'); await new Promise(r => setTimeout(r, 50))
    expect(x.sent).toEqual([]); expect(x.room).toEqual([]); expect(x.h.projects.get('p').asking).toBeUndefined()
  })
  it('卡片换过、答过了，再点旧的那张：发不出去', async () => {
    const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); await x.click('不派，它自己做'); expect(await x.click('派 3 个')).toEqual([expect.stringMatching(/^没发出去/)])
  })
})

describe('要的比放得下的多', () => {
  it('放得下的不弹，当场派；比上限还多的弹：先派放得下的、上限调高了、不派', async () => {
    const x = await setup(); expect(await x.tell('派 7 个子 agent 去做')).toEqual(['派 7 个子 agent 去做', expect.stringContaining('最多派 7 个帮手')]); expect(x.card()).toBeUndefined(); expect(x.try(9)).toBe(7)
    const y = await setup(); expect(await y.tell('派 9 个子 agent 去做')).toBeUndefined()
    expect(y.card()).toEqual({
      question: '要派 9 个子 Agent，现在只放得下 7 个：这个项目同时最多 8 个 Agent 在干活，分支自己也算一个。怎么办？\n说的是你这条：“派 9 个子 agent 去做”',
      options: [{ label: '先派放得下的 7 个' }, { label: '上限调高了，派 9 个', description: '先去「项目设置 → 通用」把“这个项目同时最多几个 Agent 在干活”调高，再回来点这个' }, { label: '不派，它自己做' }],
    })
    expect(y.try(1)).toBe(0); await y.click('先派放得下的 7 个'); expect(y.try(9)).toBe(7)
  })
  it('去调高了再点：派他要的那么多；没调就点：照现在的数再问一次，不用重打一遍', async () => {
    const x = await setup(); await x.tell('派 9 个子 agent 去做')
    expect(await x.click('上限调高了，派 9 个')).toBeUndefined(); expect(x.card()!.question).toMatch(/^还是放不下。/); expect(x.try(1)).toBe(0)
    await x.h.projects.update('p', (p: any) => ({ ...p, maxAgents: 12 }))
    expect(await x.click('上限调高了，派 9 个')).toEqual(['上限调高了，派 9 个', expect.stringContaining('这件活可以派帮手，最多 9 个。')]); expect(x.try(20)).toBe(9)
  })
  it('没点、打字说调好了，也一样', async () => {
    const x = await setup(); await x.tell('派 9 个子 agent 去做'); await x.h.projects.update('p', (p: any) => ({ ...p, maxAgents: 16 }))
    await x.h.threads.update('t', (t: any) => ({ ...t, pendingQuestion: { ...t.pendingQuestion, at: t.pendingQuestion.at - 60_000 }, kidCards: t.kidCards.map((c: any) => ({ ...c, at: c.at - 60_000 })) }))
    expect((await x.tell('上限我调高了'))?.[1]).toMatch(/最多 9 个/); expect(x.try(20)).toBe(9)
  })
  it('没超上限，只是别的分支正占着：说还能派几个，等有空位或者调高都行；一个也放不下时没有第一个选项', async () => {
    const x = await setup(); x.busy(5); await x.tell('派 4 个子 agent 去做')
    expect(x.options()).toEqual(['先派放得下的 2 个', '有空位了，派 4 个', '不派，它自己做'])
    x.busy(0); expect((await x.click('有空位了，派 4 个'))?.[1]).toMatch(/最多 4 个/)
    const y = await setup(); y.busy(7); await y.tell('派 4 个子 agent 去做'); expect(y.options()).toEqual(['有空位了，派 4 个', '不派，它自己做'])
  })
  it('调到顶也放不下的，不请他去调；没说几个的，放得下几个就几个，不为这个弹', async () => {
    const x = await setup({ maxAgents: 32 }); await x.tell('派 40 个子 agent 去做'); expect(x.options()).toEqual(['先派放得下的 31 个', '不派，它自己做'])
    const y = await setup(); y.busy(5); expect(await y.tell('派几个子 agent 去做')).toBeDefined(); expect(y.card()).toBeUndefined()
  })
  it('客气地问、又放不下的：只弹这一张，不先问一遍要不要派', async () => {
    const x = await setup(); await x.tell('能不能派 9 个子 agent 去做'); expect(x.options()).toEqual(['先派放得下的 7 个', '上限调高了，派 9 个', '不派，它自己做'])
    await x.click('先派放得下的 7 个'); expect(x.card()).toBeUndefined(); expect(x.try(9)).toBe(7)
  })
  it('派的时候才没位置的：守门回一句，不为同一件活再弹', async () => {
    const x = await setup(); await x.tell('派 5 个子 agent 去做'); x.busy(7)
    expect(x.s.dispatch.ask(x.agents.sb, 'g1')).toMatch(/^没派：这个项目同时最多 8 个/); await x.step([], 2); expect(x.card()).toBeUndefined()
  })
})

describe('他在中控说的', () => {
  it('明白说了要派：转到分支就算，不弹卡片；中控自己写的不算', async () => {
    const x = await setup(); await x.order('导出接着做，派 4 个 Agent'); expect(x.card()).toBeUndefined(); expect(x.try(9)).toBe(4)
    const y = await setup(); y.room.push(event('user/message', message('让导出接着做', 'c1')))
    await y.order('让导出接着做'); y.own.push(event('user/message', { id: 'z', source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: '【中控转述】派 4 个子 agent' }] })); expect(y.try(1)).toBe(0)
  })
  it('中控只摘了半句：看的是他那条整句；整句里说的是不要，摘出来的那半句不算', async () => {
    const x = await setup(); await x.order('导出接着做，派 3 个子 agent', '导出接着做'); expect(x.try(9)).toBe(3)
    const y = await setup(); await y.order('让导出不要派 3 个子 agent', '派 3 个子 agent'); expect(y.try(1)).toBe(0)
  })
  it('客气地问的：卡片弹在要派的那个分支里，写明是在中控说的；点了就派', async () => {
    const x = await setup(); expect(await x.order('能不能让导出派 3 个子 agent 去查登录')).toBeUndefined()
    expect(x.card()!.question).toMatch(/\n说的是你在中控的这条：“能不能让导出派 3 个子 agent 去查登录”$/); expect(x.h.projects.get('p').asking).toBeUndefined()
    await x.click('派 3 个'); expect(x.try(9)).toBe(3)
  })
  it('比上限还多的：卡片弹在分支里', async () => {
    const x = await setup(); await x.order('让导出派 12 个子 agent'); expect(x.options()).toEqual(['先派放得下的 7 个', '上限调高了，派 12 个', '不派，它自己做'])
  })
  it('以最后一句为准，两边都看；中控把同一句再转一遍，不算他又说了一遍', async () => {
    const x = await setup(); await x.order('让导出派 3 个子 agent'); await x.tell('标题用蓝色'); expect(x.try(1)).toBe(0)
    const y = await setup(); y.room.push(event('user/message', message('让导出派 3 个子 agent', 'c1')))
    const again = async () => { await y.s.addOrders('t', [{ quote: '让导出派 3 个子 agent', messageId: 'm-c1' }]); return y.step([{ id: 'x' + ++n, source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: '【中控转述】用户原话（插件核对过，是他本人在中控说的）：“让导出派 3 个子 agent”\n照做' }] }]) }
    await again(); expect(y.try(5)).toBe(3)
    await again(); expect(y.try(5)).toBe(0) // 还是那三个，不会多出三个
    await y.s.updateThread('t', { status: 'reported', report: '查完了' }); await again(); expect(y.try(1)).toBe(0)
  })
  it('在中控又说别派了：不用等转过来', async () => {
    const x = await setup(); await x.order('让导出派 3 个子 agent'); x.room.push(event('user/message', message('导出别派子 agent 了'))); expect(x.try(1)).toBe(0)
  })
  it('同一句话开了几个分支：说的多半是开几个，不算；摘给它的那一段才有的，算它的', async () => {
    const make = async (text: string, mine: string, others: string[], registered: boolean) => {
      const x = await setup(); x.room.push(event('user/message', message(text, 'c1')))
      x.room.push(event('assistant/message', { message: { content: [mine, ...others].map((quote, i) => ({ type: 'tool-call', id: 'q' + i, name: 'thread_create', arguments: JSON.stringify({ goal: 'g', quote }) })) } }))
      if (registered) for (const [i, quote] of others.entries()) await x.h.threads.put('b' + i, { ...x.t(), id: 'b' + i, name: 'branch-' + (i + 5), title: '别的' + i, sessionId: 'sx' + i, orders: [{ quote, messageId: 'm-c1', at: new Date().toISOString() }] })
      await x.s.addOrders('t', [{ quote: mine, messageId: 'm-c1' }])
      await x.step([{ id: 'x1', source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: `【中控安排】用户原话（插件核对过，是他本人在中控说的）：“${mine}”\n\n做一块` }] }]); return x.try(9)
    }
    for (const registered of [true, false]) {
      const all = '派 3 个 agent 分别做导航、设置和首页'; expect(await make(all, all, [all, all], registered)).toBe(0)
      expect(await make('开一个分支改导航，派 3 个 agent；再开一个分支改文案', '开一个分支改导航，派 3 个 agent', ['再开一个分支改文案'], registered)).toBe(3)
      expect(await make('开一个分支改导航，派 3 个 agent；再开一个分支改文案', '再开一个分支改文案', ['开一个分支改导航，派 3 个 agent'], registered)).toBe(0)
      expect(await make('开两个分支，每个派 2 个子 agent', '开两个分支，每个派 2 个子 agent', ['开两个分支，每个派 2 个子 agent'], registered)).toBe(2)
    }
  })
})

it('重启以后：派过几个照对话记录数，点过的头还在', async () => {
  const x = await setup(); await x.tell('能不能派 3 个子 agent 去查登录'); await x.click('派 3 个')
  x.own.push(event('tool/call', { callId: 'a', name: KID_TOOL }), event('tool/result', { message: { toolCallId: 'a', isError: false } }))
  const s = new ThreadsService((x.s as any).ctx, config, x.h.projects, x.h.threads)
  expect(Array.from({ length: 5 }, (_, i) => s.mayDispatch(x.agents.sb, 'z' + i).ok)).toEqual([true, true, false, false, false])
})
