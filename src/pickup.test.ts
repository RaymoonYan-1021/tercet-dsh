/** 分支自己接着做：出错后到点自己再试；DSH 重启后把做到一半的接上。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from './index.js'
import { log } from './log.js'
import { ordersText } from './orchestrate.js'
import { CUT_OFF, CUT_OFF_SOON, cutOffByExit, failureText, isDue, PICK_UP_AFTER_MS, PICK_UP_EVERY_MS, PICK_UP_TEXT, progressed, RESUME_LIMIT, RETRY_WAITS_MS, SEND_AGAIN_MS, settledFailure, transient, WAKE_GRACE_MS, willRetry } from './pickup.js'
import { pluginNote } from './quick.js'
import { RELAY_PREFIX, REPORT_PREFIX, TASK_PREFIX, ThreadsService, userOrder, verifyUserQuote } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
const T0 = Date.parse('2026-01-05T08:00:00Z'), MIN = 60_000
type Logged = { type: string; data?: any }
/** 一轮的记录：开头、里面做了什么、怎么收的场 */
const turn = (reason: unknown, ...inside: Logged[]): Logged[] => [{ type: 'turn/start', data: { turn: 1 } }, ...inside, { type: 'turn/end', data: { turn: 1, reason } }]
const broke = (code?: string, message = '对方服务器忙') => ({ kind: 'error', error: { message, ...code ? { code } : {} } })
/** 叫了一次工具，做成了（或没做成） */
const did = (name: string, ok = true, id = name): Logged[] => [{ type: 'tool/call', data: { callId: id, name } }, { type: 'tool/result', data: { message: { toolCallId: id, ...ok ? {} : { isError: true } } } }]
const record = (id: string, patch: Record<string, unknown> = {}): ThreadRecord => ({ id, projectId: 'p', name: 'branch-' + id, title: '任务 ' + id, sessionId: 's-' + id, status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: '', usedTokens: 0, budgetTokens: 10, createdAt: '2026-01-01T00:00:0' + id, updatedAt: 'x', ...patch } as ThreadRecord)
const at = (ms: number) => { vi.setSystemTime(T0 + ms) }
const settle = () => new Promise(r => setTimeout(r, 5))
/** 中控那边发来的一条，照 DSH 交到分支手上的样子：前面多一块“Agent … sent a message: ”（dsh-subagent 的 createAgentMessage） */
const fromCoordinator = (text: string) => ({ content: [{ type: 'text', text: 'Agent coord sent a message: ' }, { type: 'text', text }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord' } })
/** 中控用 thread_message 转来的用户的话 */
const relay = (quote: string, message: string) => fromCoordinator(RELAY_PREFIX + ordersText([{ quote }]) + '\n' + message)
/** 用户在中控的输入框里亲手发的一句 */
const typed = (text: string) => ({ type: 'user/message', data: { id: 'm-' + text, source: { kind: 'user', rpcId: 'r-' + text }, content: [{ type: 'text', text }] } })
/** 测试自己拨时间时：定时器是假的，setImmediate 留着真的，用它等手头的事做完 */
const TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const
const flush = () => new Promise<void>(r => setImmediate(r))

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-pickup-')) })
// 拨过两分钟的那几项会碰上磁盘清理正在量这个文件夹：等它手头那一下做完，删不掉就再试几次
afterEach(async () => { vi.useRealTimers(); await settle(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

/** 一个假的 DSH：登记留在表里，Agent 在内存里；退出就是内存清空，登记还在。 */
async function world() {
  const h = fakeHost(root), sent: Array<{ from: string; to: string; text: string }> = [], told: any[] = [], prompted: unknown[] = [], brought: string[] = [], logs: Record<string, unknown[]> = {}
  const agents: Record<string, any> = {}
  const agent = (id: string, status = 'idle') => ({ id, ctx: {}, status, session: { id, header: {}, snapshotEvents: () => logs[id] ?? [] }, followup: (m: unknown) => { told.push(m) }, steer: (m: unknown) => { told.push(m) } })
  const x = { failing: 0, archived: [] as string[], registryDown: false }
  const ctx = {
    ...h.ctx,
    agents: { get: (id: string) => agents[id] },
    // DSH 记着哪些会话归档了；它自己的登记还没准备好时，读这一项会抛错
    workspaceRegistry: { ...h.ctx.workspaceRegistry, get archivedSessionIds(): string[] { if (x.registryDown) throw new Error('workspace registry is not started yet'); return x.archived } },
    // 中控不在内存里时，DSH 能把它请回来
    get: (n: string) => n === 'sessionController' ? { resolveAgent: async (id: string) => { brought.push(id); agents[id] = agent(id); return { agent: agents[id] } } } : undefined,
    subagents: {
      ...h.ctx.subagents,
      // DSH：话发给谁，谁的 Agent 就回到内存里开始干
      sendMessage: async (from: { id: string }, to: string, c: Array<{ text: string }>) => {
        if (x.failing > 0) { x.failing--; throw new Error('DSH 还没准备好') }
        sent.push({ from: from.id, to, text: c[0].text })
        if (to !== 'coord') agents[to] = { ...agents[to] ?? agent(to), status: 'running' }
        return 'm'
      },
      prompt: async (r: unknown) => { prompted.push(r) },
      interrupt: () => undefined,
    },
  }
  await h.projects.put('p', { id: 'p', name: '项目', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  agents.coord = agent('coord')
  const sid = (id: string) => 's-' + id
  return {
    h, ctx, sent, told, prompted, brought, agents, logs, x,
    start: (cfg: ThreadsConfig = config) => { const s = new ThreadsService(ctx as never, cfg, h.projects, h.threads); s.settleMs = 0; return s },
    put: (id: string, patch: Record<string, unknown> = {}) => h.threads.put(id, record(id, patch)),
    t: (id: string) => h.threads.get(id),
    /** 这个分支正在干活 */
    live: (id: string) => { agents[sid(id)] = agent(sid(id), 'running') },
    /** DSH 在分支一轮结束后收走它的 Agent */
    gone: (id: string) => { delete agents[sid(id)] },
    /** 退出 DSH：内存里什么都不剩 */
    exit: () => { for (const id of Object.keys(agents)) delete agents[id] },
    /** 用户点开了项目：中控回到内存里 */
    open: () => { agents.coord = agent('coord') },
    sentTo: (id: string) => sent.filter(m => m.to === sid(id)).map(m => m.text),
    /** 中控听到的 */
    reports: () => [...sent.filter(m => m.to === 'coord').map(m => m.text), ...told.map(m => String(m.content[0].text))],
    /** 分支收到话、开始第一步。who = user 是用户自己在分支里说的 */
    wake: async (s: ThreadsService, id: string, who: 'plugin' | 'user' = 'plugin') => {
      agents[sid(id)] ??= agent(sid(id), 'running')
      const last = sent.filter(m => m.to === sid(id)).at(-1)?.text ?? ''
      return s.beforeStep(agents[sid(id)], signal, [who === 'user' ? { content: [{ type: 'text', text: '接着改' }], source: { kind: 'user' } } : { content: [{ type: 'text', text: last }], source: { kind: 'agent-message' } }])
    },
    /** 分支接着走下一步（没有新消息） */
    step: (s: ThreadsService, id: string) => s.beforeStep(agents[sid(id)], signal, []),
    /** 分支的一轮收场。和 index.ts 里接的一样：先结自己接着做的账，不是被退出掐断的才往下看 */
    ends: async (s: ThreadsService, id: string, reason: unknown, ...inside: Logged[]) => {
      agents[sid(id)] ??= agent(sid(id))
      agents[sid(id)].status = 'idle'; logs[sid(id)] = turn(reason, ...inside)
      if (!await s.turnOver(agents[sid(id)])) await s.afterTurn(agents[sid(id)])
      await settle()
    },
  }
}
/** 要告诉用户的“出错了”：记在分支登记里的“还没看” */
const failedNotices = (s: ThreadsService) => [...s.threads.entries()].map(([, t]) => t).filter(t => t.unread?.kind === 'failed')

describe('哪些错过一会儿多半就好', () => {
  it('限流、对方服务器出错、超时、断网、回了个空的算；余额、登录、请求不对、对话太长、认不出的都不算', () => {
    for (const code of ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'HTTP_429', 'HTTP_408', 'HTTP_502', 'HTTP_529']) expect(transient({ message: 'x', code }), code).toBe(true)
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'AUTH', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'CONTENT_REFUSED', 'MODEL_UNSUPPORTED', 'UNKNOWN', 'HTTP_400', 'HTTP_401', 'HTTP_402', 'HTTP_404', 'HTTP_abc', 'rate_limit', '']) expect(transient({ message: 'x', code }), code).toBe(false)
    // 只看代码，不猜报错里的字；没有代码、不是对象的，都照原来的办
    for (const odd of [undefined, null, 'RATE_LIMIT', 429, {}, { message: 'rate limit exceeded, timeout' }, { code: 429 }]) expect(transient(odd)).toBe(false)
  })
  it('写给用户看的原因：要再试的把几分钟后、第几次说在前面；不试了就是平常的说法', () => {
    expect(RETRY_WAITS_MS).toEqual([1 * MIN, 5 * MIN, 15 * MIN])
    expect(failureText('网断了', 0, RETRY_WAITS_MS[0])).toBe('1 分钟后自己再试（第 1 次，共 3 次）。刚才的报错：网断了')
    expect(failureText('网断了', 2, RETRY_WAITS_MS[2])).toBe('15 分钟后自己再试（第 3 次，共 3 次）。刚才的报错：网断了')
    // 分支底下那一行不重复“中途出错停下了…”这种报错（client.js 的 ThreadDock）：会自己再试的要看得到，所以不能这么开头
    expect(failureText('网断了', 0, RETRY_WAITS_MS[0])).not.toMatch(/^中途出错停下了/)
    expect(failureText('余额不足', 0)).toBe('中途出错停下了：余额不足')
    expect(failureText('网断了', 3)).toBe('中途出错停下了：网断了（自己又试了 3 次，还是不行）')
    expect(settledFailure(failureText('报错里也有：冒号（和括号）', 1, RETRY_WAITS_MS[1]))).toBe('中途出错停下了：报错里也有：冒号（和括号）')
    expect(settledFailure('启动失败：x')).toBe('启动失败：x')
  })
  it('认得出“正等着自己再试”和“到点了”', () => {
    const waiting = record('1', { status: 'failed', pickUp: { retries: 1, retryAt: 100 } })
    expect([willRetry(waiting), isDue(waiting, 99), isDue(waiting, 100)]).toEqual([true, false, true])
    // 已经被叫起来干活了（状态不再是出错）的，留着的时间不算数
    expect(willRetry({ ...waiting, status: 'working' })).toBe(false)
    expect(isDue(record('2', { status: 'failed', failure: '中途出错停下了：余额不足' }), 1e15)).toBe(false)
    expect(isDue(record('3', { pickUp: { cutOff: true } }), 0)).toBe(true)
  })
})

describe('上次退出时是不是正做到一半', () => {
  it('看每一轮记下的“正做着”；没记过的旧分支照老办法猜；用户让停的、在等用户的、已完成的、排队的、平常的出错都不算', () => {
    const cut = (patch: Record<string, unknown>) => cutOffByExit(record('1', patch))
    expect(cut({ pickUp: { midTurn: true } })).toBe(true)
    expect(cut({ pickUp: { midTurn: false } })).toBe(false) // 一轮收了场才退出的：是它自己停的
    expect(cut({})).toBe(true) // 旧版留下的：有任务、没交付、没标停下
    expect(cut({ stopped: 'early', lastWords: '我觉得差不多了' })).toBe(false)
    // 没有任务书、你直接派活的，交过一版又返工的：正做着就算
    expect(cut({ goal: '', pickUp: { midTurn: true } })).toBe(true)
    expect(cut({ goal: '' })).toBe(false)
    expect(cut({ status: 'packaged', package: { name: 'x' }, pickUp: { midTurn: true } })).toBe(true)
    expect(cut({ status: 'packaged', package: { name: 'x' } })).toBe(false)
    expect(cut({ status: 'packaging' })).toBe(true)
    expect([cut({ status: 'starting', worktreePath: 'w' }), cut({ status: 'starting' })]).toEqual([true, false])
    expect(cut({ status: 'failed', failure: failureText('x', 0, MIN), pickUp: { retries: 1, retryAt: 5 } })).toBe(true) // 正等着自己再试
    for (const no of [{ stopped: 'user' }, { status: 'waiting-user' }, { status: 'resolved' }, { status: 'queued' }, { status: 'failed', failure: '中途出错停下了：余额不足' }, { sessionId: undefined }]) expect(cut({ ...no, pickUp: { midTurn: true } }), JSON.stringify(no)).toBe(false)
  })
  it('有没有进展：写成了文件、交付了、问了用户才算；只读只跑命令、被拦下的、上一轮做的都不算', () => {
    expect(progressed(turn({ kind: 'completed' }, ...did('read'), ...did('pwsh')))).toBe(false)
    for (const name of ['write', 'edit', 'thread_done', 'thread_report', 'thread_ask_user']) expect(progressed(turn({ kind: 'completed' }, ...did('read'), ...did(name))), name).toBe(true)
    expect(progressed(turn({ kind: 'completed' }, ...did('write', false)))).toBe(false)
    expect(progressed([{ type: 'turn/start' }, { type: 'tool/call', data: { callId: 'a', name: 'write' } }])).toBe(false) // 还没出结果
    expect(progressed([...turn({ kind: 'completed' }, ...did('write')), ...turn({ kind: 'completed' }, ...did('read'))])).toBe(false)
    expect(progressed([])).toBe(false)
  })
})

describe('让分支接着做（carryOn）', () => {
  it('话经中控的 Agent 发过去，带【中控安排】；暂停、归档、已完成、没启动过的不发也不报错；发不出去才报错', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); await w.put('2', { status: 'resolved' }); await w.put('3', { sessionId: undefined, status: 'queued' })
    expect(await s.carryOn(w.t('1'), '接着做')).toBe(true)
    expect(w.sent).toEqual([{ from: 'coord', to: 's-1', text: TASK_PREFIX + '接着做' }])
    expect(w.prompted).toEqual([]) // 从不走“用户发的消息”那条路
    expect([await s.carryOn(w.t('2'), 'x'), await s.carryOn(w.t('3'), 'x')]).toEqual([false, false])
    // 手里的登记是旧的也不要紧：以现在的为准
    const before = w.t('1'); await s.updateThread('1', { status: 'resolved' })
    expect(await s.carryOn(before, 'x')).toBe(false)
    await s.updateThread('1', { status: 'working' })
    for (const off of ['paused', 'archived']) { await w.h.projects.update('p', (p: any) => ({ ...p, [off]: true })); expect(await s.carryOn(w.t('1'), 'x'), off).toBe(false); await w.h.projects.update('p', (p: any) => ({ ...p, [off]: undefined })) }
    expect(w.sent).toHaveLength(1)
    w.x.failing = 1
    await expect(s.carryOn(w.t('1'), 'x')).rejects.toThrow('DSH 还没准备好')
    // 要有自己副本的设置下，副本还没建起来的也算没启动过
    const strict = w.start({ ...config, isolation: true })
    expect(await strict.carryOn(w.t('1'), 'x')).toBe(false)
    await w.h.threads.put('1', { ...w.t('1'), worktreePath: root })
    expect(await strict.carryOn(w.t('1'), 'x')).toBe(true)
  })
  it('中控不在内存里就先请回来；这句话在分支的记录里是“别的 Agent 说的”，不能当用户的原话用', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.exit()
    expect(await s.carryOn(w.t('1'), PICK_UP_TEXT)).toBe(true)
    expect(w.brought).toEqual(['coord'])
    expect(w.told).toEqual([]) // 请回来只是借它发话，没有往它那里送任何东西
    // 分支那边看到的这一条：DSH 给它的来源是 agent-message，没有 rpcId
    const landed = { type: 'user/message', data: { id: 'm1', content: [{ type: 'text', text: w.sent[0].text }], source: { kind: 'agent-message', senderSessionId: 'coord' } } }
    const branch = { session: { snapshotEvents: () => [landed] } } as never
    expect(userOrder(branch, '接着做完并验证').ok).toBe(false)
    expect(verifyUserQuote(branch, '接着做完并验证', { purpose: 'any' }).ok).toBe(false)
    expect(s.humanWords([landed])).toEqual([])
  })
})

describe('出错后到点自己再试', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }) })
  it('照样标成出错，写明几分钟后自己再试，先不叫中控；隔 1、5、15 分钟各试一次，都不行才告诉中控，只说一次', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT'))
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '1 分钟后自己再试（第 1 次，共 3 次）。刚才的报错：对方服务器忙', pickUp: { retries: 1, retryAt: T0 + 1 * MIN } })
    expect(w.reports()).toEqual([]); expect(failedNotices(s)).toEqual([])
    w.gone('1')
    at(1 * MIN - 1); await s.pickUpDue(); expect(w.sentTo('1')).toEqual([])
    at(1 * MIN); await s.pickUpDue(); await s.pickUpDue() // 连着看两次也只叫一次
    expect(w.sentTo('1')).toEqual([TASK_PREFIX + PICK_UP_TEXT])
    expect(await w.wake(s, '1')).toBe('enter')
    expect(w.t('1')).toMatchObject({ status: 'working', pickUp: { midTurn: true, retries: 1 } })
    expect([w.t('1').failure, w.t('1').pickUp.retryAt]).toEqual([undefined, undefined])
    await w.ends(s, '1', broke('SERVER'))
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '5 分钟后自己再试（第 2 次，共 3 次）。刚才的报错：对方服务器忙', pickUp: { retries: 2, retryAt: T0 + 6 * MIN } })
    at(6 * MIN - 1); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(1)
    at(6 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(2)
    await w.wake(s, '1'); await w.ends(s, '1', broke('TIMEOUT'))
    expect(w.t('1').failure).toContain('15 分钟后自己再试（第 3 次，共 3 次）')
    at(21 * MIN - 1); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(2)
    at(21 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(3)
    expect(w.reports()).toEqual([]); expect(failedNotices(s)).toEqual([])
    await w.wake(s, '1'); await w.ends(s, '1', broke('TRANSPORT', '网断了'))
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：网断了（自己又试了 3 次，还是不行）' })
    expect([w.t('1').pickUp.retries, w.t('1').pickUp.retryAt]).toEqual([undefined, undefined])
    expect(w.reports()).toHaveLength(1); expect(w.reports()[0]).toContain(REPORT_PREFIX); expect(w.reports()[0]).toContain('出错了：中途出错停下了：网断了')
    expect(failedNotices(s)).toHaveLength(1)
    at(5 * 60 * MIN); await s.pickUpDue(); await settle()
    expect(w.sentTo('1')).toHaveLength(3); expect(w.reports()).toHaveLength(1)
  })
  it('再试也不会好的错（余额、登录、请求不对、对话太长）、认不出的错：照原来的办，马上告诉中控', async () => {
    for (const code of ['QUOTA', 'AUTH', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'UNKNOWN', undefined]) {
      const w = await world(), s = w.start()
      await w.put('1'); w.live('1')
      await w.ends(s, '1', broke(code, '余额不足'))
      expect(w.t('1'), String(code)).toMatchObject({ status: 'failed', failure: '中途出错停下了：余额不足' })
      expect(w.t('1').pickUp?.retryAt).toBeUndefined()
      expect(w.reports()).toHaveLength(1)
      at(60 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toEqual([]); at(0)
    }
  })
  it('试成了，次数就从头算；试到一半换成了再试也不会好的错，马上照原来的办', async () => {
    const w = await world(), s = w.start()
    await w.put('1', { goal: '' }); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT')); at(1 * MIN); await s.pickUpDue(); await w.wake(s, '1')
    await w.ends(s, '1', { kind: 'completed' }, ...did('read'))
    expect(w.t('1')).toMatchObject({ status: 'working', pickUp: { midTurn: false } }); expect(w.t('1').pickUp.retries).toBeUndefined()
    w.live('1'); await w.step(s, '1'); await w.ends(s, '1', broke('SERVER'))
    expect(w.t('1').failure).toContain('1 分钟后自己再试（第 1 次，共 3 次）')
    at(2 * MIN); await s.pickUpDue(); await w.wake(s, '1')
    await w.ends(s, '1', broke('QUOTA', '余额不足'))
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：余额不足（自己又试了 1 次，还是不行）' })
    expect(w.reports()).toHaveLength(1)
  })
  it('用户在分支里说了话：等着的那次不再发，次数从头算', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT')); at(1 * MIN); await s.pickUpDue(); await w.wake(s, '1')
    await w.ends(s, '1', broke('RATE_LIMIT'))
    expect(w.t('1').pickUp).toMatchObject({ retries: 2, retryAt: T0 + 6 * MIN })
    at(2 * MIN); await w.wake(s, '1', 'user')
    expect(w.t('1')).toMatchObject({ status: 'working' })
    expect([w.t('1').pickUp.retryAt, w.t('1').pickUp.retries]).toEqual([undefined, undefined])
    at(30 * MIN); await s.pickUpDue()
    expect(w.sentTo('1')).toHaveLength(1) // 只有第一次自己试的那一句
    await w.ends(s, '1', broke('RATE_LIMIT'))
    expect(w.t('1').failure).toContain('第 1 次，共 3 次')
    expect(w.reports()).toEqual([])
  })
  it('中控按用户的话传话过去，也算用户接手了', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT'))
    await s.beforeStep(w.agents['s-1'], signal, [relay('branch-1 接着做', '接着做')])
    expect(w.t('1').status).toBe('working'); expect(w.t('1').pickUp.retries).toBeUndefined()
    at(30 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toEqual([])
  })
  it('只有照用户的话转来的才算：插件自己发的“主线变了”、让它接着做的那句，次数照旧记着', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT')); at(1 * MIN); await s.pickUpDue(); await w.wake(s, '1')
    for (const text of [RELAY_PREFIX + '主线变了：分支 branch-2 的改动已经写回主线。', TASK_PREFIX + PICK_UP_TEXT]) {
      await s.beforeStep(w.agents['s-1'], signal, [fromCoordinator(text)])
      expect(w.t('1').pickUp.retries, text).toBe(1)
    }
  })
  it('叫了它却一直没动静、话怎么也送不出去：不再等，改成平常的出错，告诉中控一次', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1'); await w.put('2'); w.live('2')
    await w.ends(s, '1', broke('RATE_LIMIT')); w.gone('1')
    at(1 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(1)
    w.gone('1') // 话是发出去了，它却没有动起来
    at(1 * MIN + WAKE_GRACE_MS - 1); await s.pickUpDue(); await settle()
    expect(w.t('1').failure).toContain('自己再试'); expect(w.reports()).toEqual([])
    at(1 * MIN + WAKE_GRACE_MS); await s.pickUpDue(); await settle()
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：对方服务器忙' }); expect(w.t('1').pickUp.retryAt).toBeUndefined()
    expect(w.sentTo('1')).toHaveLength(1); expect(w.reports()).toHaveLength(1)
    // 话送不出去：隔一会儿再送，送够三次才作罢
    at(10 * MIN); await w.ends(s, '2', broke('SERVER')); w.gone('2'); w.x.failing = 99
    at(11 * MIN); await s.pickUpDue(); await s.pickUpDue()
    at(11 * MIN + SEND_AGAIN_MS); await s.pickUpDue()
    expect(w.t('2').failure).toContain('自己再试'); expect(w.x.failing).toBe(97)
    at(11 * MIN + 2 * SEND_AGAIN_MS); await s.pickUpDue(); await settle()
    expect(w.x.failing).toBe(96)
    expect(w.t('2')).toMatchObject({ status: 'failed', failure: '中途出错停下了：对方服务器忙' })
    expect(w.sentTo('2')).toEqual([]); expect(w.reports()).toHaveLength(2)
    expect(failedNotices(s)).toHaveLength(2)
  })
  it('名额满了先等着，有分支停下才叫；暂停的项目不叫，点“继续”以后再叫', async () => {
    const w = await world(), s = w.start()
    await w.h.projects.update('p', (p: any) => ({ ...p, maxRunning: 1 }))
    await w.put('1'); w.live('1'); await w.put('2'); w.live('2')
    await w.ends(s, '1', broke('RATE_LIMIT')); w.gone('1')
    at(1 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toEqual([]) // 2 还在干
    w.gone('2'); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(1)
    await w.wake(s, '1'); await w.ends(s, '1', broke('RATE_LIMIT')); w.gone('1')
    await s.setPaused('p', true)
    at(30 * MIN); await s.pickUpDue(); expect(w.sentTo('1')).toHaveLength(1)
    expect(w.t('1').failure).toContain('自己再试')
    await s.setPaused('p', false); await s.pickUpDue()
    expect(w.sentTo('1')).toHaveLength(2)
  })
  it('要有自己副本的设置下，副本没建起来就出错的，叫不动：照原来的办', async () => {
    const w = await world(), s = w.start({ ...config, isolation: true })
    await w.put('1', { status: 'starting' }); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT'))
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：对方服务器忙' })
    expect(w.reports()).toHaveLength(1)
  })
})

