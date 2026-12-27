/**
 * 分支派帮手要的许可：用户让不让派、派几个，现在还算不算数。怎么说才算在 consent.ts（kidsAsked），项目还有没有空位在 capacity.ts，关口在 dispatch.ts。
 *
 *  - 明白说了的，当场算：在这个分支里打的字，或者在中控打的、由中控转给这个分支的（登记里的 orders，和 verifyForThread 认的是同一份记录）；
 *  - 客气地问的（能不能派、是否可以派）、要的比放得下的多的：插件自己在这个分支里弹一张卡片，这一轮就停在那里，他点了头才派；
 *  - 点出来的字平时不算他的命令，只有这里弹的卡片是例外，而且只管这一件事：认的是登记里记着的那一张（kidCards），分支自己写的卡片写得一模一样也不认。
 *  - 照输入框里的灰字原样发出去的（suggest.ts）不算他让派，也不为它弹卡片：请分支告诉他，要派得自己打一句。说停、说不派的照算。
 *  - 他在「项目设置」里打开了“分支自己定”的（kidsFree，没开过就是关着）：他没提的时候，分支也能派，见 Word 的 free；客气地问的不再弹卡片。
 *
 * 以分支读到的最后一句为准，一句话只管一件活：之后他又说了别的、交付了、停过了，就到此为止。他叫停、说不要派了，当场算，不用等分支读到。
 */
import { speaks } from './asks.js'
import { CAP_CHOICES, capOf, reallyMost } from './capacity.js'
import { clausesOf, KIDS_UNSAID, kidsAsked, kidsCalledOff, kidsRefused, kidsReply, madeOf, type Clause, type KidsAsk, type Whose } from './consent.js'
import { typedByOwner } from './drafts.js'
import { waitingIn } from './kid-blocked.js'
import { kidsFreeText, pilesOf } from './kids-guide.js'
import { log } from './log.js'
import { quotedIn } from './orchestrate.js'
import { answerKind, pluginNote } from './quick.js'
import { humanMessages, KID_TOOL, RELAY_PREFIX, standing, TASK_PREFIX, voidedIn, type Said, type ThreadsService } from './service.js'
import { guessedIn, type Given } from './suggest.js'
import { TYPE_IT } from './util.js'
import type { AskItem, HostAgent, HostSession, KidCard, ThreadProject, ThreadRecord } from './types.js'

/** 不让派时说给分支听的。不念用户的话，也不教它怎么要到许可：派不派由用户定，不由它问。 */
const NO_KIDS = '没派：现在不能派帮手。这些活你自己做；有要用户定的事，照平常的办法问，不要问他派不派帮手，也不要换个说法再试'
/** 已经派够了还来。working：派出去的还在做。 */
const ENOUGH = (count: number, working: boolean): string => `没派：这件活最多派 ${count} 个帮手，已经派够了，不要再试。${working
  ? '那几个正在做，不能再给它们加活。没交出去的归你自己做完；和它们改同一批文件的，先不动，等它们的结果都回来了再做。'
  : '剩下的你自己做完。'}`
/** 他刚让派、不用问他的，接在他那句后面：派之前就知道最多几个，才会先分堆。only：他自己说了几个。 */
const PLAN = (count: number, only: boolean): string => `（插件提示，不是用户说的）这件活最多派 ${count} 个帮手${only ? '，是他说的数' : ''}。${pilesOf(count, !only)}他说了怎么分的，在这个数里照他说的分。`
/** 他答了卡片以后，接在他那条后面告诉分支的。 */
const GO = (count: number, only: boolean): string => `（插件提示，不是用户说的）这件活可以派帮手，最多 ${count} 个。${pilesOf(count, !only)}`
const SELF = '（插件提示，不是用户说的）这件活不派帮手，你自己做。'
/** 卡片还摆着，它却要先干别的（他在看到卡片之前又说了一句、手上还有帮手在做）。 */
const MEANWHILE = '（插件提示，不是用户说的）派帮手的事插件正在问用户，等他答了再说，你不用问。先办手上别的事；他答了会告诉你能派几个。'
/** 他要派，可那一句是照灰字原样发的：不声不响自己做，他会以为派了。 */
const SAY_IT = '（插件提示，不是用户说的）他这句里说到派子 Agent，可这一句是照输入框里的灰字原样发的，是模型替他猜的，不算他让派：现在不派，这件活你自己做。先用一句话告诉他：要派的话，' + TYPE_IT + '。'
/** 没能把这一轮停在卡片那里（DSH 的接口变了）：请它自己停。 */
const HOLD = '（插件提示，不是用户说的）派帮手的事插件正在问用户，卡片已经在他那里。这一轮先什么都不做，说一句等他定，就结束。'

