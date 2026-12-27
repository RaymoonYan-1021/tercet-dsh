/**
 * 一份文档的布局：Markdown 里记不下的那些——表格的列宽、图片的宽度。放在这份文档自己的文件夹里（papers.ts 的 folder），叫 layout.json，和正文分开存：正文一直是标准的 Markdown，这个文件没了、读不懂，只是列宽、图片大小回到默认。
 *  - 每张表一条：id 是稳定编号，不写进正文；cols、keys（每一行的指纹，第一个是表头）、under（在哪个标题下面，也是指纹）是它的样子，下次打开照样子认出谁是谁（client.js 的 matchTables，认的规矩只有那一份，这里不认、也不读正文）。
 *  - widths 是列宽（像素），没有就是默认的。gone：这一张现在不在正文里（模型重写了、等他定的修改盖着），先留着，恢复旧版、撤销以后宽度还回得来；最多 GONE_MAX 条。
 *  - 存的时候只有 widths 里点了名的才换宽度，别的照盘上的：开在两处的同一份，后存的盖不掉前面那处调的宽。
 *  - 图表在 charts 这个键里：编号 → 高度。编号写在正文那一块的 id 里，不用另外认。
 *  - 图片在 images 这个键里：正文里写的那个路径 → 从上到下每一次出现各多宽（像素），没调过的是 null。图片的名字就是内容的指纹（doc-images.ts），认路径就够了，不用另编号。正文里已经没有的先留着，撤销、恢复旧版时大小还回得来；最多 IMAGES_KEPT 张。
 *  - 不认识的键原样留着。什么都没调过，就不留这个文件。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { log } from './log.js'
import { everyBlock, picturesOf, readMarkdown } from './markdown.js'
import { LAYOUT_FILE } from './papers.js'
import { UserFacingError } from './service.js'

/** 一份文档最多记几张表、已经不在的留几张、一张表记几行的指纹、最多几列；一列最窄、最宽。 */
export const CHARTS_KEPT = 200, CHART_MIN = 180, CHART_MAX = 1200
export const TABLES_MAX = 200, GONE_MAX = 20, KEYS_MAX = 60, COLS_MAX = 100, WIDTH_MIN = 20, WIDTH_MAX = 4000
/** 记几张图片的宽度；一张图最窄多少。 */
export const IMAGES_KEPT = 200, IMAGE_MIN = 8

export interface TableLayout { id: string; cols: number; keys: string[]; under: string; widths?: number[]; gone?: true }

const HASH = /^[0-9a-z]{1,8}$/
const isWidths = (x: unknown, cols: number): x is number[] => Array.isArray(x) && x.length === cols && x.every(w => Number.isInteger(w) && w >= WIDTH_MIN && w <= WIDTH_MAX)
/** 图片的宽度：样子不对的当没调过，末尾没调过的不记。 */
export type ImageWidths = Record<string, Array<number | null>>
function imagesOf(x: unknown): ImageWidths {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return {}
  return Object.fromEntries(Object.entries(x).flatMap(([src, list]) => {
    const widths = (Array.isArray(list) ? list : []).slice(0, 500).map(w => Number.isInteger(w) && w >= IMAGE_MIN && w <= WIDTH_MAX ? w as number : null)
    while (widths.length && widths.at(-1) === null) widths.pop()
    return src.length > 300 || !widths.length ? [] : [[src, widths]]
  }))
}
/** 界面送来的、盘上读到的都先过这里：样子不对的那一张不要，多出来的键不留。 */
function tableOf(x: unknown): TableLayout | undefined {
  const { id, cols, keys, under, widths, gone } = (x ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id) || !Number.isInteger(cols) || (cols as number) < 1 || (cols as number) > COLS_MAX || !Array.isArray(keys)) return undefined
  return {
    id, cols: cols as number, keys: keys.filter((k): k is string => typeof k === 'string' && HASH.test(k)).slice(0, KEYS_MAX), under: typeof under === 'string' && HASH.test(under) ? under : '',
    ...isWidths(widths, cols as number) ? { widths: [...widths] } : {}, ...gone === true ? { gone } : {},
  }
}
const tablesOf = (list: unknown): TableLayout[] => {
  const seen = new Set<string>()
  return (Array.isArray(list) ? list : []).map(tableOf).filter((t): t is TableLayout => Boolean(t && !seen.has(t.id) && seen.add(t.id)))
}

