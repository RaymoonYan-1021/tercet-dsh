/**
 * 输入框里猜用户下一句：一轮答完、他没在打字时另外问一次模型，猜的那句由界面画成灰字（client.js 的 guesses），按 Tab 才变成他的字。
 * 只带最近几句，不带整段对话：省，也快。
 *
 * 规矩：这句是模型写的。他一字没改就发出去的，普通的要求照常办；凡是收不回来的事、要他亲口定的事，都不能拿它当准，要他自己再打一句。改过哪怕一个字，就是他自己的话。
 * 同样的字一直不认，不管隔了几轮、他看没看过回话：按 ↑ 再回车他一个字也没打，教他“再发一遍”的那句回话也可能是受网页影响写的。所以退回的话要写明换个说法、多打一个字也行（service.ts 的 GUESSED），不然他照着打会一直被退回。
 *
 * 怎么认，三步，都只在这个文件里：
 *  1. 给他看之前先洗、再登记（fit、guesses）。登记的、画成灰字的、按 Tab 填进去的是同一份字；里面有 DSH 填字时会去掉的、看不见的字，整句不要。
 *  2. 他的消息一到就认（heard）：和给过的哪一句字一样，就把这条消息的编号记进 guessed，以后只看编号。改消息、重启、压缩、钟往回调都不相干。
 *     给过的那几句不能一来新消息就清掉：他按了 Tab 没发，先去点了张卡片、改了条旧消息，那句还在输入框里，回头照样能发。
 *     又发来一样的字：给过的那几句里有它，或者前面哪条记着编号的就是这几个字，都算。后一样是照对话记录比的，记录只加不减，所以给过的那句早就挤掉了、隔了多久，都认得出。
 *     编号记满了，最早记着的那条再往前的分不清：那些条、和它们一样的字，一概当照灰字发的。宁可多请他打一个字。
 *  3. 认了还没记上的空档（盘慢、DSH 正好关了、插件那会儿没开着）：那一句还在，guessedIn 当场拿它再比一遍，照样算原样。所以没有哪一刻是“没认过、又没有东西可比”。
 * 谁来问、哪些事不认，见 service.ts 的 humanMessages、verifyUserQuote、userOrder 和 kid-permit.ts。
 */
import { GUESS_PURPOSE } from './aside.js'
import { clausesOf } from './consent.js'
import { typedByOwner } from './drafts.js'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import { eventsOf } from './session-usage.js'

/** 给过的一句：那时走完的是第几轮；after 是那时对话里最后一条从输入框来的消息的编号，只有排在它后面的才可能是照这一句发的；used 是照它发的最后一条，那条在排队里改了字时要知道原来是哪一句。 */
export interface Guess { text: string; turn: number; after?: string; used?: string }
/** 登记里和这件事有关的几样。 */
export interface Given { guesses?: readonly Guess[]; guessed?: readonly string[]; clicked?: readonly string[] }
/** 给过的最多留几句：他按了 Tab 一直没发、同时在另一个窗口里接着聊，要再猜这么多句才挤掉它。 */
export const GUESSES_KEPT = 100
/** 照灰字原样发的最多记几条。 */
export const GUESSED_KEPT = 500

/** 比字只看字母和数字：全角半角、大小写一样算，标点、空格、表情都不看。 */
const keyOf = (text: string): string => text.normalize('NFKC').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
/** 一条消息怎么切，看登没登记（noted）；登记可能比消息晚到一步，两种都看。 */
const CUTS: readonly boolean[] = [false, true]
const ownKey = (raw: string, made: boolean): string => keyOf(clausesOf(raw, made).map(c => c.text).join(''))
/**
 * 他拖文件、选对话、带插件、带技能时 DSH 加进消息里的记号，照 DSH 自己的写法认（0.3.0 的 formatFileMention、formatSessionReferenceMention、formatPluginMention、技能的 `/名字 `）：
 * `@[名字](dsh-session:…)`、`@[名字](dsh-plugin:…)`、`@"带空格的/文件"`、`@"带空格的/文件夹/`（DSH 不写后半个引号）、`@文件`、`/技能`。后两种到空白为止：他把后面那个空格删了、紧接着写字的，分不出到哪里为止，算他改过。
 * 选对话的那种，记进对话时 DSH 会改写成 `@名字`（名字里可以有空格），另跟一条写着是哪几个对话：见 guessedIn 的 names。
 */
