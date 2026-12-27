/**
 * 导出：把应用内文档转成 Word、PDF、Markdown、HTML、纯文本文件的字节。全由程序转，不叫模型；只读，原文档动不了。
 *  - 不认文档存在哪：标题、正文、图片、列宽都由调用的那边读好了给（ExportDoc），这里只算。
 *  - PDF 是先转成 Word、再交给 DSH 自带的转换服务（ctx.officeKit，桌面版和网页版都挂着，不弹窗口）。DSH 没有它的，canPdf 是假的，界面不列 PDF 那一行。
 *  - 有一张图没读到不算失败：别的照样导出，那个位置写一行字，同时记在 notes 里，界面要告诉他。整份做不成的抛 ExportError，话是说给他听的。
 */
import { createHash } from 'node:crypto'
import { type ChartHeights, chartToDraw, chartRows, isChart, readChartBlock, undrawn } from './chart.js'
import { COLUMNS_MAX, pictureOf, writeDocx } from './docx.js'
import { writeHtml } from './html.js'
import { SURE_FONT, TITLE_FONTS } from './title-fonts.js'
import { type Block, everyBlock, isWeb, picturesOf, readMarkdown, swapFences } from './markdown.js'
import { sourceLine, writeText } from './text.js'
import { zip } from './zip.js'

export type ExportAs = 'docx' | 'pdf' | 'md' | 'html' | 'txt'
export interface ExportDoc {
  title: string
  markdown: string
  /** 正文里写的那个相对路径 → 图片的字节。要哪些先问 picturesFor。 */
  pictures?: ReadonlyMap<string, Uint8Array>
  /** 第几张表各列多宽（像素），照从上到下的先后；没调过的空着。列数对不上的当没调过。 */
  tables?: ReadonlyArray<readonly number[] | undefined>
  /** 第几张图多宽（像素），照从上到下的先后；没调过的空着。 */
  widths?: ReadonlyArray<number | undefined>
  /** 图表的编号 → 他拖出来的高度（像素）。 */
  heights?: ChartHeights
  /** 画成 PNG 的图表、流程图：chartsFor 给的 key → 字节。只有 Word 和 PDF 用；没有的那张照原文放，并告诉他。 */
  charts?: ReadonlyMap<string, Uint8Array>
}
export interface ExportFile { name: string; type: string; bytes: Buffer; notes: string[] }
export class ExportError extends Error { constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'ExportError' } }

/** 正文最多多少字；图片最多几张、一张多大、合计多大。DSH 转 PDF 一次最多收 50 MB，合计照它留了余地。 */
export const TEXT_MAX = 300_000, PICTURES_MAX = 100, PICTURE_BYTES = 20 * 1024 * 1024, PICTURES_BYTES = 45 * 1024 * 1024
const MB = 1024 * 1024

