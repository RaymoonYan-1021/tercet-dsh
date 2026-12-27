/**
 * 帮手的结果只交给正在干活的分支，绝不叫醒停着的；没做完的、做完了没交到的，分支下次开工时说清楚。
 *
 * 帮手一收场，DSH 就把结果放进分支的收件箱；分支闲着，DSH 就为它开一轮。可是分支停了、帮手跟着停（index.ts），它们的通知正好这时候到：
 * 照 DSH 的办，用户刚停下的分支自己又动起来，还会把他排着没发的话一起领走（真的 DSH 里试出来的）。所以从前往后三道：
 *  · 送进来的时候（gate）：分支没在干活、或者这一轮正被停下的，不收；分支停了又马上开工的，上一轮那几个“被停下了”也不收，开工时已经说过；
 *  · 收下了还没读到就停了的：闲下来时拿掉（missed，service.dropParkedNotes 叫）；
 *  · 前两道都没拦住的：一轮的开头只有这种通知，这一轮不开（hooks.ts）。
 * 只认帮手的通知，用户打的字、中控转来的话一条都不碰。
 *
 * 中控那边也用同一道门（quietLead）：分支一收场，DSH 也给中控送一条，中控闲着就为它开一轮，对话跟着往上顶一下又回来。
 * 分支的事由插件的【分支回报】说（该不该说见 wakesCoordinator），这条中控从来不用看，不管它忙不忙都不收。
 *
 * 派出去的帮手记在分支的登记里（kidsOut），分支读到了结果才划掉。读没读到只看它的对话记录，不看听没听见帮手收场：
 * DSH 退出时那个通知不一定来，帮手也不会跟着 DSH 回来。
 */
import { log } from './log.js'
import type { KidNews } from './kids.js'
import { pluginNote } from './quick.js'
import type { ThreadsService } from './service.js'
import type { HostAgent, KidOut, ThreadRecord } from './types.js'

interface Message { id?: string; content?: readonly unknown[]; source?: { kind?: string; senderSessionId?: string; stopReason?: string } }

/** 没读到的结果最多替它留这么多字。 */
const RESULT_MAX = 4000

/** DSH 说“一个子 Agent 收场了”的那条消息。只有分支收到的才是它帮手的；中控收到的是分支的。 */
export const isKidNotice = (m: Message | undefined): boolean => m?.source?.kind === 'subagent-settled'

