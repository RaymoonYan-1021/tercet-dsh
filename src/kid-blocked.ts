/**
 * 帮手被只有用户能办的事拦住（要登录、验证码、授权、付款）：它停在那里等他，不是做完了，也不是被停掉。
 * 用户办好以后，由原来那个子 Agent 接着做，不是分支替它做，也不另派一个：它只是停下来等，没有被结束。
 *
 *  1. 帮手叫 wait_for_user（tools-kid.ts）：等什么记在分支登记里它那一条上（kidsOut 的 wait），它这一轮当场结束（hooks.ts）；DSH 说它“不做了”的那条通知不给分支看（kid-results.ts）；
 *  2. 别的帮手也都停下、分支这一轮要结束时，插件在分支里弹一张卡片（ask），等着的都写在这一张上；
 *  3. 他点了，不管点的哪一个，都回到原来那个帮手（同一个对话，做到哪都记得）：办好了的接着做，不办了的用手上有的收尾。结果照旧交给分支；
 *  4. 他没点、打了字：不猜意思，谁也不叫，这一轮完了卡片再摆出来。他叫停了、这件活结束了：不再等（kidsOver）。
 *
 * 点的是哪张，只认登记里记着的那一次（wait.card）：过时的、分支自己写得一模一样的，点了什么都不变。
 * 卡片最上面那句是插件按固定的几种原因写的；帮手写的字（可能是网页教它说的）只摆在下面，标明是它说的。
 */
import { log } from './log.js'
import { pluginNote } from './quick.js'
import type { ThreadsService } from './service.js'
import { frameSafe } from './tell.js'
import type { AskItem, HostAgent, KidOut, KidWaiting, ThreadRecord } from './types.js'
import { byOwner } from './util.js'

/** 帮手停下来等用户用的工具。 */
export const WAIT_TOOL = 'wait_for_user'
/** 卡在哪一种（给帮手选的），和卡片上怎么说。不在这几种里的都算最后一种。 */
const REASONS: Readonly<Record<string, string>> = { 登录: '登录一下', 验证码: '过一下验证码', 授权确认: '点一下授权', 付款: '来付款', 其他: '帮一下' }
export const WAIT_REASONS: readonly string[] = Object.keys(REASONS)
/** 卡片上的两个选项。 */
export const DONE = '办好了，接着做', SKIP = '不办了，就用现在拿到的'
/** 一个帮手在一件活里最多这样等几次；再卡住就写进结果，由分支拿主意。 */
const WAITS_MAX = 3
/** 帮手写的那一两句、分支派它时写的那几个字，最多多长；一张卡片最多写几个帮手。 */
const NOTE_MAX = 200, ABOUT_MAX = 30, SHOWN = 6
/** 叫回一个帮手最多等多久。 */
const BACK_MS = 30_000
/** DSH 说这两种，多半是再也叫不回来了。可它一时没读到那个对话，报的也是 NOT_RESUMABLE：头一次当作这会儿不行，紧接着又是这样才算。 */
const LOST = ['NOT_RESUMABLE', 'UNAUTHORIZED']
const NOTE = '（插件提示，不是用户说的）'

type Waiting = KidOut & { wait: KidWaiting }
/** 他在卡片上点的：go 是办好了，不是就是不办了；kids 是那张卡片上等着的几个。 */
interface Picked { go: boolean; kids: Waiting[] }
type Message = { id?: string; content?: unknown; source?: { kind?: string; rpcId?: string } }
/** 叫一个帮手回来，叫成了没有：full 是项目里同时干活的满了，lost 是 DSH 说读不到它的对话，later 是别的原因。 */
export interface Reached { how: 'back' | 'full' | 'lost' | 'later'; error?: unknown }

