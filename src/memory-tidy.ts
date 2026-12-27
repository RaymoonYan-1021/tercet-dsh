/**
 * 「项目设置」的“记忆”页里点“让中控整理”：项目记忆快满时，请中控把说同一件事的合成一条、过时的删掉。
 *  - 请求是插件放进中控对话的（pluginNote），不是用户打的字：摘它当原话，过不了 userOrder、verifyUserQuote，记的也就标不成“用户说的”。用户定的那几条，模型本来就一条也删不了。
 *  - 走 DSH“排到下一轮”那条路：中控正忙就排在后面，自己占一轮，不插进它正说着的话。
 *  - 登记里只记最近发的是哪一条（ThreadProject.memoryTidy），那一轮收场就划掉。“还在路上”每次照收件箱和对话记录现看，不另记状态：DSH 重启、对话被清空以后，都不会一直写着“已发出”。
 *  - 一次最多动五分之一（tidyCap）：是模型自己拿主意，一次改太多，用户看不过来，也不好往回找。删掉、改掉各算一条，和那一次改动存在一起；新记的不算。那一轮里谁开口都一样数：听他说了什么来放宽，猜错过。
 *    动满了的，登记里留一个数（tidyMore），「记忆」页写一句，不到快满也能接着点。
 * 接的地方：routes.ts（点按钮、告诉界面还在不在路上）、hooks.ts（一轮开头认出这条，不当成过时的提示筛掉）、tools-memory.ts（那一轮里删、改要数着）、
 * service.ts 的 noteTurn（记下是哪一轮，界面照它画那一行）、remember 和 forget（数到上限就不动）、index.ts（中控闲下来时划掉）。
 */
import { lookTurnOf, resumedTurns } from './firstlook.js'
import { log } from './log.js'
import { LOOKED_BY, MEMORY_LIMIT, MEMORY_NEAR } from './orchestrate.js'
import { pluginNote } from './quick.js'
import { UserFacingError, type ThreadsService } from './service.js'
import type { HostAgent, ThreadProject } from './types.js'

/** 给界面的记号：这一轮是用户点“让中控整理”叫起来的，那一行画成这句话，不画 DSH 的“收到执行请求”。不是分支的编号。 */
export const TIDY_MARK = 'memory-tidy'
export const TIDY_SUMMARY = '你点了“让中控整理”项目记忆'
/** 一次整理最多动几条：五分之一，至少 3 条。 */
const TIDY_SHARE = 5, TIDY_LEAST = 3
export const tidyCap = (of: number): number => Math.max(TIDY_LEAST, Math.floor(of / TIDY_SHARE))
const capOf = (p: ThreadProject): number => tidyCap(p.memoryTidy?.of ?? p.memory?.length ?? 0), changedOf = (p: ThreadProject): number => p.memoryTidy?.changed ?? 0
export const TIDY_TEXT = [
  `（插件提示，不是用户说的）用户在「项目设置」的“记忆”页点了“让中控整理”项目记忆（最多放 ${MEMORY_LIMIT} 条）。这一轮只整理记忆，照下面做，不用开分支：`,
  `一次最多动五分之一（至少 ${TIDY_LEAST} 条），删掉的、改掉的都算，新记的不算；还能动几条，工具每次会告诉你。先动最该动的，到了上限就停。`,
  `1. 说同一件事的几条合成一条：有详情的先用 project_recall 看过，要紧的别丢；先用 project_remember 记下合好的那一条，再用 project_forget 删掉原来的几条（正好满着 ${MEMORY_LIMIT} 条时先删一条再记，不然会把不相干的一条挪走）。要删的放在同一步里一起删。`,
  '2. 过时的、被后来的推翻了的，用 project_forget 删掉。拿不准的，先用查找工具看一眼项目现在的样子；看了还拿不准，就留着。',
  `3. 用户定的那几条（写着“用户说的”“用户写的”“用户定的”）一条都不要动，你也删不了：只有他自己能在那一页里删。觉得哪条过时了，最后提一句是哪一句，由他定。「项目概况」（${LOOKED_BY}）那一条也留着。`,
  '4. 最后只用一两句话告诉用户：合并了哪些，删掉了哪些；到了上限、还有没整理完的，说他再点一次就接着来。没有可整理的，就直说没有。',
].join('\n')

type Queued = { id?: string }
type Live = HostAgent & { followup?(m: unknown): void; inbox?: { nextTurn?: readonly Queued[]; nextStep?: readonly Queued[] } }

export class MemoryTidy {
  /** 正在发的项目：还没放进收件箱的这一小会儿，别处又点了一下，不发第二条 */
  private sending = new Set<string>()

  constructor(private readonly service: ThreadsService) {}

  private queued(agent: Live, id: string): boolean { return [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].some(m => m.id === id) }

  private events(agent: HostAgent): Parameters<typeof lookTurnOf>[0] { return (agent.session as unknown as { snapshotEvents?: () => Parameters<typeof lookTurnOf>[0] })?.snapshotEvents?.() ?? [] }

  /** 发出去的那条还没办完：中控正忙、它排在后面，或者中控正在办。中控闲着却还排着的不算（用户按过停）：让他能再点一下，见 send。 */
  onTheWay(project: ThreadProject): boolean {
    const sent = project.memoryTidy, agent = sent && sent.session === project.coordinatorSessionId ? this.service.ctx.agents.get(sent.session) as Live | undefined : undefined
    if (!sent || agent?.status !== 'running') return false
    if (this.queued(agent, sent.id)) return true
    // 刚被领出来、还没写进记录的那一下，记录里找不到，也算正在办；早就办完了的，闲下来时已经从登记里划掉了
    const turn = lookTurnOf(this.events(agent), sent.id)
    return !turn || (!turn.reason && !turn.later)
  }

