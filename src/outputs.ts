/**
 * 「产出」：整个项目里做好的东西（文档、图片、视频、网页、文件）的一份登记。右栏总览最上面那一栏、每个正在做的分支下面的小图，读的都是它。
 *  - 登记挂在项目名下，不挂在分支上：分支删了，它交过的照样在。东西自己不在这里：文档的正文在 papers.ts 的文件夹里（分支删了跟着登记留下），文件还在它原来的地方——
 *    分支的副本收走以后，只有写回过项目的还打得开，别的卡片上照实写“找不到”。
 *  - 同一份只有一条（keyOf）：文档认编号，文件认“哪个分支的哪个文件”。改了就更新原来那条。同一轮里交的几张图片合成一张卡片（batch）。
 *  - 不收的（wanted）：看过的网页（那是它看的，不是它做的）、代码和脚本、日志、临时文件，只看后缀。
 *  - “新内容”（fresh）：分支新做的、改过的，他还没打开过。他自己改的只更新时间。文件是在分支一轮说完时比一次内容（turnOver）：直接改了文件、没有再交一次的也认得出来。
 *  - 上限只管列不列，从不删东西：文件一个项目最多记 FILES_MAX 条，挤最旧的、没置顶的；文档的登记一条都不挤，只是列的时候（总览那一栏、“查看全部”、“一共几份”）最多列 PAPERS_LISTED 份，
 *    多出来的里最旧的、看过、没置顶的先不列（listed），删掉几份就又列得出来。没列出来的照样有人认领：正文和版本记录不会被 papers.ts 的清理收走。文档占多少磁盘归 papers.ts 管。
 *  - 存在自己的一张表里（tercet_dsh_outputs，一个项目一行）。DSH 的存储写完盘才换上新值，所以现在是什么样只看内存里这一份。存储打不开时只记在内存里。
 *    这里有没有列着，从来不是删文档的理由：每天的清理一份文档都不收（papers.ts 的 sweep）。
 *  - 界面每两秒问一次的那份里只有最前面 TOP_MAX 张，加上正在做的分支各自的几张（view），只读登记、不碰磁盘；全部的点了“查看全部”才来取（all）。
 *  - 卡片上的字、他点了什么，都不进给模型看的东西，也不算他的命令。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import type { ShownView } from './shown.js'
import type { HostAgent, KvTable, ShownRecord, ThreadProject, ThreadRecord } from './types.js'
import { isInside } from './util.js'

export const FILES_MAX = 200, PAPERS_LISTED = 300
/** 总览最上面最多排这么多张，再多的在“查看全部”里；一个分支下面最多给这么多张小图。 */
export const TOP_MAX = 10, UNDER_MAX = 8
/** 他接连着改的，时间不用一秒一存。 */
const TYPED_EVERY_MS = 60_000
/** 再大的文件不读内容，只比大小。 */
const HASH_MAX = 64 * 1024 * 1024
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i
/** 代码、脚本、日志、临时文件：交过卡片的也不列。 */
const SCRAP = /^\.(?:[cm]?[jt]sx?|py|pyw|ipynb|rb|pl|lua|php|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|fs|vb|vbs|sh|bash|zsh|fish|ps1|psm1|bat|cmd|css|scss|less|sql|gd|vue|svelte|log|tmp|temp|bak|old|swp|lock|pid|cache|patch|diff)$/i

/** 登记里的一条。item 是对话里那张卡片（同一个文件交过几次，是最后那张）；who 是分支的名字，分支删了以后靠它；batch 是哪一轮一起交的图片；look 是文件上次的大小、时间和内容的指纹。 */
export interface OutputRecord {
  key: string; threadId: string; sessionId: string; who: string
  item: Pick<ShownRecord, 'id' | 'kind' | 'title' | 'at' | 'path' | 'call' | 'raw' | 'filed'>
  changed: string; batch?: string; fresh?: true; pinned?: string; look?: string
  /** 分支已经删了 */
  gone?: true
}
export interface OutputRow { id: string; list: OutputRecord[] }
/** 给界面的一张卡片。key 是这张卡片的编号；session、id 是打开它用的；pictures：几张图片合成的一张，有哪几张；who：分支已经删了才有，别的照现在的标题。 */
export interface OutputView extends Omit<ShownView, 'messageId' | 'url' | 'shot'> { key: string; session: string; threadId: string; changed: string; fresh?: true; pinned?: true; who?: string; pictures?: Array<{ id: string; title: string; path: string }> }

