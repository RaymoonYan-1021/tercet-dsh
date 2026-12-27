/**
 * 帮手：分支派出去的子 Agent（DSH 的 subagent 工具起的），在分支自己的副本里干活。
 * 谁是帮手、是哪个分支的、现在还有哪几个、怎么全停下、谁来了谁走了，都只问这一个文件。
 *
 * 认帮手只看 DSH 记在它对话开头、以后不变的两样：它是子 Agent（origin），上级是哪个对话（parentSession）。
 * 不看分支的 Agent 还在不在：DSH 每轮一结束就把它收走，下一轮再建一个新的，对话编号一直是那一个。
 * 光有上级不算：用户从对话里岔出去的旁聊也记着上级，那不是帮手。分支自己也是子 Agent，可它的上级是中控，不是分支。
 */
import { log } from './log.js'
import type { HostAgent, HostContext, ThreadRecord } from './types.js'

/** 一棵树（中控、它的分支、分支的帮手）里最多同时开几个子 Agent：DSH 没说的时候才用这个数。 */
export const LIMIT_WHEN_UNKNOWN = 8
/** 叫停以后这么久还没走，就算没停下来（平常不到一秒）。 */
export const LEAVE_MS = 10_000

/** 用工具写文件的那几种叫法。 */
const WRITES = ['write', 'edit', 'apply_patch']

/** 一个帮手来了、走了。走了的时候，它已经不在 alive 里，它的结果也已经放进了分支的收件箱（分支还在的话）。 */
export interface KidNews {
  kind: 'started' | 'settled'
  /** 分支的登记编号（ThreadRecord.id） */
  branchId: string
  /** 帮手的对话编号 */
  kidId: string
  /** 走了以后对话记录还读得到。插件是在它干活时重新装上的，走的那一次没有 */
  agent?: HostAgent
  /** 走的时候：completed 做完了，aborted 被停下，refusal 有一步没放行，error 出错，max-tokens 写不下了 */
  stopReason?: string
  /** 走的时候：是跟着分支一起停的（stopAll） */
  withBranch?: true
}

export class Kids {
  private readonly listeners = new Set<(news: KidNews) => unknown>()
  private readonly seen = new Map<string, HostAgent>()
  /** 叫停了、还没走的（对话编号） */
  private readonly stopping = new Set<string>()
  private cannotList = false
  /** 名单上没有了、却还没听说它走了的帮手：从什么时候起看不见的（编号 → 时间） */
  private readonly vanished = new Map<string, number>()
  /** 走了的帮手里，用工具写过文件的（编号） */
  private readonly writers = new Set<string>()
  /** 看不见了以后，等多久还没听说它走了，就不再等它（测试里会调小）。 */
  lostMs = 10_000
  /** 开工的不是帮手（多半是分支）：叫一声，给的是它上级的对话编号（index.ts 接上）。 */
  otherStarted: (parentId: string) => void = () => undefined
  constructor(private readonly ctx: HostContext, private readonly branchBySession: (sessionId: string) => ThreadRecord | undefined) {}

  /** 这个 Agent 是哪个分支的帮手；不是帮手（分支、中控、普通对话）就没有。 */
  branchOf(agent: HostAgent): ThreadRecord | undefined {
    const header = agent.session?.header
    return header?.origin === 'subagent' && header.parentSession ? this.branchBySession(header.parentSession) : undefined
  }

  /** 这个分支现在还没走的帮手：正在干活的，和停着但收件箱里还有话的（两种都占着名额）。 */
  alive(t: Pick<ThreadRecord, 'sessionId'>): HostAgent[] { return t.sessionId ? this.under(t.sessionId) : [] }

  /** 上级是这个分支对话的帮手，还没走的。分支的登记已经删掉、branchOf 认不出来了时用它。 */
  under(sessionId: string): HostAgent[] {
    if (typeof this.ctx.agents.list !== 'function') {
      if (!this.cannotList) { this.cannotList = true; log.error('帮手', '看不到分支还有哪些帮手', new Error('这个版本的 DSH 没有 agents.list')) }
      return []
    }
    return [...this.ctx.agents.list()].filter(a => a.session?.header?.origin === 'subagent' && a.session.header.parentSession === sessionId)
  }

