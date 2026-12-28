/**
 * 帮手原地打转了没有：看它这一步有没有进展，不数它重复了几次。
 * 换着参数试同一个错、两种做法来回换、改来改去测试还是同一个错，单看哪一次都不算原样重试；正经干活也常要再跑一遍、再读一遍。分得开它们的是：这一步有没有看到以前没见过的东西。
 *
 * 每一步开始前看它上一步做的（对话记录里的，被守门拦下的也在），记一个数：
 *  · 看到了没见过的内容、没见过的报错：减 1，最低是 0；
 *  · 看不出有没有进展的，不加不减：文件又改了一版、命令成了但没说什么、在等一样东西跑完；
 *  · 又是见过的内容、见过的报错，或者把文件改回了它有过的样子：加 1。
 * 一步里并排叫的几个算一步：看到新的就算新的。
 *
 * 到 NOTICE 提醒它一次，写明最近反复在做的是什么；提醒过、又到了 STOP，不直接掐断：工具收走，只让它写最后的回答（做成了什么、卡在哪、试过什么），分支接得上；还不写的才结束它。
 * 用户中途改了要求、有人又跟它说了话，从头记；它的对话压缩过，以前见过的它自己也不记得了，重看一遍算新的。
 *
 * 两个界线是照干完了的真实记录回放定的：别的模型的子 Agent 两百来份（一万五千多步），DeepSeek 的分支和子 Agent 几十份（三千六百多步）。正常干活时这个数最高到过几，见 docs/细则/帮手.md；一次都没到 NOTICE。
 * 看不出来的：每次都看到一点新东西、可就是没用的（没完没了地查资料），那归预算管。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { withoutMadeUp } from './kid-status.js'
import { log } from './log.js'
import { lastCommandOf } from './orchestrate.js'
import { pluginNote } from './quick.js'
import type { ThreadsService } from './service.js'
import { callKey, steady, tryingText } from './stuck.js'
import { frameSafe } from './tell.js'
import type { HostAgent } from './types.js'

export const NOTICE = 4, STOP = 8
/** 收走工具以后，最多再给它几步写最后的回答。 */
const LAST_STEPS = 2
/** 成功的结果至少这么长，才认得出是不是见过的内容：短的（“好了”“3”）哪儿都一样。报错短一点也认得出。 */
const TELLING = 80, TELLING_ERROR = 12
/** 一次调用等了这么久又没出错，就是在等东西跑完。 */
const WAIT_MS = 20_000
/** 只看这么长的结果；一个帮手最多记这么多样见过的东西；比这大的文件不看改成了什么样。 */
const TEXT_MAX = 200_000, SEEN_MAX = 5_000, BYTES_MAX = 1024 * 1024
/** 提醒里最多写几样、一样最多多少字。 */
const TRIED_SHOWN = 3, TRIED_MAX = 100

type Logged = { type: string; time?: unknown; data?: any }
/** 一次调用。failed：没做成；took：花了多久（毫秒）。 */
export interface Call { name: string; args: unknown; failed: boolean; text: string; pictures: string; took: number }
/** 文件现在的样子的记号，读不到就没有。 */
export type FileState = (path: string) => string | undefined

const WRITES: readonly string[] = ['write', 'edit']
/** 结果就是它做的事的全部的几样工具：同样的叫法、同样的结果，就是没有变。别的工具（点一下网页、按一个键）做成了什么，结果里不一定看得出来。 */
const TELLS: readonly string[] = ['read', 'grep', 'glob', 'bash', 'pwsh', 'web_fetch', 'web_search']
const hash = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 20)
const EXIT = /\[exit code: -?\d+\]/g

