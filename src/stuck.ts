/**
 * 分支是不是卡住了：同一个做法（同一个工具、一样的参数）一再失败，报的错也一样。
 * 全是纯函数，在 stuck.test.ts 里单独测。谁的账、什么时候提醒和停下，在 service.ts（afterTool、beforeStep）。
 */
import { createHash } from 'node:crypto'

/** 最近 REMIND_WITHIN 次工具调用里，同一个做法同样地失败了 REMIND_AFTER 次：提醒它换办法。 */
export const REMIND_AFTER = 3
export const REMIND_WITHIN = 6
/** 最近 STOP_WITHIN 次里失败了 STOP_AFTER 次：停下，交给用户。 */
export const STOP_AFTER = 5
export const STOP_WITHIN = 10
/** 预算用到这个比例：提醒它收尾。 */
export const BUDGET_NEAR = 0.8

/** 登记里“卡住了”的原因都以它开头：界面、中控和别处的自动接续靠它认。 */
export const STUCK_PREFIX = '卡住了：'
export const isStuck = (failure: string | undefined): boolean => Boolean(failure?.startsWith(STUCK_PREFIX))

const SHELL: readonly string[] = ['pwsh', 'bash']
/** 命令行工具里写给人看的参数：换个说法不算换了做法。 */
const PROSE: readonly string[] = ['description', 'justification']
/** 被取消的调用（用户按了停、这一轮被打断）：不是做法不对。 */
const CANCELLED: readonly string[] = ['ABORTED', 'ABORTED_BEFORE_DISPATCH']
/** 比两次报错是不是一样，只看最后这么多字（DSH 把长输出截成尾巴，尾巴最稳）。 */
const HOW_CHARS = 1500

const clip = (s: string, n: number): string => { const flat = s.replace(/\s+/g, ' ').trim(); return flat.length > n ? flat.slice(0, n) + '…' : flat }
const lastLine = (s: string): string => s.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop() ?? ''
const textOf = (content: unknown): string => Array.isArray(content) ? content.map(c => typeof (c as { text?: unknown })?.text === 'string' ? (c as { text: string }).text : '').join('\n') : ''

/** 插件自己的工具和任务清单不算：它们没过各有各的说法（核对没过、检查命令没过），不是原样重试。 */
export const watched = (name: string): boolean => !/^(?:thread_|project_)|^(?:ask_user|todo_write)$/.test(name)

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys((value as Record<string, unknown>)[k])]))
}

/** 同一个做法的记号：工具名加参数的指纹（参数可能是整个文件的内容，不原样留着）。参数的先后不算；命令行工具里给人看的说明、命令里多出来的空白也不算。 */
export function callKey(name: string, args: unknown): string {
  const plain = SHELL.includes(name) && args !== null && typeof args === 'object' && !Array.isArray(args)
    ? Object.fromEntries(Object.entries(args).filter(([k]) => !PROSE.includes(k)).map(([k, v]) => [k, k === 'command' && typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v]))
    : args
  return name + ' ' + createHash('sha1').update(JSON.stringify(sortKeys(plain)) ?? '').digest('hex')
}