/** 停着等用户的帮手。 */
export const waitingIn = (t: Pick<ThreadRecord, 'kidsOut'> | undefined): Waiting[] => (t?.kidsOut ?? []).filter((kid): kid is Waiting => kid.wait !== undefined)
const notWaiting = ({ wait: _, ...kid }: KidOut): KidOut => kid
/** 不再等它，也不再叫它回来（kid-back.ts）。 */
const letGo = (kid: KidOut): KidOut => ({ ...notWaiting(kid), over: true })
/** 这件活到此为止（交付了、标成已完成了、他叫停了）：他让派帮手的那句话不再算数，停着等他的也不再等，断了的也不再叫回来。它们从此算没做完的，分支下次开工时会知道（kid-results.ts）。 */
export const kidsOver = <T extends Pick<ThreadRecord, 'kidsOut'>>(t: T, at = Date.now()): T & { kidsEndedAt: number } => ({ ...t, kidsEndedAt: at, kidsNow: undefined, ...t.kidsOut?.length ? { kidsOut: t.kidsOut.map(letGo) } : {} })
/** 有帮手停着时，不能动这个分支的副本、包和状态：给人看的那句。then 是答完了再做什么，who 是读这句话的人怎么称呼用户。卡片这会儿不一定摆着（分支自己出了错、停下了），要说清怎么让它出来。 */
export const answerFirst = (t: Pick<ThreadRecord, 'status' | 'pendingQuestion'>, then: string, who = '你'): string => `这个分支派的子 Agent 还停着等${who}办事：先在它的对话里${t.status === 'waiting-user' && t.pendingQuestion?.kids && !t.pendingQuestion.answered ? '' : '说句话，让卡片出来，再'}把那张卡片答了，等子 Agent 做完${then}。`
/** 说给分支听的：谁停着、等什么。 */
export const waitingText = (kids: readonly Waiting[]): string => kids.slice(0, SHOWN).map(kid => `${kid.name}：${kid.wait.reason}，它说「${kid.wait.note}」`).join('；') + (kids.length > SHOWN ? ' 等' : '')

/** 卡片上写的。 */
function cardFor(kids: readonly Waiting[]): AskItem {
  const says = ({ wait }: Waiting): string => `${wait.about ? `「${wait.about}」` : '它'}说：${wait.note}`, wants = [...new Set(kids.map(kid => REASONS[kid.wait.reason]))].join('、')
  const again = kids.some(kid => kid.wait.failed === 'full') ? '刚才没能让它接着做：这个项目同时干活的 Agent 满了，等有做完的再点一次。\n' : kids.some(kid => kid.wait.failed) ? '刚才没能让它接着做，过一会儿再点一次。\n' : ''
  const question = kids.length === 1
    ? `${again}要你${wants}，子 Agent 停在这里等你。\n\n${says(kids[0])}`
    : `${again}要你${wants}，有 ${kids.length} 个子 Agent 停在这里等你。\n\n${kids.slice(0, SHOWN).map(kid => `${kid.wait.reason}——${says(kid)}`).join('\n\n')}${kids.length > SHOWN ? `\n\n还有 ${kids.length - SHOWN} 个也在等。` : ''}`
  return { question, options: [{ label: DONE }, { label: SKIP }] }
}

/** 叫它回来时对它说的。隔了很久才叫起来，它前面的对话可能已经压缩过：等的是什么、他怎么答的，这一条自己就说全。 */
const backText = ({ wait }: Waiting, go: boolean): string => `${NOTE}你停下来等用户办的事：${wait.reason}。你当时写的是「${wait.note}」。` + (go
  ? `他在卡片上点了“${DONE}”。别当成已经通了：先重新看一眼现在的样子，确认真的过去了，再从停下的地方接着做；做好的不用重做，交代给你的事和规矩都没变。还是过不去，就再用 ${WAIT_TOOL}。做完照旧写最后的回答。`
  : `他在卡片上点了“${SKIP}”：这一步他不办了。不要再试，也不要换别的办法绕过去；用手上已经有的把你这件事收尾，在最后的回答里写清拿到了什么、缺了什么。`)

