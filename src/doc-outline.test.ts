/** 大纲和逐节填写的规矩（doc-outline.ts）：列、改、哪一节归谁、位置跟着字走、写进去、写到一半的、什么时候算写完、断在中间的补得上。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { amended, barred, begun, bodyOf, briefOf, called, carried, changedIn, claimed, countOf, current, filled, finished, follow, halted, holes, numberOf, OUTLINE_FILE, Outlines, outlineOf, pickSection, SECTIONS_MAX, touched, unwritten, withDrafts, type Outline } from './doc-outline.js'
import { log } from './log.js'

const TITLE = '# 京都六日', PLANS = [{ title: '结论', plan: '去不去、花多少' }, { title: '交通', plan: '怎么到、市内怎么走' }, { title: '风险', plan: '可能延误的原因和备用办法' }]
const made = (sections: unknown = PLANS, text = TITLE): Outline => { const o = outlineOf(sections, text.length); if (typeof o === 'string') throw new Error(o); return o }
/** 写一节，返回新的正文和大纲 */
const put = (o: Outline, text: string, id: string, words = `${id} 的正文。`): [string, Outline] => { const r = filled(o, text, id, bodyOf(o.sections.find(s => s.id === id)!, '京都六日', words)); return [r.next, r.outline] }
const states = (o: Outline): string => o.sections.map(s => `${s.id}:${s.state}`).join(' ')

describe('列大纲', () => {
  it('每一节有编号；轮到的那一节标成正写着；都排在标题后面', () => {
    const o = made(); expect(states(o)).toBe('s1:writing s2:todo s3:todo'); expect(o.sections.every(s => s.at === TITLE.length)).toBe(true); expect(countOf(o)).toEqual({ at: 1, of: 3 }); expect(called(o, o.sections[2]!)).toBe('第 3 节「风险」（s3）')
  })
  it.each([
    [[{ title: '1. **结论**', plan: ' 去\n不去 ' }], [['结论', '去 不去']]], [['风险：可能延误的原因', '附录'], [['风险', '可能延误的原因'], ['附录', '']]], [[{ title: '', plan: '预算：住和吃' }], [['预算', '住和吃']]],
    ...['待补充', 'TODO', '…', '无', ''].map(plan => [[{ title: '风险', plan }], [['风险', '']]] as [unknown[], string[][]]), [[{ title: '风险', plan: '风险' }], [['风险', '']]],
  ] as Array<[unknown[], string[][]]>)('%j → %j', (list, want) => { expect(made(list).sections.map(s => [s.title, s.plan])).toEqual(want) })
  it.each([[[], '是空的'], [undefined, '是空的'], [[{ plan: '' }], '第 1 条没有小标题'], [Array.from({ length: SECTIONS_MAX + 1 }, (_, i) => ({ title: 'x' + i, plan: 'y' })), '一份最多']])('不行的说清楚：%#', (list, why) => { expect(outlineOf(list, 0)).toContain(why) })
})

