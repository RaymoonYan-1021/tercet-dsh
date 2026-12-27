/**
 * 等帮手：分支派了帮手以后，它们没做完，分支这一轮就不关、也不能交付；都做完了，结果一次交给它，由它核对、交付。
 *
 * DSH 自己不管这件事：分支一轮结束，它的 Agent 当场被收走，帮手还在接着干，结果却没有人收了。
 * 帮手有哪几个只问 kids.ts，这里只管等，和跟分支怎么说。停在那里等用户办事的（kid-blocked.ts）不占着这一轮，可是没往下做完之前一样不能交付。
 */
import { mayReturn } from './kid-back.js'
import { waitingIn, waitingText } from './kid-blocked.js'
import { LEFT_FROM, leftLine, leftOf, recordOf, STATUS_KIDS } from './kid-status.js'
import type { Kids } from './kids.js'
import { log } from './log.js'
import type { HostAgent, ThreadRecord } from './types.js'

type Queued = { source?: { kind?: string; senderSessionId?: string; stopReason?: string } }
type Inbox = { nextStep?: readonly Queued[]; nextTurn?: readonly Queued[]; clear?(): void }

const inboxOf = (agent: HostAgent): Inbox => (agent as unknown as { inbox?: Inbox }).inbox ?? {}
const isResult = (m: Queued): boolean => m.source?.kind === 'subagent-settled'
/** 来了也不用让分支马上看的：帮手的结果（等齐了一起看），和开工关口反正会筛掉的那一条（hooks.ts）。别的都要让它先看：用户的话、中控转来的、到点的提醒、后台命令有了结果。 */
const canWait = (m: Queued): boolean => isResult(m) || m.source?.kind === 'working-directory'
const NOTE = '（插件提示，不是用户说的）'

export class KidsWait {
  /** 正停在这里等帮手的分支（对话编号） */
  private readonly held = new Set<string>()
  /** 用户叫停时一起停下、还没来说一声的帮手（编号） */
  private readonly calledOff = new Set<string>()
  /** 派出去以后，已经跟分支说过“归它们做”的那几个帮手 */
  private readonly handedOver = new WeakSet<HostAgent>()
  /** 已经跟分支说过“停在那里等用户”的（编号/第几次） */
  private readonly saidWaiting = new Set<string>()
  /** 每隔多久看一眼；帮手停着不动、收件箱里却还有话，多久以后替它清掉（测试里会调小）。 */
  everyMs = 200
  parkedMs = 30_000

  constructor(private readonly kids: Kids) {}

  /** 这个对话正停着等帮手：这时来的话它马上就看，不用先替它回一句。 */
  holds(sessionId: string): boolean { return this.held.has(sessionId) }

  /**
   * 分支这一轮快结束了：它的帮手都走完之前，不让这一轮关上（DSH 等这里跑完才关）。没有帮手的当场返回，一刻也不多等。
   * 用户按了停、有别的话到了，马上不等：停的照停；话排着的，这一轮先结束，下一轮开头就看到，帮手不受影响。
   * 隔一会儿自己看一眼，不靠通知：漏掉一次通知，分支就一直停在那里了。
   * 返回 true：这一轮不算停下（被停了，或收件箱里有话等着它看），后面“没交付就要停”的那些不用看了。
   */
  async hold(agent: HostAgent, t: ThreadRecord, signal: AbortSignal): Promise<boolean> {
    let out = this.kids.out(t)
    if (!out.length) return false
    const began = Date.now(), parked = new Map<string, number>(), called = (): boolean => signal.aborted || this.called(agent)
    log.info('帮手', `${t.name} 这一轮先不结束，等它的帮手做完`, { 还没做完的: out.map(k => this.kids.nameOf(k)) })
    this.held.add(agent.id)
    try {
      for (; out.length && !called(); out = this.kids.out(t)) {
        this.release(t, out, parked)
        await nap(this.everyMs, signal)
      }
    } finally { this.held.delete(agent.id) }
    log.info('帮手', `${t.name} 不等了：${signal.aborted ? '被叫停了' : out.length ? '有话要它先看' : '帮手都走完了'}`, { 等了几秒: Math.round((Date.now() - began) / 1000), 还没做完的: out.length })
    return signal.aborted || this.queued(agent).length > 0
  }

  /** 有话等着分支马上看的：用户的、中控转来的、到点的提醒、后台命令的结果。帮手的结果不算。 */
  called(agent: HostAgent): boolean { return this.queued(agent).some(m => !canWait(m)) }

