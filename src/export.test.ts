/** 导出（export.ts、docx.ts、markdown.ts、zip.ts）：把导出的文件解开，一项一项对。 */
import { CHART_COLORS, chartImage, chartRows, chartToDraw } from './chart.js'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { pictureOf } from './docx.js'
import { canPdf, chartsFor, exportAs, ExportError, exportHtml, exportMarkdown, exportPdf, exportText, exportWord, fileTitle, needsPng, type OfficeKit, picturesFor, PICTURE_BYTES, PICTURES_MAX, TEXT_MAX } from './export.js'
import { inlineOf, readMarkdown } from './markdown.js'
import { crcSlow, unzip } from './testing/unzip.js'
import { LATIN_FACE, PAGE_FONTS, SURE_FONT, TITLE_FONTS } from './title-fonts.js'

interface Node { name: string; attrs: Record<string, string>; kids: Node[]; text: string }
/** 够用的 XML 检查：标签要配对、属性不重复、没有没转义的 < 和 &、没有不许出现的字符。 */
function parse(xml: string): Node {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n')).toBe(true)
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Surrogate}/u.exec(xml)).toBeNull()
  const root: Node = { name: '', attrs: {}, kids: [], text: '' }, stack = [root]; let at = xml.indexOf('\n') + 1
  for (const m of xml.slice(at).matchAll(/([^<]*)<(\/?)([\w:.-]+)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g)) {
    expect(m.index + xml.indexOf('\n') + 1).toBe(at); at += m[0].length
    const top = stack[stack.length - 1]
    for (const t of [m[1], m[4]]) expect(t.replace(/&(?:amp|lt|gt|quot|#\d+);/g, '')).not.toContain('&')
    top.text += m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    if (m[2]) { expect(m[3]).toBe(top.name); stack.pop(); continue }
    const pairs = [...m[4].matchAll(/([\w:.-]+)="([^"]*)"/g)].map(a => [a[1], a[2].replace(/&amp;/g, '&')]), node: Node = { name: m[3], attrs: Object.fromEntries(pairs), kids: [], text: '' }
    expect(Object.keys(node.attrs).length).toBe(pairs.length)
    top.kids.push(node); if (!m[5]) stack.push(node)
  }
  expect([at, stack.length, root.kids.length]).toEqual([xml.length, 1, 1])
  return root.kids[0]
}
const all = (n: Node, name: string): Node[] => n.kids.flatMap(k => [...k.name === name ? [k] : [], ...all(k, name)])
const one = (n: Node, name: string): Node => { const got = all(n, name); expect([name, got.length]).toEqual([name, 1]); return got[0] }
const words = (n: Node): string => n.kids.map(k => k.name === 'w:t' ? k.text : k.name === 'w:br' ? '\n' : words(k)).join('')
/** 解开一份 docx，并核对每一份的规矩：该有的都有、每份都是合法的 XML、写到的关系都在、关系指着的都在、类型都登记了。 */
function word(bytes: Buffer): { files: Map<string, Buffer>; body: Node; styles: Node; numbering: Node; rels: Map<string, Record<string, string>>; paras: Node[] } {
  const files = unzip(bytes), xml = (name: string): Node => { expect([name, files.has(name)]).toEqual([name, true]); return parse(files.get(name)!.toString('utf8')) }
  expect([...files.keys()][0]).toBe('[Content_Types].xml')
  const types = xml('[Content_Types].xml'), ends = all(types, 'Default').map(d => d.attrs.Extension), named = all(types, 'Override').map(o => o.attrs.PartName)
  for (const name of files.keys()) if (name !== '[Content_Types].xml') expect([name, named.includes('/' + name) || ends.includes(name.split('.').pop()!)]).toEqual([name, true])
  for (const name of named) expect([name, files.has(name.slice(1))]).toEqual([name, true])
  for (const r of all(xml('_rels/.rels'), 'Relationship')) expect(files.has(r.attrs.Target)).toBe(true)
  xml('word/settings.xml'); xml('word/fontTable.xml'); xml('docProps/core.xml')
  const doc = xml('word/document.xml'), styles = xml('word/styles.xml'), numbering = xml('word/numbering.xml'), rels = new Map(all(xml('word/_rels/document.xml.rels'), 'Relationship').map(r => [r.attrs.Id, r.attrs]))
  for (const r of rels.values()) if (r.TargetMode !== 'External') expect([r.Target, files.has('word/' + r.Target)]).toEqual([r.Target, true])
  for (const id of [...all(doc, 'a:blip').map(b => b.attrs['r:embed']), ...all(doc, 'w:hyperlink').map(b => b.attrs['r:id'])]) expect([id, rels.has(id)]).toEqual([id, true])
  const known = all(styles, 'w:style').map(s => s.attrs['w:styleId']), nums = all(numbering, 'w:num').map(n => n.attrs['w:numId'])
  for (const s of [...all(doc, 'w:pStyle'), ...all(doc, 'w:rStyle')]) expect(known).toContain(s.attrs['w:val'])
  for (const n of all(doc, 'w:numId')) expect(nums).toContain(n.attrs['w:val'])
  const ids = all(doc, 'wp:docPr').map(d => d.attrs.id); expect(new Set(ids).size).toBe(ids.length)
  // 段里各样东西的先后是定死的，乱了 Word 就说文件坏了
  const order = ['w:pStyle', 'w:keepNext', 'w:keepLines', 'w:numPr', 'w:pBdr', 'w:shd', 'w:spacing', 'w:ind', 'w:jc', 'w:outlineLvl', 'w:rPr'], looks = ['w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:strike', 'w:noProof', 'w:color', 'w:sz', 'w:szCs', 'w:u', 'w:shd', 'w:lang']
  for (const [name, list] of [['w:pPr', order], ['w:rPr', looks]] as const) for (const p of [doc, styles, numbering].flatMap(n => all(n, name))) { const at = p.kids.map(k => list.indexOf(k.name)); expect([p.kids.map(k => k.name), at.every((x, i) => x >= 0 && (!i || x > at[i - 1]))]).toEqual([p.kids.map(k => k.name), true]) }
  // 行高写死的那一段里不能有图：图会只露出一行
  for (const p of all(doc, 'w:p')) if (all(p, 'w:drawing').length) expect(all(p, 'w:spacing').map(s => s.attrs['w:lineRule'])).toEqual(['atLeast'])
  // 每一格里最后一样要是段；正文最后也是（表格后面不能直接收尾）
  for (const c of all(doc, 'w:tc')) expect(c.kids[c.kids.length - 1].name).toBe('w:p')
  const body = one(doc, 'w:body'); expect(body.kids.slice(-2).map(k => k.name)).toEqual(['w:p', 'w:sectPr'])
  return { files, body, styles, numbering, rels, paras: body.kids.filter(k => k.name === 'w:p') }
}
const styleOf = (p: Node): string => all(p, 'w:pStyle')[0]?.attrs['w:val'] ?? ''
const doc = (markdown: string, more = {}) => ({ title: '', markdown, ...more })

function png(width: number, height: number): Buffer {
  const chunk = (name: string, data: Buffer): Buffer => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(name, 4, 'latin1'); data.copy(b, 8); b.writeUInt32BE(crcSlow(b.subarray(4, 8 + data.length)), 8 + data.length); return b }
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height, 120))), chunk('IEND', Buffer.alloc(0))])
}
const jpeg = (width: number, height: number): Buffer => { const b = Buffer.alloc(40); b.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8]); b.writeUInt16BE(height, 13); b.writeUInt16BE(width, 15); return b }

