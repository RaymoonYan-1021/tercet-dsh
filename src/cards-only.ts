/**
 * 只交了卡片，就算做完：不亮“停下了，还没交付”、不催、不叫醒中控、不出写回包。
 * 什么叫“只交了卡片”，规矩只在这一个文件，只看文件、不看谁的话：
 *  - 从上次写回到现在，副本比项目多出来的，全是它用 thread_show 交成卡片的文件，和那张网页自己写着要用的图片、样式、脚本（leftBeside）；
 *  - 项目里原有的文件一个都没改、没删；至少有一样是它这次做出来的。应用内文档、草稿卡片不在副本里，也算卡片（文档要写完了的）。
 * 对不上的（多做了没交成卡片的新文件、动了原有的文件、看不成）一律照旧：该催催、该交付交付。
 * 两个地方用：一轮停下时算不算做完（service.haltKind）；thread_done 要不要先问一句“他说过要放进项目吗”（beforeDelivery）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, posix, relative, resolve } from 'node:path'
import { Delivery } from './delivery.js'
import { log } from './log.js'
import { cardsDone } from './orchestrate.js'
import type { ThreadsService } from './service.js'
import type { HostAgent, ThreadRecord } from './types.js'
import { isInside } from './util.js'

/** 从头看起的：网页、矢量图、Markdown 里写着要用哪些文件。样式和脚本里还会再写，一层层看下去。 */
const ROOTS = /^\.(?:html?|svg|md|markdown)$/i, CHAINED = /^\.(?:html?|svg|css|m?js|json)$/i
const READ_MAX = 2 * 1024 * 1024, FILES_MAX = 300
/** 多半是做给用户直接拿走的：压缩包、Office 和 PDF、表格、图片、声音视频、安装包。只照后缀认；代码、文字、配置不在里面（那些多半是项目要用的）。 */
const TAKEN = /^\.(?:zip|7z|rar|gz|tgz|tar|pdf|docx?|xlsx?|pptx?|csv|png|jpe?g|gif|webp|bmp|mp4|m4v|mov|webm|mkv|mp3|wav|m4a|exe|msi|apk|dmg|iso)$/i
/** 副本里的路径统一写成 a/b.html；Windows 上不分大小写，比的时候用小写。 */
const slashed = (path: string): string => path.replace(/\\/g, '/')
const low = (path: string): string => slashed(path).toLowerCase()

/** 一个文件里写着的、可能是别的文件的地方：引号里的、url(…) 里的、Markdown 的 (…) 里的。是不是真有这个文件由下面去对，这里宁可多给。 */
function mentioned(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/"([^"\n]{1,1000})"|'([^'\n]{1,1000})'|`([^`\n]{1,1000})`|url\(\s*([^)"'\n]{1,1000}?)\s*\)|\]\(\s*<?([^)>\n]{1,1000}?)>?(?:\s+"[^"]*")?\s*\)|\b(?:src|href)=([^\s"'>]{1,1000})/gi)) {
    const said = m.slice(1).find(x => x !== undefined)!
    // srcset 一格里有几个，逗号隔开、后面跟着大小
    for (const one of [said, ...said.includes(',') ? said.split(',').map(x => x.trim().split(/\s+/)[0]!) : []]) if (one && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(one)) out.push(one)
  }
  return out
}

/**
 * 多出来的新文件（added）里，哪些既没交成卡片、也不是卡片要用的。cards 是交成卡片的那几个；都是副本里的相对路径。read 给出一个文件的字，读不到就是 undefined。
 * 附属文件只认一种凭据：卡片那张网页（或它用到的样式、脚本）里写着这个文件的相对路径。放得近、名字像都不算。
 */
