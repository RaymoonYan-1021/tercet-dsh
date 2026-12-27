/**
 * 不在对话记录里的那几次问模型：DSH 问完不留用量，过后读记录补不回来，只能当场记。一共三种——
 *  - 插件自己“先马上回一句”（quick.ts）、“猜下一句”（suggest.ts）单独问的，它们自己来报；
 *  - DSH 起标题问的；
 *  - 没压成的自动压缩问的（压成了的那一次在记录里，这里不算）。
 * 后两种听 DSH 公开的 llm/stream：每问一次模型都从这里过，请求上写着是哪个对话的（sessionId）、问来做什么（purpose）。
 * 干活的每一步没有 purpose，DSH 会写进记录，这里不看。所以“有 purpose 的在这里、没有的在记录里”，不会两头都算。
 * 例外是压缩：成没成，等 DSH 写下 compaction/end 才定；压成的，把记录里已经有的那一次去掉。
 * 记在哪：分支和它的帮手在 usageSplit 的 aside、kidsAside，中控在项目的 coordinatorAside，都和照记录数的分开放，重新数一遍记录不会碰到它。
 */
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import { addAside, addSplit, asideSpent, stepTokens, usageIn } from './spent.js'

/** “猜下一句”问模型时写在请求上的用途：听 DSH 通知的那一路看到它就不算，由 suggest.ts 自己报，不会算两遍 */
export const GUESS_PURPOSE = 'tercet-dsh-guess'

/** 这一次算在谁头上：thread 是分支的登记编号（kid：是它的帮手问的），没有就是中控。问的时候定，答完时分支可能已经删了。 */
interface Owner { project: string; thread?: string; kid?: true; /** “猜下一句”问的，页面上单独列 */ guess?: true }
type Usage = Record<string, unknown>
type Note = (usage: Usage) => void
interface Chunk { type?: string; usage?: Usage }
interface Request { sessionId?: unknown; purpose?: unknown }
interface Logged { type: string; data?: any }
interface Squeeze { id: string; calls: Array<{ owner: Owner; usage: Usage; at: number }>; kept?: number }

export class Aside {
  /** 正在压缩的对话：这一次压缩里问过的，等它收场再定算不算 */
  private readonly squeezing = new Map<string, Squeeze>()
  /** 已经记过的用量：别的插件把请求改了再问一遍时，同一份会从这里过两回 */
  private readonly seen = new WeakSet<object>()
  /** 登记正在删的分支：用量已经并进项目那一笔，晚到的直接加在那里 */
  private readonly closed = new Set<string>()
  private readonly saving = new Set<Promise<void>>()
  constructor(private readonly service: ThreadsService) {}

  private ownerOf(sessionId: string): Owner | undefined {
    const s = this.service, t = s.threadOfSession(sessionId)
    if (t) return { project: t.projectId, thread: t.id }
    const project = s.projectOfCoordinator(sessionId)
    if (project) return { project: project.id }
    const agent = s.ctx.agents.get(sessionId), branch = agent && s.kids.branchOf(agent)
    return branch && { project: branch.projectId, thread: branch.id, kid: true }
  }

  /** 要替这个对话单独问一次模型：先问这里要一个报用量的办法，答完报一次。不是项目里的对话就没有。 */
  meter(sessionId: string, guess = false): Note | undefined {
    const owner = this.ownerOf(sessionId)
    return owner && (usage => this.add(guess ? { ...owner, guess } : owner, usage))
  }

  private add(owner: Owner, usage: Usage, at = Date.now()): void {
    if (!stepTokens(usage)) return
    const work = this.save(owner, usage, at).catch(error => log.warn('使用情况', '有一次问模型的用量没记上', error, { ...owner, 用量: stepTokens(usage) })).finally(() => this.saving.delete(work))
    this.saving.add(work)
  }
  private async save({ project, thread, kid, guess }: Owner, usage: Usage, at: number): Promise<void> {
    const s = this.service
    if (thread && !this.closed.has(thread) && s.threads.get(thread)) await s.threads.update(thread, t => asideSpent(t, usage, at, kid, guess))
    else if (s.projects.get(project)) await s.projects.update(project, p => thread
      ? { ...p, usageGone: { ...p.usageGone, branches: (p.usageGone?.branches ?? 0) + stepTokens(usage), split: addSplit(p.usageGone?.split, addAside(undefined, usage, at)), ...guess ? { guess: (p.usageGone?.guess ?? 0) + stepTokens(usage) } : {} } }
      : { ...p, coordinatorAside: addAside(p.coordinatorAside, usage, at, guess) })
  }