export class KidBlocked {
  /** 正在把帮手叫回来的项目，各有几处在叫：这一会儿 DSH 的上限就要给它们留出位置（dispatch.ts） */
  readonly calling = new Map<string, number>()
  constructor(private readonly service: ThreadsService) {}

  /** 分支派它时写的那几个字（“查第 3 个网站”），收拾过的；没写就是空的。卡片和对话下面那几行进度都用它：用户认得的是交代过的事，不是编号。 */
  about(branch: HostAgent, kidId: string): string {
    const label = this.service.agentEvents(branch).find(e => e.type === 'subagent/catalog' && e.data?.childId === kidId)?.data.label
    return frameSafe(typeof label === 'string' ? label : '', ABOUT_MAX)
  }

  /** 帮手说它被拦住了：记下来，它这一轮就到这里。记不成的（等够次数了、用户说过不办了、正被停下），叫它写进最后的回答。返回说给它听的那句。 */
  async wait(agent: HostAgent | undefined, reason: string, note: string): Promise<string> {
    const { service } = this, t = agent && service.kids.branchOf(agent), branch = t && service.liveAgent(t)
    if (!agent || !t) return '没记下：只有分支派出来的帮手能用它。'
    const said = frameSafe(note, NOTE_MAX), name = service.kids.nameOf(agent)
    const about = branch ? this.about(branch, agent.id) : ''
    await service.kidResults.write(t.id, (list) => {
      const kid = list.find(k => k.id === agent.id) ?? { id: agent.id, name }, before = kid.wait, waits = (kid.waits ?? 0) + (before ? 0 : 1)
      if (waits > WAITS_MAX || service.kids.told(agent.id)) return [...list]
      // 一步里连着叫了两次的，两件都写上，后一次不能把前一次顶掉
      const wait = { reason: WAIT_REASONS.includes(reason) ? reason : '其他', about, note: before && before.note !== said ? frameSafe(`${before.note}；${said}`, NOTE_MAX) : said }
      return [...list.filter(k => k.id !== agent.id), { ...kid, waits, wait }]
    })
    if (!waitingIn(service.threads.get(t.id)).some(kid => kid.id === agent.id)) return '没记下：这件活里不能再等用户了，也不要再试这一步。把卡在哪、要用户做什么、已经拿到了什么，写进最后的回答，就结束。'
    service.justAsked.add(agent.id)
    log.info('帮手', `${t.name} 的一个帮手停下来等用户：${reason}`, { 会话: agent.id })
    return '记下了，插件会去告诉用户。你停在这里等他：现在就结束，什么都不要再做。他办了，你会收到一条消息，再从这里往下。'
  }

  /**
   * 分支这一轮快结束了（service.onTurnStopping，排在等帮手的后面）：有停着等用户的、没有还在做的，把卡片摆出来。返回这一轮是不是就停在卡片这里。
   * 有别的话等着分支看的先不摆，那句办完再说；已经在问他什么了的不顶掉。
   */
  async ask(agent: HostAgent, threadId: string, signal: AbortSignal): Promise<boolean> {
    const { service } = this, t = service.threads.get(threadId), kids = waitingIn(t), project = t && service.projects.get(t.projectId)
    if (!t || !kids.length || !project || project.paused || project.archived || t.status === 'resolved' || signal.aborted || service.kids.out(t).length || service.kidsWait.called(agent)) return false
    if (t.status === 'waiting-user' && t.pendingQuestion && !t.pendingQuestion.answered) return true
    await service.ask(agent.id, agent.id, [cardFor(kids)], true)
    const at = service.threads.get(threadId)?.pendingQuestion?.at
    if (at === undefined) return false
    await service.kidResults.write(threadId, list => list.map(kid => kid.wait ? { ...kid, wait: { ...kid.wait, card: at } } : kid))
    log.info('帮手', `${t.name} 有 ${kids.length} 个帮手停着等用户，弹卡片告诉他`, { 等什么: kids.map(kid => kid.wait.reason) })
    return true
  }