const isDoc = (x: Pick<ShownRecord, 'kind'>): boolean => x.kind === 'text'
const isPicture = (x: Pick<ShownRecord, 'kind' | 'path'>): boolean => x.kind === 'file' && PICTURE.test(x.path ?? '')
export const wanted = (x: Pick<ShownRecord, 'kind' | 'path'>): boolean => isDoc(x) || (x.kind === 'file' && !SCRAP.test(extname(x.path ?? '')))
export const keyOf = (threadId: string, x: Pick<ShownRecord, 'id' | 'kind' | 'path'>): string => isDoc(x) || !x.path ? x.id : `${threadId}|${x.path.replace(/\\/g, '/').toLowerCase()}`
/** 哪几条是同一张卡片：同一批的图片合在一起，别的各是各的。 */
export const cardOf = (o: OutputRecord): string => o.batch && isPicture(o.item) ? 'batch:' + o.batch : o.key
/** 合成一张张卡片，排好：置顶的在前（后置顶的更前），其余最近改过的在前。一张里的几条照交的先后。 */
export function cardsOf(list: readonly OutputRecord[]): OutputRecord[][] {
  const cards = new Map<string, OutputRecord[]>()
  for (const o of list) { const key = cardOf(o), had = cards.get(key); if (had) had.push(o); else cards.set(key, [o]) }
  const last = (card: OutputRecord[], of: (o: OutputRecord) => string | undefined): string => card.reduce((top, o) => { const at = of(o) ?? ''; return at > top ? at : top }, '')
  return [...cards.values()].map(card => ({ card: card.sort((a, b) => a.item.at.localeCompare(b.item.at)), pinned: last(card, o => o.pinned), changed: last(card, o => o.changed) }))
    .sort((a, b) => b.pinned.localeCompare(a.pinned) || b.changed.localeCompare(a.changed)).map(x => x.card)
}
/** all 里超出 max 的那几条，从最旧的数起；may 不许的、置顶的不算。 */
const over = (all: OutputRecord[], max: number, may: (o: OutputRecord) => boolean): OutputRecord[] => all.length <= max ? [] : all.filter(o => !o.pinned && may(o)).sort((a, b) => a.changed.localeCompare(b.changed)).slice(0, all.length - max)
/** 登记里的文件照上限收，文档一条都不动。keep 是刚放的那一条。 */
export function fit(list: readonly OutputRecord[], keep?: OutputRecord): { left: OutputRecord[]; out: OutputRecord[] } {
  const out = over(list.filter(o => !isDoc(o.item)), FILES_MAX, o => o !== keep), gone = new Set(out)
  return { left: list.filter(o => !gone.has(o)), out }
}
/** 列得出来的：文档太多时，最旧的、看过、没置顶的先不列。只是不列，登记还在。 */
export function listed(list: readonly OutputRecord[]): OutputRecord[] {
  const hidden = new Set(over(list.filter(o => isDoc(o.item)), PAPERS_LISTED, o => !o.fresh))
  return list.filter(o => !hidden.has(o))
}
/** 界面要的头几张：最上面那一栏的，加上正在做的分支各自的几张。 */
export function pickFor(cards: readonly OutputRecord[][], running: ReadonlySet<string>): OutputRecord[][] {
  const count = new Map<string, number>()
  return cards.filter((card, i) => { const id = card[0]!.threadId, n = count.get(id) ?? 0; count.set(id, n + 1); return i < TOP_MAX || (running.has(id) && n < UNDER_MAX) })
}
const bare = (id: string): string => id.replace(/^session-/, '')
const readable = (o: OutputRecord): boolean => typeof o?.key === 'string' && typeof o.threadId === 'string' && typeof o.item?.id === 'string' && typeof o.changed === 'string'
const slim = ({ id, kind, title, at, path, call, raw, filed }: ShownRecord): OutputRecord['item'] => ({ id, kind, title, at, ...path ? { path } : {}, ...call ? { call } : {}, ...raw ? { raw } : {}, ...filed ? { filed } : {} })