/** 没说派几个时，「项目设置」里能选的几档。加一档只改这里。 */
const UNSAID_CHOICES: readonly number[] = [1, 2, 3, 5, 8, 12, 16]
/** 这个项目现在能选到几：分支自己也占一个位置，比同时干活的上限至少少一个。 */
export const unsaidChoices = (project: Pick<ThreadProject, 'maxAgents'>): number[] => UNSAID_CHOICES.filter(n => n < capOf(project))
/** 他让派、又没说几个时，这个项目最多派几个：他选的，没选过就是 3。上限后来调低、放不下他选的那个了，用放得下的最大一档；选的那个数还留着，上限调回去又是它。 */
export const unsaidOf = (project: Pick<ThreadProject, 'maxAgents' | 'kidsUnsaid'>): number => unsaidChoices(project).filter(n => n <= (project.kidsUnsaid ?? KIDS_UNSAID)).at(-1) ?? KIDS_UNSAID

type Event = { type: string; time?: number; data?: any }
type Message = { id?: string; content?: Array<{ type?: string; text?: string }>; source?: { kind?: string; rpcId?: string } }
/**
 * 他说过的、管着派不派的那一句。most：最多几个，他说了的照他说的，没说的照项目里定的。from：在对话记录里的位置，派了几个从这里数起；at、time：从哪一刻起算数（他点头的那种，是点头的时候）。
 * nod：客气地问的，要他在卡片上点头才算；打开了“分支自己定”的不用。
 * free：他没让派，是“分支自己定”放行的。一样从他最近说的那句数起：他说一句，最多派 most 个，派完就没有了；一句都没说过的（他点了“开始”的、审查的），从派活的那条任务书数起。
 */
interface Word { id: string; ask: KidsAsk; most: number; from: number; at: number; time?: number; said?: Said; relayed: boolean; card?: KidCard; nod?: true; free?: true }
/** 他答了卡片：点的、打字答的。count 是让派几个；没有的是“上限调高了”，要再看放不放得下。 */
interface Answer { at: number; rpc: string; how: 'click' | 'typed'; count?: number }

/** 是哪一次调用的结果；不是结果就是空的。 */
const resultOf = (e: Event): string => e.type === 'tool/result' ? String(e.data?.message?.toolCallId ?? '') : ''
const textOf = (m: Message): string => (m.content ?? []).map(c => c.text ?? '').join('\n')
/** 他在输入框里、提问卡片上发的（drafts.ts）。 */
const typedHere = (m: Message): boolean => typedByOwner(m.source)
/** 他这一条切成的半句。noted 是这个对话登记的（分支的、或中控所在的项目的）：那几条里 > 开头的行是抄来的。 */
const saidBy = (m: Message, noted: readonly string[] | undefined): Clause[] => clausesOf(textOf(m), madeOf(m.source?.rpcId, noted))
/** 刚到的这条（还没进对话记录）是不是照灰字原样发的。 */
const guessedNow = (events: readonly Event[], m: Message, holder: Given): boolean => guessedIn(events, holder)(m.source?.rpcId, textOf(m))
/** 他这条是不是要派、派几个；照灰字原样发的，要也不算。 */
const asked = (m: Said, whose: Whose): KidsAsk | undefined => m.guessed ? undefined : kidsAsked(m.clauses, whose)
/** 中控照他的话开分支、传话的那条，开头一行里插件写的“用户原话”；别的都是空的。只看这一行：后面是中控自己写的，写什么都不算。 */
export function relayLine(e: Event): string {
  if (e.type !== 'user/message' || e.data?.source?.kind === 'user' || !Array.isArray(e.data?.content)) return ''
  const block = (e.data.content as Array<{ text?: unknown } | null>).map(c => String(c?.text ?? '')).find(x => x.startsWith(RELAY_PREFIX + '用户原话') || x.startsWith(TASK_PREFIX + '用户原话'))
  return block?.split('\n')[0] ?? ''
}

export class KidPermit {
  /** 放行了、对话记录里还没有结果的那几次派帮手：分支的对话编号 → 哪一次调用、放行时记录有多长。 */
  private readonly sending = new Map<string, Map<string, number>>()
  constructor(private readonly service: ThreadsService) {}

