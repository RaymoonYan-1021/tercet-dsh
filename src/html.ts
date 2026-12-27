/**
 * 拆好的一块一块 → 一个能双击打开的网页文件：样式、图片、画好的图都写在里面，不依赖外面的东西。
 *  - 样子照应用里的文档页（client.js 的 PAPER_CSS、CHART_CSS），数值改了那边要跟着改这边。颜色写成固定的两套：浅色，和浏览器是深色时的。
 *  - 正文是模型写的，用户会在浏览器里打开，所以：字一律过 esc；标签、属性名全是这里写死的；链接只认网址和邮箱（linkOf）；图只放进 <img>（里面的脚本浏览器不跑）；
 *    另外文件头里写明什么脚本都不许跑、除了图片哪里都不许连，前面哪一处漏了也跑不起来。
 */
import { pictureOf } from './docx.js'
import { CHART_COLORS, type ChartHeights, drawChart, isChart, undrawn } from './chart.js'
import { type Block, byLink, type Inline, isWeb, linkOf, pictureFile, pictureName, plainOf, safe } from './markdown.js'
import { LATIN_FACE, PAGE_FONTS } from './title-fonts.js'

export interface HtmlInput {
  title: string
  blocks: Block[]
  picture(src: string): Uint8Array | undefined
  /** 图片最多放几张、一张多大、合计多大；超了的那张不放。 */
  most: { count: number; one: number; all: number }
  tables?: ReadonlyArray<readonly number[] | undefined>
  widths?: ReadonlyArray<number | undefined>
  heights?: ChartHeights
}

