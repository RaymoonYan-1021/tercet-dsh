/**
 * 分支交给用户看的东西，在对话里只占一张卡片，点开是大页面：图片、视频、PDF、网页这些文件（thread_show），和它写的文档（thread_doc_new，见 docs.ts）。
 *  - 登记在分支上（ThreadRecord.shown），只有标题、路径这些，最多 SHOWN_MAX 条，满了先挤最旧的网页，再挤最旧的别的；文档、他亲手改过的不挤。不算分支有了新动静：不改状态、不叫醒谁、不算交付、不进给模型看的东西。
 *  - 文档的正文存在它自己的文件夹里（papers.ts）。0.2.38 以前没有文件的长文字不另存：正文在对话记录里那一次工具调用的参数里，第一次打开时才照它补出文件夹（text）。
 *  - 分支用工具看网页时，插件自己记一张（browsed）：一轮只有一张，跟着换成最后看的那个。只看工具的参数，不看结果；网址只给界面。
 *  - 文件只收这个分支的副本和项目文件夹里的（locate：先比写法、再比真实位置，外面的连碰都不碰）。这里只给界面文字：文件开头的一段，网页也只当文字给，由界面放进不跑脚本的框里。图片的字节走 DSH 自己的接口。
 */
import { randomUUID } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import type { CardView } from './docs.js'
import { visitedUrl } from './kid-status.js'
import { log } from './log.js'
import { UserFacingError, type ThreadsService } from './service.js'
import type { HostAgent, ImageBlock, ShownRecord, ThreadProject, ThreadRecord } from './types.js'
import { isInside } from './util.js'

