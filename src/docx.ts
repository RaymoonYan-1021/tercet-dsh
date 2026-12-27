/**
 * 拆好的一块一块（markdown.ts）→ 一份 Word 文件的字节。不装依赖、不启动 Word：docx 是一个 zip，里面几份 XML，自己写。
 *  - 字号、行高、间距、颜色照文档页那张表（1 像素 = 15 缇 = 0.75 磅）；A4 左右各留 913 缇，中间正好是页面上正文栏的 672 像素，表格列宽、图片宽度就能一比一搬过来。
 *  - 行高写死（exact）：中文字体照 Word 自己算的行高要多出三成，和页面对不上。写死的装不下图，里面有图的那一段改成自己长高（tall），不然图只露出一行。
 *  - 两段之间隔多少，全写在后面那一段的“段前”里，“段后”一律是 0：Word 把上一段的段后和下一段的段前加起来还是取大的，跟设置有关，不靠它。表格自己没有间距，借前后的段。
 *  - Word 碰到不合规矩的一个字就整份打不开：控制字符、半个表情去掉（safe），链接不是正经网址的只留字（linkOf）。
 */
import { type Block, type Inline, linkOf, pictureFile, pictureName, plainOf, safe } from './markdown.js'
import { zip, type ZipEntry } from './zip.js'
import { SURE_FONT, TITLE_FONTS } from './title-fonts.js'

/** 中文、英文用同一个：中文的引号、破折号在 Word 里算英文字符，两个字体不一样时会窄成一团。标题照页面的那一串候选，可是 Word 里一处只能写一个：写第一个，没有它的电脑照 ALSO 里的备选用宋体。备选也只能写一个名字：规范说可以用逗号隔开写几个，Word 不拆，整串当成一个字体名（MS-OI29500，17.8.3.1）。 */
const BODY = 'Microsoft YaHei', TITLE = TITLE_FONTS[0], CODE = 'Consolas'
const ALSO = { [BODY]: '微软雅黑', [TITLE]: SURE_FONT }
const INK = '1A1A1A', GREY = '6B6B6B', LINK = '1F5FA8', LINE = 'EAEAEA', FILL = 'F2F2F2', CODE_FILL = 'F5F5F5'
/** 正文栏多宽、一页放得下多高的图（像素）。 */
export const COLUMN = 672
const PAGE_TALL = 900
/** 每列最窄；Word 一张表最多几列。 */
const NARROW = 60
export const COLUMNS_MAX = 63

export type PictureKind = 'png' | 'jpeg' | 'gif' | 'bmp'
export interface Picture { kind: PictureKind; width: number; height: number }
/** 认图片：Word 放得进去的四种，和它多大。认不出（WebP、SVG、坏的）给 undefined。 */
export function pictureOf(bytes: Uint8Array): Picture | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), ok = (kind: PictureKind, width: number, height: number): Picture | undefined => width > 0 && height > 0 ? { kind, width, height } : undefined
  if (b.length < 26) return undefined
  if (b.readUInt32BE(0) === 0x89504e47) return ok('png', b.readUInt32BE(16), b.readUInt32BE(20))
  if (b.toString('latin1', 0, 4) === 'GIF8') return ok('gif', b.readUInt16LE(6), b.readUInt16LE(8))
  if (b.toString('latin1', 0, 2) === 'BM') return ok('bmp', b.readInt32LE(18), Math.abs(b.readInt32LE(22)))
  if (b.readUInt16BE(0) !== 0xffd8) return undefined
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined
    const mark = b[i + 1]
    if (mark === 0xff) { i++; continue }
    if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return ok('jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5))
    i += 2 + b.readUInt16BE(i + 2)
  }
  return undefined
}