const EIGHT = '| 一 | 二 | 三 | 四 | 五 | 六 | 七 | 八 |\n|---|:---:|---:|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 | 6 | 7 | **八** |\n| a | b | c\\|d | `x` | [链](https://b.cn/?a=1&b=2) | f | g |'
const FULL = `# 迁移方案\n\n先搬数据，**再切流量**，见 [说明](https://a.com/x?y=1&z=2)，跑 \`npm run\`。\n第二行接着写\n\n## 步骤\n\n- 要点一\n- 要点二\n  1. 里面一\n  2. 里面二\n\n5. 从五开始\n6. 第六\n\n### 细节\n\n${EIGHT}\n\n![架构图](assets/a.png)\n\n![](assets/%E5%9B%BE.jpg)\n\n\`\`\`ts\nif (a < b && c) {\n\treturn "x"\n}\n\`\`\`\n\n> 引用的话\n\n结尾`
const PICTURES = new Map<string, Uint8Array>([['assets/a.png', png(1200, 600)], ['assets/图.jpg', jpeg(300, 150)]])

describe('导出 Word', () => {
  it('标题、列表、8 列的表、两张图、代码、链接都在，解开来逐项对得上', () => {
    const made = exportWord({ title: '迁移方案', markdown: FULL, pictures: PICTURES, tables: [[100, 60, 60, 80, 90, 70, 60, 80]], widths: [336] })
    expect([made.name, made.notes]).toEqual(['迁移方案.docx', []])
    const { files, body, styles, numbering, rels, paras } = word(made.bytes)
    expect(paras.filter(p => styleOf(p).startsWith('Heading')).map(p => [styleOf(p), words(p)])).toEqual([['Heading1', '迁移方案'], ['Heading2', '步骤'], ['Heading3', '细节']])
    expect(paras.map(words)).toEqual(['迁移方案', '先搬数据，再切流量，见 说明，跑 npm run。\n第二行接着写', '步骤', '要点一', '要点二', '里面一', '里面二', '从五开始', '第六', '细节', '', '', '', '架构图', '', 'if (a < b && c) {\n    return "x"\n}', '引用的话', '结尾'])
    expect(all(paras[1], 'w:r').filter(r => all(r, 'w:b').length).map(words)).toEqual(['再切流量'])
    // 链接
    const links = all(body, 'w:hyperlink').map(l => [words(l), rels.get(l.attrs['r:id'])!.Target, rels.get(l.attrs['r:id'])!.TargetMode])
    expect(links).toEqual([['说明', 'https://a.com/x?y=1&z=2', 'External'], ['链', 'https://b.cn/?a=1&b=2', 'External']])
    // 表：几行几列、列宽、表头、对齐
    const table = one(body, 'w:tbl'), rows = all(table, 'w:tr')
    expect([rows.length, rows.map(r => all(r, 'w:tc').length)]).toEqual([3, [8, 8, 8]])
    expect(all(table, 'w:gridCol').map(c => Number(c.attrs['w:w']) / 15)).toEqual([100, 60, 60, 80, 90, 70, 60, 80])
    for (const r of rows) expect(all(r, 'w:tcW').map(c => c.attrs['w:w'])).toEqual(all(table, 'w:gridCol').map(c => c.attrs['w:w']))
    expect(rows.map(r => all(r, 'w:tc').map(words))).toEqual([['一', '二', '三', '四', '五', '六', '七', '八'], ['1', '2', '3', '4', '5', '6', '7', '八'], ['a', 'b', 'c|d', 'x', '链', 'f', 'g', '']])
    expect([all(rows[0], 'w:tblHeader').length, all(rows[1], 'w:tblHeader').length, all(rows[0], 'w:shd').map(s => s.attrs['w:fill']), all(rows[1], 'w:tcPr').flatMap(p => all(p, 'w:shd')).length]).toEqual([1, 0, Array(8).fill('F2F2F2'), 0])
    expect(all(one(table, 'w:tblBorders'), 'w:insideV')[0].attrs).toMatchObject({ 'w:val': 'single', 'w:color': 'EAEAEA' })
    expect(all(rows[1], 'w:tc').slice(1, 3).map(c => one(c, 'w:jc').attrs['w:val'])).toEqual(['center', 'right'])
    // 图：字节一样、宽度照调过的、比例不变；没调过的小图照原来的大小
    expect(all(body, 'wp:extent').map(e => [Number(e.attrs.cx) / 9525, Number(e.attrs.cy) / 9525])).toEqual([[336, 168], [300, 150]])
    expect(all(body, 'a:blip').map(b => files.get('word/' + rels.get(b.attrs['r:embed'])!.Target)!.equals(Buffer.from([...PICTURES.values()][Number(b.attrs['r:embed'].slice(4)) - 1])))).toEqual([true, true])
    expect(paras.filter(p => styleOf(p) === 'Caption').map(words)).toEqual(['架构图'])
    // 列表：套着的是第二层，“5. ”从五开始
    const items = paras.flatMap(p => all(p, 'w:numPr').map(n => [words(p), one(n, 'w:ilvl').attrs['w:val'], one(n, 'w:numId').attrs['w:val']]))
    expect(items.map(i => i.slice(0, 2))).toEqual([['要点一', '0'], ['要点二', '0'], ['里面一', '1'], ['里面二', '1'], ['从五开始', '0'], ['第六', '0']])
    const start = (num: string) => one(all(numbering, 'w:num').find(n => n.attrs['w:numId'] === num)!, 'w:startOverride').attrs['w:val']
    expect([start(items[2][2]), start(items[4][2]), items[0][2] !== items[2][2]]).toEqual(['1', '5', true])
    // 字体：中文那一栏写着的不是空的。标题写候选里的第一个，没有它的电脑照备选用宋体；Word 一个字体只认一个备选、最多 31 个字符
    const also = all(parse(files.get('word/fontTable.xml')!.toString('utf8')), 'w:font').map(f => [f.attrs['w:name'], all(f, 'w:altName')[0]?.attrs['w:val']]); expect(also).toEqual([['Microsoft YaHei', '微软雅黑'], [TITLE_FONTS[0], SURE_FONT], ['Consolas', undefined]])
    const fonts = all(styles, 'w:rFonts').map(f => f.attrs['w:eastAsia'])
    expect([...new Set(fonts)].sort()).toEqual(['Microsoft YaHei', 'Noto Serif SC'])
    expect(all(one(styles, 'w:docDefaults'), 'w:lang')[0].attrs['w:eastAsia']).toBe('zh-CN')
  })
  it('没调过列宽：一共正好一栏宽，每列不少于 60；比一栏宽的按比例缩进来；列数对不上的当没调过', () => {
    const widths = (m: string, tables?: number[][]) => all(word(exportWord(doc(m, { tables })).bytes).body, 'w:gridCol').map(c => Number(c.attrs['w:w']) / 15), sum = (a: number[]) => Math.round(a.reduce((x, y) => x + y, 0))
    const free = widths(EIGHT); expect([sum(free), free.every(w => w > 59.9)]).toEqual([672, true])
    const wide = widths(EIGHT, [Array(8).fill(168)]); expect(wide).toEqual(Array(8).fill(84))
    expect(widths(EIGHT, [[1, 2]])).toEqual(free)
    const short = widths('| 序号 | 很长的说明 |\n|--|--|\n| 1 | ' + '说明'.repeat(60) + ' |'); expect([sum(short), short[1] > short[0] * 3]).toEqual([672, true])
    const many = widths('|' + ' a |'.repeat(20) + '\n|' + '--|'.repeat(20)); expect([many.length, sum(many)]).toEqual([20, 672])
  })
  it('Word 一碰就打不开的东西都不会写进去：控制字符、半个表情、不正经的网址', () => {
    const { body, rels } = word(exportWord(doc('a\u0001b\ud83d c <&> "x" 😀\n\n[甲](javascript:alert(1)) [乙](docs/a.md) [丙](https://) [丁](https://a.b/中 文) [戊](<https://a.b/中 文>)\n\n![x](data:image/png;base64,AAAA)')).bytes)
    expect(words(body)).toContain('ab c <&> "x" 😀')
    expect([...rels.values()].filter(r => r.TargetMode).map(r => r.Target)).toEqual(['https://a.b/%E4%B8%AD', 'https://a.b/%E4%B8%AD%20%E6%96%87'])
  })
  it('奇怪的正文也都打得开：空的、开头结尾是表格、两张表挨着、列表里套表格代码引用、没收尾的代码、很深的套', () => {
    const t = '| a |\n|--|\n| b |'
    for (const m of ['', '\n\n', t, t + '\n\n' + t, '- ' + t.replace(/\n/g, '\n  '), '- 甲\n\n  ```\n  x\n  ```\n\n  > 引\n- \n- 乙', '```\n没关', '> - a\n>   - b\n>\n> ' + t.replace(/\n/g, '\n> '), '> '.repeat(30) + 'x', Array.from({ length: 14 }, (_, i) => '  '.repeat(i) + '- ' + i).join('\n'), '---', '# ', '#', '1. # 题', '标题\n===\n\n副题\n---', '$$\nx<y\n$$', '    缩进\n\n    代码']) word(exportWord(doc(m)).bytes)
    expect(word(exportWord(doc(t + '\n\n' + t)).bytes).body.kids.map(k => k.name)).toEqual(['w:tbl', 'w:p', 'w:p', 'w:tbl', 'w:p', 'w:sectPr'])
  })
  it('正文没有大标题的，把标题补在最前面；有的不重复', () => {
    const first = (title: string, m: string) => { const p = word(exportWord({ title, markdown: m }).bytes).paras[0]; return [styleOf(p), words(p)] }
    expect(first('季报', '正文')).toEqual(['Heading1', '季报']); expect(first('季报', '# 第三季度')).toEqual(['Heading1', '第三季度']); expect(first('季报', '## 概述')).toEqual(['Heading1', '季报'])
  })
  it('图没读到、格式放不了、网上的图：别的照样导出，那里写明，同时告诉他', () => {
    const m = '前\n\n![架构](a.png)\n\n![](b/c.webp)\n\n![](https://a.b/c.png)\n\n后', made = exportWord(doc(m, { pictures: new Map([['b/c.webp', Buffer.from('RIFF0000WEBPVP8 00000000000000')]]) }))
    expect(made.notes).toEqual(['找不到图片：a.png', '这张图片的格式 Word 放不了：b/c.webp', '网上的图片没有放进去：https://a.b/c.png'])
    expect(word(made.bytes).paras.map(words)).toEqual(['前', '［找不到图片：架构］', '［找不到图片：c.webp］', '［找不到图片：c.png］', '后'])
  })
  it('太长、图太多太大、列太多：不做，说明原因', () => {
    const pics = (n: number, size: number) => ({ pictures: new Map(Array.from({ length: n }, (_, i) => [i + '.png', Buffer.alloc(size)])) }), use = (n: number) => Array.from({ length: n }, (_, i) => `![](${i}.png)`).join('\n')
    for (const [d, why] of [[doc('字'.repeat(TEXT_MAX + 1)), /太长.*31 万字/], [doc(use(PICTURES_MAX + 1), pics(PICTURES_MAX + 1, 1)), /图片太多.*101 张/], [doc(use(1), pics(1, PICTURE_BYTES + 1)), /太大.*0\.png，21 MB/], [doc(use(3), pics(3, 16 * 1024 * 1024)), /加起来太大.*48 MB/], [doc('|' + ' a |'.repeat(64) + '\n|' + '--|'.repeat(64)), /最多 63 列/]] as const) { let e: unknown; try { exportWord(d) } catch (x) { e = x } expect(e).toBeInstanceOf(ExportError); expect((e as Error).message).toMatch(why) }
  })
  it('大图缩到一栏宽，太高的缩到一页放得下，比例不变；格子里的图不超过格子', () => {
    const at = (m: string, w: number, h: number, more = {}) => all(word(exportWord(doc(m, { pictures: new Map([['a.png', png(w, h)]]), ...more })).bytes).body, 'wp:extent').map(e => [Math.round(Number(e.attrs.cx) / 9525), Math.round(Number(e.attrs.cy) / 9525)])
    expect([at('![](a.png)', 1344, 100), at('![](a.png)', 100, 1800), at('![](a.png)', 40, 20), at('![](a.png)', 40, 20, { widths: [900] })]).toEqual([[[672, 50]], [[50, 900]], [[40, 20]], [[672, 336]]])
    expect(at('| 图 | 字 |\n|--|--|\n| ![](a.png) | b |', 600, 300, { tables: [[220, 100]] })).toEqual([[200, 100]])
  })
})

