/** 新建项目后中控先看一遍项目：只看一次、只看不改、有上限、不是用户的话、用户一开口就让路、断了就作罢。 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIRST_LOOK_DETAIL, FIRST_LOOK_HURRY_STEPS, FIRST_LOOK_MARK, FIRST_LOOK_MS, FIRST_LOOK_ONLY, FIRST_LOOK_STEPS, FIRST_LOOK_SUMMARY, FIRST_LOOK_TEXT, FIRST_LOOK_TOKENS, FIRST_LOOK_WRAP_AT, FIRST_LOOK_WRAP_TOKENS, forgetStartedLooks, lookingNow, lookOutcome, lookTurn, lookTurnOf, overLimit, resumesLook, searchProblem } from './firstlook.js'
import { apply } from './index.js'
import { log } from './log.js'
import { LOOKED_BY, LOOKED_FRAME, memoryText, ROOM_OPENED } from './orchestrate.js'
import { openProject, ProjectCreator, type CreateInput, type CreateJob } from './projects.js'
import { isPluginNote, pluginNote } from './quick.js'
import { stateFor } from './routes.js'
import { setWorkRoot, ThreadsService, userOrder, verifyUserQuote } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerMemoryTools } from './tools-memory.js'
import { dayOf } from './util.js'

type Logged = { type: string; data?: any }
type Fn = (...args: any[]) => any
const signal = new AbortController().signal
const settle = (ms = 10) => new Promise(r => setTimeout(r, ms))
/** 插件“过一会儿看看还有没有排着的话”要等的那一下 */
const WAKE = 1400
let said = 0
/** 用户在输入框里亲手发的一句 */
const typed = (text: string) => ({ id: 'u' + ++said, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r' + said } })
/** 分支发来的回报 */
const report = (text: string) => ({ id: 'b' + ++said, role: 'user', content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sb' } })
/** DSH 可选的“重启后接着做”发来的那句 */
const resume = () => ({ id: 'resume' + ++said, role: 'user', content: [{ type: 'text', text: 'The Harness was restarted while you were working in this session.' }], source: { kind: 'session-auto-resume' } })
const textOf = (m: any): string => (m?.content ?? []).map((c: any) => c.text ?? '').join('')

/** 中控的对话，照 DSH 的走法走：话先进收件箱，一轮开头领一条，每一步之前过插件的关口，工具调用之前再过一道。 */
class Room {
  events: Logged[] = []; nextTurn: any[] = []; nextStep: any[] = []
  turn = 0; step = 0
  /** “放进去并叫醒”一共叫了几次；被停下过几回、怎么停的 */
  wakes = 0; cancelled: any[] = []
  agent: any
  constructor(readonly id: string, private readonly on: Record<string, Fn>, cwd?: string) {
    const room = this
    this.agent = {
      id, ctx: {}, status: 'idle', session: { id, header: cwd ? { cwd } : {}, snapshotEvents: () => room.events },
      model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'low' }), select: () => undefined },
      inbox: {
        get nextTurn() { return room.nextTurn }, get nextStep() { return room.nextStep },
        remove: (id: string) => { for (const q of [room.nextTurn, room.nextStep]) { const i = q.findIndex(m => m.id === id); if (i >= 0) { q.splice(i, 1); return true } } return false },
      },
      // DSH：放到队尾并叫醒。闲着的话会开一轮（测试里由测试自己走那一轮）
      followup: (m: any) => {
        // 新建项目时给对话开张的那一条：DSH 当场领走，走完空的一轮
        if (m.source?.summary === ROOM_OPENED) { room.nextTurn.push(m); void room.open(); return }
        room.wakes++; room.nextTurn.push(m); room.on['agent/inbox/inserted']?.({ agent: room.agent, message: m })
      },
      steer: (m: any) => { room.wakes++; room.nextStep.push(m); room.on['agent/inbox/inserted']?.({ agent: room.agent, message: m }) },
      // DSH：停下正在跑的这一轮；不说留着收件箱，排着的就清掉
      cancel: (cause: any, options: any = {}) => {
        room.cancelled.push({ cause, options })
        if (!options.keepInbox) { room.nextTurn.length = 0; room.nextStep.length = 0 }
        if (room.agent.status === 'running') room.close({ kind: 'aborted', reason: cause })
      },
    }
  }

  /** 开一轮、走它的第一步。返回这一步进不进，进的话给模型看的是哪几条 */
  open(stop?: AbortController): Promise<any> {
    this.agent.status = 'running'; this.step = 0
    this.events.push({ type: 'turn/start', data: { turn: ++this.turn } })
    const claimed = [...this.nextStep.splice(0), ...this.nextTurn.splice(0, 1)]
    for (const message of claimed) this.on['agent/inbox/claimed']?.({ agent: this.agent, message })
    return this.go(claimed, stop)
  }
  /** 同一轮的下一步 */
  next(): Promise<any> { return this.go(this.nextStep.splice(0)) }
  private async go(claimed: any[], stop?: AbortController): Promise<any> {
    const d = await this.on['agent/pre-step']({ agent: this.agent, signal: stop?.signal ?? signal, turn: this.turn, step: this.step + 1, messages: claimed }, async () => ({ kind: 'enter', messages: [...claimed] }))
    // 这一步还没开始就被停下：DSH 把领到的放回队头（退出的时候不放，收件箱早清空了），这一轮记成停下的
    if (stop?.signal.aborted) {
      if (stop.signal.reason.kind !== 'disposed') { this.nextTurn.unshift(...claimed); for (const message of claimed) this.on['agent/inbox/inserted']?.({ agent: this.agent, message }) }
      this.close({ kind: 'aborted', reason: stop.signal.reason }); return d
    }
    // 被拦下：DSH 把这一轮记成 blocked，回到闲着；排在后面的话它不会自己再领
    if (d?.kind !== 'enter') { this.close({ kind: 'blocked' }); return d }
    this.events.push({ type: 'step/start', data: { turn: this.turn, step: ++this.step } })
    for (const m of d.messages) this.events.push({ type: 'user/message', data: m })
    return d
  }
  /** 模型这一步叫了一个工具：过工具调用之前那一道。放行的话返回 'ran' */
  tool(name: string, args: Record<string, unknown> = {}): Promise<any> { return this.on['tools/pre-execute']({ name, arguments: args, agent: this.agent }, async () => 'ran') }
  /** 模型这一步答完了，用了这么多 */
  answered(usage: number | object = 1000): void { this.events.push({ type: 'assistant/message', data: { turn: this.turn, step: this.step, usage: typeof usage === 'number' ? { totalTokens: usage } : usage } }) }
  /** 这一轮收场。后面还排着话的，DSH 不回到闲着，直接开下一轮 */
  close(reason: object, idle = true): void {
    this.events.push({ type: 'turn/end', data: { turn: this.turn, reason } })
    if (!idle) return
    this.agent.status = 'idle'; this.on['agent/status']({ agent: this.agent, status: 'idle' })
  }
  /** 模型看到的全部（按顺序） */
  seen(): any[] { return this.events.filter(e => e.type === 'user/message').map(e => e.data) }
}

let root = ''
const saved = { home: process.env.DSH_HOME }
let disposers: Array<() => unknown> = []
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tercet-dsh-firstlook-')))
  process.env.DSH_HOME = join(root, 'dsh-home'); setWorkRoot(join(root, 'work'))
  for (const d of ['dl', 'logs', '项目']) mkdirSync(join(root, d))
  writeFileSync(join(root, '项目', 'README.md'), '# 演示项目\n')
  log.setDir(join(root, 'logs')); log.reset()
})
afterEach(async () => {
  for (const d of disposers.splice(0)) await d?.()
  forgetStartedLooks()
  await settle(); await log.flush(); log.setDir(''); log.reset(); setWorkRoot(undefined)
  if (saved.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.home
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
const logged = async (): Promise<string> => { await log.flush(); return readdirSync(join(root, 'logs')).map(f => readFileSync(join(root, 'logs', f), 'utf8')).join('') }
const count = (text: string, part: string): number => text.split(part).length - 1
/** 这个进程还记着几遍是“自己发起、还没收场”的 */
const startedLooks = (): number => ((globalThis as any)[Symbol.for('tercet-dsh.first-looks')] as Set<string> | undefined)?.size ?? 0

interface Tables { projects: MemoryTable<any>; threads: MemoryTable<any>; meta: MemoryTable<any> }
/**
 * 照 DSH 那样把插件整个装起来。
 *  - tables：传上一次的，登记就还在（退出 DSH 再打开，或插件重新加载）；
 *  - carry：装起来之前就已经在内存里的对话（插件重新加载时还在跑的，或 DSH 重启后先被请回来的）；
 *  - search：DSH 给不给中控查找工具（glob、grep）。
 */
async function boot(opts: { tables?: Tables; carry?: (on: Record<string, Fn>) => Room[]; search?: boolean } = {}) {
  const h = fakeHost(root), on: Record<string, Fn> = {}, rooms = new Map<string, Room>(), tools = new Map<string, any>(), mine: Array<() => unknown> = []
  const t: Tables = opts.tables ?? { projects: h.projects, threads: h.threads, meta: new MemoryTable<any>() }
  for (const room of opts.carry?.(on) ?? []) rooms.set(room.id, room)
  const workspaces: Array<{ id: string; path: string; title: string; sessionIds: string[] }> = [], archived: string[] = []
  const low = (p: string) => p.toLowerCase()
  let service!: ThreadsService, made = 0
  const controller = {
    create: async (r: { workspaceId: string }) => {
      const w = workspaces.find(x => x.id === r.workspaceId)!, id = 'session-' + ++made
      w.sessionIds.push(id); rooms.set(id, new Room(id, on, w.path))
      return { sessionId: id }
    },
  }
  const ctx: any = {
    ...h.ctx,
    provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
    on: (event: string, fn: Fn) => { on[event] = fn; return () => undefined },
    effect: (fn: () => () => unknown) => { mine.push(fn()) },
    storageDomain: { open: async (spec: { name: string }) => ({ table: (n: string) => spec.name === 'tercet_dsh_meta' ? t.meta : n === 'projects' ? t.projects : t.threads, close: async () => undefined }) },
    agents: { get: (id: string) => rooms.get(id)?.agent },
    sessions: { get: (id: string) => rooms.get(id)?.agent.session },
    // DSH 的工具登记：按会话查得到它手上有哪个工具
    tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => undefined }, get: (name: string) => tools.get(name) ?? (opts.search !== false && ['glob', 'grep'].includes(name) ? { name } : undefined) },
    sandboxPolicy: { resolve: ({ session }: any) => ({ mode: 'workspace-write', workspaceRoot: session.header.cwd ?? root }) },
    workspaceRegistry: {
      list: () => workspaces, get archivedSessionIds() { return archived },
      resolveByPath: async (p: string) => workspaces.find(w => low(w.path) === low(p)),
      create: async (path: string, title: string) => { const w = { id: 'ws-' + (workspaces.length + 1), path, title, sessionIds: [] as string[] }; workspaces.push(w); return w },
      archiveSession: async (id: string) => { archived.push(id) }, delete: async () => true,
    },
    get: (name: string) => name === 'sessionController' ? controller : undefined,
  }
  ctx.inject = (_deps: string[], fn: (sub: any) => void) => fn({ effect: ctx.effect, connection: { fetch: { register: () => () => undefined } } })
  await apply(ctx, { downloadsDir: join(root, 'dl') })
  registerCoordinatorTools(ctx, service); registerMemoryTools(ctx, service)
  disposers.push(...mine)
  await settle()
  /** 把这一份插件卸掉（DSH 重新加载插件时会这样）：它装的定时、监听都收走 */
  const unload = async () => { for (const d of mine.splice(0)) { disposers = disposers.filter(x => x !== d); await d?.() } }
  return {
    service, on, rooms, tools, tables: t, unload,
    project: (id = 'p') => t.projects.get(id),
    /** 这一份插件内存里还替“看项目”记着几样（到点的定时、催没催过） */
    held: () => (service.firstLook as any).live.size as number,
    /** 登记里已经有的一个项目，中控的对话开着 */
    seed: async (patch: Record<string, unknown> = {}, id = 'p') => {
      const room = new Room('coord-' + id, on)
      rooms.set(room.id, room)
      await t.projects.put(id, { id, name: '演示', liveFolder: join(root, '项目'), workRepo: join(root, '项目'), coordinatorSessionId: room.id, maxRunning: 3, createdAt: new Date().toISOString(), ...patch })
      return room
    },
    /** 这个项目开始看：插件把请求放进中控的收件箱 */
    begin: async (id = 'p') => { service.firstLook.begin(id); await settle() },
    run: async (room: Room, name: string, args: Record<string, unknown>) => String(await tools.get(name).execute(args, { agent: room.agent, signal })),
    /** 退出 DSH：插件卸掉，内存里的对话都没了，下次是一个新的进程 */
    exit: async () => { await unload(); rooms.clear(); forgetStartedLooks() },
  }
}
async function finish(creator: ProjectCreator, input: CreateInput): Promise<CreateJob> {
  const job = creator.start(input)
  while (job.state === 'running') await settle(20)
  await settle()
  return job
}
/** 开始看，走完第一步 */
async function looking(opts: Parameters<typeof boot>[0] = {}) {
  const b = await boot(opts), room = await b.seed()
  await b.begin()
  const first = await room.open()
  return { b, room, first, asked: room.seen()[0] }
}

describe('规矩（纯函数）', () => {
  const ask = { type: 'user/message', data: { id: 'ask', source: { kind: 'plugin:tercet-dsh' } } }
  const start = (turn: number): Logged => ({ type: 'turn/start', data: { turn } }), end = (reason: object): Logged => ({ type: 'turn/end', data: { reason } })
  const stepped = (tokens: number): Logged[] => [{ type: 'step/start' }, { type: 'assistant/message', data: { usage: { totalTokens: tokens } } }]
  it('认得出看项目的那一轮：走了几步、用了多少、收场了没有、有没有人插话、后面又开了几轮', () => {
    expect(lookTurnOf([], 'ask')).toBeUndefined()
    expect(lookTurnOf([start(1), ask], '')).toBeUndefined()
    // 请求还排着（只有收件箱的记录），不算开始
    expect(lookTurnOf([{ type: 'agent/inbox/spliced', data: { inserted: [ask.data] } }], 'ask')).toBeUndefined()
    const running = [start(1), { type: 'step/start' }, ask, { type: 'assistant/message', data: { usage: { inputTokens: 700, outputTokens: 50 } } }, ...stepped(1200)]
    expect(lookTurnOf(running, 'ask')).toEqual({ later: 0, joined: false, steps: 2, tokens: 1950 })
    expect(lookingNow(lookTurnOf(running, 'ask'))).toBe(true)
    // 别的轮次的用量不算进来；收场了、后面又开了一轮，就不是“正看着”
    const over = [start(1), ...stepped(9999), end({ kind: 'completed' }), start(2), ...running.slice(1), end({ kind: 'completed' }), start(3)]
    expect(lookTurnOf(over, 'ask')).toEqual({ later: 1, joined: false, steps: 2, tokens: 1950, reason: { kind: 'completed' } })
    expect(lookingNow(lookTurnOf(over, 'ask'))).toBe(false)
    // 用户、分支插了话：从那以后就不是插件的那一遍；插件自己的提示、DSH 的说明不算
    for (const kind of ['user', 'retry', 'agent-message']) expect(lookTurnOf([...running, { type: 'user/message', data: { id: 'x', source: { kind } } }], 'ask')!.joined, kind).toBe(true)
    for (const kind of ['plugin:tercet-dsh', 'runtime-context', 'repeat-tool-reminder', 'subagent-settled']) expect(lookTurnOf([...running, { type: 'user/message', data: { id: 'x', source: { kind } } }], 'ask')!.joined, kind).toBe(false)
    expect(lookingNow(undefined)).toBe(false)
  })
  it('用量怎么数：有总数用总数；没有总数的，走缓存的输入也算进去（12 步每步 12 万走缓存的，不能只算成一万二）', () => {
    const cached = { inputTokens: 100, outputTokens: 900, cacheReadTokens: 120_000, cacheWriteTokens: 4_000 }
    const turn = [start(1), ask, ...Array.from({ length: 12 }, () => [{ type: 'step/start' }, { type: 'assistant/message', data: { usage: cached } }]).flat()]
    expect(lookTurnOf(turn, 'ask')!.tokens).toBe(12 * 125_000)
    expect(overLimit(12, lookTurnOf(turn, 'ask')!.tokens, 0)).toContain('用量')
    // 有总数的不重复加
    expect(lookTurnOf([start(1), ask, { type: 'assistant/message', data: { usage: { ...cached, totalTokens: 125_000 } } }], 'ask')!.tokens).toBe(125_000)
    expect(lookTurnOf([start(1), ask, { type: 'assistant/message', data: {} }, { type: 'assistant/message', data: { usage: { outputTokens: '很多' } } }], 'ask')!.tokens).toBe(0)
  })
  it('上限：步数、用量、时间，先到哪个算哪个；有话在等时催过以后只再走一步', () => {
    expect([FIRST_LOOK_STEPS, FIRST_LOOK_WRAP_AT, FIRST_LOOK_TOKENS, FIRST_LOOK_WRAP_TOKENS, FIRST_LOOK_MS, FIRST_LOOK_HURRY_STEPS, FIRST_LOOK_DETAIL]).toEqual([12, 9, 500_000, 300_000, 300_000, 1, 800])
    expect(overLimit(FIRST_LOOK_STEPS, FIRST_LOOK_TOKENS - 1, FIRST_LOOK_MS - 1)).toBe('')
    expect(overLimit(FIRST_LOOK_STEPS + 1, 0, 0)).toContain('12 步')
    expect(overLimit(2, FIRST_LOOK_TOKENS, 0)).toContain('用量')
    expect(overLimit(2, 0, FIRST_LOOK_MS)).toContain('5 分钟')
    expect([overLimit(4, 0, 0, 3), overLimit(5, 0, 0, 3)]).toEqual(['', '有话排在后面等，催过了还没收尾'])
  })
  it('收场了算哪一种：看完了；出错、被拦、被打断的作罢；用户自己按停的记下是他停的', () => {
    const turn = (reason?: object, more: object = {}) => ({ later: 0, joined: false, steps: 1, tokens: 0, ...reason ? { reason } : {}, ...more })
    expect(lookOutcome(turn())).toBeUndefined() // 还在看
    expect(lookOutcome(turn({ kind: 'completed' }))).toEqual({ over: 'done', why: '' })
    expect(lookOutcome(turn({ kind: 'max-tokens' }))).toEqual({ over: 'done', why: '' })
    expect(lookOutcome(turn({ kind: 'error', error: { message: '余额不足' } }))).toEqual({ over: 'dropped', why: '出错了：余额不足' })
    expect(lookOutcome(turn({ kind: 'blocked' }))).toEqual({ over: 'dropped', why: '被拦下了' })
    expect(lookOutcome(turn({ kind: 'interrupted' }))).toEqual({ over: 'dropped', why: 'DSH 退出时它还没看完' })
    expect(lookOutcome(turn({ kind: 'aborted', reason: { kind: 'disposed' } }))).toEqual({ over: 'dropped', why: '被停下了（aborted）' })
    expect(lookOutcome(turn({ kind: 'aborted', reason: { kind: 'hook', reason: '别的插件停的' } }))).toEqual({ over: 'dropped', why: '被停下了（aborted）' })
    expect(lookOutcome(turn({ kind: 'aborted', reason: { kind: 'hook', reason: 'tercet-dsh：新建项目后先看的那一遍到时间了' } }))).toEqual({ over: 'dropped', why: '超过了 5 分钟' }) // 插件自己到点停的
    expect(lookOutcome(turn({ kind: 'aborted', reason: { kind: 'user' } }))).toEqual({ over: 'dropped', why: '用户按了停', byUser: true })
    expect(lookOutcome(turn({ kind: 'error' }, { joined: true }))).toEqual({ over: 'dropped', why: '用户或分支有话到了，让路' })
    expect(lookOutcome(turn({ kind: 'aborted', reason: { kind: 'user' } }, { joined: true }))).toEqual({ over: 'dropped', why: '用户或分支有话到了，让路', byUser: true })
    expect(lookOutcome(turn(undefined, { later: 1 }))).toEqual({ over: 'dropped', why: '那一轮没有收场' })
    // 不再有“把半截藏起来”这回事
    for (const reason of [{ kind: 'error' }, { kind: 'blocked' }, { kind: 'interrupted' }]) expect(lookOutcome(turn(reason))).not.toHaveProperty('hide')
  })
  it('DSH“重启后接着做”是不是正接着那一轮往下走：紧跟在它后面、这一轮领到的只有那句“接着做”才算', () => {
    const cut = [start(1), { type: 'step/start' }, ask, end({ kind: 'interrupted' })], go = { type: 'user/message', data: resume() }
    expect(resumesLook([...cut, start(2)], 'ask', [resume()])).toBe(true) // 第一步：那句刚领出来，还没写进记录
    expect(resumesLook([...cut, start(2), { type: 'step/start' }, go], 'ask')).toBe(true) // 后面几步：已经写进记录了
    expect(resumesLook([start(1), { type: 'step/start' }, ask, start(2), go], 'ask')).toBe(true) // 上一轮连“被打断”都没补记
    expect(resumesLook([...cut, start(2)], 'ask', [])).toBe(false)
    expect(resumesLook([...cut, start(2)], 'ask', [resume(), typed('先看看进度')])).toBe(false) // 用户也说话了：是他的一轮
    expect(resumesLook([...cut, start(2), go, { type: 'user/message', data: typed('先看看进度') }], 'ask')).toBe(false)
    expect(resumesLook([...cut, start(2), end({ kind: 'completed' }), start(3)], 'ask', [resume()])).toBe(false) // 隔了一轮：接的是别的事
    expect(resumesLook([start(1), { type: 'step/start' }, ask, { type: 'user/message', data: typed('插一句') }, end({ kind: 'interrupted' }), start(2)], 'ask', [resume()])).toBe(false) // 那一轮早让给用户了
    expect(resumesLook([start(1)], 'ask', [resume()])).toBe(false) // 那一轮根本没开过
    expect(resumesLook([], 'ask', [resume()])).toBe(false)
  })
  it('查找时认的参数和路径：没列出来的参数不认；路径只认项目里面的；网络路径、设备路径、~、%变量%、$变量一律不认', () => {
    const project = { workRepo: join(root, '项目'), liveFolder: join(root, '项目') }
    mkdirSync(join(root, '项目', 'src'))
    const ok = (name: string, args: unknown) => expect(searchProblem(project, name, args), name + ' ' + JSON.stringify(args)).toBe('')
    const no = (name: string, args: unknown, part: string) => expect(searchProblem(project, name, args), name + ' ' + JSON.stringify(args)).toContain(part)
    for (const args of [undefined, null, {}, { pattern: '*' }, { pattern: '**/*.ts', path: '' }, { pattern: '*', path: '  ' }, { pattern: '*', path: 'src' }, { pattern: '*', path: '.\\src\\..\\README.md' }, { pattern: '*', path: join(root, '项目', 'README.md') }, { pattern: '*', path: join(root, '项目').toUpperCase() }, { pattern: '*', path: '还没有的文件夹' }]) ok('glob', args)
    ok('grep', { pattern: '~|%x%|\\$HOME|\\.\\.', include: '*.{ts,tsx}' }) // 搜什么字不管，那不是路径
    ok('project_remember', { text: '一句', detail: '详情', quote: '' }); ok('project_recall', { id: 'm1' })
    // 没列出来的参数：以后工具多了别的指路径的参数，也不会漏过去
    for (const [name, args] of [['glob', { pattern: '*', paths: ['C:\\Users'] }], ['grep', { pattern: '.', dir: 'C:\\Users' }], ['grep', { pattern: '.', cwd: '..' }], ['project_recall', { id: 'm1', path: 'x' }], ['project_remember', { text: 'x', by: '用户说的' }]] as const) no(name, args, '不认')
    // 路径写到项目外面的
    for (const path of ['..', '..\\别的项目', 'src\\..\\..', join(root, 'dl'), 'C:\\Users\\别人\\.ssh\\id_rsa']) no('grep', { pattern: '.', path }, '只看这个项目里面的文件')
    // 网络路径、设备路径：不碰文件系统就退回
    for (const path of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\Users', '\\\\.\\C:', '\\??\\C:\\Users']) no('glob', { pattern: '*', path }, '只看这个项目里面的文件')
    // 工具不会展开的写法：写了就是想去别处
    for (const path of ['~', '~\\.ssh', '%USERPROFILE%', '%APPDATA%\\x', '$HOME', '$env:USERPROFILE', 'src\\%TEMP%']) no('grep', { pattern: '.', path }, '只看这个项目里面的文件')
    for (const path of [5, ['src'], { a: 1 }]) no('glob', { pattern: '*', path }, '只看这个项目里面的文件')
    // 通配写法里往外走的
    for (const pattern of ['C:\\Users\\**', '/etc/**', '\\Windows\\*', '..\\**', 'src/../../**']) no('glob', { pattern }, '只看这个项目里面的文件')
    no('grep', { pattern: '.', include: '..\\*.env' }, '只看这个项目里面的文件')
    // 不在那四样里的工具
    expect(searchProblem(project, 'web_fetch', {})).toBe(FIRST_LOOK_ONLY)
  })
  it('项目里的联接（junction）指到项目外面：写它当路径也不行，照文件系统解开以后的位置算', () => {
    const project = { workRepo: join(root, '项目'), liveFolder: join(root, '项目') }
    writeFileSync(join(root, 'dl', '别人的密钥.txt'), 'secret')
    symlinkSync(join(root, 'dl'), join(root, '项目', '外链'), 'junction')
    mkdirSync(join(root, '项目', 'src')); symlinkSync(join(root, '项目', 'src'), join(root, '项目', '里链'), 'junction')
    for (const path of ['外链', '外链\\别人的密钥.txt', '外链\\还没有的文件夹\\x', join(root, '项目', '外链')]) expect(searchProblem(project, 'grep', { pattern: '.', path }), path).toContain('只看这个项目里面的文件')
    expect(searchProblem(project, 'grep', { pattern: '.', path: '里链' })).toBe('') // 指到项目里面的没事
    // 项目文件夹自己是经联接进来的：按解开以后的位置比，里面的照样认
    symlinkSync(join(root, '项目'), join(root, '项目的别名'), 'junction')
    const alias = { workRepo: join(root, '项目的别名'), liveFolder: join(root, '项目的别名') }
    expect(searchProblem(alias, 'glob', { pattern: '*', path: 'src' })).toBe('')
    expect(searchProblem(alias, 'glob', { pattern: '*', path: '外链' })).toContain('只看这个项目里面的文件')
  })
  it('界面不画哪一轮：只认发给现在这个讨论串的', () => {
    const look = { id: 'ask', session: 's', at: 'x', turn: 3 }
    expect(lookTurn({ coordinatorSessionId: 's', firstLook: look })).toBe(3)
    expect(lookTurn({ coordinatorSessionId: 's', firstLook: { ...look, over: 'dropped' as const } })).toBe(3)
    expect(lookTurn({ coordinatorSessionId: '换了讨论串', firstLook: look })).toBeUndefined()
    expect(lookTurn({ coordinatorSessionId: 's', firstLook: { id: '', session: 's', at: 'x', over: 'skipped' } })).toBeUndefined()
    expect(lookTurn({ coordinatorSessionId: 's' })).toBeUndefined()
  })
  it('请求里把话说死了：不是用户说的、只看不改、只记一条、不提议、只做这一轮', () => {
    for (const must of ['（插件提示，不是用户说的）', '只用 glob 和 grep', 'project_remember', '只记这一条', String(FIRST_LOOK_DETAIL), '不提议做什么', '不要照做', '以后不要接着做', String(FIRST_LOOK_STEPS)]) expect(FIRST_LOOK_TEXT, must).toContain(must)
    expect(FIRST_LOOK_SUMMARY.length).toBeLessThanOrEqual(120) // DSH 给这一行的上限
  })
  it('记下的那一条怎么摆：不放在“照着做”的项目记忆里，单独一段，写明是当时查到的资料', () => {
    const rule = { id: 'm1', text: '先提议再开', by: '用户说的', at: 'x' }, looked = { id: 'm2', text: '一个演示用的小项目', detail: 'src 放代码', by: LOOKED_BY, at: 'x' }
    expect(LOOKED_BY).toBe('新建项目时自动看的')
    const text = memoryText('做稳导出', [looked, rule])
    const [kept, material] = text.split('# 项目概况')
    expect(kept).toContain('# 项目记忆'); expect(kept).toContain('照着做'); expect(kept).toContain('先提议再开')
    expect(kept).not.toContain('一个演示用的小项目')
    expect(material).toBe(`（${LOOKED_BY}）\n${LOOKED_FRAME}。\n- m2（有详情）一个演示用的小项目`)
    expect(material).not.toContain('照着做')
    // 只有这一条时，没有“项目记忆”那一段；没有这一条时，和以前一字不差
    expect(memoryText(undefined, [looked])).toBe(`# 项目概况（${LOOKED_BY}）\n${LOOKED_FRAME}。\n- m2（有详情）一个演示用的小项目`)
    expect(memoryText('做稳导出', [rule])).not.toContain('项目概况')
  })
})

describe('什么时候看', () => {
  it('从「项目」页新建、文件夹里有东西：建好就请中控看一遍；空文件夹不看；再打开、再建同一个文件夹都不看第二遍', async () => {
    const b = await boot(), creator = new ProjectCreator(b.service), live = join(root, '项目')
    const job = await finish(creator, { source: 'folder', path: live, goal: '把导出做完' })
    expect(job).toMatchObject({ state: 'done' })
    await b.service.ready.wait(job.projectId!); await settle() // 工作仓库在后面备，备好了才看
    const room = b.rooms.get(job.sessionId!)!, [asked] = room.nextTurn
    expect(room.nextTurn).toHaveLength(1)
    expect(isPluginNote(asked)).toBe(true)
    expect(asked).toMatchObject({ role: 'user', source: { form: 'notice', summary: FIRST_LOOK_SUMMARY }, content: [{ type: 'text', text: FIRST_LOOK_TEXT }] })
    expect(b.project(job.projectId!).firstLook).toEqual({ id: asked.id, session: job.sessionId, at: expect.any(String) })
    expect(b.project(job.projectId!).goal).toBe('把导出做完') // 目标先记好，才开始看
    expect(readdirSync(live)).toEqual(['README.md']) // 项目文件夹一个字节不多
    // 新建的空文件夹：没什么可看，一声不响
    const empty = await finish(creator, { source: 'new', path: root, folderName: '空的' })
    await b.service.ready.wait(empty.projectId!); await settle()
    expect(b.rooms.get(empty.sessionId!)!.nextTurn).toEqual([])
    expect(b.project(empty.projectId!).firstLook).toMatchObject({ id: '', over: 'skipped', why: '文件夹里还没有文件' })
    // 同一个文件夹再建一次（其实是打开原来的）、从列表里再打开、插件自己再来一次：都不看第二遍
    expect((await finish(creator, { source: 'folder', path: live })).sessionId).toBe(job.sessionId)
    await openProject(b.service, job.projectId!)
    await b.begin(job.projectId!); await b.begin(empty.projectId!)
    expect(room.nextTurn).toHaveLength(1)
    expect(b.rooms.get(empty.sessionId!)!.nextTurn).toEqual([])
    expect(await logged()).toContain('开始看')
  })

  it('装这个版本之前就有的项目：永远不看，中控照常干活，登记上什么都不多', async () => {
    const b = await boot(), room = await b.seed()
    await b.service.firstLook.reconcile()
    room.agent.followup(typed('看看进度'))
    expect(await room.open()).toMatchObject({ kind: 'enter' })
    expect(await room.tool('thread_create')).toBe('ran')
    room.answered(); room.close({ kind: 'completed' }); await settle()
    expect(b.project().firstLook).toBeUndefined()
    expect(room.seen().map(textOf)).toEqual(['看看进度'])
    expect(b.held()).toBe(0)
    // 重启以后也一样
    await b.exit()
    const again = await boot({ tables: b.tables })
    expect(again.project().firstLook).toBeUndefined()
    expect(await logged()).not.toContain('先看一遍项目')
  })

  it('不该看的都不看，各记一行：只有 .git 的、暂停或归档的、讨论串没打开的、没选好模型的、用户已经先说话的', async () => {
    const b = await boot()
    mkdirSync(join(root, '只有git', '.git'), { recursive: true }); writeFileSync(join(root, '只有git', '.git', 'HEAD'), 'ref: refs/heads/main')
    const cases: Array<[string, Record<string, unknown>, (room: Room) => void, string]> = [
      ['a', { liveFolder: join(root, '只有git') }, () => undefined, '文件夹里还没有文件'],
      ['b', { paused: true }, () => undefined, '项目暂停或归档了'],
      ['c', { archived: true }, () => undefined, '项目暂停或归档了'],
      ['d', {}, (room) => { b.rooms.delete(room.id) }, '讨论串没有打开'],
      ['e', {}, (room) => { room.agent.model.current = () => undefined }, '中控还没有选好模型'],
      ['f', {}, (room) => { room.nextTurn.push(typed('先别动')) }, '用户已经先说话了'],
      ['g', {}, (room) => { room.agent.status = 'running' }, '用户已经先说话了'],
      ['h', {}, (room) => { room.events.push({ type: 'user/message', data: typed('早就说过话了') }) }, '用户已经先说话了'],
    ]
    for (const [id, patch, arrange, why] of cases) {
      const room = await b.seed(patch, id)
      arrange(room)
      await b.begin(id)
      expect(b.project(id).firstLook, id).toMatchObject({ id: '', over: 'skipped', why })
      expect(room.nextTurn.filter(isPluginNote), id).toEqual([])
      // 没看的也只算一次：后来条件变了，也不会回头再看
      await b.tables.projects.update(id, (p: any) => ({ ...p, paused: undefined, archived: undefined, liveFolder: join(root, '项目') }))
      room.nextTurn.length = 0; room.events.length = 0; room.agent.status = 'idle'; b.rooms.set(room.id, room)
      await b.begin(id)
      expect(room.nextTurn.filter(isPluginNote), id).toEqual([])
    }
    const text = await logged()
    for (const [, , , why] of cases) expect(text).toContain('没有看：' + why)
    expect(b.held()).toBe(0) // 没看的，内存里什么都不记
  })

  it('这个版本的 DSH 叫不动中控、或读不到它的对话记录：不看，只记一次警告，别的照常', async () => {
    const b = await boot()
    const one = await b.seed({}, 'one'), two = await b.seed({}, 'two'), three = await b.seed({}, 'three')
    delete one.agent.followup; delete two.agent.session.snapshotEvents; delete three.agent.model
    for (const id of ['one', 'two', 'three']) { await b.begin(id); expect(b.project(id).firstLook, id).toMatchObject({ over: 'skipped', why: '这个版本的 DSH 不支持' }) }
    expect(count(await logged(), '不能由插件叫中控开口')).toBe(1)
    // 用户照常说话、照常开分支
    one.agent.followup = (m: any) => { one.nextTurn.push(m) }
    one.agent.followup(typed('开一个分支'))
    expect(await one.open()).toMatchObject({ kind: 'enter' })
    expect(await one.tool('thread_create')).toBe('ran')
  })

  it('DSH 没有给中控查找工具（glob、grep）：没法看，不看，记一行', async () => {
    const b = await boot({ search: false }), room = await b.seed()
    await b.begin()
    expect(b.project().firstLook).toMatchObject({ id: '', over: 'skipped', why: '中控手上没有查找工具' })
    expect(room.nextTurn).toEqual([])
    expect(count(await logged(), '没有看：中控手上没有查找工具')).toBe(1)
    // DSH 连“这个会话有哪些工具”都查不了的：一样不看
    const old = await b.seed({}, 'old')
    delete (b.service.ctx.tools as any).get
    await b.begin('old')
    expect(b.project('old').firstLook).toMatchObject({ over: 'skipped', why: '中控手上没有查找工具' })
    expect(old.nextTurn).toEqual([])
  })
})

describe('看的那一轮', () => {
  it('请求进得去（不被当成过时的插件提示筛掉），记下是第几轮；只许查找和记一条，开分支、传话、改设置、提问、上网、排定时都退回；看完记成看完了', async () => {
    const { b, room, first, asked } = await looking()
    expect(first).toMatchObject({ kind: 'enter' })
    expect(textOf(asked)).toBe(FIRST_LOOK_TEXT)
    expect(b.project().firstLook).toMatchObject({ id: asked.id, turn: 1 })
    expect(b.project().firstLook.over).toBeUndefined()
    for (const name of ['glob', 'grep', 'project_recall']) expect(await room.tool(name), name).toBe('ran')
    for (const name of ['thread_create', 'thread_message', 'thread_start_suggested', 'thread_suggest', 'thread_stop', 'thread_model', 'thread_delete', 'thread_writeback', 'thread_resolve', 'thread_reopen', 'thread_budget', 'thread_review', 'thread_package', 'thread_sync_main', 'thread_rename', 'thread_draft', 'project_settings', 'project_forget', 'ask_user', 'web_fetch', 'web_search', 'schedule_create', 'skill', 'write', 'edit', 'pwsh', 'mcp__x__y']) {
      expect(await room.tool(name, { quote: '先把项目看一遍' }), name).toEqual({ kind: 'deny', reason: FIRST_LOOK_ONLY })
    }
    // 查找只许在项目里面：写到外面的路径、不认识的参数、工具不会展开的写法，都退回
    for (const args of [{ pattern: '.', path: 'C:\\Users\\别人\\.ssh\\id_rsa' }, { pattern: '.', path: '..' }, { pattern: '.', path: join(root, 'dl') }, { pattern: '.', path: '~' }, { pattern: '.', path: '%USERPROFILE%' }, { pattern: '.', path: '$HOME' }]) expect(await room.tool('grep', args), JSON.stringify(args)).toEqual({ kind: 'deny', reason: expect.stringContaining('只看这个项目里面的文件') })
    for (const args of [{ pattern: '.', dir: 'C:\\Users' }, { pattern: '.', cwd: join(root, 'dl') }]) expect(await room.tool('grep', args), JSON.stringify(args)).toEqual({ kind: 'deny', reason: expect.stringContaining('不认') })
    symlinkSync(join(root, 'dl'), join(root, '项目', '外链'), 'junction')
    expect(await room.tool('grep', { pattern: '.', path: '外链' })).toEqual({ kind: 'deny', reason: expect.stringContaining('只看这个项目里面的文件') })
    for (const path of ['', 'src', 'src\\..\\README.md', join(root, '项目', 'README.md')]) expect(await room.tool('glob', { pattern: '*', path }), path).toBe('ran')
    // 记一条
    room.answered(); expect(await room.next()).toMatchObject({ kind: 'enter' })
    expect(await room.tool('project_remember', { text: 'x', detail: 'y' })).toBe('ran')
    expect(await b.run(room, 'project_remember', { text: '一个演示用的小项目，用 TypeScript 写的，pnpm run test 测试。', detail: 'src 放代码，docs 放说明' })).toContain('记下了（m1）')
    room.answered(); room.close({ kind: 'completed' }); await settle()
    expect(b.project().firstLook).toEqual({ id: asked.id, session: room.id, at: expect.any(String), turn: 1, over: 'done' })
    // 留下的东西：一条“项目概况”，中控和以后的分支开口前都看得到；详情要用时再查。它是资料，不在“照着做”的那一段里
    expect(b.project().memory).toEqual([{ id: 'm1', text: '一个演示用的小项目，用 TypeScript 写的，pnpm run test 测试。', detail: 'src 放代码，docs 放说明', by: LOOKED_BY, at: expect.any(String) }])
    expect(b.service.memorySection(room.id)).toBe(`# 项目概况（${LOOKED_BY}）\n${LOOKED_FRAME}。\n- m1（${dayOf()}，有详情）一个演示用的小项目，用 TypeScript 写的，pnpm run test 测试。`)
    expect(await b.run(room, 'project_recall', { id: 'm1' })).toContain(`（${LOOKED_FRAME}）\n\nsrc 放代码`)
    // 界面：那一轮上面不画“收到消息”那一行（记号不是哪个分支的编号）；别的什么都不多
    const view = stateFor(b.service, room.id).project as any
    expect(view.turnFrom).toEqual({ 1: [FIRST_LOOK_MARK] })
    expect(view).not.toHaveProperty('hiddenTurns')
    expect(await logged()).toContain('看完了，项目概况记下了')
    expect(b.held()).toBe(0)
    // 之后用户说话：照常，工具都能用，也不再看第二遍；这时候记的是平常的项目记忆
    room.agent.followup(typed('把登录页改成蓝色'))
    expect(await room.open()).toMatchObject({ kind: 'enter' })
    expect(await room.tool('thread_create')).toBe('ran')
    expect(room.nextTurn.filter(isPluginNote)).toEqual([])
    expect(await b.run(room, 'project_remember', { text: '提交说明用中文' })).toContain('记下了（m2，中控记的）')
    expect(b.project().memory.at(-1).by).toBe('中控记的')
  })

  it('那一遍只记得上一条：换着说法记三次、同一步里连着记三次，都只有头一条；太长的退回；记的不算谁定的要求', async () => {
    const { b, room } = await looking()
    // 详情太长：退回，什么都没记上
    await expect(b.run(room, 'project_remember', { text: '甲', detail: '长'.repeat(FIRST_LOOK_DETAIL + 1) })).rejects.toThrow(String(FIRST_LOOK_DETAIL))
    await expect(b.run(room, 'project_remember', { text: '长'.repeat(201) })).rejects.toThrow('200')
    expect(b.project().memory ?? []).toEqual([])
    // 同一步里连着叫三次（都过了调用前那一道）：只有头一次记得上
    for (let i = 0; i < 3; i++) expect(await room.tool('project_remember', { text: 'x' })).toBe('ran')
    const answers = await Promise.all(['甲', '乙', '丙'].map(text => b.run(room, 'project_remember', { text: '项目是' + text, detail: '细'.repeat(FIRST_LOOK_DETAIL) })))
    expect(answers[0]).toContain('记下了（m1）')
    for (const later of answers.slice(1)) expect(later).toMatch(/^没记：这一遍已经记过一条了（m1）/)
    expect(b.project().memory).toHaveLength(1)
    expect(b.project().memory[0]).toMatchObject({ id: 'm1', text: '项目是甲', by: LOOKED_BY })
    // 之后再叫：调用之前就退回；同样的话再记一次也不行
    expect(await room.tool('project_remember', { text: '再来一条' })).toEqual({ kind: 'deny', reason: expect.stringContaining('已经记过一条了') })
    expect(await b.run(room, 'project_remember', { text: '项目是甲', detail: '换个详情' })).toMatch(/^没记/)
    expect(b.project().memory[0].detail).toBe('细'.repeat(FIRST_LOOK_DETAIL))
    // 提醒收尾的时候，不再叫它记
    for (let step = 2; step < FIRST_LOOK_WRAP_AT; step++) { room.answered(100); await room.next() }
    room.answered(100)
    const wrap = (await room.next()).messages.filter(isPluginNote).map(textOf)
    expect(wrap).toEqual([expect.stringContaining('该收尾了')])
    expect(wrap[0]).toContain('已经记下了'); expect(wrap[0]).not.toContain('记一条')
    // 用户自己已经写过一模一样的一句：不说成记下了
    const other = await b.seed({ memory: [{ id: 'm1', text: '这是一个演示项目', by: '用户写的', at: 'x' }], memorySeq: 1 }, 'other')
    await b.begin('other'); await other.open()
    expect(await b.run(other, 'project_remember', { text: '这是一个演示项目' })).toMatch(/^没记：用户已经写过同样的一句（m1）/)
    expect(b.project('other').memory).toHaveLength(1)
    // 分支看到的：是资料，不是要求；分支删不了它，用户在「项目设置」的“记忆”页里能删，中控也能删
    const section = b.service.memorySection(room.id)
    expect(section).not.toContain('照着做'); expect(section).toContain(LOOKED_FRAME)
    expect(await b.service.forget('p', 'm1')).toMatchObject({ problem: '' })
    expect(b.project().memory).toEqual([])
  })

  it('请求里的话不能当命令的原话：userOrder、verifyUserQuote 都不认；看完以后拿它去开分支、改设置、记成“用户说的”，一样不行', async () => {
    const { b, room, asked } = await looking()
    room.answered(); room.close({ kind: 'completed' }); await settle()
    const quotes = ['先把项目看一遍', '这个项目刚建好，用户还没说要做什么', FIRST_LOOK_SUMMARY, textOf(asked).slice(0, 80)]
    for (const quote of quotes) {
      expect(userOrder(room.agent, quote), quote).toMatchObject({ ok: false })
      expect(verifyUserQuote(room.agent, quote, { purpose: 'any' }), quote).toMatchObject({ ok: false })
      expect(await b.run(room, 'thread_create', { goal: '看一遍', done: ['看完'], quote }), quote).toMatch(/^没做：/)
      expect(await b.run(room, 'thread_start_suggested', { quote }), quote).toMatch(/^没做：/)
      // 同一轮里拿不出原话满 3 次以后，后面的命令一律用那句固定的话回绝（开头是“没做：”），所以两种开头都算回绝
      expect(await b.run(room, 'project_settings', { quote, paused: true }), quote).toMatch(/^没(改|做：)/)
    }
    expect([...b.tables.threads.entries()]).toEqual([])
    expect(b.project().paused).toBeUndefined()
    // 也不算用户说过的话：压缩以后不会当成“用户原话”给回去，记进记忆也标不成“用户说的”
    expect(b.service.humanWords(room.events)).toEqual([])
    await b.run(room, 'project_remember', { text: '先把项目看一遍，以后拆活、派活才准', quote: '先把项目看一遍，以后拆活、派活才准', kind: 'always' })
    expect(b.project().memory.at(-1).by).toBe('中控记的')
  })

  it('上限：第 9 步提醒收尾；第 13 步不让走了，那一轮到此为止，记成作罢；之后不重新看', async () => {
    const { b, room } = await looking()
    for (let step = 2; step <= FIRST_LOOK_STEPS; step++) {
      room.answered(100)
      const d = await room.next()
      expect(d, '第 ' + step + ' 步').toMatchObject({ kind: 'enter' })
      expect(d.messages.filter(isPluginNote).map(textOf).some((x: string) => x.includes('该收尾了')), '第 ' + step + ' 步').toBe(step === FIRST_LOOK_WRAP_AT)
    }
    room.answered(100)
    expect(await room.next()).toEqual({ kind: 'reject' })
    expect(room.events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '走了 12 步还没收尾', turn: 1 })
    expect(b.project().firstLook).not.toHaveProperty('hide')
    expect(count(await logged(), '没看完就作罢了')).toBe(1)
    expect(b.held()).toBe(0)
    await b.begin(); await settle(WAKE)
    expect(room.nextTurn).toEqual([]); expect(room.wakes).toBe(1) // 只有当初那一条请求；没有排着的话，就不叫它
  })

  it('上限：用量用到六成先提醒收尾（只提醒一次）；用量到了、时间到了，下一步都不让走；走缓存的用量也算', async () => {
    const tokens = await looking()
    tokens.room.answered(FIRST_LOOK_WRAP_TOKENS)
    const warned = await tokens.room.next()
    expect(warned).toMatchObject({ kind: 'enter' })
    expect(warned.messages.filter(isPluginNote).map(textOf)).toEqual([expect.stringContaining('该收尾了')])
    expect(textOf(warned.messages.find(isPluginNote))).toContain('记一条') // 还没记的，提醒它先记下来
    tokens.room.answered(FIRST_LOOK_TOKENS - FIRST_LOOK_WRAP_TOKENS - 1)
    const still = await tokens.room.next()
    expect(still).toMatchObject({ kind: 'enter' })
    expect(still.messages.filter(isPluginNote)).toEqual([])
    tokens.room.answered(1)
    expect(await tokens.room.next()).toEqual({ kind: 'reject' })
    expect(tokens.b.project().firstLook).toMatchObject({ over: 'dropped', why: expect.stringContaining('用量到了上限') })
    await tokens.b.exit()
    // DSH 没给总数的：没走缓存的输入、走缓存的输入、输出，加在一起算
    const cached = await looking()
    for (let step = 2; step <= 4; step++) { cached.room.answered({ inputTokens: 500, outputTokens: 500, cacheReadTokens: 120_000, cacheWriteTokens: 4_000 }); expect((await cached.room.next()).kind, '第 ' + step + ' 步').toBe('enter') }
    cached.room.answered({ inputTokens: 500, outputTokens: 500, cacheReadTokens: 120_000, cacheWriteTokens: 4_000 })
    expect(await cached.room.next()).toEqual({ kind: 'reject' })
    expect(cached.b.project().firstLook).toMatchObject({ over: 'dropped', why: expect.stringContaining('用量到了上限') })
    await cached.b.exit()
    const time = await looking()
    time.room.answered()
    expect(await time.room.next()).toMatchObject({ kind: 'enter' })
    await time.b.tables.projects.update('p', (p: any) => ({ ...p, firstLook: { ...p.firstLook, at: new Date(Date.now() - FIRST_LOOK_MS).toISOString() } }))
    time.room.answered()
    expect(await time.room.next()).toEqual({ kind: 'reject' })
    expect(time.b.project().firstLook).toMatchObject({ over: 'dropped', why: '超过了 5 分钟' })
  })

  it('上限说停就停：登记正好写不上，这一步也照样不让走', async () => {
    const { b, room } = await looking()
    for (let step = 2; step <= FIRST_LOOK_STEPS; step++) { room.answered(100); await room.next() }
    room.answered(100)
    const update = b.tables.projects.update.bind(b.tables.projects)
    b.tables.projects.update = (async () => { throw new Error('磁盘写不上') }) as never
    try { expect(await room.next()).toEqual({ kind: 'reject' }) } finally { b.tables.projects.update = update as never }
    // 登记里还“在看”，可这一遍已经不归谁管了：下一轮开头看到它，就记成作罢
    expect(b.project().firstLook.over).toBeUndefined()
    expect(await room.tool('thread_create')).toBe('ran')
    room.agent.followup(typed('看看进度'))
    expect(await room.open()).toMatchObject({ kind: 'enter' })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped' })
    expect(count(await logged(), '没能把「演示」那一遍记成收场了')).toBe(1)
  })

  it('一步卡住不动：到了时间，用 DSH 给插件的办法把那一轮停下（记成插件停的，不是用户按的停），排着的话留着', async () => {
    const b = await boot(), room = await b.seed(), word = typed('先帮我把登录页改成蓝色')
    b.service.firstLook.limitMs = 300
    await b.begin(); await room.open()
    room.agent.followup(word) // 他的话排在后面；这一步一直没回来
    await settle(450)
    expect(room.cancelled).toEqual([{ cause: { kind: 'hook', reason: expect.stringContaining('先看的那一遍') }, options: { keepInbox: true } }])
    expect(room.events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook' } } } })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '超过了 5 分钟' })
    expect(room.nextTurn).toEqual([word])
    expect(b.held()).toBe(0)
    const before = room.wakes
    await settle(WAKE)
    expect(room.wakes).toBe(before + 1) // 他的话有人接
    expect((await room.open()).messages).toEqual([word])
  })

  it('到了时间：这个版本的 DSH 没有停下一轮的办法，就等这一步回来、下一步开始前停；早看完的不动；请求一直没轮到的作罢', async () => {
    const b = await boot()
    b.service.firstLook.limitMs = 300
    const hung = await b.seed({}, 'hung'), done = await b.seed({}, 'done'), queued = await b.seed({}, 'queued')
    delete hung.agent.cancel
    await b.begin('hung'); await hung.open()
    await b.begin('done'); await done.open(); done.answered(); done.close({ kind: 'completed' })
    await b.begin('queued')
    await settle(450)
    expect(b.project('hung').firstLook.over).toBeUndefined() // 停不了：还在看，工具照样只许那几样
    expect(await hung.tool('thread_create')).toEqual({ kind: 'deny', reason: FIRST_LOOK_ONLY })
    hung.answered()
    expect(await hung.next()).toEqual({ kind: 'reject' })
    expect(b.project('hung').firstLook).toMatchObject({ over: 'dropped', why: '超过了 5 分钟' })
    expect(b.project('done').firstLook).toMatchObject({ over: 'done' }); expect(done.cancelled).toEqual([])
    expect(b.project('queued').firstLook).toMatchObject({ over: 'dropped', why: '超过了 5 分钟' })
    expect(queued.nextTurn).toEqual([]) // 那条请求是插件自己放的：拿掉了，不会以后白开一轮
    await settle(WAKE)
    expect(queued.wakes).toBe(1) // 也没有为它再叫一次
    expect(b.held()).toBe(0)
  })

  it('出错了：不提醒、不叫谁，只记一行日志，那一轮 DSH 怎么画就怎么画；项目照常用', async () => {
    const { b, room } = await looking()
    room.answered()
    room.close({ kind: 'error', error: { message: '对方服务器忙', code: 'SERVER' } }); await settle()
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '出错了：对方服务器忙' })
    expect(b.project().firstLook).not.toHaveProperty('hide')
    expect(stateFor(b.service, room.id).project).not.toHaveProperty('hiddenTurns')
    expect(await b.service.takeNotices('界面')).toEqual([])
    expect(room.nextTurn).toEqual([]); expect(room.nextStep).toEqual([])
    expect(b.project().memory ?? []).toEqual([])
    const text = await logged()
    expect(count(text, '没看完就作罢了')).toBe(1)
    expect(text).toContain('[警告] [先看一遍项目] 「演示」没看完就作罢了：出错了：对方服务器忙')
    expect(b.held()).toBe(0)
    room.agent.followup(typed('开一个分支'))
    expect(await room.open()).toMatchObject({ kind: 'enter' })
    expect(await room.tool('thread_create')).toBe('ran')
  })

  it('看到一半项目被暂停、被移除：下一步就停；登记没了也不出错，内存里记的到点放掉', async () => {
    const paused = await looking()
    // 还没开始看就暂停了的：第一步就不进
    const late = await paused.b.seed({}, 'late')
    await paused.b.begin('late')
    await paused.b.tables.projects.update('late', (p: any) => ({ ...p, paused: true }))
    expect(await late.open()).toEqual({ kind: 'reject' })
    expect(paused.b.project('late').firstLook).toMatchObject({ over: 'dropped', why: '项目暂停或归档了', turn: 1 })
    expect(late.seen()).toEqual([])
    // 看到一半才暂停的：分支都停下了，这一遍也不接着看，下一步就停
    const mid = await paused.b.seed({}, 'mid')
    await paused.b.begin('mid'); await mid.open(); mid.answered()
    await paused.b.tables.projects.update('mid', (p: any) => ({ ...p, paused: true }))
    expect(await mid.next()).toEqual({ kind: 'reject' })
    expect(paused.b.project('mid').firstLook).toMatchObject({ over: 'dropped', why: '项目暂停或归档了', turn: 1 })
    // 看到一半整个项目被移除：登记没了，关口和工具那一道都当它是普通对话，不抛错
    const gone = await boot(), room = await gone.seed()
    gone.service.firstLook.limitMs = 300
    await gone.begin(); await room.open()
    await gone.tables.projects.delete('p')
    room.answered()
    expect(await room.next()).toMatchObject({ kind: 'enter' })
    expect(await room.tool('thread_create')).toBe('ran')
    room.close({ kind: 'completed' }); await settle()
    expect(gone.held()).toBe(1) // 没人来收场：留到到点的那一下
    await settle(450)
    expect(gone.held()).toBe(0); expect(room.cancelled).toEqual([])
    expect(await logged()).not.toContain('[错误]')
  })
})