const esc = (text: string): string => safe(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** 浏览器认的图：Word 认的四种，再加 WebP、AVIF、SVG。 */
function typeOf(bytes: Uint8Array): string | undefined {
  const known = pictureOf(bytes), head = Buffer.from(bytes.subarray(0, 400)).toString('latin1')
  if (known) return 'image/' + known.kind
  if (/^RIFF[^]{4}WEBP/.test(head)) return 'image/webp'
  if (/^[^]{4}ftypavi[fs]/.test(head)) return 'image/avif'
  return /^(?:\xef\xbb\xbf)?\s*(?:<\?xml[^]*?\?>\s*)?(?:<!--[^]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head) ? 'image/svg+xml' : undefined
}

const TONES = Object.keys(CHART_COLORS)
const colors = (dark: 0 | 1): string => TONES.map(k => `--c-${k}:${CHART_COLORS[k]![dark]}`).join(';')
const TITLE = PAGE_FONTS.map(name => name === 'serif' ? name : `"${name}"`).join(',')
const CSS = `
${LATIN_FACE}
:root{color-scheme:light dark;--ink:#1f2328;--grey:#666;--back:#fff;--line:#eaeaea;--head:#f2f2f2;--code:#f6f6f6;--link:#2f6fd0;--bar:#d9d9d9;--bad:#c93a3a;--edge:#b3b4b6;--wire:#94979a;${colors(0)}}
@media(prefers-color-scheme:dark){:root{--ink:#e6e6e6;--grey:#a3a3a3;--back:#1b1b1c;--line:#333334;--head:#29292a;--code:#262627;--link:#7fb0f5;--bar:#4a4a4b;--bad:#f07f7f;--edge:#606061;--wire:#7d7d7e;${colors(1)}}}
*{box-sizing:border-box}
body{margin:0;background:var(--back);color:var(--ink);font:400 16px/24px "Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:720px;margin:0 auto;padding:60px 24px 120px;overflow-wrap:anywhere}
main>:first-child{margin-top:0}
p,ul,ol,blockquote{margin:8px 0}
h1,h2{margin:34px 0 12px;font:400 32px/42px ${TITLE}}
h2{font-size:22px;line-height:29px}
h3{margin:24px 0 11px;font:400 18px/24px ${TITLE}}
h4,h5,h6{margin:16px 0 8px;font:400 16px/24px ${TITLE}}
strong{font-weight:600}
:is(h1,h2,h3,h4,h5,h6) strong{font-weight:inherit}
a{color:var(--link);text-decoration:underline;text-underline-offset:3px}
ul,ol{padding-left:29px}
ul{list-style:disc}
li:not(:first-child){margin-top:4px}
li>:first-child{margin-top:0}
li>:last-child{margin-bottom:0}
li>:is(ul,ol){margin:4px 0 0}
li.todo{list-style:none}
blockquote{padding-left:13px;border-left:3px solid var(--bar)}
blockquote>:first-child{margin-top:0}
blockquote>:last-child{margin-bottom:0}
hr{height:1px;margin:24px 0;border:0;background:var(--line)}
code,pre{font-family:Consolas,"Cascadia Mono",Menlo,"Microsoft YaHei",monospace}
code{padding:1px 4px;border-radius:4px;background:var(--head);font-size:.875em}
pre{margin:16px 0;padding:12px 16px;overflow:auto hidden;border-radius:8px;background:var(--code);font-size:14px;line-height:22px;white-space:pre;overflow-wrap:normal;tab-size:4}
pre code{padding:0;border-radius:0;background:none;font-size:inherit}
.why{margin:16px 0 -8px;font-size:13px;line-height:20px;color:var(--bad)}
.table{width:min-content;min-width:100%;max-width:calc(50vw + 50% - 36px);margin:24px 0;overflow:auto hidden;border:1px solid var(--line);border-radius:4px}
.table>table{width:100%;border-collapse:separate;border-spacing:0}
.table.set{width:max-content;min-width:0}
.table.set>table{table-layout:fixed}
.table :is(th,td){min-width:100px;padding:6px 10px;border:0 solid var(--line);border-width:0 1px 1px 0;font-size:15px;font-weight:400;line-height:22px;text-align:left;vertical-align:top}
.table.set :is(th,td){min-width:0}
.table th{background:var(--head);color:var(--grey)}
.table :is(th,td):last-child{border-right:0}
.table tbody tr:last-child td{border-bottom:0}
.table .c{text-align:center}
.table .r{text-align:right}
img{max-width:100%;height:auto;vertical-align:bottom}
figure{margin:16px 0}
figcaption{margin-top:6px;font-size:13px;line-height:20px;color:var(--grey)}
.gone,.grey{color:var(--grey)}
.chart{margin:24px 0;font-size:13px;line-height:20px}
.chart svg{display:block;overflow:visible;font-family:inherit}
.chart text{fill:currentColor}
.flow{overflow:auto hidden}
.flow svg{max-width:100%;height:auto;margin:0 auto}
.node>:first-child{fill:var(--code);stroke:var(--edge)}
.link{fill:none;stroke:var(--wire);stroke-width:1.25}
.link.thick{stroke-width:2.25}
.tip{fill:var(--wire)}
.back{fill:var(--back)}
${TONES.map(k => `.chart .f-${k}{fill:var(--c-${k})}.s-${k}{stroke:var(--c-${k})}`).join('')}
`

export function writeHtml(input: HtmlInput): { text: string; notes: string[] } {
  const notes = new Set<string>(), used = new Set<string>()
  let tableAt = 0, pictureAt = 0, bytesIn = 0, plain = 0

  // ---------- 图 ----------
  const gone = (src: string, alt: string): string => `<span class="gone">${esc(`［找不到图片：${alt || pictureFile(src)}］`)}</span>`
  /** 一张图能放进去就给地址。网上的留原来的网址，联网才看得到。 */
  const sourceOf = (src: string): string | undefined => {
    if (isWeb(src)) { const web = /^https?:/i.test(src) ? linkOf(src) : undefined; if (!web) notes.add(`这张图片没有放进去：${pictureName(src)}`); return web }
    const bytes = input.picture(src), type = bytes && typeOf(bytes), { count, one, all } = input.most
    if (!bytes) { notes.add(`找不到图片：${pictureName(src)}`); return undefined }
    if (!type) { notes.add(`认不出这张图片的格式，没有放进去：${pictureName(src)}`); return undefined }
    if (bytes.byteLength > one || bytesIn + bytes.byteLength > all || (!used.has(src) && used.size >= count)) { notes.add(`图片太大或者太多，没有放进去：${pictureName(src)}`); return undefined }
    used.add(src); bytesIn += bytes.byteLength
    return `data:${type};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`
  }
  const image = (src: string, alt: string): { html: string; ok: boolean } => {
    const asked = input.widths?.[pictureAt++], from = sourceOf(src)
    return from ? { ok: true, html: `<img src="${esc(from)}" alt="${esc(alt)}"${asked && asked > 0 ? ` width="${Math.round(asked)}"` : ''} referrerpolicy="no-referrer">` } : { ok: false, html: gone(src, alt) }
  }

  // ---------- 字 ----------
  const words = (text: Inline[]): string => byLink(text).map(({ link, runs }) => {
    const inner = runs.map((r) => {
      if (r.br) return '<br>'
      let out = r.image ? image(r.image.src, r.image.alt).html : r.code ? `<code>${esc(r.t)}</code>` : esc(r.t)
      if (r.s) out = `<del>${out}</del>`
      if (r.i) out = `<em>${out}</em>`
      return r.b ? `<strong>${out}</strong>` : out
    }).join(''), href = link && linkOf(link)
    return href ? `<a href="${esc(href)}" rel="noreferrer">${inner}</a>` : inner
  }).join('')

  // ---------- 块 ----------
  function table(b: Extract<Block, { kind: 'table' }>): string {
    const asked = input.tables?.[tableAt++], set = asked?.length === b.rows[0].length && asked.every(w => w > 0) ? asked.map(Math.round) : null
    const row = (cells: Inline[][], tag: string): string => `<tr>${cells.map((c, k) => `<${tag}${b.align[k] === 'left' ? '' : ` class="${b.align[k][0]}"`}>${words(c)}</${tag}>`).join('')}</tr>`
    const cols = set ? `<colgroup>${set.map(w => `<col style="width:${w}px">`).join('')}</colgroup>` : ''
    return `<div class="table${set ? ' set' : ''}"><table${set ? ` style="width:${set.reduce((a, w) => a + w, 0)}px"` : ''}>${cols}<thead>${row(b.rows[0], 'th')}</thead><tbody>${b.rows.slice(1).map(r => row(r, 'td')).join('')}</tbody></table></div>`
  }
  function code(b: Extract<Block, { kind: 'code' }>): string {
    const raw = `<pre><code>${esc(b.text)}</code></pre>`
    if (!isChart(b.lang)) return raw
    const made = drawChart(b.lang, b.text, esc, input.heights)
    if ('html' in made) return made.html
    plain++
    return (made.say ? `<p class="why">${esc('这张图画不出来：' + (made.line ? `第 ${made.line} 行，` : '') + made.say)}</p>` : '') + raw
  }
  const put = (blocks: Block[]): string => blocks.map((b): string => {
    switch (b.kind) {
      case 'h': return `<h${b.level}>${words(b.text)}</h${b.level}>`
      case 'p': return `<p>${words(b.text)}</p>`
      case 'figure': { const { html, ok } = image(b.src, b.alt); return `<figure>${html}${ok && b.alt ? `<figcaption>${esc(b.alt)}</figcaption>` : ''}</figure>` }
      case 'list': { const tag = b.ordered ? 'ol' : 'ul'; return `<${tag}${b.ordered && b.start !== 1 ? ` start="${b.start}"` : ''}>${b.items.map(item => `<li${!b.ordered && item[0]?.kind === 'p' && /^[☐☑] /.test(plainOf(item[0].text)) ? ' class="todo"' : ''}>${put(item)}</li>`).join('')}</${tag}>` }
      case 'table': return table(b)
      case 'code': return code(b)
      case 'quote': return `<blockquote>${put(b.blocks)}</blockquote>`
      case 'rule': return '<hr>'
    }
  }).join('\n')

  const body = put(input.blocks)
  if (plain) notes.add(undrawn(plain))
  const text = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: http: https:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`
  return { text, notes: [...notes] }
}