/** 能当文件名的标题。 */
export function fileTitle(title: string): string {
  const name = [...title.replace(/[\\/:*?"<>|\p{Cc}\p{Surrogate}]+/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').replace(/^[. ]+|[. ]+$/g, '')
  return !name || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ? '文档' + (name && ' ' + name) : name
}
/** 正文没有以大标题开头的，补上标题：不然导出去就看不到它叫什么了。 */
const titled = (doc: ExportDoc, blocks: Block[]): boolean => !doc.title.trim() || (blocks[0]?.kind === 'h' && blocks[0].level === 1)
const withTitle = (doc: ExportDoc, blocks: Block[]): Block[] => titled(doc, blocks) ? blocks : [{ kind: 'h', level: 1, text: [{ t: doc.title.trim() }] }, ...blocks]
/** 路径里的中文、空格可能写成 %E5…：原样的找不到，再照解开的找。 */
function pictureIn(doc: ExportDoc, src: string): Uint8Array | undefined {
  const found = doc.pictures?.get(src)
  if (found) return found
  try { return doc.pictures?.get(decodeURIComponent(src)) } catch { return undefined }
}

/** 这份正文要用到哪些本地图片：照这个去读，读到的放进 pictures。网上的不在里面，也不去下载。 */
export const picturesFor = (markdown: string): string[] => [...new Set(picturesOf(readMarkdown(markdown)))].filter(src => !isWeb(src))
/** 这张图 Word 放不了（WebP、SVG、AVIF 这些）：先在界面那边转成 PNG 再给。 */
export const needsPng = (bytes: Uint8Array): boolean => !pictureOf(bytes)

/** Word、PDF 里要当图片放的几张：界面照 svg 画成 PNG（画多细由它定），用 key 送回来。最多几张和图片一样。 */
export function chartsFor(markdown: string, heights?: ChartHeights): Array<{ key: string; svg: string; width: number; height: number }> {
  const all = new Map<string, { key: string; svg: string; width: number; height: number }>()
  for (const b of everyBlock(readMarkdown(markdown.slice(0, TEXT_MAX)))) if (b.kind === 'code' && isChart(b.lang) && all.size < PICTURES_MAX) { const made = chartToDraw(b.lang, b.text, heights); if (made) all.set(made.key, { key: made.key, svg: made.svg, width: made.width, height: made.height }) }
  return [...all.values()]
}
const chartCount = (blocks: Block[], bad: (lang: string, code: string) => boolean): number => [...everyBlock(blocks)].filter(b => b.kind === 'code' && isChart(b.lang) && bad(b.lang, b.text)).length
const broken = (lang: string, code: string): boolean => { const { data, flow } = readChartBlock(lang, code); return !data && !flow }

function read(doc: ExportDoc): Block[] {
  if (doc.markdown.length > TEXT_MAX) throw new ExportError(`这一份太长了，没有导出：最多 ${TEXT_MAX / 10_000} 万字，它有 ${Math.ceil(doc.markdown.length / 10_000)} 万字。`)
  return readMarkdown(doc.markdown)
}
/** Word 和 Markdown：图片超了就整份不做。 */
function open(doc: ExportDoc): Block[] {
  const blocks = read(doc), used = [...new Set(picturesOf(blocks))].flatMap((src) => { const bytes = pictureIn(doc, src); return bytes ? [{ src, size: bytes.byteLength }] : [] })
  if (used.length > PICTURES_MAX) throw new ExportError(`图片太多了，没有导出：最多 ${PICTURES_MAX} 张，它有 ${used.length} 张。`)
  const big = used.find(p => p.size > PICTURE_BYTES)
  if (big) throw new ExportError(`有一张图片太大了，没有导出：${big.src.slice(-80)}，${Math.ceil(big.size / MB)} MB，一张最多 ${PICTURE_BYTES / MB} MB。`)
  const all = used.reduce((n, p) => n + p.size, 0)
  if (all > PICTURES_BYTES) throw new ExportError(`图片加起来太大了，没有导出：一共 ${Math.ceil(all / MB)} MB，最多 ${PICTURES_BYTES / MB} MB。`)
  return blocks
}

export function exportWord(doc: ExportDoc, titleFont?: string): ExportFile {
  const blocks = open(doc), wide = [...everyBlock(blocks)].find(b => b.kind === 'table' && b.rows[0].length > COLUMNS_MAX)
  if (wide) throw new ExportError(`有一张表的列太多，Word 放不下：一张表最多 ${COLUMNS_MAX} 列。`)
  // 图表也算在图片的几张、多大里头：放不下的那几张照原文放
  let count = new Set(picturesOf(blocks)).size, size = [...new Set(picturesOf(blocks))].reduce((n, src) => n + (pictureIn(doc, src)?.byteLength ?? 0), 0), plain = 0
  const chart = (lang: string, code: string): { bytes: Uint8Array; width: number; told: string } | undefined => {
    if (!isChart(lang)) return undefined
    const made = chartToDraw(lang, code, doc.heights), png = made && doc.charts?.get(made.key)
    if (!made || !png || pictureOf(png)?.kind !== 'png' || count >= PICTURES_MAX || png.byteLength > PICTURE_BYTES || size + png.byteLength > PICTURES_BYTES) { plain++; return undefined }
    count++; size += png.byteLength
    return { bytes: png, width: made.width, told: made.told }
  }
  const { bytes, notes } = writeDocx({ title: doc.title, blocks: withTitle(doc, blocks), picture: src => pictureIn(doc, src), tables: doc.tables, widths: doc.widths, chart, titleFont })
  if (plain) notes.push(undrawn(plain))
  return { name: fileTitle(doc.title) + '.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes, notes }
}

/** 一张数据图 → Markdown 里的几行：标题加粗，下面是表格，再下面写数从哪来。别的软件都认表格，不认这里的 chart。 */
function chartTable(lang: string, code: string): string[] | null {
  const { data } = isChart(lang) ? readChartBlock(lang, code) : {}
  if (!data) return null
  const plain = (t: string): string => t.replace(/[\\|*_`<[\]~]/g, '\\$&').replace(/\s*\n\s*/g, ' '), rows = chartRows(data), line = (cells: string[]): string => '| ' + cells.map(plain).join(' | ') + ' |'
  return [...data.title ? [`**${plain(data.title)}**`, ''] : [], line(rows[0]!), '|---|' + '---:|'.repeat(rows[0]!.length - 1), ...rows.slice(1).map(line), ...data.source ? ['', plain(sourceLine(data.source))] : []]
}

/** 数据图换成数据表格；流程图照原样，别的软件认 Mermaid。没有图片就是一个 .md；有图片的打成 zip：正文和图片照原来的相对位置放，解开就能看。 */
export function exportMarkdown(doc: ExportDoc): ExportFile {
  const blocks = open(doc), name = fileTitle(doc.title), body = swapFences(doc.markdown, chartTable), text = Buffer.from(titled(doc, blocks) ? body : `# ${doc.title.trim()}\n\n${body}`, 'utf8'), bad = chartCount(blocks, broken)
  const notes: string[] = bad ? [undrawn(bad)] : [], entries = new Map<string, Uint8Array>()
  for (const src of new Set(picturesOf(blocks))) {
    if (isWeb(src)) continue // 网上的地址留在正文里，联网就看得到
    const bytes = pictureIn(doc, src), path = place(src)
    if (bytes && path) entries.set(path, bytes); else notes.push(`找不到图片：${src.slice(-80)}`)
  }
  if (!entries.size) return { name: name + '.md', type: 'text/markdown;charset=utf-8', bytes: text, notes }
  return { name: name + '.zip', type: 'application/zip', bytes: zip([{ name: name + '.md', bytes: text }, ...[...entries].map(([path, bytes]) => ({ name: path, bytes, plain: true }))]), notes }
}
/** 图片在 zip 里放哪：就是正文里写的那个位置。跑到外面去的（..、盘符）不放。 */
function place(src: string): string | undefined {
  let path = src
  try { path = decodeURIComponent(src) } catch { /* 本来就不是编过的 */ }
  const parts = path.replace(/\\/g, '/').split('/').filter(p => p && p !== '.')
  return parts.length && !/^[\\/]/.test(path) && !parts.some(p => p === '..' || /[:*?"<>|\p{Cc}]/u.test(p)) ? parts.join('/') : undefined
}

/** 一个文件就能打开：样式、图片都写在里面。图片超了的不放，那里写一行字，别的照样导出。 */
export function exportHtml(doc: ExportDoc): ExportFile {
  const { text, notes } = writeHtml({ title: doc.title.trim() || '文档', blocks: withTitle(doc, read(doc)), picture: src => pictureIn(doc, src), most: { count: PICTURES_MAX, one: PICTURE_BYTES, all: PICTURES_BYTES }, tables: doc.tables, widths: doc.widths, heights: doc.heights })
  return { name: fileTitle(doc.title) + '.html', type: 'text/html;charset=utf-8', bytes: Buffer.from(text, 'utf8'), notes }
}
/** 记事本直接打得开：开头带 BOM，换行是 \r\n。 */
export function exportText(doc: ExportDoc): ExportFile {
  const blocks = read(doc), bad = chartCount(blocks, broken)
  return { name: fileTitle(doc.title) + '.txt', type: 'text/plain;charset=utf-8', bytes: Buffer.from('\ufeff' + writeText(withTitle(doc, blocks)).replace(/\n/g, '\r\n'), 'utf8'), notes: bad ? [undrawn(bad)] : [] }
}

/** DSH 的转换服务里用到的两样（@deepseek-ai/dsh-office-kit）。 */
export interface OfficeKit {
  convert(request: { extension: 'docx'; priority: 'foreground'; source: { key: string; version: string; bytes: number; read(): Promise<{ bytes: Uint8Array; version: string }> } }, signal?: AbortSignal): Promise<{ pdf: Uint8Array; missingFonts: string[] }>
  discoverRuntime?(): Promise<unknown>
}
/** 这台 DSH 转不转得了 PDF。只看装没装，不启动它。 */
export async function canPdf(kit: OfficeKit | undefined): Promise<boolean> {
  if (typeof kit?.convert !== 'function' || typeof kit.discoverRuntime !== 'function') return false
  try { return Boolean(await kit.discoverRuntime()) } catch { return false }
}
const WHY: Record<string, string> = {
  timeout: '转了一分钟还没转完，停下了', busy: 'DSH 正在转别的文件，过一会儿再试', unavailable: '这台电脑上的 DSH 没有带转 PDF 的部件', 'input-too-large': '文件太大', 'output-too-large': '转出来的文件太大',
}
/**
 * 转换器不看 Word 里的备选，没有那个字体就换成黑体；可它认“甲;乙;丙”这种写法，从头找到有的为止（真跑试出来的，Word 不认，所以只写在交给它的这一份里）。
 * 候选里缺几种本来就是常事，不拿去打扰他；一种都没有才说。
 */
const PDF_TITLE = TITLE_FONTS.join(';'), TITLES = new Set<string>(TITLE_FONTS)
const lostFonts = (missing: string[]): string[] => [...missing.filter(name => !TITLES.has(name)), ...TITLE_FONTS.every(name => missing.includes(name)) ? [SURE_FONT] : []]
export async function exportPdf(doc: ExportDoc, kit: OfficeKit | undefined, signal?: AbortSignal): Promise<ExportFile> {
  if (!kit) throw new ExportError('没有导出 PDF：' + WHY.unavailable + '。可以先导出 Word，再在 Word 里另存为 PDF。')
  const word = exportWord(doc, PDF_TITLE), version = createHash('sha256').update(word.bytes).digest('hex')
  try {
    const { pdf, missingFonts } = await kit.convert({ extension: 'docx', priority: 'foreground', source: { key: 'tercet-dsh-export', version, bytes: word.bytes.length, read: async () => ({ bytes: word.bytes, version }) } }, signal)
    if (Buffer.from(pdf.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('转出来的不是 PDF')
    const lost = lostFonts(missingFonts)
    return { name: fileTitle(doc.title) + '.pdf', type: 'application/pdf', bytes: Buffer.from(pdf), notes: [...word.notes, ...lost.length ? [`这台电脑没有这几种字体，用相近的代替了：${lost.join('、')}`] : []] }
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ExportError(`没有导出 PDF：${WHY[String((error as { code?: unknown }).code)] ?? '转换时出错了'}。可以先导出 Word，再在 Word 里另存为 PDF。`, { cause: error })
  }
}

export async function exportAs(as: string | null, doc: ExportDoc, kit: OfficeKit | undefined, signal?: AbortSignal): Promise<ExportFile> {
  const make: Record<ExportAs, () => ExportFile | Promise<ExportFile>> = { docx: () => exportWord(doc), pdf: () => exportPdf(doc, kit, signal), md: () => exportMarkdown(doc), html: () => exportHtml(doc), txt: () => exportText(doc) }
  if (!as || !Object.hasOwn(make, as)) throw new ExportError('不认识这种格式')
  return make[as as ExportAs]()
}