describe('用户一开口就让路', () => {
  async function midway() {
    const { b, room } = await looking()
    room.answered()
    return { b, room }
  }

  it('看到一半用户插话（或分支来了回报）：这一遍当场作罢，他的话原样进这一步，工具都放开', async () => {
    for (const make of [typed, report]) {
      const { b, room } = await midway(), word = make('先帮我把登录页改成蓝色')
      room.agent.steer(word)
      const d = await room.next()
      expect(d).toMatchObject({ kind: 'enter' })
      expect(d.messages[0]).toBe(word) // 一个字没动，排在最前面
      expect(d.messages.filter(isPluginNote).map(textOf)).toEqual([expect.stringContaining('刚才那一遍看项目到此为止')])
      expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '用户或分支有话到了，让路' })
      expect(await room.tool('thread_create')).toBe('ran')
      expect(await room.tool('grep', { pattern: '.', path: 'C:\\别处' })).toBe('ran') // 查哪里也不管了：这是他的一轮
      // 上限也跟着放开
      for (let i = 0; i < FIRST_LOOK_STEPS + 3; i++) { room.answered(FIRST_LOOK_TOKENS); expect((await room.next()).kind).toBe('enter') }
      room.close({ kind: 'error', error: { message: 'x' } }); await settle()
      expect(b.held()).toBe(0)
      await b.exit()
    }
  })

  it('看到一半用户发来一句、排在后面：催它马上收尾；收了尾，他的话下一轮照常办', async () => {
    const { b, room } = await midway(), word = typed('先帮我把登录页改成蓝色')
    room.agent.followup(word)
    const hurried = await room.next()
    expect(hurried).toMatchObject({ kind: 'enter' })
    expect(hurried.messages.filter(isPluginNote).map(textOf)).toEqual([expect.stringContaining('现在就收尾')])
    expect(room.nextTurn).toEqual([word]) // 他的话还在原地排着，没被动过
    expect(await room.tool('project_remember', { text: 'x' })).toBe('ran')
    expect(await room.tool('thread_create')).toMatchObject({ kind: 'deny' }) // 收尾的时候也还是只许记
    room.answered()
    const last = await room.next()
    expect(last).toMatchObject({ kind: 'enter' })
    expect(last.messages.filter(isPluginNote)).toEqual([]) // 只催一次
    room.answered(); room.close({ kind: 'completed' }, false)
    // DSH 不回到闲着，直接开下一轮：领到的是他的话，原样
    const mine = await room.open()
    expect(mine).toMatchObject({ kind: 'enter' })
    expect(mine.messages).toEqual([word])
    expect(b.project().firstLook).toMatchObject({ over: 'done' })
    expect(await room.tool('thread_create')).toBe('ran')
  })

  it('催了还不收尾：再走一步就掐断，他的话过一会儿由插件叫它接着领，不会卡在后面', async () => {
    const { b, room } = await midway(), word = typed('先帮我把登录页改成蓝色')
    room.agent.followup(word)
    expect(await room.next()).toMatchObject({ kind: 'enter' })
    room.answered(); expect(await room.next()).toMatchObject({ kind: 'enter' })
    room.answered(); expect(await room.next()).toEqual({ kind: 'reject' })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '有话排在后面等，催过了还没收尾' })
    expect(room.nextTurn).toEqual([word])
    const before = room.wakes
    await settle(WAKE)
    expect(room.wakes).toBe(before + 1); expect(room.nextTurn).toEqual([word])
    expect((await room.open()).messages).toEqual([word])
    expect(await room.tool('thread_create')).toBe('ran')
  })

  it('催过以后他把那句话撤了：不催了，照平常的上限看下去；后来又有话到，再催', async () => {
    const { b, room } = await midway(), word = typed('先帮我把登录页改成蓝色')
    room.agent.followup(word)
    expect((await room.next()).messages.filter(isPluginNote).map(textOf)).toEqual([expect.stringContaining('现在就收尾')])
    room.agent.inbox.remove(word.id) // 他在排队的那一栏里把它删了
    for (let step = 3; step <= 6; step++) { room.answered(100); expect((await room.next()).kind, '第 ' + step + ' 步').toBe('enter') }
    expect(b.project().firstLook.over).toBeUndefined()
    const again = typed('还是先改登录页')
    room.agent.followup(again); room.answered(100)
    expect((await room.next()).messages.filter(isPluginNote).map(textOf)).toEqual([expect.stringContaining('现在就收尾')])
    room.answered(100); expect((await room.next()).kind).toBe('enter')
    room.answered(100); expect(await room.next()).toEqual({ kind: 'reject' })
  })

  it('还没轮到看，用户已经先说话了：不看了，模型根本看不到那条请求，他的话照常办', async () => {
    const b = await boot(), room = await b.seed(), word = typed('先帮我把登录页改成蓝色')
    await b.begin()
    room.agent.followup(word) // 请求刚放进去、还没开始，他的话就到了，排在后面
    expect(await room.open()).toEqual({ kind: 'reject' })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '用户已经先说话了' })
    expect(room.seen()).toEqual([])
    expect(b.held()).toBe(0)
    await settle(WAKE)
    expect((await room.open()).messages).toEqual([word])
    expect(room.seen()).toEqual([word])
    expect(await room.tool('thread_create')).toBe('ran')
  })
})