/** 盘上的那一份；没有、读不懂就是空的。 */
async function load(dir: string): Promise<Record<string, unknown>> {
  try {
    const all = JSON.parse(await readFile(join(dir, LAYOUT_FILE), 'utf8')) as unknown
    return all && typeof all === 'object' && !Array.isArray(all) ? all as Record<string, unknown> : {}
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') log.warn('改文档', '布局读不懂，列宽先用默认的', error, { 文件夹: dir })
    return {}
  }
}
const must = (dir: string | undefined): string => { if (!dir) throw new UserFacingError('找不到这一项，或者它不能在这里改'); return dir }

export async function readTables(dir: string | undefined): Promise<{ tables: TableLayout[] }> { return { tables: tablesOf((await load(must(dir))).tables) } }

/** 表头的指纹，和界面记进 keys 的第一个是同一个算法（client.js 的 tableCells、tableHash、tablePrint）；两边一样，有考题守着。 */
function headKey(names: readonly string[]): string {
  let n = 0x811c9dc5
  for (const c of names.map(name => name.replace(/`[^`]*`|[ \t]*<br[ \t]*\/?>[ \t]*/gi, all => all[0] === '`' ? all : '\n')).join('\n|').split('')) n = Math.imul(n ^ c.charCodeAt(0), 0x01000193)
  return (n >>> 0).toString(36)
}
/** 导出用：正文里从上到下每张表各列多宽，没调过的空着。表头和列数都对得上才算，一样的表头有几张就照先后；套在引用、列表里的界面不当表格画，没有列宽。 */
export async function widthsIn(dir: string, markdown: string): Promise<Array<number[] | undefined>> {
  const left = (await readTables(dir)).tables.filter(t => !t.gone)
  if (!left.some(t => t.widths)) return []
  const blocks = readMarkdown(markdown)
  return [...everyBlock(blocks)].flatMap((b) => {
    if (b.kind !== 'table') return []
    const at = blocks.includes(b) ? left.findIndex(t => t.cols === b.names.length && t.keys[0] === headKey(b.names)) : -1
    return [at < 0 ? undefined : left.splice(at, 1)[0].widths]
  })
}

/** 每份文档一次只存一遍，后来的排在后面。 */
const turns = new Map<string, Promise<unknown>>()
export function inTurn<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const run = (turns.get(dir) ?? Promise.resolve()).catch(() => undefined).then(fn)
  turns.set(dir, run)
  void run.catch(() => undefined).then(() => { if (turns.get(dir) === run) turns.delete(dir) })
  return run
}
/** 整份换掉；里面什么都没有了，就不留这个文件。 */
async function store(dir: string, all: Record<string, unknown>): Promise<void> {
  const to = join(dir, LAYOUT_FILE), part = `${to}.${randomUUID().slice(0, 8)}.tmp`
  if (!Object.keys(all).length) { await rm(to, { force: true }); return }
  await mkdir(dir, { recursive: true })
  try { await writeFile(part, JSON.stringify({ v: 1, ...all }), { encoding: 'utf8', flush: true }); await rename(part, to) } catch (error) { await rm(part, { force: true }).catch(() => undefined); throw error }
}
/** tables：现在正文里的几张（照先后）和已经不在的；widths：这一次调过宽的，编号 → 列宽，null 是回到默认。 */
export function saveTables(where: string | undefined, tables: unknown, widths: unknown): Promise<{ tables: TableLayout[] }> {
  const dir = must(where)
  return inTurn(dir, async () => {
    const all = await load(dir), had = tablesOf(all.tables), sent = tablesOf(tables), changed = (widths ?? {}) as Record<string, unknown>
    const kept = sent.map(({ widths: _, ...t }) => { const wide = Object.hasOwn(changed, t.id) ? changed[t.id] : had.find(x => x.id === t.id)?.widths; return { ...t, ...isWidths(wide, t.cols) ? { widths: wide } : {} } })
    const gone = [...had.filter(t => !sent.some(x => x.id === t.id)), ...kept.filter(t => t.gone)].filter(t => t.widths).map(t => ({ ...t, gone: true as const })).slice(-GONE_MAX)
    const next = [...kept.filter(t => !t.gone).slice(0, TABLES_MAX), ...gone], { tables: _old, v: _v, ...rest } = all, any = next.some(t => t.widths)
    await store(dir, { ...any ? { tables: next } : {}, ...rest })
    return { tables: any ? next : [] }
  })
}

/** 图表的高度：编号（正文里那一块的 id）→ 多高（像素）。没拖过的不记。 */
export type ChartHeights = Record<string, number>
function chartsOf(x: unknown): ChartHeights {
  return Object.fromEntries(Object.entries(x && typeof x === 'object' && !Array.isArray(x) ? x : {}).filter(([id, h]) => /^[\w-]{1,20}$/.test(id) && Number.isInteger(h) && h >= CHART_MIN && h <= CHART_MAX) as Array<[string, number]>)
}
export async function readCharts(where: string | undefined): Promise<ChartHeights> { return chartsOf((await load(must(where))).charts) }
/** changed：这一次拖过的那几张，编号 → 多高，null 是回到默认；没点名的照盘上的。正文里已经没有的先留着，撤销、恢复旧版时高度还回得来；最多 CHARTS_KEPT 张。 */
export function saveCharts(where: string | undefined, changed: unknown): Promise<{ charts: ChartHeights }> {
  const dir = must(where), names = Object.keys((changed ?? {}) as object), put = chartsOf(changed)
  return inTurn(dir, async () => {
    const { charts, v: _v, ...rest } = await load(dir), next = Object.fromEntries([...Object.entries(chartsOf(charts)).filter(([id]) => !names.includes(id)), ...Object.entries(put)].slice(-CHARTS_KEPT))
    await store(dir, { ...rest, ...Object.keys(next).length ? { charts: next } : {} })
    return { charts: next }
  })
}
export async function readImages(dir: string): Promise<ImageWidths> { return imagesOf((await load(dir)).images) }
/** changed：这一次调过大小的那几张，路径 → 每一次出现各多宽；没点名的照盘上的（和表格同一个道理），空的是都回到默认。 */
export function saveImages(where: string | undefined, changed: unknown): Promise<{ images: ImageWidths }> {
  const dir = must(where), names = Object.keys((changed ?? {}) as object), put = imagesOf(changed)
  return inTurn(dir, async () => {
    const { images, v: _v, ...rest } = await load(dir), next = { ...Object.fromEntries(Object.entries(imagesOf(images)).filter(([src]) => !names.includes(src))), ...put }, kept = Object.fromEntries(Object.entries(next).slice(-IMAGES_KEPT))
    await store(dir, { ...rest, ...Object.keys(kept).length ? { images: kept } : {} })
    return { images: kept }
  })
}
/** 导出用：正文里从上到下每张图各多宽，没调过的空着。 */
export async function imageWidthsIn(dir: string, markdown: string): Promise<Array<number | undefined>> {
  const images = await readImages(dir), met = new Map<string, number>()
  return picturesOf(readMarkdown(markdown)).map((src) => { const nth = met.get(src) ?? 0; met.set(src, nth + 1); return images[src]?.[nth] ?? undefined })
}