  /** 这个分支的登记要删了：在路上的先记完，之后再来的直接算进项目那一笔。 */
  async close(threadId: string): Promise<void> {
    this.closed.add(threadId)
    await Promise.all(this.saving)
  }

  /** 接上 DSH 的通知（index.ts 启动时叫一次）。这里出什么错都不能挡着模型答话。 */
  attach(): void {
    this.service.ctx.on('llm/stream', (request: Request, next: () => AsyncIterable<Chunk>) => {
      let note: Note | undefined
      try { note = this.noteFor(request) } catch (error) { log.warn('使用情况', '认不出这一次模型是替谁问的，没算', error) }
      const stream = next()
      return note ? this.watch(stream, note) : stream
    }, { global: true })
    this.service.ctx.on('session/event', (session: { id: string }, event: Logged) => {
      if (event?.type !== 'compaction/summary' && event?.type !== 'compaction/end') return
      try { this.squeezed(session.id, event) } catch (error) { log.warn('使用情况', '没压成的那一次没算上', error) }
    }, { global: true })
  }

  private noteFor({ sessionId, purpose }: Request): Note | undefined {
    if (typeof sessionId !== 'string' || typeof purpose !== 'string' || !purpose || purpose === GUESS_PURPOSE) return undefined
    const owner = this.ownerOf(sessionId)
    if (!owner) return undefined
    if (purpose !== 'compaction') return usage => this.add(owner, usage)
    const id = this.openSqueeze(sessionId)
    // 不在一次压缩里、却说是来压缩的：分不清它进不进记录，不算
    if (id === undefined) { log.warn('使用情况', '有一次压缩对不上是哪一次，没算', undefined, { 会话: sessionId }); return undefined }
    let now = this.squeezing.get(sessionId)
    if (now?.id !== id) this.squeezing.set(sessionId, now = { id, calls: [] })
    const { calls } = now
    return (usage) => { calls.push({ owner, usage, at: Date.now() }) }
  }
  /** 这个对话正在压缩的那一次的编号：DSH 动手前写 compaction/start，收场写 compaction/end，一个对话同时只有一次。 */
  private openSqueeze(sessionId: string): string | undefined {
    const events = (this.service.ctx.sessions.get(sessionId) as { snapshotEvents?(): readonly Logged[] } | undefined)?.snapshotEvents?.()
    const last = events?.findLast(e => e.type === 'compaction/start' || e.type === 'compaction/end')
    return last?.type === 'compaction/start' && typeof last.data?.compactionId === 'string' ? last.data.compactionId : undefined
  }
  private squeezed(sessionId: string, event: Logged): void {
    const now = this.squeezing.get(sessionId)
    if (!now || event.data?.compactionId !== now.id) return
    if (event.type === 'compaction/summary') { now.kept = stepTokens(usageIn(event)); return }
    this.squeezing.delete(sessionId)
    // 记录里已经有的那一次（spent.ts 的 usageIn 会数到）不在这里算
    const inRecord = now.kept ? now.calls.findLastIndex(c => stepTokens(c.usage) === now.kept) : -1
    for (const [i, c] of now.calls.entries()) if (i !== inRecord) this.add(c.owner, c.usage, c.at)
  }

  /** 原样转交，只看一眼用量；报了几回的，后一回是到那时为止的总数，取最后一回。中途断掉、被停下的，报过的也算。 */
  private async *watch(stream: AsyncIterable<Chunk>, note: Note): AsyncGenerator<Chunk> {
    let usage: Usage | undefined
    try {
      for await (const chunk of stream) { if (chunk?.type === 'usage' && chunk.usage) usage = chunk.usage; yield chunk }
    } finally {
      if (usage && !this.seen.has(usage)) { this.seen.add(usage); try { note(usage) } catch (error) { log.warn('使用情况', '有一次问模型的用量没记上', error) } }
    }
  }
}