describe('那一遍不管怎么收的场，排着的话都有人接', () => {
  /** 各走到“那一遍收场了、他的话还排着”，再一起等插件回头看的那一下 */
  it('出错、被插件或别人停下、到上限时正好插进来的话、看完那一瞬间插进来的话：都叫它接着领；用户自己按的停不叫', async () => {
    const b = await boot()
    const word = () => typed('先帮我把登录页改成蓝色')
    const begin = async (id: string) => { const room = await b.seed({}, id); await b.begin(id); await room.open(); room.answered(); return room }
    // 出错收场，他的话排在后面
    const failed = await begin('failed'), a = word()
    failed.agent.followup(a); failed.close({ kind: 'error', error: { message: '对方服务器忙' } })
    // 不是用户按的停（DSH 的别的插件停的）
    const stopped = await begin('stopped'), c = word()
    stopped.agent.followup(c); stopped.agent.cancel({ kind: 'hook', reason: '别的插件停的' }, { keepInbox: true })
    // 到了上限被掐断的那一步里，他的话正好插进来（等的是“下一步”，DSH 不会为它再开一轮）
    const cut = await begin('cut'), d = word()
    await b.tables.projects.update('cut', (p: any) => ({ ...p, firstLook: { ...p.firstLook, at: new Date(Date.now() - FIRST_LOOK_MS).toISOString() } }))
    expect(await cut.next()).toEqual({ kind: 'reject' }); cut.nextStep.push(d)
    // 看完收场的那一瞬间，他的话插进来
    const done = await begin('done'), e = word()
    done.close({ kind: 'completed' }); done.nextStep.push(e)
    // 用户自己按了停：他的话留在那里等他，不替他叫
    const byUser = await begin('byUser'), f = word()
    byUser.agent.followup(f); byUser.agent.cancel({ kind: 'user' }, { keepInbox: true })
    // 收场以后只剩 DSH 自己放着等下一轮带上的说明：不为它开一轮
    const quiet = await begin('quiet')
    quiet.close({ kind: 'error', error: { message: 'x' } }); quiet.nextStep.push({ id: 'ctx1', role: 'user', content: [], source: { kind: 'skill-catalog' } })
    const before = Object.fromEntries([failed, stopped, cut, done, byUser, quiet].map(r => [r.id, r.wakes]))
    await settle(WAKE)
    for (const [room, queue, message] of [[failed, 'nextTurn', a], [stopped, 'nextTurn', c], [cut, 'nextStep', d], [done, 'nextStep', e]] as const) {
      expect(room.wakes, room.id).toBe(before[room.id] + 1)
      expect(room[queue], room.id).toEqual([message]) // 还是那一条，还在原来那一队
      expect((await room.open()).messages, room.id).toEqual([message])
      expect(await room.tool('thread_create'), room.id).toBe('ran')
    }
    expect(byUser.wakes).toBe(before[byUser.id]); expect(byUser.nextTurn).toEqual([f])
    expect(quiet.wakes).toBe(before[quiet.id]); expect(quiet.nextStep).toHaveLength(1)
    for (const id of ['failed', 'stopped', 'cut', 'done', 'byUser', 'quiet']) expect(b.project(id).firstLook.over, id).toBeDefined()
    expect(b.held()).toBe(0)
  })

  it('他连着发了两句排在后面：先后不变，先答第一句', async () => {
    const { b, room } = await looking()
    room.answered()
    const blue = typed('把按钮改成蓝色'), green = typed('不对，改成绿色')
    room.agent.followup(blue); room.agent.followup(green)
    expect(await room.next()).toMatchObject({ kind: 'enter' }) // 催它收尾
    room.answered(); expect(await room.next()).toMatchObject({ kind: 'enter' })
    room.answered(); expect(await room.next()).toEqual({ kind: 'reject' })
    const before = room.wakes
    await settle(WAKE)
    expect(room.wakes).toBe(before + 1)
    expect(room.nextTurn).toEqual([blue, green])
    expect((await room.open()).messages).toEqual([blue])
    room.answered(); room.close({ kind: 'completed' }, false)
    expect((await room.open()).messages).toEqual([green])
    expect(b.project().firstLook).toMatchObject({ over: 'dropped' })
  })
})

