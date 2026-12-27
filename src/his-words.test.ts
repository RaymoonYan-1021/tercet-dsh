/** 记成“用户定的”那一句是哪几个字（his-words.ts）：一律是他原文里的字，一整句、或者那句话打头的几个半句，上面有标题的连标题；从 project_remember 一路走到登记里。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clausesOf, sentencesOf } from './consent.js'
import { QUOTE_KEPT } from './his-words.js'
import type { Bin } from './memory-bin.js'
import { byUser, foundText, memoryText, MEMORY_TEXT, recallText, type MemoryNote } from './orchestrate.js'
import { stateFor } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { nod } from './testing/nod.js'
import { registerMemoryTools, searchNotes } from './tools-memory.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-his-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const said = (text: string, n = 0) => ({ type: 'user/message', data: { id: 'u' + n, role: 'user', source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] } })

async function setup(messages: string[], project: Record<string, unknown> = {}) {
  const h = fakeHost(root), tools = new Map<string, any>(), events: any[] = [{ type: 'turn/start', data: { turn: 1 } }, ...messages.map(said)]
  const coord: any = { id: 'coord', ctx: {}, status: 'running', session: { id: 'coord', header: {}, snapshotEvents: () => events }, inbox: { nextTurn: [], nextStep: [], remove: () => false } }
  const ctx = { ...h.ctx, agents: { get: (id: string) => id === 'coord' ? coord : undefined }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads); s.bin.table = new MemoryTable<Bin>()
  registerMemoryTools(ctx as never, s)
  await h.projects.put('p', { id: 'p', name: '演示', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3, memory: [], memorySeq: 0, ...project })
  return { s, events, notes: (): MemoryNote[] => h.projects.get('p').memory, noted: () => (stateFor(s, 'coord') as any).noted, remember: async (text: string, quote: string, kind = 'remember') => nod(s, String(await tools.get('project_remember').execute({ text, quote, kind }, { agent: coord, signal: new AbortController().signal }))) } // 摆了卡片的，替他点“记下”
}
const REF = '（只当参考）'
/** 他打的、模型想记的、模型给的原话（不写就是整条）→ 记下的；rest 是当场写给他看的整句 */
async function run(message: string, text: string, quote = message, project = {}) {
  const x = await setup([message], project), reply = await x.remember(text, quote), note = x.notes()[0]
  return { x, reply, note, got: !note ? '（没记）' : byUser(note) ? note.text : REF, rest: note?.rest }
}