describe('认 Markdown', () => {
  it('和文字页一样：段里换行就是换行，“**粗：**后面”是加粗，段落下面跟“2. ”的不是列表', () => {
    expect(readMarkdown('甲\n2. 乙').map(b => b.kind)).toEqual(['p']); expect(readMarkdown('甲\n1. 乙').map(b => b.kind)).toEqual(['p', 'list'])
    expect(inlineOf('**粗：**后面')).toEqual([{ t: '粗：', b: true }, { t: '后面' }]); expect(inlineOf('这是*斜*的 5 * 3 a_b_c')).toEqual([{ t: '这是' }, { t: '斜', i: true }, { t: '的 5 * 3 a_b_c' }])
    expect(inlineOf('**先看 [说明](https://a.b) 再 `跑`**').map(r => [r.t, r.b, r.link, r.code])).toEqual([['先看 ', true, undefined, undefined], ['说明', true, 'https://a.b', undefined], [' 再 ', true, undefined, undefined], ['跑', true, undefined, true]])
  })
  it('认不出的照原字留着，一个字不丢', () => {
    for (const t of ['只有一个 `', '*没关上', '**没关上', 'List<String> a<b', '[甲]', '![甲]', '[甲](', '价格 $5', 'a ~ b', '&bogus; & x']) expect(inlineOf(t).map(r => r.t).join('')).toBe(t)
    expect(inlineOf('看 https://a.com/x(1)。再说').map(r => [r.t, r.link])).toEqual([['看 ', undefined], ['https://a.com/x(1)', 'https://a.com/x(1)'], ['。再说', undefined]])
  })
  it('写得再怪也很快', () => {
    const start = Date.now()
    for (const t of ['[', '![a](b)', '[a', '**', '`', '``a`', '*a', '_a', '<', '(', '> ', '|', '- ', '[a]('].map(x => x.repeat(20_000))) readMarkdown(t)
    expect(Date.now() - start).toBeLessThan(10_000)
  })
})

