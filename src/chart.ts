/**
 * 文档里的流程图、柱状图、折线图、饼图在后台要用的：数据合不合格（插图表、改图表的工具，docs.ts）、正文里有哪几张、画成一段 SVG（导出）。
 * 怎么读、怎么排和页面上是同一份：从插件自己的 client.js 里取 CHART_TEXT 那一截来跑（考题也是这么取的）。
 *  - 为什么不挪成一个两边都引的文件：DSH 把 client.js 当一整个脚本装进页面，它引不了旁边的文件；抄一份到这里，两边迟早画得不一样。
 *  - 那一截里只有算的，不碰页面。取不到、跑不起来（client.js 改过了）就都当画不了，由 html.ts 照原文放，并记一次日志。
 * 数据图（柱状、折线、饼图）连标签都是那边的 chartSvg 出的，这里只给颜色：导出网页给类名（paper，样式在 html.ts），要一张不靠外面样式的图给写死的颜色（chartImage）。流程图怎么画成标签在这里另写一份，对应 client.js 的 FlowChart，也是这两种上色法。
 * 导出 Word、PDF：这里给出每张图的 SVG（chartToDraw），界面照着转成 PNG 再送回来，用 key 对上是哪一张。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { log } from './log.js'

type Point = [number, number]
interface Label { at: Point; w: number; h: number; lines: string[] }
interface Link { points: Point[]; dash: boolean; thick: boolean; head: boolean; tail: boolean; label: Label | null }
/** 一张数据图。labels 和每组 values 一样多，没有的数是 null。 */
export interface Chart { id: string; type: 'bar' | 'line' | 'pie'; title: string; unit: string; source: string; labels: string[]; series: Array<{ name: string; values: Array<number | null> }> }
/** 还没核对过的（模型送来的）。 */
export type ChartInput = { [K in keyof Chart]?: unknown }
export interface Picture { w: number; h: number }
interface Text {
  CHART_KINDS: Record<Chart['type'], string>
  chartOf(fence: { lang: string; code: string }): { flow?: { nodes: Array<{ text: string }> }; data?: Chart; error?: { line: number; say: string } }
  checkChart(input: ChartInput): Chart
  writeChart(chart: Chart): string
  chartsIn(text: string): Array<{ from: number; to: number; chart?: Chart; error?: { line: number; say: string } }>
  newChartId(text: string): string
  lineMark(line: string): string
  chartPicture(chart: Chart, how: { width?: number; high?: number; measure?: (text: string, size: number) => number }): Picture
  chartSvg(picture: Picture, paint: (tone: string, part: 'fill' | 'stroke') => string, head?: string): string
  chartTold(chart: Chart): string
  fullNumber(value: number): string
  layoutFlow(flow: object, measure: (text: string) => number): { w: number; h: number; nodes: Array<Label & { shape: string }>; links: Link[] }
  flowPath(points: Point[], cut: Point): string
  flowHead(tip: Point, from: Point): string
  roughWidth(text: string): number
}

let text: Text | null | undefined
export function chartText(): Text | null {
  if (text !== undefined) return text
  try {
    const all = readFileSync(new URL('../client.js', import.meta.url), 'utf8'), from = all.indexOf('// CHART_TEXT begin'), to = all.indexOf('// CHART_TEXT end', from)
    if (from < 0 || to < 0) throw new Error('client.js 里没有 CHART_TEXT 那一截')
    text = new Function(all.slice(from, to) + '\nreturn { CHART_KINDS, chartOf, checkChart, writeChart, chartsIn, newChartId, lineMark, chartPicture, chartSvg, chartTold, fullNumber, layoutFlow, flowPath, flowHead, roughWidth }')() as Text
  } catch (error) { text = null; log.warn('图表', '取不到画图的那一截：图表插不进去，导出时放原文', error) }
  return text
}

export const isChart = (lang: string): boolean => /^(?:mermaid|chart)$/i.test(lang)
/** 编号 → 他拖出来的高度（doc-layout.ts 的 readCharts），没拖过的没有。 */
export type ChartHeights = Readonly<Record<string, number>>
const highOf = (c: Chart, heights?: ChartHeights): number | undefined => heights && Object.hasOwn(heights, c.id) ? heights[c.id] : undefined
/** 导出时画不出来的有几处：各种格式说的是同一句。 */
export const undrawn = (n: number): string => `有 ${n} 处图表画不出来，放的是它的描述`
/** 这一块是数据图、流程图，还是画不了（描述写错了）。 */
export function readChartBlock(lang: string, code: string): { data?: Chart; flow?: object } { return chartText()?.chartOf({ lang, code }) ?? {} }

