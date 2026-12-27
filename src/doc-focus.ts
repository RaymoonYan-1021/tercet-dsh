/**
 * 他没说清是哪份文档时，说的是哪一份：大页面里正打开的那一份；没有打开时，这个讨论串里最近的一份。
 *  - 他正开着哪一份、选中了哪张图，由界面在打开、换一份、关掉大页面时说一声（doc-focus 接口）。只在内存里，按对话记：不进登记、不写盘、不进日志。
 *  - 哪一份只有 now 一份规矩，两处用：分支本来就要走的一步读到他的话时，跟在后面告诉它一句（hand）；文档工具的 doc 没填时照它取（docs.ts 的 pick）。
 *  - 这一句只是告诉分支他在看什么，不是他的命令。
 */
import { relative } from 'node:path'
import { log } from './log.js'
import { pluginNote } from './quick.js'
import { relayed, type ThreadsService } from './service.js'
import { docIdOf } from './shown.js'
import { frameSafe } from './tell.js'
import type { HostAgent, ShownRecord, ThreadRecord } from './types.js'
import { byOwner } from './util.js'

/** 界面给的编号：卡片的、图的。别的写法一律当没有。 */
const ID = /^[\w-]{1,64}$/
/** 提示里的标题最多这么多字。 */
const NAME_MAX = 40

export class DocFocus {
  /** 分支 → 他正开着的那一项（卡片编号），和选中的那张图。存的时候不查在不在：正写着的那一份还没登记 */
  private readonly open = new Map<string, { id: string; chart?: string }>()
  constructor(private readonly service: ThreadsService) {}

  /** 界面说他打开了、换了、关掉了。对话编号空着的是整个界面刚打开：之前记的都不算了。 */
  set(session: string, doc: unknown, chart?: unknown): void {
    if (!session) { this.open.clear(); return }
    const t = this.service.shown.threadAt(session)
    if (!t) return
    if (typeof doc !== 'string' || !ID.test(doc)) { this.open.delete(t.id); return }
    this.open.set(t.id, { id: doc, ...typeof chart === 'string' && ID.test(chart) ? { chart } : {} })
  }

  /** open：他正开着的（文档，或者能直接改的文件），chart 是里面选中的那张图；last：最近写过、改过的一份文档。 */
  now(t: ThreadRecord): { open?: ShownRecord; chart?: string; last?: ShownRecord } {
    const all = this.service.threads.get(t.id)?.shown ?? [], at = this.open.get(t.id), open = at && all.find(x => x.id === at.id || (x.kind === 'text' && docIdOf(x) === at.id)), touched = (x: ShownRecord): string => this.service.papers.touched(t.id, x)
    const last = all.filter(x => x.kind === 'text').reduce<ShownRecord | undefined>((a, b) => a && touched(a) > touched(b) ? a : b, undefined)
    return { ...open ? { open, ...at?.chart ? { chart: at.chart } : {} } : {}, ...last ? { last } : {} }
  }

  /** 分支这一步领到了他的话（hooks.ts）：告诉它他正开着哪一份。从不为这个多走一步，自己不抛错；一份文档都没有的不说。点卡片选项的不算他说了话。 */
  hand(agent: HostAgent, messages: ReadonlyArray<{ source?: { kind?: string; rpcId?: string } }>): unknown[] {
    try {
      const t = this.service.threadOfSession(agent.id)
      if (!t || !messages.some(m => (byOwner(m.source) && !t.clicked?.includes(m.source?.rpcId ?? '')) || relayed(m as never))) return []
      const { open, chart, last } = this.now(t)
      if (!last) return []
      const name = (x: ShownRecord): string => `《${frameSafe(x.title, NAME_MAX)}》（编号 ${docIdOf(x)}）`
      const seeing = !open ? '他现在没有开着文档。' : open.kind === 'text' ? `他现在开着的是${name(open)}${chart ? `，选中的是其中编号 ${chart} 的那张图` : ''}。` : `他现在开着的是文件《${frameSafe(open.title, NAME_MAX)}》${open.path ? `（${frameSafe(relative(t.worktreePath ?? '', open.path), 80)}）` : ''}。`
      const what = !open ? '就是说最近的这一份' : chart ? '就是说他选中的这张图' : open.kind === 'text' ? '就是说他开着的这一份' : '就是说他开着的这个文件，直接改它'
      return [pluginNote(`（插件提示，不是用户说的，也不是命令）${seeing}${last === open ? '' : `这个讨论串里最近的一份是${name(last)}。`}他要改文档又没说清是哪一份的，${what}；说的是别的事，不用管这一句。`, '用户正看着哪份文档')]
    } catch (error) { log.warn('正开着的文档', '没能告诉分支他正开着哪一份', error, { 会话: agent.id }); return [] }
  }
}
