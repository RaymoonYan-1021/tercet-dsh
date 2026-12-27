/**
 * 确认卡片：模型要办的几件要紧的事（confirm-acts.ts 里列着），用户的原话核对过了也不当场办，插件先摆一张卡片，他点了才办。
 * 前面核对原话靠认字，他贴进输入框的话里引着别人的字，总有认错的时候；这一道不认字，只认他在这张卡片上点的那一下。
 *
 *  1. 模型叫工具、原话核对过了：ask 摆一张，记在登记里（confirms）。同一件事只有一张；
 *  2. **什么算他点了，只有 click 这一处**。走到那里的只有界面的 confirm 接口（routes.ts），认登记里还摆着的那个编号、那两个选项。点的这一下不进对话：没有消息，也没有消息编号。
 *     所以他打的字、照灰字发的、草稿卡片底部点的、模型自己写的一模一样的卡片、别的卡片，都到不了这里；反过来，这一下也没法被拿去当别的事的凭据。
 *     他点的确实是他看清了的那个按钮，由界面守着（client.js 的 useSure）。DSH 开了分享时，来客的请求在 DSH 那边就挡下了（插件登记的接口只给主人，来客一律 403）；
 *  3. 点了“办”，到真的动手之前还有一段：要紧的先等 graceMs，这期间卡片上写着“正在删……”和“撤销”，再排队等项目的锁（写回的锁在 runWriteback 里，靠 gate 接上）。这一段里卡片照样算摆着：
 *     他按撤销、情况变了、他改掉那句话，当场作废；**他又发了任何一句话（spoke），不管说的是什么，这一下先不算**，卡片留着，还要办他再点。等到锁也不办。过了 acting 那一步才收不回来；
 *  4. 摆着的时候情况变了（lapsed、worked、gone、settled）、他说先不要了（heard）、他把那句话改掉了（edited）：作废，写明为什么。说的那个分支改了名，换一张新的重摆，编号也换。
 *     一张了结以后，在那之前说的话不能再拿来摆一张一样的（confirmedAt、directRevokedAt、用掉的原话）。
 * 中控要办的摆在中控的对话里，分支要办的摆在分支自己的对话里。分支为它停着的，答了就叫回来接着做；中控不停，他这句话里别的事接着办。
 */
import { createHash, randomUUID } from 'node:crypto'
import { ACTS, DIRECT_ON, haltsOn, inOwn, pendingOf, SELF, stateOf, type About, type Gate, type Result } from './confirm-acts.js'
import { clausesOf, givesUp, madeOf, takenBack } from './consent.js'
import { typedByOwner } from './drafts.js'
import { log } from './log.js'
import { calledName, fullName } from './names.js'
import { pluginNote } from './quick.js'
import { asksFor, heldFrom, UserFacingError, type ThreadsService } from './service.js'
import { eventsOf } from './session-usage.js'
import { frameSafe } from './tell.js'
import { plainWords } from './util.js'
import type { ConfirmAct, ConfirmAsk, ConfirmDoes, ConfirmDone, ConfirmLine, HostAgent, ThreadProject, ThreadRecord } from './types.js'

type Message = { id?: string; content?: unknown; source?: { kind?: string; rpcId?: string; principal?: unknown } }
/** 一张卡片说的是谁的事：哪个项目，要是某一个分支的，还有哪个分支。 */
interface Spot { project: ThreadProject; t?: ThreadRecord }
type Placed = Spot & { card: ConfirmAsk }
/** 一张卡片怎么了结的：answer 是他点的那个选项，why 是没让他点就作废的原因。 */
type End = { answer: string; why?: undefined } | { why: string; answer?: undefined }
type Holder = { confirms?: ConfirmAsk[]; confirmed?: ConfirmDone[]; confirmedAt?: Partial<Record<ConfirmAct, number>> }

/** 标题、他说的话最多写多长；一个对话里过去了的卡片最多留几张，同时最多摆几张。 */
const TITLE_MAX = 40, SAID_MAX = 40, KEPT = 40, OPEN_MAX = 8
/** 等项目锁最多等多久（写回、出包正占着）。 */
const LOCK_MS = 60_000
const NOTE = '（插件提示，不是用户说的）'
/** 工具回给模型的几句。 */
const CARD = '还没办：已经摆出卡片请用户确认，他点了插件会办。', NO_MORE = '不要再叫这个工具，不要再问他，也不要自己换别的办法去办。'
const ASKED = `${CARD}这一件到此为止：${NO_MORE}他这句话里别的事接着办；都办完了，说一句请他点卡片就行，卡片上写的不用再说一遍。`
const ASKED_STOPS = `${CARD}现在直接结束这一轮：${NO_MORE}他点了，插件会叫你接着做。`
const AGAIN = '还没办：这件事的卡片已经摆在用户面前，等他点。不要再叫这个工具，也不要自己换别的办法去办；他打字说“好”不算，用一句话请他点那张卡片就行。'
const TOO_MANY = `还没办：已经有 ${OPEN_MAX} 张卡片在等用户点，不再往上摆。用一句话请他先把前面几张点了。`
/** 分支为卡片停着，他答了以后叫它起来的那句；结果由 hand 跟在同一步里说。 */
const BACK = '你停下来等用户点的那张卡片，现在有结果了，写在下面插件的提示里。照它接着做。'
const GONE = '这张卡片已经答过，或者已经收走了', REWRITTEN = '卡片上写的刚变过，这一下没算。看清楚现在写的是什么，再点一次'