  /**
   * 这个分支还没交代完的帮手：alive 的那些，加上刚从名单上拿掉、结果还没放进分支收件箱的。
   * DSH 收一个帮手分两步，先从名单上拿掉，过一会儿才放结果、说它走了。中间这一下当成“都做完了”，分支的一轮就关了，那份结果没有人收。
   */
  out(t: ThreadRecord): HostAgent[] {
    const out = this.alive(t), listed = new Set(out.map(a => a.id)), now = Date.now()
    for (const [id, agent] of [...this.seen]) {
      if (listed.has(id) || this.branchOf(agent)?.id !== t.id) continue
      // 列不出名单的 DSH，还能一个一个问
      if (this.ctx.agents.get(id)) { out.push(agent); continue }
      const since = this.vanished.get(id) ?? now
      this.vanished.set(id, since)
      if (now - since < this.lostMs) { out.push(agent); continue }
      this.seen.delete(id); this.vanished.delete(id)
      log.warn('帮手', `${t.name} 的一个帮手不在了，DSH 却一直没说它走了：不再等它，它的结果可能没有送到`, undefined, { 会话: id })
    }
    return out
  }

  /** 帮手的名字，和分支派它时 DSH 回的那个一样（branch-1/agent-1）；问不到就用编号的开头。 */
  nameOf(kid: HostAgent): string {
    try { const name = this.ctx.subagents.namesOf?.(kid)?.self; if (name) return name } catch { /* 它刚被收走 */ }
    return kid.id.slice(0, 8)
  }

  /** 这个走了的帮手有没有用工具写过文件（用命令改的看不出来）。 */
  wrote(kidId: string | undefined): boolean { return kidId !== undefined && this.writers.has(kidId) }

  /**
   * 让这个分支的帮手都停下，返回叫停了几个。DSH 停分支时不管它的帮手，要一个一个停。
   * 当场返回；真的走掉要再过一会儿（几十毫秒），走了会有 settled。
   * 收件箱一起清：停是留着收件箱的，不空的话它不走，一直占着名额。
   * 分支一停，DSH 的通知里就叫它（index.ts），所以从不往外抛。没停成的、过了时候还没走的记日志；那样的下一步也开不了（service.beforeStep）。
   */
  stopAll(t: ThreadRecord): number {
    let stopped = 0
    try {
      for (const kid of this.alive(t)) {
        try {
          this.stopping.add(kid.id)
          this.ctx.subagents.interrupt?.(kid.id, { kind: 'user' })
          ;(kid as unknown as { inbox?: { clear?(): void } }).inbox?.clear?.()
          stopped++
        } catch (error) { log.error('帮手', `没能停下 ${t.name} 的一个帮手`, error, { 会话: kid.id }) }
      }
      if (stopped) void this.gone(t, LEAVE_MS).then((all) => { if (!all) log.error('帮手', `${t.name} 的帮手叫停了还没走`, new Error(`等了 ${LEAVE_MS} 毫秒`), { 会话: this.out(t).map(kid => kid.id) }) }).catch(error => log.warn('帮手', `没能看 ${t.name} 的帮手走了没有`, error))
    } catch (error) { log.error('帮手', `没能停下 ${t.name} 的帮手`, error) }
    return stopped
  }

  /** 这个帮手是不是叫停了：它这时候收场，是因为分支停了。它的结果送出来以后就不记了。 */
  told(kidId: string): boolean { return this.stopping.has(kidId) }

  /** 叫停过的帮手都走干净了没有，最多等这么久；没叫停过的不等。走之前它们可能还在写副本：要动副本的先等这个。 */
  async gone(t: ThreadRecord, ms: number, signal?: AbortSignal): Promise<boolean> {
    const left = () => this.out(t).some(kid => this.told(kid.id)), end = Date.now() + ms
    while (left() && !signal?.aborted && Date.now() < end) await new Promise<void>((done) => { setTimeout(done, 50).unref?.() })
    return !left()
  }