export class Outputs {
  private table?: KvTable<OutputRow>
  private readonly lists = new Map<string, OutputRecord[]>()
  private readonly saving = new Map<string, Promise<void>>()
  constructor(private readonly service: ThreadsService) {}

  /** 存储打开了（index.ts）。 */
  open(table: KvTable<OutputRow>): void {
    let odd = false
    for (const [id, row] of table.entries()) {
      if (!Array.isArray(row?.list) || !row.list.every(readable)) odd = true
      const list = Array.isArray(row?.list) ? row.list.filter(readable) : []
      // 分支登记里没有它的分支：先当成分支已经删了来显示。登记可能只是退回了旧的，所以分支又有了就改回来；文件夹不在的文档也照样列着，点开写着找不到了，由他自己拿掉
      for (const o of list) if (!this.service.threads.get(o.threadId)) o.gone = true; else delete o.gone
      this.lists.set(id, list)
    }
    if (odd) log.warn('产出', '有几条登记读不懂，没有显示')
    this.table = table
    for (const id of this.lists.keys()) this.adopt(id)
  }
  /** 插件要卸下：等手上的写完。 */
  async close(): Promise<void> { await Promise.allSettled([...this.saving.values()]); this.table = undefined }

  /** 一个项目的登记。这一版之前交过的卡片没有登记：第一次用到时照各分支的卡片补上，都算他看过的。but：正要记的这一张不在这里补。 */
  private of(projectId: string, but?: string): OutputRecord[] {
    if (!this.lists.has(projectId)) { this.lists.set(projectId, []); this.adopt(projectId, but) }
    return this.lists.get(projectId)!
  }
  private adopt(projectId: string, but?: string): void {
    const list = this.lists.get(projectId)!, known = new Set(list.map(o => o.key))
    for (const t of this.service.threadsOf(projectId)) for (const x of t.shown ?? []) {
      const key = keyOf(t.id, x), had = list.find(o => o.key === key)
      if (!wanted(x) || x.id === but) continue
      if (!known.has(key)) { known.add(key); list.push({ ...this.fresh(t, x, x.messageId ? `${t.id}:${x.messageId}` : undefined), changed: x.at }) } else if (had && had.item.at < x.at && had.item.id !== x.id) { had.item = { ...slim(x), at: had.item.at, ...had.item.filed ? { filed: true as const } : {} }; had.changed = had.changed > x.at ? had.changed : x.at }
    }
    this.lists.set(projectId, fit(list).left)
  }
  private fresh(t: ThreadRecord, x: ShownRecord, batch?: string): OutputRecord { return { key: keyOf(t.id, x), threadId: t.id, sessionId: t.sessionId ?? '', who: t.title || t.name, item: slim(x), changed: x.at, ...batch && isPicture(x) ? { batch } : {} } }
  /** 一个项目的写排着队，写的总是轮到那一刻的样子。写不进去的只记日志：这次运行里照样对，下次再写时补上。 */
  private save(projectId: string): Promise<void> {
    const run = (this.saving.get(projectId) ?? Promise.resolve()).then(async () => {
      const list = this.lists.get(projectId)
      try { if (list?.length) await this.table?.put(projectId, { id: projectId, list: structuredClone(list) }); else await this.table?.delete(projectId) } catch (error) { log.warn('产出', '登记没能存下来，下次再存', error) }
    })
    this.saving.set(projectId, run)
    void run.then(() => { if (this.saving.get(projectId) === run) this.saving.delete(projectId) })
    return run
  }

  // ---------- 分支那边：交了、改了、删了 ----------

