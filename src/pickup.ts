/**
 * 分支自己接着做的规矩：出错后过一会儿自己再试；DSH 重启后把做到一半的接上。
 * 这里只有判断（纯函数，好测）；记账和发话在 service.ts，定时在 index.ts。
 */
import { stoppedEarly } from './orchestrate.js'
import type { ThreadRecord } from './types.js'

/** 记在分支登记上的账。 */
export interface PickUp {
  /** 这一轮收场了没有：true 是正做着。DSH 这时候退出，重启后就知道它是被打断的。没记过的（旧版留下的）照老办法猜 */
  midTurn?: boolean
  /** 正做着的（或上次做的）是第几轮 */
  turn?: number
  /** 插件自己接上的：接的是哪几轮（of，连着被打断的都在），接上以后是第几轮（turn，还没动起来的没有）。只由插件记，问话的额度认它（asks.ts 的 words） */
  again?: { of: number[]; turn?: number }
  /** 上次退出 DSH 时被打断了，等着自己接着做 */
  cutOff?: boolean
  /** 重启后自己接着做，连着几次都没有进展 */
  resumes?: number
  /** 出错后已经安排了几次“自己再试” */
  retries?: number
  /** 下一次自己再试的时间。有它，说明这次出错还不用人管 */
  retryAt?: number
}

/** 出错后隔多久自己再试：第 1、2、3 次。都试过还不行，才算真的出错，告诉中控 */
export const RETRY_WAITS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000]
/** 重启后连着自己接了这么多次都没有进展，就不再自己接，留着“接着做”等用户点 */
export const RESUME_LIMIT = 3
/** 多久看一次有没有该叫起来的。一次每个项目只叫一个，重启后要接好几个时自然就错开了 */
export const PICK_UP_EVERY_MS = 3000
/** DSH 启动后过这么久才开始看：等它自己的东西都起来，中控的对话也请得回来 */
export const PICK_UP_AFTER_MS = 15_000
/** 叫了以后这么久还没动静，就当没叫起来 */
export const WAKE_GRACE_MS = 60_000
/** 话没送出去（DSH 刚启动、中控的对话还没准备好）：隔这么久再送，一共送这么多次 */
export const SEND_AGAIN_MS = 20_000
export const SEND_TRIES = 3
/** 自己接着做时对分支说的话 */
export const PICK_UP_TEXT = '刚才被打断了（DSH 重启，或者网络出了错）。先看清单、任务书和用户最后交代的事还差什么，接着做完并验证，再交付；真做不下去，就用 thread_ask_user 说清楚卡在哪。'

/** 用户点了“接着做”时对分支说的话 */
export const GO_ON_TEXT = '用户点了“接着做”。先看清单和任务书还差什么，做完并验证，再交付；真做不下去，就用 thread_ask_user 说清楚卡在哪。'

/** 过一会儿多半就好的：被限流、对方服务器出错、超时、网络断了、回了个空的 */
const PASSING: readonly string[] = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE']

/**
 * 这次出错是不是过一会儿多半就好。只看 DSH 给的错误代码，不猜报错里的字。
 * 余额或额度用完、没登录、请求本身不对、对话太长，再试多少次也一样，不算；认不出的代码也不算，照原来的办。
 */
export function transient(failure: unknown): boolean {
  const raw = (failure as { code?: unknown } | null | undefined)?.code, code = typeof raw === 'string' ? raw : ''
  if (PASSING.includes(code)) return true
  // DSH 没归类的 HTTP 状态：对方服务器的错（5xx）、请求超时（408）、来得太早（425）、太频繁（429）
  const status = Number(/^HTTP_(\d{3})$/.exec(code)?.[1])
  return status >= 500 || [408, 425, 429].includes(status)
}

/** 出错了，但到点会自己再试：这时候不用人管，不提醒，也不叫中控。 */
export function willRetry(t: Pick<ThreadRecord, 'status' | 'pickUp'>): boolean {
  return t.status === 'failed' && typeof t.pickUp?.retryAt === 'number'
}

/**
 * 出错停下时写给用户看的原因。tried 是已经自己试过几次；给了 waitMs 就是还要再试。
 * 要再试的，把什么时候、第几次说在最前面：后面的报错可能很长，一行放不下会被截掉。
 * 也不用“中途出错停下了”开头：分支底下那一行不重复这种报错（对话里已经有了），那样“会自己再试”也跟着看不到了。
 */
export function failureText(message: string, tried: number, waitMs?: number): string {
  if (waitMs !== undefined) return `${Math.round(waitMs / 60_000)} 分钟后自己再试（第 ${tried + 1} 次，共 ${RETRY_WAITS_MS.length} 次）。刚才的报错：${message}`
  return `中途出错停下了：${message}${tried > 0 ? `（自己又试了 ${tried} 次，还是不行）` : ''}`
}

/** 不再自己试了：把“几分钟后自己再试”那半句拿掉，剩下的就是平常出错的说法。 */
export function settledFailure(failure: string): string {
  return failure.replace(/^\d+ 分钟后自己再试（[^）]*）。刚才的报错：/, '中途出错停下了：')
}

/** 上次退出时没做完的，写在“停下了”后面的话。会自己接的和要用户点的，说法不一样。 */
export const CUT_OFF = '（上次关闭 DSH 时它还没做完，点“接着做”继续。）'
export const CUT_OFF_SOON = '（上次关闭 DSH 时它还没做完，轮到它就自己接着做。）'

/** 不该由插件自己叫起来的：没启动过的、用户让停的、在等用户的、还在排队的、已完成的，还有不是“等着自己再试”的出错。 */
export function offLimits(t: ThreadRecord): boolean {
  return !t.sessionId || t.stopped === 'user' || ['queued', 'waiting-user', 'resolved'].includes(t.status) || (t.status === 'failed' && !willRetry(t))
}

/** 上次退出 DSH 时，这个分支是不是正做到一半，或者正等着自己再试。 */
export function cutOffByExit(t: ThreadRecord): boolean {
  if (offLimits(t)) return false
  if (t.status === 'failed' || t.status === 'packaging') return true
  if (t.status === 'starting') return Boolean(t.worktreePath)
  return t.pickUp?.midTurn ?? (!t.stopped && stoppedEarly(t))
}

/** 现在该不该叫它：重启后等着接的，或者自己再试的时间到了。 */
export function isDue(t: ThreadRecord, now: number): boolean {
  return t.pickUp?.cutOff === true || (willRetry(t) && t.pickUp!.retryAt! <= now)
}

/** 算进展的：写成了文件、交付了、问了用户。只是读文件、跑命令不算。 */
const PROGRESS: readonly string[] = ['write', 'edit', 'apply_patch', 'thread_done', 'thread_report', 'thread_ask_user']

/** 最近这一轮里有没有进展。只认做成了的：被拦下、出错的那次不算。 */
export function progressed(events: ReadonlyArray<{ type: string; data?: any }>): boolean {
  let start = events.length
  while (start > 0 && events[start - 1].type !== 'turn/start') start--
  const calls = new Map<string, string>()
  for (let i = start; i < events.length; i++) {
    const e = events[i]
    if (e.type === 'tool/call') calls.set(String(e.data?.callId), String(e.data?.name ?? ''))
    else if (e.type === 'tool/result' && e.data?.message?.isError !== true && PROGRESS.includes(calls.get(String(e.data?.message?.toolCallId)) ?? '')) return true
  }
  return false
}