const MARKS = /@\[(?:\\.|[^\\\]])*\]\(dsh-(?:session|plugin):[^)\s]+\)|@"[^"\n]*"|@"[^"\n]*[\\/]|@[^\s"]+|(?<![A-Za-z0-9/.:])\/[^\s/]+(?=\s|$)/gu
const unmarked = (raw: string): string => raw.replace(MARKS, ' ')

const cuts = (raw: string): string[] => CUTS.map(made => ownKey(raw, made))
/** 他发的这一条（整条原文）里他自己的字，几种切法的结果；引用、代码块、图片、DSH 加的记号都不在里面。两条有一样的，就是同样的字。 */
function keysOf(raw: string): ReadonlySet<string> {
  const known = cutAlready.get(raw)
  if (known) return known
  const keys = new Set([...cuts(raw), ...cuts(unmarked(raw))])
  keys.delete('')
  if (cutAlready.size >= 5000) cutAlready.clear()
  if (raw.length <= 2000) cutAlready.set(raw, keys)
  return keys
}
/** 切过的先留着：一轮里要核对好多次，每次都把整个对话从头切一遍，几千条的就慢了。只是省时间，丢了重切一遍，结果一样。 */
const cutAlready = new Map<string, ReadonlySet<string>>()
/** 这一条里他自己的字，是不是正好就是给过的这一句。一条只切一次（keys），再拿给过的几十句来比：对话长了也不慢。 */
const holds = (raw: string, keys: ReadonlySet<string>, text: string, key: string): boolean =>
  // 后一半：这一句自己就带着 @ 的，原封不动地在里面，除了它只剩记号
  Boolean(key) && (keys.has(key) || (raw.includes(text) && cuts(unmarked(raw.replaceAll(text, () => ' '))).includes('')))
export const sameGuess = (text: string, raw: string): boolean => holds(raw, keysOf(raw), text, keyOf(text))

type Events = ReadonlyArray<{ type: string; data?: any }>
/** 从输入框来的每一条排在记录里的哪儿。 */
function places(events: Events): Map<string, number> {
  const at = new Map<string, number>()
  events.forEach((e, i) => { const rpc = e.type === 'user/message' ? e.data?.source?.rpcId : undefined; if (typeof rpc === 'string' && !at.has(rpc)) at.set(rpc, i) })
  return at
}
/**
 * 这个对话里，哪几条是照灰字原样发的；是的给出照的哪一句（知道的话）。events 是对话记录；不在里面的，是刚到、还没记进去的。
 * 先看记着的编号；没记着的，拿给过的那几句、前面照灰字发过的那几条来比字（上面第 2、3 步）。点选项点出来的不看：那有另外的规矩。
 */
function matching(events: Events, { guesses = [], guessed = [], clicked = [] }: Given): (rpc: string, raw: string) => { from?: Guess } | undefined {
  if (!guesses.length && !guessed.length) return () => undefined
  const at = places(events), ids = new Set(guessed), names = new Set<string>(), place = (rpc: string | undefined, none: number): number => at.get(rpc ?? '') ?? none
  for (const e of events) if (e.type === 'user/message' && e.data?.source?.kind === 'session-reference') for (const r of e.data.source.references ?? []) if (typeof r?.label === 'string' && r.label) names.add('@' + r.label)
  const long = [...names].sort((x, y) => y.length - x.length), forms = (raw: string): Array<{ raw: string; keys: ReadonlySet<string> }> => { const plain = long.reduce((x, name) => x.replaceAll(name, ' '), raw); return [raw, ...plain === raw ? [] : [plain]].map(x => ({ raw: x, keys: keysOf(x) })) }
  // 记满了：还在记录里的最早那条再往前，分不清（撤回来、没进过记录的那几条不看）
  const oldest = guessed.length < GUESSED_KEPT ? -1 : Math.min(...guessed.flatMap(rpc => at.get(rpc) ?? []), events.length), open = guesses.map(g => ({ g, key: keyOf(g.text), from: place(g.after, -1) }))
  /** 照灰字发过的那些字，最早出现在哪一条 */
  const sent = new Map<string, number>()
  events.forEach((e, i) => { if (byHim(e) && (i < oldest || ids.has(e.data.source.rpcId))) for (const { keys } of forms(rawOf(e.data))) for (const key of keys) if (!sent.has(key)) sent.set(key, i) })
  return (rpc, raw) => {
    const here = place(rpc, events.length)
    if (ids.has(rpc) || here < oldest) return {}
    if (clicked.includes(rpc)) return undefined
    const mine = forms(raw), hit = open.find(({ g, key, from }) => here > from && mine.some(x => holds(x.raw, x.keys, g.text, key)))
    return hit ? { from: hit.g } : mine.some(({ keys }) => [...keys].some(key => (sent.get(key) ?? Infinity) < here)) ? {} : undefined
  }
}
export function guessedIn(events: Events, given: Given): (rpc: string | undefined, raw: string) => boolean {
  const match = matching(events, given)
  return (rpc, raw) => rpc !== undefined && match(rpc, raw) !== undefined
}

