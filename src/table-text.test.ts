/** 文档里的表格（client.js 的 TABLE_TEXT、makeTableBook、cellDoc）：读写一段 Markdown 表格、改格子、增删移动行列、列宽怎么算、每张表的稳定编号怎么认。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { saveTables, widthsIn } from './doc-layout.js'

const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8'), between = (from: string, to: string) => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
const code = between('// DRAFT_TEXT begin', '// DRAFT_TEXT end') + between('// TABLE_TEXT begin', '// TABLE_TEXT end') + between('// PAPER_TEXT begin', '// PAPER_TEXT end') + between('    const DRAFT_FULL = ', '    // ---------- 大页面里直接改：手上的那一份') + between('    const sooner = ', '    /**\n     * 只认上面那几种格式的编辑框')
const names = [...code.matchAll(/^    (?:const|let|(?:async )?function) (\w+)/gm)].map(m => m[1])
const T = new Function('postJson', 'draftFeeds', 'tellFeed', code + '; return {' + names.join(',') + '}')(async () => ({ ok: true, status: 200, body: {} }), new Map(), () => undefined) as Record<string, any>
const { readTable, writeTable, tableAt, tableCells, setCell, addRow, addColumn, dropRow, dropColumn, moveRow, moveColumn, fillTable, tableOfGrid, gridOfText, readCell, writeCell, cellKnows, tidyCell, fitWidths, scaleWidths, slideWidths, fitColumn, tablePrint, matchTables, cutPaper, makeTableBook, tableWay, cellDoc, makeDraft, wordsOf, blockOf } = T
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0), cells = (t: any) => t.rows.map((r: any) => r.cells)
const DOC = '| 甲 | 乙 | 丙 |\n|:--|:-:|--:|\n| 1 | **二** | [三](https://a.com) |\n| a\\|b | `x\\|y` |  |'

describe('读和写', () => {
  it('没动过的整张照抄：各种写法读进来再写出去一个字都不差', () => {
    for (const t of [DOC, '甲 | 乙\n--- | ---\n1 | 2', '| a |\n|---|', '|a|b|\n|-|-|\n|1|\n|1|2|3|', '  | a | b |  \n  |---|---|\n  | 1 | 2 |', '| a | b |\n| :---: | - |\n| `|` | \\\\|']) expect(writeTable(readTable(t)), t).toBe(t)
    expect(readTable(DOC)).toMatchObject({ aligns: ['left', 'center', 'right'], widths: null }); expect(cells(readTable(DOC))).toEqual([['甲', '乙', '丙'], ['1', '**二**', '[三](https://a.com)'], ['a|b', '`x|y`', '']])
  })
  it('一行怎么分格：两头的竖线可有可无，转义的竖线是格子里的字，双反斜杠后面的竖线还是分格，<br> 是换行（代码里的不是）', () => {
    for (const [line, want] of [['| a | b |', ['a', 'b']], ['a | b', ['a', 'b']], ['|a||b|', ['a', '', 'b']], ['| a \\| b |', ['a | b']], ['| a \\\\| b |', ['a \\\\', 'b']], ['| 一 <br> 二<br/>三 |', ['一\n二\n三']], ['| `<br>` |', ['`<br>`']], ['|', []], ['| a', ['a']], ['| a |  |', ['a', '']]] as const) expect(tableCells(line), line).toEqual(want)
  })
  it('改一格只重写那一行；写进去的竖线、换行读回来还是原样（头尾的空行、空格不留），反斜杠挨着竖线也断不开', () => {
    const t = setCell(readTable(DOC), 1, 0, 'x|y\n第二行'), rows = writeTable(t).split('\n')
    expect(rows).toEqual(['| 甲 | 乙 | 丙 |', '|:--|:-:|--:|', '| x\\|y<br>第二行 | **二** | [三](https://a.com) |', '| a\\|b | `x\\|y` |  |'])
    for (const text of ['a|b', '|', '||', '一\n二', '\n一', '尾\\', 'C:\\目录\\', '`a|b`', '- 甲', '1. 甲', '# 甲', '**粗** 和 [链](u)', '']) expect(cells(readTable(writeTable(setCell(readTable(DOC), 2, 1, text))))[2], JSON.stringify(text)).toEqual(['a|b', text.trim(), ''])
    const odd = writeTable(setCell(readTable(DOC), 2, 1, 'a\\|b')); expect(cells(readTable(odd))[2]).toHaveLength(3); expect(cells(readTable(odd))[2][1]).toBe('a\\\\|b') // 单着的反斜杠也转义：格子没有从这里断开
  })
  it('比表头多出来的格子不显示，可是改了那一行也不丢；少的补成空的', () => {
    const t = readTable('| a | b |\n|---|---|\n| 1 | 2 | 三 |\n| 1 |'); expect(cells(t)).toEqual([['a', 'b'], ['1', '2'], ['1', '']])
    expect(writeTable(setCell(t, 1, 0, 'x'))).toContain('| x | 2 | 三 |')
  })
  it('认不认得出是一张表：表头和分隔那一行格数要一样；碰到空行、标题、列表、引用就完了；下划线标题、列表里的不是', () => {
    const at = (text: string, i = 0) => tableAt(text.split('\n'), i)
    expect(at(DOC)).toBe(4); expect(at('a | b\n--- | ---\n1\n\n后')).toBe(3); expect(at('| a |\n|---|\n# 题')).toBe(2); expect(at('| a |\n|---|\n- x')).toBe(2); expect(at('| a |\n|---|\n> x')).toBe(2)
    for (const t of ['| a | b |\n|---|', 'a\n---', '- a | b\n--- | ---', '    | a |\n|---|', '| a |', '| a |\n| b |', '# a | b\n---|---']) expect([t, at(t)]).toEqual([t, 0])
  })
  it('拆文档：表格单独一块，记着在哪个标题下面；段落下面不空行就跟着的也拆出来；拼回去一个字不差', () => {
    const doc = '# 题\n\n说明：\n| a | b |\n|---|---|\n| 1 | 2 |\n\n## 节\n\n' + DOC + '\n尾巴也是一行\n\n完', { parts, tail } = cutPaper(doc)
    expect(parts.map((p: any) => (p.table ? '表' : p.raw ? '原' : '字') + p.src.split('\n').length)).toEqual(['字3', '表3', '字1', '表5', '字1']); expect(parts.map((p: any) => p.gap + p.src).join('') + tail).toBe(doc)
    const [one, two] = parts.filter((p: any) => p.table).map((p: any) => p.table.under); expect(one && two && one !== two).toBe(true); expect(cutPaper('```\n' + DOC + '\n```').parts.some((p: any) => p.table)).toBe(false)
  })
})

describe('一格里的字', () => {
  it('认得全的（加粗、链接、代码、斜体、换行）能直接改，认不全的（图片、网址、公式、转义）改原文', () => {
    for (const t of ['普通', '**粗**后', '[链](https://a.com)', '`a|b`', '*斜*', '一\n**二**', '- 甲', '1. 甲', '5 * 3', '', 'a_b_c']) { expect([t, cellKnows(t)]).toEqual([t, true]); expect(writeCell(readCell(t))).toBe(t) }
    for (const t of ['![图](a.png)', 'https://a.com', '~~删~~', '$x$', '\\*', '``a`b``', '<b>粗</b>', '没关上 `']) expect([t, cellKnows(t)]).toEqual([t, false])
  })
  it('格子里永远只有一段：贴进来的几段接成几行；刚打完的“**”当场变粗，光标跟着字走；还在打的粗体不动', () => {
    const p = (t: string, b = false) => blockOf('p', [{ t, b }]), show = (r: any) => [r.blocks.map((b: any) => b.text.map((x: any) => x.b ? '[' + x.t + ']' : x.t).join('')), r.at]
    expect(show(tidyCell([p('一'), blockOf('ul', [{ t: '二', b: false }])], { i: 1, o: 1 }))).toEqual([['一\n二'], { i: 0, o: 3 }]); expect(show(tidyCell([p('说**重**')], { i: 0, o: 6 }))).toEqual([['说[重]'], { i: 0, o: 2 }])
    expect(show(tidyCell([p('重 ', true)], { i: 0, o: 2 }))).toEqual([['[重 ]'], { i: 0, o: 2 }]); expect(show(tidyCell([p('**重**')], { i: 0, o: 5 }, true))).toEqual([['**重**'], { i: 0, o: 5 }])
  })
})

describe('行和列', () => {
  const t = readTable('| 甲 | 乙 |\n|:--|--:|\n| 1 | 2 |\n| 3 | 4 |'), wide = { ...t, widths: [100, 200] }
  it('加、删、移：靠哪边、列宽都跟着；写出来还是标准的表格', () => {
    expect(writeTable(addColumn(t))).toBe('| 甲 | 乙 |  |\n|:---|---:|---|\n| 1 | 2 |  |\n| 3 | 4 |  |'); expect(addColumn(wide).widths).toEqual([100, 200, 120]); expect(addColumn(t).widths).toBeNull(); expect(writeTable(addRow(t)).split('\n').at(-1)).toBe('|  |  |')
    expect(writeTable(moveColumn(wide, 0, 1))).toBe('| 乙 | 甲 |\n|---:|:---|\n| 2 | 1 |\n| 4 | 3 |'); expect(moveColumn(wide, 0, 1).widths).toEqual([200, 100]); expect(dropColumn(wide, 0)).toMatchObject({ aligns: ['right'], widths: [200] })
    expect(writeTable(moveRow(t, 2, 1)).split('\n').slice(2)).toEqual(['| 3 | 4 |', '| 1 | 2 |']); expect(cells(dropRow(t, 1))).toEqual([['甲', '乙'], ['3', '4']])
  })
  it('删掉表头，下一行变成表头，格数补齐；最后一行也删了，这一块就没有字了', () => {
    const short = readTable('| a | b |\n|---|---|\n| 1 |'), next = writeTable(dropRow(short, 0)); expect(next).toBe('| 1 |  |\n|---|---|'); expect(tableAt(next.split('\n'), 0)).toBe(2)
    expect(writeTable(dropRow(dropRow(short, 0), 0))).toBe(''); expect(writeTable({ ...t, rows: [] })).toBe('')
  })
  it('贴一块格子：从光标那一格起填，放不下的往外加行加列；原来别的格子不动', () => {
    const next = fillTable(wide, 2, 1, [['x', 'y'], ['z']]); expect(cells(next)).toEqual([['甲', '乙', ''], ['1', '2', ''], ['3', 'x', 'y'], ['', 'z', '']]); expect(next.widths).toEqual([100, 200, 120])
    expect(writeTable(tableOfGrid([['品', '价'], ['笔']]))).toBe('| 品 | 价 |\n|---|---|\n| 笔 |  |')
  })
  it('Excel 的纯文字：制表符分格，双引号里的换行、制表符、引号都是字；没有制表符的不算一块格子', () => {
    expect(gridOfText('a\tb\r\n1\t2\r\n')).toEqual([['a', 'b'], ['1', '2']]); expect(gridOfText('"一\n二"\t"引""号"\n\t尾')).toEqual([['一\n二', '引"号'], ['', '尾']]); expect(gridOfText('5"\t3')).toEqual([['5"', '3']]); expect(gridOfText('一段\n两行')).toBeNull()
  })
})

describe('列宽', () => {
  it('默认：放得下按比例撑满正文栏；放不下短的照自己的宽，只压长的；还放不下就往外伸，差一点点的不为它滚', () => {
    expect(fitWidths([65, 133, 110], 672, 850)).toEqual([142, 290, 240])
    const three = fitWidths([200, 100, 900], 672, 850); expect(three).toEqual([200, 100, 372]); const two = fitWidths([100, 600, 700], 672, 850); expect(two).toEqual([100, 286, 286])
    expect(sum(fitWidths(Array(8).fill(300), 672, 720))).toBe(960); expect(sum(fitWidths(Array(7).fill(300), 672, 820))).toBe(820); expect(fitWidths([10], 672, 850)).toEqual([672]); expect(fitWidths([20, 20], 90, 90)).toEqual([60, 60])
  })
  it('拖右边缘：各列按比例，加起来正好是总宽；窄到 60 的停住，剩下的别的列分；来回拖不走样', () => {
    expect(scaleWidths([339, 307, 206], 753)).toEqual([300, 271, 182]); expect(scaleWidths([339, 307, 206], 852)).toEqual([339, 307, 206]); expect(scaleWidths([70, 600], 300)).toEqual([60, 240]); expect(scaleWidths([100, 100, 100], 10)).toEqual([60, 60, 60])
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }
    for (let k = 0; k < 3000; k++) { const from = Array.from({ length: 1 + rnd(9) }, () => 60 + rnd(500)), total = rnd(2500), out: number[] = scaleWidths(from, total); expect(sum(out)).toBe(Math.max(total, from.length * 60)); expect(out.every(w => Number.isInteger(w) && w >= 60)).toBe(true) }
  })
  it('拖两列之间：只动这两列，总宽不变，两边都不窄于 60；双击：正好放下内容，不把整张表撑到外面去', () => {
    expect(slideWidths([200, 200, 100], 0, 35)).toEqual([235, 165, 100]); expect(slideWidths([200, 200, 100], 0, 999)).toEqual([340, 60, 100]); expect(slideWidths([200, 200, 100], 1, -999)).toEqual([200, 60, 240])
    expect(fitColumn([238, 146, 187], 0, 377, 850)).toEqual([377, 146, 187]); expect(fitColumn([238, 146, 187], 0, 900, 700)).toEqual([367, 146, 187]); expect(fitColumn([238, 146], 0, 20, 700)).toEqual([60, 146]); expect(fitColumn([500, 500], 0, 900, 700)).toEqual([500, 500])
  })
})

describe('稳定编号', () => {
  const seen = (md: string, more: object = {}) => ({ ...tablePrint(readTable(md)), under: 'h', at: 0, ...more }), who = (had: any[], now: any[]) => { const found = matchTables(had, now); return now.map(n => found.get(n)?.id ?? '新') }
  const A = '| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |', B = '| 名 | 价 |\n|---|---|\n| 笔 | 5 |\n| 纸 | 6 |'
  const had = [{ id: 'a', ...seen(A) }, { id: 'b', ...seen(B, { at: 1 }) }]
  it('别的段落怎么改都对得上：换了先后、前面插进一张、挪到别的标题下面', () => {
    expect(who(had, [seen(B), seen(A, { at: 1 })])).toEqual(['b', 'a']); expect(who(had, [seen('| x | y |\n|---|---|\n| 0 | 0 |'), seen(A, { at: 1 }), seen(B, { at: 2, under: 'z' })])).toEqual(['新', 'a', 'b'])
  })
  it('改了几格、加了几行、换了表头的字，还是它；整张重写、列数没变，在原来的地方也还是它', () => {
    expect(who(had, [seen(A.replace('4', '5') + '\n| 5 | 6 |'), seen(B.replace('名 | 价', '品名 | 单价'), { at: 1 })])).toEqual(['a', 'b']); expect(who(had, [seen('| 新 | 的 |\n|---|---|\n| 7 | 8 |'), seen(B, { at: 1 })])).toEqual(['a', 'b'])
  })
  it('列数变了就不是它了；删掉的那张，宽度不会跑到别的表上；一模一样的两张按先后认', () => {
    expect(who(had, [seen('| 甲 | 乙 | 丙 |\n|---|---|---|\n| 1 | 2 | 3 |'), seen(B, { at: 1 })])).toEqual(['新', 'b']); expect(who(had, [seen(B)])).toEqual(['b']); expect(who([{ id: 'a', ...seen(A) }, { id: 'a2', ...seen(A, { at: 1 }) }], [seen(A), seen(A, { at: 1 })])).toEqual(['a', 'a2'])
  })
  it('已经不在了的只认字：恢复旧版认得回来，新加的表不会顶着它的宽度', () => {
    const gone = [{ id: 'a', ...seen(A, { at: -1 }), gone: true }]; expect(who(gone, [seen(A)])).toEqual(['a']); expect(who(gone, [seen('| 新 | 的 |\n|---|---|\n| 7 | 8 |')])).toEqual(['新'])
  })
})

describe('导出认表头', () => {
  it('后台照表头认是哪一张，和界面记下的指纹一样：转义的竖线、换行、代码、两头没有竖线、空的一格', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tercet-dsh-heads-'))
    try {
      for (const head of ['| 甲 | 乙 |', '甲 | 乙', '|甲|乙|', '| 甲\\|一 | `a\\|b` |', '| 第一行<br>第二行 | 一 <br/> 二 |', '| `<br>` | **粗** |', '|  | 乙 |', '| [链](https://a.com) | 😀 |', '|  甲  |  乙  |  ']) {
        const md = head + '\n|---|---|\n| 1 | 2 |', t = { id: 't1', under: '', ...tablePrint(readTable(md)) }; await saveTables(dir, [t], { t1: [100, 200] }); expect([head, await widthsIn(dir, '前面\n\n' + md + '\n\n| 别的 | 表 |\n|---|---|')]).toEqual([head, [[100, 200], undefined]])
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('存列宽、一格怎么改整张表', () => {
  const way = { limit: 60000, full: '满', deep: {}, save: async () => ({ ok: true, status: 200, body: {} }), hold: () => undefined }
  const docOf = (md: string, widths: number[] | null = null) => makeDraft('d', md, 's', tableWay(way, () => widths))
  function book() {
    const sent: any[] = [], docs: any[] = [], said: string[] = []; let answer: any = { ok: true, status: 200, body: {} }
    const b = makeTableBook(() => docs, async (body: any) => { sent.push(JSON.parse(JSON.stringify(body))); return answer }, (why: string) => said.push(why))
    return { b, sent, docs, said, answer: (r: object) => { answer = r }, open: (md: string) => { const [id] = b.seat([{ src: md, under: 'h' }]), doc = makeDraft('d', md, 's', tableWay(way, (cols: number) => b.widths(id, cols))); doc.views.add(b.sync); docs.splice(0, 9, { id, under: 'h', doc }); b.sync(); return { seat: { id, widths: doc.blocks.widths }, doc } } }
  }
  const A = '| 甲 | 乙 |\n|---|---|\n| 1 | 2 |'
  it('没调过宽的一次都不存；拖完马上存，只点名调过的那一张；字变了跟着记，撤销回默认的也存', async () => {
    vi.useFakeTimers()
    try {
      const x = book(), { seat, doc } = x.open(A); doc.change(setCell(doc.blocks, 1, 0, 'x'), { kind: '' }); await vi.advanceTimersByTimeAsync(5000); expect(x.sent).toEqual([])
      doc.change({ ...doc.blocks, widths: [100, 200] }, { kind: '' }); await vi.advanceTimersByTimeAsync(1); expect(x.sent).toHaveLength(1); expect(x.sent[0]).toMatchObject({ tables: [{ id: seat.id, cols: 2, under: 'h' }], widths: { [seat.id]: [100, 200] } }); expect(x.sent[0].tables[0].widths).toBeUndefined()
      doc.change(setCell(doc.blocks, 1, 0, 'xy'), { kind: '' }); await vi.advanceTimersByTimeAsync(2500); expect(x.sent).toHaveLength(1); await vi.advanceTimersByTimeAsync(1000); expect(x.sent).toHaveLength(2); expect(x.sent[1].widths).toEqual({}); expect(x.sent[1].tables[0].keys).not.toEqual(x.sent[0].tables[0].keys)
      doc.step(true); doc.step(true); await vi.advanceTimersByTimeAsync(1); expect(x.sent.at(-1).widths).toEqual({ [seat.id]: null }); expect(doc.blocks.widths).toBeNull(); expect(x.b.left()).toBeNull()
    } finally { vi.useRealTimers() }
  })
  it('连不上的自己再存；后台不肯的说一声、不一直试；取回来的那一刻这边又动过的，不用旧的', async () => {
    vi.useFakeTimers()
    try {
      const x = book(), { seat, doc } = x.open(A); x.answer({ ok: false, status: 0, body: {} }); const before = x.b.mark(); doc.change({ ...doc.blocks, widths: [100, 200] }, { kind: '' }); expect(x.b.left()).toMatchObject({ widths: { [seat.id]: [100, 200] } })
      x.b.take([{ id: seat.id, cols: 2, keys: [], under: '', widths: [70, 70] }], before); expect(doc.blocks.widths).toEqual([100, 200])
      await vi.advanceTimersByTimeAsync(10); x.answer({ ok: true, status: 200, body: {} }); await vi.advanceTimersByTimeAsync(4100); expect(x.sent).toHaveLength(2); expect(x.b.left()).toBeNull()
      x.answer({ ok: false, status: 400, body: { error: '找不到这一项' } }); doc.change({ ...doc.blocks, widths: [90, 200] }, { kind: '' }); await vi.advanceTimersByTimeAsync(20000); expect(x.said).toEqual(['找不到这一项']); expect(x.sent).toHaveLength(3)
      // 导出之前：还没存的现在就存，存好了才往下走；没有要存的不多发
      x.answer({ ok: true, status: 200, body: {} }); doc.change({ ...doc.blocks, widths: [80, 200] }, { kind: '' }); await x.b.flush(); expect(x.sent).toHaveLength(4); expect(x.b.left()).toBeNull(); await x.b.flush(); expect(x.sent).toHaveLength(4)
      // 别的窗口里调过：这边没有没存的，就跟着换
      const y = book(), o = y.open(A); y.b.take([{ id: o.seat.id, cols: 2, keys: tablePrint(readTable(A)).keys, under: 'h', widths: [70, 80] }], y.b.mark()); expect(o.doc.blocks.widths).toEqual([70, 80])
    } finally { vi.useRealTimers() }
  })
  it('下次打开认得回来；表没了先留着，恢复了宽度还在；列数变了回到默认', async () => {
    vi.useFakeTimers()
    try {
      const x = book(), { seat, doc } = x.open(A); doc.change({ ...doc.blocks, widths: [100, 200] }, { kind: '' }); await vi.advanceTimersByTimeAsync(5)
      expect(x.open(A.replace('2', '二') + '\n| 3 | 4 |').seat).toEqual({ id: seat.id, widths: [100, 200] })
      const other = x.open('| 甲 | 乙 | 丙 |\n|---|---|---|\n| 1 | 2 | 3 |').seat; expect(other.widths).toBeNull(); await vi.advanceTimersByTimeAsync(4000); expect(x.sent.at(-1).tables.map((t: any) => [t.id, t.gone])).toEqual([[other.id, undefined], [seat.id, true]])
      expect(x.open(A).seat).toEqual({ id: seat.id, widths: [100, 200] })
    } finally { vi.useRealTimers() }
  })
  it('格子里的改动记在整张表上：一份撤销；退到别的格子、退掉的是列宽，都说得清', () => {
    const doc = docOf(A), went: any[] = [], cell = (r: number, c: number, plain = false) => cellDoc(doc, r, c, plain, (to: any) => went.push(to && [to.r, to.c])), a = cell(1, 0), type = (d: any, t: string) => d.change([readCell(t)], { kind: 'type', was: { from: { i: 0, o: 1 }, to: { i: 0, o: 1 } } })
    expect(wordsOf(a.blocks[0].text)).toBe('1'); type(a, '**粗**'); expect(doc.text.split('\n')[2]).toBe('| **粗** | 2 |'); expect(a.blocks[0].text).toEqual([{ t: '粗', b: true }]); expect(a.blocks).toBe(a.blocks)
    const b = cell(1, 1); type(b, '二'); doc.change({ ...doc.blocks, widths: [90, 90] }, { kind: '', was: null }); expect(b.step(true, null)).toBeNull(); expect([doc.blocks.widths, went]).toEqual([null, []])
    expect(b.step(true, null)).toEqual({ from: { i: 0, o: 1 }, to: { i: 0, o: 1 } }); expect(wordsOf(b.blocks[0].text)).toBe('2'); expect(b.step(true, null)).toBeNull(); expect(went).toEqual([[1, 0]]); expect(doc.text).toBe(A); b.step(true, null); expect(went).toEqual([[1, 0], null])
    const raw = cell(1, 0, true); raw.change([blockOf('p', [{ t: '**x**', b: false }])], { kind: '' }); expect(doc.blocks.rows[1].cells[0]).toBe('**x**'); expect(raw.blocks[0].text[0].t).toBe('**x**')
  })
})