  /** 分支交了一样，或者又交了一次。turn 是哪一轮：同一轮的图片合成一张。这里出错不能连累它交卡片。 */
  async placed(t: ThreadRecord, x: ShownRecord, turn?: number): Promise<void> {
    try {
      if (!wanted(x)) return
      const look = x.path ? await lookOf(x.path) : undefined, list = this.of(t.projectId, x.id), key = keyOf(t.id, x), had = list.find(o => o.key === key)
      const o = had ?? this.fresh(t, x, turn === undefined ? undefined : `${t.id}:${turn}`)
      Object.assign(o, { item: { ...slim(x), at: had?.item.at ?? x.at, ...had?.item.filed ? { filed: true as const } : {} }, changed: new Date().toISOString(), fresh: true, who: t.title || t.name, ...look ? { look } : {} })
      if (!had) list.push(o)
      this.trim(t.projectId, o)
      await this.save(t.projectId)
    } catch (error) { log.warn('产出', '没能记下分支交的这一样', error, { 分支: t.name }) }
  }
  private trim(projectId: string, keep?: OutputRecord): void {
    const { left, out } = fit(this.of(projectId), keep)
    if (!out.length) return
    this.lists.set(projectId, left)
    log.info('产出', `文件满了，最旧的 ${out.length} 样不再列（文件没有动）`, { 标题: out.map(o => o.item.title) })
  }
  /** 文档、能改的文件写进去了（papers.ts）。byBranch：分支自己改的，算新内容。 */
  async wrote(t: ThreadRecord, x: ShownRecord, byBranch: boolean, title?: string): Promise<void> {
    try {
      const o = this.of(t.projectId).find(r => r.key === keyOf(t.id, x)), now = Date.now()
      if (!o) return
      const soon = !byBranch && !title && now - Date.parse(o.changed) < TYPED_EVERY_MS
      if (title) o.item = { ...o.item, title }
      if (byBranch) o.fresh = true
      if (o.item.path) o.look = await lookOf(o.item.path) ?? o.look
      if (soon) return
      o.changed = new Date(now).toISOString()
      await this.save(t.projectId)
    } catch (error) { log.warn('产出', '没能记下这一样改过了', error, { 分支: t.name }) }
  }
  /** 分支一轮说完：它交过的文件，内容和上次记的不一样，就是这一轮改的。副本不在的不看。 */
  async turnOver(agent: HostAgent): Promise<void> {
    const t = this.service.threadOfSession(agent.id)
    if (!t || t.copyAway) return
    let changed = false
    for (const o of this.of(t.projectId)) if (o.threadId === t.id && o.item.path) {
      const look = await lookOf(o.item.path, o.look)
      if (!look || look === o.look) continue
      if (o.look && look.split('|')[1] !== o.look.split('|')[1]) { o.fresh = true; o.changed = new Date().toISOString() }
      o.look = look; changed = true
    }
    if (changed) await this.save(t.projectId)
  }
  /** 对话里的一张卡片拿掉了（shown.ts，拿掉以后叫）：同一个文件还有别的卡片的，换成最后那张；没有了，这里也没有。 */
  async cardGone(t: ThreadRecord, x: ShownRecord): Promise<void> {
    const list = this.of(t.projectId), key = keyOf(t.id, x), o = list.find(r => r.key === key), rest = (this.service.threads.get(t.id)?.shown ?? []).filter(s => keyOf(t.id, s) === key).at(-1)
    if (!o) return
    if (rest) o.item = { ...slim(rest), at: o.item.at, ...o.item.filed ? { filed: true as const } : {} }; else this.lists.set(t.projectId, list.filter(r => r !== o))
    await this.save(t.projectId)
  }
  /** 分支要删了（删登记之前叫）：它交过的留着，记下它最后叫什么；副本里的文件换成项目文件夹里同一个位置的，写回过的还在。以前没有文件夹的文字卡片，趁对话还在，先把正文存下来。 */
  async branchGone(t: ThreadRecord): Promise<void> {
    try {
      const project = this.service.projects.get(t.projectId), mine = this.of(t.projectId).filter(o => o.threadId === t.id && !o.gone)
      if (!project || !mine.length) return
      for (const o of mine) {
        if (isDoc(o.item) && this.service.papers.rev(t.id, o.item) === undefined) await this.service.papers.view(o.sessionId, o.item.id).catch(() => undefined)
        o.gone = true; o.who = t.title || t.name; delete o.look
        if (o.item.path && t.worktreePath && isInside(t.worktreePath, o.item.path)) o.item = { ...o.item, path: join(project.liveFolder, relative(t.worktreePath, o.item.path)) }
      }
      // 几个删掉的分支都改过项目里的同一个文件：现在是同一份，只留最后改的那条
      const list = this.of(t.projectId), at = (o: OutputRecord): string => o.gone && o.item.path ? o.item.path.toLowerCase() : ''
      this.lists.set(t.projectId, list.filter(o => !at(o) || !list.some(r => r !== o && at(r) === at(o) && (r.changed > o.changed || (r.changed === o.changed && list.indexOf(r) > list.indexOf(o))))))
      this.trim(t.projectId)
      await this.save(t.projectId)
    } catch (error) { log.warn('产出', '分支删了，它交过的没能全记住', error, { 分支: t.name }) }
  }
  /** 项目移除了：登记不留，已经删掉的分支留下的文档也收走（还在的分支的，由 papers.gone 收）。 */
  async projectGone(projectId: string): Promise<void> {
    const list = this.lists.get(projectId) ?? []
    this.lists.delete(projectId)
    for (const o of list) if (o.gone && isDoc(o.item)) await this.service.papers.gone({ ...this.stub(projectId, o), shown: [o.item] })
    await this.save(projectId)
  }