/** 画好的一块；画不了的给原因（描述写错了才有 line）。esc 把字转义。*/
export function drawChart(lang: string, code: string, esc: (text: string) => string, heights?: ChartHeights): { html: string } | { line: number; say: string } {
  const t = chartText()
  if (!t) return { line: 0, say: '' }
  try {
    const { flow, data, error } = t.chartOf({ lang, code })
    if (error) return error
    return { html: flow ? `<div class="chart flow">${drawFlow(t, flow, esc, BY_CLASS).svg}</div>` : `<div class="chart">${t.chartSvg(t.chartPicture(data!, { high: highOf(data!, heights), measure: wider(t) }), (tone, part) => `class="${part === 'fill' ? 'f' : 's'}-${tone}"`, `width="100%" role="img" aria-label="${esc(t.chartTold(data!))}"`)}</div>` }
  } catch (error) { log.warn('导出', '有一块图没画出来，放的是原文', error); return { line: 0, say: '' } }
}

/** 数据图的颜色，浅色、深色各一套，和页面上的 CHART_LOOK 是同一组数（有考题守着）。 */
export const CHART_COLORS: Record<string, [string, string]> = {
  ink: ['#1f2328', '#e6e6e6'], grey: ['#666666', '#a3a3a3'], edge: ['#c8c8c8', '#4a4a4b'], back: ['#ffffff', '#1b1b1c'],
  a: ['#2a78d6', '#4c93e6'], b: ['#c3c2b7', '#6f6e66'], c: ['#12a594', '#1fae9f'], d: ['#e08a3c', '#d98440'], e: ['#8e6bd0', '#957adf'], f: ['#5b8f2a', '#6ba03d'],
}
/**
 * 一张数据图 → 一份单独就能用的 SVG（浅色、白底，颜色和字体都写在里面）和它多大：导出 Word、PDF 转成图片用。标题、单位、来源都在图里，连下面留的 8 像素也在。
 * 不是数据图、数据不合格的返回 null。
 */
export function chartImage(code: string, how: { width?: number; high?: number } = {}): { svg: string; width: number; height: number; chart: Chart } | null {
  const t = chartText(), chart = t?.chartOf({ lang: 'chart', code }).data
  if (!t || !chart) return null
  const p = t.chartPicture(chart, { ...how, measure: wider(t) })
  return { svg: t.chartSvg(p, (tone, part) => `${part}="${CHART_COLORS[tone]![0]}"`, `width="${p.w}" height="${p.h}" font-family="'Noto Sans SC','Microsoft YaHei','Segoe UI',sans-serif" style="background:#fff"`), width: p.w, height: p.h, chart }
}
/** 一张图（数据图、流程图都行）→ 转成图片要的东西；画不了的返回 null。key 认的是这块写了什么、多高：两边各读一遍正文，中间改过的就对不上，不会放错图。 */
export function chartToDraw(lang: string, code: string, heights?: ChartHeights): { key: string; svg: string; width: number; height: number; told: string } | null {
  const t = chartText(), { data, flow } = readChartBlock(lang, code), high = data && highOf(data, heights), key = createHash('sha256').update([lang.toLowerCase(), high ?? '', code].join('\n')).digest('hex').slice(0, 24)
  try {
    if (data) { const made = chartImage(code, { high }) ?? chartImage(t!.writeChart(data).split('\n').slice(1, -1).join('\n'), { high }); return made && { key, svg: made.svg, width: made.width, height: made.height, told: t!.chartTold(data) } } // 旧写法（Mermaid 的 pie）换成现在的写法再画
    if (flow) { const made = drawFlow(t!, flow as Flow, xml, BY_COLOR); return { key, svg: made.svg, width: made.w, height: made.h, told: made.told } }
  } catch (error) { log.warn('导出', '有一块图没画出来，放的是原文', error) }
  return null
}
/** 一张数据图 → 几行几列的字，第一行是表头：导出 Markdown、纯文本换成表格用。 */
export function chartRows(chart: Chart): string[][] {
  const say = (v: number | null): string => v === null ? '' : chartText()!.fullNumber(v), unit = chart.unit && `（${chart.unit}）`
  return [['名称', ...chart.series.map(s => (s.name || '数值') + unit)], ...chart.labels.map((label, i) => [label, ...chart.series.map(s => say(s.values[i] ?? null))])]
}

