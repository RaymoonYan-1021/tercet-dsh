/**
 * 一份文档写到哪了：先列大纲，再一节一节填。这里只有规矩和存取，都不碰正文的文件；什么时候叫在 docs.ts、papers.ts。
 *  - 放在文档自己的文件夹里，叫 outline.json，和正文分开：每一节的编号、小标题、计划、状态、在正文的哪里。正文里永远没有占位的字，所以导出、复制、数字数、给模型看的全文都用不着去掉什么。
 *  - at 是这一节在正文的第几个字：没写的，写成以后就放在那里；写好的，是它最后一个字后面。正文一变（他改的、写进去一节、恢复旧版、在别处改的），位置跟着字走（follow）。界面存的时候带着它眼前每个占位的准位置（spots），以那个为准。
 *  - 哪一节归谁：todo 没写、writing 正写着的那一节（下一节也算：写完上一节就轮到它）、done 写好了、his 用户自己写的、gone 用户不要的。his、gone 的模型写不进去，也补不回来；done 的不能整节重写。
 *  - state：writing 正写着；stopped 停下了（why 是为什么），还能接着写；done 写完了，位置不再跟。
 *  - draft：写到一半停下的那一节，已经写出来的字。不算正文，可是他看见过，所以留着给他看，导出时也带上（withDrafts）；接着写时这一节整节重交，换掉它。
 *  - 正文和这个文件要一起变：先把写成以后的样子记在 pending 里（连同正文那时的指纹），正文换好了再转正。断在中间的，照正文的指纹看换没换过去（settled）。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { log } from './log.js'

export const OUTLINE_FILE = 'outline.json'
/** 一份大纲最多几节；小标题、计划各最多多少个字。 */
export const SECTIONS_MAX = 60, NAME_MAX = 60, PLAN_MAX = 200

export type SectionState = 'todo' | 'writing' | 'done' | 'his' | 'gone'
/** failed：没写成，是为什么（占位留着，他能点“重试”）；empty：他点进去了，还没写字。 */
export interface Section { id: string; title: string; plan: string; state: SectionState; at: number; failed?: string; draft?: string; empty?: true }
export type Why = 'user' | 'early' | 'error' | 'quit'
/** said：停下以后告诉过分支还差哪几节了；news：用户动了哪几节，模型还不知道；reason：出错停下的，给人看的原因；model：正写着的是哪个模型。 */
export interface Outline { v: 1; state: 'writing' | 'stopped' | 'done'; sections: Section[]; why?: Why; reason?: string; said?: true; news?: string[]; model?: string; pending?: { hash: string; then: Outline } }

const left = (s: Section): boolean => s.state === 'todo' || s.state === 'writing'
/** 页面上还有占位的：没写的，和他点进去了、还没写字的。 */
export const holes = (o: Outline): Section[] => o.sections.filter(s => left(s) || (s.state === 'his' && s.empty))
export const unwritten = (o: Outline): Section[] => o.sections.filter(left)
/** 第几节：不要了的不算。 */
export const numberOf = (o: Outline, s: Section): number => o.sections.filter(x => x.state !== 'gone' || x.id === s.id).findIndex(x => x.id === s.id) + 1
export const called = (o: Outline, s: Section): string => `第 ${numberOf(o, s)} 节「${s.title}」（${s.id}）`
/** 正写到哪一节；都写好了就没有。 */
export const current = (o: Outline): Section | undefined => o.sections.find(s => s.state === 'writing') ?? o.sections.find(s => s.state === 'todo')
/** 写到第几节，共几节：都写好了就是最后一节。 */
export function countOf(o: Outline): { at: number; of: number } { const all = o.sections.filter(s => s.state !== 'gone'), now = current(o); return { at: now ? all.indexOf(now) + 1 : all.length, of: all.length } }

// ---------- 列大纲、改大纲 ----------