export interface DocxInput {
  title: string
  blocks: Block[]
  picture(src: string): Uint8Array | undefined
  /** 第几张表各列多宽（像素）、第几张图多宽，都照从上到下的先后。 */
  tables?: ReadonlyArray<readonly number[] | undefined>
  widths?: ReadonlyArray<number | undefined>
  /** 标题写什么字体；不给就是 TITLE。只有转 PDF 用得着（export.ts）。 */
  titleFont?: string
  /** 这块代码要是画成了图：图、放多宽、念给看不见图的人听的一句。不是图、画不了的没有。 */
  chart?(lang: string, code: string): { bytes: Uint8Array; width: number; told: string } | undefined
}

const esc = (text: string): string => safe(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
const tw = (px: number): number => Math.round(px * 15)
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', A = 'http://schemas.openxmlformats.org/drawingml/2006'
const font = (name: string, east = name): string => `<w:rFonts w:ascii="${name}" w:hAnsi="${name}" w:eastAsia="${east}" w:cs="${name}"/>`
/** 一个字占多宽：中文算 2，别的算 1。 */
const span = (text: string): number => [...text].reduce((n, c) => n + (c > '\u2e7f' ? 2 : 1), 0)

/** 没调过列宽的：照每列里最长的字数分，太长的不多占，每列不少于 60 像素（列太多时平分）。 */
function shares(rows: Inline[][][], room: number): number[] {
  const want = rows[0].map((_, k) => 20 + Math.min(260, Math.max(NARROW - 20, ...rows.map(r => Math.max(...plainOf(r[k]).split('\n').map(span)) * 7.6))))
  const all = want.reduce((a, b) => a + b, 0), floor = Math.min(NARROW, room / want.length)
  const extra = want.map(w => Math.max(0, w * room / all - floor)), over = extra.reduce((a, b) => a + b, 0)
  return want.map((_, k) => floor + (over ? extra[k] / over : 1 / want.length) * (room - floor * want.length))
}

/** 在哪儿写：左边让开多少、还剩多宽（像素），是不是引用里、哪个列表的第几层。 */
interface Seat { left: number; room: number; quote: number; list?: { num: number; level: number } }

export function writeDocx(input: DocxInput, now = new Date()): { bytes: Buffer; notes: string[] } {
  const notes: string[] = [], links: string[] = [], media = new Map<string, { file: string; id: string; picture: Picture; bytes: Uint8Array } | undefined>(), lists: Array<{ ordered: boolean; level: number; start: number }> = []
  let tableAt = 0, pictureAt = 0, shape = 0, charts = 0
  /** 离上一块多远：上一块自己要的和这一块要的取大的。null 是还什么都没有。 */
  let below: number | null = null
  const gap = (above: number): number => below === null ? 0 : Math.max(below, above)

  // ---------- 字 ----------
  const text = (t: string): string => t.split('\t').map(x => x ? `<w:t xml:space="preserve">${esc(x)}</w:t>` : '').join('<w:tab/>')
  const runOf = (r: Inline): string => {
    const props = [r.code ? '<w:rStyle w:val="CodeWord"/>' : r.link && linkOf(r.link) ? '<w:rStyle w:val="Hyperlink"/>' : '', r.b ? '<w:b/><w:bCs/>' : '', r.i ? '<w:i/><w:iCs/>' : '', r.s ? '<w:strike/>' : ''].join('')
    return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${text(r.t)}</w:r>`
  }
  /** max：里面的图最宽多少像素。 */
  const runs = (list: Inline[], max: number): string => list.map((r) => {
    if (r.br) return '<w:r><w:br/></w:r>'
    if (r.image) return drawing(r.image.src, r.image.alt, max)
    const href = r.link && linkOf(r.link), one = runOf(r)
    if (!href) return one
    if (!links.includes(href)) links.push(href)
    return `<w:hyperlink r:id="rIdL${links.indexOf(href) + 1}" w:history="1">${one}</w:hyperlink>`
  }).join('')

  // ---------- 图 ----------
  const load = (src: string, given?: Uint8Array) => {
    if (media.has(src)) return media.get(src)
    const bytes = given ?? input.picture(src), picture = bytes && pictureOf(bytes), name = pictureName(src), n = [...media.values()].filter(Boolean).length + 1
    if (!bytes) notes.push(/^https?:/i.test(src) ? `网上的图片没有放进去：${name}` : `找不到图片：${name}`)
    else if (!picture) notes.push(`这张图片的格式 Word 放不了：${name}`)
    const made = bytes && picture && { file: `image${n}.${picture.kind}`, id: `rIdP${n}`, picture, bytes }
    media.set(src, made || undefined)
    return made || undefined
  }
  function drawing(src: string, alt: string, max: number): string {
    const found = load(src), asked = input.widths?.[pictureAt++]
    if (!found) return `<w:r><w:rPr><w:color w:val="${GREY}"/></w:rPr>${text(`［找不到图片：${alt || pictureFile(src)}］`)}</w:r>`
    return shown(found, alt, asked, max)
  }
  function shown(found: { id: string; picture: Picture }, alt: string, asked: number | undefined, max: number): string {
    const { width, height } = found.picture, wide = Math.min(asked && asked > 0 ? asked : width, max, PAGE_TALL * width / height), cx = Math.max(1, Math.round(wide * 9525)), cy = Math.max(1, Math.round(wide * height / width * 9525)), id = ++shape, name = `图片 ${id}`
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${name}" descr="${esc(alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>`
      + `<a:graphic><a:graphicData uri="${A}/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${found.id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  }

  // ---------- 段 ----------
  const tall = (body: string): string => body.includes('<w:drawing>') ? ' w:line="360" w:lineRule="atLeast"' : ''
  const bar = (seat: Seat): string => seat.quote ? `<w:pBdr><w:left w:val="single" w:sz="18" w:space="9" w:color="D9D9D9"/></w:pBdr>` : ''
  /** props 里的先后是 Word 定死的，不能换：样式、跟着下一段、编号、边框、底色、间距、缩进、对齐。 */
  const para = (style: string, body: string, seat: Seat, o: { above: number; numbered?: boolean; keep?: boolean; line?: string; box?: string; inset?: number; center?: boolean } = { above: 8 }): string => {
    const left = tw(seat.left + (o.inset ?? 0)), hang = o.numbered && seat.list
    return `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${o.keep ? '<w:keepNext/>' : ''}${hang ? `<w:numPr><w:ilvl w:val="${seat.list!.level}"/><w:numId w:val="${seat.list!.num}"/></w:numPr>` : ''}${o.box ?? bar(seat)}`
      + `<w:spacing w:before="${tw(gap(o.above))}"${o.line ?? tall(body)}/>${left || hang ? `<w:ind w:left="${left}"${o.inset ? ` w:right="${tw(o.inset)}"` : ''}${hang ? ` w:hanging="${tw(24)}"` : ''}/>` : ''}${o.center ? '<w:jc w:val="center"/>' : ''}</w:pPr>${body}</w:p>`
  }
  /** 占一行、只为隔开的空段。 */
  const spacer = (px: number): string => `<w:p><w:pPr><w:spacing w:before="0" w:line="${Math.max(20, tw(px))}" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>`

  function table(b: Extract<Block, { kind: 'table' }>, seat: Seat): string {
    const asked = input.tables?.[tableAt++], count = b.rows[0].length
    let widths = asked?.length === count && asked.every(w => w > 0) ? [...asked] : shares(b.rows, seat.room)
    const all = widths.reduce((a, x) => a + x, 0)
    if (all > seat.room) widths = widths.map(w => w * seat.room / all) // 比纸宽的，各列按比例缩进去
    const cols = widths.map(tw), edge = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(k => `<w:${k} w:val="single" w:sz="6" w:space="0" w:color="${LINE}"/>`).join('')
    const above = below === null ? '' : spacer(gap(24))
    below = null
    const rows = b.rows.map((cells, i) => `<w:tr><w:trPr><w:cantSplit/>${i ? '' : '<w:tblHeader/>'}</w:trPr>` + cells.map((cell, k) => {
      const words = runs(cell, widths[k] - 20), line = tall(words)
      return `<w:tc><w:tcPr><w:tcW w:w="${cols[k]}" w:type="dxa"/>${i ? '' : `<w:shd w:val="clear" w:color="auto" w:fill="${FILL}"/>`}</w:tcPr><w:p><w:pPr><w:pStyle w:val="${i ? 'TableText' : 'TableHead'}"/>${line && `<w:spacing${line}/>`}${b.align[k] === 'left' ? '' : `<w:jc w:val="${b.align[k]}"/>`}</w:pPr>${words}</w:p></w:tc>`
    }).join('') + '</w:tr>').join('')
    return `${above}<w:tbl><w:tblPr><w:tblW w:w="${cols.reduce((a, x) => a + x, 0)}" w:type="dxa"/>${seat.left ? `<w:tblInd w:w="${tw(seat.left)}" w:type="dxa"/>` : ''}<w:tblBorders>${edge}</w:tblBorders><w:tblLayout w:type="fixed"/>`
      + `<w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="150" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="150" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${cols.map(w => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows}</w:tbl>${spacer(1)}`
  }

  const HEAD: Record<number, [number, number]> = { 1: [40, 12], 2: [34, 12], 3: [24, 11], 4: [16, 8] }
  function put(blocks: Block[], seat: Seat, numbered = false): string {
    return blocks.map((b, k) => {
      const first = numbered && k === 0, o = { above: first ? 4 : 8, numbered: first }
      let out: string, after = 8, drawn: ReturnType<NonNullable<DocxInput['chart']>>, found: ReturnType<typeof load>
      if (b.kind === 'h') {
        const level = Math.min(4, b.level), [above, under] = HEAD[level]
        out = para('Heading' + level, runs(b.text, seat.room), seat, { ...o, above: first ? 4 : above }); after = under
      } else if (b.kind === 'p') out = para('', runs(b.text, seat.room), seat, o)
      else if (b.kind === 'figure') {
        const got = Boolean(load(b.src))
        out = para('', drawing(b.src, b.alt, seat.room), seat, { ...o, above: first ? 4 : 16, keep: got && Boolean(b.alt) }); after = 16
        if (got && b.alt) { below = 6; out += para('Caption', runs([{ t: b.alt }], seat.room), seat, { above: 0 }) }
      } else if (b.kind === 'code' && (drawn = input.chart?.(b.lang, b.text)) && (found = load(`chart ${++charts}`, drawn.bytes))) {
        out = para('', shown(found, drawn.told, drawn.width, seat.room), seat, { ...o, above: first ? 4 : 24, center: drawn.width < seat.room }); after = 24 // 比正文窄的流程图居中，和页面上一样
      } else if (b.kind === 'code') {
        const lines = b.text.replace(/\t/g, '    ').split('\n'), side = ['top', 'left', 'bottom', 'right'].map(k => `<w:${k} w:val="single" w:sz="4" w:space="8" w:color="${CODE_FILL}"/>`).join('')
        out = para('Code', lines.map((l, i) => `<w:r>${i ? '<w:br/>' : ''}${text(l)}</w:r>`).join(''), seat, { ...o, above: first ? 14 : 24, box: `<w:pBdr>${side}</w:pBdr>`, inset: 11 }); after = 24
      } else if (b.kind === 'rule') { out = para('', '', seat, { ...o, above: 8, box: `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="${LINE}"/></w:pBdr>`, line: ' w:line="120" w:lineRule="exact"' }); after = 20 }
      else {
        // 这一条一开头就是表格、引用、列表：先给编号一个空行，不然编号没地方放
        const lead = first && b.kind !== 'quote' ? para('', '', seat, o) : ''
        if (lead) below = 4
        if (b.kind === 'table') { out = lead + table(b, seat); after = 23 }
        else if (b.kind === 'quote') { below = below === null ? null : Math.max(below, 12); out = put(b.blocks, { ...seat, left: seat.left + 16, room: seat.room - 16, quote: seat.quote + 1 }, first); after = 12 }
        else {
          const level = Math.min(8, seat.list ? seat.list.level + 1 : 0), num = lists.push({ ordered: b.ordered, level, start: b.start }), inner: Seat = { ...seat, left: seat.left + 24, room: seat.room - 24, list: { num, level } }
          out = lead + b.items.map((item, i) => { const words = put(item.length ? item : [{ kind: 'p', text: [] }], inner, true); if (i < b.items.length - 1) below = 4; return words }).join('')
        }
      }
      below = after
      return out
    }).join('')
  }
  const body = put(input.blocks, { left: 0, room: COLUMN, quote: 0 }) || '<w:p/>'

  // ---------- 其余几份 ----------
  const size = (px: number): string => `<w:sz w:val="${Math.round(px * 1.5)}"/><w:szCs w:val="${Math.round(px * 1.5)}"/>`
  const style = (id: string, name: string, p: string, r: string, more = ''): string => `<w:style w:type="paragraph"${id === 'Normal' ? ' w:default="1"' : /^(?:Heading|Caption)/.test(id) ? '' : ' w:customStyle="1"'} w:styleId="${id}"><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}${more}<w:qFormat/>${p ? `<w:pPr>${p}</w:pPr>` : ''}${r ? `<w:rPr>${r}</w:rPr>` : ''}</w:style>`
  const heading = (level: number, px: number, line: number, r: string): string => style('Heading' + level, 'heading ' + level, `<w:keepNext/><w:keepLines/><w:spacing w:before="0" w:after="0" w:line="${tw(line)}" w:lineRule="exact"/><w:outlineLvl w:val="${level - 1}"/>`, r + size(px), '<w:next w:val="Normal"/>')
  const small = size(14.7) // 15 像素是 11.25 磅，Word 只认半磅：取 11
  const titleFont = input.titleFont ?? TITLE, serif = font(titleFont) + '<w:b w:val="0"/><w:bCs w:val="0"/>'
  const styles = `${XML}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr>${font(BODY)}<w:color w:val="${INK}"/>${size(16)}<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/></w:pPr></w:pPrDefault></w:docDefaults>`
    + style('Normal', 'Normal', '', '') + heading(1, 32, 42, serif) + heading(2, 22, 29, serif) + heading(3, 18, 24, serif) + heading(4, 16, 24, '<w:b/><w:bCs/>')
    + style('Caption', 'caption', '<w:spacing w:line="300" w:lineRule="exact"/>', `<w:color w:val="${GREY}"/>${size(13)}`)
    + style('TableText', 'Table Text', '<w:spacing w:line="330" w:lineRule="exact"/>', small) + style('TableHead', 'Table Head', '<w:spacing w:line="330" w:lineRule="exact"/>', `<w:color w:val="${GREY}"/>${small}`)
    + style('Code', 'Code Block', `<w:shd w:val="clear" w:color="auto" w:fill="${CODE_FILL}"/><w:spacing w:line="300" w:lineRule="exact"/>`, font(CODE, BODY) + '<w:noProof/>' + size(13))
    + `<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>`
    + `<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="${LINK}"/><w:u w:val="single"/></w:rPr></w:style>`
    + `<w:style w:type="character" w:customStyle="1" w:styleId="CodeWord"><w:name w:val="Code Word"/><w:rPr>${font(CODE, BODY)}<w:noProof/>${size(14)}<w:shd w:val="clear" w:color="auto" w:fill="${CODE_FILL}"/></w:rPr></w:style>`
    + `<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`

  const levels = (ordered: boolean): string => Array.from({ length: 9 }, (_, n) => {
    const [mark, face] = ordered ? [`%${n + 1}.`, ''] : [['•', 'Arial'], ['o', 'Courier New'], ['▪', 'Segoe UI Symbol']][n % 3]
    return `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${ordered ? 'decimal' : 'bullet'}"/><w:lvlText w:val="${mark}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${tw(24 * (n + 1))}" w:hanging="${tw(24)}"/></w:pPr><w:rPr>${face ? font(face) : ''}</w:rPr></w:lvl>`
  }).join('')
  const numbering = `${XML}<w:numbering ${W}>${[false, true].map((ordered, n) => `<w:abstractNum w:abstractNumId="${n}"><w:multiLevelType w:val="hybridMultilevel"/>${levels(ordered)}</w:abstractNum>`).join('')}`
    + lists.map((l, n) => `<w:num w:numId="${n + 1}"><w:abstractNumId w:val="${l.ordered ? 1 : 0}"/><w:lvlOverride w:ilvl="${l.level}"><w:startOverride w:val="${l.start}"/></w:lvlOverride></w:num>`).join('') + '</w:numbering>'
  const face = (name: string, family: string, charset: string): string => `<w:font w:name="${name}">${name in ALSO ? `<w:altName w:val="${ALSO[name as keyof typeof ALSO]}"/>` : ''}<w:charset w:val="${charset}"/><w:family w:val="${family}"/><w:pitch w:val="${family === 'modern' ? 'fixed' : 'variable'}"/></w:font>`
  const fonts = `${XML}<w:fonts ${W}>${face(BODY, 'swiss', '86')}${face(titleFont, 'roman', '86')}${face(CODE, 'modern', '00')}</w:fonts>`
  const settings = `${XML}<w:settings ${W}><w:zoom w:percent="100"/><w:defaultTabStop w:val="480"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat><w:themeFontLang w:val="en-US" w:eastAsia="zh-CN"/></w:settings>`
  const pictures = [...media.values()].filter(m => m !== undefined), T = 'application/vnd.openxmlformats-officedocument.wordprocessingml.', at = now.toISOString().replace(/\.\d+Z$/, 'Z')
  const document = `${XML}<w:document ${W} xmlns:r="${R}" xmlns:wp="${A}/wordprocessingDrawing" xmlns:a="${A}/main" xmlns:pic="${A}/picture"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="913" w:bottom="1134" w:left="913" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`
  const relations = (rows: string[]): string => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rows.join('')}</Relationships>`, relation = (id: string, type: string, target: string, more = ''): string => `<Relationship Id="${id}" Type="${type}" Target="${esc(target)}"${more}/>`
  const parts: Array<[string, string]> = [
    ['[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...new Set(pictures.map(m => m.picture.kind))].map(k => `<Default Extension="${k}" ContentType="image/${k}"/>`).join('')}<Override PartName="/word/document.xml" ContentType="${T}document.main+xml"/>${['styles', 'settings', 'numbering', 'fontTable'].map(n => `<Override PartName="/word/${n}.xml" ContentType="${T}${n}+xml"/>`).join('')}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`],
    ['_rels/.rels', relations([relation('rId1', R + '/officeDocument', 'word/document.xml'), relation('rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml')])],
    ['docProps/core.xml', `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(input.title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${at}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${at}</dcterms:modified></cp:coreProperties>`],
    ['word/document.xml', document], ['word/styles.xml', styles], ['word/settings.xml', settings], ['word/numbering.xml', numbering], ['word/fontTable.xml', fonts],
    ['word/_rels/document.xml.rels', relations([...['styles', 'settings', 'numbering', 'fontTable'].map((n, i) => relation('rId' + (i + 1), `${R}/${n}`, n + '.xml')), ...pictures.map(m => relation(m.id, R + '/image', 'media/' + m.file)), ...links.map((url, i) => relation('rIdL' + (i + 1), R + '/hyperlink', url, ' TargetMode="External"'))])],
  ]
  const entries: ZipEntry[] = [...parts.map(([name, xml]) => ({ name, bytes: Buffer.from(xml, 'utf8') })), ...pictures.map(m => ({ name: 'word/media/' + m.file, bytes: m.bytes, plain: true }))]
  return { bytes: zip(entries, now), notes }
}
