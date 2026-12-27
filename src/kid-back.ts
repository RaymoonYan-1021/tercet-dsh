/**
 * 帮手断在半路的（DSH 关了、断网、限流、对方服务器出错），把原来那几个叫回来，从停下的地方接着做，不用分支从头再做一遍。
 * 叫回来的还是用户当初让派的那几个：不算新派，不占他说的数，也不多给它们活。
 *
 *  1. 断得怪不怪它，收场时就看好（backFor），记在登记里它那一条上（kidsOut 的 left.back）。用户叫停的、交付过的（over），停着等用户的，做完了的，它自己出的错，都不叫；
 *  2. 插件自己接上的那一轮、用户点了“接着做”开的那一轮（byPlugin）：临时断的由插件全叫回来（resume），分支只要等；
 *  3. 用户打了字开的那一轮：他可能改主意了，插件不猜。告诉分支哪几个还能叫（kid-results.ts 的 unfinishedText），由它看他那句话的意思，用 thread_kids_back 叫（call）。
 *     预算用完停的、副本退回过的，也这样；分支还在干活、单独一个临时断了的，跟着它的结果告诉分支（overText）；
 *  4. 一个帮手在一件活里最多叫回来 BACKS_MAX 次，再断归分支。插件自己叫回来、它一步都没走成又断了的（网还没通）不算；分支用工具叫的都算，不然它会没完没了地叫。叫不回来、位置满了的，照实说归分支，不等。
 *
 * 怎么叫、占不占位置，和叫停着等用户的那几个是同一条路（kid-blocked.ts 的 reach）。对帮手说的话是写死的一段，分支带不了话：带话只有 thread_tell_kids（kid-tell.ts）。
 */
import { setTimeout as nap } from 'node:timers/promises'
import { BUDGET_BACK_TEXT } from './budget.js'
import { waitingIn, type Reached } from './kid-blocked.js'
import { LEFT_FROM, leftLine, recordOf, STATUS_KIDS } from './kid-status.js'
import { pick } from './kid-tell.js'
import { log } from './log.js'
import { GO_ON_TEXT, PICK_UP_TEXT, transient } from './pickup.js'
import { pluginNote } from './quick.js'
import { TASK_PREFIX, type ThreadsService } from './service.js'
import { frameSafe } from './tell.js'
import type { HostAgent, KidLeft, KidOut } from './types.js'

/** 分支叫回帮手用的工具。 */
export const KIDS_BACK = 'thread_kids_back'
/** 一个帮手在一件活里最多叫回来几次。 */
export const BACKS_MAX = 2
const NOTE = '（插件提示，不是用户说的）'

/** 对它说的。为什么断、断了多久插件说不准，就不说；隔了很久才叫起来，它前面的对话可能已经压缩过：该怎么接，这一条自己就说全。 */
const BACK_TEXT = `${NOTE}你手上的活做到一半断了，现在接着做：还是原来那件事，派给你的范围和规矩都没变。先重新看一眼现在的样子，别照断之前记得的来：文件可能被别人改过，你写到一半的可能不完整；断的时候正跑着的命令，先看清它成没成、留下了什么，再定要不要重跑。看清了，从停下的地方接着做，做好的不用重做。做完照旧写最后的回答。`
/** 归分支接着做的，怎么接。 */
export const TAKE_OVER = '先看清它们在副本里留下了什么（git status、git diff），写到一半的别当成做好了，再接着往下做。'
const THEIRS = '还是原来那几个，做到哪都记得。交给它们的照旧归它们：你不要去做，不要动它们手上的文件，也不要重新派。没有交给它们的活才接着做；没有就直接结束这一轮，插件等它们都做完，把结果一起给你。'