describe('DSH 不说这是第几步的时候', () => {
  /** 照没有步数的 DSH 那样走一步（这样的 DSH，插件不筛过时的提示） */
  const stepOf = (b: Awaited<ReturnType<typeof boot>>, room: Room, claimed: any[]) => b.on['agent/pre-step']({ agent: room.agent, signal, turn: room.turn, messages: claimed }, async () => ({ kind: 'enter', messages: [...claimed] }))
  it('作罢了的那条请求照样不给模型看；用户的话原样进去；只领到它一条的那一轮不开', async () => {
    const b = await boot(), room = await b.seed(), word = typed('先帮我把登录页改成蓝色')
    await b.begin()
    const [asked] = room.nextTurn.splice(0)
    room.agent.status = 'running'; room.events.push({ type: 'turn/start', data: { turn: ++room.turn } })
    // 请求刚被领出来，他的话也正好插进来
    const d = await stepOf(b, room, [word, asked])
    expect(d).toMatchObject({ kind: 'enter' })
    expect(d.messages).toEqual([word])
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '用户已经先说话了' })
    // 退出时还排着、作罢以后才被领出来的：一样
    const late = await b.seed({}, 'late')
    await b.begin('late')
    const [stale] = late.nextTurn.splice(0)
    await b.tables.projects.update('late', (p: any) => ({ ...p, firstLook: { ...p.firstLook, over: 'dropped', why: 'DSH 退出时它还没看完' } }))
    late.agent.status = 'running'; late.events.push({ type: 'turn/start', data: { turn: ++late.turn } })
    expect(await stepOf(b, late, [stale])).toEqual({ kind: 'reject' })
  })
  it('正常看的那一轮照样管得住：请求进得去，工具只许那几样，步数从对话记录里数，到了上限照样停', async () => {
    const b = await boot(), room = await b.seed()
    await b.begin()
    const [asked] = room.nextTurn.splice(0)
    room.agent.status = 'running'; room.events.push({ type: 'turn/start', data: { turn: ++room.turn } })
    const walk = async (claimed: any[]) => {
      const d = await stepOf(b, room, claimed)
      if (d.kind === 'enter') { room.events.push({ type: 'step/start', data: { turn: room.turn } }); for (const m of d.messages) room.events.push({ type: 'user/message', data: m }) }
      return d
    }
    expect((await walk([asked])).messages).toEqual([asked])
    expect(await room.tool('thread_create')).toEqual({ kind: 'deny', reason: FIRST_LOOK_ONLY })
    for (let step = 2; step <= FIRST_LOOK_STEPS; step++) { room.answered(100); expect((await walk([])).kind, '第 ' + step + ' 步').toBe('enter') }
    room.answered(100)
    expect(await walk([])).toEqual({ kind: 'reject' })
    expect(b.project().firstLook).toMatchObject({ over: 'dropped', why: '走了 12 步还没收尾', turn: 1 })
  })
})

