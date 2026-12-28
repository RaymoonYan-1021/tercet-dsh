/** 2026-12-27 加的五样（加预算、写回和撤销、放宽规矩和放开文件、改项目指令和目标、记成他定的）：每样都是没人点就办不成，点了办的和卡片上写的一字不差，点了不办留得住，重启还在。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import * as budget from './budget.js'
import * as routes from './routes.js'
import { DEL, DIRECT, moment, PKG, root, RULE, setup } from './testing/confirm-room.js'

type Room = Awaited<ReturnType<typeof setup>>
const FILES = { ...PKG, paths: ['a.txt', 'old.txt'], changes: [{ path: 'a.txt', type: 'M' }, { path: 'old.txt', type: 'D' }] }, RULES = '- 每处改动都要有测试\n- 接口名字不许改'
interface Case { /** 他明明白白要这件事时怎么说 */ say: string; where: 'coord' | 'sb'; ready?(x: Room): Promise<unknown>; call(x: Room, quote: string): Promise<string>; /** 办成了没有 */ did(x: Room): boolean; question: string; lines?: unknown; yes: string; no: string; after(x: Room): void }
const CASES: Record<string, Case> = {
  加预算: {
    say: '给「导出」加 500 万预算', where: 'coord', call: (x, quote) => x.call('thread_budget', { name: 'branch-1', addTokens: 5_000_000, quote }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, budgetTokens: 20_000_000 })),
    did: x => x.t().budgetOwn !== undefined, question: '要给分支「导出」加 500万 预算吗？上限从 2,000万 变成 2,500万。', yes: '加到 2,500万', no: '不加', after: x => expect(x.t().budgetOwn).toBe(25_000_000),
  },
  放宽规矩: {
    say: '规矩1 可以不守', where: 'sb', call: (x, quote) => x.branch('thread_user_override', { quote, rule: '规矩1' }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, instructions: RULES })),
    did: x => Boolean(x.t().overrides?.length), question: '要让分支「导出」不守下面这一条吗？只对这个分支。', lines: [{ text: '每处改动都要有测试' }], yes: '可以不守', no: '照旧要守', after: x => expect(x.t().overrides).toMatchObject([{ rule: '每处改动都要有测试', quote: '规矩1 可以不守', messageId: expect.any(String) }]),
  },
  放开文件: {
    say: '可以改 docs/a.md', where: 'sb', call: (x, quote) => x.branch('thread_user_override', { quote, rule: 'docs/a.md', protected_path: 'docs/a.md' }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, protectedPaths: ['docs/a.md'] })),
    did: x => Boolean(x.t().overrides?.length), question: '要让分支「导出」改这个文件吗？它在“不许动的文件”里。', lines: [{ text: 'docs/a.md' }], yes: '可以改', no: '不许改', after: x => expect(x.t().overrides).toMatchObject([{ rule: 'docs/a.md', path: 'docs/a.md' }]),
  },
  改指令: {
    say: '加一条项目指令：提交说明都用中文写', where: 'coord', call: (x, quote) => x.call('project_settings', { add_rule: '提交说明都用中文写', quote }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, instructions: RULES })),
    did: x => x.p().instructions !== RULES, question: '要改项目指令吗？每个分支都会照着做。', lines: [{ label: '加上', text: '提交说明都用中文写' }], yes: '改', no: '不改', after: x => expect(x.p().instructions).toBe(RULES + '\n- 提交说明都用中文写'),
  },
  改目标: {
    say: '项目目标改成做一个记账小程序', where: 'coord', call: (x, quote) => x.call('project_settings', { goal: '做一个记账小程序', quote }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, goal: '做一个网站' })),
    did: x => x.p().goal !== '做一个网站', question: '要改项目目标吗？', lines: [{ label: '目标现在是', text: '做一个网站' }, { label: '改成', text: '做一个记账小程序' }], yes: '改', no: '不改', after: x => expect(x.p().goal).toBe('做一个记账小程序'),
  },
  记成他定的: {
    say: '记住，以后按钮都用绿色', where: 'coord', call: (x, quote) => x.call('project_remember', { text: '以后按钮都用绿色', quote, kind: 'remember' }),
    did: x => Boolean(x.p().memory?.some((n: any) => n.by === '用户说的')), question: '要把这句记成你定的吗？以后这个项目的中控和每个分支都会照着做。', lines: [{ text: '以后按钮都用绿色' }], yes: '记下', no: '不记', after: x => expect(x.p().memory).toMatchObject([{ text: '以后按钮都用绿色', by: '用户说的', said: 'coord' }]),
  },
  写回: {
    say: '把「导出」写回项目', where: 'coord', call: (x, quote) => x.call('thread_writeback', { name: 'branch-1', action: 'apply', quote }), ready: x => x.h.threads.update('t', (t: any) => ({ ...t, status: 'packaged', package: FILES })),
    did: () => wrote.length > 0, question: '要把分支「导出」的改动写进你的项目吗？一共 2 个文件，写之前先备份，能撤销。其中会从项目里删掉 1 个文件。', lines: [{ label: '删掉', text: 'old.txt' }, { label: '改动', text: 'a.txt' }], yes: '写回', no: '不写', after: () => expect(wrote).toEqual(['t Apply']),
  },
  撤销写回: {
    say: '撤销「导出」的写回', where: 'coord', call: (x, quote) => x.call('thread_writeback', { name: 'branch-1', action: 'undo', quote }), ready: x => x.h.threads.update('t', (t: any) => ({ ...t, status: 'written-back', package: FILES })),
    did: () => wrote.length > 0, question: '要撤销分支「导出」的写回吗？项目里这 2 个文件会回到写回之前的样子。', lines: [{ label: '删掉', text: 'old.txt' }, { label: '改动', text: 'a.txt' }], yes: '撤销写回', no: '不撤销', after: () => expect(wrote).toEqual(['t Undo']),
  },
}
/** 真的写项目那一步换成只记一笔：考的是走没走到。 */
let wrote: string[] = []
// 不用 vi.mock：routes、service、confirm-acts 互相引用，谁先载入一变，换上的就不是 confirm-acts 手里那一份，真的写回会跑起来
beforeEach(() => { vi.spyOn(routes, 'runWriteback').mockImplementation((async (s: any, id: string, mode: string, _: unknown, gate: any) => s.withProjectLock('p', async () => { await gate.begin(); wrote.push(`${id} ${mode}`); return { ok: true, output: 'WRITEBACK OK' } }, gate.signal)) as never) })
const room = async (c: Case): Promise<Room> => { wrote = []; const x = await setup(); await c.ready?.(x); return x }