/** 一个分支最多记这么多张。 */
export const SHOWN_MAX = 40
/** 一份文档最多这么多字。 */
export const SHOWN_TEXT_MAX = 60_000
/** 标题最多这么多字；缩略图用文档开头的这么多字；文件的开头最多读这么多字节，网页要读多一些（样式常写在最前面）。 */
export const TITLE_MAX = 80
const HEAD_MAX = 400, HEAD_BYTES = 8 * 1024, PAGE_BYTES = 256 * 1024
/** 这些不是文字、但有地方看，不去读开头。 */
const VIEWED = /^\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|mp4|m4v|webm|mov|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba|pdf|docx?|xlsx?|pptx?)$/i
const WEB_PAGE = /^\.html?$/i, MEDIA = /^\.(?:mp4|m4v|webm|mov|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i
const PICTURE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** 标题收成一行，太长的截掉。 */
export const oneLine = (title: string): string => [...title.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX).join('')
/** 文档的大标题：第一行有字的是“# ”开头才算，加粗、代码这些记号去掉。 */
export function titleOf(text: string): string | undefined {
  const m = /^\s*#[ \t]+(.*\S)[ \t]*(?:\n|$)/.exec(text)
  return m ? oneLine(m[1]!.replace(/\s+#+$/, '').replace(/\*\*|`/g, '')) || undefined : undefined
}
/** 交来的标题和正文合成一份：正文自己带着大标题的照它，没带的把标题写在最前面。 */
export const titled = (title: string, markdown: string): string => { const body = markdown.replace(/\r\n?/g, '\n').trim(); return titleOf(body) || !title ? body : `# ${title}\n\n${body}`.trim() }
/** 给分支用的文档编号：登记编号的头八个字。 */
export const docIdOf = (x: Pick<ShownRecord, 'id'>): string => x.id.slice(0, 8)

/** edits：能在大页面里直接改（papers.ts）；rev：写过几次了，变了就重新取；writing：分支正写着、还没建好的（docs.ts）：outline 是正列着大纲，text 是正文直接写着；going：一节一节写到第几节了，或者停在第几节；edited：文档是什么时候更新的。raw：谁都看不了的（压缩包、模型文件……），放的时候就认好：卡片的样子不等读到内容再变。 */
export interface ShownView { id: string; kind: ShownRecord['kind']; title: string; path?: string; url?: string; /** 看网页的那张带不带小画面：附件的编号，空的是位置留着、还没有图 */ shot?: string; at: string; messageId?: string; edits?: true; rev?: number; writing?: 'outline' | 'text'; raw?: true; going?: CardView['going']; edited?: string }
/** 卡片上那一小块缩略图用的：gone 是已经不在了；text 是开头的一段字；html 是网页的源码；v 是视频、声音现在是哪一版（封面、时长照它留）；size 是不是文字的那些有多大；都没有就是在、但没有能画的字。 */
export interface ShownPeek { gone?: true; text?: string; html?: string; v?: string; size?: number }

export class Shown {
  /** 正开着的这一轮里交的：分支 → 哪一轮、哪几张。这一轮没结束之前，界面把它们画在对话最下面。只在内存里：DSH 一关，这一轮也就结束了 */
  private readonly fresh = new Map<string, { turn: number; ids: string[] }>()
  /** 上一张是什么时候叫的（毫秒）：只往后走，并排叫的几张也分得出先后 */
  private last = 0
  /** 正开着的这一轮里看网页的那一张：分支 → 哪一轮、现在是哪个网址；saving 是正往登记里写 */
  private readonly visits = new Map<string, { turn: number; item: ShownRecord; /** 是哪个 MCP 服务去看的；DSH 自己的 web_fetch 没有 */ by?: string; saved?: ShownRecord; saving?: true }>()
  constructor(private readonly service: ThreadsService) {}

  /** 分支交一张，返回给模型看的话。 */
  async place(agent: HostAgent | undefined, callId: string, input: { title: string; path: string }): Promise<string> {
    const t = agent && this.service.threadOfSession(agent.id), project = t && this.service.projects.get(t.projectId)
    if (!agent || !t || !project) return '没放：只有项目里的分支能放。'
    const at = this.stamp() // 一叫就记，后面查文件谁快谁慢不影响先后
    const title = oneLine(input.title), path = resolve(t.worktreePath ?? project.workRepo, input.path), real = await this.locate(path, rootsOf(t, project))
    if (real === 'outside') return '没放：这个文件不在你的副本里，也不在项目文件夹里。先把它放进你的副本，再交。'
    if (real === 'gone') return `没放：没有这个文件：${input.path}。先写好，再交；文件夹不能交。`
    const raw = !VIEWED.test(extname(path)) && await headOf(path, HEAD_BYTES).catch(() => '') === undefined
    const { turn, messageId } = this.whereOf(agent, callId), now = this.fresh.get(t.id), same = now?.turn === turn && turn !== undefined ? now : undefined
    // 同一轮里又交了一次同一个文件（改过以后再交）：还是那一张，只换标题
    const again = t.shown?.find(x => x.path === path && same?.ids.includes(x.id)), item: ShownRecord = again ? { ...again, title } : { id: randomUUID(), kind: 'file', title, at, ...messageId ? { messageId } : {}, path, ...raw ? { raw } : {} }
    await this.add(t.id, item)
    if (turn !== undefined && !again) this.join(t.id, turn, item.id)
    await this.service.outputs.placed(t, item, turn)
    log.info('给用户看的卡片', `${t.name} 放了一张`, { 标题: title, 文件: path })
    return '已放成卡片，用户看得到，点开就能看全。卡片显示在你这条回复的下面。回复里说一两句就好（不能什么都不说），不要把内容再写一遍。只是做给他看的，到这里就算做完，不用交付；做的时候用的脚本、中间文件删掉。'
  }
  /** 分支新写了一份文档（docs.ts）：文件夹备好了才登记，编号是它的文件夹名。at 是它叫这个工具的时候。 */
  async placeDoc(agent: HostAgent, t: ThreadRecord, callId: string, doc: { id: string; title: string; at: string }, ready: (record: ShownRecord) => Promise<void>): Promise<void> {
    const { turn, messageId } = this.whereOf(agent, callId), item: ShownRecord = { id: doc.id, kind: 'text', title: doc.title, at: doc.at, ...messageId ? { messageId } : {}, call: callId, filed: true }
    await ready(item)
    await this.add(t.id, item)
    if (turn !== undefined) this.join(t.id, turn, item.id)
    await this.service.outputs.placed(t, item, turn)
  }
  /** 不走 updateThread：放一张卡片不算分支有了新动静，右栏的先后、它的状态都不变。一步里并排放几张，各自接在后面，谁也不顶掉谁。 */
  private async add(threadId: string, item: ShownRecord): Promise<void> {
    await this.service.threads.update(threadId, cur => ({ ...cur, shown: cur.shown?.some(x => x.id === item.id) ? cur.shown.map(x => x.id === item.id ? item : x) : this.fit(threadId, [...cur.shown ?? [], item], item) }))
  }
  /** 照先后排好，超出来的挤掉：先挤看网页的，再挤别的，都从最旧的挤起。刚放的这一张、文档、他亲手改过的（papers.ts）不挤：挤掉了，字也就跟着没了。文档自己有上限（docs.ts）。 */
  private fit(threadId: string, all: ShownRecord[], item: ShownRecord): ShownRecord[] {
    const list = all.sort((a, b) => a.at.localeCompare(b.at)), spare = list.filter(x => x !== item && !this.service.papers.keeps(threadId, x)), out = new Set([...spare.filter(x => x.kind === 'url'), ...spare.filter(x => x.kind !== 'url')].slice(0, Math.max(0, list.length - SHOWN_MAX)))
    return list.filter(x => !out.has(x))
  }
  /** 卡片的时间：只往后走。 */
  stamp(): string { return new Date(this.last = Math.max(Date.now(), this.last + 1)).toISOString() }
  /** 这一轮里又多了一张 */
  private join(threadId: string, turn: number, id: string): void {
    const now = this.fresh.get(threadId)
    if (now?.turn === turn) now.ids.push(id); else this.fresh.set(threadId, { turn, ids: [id] })
  }

  /**
   * 一次工具调用做成了（index.ts 接在 DSH 的 tools/post-execute 上）：分支自己看了网页，就记下这一张。帮手看的不算（它们不是登记过的分支）。
   * 这一轮看过网页以后，去看的那个 MCP 服务又交回了截图：换成卡片上的小画面，用最后一张；别的工具交回的图，多半是电脑上的，不算。认的只是结果里有没有图片这一格，结果里的字一个都不看。
   * 不等存盘，分支的下一步不为它慢下来；接连看好几个，正存着的时候换掉的只存最后那个。
   */
  browsed(exec: { name?: unknown; arguments?: unknown; agent?: HostAgent; callId?: unknown }, result?: unknown): void {
    const url = exec.agent && visitedUrl(exec.name, exec.arguments), by = /^mcp__.+?__/.exec(String(exec.name))?.[0], shot = exec.agent && by && screenshotIn(exec.arguments, result), t = (url || shot) && this.service.threadOfSession(exec.agent!.id)
    if (!t || (url && this.own(url))) return
    const { turn, messageId } = this.whereOf(exec.agent!, String(exec.callId ?? ''))
    if (turn === undefined) return
    let visit = this.visits.get(t.id)
    if (url) {
      const page = { title: url.host, url: url.href, ...messageId ? { messageId } : {} }
      if (visit?.turn !== turn) { this.visits.set(t.id, visit = { turn, item: { id: randomUUID(), kind: 'url', at: this.stamp(), ...page } }); this.join(t.id, turn, visit.item.id) }
      // 换了网站：上一个网站的画面拿掉。位置留着，卡片不忽高忽低
      else if (visit.item.url !== page.url) visit.item = { ...visit.item, ...page, ...visit.item.shot && visit.item.title !== page.title ? { shot: null } : {} }
      visit.by = by
    }
    if (visit?.turn !== turn) return
    if (shot && visit.by === by && visit.item.shot?.attachmentId !== shot.attachmentId) visit.item = { ...visit.item, shot }
    if (!visit.saving) void this.keepVisit(t.id, visit)
  }
  private async keepVisit(threadId: string, visit: { item: ShownRecord; saved?: ShownRecord; saving?: true }): Promise<void> {
    visit.saving = true
    try {
      while (visit.saved !== visit.item) {
        const item = visit.item
        // 和 place 一样不走 updateThread
        await this.service.threads.update(threadId, cur => ({ ...cur, shown: this.fit(threadId, [...(cur.shown ?? []).filter(x => x.id !== item.id), item], item) }))
        visit.saved = item
      }
    } catch (error) { log.warn('给用户看的卡片', '没能记下分支在看哪个网页，这一张可能没有或者是旧的', error, { 网站: visit.item.title }) } finally { delete visit.saving }
  }
  /** DSH 自己的页面（网页版）：网址里可能带着登录用的记号，不记。 */
  private own(url: URL): boolean {
    const local = (host: string): boolean => /^(localhost|127\.[\d.]+|\[::1\])$/.test(host)
    try {
      const web = this.service.ctx.get('webServer') as { getOrigin?(): string } | undefined, app = this.service.ctx.get('webApp') as { getAdvertisedUrl?(): string } | undefined
      return [web?.getOrigin?.(), app?.getAdvertisedUrl?.()].some((address) => { if (!address) return false; const own = new URL(address); return own.port === url.port && (own.hostname === url.hostname || (local(url.hostname) && (local(own.hostname) || own.hostname === '0.0.0.0'))) })
    } catch { return false }
  }
  /** 这次调用在哪一轮，是哪条消息叫的；对话记录里看不出来就没有。 */
  private whereOf(agent: HostAgent, callId: string): { turn?: number; messageId?: string } {
    const events = this.service.agentEvents(agent)
    let turn: number | undefined, step: number | undefined
    for (let i = events.length - 1; i >= 0; i--) {
      const { type, data } = events[i]
      if (type === 'turn/start') return { turn: data?.turn ?? turn }
      if (type === 'tool/call' && data?.callId === callId) { turn = data.turn; step = data.step }
      if (type === 'assistant/message' && turn !== undefined && data?.turn === turn && data.step === step) return { turn, ...typeof data.message?.id === 'string' ? { messageId: data.message.id } : {} }
    }
    return { turn }
  }

  // ---------- 界面 ----------

  /** 一个分支交过的，旧的在前。只看登记，不碰磁盘：这个接口界面每两秒问一次。副本收走了的（已完成的分支），写回过的文件在项目文件夹的同一个位置。 */
  view(t: ThreadRecord): ShownView[] {
    const done = (t.shown ?? []).map(x => this.one(t, x))
    return [...done, ...this.service.docs.writing(t).filter(x => !done.some(d => d.id === x.id))]
  }
  /** 登记里的一张 → 给界面的样子。右栏的「产出」（outputs.ts）也用它。 */
  one(t: ThreadRecord, record: ShownRecord): ShownView {
    const { id, kind, title, path, url, shot, at, messageId, raw } = record
    const project = path && t.copyAway?.head ? this.service.projects.get(t.projectId) : undefined, rev = this.service.papers.editable(t, { kind, path }) ? this.service.papers.rev(t.id, { id, path }) ?? null : undefined
    return {
      id, kind, title, ...url ? { url } : {}, ...shot === undefined ? {} : { shot: shot?.attachmentId ?? '' }, ...path ? { path: project && t.worktreePath && isInside(t.worktreePath, path) ? join(project.liveFolder, relative(t.worktreePath, path)) : path } : {}, at, ...messageId ? { messageId } : {}, ...raw ? { raw } : {}, ...rev === undefined ? {} : { edits: true as const, ...rev === null ? {} : { rev } }, ...kind === 'text' ? this.service.docs.card(t, record) : {},
    }
  }
  /** 正开着的这一轮里交的那几张；这一轮结束了就没有。 */
  now(t: ThreadRecord): string[] {
    const fresh = this.fresh.get(t.id), writing = this.service.docs.writing(t).map(x => x.id)
    if (!fresh) return writing
    const agent = this.service.liveAgent(t)
    if (agent?.status === 'running' && this.whereOf(agent, '').turn === fresh.turn) return [...new Set([...fresh.ids, ...writing])]
    this.fresh.delete(t.id)
    return writing
  }
  /** 界面给的对话编号，带不带 session- 都认。 */
  threadAt(sessionId: string): ThreadRecord | undefined { const bare = sessionId.replace(/^session-/, ''); return this.service.threadOfSession(sessionId) ?? this.service.threadOfSession(bare) ?? this.service.threadOfSession('session-' + bare) }
  /** 分支已经删了的、对话里的卡片挤掉了的，在「产出」的登记里找。 */
  find(sessionId: string, id: string): { t: ThreadRecord; item: ShownView; record: ShownRecord } | undefined {
    const t = this.threadAt(sessionId), record = t?.shown?.find(x => x.id === id), found = t && record ? { t, record } : this.service.outputs.find(sessionId, id)
    return found && { ...found, item: this.one(found.t, found.record) }
  }

  /** 用户在大页面里点了“删除”：只从登记里拿掉这一项，文件不动（文档的那个文件夹跟着收走）。这一轮再看别的网页会另起一张，不把拿掉的这张又放回来。 */
  async remove(sessionId: string, id: string): Promise<void> {
    const found = this.find(sessionId, id)
    if (!found) return // 已经不在了（满了挤掉的、在别处拿掉的）：要的就是这个样子
    const { t, record } = found
    if (this.visits.get(t.id)?.item.id === id) this.visits.delete(t.id)
    const fresh = this.fresh.get(t.id)
    if (fresh) fresh.ids = fresh.ids.filter(x => x !== id)
    if (this.service.threads.get(t.id)) await this.service.threads.update(t.id, cur => ({ ...cur, shown: cur.shown?.filter(x => x.id !== id) }))
    await this.service.outputs.cardGone(t, record)
    await this.service.papers.gone(t.shown?.some(x => x.id === id) ? t : { ...t, shown: [record] }, id)
    log.info('给用户看的卡片', `${t.name}：用户拿掉了一张`, record.path ? { 文件: record.path } : { 种类: record.kind })
  }

  /** 分支当时写的那份原文：从对话记录里那一次调用的参数里读。0.2.38 以前的长文字没有别的地方存；文档的文件夹没了，也靠它补。闲着的分支对话不在内存里，去存下来的记录里找。 */
  async text(sessionId: string, id: string): Promise<{ title: string; markdown: string }> {
    const found = this.find(sessionId, id)
    if (!found) throw new UserFacingError('找不到这一项：它可能太早，已经不记了')
    if (found.record.kind !== 'text') throw new UserFacingError('这一项不是一份文字')
    const { t, record } = found, latest = Date.parse(record.at)
    const event = await this.service.threadEvent(t, e => e.type === 'tool/call' && e.data?.callId === record.call && (e.data?.name === 'thread_show' || e.data?.name === 'thread_doc_new') && !(typeof e.time === 'number' && e.time > latest))
    let said: { title?: unknown; markdown?: unknown } = {}
    try { said = JSON.parse(event?.data?.arguments) as typeof said } catch { /* 下面一起说 */ }
    if (typeof said.markdown !== 'string' || !said.markdown.trim()) throw new UserFacingError('内容读不到了：对话记录里没有找到这一份')
    return { title: record.title, markdown: event!.data.name === 'thread_doc_new' ? titled(oneLine(String(said.title ?? '')), said.markdown) : said.markdown.trim() }
  }
  /** 这张卡片存成过文档没有。记在卡片自己的登记上（分支的登记、「产出」的登记各一笔），和文档不在同一个文件夹里：文档的文件夹没了，这一笔还在，就不会拿对话里的初稿顶替（papers.ts 的 settle）。 */
  filed(t: ThreadRecord, record: Pick<ShownRecord, 'id' | 'filed'>): boolean { return record.filed === true || this.service.threads.get(t.id)?.shown?.find(x => x.id === record.id)?.filed === true || this.service.outputs.filed(record.id) }
  /** 这几张存成了文档：两边都记上。写不进去的抛出去。 */
  async file(ids: ReadonlySet<string>): Promise<void> {
    for (const [id, t] of [...this.service.threads.entries()]) if (t.shown?.some(x => x.kind === 'text' && !x.filed && ids.has(x.id))) await this.service.threads.update(id, cur => ({ ...cur, shown: cur.shown?.map(x => x.kind === 'text' && !x.filed && ids.has(x.id) ? { ...x, filed: true as const } : x) }))
    await this.service.outputs.file(ids)
  }
  /** 这张卡片是写文档的工具建的：它从头就有自己的文件夹，对话里的只是初稿。 */
  async made(t: ThreadRecord, record: ShownRecord): Promise<boolean> { return Boolean(await this.service.threadEvent(t, e => e.type === 'tool/call' && e.data?.callId === record.call && e.data?.name === 'thread_doc_new')) }

  /** 看网页那张卡片上的小画面：只给得出这个分支登记里的那一张，图由 DSH 存着。读不到就没有。 */
  async shot(sessionId: string, id: string, signal?: AbortSignal): Promise<{ type: string; data: Uint8Array } | undefined> {
    const ref = this.find(sessionId, id)?.record.shot, store = this.service.ctx.get('attachments') as { readImage?(ref: unknown, signal?: AbortSignal): Promise<{ data: Uint8Array } | undefined> } | undefined
    if (!ref || !PICTURE.includes(ref.mediaType) || typeof store?.readImage !== 'function') return undefined
    const got = await store.readImage(ref, signal).catch(() => undefined) // 附件清掉了
    return got && { type: ref.mediaType, data: got.data }
  }

  /** 卡片上的缩略图。文件开头每次现读：它改过，卡片下次画出来就是新的。 */
  async peek(sessionId: string, id: string): Promise<ShownPeek> {
    const found = this.find(sessionId, id), project = found && this.service.projects.get(found.t.projectId)
    if (!found || !project) return { gone: true }
    // 文档：右栏的「产出」里画。以前的文字卡片没有文件夹的，光画缩略图不替它建
    if (!found.item.path) return { text: found.item.rev === undefined && !this.filed(found.t, found.record) ? found.record.head ?? '' : await this.service.papers.view(sessionId, id).then(p => headWords(p.text), error => error instanceof UserFacingError ? error.message : '') } // 读不出来、找不到了的照实写在上面，不拿开头那一段顶着；照样点得开
    const real = await this.locate(found.item.path, rootsOf(found.t, project)), kind = extname(found.item.path)
    if (real === 'gone' || real === 'outside') return { gone: true }
    const page = WEB_PAGE.test(kind), text = VIEWED.test(kind) ? undefined : await headOf(real.path, page ? PAGE_BYTES : HEAD_BYTES)
    if (text === undefined) {
      const now = await stat(real.path).catch(() => undefined)
      return !now ? { gone: true } : MEDIA.test(kind) ? { v: `${now.size}-${Math.round(now.mtimeMs)}` } : { size: now.size }
    }
    if (!page) return { text }
    // 靠脚本现画的网页，不跑脚本就是一片白：不如不画
    const words = text.replace(/<(script|style|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '').replace(/<!--[\s\S]*?-->/g, '')
    return /<(?:svg|img|table)\b/i.test(words) || words.replace(/<[^>]*>|&nbsp;|\s/g, '') ? { html: text } : {}
  }

  /**
   * 这个文件能不能给他看，真实位置在哪。先只比路径的写法：不在这几个文件夹里的，连“在不在”都不去问（网络路径一问就会带着登录信息连出去）；
   * 再照真实位置比一遍：副本里的快捷链接指到外面去的，也不算在里面。
   */
  async locate(path: string, roots: readonly string[]): Promise<{ path: string } | 'outside' | 'gone'> {
    const inside = roots.filter(root => isInside(root, path))
    if (!inside.length || basename(path).includes(':')) return 'outside'
    try {
      const real = await realpath(path), homes = await Promise.all(roots.map(root => realpath(root).catch(() => undefined)))
      if (!homes.some(home => home !== undefined && isInside(home, real))) return 'outside'
      const file = await open(real, 'r')
      try { return (await file.stat()).isFile() ? { path: real } : 'gone' } finally { await file.close() }
    } catch { return 'gone' }
  }
}

/**
 * 工具结果里的截图：最后那一格图片，DSH 已经存成附件的。没有图片就没有。
 * 参数里哪一格都好，只要有一个像本机文件的（C:\…、/…、file:、….png），就不算：那是在读电脑上的一张图、一段视频，不是网页的画面。
 */
function screenshotIn(args: unknown, result: unknown): ImageBlock['attachment'] | undefined {
  const blocks = (result as { content?: unknown } | undefined)?.content
  if (!Array.isArray(blocks) || namesFile(args)) return undefined
  const ref = (blocks.findLast(b => b?.type === 'image') as Partial<ImageBlock> | undefined)?.attachment
  if (typeof ref?.attachmentId !== 'string' || !PICTURE.includes(ref.mediaType)) return undefined
  const { attachmentId, mediaType, bytes, width, height } = ref
  return { attachmentId, mediaType, bytes, width, height }
}

/** 参数里（套几层都算）有没有像本机文件的。path、file_path 这两个名字的不管写了什么都算。 */
const namesFile = (v: unknown): boolean => typeof v === 'string' ? /^\s*(?:[a-z]:[\\/]|\\\\|[/~]|\.{1,2}[\\/]|file:)|^(?!\s*https?:)[^\n]*\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|tiff?|heic|mp4|mov|webm|mkv|pdf)\s*$/i.test(v)
  : Boolean(v) && typeof v === 'object' && Object.entries(v as object).some(([k, x]) => (/^(?:file_?)?path$/i.test(k) && typeof x === 'string') || namesFile(x))

/** 画缩略图用的开头一段。 */
const headWords = (text: string): string => [...text.slice(0, HEAD_MAX * 2)].slice(0, HEAD_MAX).join('')
export const rootsOf = (t: ThreadRecord, project: ThreadProject): string[] => [t.worktreePath ?? project.workRepo, project.liveFolder]

/** 文件开头的一段字；不是文字的没有。记事本存的几种编码都认。 */
async function headOf(path: string, bytes: number): Promise<string | undefined> {
  const file = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, 0), data = buffer.subarray(0, bytesRead)
    const wide = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : ''
    if (!wide && data.includes(0)) return undefined
    // 切在一个字中间的那半个不算错（stream）
    for (const name of wide ? [wide] : ['utf-8', 'gb18030']) try { return new TextDecoder(name, { fatal: true }).decode(data, { stream: true }) } catch { /* 换下一种 */ }
    return undefined
  } finally { await file.close() }
}