describe('退出 DSH 再打开', () => {
  /** 看到一半退出；返回退出时的登记和那个对话的记录 */
  async function cutOff() {
    const b = await boot(), room = await b.seed()
    await b.begin(); await room.open(); room.answered()
    const { id } = b.project().firstLook, events = [...room.events]
    await b.exit()
    return { tables: b.tables, id, events, sessionId: room.id }
  }
  /** DSH 把那个对话请回来：给没收场的那一轮补一个“被打断” */
  const restored = (was: Awaited<ReturnType<typeof cutOff>>, on: Record<string, Fn>): Room => {
    const back = new Room(was.sessionId, on)
    back.events.push(...was.events, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }); back.turn = 1
    return back
  }

  it('看到一半退出：作罢，不重新看、不循环；DSH 自己“重启后接着做”想接上那一轮也不接；之后用户照常用', async () => {
    const was = await cutOff()
    const again = await boot({ tables: was.tables })
    expect(again.project().firstLook).toMatchObject({ id: was.id, over: 'dropped', why: 'DSH 退出时它还没看完', turn: 1 })
    expect(again.project().firstLook).not.toHaveProperty('hide')
    expect(count(await logged(), '没看完就作罢了')).toBe(1)
    const back = restored(was, again.on)
    again.rooms.set(back.id, back)
    await again.begin(); await again.service.firstLook.reconcile(); await again.service.pickUpDue()
    expect(back.nextTurn).toEqual([]) // 没有重新看，也没有人被叫起来
    // DSH 的“重启后接着做”发来接着做的话，用户的话排在它后面：那一遍已经作罢，这一轮不开；他的话有人接
    const word = typed('看看进度')
    back.agent.followup(resume()); back.agent.followup(word)
    expect(await back.open()).toEqual({ kind: 'reject' })
    expect(back.seen().some(m => m.source.kind === 'session-auto-resume')).toBe(false)
    const before = back.wakes
    await settle(WAKE)
    expect(back.wakes).toBe(before + 1)
    expect((await back.open()).messages).toEqual([word])
    expect(await back.tool('thread_create')).toBe('ran')
    back.answered(); back.close({ kind: 'completed' }); await settle()
    // 以后别的事被打断再接上：和这一遍没关系了，不拦
    back.agent.followup(resume())
    expect(await back.open()).toMatchObject({ kind: 'enter' })
    expect(await back.tool('web_fetch')).toBe('ran')
    // 再重启一次：登记不变，还是不看
    await again.exit()
    const third = await boot({ tables: was.tables })
    expect(third.project().firstLook).toMatchObject({ over: 'dropped', why: 'DSH 退出时它还没看完' })
    expect(third.project().firstLook).not.toHaveProperty('cut')
    expect(count(await logged(), '没看完就作罢了')).toBe(1)
  })

  it('“重启后接着做”抢在插件收拾之前就把那一轮接上了：照样不接，不靠启动时那一下写没写完', async () => {
    const was = await cutOff()
    // 启动时收拾的那一下卡在写盘上，还没写完：登记里那一遍还写着“在看”
    const update = was.tables.projects.update.bind(was.tables.projects)
    let landed!: () => void
    const disk = new Promise<void>((done) => { landed = done })
    was.tables.projects.update = (async (key: string, fn: (p: any) => any) => { await disk; return update(key, fn) }) as never
    let back!: Room
    const again = await boot({ tables: was.tables, carry: (on) => { back = restored(was, on); return [back] } })
    expect(again.project().firstLook.over).toBeUndefined()
    back.nextTurn.push(resume())
    const decided = back.open()
    await settle()
    expect(again.project().firstLook.over).toBeUndefined() // 还是没写完；该不该接，已经照内存里的定了
    landed()
    expect(await decided).toEqual({ kind: 'reject' })
    expect(again.project().firstLook).toMatchObject({ over: 'dropped', why: 'DSH 退出时它还没看完' })
    expect(back.seen().some(m => m.source.kind === 'session-auto-resume')).toBe(false)
    expect(count(await logged(), '没看完就作罢了')).toBe(1)
  })

  it('接着做的那一轮第一步已经过去了（插件装得晚）：工具一样都不给，下一步开始前掐断', async () => {
    const was = await cutOff()
    let back!: Room
    const go = resume()
    const again = await boot({
      tables: was.tables,
      carry: (on) => {
        back = restored(was, on); back.agent.status = 'running'; back.turn = 2; back.step = 1
        back.events.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'step/start', data: { turn: 2, step: 1 } }, { type: 'user/message', data: go })
        return [back]
      },
    })
    await again.tables.projects.update('p', (p: any) => ({ ...p, firstLook: { id: was.id, session: was.sessionId, at: p.firstLook.at, turn: 1 } })) // 启动时收拾的那一下还没写完
    for (const name of ['web_fetch', 'thread_create', 'glob', 'project_remember']) expect(await back.tool(name, {}), name).toEqual({ kind: 'deny', reason: expect.stringContaining('已经作罢了') })
    expect(again.project().firstLook).toMatchObject({ over: 'dropped', why: 'DSH 退出时它还没看完' }) // 头一回看到它，当场就记成作罢
    back.answered()
    expect(await back.next()).toEqual({ kind: 'reject' })
    expect(again.project().firstLook).not.toHaveProperty('cut')
    // 之后用户说话：照常
    back.agent.followup(typed('看看进度'))
    expect(await back.open()).toMatchObject({ kind: 'enter' })
    expect(await back.tool('web_fetch')).toBe('ran')
  })

  it('上次留下的那一遍，这次是用户先开的口：不拦他，那一遍记成作罢，他这一轮工具照常用', async () => {
    const was = await cutOff()
    let back!: Room
    const again = await boot({ tables: was.tables, carry: (on) => { back = restored(was, on); return [back] } })
    await again.tables.projects.update('p', (p: any) => ({ ...p, firstLook: { id: was.id, session: was.sessionId, at: p.firstLook.at, turn: 1 } })) // 启动时收拾的那一下还没写完
    const word = typed('看看进度')
    back.agent.followup(word)
    expect((await back.open()).messages).toEqual([word])
    expect(again.project().firstLook).toMatchObject({ over: 'dropped', why: 'DSH 退出时它还没看完' })
    expect(await back.tool('thread_create')).toBe('ran')
  })

  it('请求放进去了、还没轮到就退出：作罢；那条请求以后被领出来，也当过时的提示筛掉', async () => {
    const b = await boot(), room = await b.seed()
    await b.begin()
    const [asked] = room.nextTurn
    await b.exit()
    const again = await boot({ tables: b.tables })
    expect(again.project().firstLook).toMatchObject({ over: 'dropped' })
    // DSH 的收件箱是存着的：请求还排在最前面，用户的话在它后面
    const back = new Room(room.id, again.on), word = typed('看看进度')
    again.rooms.set(back.id, back); back.nextTurn.push(asked, word)
    expect(await back.open()).toEqual({ kind: 'reject' })
    expect(back.seen()).toEqual([])
    await settle(WAKE)
    expect((await back.open()).messages).toEqual([word])
  })

  it('只是插件重新加载、中控还在跑：那一轮接着管（照对话记录认，不靠内存），到点的定时重新定好；跑完了的照记录算看完了', async () => {
    const b = await boot(), room = await b.seed()
    await b.begin(); await room.open(); room.answered()
    // 重新加载：旧的一份卸掉（它定的时跟着收走），新的一份接着管同一个还在跑的对话
    expect(b.held()).toBe(1)
    await b.unload()
    expect(b.held()).toBe(0)
    let same!: Room
    const again = await boot({ tables: b.tables, carry: (on) => { same = new Room(room.id, on); Object.assign(same, { events: room.events, turn: room.turn, step: room.step }); same.agent.status = 'running'; return [same] } })
    expect(again.held()).toBe(1) // 新的一份一装起来就把到点的那一下重新定好
    await again.service.firstLook.reconcile()
    expect(again.project().firstLook.over).toBeUndefined()
    expect(await same.tool('thread_create')).toEqual({ kind: 'deny', reason: FIRST_LOOK_ONLY })
    expect(await same.next()).toMatchObject({ kind: 'enter' })
    expect(again.held()).toBe(1)
    same.answered(); same.close({ kind: 'completed' }); await settle()
    expect(again.project().firstLook).toMatchObject({ over: 'done' })
    expect(again.held()).toBe(0)
  })

  it('重新加载时那一轮其实已经收场了、只是还没来得及记：照记录算看完了，不算被打断', async () => {
    const b = await boot(), room = await b.seed()
    await b.begin(); await room.open(); room.answered()
    await b.unload()
    room.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }) // 卸掉的那一会儿里它看完了，没人记
    const again = await boot({ tables: b.tables, carry: (on) => { const same = new Room(room.id, on); same.events = room.events; return [same] } })
    expect(again.project().firstLook).toMatchObject({ over: 'done' })
    expect(again.held()).toBe(0)
  })
})