  /**
   * 交付、交结论、合主线、问用户、标成已完成之前问一声：帮手还没做完、还停着等用户，或者结果到了它还没看，就先不做，返回要跟它说的那一句；可以做就是空的。
   * what：哪件事没做成（“没交付”）。
   */
  refuse(agent: HostAgent | undefined, t: ThreadRecord, what: string): string {
    const out = this.kids.out(t)
    if (out.length) return `${what}：你派的帮手还有 ${out.length} 个没做完（${this.names(out)}），先等它们的结果。不要替它们做；没有别的活就直接结束这一轮，插件等它们都做完，把结果一起给你。`
    const waiting = waitingIn(t)
    if (waiting.length) return `${what}：你派的帮手有 ${waiting.length} 个停在那里等用户办事（${waitingText(waiting)}），还没往下做。插件会用卡片问他，你不用问，也不要替它做；没有别的活就直接结束这一轮。用户要是说不用管它了，请他在卡片上点“不办了”那一个，它就会用手上有的收尾。`
    // 只看下一步就会领到的：排在下一轮的，这一轮里等不到它
    return agent && (inboxOf(agent).nextStep ?? []).some(isResult) ? `${what}：帮手的结果刚到，下一步你就会看到，先看完再来。` : ''
  }

  /**
   * 分支的一步开始时要告诉它的；没有要说的就是空的。
   * 刚派出去的那几个，紧接着的这一步说一次：归它们做，分支别自己也做一遍（不说的话，它会一边等一边把同样的事再做一遍，比帮手用得还多）。
   * 之后只在领到结果、或新的一轮刚开头、或这一步领到了用户的话时说还剩几个（用户中途说了句话，会另开一轮：不说的话它以为帮手没了）；都没有了，说怎么收尾：
   * 改文件的看改动、验证一次；只调查的把结果合起来，不重查。
   * 有停在那里等用户的，头一次、领到别的结果时、新的一轮开头各说一次。answered：他刚在卡片上点了，那几个怎么样了由 kid-blocked.ts 说，这里不提。
   */
  note(t: ThreadRecord, claimed: readonly Queued[], opening: boolean, answered = false): string {
    const back = claimed.some(isResult), out = this.kids.out(t), fresh = out.filter(kid => !this.handedOver.has(kid) && !this.kids.told(kid.id)), late = claimed.filter(m => isResult(m) && this.calledOff.delete(m.source?.senderSessionId ?? '')).length > 0
    for (const kid of fresh) this.handedOver.add(kid)
    const waiting = answered ? [] : waitingIn(t), unsaid = waiting.map(kid => `${kid.id}/${kid.waits}`).filter(key => !this.saidWaiting.has(key))
    for (const key of unsaid) this.saidWaiting.add(key)
    const waits = waiting.length && (unsaid.length || back || opening) ? `有 ${waiting.length} 个被只有用户能办的事拦住，停在那里等他（${waitingText(waiting)}）。插件会用卡片问他，他答了还是它自己往下做：你不要替它做，不要换路去绕，也不要另派一个。` : ''
    const still = `${NOTE}你派的帮手还有 ${out.length} 个在做（${this.names(out)}）。${waits && '另外' + waits}`
    if (fresh.length) return `${still}交给它们的就归它们：你不要自己也做一遍，也不要提前替它们查、替它们核对。该派还没派的接着派；没交给任何帮手的活才接着做；都没有，就现在结束这一轮，插件等它们都做完，把结果一起给你。`
    if (out.length) return back || opening || waits ? `${still}做完了结果会自己来：不用查，不要重新派，也不要替它们做。用户刚说的要是改了它们正在做的，用 thread_tell_kids 把他的原话带给它们。没有别的活就直接结束这一轮。` : ''
    if (late) return `${NOTE}上面的结果是用户叫停以后才到的：知道就行，不要接着做，等他说继续。`
    if (waits) return `${NOTE}你派的帮手${waits}${back ? '别的做完了，结果先留着。' : ''}它往下做完之前先不要交付。没交给它们的活、用户刚说的事照常办；没有，就直接结束这一轮。`
    if (!back) return ''
    const able = t.kidsOut?.some(mayReturn) ? '还能叫回来的，照上面说的看要不要叫；别的' : ''
    return `${NOTE}你派的帮手都停下了，没有还在做的。${t.kind === 'research'
      ? '把它们的结果合成你的结论：有疑问的、缺的、互相矛盾的才再查，它们查过的不要重查。' + able + '没做完、出错、被停下的，你接着查完。'
      : '交付之前你自己核对一遍：改了文件的，看过改动（git status、git diff），该跑的验证一起跑一次；只是查资料的，直接用它们的结果，不要重查。' + able + '没做完、出错、被停下的，你接着做完。'}`
  }