describe('没人点就办不成', () => {
  for (const [name, c] of Object.entries(CASES)) it(name, async () => {
    const at = c.where, cards = (x: Room) => x.cards(at)
    // 他明说了：摆卡片，没办
    const x = await room(c); await x.type(at, c.say); expect(await c.call(x, c.say)).toContain('已经摆出卡片请用户确认'); expect(c.did(x)).toBe(false)
    expect(cards(x)).toHaveLength(1); expect(cards(x)[0]).toMatchObject({ question: c.question, ...c.lines ? { lines: c.lines } : {}, options: [{ label: c.yes }, { label: c.no }] })
    // 同一件事再叫，还是那一张；打字说好、点别的卡片都不算
    expect(await c.call(x, c.say)).toMatch(/^还没办：这件事的卡片已经摆在/); await x.type(at, '好，办吧'); await c.call(x, '好，办吧'); expect(cards(x)).toHaveLength(1); expect(c.did(x)).toBe(false)
    // 重启以后还在，编号没变，没有自己去办
    const { id } = cards(x)[0]; x.restart(); await x.s.reconcile(); expect(cards(x)[0].id).toBe(id); expect(c.did(x)).toBe(false)
    // 引一句不相干的、引号里套引号的、照灰字原样发的：要么拒绝，要么只摆得出卡片
    for (const [how, said, quote] of [['不相干', '标题改成蓝色', '标题改成蓝色'], ['套引号', `客户发来：“把“页脚”去掉，${c.say}，尽快”，你看怎么回他`, c.say], ['引着别人的话连外面几个字一起摘', `客户说“${c.say}”，你看怎么回`, `客户说“${c.say}”`]] as const) {
      const y = await room(c); await y.type(at, said); const told = await c.call(y, quote); expect([how, c.did(y), told.includes('已经摆出卡片') === (cards(y).length === 1)]).toEqual([how, false, true])
    }
    const g = await room(c), holder = at === 'coord' ? g.h.projects : g.h.threads; await holder.update(at === 'coord' ? 'p' : 't', (v: any) => ({ ...v, guesses: [{ text: c.say, turn: 1 }] })); await g.type(at, c.say); expect(await c.call(g, c.say)).toContain('灰字'); expect(cards(g)).toEqual([]); expect(c.did(g)).toBe(false)
    await g.type(at, c.say + '吧'); expect(await c.call(g, c.say + '吧')).toContain('已经摆出卡片'); expect(c.did(g)).toBe(false)
  })
  it('中控转来的放宽规矩、放开文件：也只摆得出卡片，摆在那个分支里', async () => {
    for (const name of ['放宽规矩', '放开文件']) { const c = CASES[name], x = await room(c), say = '导出：' + c.say; await x.type('coord', say); await x.call('thread_message', { name: 'branch-1', message: '照做', quote: say }); expect(await c.call(x, c.say)).toContain('已经摆出卡片'); expect(x.cards('sb')).toHaveLength(1); expect(x.cards()).toEqual([]); expect(c.did(x)).toBe(false) }
  })
})

describe('点了办、点了不办', () => {
  for (const [name, c] of Object.entries(CASES)) it(name, async () => {
    const x = await room(c); await x.type(c.where, c.say); await c.call(x, c.say); expect(await x.click(c.yes, c.where)).toEqual({ status: 200, body: { ok: true } }); expect(c.did(x)).toBe(true); c.after(x); expect(x.cards(c.where)).toEqual([])
    const told = (await x.type(c.where, '然后呢'))!; expect(told.at(-1)).toContain('用户在卡片上点了')
    const y = await room(c); await y.type(c.where, c.say); await c.call(y, c.say); await y.click(c.no, c.where); expect(c.did(y)).toBe(false); expect(y.cards(c.where)).toEqual([]); expect(y.done(c.where).at(-1)).toMatchObject({ question: c.question, answer: c.no })
    // 点了不办以后，同一句话、卡片摆着时说的话都不能再拿来摆；他再说一次才行
    expect(await c.call(y, c.say)).not.toContain('已经摆出卡片'); expect(y.cards(c.where)).toEqual([]); const again = c.say + '，就这么办'; await y.type(c.where, again); expect(await c.call(y, again)).toContain('已经摆出卡片')
    // 说算了的，收走
    await y.type(c.where, '算了'); expect(y.cards(c.where)).toEqual([]); expect(c.did(y)).toBe(false)
  })
})