describe('DSH 重启后把做到一半的接上', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }) })
  it('上次退出时正做着的、正等着自己再试的，一个一个叫起来；守名额；暂停的项目、用户让停的、在等用户的、已完成的、自己停的都不叫', async () => {
    const w = await world()
    await w.h.projects.update('p', (p: any) => ({ ...p, maxRunning: 2 }))
    await w.h.projects.put('q', { id: 'q', name: '暂停的项目', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord-q', maxRunning: 3, paused: true })
    const mid = { pickUp: { midTurn: true } }
    await w.put('1', mid); await w.put('2', { goal: '', ...mid }); await w.put('3', { status: 'packaged', package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] }, ...mid })
    await w.put('4', { status: 'failed', failure: failureText('对方服务器忙', 1, 5 * MIN), pickUp: { retries: 2, retryAt: T0 + 5 * MIN } })
    await w.put('5', { stopped: 'user', ...mid }); await w.put('6', { status: 'waiting-user', pendingQuestion: { question: '红还是蓝', options: [] }, ...mid }); await w.put('7', { status: 'resolved', ...mid })
    await w.put('8', { stopped: 'early', lastWords: '我觉得差不多了', pickUp: { midTurn: false } }); await w.put('9', { projectId: 'q', ...mid })
    w.exit()
    const s = w.start()
    await s.reconcile(); await settle()
    expect(w.sent).toEqual([]); expect(w.told).toEqual([]) // 收拾本身不出声
    expect(w.t('1')).toMatchObject({ stopped: 'early', lastWords: CUT_OFF_SOON, pickUp: { cutOff: true, midTurn: false } }) // 照旧标成停下了，只是说明它会自己接
    expect(CUT_OFF_SOON).not.toContain('点“接着做”'); expect(w.t('9').lastWords).toBe(CUT_OFF) // 暂停着的项目不会自己动，照原来的说
    expect(['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(id => w.t(id).pickUp?.cutOff === true)).toEqual([true, true, true, true, false, false, false, false, true])
    await s.pickUpDue(); expect(w.sent.map(m => m.to)).toEqual(['s-1']) // 一次只叫一个
    expect(w.sent[0]).toEqual({ from: 'coord', to: 's-1', text: TASK_PREFIX + PICK_UP_TEXT })
    expect(w.brought).toEqual(['coord'])
    await s.pickUpDue(); expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2'])
    await s.pickUpDue(); await s.pickUpDue(); expect(w.sent).toHaveLength(2) // 名额（2）满了
    await w.wake(s, '1'); await w.wake(s, '2')
    expect(w.t('1')).toMatchObject({ status: 'working', pickUp: { midTurn: true, resumes: 1 } }); expect([w.t('1').stopped, w.t('1').pickUp.cutOff]).toEqual([undefined, undefined])
    await s.pickUpDue(); expect(w.sent).toHaveLength(2)
    w.gone('1'); await s.pickUpDue(); expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2', 's-3'])
    w.gone('2'); await s.pickUpDue(); expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2', 's-3', 's-4']) // 等着自己再试的不用再等那 5 分钟
    await w.wake(s, '4'); expect(w.t('4')).toMatchObject({ status: 'working', pickUp: { retries: 2, resumes: 1 } })
    w.gone('3'); w.gone('4')
    for (let i = 0; i < 5; i++) await s.pickUpDue()
    expect(w.sent).toHaveLength(4)
    await s.setPaused('q', false); await s.pickUpDue()
    expect(w.sent.at(-1)).toMatchObject({ from: 'coord-q', to: 's-9' })
    at(60 * MIN); for (let i = 0; i < 5; i++) await s.pickUpDue()
    expect(w.sent).toHaveLength(5)
    expect(w.reports()).toEqual([]); expect(w.prompted).toEqual([])
  })
  it('升级后第一次重启：旧版留下的、没记过“正做着”的，照老办法认', async () => {
    const w = await world()
    await w.put('1'); await w.put('2', { stopped: 'early', lastWords: CUT_OFF }); await w.put('3', { goal: '' })
    w.exit()
    const s = w.start(); await s.reconcile(); for (let i = 0; i < 4; i++) await s.pickUpDue()
    expect(w.sent.map(m => m.to)).toEqual(['s-1']) // 以前就停着没人管的，不会突然自己动起来
  })
  it('一轮收了场才退出的不算被打断：用户刚按了停就退出，重启后不会自己动', async () => {
    const w = await world(), s = w.start()
    await w.put('1'); w.live('1'); await w.wake(s, '1', 'user')
    expect(w.t('1').pickUp).toMatchObject({ midTurn: true })
    // 一轮结束的那一刻就记下收场了；后面那几秒的判断（是不是用户让停的，afterTurn）还没来得及做，DSH 就退出了
    w.agents['s-1'].status = 'idle'; w.logs['s-1'] = turn({ kind: 'aborted', reason: { kind: 'user' } })
    expect(await s.turnOver(w.agents['s-1'])).toBe(false)
    expect(w.t('1').pickUp).toMatchObject({ midTurn: false }); expect(w.t('1').stopped).toBeUndefined()
    w.exit()
    const again = w.start(); await again.reconcile(); for (let i = 0; i < 3; i++) await again.pickUpDue()
    expect(w.sent).toEqual([])
  })
  it('DSH 退出时把还在跑的分支一起停掉：不算用户让停的，重启后接上；中控按用户的话停的还是算', async () => {
    const w = await world(), s = w.start()
    for (const cause of ['parent', 'disposed']) {
      const id = cause === 'parent' ? '1' : '2'
      await w.put(id); w.live(id); await w.wake(s, id, 'user')
      await w.ends(s, id, { kind: 'aborted', reason: { kind: cause } })
      expect(w.t(id).stopped, cause).toBeUndefined(); expect(w.t(id).pickUp).toMatchObject({ midTurn: true })
    }
    await w.put('3'); w.live('3'); await w.wake(s, '3', 'user')
    expect(s.stopThread(w.t('3'), w.agents.coord)).toBe(true)
    await w.ends(s, '3', { kind: 'aborted', reason: { kind: 'parent' } })
    expect(w.t('3')).toMatchObject({ stopped: 'user', pickUp: { midTurn: false } })
    await w.put('4'); w.live('4'); await w.wake(s, '4', 'user')
    await w.ends(s, '4', { kind: 'aborted', reason: { kind: 'user' } })
    expect(w.t('4')).toMatchObject({ stopped: 'user', pickUp: { midTurn: false } })
    w.exit()
    const again = w.start(); await again.reconcile(); for (let i = 0; i < 6; i++) await again.pickUpDue()
    expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2'])
    expect(w.reports()).toEqual([])
  })
  it(`连着接了 ${RESUME_LIMIT} 次都没有进展：不再自己接，留着“停下了”和“接着做”；有进展、或用户说了话，就从头算`, async () => {
    const w = await world()
    await w.put('1', { pickUp: { midTurn: true } })
    /** 重启一次：收拾、看几次有没有该叫的 */
    const restart = async () => { w.exit(); const s = w.start(); await s.reconcile(); await s.pickUpDue(); await s.pickUpDue(); return s }
    for (let n = 1; n <= RESUME_LIMIT; n++) {
      const s = await restart()
      expect(w.sentTo('1'), '第 ' + n + ' 次重启').toHaveLength(n)
      await w.wake(s, '1'); w.logs['s-1'] = [{ type: 'turn/start' }, ...did('read')]; await w.step(s, '1') // 只读了读，DSH 又退出了
      expect(w.t('1').pickUp).toMatchObject({ midTurn: true, resumes: n })
    }
    let s = await restart()
    expect(w.sentTo('1')).toHaveLength(RESUME_LIMIT)
    expect(w.t('1')).toMatchObject({ status: 'working', stopped: 'early', lastWords: CUT_OFF, pickUp: { resumes: RESUME_LIMIT } }); expect(w.t('1').pickUp.cutOff).toBeUndefined()
    expect(w.reports()).toEqual([])
    // 用户说了话：从头算
    await w.wake(s, '1', 'user'); expect(w.t('1').pickUp.resumes).toBeUndefined()
    s = await restart(); expect(w.sentTo('1')).toHaveLength(RESUME_LIMIT + 1)
    // 每次都写成了文件：重启多少次都接着做
    for (let n = 2; n <= RESUME_LIMIT + 3; n++) {
      await w.wake(s, '1'); w.logs['s-1'] = [{ type: 'turn/start' }, ...did('edit')]; await w.step(s, '1')
      expect(w.t('1').pickUp.resumes).toBeUndefined()
      s = await restart(); expect(w.sentTo('1')).toHaveLength(RESUME_LIMIT + n)
    }
    // 做完一轮、交付了：也算进展
    await w.wake(s, '1'); await s.updateThread('1', { status: 'packaged', package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] } })
    await w.ends(s, '1', { kind: 'completed' }, ...did('thread_done'))
    expect(w.t('1').pickUp).toMatchObject({ midTurn: false }); expect(w.t('1').pickUp.resumes).toBeUndefined()
    const sent = w.sent.length; await restart(); expect(w.sent).toHaveLength(sent) // 做完了的不会再被叫
  })
  it('正等着自己再试的，重启后连着接了几次都没进展：改成平常的出错，告诉中控一次', async () => {
    const w = await world()
    await w.put('1', { status: 'failed', failure: failureText('对方服务器忙', 0, MIN), pickUp: { retries: 1, retryAt: T0 + MIN, resumes: RESUME_LIMIT } })
    w.exit(); w.open()
    const s = w.start(); await s.reconcile(); await s.pickUpDue(); await settle()
    expect(w.sentTo('1')).toEqual([])
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：对方服务器忙' })
    expect(w.told).toHaveLength(1); expect(failedNotices(s)).toHaveLength(1)
  })
  it('刚启动时话送不出去：过一会儿再送，不算接过一次；怎么也送不出去就留着“接着做”', async () => {
    const w = await world()
    await w.put('1', { pickUp: { midTurn: true } }); await w.put('2', { pickUp: { midTurn: true } })
    w.exit(); w.x.failing = 1
    const s = w.start(); await s.reconcile(); await s.pickUpDue()
    expect(w.sent).toEqual([]); expect(w.t('1').pickUp).toMatchObject({ cutOff: true }); expect(w.t('1').pickUp.resumes).toBeUndefined()
    await s.pickUpDue(); expect(w.sent.map(m => m.to)).toEqual(['s-2']) // 1 先等一会儿，不挡着别的
    at(SEND_AGAIN_MS); await s.pickUpDue()
    expect(w.sent.map(m => m.to)).toEqual(['s-2', 's-1']); expect(w.t('1').pickUp).toMatchObject({ resumes: 1 })
    await w.put('3', { pickUp: { cutOff: true } }); w.x.failing = 99
    for (let i = 0; i < 6; i++) { at((2 + i) * SEND_AGAIN_MS); await s.pickUpDue() }
    expect(w.x.failing).toBe(96)
    expect(w.t('3').pickUp.cutOff).toBeUndefined(); expect(w.t('3').pickUp.resumes).toBeUndefined()
    expect(w.reports()).toEqual([])
  })
})