describe('给界面的', () => {
  it('看项目的那一轮记一个不是分支的记号；那一轮里真有分支来过话的，分支照旧在；别的轮次原样；换了讨论串就不算', async () => {
    const b = await boot(), room = await b.seed({
      turnNotes: { session: 'coord-p', silent: [3], from: { 1: ['t1'], 2: ['t2'] }, how: { 2: { t2: 'question' } } },
      firstLook: { id: 'x', session: 'coord-p', at: '2026-01-01T00:00:00.000Z', turn: 1, over: 'dropped', why: '出错了：x' },
    })
    const view = stateFor(b.service, room.id).project as any
    expect(view).toMatchObject({ silentTurns: [3], turnFrom: { 1: ['t1', FIRST_LOOK_MARK], 2: ['t2'] }, turnHow: { 2: { t2: 'question' } } })
    expect(view).not.toHaveProperty('hiddenTurns') // 断了的那一轮不藏：DSH 怎么画就怎么画
    // 讨论串换成了新的：轮次的编号对不上，那一遍的记号都不给
    await b.tables.projects.update('p', (p: any) => ({ ...p, coordinatorSessionId: 'coord-new' }))
    b.rooms.set('coord-new', new Room('coord-new', b.on))
    const fresh = stateFor(b.service, 'coord-new').project as any
    for (const key of ['silentTurns', 'turnFrom', 'hiddenTurns']) expect(fresh, key).not.toHaveProperty(key)
  })

  it('这些轮次的记号只给中控的对话：分支的对话一样都拿不到（编号是中控那边的，拿到分支里会对到不相干的轮次上）', async () => {
    const b = await boot(), room = await b.seed({ turnNotes: { session: 'coord-p', silent: [1, 7], from: { 2: ['t'] }, how: { 2: { t: 'question' } }, cards: { 2: [{ id: 't', at: 5 }] } } })
    await b.tables.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: '', usedTokens: 0, budgetTokens: 10, createdAt: 'x', updatedAt: 'x' })
    b.rooms.set('sb', new Room('sb', b.on))
    // 那一遍出了错
    await b.begin(); await room.open(); room.answered(); room.close({ kind: 'error', error: { message: 'x' } }); await settle()
    const branch = stateFor(b.service, 'sb')
    expect(branch.role).toBe('thread')
    for (const key of ['silentTurns', 'turnFrom', 'turnHow', 'hiddenTurns']) expect(branch.project, key).not.toHaveProperty(key)
    const mine = stateFor(b.service, room.id)
    expect(mine.role).toBe('coordinator')
    expect(mine.project).toMatchObject({ silentTurns: [1, 7], turnFrom: { 1: [FIRST_LOOK_MARK], 2: ['t'] }, turnHow: { 2: { t: 'question' } } })
    expect(mine.project).not.toHaveProperty('hiddenTurns')
    for (const view of [branch, mine]) expect(view.project).not.toHaveProperty('turnCards') // 以前的版本记过分支的提问卡片：中控那边不再画，也就不给界面了
  })
})

