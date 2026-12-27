/** 大页面里直接改的文档：拆开、拼回去、改一处别处不变（client.js 的 PAPER_TEXT）。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { bodyOf, carried, claimed, countOf as sectionsOf, current, filled, follow, holes, outlineOf, touched, type Outline } from './doc-outline.js'
import { SHOWN_TEXT_MAX } from './shown.js'

const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8'), between = (from: string, to: string) => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
const code = between('// DRAFT_TEXT begin', '// DRAFT_TEXT end') + between('// TABLE_TEXT begin', '// TABLE_TEXT end') + between('// PAPER_TEXT begin', '// PAPER_TEXT end') + between('// CHART_TEXT begin', '// CHART_TEXT end'), names = [...code.matchAll(/^    (?:const|let|(?:async )?function) (\w+)/gm)].map(m => m[1])
const { cutPaper, readPaper, writePaper, putDraft, splitDraft, joinBack, joinNext, breakDraft, boldDraft, tidyDraft, blockOf, sizeOf, wordsOf, markAt, PAPER_LIMIT, wordDiff, barePaper, joinPaper, paperSeeds, carryPaper, livePaper } = new Function(code + '; return {' + names.join(',') + '}')() as Record<string, any>
const deep = { settled: (b: object) => (paperSeeds as WeakMap<object, unknown>).has(b) }
type Part = { raw: boolean; gap: string; src: string; revise?: { id: string } }
const join_ = (c: { parts: Part[]; tail: string }) => c.parts.map(p => p.gap + p.src).join('') + c.tail
const show = (text: string, revises: object[] = []) => (cutPaper(text, revises).parts as Part[]).map(p => (p.revise ? '改' : p.raw ? '原' : '字') + ':' + p.src.replace(/\n/g, '⏎'))

const DOC = `# 迁移方案

### 一、结论
先搬数据，**再切流量**。
第二行接着写

- 要点一
- 要点二，见 [说明](https://a.com)
- 要点三
  - 里面一层

1. 第一步
2. 第二步

| 情况 | 结果 |
|---|---|
| a | b |

\`\`\`js
- 不是列表

# 不是标题
\`\`\`

> 引用的话
> 第二行

结尾一段  
有两个空格

---
尾巴 snake_case_name 和 5 * 3
`

describe('还没写的几节', () => {
  it('各占一块，摆在它该在的地方；拼回去还是原文；挨着的几节照先后；接缝两边不连成一片', () => {
    const text = '# 题\n\n一。\n\n二。\n\n| a |\n|---|\n| b |\n\n尾。', at = (w: string) => text.indexOf(w) + w.length, look = (c: any) => c.parts.map((p: any) => p.hole ? p.hole.id : p.src.replace(/\n+/g, '⏎'))
    const c = cutPaper(text, [], [{ id: 'x', at: 0 }, { id: 'a', at: at('一。') }, { id: 'b', at: at('一。') }, { id: 'c', at: at('| b |') }, { id: 'z', at: text.length }]); expect(look(c)).toEqual(['x', '# 题⏎一。', 'a', 'b', '二。', '| a |⏎|---|⏎| b |', 'c', '尾。', 'z']); expect(join_(c)).toBe(text)
    expect(look(cutPaper(text, [], [], [text.indexOf('二。')]))).toEqual(['# 题⏎一。', '二。', '| a |⏎|---|⏎| b |', '尾。']); expect(look(cutPaper('', [], [{ id: 'a', at: 0 }]))).toEqual(['a'])
  })
  it('位置跟着字走，和后台是同一个规矩', () => {
    let seed = 3; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 800; i++) {
      const rows = Array.from({ length: 2 + rnd(6) }, (_, k) => rnd(4) ? '段' + k + '。' : ''), was = rows.join('\n'), next = [...rows]
      for (let k = rnd(3); k >= 0; k--) { const j = rnd(next.length + 1); if (rnd(3) === 0) next.splice(j, 1); else if (rnd(2)) next.splice(j, 0, '加' + rnd(9), ''); else if (next[j]) next[j] += '改' }
      const now = next.join('\n'), ends = [...was.matchAll(/。/g)].map(m => m.index! + 1); for (const at of ends) expect([was, now, at, carryPaper(was, now, at)]).toEqual([was, now, at, carried(was, now, at)])
    }
  })
  it('一段的开头跟着这一段走：前面加了就往后挪', () => { const was = '甲\n\n乙\n\n丙'; for (const now of ['甲\n\n新\n\n乙\n\n丙', '甲\n\n乙\n\n丙', '乙\n\n丙', '甲\n\n乙\n\n新\n\n丙']) expect(now.slice(carryPaper(was, now, was.indexOf('乙'), true)), now).toMatch(/^乙/) })
  it('正往外写的一节：每多几个字看一眼，都没有露出来的记号；表格、代码写完整了才出来', () => {
    const text = '## 预算\n\n值得去，**一个人 9,800 元**，见 [说明](https://a.b/c)，跑 `npm run` 再说。\n\n- 一\n- **二**：好\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n\n```js\nlet a\n```\n\n完。', waits = new Set<string>()
    for (let i = 0; i <= text.length; i++) { const { words, wait } = livePaper(text.slice(0, i)), last = words.split('\n').pop()!; waits.add(wait); if (wait) expect(last).not.toMatch(wait === '正在列表格' ? /^\|/ : /^```js/); else if (!last.startsWith('```') && !last.startsWith('|')) { expect([i, last.split('**').length % 2]).toEqual([i, 1]); expect([i, last.split('`').length % 2]).toEqual([i, 1]); expect(last.replace(/\[[^\]]*\]\([^)]*\)/g, '')).not.toMatch(/[[\]]|https/) } }
    expect([...waits]).toEqual(['', '正在列表格', '正在写代码']); expect(livePaper(text)).toEqual({ words: text, wait: '' }); expect(livePaper('甲\n\n```mermaid\nflowchart TD').wait).toBe('正在画图')
  })
})

describe('拆开', () => {
  it('认得全的连成一片，认不全的单独一块；拼回去正好是原文', () => {
    expect(show(DOC)).toEqual(['字:# 迁移方案⏎⏎### 一、结论⏎先搬数据，**再切流量**。⏎第二行接着写⏎⏎- 要点一⏎- 要点二，见 [说明](https://a.com)', '原:- 要点三⏎  - 里面一层', '字:1. 第一步⏎2. 第二步', '原:| 情况 | 结果 |⏎|---|---|⏎| a | b |', '原:```js⏎- 不是列表⏎⏎# 不是标题⏎```', '原:> 引用的话⏎> 第二行', '字:结尾一段  ⏎有两个空格', '原:---', '字:尾巴 snake_case_name 和 5 * 3'])
    for (const t of [DOC, '', '\n\n', '一', '\n\n一\n\n\n二\n \n', '```\n没关上', '- a\n\n- b\n\n  c\n\nd', '$$\nx\n$$\n后', '$$x$$\n后', '标题\n===\n\n文', '# ', '#', '-', '- ', '1.', '> a\nb\n\nc', '<div>\n# x\n</div>\n\n后', '  缩进\n\n\t代码', 'a\n| b |\n|--|', '~~~\n```\n~~~\n尾', '* 星\n* 号']) expect(join_(cutPaper(t)), JSON.stringify(t)).toBe(t)
  })
  it('拿不准的都算认不全：套着的、没配对的记号、图片、转义、网页标签、公式、任务、脚注、星号列表、下划线标题、紧跟着的表格', () => {
    for (const t of ['用 ``a`b``', '只有一个 `', '![图](a.png)', '[**粗**](b)', '[a](b "题")', '*没关上', '***都***x', '_斜_ 的', '一 \\* 二', 'a<br>b', '&nbsp;', '$x$ 是', '- [ ] 待办', '注[^1]', '[1]: x', '* 甲', '+ 甲', '1) 甲', 'https://a.com', '~~删~~', '标题\n---', '***都***', '甲 | 乙\n--- | ---', '甲\n• 乙', '  前面有空格']) expect([t, (cutPaper(t).parts as Part[]).some(p => p.raw)]).toEqual([t, true])
    for (const t of ['普通', '5 < 6 & 7', '价格 $5', 'a_b_c', '【注】[甲]', '**粗：**后面', '1.5 倍', '## 二级', '###### 六级', '12. 从十二开始', '- 甲\n- 乙\n\n\n丙', '一~二', '100%', '用 `npm run` 跑', '见 [说明](https://a.com/x?y=1)', '这是*斜*的', '**先看 [说明](a.md) 再 `跑`**', '5 * 3', '`a*b_c[0]`', '- [文档](docs/a.md)：说明']) expect([t, (cutPaper(t).parts as Part[]).map(p => p.raw)]).toEqual([t, [false]])
    expect(PAPER_LIMIT).toBe(SHOWN_TEXT_MAX)
  })
  it('等他定的修改：落在哪几块里，哪几块就合成一块；不是正好一处的不算；两处挨着的不会重着', () => {
    const r = (find: string) => ({ id: find, find, replace: 'x' })
    expect(show('甲乙\n\n丙丁\n\n戊', [r('丙')])).toEqual(['字:甲乙', '改:丙丁', '字:戊']); expect(show('甲乙\n\n丙丁\n\n戊', [r('乙\n\n丙'), r('丁')])).toEqual(['改:甲乙⏎⏎丙丁', '字:戊'])
    expect(show('甲甲', [r('甲')])).toEqual(['字:甲甲']); expect(show('甲\n\n乙', [r('没有')])).toEqual(['字:甲⏎⏎乙']); expect(show('| a |\n|--|\n| b |', [r('b')])).toEqual(['改:| a |⏎|--|⏎| b |'])
    for (const f of ['先搬', '第二步\n\n| 情况', '# 不是标题', '\n\n---\n']) expect(join_(cutPaper(DOC, [r(f)])), f).toBe(DOC)
  })
})

describe('写回去', () => {
  it('没动过的一个字节都不变：松的列表、不规矩的编号、多出来的空行、行尾的空格都照旧', () => {
    for (const t of ['# 题\n正文\n- 甲\n\n- 乙\n1. 一\n1. 一', '3. 三\n7. 七', '甲\n\n\n\n乙  \n丙', '## 二\n### 三\n\n\n文']) { expect([t, (cutPaper(t).parts as Part[]).length]).toEqual([t, 1]); expect(writePaper(readPaper(t))).toBe(t) }
  })
  it('改一处，别处不变；新的一段照规矩隔开，不会和上下连成一段', () => {
    const t = '# 题\n正文\n- 甲\n\n- 乙\n\n\n尾', b = readPaper(t), p = (s: string) => blockOf('p', [{ t: s, b: false }])
    expect(writePaper(putDraft(b, { i: 2, o: 1 }, { i: 2, o: 1 }, [p('改')]).blocks)).toBe('# 题\n正文\n- 甲改\n\n- 乙\n\n\n尾'); expect(writePaper(putDraft(b, { i: 1, o: 0 }, { i: 1, o: 2 }, [p('新的')]).blocks)).toBe('# 题\n新的\n- 甲\n\n- 乙\n\n\n尾')
    const two = splitDraft(b, { i: 1, o: 1 }); expect(writePaper(two.blocks)).toBe('# 题\n正\n\n文\n- 甲\n\n- 乙\n\n\n尾'); expect(writePaper(splitDraft(b, { i: 4, o: 1 }).blocks)).toBe(t); expect(writePaper(putDraft(b, { i: 3, o: 0 }, { i: 4, o: 0 }, []).blocks)).toBe('# 题\n正文\n- 甲\n\n尾')
    const third = tidyDraft([p('### 三级')], { i: 0, o: 6 }, deep); expect(writePaper(third.blocks)).toBe('### 三级')
  })
  it('链接、行内代码、斜体：改里面的字，网址、记号都还在；打出来的当场变；在边上打的是外面的字', () => {
    const [b] = readPaper('见 [说明](https://a.com) 和 `npm run`，**先 [看](b.md) 再**跑'), p = (s: string) => blockOf('p', [{ t: s, b: false }])
    expect(wordsOf(b.text)).toBe('见 说明 和 npm run，先 看 再跑'); expect(b.text.filter((r: any) => r.m).map((r: any) => [r.t, r.m, r.b])).toEqual([['说明', '](https://a.com)', false], ['npm run', '`', false], ['看', '](b.md)', true]])
    expect([markAt(b, 3, 3), markAt(b, 2, 2), markAt(b, 4, 4), markAt(b, 2, 4), markAt(b, 8, 9)]).toEqual(['](https://a.com)', undefined, undefined, undefined, '`'])
    expect(writePaper(putDraft([b], { i: 0, o: 3 }, { i: 0, o: 3 }, [blockOf('p', [{ t: '新', b: false, m: '](https://a.com)' }])]).blocks)).toBe('见 [说新明](https://a.com) 和 `npm run`，**先 [看](b.md) 再**跑'); expect(writePaper(putDraft([b], { i: 0, o: 0 }, { i: 0, o: 5 }, []).blocks)).toBe('和 `npm run`，**先 [看](b.md) 再**跑')
    expect(writePaper(boldDraft([b], { i: 0, o: 0 }, { i: 0, o: 4 }))).toBe('**见 [说明](https://a.com)** 和 `npm run`，**先 [看](b.md) 再**跑')
    const typed = tidyDraft([p('跑 `x`')], { i: 0, o: 5 }, deep); expect([typed.blocks[0].text, typed.at]).toEqual([[{ t: '跑 ', b: false }, { t: 'x', b: false, m: '`' }], { i: 0, o: 3 }]); expect(tidyDraft([p('跑 `x`')], { i: 0, o: 5 }).blocks[0].text).toEqual([{ t: '跑 `x`', b: false }])
  })
  it('随便怎么改，写出来再读还是那些字；没碰过的段原文都还在', () => {
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }, start = '# 题\n正文**粗**\n第二行见 [说明](https://a.com/b) 和 `npm run`\n\n- 甲 **粗 [链接](c.md) 粗** 尾\n- *斜* 的\n- 乙\n\n\n1. 一\n1. 二\n\n### 三\n尾巴', p = (s: string) => blockOf('p', [{ t: s, b: false }])
    for (let k = 0; k < 3000; k++) {
      let blocks = readPaper(start); const first = [...blocks]
      for (let n = 0; n < 6; n++) {
        const spot = () => { const i = rnd(blocks.length); return { i, o: rnd(sizeOf(blocks[i]) + 1) } }, x = spot(), y = spot(), [from, to] = x.i < y.i || (x.i === y.i && x.o <= y.o) ? [x, y] : [y, x], op = rnd(7)
        const next = op < 2 ? putDraft(blocks, from, rnd(4) ? from : to, [p(['字', '好 的', '新', '`', ']', '*'][rnd(k % 2 ? 3 : 6)])]) : op === 2 ? splitDraft(blocks, from) : op === 3 ? breakDraft(blocks, from) : op === 4 ? joinBack(blocks, from.i) : op === 5 ? joinNext(blocks, from.i) : { blocks: boldDraft(blocks, from, to), at: to }
        if (next) blocks = tidyDraft(next.blocks, next.at, deep).blocks
      }
      const text = writePaper(blocks) as string, bare = (list: any[]) => list.map(b => b.kind + ':' + wordsOf(b.text).replace(/[^\S\n]*\n[\s]*/g, '⏎').trim()).join('|').replaceAll('⏎', '|p:').split('|').filter(s => !/^\w+:$/.test(s)).join('|')
      expect(join_(cutPaper(text))).toBe(text); if (k % 2) expect(bare((cutPaper(text).parts as Part[]).flatMap(q => readPaper(q.src)))).toBe(bare(blocks)); expect(writePaper(readPaper(text))).toBe(text); for (const b of blocks) if (first.includes(b)) expect(text).toContain(writePaper([b]))
    }
  })
})