/** 一轮是怎么完的（turn/end 里写的）。 */
interface End { kind?: string; reason?: { kind?: string }; error?: unknown }
type Logged = { type: string; time?: unknown; data?: any }
/** 最后那一轮怎么完的；开了头、没有收场的（DSH 被强行结束）就没有。 */
export function endOf(events: readonly Logged[] | undefined): End | undefined {
  const edge = events?.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
  return edge?.type === 'turn/end' ? edge.data?.reason : undefined
}
const byExit = (end: End): boolean => end.kind === 'aborted' && ['parent', 'disposed'].includes(String(end.reason?.kind))

/** 停了的这一个能不能叫回来，见 types.ts 的 KidLeft。own 是它自己那一轮怎么完的；branch 是跟着分支一起停的，分支那一轮怎么完的（不知道的不叫）。用户叫停的在 kidsOver 里另有记号，这里不管。 */
export function backFor(why: KidLeft['why'], own: End | undefined, branch?: { end: End | undefined }): KidLeft['back'] {
  if (why === 'quit') return 'now'
  if (branch && ['stopped', 'refused'].includes(why)) {
    const { end } = branch
    return !end ? undefined : end.kind === 'error' ? transient(end.error) ? 'now' : 'ask' : end.kind === 'aborted' ? byExit(end) ? 'now' : undefined : 'ask'
  }
  return why === 'error' && transient(own?.error) ? 'now' : why === 'refused' ? 'ask' : undefined
}

/** 这一个还能不能叫回来。还在做的（kids.out）由问的人自己去掉。 */
export const mayReturn = (kid: Pick<KidOut, 'left' | 'over' | 'wait' | 'result' | 'backs'>): KidLeft['back'] => kid.over || kid.wait || kid.result !== undefined || (kid.backs ?? 0) >= BACKS_MAX ? undefined : kid.left?.back

const namesOf = (kids: readonly KidOut[]): string => kids.map(kid => frameSafe(kid.name, 40) || kid.id.slice(0, 8)).join('、')

export class KidBack {
  /** 正在叫的那几个（对话编号）：分支一步里可能并排叫两次 */
  private readonly busy = new Set<string>()
  /** DSH 说读不到它的对话，隔多久再叫一次（测试里会调小）。它刚重启时会一时读不到，再叫还这样才当它回不来了。 */
  againMs = 1500
  constructor(private readonly service: ThreadsService) {}

  /** 这一轮是不是插件自己接上的，或者用户点了“接着做”开的，而且没有谁另外说了话。 */
  byPlugin(claimed: ReadonlyArray<{ content?: unknown; source?: { kind?: string } }>): boolean {
    const texts = [PICK_UP_TEXT, GO_ON_TEXT, BUDGET_BACK_TEXT].map(text => TASK_PREFIX + text)
    const ours = (m: { content?: unknown; source?: { kind?: string } }): boolean => m.source?.kind === 'agent-message' && Array.isArray(m.content) && m.content.some(c => texts.includes(String((c as { text?: unknown } | null)?.text)))
    return claimed.some(ours) && claimed.every(m => ours(m) || !['user', 'agent-message'].includes(String(m.source?.kind)))
  }

  /** 分支刚停下（index.ts 闲下来那一处）：是临时断的、有帮手没做完，待会儿多半还叫回来。那几行进度、几个帮手各改了哪些文件的账先留着，接得上。 */
  broke(agent: HostAgent): boolean {
    const t = this.service.threadOfSession(agent.id), end = endOf(recordOf(agent))
    return Boolean(t?.kidsOut?.some(kid => !kid.over && kid.result === undefined)) && backFor('stopped', undefined, { end }) === 'now'
  }