  // ---------- 给别处查 ----------

  /** 这份文档还列着：分支删了也不能删它的文件夹。 */
  keeps(projectId: string, id: string): boolean { return Boolean(this.lists.get(projectId)?.some(o => o.item.id === id)) }
  /** 这几份存成了文档，记在这边的登记上（shown.ts 的 file）。 */
  async file(ids: ReadonlySet<string>): Promise<void> { for (const [projectId, list] of this.lists) { const mine = list.filter(o => isDoc(o.item) && !o.item.filed && ids.has(o.item.id)); for (const o of mine) o.item = { ...o.item, filed: true }; if (mine.length) await this.save(projectId) } }
  filed(id: string): boolean { return [...this.lists.values()].some(list => list.some(o => o.item.id === id && o.item.filed === true)) }
  /** 登记里分支已经没了、或者它对话里那张卡片挤掉了的一样：照样认得出来，能看、能改、能导出（shown.ts 的 find）。 */
  find(sessionId: string, id: string): { t: ThreadRecord; record: ShownRecord } | undefined {
    for (const [projectId, list] of this.lists) {
      const o = list.find(r => r.item.id === id && bare(r.sessionId) === bare(sessionId))
      if (o) return { t: this.service.threads.get(o.threadId) ?? this.stub(projectId, o), record: o.item }
    }
    return undefined
  }
  /** 删掉的分支留下的一样，要用到分支登记的地方拿这个顶着：没有副本，文档照样能改。 */
  private stub(projectId: string, o: OutputRecord): ThreadRecord { return { id: o.threadId, projectId, sessionId: o.sessionId, name: o.who, title: o.who, status: 'working', goal: '', writeScopes: [], createdAt: o.item.at, updatedAt: o.changed } as unknown as ThreadRecord }

  // ---------- 界面 ----------