describe('用户让中控停一个没在干活、可是等着插件叫它的分支', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }) })
  /** 中控的 thread_stop：用户在中控说了“某某 先停一下”，中控照着去停 */
  const stopper = (w: Awaited<ReturnType<typeof world>>, s: ThreadsService) => {
    const tools = new Map<string, any>()
    registerCoordinatorTools({ ...w.ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, s)
    return async (name: string) => { w.logs.coord = [typed(name + ' 先停一下')]; return String(await tools.get('thread_stop').execute({ name, quote: name + ' 先停一下' }, { agent: w.agents.coord, signal })) }
  }
  it('出错后等着自己再试的：那一次取消，改成平常的出错；不提醒、不叫中控，到点和重启后都不再动', async () => {
    const w = await world(), s = w.start(), stop = stopper(w, s)
    await w.put('1'); w.live('1')
    await w.ends(s, '1', broke('RATE_LIMIT')); w.gone('1')
    expect(w.t('1').failure).toContain('1 分钟后自己再试')
    expect(await stop('branch-1')).toBe('「任务 1」现在没在干活；它本来到点会自己接着做，已经取消，不会自己动了。')
    expect(w.t('1')).toMatchObject({ status: 'failed', failure: '中途出错停下了：对方服务器忙' })
    expect([w.t('1').pickUp.retryAt, w.t('1').pickUp.retries, w.t('1').unread]).toEqual([undefined, undefined, undefined])
    at(60 * MIN); for (let i = 0; i < 3; i++) await s.pickUpDue()
    await settle()
    expect(w.sentTo('1')).toEqual([]); expect(w.reports()).toEqual([]); expect(failedNotices(s)).toEqual([])
    expect(await stop('branch-1')).toBe('「任务 1」现在没在干活。') // 没有什么可取消的了
    w.exit()
    const again = w.start(); await again.reconcile(); for (let i = 0; i < 3; i++) await again.pickUpDue()
    expect(w.sent).toEqual([])
  })
  it('重启后等着接的：取消，记成用户让停的；手上有一版的状态不动；平常停着的只说没在干活；正在干活的照旧真的停它', async () => {
    const w = await world(), pkg = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] }
    await w.put('1', { pickUp: { midTurn: true } }); await w.put('2', { status: 'packaged', package: pkg, pickUp: { midTurn: true } }); await w.put('3', { goal: '', pickUp: { midTurn: true } })
    await w.put('4', { stopped: 'early', lastWords: '我觉得差不多了', pickUp: { midTurn: false } })
    w.exit(); w.open()
    const s = w.start(), stop = stopper(w, s)
    await s.reconcile()
    expect(w.t('1')).toMatchObject({ stopped: 'early', lastWords: CUT_OFF_SOON, pickUp: { cutOff: true } })
    for (const id of ['1', '2', '3']) expect(await stop('branch-' + id), id).toContain('已经取消')
    expect(w.t('1')).toMatchObject({ status: 'working', stopped: 'user', lastWords: CUT_OFF })
    expect(w.t('2').status).toBe('packaged'); expect(w.t('2').stopped).toBeUndefined() // “写回到项目”还在
    expect(w.t('3')).toMatchObject({ status: 'working', stopped: 'user' })
    expect(['1', '2', '3'].map(id => w.t(id).pickUp.cutOff)).toEqual([undefined, undefined, undefined])
    const before = JSON.stringify(w.t('4'))
    expect(await stop('branch-4')).toBe('「任务 4」现在没在干活。'); expect(JSON.stringify(w.t('4'))).toBe(before)
    for (let i = 0; i < 6; i++) await s.pickUpDue()
    await settle()
    expect(w.sent).toEqual([]); expect(w.told).toEqual([]); expect([...s.threads.entries()].filter(([, t]) => t.unread)).toEqual([])
    await w.put('5'); w.live('5')
    expect(await stop('branch-5')).toBe('已让「任务 5」停下。')
  })
})

