/**
 * 向 DSH 要一个对话用了多少。两种问法：四样总数（sessionParts），和存下来的记录里走过的每一步（storedSteps，哪一天用了多少要看这个）。
 * 四样总数 DSH 自己有一份，但它少算两样：自动压缩问的那一次；上下文放不下、压缩完重问时，失败的那一次。所以照记录再加一遍，谁多用谁。
 * 都不抛错、都自己掐时间：'gone' 是 DSH 说没有这个对话了；没有这个接口、出错、没给、等太久是 null。
 * 闲着的、DSH 重启以后没打开过的对话也读得到。
 */
import { log } from './log.js'
import { stepsIn, usageIn, type Step } from './spent.js'
import type { HostContext } from './types.js'

/** DSH 给一个对话记的四样用量，彼此不重：没命中缓存的输入、命中缓存的输入、写进缓存的、输出。 */
export interface TokenParts { input: number; hit: number; write: number; output: number }

type Logged = { type: string; time?: unknown; data?: any }
interface Reader {
  projections?(request: { sessionId: string }, signal: AbortSignal): Promise<{ values?: { tokenUsage?: Record<string, unknown>; inbox?: Record<string, unknown> } } | null>
  events?(request: Record<string, unknown>, signal: AbortSignal): Promise<{ records?: ReadonlyArray<{ event?: Logged } | null> } | undefined>
}
const count = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0

/** how 是问哪个接口、回来的怎么认；DSH 没有那个接口就是 undefined。 */
async function ask<T>(ctx: HostContext, sessionId: string, ms: number, how: (dsh: Reader, signal: AbortSignal) => Promise<T> | undefined): Promise<T | 'gone' | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const dsh = ctx.get('sessionController') as Reader | undefined, answer = dsh && how(dsh, AbortSignal.timeout(ms))
    if (!answer) return null
    // 到点就不等了，不指望它理会取消
    return await Promise.race([answer, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`等了 ${ms} 毫秒 DSH 还没回话`)), ms) })])
  } catch (error) {
    if (['session/not-found', 'subagent/not-found'].includes(String((error as { code?: unknown } | null)?.code))) return 'gone'
    log.warn('使用情况', '没读到 DSH 存着的一个对话', error, { 会话: sessionId })
    return null
  } finally { clearTimeout(timer) }
}

/** DSH 自己算好的那一份。 */
const hostParts = (ctx: HostContext, sessionId: string, ms: number): Promise<TokenParts | 'gone' | null> =>
  ask<TokenParts | 'gone' | null>(ctx, sessionId, ms, (dsh, signal) => dsh.projections?.({ sessionId }, signal).then((got) => {
    if (got === null) return 'gone'
    const u = got?.values?.tokenUsage
    return u ? { input: count(u.uncachedInputTokens), hit: count(u.cacheReadTokens), write: count(u.cacheWriteTokens), output: count(u.outputTokens) } : null
  }))

/** 存下来的收件箱：一个不在内存里的对话，还有哪些话排着没领。读不到、DSH 换了样子，是 undefined。 */
export async function storedInbox(ctx: HostContext, sessionId: string, ms: number): Promise<unknown[] | undefined> {
  const got = await ask<Record<string, unknown> | null>(ctx, sessionId, ms, (dsh, signal) => dsh.projections?.({ sessionId }, signal).then(r => r?.values?.inbox ?? null)), lists = got && got !== 'gone' ? [got['next-step'], got['next-turn']] : []
  return lists.length && lists.every(Array.isArray) ? lists.flat() : undefined
}

/** 存下来的整份记录。parent 是开出它的那个对话：分支的是中控，帮手的是分支；中控自己没有。 */
const storedEvents = (ctx: HostContext, sessionId: string, parent: string | undefined, ms: number): Promise<Logged[] | 'gone' | null> =>
  ask<Logged[] | null>(ctx, sessionId, ms, (dsh, signal) => dsh.events?.({
    address: parent ? { kind: 'subagent', parentSessionId: parent, childSessionId: sessionId, mode: 'unknown' } : { kind: 'session', sessionId },
    // 一次要全部：DSH 读一页也得把整份记录打开，分几页反而要打开好几遍
    maxMessages: Number.MAX_SAFE_INTEGER,
  }, signal).then(got => Array.isArray(got?.records) ? got.records.flatMap(r => r?.event ? [r.event] : []) : null))

export async function storedSteps(ctx: HostContext, sessionId: string, parent?: string, ms = 5000): Promise<Step[] | 'gone' | null> {
  const events = await storedEvents(ctx, sessionId, parent, ms)
  return Array.isArray(events) ? stepsIn(events) : events
}

type Header = { origin?: string; parentSession?: string }
/** 一个对话的整份记录：开着的看内存里的；没开着的先问 DSH 是谁开出它的（子 Agent 的记录要带上这个才给读）。 */
export async function eventsOf(ctx: HostContext, sessionId: string, ms: number): Promise<readonly Logged[] | 'gone' | null> {
  try {
    const live = (ctx.sessions.get(sessionId) as { snapshotEvents?(): readonly Logged[] } | undefined)?.snapshotEvents?.()
    if (live) return live
  } catch { /* 读不到内存里的，就读存下来的 */ }
  const keeper = ctx.get('sessionPersistence') as { stat?(id: string): Promise<{ header?: Header } | undefined> } | undefined
  const header = await ask<Header | null>(ctx, sessionId, ms, () => keeper?.stat?.(sessionId).then(got => got?.header ?? null))
  return storedEvents(ctx, sessionId, header && header !== 'gone' && header.origin === 'subagent' ? header.parentSession : undefined, ms)
}
const sizeOf = (p: TokenParts): number => p.input + p.hit + p.write + p.output

export async function sessionParts(ctx: HostContext, sessionId: string, ms = 5000): Promise<TokenParts | 'gone' | null> {
  const host = await hostParts(ctx, sessionId, ms)
  if (!host || host === 'gone' || !sizeOf(host)) return host // 一点没用过的，不用再读
  const events = await eventsOf(ctx, sessionId, ms), ours: TokenParts = { input: 0, hit: 0, write: 0, output: 0 }
  if (!Array.isArray(events)) return host
  for (const u of events.map(usageIn)) if (u) { ours.input += count(u.inputTokens); ours.hit += count(u.cacheReadTokens); ours.write += count(u.cacheWriteTokens); ours.output += count(u.outputTokens) }
  return sizeOf(ours) > sizeOf(host) ? ours : host
}