/** 后台量不了字，只能估；打开它的那台电脑用什么字体也不知道，所以估宽一点，字不会冒出框。 */
const wider = (t: Text) => (words: string, size = 14): number => t.roughWidth(words) * 1.06 * size / 14

interface Flow { nodes: Array<{ text: string }> }
type Part = 'link' | 'thick' | 'tip' | 'label' | 'back' | 'node' | 'words'
/** 流程图的两种上色法：网页里给类名（样式在 html.ts）；单独一张图把颜色写在里面，和那边浅色的是同一组。 */
const BY_CLASS: Record<Part | 'svg', string> = { link: ' class="link"', thick: ' class="link thick"', tip: ' class="tip"', label: ' class="grey"', back: ' class="back"', node: '', words: '', svg: '' }
const BY_COLOR: Record<Part | 'svg', string> = {
  link: ' fill="none" stroke="#94979a" stroke-width="1.25"', thick: ' fill="none" stroke="#94979a" stroke-width="2.25"', tip: ' fill="#94979a"', label: ' fill="#666666"', back: ' fill="#ffffff"', node: ' fill="#f6f6f6" stroke="#b3b4b6"', words: ' fill="#1f2328"',
  svg: ` xmlns="http://www.w3.org/2000/svg" font-family="'Noto Sans SC','Microsoft YaHei','Segoe UI',sans-serif"`,
}
const xml = (text: string): string => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Surrogate}/gu, '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
function drawFlow(t: Text, flow: Flow, esc: (text: string) => string, look: Record<Part | 'svg', string>): { svg: string; w: number; h: number; told: string } {
  // 只给一个参数：那边是 lines.map(measure)，直接给 wider 的话第几行会被当成几号字，量出来全是 0，字就冒出框了
  const at = t.layoutFlow(flow, words => wider(t)(words))
  const told = '流程图：' + flow.nodes.map(n => n.text.replace(/\n/g, ' ')).join('、'), words = ({ lines, at: [x, y] }: Label, size: number, step: number, color = ''): string => lines.map((l, i) => `<text x="${x}" y="${(y - lines.length * step / 2 + step * i + step / 2 + size * 0.36).toFixed(1)}" text-anchor="middle" font-size="${size}"${color}>${esc(l)}</text>`).join('')
  const shape = ({ shape: s, at: [x, y], w, h }: Label & { shape: string }): string => s === 'diamond' ? `<path d="M${x} ${y - h / 2}L${x + w / 2} ${y}L${x} ${y + h / 2}L${x - w / 2} ${y}Z" stroke-linejoin="round"${look.node}/>` : s === 'circle' ? `<circle cx="${x}" cy="${y}" r="${w / 2}"${look.node}/>` : `<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}" rx="${s === 'pill' ? h / 2 : s === 'round' ? 10 : 4}"${look.node}/>`
  const lines = at.links.map(({ points: p, ...e }) => `<path${e.thick ? look.thick : look.link} d="${t.flowPath(p, [e.tail ? 6 : 0, e.head ? 6 : 0])}"${e.dash ? ' stroke-dasharray="4 4"' : ''}/>` + (e.head ? `<path${look.tip} d="${t.flowHead(p[p.length - 1], p[p.length - 2])}"/>` : '') + (e.tail ? `<path${look.tip} d="${t.flowHead(p[0], p[1])}"/>` : '')).join('')
  const labels = at.links.map(({ label: l }) => l ? `<g${look.label}><rect${look.back} x="${l.at[0] - l.w / 2}" y="${l.at[1] - l.h / 2}" width="${l.w}" height="${l.h}"/>${words(l, 13, 18)}</g>` : '').join('')
  const size = look === BY_COLOR ? `width="${at.w}" height="${at.h}"` : `width="${at.w}" style="min-width:${Math.round(at.w * 0.62)}px" role="img" aria-label="${esc(told)}"`
  return { svg: `<svg${look.svg} viewBox="0 0 ${at.w} ${at.h}" ${size}>${lines}${labels}${at.nodes.map(n => `<g class="node">${shape(n)}${words(n, 14, 20, look.words)}</g>`).join('')}</svg>`, w: at.w, h: at.h, told }
}