  /** 这个分支派过的帮手，各自的对话编号：照 DSH 记在分支对话里的名单，没开着的对话、DSH 重启以后都读得到。读不到的写日志，只给登记里还记着的。 */
  async chats(t: Pick<ThreadRecord, 'name' | 'sessionId' | 'kidsOut'>, ms = 5000): Promise<string[]> {
    const ids = new Set((t.kidsOut ?? []).map(kid => kid.id))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const controller = this.ctx.get('sessionController') as { projections?(r: { sessionId: string }, signal: AbortSignal): Promise<{ values?: { subagentCatalog?: ReadonlyArray<{ id?: unknown }> } } | null> } | undefined
      if (!t.sessionId || typeof controller?.projections !== 'function') return [...ids]
      const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`等了 ${ms} 毫秒 DSH 还没回话`)), ms) })
      const got = await Promise.race([controller.projections({ sessionId: t.sessionId }, AbortSignal.timeout(ms)), late])
      for (const kid of got?.values?.subagentCatalog ?? []) if (typeof kid.id === 'string') ids.add(kid.id)
    } catch (error) { log.warn('帮手', `没读到 ${t.name} 派过哪些帮手，它们的对话记录可能留在磁盘上`, error, { 会话: t.sessionId }) } finally { clearTimeout(timer) }
    return [...ids]
  }

  /**
   * 这棵树现在占了几个名额、一共几个：分支自己也算在内，这个项目别的分支、它们的帮手都算。
   * 上限是 DSH 的设置，运行时能改，每次现问。agent 是中控、分支、帮手哪个都行，要还活着。running 问不到就没有。
   */
  slots(agent: HostAgent): { running?: number; limit: number } {
    try { const now = this.ctx.subagents.capacityOf?.(agent); if (now) return { running: now.running, limit: now.limit } } catch { /* 它刚被收走：只说上限 */ }
    return { limit: this.ctx.subagents.maxActiveSubagents ?? LIMIT_WHEN_UNKNOWN }
  }

  /** 有帮手来、走的时候叫一声；返回取消的办法。叫的时候出错只记日志。 */
  onNews(listener: (news: KidNews) => unknown): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 接上 DSH 的通知（index.ts 启动时叫一次）。 */
  attach(): void {
    const tell = (kind: KidNews['kind'], info: { id?: unknown; parentSessionId?: unknown; stopReason?: unknown } | undefined) => {
      const kidId = String(info?.id ?? ''), agent = kind === 'started' ? this.ctx.agents.get(kidId) : this.seen.get(kidId)
      const told = this.stopping.delete(kidId)
      this.seen.delete(kidId); this.vanished.delete(kidId)
      const branch = this.branchBySession(String(info?.parentSessionId ?? ''))
      if (!branch) return
      if (kind === 'started' && agent) this.seen.set(kidId, agent)
      if (kind === 'settled' && agent && wroteFiles(agent)) this.writers.add(kidId)
      const news: KidNews = { kind, branchId: branch.id, kidId, ...agent ? { agent } : {}, ...typeof info?.stopReason === 'string' ? { stopReason: info.stopReason } : {}, ...kind === 'settled' && told ? { withBranch: true } : {} }
      log.info('帮手', `${branch.name} 的一个帮手${kind === 'started' ? '开始了' : '走了'}`, { 会话: kidId, ...news.stopReason ? { 怎么走的: news.stopReason } : {} })
      // 各听各的：一个出错不挡别的，也不能抛出去（没人接的失败会让整个 DSH 退出）
      for (const listener of this.listeners) void (async () => { await listener(news) })().catch(error => log.error('帮手', '有帮手来去，要知道的一块没处理成', error, { 会话: kidId }))
    }
    this.ctx.on('subagent/start', (info: { id?: unknown; parentSessionId?: unknown }) => { tell('started', info); const parent = String(info?.parentSessionId ?? ''); if (parent && !this.branchBySession(parent)) this.otherStarted(parent) })
    this.ctx.on('subagent/end', (info: { id?: unknown; parentSessionId?: unknown; stopReason?: unknown }) => tell('settled', info))
  }
}

/** 对话记录里有没有用工具写过文件。读不到就当没有：只关系到分支没交付就要停时，提不提醒它一句。 */
function wroteFiles(agent: HostAgent): boolean {
  try {
    const events = (agent.session as unknown as { snapshotEvents?: () => ReadonlyArray<{ type: string; data?: { name?: unknown; toolName?: unknown } }> }).snapshotEvents?.() ?? []
    return events.some(e => e.type === 'tool/call' && WRITES.includes(String(e.data?.name ?? e.data?.toolName ?? '')))
  } catch { return false }
}