describe('导出 Markdown', () => {
  it('没有图片就是原文；有图片的打成 zip，图片还在正文写的那个位置', () => {
    const plain = exportMarkdown({ title: '周报', markdown: '# 周报\n\n字  \n\n' })
    expect([plain.name, plain.bytes.toString('utf8'), plain.notes]).toEqual(['周报.md', '# 周报\n\n字  \n\n', []])
    const made = exportMarkdown({ title: '方案', markdown: FULL + '\n\n![](没有.png)\n\n![](../外面.png)\n\n![](https://a.b/c.png)', pictures: new Map([...PICTURES, ['../外面.png', png(1, 1)]]) }), files = unzip(made.bytes)
    expect([made.name, [...files.keys()], made.notes]).toEqual(['方案.zip', ['方案.md', 'assets/a.png', 'assets/图.jpg'], ['找不到图片：没有.png', '找不到图片：../外面.png']])
    expect([files.get('方案.md')!.toString('utf8').startsWith(FULL), files.get('assets/a.png')!.equals(Buffer.from(PICTURES.get('assets/a.png')!))]).toEqual([true, true])
  })
  it('文件名：不许用的字符换掉，空的、和系统撞名的另起', () => {
    expect(['a/b:c*?"<>|d', '', '...', 'CON', ' x. ', '一'.repeat(200), '😀'].map(fileTitle)).toEqual(['a b c d', '文档', '文档', '文档 CON', 'x', '一'.repeat(80), '😀'])
  })
  it('要读哪些图片、哪些要先转成 PNG', () => {
    expect(picturesFor('![](a.png) ![](a.png)\n\n| ![x](b/c.png) |\n|--|\n\n![](https://a.b/c.png)')).toEqual(['a.png', 'b/c.png'])
    expect([png(3, 4), jpeg(5, 6), Buffer.from('RIFF0000WEBPVP8 00000000000000'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.alloc(0)].map(b => [needsPng(b), pictureOf(b)?.width])).toEqual([[false, 3], [false, 5], [true, undefined], [true, undefined], [true, undefined]])
  })
})

describe('标题的字体', () => {
  const root = join(import.meta.dirname, '..'), read = (name: string) => readFileSync(join(root, name), 'utf8'), names = (list: string) => list.split(',').map(f => f.trim().replace(/^"|"$/g, ''))
  it('页面、导出的 HTML 是同一串候选，先后一样；前面都可以没有，最后落到每台 Windows 都有的宋体，再是通用的', () => {
    const page = names(/const PAPER_FONT = '([^']+)'/.exec(read('client.js'))![1]); expect(page).toEqual(PAGE_FONTS)
    const heads = [...exportHtml(doc('# 甲\n\n### 乙')).bytes.toString('utf8').matchAll(/h\d\{[^}]*?font:400 \d+px\/\d+px ([^}]+)\}/g)].map(m => names(m[1])); expect(heads).toEqual([page, page, page])
    expect(page.indexOf(SURE_FONT)).toBeGreaterThan(0); expect(page.slice(page.indexOf(SURE_FONT))).toEqual([SURE_FONT, '宋体', 'serif'])
    // 只有宋体的电脑：英文、数字用 Times New Roman，紧挨在宋体前面；中文的引号、破折号不归它。Word、PDF 那一串里没有它
    expect(page[page.indexOf(SURE_FONT) - 1]).toBe('tercet-dsh-latin'); expect(page.filter(f => f !== 'tercet-dsh-latin' && f !== 'serif')).toEqual([...TITLE_FONTS]); for (const f of TITLE_FONTS) expect(f).not.toMatch(/times|latin/i)
    expect(read('client.js')).toContain(LATIN_FACE); expect(exportHtml(doc('# 甲')).bytes.toString('utf8')).toContain(LATIN_FACE)
    const range = /unicode-range: ([^;]+);/.exec(LATIN_FACE)![1].split(',').map(r => r.trim().slice(2).split('-').map(x => parseInt(x, 16))), covers = (c: string) => range.some(([from, to]) => c.codePointAt(0)! >= from && c.codePointAt(0)! <= to)
    expect([...'AZaz09 (),.&é'].every(covers)).toBe(true); expect([...'“”‘’—…·中（），：'].some(covers)).toBe(false)
  })
  it('插件里没有字体文件，也不从别处取字体', () => {
    const files = readdirSync(root, { withFileTypes: true }).filter(e => !['.git', 'node_modules', 'dist'].includes(e.name)).flatMap(e => e.isDirectory() ? readdirSync(join(root, e.name), { recursive: true }).map(f => join(e.name, String(f))) : [e.name])
    expect(files).toContain('client.js'); expect(files.filter(f => /\.(?:ttf|ttc|otf|otc|woff2?|eot)$/i.test(f))).toEqual([])
    for (const f of ['client.js', 'src/html.ts', 'src/docx.ts', 'src/title-fonts.ts']) expect([f, /@font-face[^}]*url\(|new FontFace|data:(?:application\/)?(?:x-)?font|fonts\.(?:googleapis|gstatic)/i.exec(read(f))]).toEqual([f, null])
  })
})