describe('用户在 DSH 里把讨论串归档了', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }) })
  it('连同正在跑的分支一起归档：DSH 记的也是“上级停的”，照用户让停的办，不当成退出时打断的；恢复讨论串以后不会自己动', async () => {
    const w = await world(), s = w.start(), stopped = [['1', 'parent'], ['2', 'disposed']] as const
    for (const [id] of stopped) { await w.put(id); w.live(id); await w.wake(s, id, 'user') }
    w.x.archived.push('coord') // DSH 先把归档存好，才来停分支
    for (const [id, cause] of stopped) {
      await w.ends(s, id, { kind: 'aborted', reason: { kind: cause } })
      expect(w.t(id), cause).toMatchObject({ stopped: 'user', pickUp: { midTurn: false } })
    }
    w.exit()
    const again = w.start(); await again.reconcile()
    expect(stopped.map(([id]) => w.t(id).pickUp.cutOff)).toEqual([undefined, undefined])
    w.x.archived.length = 0 // 用户把讨论串恢复了
    for (let i = 0; i < 4; i++) await again.pickUpDue()
    expect(w.sent).toEqual([]); expect(w.reports()).toEqual([])
  })
  it('归档那一下没来得及记、DSH 就退出了：重启后不算“等着自己接”，写的是点“接着做”；恢复讨论串以后也不自己动', async () => {
    const w = await world()
    await w.put('1', { pickUp: { midTurn: true } }); w.x.archived.push('coord')
    w.exit()
    const s = w.start(); await s.reconcile()
    expect(w.t('1')).toMatchObject({ stopped: 'early', lastWords: CUT_OFF, pickUp: { midTurn: false } }); expect(w.t('1').pickUp.cutOff).toBeUndefined()
    w.x.archived.length = 0
    for (let i = 0; i < 4; i++) await s.pickUpDue()
    expect(w.sent).toEqual([])
  })
  it('读不到哪些讨论串归档了（DSH 的登记还没准备好）：都当没归档的办，和以前一样，日志只记一行', async () => {
    const warn = vi.spyOn(log, 'warn')
    try {
      const w = await world(), s = w.start()
      w.x.registryDown = true
      await w.put('1'); w.live('1'); await w.wake(s, '1', 'user')
      await w.ends(s, '1', { kind: 'aborted', reason: { kind: 'parent' } })
      expect(w.t('1').stopped).toBeUndefined(); expect(w.t('1').pickUp).toMatchObject({ midTurn: true }) // 照退出时打断的算
      w.exit(); warn.mockClear()
      const again = w.start(); await again.reconcile()
      expect(w.t('1')).toMatchObject({ lastWords: CUT_OFF_SOON, pickUp: { cutOff: true } })
      for (let i = 0; i < 3; i++) await again.pickUpDue()
      expect(w.sentTo('1')).toEqual([TASK_PREFIX + PICK_UP_TEXT])
      const mine = warn.mock.calls.filter(c => c[0] === '自己接着做')
      expect(mine).toHaveLength(1); expect(String(mine[0][1])).toContain('归档')
    } finally { warn.mockRestore() }
  })
})