/** 每次跑都会变、和对错无关的：几点几分、哪一天、用了多久。行号、还剩几个错这些数字留着，它们变了说明事情在往前走。 */
const CLOCK = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b|\b\d+(?:[.,]\d+)?\s?(?:ns|µs|us|ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi

/** 抹掉时间、用时，多出来的空白并成一个：两次的结果这样还不一样，才是真的不一样。 */
export const steady = (text: string): string => text.replace(CLOCK, '#').replace(/\s+/g, ' ').trim()

/** 一次调用的结果。how：失败的样子（时间、用时抹掉），两次一样才算“同样地失败”；error：给人看的最后一句报错。 */
export interface Outcome { failed: boolean; how: string; error: string }
const FINE: Outcome = { failed: false, how: '', error: '' }
const failure = (all: string, error: string): Outcome => ({ failed: true, how: steady(all).slice(-HOW_CHARS), error: clip(error, 300) })

/**
 * 这次调用是成是败。DSH 里失败有两种样子：工具本身报错（isError）；命令行工具跑完了、退出码不是 0，
 * 那在 DSH 看来是“成功”的结果，退出码在 value 里（dsh-tool-pwsh / dsh-tool-bash 的 foreground 结果）。
 * 被取消的、被人从外面停掉的不算失败；转到后台还在跑的也不算。认不出来返回 undefined，由外面记一次日志。
 */
export function outcomeOf(name: string, result: unknown): Outcome | undefined {
  const r = result as { isError?: unknown; error?: { message?: unknown; info?: { code?: unknown } }; content?: unknown; value?: unknown } | null | undefined
  if (typeof r?.isError !== 'boolean') return undefined
  if (r.isError) {
    if (CANCELLED.includes(String(r.error?.info?.code ?? ''))) return FINE
    const text = typeof r.error?.message === 'string' && r.error.message ? r.error.message : textOf(r.content)
    return failure(text, lastLine(text))
  }
  if (!SHELL.includes(name)) return FINE
  const v = r.value as { kind?: unknown; exitCode?: unknown; timedOut?: unknown; stopped?: unknown; stdout?: { text?: unknown }; stderr?: { text?: unknown } } | null | undefined
  if (v?.kind === 'background' || v?.kind === 'promoted') return FINE
  if (v?.kind !== 'foreground' || typeof v.timedOut !== 'boolean' || !(v.exitCode === null || typeof v.exitCode === 'number')) return undefined
  if (v.stopped !== undefined || (v.exitCode === 0 && !v.timedOut)) return FINE
  const [err, out] = [v.stderr?.text, v.stdout?.text].map(s => typeof s === 'string' ? s : '')
  const mark = v.timedOut ? '超时' : v.exitCode === null ? '被强行结束' : `退出码 ${v.exitCode}`
  return failure(`${out}\n${err}\n${mark}`, `${lastLine(err) || lastLine(out) || '没有输出'}（${mark}）`)
}

export interface Seen { key: string; failed: boolean; how: string }
/** 一个分支最近的工具调用。reminded：已经提醒过的那几种失败；raised：这一回卡住已经升过档了。 */
export interface StuckState { calls: Seen[]; reminded: string[]; raised: boolean }
export const freshStuck = (): StuckState => ({ calls: [], reminded: [], raised: false })

/**
 * 记一次调用，说该怎么办：remind = 提醒换办法（同一种失败只提醒一次），stop = 停下交给用户；raise = 这一回卡住头一次提醒，可以升一档。
 * 成功的不计数，再多也不算卡住；这个做法终于成了，它以前的失败就一笔勾销。
 */
export function observe(state: StuckState, key: string, outcome: Pick<Outcome, 'failed' | 'how'>): { state: StuckState; action: '' | 'remind' | 'stop'; times: number; raise: boolean } {
  const before = outcome.failed ? state.calls : state.calls.map(c => c.key === key && c.failed ? { key, failed: false, how: '' } : c)
  const calls = [...before, { key, failed: outcome.failed, how: outcome.how }].slice(-STOP_WITHIN)
  if (!outcome.failed) {
    const reminded = state.reminded.filter(r => !r.startsWith(key + '\n'))
    return { state: { calls, reminded, raised: state.raised && reminded.length > 0 }, action: '', times: 0, raise: false }
  }
  const times = (within: number): number => calls.slice(-within).filter(c => c.failed && c.key === key && c.how === outcome.how).length
  if (times(STOP_WITHIN) >= STOP_AFTER) return { state: freshStuck(), action: 'stop', times: times(STOP_WITHIN), raise: false }
  const mark = key + '\n' + outcome.how
  if (times(REMIND_WITHIN) < REMIND_AFTER || state.reminded.includes(mark)) return { state: { ...state, calls }, action: '', times: 0, raise: false }
  return { state: { calls, reminded: [...state.reminded, mark], raised: true }, action: 'remind', times: times(REMIND_WITHIN), raise: !state.raised }
}

/** 它一直在试什么，一句话。 */
export function tryingText(name: string, args: unknown): string {
  const a = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {}
  if (SHELL.includes(name) && typeof a.command === 'string') return '命令 ' + clip(a.command, 70)
  if (typeof a.file_path === 'string') return `${name} ${clip(a.file_path, 70)}`
  const rest = JSON.stringify(args ?? {})
  return rest === '{}' ? name : `${name} ${clip(rest, 60)}`
}

/** 提醒它换办法（跟在那次失败的结果后面）。 */
export const remindText = (trying: string, times: number): string => `（插件提示，不是用户说的）同一个做法（${trying}）已经失败 ${times} 次了，每次报的错都一样。别再原样重试：先弄清原因，换个办法；真做不下去，就用 thread_ask_user 说清楚卡在哪。再照样试下去，插件会让你停下，交给用户。`

/** 写进登记的原因：一直在试什么、最后报的什么错。两百字以内。 */
export const stuckFailure = (trying: string, error: string): string => `${STUCK_PREFIX}一直在试「${trying}」，每次都是同样的失败。${error ? '最后的报错：' + clip(error, 90) : ''}`

/** 预算快用完了：提醒它收尾。 */
export const BUDGET_NEAR_TEXT = '（插件提示，不是用户说的）这个分支的预算已经用掉八成了。现在开始收尾：做好的部分先交付，没做完的写进风险里；交不了，就用 thread_ask_user 告诉用户做到哪了、还差什么。不要再开新的大改动。'