  /** 这几个归谁做已经跟分支说过了（kid-blocked.ts 叫回来的），下一步不再说。 */
  handOver(t: ThreadRecord): void { for (const kid of this.kids.out(t)) this.handedOver.add(kid) }

  /** 用户对分支说了停下：它的帮手也停下，返回要告诉分支的；没有帮手就是空的。waiting 是原来停着等他、刚刚不再等了的（名字）。 */
  callOff(t: ThreadRecord, waiting: readonly string[]): string {
    const out = this.kids.out(t), names = [...waiting, ...out.length ? [this.names(out)] : []].join('、')
    if (!names) return ''
    // 各自做到哪了，停之前看好；刚好在这一下走完了的不算停在半路，它的结果会来（见 note）
    const cut = [...waitingIn(t).filter(kid => waiting.includes(kid.name)).map(kid => leftLine(kid.name, '', kid.left)), ...out.flatMap((kid) => { const seen = recordOf(kid); return leftOf(seen).why === 'done' ? [] : [leftLine(this.kids.nameOf(kid), '', leftOf(seen, 'aborted', t.worktreePath))] })]
    for (const kid of out) this.calledOff.add(kid.id)
    this.kids.stopAll(t)
    return `${NOTE}用户让停下，你派的 ${waiting.length + out.length} 个帮手（${names}）已经一起停了，做到一半的改动还在副本里。他只说了停的，回他一句做到哪了，就结束这一轮，等他说继续；还说了别的，照他说的办。${cut.length ? `\n它们各自做到哪了，${LEFT_FROM}：\n${cut.slice(0, STATUS_KIDS).join('\n')}${cut.length > STATUS_KIDS ? `\n- 还有 ${cut.length - STATUS_KIDS} 个没列` : ''}` : ''}`
  }

  /** 这个帮手是不是用户打字叫停时一起停下的，它还没来说一声。 */
  isOff(kidId: string): boolean { return this.calledOff.has(kidId) }

  /** 这条是不是上面那样停下的帮手发来的“被停下了”：已经告诉过分支了，不再为它多走一步，问过一次就划掉。刚好在那一下做完了的不算：它的结果要给分支看（见 note）。 */
  isStale(m: Queued): boolean { return isResult(m) && m.source?.stopReason === 'aborted' && this.calledOff.delete(m.source.senderSessionId ?? '') }

  private names(out: readonly HostAgent[]): string { return out.slice(0, 8).map(k => this.kids.nameOf(k)).join('、') + (out.length > 8 ? ' 等' : '') }
  private queued(agent: HostAgent): Queued[] { const inbox = inboxOf(agent); return [...inbox.nextStep ?? [], ...inbox.nextTurn ?? []] }

  /**
   * 停着不动、收件箱里却还有话的帮手，DSH 不会收走它（用户在它的对话里按了停，又正好有话没读，就会这样）：它自己再也不会动，分支会一直等下去。
   * 等一会儿还是这样，就把那些话清掉：它走了，分支会收到“被停下了”。
   */
  private release(t: ThreadRecord, out: readonly HostAgent[], parked: Map<string, number>): void {
    for (const kid of out) {
      try {
        if (kid.status !== 'idle' || !this.queued(kid).length) { parked.delete(kid.id); continue }
        const since = parked.get(kid.id) ?? Date.now()
        parked.set(kid.id, since)
        if (Date.now() - since < this.parkedMs) continue
        parked.delete(kid.id)
        inboxOf(kid).clear?.()
        log.info('帮手', `${t.name} 的一个帮手停着不动、还占着位置：清掉它没读的话，让它走`, { 帮手: this.kids.nameOf(kid) })
      } catch (error) { log.warn('帮手', `${t.name} 的一个帮手看不了`, error, { 会话: kid.id }) }
    }
  }
}

/** 睡一会儿；叫停的信号一来，马上醒。 */
function nap(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const wake = (): void => { clearTimeout(timer); signal.removeEventListener('abort', wake); done() }
    const timer = setTimeout(wake, ms)
    signal.addEventListener('abort', wake, { once: true })
  })
}
