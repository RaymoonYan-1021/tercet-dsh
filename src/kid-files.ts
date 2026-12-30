/**
 * 同一个分支派出去的几个帮手（和分支自己）共用一份副本，改到同一个文件时，不让后改的把先改好的弄没了还没人知道。
 * DSH 写文件的工具只拦“读过以后又变了”的：重新读一遍，照样能把别人刚改好的改回去。这里补三道，都是照改成了什么字看的，不猜谁的改法对：
 *  1. 读到别人刚改过的文件：跟着结果说一声是谁改的，别去掉它改好的，正是同一处就先别动；
 *  2. 刚改完，别人改好的那几行不见了：当场告诉改的那个，不是有意的就加回去；
 *  3. 帮手都做完了：告诉分支哪几个文件被不止一个人改过、谁改好的哪几行现在不在了，交付前重点看。
 * 只提醒，不拦、不退回，不让谁多走一步。只看得到用写文件的工具改的：用命令改的不知道是谁，可是先前改好的行没了，收尾时一样看得出来。整个文件重写的（write）不记它写了哪些行。
 * 只在内存里，一批帮手一本账，分支闲下来就清：DSH 一重启，帮手也都不在了。
 */
import { readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { waitingIn } from './kid-blocked.js'
import { pluginNote } from './quick.js'
import type { ThreadsService } from './service.js'
import { frameSafe } from './tell.js'
import type { HostAgent, ThreadRecord } from './types.js'
import { isInside } from './util.js'

/** 一批里最多记多少个文件，一个文件里最多记多少行；比这还大的文件不看内容。 */
const FILES_MAX = 200, LINES_MAX = 300, BYTES_MAX = 1024 * 1024
/** 一次最多列几个文件、一个文件几行；一行、一个路径最多多少字。 */
const FILES_SHOWN = 8, LINES_SHOWN = 3, LINE_SHOWN = 60, PATH_SHOWN = 120
const NOTE = '（插件提示，不是用户说的）'

/** 改好的一行：谁改的、改成了什么（去掉头尾空白：只挪了缩进的不算没了）。 */
interface Line { by: string; text: string }
interface Kept { path: string; /** 谁改过、几次 */ by: Map<string, number>; lines: Line[]; gone: Line[]; /** 每个人上次听说时，别人一共改过几次 */ told: Map<string, number> }
interface Book { files: Map<string, Kept>; names: Map<string, string> }
type Exec = { name?: unknown; arguments?: unknown; agent?: HostAgent; parent?: unknown }

export const linesOf = (text: string): string[] => text.split('\n').map(l => l.trim())
/** 太短的、只有括号标点的行到处都是，认不出是不是它改的那一行。 */
export const telling = (line: string): boolean => (line.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4
const shown = (lines: readonly Line[]): string => [...lines.slice(0, LINES_SHOWN).map(l => `「${frameSafe(l.text, LINE_SHOWN)}」`), ...lines.length > LINES_SHOWN ? [`等 ${lines.length} 行`] : []].join('')

/** 这一次换字，真正改成了的是哪几行：换上去的那一段补成整行，去掉原来就有的。 */
export function changedLines(now: string, old: string, next: string): string[] {
  const at = next ? now.indexOf(next) : -1
  if (at < 0) return []
  const from = now.lastIndexOf('\n', at - 1) + 1, end = now.indexOf('\n', at + next.length), to = end < 0 ? now.length : end
  const before = new Set(linesOf(now.slice(from, at) + old + now.slice(at + next.length, to)))
  return [...new Set(linesOf(now.slice(from, to)))].filter(l => telling(l) && !before.has(l))
}

/** 一个文件现在的内容；没有、读不出来、太大的，没有。 */
export function readText(path: string): string | undefined { try { return statSync(path).size > BYTES_MAX ? undefined : readFileSync(path, 'utf8').replace(/\r\n/g, '\n') } catch { return undefined } }

export class KidFiles {
  /** 分支的登记编号 → 这一批的账 */
  private readonly books = new Map<string, Book>()
  constructor(private readonly service: ThreadsService) {}

  /** 工具有了结果（index.ts）。返回要跟在结果后面的提示，没有就是空的。 */
  after(exec: Exec, result: { isError?: unknown } | undefined): unknown {
    const { agent, name } = exec, args = exec.arguments as { file_path?: unknown; old_string?: unknown; new_string?: unknown } | undefined
    if (!agent || exec.parent !== undefined || result?.isError || !['read', 'write', 'edit'].includes(String(name)) || typeof args?.file_path !== 'string') return undefined
    const { kids } = this.service, own = this.service.threadOfSession(agent.id), t = own ?? kids.branchOf(agent)
    if (!t?.worktreePath || (own && !this.books.has(t.id) && !kids.out(t).length)) return undefined
    const full = resolve(t.worktreePath, args.file_path), key = full.toLowerCase()
    if (!isInside(t.worktreePath, full)) return undefined
    const book = this.books.get(t.id) ?? { files: new Map(), names: new Map() }, me = agent.id
    book.names.set(me, own ? '派它们的分支' : kids.nameOf(agent))
    let file = book.files.get(key)
    if (name === 'read') return file && this.heads(book, file, me, Boolean(own))
    if (!file) {
      if (book.files.size >= FILES_MAX) return undefined
      book.files.set(key, file = { path: relative(t.worktreePath, full).replace(/\\/g, '/'), by: new Map(), lines: [], gone: [], told: new Map() })
      this.books.set(t.id, book)
    }
    file.by.set(me, (file.by.get(me) ?? 0) + 1)
    const now = readText(full)
    if (now === undefined) return undefined
    const lost = this.missing(file, now, me)
    if (name === 'edit') file.lines = [...file.lines, ...changedLines(now, String(args.old_string ?? '').replace(/\r\n/g, '\n'), String(args.new_string ?? '').replace(/\r\n/g, '\n')).map(text => ({ by: me, text }))].slice(-LINES_MAX)
    if (!lost.length) return undefined
    return pluginNote(`${NOTE}「${frameSafe(file.path, PATH_SHOWN)}」里别人改好的几行，你这次改完以后不见了：${this.whose(book, lost)}。不是有意去掉的，重新读一遍、加回去；是有意的，在最后的回答里写明去掉了哪一处、为什么。`, '别人改好的几行不见了')
  }

  /** 帮手都做完了：哪几个文件被不止一个人改过，写给分支看；没有就是空的。说过这一批就清了。 */
  wrap(t: ThreadRecord): string {
    const book = this.books.get(t.id)
    if (!book || this.service.kids.out(t).length || waitingIn(t).length) return ''
    this.books.delete(t.id)
    const all = [...book.files.values()].flatMap((file) => {
      const now = t.worktreePath ? readText(resolve(t.worktreePath, file.path)) : undefined
      if (now !== undefined) { const lines = new Set(linesOf(now)); this.missing(file, now); file.gone = file.gone.filter(l => !lines.has(l.text)) }
      return file.by.size > 1 || file.gone.length ? [file] : []
    }).sort((a, b) => b.gone.length - a.gone.length)
    if (!all.length) return ''
    return [
      `有 ${all.length} 个文件${all.some(f => f.by.size > 1) ? '被不止一个人改过，或者' : '里'}先改好的几行后来不见了，交付前重点看这几个，各自改好的是不是都还在（用命令改的看不出是谁）：`,
      ...all.slice(0, FILES_SHOWN).map(f => `- 「${frameSafe(f.path, PATH_SHOWN)}」：${[...f.by.keys()].map(id => book.names.get(id)).join('、')} 改过${f.gone.length ? `；现在不在了的：${this.whose(book, f.gone)}` : ''}`),
      ...all.length > FILES_SHOWN ? [`- 还有 ${all.length - FILES_SHOWN} 个没列`] : [],
    ].join('\n')
  }

  /** 分支闲下来了，没有停着等用户的、临时断了还会叫回来的帮手：这一批就完了。 */
  settle(agent: HostAgent): void { const t = this.service.threadOfSession(agent.id); if (t && !waitingIn(t).length && !this.service.kidBack.broke(agent)) this.books.delete(t.id) }

  /** 读到别人改过的文件：说一声。别人没再改过的，不说第二遍。 */
  private heads(book: Book, file: Kept, me: string, branch: boolean): unknown {
    const others = [...file.by].filter(([id]) => id !== me), n = others.reduce((sum, [, times]) => sum + times, 0)
    if (!n || file.told.get(me) === n) return undefined
    file.told.set(me, n)
    return pluginNote(`${NOTE}「${frameSafe(file.path, PATH_SHOWN)}」刚才别人也改过：${others.map(([id, times]) => `${book.names.get(id)} 改了 ${times} 次`).join('、')}。你要动它的话，只改和你这件事有关的那几行，它们改好的别改回去、别去掉；要改的正好是同一处，${branch ? '等它们做完再改' : '先别动，写进最后的回答，由派你的分支来定'}。`, '别人也改过这个文件')
  }

  /** 记着的行里现在没有了的：自己改掉自己的不算（换成新的了），别人的挪进 gone。 */
  private missing(file: Kept, now: string, me?: string): Line[] {
    const lines = new Set(linesOf(now)), out = file.lines.filter(l => !lines.has(l.text)), lost = out.filter(l => l.by !== me)
    file.lines = file.lines.filter(l => lines.has(l.text))
    file.gone.push(...lost)
    return lost
  }

  private whose(book: Book, lines: readonly Line[]): string { return [...new Set(lines.map(l => l.by))].map(by => `${book.names.get(by)} 改的${shown(lines.filter(l => l.by === by))}`).join('，') }
}