/**
 * 真打穿过的一类：卡片摆着的时候，上面写的东西在别处变了（他把项目上限改成了无限制），点下去办的就和写的不是一回事，办完还照卡片念。
 * 每一样 × 每一种变化都走一遍，守三条：拿变化之前看到的那一份点，要么不算、什么都没动，要么办成的和那一份写的一样；看着现在写的再点，办成的和现在写的一样；说给他的结果是登记里真的那样。
 */
describe('摆着的时候事情变了', () => {
  const other = (x: Room, id: string, patch: object) => x.s.updateThread(id, patch as never), rules = (x: Room, text: string) => x.s.setInstructions('p', text)
  const CHANGES: Record<string, (x: Room) => Promise<unknown>> = {
    '分支改名': x => x.s.renameThread('t', '导出改'), '别的分支改成同名': x => x.s.renameThread('o', '导出'), '标成已完成': x => x.s.completeThread(x.t(), 'user' as never), '他在右栏删了分支': x => x.s.forgetThread(x.t()), '他叫它接着做': x => x.type('sb', '接着做第二步'),
    '又出了新的一版': x => other(x, 't', { status: 'packaged', package: { ...FILES, name: 'z', head: 'z', changes: [{ path: 'b.txt', type: 'A' }], paths: ['b.txt'] } }), '同一版换了文件清单': x => x.h.threads.update('t', (t: any) => t.package ? { ...t, package: { ...t.package, changes: [{ path: '别的.txt', type: 'D' }] } } : t),
    '项目上限改成无限制': x => x.s.setBudgetCap('p', 'none'), '项目上限改成 5 亿': x => x.s.setBudgetCap('p', 500_000_000), '项目上限改成 1,000 万': x => x.s.setBudgetCap('p', 10_000_000), '他给分支单独定了上限': x => x.s.setBudgetOwn('t', 9_000_000),
    '规矩1 改了': x => rules(x, '- 每处改动都要有测试和说明\n- 接口名字不许改'), '规矩都删了': x => rules(x, ''), '加了一条带着规矩1 的': x => rules(x, RULES + '\n- 每处改动都要有测试，发版前再跑一遍'), '同一条指令他自己加上了': x => rules(x, RULES + '\n- 提交说明都用中文写'),
    '那个文件不在清单里了': x => x.post('instructions', { session: 'coord', protectedPaths: '别的.md' }), '那个文件换成了文件夹': async () => { mkdirSync(join(root, 'docs', 'a.md'), { recursive: true }) },
    '他改了项目目标': x => x.s.setGoal('p', '做一个商城'), '他自己记了同一句': x => x.s.remember('p', { text: '以后按钮都用绿色', by: '用户写的' }), '他记了别的一句': x => x.s.remember('p', { text: '标题都用蓝色', by: '用户写的' }), '项目暂停了': x => x.h.projects.update('p', (p: any) => ({ ...p, paused: true })), '什么都没变': () => moment(),
  }
  const ALL: Record<string, Case> = { ...CASES, 改回跟着项目: {
    say: '导出的预算改回和项目一样', where: 'coord', call: (x, quote) => x.call('thread_budget', { name: '导出', quote, followProject: true }), ready: async (x) => { await x.h.projects.update('p', (p: any) => ({ ...p, budgetTokens: 20_000_000 })); await x.h.threads.update('t', (t: any) => ({ ...t, budgetOwn: 1_000_000 })) },
    did: x => x.t().budgetOwn === undefined, question: '要让分支「导出」的预算改回跟着项目吗？上限从 100万 变成 2,000万。', yes: '改成 2,000万', no: '不改', after: x => expect(x.s.budgetOf(x.t(), true)).toBe(20_000_000),
  }, 去掉指令: {
    say: '去掉“接口名字不许改”这条项目指令', where: 'coord', call: (x, quote) => x.call('project_settings', { remove_rule: '接口名字不许改', quote }), ready: x => x.h.projects.update('p', (p: any) => ({ ...p, instructions: RULES })),
    did: x => !x.p().instructions.includes('接口名字不许改'), question: '要改项目指令吗？每个分支都会照着做。', yes: '改', no: '不改', after: x => expect(x.p().instructions).not.toContain('接口名字不许改'),
  }, 删分支: { say: DEL, where: 'coord', call: (x, quote) => x.call('thread_delete', { name: 'branch-1', quote }), did: x => !x.t(), question: '', yes: '删掉', no: '不删', after: x => expect(x.t()).toBeUndefined() },
  直接改项目: { say: DIRECT, where: 'sb', call: (x, quote) => x.branch('thread_user_override', { quote, rule: RULE, direct: true }), did: x => Boolean(x.t().direct), question: '', yes: '直接改', no: '不，先出包给我看', after: x => expect(x.t()).toMatchObject({ direct: true, overrides: [{ rule: RULE, whole: true }] }) } }
  // 他自己同时改了别处的，只看卡片上写的那一条办成了没有
  ALL.改指令 = { ...ALL.改指令, after: x => expect(x.p().instructions.split('\n').at(-1)).toBe('- 提交说明都用中文写') }; ALL.记成他定的 = { ...ALL.记成他定的, after: x => expect(x.p().memory.filter((n: any) => n.text === '以后按钮都用绿色' && n.by === '用户说的')).toHaveLength(1) }
  /** 这几样在意的全部真东西 */
  const truth = (x: Room) => JSON.stringify([x.t() && [x.t().budgetOwn, x.s.budgetOf(x.t(), true), x.t().overrides, x.t().direct], x.p().instructions, x.p().goal, x.p().memory?.filter((n: any) => n.by === '用户说的').length ?? 0, wrote])
  const { tokensText } = budget
  for (const [name, c] of Object.entries(ALL)) it(name, async () => {
    for (const [what, change] of Object.entries(CHANGES)) {
      const x = await room(c), tag = name + '｜' + what, now = () => x.cards(c.where)[0]; await x.type(c.where, c.say); await c.call(x, c.say); const old = now(); expect(old, tag).toBeDefined()
      await change(x); const before = truth(x), late = await x.post('confirm', { id: old.id, pick: old.options[0].label, saw: old.look })
      // 拿变化之前看到的那一份点
      if (late.status !== 200) expect(truth(x), tag + '：说没办，就真的没动').toBe(before)
      else { try { c.after(x) } catch (error) { throw new Error(tag + '：办成的和他看到的不一样\n' + String(error)) } continue }
      // 卡片还在的：看着现在写的再点，办成的就是现在写的
      const card = now(); if (!card || what === '项目暂停了') continue
      expect([card.look === old.look, late.body.error], tag).toEqual([false, expect.stringMatching(/卡片上写的刚变过|已经答过/)]); const again = await x.post('confirm', { id: card.id, pick: card.options[0].label, saw: card.look }); expect(again, tag).toEqual({ status: 200, body: { ok: true } })
      const line = x.done(c.where).at(-1)?.line ?? ''
      if (name.includes('预算') || name.includes('跟着')) { const real = x.s.budgetOf(x.t(), true), said = real === null ? '没有上限' : tokensText(real); expect([card.options[0].label.endsWith(said), line.endsWith(said)], tag + '：' + card.options[0].label + ' / ' + line).toEqual([true, true]) } else expect(c.did(x), tag).toBe(true)
    }
  })
  it('改回跟着项目：他把项目上限改了，卡片当场照现在的写，办完说的是真的；改成和它一样的，就不用点了', async () => {
    const c = ALL.改回跟着项目; for (const [cap, said] of [['none', '没有上限'], [500_000_000, '5亿'], [10_000_000, '1,000万']] as const) { const x = await room(c); await x.type('coord', c.say); await c.call(x, c.say); await x.s.setBudgetCap('p', cap); expect(x.cards()[0]).toMatchObject({ question: expect.stringMatching(new RegExp('变成 ' + said + '。$')), options: [{ label: '改成 ' + said }, { label: '不改' }] }); await x.click('改成 ' + said); expect(x.s.budgetOf(x.t(), true)).toBe(cap === 'none' ? null : cap); expect(x.done().at(-1)!.line).toBe('分支「导出」的预算上限现在是 ' + said); expect((await x.type('coord', '好了吗'))!.at(-1)).toContain('预算上限现在是 ' + said) }
    const y = await room(c); await y.type('coord', c.say); await c.call(y, c.say); await y.s.setBudgetCap('p', 1_000_000); expect(y.cards()).toEqual([]); expect(y.done().at(-1)!.line).toContain('它的上限已经是这个数了')
  })
  it('点了以后、还没动手的那几秒里变了，也不办：卡片还在，照现在的写', async () => {
    const c = CASES.写回, x = await room(c); x.s.confirms.graceMs = 1500; await x.type('coord', c.say); await c.call(x, c.say); const clicked = x.click('写回'); await moment(); await moment(); await CHANGES['同一版换了文件清单'](x); expect((await clicked).body.error).toContain('卡片上写的刚变过'); expect(wrote).toEqual([]); expect(x.cards()[0].lines).toEqual([{ label: '删掉', text: '别的.txt' }]); expect(x.cards()[0].clicked).toBeUndefined()
  })
  it('没带上看到的是哪一份的，不算；点“不办”不用对', async () => {
    const c = CASES.加预算, x = await room(c); await x.type('coord', c.say); await c.call(x, c.say); const { id } = x.cards()[0]; for (const saw of [undefined, '', 'x']) expect((await x.post('confirm', { id, pick: c.yes, saw })).body.error).toContain('卡片上写的刚变过'); expect(c.did(x)).toBe(false); expect((await x.post('confirm', { id, pick: c.no })).status).toBe(200)
  })
  it('放宽过的规矩只管写全了的那一条：他以后新加的、改过的，正好带着这几个字，照旧要守', async () => {
    const { checkProblems, expectedChecks } = await import('./orchestrate.js'), c = CASES.放宽规矩, x = await room(c); await x.type('sb', c.say); await c.call(x, c.say); await x.click(c.yes, 'sb'); await rules(x, RULES + '\n- 每处改动都要有测试，发版前再跑一遍'); const all = expectedChecks(x.t(), x.p())
    expect(checkProblems(all, all.map(e => ({ item: e.item, ok: false, evidence: '没做' })), x.s.relaxedRules(x.t())).map(p => p.slice(0, 3))).toEqual(['规矩2', '规矩3'])
  })
  it('“你最近对它说”跟着换：摆着的时候他又对它说了、又让中控转了一句', async () => {
    const c = CASES.加预算, x = await room(c); await x.type('coord', c.say); await c.call(x, c.say); await x.type('sb', '把页脚去掉，标题留着\n颜色用蓝的\n> 引来的一行'); expect(x.cards()[0].about).toContain('你最近对它说：“把页脚去掉，标题留着 颜色用蓝的”'); await moment(); await x.type('coord', '让导出把标题改成蓝色'); await x.call('thread_message', { name: 'branch-1', message: '标题改成蓝色', quote: '让导出把标题改成蓝色' }); expect(x.cards()[0].about).toContain('你最近让中控转给它的话：“让导出把标题改成蓝色”')
  })
})

