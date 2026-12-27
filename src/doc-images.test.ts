/** 文档里的图片（doc-images.ts、doc-layout.ts 的 images、client.js 的 figureOf 一截）：认图、说明的写法、拆块、宽度怎么记。存、放、导出接在一起的在 docs.test.ts。 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lookAt } from './doc-images.js'
import { IMAGES_KEPT, imageWidthsIn, readImages, saveImages, saveTables } from './doc-layout.js'
import { captionOf } from './docs.js'
import { picturesOf, readMarkdown } from './markdown.js'

const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8'), between = (from: string, to: string): string => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
const code = between('// DRAFT_TEXT begin', '// DRAFT_TEXT end') + between('// TABLE_TEXT begin', '// TABLE_TEXT end') + between('// PAPER_TEXT begin', '// PAPER_TEXT end'), names = [...code.matchAll(/^    (?:const|let|(?:async )?function) (\w+)/gm)].map(m => m[1])
const { cutPaper, figureOf, figureAlt, figureWords, readFigure, writeFigure, countFigures } = new Function(code + '; return {' + [...names, 'figureAlt', 'writeFigure'].join(',') + '}')() as Record<string, any>
const makeFigureBook = new Function('return ' + between('function makeFigureBook(', '    /** 正文里的一行 ↔ 一张图'))() as (current: () => object[], send: (body: any) => Promise<any>, said: (why: string) => void) => any

const bytes = (...parts: Array<string | number[]>): Buffer => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))
const u32 = (n: number): number[] => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255], pad = (n: number): number[] => Array(n).fill(0)
const png = (w: number, h: number, salt = 0): Buffer => bytes([0x89], 'PNG\r\n\x1a\n', u32(13), 'IHDR', u32(w), u32(h), [8, 2, 0, 0, 0], [salt])
const jpeg = (turn?: number): Buffer => bytes([0xff, 0xd8], turn ? [0xff, 0xe1, 0, 34, ...Buffer.from('Exif\0\0MM'), 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0] : [], [0xff, 0xc0, 0, 17, 8, 0, 200, 1, 0x2c, 3], pad(20))

describe('认图', () => {
  it('看字节认，不看后缀；大小都对；Word 放不了的、手机拍的靠记号转正的，记下来导出前要转', () => {
    expect(lookAt(png(1200, 700))).toEqual({ ext: 'png', w: 1200, h: 700 }); expect(lookAt(jpeg())).toEqual({ ext: 'jpg', w: 300, h: 200 })
    expect(lookAt(jpeg(6))).toEqual({ ext: 'jpg', w: 200, h: 300, png: true }); expect(lookAt(jpeg(3))).toEqual({ ext: 'jpg', w: 300, h: 200, png: true }); expect(lookAt(jpeg(1))).toEqual({ ext: 'jpg', w: 300, h: 200 })
    expect(lookAt(bytes('RIFF', pad(4), 'WEBPVP8X', pad(8), [0x8f, 1, 0, 0x2b, 1, 0], pad(8)))).toEqual({ ext: 'webp', w: 400, h: 300, png: true })
    expect(lookAt(bytes('RIFF', pad(4), 'WEBPVP8L', pad(4), [0x2f, 0x8f, 0xc1, 0x4a, 0], pad(12)))).toEqual({ ext: 'webp', w: 400, h: 300, png: true })
    expect(lookAt(bytes('RIFF', pad(4), 'WEBPVP8 ', pad(10), [0x90, 1, 0x2c, 1], pad(8)))).toEqual({ ext: 'webp', w: 400, h: 300, png: true })
    expect(lookAt(bytes(pad(4), 'ftypavif', pad(20), 'ispe', pad(4), u32(64), u32(48), 'ispe', pad(4), u32(800), u32(600), pad(8)))).toEqual({ ext: 'avif', w: 800, h: 600, png: true })
    expect(lookAt(bytes([0, 0, 1, 0, 1, 0, 32, 0], pad(20)))).toEqual({ ext: 'ico', w: 32, h: 256, png: true })
  })
  it('SVG：写了宽高的、只有 viewBox 的、什么都没写的；前面有说明、声明的也认；提到 svg 的网页、文字不算', () => {
    const svg = (s: string) => { const got = lookAt(Buffer.from(s)); return got && [got.ext, got.w, got.h] }
    expect(svg('<svg xmlns="x" width="400px" height="300">')).toEqual(['svg', 400, 300]); expect(svg('<?xml version="1.0"?>\n<!-- a -->\n<svg viewBox="0 0 800 600">')).toEqual(['svg', 800, 600]); expect(svg('<svg width="400" viewBox="0 0 800 600">')).toEqual(['svg', 400, 300]); expect(svg('<svg>')).toEqual(['svg', 300, 150]); expect(svg('<svg width="100%" height="100%" viewBox="0 0 40 20">')).toEqual(['svg', 40, 20])
    for (const t of ['<html><svg width="1" height="1"></svg></html>', '说说 <svg> 怎么写', '%PDF-1.4 ' + 'x'.repeat(60), '']) expect(lookAt(Buffer.from(t))).toBeUndefined()
  })
})

describe('说明写在方括号里', () => {
  it('写出去再读回来还是同样的字，界面、后台、导出三处一样', () => {
    for (const words of ['一只猫', '甲 [乙] 丙', '*星* **粗** `码` <b>', 'a\\b', '路径 C:\\图\\[1]', '图 1：先后 (旧)', '&amp; 和 &', '结尾\\', '']) {
      const alt = figureAlt(words), line = `![${alt}](images/a.png)`
      expect(alt, words).toBe(captionOf(words)); expect(figureOf(line), words).toEqual({ src: 'images/a.png', to: 'images/a.png', alt: words }); expect(readMarkdown(line), words).toEqual([{ kind: 'figure', src: 'images/a.png', alt: words }])
    }
    expect(figureWords('**粗**的 `字`')).toBe('粗的 字')
  })
  it('只认单独一行、写相对路径的；网上的、盘符、绝对路径、带题目的、和字在同一行的都不是', () => {
    for (const t of ['![](images/a.png)', '  ![图](<a b.png>)  ', '![图](../图/甲.png)', '![图](%E5%9B%BE.png)']) expect([t, Boolean(figureOf(t))]).toEqual([t, true])
    for (const t of ['![图](https://a.com/b.png)', '![图](C:\\a.png)', '![图](/a.png)', '![图](//a/b.png)', '![图](\\\\a\\b.png)', '![图](data:image/png;base64,xx)', '看 ![图](a.png)', '![图](a.png) 后', '![图](a.png "题")', '- ![图](a.png)', '![图](#a)', '![图]()', '![图](a.png']) expect([t, figureOf(t)]).toEqual([t, null])
  })
  it('没改过说明的照抄原来那一行；改了只重写这一行；拿掉就是空的', () => {
    const f = readFigure('![**旧**](<a b.png>)  '); expect(writeFigure(f)).toBe('![**旧**](<a b.png>)  '); expect(writeFigure({ ...f, alt: '新[1]', raw: undefined })).toBe('![新\\[1\\]](<a b.png>)'); expect(writeFigure({ ...f, to: '' })).toBe('')
  })
})

describe('拆开', () => {
  const show = (text: string) => cutPaper(text).parts.map((p: any) => (p.figure ? '图' : p.table ? '表' : p.raw ? '原' : '字') + ':' + p.src.replace(/\n/g, '⏎'))
  it('单独一行的图是一块，段落下面不空行直接跟着的也拆出来；列表、代码里的不拆；拼回去还是原文', () => {
    expect(show('前\n\n![图](images/a.png)\n\n后')).toEqual(['字:前', '图:![图](images/a.png)', '字:后']); expect(show('前\n![图](images/a.png)\n后')).toEqual(['字:前', '图:![图](images/a.png)', '字:后'])
    expect(show('- 甲\n![图](a.png)')).toEqual(['原:- 甲⏎![图](a.png)']); expect(show('```\n![图](a.png)\n```')).toEqual(['原:```⏎![图](a.png)⏎```']); expect(show('![a](a.png)\n![b](b.png)')).toEqual(['图:![a](a.png)', '图:![b](b.png)'])
    for (const t of ['![a](a.png)', '\n\n![a](a.png)\n\n\n', 'x\n![a](a.png)  \n\n| a | b |\n|---|---|\n| 1 | 2 |', '## 标题\n![a](a.png)\n1. 一']) { const c = cutPaper(t); expect(c.parts.map((p: any) => p.gap + p.src).join('') + c.tail, t).toBe(t) }
  })
  it('同一个文件是从上到下第几次出现，界面和导出数得一样：夹在列表、引用、表格里的也数', () => {
    const text = '![](a.png)\n\n- 列表 ![x](a.png)\n\n| 图 | b |\n|---|---|\n| ![y](a.png) | 1 |\n\n![](b.png)\n\n![说\\]明](a.png)', { parts } = cutPaper(text)
    countFigures(parts); expect(parts.filter((p: any) => p.figure).map((p: any) => [p.figure.src, p.figure.nth])).toEqual([['a.png', 0], ['b.png', 0], ['a.png', 3]]); expect(picturesOf(readMarkdown(text)).filter(s => s === 'a.png')).toHaveLength(4)
  })
})

describe('多宽', () => {
  let dir = ''
  beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'tercet-dsh-images-')), 'd') }); afterEach(() => { rmSync(join(dir, '..'), { recursive: true, force: true }) })
  const disk = () => JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8'))
  it('和列宽存在同一个文件，谁也不碰谁；只换点了名的；都回到默认就不留文件；样子不对的不要', async () => {
    const table = { id: 't1', cols: 2, keys: ['a1'], under: '' }
    await saveTables(dir, [table], { t1: [100, 200] }); await saveImages(dir, { 'images/a.png': [420, null] }); expect(disk()).toEqual({ v: 1, tables: [{ ...table, widths: [100, 200] }], images: { 'images/a.png': [420] } })
    await saveImages(dir, { 'images/b.png': [null, 300] }); await saveTables(dir, [table], { t1: null }); expect(disk()).toEqual({ v: 1, images: { 'images/a.png': [420], 'images/b.png': [null, 300] } })
    await saveImages(dir, { 'images/a.png': [], 'images/b.png': 'x' }); expect(existsSync(join(dir, 'layout.json'))).toBe(false); await saveImages(dir, { a: [0, 5.5, '9', 99999] }); expect(await readImages(dir)).toEqual({})
    for (const x of [null, undefined, [1], 'x']) expect(await saveImages(dir, x)).toEqual({ images: {} }); expect(() => saveImages(undefined, {})).toThrow('找不到这一项')
  })
  it('最多记 ' + IMAGES_KEPT + ' 张；导出时照第几次出现对上', async () => {
    await saveImages(dir, Object.fromEntries(Array.from({ length: IMAGES_KEPT + 5 }, (_, i) => ['i' + i, [100]]))); expect(Object.keys(await readImages(dir))).toHaveLength(IMAGES_KEPT)
    await saveImages(dir, { 'a.png': [null, 300] }); expect(await imageWidthsIn(dir, '![](a.png)\n\n![](b.png)\n\n![](a.png)')).toEqual([undefined, undefined, 300])
  })
  it('界面这边：拖了才送，只送那一张；正文里没了的不动它；取的时候又动过的，旧的不用；没送成的再送', async () => {
    const figure = (src: string, nth: number, width: number | null = null): any => ({ src, nth, doc: { text: 'x', hint: '', blocks: { width }, say: () => undefined } }), sent: any[] = []; let now = [figure('a', 0), figure('b', 0), figure('a', 1)], ok = true
    const book = makeFigureBook(() => now, async (body) => { sent.push(body.widths); return ok ? { ok, body: {} } : { ok, status: 0, body: {} } }, () => undefined), wait = (ms = 30) => new Promise(r => setTimeout(r, ms))
    book.take({ b: [500] }, book.mark()); expect(now[1].doc.blocks.width).toBe(500); book.sync(); await wait(); expect(sent).toEqual([])
    now[2].doc.blocks.width = 200; book.sync(); expect(book.left()).toEqual({ widths: { a: [null, 200] } }); await wait(); expect(sent).toEqual([{ a: [null, 200] }]); expect(book.left()).toBeNull(); expect(book.width({ src: 'a', nth: 1 })).toBe(200)
    const at = book.mark(); now[1].doc.blocks.width = 100; book.sync(); book.take({ b: [500] }, at); expect(now[1].doc.blocks.width).toBe(100); await wait()
    now = [now[1]]; book.sync(); await wait(); expect(sent.slice(2)).toEqual([]); expect(book.width({ src: 'a', nth: 1 })).toBe(200)
    ok = false; now[0].doc.blocks.width = 90; book.sync(); await wait(); expect(book.left()).toEqual({ widths: { b: [90] } })
  })
})