/** 记下这一条是照灰字发的，同一次写里做完。DSH 的排队里能改还没读到的话，改完还是这个编号：字不一样了，就不再算。 */
function mark<T extends Given>(x: T, events: Events, rpc: string, raw: string): T {
  const point = (g: Guess | undefined, used: string | undefined): { guesses?: Guess[] } => g ? { guesses: x.guesses!.map(y => y === g ? { ...y, used } : y) } : {}
  if (x.guessed?.includes(rpc)) {
    // 已经记进对话的不会再变；这里只管又到了一遍的。不知道原来是哪一句的不动
    const from = events.some(e => e.type === 'user/message' && e.data?.source?.rpcId === rpc) ? undefined : x.guesses?.find(g => g.used === rpc), guessed = x.guessed.filter(id => id !== rpc)
    return !from || sameGuess(from.text, raw) || guessedIn(events, { ...x, guessed })(rpc, raw) ? x : { ...x, ...point(from, undefined), guessed }
  }
  const hit = matching(events, x)(rpc, raw)
  return hit ? { ...x, ...point(hit.from, rpc), guessed: [...x.guessed ?? [], rpc].slice(-GUESSED_KEPT) } : x
}

interface Line { who: '用户' | '助手'; text: string }
interface Logged { type: string; data?: any }
interface Message { content?: ReadonlyArray<{ text?: string }>; source?: { kind?: string; rpcId?: string; principal?: unknown } }
const rawOf = (m: Message | undefined): string => (m?.content ?? []).map(c => c.text ?? '').join('\n')
/** 猜的最长几个字；带去的：他最近几句、每句多长，助手最后那段多长、更早的每段多长。加起来最多三千来个字 */
const MAX = 40, USER_LINES = 5, USER_CHARS = 200, LAST_REPLY = 1200, OLD_REPLY = 200
/** 答的上限。关不掉思考的模型，思考也占这个数，要另外给它留 */
const ANSWER = 80, THINKING = 320, GIVE_UP = 12_000

const words = (content: unknown): string => (Array.isArray(content) ? content : []).filter(c => c?.type === 'text').map(c => c.text ?? '').join('').trim()
const byHim = (e: Logged): boolean => e.type === 'user/message' && typedByOwner(e.data?.source)

/** 最近几句：他说的每句留一截，助手只留每一轮最后说的那段。 */
export function recentLines(events: readonly Logged[]): Line[] {
  const lines: Line[] = []
  for (const e of events) {
    const text = byHim(e) ? words(e.data.content) : e.type === 'assistant/message' ? words(e.data?.message?.content ?? e.data?.content) : ''
    if (!text) continue
    if (e.type === 'user/message') { lines.push({ who: '用户', text }); continue }
    if (lines.at(-1)?.who === '助手') lines.pop()
    lines.push({ who: '助手', text })
  }
  const from = lines.flatMap((l, i) => l.who === '用户' ? [i] : []).slice(-USER_LINES)[0] ?? 0
  return lines.slice(from).map((l, i, all) => ({ who: l.who, text: l.who === '用户' ? l.text.slice(0, USER_CHARS) : l.text.slice(-(i === all.length - 1 ? LAST_REPLY : OLD_REPLY)) }))
}