describe('修改前后', () => {
  const diff = (a: string, b: string) => (wordDiff(a, b) as string[][]).map(([k, t]) => k ? k + '[' + t + ']' : t).join('')
  it('只标变了的字；去掉的在前、换上的在后；夹着一两个字的并成一处；拼起来正好是前后两段', () => {
    expect(diff('先搬数据，再切流量。', '先备份，再搬数据，最后切流量。')).toBe('先+[备份，再]搬数据，-[再]+[最后]切流量。'); expect(diff('run old now', 'run new now')).toBe('run -[old]+[new] now'); expect(diff('甲', '')).toBe('-[甲]'); expect(diff('', '甲')).toBe('+[甲]'); expect(diff('一样', '一样')).toBe('一样')
    for (const [a, b] of [['停写十分钟，再导出', '先停写五分钟再导出来'], ['a b c', 'c b a'], ['甲乙丙丁', '丁丙乙甲'], ['字'.repeat(1500), '新'.repeat(1500)]]) { const d = wordDiff(a, b) as string[][]; expect(d.filter(x => x[0] !== '+').map(x => x[1]).join('')).toBe(a); expect(d.filter(x => x[0] !== '-').map(x => x[1]).join('')).toBe(b) }
  })
  it('卡片上只给人看字，不露 Markdown 的记号', () => { expect(barePaper('## 题\n\n| 甲 | **乙** |\n|---|---|\n\n> 见 [说明](https://a.com) 和 `x`\n\n- 一\n  - 二')).toBe('题\n\n甲　乙\n\n见 说明 和 x\n\n• 一\n  • 二') })
})