  /**
   * 分支要派一个帮手（守门时问，见 dispatch.ts）：用户让不让派、数还够不够。不让的给出说给分支听的那句。
   * 放行的当场占一个数：一条消息里能并排派十个，前面的还没起来后面的就来问了。之后没派成的（别的关口没放、DSH 没起成）用 failed 还回来；
   * 派成了的照对话记录数，DSH 重启以后也不会从头数。中间不能有等待，不然并排问的几个会都看到同一个数。
   * 只管用户答应了几个；项目现在还有没有空位不在这里看，也不为这个再弹卡片。
   */
  mayDispatch(agent: HostAgent, callId: string): { ok: true } | { ok: false; reason: string } {
    const t = this.service.threadOfSession(agent.id), word = t ? this.word(agent, t) : '不是分支'
    const count = typeof word === 'string' ? 0 : word.card ? word.card.count ?? 0 : word.nod ? 0 : word.most
    if (typeof word === 'string' || !count) {
      log.info('派帮手', `${t?.name ?? agent.id}：没放行，${typeof word === 'string' ? word : word.card?.count === 0 ? '他选了不派' : '还没等到他点头'}`)
      return { ok: false, reason: NO_KIDS }
    }
    const events = this.service.agentEvents(agent), held = new Map([...this.sending.get(agent.id) ?? []].filter(([id, since]) => id !== callId && since > word.from && !events.slice(since).some(e => resultOf(e) === id)))
    // 自己定的：上一句派出去、还没回来的也占着数，他中途问一句“做到哪了”，不能就又多出一批
    const live = this.service.kids.out(t!), out = live.length + waitingIn(t!).length, own = held.size + this.sent(agent, word), before = live.filter(kid => (this.service.agentEvents(kid)[0]?.time ?? Infinity) < (word.time ?? 0)).length
    const sent = word.free ? Math.max(own + before, out) : own, ok = sent < count
    if (ok) held.set(callId, events.length)
    this.sending.set(agent.id, held)
    if (ok) return { ok }
    log.info('派帮手', `${t!.name}：没放行，已经派了 ${sent} 个，最多 ${count} 个`)
    return { ok, reason: ENOUGH(count, out > 0 || held.size > 0) }
  }
  /** 打开了“分支自己定”的，分支的系统提示旁边挂着的那一段；关着的是空的。 */
  section(agentId: string | undefined): string {
    const t = agentId ? this.service.threadOfSession(agentId) : undefined, project = t && this.service.projects.get(t.projectId)
    return project?.kidsFree ? kidsFreeText(unsaidOf(project)) : ''
  }
  /** 照对话记录，从这句话起派成了几个。 */
  private sent(agent: HostAgent, { from }: Word): number {
    const open = new Set<string>(); let n = 0
    for (const e of this.service.agentEvents(agent).slice(from)) {
      if (e.type === 'tool/call' && e.data?.name === KID_TOOL) open.add(String(e.data.callId))
      else if (open.delete(resultOf(e)) && !e.data.message.isError) n++
    }
    return n
  }
  /** 放行了却没派成的那一次：占的数还回来。 */
  failed(agent: HostAgent, callId: string): void { this.sending.get(agent.id)?.delete(callId) }