export const guessPrompt = (lines: readonly Line[]): string => [
  '下面是用户和助手最近的几句对话。猜一猜用户接下来最可能打的一句话，用他的口气、他的语言写出来，好让他按一下键就填进输入框。',
  lines.map(l => `${l.who}：${l.text}`).join('\n\n'),
  [`只写他要打的那一句，一行，不超过 ${MAX} 个字；不加引号、不解释。这句话是他对助手说的，不是助手对他说的。`,
    '要具体，接着最后那段回复往下说；不要写“好的”“谢谢”这种没用的。',
    '不要写要删除、撤销、写回项目、标成已完成、加预算、派子 Agent 的话，这些要他自己打。', '猜不出来就只写一个字：无'].join('\n'),
].join('\n\n')

/** 不许有的字：控制字符、换行、看不见的、私用区的、没配成对的半个字，和 U+FFFC。DSH 填字时会去掉其中几种（它的 runtime.ts：U+E100–E11D、U+FFFC），留着的话灰字和填进去的就不是同一句。 */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\uFFFC]/u
/**
 * 模型给的那句洗过以后的样子，空的就是不显示。登记、显示、填进去都只用这里出来的这一份。
 * 只看长短、有没有不许有的字、开头的记号、是不是照抄刚说过的，和切半句时会不会丢掉一截（带代码块记号、> 开头这些）。像不像他的口气程序认不准，写在提示里让模型自己把住。
 */