export function leftBeside(added: readonly string[], cards: readonly string[], read: (path: string) => string | undefined): string[] {
  const loose = new Map(added.map(p => [low(p), slashed(p)])), queue = cards.map(p => ({ path: slashed(p), page: posix.dirname(slashed(p)) })).filter(x => ROOTS.test(extname(x.path)))
  for (const p of cards) loose.delete(low(p))
  for (let i = 0; i < queue.length && i < FILES_MAX && loose.size; i++) {
    const { path, page } = queue[i]!
    for (const said of mentioned(read(path) ?? '')) {
      let plain = said.replace(/[?#].*$/, '')
      try { plain = decodeURIComponent(plain) } catch { /* 名字里真有百分号 */ }
      // 样式里的照样式自己在哪算，脚本里的多半照网页在哪算：两样都对一遍
      for (const from of new Set([posix.dirname(path), page])) {
        const at = posix.normalize(posix.join(from, slashed(plain))), hit = loose.get(low(at))
        if (!hit) continue
        loose.delete(low(at))
        if (CHAINED.test(extname(hit))) queue.push({ path: hit, page })
      }
    }
  }
  return [...loose.values()]
}

/** 看下来的结果。only：只交了卡片。rest：没交成卡片的新文件；touched：动过的、项目里原有的文件。made：有没有它做出来的卡片。 */
export interface CardsLook { only: boolean; made: boolean; rest: string[]; touched: string[] }
/** changes 是副本比项目多了、改了、少了哪些；cards 是在副本里、还在的卡片文件；hidden 是其中 git 不管的（忽略规则挡着的，不在 changes 里）；docs：有没有不在副本里的卡片（写完的文档、草稿）。 */
export function lookAt(changes: ReadonlyArray<{ type: string; path: string }>, cards: readonly string[], hidden: readonly string[], docs: boolean, read: (path: string) => string | undefined): CardsLook {
  const added = changes.filter(c => c.type[0] === 'A').map(c => c.path), touched = changes.filter(c => c.type[0] !== 'A').map(c => c.path), names = new Set(added.map(low))
  const made = docs || hidden.length > 0 || cards.some(p => names.has(low(p))), rest = leftBeside(added, cards, read)
  return { only: made && !rest.length && !touched.length, made, rest, touched }
}

const few = (paths: readonly string[]): string => paths.slice(0, 5).join('、') + (paths.length > 5 ? ` 等 ${paths.length} 个` : '')
/** 交了卡片、还有别的没着落：催它的时候说清是哪几个、怎么办。 */
export function leftText(rest: readonly string[], touched: readonly string[]): string {
  return [
    ...rest.length ? [`这几个新文件没交成卡片，也没交付：${few(rest)}。只是做卡片时用的（脚本、中间文件），删掉就行，不用交付；也是给用户看的，用 thread_show 交；是要放进他项目的，才用 thread_done 交付。`] : [],
    ...touched.length ? [`你动过项目里原有的文件，还没交付：${few(touched)}。该改的就用 thread_done 交付，不该动的改回去。`] : [],
  ].join('\n')
}

export class CardsOnly {
  /** 一轮快结束时先当成“只交了卡片”、没有当场催的：等这一轮结束以后看清楚了再定 */
  private readonly unsure = new Set<string>()
  /** 交了卡片却不算只交了卡片的，差在哪：催它时一起说 */
  private readonly left = new Map<string, string>()
  /** 交付时问过一次“这些新文件是不是做给他拿走的”的分支：一轮只问一次，再交就放行 */
  private readonly asked = new Set<string>()
  constructor(private readonly service: ThreadsService) {}

  /** 能不能走这条规矩：手上没有别的一版，也不是来审查别人的。 */
  private fits(t: ThreadRecord): boolean { return !t.package && !t.reviewOf && Boolean(t.worktreePath) }
  /** 副本里交成卡片、现在还在的文件，相对路径。 */
  private files(t: ThreadRecord): string[] {
    return (t.shown ?? []).flatMap(x => x.kind === 'file' && x.path && isInside(t.worktreePath!, x.path) && existsSync(x.path) ? [slashed(relative(t.worktreePath!, x.path))] : [])
  }
  /** 有写到一半的应用内文档：没做完，别的卡片再齐也不算。 */
  private half(t: ThreadRecord): boolean { return (t.shown ?? []).some(x => x.kind === 'text' && !['done', undefined].includes(this.service.papers.outline(t, x)?.state)) }
  /** 不在副本里的那两种卡片：应用内文档、草稿卡片。 */
  private docs(t: ThreadRecord): boolean { return (t.sessionId && this.service.drafts.view(t.sessionId).length > 0) || (t.shown ?? []).some(x => x.kind === 'text') }
  private read(t: ThreadRecord): (path: string) => string | undefined {
    return (path) => { try { const at = join(t.worktreePath!, path); return statSync(at).size > READ_MAX ? undefined : readFileSync(at, 'utf8') } catch { return undefined } }
  }

  /**
   * 一轮快结束时先看一眼：只看这一轮的记录，不跑 git（DSH 等着关这一轮，这期间停不下来）。返回 true：看着像只交了卡片，先不催，结束以后再看清楚（after）。
   * wrote 是它这一轮用写文件的工具写成的那几个。
   */
  before(t: ThreadRecord, wrote: readonly string[]): boolean {
    this.forget(t)
    if (!this.fits(t)) return false
    const cards = this.files(t)
    if ((!cards.length && !this.docs(t)) || this.half(t)) return false
    // 写了又自己删掉的不算；副本外面的不归这里管
    const paths = wrote.map(p => resolve(t.worktreePath!, p)).filter(p => isInside(t.worktreePath!, p) && existsSync(p)).map(p => slashed(relative(t.worktreePath!, p)))
    // 用户那边的文件夹里也有的，是项目里原有的文件：绝不能当成新文件叫它删掉
    const live = this.service.projects.get(t.projectId)?.liveFolder, had = (p: string): boolean => live !== undefined && existsSync(join(live, p)), touched = [...new Set(paths.filter(had))], rest = leftBeside([...new Set(paths.filter(p => !had(p)))], cards, this.read(t))
    if (rest.length || touched.length) { this.left.set(t.id, leftText(rest, touched)); return false }
    this.unsure.add(t.id)
    return true
  }
  /** 一轮结束以后看清楚：跑 git。看不成的照旧规矩办。 */
  async after(t: ThreadRecord): Promise<boolean> {
    const look = await this.look(t)
    if (look && !look.only && look.made) this.left.set(t.id, leftText(look.rest, look.touched))
    return look?.only === true
  }
  /** 上一轮看下来的不算数了。 */
  forget(t: ThreadRecord): void { this.left.delete(t.id); this.unsure.delete(t.id); this.asked.delete(t.id) }
  /** 快结束时没催的，这会儿要不要补上。只答一次。 */
  owed(t: ThreadRecord): boolean { return this.unsure.delete(t.id) }
  /** 催它的时候接在后面的那一句；没有就是空的。 */
  why(t: ThreadRecord): string { const said = this.left.get(t.id); return said ? '\n' + said : '' }

  /** withDocs：不在副本里的卡片（文档、草稿）算不算。问要不要出包时不算：文档不在副本里。 */
  private async look(t: ThreadRecord, withDocs = true): Promise<CardsLook | undefined> {
    try { return await this.see(t, withDocs) } catch (error) { log.warn('只交了卡片', `${t.name}：看不了它的副本里多了什么，照没交付的办`, error); return undefined }
  }
  private async see(t: ThreadRecord, withDocs = true): Promise<CardsLook | undefined> {
    if (!t.worktreePath) return undefined
    const cards = this.files(t), docs = withDocs && this.docs(t)
    if ((!cards.length && !docs) || (withDocs && this.half(t))) return undefined
    const { changes, hidden } = await new Delivery(this.service).beside(t, cards)
    // 插件自己带进来的本地文件、准备命令留下的，不是它做的
    const ours = [...t.copyBrought?.map(b => low(b.path)) ?? [], ...t.copyPrep?.left?.map(low) ?? []], mine = changes.filter(c => !ours.some(o => o.endsWith('/') ? low(c.path).startsWith(o) : low(c.path) === o))
    return lookAt(mine, cards, hidden, docs, this.read(t))
  }

  /**
   * thread_done 之前：做出来的都是新文件、里面有卡片的，要他亲口说过放进项目才出包。返回退回它的话；可以交付就是空的。
   * 只核对那句话是不是他说的，说的是不是这个意思由分支自己看：程序不去猜。动了项目里原有文件的、手上那一版还没写回的，照旧。
   */
  async beforeDelivery(agent: HostAgent, t: ThreadRecord, quote: string): Promise<string> {
    if (t.kind === 'research' || t.reviewOf || (t.package && (!t.package.landed || t.package.undone))) return ''
    const taken = quote ? '' : await this.taken(t)
    if (taken) return taken
    const look = await this.look(t, false)
    if (!look?.made || look.touched.length) return ''
    if (quote) {
      const said = this.service.verifyForThread(agent, t, quote, { purpose: 'any' })
      return said.ok ? '' : `没交付：into_project 要填用户亲口说的、要放进项目的那句原话。${said.reason}。他没说过要放进项目，就不用交付，这样就算做完了。`
    }
    return [
      '没交付：你做的东西已经是卡片了，用户在卡片里看，这样就算做完了，不用交付，也不要跟他提写回项目。',
      ...look.rest.length ? [`这几个文件不是卡片：${few(look.rest)}。只是做卡片时用的（脚本、中间文件），删掉就行。`] : [],
      '只有他亲口说过要放进项目、要给项目加东西，才再调用一次，把那句原话填进 into_project。没说过，就用一句话告诉他做好了，结束这一轮。',
    ].join('\n')
  }

  /**
   * 一张卡片都没交、做出来的全是新文件、里面有多半要直接拿走的（TAKEN）：交付前问一次，是给他拿走的就交成卡片，是要放进项目的再交一次就出包。
   * 只照文件认，他说了什么程序不猜；一轮只问一次。看不成的放行。
   */
  private async taken(t: ThreadRecord): Promise<string> {
    if (!t.worktreePath || this.asked.has(t.id) || this.files(t).length) return ''
    try {
      const { changes } = await new Delivery(this.service).beside(t, [])
      const ours = [...t.copyBrought?.map(b => low(b.path)) ?? [], ...t.copyPrep?.left?.map(low) ?? []], mine = changes.filter(c => !ours.some(o => o.endsWith('/') ? low(c.path).startsWith(o) : low(c.path) === o))
      if (!mine.length || mine.some(c => c.type[0] !== 'A') || !mine.some(c => TAKEN.test(extname(c.path)))) return ''
      this.asked.add(t.id)
      return [
        `没交付，先看一眼：你这次做出来的全是新文件（${few(mine.map(c => c.path))}），里面有用户多半要直接拿走的（压缩包、表格、图片这类）。`,
        '- 是做给他拿走的：用 thread_show 一个个交成卡片，他在卡片上就能直接下载，不用写回项目；交完就算做完，不用再交付，也不要让他去点“写回到项目”。超过 6 个的，把它们放进一个文件夹，交那个文件夹，插件会打成一个压缩包。',
        '- 是要放进他项目里的：再调用一次 thread_done，就出包。',
        '只问这一次。',
      ].join('\n')
    } catch (error) { log.warn('只交了卡片', `${t.name}：交付前没能看它做的是不是给用户拿走的文件，照常交付`, error); return '' }
  }

  /**
   * DSH 启动以后看一遍（index.ts，等 DSH 自己的东西都起来）：以前的版本把只交了卡片的也标成“停下了，还没交付”，改过来。计划没做完的、被打断了等着接着做的不动。一个分支只看一次，看不成的下回再看。
   */
  async recheck(): Promise<void> {
    for (const [, t] of [...this.service.threads.entries()]) {
      if (t.status !== 'working' || t.stopped !== 'early' || t.pickUp?.cutOff || t.cardsOnly || !this.fits(t) || this.service.liveAgent(t) || this.service.coordinatorArchived(this.service.projects.get(t.projectId))) continue
      try {
        const plan = (await this.service.threadEvent(t, e => e.type === 'todo/write'))?.data?.todos as Array<{ status?: string }> | undefined
        // 跑 git 要有中控的对话：没打开的先请回来，它自己不会因此开口
        const project = this.service.projects.get(t.projectId)
        if (!project) continue
        await this.service.coordinatorAgent(project)
        const only = !plan?.some(x => x.status !== 'completed') && (await this.see(t))?.only === true
        // 不是新做完的：更新时间不动，右栏的先后不乱。有“做完以后”等着它的才照新做完的办
        const fix = (cur: ThreadRecord): ThreadRecord => cur.status !== 'working' || cur.stopped !== 'early' || this.service.liveAgent(cur) ? cur : only ? { ...cur, stopped: undefined, lastWords: undefined, unread: undefined, stopCarryOns: undefined, cardsOnly: 'same' } : { ...cur, cardsOnly: 'no' }
        const now = await (only && t.followUp ? this.service.updateThread(t.id, fix) : this.service.threads.update(t.id, fix))
        if (cardsDone(now)) log.info('只交了卡片', `${t.name}：以前标成“停下了，还没交付”，其实只是交了卡片，改过来了`, { 标题: t.title })
      } catch (error) { log.warn('只交了卡片', `${t.name}：没能重新看一遍它算不算做完，过一个钟头再看`, error) }
    }
  }
}