  /** 插件自己接上的那一轮：这几个都叫回来，返回要告诉分支的。在分支自己的一步里叫（hooks.ts）。被停下了的返回空的，没叫的跟着这一轮一起收。从不往外抛：抛出去，分支这一轮就开不了。 */
  async resume(branch: HostAgent, threadId: string, kids: readonly KidOut[], signal: AbortSignal): Promise<unknown[]> {
    const { service } = this, { back, full, gone } = await this.bring(branch, threadId, kids, signal, true).catch((error) => {
      log.error('帮手', '把断了的帮手叫回来时出错，没回来的归分支', error, { 会话: branch.id })
      const t = service.threads.get(threadId), out = new Set(t ? service.kids.out(t).map(kid => kid.id) : [])
      return { back: kids.filter(kid => out.has(kid.id)), full: [], gone: kids.filter(kid => !out.has(kid.id)) }
    }), mine = [...full, ...gone]
    if (signal.aborted) return []
    const failed = service.threads.get(threadId)?.kidsFailed ?? []
    const note = pluginNote(NOTE + [
      back.length ? `刚才断掉的时候，你派的 ${back.length} 个帮手（${namesOf(back)}）还没做完，插件已经把它们叫回来接着做了：${THEIRS}` : '',
      mine.length ? `${back.length ? '另外' : '刚才断掉的时候，你派的帮手里'}有 ${mine.length} 个没能叫回来，别等，它们那部分现在归你：${[full.length ? `${namesOf(full)}（这个项目同时干活的 Agent 满了）` : '', gone.length ? `${namesOf(gone)}（DSH 叫不起来）` : ''].filter(Boolean).join('、')}。${TAKE_OVER}\n它们各自做到哪了，${LEFT_FROM}：\n${mine.slice(0, STATUS_KIDS).map(kid => leftLine(kid.name, service.kidBlocked.about(branch, kid.id), kid.left, failed.find(f => f.id === kid.id))).join('\n')}` : '',
    ].filter(Boolean).join('\n\n'), '断了的帮手') as { id: string }
    const told = new Set(mine.map(kid => kid.id))
    if (told.size) await service.kidResults.write(threadId, list => list.map(kid => told.has(kid.id) ? { ...kid, told: note.id } : kid))
    return [note]
  }

  /** 分支用工具叫（thread_kids_back）：只有叫哪几个，带不了话。返回说给它听的。从不往外抛。 */
  async call(agent: HostAgent | undefined, names: readonly string[], signal: AbortSignal): Promise<string> {
    const { service } = this
    let mine: KidOut[] = []
    try {
      const t = agent && service.threadOfSession(agent.id)
      if (!agent || !t) return '没叫：只有分支能把自己派的帮手叫回来。'
      if (service.asks.quietIn(agent)) return '没叫：这一轮只是来答一句话的，叫不了帮手。'
      if (!names.length) return '没叫：写清叫哪几个，用派它时返回的名字。'
      const { kids, wrong } = pick(service.kidTell.mine(agent, t), names), out = new Set(service.kids.out(t).map(kid => kid.id)), waits = new Set(waitingIn(t).map(kid => kid.id)), entry = (id: string): KidOut | undefined => t.kidsOut?.find(kid => kid.id === id)
      const on = kids.filter(kid => out.has(kid.id) || this.busy.has(kid.id)), held = kids.filter(kid => !on.includes(kid) && waits.has(kid.id)), rest = kids.filter(kid => !on.includes(kid) && !held.includes(kid))
      mine = rest.flatMap((kid) => { const known = entry(kid.id); return known && mayReturn(known) ? [{ ...known, name: known.name || kid.name }] : [] })
      const never = rest.filter(kid => !mine.some(k => k.id === kid.id)), spent = never.filter(kid => (entry(kid.id)?.backs ?? 0) >= BACKS_MAX), other = never.filter(kid => !spent.includes(kid)), said = (list: ReadonlyArray<{ name: string }>): string => list.map(kid => kid.name).join('、')
      // 到这里一步都没等过：并排叫的两次，后一次看得到前一次正在叫
      for (const kid of mine) this.busy.add(kid.id)
      const { back, full, gone } = mine.length ? await this.bring(agent, t.id, mine, signal) : { back: [], full: [], gone: [] }
      return [
        back.length ? `叫回来了：${namesOf(back)} 接着往下做了，${THEIRS}` : '',
        full.length ? `没叫动：${namesOf(full)}，这个项目同时干活的 Agent 满了。不要等，也不要反复叫。` : '',
        gone.length ? `叫不回来：${namesOf(gone)}，DSH 叫不起来了，别等。` : '',
        spent.length ? `叫不回来：${said(spent)} 已经叫回来过 ${BACKS_MAX} 次，又断了，不再叫。` : '',
        other.length ? `叫不回来：${said(other)} 做完了、被用户叫停了，或者不是断在半路的。` : '',
        full.length + gone.length + never.length ? `没叫回来的，没做完的那部分归你，用户不要了的不用做。${TAKE_OVER}` : '',
        on.length ? `${said(on)} 正在做，不用叫，等它的结果。` : '',
        held.length ? `${said(held)} 停在那里等用户办事，插件会用卡片问他，你不用叫。` : '',
        wrong.length ? `你没有派过叫 ${wrong.map(name => `“${frameSafe(name, 40)}”`).join('、')} 的帮手：写派它时返回的名字。` : '',
      ].filter(Boolean).join('\n')
    } catch (error) {
      log.warn('帮手', '没能把断了的帮手叫回来', error, { 会话: agent?.id })
      return `没叫成：${service.describeError(error).slice(0, 200)}。不要反复叫，它们那部分你自己接着做。${TAKE_OVER}`
    } finally { for (const kid of mine) this.busy.delete(kid.id) }
  }