/** 开工时对分支说的话。 */
export function unfinishedText(left: readonly KidOut[]): string {
  const cut = left.filter(kid => kid.result === undefined), done = left.filter(kid => kid.result !== undefined), names = cut.map(kid => kid.name).filter(Boolean).join('、')
  return '（插件提示，不是用户说的）' + [
    cut.length ? `你之前派出去的 ${cut.length} 个帮手${names ? `（${names}）` : ''}没做完就停下了：你一停下（被叫停、出错、预算用完），或者 DSH 一退出，它们就跟着停。它们不会再回来，也不会再有结果，别等。先看清它们在副本里留下了什么（git status、git diff），写到一半的别当成做好了，再接着往下做。` : '',
    done.length ? `你之前派出去的帮手里，有 ${done.length} 个${cut.length ? '是' : ''}做完了的，结果当时没送到你这里，补在下面：\n\n${done.map(kid => kid.result).join('\n\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

export class KidResults {
  /** 分支这一轮的停止信号 */
  private readonly turns = new WeakMap<HostAgent, AbortSignal>()
  private readonly gated = new WeakSet<HostAgent>()
  /** 登记一笔一笔地改：DSH 的存储写完盘才读得到新的 */
  private writing: Promise<void> = Promise.resolve()
  constructor(private readonly service: ThreadsService) {}

  /** 分支的一步要开始了：记下这一轮的停止信号，看得出它是不是正被停下。上一轮的帮手还没走（分支换了一个新的 Agent），也装上那道门。 */
  working(branch: HostAgent, signal: AbortSignal): void {
    this.turns.set(branch, signal)
    if (this.service.kids.under(branch.id).length) this.gate(branch)
  }

  /** 有帮手来了：分支的收件箱装上那道门，登记里记一笔。走了不用管，读没读到以对话记录为准。 */
  async news(news: KidNews): Promise<void> {
    // 停着等用户的那几个被叫回来，也走这里：从这一刻起它就不是停着的了，等过几次还记着（kid-blocked.ts）
    if (news.kind !== 'started') return
    const t = this.service.threads.get(news.branchId), branch = t && this.service.liveAgent(t)
    // 分支没在干活时来的，不是它派的（用户在帮手自己的对话里又跟它说话）：不算它的账，也开不了工（service.beforeStep）
    if (branch?.status !== 'running') return
    this.gate(branch)
    const name = news.agent ? this.service.kids.nameOf(news.agent) : ''
    await this.write(news.branchId, (list) => {
      const waits = list.find(kid => kid.id === news.kidId)?.waits
      return [...list.filter(kid => kid.id !== news.kidId), { id: news.kidId, name, ...waits ? { waits } : {} }]
    })
  }

  /** 帮手的通知先看分支是不是正干着，不收的记下来。 */
  private gate(branch: HostAgent): void {
    try { this.intercept(branch, m => !this.wants(branch, m) && this.missed(branch, m)) } catch (error) { log.error('帮手', '没能拦住帮手给停着的分支送结果，它可能因此多开一轮', error, { 会话: branch.id }) }
  }

  /** 有分支开工了，上级是这个对话：是中控的（以前的中控也算），给它装上那道门。这时装正好，分支收场的通知一定在这之后。不抛错；没装上的，hooks.ts 还会拦一次。 */
  quietLead(sessionId: string): void {
    try {
      const lead = (this.service.projectOfCoordinator(sessionId) ?? this.service.pastRoomOf(sessionId)) && this.service.ctx.agents.get(sessionId)
      if (lead) this.intercept(lead, m => this.service.threadOfSession(m.source?.senderSessionId ?? '') !== undefined)
    } catch (error) { log.error('回报', '没能拦住 DSH 自己的“子助手完成”通知，分支答完时中控可能多开一个空轮次、对话闪一下', error, { 会话: sessionId }) }
  }

  /** DSH 往收件箱里放话、顺手叫醒对方，走的是它身上的 followup 和 steer：收场的通知先问 refuse 收不收，不收就当没来过。别的话原样过去。 */
  private intercept(agent: HostAgent, refuse: (m: Message) => boolean): void {
    if (this.gated.has(agent)) return
    this.gated.add(agent)
    const live = agent as unknown as Record<'followup' | 'steer', unknown>
    for (const way of ['followup', 'steer'] as const) {
      const send = live[way]
      if (typeof send !== 'function') throw new Error(`Agent 上没有 ${way}`)
      live[way] = (message: Message, ...rest: unknown[]): unknown => isKidNotice(message) && refuse(message) ? undefined : send.call(agent, message, ...rest)
    }
  }

  /** 它停在那里等用户（kid-blocked.ts）：DSH 说它“不做了”，其实没完，这条不给分支看，情况由插件说。 */
  private waiting(branch: HostAgent, id: string | undefined): boolean { return Boolean(this.service.threadOfSession(branch.id)?.kidsOut?.some(kid => kid.id === id && kid.wait)) }

  /** 分支正干着、也没在被停下，才收得到；跟着上一轮一起停的那几个，不用再说一遍它们停了（用户打字叫停的那几个归 kids-wait.ts 管，照收）。 */
  private wants(branch: HostAgent, m: Message): boolean {
    if (this.waiting(branch, m.source?.senderSessionId)) return false
    const id = m.source?.senderSessionId ?? '', withBranch = m.source?.stopReason === 'aborted' && this.service.kids.told(id) && !this.service.kidsWait.isOff(id)
    return branch.status === 'running' && this.turns.get(branch)?.aborted !== true && !withBranch
  }

  /** 分支没读到的一条。是帮手的通知就返回 true；做完了的，结果记着，下次开工补给它。 */
  missed(branch: HostAgent, m: Message): boolean {
    if (!isKidNotice(m)) return false
    const t = this.service.threadOfSession(branch.id), id = m.source?.senderSessionId
    if (!t || !id || m.source?.stopReason !== 'completed' || this.waiting(branch, id)) return true
    const text = (m.content ?? []).map(c => (c as { text?: string }).text ?? '').filter(Boolean).join('\n'), result = text.length > RESULT_MAX ? text.slice(0, RESULT_MAX) + '\n…（后面还有，太长没有带上）' : text
    void this.write(t.id, list => list.some(kid => kid.id === id) ? list.map(kid => kid.id === id ? { ...kid, result } : kid) : [...list, { id, name: '', result }])
    return true
  }

  /**
   * 分支新的一轮开始：没做完就停了的、结果没读到的，返回要告诉它的话，和这句话已经说到的帮手（DSH 自己那条“被停下了”的通知就不用再给它看）。
   * 正领到的结果算读到了；还在干活的、停着等用户的不说（上一轮紧接着这一轮，中间没停）。不抛错。
   */
  async owed(branch: HostAgent, claimed: readonly Message[]): Promise<{ note: unknown; kids: ReadonlySet<string> } | undefined> {
    try {
      await this.writing
      const t = this.service.threadOfSession(branch.id)
      if (!t?.kidsOut?.length) return undefined
      const read = this.read(branch), out = new Set(this.service.kids.out(t).map(kid => kid.id).filter(id => !this.service.kids.told(id)))
      for (const m of claimed) if (isKidNotice(m) && m.source!.stopReason !== 'aborted' && m.source!.senderSessionId) read.add(m.source!.senderSessionId)
      const left = t.kidsOut.filter(kid => !kid.wait && !out.has(kid.id) && !read.has(kid.id) && !(kid.told && read.has(kid.told))), kids = new Set(left.map(kid => kid.id))
      if (!left.length) return undefined
      const note = pluginNote(unfinishedText(left), '之前派出去的帮手') as { id: string }
      await this.write(t.id, list => list.map(kid => kids.has(kid.id) ? { ...kid, told: note.id } : kid))
      return { note, kids }
    } catch (error) { log.error('帮手', '没能告诉分支它的帮手没做完', error, { 会话: branch.id }); return undefined }
  }

  /** 另一句话（kids-wait.ts）已经说过它们停了的那几个：记着是哪条消息说的，下次开工不再说。 */
  async covered(t: ThreadRecord, noteId: string): Promise<void> {
    const kids = this.service.kids, off = new Set(kids.out(t).map(kid => kid.id).filter(id => kids.told(id)))
    if (off.size) await this.write(t.id, list => list.map(kid => off.has(kid.id) ? { ...kid, told: noteId } : kid))
  }

  /** 分支的一轮说完了：读到了结果的、告诉过它的，划掉。 */
  async settle(branch: HostAgent): Promise<void> {
    const read = this.read(branch), over = (kid: KidOut) => !kid.wait && (read.has(kid.id) || (kid.told !== undefined && read.has(kid.told)))
    await this.writing
    const t = this.service.threadOfSession(branch.id)
    if (t?.kidsOut?.some(over)) await this.write(t.id, list => list.filter(kid => !over(kid)))
  }

  /** 分支的对话里有的：每条消息的编号，和送到了结果的帮手的对话编号。 */
  private read(branch: HostAgent): Set<string> {
    const session = branch.session as unknown as { snapshotEvents?: () => ReadonlyArray<{ type: string; data?: Message }> }, ids = new Set<string>()
    for (const e of session.snapshotEvents?.() ?? []) {
      if (e.type !== 'user/message') continue
      if (e.data?.id) ids.add(e.data.id)
      if (isKidNotice(e.data) && e.data!.source!.senderSessionId) ids.add(e.data!.source!.senderSessionId)
    }
    return ids
  }

  /** 改登记里的 kidsOut 都从这里（和 kid-blocked.ts 的 kidsOver），一笔接一笔。自己不抛错。 */
  write(threadId: string, change: (list: readonly KidOut[]) => KidOut[]): Promise<void> {
    this.writing = this.writing.then(async () => {
      if (!this.service.threads.get(threadId)) return // 分支删掉了
      await this.service.threads.update(threadId, (cur) => { const { kidsOut, ...rest } = cur, next = change(kidsOut ?? []); return next.length ? { ...rest, kidsOut: next } : rest })
    }).catch(error => log.warn('帮手', '没能记下帮手的情况，分支下次开工时可能少知道一句', error, { 分支: threadId }))
    return this.writing
  }
}