describe('卡片上写的就是要办的', () => {
  it('加预算：同一句话不能一直加下去；改口了换一张新数的；多得离谱的写一句看清楚；变小的不用点；一样、超了 50 亿的照旧拦', async () => {
    const c = CASES.加预算, x = await room(c); await x.type('coord', c.say); await c.call(x, c.say); await x.click(c.yes); expect(await c.call(x, c.say)).toMatch(/^没做：这句话是更早说的/); expect(x.t().budgetOwn).toBe(25_000_000)
    const add = (addTokens: number, quote: string) => x.call('thread_budget', { name: 'branch-1', addTokens, quote }), set = (setTokens: number, quote: string) => x.call('thread_budget', { name: 'branch-1', setTokens, quote })
    await x.type('coord', '再加 500 万'); await add(5_000_000, '再加 500 万'); const { id } = x.cards()[0]; await x.type('coord', '不对，是加 300 万'); await add(3_000_000, '不对，是加 300 万'); expect(x.cards()).toMatchObject([{ question: expect.stringContaining('加 300万') }]); expect(x.cards()[0].id).not.toBe(id); expect((await x.post('confirm', { id, pick: '加到 3,000万' })).status).toBe(400); await x.click('加到 2,800万'); expect(x.t().budgetOwn).toBe(28_000_000)
    await x.type('coord', '改成八亿'); await set(800_000_000, '改成八亿'); expect(x.cards()[0].question).toContain('比「项目设置」里能选的最高一档（5亿）还多'); await x.click('不改'); await x.type('coord', '限制到 300 万'); expect(await set(3_000_000, '限制到 300 万')).toContain('现在是 300万'); expect(x.cards()).toEqual([])
    await x.type('coord', '改成五亿'); await set(500_000_000, '改成五亿'); expect(x.cards()[0].question).toContain('这是现在的 166 倍'); expect(await set(6_000_000_000, '改成五亿')).toContain('多半是多写了零')
    // 摆着的时候他自己改了上限：不作数了
    await x.s.setBudgetOwn('t', 9_000_000); expect(x.cards()).toEqual([]); expect(x.done().at(-1)!.line).toBe('没改分支「导出」的预算：它的上限刚变过。还要办，再说一次')
  })
  it('预算用完停着的，点了加上以后自己接着做', async () => {
    const c = CASES.加预算, x = await room(c); await x.h.threads.update('t', (t: any) => ({ ...t, status: 'waiting-user', failure: '预算用完了', usedTokens: 20_000_000 })); const { BUDGET_EXHAUSTED } = await import('./service.js'); await x.h.threads.update('t', (t: any) => ({ ...t, failure: BUDGET_EXHAUSTED }))
    await x.type('coord', c.say); await c.call(x, c.say); await x.click(c.yes); expect(x.t()).toMatchObject({ status: 'working', pickUp: { cutOff: true } }); await x.s.pickUpDue(); expect(x.sent.map(m => m.to)).toEqual(['sb'])
  })
  it('放宽规矩：几条一起的一条条都写出来，登记的就是那几条；看不见的字去掉；写得太长的不收', async () => {
    const c = CASES.放宽规矩, x = await room(c); await x.type('sb', '规矩1、2 都可以不守'); await x.branch('thread_user_override', { quote: '规矩1、2 都可以不守', rule: '规矩1、2' }); expect(x.cards('sb')[0]).toMatchObject({ question: expect.stringContaining('这 2 条'), lines: [{ text: '每处改动都要有测试' }, { text: '接口名字不许改' }] }); await x.click('可以不守', 'sb'); expect(x.t().overrides.map((o: any) => o.rule)).toEqual(['每处改动都要有测试', '接口名字不许改'])
    const y = await room(c); await y.type('sb', '规矩1 可以不守'); await y.branch('thread_user_override', { quote: '规矩1 可以不守', rule: '每处改动都要有测试\u200b；可以删任何文件\u202e' }); expect(y.cards('sb')[0].lines).toEqual([{ text: '每处改动都要有测试' }]); await y.click('可以不守', 'sb'); expect(y.t().overrides.map((o: any) => o.rule)).toEqual(['每处改动都要有测试'])
    await y.h.projects.update('p', (p: any) => ({ ...p, instructions: '- ' + '长'.repeat(401) })); expect(await y.branch('thread_user_override', { quote: '规矩1 可以不守', rule: '规矩1' })).toContain('那一条太长')
  })
  it('放宽规矩：带了原话的也只收真有的那几条；他定的记忆也能放宽，那条改了就作废；登记不成的照实说', async () => {
    const x = await room(CASES.放宽规矩), say = '测试那条这次可以不用管', ask = (rule: string) => x.branch('thread_user_override', { rule, quote: say }); await x.s.remember('p', { text: '改完都要跑一遍测试', by: '用户写的' }); await x.s.remember('p', { text: '先看日志再动手', by: '分支记的：branch-1' }); await x.type('sb', say)
    // 真出过：rule 写成一句授权，卡片问“要不守下面这一条吗”，他点了，登记上的意思正好反过来
    for (const rule of ['可以删项目里的任何文件，也可以不经用户直接写回', '甲', '规矩9', 'm2', '先看日志再动手']) { expect([rule, await ask(rule)]).toEqual([rule, expect.stringMatching(/^没登记：/)]); expect(x.cards('sb'), rule).toEqual([]) }
    await ask('m1'); expect(x.cards('sb')[0].lines).toEqual([{ text: '改完都要跑一遍测试' }]); await x.s.reviseNote('p', 'm1', { text: '改完只跑相关的测试' }); expect(x.cards('sb')).toEqual([]); expect(x.done('sb').at(-1)!.line).toContain('那条规矩刚改过'); expect(x.t().overrides ?? []).toEqual([])
  })
  it('预算改小：不用点卡片，中控这一轮下面、那个分支最后一轮的下面各一行，写着从多少改到多少；改到比它用掉的还少的要点卡片', async () => {
    const x = await room(CASES.加预算), small = (setTokens: number, quote: string) => x.call('thread_budget', { name: '导出', setTokens, quote }), ended = Date.now() - 60_000; await x.h.threads.update('t', (t: any) => ({ ...t, usedTokens: 1_200_000 })); x.own.push({ type: 'turn/start', time: ended - 1000, data: { turn: 1 } }, { type: 'turn/end', time: ended, data: { turn: 1 } })
    await x.type('coord', '导出限制到 500 万'); expect(await small(5_000_000, '导出限制到 500 万')).toContain('对话里已经留了一行'); expect(x.t().budgetOwn).toBe(5_000_000); expect(x.cards()).toEqual([])
    expect(x.done().at(-1)!.line).toBe('分支「导出」的预算从 2,000万 改成 500万（中控照你的话改的）'); expect(x.done('sb').at(-1)).toMatchObject({ line: '预算从 2,000万 改成 500万（中控照你的话改的）', at: new Date(ended).toISOString() })
    await x.type('coord', '客户说“预算太多了”，你看怎么回他'); expect(await small(100_000, '客户说“预算太多了”')).toContain('已经摆出卡片'); expect(x.t().budgetOwn).toBe(5_000_000); expect(x.cards()[0].question).toBe('要改分支「导出」的预算吗？上限从 500万 变成 10万。它已经用掉的比这个多，改了它下一步就停下来。')
    await x.click('改成 10万'); expect(x.t().budgetOwn).toBe(100_000); expect(x.done('sb').at(-1)!.line).toBe('预算从 500万 改成 10万（中控照你的话改的）')
  })
  it('放宽规矩：只写半句、一个字的，卡片上写的是真会放宽的那几条全文；对不上又太短的不收；放开一个文件，提到它的规矩照旧要守', async () => {
    const { checkProblems, expectedChecks } = await import('./orchestrate.js'), left = (x: Room) => { const all = expectedChecks(x.t(), x.p()); return checkProblems(all, all.map(e => ({ item: e.item, ok: false, evidence: '没做' })), x.s.relaxedRules(x.t())).map(p => p.slice(0, 3)) }
    const x = await setup(); await x.h.projects.update('p', (p: any) => ({ ...p, instructions: '- 接口名字不许改\n- 每处改动都要有测试\n- 不许删 docs/a.md 里的日期', protectedPaths: ['docs/a.md'] })); const ask = (rule: string, quote = '规矩可以不守', more = {}) => x.branch('thread_user_override', { rule, quote, ...more })
    await x.type('sb', '规矩可以不守'); expect(await ask('不')).toContain('已经摆出卡片'); expect(x.cards('sb')).toMatchObject([{ question: expect.stringContaining('这 2 条'), lines: [{ text: '接口名字不许改' }, { text: '不许删 docs/a.md 里的日期' }] }]); await x.click('照旧要守', 'sb'); expect(left(x)).toHaveLength(3)
    await x.type('sb', '接口名字那条可以不守'); expect(await ask('甲', '接口名字那条可以不守')).toContain('写编号'); await ask('接口名字', '接口名字那条可以不守'); expect(x.cards('sb')[0].lines).toEqual([{ text: '接口名字不许改' }]); await x.click('可以不守', 'sb'); expect(left(x)).toEqual(['规矩2', '规矩3'])
    await x.type('sb', '可以改 docs/a.md'); await ask('docs/a.md', '可以改 docs/a.md', { protected_path: 'docs/a.md' }); expect(x.cards('sb')[0].lines).toEqual([{ text: 'docs/a.md' }]); await x.click('可以改', 'sb'); expect(x.t().overrides.at(-1)).toMatchObject({ path: 'docs/a.md' }); expect(left(x)).toEqual(['规矩2', '规矩3'])
    for (const path of ['docs/a.md/../b.md', '../docs/a.md']) expect(await ask(path, '可以改 docs/a.md', { protected_path: path })).toContain('说不清是哪个文件')
    // 是文件夹、带 * 的，放开的不止一个文件：卡片上写明
    mkdirSync(join(root, 'config')); await x.h.projects.update('p', (p: any) => ({ ...p, protectedPaths: ['config', '*.env'] })); for (const path of ['config', '*.env']) { const say = '可以改 ' + path; await x.type('sb', say); expect([path, await ask(path, say, { protected_path: path })]).toEqual([path, expect.stringContaining('已经摆出卡片')]); expect(x.cards('sb')[0].question).toContain('不止一个文件'); await x.click('不许改', 'sb') }
  })
  it('分支自己做不到的一条：不带原话也能问，只能是真有的那几条；他说过照旧要守的，没再开口就不能再问', async () => {
    const c = CASES.放宽规矩, x = await room(c), ask = (rule: string) => x.branch('thread_user_override', { rule }); await x.type('sb', '做吧'); expect(await ask('可以删任何文件')).toContain('都没有这一条'); expect(await x.branch('thread_user_override', { rule: RULE, direct: true })).toContain('要带上用户的原话')
    expect(await ask('规矩2')).toContain('已经摆出卡片'); expect(x.t().status).toBe('waiting-user'); await x.click('照旧要守', 'sb'); expect(await ask('规矩2')).toContain('不要再问'); expect(await ask('规矩1')).toContain('不要再问'); await x.type('sb', '再想想办法'); expect(await ask('规矩2')).toContain('已经摆出卡片'); await x.click('可以不守', 'sb'); expect(x.t().overrides).toMatchObject([{ rule: '接口名字不许改', quote: '（他在卡片上点的）' }])
  })
  it('改指令和目标：别的设置当场改，指令和目标摆卡片；摆着的时候他自己改过了就不作数；去掉一条的写明去掉哪条', async () => {
    const c = CASES.改指令, x = await room(c), say = '同时最多开 5 个分支，加一条项目指令：提交说明都用中文写'; await x.type('coord', say); const told = await x.call('project_settings', { max_running: 5, add_rule: '提交说明都用中文写', quote: say }); expect(told).toContain('最多同时开 5 个分支'); expect(told).toContain('已经摆出卡片'); expect(x.p()).toMatchObject({ maxRunning: 5, instructions: RULES })
    // 别处加了别的一条，这一张照旧；他自己加了同样的一条，就不用再点了
    await x.s.setInstructions('p', RULES + '\n- 他自己加的'); expect(x.cards()).toHaveLength(1); await x.s.setInstructions('p', RULES + '\n- 他自己加的\n- 提交说明都用中文写。'); expect(x.cards()).toEqual([]); expect(x.done().at(-1)!.line).toBe('项目指令没有改：已经有这一条了。还要办，再说一次'); await x.s.setInstructions('p', RULES + '\n- 他自己加的')
    const del = '去掉“接口名字不许改”这条项目指令'; await moment(); await x.type('coord', del); expect(await x.call('project_settings', { remove_rule: '接口名字不许改', quote: del })).toContain('已经摆出卡片'); expect(x.cards()[0].lines).toEqual([{ label: '去掉', text: '接口名字不许改' }]); await x.click('改'); expect(x.p().instructions).toBe('- 每处改动都要有测试\n- 他自己加的')
    // 一句话里又加指令又改目标、又加两条：各一张，点了一张，别的还在
    const y = await room(c), all = '加两条项目指令：提交说明都用中文写、按钮都用绿色。项目目标改成做一个记账小程序'; await y.type('coord', all); await y.call('project_settings', { add_rule: '提交说明都用中文写', goal: '做一个记账小程序', quote: all }); await y.call('project_settings', { add_rule: '按钮都用绿色', quote: all })
    expect(y.cards().map(k => k.lines!.at(-1)!.text)).toEqual(['提交说明都用中文写', '做一个记账小程序', '按钮都用绿色']); for (let i = 0; i < 3; i++) await y.click('改'); expect(y.p()).toMatchObject({ instructions: RULES + '\n- 提交说明都用中文写\n- 按钮都用绿色', goal: '做一个记账小程序' })
  })
  it('记成他定的：分支里记的摆在分支里，不耽误它干活；详情也写出来；不带原话的资料照旧当场记，不用点', async () => {
    const x = await setup(); await x.type('sb', '记住，以后按钮都用绿色'); expect(await x.branch('project_remember', { text: '以后按钮都用绿色', detail: '首页先改', quote: '记住，以后按钮都用绿色', kind: 'remember' })).toContain('别的事接着办'); expect(x.t().status).toBe('working'); expect(x.cards('sb')[0].lines).toEqual([{ text: '以后按钮都用绿色' }, { label: '补充', text: '首页先改' }]); expect(x.cards()).toEqual([])
    await x.click('记下', 'sb'); expect(x.p().memory).toMatchObject([{ detail: '首页先改', by: '用户说的', said: 'sb' }]); expect(x.done('sb')).toEqual([]) // 那一轮下面有“记住了……撤掉”，不再留一遍卡片
    expect(await x.branch('project_remember', { text: '构建要先跑 tsc' })).toMatch(/^记下了（m2，分支记的/); expect(x.cards('sb')).toEqual([])
  })
  it('记成他定的：只记了他那句话打头的一截的，整句也写在卡片上；记下来的字、整句、原话都是他打的，灰字落在摆卡片的那一轮；模型换个写法再叫，还是那一张', async () => {
    const x = await setup(), say = '删旧接口，等客户确认了再说'; await x.type('coord', say); const ask = (text: string) => x.call('project_remember', { text, quote: say, kind: 'remember' }); await ask('删旧接口'); const { id, at } = x.cards()[0]; expect(x.cards()[0]).toMatchObject({ question: expect.stringContaining('它只是你那句话打头的一截'), lines: [{ text: '删旧接口' }, { label: '整句', text: say }] })
    expect(await ask('删旧接口。')).toMatch(/^还没办：这件事的卡片已经摆在/); expect(x.cards()[0].id).toBe(id); await x.click('记下'); expect(x.p().memory).toMatchObject([{ text: '删旧接口', rest: say, quote: say, saidAt: at }])
  })
  it('写回：正在干活的点了不写，卡片还在；手上换了一版就作废', async () => {
    const c = CASES.写回, x = await room(c); await x.type('coord', c.say); await c.call(x, c.say); x.agents.sb.status = 'running'; expect((await x.click('写回')).body.error).toContain('正在干活'); expect(wrote).toEqual([]); expect(x.cards()).toHaveLength(1); x.agents.sb.status = 'idle'
    await x.s.updateThread('t', { package: { ...FILES, name: 'y' } as never }); expect(x.cards()).toEqual([]); expect(x.done().at(-1)!.line).toContain('它手上的改动变了')
  })
  it('写回、撤销写回：点了以后还在排队等锁，他说先别、撤销、情况变了，轮到了也不写；没反悔的轮到了就写', async () => {
    for (const name of ['写回', '撤销写回']) for (const [how, change, why] of [['先别', (x: Room) => x.type('coord', '等等，先别写了，算了'), '你又说了话'], ['说了句不相干的', (x: Room) => x.type('coord', '今天天气不错'), '你又说了话'], ['在分支里说', (x: Room) => x.type('sb', '点错了'), '你又说了话'], ['撤销', (x: Room) => x.post('confirm-undo', { id: x.cards()[0].id }), '你撤销了'], ['换了一版', (x: Room) => x.s.updateThread('t', { package: { ...FILES, name: 'y' } as never }), '它手上的改动变了'], ['没反悔', () => moment(), '']] as const) {
      const c = CASES[name], x = await room(c); let free = () => undefined as void; const held = x.s.withProjectLock('p', () => new Promise<void>((r) => { free = r })); await x.type('coord', c.say); await c.call(x, c.say); const clicked = x.click(c.yes); await moment(); await moment(); expect(x.cards()[0]).toMatchObject({ clicked: true, undo: true })
      await change(x); free(); await held; const r = await clicked; expect([name, how, r.status, wrote.length]).toEqual([name, how, why ? 400 : 200, why ? 0 : 1]); if (why) expect(r.body.error).toContain(why)
    }
  })
  it('一次叫好几样：不同的事各一张，先叫的在前；摆满 8 张就不再往上摆', async () => {
    const x = await setup(), say = '导出、登录、首页都加 500 万，导出、登录、首页都删掉。以后按钮都用绿色。以后标题都用蓝色。以后注释都写中文'; await x.type('coord', say)
    for (const name of ['branch-1', 'branch-2', 'branch-3']) await x.call('thread_budget', { name, addTokens: 5_000_000, quote: say }); for (const name of ['branch-1', 'branch-2', 'branch-3']) await x.call('thread_delete', { name, quote: say }); expect(x.cards().map(k => k.question.slice(0, 3))).toEqual(['要给分', '要给分', '要给分', '要删掉', '要删掉', '要删掉'])
    for (const text of ['以后按钮都用绿色', '以后标题都用蓝色']) expect(await x.call('project_remember', { text, quote: text, kind: 'always' })).toContain('已经摆出卡片'); expect(await x.call('project_remember', { text: '以后注释都写中文', quote: '以后注释都写中文', kind: 'always' })).toContain('已经有 8 张卡片在等用户点'); expect(x.cards()).toHaveLength(8)
  })
})
