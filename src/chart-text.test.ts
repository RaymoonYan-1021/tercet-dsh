/** 文档里的代码块、流程图、数据图：认写法、报错、排位置（client.js 的 CHART_TEXT）。画出来好不好看这里测不出，要在页面上看。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8'), between = (from: string, to: string) => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
const code = ['DRAFT', 'TABLE', 'PAPER', 'CHART'].map(n => between(`// ${n}_TEXT begin`, `// ${n}_TEXT end`)).join(''), names = [...code.matchAll(/^    (?:const|let|(?:async )?function) (\w+)/gm)].map(m => m[1])
const { readFence, cutFences, chartOf, layoutFlow, chartPicture, chartSvg, pieParts, looseChart, chartGrid, gridChart, cannotBe, writeChart, chartsIn, newChartId, lineMark, shortNumber, sharesOf, foldWords, roughWidth, flowPath } = new Function(code + '; return {' + names.join(',') + '}')() as Record<string, any>
const F = '```', flow = (text: string) => { const g = chartOf({ lang: 'mermaid', code: text }); expect(g.error).toBeUndefined(); return g.flow }, bad = (text: string, lang = 'mermaid') => { const { error } = chartOf({ lang, code: text }); return error && error.line + '：' + error.say }
const links = (text: string) => { const g = flow(text); return g.links.map((e: any) => [g.nodes[e.from].text, e.text, g.nodes[e.to].text].join('|')) }
const chart = (v: object | string) => chartOf({ lang: 'chart', code: typeof v === 'string' ? v : JSON.stringify(v, null, 2) })
type At = { at: [number, number]; w: number; h: number }
const apart = (a: At, b: At) => Math.abs(a.at[0] - b.at[0]) >= (a.w + b.w) / 2 - 0.2 || Math.abs(a.at[1] - b.at[1]) >= (a.h + b.h) / 2 - 0.2

describe('围栏代码', () => {
  it('整块读出语言和原文；没收尾的说没收尾；后面还有别的、不是围栏的，不认', () => {
    expect(readFence(`${F}python title=x\na\n\n  b\n${F}`)).toEqual({ lang: 'python', code: 'a\n\n  b', closed: true }); expect(readFence(`~~~\n${F}\n~~~`)).toEqual({ lang: '', code: F, closed: true }); expect(readFence(`  ${F}js\n  a\n    b\n  ${F}`)).toEqual({ lang: 'js', code: 'a\n  b', closed: true })
    expect(readFence(`${F}chart\n{`)).toEqual({ lang: 'chart', code: '{', closed: false }); expect(readFence(`${F}\na\n${F}\n后面`)).toBeNull(); expect(readFence('`a`')).toBeNull(); expect(readFence(`${F}a${F}`)).toBeNull()
  })
  it('一整篇里挑出顶格的围栏代码，别的一个字不少', () => {
    const t = `# 题\n\n一段\n\n${F}chart\n{}\n${F}\n\n- 甲\n  ${F}js\n  里面的\n  ${F}\n\n尾`, bits = cutFences(t); expect(bits.map((b: any) => b.fence ? '图:' + b.fence.code : b.text)).toEqual(['# 题\n\n一段', '图:{}', `- 甲\n  ${F}js\n  里面的\n  ${F}\n\n尾`]); expect(cutFences('没有\n\n代码')).toEqual([{ text: '没有\n\n代码' }])
  })
})

describe('流程图', () => {
  it('四种框、三种线、带字的两种写法；分号隔开、连着写、几个一起连', () => {
    const g = flow('flowchart TD\n  A[方] --> B(圆角)\n  B --- C{菱形}\n  C -.-> D((圆))\n  D ==> E'); expect(g.nodes.map((n: any) => n.text + n.shape)).toEqual(['方box', '圆角round', '菱形diamond', '圆circle', 'Ebox']); expect(g.links.map((e: any) => [e.head, e.dash, e.thick])).toEqual([[true, false, false], [false, false, false], [true, true, false], [true, false, true]])
    expect(links('graph LR; A-->|够|B; B-- 不够 -->C; C -->|"要 | 吗"| D'.replace(' | 吗', '吗'))).toEqual(['A|够|B', 'B|不够|C', 'C|要吗|D']); expect(links('graph TD\nA --> B --> C\nA & B --> D & E')).toEqual(['A||B', 'B||C', 'A||D', 'A||E', 'B||D', 'B||E']); expect(links('flowchart TB\nA-. 等一下 .->B\nB == 马上 ==> C')).toEqual(['A|等一下|B', 'B|马上|C'])
  })
  it('模型常写的：中文名字、引号里有括号、<br> 换行、注释、样式语句（跳过）、行尾分号、全角空格', () => {
    const g = flow('graph TD;\n  %% 注释\n  下单["收到（线上[A]）订单<br/>第二行"] --> 发货[发(货)];\n  style 下单 fill:#f00\n  classDef x fill:#fff\n  class 下单 x\n  linkStyle 0 stroke:red\n　发货:::x --> 完((完 成))'); expect(g.nodes.map((n: any) => n.text)).toEqual(['收到（线上[A]）订单\n第二行', '发(货)', '完 成']); expect(g.links).toHaveLength(2)
    expect(flow('flowchart LR\n class --> style').nodes).toHaveLength(2); expect(flow('flowchart LR\nstep-1.a --> b_2').nodes.map((n: any) => n.id)).toEqual(['step-1.a', 'b_2'])
  })
  it('写错的：说第几行、哪里看不懂，不抛错', () => {
    expect(bad('flowchart LR\n  A[开始] --> B{能不能做\n  B --> C')).toBe('2：「{能不能做」的括号没有收尾，少了「}」'); expect(bad('flowchart TD\nA[甲] -> B')).toBe('2：看不懂「-> B」'); expect(bad('flowchart TD\nA -->')).toBe('2：连线后面没写连到哪里'); expect(bad('flowchart TD\nA -->|字| ')).toBe('2：连线后面没写连到哪里')
    expect(bad('flowchart 横着\nA-->B')).toMatch(/^1：方向看不懂/); expect(bad('flowchart TD\nsubgraph 一组\nA-->B\nend')).toBe('2：分组（subgraph）这里还不会画'); expect(bad('sequenceDiagram\n甲->>乙: 好')).toMatch(/^1：这种图（sequenceDiagram）这里不会画/); expect(bad('  \n')).toBe('0：里面是空的'); expect(bad('flowchart TD')).toMatch(/一个节点都没有/)
    expect(bad('flowchart TD\n' + Array.from({ length: 70 }, (_, i) => `n${i} --> n${i + 1}`).join('\n'))).toMatch(/最多 60 个节点/); for (const t of ['flowchart TD\n[[[', 'flowchart TD\n"', 'flowchart TD\nA["没收尾] --> B', 'flowchart TD\n--> A', 'flowchart TD\nA & --> B']) expect(bad(t), t).toMatch(/^2：/)
  })
  it('排好的：谁也不压着谁，线上的字也不压着框，全在画布里；往回走的线不和往前走的混在一起', () => {
    let seed = 11; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }, wrong: string[] = []
    for (let k = 0; k < 250; k++) {
      const n = 2 + rnd(12), id = () => 'n' + rnd(n), text = ['flowchart TD', 'graph LR', 'graph BT', 'graph RL'][rnd(4)] + '\n' + Array.from({ length: n }, (_, i) => `n${i}${['[方框里的字]', '{要不要再长一点的菱形}', '((圆))', '(短)', '["很长很长很长很长很长很长很长的一段字"]'][rnd(5)]}`).join('\n') + '\n' + Array.from({ length: 1 + rnd(n * 2) }, () => `${id()} -->${rnd(3) ? '' : '|线上的字|'} ${id()}`).join('\n')
      const at = layoutFlow(flow(text)), things = [...at.nodes, ...at.links.filter((e: any) => e.label).map((e: any) => e.label)] as At[]
      things.forEach((a, i) => { if (a.at[0] - a.w / 2 < -0.1 || a.at[1] - a.h / 2 < -0.1 || a.at[0] + a.w / 2 > at.w + 0.1 || a.at[1] + a.h / 2 > at.h + 0.1) wrong.push('出界\n' + text); if (things.slice(i + 1).some(b => !apart(a, b))) wrong.push('压着\n' + text) })
      for (const e of at.links) { if (e.points.length < 2 || e.points.flat().some((v: number) => !Number.isFinite(v)) || e.points.some((p: number[], i: number) => i && Math.abs(p[0]! - e.points[i - 1][0]) > 0.11 && Math.abs(p[1]! - e.points[i - 1][1]) > 0.11)) wrong.push('斜着、断着\n' + text); expect(flowPath(e.points)).not.toContain('NaN') }
    }
    expect(wrong.slice(0, 2)).toEqual([])
    const g = layoutFlow(flow('flowchart TD\nA[做] --> B{好了吗}\nB -->|没有| A\nB -->|好了| C[交]')), [go, back] = g.links; expect(go.points[0][0]).not.toBe(back.points.at(-1)[0]); expect(back.points.at(-1)[1]).toBeGreaterThan(go.points[0][1] - 0.1)
  })
  it('一条直线上的都对齐；从左到右太长的，自己换成从上到下，字不会缩得看不清', () => {
    expect(new Set(layoutFlow(flow('graph TD\nA-->B-->C-->D')).nodes.map((n: any) => n.at[0])).size).toBe(1); const long = 'graph LR\n' + Array.from({ length: 11 }, (_, i) => `n${i}[第 ${i} 步要做的事] --> n${i + 1}[第 ${i + 1} 步要做的事]`).join('\n'); expect(layoutFlow(flow(long)).dir).toBe('TD'); expect(layoutFlow(flow('graph LR\nA-->B-->C')).dir).toBe('LR')
  })
  it('折行：句读不放在行首，长单词从中间断开，太多行的收成省略号', () => { expect(foldWords('先搬数据，再切流量。', 70, roughWidth)).toEqual(['先搬数据，', '再切流量。']); expect(foldWords('a'.repeat(40), 80, roughWidth).every((l: string) => roughWidth(l) <= 80)).toBe(true); expect(foldWords('一二三四五六七八九', 28, roughWidth, 2)).toEqual(['一二', '三…']) })
})

describe('数据图：读', () => {
  const BAR = { id: 'c1', type: 'bar', title: '苹果卖得最多', unit: '斤', source: '示例数据', labels: ['苹果', '香蕉', '橙子'], series: [{ name: '销量', values: [120, 95, 80] }] }
  it('说明里的那个例子：读进来、写出去还是它，字段的先后也一样', () => {
    const text = '```chart\n{\n  "id": "c1",\n  "type": "bar",\n  "title": "苹果卖得最多",\n  "unit": "斤",\n  "source": "示例数据",\n  "labels": ["苹果", "香蕉", "橙子"],\n  "series": [{ "name": "销量", "values": [120, 95, 80] }]\n}\n```'
    expect(chart(BAR).data).toEqual(BAR); expect(writeChart(BAR)).toBe(text); expect(chartsIn('前\n\n' + text + '\n\n后')).toEqual([{ from: 3, to: 3 + text.length, chart: BAR }])
    const two = { ...BAR, unit: '', series: [{ name: '甲', values: [1, null, 3] }, { name: '乙"引号"', values: [4, 5.5, -6] }] }; expect(chart(readFence(writeChart(two)).code).data).toEqual(two)
  })
  it('0.2.44 的旧写法照样认：x / data、Mermaid 的饼图；写成字的数也认，没有的留空；再写出去是新写法', () => {
    const old = chart({ type: 'bar', title: '销量', x: ['一月', '二月'], series: [{ name: '甲', data: [12, 18] }, { name: '乙', data: ['1,200', null] }] }).data; expect(old).toEqual({ id: '', type: 'bar', title: '销量', unit: '', source: '', labels: ['一月', '二月'], series: [{ name: '甲', values: [12, 18] }, { name: '乙', values: [1200, null] }] }); expect(writeChart(old)).not.toMatch(/"x"|"data"|"id"/)
    const pie = chartOf({ lang: 'mermaid', code: 'pie showData title 原因\n  "尺寸" : 42\n  "破损": 8.5\n  别的 ： 1' }).data; expect([pie.title, pie.labels, pie.series[0].values]).toEqual(['原因', ['尺寸', '破损', '别的'], [42, 8.5, 1]]); expect(chartOf({ lang: 'mermaid', code: 'pie\n title 原因\n "a" : 1' }).data.title).toBe('原因')
  })
  it('教模型怎么写图的那个例子（tools-doc.ts 的 HOW）：就是新写法，画得出来，该有的几样都有', () => {
    const how = readFileSync(join(import.meta.dirname, 'tools-doc.ts'), 'utf8'), json = [...how.matchAll(/\{"type":"bar".*?\]\}\]\}/g)].map(m => m[0]); expect(json).toHaveLength(1)
    const { data, error } = chart(json[0]!); expect(error).toBeUndefined(); expect(json[0]).not.toMatch(/"x"|"data"/); expect([data.title, data.unit, data.source].every(Boolean)).toBe(true); expect(JSON.parse(json[0]!)).toMatchObject({ labels: data.labels, series: data.series })
  })
  it('数据不合格：说人话，说第几行', () => {
    const text = readFence(writeChart(BAR)).code, say = (t: string) => bad(t, 'chart'), with_ = (o: object) => say(JSON.stringify({ ...BAR, ...o }))
    expect(say(text.replace(', 80]', ']'))).toBe('8：labels 有 3 个，values 只有 2 个'); expect(say(text.replace('80]', '80, 1]'))).toBe('8：labels 有 3 个，values 却有 4 个'); expect(say(text.replace('95', '"很多"'))).toBe('8：第 2 个数写的是「很多」，不是数字')
    expect(with_({ type: 'pie', series: [{ name: '', values: [1, -2, 3] }] })).toBe('1：饼图里不能有负数，第 2 个是 -2'); expect(with_({ type: 'pie', series: [{ values: [1, 2, 3] }, { values: [1, 2, 3] }] })).toMatch(/饼图只能有一组数据，这里有 2 组/); expect(with_({ type: 'pie', series: [{ values: [0, 0, 0] }] })).toMatch(/加起来是 0/)
    expect(with_({ series: '甲乙丙丁戊'.split('').map(name => ({ name, values: [1, 2, 3] })) })).toBe('1：一张图最多 4 组数据，这里有 5 组'); expect(with_({ series: [{ name: '甲', values: [1, 2, 3] }, { name: '乙', values: [1] }] })).toBe('1：「乙」这一组：labels 有 3 个，values 只有 1 个')
    expect(with_({ type: 'radar' })).toBe('1：type 写的是「radar」，只能是 bar（柱状图）、line（折线图）、pie（饼图）'); expect(with_({ labels: [] })).toMatch(/^1：labels 要写成/); expect(with_({ series: [{ name: 'a' }] })).toMatch(/^1：series 要写成/); expect(with_({ labels: Array(41).fill('a'), series: [{ values: Array(41).fill(1) }] })).toMatch(/最多 40 项，这里有 41 项/); expect(say('[]')).toMatch(/^1：要写成一对大括号/)
    expect(say(text.slice(0, text.lastIndexOf('}')))).toBe('1：「{」没有收尾，少了一个「}」'); expect(say(text.replace('"斤"', '"斤'))).toBe('5：引号没有收尾，少了一个「"」'); expect(say(text.replace('"bar",', '"bar"'))).toMatch(/^4：这里写得不对/); expect(say(text.replace('"bar",', '"bar"，'))).toMatch(/中文的逗号/)
    expect(bad('pie title 甲\n"a" : 3\n"b" : 很多')).toBe('3：第 2 个数写的是「很多」，不是数字'); expect(bad('pie\n一句话')).toMatch(/^2：看不懂/)
  })
  it('编号只往上数；一行字的记号只看字和数字', () => {
    expect([newChartId('没有'), newChartId('"id": "c2" "id":"c11" "id": "x9"')]).toEqual(['c1', 'c12']); expect(lineMark('**苹果**卖了 [120](https://a.com) 斤，')).toBe(lineMark('苹果卖了120斤')); expect([lineMark('---'), lineMark('甲') === lineMark('乙')]).toEqual(['', false])
    expect(chartsIn('- 列表\n\n    ```chart\n    {}\n    ```\n\n```js\n{}\n```\n\n```chart\n{\n```').map((x: any) => [Boolean(x.chart), x.error?.line])).toEqual([[false, 1]])
  })
})

describe('数据图：排', () => {
  const make = (type: string, series: Array<[string, ...Array<number | null>]>, labels = series[0]!.slice(1).map((_, i) => '第' + (i + 1) + '项'), more = {}) => { const g = chart({ type, title: '标题', unit: '斤', source: '示例数据', labels, series: series.map(([name, ...values]) => ({ name, values })), ...more }); expect(g.error).toBeUndefined(); return g.data }
  const texts = (p: any) => p.items.filter((x: any) => x.kind === 'text'), wide = (x: any) => roughWidth(x.text) * x.size / 14, box = (x: any) => { const w = wide(x), l = x.anchor === 'middle' ? x.x - w / 2 : x.anchor === 'end' ? x.x - w : x.x; return [l, x.y - x.size * 0.8, l + w, x.y + x.size * 0.15] as const }
  const clean = (p: any) => {
    const all = texts(p), wrong: string[] = []
    for (const [i, a] of all.entries()) { const [l, t, r, b] = box(a); if (l < -1 || r > p.w + 1 || t < -1 || b > p.h + 1) wrong.push('出界 ' + a.text); for (const c of all.slice(i + 1)) { const [x, y, z, w] = box(c); if (Math.min(r, z) - Math.max(l, x) > 1 && Math.min(b, w) - Math.max(t, y) > 1) wrong.push('压着 ' + a.text + ' ' + c.text) } }
    if (JSON.stringify(p).includes('null') || /NaN|Infinity/.test(chartSvg(p, () => ''))) wrong.push('坏数')
    return wrong
  }
  it('照参考图：从标题到名称正好 310 高；一组数据里最大的一根是蓝的，别的是灰的；没有刻度和网格，只有一条底线；数写在柱子上', () => {
    const p = chartPicture(make('bar', [['销量', 95, 120, 80, 60, 45]])); expect([p.w, p.high, p.h]).toEqual([672, 310, 336]); expect(p.items.filter((x: any) => x.kind === 'path').map((x: any) => x.tone)).toEqual(['b', 'a', 'b', 'b', 'b']); expect(p.items.filter((x: any) => x.kind === 'line')).toHaveLength(1)
    expect(texts(p).map((x: any) => x.text)).toEqual(['标题', '单位：斤', '95', '第1项', '120', '第2项', '80', '第3项', '60', '第4项', '45', '第5项', '示例数据']); expect(p.spots).toHaveLength(5); expect(texts(chartPicture(make('bar', [['a', 1, 2]], undefined, { source: '年报' }))).at(-1).text).toBe('数据来源：年报')
  })
  it('柱子超过 12 项、名称太长的改成横着；高度不够放的自己加高', () => {
    const flat = (d: any, o = {}) => { const p = chartPicture(d, o), l = p.items.find((x: any) => x.kind === 'line'); return l.x1 === l.x2 }
    expect(flat(make('bar', [['a', ...Array(12).fill(5)]]))).toBe(false); expect(flat(make('bar', [['a', ...Array(13).fill(5)]]))).toBe(true); expect(flat(make('bar', [['a', 1, 2]], ['名称不长', '一个非常非常非常长的名称'.repeat(9)]))).toBe(true); expect(chartPicture(make('bar', [['a', ...Array(40).fill(5)]])).high).toBeGreaterThan(900)
  })
  it('折线只标开头和结尾；一直很高只动一点点的，不画成一条平线；中间缺的断开', () => {
    const p = chartPicture(make('line', [['人', 320, 280, 410, 760]])); expect(texts(p).filter((x: any) => /^\d+$/.test(x.text)).map((x: any) => x.text)).toEqual(['320', '760']); expect(p.items.filter((x: any) => x.kind === 'dot')).toHaveLength(4)
    const ys = chartPicture(make('line', [['体温', 36.5, 36.9, 36.4]])).items.filter((x: any) => x.kind === 'dot').map((x: any) => x.y); expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(80); expect(chartPicture(make('line', [['a', 1, 2, null, 3, 4]])).items.filter((x: any) => x.stroke)).toHaveLength(2)
  })
  it('饼图从大到小、由深到浅；超过 6 项的把小的并成“其他”；百分比加起来正好 100', () => {
    const p = chartPicture(make('pie', [['a', 5, 40, 10, 45]], ['丁', '乙', '丙', '甲'])); expect(p.parts.map((x: any) => x.name)).toEqual(['甲', '乙', '丙', '丁']); expect(p.parts.map((x: any) => x.fade)).toEqual([...p.parts.map((x: any) => x.fade)].sort((a: number, b: number) => a - b)); expect(sharesOf([1, 1, 1])).toEqual([33.4, 33.3, 33.3])
    const many = pieParts(make('pie', [['a', 12, 1, 11, 2, 10, 3, 9, 4]])); expect([many.length, many[5].name, many[5].value]).toEqual([6, '其他（3 项）', 6]); expect(many.reduce((n: number, x: any) => n + x.share, 0)).toBeCloseTo(100); expect(pieParts(make('pie', [['a', 9, 1]], ['其他', '小的']))[1].name).toBe('其他')
  })
  it('随便拼的：字不出界、互相不压；宽的窄的、拖高拖矮都是', () => {
    let seed = 3; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }, wrong: string[] = []
    for (let k = 0; k < 900; k++) {
      const type = ['bar', 'line', 'pie'][rnd(3)]!, n = 1 + rnd(type === 'line' ? 60 : 24), groups = type === 'pie' ? 1 : 1 + rnd(4), top = 10 ** (1 + rnd(8)), num = () => { const v = rnd(1000) / 1000 * top; return type !== 'pie' && !rnd(5) ? -v : rnd(9) ? Math.round(v * 10) / 10 : null }
      const labels = Array.from({ length: n }, (_, i) => [i + 1 + '月', '名字比较长的部门' + i, 'Item number ' + i, '甲'][rnd(4)]!), series = Array.from({ length: groups }, (_, g) => ['第' + g + '组数据', 1 + rnd(9), ...Array.from({ length: n - 1 }, num)] as [string, ...Array<number | null>])
      const d = make(type, series, labels, { title: rnd(3) ? '写着结论的标题，不算短' : '特别长的标题'.repeat(8) }), how = { width: [672, 456, 408, 300][rnd(4)], high: [0, 180, 420][rnd(3)] }, bads = clean(chartPicture(d, how))
      if (bads.length) wrong.push(JSON.stringify([bads.slice(0, 3), type, how, n, groups]))
    }
    expect(wrong.slice(0, 6)).toEqual([])
  })
  it('写在图上的数：一万以上有逗号，一百万以上缩写，一张图用一个单位；画成的 SVG 里字都转过码', () => {
    expect([shortNumber(9800, 15300), shortNumber(15300), shortNumber(1.2e6), shortNumber(360000, 1.2e6), shortNumber(3e8), shortNumber(0, 1e9), shortNumber(-4.6)]).toEqual(['9800', '15,300', '120万', '36万', '3亿', '0', '-4.6'])
    const svg = chartSvg(chartPicture(make('bar', [['a', 1]], ['<img onerror=1>'], { title: '"><script>' })), (t: string, k: string) => k + '="' + t + '"'); expect(svg).toContain('&lt;img'); expect(svg).not.toMatch(/<img|<script/)
  })
})

describe('直接改图表', () => {
  const block = (v: object | string) => F + 'chart\n' + (typeof v === 'string' ? v : JSON.stringify(v)) + '\n' + F
  it('数写坏了的也读得出来给他改；JSON 都不对的读不出来', () => {
    const c = looseChart(block({ id: 'c1', type: 'line', title: '题', labels: ['甲', '乙', '丙'], series: [{ name: '数', values: ['很多', 2] }] })); expect(chartGrid(c)).toEqual([['名称', '数'], ['甲', '很多'], ['乙', '2'], ['丙', '']]); expect(looseChart(block('{ "type": '))).toBeNull(); expect(looseChart(block('[1]'))).toBeNull(); expect(looseChart('一段字')).toBeNull()
    expect(chartGrid(looseChart(block({ series: [] })))).toEqual([['名称', '数值'], ['', '']])
  })
  it('小表格来回换不走样；只有名字空着的组，显示的是代号、不写进去', () => {
    const c = chartOf(readFence(block({ type: 'bar', labels: ['甲', '乙'], series: [{ name: '', values: [1.5, null] }, { name: '今年', values: [-3, 1e6] }] }))).data, g = chartGrid(c); expect(g[0]).toEqual(['名称', '第 1 组', '今年']); expect(gridChart(c, g)).toEqual(c); expect(chartOf(readFence(writeChart(gridChart(c, g)))).data).toEqual(c)
    expect(gridChart(c, [['名称', '去年', '今年'], ['甲', ' 7 ', '1,200']]).series).toEqual([{ name: '去年', values: [7] }, { name: '今年', values: ['1,200'] }])
  })
  it('换不了的说原因：几组数据、有负数的不能画饼；只有一项不能画折线', () => {
    const c = { id: 'a', type: 'bar', title: '', unit: '', source: '', labels: ['甲', '乙'], series: [{ name: '', values: [1, 2] }] }; expect(['bar', 'line', 'pie'].map(t => cannotBe(c, t))).toEqual(['', '', '']); expect(cannotBe({ ...c, series: [...c.series, ...c.series] }, 'pie')).toMatch(/2 组/); expect(cannotBe({ ...c, series: [{ name: '', values: [1, -2] }] }, 'pie')).toMatch(/负数/); expect(cannotBe({ ...c, labels: ['甲'], series: [{ name: '', values: [1] }] }, 'line')).toMatch(/一项/)
  })
})