  /** 分支这一步领到的话里，有没有他在那张卡片上点的。 */
  picked(t: ThreadRecord, messages: readonly Message[]): Picked | undefined {
    const waiting = waitingIn(t)
    for (const m of waiting.length ? messages : []) {
      if (!byOwner(m.source) || !t.clicked?.includes(m.source!.rpcId ?? '')) continue
      const at = this.service.cardOf(t, m), kids = waiting.filter(kid => at !== undefined && kid.wait.card === at), label = (Array.isArray(m.content) ? m.content as Array<{ text?: string }> : []).map(c => c.text ?? '').join('').trim()
      if (kids.length && [DONE, SKIP].includes(label)) return { go: label === DONE, kids }
    }
    return undefined
  }

  /**
   * 把几个收了场的帮手叫回来：停着等用户的（下面），断在半路的（kid-back.ts），都走这里。返回的和给的一个一个对着。
   * 只能在分支自己的一步里叫：分支没在干活，帮手的一步是不放行的。
   * 和派新的一样占项目的位置（dispatch.ts）：放不下的这会儿叫不动，上限是用户定的，不能超。
   * 话是从分支发过去的，来源写着“别的 Agent 说的”，不会被当成用户打的字。
   */
  async reach(branch: HostAgent, projectId: string, kids: ReadonlyArray<{ id: string; text: string }>, signal: AbortSignal): Promise<Reached[]> {
    const { service } = this
    // 它们停着的时候不占名额，DSH 的上限可能已经放回去了：先照有帮手在外面对一遍，不然叫回来的没有空位
    this.calling.set(projectId, (this.calling.get(projectId) ?? 0) + 1)
    try {
      await service.hostLimit.follow()
      return await Promise.all(kids.map(async ({ id, text }): Promise<Reached> => {
        if (!service.dispatch.takeBack(branch, id)) return { how: 'full' }
        try {
          await service.ctx.subagents.sendMessage(branch, id, [{ type: 'text', text }], { signal: AbortSignal.any([signal, AbortSignal.timeout(BACK_MS)]) })
          return { how: 'back' }
        } catch (error) {
          const code = String((error as { code?: unknown } | undefined)?.code)
          return { how: LOST.includes(code) ? 'lost' : code === 'ACTIVATION_LIMIT_REACHED' ? 'full' : 'later', error }
        } finally { service.dispatch.cameBack(branch, id) }
      }))
    } finally { const left = this.calling.get(projectId)! - 1; if (left) this.calling.set(projectId, left); else this.calling.delete(projectId) }
  }