  /**
   * 管着派不派的是他哪一句，现在还算不算数；不算数的给出原因（只记日志）。claimed 是这一步刚领到、还没进对话记录的几条。
   * 他说过的每一句都有个位置：在这里打的，是分支读到它的时候（只改错字的，算原来那时候）；在中控打的，是第一次转到这里的时候，之后再转一遍不算他又说了；
   * 点了头的，是点头的时候。最后的那一句说了算，它没要就是没有。
   */
  private word(agent: HostAgent, t: ThreadRecord, claimed: readonly Message[] = []): Word | string {
    const { service } = this, project = service.projects.get(t.projectId), cards = t.kidCards ?? [], whose = { names: [t.name, t.title || ''], others: service.otherNames(t) }
    const events: Event[] = [...service.agentEvents(agent), ...claimed.map(data => ({ type: 'user/message', time: Date.now(), data }))], places = new Map<string, number>()
    events.forEach((e, i) => { const rpc = e.type === 'user/message' ? e.data?.source?.rpcId : undefined; if (rpc !== undefined && !places.has(rpc)) places.set(rpc, i) })
    const place = (rpc: string | undefined): number => places.get(rpc ?? '') ?? -1
    // 只记位置和怎么看，最后的那句才真去看：对话长了，一句句都看一遍很慢
    let last: { from: number; at: number; id: string; said?: Said; relayed: boolean; ask: () => KidsAsk | undefined } | undefined
    const put = (from: number, said?: Said, ask: () => KidsAsk | undefined = () => undefined, relayed = false): void => {
      const id = said ? said.edit?.id ?? said.id : '', at = Math.max(from, ...cards.filter(c => c.word === id && c.count).map(c => place(c.answer)))
      if (!last || at > last.at || (at === last.at && ask())) last = { from, at, id, relayed, ask, ...said ? { said } : {} }
    }

    const own = humanMessages({ session: { snapshotEvents: () => events } as unknown as HostSession }, t.edits, t.noted, t), read = new Set(own.map(m => m.rpc)), answers = new Set(cards.map(c => c.answer))
    for (const m of own) {
      // 点出来的、答派不派那张卡片的，不是他又说了一句
      if (t.clicked?.includes(m.rpc) || answers.has(m.rpc)) continue
      if (!m.gone) put(place((m.edit ? this.since(own, m, asked(m, whose), whose).from : m)?.rpc ?? m.rpc), m, () => asked(m, whose))
      // 改掉了、改后的还没读到的：原来那句已经不算，占着它的位置，不能让更早的一句又活过来
      else if (!t.edits?.some(e => voidedIn([e]).some(id => id === m.id || id === m.rpc) && read.has(e.sent.at(-1)!.rpc))) put(place(m.rpc))
    }

    const room = project && service.coordinatorSession(project), told = room ? humanMessages({ session: room }, project.edits, project.noted, project) : [], first = new Map<NonNullable<ThreadRecord['orders']>[number], number>()
    events.forEach((e, i) => {
      const line = relayLine(e), quotes = line ? quotedIn(line, t.orders ?? []) : [], orders = (t.orders ?? []).filter(o => quotes.includes(o.quote))
      // 转来的话在登记里对不上了（他改掉了、太早的）：当他说了别的
      if (line && !orders.length) put(i)
      for (const o of orders) if (!first.has(o)) first.set(o, i)
    })
    for (const m of told) {
      const ids = [m.id, ...m.edit ? voidedIn([m.edit]) : []], orders = m.gone ? [] : [...first.keys()].filter(o => ids.includes(o.messageId))
      if (!orders.length) continue
      const ask = this.askedThere(t, project!, room!, m, ids, whose), { time } = this.since(told, m, ask, { ...whose, relayed: 'only' })
      // 他后来才改成要派的：改了以后又转过来的才算
      const valid = orders.filter(o => !ask || time === undefined || Date.parse(o.at) >= time)
      put(Math.min(...(valid.length ? valid : orders).map(o => first.get(o)!)), m, () => valid.length ? ask : undefined, true)
      for (const o of orders) first.delete(o)
    }
    for (const at of first.values()) put(at) // 找不到他原来那句的（中控的对话没打开）

    const ask = last?.said && last.ask(), free = !ask && project?.kidsFree === true
    if (!ask && !free) return '他最后说的那句没有让派'
    // 他一句都没说过的（他点了“开始”的、审查的），从派活的那条任务书数起；中控转来的话对不上是他哪一句的，拿不准，不派
    const task = last ? -1 : events.findIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'agent-message' && speaks(e.data))
    if (last ? !last.said : task < 0) return '他没让派，也找不到这件活是从哪里开的头'
    // 没说几个的，每次都照项目现在定的算：派到一半他改了，当场就按新的，已经派出去的不动。摆过卡片的照卡片上写的那个数：他点的是那一个
    const { from, at, id, said, relayed } = last ?? { from: task, at: task, id: '', said: undefined, relayed: false }, time = events[at]?.time, now = ask?.count ?? unsaidOf(project ?? {}), card = ask && [...cards].reverse().find(c => c.word === id && (c.want === now || (!ask.named && c.unsaid)) && (ask.wish || c.over))
    const word: Word = { id, ask: ask ?? { named: false }, most: card?.want ?? now, from, at, relayed, ...said ? { said } : {}, ...time === undefined ? {} : { time }, ...card ? { card } : {}, ...ask?.wish && !project?.kidsFree ? { nod: true } : {}, ...free ? { free } : {} }
    if (t.kidsEndedAt !== undefined && !(time !== undefined && time > t.kidsEndedAt)) return '那件活已经交付了，或者停过了'
    // 他叫停、说不要派了：点出来的、还没读到的、在中控说的都算。在中控说的那句要派，从他说的时候往后看，不等分支读到
    const since = relayed && !card?.count ? said?.time : time, coordinator = project && service.ctx.agents.get(project.coordinatorSessionId)
    const later = [
      ...own.filter(m => !m.gone && m !== said && !answers.has(m.rpc) && place(m.rpc) > at).map(m => m.clauses), ...this.unread(agent, t.noted),
      ...told.filter(m => !m.gone && m !== said && since !== undefined && (m.time ?? 0) > since).map(m => m.clauses), ...this.unread(coordinator, project?.noted),
      ...free && said ? [said.clauses] : [],
    ]
    if (later.some(clauses => kidsCalledOff(clauses, whose))) return '他后来叫停了，或者说了不要派'
    if (!free) return word
    // 下面只管分支自己定的。到点的提醒这类开的一轮，没有谁跟它说话、给它派活；被别的分支问话叫起来的一轮只许说话：都不派
    if (service.asks.quietIn(agent) || !events.slice(Math.max(0, events.findLastIndex(e => e.type === 'turn/start'))).some(e => e.type === 'user/message' && speaks(e.data))) return '他没让派，这一轮也不是谁跟它说话才开的'
    // 他说过不派的，这件活一直不派，后面又说了别的也一样，直到他又让派。一件活从上一次交付、停下以后算起，头一件从它的第一句话算起；中控转来的，从他说的那一刻算起
    const mine = new Set((t.orders ?? []).map(o => o.messageId)), toHere = (m: Said): boolean => [m.id, ...m.edit ? voidedIn([m.edit]) : []].some(x => mine.has(x)), when = (m: Said): number => m.time ?? 0
    const start = Math.min(said ? when(said) : Infinity, t.kidsEndedAt !== undefined ? t.kidsEndedAt + 1 : Math.min(time ?? 0, ...own.map(when), ...told.filter(toHere).map(when)))
    const spoken = [
      ...own.filter(m => !m.gone && !answers.has(m.rpc)).map(m => ({ time: when(m), no: () => kidsRefused(m.clauses, whose), yes: () => !t.clicked?.includes(m.rpc) && Boolean(asked(m, whose)) })),
      ...told.filter(m => !m.gone).map(m => ({ time: when(m), no: () => kidsRefused(m.clauses, whose), yes: () => toHere(m) && Boolean(asked(m, { ...whose, relayed: 'only' })) })),
      ...cards.filter(c => c.count !== undefined).map(c => ({ time: events[place(c.answer)]?.time ?? 0, no: () => c.count === 0, yes: () => true })),
    ].filter(x => x.time >= start).sort((x, y) => y.time - x.time)
    return spoken.find(x => x.no() || x.yes())?.no() ? '他说过这件活不派' : word
  }
  /** 这么要求（或没要求）是从哪一句起的：只改错字的，算原来那句。 */
  private since(all: readonly Said[], m: Said, ask: KidsAsk | undefined, whose: Whose): ReturnType<typeof standing> {
    return standing(all, m, (raw, made) => Boolean(kidsAsked(clausesOf(raw, made), whose)) === Boolean(ask))
  }
  /** 收件箱里还没读到的、他亲手打的话。 */
  private unread(agent: HostAgent | undefined, noted: readonly string[] | undefined): Clause[][] {
    const inbox = (agent as unknown as { inbox?: { nextStep?: readonly Message[]; nextTurn?: readonly Message[] } } | undefined)?.inbox
    return [...inbox?.nextStep ?? [], ...inbox?.nextTurn ?? []].filter(typedHere).map(m => saidBy(m, noted))
  }
  /**
   * 他在中控说的这句，是不是让这个分支派。只转给了它的，说的就是它。同一句话给了几个分支的，多半说的是开几个分支：
   * 要点了名，或者中控摘给各个分支的原话里，只有摘给它的那一段在要（“开一个分支改导航，派 3 个 agent；再开一个改文案”）。
   */
  private askedThere(t: ThreadRecord, project: ThreadProject, room: HostSession, m: Said, ids: readonly string[], whose: Whose): KidsAsk | undefined {
    const only = asked(m, { ...whose, relayed: 'only' })
    if (!only) return undefined
    const events = (room as unknown as { snapshotEvents(): readonly Event[] }).snapshotEvents(), mine = (o: { messageId: string }): boolean => ids.includes(o.messageId)
    const quotes = this.service.threadsOf(project.id).filter(x => x.id !== t.id && x.orders?.some(mine)).map(x => x.orders!.filter(mine).map(o => o.quote).join('\n'))
    // 中控一口气开几个的：第一个已经开工了，后面的还没登记。照它那一步里写好的看
    const from = events.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === m.rpc) + 1, next = events.findIndex((e, i) => i >= from && e.type === 'user/message' && typedHere(e.data))
    const making = events.slice(from, next < 0 ? undefined : next).filter(e => e.type === 'assistant/message').map(e => ((e.data?.message?.content ?? []) as Array<{ type?: string; name?: string; arguments?: string }>).filter(c => c.type === 'tool-call' && c.name === 'thread_create'))
    const batch = making.filter(calls => calls.length > 1).flat().map((c) => { try { return String((JSON.parse(String(c.arguments)) as { quote?: unknown }).quote ?? '') } catch { return '' } })
    if (!quotes.length && !batch.length) return only
    const asks = (quote: string): KidsAsk | undefined => kidsAsked(clausesOf(quote), { ...whose, relayed: 'only' }), own = asks((t.orders ?? []).filter(mine).map(o => o.quote).join('\n'))
    return kidsAsked(m.clauses, { ...whose, relayed: 'shared' }) ?? (own && !quotes.some(asks) && batch.filter(asks).length <= 1 ? own : undefined)
  }

  // ---------- 弹卡片 ----------

  /** 还摆着的那一张：他看得到、还没答。 */
  private showing(t: ThreadRecord): KidCard | undefined { return t.kidCards?.find(c => !c.answer && t.status === 'waiting-user' && t.pendingQuestion?.at === c.at) }

  /**
   * 这一步领到的话里，哪条是在答派不派那张卡片。要在 beforeStep 把问题收走之前看（hooks.ts）。
   * keep：都是他看到卡片之前就发的、又没说到派不派的话：卡片留着，先办那几句。自己不抛错：看不出来就当都不是在答它。
   */
  heard(agent: HostAgent, messages: readonly Message[]): { answers: Answer[]; keep: boolean } {
    try { return this.answersIn(agent, messages) } catch (error) { log.error('派帮手', '没能看出他是不是在答派不派', error, { 会话: agent.id }); return { answers: [], keep: false } }
  }
  private answersIn(agent: HostAgent, messages: readonly Message[]): { answers: Answer[]; keep: boolean } {
    const t = this.service.threadOfSession(agent.id), card = t && this.showing(t), said = messages.filter(typedHere)
    if (!t?.kidCards || !said.length) return { answers: [], keep: false }
    const answers: Answer[] = [], whose = { names: [t.name, t.title || ''], others: this.service.otherNames(t) }
    let keep = Boolean(card) && !messages.some(m => relayLine({ type: 'user/message', data: m }))
    for (const m of said) {
      const rpc = m.source!.rpcId!, at = this.service.cardOf(t, m), clauses = saidBy(m, t.noted)
      const on = at === undefined ? card : t.kidCards.find(c => c.at === at && !c.answer), kind = answerKind(m, this.service.arrivalOf(agent.id, m))
      if (kind !== 'early' || kidsAsked(clauses, whose) || kidsCalledOff(clauses, whose)) keep = false
      if (!on || (at === undefined && kind !== 'answer')) continue
      const pick = t.clicked?.includes(rpc) ? on.picks.find(p => p.label === textOf(m).trim()) ?? { count: 0 } : undefined
      if (pick) { answers.push({ at: on.at, rpc, how: 'click', ...pick.count === undefined ? {} : { count: pick.count } }); continue }
      // 又明白地要了、或者换了个问法：是新的一句，不是在答这一张
      if (kidsAsked(clauses, whose)) continue
      const first = on.picks[0], count = kidsReply(clauses, first.count ?? -1)
      // 照灰字原样发的：说不派算，点头不算
      if (count !== 0 && guessedNow(this.service.agentEvents(agent), m, t)) continue
      answers.push({ at: on.at, rpc, how: 'typed', ...count === -1 || (on.over && /(?:调|改|设|弄|加)[^，。]{0,3}(?:高|大|好|完|过)?了|有空位了|放得下了/.test(clauses.map(c => c.text).join(''))) ? {} : { count } })
    }
    return { answers, keep }
  }

  /**
   * 分支读到了他的话（beforeStep 之后，hooks.ts）：答了卡片的记下来；要他点头的、放不下的，弹卡片。
   * notes 是接在他的话后面告诉分支的；stop：这一轮停在卡片这里。自己不抛错：弹不成就当没有许可，分支自己做。
   */
  async read(agent: HostAgent, messages: readonly Message[], { answers, keep }: ReturnType<KidPermit['heard']>): Promise<{ notes: unknown[]; stop: boolean }> {
    const { service } = this, nothing = { notes: [], stop: false }
    let t = service.threadOfSession(agent.id)
    if (!t || !messages.some(m => typedHere(m) || relayLine({ type: 'user/message', data: m }))) return nothing
    try {
      const project = service.projects.get(t.projectId)
      if (!project) return nothing
      if (keep) return { notes: [pluginNote(MEANWHILE, '在问用户派不派帮手')], stop: false }
      if (answers.length) t = await service.updateThread(t.id, cur => ({ ...cur, kidCards: cur.kidCards?.map((c) => { const a = answers.find(x => x.at === c.at); return a ? { ...c, answer: a.rpc, how: a.how, ...a.count === undefined ? {} : { count: a.count } } : c }) }))
      const word = this.word(agent, t, messages), card = typeof word === 'string' ? undefined : word.card, showing = this.showing(t)
      // 他换了别的说法、已经不用问了的那张：收走
      if (showing && showing !== card) t = await service.updateThread(t.id, cur => ({ ...cur, status: cur.askedFrom ?? 'working', pendingQuestion: undefined }))
      if (typeof word === 'string') return this.unsaid(agent, t, project, messages) ? { ...nothing, notes: [pluginNote(SAY_IT, '派子 Agent 要他自己打一句')] } : nothing
      // 他没让派，分支自己定：平常不用说（该知道的挂在上下文里，见 section）。他照灰字发了要派的，说一次最多几个：那句里写的数不算
      if (word.free) return this.unsaid(agent, t, project, messages) ? this.plan(Math.min(word.most, service.dispatch.room(project) || word.most), false) : nothing
      // 还有帮手没做完的，不能把这一轮停掉：停了，它们的结果就没人收了。卡片照样摆出来，它接着等帮手；他答了，再开一轮就看到
      const busy = service.kids.out(t).length > 0
      // 问的还是这句（他只改了错字）：卡片接着摆着
      if (card && showing === card) return { notes: [], stop: !busy }
      if (card?.count !== undefined) return { ...nothing, notes: answers.some(a => a.at === card.at) ? [pluginNote(card.count ? GO(card.count, word.ask.named) : SELF, card.count ? `可以派 ${card.count} 个帮手` : '不派帮手')] : [] }

      // 还没问过的，和答了“上限调高了”的（answer 有、count 没有）：现在放得下几个
      const room = service.dispatch.room(project), want = word.ask.named ? word.most : Math.min(word.most, room || word.most), over = want > room, again = Boolean(card?.answer), fresh = word.relayed ? word.from >= service.agentEvents(agent).length : messages.some(m => m.source?.rpcId === word.said?.rpc)
      if (again && !over) {
        t = await service.updateThread(t.id, cur => ({ ...cur, kidCards: cur.kidCards?.map(c => c.at === card!.at ? { ...c, count: want } : c) }))
        return { ...nothing, notes: [pluginNote(GO(want, word.ask.named), `可以派 ${want} 个帮手`)] }
      }
      // 不用他点头、又放得下的，不用问，只在刚读到这句的这一步告诉分支最多几个、怎么分（已经派过的是他改了那句的错字，不再说）；
      // 更早的一句明白话，当时放得下，不为后来的情况补弹一张（守门时会说）
      if (!word.nod && !(over && (again || fresh))) return fresh && !this.sent(agent, word) ? this.plan(want, word.ask.named) : nothing
      const { item, picks } = this.card(project, word, want, room, over, again)
      await service.ask(t.sessionId!, agent.id, [item], true)
      const at = service.threads.get(t.id)?.pendingQuestion?.at
      if (at === undefined) return nothing
      await service.updateThread(t.id, cur => ({ ...cur, kidCards: [...cur.kidCards ?? [], { at, word: word.id, want: word.most, picks, ...over ? { over: true as const } : {}, ...word.ask.named ? {} : { unsaid: true as const } }].slice(-12) }))
      log.info('派帮手', `${t.name}：${over ? `要 ${want} 个，放得下 ${room} 个` : `客气地问能不能派 ${want} 个`}，弹卡片问他`)
      if (!busy) return { notes: [], stop: true }
      service.justAsked.delete(agent.id)
      return { notes: [pluginNote(MEANWHILE, '在问用户派不派帮手')], stop: false }
    } catch (error) { log.error('派帮手', '没能问用户派不派，当他没让派', error, { 会话: agent.id }); return nothing }
  }

  /** 告诉分支最多派几个、怎么分堆，这一轮照走。 */
  private plan(count: number, only: boolean): { notes: unknown[]; stop: boolean } { return { notes: [pluginNote(PLAN(count, only), `最多派 ${count} 个帮手`)], stop: false } }

  /** 这一步领到的话里有没有要派的，只因为是照灰字原样发的才不算。 */
  private unsaid(agent: HostAgent, t: ThreadRecord, project: ThreadProject, messages: readonly Message[]): boolean {
    const whose = { names: [t.name, t.title || ''], others: this.service.otherNames(t) }
    return messages.some((m) => {
      if (typedHere(m)) return guessedNow(this.service.agentEvents(agent), m, t) && Boolean(kidsAsked(saidBy(m, t.noted), whose))
      const line = relayLine({ type: 'user/message', data: m }), room = line && this.service.coordinatorSession(project), quotes = room ? quotedIn(line, t.orders ?? []) : [], orders = (t.orders ?? []).filter(o => quotes.includes(o.quote))
      return Boolean(room) && humanMessages({ session: room as HostSession }, project.edits, project.noted, project).some(x => x.guessed && orders.some(o => o.messageId === x.id) && Boolean(kidsAsked(x.clauses, { ...whose, relayed: 'only' })))
    })
  }

  /** 卡片上写什么、每个选项点了是什么意思。末尾带着他那句话的前几个字：排着几条消息时，看得出问的是哪一条。 */
  private card(project: ThreadProject, word: Word, want: number, room: number, over: boolean, again: boolean): { item: AskItem; picks: KidCard['picks'] } {
    const line = (word.said?.clauses ?? []).map(c => c.raw).join('').replace(/\s+/g, ' ').trim(), about = `\n说的是你${word.relayed ? '在中控的' : ''}这条：“${/^.{36}/.test(line) ? line.slice(0, 36).replace(/[\w.-]+$/, '').trimEnd() + '…' : line}”`, none = { label: '不派，它自己做', count: 0 }
    if (!over) return this.choices(`要这个分支派 ${want} 个子 Agent 一起做吗？${about}`, [{ label: `派 ${want} 个`, count: want }, none])
    const limits = this.service.hostLimit.limits(project), most = reallyMost(limits), alone = want + 1 > most
    const now = `${again ? '还是放不下。' : ''}要派 ${want} 个子 Agent，${room ? `现在只放得下 ${room} 个` : '现在一个也放不下'}：${most < capOf(project) ? `DSH 现在最多只让 ${most} 个 Agent 一起干活` : `这个项目同时最多 ${most} 个 Agent 在干活`}，分支自己也算一个。怎么办？${about}`
    return this.choices(now, [
      ...room ? [{ label: `先派放得下的 ${room} 个`, count: room }] : [],
      // 调到顶也放不下的，不请他去调
      ...want + 1 <= Math.max(...CAP_CHOICES) ? [{ label: alone ? `上限调高了，派 ${want} 个` : `有空位了，派 ${want} 个`, description: `先去「项目设置 → 通用」把“这个项目同时最多几个 Agent 在干活”调高${alone ? '' : '，或者等别的分支、帮手做完'}，再回来点这个` }] : [],
      none,
    ])
  }
  private choices(question: string, all: Array<{ label: string; description?: string; count?: number }>): { item: AskItem; picks: KidCard['picks'] } {
    return { item: { question, options: all.map(({ label, description }) => ({ label, ...description ? { description } : {} })) }, picks: all.map(({ label, count }) => ({ label, ...count === undefined ? {} : { count } })) }
  }

  /**
   * 这一轮停在卡片这里，不调模型。DSH 里一步被拒绝时，那一步领到的话不会进对话记录，所以先替它记进去，和 DSH 自己开一步时记的一样；
   * 不然他的话就没了，分支以后也看不到。一句都没记进去的（DSH 的接口变了）返回要接着给分支看的一句，请它自己停。
   */
  leave(agent: HostAgent, messages: readonly unknown[]): unknown {
    let written = 0
    try {
      const session = agent.session as unknown as { append?(type: string, data: unknown, options: unknown): unknown }
      // 头一步还没走过的对话（中控照他的话刚开的分支）不能由插件先写：DSH 要求第一条是它自己的系统提示，不然再走一轮，这个对话就再也打不开。照走这一步，让它说一句等他定
      if (!this.service.agentEvents(agent).some(e => e.type === 'system/message' || e.type === 'user/message')) return pluginNote(HOLD, '在问用户派不派帮手')
      if (typeof session.append !== 'function') throw new Error('会话上没有 append')
      for (const m of messages) { session.append('user/message', m, { surfaceOp: 'append' }); written++ }
    } catch (error) { log.error('派帮手', `弹了卡片，他的话没能记进对话（${messages.length} 条里记了 ${written} 条）`, error, { 会话: agent.id }) }
    return written ? undefined : pluginNote(HOLD, '在问用户派不派帮手')
  }

  /** 这条刚到的话会不会弹卡片：会的不另外先回一句，免得先答应下来。 */
  willAsk(agent: HostAgent, m: Message): boolean {
    const t = this.service.threadOfSession(agent.id), project = t && this.service.projects.get(t.projectId)
    const ask = project && typedHere(m) && !guessedNow(this.service.agentEvents(agent), m, t!) ? kidsAsked(saidBy(m, t!.noted), { names: [t!.name, t!.title || ''], others: this.service.otherNames(t!) }) : undefined
    return Boolean(ask && ((ask.wish && !project!.kidsFree) || (ask.count ?? 0) > this.service.dispatch.room(project!)))
  }
}