describe('写一节', () => {
  it.each([
    ['正文。', '## 风险\n\n正文。'], ['## 风险\n\n正文。', '## 风险\n\n正文。'], ['# 风险\n正文。', '## 风险\n\n正文。'], ['### 风险\n\n正文。', '## 风险\n\n正文。'], ['## 三、风险\n正文。', '## 三、风险\n\n正文。'],
    ['### 天气\n\n台风。', '## 风险\n\n### 天气\n\n台风。'], ['\n\n# 京都六日\n\n正文。', '## 风险\n\n正文。'], ['# 京都六日\n\n## 风险\n\n正文。\n', '## 风险\n\n正文。'], ['    缩进的代码', '## 风险\n\n    缩进的代码'], ['## 风险', '## 风险'], ['一\r\n二', '## 风险\n\n一\n二'],
  ])('小标题只有一个、都是二级：%j', (words, want) => { expect(bodyOf({ title: '风险' }, '京都六日', words)).toBe(want) })
  it('按顺序写：接在后面，空一行；轮到下一节；写完以后没有占位', () => {
    let [text, o] = put(made(), TITLE, 's1'); expect(text).toBe(`${TITLE}\n\n## 结论\n\ns1 的正文。`); expect(states(o)).toBe('s1:done s2:writing s3:todo'); expect(countOf(o)).toEqual({ at: 2, of: 3 });
    [text, o] = put(o, text, 's2'); [text, o] = put(o, text, 's3'); expect(text).toBe(`${TITLE}\n\n## 结论\n\ns1 的正文。\n\n## 交通\n\ns2 的正文。\n\n## 风险\n\ns3 的正文。`); expect([holes(o), current(o)]).toEqual([[], undefined]); expect(countOf(o)).toEqual({ at: 3, of: 3 }); expect(finished(o).state).toBe('done')
  })
  it('不按顺序写、中间空着一节没写成：先后还是大纲的先后', () => {
    let [text, o] = put(made(), TITLE, 's3'); [text, o] = put(o, text, 's1'); expect(text).toBe(`${TITLE}\n\n## 结论\n\ns1 的正文。\n\n## 风险\n\ns3 的正文。`); expect(text.slice(0, o.sections[1]!.at)).toMatch(/s1 的正文。$/);
    [text, o] = put(o, text, 's2'); expect(text.match(/s\d/g)).toEqual(['s1', 's2', 's3'])
  })
  it('没写成的那一节跳过，接着轮到后面的；都写了才又轮到它', () => {
    const [, o] = put(made(), TITLE, 's1'), bad = begun({ ...o, sections: o.sections.map(s => s.id === 's2' ? { ...s, failed: '写不进磁盘' } : s) }); expect(current(bad)?.id).toBe('s3')
    const [, late] = put(bad, TITLE, 's3'); expect(current(late)?.id).toBe('s2'); const [, all] = put(late, TITLE, 's2'); expect(all.sections[1]).not.toHaveProperty('failed')
  })
  it('写好的、他自己写的、他不要的，都写不进去，各说各的原因', () => {
    const [, o] = put(made(), TITLE, 's1'); expect(barred(o, o.sections[0]!)).toContain('已经写好了'); const his = touched(o, 's2', 'mine')!, gone = touched(his, 's3', 'drop')!
    expect(barred(gone, gone.sections[1]!)).toMatch(/用户自己在写.*跳过它，在聊天里说一声/); expect(barred(gone, gone.sections[2]!)).toMatch(/用户不要了.*不要补回来/); expect(barred(o, o.sections[1]!)).toBeUndefined()
  })
  it('认是哪一节：编号、小标题、光写数字都认；重名的、没有的不猜', () => {
    const o = made([...PLANS, { title: '交通', plan: '再来一节' }]); for (const [ref, id] of [['s3', 's3'], ['S3', 's3'], ['风险', 's3'], ['3', 's3'], [3, 's3'], ['交通', undefined], ['s9', undefined], ['', undefined], [undefined, undefined]] as const) expect(pickSection(o, ref)?.id, String(ref)).toBe(id)
  })
})

describe('改大纲', () => {
  const [text, base] = put(made(), TITLE, 's1')
  it('加、去掉、改名；编号不重用；加在写好的一节后面的，位置跟着它', () => {
    const o = amended(base, { remove: ['s2'], rename: [{ section: '风险', plan: '给新手看的：可能出什么岔子' }], add: [{ title: '预算', plan: '住和吃' }, { title: '准备', plan: '出发前', after: 's1' }] }, 0) as Outline
    expect(o.sections.map(s => [s.id, s.title, s.plan, s.state])).toEqual([['s1', '结论', '去不去、花多少', 'done'], ['s5', '准备', '出发前', 'todo'], ['s3', '风险', '给新手看的：可能出什么岔子', 'todo'], ['s4', '预算', '住和吃', 'todo']]); expect(o.sections[1]!.at).toBe(text.length)
    expect(put(begun(o), text, 's5')[0]).toBe(`${text}\n\n## 准备\n\ns5 的正文。`)
  })
  it('只能动还没写的；他删掉的补不回来；认不出的说清楚；有一样不行，一样都不做', () => {
    const gone = touched(base, 's3', 'drop')!
    for (const [change, why] of [[{ remove: ['s1'] }, '已经写好了'], [{ rename: [{ section: 's1', title: 'x' }] }, '只能动还没写的'], [{ add: [{ title: '风险', plan: '再来' }] }, '用户删掉过'], [{ add: [{ title: '交通', plan: 'x' }] }, '已经有'], [{ remove: ['s9'] }, '没有“s9”'], [{ add: [{ title: '甲', plan: 'x', after: '没有的' }] }, '加不到'], [{ remove: ['s2', 's1'] }, '已经写好了'], [{ add: [{}] }, '没有小标题']] as const) expect(amended(gone, change, 0), JSON.stringify(change)).toContain(why)
    expect(states(gone)).toBe('s1:done s2:writing s3:gone')
  })
})