  /** 用户点了按钮：给中控发一条整理的请求。发不了的都说清为什么。 */
  async send(projectId: string): Promise<void> {
    const before = this.service.projects.get(projectId)
    if (!before) throw new UserFacingError('找不到这个项目')
    if (this.sending.has(projectId)) return
    this.sending.add(projectId)
    try {
      this.allowed(before)
      const agent = await this.service.coordinatorAgent(before) as Live
      // 上次发的还排着、没人叫它领（用户按过停，或 DSH 重启过）：叫一声，不再发一条
      if (before.memoryTidy && this.queued(agent, before.memoryTidy.id)) { this.service.wakeIfStuck(agent); return }
      if (typeof agent.followup !== 'function') throw new UserFacingError('这个版本的 DSH 送不过去：直接在中间对话里说“整理一下项目记忆”就行')
      const message = pluginNote(TIDY_TEXT, TIDY_SUMMARY) as { id: string }
      // 先记下、再放话：记不上就不放，免得放了一条认不出来的
      await this.service.projects.update(projectId, (p) => { this.allowed(p); return { ...p, memoryTidy: { id: message.id, session: p.coordinatorSessionId, of: p.memory?.length ?? 0 } } })
      try { agent.followup(message) } catch (error) { await this.clear(projectId, message.id, false); throw error }
      log.info('整理记忆', `「${before.name}」：用户点了“让中控整理”，请求已经发给中控`)
    } finally { this.sending.delete(projectId) }
  }

  /** 现在能不能发；不能就抛出原因。 */
  private allowed(p: ThreadProject): void {
    if (p.archived) throw new UserFacingError('项目归档着，先恢复再整理')
    if (p.paused) throw new UserFacingError('项目已暂停，先点“继续”再整理')
    if (this.onTheWay(p)) throw new UserFacingError('已经发给中控了，等它整理完')
    if ((p.memory?.length ?? 0) < MEMORY_NEAR && !p.tidyMore) throw new UserFacingError(`还不到 ${MEMORY_NEAR} 条，用不着整理`)
  }

  /** 中控现在这一轮是不是整理的那一轮。DSH 重启后自己接着往下走的也算（连着重启几次、中间用户插过话也算），不然接着走就没有上限了。 */
  tidying(agent: HostAgent): boolean {
    const project = this.service.projectOfCoordinator(agent.id), sent = project?.memoryTidy
    if (!sent || sent.session !== project!.coordinatorSessionId) return false
    const events = this.events(agent), turn = lookTurnOf(events, sent.id)
    return Boolean(turn) && ((!turn!.reason && !turn!.later) || Boolean(resumedTurns(events, sent.id)))
  }

  /** 这一次整理还能不能再动一条；不能就是给中控看的原因。 */
  full(p: ThreadProject): string {
    return changedOf(p) < capOf(p) ? '' : `没动：这一次整理已经动了 ${changedOf(p)} 条，到上限了（一次最多动五分之一，免得一次改太多他看不过来）。剩下的留到下次：告诉用户这次动了几条、还有没整理完的，他再点一次“让中控整理”就接着来。`
  }
  /** 又动了一条：和那一次改动存在一起。 */
  counted(p: ThreadProject): Pick<ThreadProject, 'memoryTidy'> { return p.memoryTidy ? { memoryTidy: { ...p.memoryTidy, changed: changedOf(p) + 1 } } : {} }
  /** 动完一条以后告诉中控还能动几条。 */
  leftText(p: ThreadProject): string { const left = capOf(p) - changedOf(p); return left > 0 ? `这一次整理还能再动 ${left} 条。` : '这一次整理能动的到此为止，剩下的留到下次。' }

  /** 一轮开头领到的里面，这一条是不是刚发的整理请求。发出以后项目又暂停、归档了的，不办了。 */
  wanted(agent: HostAgent, message: { id?: string }): boolean {
    const project = this.service.projectOfCoordinator(agent.id)
    return Boolean(message.id) && project?.memoryTidy?.id === message.id && !project!.paused && !project!.archived
  }

  /** 中控闲下来了（index.ts）：那条请求已经不排着了，就是办完了、或者没轮到，从登记里划掉。 */
  turnOver(agent: HostAgent): void {
    let project: ThreadProject | undefined
    try { project = this.service.projectOfCoordinator(agent.id) } catch { return /* 登记读不出来：下次闲下来再划 */ }
    const sent = project?.memoryTidy
    if (project && sent && !this.queued(agent as Live, sent.id)) void log.run('整理记忆', '划掉已经办完的整理请求', () => this.clear(project!.id, sent.id, Boolean(lookTurnOf(this.events(agent), sent.id))))
  }

  /** ran：真的整理过一轮（不是没轮到就作罢的），动满了没有照这一次的记。 */
  private async clear(projectId: string, id: string, ran: boolean): Promise<void> {
    await this.service.projects.update(projectId, p => p.memoryTidy?.id === id ? { ...p, memoryTidy: undefined, ...ran ? { tidyMore: this.full(p) ? changedOf(p) : undefined } : {} } : p)
  }
}
