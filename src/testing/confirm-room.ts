/** 几份确认卡片的考题公用的一个房间：一个中控、三个分支，话照 DSH 的先后走。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { hooksFor } from '../hooks.js'
import { registerRoutes, stateFor } from '../routes.js'
import { ThreadsService } from '../service.js'
import { registerCoordinatorTools } from '../tools-coordinator.js'
import { registerMemoryTools } from '../tools-memory.js'
import { registerWorkerTools } from '../tools-worker.js'
import type { ThreadsConfig } from '../types.js'
import { fakeHost } from './fake-host.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
export const signal = new AbortController().signal
export let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-confirm-')) })
// 删分支以后还有几样在后台收，文件会占着一小会儿
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

type Event = { type: string; time: number; data: any }
let n = 0, clock = 0
beforeEach(() => { clock = 0 })
/** 话是什么时候说的要跟真的钟走：卡片了结以前说的不算数，看的就是这个 */
export const event = (type: string, data: unknown): Event => ({ type, time: clock = Math.max(clock + 1, Date.now()), data })
export const moment = (): Promise<void> => new Promise((done) => { setTimeout(done, 15) })
export const message = (text: string, rpc = 'r' + ++n, more: object = {}) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc, ...more }, content: [{ type: 'text', text }] })
export const textOf = (m: any): string => m.content.map((c: any) => c.text).join('')
export const DEL = '把「导出」这个分支删掉', DIRECT = '不要压缩包，直接改项目文件夹', RULE = '交付方式：直接改项目'

/** 一个中控、三个分支（branch-1 导出、branch-2 登录、branch-3 首页，前两个有对话）。话照 DSH 的先后走：进收件箱、开一步（hooks）、进对话记录。 */
export async function setup() {
  const h = fakeHost(root), room: Event[] = [], own: Event[] = [], sent: any[] = [], prompted: any[] = [], stopped: string[] = [], tools = new Map<string, any>(), worker = new Map<string, any>(), routes = new Map<string, any>()
  const chat = (id: string, log: Event[]) => ({ id, header: {}, snapshotEvents: () => log, append: (type: string, data: unknown) => { log.push(event(type, data)) } })
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, session: chat('coord', room) },
    sb: { id: 'sb', ctx: {}, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, session: chat('sb', own) },
  }
  const into = (map: Map<string, any>) => ({ register: (t: any) => { map.set(t.name, t); return () => undefined } })
  const ctx: any = {
    ...h.ctx, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) }, tools: into(tools), emit: () => undefined,
    workspaceRegistry: { list: () => [], archiveSession: async () => undefined, unarchiveSession: async () => undefined },
    get: (name: string) => name === 'sessionController' ? { prompt: async (r: any) => { prompted.push(r) } } : undefined,
    connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } }, inject: (_: unknown, fn: (c: unknown) => void) => { fn({ ...ctx, effect: (run: () => unknown) => { run() } }) },
    subagents: { ...h.ctx.subagents, prompt: async (r: any) => { prompted.push(r) }, sendMessage: async (_from: unknown, to: string, content: any) => { sent.push({ to, text: content[0].text }); return 'm' }, interrupt: (id: string) => { stopped.push(id); agents[id].status = 'idle' } },
  }
  const make = () => {
    const s = new ThreadsService(ctx, config, h.projects, h.threads)
    s.disk.settleMs = 0; s.confirms.graceMs = 0 // 点了以后先等的那几秒，考它的那几道自己调回来
    registerCoordinatorTools(ctx, s); registerMemoryTools(ctx, s); registerWorkerTools({ ...ctx, tools: into(worker) } as never, s); registerMemoryTools({ ...ctx, tools: into(worker) } as never, s); registerRoutes(ctx, s, {} as never)
    return { s, preStep: hooksFor(ctx, s).preStep }
  }
  let live = make()
  const now = new Date(Date.now() - 100_000).toISOString(), base = { projectId: 'p', status: 'working', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8 })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 'so' })
  await h.threads.put('q', { ...base, id: 'q', name: 'branch-3', title: '首页', status: 'queued' })
  /** 领到这几条开一步；进了对话记录的都返回（模型看得到的），这一步被拒绝的是 undefined。 */
  const step = async (who: 'coord' | 'sb', messages: any[], at = 1): Promise<string[] | undefined> => {
    const r = await live.preStep({ agent: agents[who], signal, turn: 1, step: at, messages }, async () => ({ kind: 'enter', messages })) as any
    if (r.kind !== 'enter') return undefined
    for (const m of r.messages) (who === 'coord' ? room : own).push(event('user/message', m))
    return r.messages.map(textOf)
  }
  const type = async (who: 'coord' | 'sb', text: string, rpc?: string, more?: object) => { const m = message(text, rpc, more); live.s.onInbox(agents[who], m as never); return step(who, [m]) }
  const post = async (path: string, body: object) => { const r = await routes.get('/api/tercet-dsh/' + path)(new Request('http://x/api/tercet-dsh/' + path, { method: 'POST', body: JSON.stringify(body) })); return { status: r.status, body: await r.json() } }
  const x = {
    h, agents, room, own, sent, prompted, stopped, post, step, type, tools, worker,
    get s() { return live.s }, restart: () => { live = make() },
    t: (id = 't') => h.threads.get(id), p: () => h.projects.get('p'),
    /** 他在中控打一句，中控照这句去删。 */
    del: async (say = DEL, name = 'branch-1', quote = say) => { await type('coord', say); return x.call('thread_delete', { name, quote }) },
    call: async (name: string, args: object) => String(await tools.get(name).execute(args, { agent: agents.coord, signal })),
    branch: async (name: string, args: object) => String(await worker.get(name).execute(args, { agent: agents.sb, signal })),
    /** 他在分支里打一句，分支去登记直接改项目。 */
    direct: async (say = DIRECT) => { await type('sb', say); return x.branch('thread_user_override', { quote: say, rule: RULE, direct: true }) },
    cards: (who = 'coord') => stateFor(live.s, who).confirms?.open ?? [], done: (who = 'coord') => stateFor(live.s, who).confirms?.done ?? [],
    /** 他看一眼再点，点完过一会儿才说下一句 */
    click: async (pick: string, who = 'coord', i = 0) => { await moment(); const card = x.cards(who)[i], r = await post('confirm', { id: card?.id, pick, saw: card?.look }); await moment(); return r }, // saw：和界面一样，带上看到的是哪一份
  }
  return x
}
export const PKG = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'A' }] }