/** 标题是模型、分支起的：收拾成一行，方引号也换掉，它在卡片上就只是「」里的一个名字，冒充不了插件写的话。 */
const titled = (t: ThreadRecord): Pick<ThreadRecord, 'name' | 'title'> => ({ name: t.name, title: frameSafe(t.title || '', TITLE_MAX) })
/** 卡片、灰字里怎么叫它。有重名的（差个空格、句号的看着也一样）、标题里写着别的分支内部名字的，光看标题分不出是哪个，后面跟上它真的内部名字（和 names.ts 的 cardForOwner 一样）。 */
const shownName = (t: ThreadRecord, all: readonly ThreadRecord[]): string => calledName(titled(t)) + (all.some(o => o.id !== t.id && (plainWords(titled(o).title || o.name) === plainWords(titled(t).title || t.name) || (t.title || '').includes(o.name))) ? `（${t.name}）` : '')
/** 什么时候：今天、昨天，再早的写日子。 */
function when(iso: string): string {
  const d = new Date(iso), day = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), ago = Math.round((day(new Date()) - day(d)) / 86_400_000)
  return `${ago === 0 ? '今天' : ago === 1 ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}
/** 内容一样不一样。wrote 不写在卡片上、也不照它办，不算。 */
const sameDoes = (a: Pick<ConfirmAsk, 'does'>, b: Pick<ConfirmAsk, 'does'>): boolean => { const text = (x: unknown): string => JSON.stringify(x, (key, value) => key === 'wrote' ? undefined : value) ?? ''; return text(a.does) === text(b.does) }
/** 两张说的是不是同一件事：一个分支删不删、预算改多少、写不写回只有一件，目标也只有一个，内容变了就是他改口了；规矩、指令、要记的话，每条是每条的事。 */
const sameThing = (a: Pick<ConfirmAsk, 'act' | 'does'>, b: Pick<ConfirmAsk, 'act' | 'does'>): boolean => a.act === b.act && (a.act === 'remember' ? a.does?.note?.text === b.does?.note?.text : a.act === 'relax' || (a.act === 'settings' && !(a.does?.settings?.goal && b.does?.settings?.goal)) ? sameDoes(a, b) : true)
/** 一条消息里他自己打的那部分（引用行、代码块不算），连成一句：每半句自己带着标点，分了行的中间空一格，不另添字。 */
const hisPart = (text: string, made: boolean): string => clausesOf(text, made).map(c => c.raw.trim()).reduce((all, part) => all + (all && !/\p{P}$/u.test(all) ? ' ' : '') + part, '')
const without = <T extends Holder>(x: T, id: string): T => { const { confirms, ...rest } = x, left = confirms?.filter(c => c.id !== id); return (left?.length ? { ...rest, confirms: left } : rest) as T }

export class Confirms {
  /** 点了以后先等多久才动手（要紧的那几样）：看得见“正在删……”，来得及撤销。 */
  graceMs = 3000
  /** 他点了“办”、还没真的动手的：卡片作废时靠它当场不等了。 */
  private readonly clicked = new Map<string, AbortController>()
  /** 点了以后他又说了话、先没办的那几张 → 是哪一句。那一句只管停住，不再拿去认他说的是什么；中控、分支读到它时告诉一声。 */
  private readonly held = new Map<string, unknown>()
  /** 已经动手的：收不回来了，办的过程里自己引起的变化也不算“情况变了”。 */
  private readonly acting = new Set<string>()
  /** 他的话到收件箱、他点卡片，排同一个先后号：点之前就到了、只是还没读到的话，不能拿来收走他后来点的那张。只在内存里，重开以后两边都从头来。 */
  private seq = 0
  private readonly said = new Map<unknown, number>()
  private readonly tapped = new Map<string, number>()
  /** 上一张是什么时候摆的：同一毫秒里连着摆的，也分得出先后。 */
  private lastAt = 0
  constructor(private readonly service: ThreadsService) {}

  private about({ project, t, card }: Placed): About { return { service: this.service, project, card, ...t ? { t } : {}, name: t ? shownName(t, this.service.threadsOf(t.projectId)) : '', full: t ? fullName(titled(t)) : '' } }
  private find(id: string): Placed | undefined {
    const at = (x: Holder): ConfirmAsk | undefined => x.confirms?.find(c => c.id === id)
    for (const [, t] of this.service.threads.entries()) { const card = at(t), project = card && this.service.projects.get(t.projectId); if (card && project) return { project, t, card } }
    for (const [, project] of this.service.projects.entries()) { const card = at(project); if (card) return { project, card } }
    return undefined
  }
  /** 改这张卡片记在的那一份登记。 */
  private save({ project, t }: Spot, fn: <T extends Holder>(x: T) => T, patch: (t: ThreadRecord) => ThreadRecord = x => x): Promise<unknown> {
    return t ? this.service.updateThread(t.id, cur => patch(fn(cur))) : this.service.projects.update(project.id, fn)
  }

  /** 一样的卡片（同一件事、同样的内容）正摆着：不管他这次怎么说的都还是那一张，回给模型这句，不用再核对原话。没摆着是空的。 */
  again({ project, t }: Spot, act: ConfirmAct, does?: ConfirmDoes): string { return (t ?? project).confirms?.some(c => sameThing(c, { act, does }) && sameDoes(c, { does })) ? AGAIN : '' }

  /**
   * 原话核对过了（proof 是核对给的编号，spend 是这几句从此算用掉的）：摆一张卡片。返回说给模型听的。
   * 同一件事、内容不一样的（他改口了：不是 500 万，是 300 万），换成新的一张。
   */
  async ask(agent: HostAgent, spot: Spot, act: ConfirmAct, { proof, quote, does, spend = proof ? [proof] : [] }: { proof: string; quote: string; does?: ConfirmDoes; spend?: string[] }): Promise<string> {
    const { service } = this, { project, t } = spot, own = inOwn(act, t), stops = Boolean(ACTS[act].stops), said = t && !own ? await this.lastSaid(t) : undefined
    const card: ConfirmAsk = { id: randomUUID(), act, at: new Date(this.lastAt = Math.max(Date.now(), this.lastAt + 1)).toISOString(), proof, quote, ...does ? { does } : {}, ...said ? { said } : {} }
    let outcome = 'asked', old: string | undefined
    const place = <T extends Holder>(cur: T): T => {
      const same = cur.confirms?.find(c => sameThing(c, card))
      old = undefined
      if (same && sameDoes(same, card)) { outcome = 'again'; return cur }
      if (!same && this.openIn({ project, ...own ? { self: t! } : {} }).length >= OPEN_MAX) { outcome = 'full'; return cur }
      outcome = 'asked'; old = same?.id
      return { ...cur, confirms: [...(cur.confirms ?? []).filter(c => c !== same), card] }
    }
    await this.save(spot, place, (cur) => {
      if (outcome !== 'asked') return cur
      Object.assign(card, { title: cur.title }, stateOf(cur))
      return stops ? { ...cur, status: 'waiting-user', askedFrom: heldFrom(cur) } : cur
    })
    if (outcome !== 'asked') return outcome === 'full' ? TOO_MANY : AGAIN
    if (old) this.clicked.get(old)?.abort(new UserFacingError(GONE))
    for (const id of spend) await (t && act !== 'delete' ? service.markQuoteUsed(t.id, id) : service.spendQuote(project.id, id))
    if (stops) service.justAsked.add(agent.id)
    log.info('确认卡片', `请用户确认：${ACTS[act].inLog ?? ACTS[act].matter(this.about({ ...spot, card }))}`)
    return stops ? ASKED_STOPS : ASKED
  }

  /** 他最近对这个分支说的一句：在它的对话里说的，或在中控说、转给它的，哪个晚用哪个。读不到就没有，不挡着摆卡片。 */
  private async lastSaid(t: ThreadRecord): Promise<ConfirmAsk['said']> {
    try {
      const { service } = this, live = service.liveAgent(t), log = live ? service.agentEvents(live) : t.sessionId ? await eventsOf(service.ctx, t.sessionId, 3000) : [], order = t.orders?.at(-1)
      const last = Array.isArray(log) ? log.findLast((e: { type: string; data?: any }) => e.type === 'user/message' && typedByOwner(e.data?.source)) as { time?: unknown; data?: any } | undefined : undefined
      const words = last && hisPart((last.data.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n'), madeOf(last.data.source.rpcId, t.noted)), relayed = Boolean(order) && !(words && Number(last!.time) > Date.parse(order!.at))
      const text = frameSafe(relayed ? order!.quote : words || '', SAID_MAX)
      return text ? { text, at: relayed ? order!.at : new Date(Number(last!.time) || Date.now()).toISOString(), ...relayed ? { relayed: true as const } : {} } : undefined
    } catch (error) { log.warn('确认卡片', `${t.name}：没读到他最近对它说的话，卡片上不写`, error); return undefined }
  }

  /** 这张卡片这会儿写着什么（问题、原样写出来的几条、两个按钮）的记号。上限、文件、规矩随时会变，所以每次都现算。 */
  private look(placed: Placed): string { const about = this.about(placed), spec = ACTS[placed.card.act]; return createHash('sha256').update(JSON.stringify([spec.question(about), spec.lines?.(about) ?? [], spec.options(about)])).digest('base64url').slice(0, 22) }

  /**
   * 他在卡片上点了一下（只有界面的 confirm 接口叫它）。点“不办”的当场收走；点“办”的，等过那一小会儿、排到锁，再把情况核对一遍，才动手。
   * saw 是他点的时候看到的那一份（view 给界面的 look）：和这会儿的对不上就不算；到真动手那一刻再对一次。复查打穿过：卡片写着“改成 2,000 万”，摆着的时候他把项目上限改成了无限制，点了以后真的成了无限制。
   * 办成了什么都不用返回，结果在登记里；办不成的抛出给他看的原因，卡片还在。
   */
  async click(id: string, pick: string, saw: string): Promise<Record<string, never>> {
    const { service } = this, first = this.find(id)
    if (!first) throw new UserFacingError(GONE)
    const spec = ACTS[first.card.act], options = spec.options(this.about(first)), project = first.project
    if (pick !== options[1] && saw !== this.look(first)) throw new UserFacingError(REWRITTEN)
    if (!options.includes(pick)) throw new UserFacingError('卡片上没有这个选项')
    if (project.paused || project.archived) throw new UserFacingError('项目已暂停，先点“继续”')
    if (pick === options[1]) {
      // 点了“办”、还没动手，他在另一个窗口又点了“不办”：比打字还明白，就是不办
      if (this.acting.has(id)) throw new UserFacingError('已经在办了，收不回来')
      this.clicked.get(id)?.abort(new UserFacingError(`${spec.dropped(this.about(first))}：你又点了“${pick}”`))
      await this.finish(first, { answer: pick })
      return {}
    }
    if (this.clicked.has(id) || this.acting.has(id)) throw new UserFacingError('正在办，稍等')
    // 从这里到动手之前，卡片一作废（drop、lapsed、换了一张）就当场不等了，原因原样抛给他
    const stop = new AbortController()
    this.clicked.set(id, stop); this.held.delete(id); this.tapped.set(id, ++this.seq)
    try {
      if (spec.waits && this.graceMs) await new Promise<void>((done, no) => { const timer = setTimeout(done, this.graceMs); stop.signal.addEventListener('abort', () => { clearTimeout(timer); no(stop.signal.reason) }, { once: true }) })
      // 这会儿还办不办得：卡片还在、没人反悔、项目没暂停、情况没变
      const ready = async (): Promise<Placed> => {
        const now = this.find(id)
        if (!now || stop.signal.aborted) throw stop.signal.reason ?? new UserFacingError(GONE)
        if (service.projects.get(project.id)?.paused) throw new UserFacingError('项目刚暂停了，没有办。先点“继续”，再点一次')
        const about = this.about(now), why = spec.changed(about)
        if (why) { await this.finish(now, { why }); throw new UserFacingError(`${spec.dropped(about)}：${why}`) }
        if (saw !== this.look(now)) throw new UserFacingError(REWRITTEN)
        return now
      }
      const gate: Gate = { signal: stop.signal, begin: async () => { await ready(); this.acting.add(id) } }
      const act = async (): Promise<void> => {
        const now = await ready()
        // 自己上锁的（写回），还要排队：轮到了才算动手，在那之前照样能反悔
        if (spec.locks !== 'own') this.acting.add(id)
        const result = await spec.apply(this.about(now), gate)
        await this.finish(now, { answer: pick }, { result })
      }
      if (spec.locks !== true) { await act(); return {} }
      // 只管排队等了多久：轮到了、正在办的，不会被它打断
      const timer = setTimeout(() => stop.abort(new UserFacingError('这个项目里正有别的事在做（写回、出包），还没轮到。过一会儿再点一次')), LOCK_MS)
      try { await service.withProjectLock(project.id, () => { clearTimeout(timer); return act() }, stop.signal) } finally { clearTimeout(timer) }
      return {}
    } finally { this.clicked.delete(id); this.acting.delete(id) }
  }

  /**
   * 点了“办”以后又按了撤销（界面的 confirm-undo 接口）。已经动手的收不回来。
   * 不看点的那一下到没到：电脑忙的时候两个请求一起排着，撤销会先轮到（真跑出来过：撤销被退回，接着分支照样删了）。卡片先收走，后到的那一下就找不到它。
   */
  async undo(id: string): Promise<Record<string, never>> {
    const placed = this.find(id)
    if (!placed || this.acting.has(id)) throw new UserFacingError(this.acting.has(id) ? '已经在办了，收不回来' : GONE)
    await this.drop(placed, '你撤销了')
    return {}
  }

  /**
   * 一张卡片了结了：从登记里拿掉，在它摆着的那个对话里留下问了什么、他点了哪个、结果是什么，记着要告诉模型的那句。
   * 同时来了结两次的，只算头一次（taken：已经由 lapsed 拿掉了）。result.patch 和拿掉卡片是同一次保存。分支为它停着的，叫回来接着做；awake：他的话正要叫醒它，不用另外叫。
   */
  private async finish(placed: Placed, { answer, why }: End, { result, awake = false, taken = false }: { result?: Result; awake?: boolean; taken?: boolean } = {}): Promise<void> {
    const { service } = this, { project, t, card } = placed, spec = ACTS[card.act], about = this.about(placed), own = inOwn(card.act, t), lines = spec.lines?.(about)
    const done: ConfirmDone = {
      id: card.id, at: card.at, ...answer === undefined || result?.quiet ? {} : { question: spec.question(about), ...lines ? { lines } : {}, answer },
      ...why ? { line: why === SELF ? `分支${about.name}已经由你自己${card.act === 'delete' ? '删掉了' : '改成直接改项目了'}` : `${spec.dropped(about)}：${why}${why.startsWith('你') ? '' : '。还要办，再说一次'}` } : result?.line ? { line: result.line } : {},
      note: NOTE + (result?.note ?? (why === SELF ? card.act === 'delete' ? `分支${about.full}：用户自己在右栏删掉了，那张确认卡片已经收走，不用再提。` : `用户自己打开了“直接改项目”。${DIRECT_ON}接着做手上的事。` : why ? `${spec.matter(about)}：没办，那张确认卡片已经收走，因为${why}。不要再去办，除非他又说要。` : `${spec.matter(about)}：用户在卡片上点了“${answer}”，没办。不要再提这件事，也不要再去办，除非他又说要。`) + (spec.stops && !result && why !== SELF ? '照原来的规矩接着做手上的事。' : '')),
    }
    const add = <T extends Holder>(x: T): T => ({ ...x, confirmed: [...x.confirmed ?? [], done].slice(-KEPT) })
    // 没办成的，在这之前说的话都不再算数（卡片摆着时他打的“好，删吧”也是），要办得他再说一次。加预算的办成了也一样：同一句话不能一直加下去
    const over = card.act === 'direct' ? result ? {} : { directRevokedAt: Date.now() } : result && card.act !== 'budget' ? {} : { confirmedAt: { [card.act]: Date.now() } }
    const take = <T extends Holder>(cur: T): T => { taken ||= Boolean(cur.confirms?.some(c => c.id === card.id)); return taken ? { ...without(cur, card.id), ...over, ...'confirmedAt' in over ? { confirmedAt: { ...cur.confirmedAt, ...over.confirmedAt } } : {} } : cur }
    let back = false
    const here = own || !t // 卡片记在的那一份，也就是它摆着的那个对话的
    if (t && !service.threads.get(t.id)) taken = true // 分支已经删掉了的，卡片跟着没了
    else await this.save(placed, cur => { const left = take(cur); return taken && here ? add(left) : left }, (cur) => {
      if (!taken) return cur
      const now = result?.patch?.(cur) ?? cur
      // 它只为这张卡片停着的才叫：还有别的卡片、还在问他别的、预算用完了、等他确认删文件的，等那件事
      back = Boolean(spec.stops) && !awake && now.status === 'waiting-user' && !haltsOn(now) && !now.pendingQuestion && !now.directPaused && !now.failure
      // cutOff：这一下没叫起来（DSH 正好关了、中控的对话没请回来），过一会儿由 pickUpDue 再叫
      return back ? { ...now, status: now.askedFrom ?? 'working', pickUp: { ...now.pickUp, cutOff: true } } : now
    })
    if (!taken) return
    if (!here) await service.projects.update(project.id, add)
    this.held.delete(card.id); this.tapped.delete(card.id)
    log.info('确认卡片', `${spec.inLog ?? spec.matter(about)}：${answer ? `用户点了“${answer}”` : `作废（${why}）`}`)
    // 不等它：这里可能正拿着项目锁，它一开工也要这把锁
    if (back) void service.carryOn(service.threads.get(t!.id)!, BACK).catch(error => log.warn('确认卡片', `${t!.name}：他答了，这会儿没能叫它起来，过一会儿再叫`, error))
  }

  /**
   * 分支的登记要变了（updateThread 每次保存都看）：它摆着的卡片里，情况变了的从 t 上拿掉，给出是哪几张、为什么，存好以后再用 closeLapsed 留一行。
   * 只是改了名的，换一张新的：卡片上写的是现在的名字，编号换了，他手上点着的那一张就不算了。
   */
  lapsed(t: ThreadRecord): Array<{ card: ConfirmAsk; why: string }> {
    const project = t.confirms?.length ? this.service.projects.get(t.projectId) : undefined
    if (!project) return []
    const out: Array<{ card: ConfirmAsk; why: string }> = [], left: ConfirmAsk[] = []
    for (const card of t.confirms!) {
      const why = this.acting.has(card.id) ? '' : ACTS[card.act].changed(this.about({ project, t, card })), renamed = !why && !this.acting.has(card.id) && card.title !== undefined && card.title !== t.title
      if (why) out.push({ card, why }); else left.push(renamed ? { ...card, id: randomUUID(), title: t.title } : card)
      if (renamed) this.clicked.get(card.id)?.abort(new UserFacingError('没有办：这个分支刚改了名字，卡片重新摆过了，看清楚再点'))
    }
    if (left.length) t.confirms = left; else delete t.confirms
    return out
  }
  async closeLapsed(t: ThreadRecord, list: ReturnType<Confirms['lapsed']>): Promise<void> {
    const project = this.service.projects.get(t.projectId)
    for (const { card, why } of project ? list : []) await this.close({ project: project!, t, card }, why, { taken: true })
  }
  /** 项目这边刚改过（指令、目标、记忆，每个分支的预算上限，不许动的文件）：项目的、每个分支的卡片都过一遍，说的事已经变了的不作数了。只是写的数变了的，卡片照现在的写。 */
  async settled(projectId: string): Promise<void> {
    const project = this.service.projects.get(projectId)
    if (!project) return
    const all: Placed[] = [...project.confirms ?? []].map(card => ({ project, card })); for (const t of this.service.threadsOf(projectId)) all.push(...(t.confirms ?? []).map(card => ({ project, t, card })))
    for (const placed of all) { const why = this.acting.has(placed.card.id) ? '' : ACTS[placed.card.act].changed(this.about(placed)); if (why) await this.drop(placed, why) }
  }

  /** 作废：点了以后正等着动手的，当场不等了。 */
  private async close(placed: Placed, why: string, more: { awake?: boolean; taken?: boolean } = {}): Promise<void> {
    this.clicked.get(placed.card.id)?.abort(new UserFacingError(`${ACTS[placed.card.act].dropped(this.about(placed))}：${why}`))
    await this.finish(placed, { why }, more)
  }
  /** 作废一张：why 是给他看的原因。已经动手的不动它。 */
  async drop({ card }: Placed, why: string, awake = false): Promise<void> {
    const now = this.find(card.id)
    if (now && !this.acting.has(card.id)) await this.close(now, why, { awake })
  }

  /** 这个对话管得到的那几张：在分支里说话，管它自己的；在中控说话，全都管。 */
  private under(sessionId: string): { own?: ThreadRecord; holder?: ThreadRecord | ThreadProject; list: Placed[] } {
    const { service } = this, own = service.threadOfSession(sessionId), project = own ? service.projects.get(own.projectId) : service.projectOfCoordinator(sessionId)
    if (!project) return { list: [] }
    const of = (t: ThreadRecord): Placed[] => (t.confirms ?? []).map(card => ({ project, t, card }))
    return { ...own ? { own } : {}, holder: own ?? project, list: own ? of(own) : [...service.threadsOf(project.id).flatMap(of), ...(project.confirms ?? []).map(card => ({ project, card }))] }
  }
  private who(own: ThreadRecord | undefined, t: ThreadRecord | undefined): { names: string[]; others: string[] } { return own || !t ? { names: [], others: [] } : { names: [t.name, t.title || ''], others: this.service.otherNames(t) } }

  /**
   * 他又发了一句话，刚到收件箱（service.onInbox）：点了、还没动手的那几张，这一下先不算，卡片留着，还要办他再点一次。
   * **一个词都不认，也不看他提到了哪个分支。** 点之前认不出“先别”不要紧，不点就办不成；点了以后他打的字就是刹车，这时再去认，认不出就真删了：试过“等一下”“撤销”“不删了”没认出来，
   * “先别删，登录还要用它”认成了说的是登录，十几秒后分支都没了。所以这一段里只有这一个判断：有没有他从输入框发来的新话。这一句也不再交给 heard 去认（held），卡片一律留着。
   * 只认他从输入框发的：卡片上点的（发出去之前就记进 clicked 了）、插件和别的分支的话、来客的都不算。在中控说的管全部，在分支里说的管说它的那几张。
   * 正好和动手撞在一起的，谁先到算谁的：这里和 acting 都是当场记、中间没有等待，不会一半一半。
   */
  spoke(sessionId: string, { id: message, source }: Message): void {
    if (!typedByOwner(source)) return
    this.said.set(message, ++this.seq)
    if (this.said.size > 500) this.said.delete(this.said.keys().next().value)
    if (!this.clicked.size) return
    const { holder, list } = this.under(sessionId)
    if (holder?.clicked?.includes(source!.rpcId!)) return
    for (const placed of list) {
      const { id, act } = placed.card, stop = this.clicked.get(id)
      if (!stop || stop.signal.aborted || this.acting.has(id)) continue
      this.held.set(id, message)
      stop.abort(new UserFacingError(`你又说了话，先没办。还要办，再点一次“${ACTS[act].options(this.about(placed))[0]}”`))
    }
  }

  /**
   * 他说了话（刚到的、刚读到的都叫一次）：说先不要了、算了的，卡片收走。怎么说才算，用的是 consent.ts 现成的那几份（takenBack，和叫停的 givesUp），这里不另写词。
   * 同一句里又要办它的（“导出留着，登录删掉”），登录那张留着。只是为了不留过时的卡片：没认出来的，不点照样办不成。自己不抛错。
   */
  async heard(sessionId: string, messages: readonly Message[]): Promise<void> {
    try {
      const { own, holder, list } = this.under(sessionId)
      if (!list.length) return
      const said = messages.filter(m => typedByOwner(m.source)).map(m => ({ id: m.id, text: (Array.isArray(m.content) ? m.content as Array<{ text?: string }> : []).map(c => c.text ?? '').join('\n'), made: madeOf(m.source!.rpcId, holder!.noted) }))
      for (const placed of said.length ? list : []) {
        // 卡片在中控那边、他在这个分支里又说了一句：“你最近对它说”跟着换成这一句
        if (own && !inOwn(placed.card.act, own)) { const text = frameSafe(hisPart(said.at(-1)!.text, said.at(-1)!.made), SAID_MAX); if (text) await this.service.threads.update(own.id, cur => ({ ...cur, confirms: cur.confirms?.map(c => c.id === placed.card.id ? { ...c, said: { text, at: new Date().toISOString() } } : c) })) }
        // 让那一下停住的那句不再认；他后来又点过的，点之前就到了的话也不算（中控忙着，读到得晚）
        const { id } = placed.card, words = said.filter(m => !(this.held.has(id) && this.held.get(id) === m.id) && !((this.said.get(m.id) ?? Infinity) < (this.tapped.get(id) ?? 0)))
        const { act } = placed.card, { names, others } = this.who(own, placed.t), purpose = act === 'delete' || act === 'direct' || act === 'writeback' || act === 'undo' ? act : undefined
        if (words.some(({ text, made }) => { const clauses = clausesOf(text, made); return givesUp(clauses, names, others) || (purpose && takenBack(purpose, [{ clauses }], names, others) && !asksFor(text, made, { purpose, names, others })) })) await this.drop(placed, '你说了先不要', Boolean(own))
      }
    } catch (error) { log.error('确认卡片', '没能看出他是不是说先不要了，卡片还摆着', error, { 会话: sessionId }) }
  }
  /** 他把一句话改掉了（service.withdraw）：凭那句话摆的，改完以后不再是要办这件事的，收走。voided 看一个编号是不是出自那句话。 */
  async edited(sessionId: string, voided: (proof: string) => boolean, text: string, made: boolean): Promise<void> {
    const { own, list } = this.under(sessionId)
    for (const placed of list) {
      const { card: { act, proof, quote }, t } = placed, purpose = act === 'delete' || act === 'direct' || act === 'writeback' || act === 'undo' ? act : undefined
      if (!proof || !voided(proof)) continue
      if (purpose ? !asksFor(text, made, { purpose, ...this.who(own, t) }) : !clausesOf(text, made).map(c => c.text).join('').includes(quote.replace(/\s+/g, ''))) await this.drop(placed, '你改了那句话', Boolean(own))
    }
  }

  /**
   * 没摆卡片、可也得让他看得到的事（预算改小了），或者卡片摆在中控、分支那边也该知道的：在那个分支的对话里留一行灰字；both：中控这一轮下面也留一行。
   * 界面照时间认是哪一轮：分支正闲着，就落在它最后一轮的下面。
   */
  async mark(t: ThreadRecord, line: string, both = ''): Promise<void> {
    const now = new Date().toISOString(), { service } = this, add = (at: string, text: string) => <T extends Holder>(x: T): T => ({ ...x, confirmed: [...x.confirmed ?? [], { id: randomUUID(), at, line: text }].slice(-KEPT) })
    if (both) await service.projects.update(t.projectId, add(now, both))
    let at = now
    try {
      const live = service.liveAgent(t), events = (live ? service.agentEvents(live) : t.sessionId ? await eventsOf(service.ctx, t.sessionId, 3000) : []) as ReadonlyArray<{ type: string; time?: unknown }>, last = Array.isArray(events) ? events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end') : undefined
      if (last?.type === 'turn/end' && Number(last.time)) at = new Date(Number(last.time)).toISOString()
    } catch (error) { log.warn('确认卡片', `${t.name}：没认出它最后一轮是什么时候，那行灰字可能看不到`, error) }
    if (service.threads.get(t.id)) await service.threads.update(t.id, add(at, line)) // 不走 updateThread：这不算分支有了新动静
  }

  /** 分支又开了一轮：正等他定删不删的，情况变了。 */
  async worked(t: ThreadRecord): Promise<void> { const card = pendingOf(t, 'delete'), project = card && this.service.projects.get(t.projectId); if (project) await this.drop({ project, t, card: card! }, '它又开始干活了') }
  /** 分支的登记要删了：他自己在右栏删的，那张卡片不用点了。 */
  async gone(t: ThreadRecord): Promise<void> { const card = pendingOf(t, 'delete'), project = card && this.service.projects.get(t.projectId); if (project) await this.drop({ project, t, card: card! }, SELF) }

  /** 分支的一轮快结束了，要它停下来等的那张卡片还没答（他打字说了别的，它先办了那句）：接着停在那里等他。返回是不是这样。 */
  async stay(threadId: string): Promise<boolean> {
    if (!haltsOn(this.service.threads.get(threadId))) return false
    await this.service.updateThread(threadId, cur => cur.status === 'waiting-user' || !haltsOn(cur) ? cur : { ...cur, status: 'waiting-user', askedFrom: heldFrom(cur) })
    return true
  }

  /** 摆在这个对话里的，先摆的在前。 */
  private openIn({ project, self }: { project: ThreadProject; self?: ThreadRecord }): Placed[] {
    const of = (t: ThreadRecord): Placed[] => (t.confirms ?? []).map(card => ({ project, t, card }))
    return (self ? of(self).filter(p => inOwn(p.card.act, self)) : [...this.service.threadsOf(project.id).flatMap(of).filter(p => !inOwn(p.card.act, p.t)), ...(project.confirms ?? []).map(card => ({ project, card }))]).sort((a, b) => a.card.at.localeCompare(b.card.at))
  }
  private seat(sessionId: string): { project: ThreadProject; self?: ThreadRecord } | undefined {
    const self = this.service.threadOfSession(sessionId), project = self ? this.service.projects.get(self.projectId) : this.service.projectOfCoordinator(sessionId)
    return project && { project, ...self ? { self } : {} }
  }
  /** 这个对话里有没有卡片正等着他。 */
  waits(sessionId: string): boolean { const seat = this.seat(sessionId); return Boolean(seat && this.openIn(seat).length) }
  /** 中控这一轮里摆出来的（from 起）：系统通知上写的。 */
  since(project: ThreadProject, from: number): string[] { return this.openIn({ project }).filter(p => Date.parse(p.card.at) >= from).map(p => ACTS[p.card.act].question(this.about(p))) }

  /**
   * 给界面的：正摆着的几张，和过去了的。只读登记。
   * about 是认得出是哪个分支的几样：什么时候开的、他最近对它说的话；was 是它以前叫什么、什么时候改的名（只比名字，看不出来已经被换过了）。
   */
  view(project: ThreadProject, self?: ThreadRecord): { open: Array<{ id: string; look: string; at: string; question: string; lines?: ConfirmLine[]; about?: string; was?: string; options: Array<{ label: string }>; doing: string; undo?: true; clicked?: true }>; done: Array<Omit<ConfirmDone, 'note'>> } {
    return {
      open: this.openIn({ project, ...self ? { self } : {} }).map((placed) => {
        const { card, t } = placed, spec = ACTS[card.act], about = this.about(placed), lines = spec.lines?.(about), own = inOwn(card.act, t), called = t?.called ?? [], order = t?.orders?.at(-1), said = order && !(card.said?.at && card.said.at >= order.at) ? { text: frameSafe(order.quote, SAID_MAX), relayed: true } : card.said
        return {
          id: card.id, look: this.look(placed), at: card.at, question: spec.question(about) + (spec.passing?.(about) ?? ''), ...lines ? { lines } : {}, options: spec.options(about).map(label => ({ label })), doing: spec.doing(about) + '…',
          ...t && !own ? { about: `${when(t.createdAt)} 开的${said?.text ? `　你最近${said.relayed ? '让中控转给它的话' : '对它说'}：“${said.text}”` : ''}` } : {},
          ...called.length ? { was: `它原来叫${[...new Set(called.map(c => calledName({ name: '', title: frameSafe(c.title, TITLE_MAX) })))].join('、')}，${when(called.at(-1)!.at)} 才改成现在这个名字` } : {},
          ...spec.waits && !this.acting.has(card.id) ? { undo: true as const } : {}, ...this.clicked.has(card.id) ? { clicked: true as const } : {},
        }
      }),
      done: ((self ?? project).confirmed ?? []).filter(d => d.question || d.line).map(({ note: _, ...done }) => done),
    }
  }

  /** 这一步真的要走了（hooks.ts）：过去了的卡片，结果告诉它一次；还摆着、他又打了字的，告诉它打字不算。 */
  async hand(agent: HostAgent, messages: readonly Message[]): Promise<unknown[]> {
    try {
      const { service } = this, seat = this.seat(agent.id)
      if (!seat) return []
      const due = ((seat.self ?? seat.project).confirmed ?? []).flatMap(d => d.note ?? []), notes = due.map(text => pluginNote(text, '确认卡片有结果了'))
      const told = <T extends { confirmed?: ConfirmDone[] }>(x: T): T => ({ ...x, confirmed: x.confirmed?.map(({ note, ...done }) => note === undefined || due.includes(note) ? done : { ...done, note }) })
      // 不走 updateThread：这不算分支有了新动静
      if (due.length) { if (seat.self) await service.threads.update(seat.self.id, told); else await service.projects.update(seat.project.id, told) }
      if (messages.some(m => typedByOwner(m.source))) for (const placed of this.openIn(seat)) {
        const { tool, matter } = ACTS[placed.card.act], what = matter(this.about(placed))
        const stopped = this.held.has(placed.card.id) && messages.some(m => m.id === this.held.get(placed.card.id))
        this.held.delete(placed.card.id)
        notes.push(pluginNote(NOTE + (stopped ? `${what}：用户刚在卡片上点了，还没动手他又说了这句，所以插件先没办，卡片还摆着。照他这句做；还要办，他会再点一次，不要再叫 ${tool}，也不要说已经办了。`
          : this.clicked.has(placed.card.id) ? `${what}：用户刚在卡片上点了，插件这就去办，不用你做什么。`
          : `${what}：卡片正摆在用户面前，他点了插件才办，打字说“好”不算。他这句要是在说这件事，用一句话请他点那张卡片，不要再叫 ${tool}；说的是别的就照办，不用提它。${placed.card.act === 'direct' ? '在他点之前，交付照平常出写回包。' : ''}`), '卡片还在等他点'))
      }
      return notes
    } catch (error) { log.error('确认卡片', '没能把卡片的结果告诉它', error, { 会话: agent.id }); return [] }
  }
}