describe('导出 PDF', () => {
  const kit = (convert: OfficeKit['convert']): OfficeKit => ({ convert, discoverRuntime: async () => ({ backend: 'native' }) })
  it('先转成 Word 再交给 DSH 的转换服务；拿回来的是 PDF 才算数', async () => {
    let got: Buffer | undefined
    const made = await exportPdf({ title: '甲', markdown: '乙' }, kit(async (r) => { const { bytes, version } = await r.source.read(); got = Buffer.from(bytes); expect([r.extension, r.source.version, r.source.bytes]).toEqual(['docx', version, bytes.byteLength]); return { pdf: Buffer.from('%PDF-1.7 x'), missingFonts: ['某体'] } }))
    expect([made.name, made.type, made.bytes.toString(), made.notes]).toEqual(['甲.pdf', 'application/pdf', '%PDF-1.7 x', ['这台电脑没有这几种字体，用相近的代替了：某体']])
    expect(word(got!).paras.map(words)).toEqual(['甲', '乙'])
  })
  it('标题的候选整串交给转换器；候选里缺几种不说，一种都没有才说', async () => {
    let styles = ''; const run = async (missingFonts: string[]) => (await exportPdf({ title: '甲', markdown: '乙' }, kit(async (r) => { styles = unzip(Buffer.from((await r.source.read()).bytes)).get('word/styles.xml')!.toString(); return { pdf: Buffer.from('%PDF-1.7 x'), missingFonts } }))).notes
    expect(await run(TITLE_FONTS.filter(f => f !== SURE_FONT))).toEqual([]); expect(styles).toContain(`w:eastAsia="${TITLE_FONTS.join(';')}"`)
    expect(await run([...TITLE_FONTS, '某体'])).toEqual(['这台电脑没有这几种字体，用相近的代替了：某体、SimSun'])
  })
  it('没有这个服务就不列；转不成的说明原因', async () => {
    expect([await canPdf(undefined), await canPdf({} as OfficeKit), await canPdf(kit(async () => { throw new Error() })), await canPdf({ ...kit(async () => { throw new Error() }), discoverRuntime: async () => undefined })]).toEqual([false, false, true, false])
    const why = (k?: OfficeKit) => exportPdf(doc('x'), k).then(() => '', (e: Error) => e.message)
    expect(await why()).toMatch(/没有带转 PDF/); expect(await why(kit(async () => { throw Object.assign(new Error('x'), { code: 'timeout' }) }))).toMatch(/一分钟/); expect(await why(kit(async () => ({ pdf: Buffer.from('oops!'), missingFonts: [] })))).toMatch(/转换时出错/)
  })
})

const CHART = '```chart\n{ "type": "bar", "title": "订单<量>", "x": ["一季度", "二季度"], "series": [{ "name": "华东", "data": [120, 180] }, { "name": "华南", "data": [90, 140] }] }\n```', FLOW = '```mermaid\nflowchart TD\n  A[收到申请] --> B{金额超过一万？}\n  B -->|是| C[主管审批]\n  B -->|否| D[直接付款]\n```', PIE = '```mermaid\npie title 占比\n"甲" : 60\n"乙" : 40\n```'
const more = (m: string, o = {}) => ({ title: '', markdown: m, ...o })