  private cardView(card: OutputRecord[]): OutputView {
    const o = card[0]!, t = this.service.threads.get(o.threadId), { id, kind, title, at } = o.item, changed = card.reduce((top, x) => x.changed > top ? x.changed : top, ''), many = card.length > 1
    const one = (x: OutputRecord): ShownView => this.service.shown.one(t ?? this.stub('', x), x.item)
    const { path, edits, rev, raw } = one(o)
    return { key: cardOf(o), session: o.sessionId, threadId: o.threadId, id, kind, title: many ? `${card.length} 张图片` : title, at, changed, ...path ? { path } : {}, ...edits ? { edits } : {}, ...rev === undefined ? {} : { rev }, ...raw ? { raw } : {}, ...card.some(x => x.fresh) ? { fresh: true } : {}, ...card.some(x => x.pinned) ? { pinned: true } : {}, ...t ? {} : { who: o.who }, ...many ? { pictures: card.map(x => ({ id: x.item.id, title: x.item.title, path: one(x).path ?? '' })) } : {} }
  }
  /** 分支正写着、还没写完的文档：也占一张，写成了就是同一个编号的那一份。 */
  private writing(threads: readonly ThreadRecord[], list: readonly OutputRecord[]): OutputView[] {
    return threads.flatMap(t => this.service.docs.writing(t).filter(x => !list.some(o => o.item.id === x.id)).map(x => ({ ...x, key: x.id, session: t.sessionId ?? '', threadId: t.id, changed: x.at })))
  }
  private put(view: OutputView[], writing: OutputView[]): OutputView[] { const n = view.findIndex(x => !x.pinned); return writing.length ? [...view.slice(0, n < 0 ? view.length : n), ...writing, ...n < 0 ? [] : view.slice(n)] : view }
  /** 跟着分支状态一起给的那几张：最前面 top 张是总览最上面那一栏的；total 是一共几张。一张都没有就没有这一项。 */
  view(project: ThreadProject): { list: OutputView[]; top: number; total: number } | undefined {
    const list = this.of(project.id), threads = this.service.threadsOf(project.id), cards = cardsOf(listed(list)), writing = this.writing(threads, list), total = cards.length + writing.length
    const running = new Set(threads.filter(t => t.status === 'packaging' || this.service.liveAgent(t)?.status === 'running').map(t => t.id))
    return total ? { list: this.put(pickFor(cards, running).map(card => this.cardView(card)), writing), top: Math.min(TOP_MAX, total), total } : undefined
  }
  /** “查看全部”用的。 */
  all(sessionId: string): OutputView[] { const p = this.projectAt(sessionId), list = p ? this.of(p.id) : []; return p ? this.put(cardsOf(listed(list)).map(card => this.cardView(card)), this.writing(this.service.threadsOf(p.id), list)) : [] }
  private projectAt(sessionId: string): ThreadProject | undefined {
    for (const [, p] of this.service.projects.entries()) if (bare(p.coordinatorSessionId) === bare(sessionId)) return p
    const t = this.service.shown.threadAt(sessionId)
    return t && this.service.projects.get(t.projectId)
  }
  /** 他在一张卡片上做的：seen 打开过了；pin / unpin 置顶；remove 删除（对话里的卡片跟着拿掉，文件不动，文档连同它的版本一起删）。卡片已经没有了的不算错。大页面只知道开着的是哪一样（id），不知道是哪张卡片。 */
  async act(sessionId: string, at: { key?: string; id?: string }, what: string): Promise<void> {
    const project = this.projectAt(sessionId), list = project ? this.of(project.id) : [], one = at.key ? undefined : list.find(o => o.item.id === at.id), key = at.key || (one && cardOf(one)), mine = list.filter(o => cardOf(o) === key)
    if (!project || !mine.length) return
    if (what === 'seen') { if (!mine.some(o => o.fresh)) return; for (const o of mine) delete o.fresh }
    else if (what === 'pin') { const at = new Date().toISOString(); for (const o of mine) o.pinned = at }
    else if (what === 'unpin') for (const o of mine) delete o.pinned
    else if (what === 'remove') {
      for (const o of mine) {
        const cards = (this.service.threads.get(o.threadId)?.shown ?? []).filter(x => keyOf(o.threadId, x) === o.key).map(x => x.id)
        for (const id of new Set([...cards, o.item.id])) await this.service.shown.remove(o.sessionId, id)
      }
      log.info('产出', '用户删了一张', { 标题: mine.map(o => o.item.title) })
      return
    }
    await this.save(project.id)
  }
}

/** 一个文件现在的大小、时间和内容的指纹；读不到的没有。was：大小和时间都没变，就不再读一遍内容。 */
async function lookOf(path: string, was?: string): Promise<string | undefined> {
  try {
    const { size, mtimeMs } = await stat(path), head = `${size}-${Math.round(mtimeMs)}`
    if (was?.split('|')[0] === head) return was
    if (size > HASH_MAX) return `${head}|${size}`
    const hash = createHash('sha256')
    for await (const part of createReadStream(path)) hash.update(part as Buffer)
    return `${head}|${hash.digest('hex').slice(0, 24)}`
  } catch { return undefined }
}