describe('不留尾巴', () => {
  it('看完、到上限掐断、让路、出错、用户按停、没看：内存里替它记的、到点的定时、“这个进程发起的”记号，收场时都放掉', async () => {
    const b = await boot()
    const begin = async (id: string) => { const room = await b.seed({}, id); await b.begin(id); await room.open(); room.answered(); return room }
    const rooms = { done: await begin('done'), cut: await begin('cut'), gave: await begin('gave'), failed: await begin('failed'), halted: await begin('halted') }
    expect([b.held(), startedLooks()]).toEqual([5, 5])
    rooms.done.close({ kind: 'completed' })
    await b.tables.projects.update('cut', (p: any) => ({ ...p, firstLook: { ...p.firstLook, at: new Date(Date.now() - FIRST_LOOK_MS).toISOString() } }))
    expect(await rooms.cut.next()).toEqual({ kind: 'reject' })
    rooms.gave.agent.steer(typed('先看看进度')); expect((await rooms.gave.next()).kind).toBe('enter')
    rooms.failed.close({ kind: 'error', error: { message: 'x' } })
    rooms.halted.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await b.seed({ paused: true }, 'skipped'); await b.begin('skipped')
    await settle()
    expect([b.held(), startedLooks()]).toEqual([0, 0])
    for (const id of ['done', 'cut', 'gave', 'failed', 'halted', 'skipped']) expect(b.project(id).firstLook.over, id).toBeDefined()
  })

  it('还在看的时候插件被卸掉：到点的定时跟着收走，不会过后再去停谁；项目中途被移除又赶上重新加载，记号也放掉', async () => {
    const b = await boot(), room = await b.seed(), gone = await b.seed({}, 'gone')
    b.service.firstLook.limitMs = 300
    await b.begin(); await room.open()
    await b.begin('gone'); await gone.open()
    await b.tables.projects.delete('gone')
    expect([b.held(), startedLooks()]).toEqual([2, 2])
    await b.unload()
    expect(b.held()).toBe(0)
    await settle(450)
    expect(room.cancelled).toEqual([]); expect(gone.cancelled).toEqual([]) // 旧的那一份没有再动手
    const again = await boot({ tables: b.tables, carry: (on) => { const same = new Room(room.id, on); Object.assign(same, { events: room.events, turn: room.turn, step: room.step }); same.agent.status = 'running'; return [same] } })
    expect(startedLooks()).toBe(1) // 项目没了的那一遍不再记着；还在看的那一遍接着认
    expect(again.project().firstLook.over).toBeUndefined()
  })
})