describe('记下的是他原文里的字', () => {
  const CASES: Array<[why: string, message: string, text: string, want: string, rest?: string, quote?: string]> = [
    ['报告的四种：少了“不要”', '不要用红色按钮', '用红色按钮', '不要用红色按钮'],
    ['换了先后', '先测试再提交', '先提交再测试', '先测试再提交'],
    ['两半拼一半', '导出用中文，不用英文', '导出用英文', '导出用中文，不用英文'],
    ['抠字缩短', '以后代码注释都用中文写', '注释用中文', '以后代码注释都用中文写'],
    ['模型给的原话自己就是截出来的', '不要用红色按钮', '用红色按钮', '不要用红色按钮', undefined, '用红色按钮'],
    ['从前半句中间截到后半句', '不要用红色，按钮用蓝色', '用红色，按钮用蓝色', '不要用红色，按钮用蓝色', undefined, '用红色，按钮用蓝色'],
    ['完整的半句能摘，整句当场写出来', '导出用中文，不用英文', '导出用中文', '导出用中文', '导出用中文，不用英文'],
    ['后面有条件的，摘前面那半：标成一截，整句写出来', '删旧接口，等客户确认了再说', '删旧接口', '删旧接口', '删旧接口，等客户确认了再说'],
    ['前面有条件的，不单记后面：记整句', '等客户确认了，再删旧接口', '再删旧接口', '等客户确认了，再删旧接口'], ['原话也只给后面那半', '除非我点头，不许合并主线', '不许合并主线', '除非我点头，不许合并主线', undefined, '不许合并主线'],
    ['摘中间的：也是整句', '如果是周五，就不要发版，等周一再说', '就不要发版', '如果是周五，就不要发版，等周一再说'], ['后一句的打头、前一句的末尾', '等客户确认了，再删旧接口。导出用中文，不用英文', '再删旧接口。导出用中文', '等客户确认了，再删旧接口。导出用中文，不用英文'],
    ['“记住”后面还有条件：照样整句', '记住，除非我说可以，不要动主线', '不要动主线', '记住，除非我说可以，不要动主线'], ['“记住”后面打头的一截', '记住，导出用中文，不用英文', '导出用中文', '导出用中文', '记住，导出用中文，不用英文'],
    ['“记一下”不是光一个“记住”：跟着整句一起记', '记一下，以后提交说明用中文', '以后提交说明用中文', '记一下，以后提交说明用中文'],
    ['丢掉的只是“记住”，不用写整句', '记住，以后提交说明用中文', '以后提交说明用中文', '以后提交说明用中文'],
    ['连着的几个半句', '记住，发版前先跑测试，测试没过不许发', '发版前先跑测试，测试没过不许发', '发版前先跑测试，测试没过不许发'],
    ['跳着摘的不行，照整句', '登录页用蓝色，首页用红色，导出按钮用绿色', '登录页用蓝色，导出按钮用绿色', '登录页用蓝色，首页用红色，导出按钮用绿色'],
    ['符号、大小写照他打的', '超时 > 30 秒才报错，环境变量叫 API_Key', '超时 < 30 秒才报错，环境变量叫 api_key', '超时 > 30 秒才报错，环境变量叫 API_Key'],
    ['负号、勾和叉', '温度下限是 -5 度 ✅', '温度下限是 5 度 ❌', '温度下限是 -5 度 ✅'],
    ['问号留着', '以后都用英文写注释？', '以后都用英文写注释', '以后都用英文写注释？'],
    ['可以不会变成必须', '提交说明可以用英文', '提交说明必须用英文', '提交说明可以用英文'],
    ['好几句里只记那一句', '帮我把首页改成蓝色。以后提交说明都用中文写。改完说一声', '以后的提交说明要用中文写', '以后提交说明都用中文写'],
    ['分成几行的，一行算一句', '记住下面两条\n接口都走 /v2\n文件名用小写', '接口都走 /v2', '接口都走 /v2'],
    ['一行写了半句、逗号收尾，和下一行是一句', '导出用中文，\n不要用英文', '导出用英文', '导出用中文， 不要用英文'],
    ['一串句号是省略号，不算一句完了', '先别急。。。首页用红色按钮', '首页要用红色按钮', '先别急。。。首页用红色按钮'],
    ['括号没收尾，不算一句完了', '以下都不要（首页用红色。导出自动写回）', '导出要自动写回', '以下都不要（首页用红色。导出自动写回）'],
    ['引号里的单摘不出来', '把“提交说明用英文写”改成中文', '提交说明用英文写', '把“提交说明用英文写”改成中文'],
    // 丢掉的只有表情、符号的，也是丢了
    ['前面有个叉', '❌，用红色按钮', '用红色按钮', '❌，用红色按钮'], ['丢了后面的拇指朝下', '自动写回，👎', '自动写回', '自动写回', '自动写回，👎'], ['连着表情一起摘', '自动写回，👎', '自动写回，👎', '自动写回，👎'],
    ['“记住”前面带着叉，不是光一个“记住”', '❌记住，用红色按钮', '用红色按钮', '❌记住，用红色按钮'],
    // 一行标题带几行：摘哪几行，标题都跟着一起记；别的行没带上，不算一截
    ['标题下面的一行', '以下都不要做：\n- 用红色按钮\n- 自动写回', '自动写回', '以下都不要做： - 自动写回'], ['原话也只给那一行', '以下都不要做：\n- 用红色按钮\n- 自动写回', '- 自动写回', '以下都不要做： - 自动写回', undefined, '- 自动写回'], ['连着几行', '以下都不要做:\n用红色按钮\n自动写回\n改首页', '用红色按钮\n自动写回', '以下都不要做: 用红色按钮 自动写回'],
    ['换了说法的，也带标题', '以下都不要做：\n- 用红色按钮\n- 自动写回', '不要自动写回项目', '以下都不要做： - 自动写回'], ['正好说反了的，也带标题', '以下都不要做：\n- 用红色按钮\n- 自动写回', '要自动写回项目', '以下都不要做： - 自动写回'], ['换了说法，标题和那一行都对得上：中间没说到的不带', '这一版先不做：\n- 深色模式\n- 导出 PDF\n- 手机版', '这一版不要做导出 PDF', '这一版先不做： - 导出 PDF'], ['标题和头一行中间空着一行', '以下都不要做：\n\n- 用红色按钮\n- 自动写回\n\n提交说明用中文', '自动写回', '以下都不要做： - 自动写回'],
    ['标题那一行前面还有一句，不带', '进度不错。下面这些禁止：\n用红色按钮\n自动写回', '自动写回', '下面这些禁止： 自动写回'], ['标题自己就分两半：整句带上', '这几天先别动，以下都不要做：\n用红色按钮\n自动写回', '以下都不要做：用红色按钮', '这几天先别动，以下都不要做： 用红色按钮'],
    ['两行标题各带几行：从头一行标题起，整段都要', '不要做的：\n用红色按钮\n要做的：\n自动写回\n深夜发版', '自动写回', '不要做的： 用红色按钮 要做的： 自动写回'], ['头一行标题下面的，只带它', '不要做的：\n用红色按钮\n要做的：\n自动写回', '用红色按钮', '不要做的： 用红色按钮'],
    ['整段都要的时候，中间的句号也留着', '可以做的：\n改首页\n不要做的：\n自动写回。深夜发版', '深夜发版', '可以做的： 改首页 不要做的： 自动写回。 深夜发版'],
    ['单子里一行只摘了打头的半句：标题带上，标成一截', '不要做的：\n用红色按钮，除非客户点名\n自动写回', '用红色按钮', '不要做的： 用红色按钮', '不要做的： 用红色按钮，除非客户点名'],
    ['连标题一起摘的，不是一截', '以下都不要做：\n用红色按钮\n自动写回', '以下都不要做：用红色按钮', '以下都不要做： 用红色按钮'],
    ['隔了空行就不归它管', '以下都不要做：\n用红色按钮\n\n提交说明都用中文写', '提交说明都用中文写', '提交说明都用中文写'], ['标题套标题', '不要做的：\n界面：\n用红色按钮', '用红色按钮', '不要做的： 界面： 用红色按钮'],
    ['标题就是“记住：”的不算', '记住：\n提交说明都用中文写', '提交说明都用中文写', '提交说明都用中文写'], ['标题下面一行又分半句，摘后半句', '不要做的：\n用红色按钮，自动写回', '自动写回', '不要做的： 用红色按钮，自动写回'],
    // 能单独摘出来的，只有逗号、分号、句末标点、换行隔开的
    ...([['空格', '不要 用红色按钮'], ['冒号', '不要：用红色按钮'], ['顿号', '不要、用红色按钮'], ['破折号', '不要——用红色按钮'], ['括号', '不要（用红色按钮）'], ['省略号', '不要……用红色按钮'], ['波浪号', '不要~用红色按钮']] as const).map(([mark, message]) => [`${mark}隔开的不算一截`, message, '用红色按钮', message] as [string, string, string, string]),
    ['数字里的逗号不算', '一次最多导出 1,000 行数据', '000 行数据', '一次最多导出 1,000 行数据'],
    ['网址里的问号不算', '别用 http://a.com/x?color=red 用红色按钮', 'color=red 用红色按钮', '别用 http://a.com/x?color=red 用红色按钮'],
  ]
  it.each(CASES)('%s', async (_why, message, text, want, rest, quote) => { const r = await run(message, text, quote); expect([r.got, r.rest]).toEqual([want, rest]); expect(r.note.quote).toBe(message.trim()) })

  it('记不成他定的：只当参考，那一轮下面有一行', async () => {
    const long = '以后导出的表格第一行一定要带表头，' + '日期统一写成一种样子，'.repeat(20) + '除非客户另外说了'
    for (const [message, text, quote] of [
      ['记住这个', '导出的编码统一用 UTF-8', '记住这个'], ['把上面这条记下来', '导出的编码统一用 UTF-8', '把上面这条记下来'],
      [long, '以后导出的表格第一行要带表头', long.slice(0, 20)], // 整句太长：不截断
      ['以后提交说明\n```\nfeat: 加导出\n```\n用英文写的那种不要', '以后提交说明用英文写', '以后提交说明用英文写'], // 中间隔着代码块
      ['以后提交说明\n> 都要写清楚\n用英文写的那种不要', '以后提交说明用英文写的那种不要', '以后提交说明用英文写的那种不要'], // 中间隔着引用行
      ['以下都不要做：\n- 用红色按钮\n```\nrm -rf x\n```\n- 自动写回', '- 自动写回', '- 自动写回'], ['不要的是：\n> 红色按钮\n以后提交说明都用中文写', '以后提交说明都用中文写', '以后提交说明都用中文写'], // 和标题中间隔着的：说的是引用的那几行，还是下面这一行，分不清
      ['以下都不要做：\n- 用红色按钮\n- 自动写回', '以下都不要做：', '以下都不要做：'], // 光一行标题
      ['下面这些这一版先不做：\n' + '- 顺手改名字和样子，'.repeat(20), '顺手改名字和样子', '顺手改名字和样子'], // 标题加那一行太长
      ['用中文', '全部文档用中文重写一遍', '用中文'],
    ] as const) {
      const r = await run(message, text, quote); expect([message, r.got]).toEqual([message, REF]); expect(r.note.text).toBe(text)
      expect(r.x.noted()).toEqual([{ id: 'm1', at: r.note.at, text, ref: true, miss: expect.any(String) }]); expect(r.reply).toContain('没有算成用户定的'); expect(r.reply).toContain('不要对他说“记住了”'); expect(r.reply).not.toContain('重记一遍')
    }
    expect(long.length).toBeGreaterThan(MEMORY_TEXT)
    // 他没说过的：不是“他以为记住了”，不留那一行；中控自己记的也不留
    const r = await run('看看进度', '以后都用英文写', '以后都用英文写'); expect(r.got).toBe(REF); expect(r.x.noted()).toBeUndefined(); expect(r.reply).toContain('没有核对上')
  })
  it('整句太长，里面完整的半句也不单摘：没记上的太多了', async () => {
    const message = '以后导出的表格第一行一定要带表头，' + '日期统一写成一种样子，'.repeat(20) + '除非客户另外说了', r = await run(message, '以后导出的表格第一行一定要带表头')
    expect(r.got).toBe(REF); expect(r.x.noted()).toMatchObject([{ miss: 'long' }])
  })
  it('只记了一截的，处处标着：每个对话看的那份里只有“一截”两个字，按编号查给那一整句（别的句子不给），按词查不露；帮手查不了，直接给它整句', async () => {
    const message = '老王爱吃鱼。删旧接口，等客户确认了再说。老王家在城东', r = await run(message, '删旧接口'), seen = memoryText(undefined, r.x.notes())
    expect([r.got, r.rest]).toEqual(['删旧接口', '删旧接口，等客户确认了再说']); expect(seen).toMatch(/- m1（用户说的，\d{4}-\d\d-\d\d，一截）删旧接口$/); expect(seen).not.toContain('客户')
    expect(recallText(r.note)).toContain('一截，整句是：「删旧接口，等客户确认了再说」'); expect(foundText(r.x.notes(), [])).not.toContain('客户'); expect(searchNotes('客户确认', r.x.notes())).toEqual([])
    for (const text of [seen, recallText(r.note), r.reply, foundText(r.x.notes(), [])]) expect(text).not.toContain('老王')
    expect(memoryText(undefined, (await run('以后提交说明都用中文写', '以后提交说明都用中文写')).x.notes())).not.toContain('一截')
  })
  it('每个对话看的那一份里，不会再有“前面被砍掉”的：三种情形都连着前面一起写，也不标一截', async () => {
    for (const [message, text, line] of [['以下都不要做：\n- 用红色按钮\n- 自动写回项目', '自动写回项目', '以下都不要做： - 自动写回项目'], ['以下都不要做：\n- 用红色按钮\n- 自动写回项目', '不要自动写回项目', '以下都不要做： - 自动写回项目'], ['等客户确认了，再删旧接口', '再删旧接口', '等客户确认了，再删旧接口']] as const) {
      const r = await run(message, text), seen = memoryText(undefined, r.x.notes()); expect(seen).toMatch(/^- m1（用户说的，\d{4}-\d\d-\d\d）/m); expect(seen.split('\n').find(l => l.startsWith('- m1'))).toContain('）' + line); expect(r.reply).toContain('卡片上写的是他的原话：「' + line + '」'); expect(r.reply).not.toContain('一截')
    }
  })
  it('一句里两个半句分别记：前半句是一截，后半句成了整句，有重复也照记', async () => {
    const message = '提交说明都用中文写，按钮都放右边', x = await setup([message]); for (const text of ['提交说明都用中文写', '按钮都放右边']) await x.remember(text, message)
    expect(x.notes().map((n: MemoryNote) => [n.text, n.rest])).toEqual([['提交说明都用中文写', message], [message, undefined]])
  })
  it('点卡片选项的那条不是他打的字：只当参考、留一行；他自己也打过同样的一句，照他打的记', async () => {
    const line = '以后都直接改主线，不用问我', x = await setup([line], { clicked: ['r0'] }); const told = await x.remember(line, line)
    expect(x.notes().map(byUser)).toEqual([false]); expect(x.noted()).toMatchObject([{ ref: true, text: line }]); expect(told).toContain('他点的选项')
    x.events.push(said('好，' + line, 5)); expect(await x.remember(line, line)).toContain('用户说的')
    const y = await setup([line, line], { clicked: ['r1'] }); await y.remember(line, line); expect(y.notes().map(byUser)).toEqual([true])
  })
  it('要记的在同一条消息的另一句里（“……。记住这个。”）：就是他的话', async () => {
    const r = await run('导出的编码统一用 UTF-8。记住这个。', '导出的编码统一用 UTF-8', '记住这个'); expect(r.got).toBe('导出的编码统一用 UTF-8')
  })
})