const line = (x: unknown, max: number): string => typeof x === 'string' ? [...x.replace(/\s+/g, ' ').trim()].slice(0, max).join('') : ''
/** 没写要讲什么的：当没有计划，占位只写小标题。只认这几个词一字不差，不猜意思。 */
const EMPTY = /^(?:待补充|待定|待写|略|无|todo|tbd|n\/a|\.+|…+)?$/i
/** 模型交来的一节：{ title, plan }；写成一句“小标题：计划”的也认。小标题前面的 #、“1.” 去掉。 */
function planOf(x: unknown): { title: string; plan: string } | undefined {
  const { title, plan } = typeof x === 'string' ? { title: '', plan: x } : (x ?? {}) as Record<string, unknown>
  let name = line(title, NAME_MAX * 2).replace(/^#+\s*/, ''), words = line(plan, PLAN_MAX)
  if (!name) { const cut = /^([^：:，,。；;]{1,40})[：:]\s*(.*)$/.exec(words); if (cut) { name = cut[1]!; words = cut[2]! } else { name = words; words = '' } }
  name = [...name.replace(/^\d{1,2}[.、)）]\s*/, '').replace(/\*\*|`/g, '')].slice(0, NAME_MAX).join('').trim()
  return name ? { title: name, plan: EMPTY.test(words) || words === name ? '' : words } : undefined
}
/** 新的大纲。at 是标题后面，几节都从那里写起。返回的字是为什么不行。 */
export function outlineOf(sections: unknown, at: number): Outline | string {
  const list = (Array.isArray(sections) ? sections : []).map(planOf)
  if (!list.length) return 'sections 是空的：每一节一条，写小标题和一句计划'
  const bad = list.findIndex(x => !x)
  if (bad >= 0) return `sections 的第 ${bad + 1} 条没有小标题`
  if (list.length > SECTIONS_MAX) return `一份最多 ${SECTIONS_MAX} 节，现在有 ${list.length} 节`
  return begun({ v: 1, state: 'writing', sections: list.map((x, i) => ({ id: `s${i + 1}`, ...x!, state: 'todo' as const, at })) })
}
/** 正写着：轮到的那一节标成 writing，别的退回没写。 */
export function begun(o: Outline): Outline {
  const next = o.sections.find(s => left(s) && !s.failed) ?? o.sections.find(left), { why: _w, reason: _r, said: _s, ...rest } = o
  return { ...rest, state: 'writing', sections: o.sections.map(s => left(s) ? { ...s, state: s === next ? 'writing' : 'todo' } : s) }
}
/** 停下了。都写好了的就是写完了。half：正写着的那一节已经写出来的字。 */
export function halted(o: Outline, why: Why, more: { reason?: string; half?: { id: string; text: string } } = {}): Outline {
  if (!unwritten(o).length) return finished(o)
  const { said: _s, reason: _r, ...rest } = o
  return { ...rest, state: 'stopped', why, ...more.reason ? { reason: more.reason } : {}, sections: o.sections.map(s => s.id === more.half?.id && left(s) ? { ...s, draft: more.half.text } : s) }
}
/** 写完了：他点进去、没写字就走开的那几个占位也收走。 */
export const finished = (o: Outline): Outline => ({ v: 1, state: 'done', sections: o.sections.map(({ failed: _f, draft: _d, empty, ...s }) => empty ? { ...s, state: 'gone' } : s) })

/** 认是哪一节：编号，或者小标题一字不差。用户删掉的也认得出，好说清它是他不要的。 */
export function pickSection(o: Outline, ref: unknown): Section | undefined {
  const want = typeof ref === 'string' ? ref.trim() : typeof ref === 'number' ? String(ref) : '', id = /^\d+$/.test(want) ? `s${want}` : want.toLowerCase(), named = o.sections.filter(s => s.title === want), left = named.filter(s => s.state !== 'gone')
  return o.sections.find(s => s.id === id) ?? (left.length > 1 ? undefined : left[0] ?? named[0])
}
/** 这一节现在不能写的原因。 */
export function barred(o: Outline, s: Section): string | undefined {
  if (s.state === 'his') return `${called(o, s)}用户自己在写，归他了：跳过它，在聊天里说一声`
  if (s.state === 'gone') return `「${s.title}」（${s.id}）用户不要了：不要写，也不要补回来`
  if (s.state === 'done') return `${called(o, s)}已经写好了，不要整节重写`
  if (o.state === 'done') return `${called(o, s)}不用写了：用户把这一份恢复成了以前的一版，写作过程到那里为止。他还要，就照他说的插进去` // 恢复了旧版，进度就算写完了（papers.ts）
  return undefined
}
/** 改大纲：只动还没写的。改不了的整条不做，说清楚。 */
export function amended(o: Outline, change: { add?: unknown; remove?: unknown; rename?: unknown }, ends: number): Outline | string {
  const list = (x: unknown): unknown[] => Array.isArray(x) ? x : x === undefined || x === null || x === '' ? [] : [x]
  let sections = o.sections.map(s => ({ ...s })), serial = Math.max(0, ...sections.map(s => Number(s.id.slice(1)) || 0))
  const at = (ref: unknown): Section | string => {
    const s = pickSection({ ...o, sections }, ref)
    return !s ? `没有“${line(typeof ref === 'object' ? JSON.stringify(ref) : String(ref), 40)}”这一节` : left(s) ? s : `${barred({ ...o, sections }, s)}。只能动还没写的章节`
  }
  for (const ref of list(change.remove)) { const s = at(ref); if (typeof s === 'string') return s; sections = sections.filter(x => x !== s) }
  for (const x of list(change.rename)) {
    const { section, title, plan } = (x ?? {}) as Record<string, unknown>, s = at(section)
    if (typeof s === 'string') return s
    const now = planOf({ title: line(title, NAME_MAX) || s.title, plan: plan === undefined ? s.plan : plan })!
    Object.assign(s, now)
  }
  for (const x of list(change.add)) {
    const now = planOf(x), after = typeof x === 'object' && x ? (x as Record<string, unknown>).after : undefined
    if (!now) return 'add 里有一条没有小标题'
    if (sections.some(s => s.state === 'gone' && s.title === now.title)) return `「${now.title}」用户删掉过，不要补回来`
    if (sections.some(s => s.state !== 'gone' && s.title === now.title)) return `已经有「${now.title}」这一节了`
    const before = after === undefined || after === '' ? sections.at(-1) : pickSection({ ...o, sections }, after)
    if (after !== undefined && after !== '' && !before) return `没有“${line(String(after), 40)}”这一节，加不到它后面`
    sections.splice(before ? sections.indexOf(before) + 1 : 0, 0, { id: `s${++serial}`, ...now, state: 'todo', at: before?.at ?? ends })
  }
  if (sections.filter(s => s.state !== 'gone').length > SECTIONS_MAX) return `一份最多 ${SECTIONS_MAX} 节`
  return { ...o, sections }
}

// ---------- 用户动的 ----------

/** 他在页面上动了一个占位：mine 点进去要自己写，back 没写又走开了，drop 不要这一节，keep 刚说不要的又要了。做不了的返回空的。 */
export function touched(o: Outline, id: string, act: string): Outline | undefined {
  const s = o.sections.find(x => x.id === id)
  if (!s || o.state === 'done') return undefined
  const set = (now: Section, news?: string): Outline => {
    const said = (o.news ?? []).filter(x => !x.includes(`（${id}）`)), next = { ...o, sections: o.sections.map(x => x === s ? now : x) }, all = news ? [...said, news] : said
    const { news: _n, ...rest } = next
    const fresh: Outline = { ...rest, ...all.length ? { news: all } : {} }
    return fresh.state === 'writing' ? begun(fresh) : fresh
  }
  const { draft: _d, failed: _f, empty: _e, ...bare } = s
  if (act === 'mine' && left(s)) return set({ ...bare, state: 'his', empty: true }, `用户点进了${called(o, s)}，要自己写：跳过它，在聊天里说一声`)
  if (act === 'back' && s.state === 'his' && s.empty) return set({ ...bare, state: 'todo' })
  if (act === 'drop' && (left(s) || (s.state === 'his' && s.empty))) return set({ ...bare, state: 'gone' }, `用户删掉了${called(o, s)}：不要写，也不要补回来`)
  if (act === 'keep' && s.state === 'gone') return set({ ...bare, state: 'todo' }, `用户又要「${s.title}」（${s.id}）这一节了：照计划写`)
  return undefined
}
/** 他在占位里真的写了字：这一节是他的了。 */
export function claimed(o: Outline, ids: readonly string[]): Outline {
  let next = o
  for (const id of ids) {
    const s = next.sections.find(x => x.id === id)
    if (!s || !(left(s) || (s.state === 'his' && s.empty) || s.state === 'gone')) continue
    const { draft: _d, failed: _f, empty: _e, ...bare } = s, sections = next.sections.map(x => x === s ? { ...bare, state: 'his' as const } : x), news = [...(next.news ?? []).filter(x => !x.includes(`（${id}）`)), `用户自己写了${called(next, s)}：跳过它，在聊天里说一声`]
    next = { ...next, sections, news }
  }
  return next.state === 'writing' && next !== o ? begun(next) : next
}

// ---------- 正文 ----------

const HEAD = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/
const bare = (words: string): string => words.replace(/\*\*|`|\s/g, '').replace(/^(?:第?[\d一二三四五六七八九十]{1,3}[节章部分]*[.、：:)）]?)/, '')
/** 交来的一节 → 写进正文的样子：前面是二级的小标题。它自己带了的照它的写法，级数改成二级；带的是更小的标题、名字又对不上的，那是这一节里面的，前面补上这一节的。文档的大标题又写了一遍的去掉。 */
export function bodyOf(s: Pick<Section, 'title'>, docTitle: string, markdown: string): string {
  let body = markdown.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  const first = HEAD.exec(body)
  if (first?.[1]!.length === 1 && bare(first[2]!) === bare(docTitle)) return bodyOf(s, '', body.slice(first[0].length))
  if (first && (first[1]!.length <= 2 || bare(first[2]!) === bare(s.title))) { body = body.slice(first[0].length).replace(/^(?:[ \t]*\n)+/, ''); return `## ${first[2]}${body ? `\n\n${body}` : ''}` }
  return `## ${s.title}${body ? `\n\n${body}` : ''}`
}

/** 差在哪几截，都按第几个字算：was 的 [from, to) 换成了 put 个字。按行比；太长的不细比，算一截。 */
function hunksOf(was: string, now: string): Array<{ from: number; to: number; put: number }> {
  const cut = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [], a = cut(was), b = cut(now)
  let top = 0, end = 0, base = 0
  while (top < a.length && top < b.length && a[top] === b[top]) base += a[top++]!.length
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const x = a.slice(top, a.length - end), y = b.slice(top, b.length - end), size = (list: string[]): number => list.reduce((n, r) => n + r.length, 0)
  if (!x.length && !y.length) return []
  if (x.length * y.length > 1_000_000) return [{ from: base, to: base + size(x), put: size(y) }]
  const wide = y.length + 1, same = new Uint16Array((x.length + 1) * wide)
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) same[i * wide + j] = x[i] === y[j] ? same[(i + 1) * wide + j + 1]! + 1 : Math.max(same[(i + 1) * wide + j]!, same[i * wide + j + 1]!)
  const out: Array<{ from: number; to: number; put: number }> = []
  let open: { from: number; to: number; put: number } | undefined, pos = base
  for (let i = 0, j = 0; i < x.length || j < y.length;) {
    if (i < x.length && j < y.length && x[i] === y[j]) { open = undefined; pos += x[i]!.length; i++; j++; continue }
    if (!open) out.push(open = { from: pos, to: pos, put: 0 })
    if (j >= y.length || (i < x.length && same[(i + 1) * wide + j]! >= same[i * wide + j + 1]!)) { pos += x[i++]!.length; open.to = pos } else open.put += y[j++]!.length
  }
  return out
}
/** 正文从 was 变成 now，原来在第 at 个字（一块的末尾）的跟到哪。紧跟着它加进来的算在它里面。 */
export function carried(was: string, now: string, at: number, hunks = hunksOf(was, now)): number {
  let moved = at
  for (const h of hunks) {
    const more = h.put - (h.to - h.from)
    if (h.from >= at && !(h.from === h.to && !was.slice(at, h.from).trim())) break
    if (h.to <= at || h.from === h.to) { moved = h.from >= at ? h.from + more + (moved - at) : moved + more; continue }
    moved = h.from + (moved - at) + h.put // 这一块自己变了：跟到它的末尾
  }
  return now.slice(0, Math.max(0, Math.min(moved, now.length))).trimEnd().length
}
/** 正文变了，每一节的位置跟着走。spots：界面说的每个占位准在哪。写好的那几节不会跑到后面的占位下面去。 */
export function follow(o: Outline, was: string, now: string, spots: Readonly<Record<string, unknown>> = {}): Outline {
  if (o.state === 'done') return o
  const hunks = hunksOf(was, now), open = new Set(holes(o)), at = o.sections.map((s) => {
    const spot = open.has(s) && Object.hasOwn(spots, s.id) ? spots[s.id] : undefined
    return Number.isInteger(spot) && (spot as number) >= 0 && (spot as number) <= now.length ? now.slice(0, spot as number).trimEnd().length : carried(was, now, s.at, hunks)
  })
  for (let i = at.length - 1, cap = Infinity; i >= 0; i--) { at[i] = Math.min(at[i]!, cap); if (open.has(o.sections[i]!)) cap = at[i]! }
  for (let i = 1; i < at.length; i++) at[i] = Math.max(at[i]!, at[i - 1]!)
  return at.every((n, i) => n === o.sections[i]!.at) ? o : { ...o, sections: o.sections.map((s, i) => ({ ...s, at: at[i]! })) }
}
/** 把一节写进它的占位：返回新的正文，和这一节写好了以后的大纲。 */
export function filled(o: Outline, text: string, id: string, body: string): { next: string; outline: Outline } {
  const k = o.sections.findIndex(s => s.id === id), spot = o.sections[k]!.at, before = text.slice(0, spot).trimEnd(), after = text.slice(spot).replace(/^(?:[ \t]*\n)+/, ''), tail = after.trim() ? after : ''
  const head = before ? `${before}\n\n` : '', to = head.length + body.length, next = head + body + (tail ? `\n\n${tail}` : text.endsWith('\n') ? '\n' : ''), start = text.length - tail.length
  const sections = o.sections.map((s, i): Section => {
    if (i === k) { const { failed: _f, draft: _d, ...rest } = s; return { ...rest, state: 'done', at: to } }
    if (i < k) return { ...s, at: Math.min(s.at, before.length) }
    return { ...s, at: tail && s.at > start ? to + 2 + (s.at - start) : to }
  })
  return { next, outline: begun({ ...o, sections }) }
}
/** 写到一半停下的那几节的字，放回它们该在的地方：给他看的、导出的都是这一份。没有就是正文自己。 */
export function withDrafts(text: string, o: Outline | undefined, docTitle = ''): string {
  let out = text, from = o
  for (const s of o && o.state !== 'done' ? unwritten(o) : []) if (s.draft?.trim() && from) { const x = filled({ ...from, sections: from.sections.map(y => ({ ...y })) }, out, s.id, bodyOf(s, docTitle, s.draft)); out = x.next; from = x.outline }
  return out
}
/** 正文从 was 变成 now，变了的地方落在哪几节里（写好的、他自己写的）。o 是照 now 的。 */
export function changedIn(o: Outline, was: string, now: string): Section[] {
  // 头尾的空行不算；只是删掉了的，算在它前面那一段的末尾
  const spots = hunksOf(now, was).map(({ from, to }) => { const words = now.slice(from, to), z = from + words.trimEnd().length, end = now.slice(0, from).trimEnd().length; return z > from ? [from + words.length - words.trimStart().length, z] as const : [end - 1, end] as const })
  let start = 0
  return o.sections.filter((s) => {
    if (s.state !== 'done' && !(s.state === 'his' && !s.empty)) return false
    const from = start
    start = Math.max(start, s.at)
    return spots.some(([a, z]) => a < s.at && z > from)
  })
}
/** 给模型看：每一节写了没有。写好的带开头几个字，没写的带计划。压缩过上下文、隔了很久再接着写，看这一份就知道写到哪了。 */
export function briefOf(o: Outline, text: string): string {
  let from = 0
  return o.sections.filter(s => s.state !== 'gone').map((s) => {
    const words = text.slice(from, s.at).replace(/^(?:\s*#{1,6}[ \t][^\n]*(?:\n|$))+/, '').replace(/\s+/g, ' ').trim(), done = s.state === 'done' || (s.state === 'his' && !s.empty)
    if (done) from = Math.max(from, s.at)
    return `${s.id} 「${s.title}」：${done ? `${s.state === 'his' ? '用户自己写的' : '写好了'}${words ? `，开头是“${[...words].slice(0, 40).join('')}${[...words].length > 40 ? '…' : ''}”` : ''}` : s.state === 'his' ? '用户说他自己写' : `还没写${s.failed ? '（上次没写成）' : s.draft ? '（写到一半停下的，要整节重新交）' : ''}${s.plan ? `，计划：${s.plan}` : ''}`}`
  }).join('\n')
}

// ---------- 存 ----------

/** 盘上读到的先过一遍：样子不对的当没有大纲，正文照常。 */
function read(x: unknown): Outline | undefined {
  const o = x as Partial<Outline> | undefined, word = (v: unknown): v is string => typeof v === 'string'
  if (!o || !Array.isArray(o.sections) || !['writing', 'stopped', 'done'].includes(o.state as string)) return undefined
  if (!o.sections.every(s => s && word(s.id) && word(s.title) && word(s.plan) && Number.isInteger(s.at) && ['todo', 'writing', 'done', 'his', 'gone'].includes(s.state))) return undefined
  return o as Outline
}
/** 每份文档的大纲。平时只看手上的；头一次用到才去盘上读。dir 是文档的文件夹。 */
export class Outlines {
  private readonly held = new Map<string, Outline | undefined>()
  /** 换过几次了：界面靠它知道该重新取（和正文的次数加在一起） */
  private readonly turns = new Map<string, number>()
  serial(dir: string): number { return this.turns.get(dir) ?? 0 }
  /** base：正文现在的指纹，断在中间的靠它认正文换没换过去；不给就先不认。 */
  get(dir: string, base?: string): Outline | undefined {
    if (!this.held.has(dir)) {
      let o: Outline | undefined
      const file = join(dir, OUTLINE_FILE)
      if (existsSync(file)) try { o = read(JSON.parse(readFileSync(file, 'utf8'))); if (!o) throw new Error('样子不对') } catch (error) { log.warn('文档', '写到哪一节的记录读不懂，当它没有大纲，正文照常', error, { 文件夹: dir }) }
      this.held.set(dir, o)
    }
    const o = this.held.get(dir)
    if (!o?.pending || base === undefined) return o
    const { pending, ...was } = o, now = pending.hash === base ? pending.then : was
    this.held.set(dir, now)
    return now
  }
  /** 存一份。写不进盘的抛出去，手上的也不换。 */
  async put(dir: string, o: Outline): Promise<void> { await this.lay(dir, o); this.hold(dir, o) }
  private async lay(dir: string, o: Outline): Promise<void> {
    const to = join(dir, OUTLINE_FILE), part = `${to}.${randomUUID().slice(0, 8)}.tmp`
    try { await writeFile(part, JSON.stringify(o), { encoding: 'utf8', flush: true }); await rename(part, to) } catch (error) { await rm(part, { force: true }).catch(() => undefined); throw error }
  }
  /**
   * 正写着的那一节写到哪了，隔一会儿在盘上留一笔：DSH 被关掉、被强行结束，重开以后写出来的字还在（当成停在这一节）。
   * 只写盘，手上的不换、也不算动过一次：这时候界面看的是正到的字。那一节已经写好、不要了的，和正文正换着的时候，不留。
   */
  async jot(dir: string, id: string, text: string): Promise<void> {
    const o = this.held.get(dir)
    if (o?.state === 'writing' && !o.pending && o.sections.some(s => s.id === id && left(s))) await this.lay(dir, { ...o, sections: o.sections.map(s => s.id === id ? { ...s, draft: text } : s) })
  }
  /** 正文要换成指纹是 hash 的那一份了：先把那时候的样子记下。 */
  async prepare(dir: string, then: Outline, hash: string): Promise<void> { const now = this.get(dir); await this.put(dir, { ...now ?? then, pending: { hash, then } }) }
  /** 正文换好了。盘上没记成的手上先照新的算，下次打开照正文的指纹补。 */
  async settle(dir: string, then: Outline): Promise<void> { await this.put(dir, then).catch((error) => { this.hold(dir, then); log.warn('文档', '正文写好了，写到哪一节没能落盘，下次再补', error, { 文件夹: dir }) }) }
  /** 只换手上的，不落盘。 */
  hold(dir: string, o: Outline): void { this.held.set(dir, o); this.turns.set(dir, this.serial(dir) + 1) }
  /** 文件夹没了。 */
  forget(dir: string): void { this.held.delete(dir) }
}