describe('接到 DSH 上（index.ts）', () => {
  /** 照 DSH 那样把插件整个装起来，时间由测试来拨 */
  async function boot(seed: (w: Awaited<ReturnType<typeof world>>) => Promise<void>) {
    vi.useFakeTimers({ now: T0, toFake: [...TIMERS] })
    const w = await world(), meta = new MemoryTable<any>(), disposers: Array<() => unknown> = [], routes = new Map<string, (r: Request) => Promise<Response>>(), on: Record<string, (...args: any[]) => any> = {}
    let service!: ThreadsService
    const ctx: any = {
      ...w.ctx,
      provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
      on: (event: string, fn: (...args: any[]) => any) => { on[event] = fn; return () => undefined },
      effect: (fn: () => () => unknown) => { disposers.push(fn()) },
      storageDomain: { open: async (spec: { name: string }) => ({ table: (n: string) => spec.name === 'tercet_dsh_meta' ? meta : n === 'projects' ? w.h.projects : w.h.threads, close: async () => undefined }) },
    }
    ctx.inject = (_deps: string[], fn: (sub: any) => void) => fn({ effect: ctx.effect, connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } } })
    await seed(w)
    await apply(ctx, {})
    await flush()
    const post = async (path: string, body: object) => (await routes.get('/api/tercet-dsh/' + path)!(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>
    return { w, service, on, post, tick: async (ms: number = PICK_UP_EVERY_MS) => { await vi.advanceTimersByTimeAsync(ms); await flush() }, dispose: async () => { for (const d of disposers.splice(0)) await d() } }
  }
  it('启动后自己接上：错开着叫、守名额；把中控请回来不会让它开口；退出以后不再叫', async () => {
    const b = await boot(async (w) => {
      await w.h.projects.update('p', (p: any) => ({ ...p, maxRunning: 2 }))
      for (const id of ['1', '2', '3']) await w.put(id, { pickUp: { midTurn: true } })
      w.exit()
    })
    const { w, service: s } = b
    try {
      expect(w.sent).toEqual([]) // 收拾完了，还没到点
      await b.tick(PICK_UP_AFTER_MS); expect(w.sent).toEqual([]) // DSH 刚启动的头一会儿不叫
      await b.tick(); expect(w.sent.map(m => m.to)).toEqual(['s-1'])
      await b.tick(); expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2'])
      await b.tick(); await b.tick(); expect(w.sent).toHaveLength(2)
      expect(w.brought).toEqual(['coord'])
      // 分支动起来；DSH 在它这一轮结束后会给中控发一条自己的通知：中控被拦下，一个字都不说
      await w.wake(s, '1')
      const decided = await b.on['agent/pre-step']({ agent: w.agents.coord, signal, turn: 1, step: 1, messages: [{ source: { kind: 'subagent-settled', senderSessionId: 's-1' } }] }, async () => ({ kind: 'enter', messages: [] }))
      expect(decided).toEqual({ kind: 'reject' })
      expect(w.h.projects.get('p').turnNotes.silent).toEqual([1])
      // 1 交付了、一轮结束，DSH 收走它：名额空出来，轮到 3
      await s.updateThread('1', { status: 'packaged', package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] } })
      w.agents['s-1'].status = 'idle'; w.logs['s-1'] = turn({ kind: 'completed' }, ...did('thread_done'))
      b.on['agent/status']({ agent: w.agents['s-1'], status: 'idle' }); await b.tick(2600); w.gone('1')
      await b.tick(); expect(w.sent.map(m => m.to)).toEqual(['s-1', 's-2', 's-3'])
      expect(w.reports()).toEqual([]); expect(w.prompted).toEqual([])
      // DSH 退出时把还在跑的 2 一起停掉：不算用户让停的，“正做着”的记号留着，下次启动接上
      await w.wake(s, '2')
      w.agents['s-2'].status = 'idle'; w.logs['s-2'] = turn({ kind: 'aborted', reason: { kind: 'parent' } })
      b.on['agent/status']({ agent: w.agents['s-2'], status: 'idle' }); await b.tick(2600)
      expect(w.t('2').stopped).toBeUndefined(); expect(w.t('2').pickUp).toMatchObject({ midTurn: true })
      // 退出（插件被卸下）以后，定时的那一下不再来
      await w.put('4', { pickUp: { cutOff: true } }); w.gone('2'); w.gone('3')
      await b.dispose(); await b.tick(60_000)
      expect(w.sent).toHaveLength(3)
    } finally { await b.dispose() }
  })
  it('定时的那一下出了错不会抛出去，下一次照常', async () => {
    const b = await boot(async (w) => { await w.put('1', { pickUp: { midTurn: true } }); w.exit() })
    const { w } = b, entries = w.h.threads.entries.bind(w.h.threads), escaped: unknown[] = [], onEscape = (e: unknown) => { escaped.push(e) }
    process.on('unhandledRejection', onEscape); process.on('uncaughtException', onEscape)
    try {
      await b.tick(PICK_UP_AFTER_MS)
      w.h.threads.entries = () => { throw new Error('存储坏了') }
      await b.tick(); await b.tick()
      w.h.threads.entries = entries
      await b.tick(); vi.useRealTimers(); await settle()
      expect(w.sent.map(m => m.to)).toEqual(['s-1']); expect(escaped).toEqual([])
    } finally { process.off('unhandledRejection', onEscape); process.off('uncaughtException', onEscape); await b.dispose() }
  })
  it('出错后到点自己再试；用户点了“接着做”，等着的那次不再发，次数从头算', async () => {
    const b = await boot(async (w) => { await w.put('1'); w.live('1'); await w.put('2'); w.live('2') })
    const { w, service: s } = b
    try {
      for (const id of ['1', '2']) { w.agents['s-' + id].status = 'idle'; w.logs['s-' + id] = turn(broke('RATE_LIMIT')); b.on['agent/status']({ agent: w.agents['s-' + id], status: 'idle' }) }
      await b.tick(2600); w.gone('1'); w.gone('2')
      expect(w.t('1')).toMatchObject({ status: 'failed', pickUp: { retries: 1 } }); expect(w.t('1').failure).toContain('1 分钟后自己再试（第 1 次，共 3 次）')
      // 用户等不及，点了 1 的“接着做”
      await b.tick(10_000)
      expect(await b.post('nudge', { threadId: '1' })).toEqual({ ok: true })
      expect(w.sentTo('1')).toEqual([TASK_PREFIX + '用户点了“接着做”。先看清单和任务书还差什么，做完并验证，再交付；真做不下去，就用 thread_ask_user 说清楚卡在哪。'])
      await w.wake(s, '1'); await b.tick(5 * MIN)
      expect(w.sentTo('1')).toHaveLength(1) // 等着的那次没有再发
      expect(w.sentTo('2')).toEqual([TASK_PREFIX + PICK_UP_TEXT]) // 没人管的那个到点自己试了
      expect(w.reports()).toEqual([])
      w.agents['s-1'].status = 'idle'; w.logs['s-1'] = turn(broke('RATE_LIMIT')); b.on['agent/status']({ agent: w.agents['s-1'], status: 'idle' }); await b.tick(2600)
      expect(w.t('1').failure).toContain('第 1 次，共 3 次')
      // 话没送出去：告诉用户，等着的那次照旧
      w.gone('1'); w.x.failing = 1
      expect((await b.post('nudge', { threadId: '1' })).ok).toBe(false)
      await b.tick(MIN + PICK_UP_EVERY_MS)
      expect(w.sentTo('1')).toEqual([expect.stringContaining('用户点了“接着做”'), TASK_PREFIX + PICK_UP_TEXT])
    } finally { await b.dispose() }
  })
  it('分支一轮收场时，留在收件箱里没用上的插件提示当场拿掉，别的话不动；DSH 不给拿、拿的时候出错，都不往外抛', async () => {
    const b = await boot(async (w) => { await w.put('1'); w.live('1') })
    const { w } = b
    try {
      // 用户按停的那一下：让它接着做的那句被 DSH 放回了“下一轮”的最前面，跟在工具结果后面的提醒还留在“下一步”里
      const pushed = pluginNote('（插件提示，不是用户说的）你还没交付就要停下了。', '还没交付，接着做') as { id: string }, reminder = pluginNote('（插件提示，不是用户说的）换个办法。', '同一个做法一再失败') as { id: string }
      const words = { id: 'u1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '改成蓝色' }] }, report = { id: 'a1', ...fromCoordinator(TASK_PREFIX + '接着做') }
      const inbox = { nextStep: [reminder] as Array<{ id: string }>, nextTurn: [pushed, words, report] as Array<{ id: string }>, remove(id: string) { inbox.nextStep = inbox.nextStep.filter(m => m.id !== id); inbox.nextTurn = inbox.nextTurn.filter(m => m.id !== id); return true } }
      const idle = (box: unknown) => { w.agents['s-1'].inbox = box; w.agents['s-1'].status = 'idle'; w.logs['s-1'] = turn({ kind: 'aborted', reason: { kind: 'user' } }); b.on['agent/status']({ agent: w.agents['s-1'], status: 'idle' }) }
      idle(inbox)
      expect(inbox.nextStep).toEqual([]); expect(inbox.nextTurn).toEqual([words, report])
      await b.tick(2600); expect(w.t('1').stopped).toBe('user') // 后面的照常：记成用户让停的
      for (const odd of [undefined, {}, { nextTurn: [pushed] }, { nextTurn: [pushed], remove: () => { throw new Error('拿不掉') } }]) expect(() => idle(odd)).not.toThrow()
    } finally { await b.dispose() }
  })
})