/** 参数里的字：结果里常把它们照抄一遍（“找不到 a.txt”“找不到 b.txt”），去掉以后才看得出是不是同一个结果。 */
function wordsOf(args: unknown, out: string[] = []): string[] {
  if (typeof args === 'string') { if (args.length >= 4) out.push(args, ...args.split(/[\s"'`]+/).filter(w => w.length >= 6)) }
  else if (args !== null && typeof args === 'object') for (const v of Object.values(args)) wordsOf(v, out)
  return out
}
/** 路径的几种写法当成一样：它填的是 src/a.ts，DSH 的报错里写的是整条、反斜杠的，有时还写两遍。 */
const slashed = (text: string): string => text.replace(/[\\/]+/g, '/')
const bare = (call: Call): string => {
  let text = slashed(call.text.slice(-TEXT_MAX))
  for (const word of [...new Set(wordsOf(call.args).map(slashed))].sort((a, b) => b.length - a.length).slice(0, 200)) text = text.split(word).join('@')
  return steady(text)
}

/** 这一次调用：-1 看到了新的，1 又是见过的，0 看不出来。看到的都记进 seen。 */
export function judge(call: Call, seen: Set<string>, fileState: FileState): -1 | 0 | 1 {
  const saw = (mark: string): boolean => { const had = seen.delete(mark); seen.add(mark); if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!); return had }
  const key = callKey(call.name, call.args)
  if (call.failed) {
    const text = bare(call), same = saw(`${key} 败 ${hash(text)}`), known = text.replace(EXIT, '').trim().length >= TELLING_ERROR && saw('败 ' + hash(text.slice(-1500)))
    if (same || known) return 1
    return text.replace(EXIT, '').trim().length >= TELLING_ERROR ? -1 : 0
  }
  const path = (call.args as { file_path?: unknown } | null)?.file_path
  if (WRITES.includes(call.name)) {
    const state = typeof path === 'string' ? fileState(path) : undefined
    return state !== undefined && saw(`写 ${String(path).toLowerCase()} ${state}`) ? 1 : 0
  }
  const text = bare(call) + call.pictures, same = saw(`${key} 成 ${hash(text)}`), long = text.length >= TELLING, known = long && saw('成 ' + hash(text))
  if (call.took >= WAIT_MS) return known || same || !long ? 0 : -1
  // 一样的叫法、一样的结果，没有变；短的只认结果说得清的那几样工具
  if (same) return long || call.pictures || TELLS.includes(call.name) ? 1 : 0
  // 换了叫法、结果却见过：读东西的是没看到新的；改东西、点东西的，回的常是同一句“做好了”，看不出来
  if (known) return TELLS.includes(call.name) ? 1 : 0
  return long || call.pictures ? -1 : 0
}

/** 一步里的几次合起来：有一个看到新的就是新的；在等东西的不算；剩下的有一个是见过的，就是没进展（改一下、跑一遍、还是那个错，常在一步里）。 */
export function judgeStep(calls: readonly Call[], seen: Set<string>, fileState: FileState): -1 | 0 | 1 {
  // 并排改同一个文件好几处的，看到的都是全改完以后的样子：只看一次，不然第二处就像是“改回了见过的样子”
  const files = new Set<string>(), each = calls.map((call) => {
    const path = WRITES.includes(call.name) && !call.failed ? String((call.args as { file_path?: unknown } | null)?.file_path).toLowerCase() : ''
    if (path && files.has(path)) return 0
    if (path) files.add(path)
    return judge(call, seen, fileState)
  })
  return each.includes(-1) ? -1 : calls.some(call => !call.failed && call.took >= WAIT_MS) ? 0 : each.includes(1) ? 1 : 0
}

/** 对话记录里的调用，一步一步归好。没有结果的、被停掉的不算：不是它的做法不对。 */
export function stepsIn(events: readonly Logged[]): Call[][] {
  const real = withoutMadeUp(events), results = new Map(real.filter(e => e.type === 'tool/result').map(e => [String(e.data?.message?.toolCallId), e])), steps = new Map<string, Call[]>()
  for (const e of real) {
    const result = e.type === 'tool/call' ? results.get(String(e.data?.callId)) : undefined, error = result?.data?.error
    if (!result || /abort/i.test(`${error?.name ?? ''} ${error?.code ?? ''}`)) continue
    const name = String(e.data.name), content: any[] = Array.isArray(result.data.message.content) ? result.data.message.content : [], at = `${e.data.turn}/${e.data.step}`
    let args: unknown
    try { args = JSON.parse(String(e.data.arguments ?? '{}')) } catch { args = String(e.data.arguments) }
    const call: Call = {
      name, args, failed: result.data.message.isError === true || lastCommandOf([e, result])?.failed === true, text: content.map(c => typeof c?.text === 'string' ? c.text : '').join('\n'),
      pictures: content.filter(c => c && c.type !== 'text').map(c => hash(JSON.stringify(c))).join(), took: typeof e.time === 'number' && typeof result.time === 'number' ? result.time - e.time : 0,
    }
    steps.set(at, [...steps.get(at) ?? [], call])
  }
  return [...steps.values()]
}

/** 一个帮手的账。at：对话记录看到哪了；steps：走了几步；idle：没有进展的有几步（从最近一次回到 0 数起）；tried：这几步里反复在做的，各几次；ending：收走工具以后又走了几步。 */
interface Book { at: number; seen: Set<string>; score: number; steps: number; idle: number; tried: Map<string, number>; reminded: boolean; ending?: number }
/** 它是怎么打转的，说给分支听的（kid-results.ts）。只有步数和它自己填的参数，结果里的字一个都不带。 */
export interface Spun { steps: number; idle: number; tried: string[] }

const NOTE = '（插件提示，不是用户说的）'
const fresh = (at: number, seen = new Set<string>()): Book => ({ at, seen, score: 0, steps: 0, idle: 0, tried: new Map(), reminded: false })
const triedIn = (book: Book): string[] => [...book.tried].sort((a, b) => b[1] - a[1]).slice(0, TRIED_SHOWN).map(([what, times]) => `「${what}」${times > 1 ? `（${times} 次）` : ''}`)
const remindText = (book: Book): string => `${NOTE}你最近有 ${book.idle} 步没看到任何新东西，结果和以前见过的一样：${triedIn(book).join('、')}。再这样试，结果不会变。先弄清为什么：是原因没找对，是缺了什么，还是这条路走不通；然后换一个真的不一样的做法。在等什么跑完的，一次等久一点再看；被登录、验证码这类只有用户能办的事拦住的，用 wait_for_user。真做不下去，现在就写最后的回答：做成了什么、卡在哪、试过什么、各是什么结果。还这样下去，插件会收走你的工具，让你收尾。`
const END = `${NOTE}到这里为止：提醒过以后还是没有进展，你的工具已经收走了，再叫也不会放行。现在只写最后的回答，派你的分支照着它接着做：做成了什么、改了哪些文件；卡在哪；试过哪几种做法，各是什么结果；你看接下来该怎么办。没做成的照实写，不要写成做好了。`
const TAKEN = '没做：你一直没有进展，工具已经收走了。现在只写最后的回答：做成了什么、卡在哪、试过什么、各是什么结果。'
/** 分支看到的那一行。 */
/** 有打转的，接在那几行后面。 */
export const SPUN_NEXT = '原地打转的，那条路多半走不通：先照它的回答看清卡在哪、试过什么，换一个真的不一样的做法；不要照原样自己再试一遍，也不要照原样再派一个。换了做法还是过不去，就把卡在哪说给用户。'
export const spunLine = (name: string, { steps, idle, tried }: Spun): string => `- ${name}：原地打转，插件让它收尾了。走到第 ${steps} 步时，已经有 ${idle} 步没有看到任何新东西，反复在做的是${tried.join('、')}`

export class KidStuck {
  /** 帮手的对话编号 → 它的账。只在内存里：DSH 重启以后叫回来的，从头记 */
  private readonly books = new Map<string, Book>()
  private readonly spun = new Map<string, Spun>()
  private failed = false
  constructor(private readonly service: ThreadsService) {}

  /** 帮手的一步开始前（hooks.ts）。返回要跟着说给它的那句；reject：这一步不放行了。不是帮手的什么都不做。自己不抛错。 */
  step(kid: HostAgent, messages: readonly unknown[]): { note?: unknown; reject?: true } {
    try {
      const t = this.service.kids.branchOf(kid)
      if (!t) return {}
      const events = this.service.agentEvents(kid) as readonly Logged[], told = (messages as Array<{ source?: { kind?: string } }>).some(m => ['user', 'agent-message'].includes(String(m?.source?.kind)))
      let book = this.books.get(kid.id)
      // 头一步、有人又跟它说了话：从这里记起，见过的还算见过
      if (!book || told) { this.books.set(kid.id, { ...fresh(events.length, book?.seen), steps: book?.steps ?? 0 }); this.spun.delete(kid.id); return {} }
      const since = events.slice(book.at), root = t.worktreePath
      book.at = events.length
      if (since.some(e => e.type === 'compaction/end')) book.seen.clear()
      for (const calls of stepsIn(since)) this.count(book, calls, path => root ? stateOf(resolve(root, path)) : undefined)
      if (book.ending !== undefined) {
        if (++book.ending < LAST_STEPS) return { note: pluginNote(END, '没有进展，收尾') }
        log.info('帮手', `${t.name} 的一个帮手原地打转，收走工具以后还不写最后的回答：结束它`, { 会话: kid.id })
        return { reject: true }
      }
      if (book.score >= STOP && book.reminded) {
        book.ending = 0
        this.spun.set(kid.id, { steps: book.steps, idle: book.idle, tried: triedIn(book) })
        log.info('帮手', `${t.name} 的一个帮手原地打转：提醒过了还是没有进展，收走工具，让它写最后的回答`, { 会话: kid.id, 一共几步: book.steps, 没有进展的: book.idle, 反复在做: triedIn(book) })
        return { note: pluginNote(END, '没有进展，收尾') }
      }
      if (book.score < NOTICE || book.reminded) return {}
      book.reminded = true
      log.info('帮手', `${t.name} 的一个帮手 ${book.idle} 步没有进展，提醒它换办法`, { 会话: kid.id, 反复在做: triedIn(book) })
      return { note: pluginNote(remindText(book), '最近几步没有进展') }
    } catch (error) {
      if (!this.failed) { this.failed = true; log.warn('帮手', '没能看帮手是不是在原地打转，这一步照常放行', error, { 会话: kid.id }) }
      return {}
    }
  }

  private count(book: Book, calls: readonly Call[], fileState: FileState): void {
    const verdict = judgeStep(calls, book.seen, fileState)
    book.steps++
    book.score = Math.max(0, book.score + verdict)
    if (verdict === 1) { book.idle++; for (const what of new Set(calls.map(c => frameSafe(tryingText(c.name, c.args), TRIED_MAX)))) book.tried.set(what, (book.tried.get(what) ?? 0) + 1) }
    if (!book.score) { book.idle = 0; book.tried.clear(); book.reminded = false }
  }

  /** 工具收走了没有：收走了的返回说给它听的那句（index.ts 的守门）。 */
  refuses(kid: HostAgent): string { return this.books.get(kid.id)?.ending === undefined ? '' : TAKEN }
  /** 用户中途改了要求、分支带给它了（kid-tell.ts）：从头记，收走的工具还给它。 */
  fresh(kidId: string): void { const book = this.books.get(kidId); if (book) { this.books.set(kidId, { ...fresh(book.at, book.seen), steps: book.steps }); this.spun.delete(kidId) } }
  /** 它收场了：是不是因为打转。问过就忘。 */
  over(kidId: string): Spun | undefined { const spun = this.spun.get(kidId); this.books.delete(kidId); this.spun.delete(kidId); return spun }
}

/** 一个文件现在的样子的记号；太大的、读不到的没有。 */
function stateOf(path: string): string | undefined { try { return statSync(path).size > BYTES_MAX ? undefined : hash(readFileSync(path, 'utf8')) } catch { return undefined } }