describe('随便拼的 Markdown', () => {
  let seed = 7; const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n, pick = <T>(a: T[]): T => a[rnd(a.length)]
  const LINES = ['普通的一行', '# 大标题', '### 小标题 ', '- 甲', '- **粗** 乙', '* 星', '  - 里层', '1. 一', '2. 二', '1) 括号', '', '', '', ' ', '\t', '> 引用', '```', '~~~js', '| a | b |', '|---|---|', '---', '===', '**整行粗**', '**粗**接着 *斜* 和 `码`', '见 [链](https://a.com/x)', '行尾两个空格  ', '    缩进代码', '$$', '$$x$$', '<div>', '![图](a.png)', '\\转义', '5 * 3 * 2', 'a_b_c', '[x]: http://a', '**没关', '*', '-', '1.', '•点', '- [ ] 待办', '全角　空格', '#没空格']
  it('没动过的一个字节不变；在哪儿打一个字，就只有那一行变', () => {
    const wrong: string[] = []
    for (let i = 0; i < 2000; i++) {
      const t = Array.from({ length: 1 + rnd(12) }, () => pick(LINES)).join('\n'), { parts, tail } = cutPaper(t) as { parts: Part[]; tail: string }; if (parts.map(p => p.gap + p.src).join('') + tail !== t) wrong.push('拆 ' + t)
      for (const p of parts) { if (p.raw) continue; const blocks = readPaper(p.src), k = rnd(blocks.length), at = { i: k, o: rnd(sizeOf(blocks[k]) + 1) }; if (writePaper(blocks) !== p.src) wrong.push('读写 ' + p.src); if (!sizeOf(blocks[k])) continue
        const next = putDraft(blocks, at, at, [{ kind: 'p', text: [{ t: '字', b: false }] }]), out = writePaper(tidyDraft(next.blocks, next.at, deep).blocks).split('\n'), was = p.src.split('\n'); if (out.length !== was.length || was.filter((l, j) => l !== out[j]).length > 1) wrong.push('动了别处 ' + JSON.stringify([p.src, out.join('\n')])) }
    }
    expect(wrong.slice(0, 5)).toEqual([])
  })
  it('段落下面不空行、直接跟“2. ”的：Markdown 里还是同一段，照原样画、点开改原文，不会多出空行', () => { expect(show('前面一段\n2. 第二点\n3. 第三点')).toEqual(['原:前面一段⏎2. 第二点⏎3. 第三点']) })
})