  /**
   * 他点过了：把停着的那几个叫回来，返回要告诉分支的。他点了也不能超过项目的上限。
   * 这会儿叫不动的还留着，卡片再摆一次；再也叫不回来的划掉，它那部分归分支。
   */
  async callBack(branch: HostAgent, threadId: string, { go, kids: asked }: Picked, signal: AbortSignal): Promise<unknown[]> {
    const { service } = this, now = service.threads.get(threadId)!, { name, projectId } = now, { card } = asked[0].wait
    // 同一步里他还说了停的，已经不等了：只叫还停着的
    const kids = waitingIn(now).filter(kid => kid.wait.card === card)
    if (!kids.length) return []
    // 不办了的，回来以后不许再为它等一次
    if (!go) await service.kidResults.write(threadId, list => list.map(kid => kid.wait?.card === card ? { ...kid, waits: WAITS_MAX } : kid))
    const went = (await this.reach(branch, projectId, kids.map(kid => ({ id: kid.id, text: backText(kid, go) })), signal)).map(({ how, error }, i) => {
      const never = how === 'lost' && kids[i].wait.missed === true
      if (error && !signal.aborted) log.warn('帮手', `${name} 的一个帮手${never ? '连着两次叫不回来，它那部分交给分支' : '这会儿叫不回来，卡片再摆一次'}`, error, { 会话: kids[i].id })
      return never ? 'never' as const : how === 'lost' ? 'missed' as const : how
    })
    // 用户正好按了停：没叫回来的跟着这一轮一起收（service.turnOver），点的那一下由 hooks.ts 拿掉
    if (signal.aborted) return []
    const those = (...how: string[]): Waiting[] => kids.filter((_, i) => how.includes(went[i])), back = those('back'), later = those('full', 'missed', 'later'), never = those('never'), names = (list: readonly Waiting[]): string => list.map(kid => kid.name).join('、')
    log.info('帮手', `${name}：用户点了“${go ? DONE : SKIP}”，叫回 ${back.length} 个帮手`, { 叫回: names(back), 这会儿叫不动: names(later), 叫不回来: names(never) })
    const note = pluginNote(NOTE + [
      back.length ? `${go ? `用户说办好了：停着等他的 ${back.length} 个帮手（${names(back)}）接着做了` : `用户说那一步不办了：停着等他的 ${back.length} 个帮手（${names(back)}）正在用手上有的收尾`}，还是原来那几个，做到哪都记得。交给它们的照旧归它们：你不要去做，不要去碰被拦住的那一步，也不要重新派。没有别的活就直接结束这一轮，插件等它们做完，把结果一起给你。` : '',
      later.length ? `有 ${later.length} 个帮手（${names(later)}）这会儿没能接着做${those('full').length ? '（项目里同时干活的满了）' : ''}，还停在那里：你什么都不用做，直接结束这一轮，插件会把卡片再给用户摆一次。` : '',
      never.length ? `有 ${never.length} 个帮手回不来了，别等（${waitingText(never)}）：它那部分现在归你${go ? '接着做完，用户说那一步已经办好了' : '用现在有的收尾，缺什么照实写明'}。先看清它在副本里留下了什么（git status、git diff）。` : '',
    ].filter(Boolean).join('\n\n'), '停着等用户的帮手') as { id: string }
    // 叫回来的，登记在它又开始的那一刻已经换过了（kidResults.news）。它要是马上又停下来等，那是新的一次：这里只动还记着这张卡片的
    await service.kidResults.write(threadId, list => list.map((kid) => {
      if (!kid.wait || kid.wait.card !== card) return kid
      const { reason, note: said, about } = kid.wait, i = kids.findIndex(k => k.id === kid.id), how = went[i]
      return how === 'back' || how === 'never' ? { ...notWaiting(kid), ...how === 'never' ? { told: note.id } : {} }
        : { ...kid, waits: kids[i].waits, wait: { reason, note: said, about, failed: how === 'full' ? 'full' as const : 'other' as const, ...how === 'missed' ? { missed: true as const } : {} } }
    }))
    const t = service.threads.get(threadId)
    if (t) service.kidsWait.handOver(t)
    return [note]
  }

  /** 他打字叫停了：停着的都不再等。返回它们的名字。 */
  async drop(t: ThreadRecord): Promise<string[]> {
    const names = waitingIn(t).map(kid => kid.name)
    if (names.length) await this.service.kidResults.write(t.id, list => list.map(kid => kid.wait ? letGo(kid) : kid))
    return names
  }

  /** 用户在中控让它停，它没在干活、只是有帮手停着等他：不等了，卡片收走，照用户让停的记。返回有没有这回事。 */
  async stop(threadId: string): Promise<boolean> {
    if (!waitingIn(this.service.threads.get(threadId)).length) return false
    await this.service.updateThread(threadId, cur => ({ ...kidsOver(cur), ...cur.status === 'waiting-user' && cur.pendingQuestion?.kids ? { status: cur.askedFrom ?? 'working', pendingQuestion: undefined, ...cur.askedFrom ? {} : { stopped: 'user' as const } } : {} }))
    return true
  }
}