describe('他动了占位', () => {
  it('点进去要自己写：归他，轮到下一节；没写又走开：还回来；写了：归他；不要了、又要了', () => {
    const o = made(), mine = touched(o, 's1', 'mine')!; expect(states(mine)).toBe('s1:his s2:writing s3:todo'); expect(holes(mine)).toHaveLength(3); expect(mine.news).toEqual([expect.stringContaining('要自己写')])
    const back = touched(mine, 's1', 'back')!; expect(states(back)).toBe('s1:writing s2:todo s3:todo'); expect(back).not.toHaveProperty('news')
    const wrote = claimed(mine, ['s1']); expect(wrote.sections[0]).toMatchObject({ state: 'his' }); expect(wrote.sections[0]).not.toHaveProperty('empty'); expect(holes(wrote)).toHaveLength(2); expect(wrote.news).toEqual([expect.stringContaining('用户自己写了')])
    const drop = touched(o, 's2', 'drop')!; expect(countOf(drop)).toEqual({ at: 1, of: 2 }); expect(numberOf(drop, drop.sections[2]!)).toBe(2); expect(drop.news).toEqual([expect.stringContaining('不要补回来')]); expect(states(touched(drop, 's2', 'keep')!)).toBe('s1:writing s2:todo s3:todo')
  })
  it('对不上的不动：写好的不能不要、没有这一节、写完了、不认识的', () => {
    const [, o] = put(made(), TITLE, 's1'); for (const [id, act] of [['s1', 'drop'], ['s1', 'mine'], ['s2', 'back'], ['s2', 'keep'], ['s9', 'drop'], ['s2', 'x']] as const) expect(touched(o, id, act)).toBeUndefined(); expect(touched(finished(o), 's2', 'drop')).toBeUndefined()
  })
  it('写到一半停下、只有他点进去没写的占位：收尾时一起收走', () => { const mine = touched(put(put(made(), TITLE, 's1')[1], TITLE, 's2')[1], 's3', 'mine')!; expect(unwritten(mine)).toEqual([]); expect(finished(mine).sections[2]!.state).toBe('gone') })
})

describe('位置跟着字走', () => {
  const [one, o1] = put(made(), TITLE, 's1'), [two, o2] = put(o1, one, 's2')
  it('改了前面的一句、删了一段、加了一段：占位还在它该在的地方，再写进去先后不乱', () => {
    for (const now of [two.replace('s1 的正文', '我改过的，长了很多很多'), two.replace('s1 的正文。\n\n', ''), two.replace('s2 的正文。', 's2 的正文。\n\n我加的一段。'), two.replace(TITLE, '# 京都七日\n\n导语。'), two + '\n\n我在最后加的。']) {
      const o = follow(o2, two, now), [next] = put(o, now, 's3'); expect(next, now).toBe(`${now}\n\n## 风险\n\ns3 的正文。`)
    }
  })
  it('界面说占位在哪，就在哪：他在占位下面写的，写进去以后还在下面', () => {
    const now = two + '\n\n尾巴。', [next, done] = put(follow(o2, two, now, { s3: two.length }), now, 's3'); expect(next).toBe(`${two}\n\n## 风险\n\ns3 的正文。\n\n尾巴。`); expect(next.slice(0, done.sections[2]!.at)).toMatch(/s3 的正文。$/)
    for (const odd of [{ s3: -1 }, { s3: 1e9 }, { s3: 1.5 }, { s3: '2' }, { s1: 0 }, { __proto__: 1 }]) expect(put(follow(o2, two, now, odd as Record<string, unknown>), now, 's3')[0]).toContain('s3 的正文。')
  })
  it('全删了、整个换掉：不抛错，占位在字里面', () => { for (const now of ['', '换掉了', '\n\n\n']) { const o = follow(o2, two, now); for (const s of o.sections) expect(s.at).toBeLessThanOrEqual(now.length); expect(put(o, now, 's3')[0]).toContain('s3 的正文。') } })
  it('他改的落在哪一节里说得准；紧跟着加的一段算那一节的', () => {
    for (const [now, want] of [[two.replace('s1 的', '一 的'), ['s1']], [two.replace('s2 的', '二 的'), ['s2']], [two.replace('s1 的', '一 的').replace('s2 的', '二 的'), ['s1', 's2']], [two.replace('s1 的正文。', 's1 的正文。\n\n又一段。'), ['s1']], [two, []]] as const) { const o = follow(o2, two, now); expect(changedIn(o, two, now).map(s => s.id), now).toEqual(want) }
  })
  it('随便怎么改、随便先写哪一节：写好的每一节都在，占位的字从不进正文，先后不乱', () => {
    let seed = 7; const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let round = 0; round < 400; round++) {
      let o = made(Array.from({ length: 5 }, (_, i) => ({ title: `节${i + 1}`, plan: `计划${i + 1}` }))), text = TITLE; const wrote: string[] = []
      while (current(o)) {
        const s = rnd(4) ? current(o)! : unwritten(o)[rnd(unwritten(o).length)]!; [text, o] = put(o, text, s.id, `【${s.id}】正文\n\n- 甲\n- 乙`); wrote.push(s.id)
        if (rnd(2)) { // 他改一处：换几个字、在某一段后面加一段、删掉一段普通的
          const rows = text.split('\n\n'), k = rnd(rows.length), was = text
          if (rnd(3)) rows[k] = rows[k]!.replace(/正文|甲/, m => m + '改') ; else rows.splice(k + 1, 0, `他加的${rnd(99)}`)
          text = rows.join('\n\n'); o = follow(o, was, text)
        }
      }
      expect(text).not.toContain('计划'); expect([...text.matchAll(/【(s\d)】/g)].map(m => m[1])).toEqual(['s1', 's2', 's3', 's4', 's5']); expect(wrote).toHaveLength(5)
    }
  })
  it('一段的末尾跟到哪：这一段变了跟到它的新末尾，后面的变了不动', () => { expect(carried('甲\n\n乙', '甲甲\n\n乙', 1)).toBe(2); expect(carried('甲\n\n乙', '甲\n\n乙乙', 1)).toBe(1); expect(carried('甲\n\n乙', '零\n\n甲\n\n乙', 1)).toBe(4) })
})