describe('手上的那一份（makePaper）', () => {
  it('正写着的一份没写成、被退回：记下它没了（页面照这个换回他原来开着的那一份），再取几次也还是这一句；一上来就没取到的也算；写成了的不算', async () => {
    const x = desk('# 方案\n\n写到'); x.at.live = () => true; await x.paper.load(); expect([x.paper.writing, x.paper.lost]).toEqual([true, false]); x.at.down = true; await x.paper.load(); await x.paper.load(); expect([x.paper.writing, x.paper.lost, x.paper.held]).toEqual([false, true, '没写成，写到这里的字没有存下来'])
    const y = desk(''); y.at.down = true; y.paper.back = { id: 'was', kind: 'text' }; await y.paper.load(); expect(y.paper.lost).toBe(true); const z = desk('# 方案'); z.at.down = true; await z.paper.load(); expect(z.paper.lost).toBe(false); z.at.down = false; await z.paper.load(); expect([z.paper.lost, z.paper.held]).toEqual([false, ''])
  })
  /** 假的后台：一份全文，照真的那样比指纹。log 是收到的每一次。 */
  function desk(text: string, revises: Array<{ id: string; find: string; replace: string }> = []) {
    const at = { text, revises, down: false, held: '', soon: false, full: false, kept: '', charts: {} as Record<string, number>, olds: [] as object[], versions: 0, live: () => false, asked: [] as string[], layout: [] as any[], slow: async () => undefined as unknown, log: [] as Array<[string, any]>, outline: undefined as unknown, view: undefined as undefined | (() => object) }, ok = (body: object) => ({ ok: true, status: 200, body }), no = (body: object) => ({ ok: false, status: 200, body })
    const get = async (url: string) => { if (url.includes('/doc-layout')) return { ok: true, tables: at.layout, charts: at.charts }; if (url.includes('versions')) return { ok: true, list: at.olds }; at.asked.push(url); if (at.down) throw new Error('连不上'); if (at.live()) return { ok: true, writing: true, text: at.text, base: '', plain: false, held: '', versions: 0, revises: [] }; return { ok: true, text: at.text, base: at.text, plain: false, held: at.held, ...at.held ? { soon: true } : {}, versions: 0, revises: at.revises, ...at.view ? { outline: at.view(), seen: at.text + JSON.stringify(at.view()) } : {} } }
    const post = async (url: string, body: any) => {
      const name = url.split('/').pop()!; at.log.push([name, body]); await at.slow()
      if (name === 'doc-layout-save') { at.layout = body.tables.map((t: any) => ({ ...t, widths: t.id in body.widths ? body.widths[t.id] ?? undefined : at.layout.find(o => o.id === t.id)?.widths })); return ok({ tables: at.layout }) }
      if (name === 'doc-charts-save') { for (const [k, v] of Object.entries(body.heights)) if (v) at.charts[k] = v as number; else delete at.charts[k]; return ok({}) }
      if (name === 'paper-revise') { const r = at.revises.find(x => x.id === body.revise)!; at.revises = at.revises.filter(x => x !== r); if (!body.yes) return ok({ text: '', base: '' }); at.text = at.text.replace(r.find, () => r.replace); return ok({ text: at.text, base: at.text, before: 1 }) }
      if (name === 'doc-section') { const next = touched(at.outline as Outline, body.section, body.act); if (next) at.outline = next; return ok({}) }
      if (body.base !== at.text) { if (at.soon) return no({ message: '正在整理', soon: true, kept: true }); at.kept = body.text; return no({ message: '这一份刚被别处改过，没有存上', changed: true, ...at.full ? {} : { kept: true } }) }
      if (at.outline) at.outline = follow(claimed(at.outline as Outline, body.mine ?? []), at.text, body.text, body.spots)
      at.text = body.text; return ok({ text: at.text, base: at.text })
    }
    const own = between('    const sooner = ', '    const alikeSel = ') + between('    const withinDraft = ', '\n') + '\n' + between('    const errorText = ', '    function selectThread(') + between('    const DRAFT_FULL = ', '    const draftDocs') + between('    /** 草稿卡片的字怎么读', '    const draftFeeds')
    const { paper, papers, paperOf } = new Function('postJson', 'getJson', 'refreshState', 'draftFeeds', 'tellFeed', 'nextSeq', code + own + '; return { paper: paperOf("s", "id"), papers, paperOf }')(post, get, () => undefined, new Map(), () => undefined, () => 1) as Record<string, any>
    return { at, paper, papers: papers as Map<string, any>, paperOf: paperOf as (s: string, id: string) => Record<string, any>, saves: () => at.log.filter(([n]) => n === 'paper-save') }
  }
  /** 后台那边的大纲：和真的一样的规矩（doc-outline.ts），界面这边存来的位置照样记。 */
  function writing(sections = ['结论', '交通', '风险'], text = '# 京都') {
    const x = desk(text), o = outlineOf(sections.map(title => ({ title, plan: title + '的计划' })), text.length) as Outline, live = { now: undefined as undefined | { id: string; text: string } }; x.at.outline = o
    const view = () => { const now = x.at.outline as Outline; return { state: now.state, ...sectionsOf(now), on: current(now)?.id, ...live.now ? { live: live.now } : {}, holes: holes(now).map(({ id, title, plan, at, state, draft }) => ({ id, title, plan, at, ...state === 'his' ? { mine: true } : {}, ...draft ? { draft } : {} })) } }
    x.at.view = view
    /** 分支写好了一节 */
    const put = (id: string, words = `${id} 的正文。`) => { const now = x.at.outline as Outline, r = filled(now, x.at.text, id, bodyOf(now.sections.find(s => s.id === id)!, '', words)); x.at.text = r.next; x.at.outline = r.outline }
    const look = () => x.paper.parts.map((p: any) => p.taken ? '写:' + p.hole.id : p.hole ? p.hole.id : (p.raw ? '原:' : '字:') + p.doc.text.replace(/\n+/g, '⏎'))
    return { ...x, put, live, look, state: () => (x.at.outline as Outline).sections.map(s => s.id + ':' + s.state).join(' '), hole: (id: string) => x.paper.parts.find((p: any) => p.hole?.id === id) }
  }
  describe('一节一节写着的时候', () => {
    it('没写的几节各占一块，不算字；写好一节，那一块换成正文，前后的块还是原来的；都写好了没有占位', async () => {
      const x = writing(); await x.paper.load(); expect(x.look()).toEqual(['字:# 京都', 's1', 's2', 's3', '字:']); expect(x.paper.text()).toBe('# 京都'); expect(x.paper.dirty()).toBe(false); const [head] = x.paper.parts, last = x.hole('s3')
      x.put('s1'); await x.paper.load(); expect(x.look()).toEqual(['字:# 京都⏎## 结论⏎s1 的正文。', 's2', 's3', '字:']); expect(x.paper.parts[0].doc).toBe(head.doc); expect(x.hole('s3').key).toBe(last.key); x.put('s2'); x.put('s3'); await x.paper.load(); expect(x.look()).toEqual(['字:# 京都⏎## 结论⏎s1 的正文。⏎## 交通⏎s2 的正文。⏎## 风险⏎s3 的正文。']); expect(x.saves()).toEqual([])
    })
    it('正写着的那一节一个字一个字来：不重摆，别的块一个都不动', async () => { const x = writing(); await x.paper.load(); const keys = x.paper.parts.map((p: any) => p.key); x.live.now = { id: 's1', text: '## 结论\n\n值' }; await x.paper.load(); expect(x.paper.outline.live.text).toContain('值'); expect(x.paper.parts.map((p: any) => p.key)).toEqual(keys); expect(x.saves()).toEqual([]) })
    it('他正改着写好的一节，分支又写好了下一节：光标所在的那一片不换、不并，两边的字都在；光标离开了再连成一片', async () => {
      const x = writing(); x.put('s1'); await x.paper.load(); const mine = x.paper.parts[0]; mine.doc.hold(1); mine.doc.type('# 京都\n\n## 结论\n\ns1 的正文，我改过。'); x.put('s2'); await x.paper.load(); await x.paper.flush()
      expect(x.paper.parts[0].doc).toBe(mine.doc); expect(x.look()).toEqual(['字:# 京都⏎## 结论⏎s1 的正文，我改过。', '字:## 交通⏎s2 的正文。', 's3', '字:']); expect(x.at.text).toBe('# 京都\n\n## 结论\n\ns1 的正文，我改过。\n\n## 交通\n\ns2 的正文。')
      mine.doc.hold(-1); await new Promise(r => setTimeout(r, 5)); await x.paper.settle(); expect(x.look()[0]).toBe('字:# 京都⏎## 结论⏎s1 的正文，我改过。⏎## 交通⏎s2 的正文。'); x.put('s3'); await x.paper.load(); expect(x.paper.text()).toContain('我改过。\n\n## 交通\n\ns2 的正文。\n\n## 风险')
    })
    it('他在占位下面写：存的时候说清每个占位在哪，后面几节还是写在它上面；光标不丢', async () => {
      const x = writing(); await x.paper.load(); const tail = x.paper.parts.at(-1); tail.doc.hold(1); tail.doc.type('我写在最后的。'); await x.paper.flush(); expect(x.saves().at(-1)![1].spots).toEqual({ s1: 4, s2: 4, s3: 4 }); x.put('s1'); await x.paper.load(); expect(x.paper.parts.at(-1).doc).toBe(tail.doc); x.put('s2'); x.put('s3'); await x.paper.load(); expect(x.paper.parts.at(-1).doc).toBe(tail.doc)
      expect(x.at.text).toBe('# 京都\n\n## 结论\n\ns1 的正文。\n\n## 交通\n\ns2 的正文。\n\n## 风险\n\ns3 的正文。\n\n我写在最后的。')
    })
    it('空着的最后一块光标在里面、占位都写好了：还给他留着那一块', async () => { const x = writing(['结论']); await x.paper.load(); const tail = x.paper.parts.at(-1); tail.doc.hold(1); x.put('s1'); await x.paper.load(); expect(x.paper.parts.at(-1).doc).toBe(tail.doc); expect(x.look()).toEqual(['字:# 京都⏎## 结论⏎s1 的正文。', '字:']) })
    it('点进占位自己写：先放好小标题；写了才归他，存的时候说是哪一节；分支接着写别的，他那一块光标还在', async () => {
      const x = writing(); await x.paper.load(); await x.paper.touch('s2', 'mine'); expect(x.look()).toEqual(['字:# 京都', 's1', '写:s2', 's3', '字:']); expect(x.state()).toBe('s1:writing s2:his s3:todo'); expect(x.paper.dirty()).toBe(false); const at = x.hole('s2'); expect(at.doc.blocks.map((b: any) => b.kind)).toEqual(['h', 'p']); at.doc.hold(1); await x.paper.load(); expect(x.hole('s2').doc).toBe(at.doc)
      at.doc.type('## 交通\n\n坐新干线。'); await x.paper.flush(); expect(x.saves().at(-1)![1]).toMatchObject({ mine: ['s2'], spots: { s1: 4, s3: 18 } }); x.put('s1'); await x.paper.load(); expect(x.look()).toEqual(['字:# 京都⏎## 结论⏎s1 的正文。', '字:## 交通⏎坐新干线。', 's3', '字:']); expect(x.paper.parts[1].doc).toBe(at.doc); expect(x.state()).toBe('s1:done s2:his s3:writing')
      x.put('s3'); await x.paper.load(); expect(x.at.text.match(/^## .*$/gm)).toEqual(['## 结论', '## 交通', '## 风险'])
    })
    it('点进去一个字没写就走开：占位还回来，正文没动；把小标题也删光：就是不要这一节', async () => {
      const x = writing(), leave = async (id: string) => { x.hole(id).doc.hold(-1); await new Promise(r => setTimeout(r, 20)) }; await x.paper.load(); await x.paper.touch('s2', 'mine'); x.hole('s2').doc.hold(1); await leave('s2'); expect(x.look()).toEqual(['字:# 京都', 's1', 's2', 's3', '字:']); expect(x.state()).toBe('s1:writing s2:todo s3:todo'); expect(x.saves()).toEqual([])
      await x.paper.touch('s2', 'mine'); x.hole('s2').doc.hold(1); x.hole('s2').doc.type(''); await leave('s2'); expect(x.look()).toEqual(['字:# 京都', 's1', 's3', '字:']); expect(x.state()).toBe('s1:writing s2:gone s3:todo'); expect(x.paper.dropped).toEqual({ id: 's2', title: '交通' }); await x.paper.touch('s2', 'keep'); expect(x.look()).toEqual(['字:# 京都', 's1', 's2', 's3', '字:'])
    })
    it('放一张表：放在哪就在哪，后面的占位还在它后面；往还没写的那一节里贴，那一节就是他写的了', async () => {
      const x = writing(), table = '| 甲 |\n|---|\n| 乙 |', shape = () => x.look().map((l: string) => l.startsWith('原:') ? '表' : l); await x.paper.load(); x.paper.insert(table, { doc: x.paper.parts[0].doc, at: { i: 0, o: Infinity } }); expect(shape()).toEqual(['字:# 京都', '表', 's1', 's2', 's3', '字:']); await x.paper.flush(); expect(Object.values(x.saves().at(-1)![1].spots)).toEqual([x.at.text.length, x.at.text.length, x.at.text.length])
      const y = writing(); await y.paper.load(); y.paper.insert(table, { doc: y.hole('s2').doc }); await y.paper.flush(); expect(y.look().map((l: string) => l.startsWith('原:') ? '表' : l)).toEqual(['字:# 京都', 's1', 's2', '表', 's3', '字:'])
      const z = writing(); await z.paper.load(); await z.paper.touch('s2', 'mine'); z.paper.insert(table, { doc: z.hole('s2').doc }); await z.paper.flush(); expect(z.saves().at(-1)![1].mine).toEqual(['s2']); await z.paper.load(); expect(z.look().map((l: string) => l.startsWith('原:') ? '表' : l)).toEqual(['字:# 京都', 's1', '字:## 交通', '表', 's3', '字:']); expect(z.state()).toBe('s1:writing s2:his s3:todo')
    })
    it('随便怎么改、分支随便什么时候写好一节：最后两边的字都在，先后不乱，占位的字从没进过正文', async () => {
      let seed = 11; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
      for (let round = 0; round < 60; round++) {
        const x = writing(['一', '二', '三', '四']), his: string[] = []; await x.paper.load()
        while (current(x.at.outline as Outline)) {
          const texts = x.paper.parts.filter((p: any) => !p.raw && !p.taken), part = texts[rnd(texts.length)], held = rnd(2)
          if (held) part.doc.hold(1)
          if (rnd(3)) { const word = `【他${his.length}】`; his.push(word); part.doc.type(part.doc.text ? part.doc.text + word : word) }
          if (rnd(4)) x.put(current(x.at.outline as Outline)!.id)
          if (rnd(2)) await x.paper.load(); else await x.paper.save()
          if (held) { part.doc.hold(-1); await new Promise(r => setTimeout(r)) }
        }
        await x.paper.load(); await x.paper.flush(); await x.paper.settle(); expect(x.paper.failed, String(round)).toBe(''); for (const w of [...his, 's1 的正文', 's2 的正文', 's3 的正文', 's4 的正文']) expect(x.at.text, String(round)).toContain(w); expect(x.at.text).not.toContain('计划'); expect(x.at.text.match(/^## [一二三四]/gm), x.at.text).toEqual(['## 一', '## 二', '## 三', '## 四']); expect(x.paper.text()).toBe(x.at.text)
      }
    })
  })
  const TWO = [{ id: 'a', find: '先搬', replace: '先备份、再搬' }, { id: 'b', find: '再切', replace: '慢慢切' }]
  it('大页面还没打开过，就在对话里连着点了两处“替换”：只换那两处，不会拿空的去存；接着打开，字都在', async () => {
    const x = desk('# 题\n\n先搬数据。\n\n再切流量。', TWO)
    expect([await x.paper.decide('a', true), await x.paper.decide('b', true)]).toEqual(['', '']); expect(x.paper.dirty()).toBe(false); await x.paper.flush()
    expect(x.saves()).toEqual([]); const want = '# 题\n\n先备份、再搬数据。\n\n慢慢切流量。'; expect(x.at.text).toBe(want)
    await x.paper.load(); expect(x.paper.text()).toBe(want); expect(x.paper.parts.length).toBeGreaterThan(0); expect(x.paper.undo).toEqual({ v: 1, count: 2 }); await x.paper.flush(); expect(x.saves()).toEqual([])
  })
  it('别处动过：不盖掉它、手上的还在；点“重新载入”换成它的，之前排着的那次存不会又冒出来说没存上', async () => {
    const x = desk('一\n\n二'); await x.paper.load(); const [part] = x.paper.parts; part.doc.type('壹\n\n二'); x.at.text = '外面改的\n\n二'
    expect(await x.paper.flush()).toBe(false); expect([x.paper.changed, x.paper.text(), x.at.text]).toEqual([true, '壹\n\n二', '外面改的\n\n二'])
    x.at.full = true; expect(await x.paper.reload()).toEqual([false, expect.stringContaining('先不换')]); expect(x.paper.text()).toBe('壹\n\n二'); x.at.full = false // 留不下来的，不换
    const late = x.paper.save(), load = x.paper.reload(), later = x.paper.save(); await Promise.all([late, load, later]); expect([await load, x.at.kept]).toEqual([[true, expect.stringContaining('版本记录')], '壹\n\n二'])
    const slips = x.saves().map(([, b]) => b.slip); x.paper.parts[0].doc.type('外面改的\n\n二，又打'); await x.paper.flush(); expect(new Set(slips).size).toBe(1); expect(x.saves().at(-1)![1].slip).not.toBe(slips[0]); x.at.text = '外面改的\n\n二'; await x.paper.load()
    expect([x.paper.text(), x.paper.failed, x.paper.changed, x.at.text]).toEqual(['外面改的\n\n二', '', false, '外面改的\n\n二'])
  })
  it('他正打着字，分支改了别处：合在一起再存，两边的都在；光标跟着他那一段走，没变的块还是原来那一块', async () => {
    const x = desk('# 题\n\n第一段。\n\n第二段。\n\n| a |\n|---|\n| b |\n\n尾。'); await x.paper.load(); const [head, table, tail] = x.paper.parts
    head.doc.sel = { from: { i: 2, o: 3 }, to: { i: 2, o: 3 } }; head.doc.type('# 题\n\n第一段。\n\n第二段，我打的。'); x.at.text = '# 题\n\n新加的一段。\n\n第一段。\n\n第二段。\n\n| a |\n|---|\n| b |\n\n尾巴改了。'
    expect(await x.paper.flush()).toBe(true); expect(x.at.text).toBe('# 题\n\n新加的一段。\n\n第一段。\n\n第二段，我打的。\n\n| a |\n|---|\n| b |\n\n尾巴改了。'); expect([x.paper.text(), x.paper.failed, x.paper.changed]).toEqual([x.at.text, '', false])
    expect(x.paper.parts.map((p: any) => p.key)).toEqual([head.key, table.key, tail.key]); expect(x.paper.parts[0].doc).toBe(head.doc); expect(head.doc.sel.from).toEqual({ i: 3, o: 3 })
  })
  describe('图表：挪地方、光标放在前后、改数据、撤销', () => {
    const C = (id: string, n = 1) => '```chart\n{ "id": "' + id + '", "type": "bar", "labels": ["甲", "乙"], "series": [{ "name": "数", "values": [' + n + ', 2] }] }\n```', rows = (t: string) => t.split('\n').map(r => r.trim()).filter(Boolean).sort(), charts = (x: any) => x.paper.parts.filter((p: any) => p.chart)
    it('一张图单独一块；挪到哪都一个字不少，退回来正好是原文；光标放到前后，字没变', async () => {
      const bits = ['# 题', '一段', '- 甲\n- 乙', C('c1'), '| a |\n|---|\n| b |', C('c2'), '二段']; let seed = 5; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }
      for (let k = 0; k < 120; k++) {
        const text = bits.map(b => [rnd(100), b] as const).sort((a, b) => a[0] - b[0]).map(([, b]) => b).join(rnd(2) ? '\n\n' : '\n\n\n'), x = desk(text); await x.paper.load(); expect(charts(x)).toHaveLength(2)
        const part = charts(x)[rnd(2)], far = x.paper.parts.filter((p: any) => p !== part)[rnd(x.paper.parts.length - 1)], spot = far.raw ? { doc: far.doc } : { doc: far.doc, at: { i: rnd(far.doc.blocks.length), o: Infinity } }
        x.paper.caretBy(part.doc, Boolean(rnd(2))); expect(x.paper.text()).toBe(text)
        const did = x.paper.relocate(part, spot); expect([k, rows(x.paper.text())]).toEqual([k, rows(text)]); expect(charts(x)).toHaveLength(2); if (did) { expect(x.paper.stepBack(null)).toBe(true); expect([k, x.paper.text()]).toEqual([k, text]) }
        await x.paper.flush()
      }
    })
    it('图在最前面：前面新开一段打的字，和图隔着空行', async () => {
      const x = desk(C('c1') + '\n\n后'); await x.paper.load(); x.paper.caretBy(charts(x)[0].doc, true); const [fresh] = x.paper.parts; expect([fresh.raw, fresh.focus]).toEqual([false, 'start']); fresh.doc.type('前面的字'); expect(x.paper.text()).toBe('前面的字\n\n' + C('c1') + '\n\n后'); await x.paper.flush(); expect(x.at.text).toBe(x.paper.text())
    })
    it('高度不写进正文，撤销也跟着；分支改了那张图里的数，还是原来那一块', async () => {
      const text = '一\n\n' + C('c1') + '\n\n二', x = desk(text); x.at.charts = { c1: 400 }; await x.paper.load(); const { doc, key } = charts(x)[0]; expect(doc.blocks.high).toBe(400); const wait = () => new Promise(done => setTimeout(done, 20))
      doc.change({ ...doc.blocks, high: 500 }, { kind: '' }); await wait(); expect([x.at.charts, x.paper.text(), x.saves()]).toEqual([{ c1: 500 }, text, []]); doc.step(true, null); await wait(); expect(x.at.charts).toEqual({ c1: 400 })
      x.at.text = '一\n\n' + C('c1', 9) + '\n\n二'; await x.paper.load(); expect([charts(x)[0].key, charts(x)[0].doc === doc, doc.blocks.chart.series[0].values, doc.blocks.high]).toEqual([key, true, [9, 2], 400])
    })
    it('小表格改数字、加减行，图的数据跟着变；打错的照留着、说哪里不对；撤销退的是同一份', async () => {
      const x = desk(C('c1')); await x.paper.load(); const { doc } = charts(x)[0], { gridDoc } = new Function(code + between('    const errorText = ', '    function selectThread(') + between('    const DRAFT_FULL = ', '    const draftDocs') + between('    /** 草稿卡片的字怎么读', '    const draftFeeds') + '; return { gridDoc }')(), g = gridDoc(doc), set = (r: number, c: number, v: string) => g.change({ ...g.blocks, rows: g.blocks.rows.map((row: any, i: number) => i === r ? { ...row, cells: row.cells.map((t: string, k: number) => k === c ? v : t) } : row) }, { kind: '' })
      expect(g.blocks.rows.map((r: any) => r.cells)).toEqual([['名称', '数'], ['甲', '1'], ['乙', '2']]); set(1, 1, '150'); expect(doc.blocks.chart.series[0].values).toEqual([150, 2]); set(1, 1, '1x'); expect([doc.blocks.chart, doc.blocks.error.say, g.blocks.rows[1].cells[1]]).toEqual([null, expect.stringContaining('1x'), '1x'])
      doc.step(true, null); expect(doc.blocks.chart.series[0].values).toEqual([150, 2]); g.change({ ...g.blocks, rows: g.blocks.rows.slice(0, 2) }, { kind: '' }); expect(doc.blocks.chart.labels).toEqual(['甲']); const was = doc.text; expect(g.change({ ...g.blocks, widths: [100, 200] }, { kind: '' })).toBe(true); expect([doc.text, g.blocks.widths]).toEqual([was, [100, 200]]); expect(g.change({ ...g.blocks, rows: g.blocks.rows.slice(0, 1) }, { kind: '' })).toBe(false)
    })
    it('开着的时候分支改了：给“撤销”，Ctrl+Z 一步退回；别的窗口里他自己改的不算', async () => {
      const x = desk('一'); await x.paper.load(); const wait = () => new Promise(done => setTimeout(done, 5))
      x.at.text = '一\n\n' + C('c1'); x.at.olds = [{ by: 'you' }, { v: 3 }]; await x.paper.load(); await wait(); expect(x.paper.undo).toBeNull()
      x.at.text = '一\n\n二'; x.at.olds = [{ by: 'branch' }, { v: 3 }]; await x.paper.load(); await wait(); expect(x.paper.undo).toEqual({ v: 3, count: 1 }); const back: number[] = []; x.paper.restore = async (v: number) => { back.push(v); return '' }; expect(x.paper.stepBack(null)).toBe(true); expect(back).toEqual([3])
    })
  })
  describe('分支改文档，表格的列宽各该怎样', () => {
    const A = '| 名 | 价 |\n|---|---|\n| 笔 | 5 |\n| 纸 | 6 |', B = '| 甲 | 乙 |\n|---|---|\n| 1 | 2 |', DOC2 = `# 题\n\n开头。\n\n${A}\n\n中间。\n\n${B}\n\n尾。`
    const open = async () => { const x = desk(DOC2); await x.paper.load(); const tables = () => x.paper.parts.filter((p: any) => p.table), wide = () => tables().map((p: any) => p.doc.blocks.widths), [a] = tables(); a.doc.change({ ...a.doc.blocks, widths: [100, 300] }, { kind: '' }); await new Promise(done => setTimeout(done, 20)); expect(x.at.layout[0].widths).toEqual([100, 300]); return { ...x, a, tables, wide, now: async (text: string) => { x.at.text = text; await x.paper.load(); expect(x.paper.text()).toBe(text) } } }
    it('改了别的段落、前面插进一张列数一样的表：列宽跟着原来那张走，插进来的是默认；没动过的那一块还是原来那一块，撤销的记录也在', async () => {
      const x = await open(); await x.now(DOC2.replace('开头。', '开头改了。\n\n| 新 | 表 |\n|---|---|\n| 7 | 8 |').replace('中间。', '中间也改了。'))
      expect(x.wide()).toEqual([null, [100, 300], null]); expect(x.tables()[1].key).toBe(x.a.key); expect(x.a.doc.back).toHaveLength(1)
    })
    it('改了表格里的字、加了一行：还是那一块就地换字，列宽还在', async () => {
      const x = await open(); await x.now(DOC2.replace('| 纸 | 6 |', '| 纸 | 60 |\n| 墨 | 7 |')); expect(x.wide()).toEqual([[100, 300], null]); expect(x.tables()[0].key).toBe(x.a.key); expect(x.a.doc.blocks.rows).toHaveLength(4); expect(x.a.doc.turned).toHaveLength(3)
    })
    it('重写整张表、列数变了：换成新的一块、默认宽度；写回原来的样子，宽度又回来', async () => {
      const x = await open(); await x.now(DOC2.replace(A, '| 名 | 价 | 产地 |\n|---|---|---|\n| 笔 | 5 | 沪 |')); expect(x.wide()).toEqual([null, null]); expect(x.tables()[0].key).not.toBe(x.a.key); await x.now(DOC2); expect(x.wide()).toEqual([[100, 300], null])
    })
    it('原来的表删了、同一个位置换成别的一张：不就地换字，宽度不会安到它头上', async () => {
      const x = await open(); await x.now(DOC2.replace(A, B.replace('1 | 2', '3 | 4')).replace('\n\n中间。\n\n' + B, '\n\n中间。')); expect(x.wide()).toEqual([null]); expect(x.tables()[0].key).not.toBe(x.a.key)
    })
    it('他在表格里打着字，分支改了同一张表的别的行：合在一起，两边的都在，列宽也在', async () => {
      const x = await open(), t = x.a.doc.blocks; x.a.doc.change({ ...t, rows: t.rows.map((r: any, i: number) => i === 3 ? r : i === 1 ? { cells: ['钢笔', '5'], more: [], src: undefined } : r) }, { kind: '' }); x.at.text = DOC2.replace('| 纸 | 6 |', '| 纸 | 6 |\n| 墨 | 7 |').replace('尾。', '尾巴。')
      expect(await x.paper.flush()).toBe(true); expect(x.at.text).toBe(DOC2.replace('| 笔 | 5 |', '| 钢笔 | 5 |').replace('| 纸 | 6 |', '| 纸 | 6 |\n| 墨 | 7 |').replace('尾。', '尾巴。')); expect(x.wide()).toEqual([[100, 300], null]); expect(x.tables()[0].key).toBe(x.a.key)
    })
    it('分支正写着、表还在长：一直是同一块，什么都不存', async () => {
      const x = desk(''); let on = true; x.at.live = () => on; x.at.text = '# 题\n\n| 名 | 价 |\n|---|---|'; await x.paper.load(); const key = x.paper.parts.find((p: any) => p.table).key
      for (const more of ['\n| 笔', '\n| 笔 | 5 |', '\n| 笔 | 5 |\n| 纸 | 6 |\n\n后面']) { x.at.text = '# 题\n\n| 名 | 价 |\n|---|---|' + more; await x.paper.load(); expect(x.paper.parts.find((p: any) => p.table).key, more).toBe(key) }
      on = false; await x.paper.load(); expect(x.paper.parts.find((p: any) => p.table).key).toBe(key); expect(x.at.log).toEqual([])
    })
  })
  it('分支正写着：给到哪摆到哪，先不让改，前面摆好的不重摆；写完了接着就能改；没写成的说清楚，字还在眼前', async () => {
    const x = desk(''), asked: string[] = [], writing = { on: true }; const get = x.paper; x.at.live = () => writing.on; x.at.asked = asked; x.at.text = '# 题\n\n第一'; await get.load(); expect([get.writing, get.text()]).toEqual([true, '# 题\n\n第一']); const [first] = get.parts
    x.at.text = '# 题\n\n第一段。\n\n| a |\n|---|\n| b |'; await get.load(); expect(asked.at(-1)).toMatch(/\/paper\?/); expect(get.parts[0].key).toBe(first.key); expect(get.parts).toHaveLength(3); expect(x.saves()).toEqual([])
    writing.on = false; await get.load(); expect([get.writing, get.base, get.dirty(), get.held]).toEqual([false, x.at.text, false, '']); expect(get.parts[0].key).toBe(first.key)
    writing.on = true; await get.load(); x.at.down = true; await get.load(); expect([get.writing, get.held]).toEqual([false, expect.stringContaining('没写成')]); expect(get.text()).toBe(x.at.text)
  })
  it('点“替换”、恢复还没回来的时候接着打的字：不是同一段的合在一起再存；同一段的不动他手上的，当成别处改过', async () => {
    const x = desk('# 题\n\n先搬数据。\n\n再切流量。\n\n| a |\n|---|\n| b |', TWO.slice(0, 1)); await x.paper.load(); const last = () => x.paper.parts.find((p: any) => p.doc.text.includes('再切')).doc
    x.at.slow = async () => { x.at.slow = async () => undefined; last().type(last().text.replace('再切流量', '再切流量，我接着打')) }; expect(await x.paper.decide('a', true)).toBe(''); await x.paper.flush(); expect(x.at.text).toContain('先备份、再搬数据。\n\n再切流量，我接着打。'); expect(x.paper.text()).toBe(x.at.text)
    x.at.slow = async () => { x.at.slow = async () => undefined; last().type(last().text.replace('我接着打', '我又打')); x.at.text = '全换了' }; expect(await x.paper.restore(1)).not.toBe(''); expect(x.paper.text()).toContain('我又打')
  })
  it('两边各改一段：合得上的合，同一段的不合', () => { expect([joinPaper('甲乙丙丁', '甲X乙丙丁', '甲乙丙Y'), joinPaper('甲乙丙', '甲Z丙', '甲Y丙'), joinPaper('甲', '甲', '乙'), joinPaper('甲', '乙', '甲'), joinPaper('甲', '乙', '乙')]).toEqual(['甲X乙丙Y', null, '乙', '乙', '乙'])
    // 各改了好几处、交错着的：按行合；挨着的、同一行的不合
    expect(joinPaper('a\nb\nc\nd\ne\nf\ng', 'A\nb\nc\nd\nE\nf\ng', 'a\nb\nC\nd\ne\nf\ng\nh')).toBe('A\nb\nC\nd\nE\nf\ng\nh'); expect(joinPaper('a\nb\nc\nd\ne', 'A\nb\nc\nD\ne', 'a\nb\nC\nd\nE')).toBeNull(); expect(joinPaper('a\nb\nc\nd', 'A\nb\nc\nd2', 'A3\nb\nc3\nd')).toBeNull()
  })
  it('副本正在整理：不说“没有存上”，过一两秒自己再存；打开时正好在整理，好了自己就能改', async () => {
    vi.useFakeTimers()
    try {
      const x = desk('一'); await x.paper.load(); x.paper.parts[0].doc.type('一改'); x.at.soon = true; x.at.text = '占着'; await x.paper.flush(); expect([x.paper.failed, x.paper.waiting]).toEqual(['', expect.stringContaining('自己就存上')]); x.at.soon = false; x.at.text = '一'; await vi.advanceTimersByTimeAsync(1600); expect([x.at.text, x.paper.waiting, x.paper.dirty()]).toEqual(['一改', '', false])
      const y = desk('一'); y.paper.views.add(() => undefined); y.at.held = '正在整理'; await y.paper.load(); expect(y.paper.held).toBe('正在整理'); y.at.held = ''; await vi.advanceTimersByTimeAsync(2100); expect(y.paper.held).toBe('')
    } finally { vi.useRealTimers() }
  })
  it('看过的只留最近 20 份；正开着的、改了还没存上的，看过再多别的也不挤掉，字都在', async () => {
    const x = desk('一'), view = () => undefined, edited = x.paper, open = x.paperOf('s', 'open'); await edited.load(); await open.load(); open.views.add(view)
    edited.parts[0].doc.type('我改的'); x.at.text = '别处改的'; expect(await edited.flush()).toBe(false)
    for (let i = 0; i < 40; i++) x.paperOf('s', 'x' + i)
    expect(x.papers.size).toBe(20); expect(x.paperOf('s', 'id')).toBe(edited); expect(edited.text()).toBe('我改的'); expect(x.paperOf('s', 'open')).toBe(open); expect(x.papers.has('s|x0')).toBe(false)
    open.views.delete(view); await edited.reload(); for (let i = 0; i < 40; i++) x.paperOf('s', 'y' + i); expect([x.papers.size, x.papers.has('s|id'), x.papers.has('s|open')]).toEqual([20, false, false])
  })
  it('读不到：没打开过的说清楚；打开着的字还在，先不让改；好了就恢复', async () => {
    const x = desk('一'); x.at.down = true; await x.paper.load(); expect(x.paper.error).toContain('连不上'); x.at.down = false; await x.paper.load(); expect([x.paper.error, x.paper.text()]).toEqual(['', '一'])
    x.at.down = true; await x.paper.load(); expect([x.paper.text(), x.paper.held]).toEqual(['一', expect.stringContaining('连不上')]); x.at.down = false; await x.paper.load(); expect(x.paper.held).toBe('')
  })
})
