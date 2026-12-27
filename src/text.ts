/**
 * 拆好的一块一块 → 纯文字，用记事本读着顺。标题单独一行、前后空一行；列表留着“- ”“1. ”和缩进；表格一行一行、格子之间是制表符，贴进 Excel 正好一格一格。
 * 换行这里都是 \n，存成文件时再换（export.ts）。
 */
import { type Chart, chartRows, isChart, readChartBlock } from './chart.js'
import { type Block, byLink, type Inline, pictureFile, safe } from './markdown.js'

const picture = (src: string, alt: string): string => `[图片：${alt || pictureFile(src)}]`
/** 链接写成“字（网址）”；字就是网址的只写一次。 */
const wordsOf = (text: Inline[]): string => byLink(text).map(({ link, runs }) => {
  const words = runs.map(r => r.image ? picture(r.image.src, r.image.alt) : r.br ? '\n' : r.t).join(''), url = link?.replace(/^mailto:/i, '')
  return !url || words.trim() === url || words.trim() === link ? words : `${words}（${url}）`
}).join('')
const indent = (text: string, by: string): string => text.replace(/\n(?=[^\n])/g, '\n' + by)

const row = (cells: string[]): string => cells.map(c => c.replace(/[\t\n]+/g, ' ').trim()).join('\t')
/** 一张数据图：叫什么、单位、几行几列的数、数从哪来。单位单独写了一行，表头就不再写。 */
export const chartWords = (c: Chart): string => [`[图表${c.title && '：' + c.title}]`, ...c.unit ? ['单位：' + c.unit] : [], ...chartRows({ ...c, unit: '' }).map(row), ...c.source ? [sourceLine(c.source)] : []].join('\n')
/** 图下面写的那一行：页面上“示例数据”前面不加字，这里一样。 */
export const sourceLine = (source: string): string => /^示例数据/.test(source) ? source : '数据来源：' + source

function partsOf(blocks: Block[]): string[] {
  return blocks.map((b): string => {
    switch (b.kind) {
      case 'h': return wordsOf(b.text).replace(/\n/g, ' ')
      case 'p': return wordsOf(b.text)
      case 'figure': return picture(b.src, b.alt)
      case 'code': { if (!isChart(b.lang)) return b.text; const { data, flow } = readChartBlock(b.lang, b.text); return data ? chartWords(data) : `[图表${flow ? '：流程图' : ''}]\n${b.text}` }
      case 'rule': return '----------------'
      case 'quote': return '> ' + partsOf(b.blocks).join('\n\n').replace(/\n/g, '\n> ')
      case 'table': return b.rows.map(cells => row(cells.map(wordsOf))).join('\n')
      case 'list': return b.items.map((item, i) => {
        const mark = b.ordered ? `${b.start + i}. ` : '- ', parts = partsOf(item)
        // 一条里头：两段之间空一行，跟着套在里面的列表不空
        return mark + indent(parts.map((p, k) => (k ? item[k].kind === 'list' ? '\n' : '\n\n' : '') + p).join(''), ' '.repeat(mark.length))
      }).join('\n')
    }
  })
}
export const writeText = (blocks: Block[]): string => safe(partsOf(blocks).join('\n\n')) + '\n'