  /** 真的去叫。次数先记下再叫：它一动 DSH 就又关了，下次也数得到；没叫成的退回去。叫回来的归谁做，跟分支说过了，下一步不再说。 */
  private async bring(branch: HostAgent, threadId: string, kids: readonly KidOut[], signal: AbortSignal, auto = false): Promise<{ back: KidOut[]; full: KidOut[]; gone: KidOut[] }> {
    const { service } = this, { name, projectId } = service.threads.get(threadId)!, went = new Map<string, Reached>(), since = Date.now()
    const mark = (which: readonly KidOut[], how: (kid: KidOut) => KidOut): Promise<void> => service.kidResults.write(threadId, list => list.map(kid => which.some(k => k.id === kid.id) ? how(kid) : kid))
    const send = async (some: readonly KidOut[]): Promise<void> => { (await service.kidBlocked.reach(branch, projectId, some.map(({ id }) => ({ id, text: BACK_TEXT })), signal)).forEach((how, i) => went.set(some[i]!.id, how)) }
    const those = (...how: string[]): KidOut[] => kids.filter(kid => how.includes(went.get(kid.id)?.how ?? 'later'))
    await mark(kids, ({ auto: _, ...kid }) => ({ ...kid, backs: (kid.backs ?? 0) + 1, since, ...auto ? { auto: true as const } : {} }))
    await send(kids)
    const again = those('lost')
    if (again.length) await nap(this.againMs, undefined, { signal }).then(() => send(again), () => undefined)
    const back = those('back'), full = those('full'), gone = those('lost', 'later')
    // 归了分支就不再叫了；正叫着就被停下的（多半是 DSH 又关了）不算，下次还能叫
    if (full.length + gone.length) await mark([...full, ...gone], kid => ({ ...kid, backs: (kid.backs ?? 1) - 1, ...signal.aborted ? {} : { over: true as const } }))
    for (const kid of signal.aborted ? [] : gone) log.warn('帮手', `${name} 的一个断了的帮手叫不回来，它那部分交给分支`, went.get(kid.id)?.error, { 会话: kid.id })
    log.info('帮手', `${name}：把断了的帮手叫回来接着做`, { 叫回: namesOf(back), 位置满了: namesOf(full), 叫不回来: namesOf(gone) })
    const t = service.threads.get(threadId)
    if (t) service.kidsWait.handOver(t)
    return { back, full, gone }
  }
}