describe('停下、接着写、给模型看的', () => {
  const [text, o] = put(made(), TITLE, 's1')
  it('写到一半的字留着：给他看的、导出的都有，放在它该在的地方；计划从来不在里面；接着写时换掉', () => {
    const stop = halted(o, 'user', { half: { id: 's2', text: '坐新干线，先' } }); expect(stop).toMatchObject({ state: 'stopped', why: 'user' }); expect(countOf(stop)).toEqual({ at: 2, of: 3 }); expect(withDrafts(text, stop, '京都六日')).toBe(`${text}\n\n## 交通\n\n坐新干线，先`); expect(withDrafts(text, o)).toBe(text); expect(withDrafts(text, undefined)).toBe(text)
    const again = begun(stop); expect(again).not.toHaveProperty('why'); const [, done] = put(again, text, 's2', '坐新干线，先到大阪。'); expect(done.sections[1]).not.toHaveProperty('draft')
  })
  it('都写好了才停的，就是写完了', () => { let [t, x] = put(o, text, 's2'); [t, x] = put(x, t, 's3'); expect(halted(x, 'early').state).toBe('done') })
  it('写到哪了：写好的带开头几个字，没写的带计划，他写的、不要的分得清', () => {
    const x = touched(claimed(touched(o, 's2', 'mine')!, ['s2']), 's3', 'drop')!, words = briefOf(x, text); expect(words).toBe('s1 「结论」：写好了，开头是“s1 的正文。”\ns2 「交通」：用户自己写的'); expect(briefOf(o, text)).toMatch(/s2 「交通」：还没写，计划：怎么到/)
  })
})

describe('存', () => {
  let dir = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tercet-dsh-outline-')) })
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })
  it('单独一个文件，每一节有编号、计划、状态；断在中间的照正文的指纹补', async () => {
    const a = new Outlines(), [, next] = put(made(), TITLE, 's1'); await a.put(dir, made()); expect(JSON.parse(readFileSync(join(dir, OUTLINE_FILE), 'utf8')).sections[0]).toMatchObject({ id: 's1', plan: '去不去、花多少', state: 'writing' })
    await a.prepare(dir, next, 'new'); expect(states(new Outlines().get(dir, 'new')!)).toBe('s1:done s2:writing s3:todo'); expect(states(new Outlines().get(dir, 'old')!)).toBe('s1:writing s2:todo s3:todo'); expect(new Outlines().get(dir, 'old')).not.toHaveProperty('pending')
    await a.settle(dir, next); expect(readFileSync(join(dir, OUTLINE_FILE), 'utf8')).not.toContain('pending'); expect(a.serial(dir)).toBe(3)
  })
  it('没有、读不懂、样子不对的：当没有大纲，不抛错', () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined); expect(new Outlines().get(dir)).toBeUndefined(); expect(warned).not.toHaveBeenCalled()
    for (const bad of ['{', '[]', '{"state":"writing","sections":[{"id":1}]}']) { writeFileSync(join(dir, OUTLINE_FILE), bad); expect(new Outlines().get(dir)).toBeUndefined() } expect(warned).toHaveBeenCalledTimes(3)
  })
})
