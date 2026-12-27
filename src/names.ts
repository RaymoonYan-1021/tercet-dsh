/**
 * 一个分支有两个名字：标题（title，用户在右栏看到的，他只认得这个）和内部名字（name，git 分支名、叫工具时用的，他从没见过）。
 * 到用户眼里的一律是标题；两样都要给模型的，标题在前、内部名字放括号里。怎么写、怎么认，只有这一份规矩。
 */
import { isDone } from './budget.js'
import type { AskItem, ThreadRecord } from './types.js'

type Named = Pick<ThreadRecord, 'name' | 'title'>

/** 说给用户听的、模型多半会照着念的：只有标题。 */
export const calledName = (t: Named): string => `「${t.title || t.name}」`
/** 模型接下来要拿它叫工具的（看板、清单、刚开的分支、回报）：标题在前，内部名字在后。 */
export const fullName = (t: Named): string => t.title && t.title !== t.name ? `「${t.title}」（${t.name}）` : t.name
/** 0.2.36 以前是这样写的，旧对话里还有，照旧认得。 */
export const formerName = (t: Named): string => t.title && t.title !== t.name ? `${t.name}「${t.title}」` : t.name

/** 两头成对的引号去掉（“branch-2”、「导出」）。只有开头是引号才动结尾：旧写法 branch-2「导出」结尾那个引号是名字的一部分。 */
export function unquoted(to: string): string {
  const QUOTES = '"\'`“”‘’「」『』《》'
  let bare = to.trim()
  while (bare.length >= 2 && QUOTES.includes(bare[0]) && QUOTES.includes(bare.at(-1)!)) bare = bare.slice(1, -1).trim()
  return bare
}

/** 模型填的名字指的是哪个分支：内部名字、标题、插件自己印的“「标题」（内部名字）”都认，一字不差才算。标题有重名的，给出的不止一个。 */
export function threadsNamed<T extends Named>(list: readonly T[], asked: string): T[] {
  for (const want of new Set([asked, unquoted(asked)])) {
    const one = list.find(t => t.name === want) ?? list.find(t => fullName(t) === want || formerName(t) === want)
    const hits = one ? [one] : list.filter(t => t.title === want)
    if (hits.length) return hits
  }
  return []
}

/** 记忆是谁记的，给页面看的写法：登记里记的是内部名字（分支记的：branch-1），换成标题；分支已经删了的只写“分支记的”。 */
export function notedBy<N extends { by: string; was?: { by: string } }>(note: N, list: readonly Named[]): N {
  const plain = (by: string): string => { const name = /^分支记的：(.+)$/.exec(by)?.[1], t = list.find(x => x.name === name); return name ? '分支记的' + (t ? calledName(t) : '') : by }
  return { ...note, by: plain(note.by), ...note.was ? { was: { ...note.was, by: plain(note.was.by) } } : {} }
}

// ---------- 中控的提问卡片 ----------

/** 选项开头就是一个分支（后面没有别的字，或者跟着括号、冒号里的说明）：是哪个、后面还剩什么。几个都对得上的取最长的那个写法。 */
function branchIn<T extends Named>(label: string, list: readonly T[]): { t: T; rest: string } | undefined {
  let hit: { t: T; rest: string } | undefined
  for (const t of list) for (const form of [fullName(t), formerName(t), calledName(t), t.title, t.name]) {
    if (!form || !label.startsWith(form)) continue
    const rest = label.slice(form.length)
    if (/^\s*(?:$|[（(【[：:])/.test(rest) && (!hit || rest.length < hit.rest.length)) hit = { t, rest }
  }
  return hit
}

/**
 * 卡片上写的内部名字换成标题：用户一个内部名字都不认识。只换和登记里一字不差的，前后连着别的字母、路径的不算（src/ai-news.ts、thread/ai-news）。
 * 选项开头就是一个分支的，整个名字换掉；夹在句子里的，只换带连字符的名字（ai-news-research）：export、login 这种光一个词的，多半说的不是分支。
 * 换上去的标题，中控的工具也认得，所以他点了以后原样送回去就行。
 */
export function cardForOwner(items: readonly AskItem[], list: readonly Named[]): AskItem[] {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const forms = new Map(list.flatMap(t => [...t.title && t.title !== t.name ? [fullName(t), formerName(t)] : [], ...t.name.includes('-') ? [t.name] : []].map(form => [form, t] as const)))
  const any = forms.size ? new RegExp(`(?<![\\w./\\\\-])([「“"\`]?)(${[...forms.keys()].sort((a, b) => b.length - a.length).map(escape).join('|')})([」”"\`]?)(?![\\w/\\\\-]|\\.\\w)`, 'g') : undefined
  const text = (s: string): string => any ? s.replace(any, (_, open: string, form: string, close: string) => open && close ? calledName(forms.get(form)!) : open + calledName(forms.get(form)!) + close) : s
  // 标题有重名的，光写标题分不出是哪个
  const shown = (t: Named): string => list.some(o => o !== t && (o.title || o.name) === (t.title || t.name)) ? `${t.title || t.name}（${t.name}）` : t.title || t.name
  return items.map(q => ({
    ...q, question: text(q.question), ...q.header ? { header: text(q.header) } : {},
    options: q.options.map((o) => {
      const hit = branchIn(o.label, list)
      return { ...o, label: hit ? shown(hit.t) + text(hit.rest) : text(o.label), ...o.description ? { description: text(o.description) } : {} }
    }),
  }))
}

/** 让用户挑分支，其实没什么可挑的：选项里的分支除了一个都是已完成的，而整个项目也只有这一个没完成。给出这一个；真要挑的，什么都不给。 */
export function onlyChoice(items: readonly AskItem[], list: readonly ThreadRecord[]): ThreadRecord | undefined {
  const open = list.filter(t => !isDone(t))
  return open.length === 1 && items.some((q) => { const hit = new Set(q.options.flatMap(o => branchIn(o.label, list)?.t ?? [])); return hit.size > 1 && hit.has(open[0]) }) ? open[0] : undefined
}