describe('导出 HTML', () => {
  const html = (m: string, o = {}) => exportHtml(more(m, o)).bytes.toString('utf8'), main = (m: string, o = {}) => { const t = html(m, o); return t.slice(t.indexOf('<main>\n') + 7, t.indexOf('\n</main>')) }
  it('标题、加粗、链接、嵌套列表、表格（列宽、对齐）、代码、引用、图片都在；整个文件不引外面的东西', () => {
    const made = exportHtml({ title: '迁移方案', markdown: FULL, pictures: PICTURES, tables: [[100, 60, 60, 80, 90, 70, 60, 80]], widths: [336] }), t = made.bytes.toString('utf8')
    expect([made.name, made.type, made.notes]).toEqual(['迁移方案.html', 'text/html;charset=utf-8', []])
    for (const part of ['<title>迁移方案</title>', '<h1>迁移方案</h1>', '<strong>再切流量</strong>', '<a href="https://a.com/x?y=1&amp;z=2" rel="noreferrer">说明</a>', '<code>npm run</code>。<br>第二行', '<li><p>要点二</p>\n<ol><li><p>里面一</p></li>', '<ol start="5">', '<h3>细节</h3>', '<div class="table set"><table style="width:600px"><colgroup><col style="width:100px"><col style="width:60px">', '<th class="c">二</th><th class="r">三</th>', '<td class="r">c|d</td>', '<figcaption>架构图</figcaption>', `<img src="data:image/png;base64,${Buffer.from(PICTURES.get('assets/a.png')!).toString('base64')}" alt="架构图" width="336"`, '<img src="data:image/jpeg;base64,', '<pre><code>if (a &lt; b &amp;&amp; c) {\n\treturn &quot;x&quot;\n}</code></pre>', '<blockquote><p>引用的话</p></blockquote>']) expect(t).toContain(part)
    expect(t).not.toMatch(/<(?:script|link|iframe)|@import|url\(/i)
    // 标签都成对
    const open: string[] = []; for (const m of t.replace(/<!DOCTYPE html>|<style>[^]*?<\/style>/g, '').matchAll(/<(\/?)([a-z][\w-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/gi)) { if (m[1]) expect(open.pop()).toBe(m[2]); else if (!m[4] && !/^(?:meta|img|br|hr|col)$/.test(m[2])) open.push(m[2]) } expect(open).toEqual([])
  })
  it('正文里写的脚本、出错时才跑的、javascript 链接、网页标签：导出来没有一样能跑', () => {
    const evil = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<img src="x" onerror="alert(1)">', '<img src="javascript:alert(1)">', '[点](javascript:alert(1))', '[点](<javascript:alert(1)>)', '[点]( java\tscript:alert(1))', '[点](data:text/html,<script>alert(1)</script>)', '![a" onerror="alert(1)](a.png)', '![x](https://a.b/"onerror=alert(1))', '![x](data:image/svg+xml,<svg/onload=alert(1)>)', '[a](https://a.b/"onmouseover="alert(1))', '<svg onload=alert(1)>', '<a href="javascript:alert(1)">点</a>', '<iframe src="https://a.b"></iframe>', '</style><script>alert(1)</script>', '</title><script>alert(1)</script>', '`</code><script>alert(1)</script>`', '| <script>alert(1)</script> |\n|--|\n| <b onclick=alert(1)>x</b> |', '```mermaid\nflowchart TD\n A["</text><script>alert(1)</script>"] -->|<img src=x onerror=alert(1)>| B\n```', '```chart\n{"type":"pie","title":"</div><script>alert(1)</script>","x":["<img src=x onerror=alert(1)>"],"series":[{"name":"\\"onload=\\"","data":[1]}]}\n```', '```"><script>alert(1)</script>\nx\n```', '&lt;script&gt;alert(1)&lt;/script&gt;', '&#60;script&#62;', '# <script>alert(1)</script>', '<details open ontoggle=alert(1)>']
    const allowed = /^(?:main|h[1-6]|p|figure|figcaption|img|a|strong|em|del|code|pre|br|hr|ul|ol|li|blockquote|div|span|i|table|colgroup|col|thead|tbody|tr|th|td|svg|g|path|rect|circle|line|polyline|text)$/
    for (const e of [...evil, evil.join('\n\n')]) {
      const t = exportHtml({ title: e, markdown: e, pictures: new Map([['a.png', png(2, 2)]]) }).bytes.toString('utf8'), body = t.slice(t.indexOf('<body>') + 6, t.indexOf('</body>'))
      expect(t.match(/<\/?(?:script|title|style)\b[^>]*>/gi)).toEqual(['<title>', '</title>', '<style>', '</style>'])
      // 照浏览器的读法：每个“<”都是我们自己写的标签，属性都带双引号、没有 on…，地址只有网址、邮箱和图片数据
      let rest = body
      for (const m of body.matchAll(/<\/?([a-z][\w-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*\/?>/gi)) { rest = rest.replace(m[0], ''); expect([e, m[1], allowed.test(m[1])]).toEqual([e, m[1], true]); for (const a of m[2].matchAll(/([\w:-]+)="([^"]*)"/g)) { expect([e, a[1]]).toEqual([e, a[1].replace(/^on.*/i, '')]); if (/^(?:href|src)$/i.test(a[1])) expect([e, a[2]]).toEqual([e, expect.stringMatching(/^(?:https?:\/\/|mailto:|data:image\/(?:png|jpeg|gif|bmp|webp|avif|svg\+xml);base64,)/)]) } }
      expect([e, rest.includes('<')]).toEqual([e, false])
      expect(t).toContain(`content="default-src 'none'; img-src data: http: https:; style-src 'unsafe-inline'"`)
    }
  })
  it('图没读到、认不出、太大、网上的：别的照样导出，那里写明，同时告诉他', () => {
    const big = Buffer.concat([png(2, 2), Buffer.alloc(PICTURE_BYTES)]), made = exportHtml(more('![甲](a.png)\n\n![](b.bin)\n\n![](c.png)\n\n![网](https://a.b/c.png)\n\n![](d.webp) ![](e.svg)', { pictures: new Map<string, Uint8Array>([['b.bin', Buffer.from('不是图')], ['c.png', big], ['d.webp', Buffer.from('RIFF0000WEBPVP8 00000000000000')], ['e.svg', Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')]]) })), t = made.bytes.toString('utf8')
    expect(made.notes).toEqual(['找不到图片：a.png', '认不出这张图片的格式，没有放进去：b.bin', '图片太大或者太多，没有放进去：c.png'])
    for (const part of ['［找不到图片：甲］', '［找不到图片：c.png］', '<img src="https://a.b/c.png" alt="网" referrerpolicy="no-referrer">', 'src="data:image/webp;base64,', 'src="data:image/svg+xml;base64,']) expect(t).toContain(part)
    const many = exportHtml(more(Array.from({ length: PICTURES_MAX + 2 }, (_, i) => `![](${i}.png)`).join('\n'), { pictures: new Map(Array.from({ length: PICTURES_MAX + 2 }, (_, i) => [i + '.png', png(1, 1)])) }))
    expect([many.bytes.toString('utf8').match(/<img /g)!.length, many.notes.length]).toEqual([PICTURES_MAX, 2])
  })
  it('流程图、柱状图、饼图画成图，和页面上是同一套算法；描述写错了的放原文和错在哪，并说有几处', () => {
    const t = main([FLOW, CHART, PIE].join('\n\n'))
    expect([t.match(/<svg /g)!.length, t.includes('<pre>'), exportHtml(more(FLOW)).notes]).toEqual([3, false, []])
    for (const part of ['>收到申请</text>', '>主管审批</text>', '>是</text>', '>订单&lt;量&gt;</text>', '>华南</text>', 'class="f-b"', '>一季度</text>', '>60%</text>']) expect(t).toContain(part)
    expect(t).not.toMatch(/NaN|undefined/)
    const bad = exportHtml(more('```chart\n{ "type": "bar", "x": ["a"], "series": [{ "data": ["很多"] }] }\n```')); expect(bad.notes).toEqual(['有 1 处图表画不出来，放的是它的描述']); expect(bad.bytes.toString('utf8')).toMatch(/<p class="why">这张图画不出来：第 1 行，[^<]*不是数字<\/p><pre><code>\{ &quot;type/)
    expect(exportWord(more([FLOW, CHART].join('\n\n'))).notes).toEqual(['有 2 处图表画不出来，放的是它的描述']) // 界面没送图来
  })
  it('数据图单独成一张图片、换成一张表（导出 Word、PDF、Markdown 用）；颜色和页面上是同一组', () => {
    const code = '{ "id": "c1", "type": "bar", "title": "销量", "unit": "斤", "source": "示例数据", "labels": ["苹果", "香蕉"], "series": [{ "name": "本周", "values": [12000, null] }] }', made = chartImage(code, { high: 400 })!
    expect([made.width, made.height, chartImage('{坏'), chartRows(made.chart)]).toEqual([672, 426, null, [['名称', '本周（斤）'], ['苹果', '12,000'], ['香蕉', '']]]); expect(made.svg).toMatch(/^<svg [^>]*width="672" height="426"/); expect(made.svg).toContain('>示例数据</text>'); expect(made.svg).not.toMatch(/var\(|class=/)
    const client = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8'), look = new Function(/const CHART_LOOK = (\{.*\})/.exec(client)![0] + '; return CHART_LOOK')(); expect(look).toEqual(Object.fromEntries(Object.entries(CHART_COLORS).filter(([k]) => /^[a-f]$/.test(k))))
  })
  it('奇怪的正文也都写得出来', () => { for (const m of ['', '- ', '> - a\n>   - b', '| a |\n|--|', '```\n没关', '- [ ] 待办\n- [x] 办了']) expect(main(m)).not.toMatch(/undefined|null/); expect(main('- [ ] 待办')).toBe('<ul><li class="todo"><p>☐ 待办</p></li></ul>') })
})

describe('导出纯文本', () => {
  const raw = (m: string, o = {}) => exportText(more(m, o)), text = (m: string, o = {}) => raw(m, o).bytes.toString('utf8').slice(1).replace(/\r\n/g, '\n')
  it('开头带 BOM，换行都是 \\r\\n；没有标题的补上标题', () => {
    const made = exportText({ title: '周报', markdown: '甲\n乙\n\n丙' }); expect([made.name, made.type, [...made.bytes.subarray(0, 3)], made.bytes.toString('utf8')]).toEqual(['周报.txt', 'text/plain;charset=utf-8', [0xef, 0xbb, 0xbf], '\ufeff周报\r\n\r\n甲\r\n乙\r\n\r\n丙\r\n'])
    expect(raw(FULL).bytes.toString('utf8').replace(/\r\n/g, '')).not.toMatch(/[\r\n]/)
  })
  it('标题单独一行、列表留着记号和缩进、加粗只留字、链接写“字（网址）”、表格用制表符、代码原样', () => {
    expect(text(FULL)).toBe('迁移方案\n\n先搬数据，再切流量，见 说明（https://a.com/x?y=1&z=2），跑 npm run。\n第二行接着写\n\n步骤\n\n- 要点一\n- 要点二\n  1. 里面一\n  2. 里面二\n\n5. 从五开始\n6. 第六\n\n细节\n\n一\t二\t三\t四\t五\t六\t七\t八\n1\t2\t3\t4\t5\t6\t7\t八\na\tb\tc|d\tx\t链（https://b.cn/?a=1&b=2）\tf\tg\t\n\n[图片：架构图]\n\n[图片：图.jpg]\n\nif (a < b && c) {\n\treturn "x"\n}\n\n> 引用的话\n\n结尾\n')
    expect(text('https://a.com/x 和 <mailto:a@b.cn> 和 [**甲**乙](https://a.b)')).toBe('https://a.com/x 和 a@b.cn 和 甲乙（https://a.b）\n')
    expect(text('- 甲\n\n  第二段\n\n  ```\n  码\n  ```\n10. 乙\n    - 丙')).toBe('- 甲\n\n  第二段\n\n  码\n\n10. 乙\n    - 丙\n')
  })
  it('流程图：先说是什么，再给原文；图片只写名字', () => {
    expect(text(FLOW)).toBe('[图表：流程图]\nflowchart TD\n  A[收到申请] --> B{金额超过一万？}\n  B -->|是| C[主管审批]\n  B -->|否| D[直接付款]\n')
    expect(text('![](https://a.b/c.png)\n\n![没读到](x.png)')).toBe('[图片：c.png]\n\n[图片：没读到]\n')
  })
})

it('五种都认，别的不认', async () => {
  for (const as of ['docx', 'md', 'html', 'txt']) expect((await exportAs(as, { title: 'a', markdown: 'b' }, undefined)).name).toBe('a.' + as)
  for (const as of ['exe', '', null, 'toString']) await expect(exportAs(as, { title: 'a', markdown: 'b' }, undefined)).rejects.toThrow('不认识')
})

describe('图表在导出的文件里', () => {
  const BAR = '{ "id": "c1", "type": "bar", "title": "苹果|卖得*最多*", "unit": "斤", "source": "示例数据", "labels": ["苹果", "香蕉"], "series": [{ "name": "销量", "values": [12000, null] }] }', LINE = '{ "id": "c2", "type": "line", "title": "", "source": "门店日报", "labels": ["一月", "二月"], "series": [{ "name": "甲", "values": [1, 2.5] }, { "name": "乙", "values": [3, 4] }] }', BAD = '{ "type": "bar", "labels": ["a"], "series": [{ "values": ["很多"] }] }'
  const fence = (lang: string, code: string) => '```' + lang + '\n' + code + '\n```', ALL = ['前一段', fence('chart', BAR), '中间', fence('chart', LINE), PIE, FLOW, '后一段'].join('\n\n')
  const drawn = (m: string, heights = {}) => { const list = chartsFor(m, heights); return { list, charts: new Map(list.map(c => [c.key, png(Math.round(c.width * 3), Math.round(c.height * 3))])) } }
  it('Word：每张都是图片，照正文宽放、比例不变、比显示的大三倍，连流程图；名称和数都念得出来', () => {
    const { list, charts } = drawn(ALL, { c1: 500 }), made = exportWord(more(ALL, { charts, heights: { c1: 500 } })), { body, paras, files } = word(made.bytes)
    expect([made.notes, list.length, list[0]!.width, list[0]!.height]).toEqual([[], 4, 672, 526])
    expect(all(body, 'wp:extent').map(e => [Math.round(Number(e.attrs.cx) / 9525), Math.round(Number(e.attrs.cy) / 9525)])).toEqual(list.map(c => [Math.round(c.width), Math.round(c.height)]))
    expect(all(body, 'wp:docPr').map(d => d.attrs.descr!.slice(0, 5))).toEqual(['柱状图：苹', '折线图。甲', '饼图：占比', '流程图：收'])
    expect([paras.map(words), paras.some(p => styleOf(p) === 'Code'), [...files.keys()].filter(n => n.startsWith('word/media/')).length]).toEqual([['前一段', '', '中间', '', '', '', '后一段'], false, 4])
    for (const c of list) { expect(c.svg).toMatch(/^<svg [^>]*width="[\d.]+" height="[\d.]+"/); expect(c.svg).not.toMatch(/class="(?!node)|var\(|NaN/) } // 颜色都写死在里面
    expect(list[0]!.svg).toContain('>示例数据</text>'); expect(list[0]!.svg).toContain('>单位：斤</text>'); expect(list[1]!.svg).toContain('>数据来源：门店日报</text>')
  })
  it('Word：送来的对不上（正文又改过、高度变了）、不是 PNG 的，照原文放并说有几处；一样的图只要一份', () => {
    const { charts } = drawn(ALL), late = exportWord(more(ALL.replace('12000', '13000'), { charts })); expect(late.notes).toEqual(['有 1 处图表画不出来，放的是它的描述']); expect(word(late.bytes).paras.map(words).join()).toContain('13000')
    expect(exportWord(more(ALL, { charts, heights: { c1: 400 } })).notes).toEqual(['有 1 处图表画不出来，放的是它的描述']); expect(exportWord(more(fence('chart', BAR), { charts: new Map([...charts.keys()].map(k => [k, Buffer.from('<svg/>')])) })).notes.length).toBe(1)
    expect(chartsFor([fence('chart', BAR), fence('chart', BAR)].join('\n\n')).length).toBe(1); expect(chartToDraw('chart', BAR, { constructor: 1 } as never)!.height).toBe(chartToDraw('chart', BAR)!.height)
  })
  it('Markdown：数据图换成表格，标题和来源留着；流程图和别的字一个不动；没有图表的一个字节不变', () => {
    const made = exportMarkdown(more(ALL)).bytes.toString('utf8')
    expect(made).toBe(['前一段', '**苹果\\|卖得\\*最多\\***', '| 名称 | 销量（斤） |\n|---|---:|\n| 苹果 | 12,000 |\n| 香蕉 |  |', '示例数据', '中间', '| 名称 | 甲 | 乙 |\n|---|---:|---:|\n| 一月 | 1 | 3 |\n| 二月 | 2.5 | 4 |', '数据来源：门店日报', '**占比**', '| 名称 | 数值 |\n|---|---:|\n| 甲 | 60 |\n| 乙 | 40 |', FLOW, '后一段'].join('\n\n'))
    expect(readMarkdown(made).filter(b => b.kind === 'table').map(b => b.kind === 'table' && b.rows.length)).toEqual([3, 3, 3])
    const crlf = '甲\r\n' + fence('chart', LINE).replace(/\n/g, '\r\n') + '\r\n乙\r\n'; expect(exportMarkdown(more(crlf)).bytes.toString('utf8')).toBe('甲\r\n\r\n| 名称 | 甲 | 乙 |\r\n|---|---:|---:|\r\n| 一月 | 1 | 3 |\r\n| 二月 | 2.5 | 4 |\r\n\r\n数据来源：门店日报\r\n\r\n乙\r\n')
    expect(readMarkdown(exportMarkdown(more('- 甲\n\n  ' + fence('chart', LINE).replace(/\n/g, '\n  '))).bytes.toString('utf8'))).toMatchObject([{ kind: 'list', items: [[{ kind: 'p' }, { kind: 'table' }, { kind: 'p' }]] }])
    for (const same of [FULL, '```md\n~~~\n~~~\n```\n', '````md\n' + fence('chart', BAR) + '\n````', '```\n没关', 'a\r\nb\n\n', '']) expect(exportMarkdown(more(same, { pictures: new Map() })).bytes.toString('utf8')).toBe(same)
  })
  it('纯文本：标题、单位、几行几列的数、来源；原文不带', () => {
    expect(exportText(more([fence('chart', BAR), fence('chart', LINE)].join('\n\n'))).bytes.toString('utf8')).toBe('\ufeff[图表：苹果|卖得*最多*]\r\n单位：斤\r\n名称\t销量\r\n苹果\t12,000\r\n香蕉\t\r\n示例数据\r\n\r\n[图表]\r\n名称\t甲\t乙\r\n一月\t1\t3\r\n二月\t2.5\t4\r\n数据来源：门店日报\r\n')
  })
  it('HTML：他拖过的高度带上，没拖过的照默认', () => {
    const high = (heights?: object) => /viewBox="0 0 672 ([\d.]+)"/.exec(exportHtml(more(fence('chart', BAR), { heights })).bytes.toString('utf8'))![1]
    expect([high(), high({ c1: 500 }), high({ c9: 500 })]).toEqual(['336', '526', '336'])
  })
  it('流程图的框装得下里面的字：网页里的、转图片用的都是', () => {
    const chars = (t: string) => [...t.replace(/&\w+;/g, '<')].reduce((n, c) => n + (c > '\u2e7f' ? 14 : 5), 0)
    for (const t of [exportHtml(more(FLOW)).bytes.toString('utf8'), chartsFor(FLOW)[0]!.svg]) {
      const nodes = [...t.matchAll(/<g class="node">(?:<rect [^>]*?width="([\d.]+)"[^>]*>|<path d="M([\d.]+) [\d.]+L([\d.]+)[^>]*>)((?:<text [^>]*>[^<]*<\/text>)+)/g)]
      expect(nodes.length).toBe(4)
      for (const n of nodes) { const wide = n[1] ? Number(n[1]) : 2 * (Number(n[3]) - Number(n[2])); for (const l of n[4]!.matchAll(/>([^<]+)</g)) expect([l[1], wide >= chars(l[1]!) + 10]).toEqual([l[1], true]) }
    }
  })
  it('数据坏了的一张：每种格式都照原文放、都说有几处，别的图照样画', () => {
    const m = [fence('chart', BAD), fence('chart', BAR)].join('\n\n'), { list, charts } = drawn(m), said = ['有 1 处图表画不出来，放的是它的描述']
    expect(list.length).toBe(1)
    for (const make of [exportWord, exportMarkdown, exportHtml, exportText]) { const made = make(more(m, { charts })); expect([make.name, made.notes]).toEqual([make.name, said]); if (make !== exportWord) expect(made.bytes.toString('utf8').replace(/&quot;/g, '"')).toContain(BAD) }
    const { paras } = word(exportWord(more(m, { charts })).bytes); expect(paras.map(p => [styleOf(p), words(p)])).toEqual([['Code', BAD], ['', '']])
  })
})