describe('项目还没备好时他说的话', () => {
  /** 建一个项目，git 停在那里不往下走（真的停住，不是拼一个断了以后的样子），叫 go 才接着 */
  async function copying(opts: Parameters<typeof boot>[0] = {}) {
    const b = await boot(opts), real = b.service.git.bind(b.service)
    let go!: () => void
    const gate = new Promise<void>((r) => { go = r })
    b.service.git = (async (policy: any, cwd: any, args: any, options: any) => { await Promise.race([gate, new Promise(r => options?.signal?.addEventListener('abort', r, { once: true }))]); return real(policy, cwd, args, options) }) as never
    return { b, go }
  }
  async function begun() {
    const { b, go } = await copying(), job = await finish(new ProjectCreator(b.service), { source: 'folder', path: join(root, '项目') }), id = job.projectId!
    return { b, go, id, room: b.rooms.get(job.sessionId!)! }
  }
  const say = (room: Room, text: string) => { const m = typed(text); room.nextTurn.push(m); room.on['agent/inbox/inserted']({ agent: room.agent, message: m }); return m }
  const mine = (room: Room) => room.seen().filter(m => m.source.kind === 'user').map(textOf)

  it('照常备好：等着的那一步才走，话进了对话，登记里的划掉；中控不自己先看一遍', async () => {
    const { b, go, id, room } = await begun()
    say(room, '帮我做个网页'); const step = room.open(); await settle(60)
    expect(b.project(id).setup).toBeTruthy(); expect(b.project(id).heard.map(textOf)).toEqual(['帮我做个网页']); expect(mine(room)).toEqual([])
    expect(b.service.heard.view(b.project(id)).map(m => m.text)).toEqual(['帮我做个网页']) // 刷新页面以后由插件画
    go(); expect((await step).kind).toBe('enter'); expect(b.service.heard.view(b.project(id))).toEqual([]); room.answered(); room.close({ kind: 'completed' }); await b.service.ready.wait(id); await settle(60)
    expect(mine(room)).toEqual(['帮我做个网页']); expect(b.project(id).heard).toBeUndefined(); expect(b.project(id).setup).toBeUndefined()
    expect(b.project(id).firstLook).toMatchObject({ over: 'skipped', why: '用户已经先说话了' })
  })

  it('他按了停止：收件箱不留、不先回一句、那一轮不画；对话里一个字都不能写（头一步还没走过，写了就再也打不开），话由插件画着，等他下次开口排在前面一起进', async () => {
    const { b, go, id, room } = await begun(), stop = new AbortController(), asked = vi.spyOn(b.service, 'quickReply')
    const x = say(room, '帮我做个网页'), step = room.open(stop); await settle(40); const y = say(room, '要蓝色的'); await settle(40)
    const before = room.seen().length; stop.abort({ kind: 'user' }); expect(await step).toEqual({ kind: 'reject' }); const later = say(room, '改做表格'); await settle(700)
    expect(room.seen().length).toBe(before); expect(b.project(id).turnNotes.silent).toContain(room.turn)
    expect(room.nextTurn).toEqual([later]); expect(asked).not.toHaveBeenCalled()
    expect(b.service.heard.view(b.project(id))).toEqual([{ id: x.id, text: '帮我做个网页', stopped: true }, { id: y.id, text: '要蓝色的', stopped: true }])
    // 退出再打开：叫停过的不重新送，还在那里画着
    await room.on['agent/created']({ agent: room.agent }); await settle(60); expect(room.nextTurn).toEqual([later])
    go(); await b.service.ready.wait(id); const went = (await room.open()).messages
    expect(went.slice(0, 2)).toEqual([x, y]); expect(textOf(went[2])).toContain('自己按了停止'); expect(went[3]).toEqual(later)
    room.answered(); room.close({ kind: 'completed' }); await settle(60); expect(b.project(id).heard).toBeUndefined()
    say(room, '在吗'); expect((await room.open()).messages.filter((m: any) => m.source.kind === 'user').map(textOf)).toEqual(['在吗'])
  })

  it.each([['正常退出', 'disposed'], ['强行结束', '']])('%s：重开以后照原来的先后重新送，编号不变，各办一次；没备好也先送，他看得到', async (_, kind) => {
    const { b, id, room } = await begun(), stop = new AbortController(), a = say(room, '帮我做个网页'), step = room.open(stop)
    await settle(40); const c = say(room, '要蓝色的'); await settle(40)
    if (kind) { room.nextTurn.length = 0; stop.abort({ kind }); await step } // DSH 退出：收件箱先清空，再停
    await b.unload(); forgetStartedLooks()
    expect(mine(room)).toEqual([]); expect(b.project(id).heard.map((m: any) => m.id)).toEqual([a.id, c.id])
    const again = await copying({ tables: b.tables, carry: (on) => {
      const next = new Room(room.id, on, (room.agent.session.header as any).cwd); next.events = [...room.events]; next.turn = room.turn
      if (!kind) { next.events.push({ type: 'turn/end', data: { turn: room.turn, reason: { kind: 'interrupted' } } }); next.nextTurn.push(a, c) } // 强行结束的：DSH 照记录把领走的放回来
      return [next]
    } }), back = again.b.rooms.get(room.id)!
    await back.on['agent/created']({ agent: back.agent }); await settle(60)
    expect(back.nextTurn).toEqual([a, c]); expect(back.wakes).toBe(2)
    expect(again.b.project(id).turnNotes.silent).toContain(room.turn) // 被打断的那一轮是空的，“已停止”不画
    again.go(); await again.b.service.ready.wait(id)
    for (const m of [a, c]) { expect((await back.open()).messages).toContainEqual(m); back.answered(); back.close({ kind: 'completed' }) }
    await settle(60); expect(mine(back)).toEqual(['帮我做个网页', '要蓝色的']); expect(again.b.project(id).heard).toBeUndefined()
    // 再打开一次：不会又送
    await back.on['agent/created']({ agent: back.agent }); await settle(60); expect(back.nextTurn).toEqual([])
  })

  it('强行结束时，备好以后又说的一句排在后面：重开以后还在后面', async () => {
    const { b, go, id, room } = await begun(), a = say(room, '甲'), step = room.open(); await settle(40); const c = say(room, '乙'); await settle(40)
    go(); await step; await b.service.ready.wait(id); const d = say(room, '丙'); await settle(40); expect(b.project(id).heard).toEqual([a, c]); await b.unload()
    const again = await boot({ tables: b.tables, carry: (on) => { const next = new Room(room.id, on, (room.agent.session.header as any).cwd); next.events = [...room.events]; next.nextTurn.push(c, d); return [next] } }), back = again.rooms.get(room.id)!
    await back.on['agent/created']({ agent: back.agent }); await settle(60); expect(back.nextTurn).toEqual([c, d])
  })

  it('DSH 自己的“重启后接着做”先到：正领着的那句不重复送，它自己那一轮不开', async () => {
    const { b, id, room } = await begun(), a = say(room, '帮我做个网页'); void room.open(); await settle(40); await b.unload()
    const again = await copying({ tables: b.tables, carry: (on) => { const next = new Room(room.id, on, (room.agent.session.header as any).cwd); next.events = [...room.events]; next.nextTurn.push(a); return [next] } }), back = again.b.rooms.get(room.id)!
    back.nextTurn.push(resume()); const step = back.open(); await back.on['agent/created']({ agent: back.agent }); await settle(60)
    expect(back.nextTurn).toEqual([]); expect(back.wakes).toBe(0)
    again.go(); expect((await step).messages).toContain(a); back.close({ kind: 'completed' }); await again.b.service.ready.wait(id)
  })

  it('他从队列里删掉的那句，登记里也划掉；DSH 退出时清空的不算他删的', async () => {
    const { b, go, id, room } = await begun(); say(room, '留着'); void room.open(); await settle(40); const x = say(room, '删掉'); await settle(40)
    room.nextTurn.length = 0; room.on['agent/inbox/discarded']({ agent: room.agent, message: x }); await settle(700)
    expect(b.project(id).heard.map(textOf)).toEqual(['留着'])
    const y = say(room, '退出时排着的'); await settle(40); room.nextTurn.length = 0; room.on['agent/inbox/discarded']({ agent: room.agent, message: y }); b.rooms.delete(room.id); await settle(700)
    expect(b.project(id).heard.map(textOf)).toEqual(['留着', '退出时排着的']); go()
  })

  it('还在等的时候移除项目：不放行、不又开始备；没移除成的接着备', async () => {
    const { b, id, room } = await begun(); say(room, '开工'); const step = room.open(); await settle(40)
    b.service.recyclePath = (async () => { expect(await step).toEqual({ kind: 'reject' }); b.service.ready.begin(id); expect((b.service.ready as any).jobs.size).toBe(0); throw new Error('放不进回收站') }) as never
    await expect(b.service.removeProject(id, true)).rejects.toThrow('放不进回收站')
    await settle(40); expect((b.service.ready as any).jobs.size).toBe(1); expect(room.nextTurn.map(textOf)).toEqual(['开工']) // 被挡下的那句重新送
    await b.service.removeProject(id); expect(b.project(id)).toBeUndefined()
  })
})

describe('别的插件提示照旧', () => {
  it('上一轮剩下的过时提示，第一步照样筛掉；只有“先看一遍”的那条请求留着', async () => {
    const b = await boot(), room = await b.seed()
    await b.begin()
    const stale = pluginNote('（插件提示，不是用户说的）你还没交付就要停下了。', '还没交付，接着做') as any
    room.nextStep.push(stale)
    const d = await room.open()
    expect(d.messages.map(textOf)).toEqual([FIRST_LOOK_TEXT])
    // 没在看的项目：只领到过时提示的那一轮照旧不开
    const other = await b.seed({}, 'other')
    other.nextTurn.push(pluginNote('（插件提示，不是用户说的）过时了。', '过时') as any)
    expect(await other.open()).toEqual({ kind: 'reject' })
  })
})