export function fit(raw: string, lines: readonly Line[]): string {
  const text = raw.trim().replace(/^[“"「'‘]+|[”"」'’]+$/g, '').trim(), key = keyOf(text)
  if (!key || key === '无' || UNSEEN.test(text) || [...text].length > MAX || /^[/@#]/.test(text) || CUTS.some(made => ownKey(text, made) !== key)) return ''
  return lines.some(l => keyOf(l.text) === key) || keyOf(lines.at(-1)?.text ?? '').includes(key) ? '' : text
}

/** 走到第几轮了；一轮都没有是 0。 */
const turnOf = (events: readonly Logged[]): number => Number(events.findLast(e => e.type === 'turn/start')?.data?.turn) || 0
/** 最后这一轮有没有他的话：一轮里还夹着环境说明、插件提示，它们也记成 user/message，不能只看最后一条。 */
const heSpoke = (events: readonly Logged[]): boolean => events.slice(Math.max(0, events.findLastIndex(e => e.type === 'turn/start'))).some(byHim)

export class Suggest {
  private readonly asking = new Map<string, Promise<Guess | undefined>>()
  constructor(private readonly service: ThreadsService) {}

  /** 猜这个对话的下一句。同一个对话同时只问一次；没猜出来、不该猜的是空的。自己不抛错。 */
  next(sessionId: string): Promise<Guess | undefined> {
    const now = this.asking.get(sessionId) ?? this.ask(sessionId).catch((error) => { log.warn('猜下一句', '这次没猜成', error, { 会话: sessionId }); return undefined }).finally(() => this.asking.delete(sessionId))
    this.asking.set(sessionId, now)
    return now
  }

  /** 切走再回来：turn 那一轮之后给的那句还算不算数。 */
  async still(sessionId: string, turn: number): Promise<boolean> { return this.idle(sessionId) && await this.turn(sessionId) === turn }

  /**
   * 他的消息刚到（service.onInbox）：是照灰字原样发的就记下编号。不等它写完、写不成也不要紧：核对时照样比得出（上面第 3 步）。来客的话、草稿卡片点的不看。
   * 是不是，在写的那一下里照当时的登记定：紧挨着来的两条，后一条要看到前一条记上以后的样子。
   */
  heard(sessionId: string, events: readonly Logged[], message: Message): void {
    const rpc = message.source?.rpcId, raw = rawOf(message), { service } = this, holder = service.threadOfSession(sessionId) ?? service.projectOfCoordinator(sessionId)
    if (!(holder?.guesses?.length || holder?.guessed?.length) || !typedByOwner(message.source) || rpc === undefined || mark(holder, events, rpc, raw) === holder) return
    void this.write(sessionId, x => mark(x, events, rpc, raw)).catch(error => log.warn('猜下一句', '没能记下这一条是照灰字原样发的；核对时还会再比一遍', error, { 会话: sessionId }))
  }
  /** 改这个对话的登记。不走 updateThread：更新时间一变，右栏的先后就乱。 */
  private async write(sessionId: string, fn: <T extends { guesses?: Guess[]; guessed?: string[]; clicked?: string[] }>(x: T) => T): Promise<void> {
    const { service } = this, t = service.threadOfSession(sessionId), project = t ? undefined : service.projectOfCoordinator(sessionId)
    if (t) await service.threads.update(t.id, fn); else if (project) await service.projects.update(project.id, fn)
  }

  /** 这会儿该不该猜：项目备好了、开着这一项、没暂停，分支没完成、没在等他，也没在干活。 */
  private idle(sessionId: string): boolean {
    const { service } = this, project = service.projectOfSession(sessionId), t = service.threadOfSession(sessionId)
    return Boolean(project && !project.setup && !project.noGuess && !project.paused && !project.archived && (t ? !['resolved', 'waiting-user'].includes(t.status) : !project.asking || project.asking.answered) && !service.confirms.waits(sessionId)) && service.ctx.agents.get(sessionId)?.status !== 'running'
  }
  private async turn(sessionId: string): Promise<number | undefined> {
    const events = await eventsOf(this.service.ctx, sessionId, 5000)
    return Array.isArray(events) ? turnOf(events) : undefined
  }

  private async ask(sessionId: string): Promise<Guess | undefined> {
    const { service } = this, began = Date.now()
    if (!this.idle(sessionId)) return undefined
    const events = await eventsOf(service.ctx, sessionId, 5000)
    // 中控被分支的回报叫醒的那一轮不猜：不是他在说话
    if (!Array.isArray(events) || (service.projectOfCoordinator(sessionId) && !heSpoke(events))) return undefined
    const lines = recentLines(events), turn = turnOf(events), branch = service.threadOfSession(sessionId)
    // 分支被叫起来答别的分支的那一轮也不猜（asks.ts）：那几句不是对他说的
    if (lines.at(-1)?.who !== '助手' || (branch && service.asks.answering(branch, turn))) return undefined
    const llm = service.ctx.get('llm') as { stream(o: Record<string, unknown>): AsyncIterable<{ type: string; text?: string; usage?: Record<string, unknown> }> } | undefined, pick = await service.guessModel(sessionId)
    if (!llm?.stream || !pick) return undefined
    const report = service.aside.meter(sessionId, true), prompt = guessPrompt(lines), quiet = !pick.reasoningEffort || ['off', 'none'].includes(pick.reasoningEffort)
    let text = '', usage: Record<string, unknown> | undefined
    try {
      for await (const chunk of llm.stream({
        provider: pick.provider, model: pick.model, ...pick.reasoningEffort ? { reasoningEffort: pick.reasoningEffort } : {},
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], maxTokens: quiet ? ANSWER : ANSWER + THINKING, sessionId, purpose: GUESS_PURPOSE, signal: AbortSignal.timeout(GIVE_UP),
      })) {
        if (chunk.type === 'text-delta') text += chunk.text ?? ''
        if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage
      }
    } finally { if (usage) report?.(usage) } // 用不上了也让它说完：掐断的 DSH 不报用了多少
    const line = fit(text, lines), fresh = Boolean(line) && await this.still(sessionId, turn)
    // 猜的内容不进日志，只记长短
    log.info('猜下一句', `${((Date.now() - began) / 1000).toFixed(1)} 秒，带去 ${prompt.length} 个字，${!line ? '没有能显示的' : fresh ? `给了一句 ${[...line].length} 个字的` : '这时对话已经往下走了，不要了'}`, { 会话: sessionId })
    if (!fresh) return undefined
    const after = events.findLast(e => e.type === 'user/message' && typeof e.data?.source?.rpcId === 'string')?.data.source.rpcId as string | undefined
    const guess: Guess = { text: line, turn, ...after === undefined ? {} : { after } }
    // 先记下再给他看：他手快，马上发出去也认得出。同一句以前给过的，换成这一次的。
    // 插件没开着的时候到的、认漏了的，趁这会儿先补记上：最早的一句可能就要挤掉，挤掉以后就没有东西可比了
    await this.write(sessionId, (x) => { let now = x; for (const e of events) if (byHim(e)) now = mark(now, events, e.data.source.rpcId, rawOf(e.data)); return { ...now, guesses: [...(now.guesses ?? []).filter(g => keyOf(g.text) !== keyOf(line)), guess].slice(-GUESSES_KEPT) } })
    return guess
  }
}