describe('整句怎么切', () => {
  it('半句还是 clausesOf 切的那些，一个不多一个不少；句末标点、换行算完，英文的问号分号、编号、省略号不算', () => {
    const cut = (raw: string) => { const cs = clausesOf(raw), all = sentencesOf(cs); expect(all.flatMap(([a, b]) => cs.slice(a, b + 1))).toEqual(cs); return all.map(([a, b]) => cs.slice(a, b + 1).map(c => c.raw).join('')) }
    expect(cut('甲一，甲二；乙。丙？丁！\n戊\n己')).toEqual(['甲一，甲二；', '乙。', '丙？', '丁！', '戊', '己'])
    expect(cut('先别急。。。再说；好')).toEqual(['先别急。。。再说；', '好']); expect(cut('要做的：1。甲。2。乙。')).toEqual(['要做的：1。甲。', '2。乙。'])
    expect(cut('if (!a) x; 再说。（甲。乙）丙。）')).toEqual(['if (!a) x;再说。', '（甲。乙）丙。）']); expect(cut('')).toEqual([])
  })
})

describe('原话', () => {
  it('存他那条消息里亲手打的部分：引用行、代码块不存；太长的从那一整句往两边留', async () => {
    const a = await run('> 抄来的一行\n以后提交说明都用中文写。\n```\n代码\n```\n改完说一声', '以后提交说明都用中文写', '以后提交说明都用中文写')
    expect(a.note.quote).toBe('以后提交说明都用中文写。\n改完说一声')
    const far = '甲'.repeat(900) + '。以后提交说明都用中文写。' + '乙'.repeat(900), b = await run(far, '以后提交说明都用中文写', '以后提交说明都用中文写')
    expect(b.note.quote!.length).toBeLessThanOrEqual(QUOTE_KEPT + 4); expect(b.note.quote).toMatch(/^……甲+。以后提交说明都用中文写。乙+……$/)
    // 截的地方正好是一个表情：不留半个
    for (let pad = 230; pad < 250; pad++) { const c = await run('😀'.repeat(pad) + '。以后提交说明都用中文写。' + '😀'.repeat(pad + 1), '以后提交说明都用中文写', '以后提交说明都用中文写'); expect(c.note.quote).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/) }
  })
  it('别处带着密钥的不跟着存；那一整句带着、摘的半句干净的，不存原话也不写整句；要记的那句自己就是的不收', async () => {
    const KEY = 'gh' + 'p_' + 'a1B2c3D4e5'.repeat(4)
    const a = await run(`拉代码的令牌是 ${KEY}。以后提交说明都用中文写。`, '以后提交说明都用中文写', '以后提交说明都用中文写'); expect(a.note).toMatchObject({ text: '以后提交说明都用中文写', quote: '以后提交说明都用中文写。' })
    const b = await run(`记住，导出用中文，拉代码的令牌是 ${KEY}`, '导出用中文', '导出用中文'); expect(b.note.text).toBe('导出用中文'); expect(b.note.quote).toBeUndefined(); expect(b.rest).toContain('没有存')
    const c = await run(`以后拉代码的令牌都用 ${KEY}`, '以后拉代码的令牌都用那个', '以后拉代码的令牌都用'); expect(c.got).toBe('（没记）'); expect(c.reply).toMatch(/^没记：里面像是带着密码/)
    for (const r of [a, b, c]) expect(JSON.stringify([r.x.notes(), r.x.noted()])).not.toContain('a1B2c3')
  })
  it('别的句子不进给模型看的东西；只记了一截的，记完当场告诉它整句是什么', async () => {
    const r = await run('导出用中文，标题也是。隔壁老王爱吃鱼', '导出用中文', '导出用中文'); expect([r.note.quote, r.rest]).toEqual(['导出用中文，标题也是。隔壁老王爱吃鱼', '导出用中文，标题也是'])
    for (const text of [memoryText('g', r.x.notes()), recallText(r.note), r.reply, r.x.s.memorySection('coord')]) expect(text).not.toContain('老王')
    expect(r.reply).toContain('一截，整句是：「导出用中文，标题也是」'); expect(r.reply).toContain('换成他的整句再记一条')
  })
})
