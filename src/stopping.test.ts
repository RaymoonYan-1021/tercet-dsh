/** 分支没交付就要停下：插件自己让它接着做一次，不叫中控；再停才照旧告诉中控。那句话绝不算用户说的。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Delivery } from './delivery.js'
import { hooksFor } from './hooks.js'
import { apply } from './index.js'
import { log } from './log.js'
import { changeNotesText, ordersText, reportBackText } from './orchestrate.js'
import { isPluginNote, pluginNote } from './quick.js'
import { RELAY_PREFIX, REPORT_PREFIX, ThreadsService, userOrder, verifyUserQuote } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
const start = { type: 'turn/start', data: { turn: 1 } }
const says = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const call = (name: string) => ({ type: 'tool/call', data: { name } })
const human = (text: string, n = 0) => ({ type: 'user/message', data: { id: 'u' + n, role: 'user', source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] } })
const task = { type: 'user/message', data: { id: 'task', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '【中控安排】做导出' }] } }
/** 中控那边发来的一条，照 DSH 记进分支对话的样子：前面多一块“Agent … sent a message: ”（dsh-subagent 的 createAgentMessage） */
const fromCoordinator = (text: string, n = 0) => ({ type: 'user/message', data: { id: 'a' + n, role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message: ' }, { type: 'text', text }] } })
/** 中控用 thread_message 照用户的话转来的：quote 是用户的原话，message 是中控自己写的那句 */
const relay = (quote: string, message: string, n = 0) => fromCoordinator(RELAY_PREFIX + ordersText([{ quote }]) + '\n' + message, n)
const pkg = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'A' }] }
const settle = () => new Promise(r => setTimeout(r, 5))
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-stopping-')) })
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

/** 一个有任务书、正在干活的分支，这一轮说了句“差不多了”就要停。thread 改它的登记，turn 换这一轮的记录。 */
async function setup(thread: Record<string, unknown> = {}, turn: unknown[] = [task, says('我觉得差不多了')]) {
  const h = fakeHost(root), sent: string[] = [], steered: any[] = [], events: any[] = [start, ...turn]
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } },
    // steer：DSH 把这句放进下一步，这一轮接着走；这里直接记进对话
    sb: { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => events }, inbox: { nextStep: [] as unknown[], nextTurn: [] as unknown[] }, steer: (m: any) => { steered.push(m); events.push({ type: 'user/message', data: m }) } },
  }
  const ctx = { ...h.ctx, agents: { get: (id: string) => agents[id] }, subagents: { ...h.ctx.subagents, sendMessage: async (_from: unknown, _to: string, c: any) => { sent.push(c[0].text); return 'm' } } }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  s.settleMs = 0
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: new Date().toISOString(), createdAt: 'x', usedTokens: 0, budgetTokens: 1000, ...thread })
  const t = () => h.threads.get('t')
  /** DSH：这一轮快结束了 */
  const stopping = (sig: AbortSignal = signal) => s.onTurnStopping(agents.sb, sig)
  /** DSH：这一轮真的结束了 */
  const ended = async (reason: unknown = { kind: 'completed' }) => { events.push({ type: 'turn/end', data: { reason } }); agents.sb.status = 'idle'; await s.afterTurn(agents.sb); await settle() }
  return { h, s, sent, steered, events, agents, t, stopping, ended }
}

describe('没交付就要停下', () => {
  it('有任务书的分支：插件让它接着做一次，不叫中控；放进去的那句标着是插件说的', async () => {
    const { sent, steered, t, stopping } = await setup()
    await stopping(); await settle()
    expect(steered).toHaveLength(1)
    expect(steered[0].content[0].text).toMatch(/^（插件提示，不是用户说的）你还没交付就要停下了/)
    expect(steered[0].source.kind).toMatch(/^plugin/); expect(steered[0].source.rpcId).toBeUndefined()
    expect(t()).toMatchObject({ status: 'working', stopCarryOns: 1 }); expect(t().stopped).toBeUndefined()
    expect(sent).toEqual([])
  })
  it('没有任务书的分支：写文件被拦下、出错的，不算动过文件，不催；写成过一个的照样催', async () => {
    const write = (callId: string, isError: boolean) => [{ type: 'tool/call', data: { name: 'write', callId } }, { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, isError, content: [] } } }]
    for (const [turn, times] of [[write('a', true), 0], [[...write('a', true), ...write('b', false)], 1]] as const) {
      const x = await setup({ goal: '' }, [human('写一篇短文'), ...turn, { type: 'tool/call', data: { name: 'thread_doc_new', callId: 'd' } }, says('写好了')]); await x.stopping(); await settle(); expect(x.steered).toHaveLength(times)
    }
  })
  it('他看改动时提的意见里，抄来的那一行有“暂停”两个字：不是他叫停，没交付就要停照样催', async () => {
    const notes = changeNotesText([{ path: 'player.ts', line: 3, text: '// 暂停播放', comment: '把这里改成 2' }]), noted = { noted: ['r0'] }
    const { steered, t, stopping } = await setup(noted, [task, human(notes), call('edit'), says('改好了')])
    await stopping(); await settle()
    expect(steered).toHaveLength(1); expect(t().stopped).toBeUndefined()
    // 意见里他自己说了“先停一下”的，照旧算他叫停，> 开头的也一样；他自己打的一条里，> 开头的、代码块里的是引用来的，不算
    for (const [comment, extra] of [['先停一下，这里我再想想', noted], ['> 先停一下', noted]] as const) {
      const held = await setup(extra, [task, human(changeNotesText([{ path: 'player.ts', line: 3, text: 'play()', comment }])), call('edit'), says('好')])
      await held.stopping(); await settle(); expect(held.steered, comment).toHaveLength(0)
    }
    for (const [text, times] of [['> 客户说先别上线，先暂停一下\n\n照这个写，做完交付', 1], ['```\n> build\n暂停\n```\n照这个写', 1], ['> 客户说先别上线\n\n先停一下', 0]] as const) {
      const typed = await setup({}, [task, human(text), call('edit'), says('好')]); await typed.stopping(); await settle(); expect(typed.steered, text).toHaveLength(times)
    }
    // 中控转来的，只看“用户原话”那一行：下面附的全文里抄来的、中控自己写的，都不是他叫停
    const relay = (text: string) => ({ type: 'user/message', data: { source: { kind: 'agent-message', senderSessionId: 'coord' }, content: [{ type: 'text', text: 'Agent coord sent a message:' }, { type: 'text', text }] } })
    const orders = ['标题改蓝色', '先停一下'].map(quote => ({ quote, messageId: 'c', at: '' }))
    for (const [text, times] of [['【中控转述】用户原话（插件核对过，是他本人在中控说的）：“标题改蓝色”\n他那条消息的全文：\n“> 先暂停一下\n标题改蓝色”\n先别管别的', 1], ['【中控转述】用户原话（插件核对过，是他本人在中控说的）：“先停一下”\n照做', 0]] as const) {
      const told = await setup({ orders }, [task, relay(text) as never, call('edit'), says('好')]); await told.stopping(); await settle(); expect(told.steered, text).toHaveLength(times)
    }
  })
  it('没有任务书、动过文件却没交成的也催；只催一次', async () => {
    const { steered, stopping } = await setup({ goal: '' }, [human('把标题改成蓝色'), call('edit'), says('改好了')])
    await stopping(); await stopping()
    expect(steered).toHaveLength(1)
  })
  it('催过又停：不再催，照旧记成“停下了”，只告诉中控一次，写明插件已经催过；那句里的“停下”不会被当成用户叫停', async () => {
    const { sent, steered, events, t, stopping, ended } = await setup()
    await stopping(); events.push(says('还是做不下去，接口文档对不上'))
    await stopping(); expect(steered).toHaveLength(1)
    await ended()
    expect(t()).toMatchObject({ status: 'working', stopped: 'early', lastWords: '还是做不下去，接口文档对不上', stopCarryOns: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(REPORT_PREFIX); expect(sent[0]).toContain('插件已经让它接着做过一次，它又停了。它最后说：还是做不下去，接口文档对不上')
  })
  it('这些都不催：只是答了一句的、交过结论的、交付了的、刚问了用户的、用户叫停的、项目暂停或归档的、后台还在跑的、预算用完的、用户的话已经排着的', async () => {
    const quiet = async (thread: Record<string, unknown>, turn?: unknown[], more?: (x: Awaited<ReturnType<typeof setup>>) => unknown, sig?: AbortSignal) => {
      const x = await setup(thread, turn); await more?.(x); await x.stopping(sig)
      expect(x.steered, JSON.stringify(thread)).toEqual([]); expect(x.t().stopCarryOns).toBeUndefined(); return x
    }
    await quiet({ goal: '' }, [human('这个文件是干什么的'), call('read'), says('是配置')])
    await quiet({ kind: 'research', status: 'reported', report: '查完了' })
    await quiet({ kind: 'research', report: '查完了' }, [human('再说说第二点'), says('第二点是……')])
    await quiet({ status: 'packaged', package: pkg })
    await quiet({ status: 'waiting-user', failure: '卡住了：同一条命令连着失败' })
    await quiet({}, undefined, x => x.s.ask('sb', 'sb', [{ question: '红还是蓝', options: [] }]))
    await quiet({}, undefined, x => { x.s.justAsked.add('sb') })
    await quiet({ stopped: 'user' })
    await quiet({}, [human('先停下，我看看')])
    await quiet({}, undefined, undefined, AbortSignal.abort())
    await quiet({}, undefined, x => x.h.projects.update('p', (p: any) => ({ ...p, paused: true })))
    await quiet({}, undefined, x => x.h.projects.update('p', (p: any) => ({ ...p, archived: true })))
    await quiet({}, undefined, x => { (x.s.ctx as any).get = (n: string) => n === 'jobs' ? { list: () => [{ status: 'running' }] } : undefined })
    await quiet({}, [task, { type: 'assistant/message', data: { usage: { totalTokens: 1000 }, message: { content: [{ type: 'text', text: '差不多了' }] } } }])
    await quiet({}, undefined, x => { x.agents.sb.inbox.nextTurn.push({ id: 'queued' }) }) // 那句先办
  })
  it('用户按了停、又来问一句：答完不催，还是“已停下”', async () => {
    const { s, steered, agents, events, t, stopping, ended } = await setup({ stopped: 'user' })
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '做到哪了' }] }])
    events.push(human('做到哪了'), says('做了一半'))
    await stopping(); expect(steered).toEqual([])
    await ended(); expect(t().stopped).toBe('user')
  })
  it('文档写到一半他按了停，又说“继续”：接着写了的，写完不再标“已停下”，也不催交付；没写成的照旧算停着', async () => {
    for (const [bad, want] of [[false, undefined], [true, 'user']] as const) {
      const { s, steered, agents, events, t, stopping, ended } = await setup({ stopped: 'user', goal: '' }, []); await s.beforeStep(agents.sb, signal, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }])
      events.push(human('继续'), { type: 'tool/call', data: { callId: 'c', name: 'thread_doc_section', arguments: '{}' } }, { type: 'tool/result', data: { message: { toolCallId: 'c', isError: bad } } }, says('写好了')); await stopping(); expect(steered).toEqual([]); await ended(); expect(t().stopped, String(bad)).toBe(want)
    }
  })
  it('用户的“先停一下”是中控转来的：也算用户叫停，答完不催，记成“已停下”；后来又让接着做的，以后一句为准', async () => {
    const stop = relay('branch-1 先停一下，等我确认', '先停一下，等用户确认')
    const orders = ['branch-1 先停一下，等我确认', 'branch-1 接着做吧'].map(quote => ({ quote, messageId: 'c', at: '' }))
    const a = await setup({ orders }, [task, stop, says('好的，先停在这里')])
    await a.stopping(); expect(a.steered).toEqual([]); expect(a.t().stopCarryOns).toBeUndefined()
    await a.ended(); expect(a.t().stopped).toBe('user'); expect(a.sent).toEqual([])
    const b = await setup({ orders }, [task, stop, relay('branch-1 接着做吧', '接着做', 1), says('我觉得差不多了')])
    await b.stopping(); expect(b.steered).toHaveLength(1)
    // 用户让停以后，插件自己发来的“主线变了”不算他又说了话
    const c = await setup({}, [task, human('先停下，我看看'), fromCoordinator(RELAY_PREFIX + '主线变了：分支 branch-2 的改动已经写回主线。需要那些改动时调用 thread_merge_main 再继续。', 2), says('好')])
    await c.stopping(); expect(c.steered).toEqual([])
  })
  it('转来的话里他自己带着引号：照登记里的原话认，不从引号那里断开；登记里没有的认不出，不当成他叫停', async () => {
    const said = (quote: string, known = [quote]) => setup({ orders: known.map(q => ({ quote: q, messageId: 'c', at: '' })) }, [task, relay(quote, '照做'), call('edit'), says('好')])
    for (const [quote, times, known] of [
      ['branch-1 我看到“加载中”几个字了，先停一下', 0], ['“登录”那个不用弄了，先别做了', 0], ['把“先保存”改成“保存”', 1],
      // 引号里的“先停一下”是他引的网页上的字，不是他叫停：照常催一次。早先转过一句“先停一下”也不能拿来对
      ['网页上写着“先停一下”，照它的样式改颜色', 1, ['网页上写着“先停一下”，照它的样式改颜色', '先停一下']], ['按钮上的字是“先停一下”', 1, ['先停一下']], ['branch-1 先停一下', 1, []],
    ] as Array<[string, number, string[]?]>) { const x = await said(quote, known); await x.stopping(); await settle(); expect(x.steered, quote).toHaveLength(times) }
  })
  it('DSH 开了分享，来客说的“先停一下”：不算他叫停；他自己说的照算', async () => {
    const guest = human('先停一下'); (guest.data.source as object as Record<string, unknown>).principal = { kind: 'share-viewer', shareId: 's' }
    for (const [turn, times] of [[[guest], 1], [[human('先停一下'), guest], 0]] as const) { const x = await setup({}, [task, ...turn, call('edit'), says('好')]); await x.stopping(); await settle(); expect(x.steered).toHaveLength(times) }
  })
  it('“先停一停”的几种平常说法都认', async () => {
    for (const words of ['这个先放一放', '先放着吧，我想想', '缓一缓', '这块先不做了', '不要做了', '停一停']) {
      const x = await setup({}, [task, human(words), says('好的')])
      await x.stopping(); expect(x.steered, words).toEqual([])
      await x.ended(); expect(x.t().stopped, words).toBe('user')
    }
  })
  it('一轮快结束时不跑 git：没有任务书、只是副本里留着没交的改动的，这时不催；结束以后照旧看一眼，记成停在半路', async () => {
    const dirty = vi.spyOn(Delivery.prototype, 'dirty').mockResolvedValue(true)
    const { sent, steered, t, stopping, ended } = await setup({ goal: '' }, [human('跑一下格式化'), call('pwsh'), says('跑完了')])
    await stopping()
    expect(dirty).not.toHaveBeenCalled(); expect(steered).toEqual([]); expect(t().stopCarryOns).toBeUndefined()
    await ended()
    expect(dirty).toHaveBeenCalledTimes(1); expect(t()).toMatchObject({ status: 'working', stopped: 'early', lastWords: '跑完了' })
    expect(sent).toHaveLength(1); expect(sent[0]).not.toContain('插件已经')
  })
  it('用户或中控又对它说话、它交付了，就重新算；插件自己放进去的那句不算有人说话', async () => {
    const { s, steered, agents, t, stopping } = await setup()
    await stopping(); expect(t().stopCarryOns).toBe(1)
    await s.beforeStep(agents.sb, signal, [steered[0]]); expect(t().stopCarryOns).toBe(1)
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '接着做' }] }]); expect(t().stopCarryOns).toBeUndefined()
    await stopping(); expect(steered).toHaveLength(2)
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'agent-message' }, content: [{ type: 'text', text: '【中控转述】接着做' }] }]); expect(t().stopCarryOns).toBeUndefined()
    await stopping(); expect(t().stopCarryOns).toBe(1)
    await s.updateThread('t', { status: 'packaging' }); await s.updateThread('t', { status: 'working' }); expect(t().stopCarryOns).toBe(1) // 交付被退回不算交付
    await s.updateThread('t', { status: 'packaged', package: pkg as never }); expect(t().stopCarryOns).toBeUndefined()
    await s.updateThread('t', { status: 'working', redo: true, stopCarryOns: 1 }); await s.submitReport(t(), '不用改'); expect(t().stopCarryOns).toBeUndefined()
  })
  it('DSH 不发这个通知、或发来的内容变了：和以前一样记下来、告诉中控，日志只记一行', async () => {
    const warn = vi.spyOn(log, 'warn'), mine = () => warn.mock.calls.filter(c => c[0] === '没交付接着做')
    const { s, sent, steered, agents, t, ended } = await setup()
    await expect(s.onTurnStopping(undefined, signal)).resolves.toBeUndefined()
    await expect(s.onTurnStopping({ id: 'sb', session: agents.sb.session, ctx: {} }, signal)).resolves.toBeUndefined() // 没有 steer
    await expect(s.onTurnStopping(agents.sb, undefined)).resolves.toBeUndefined() // 没带停止信号：看不出用户有没有按停，不催
    expect(steered).toEqual([]); expect(t().stopCarryOns).toBeUndefined(); expect(mine()).toHaveLength(1)
    await ended()
    expect(t()).toMatchObject({ status: 'working', stopped: 'early', lastWords: '我觉得差不多了' }); expect(t().stopCarryOns).toBeUndefined()
    expect(sent).toHaveLength(1); expect(sent[0]).toContain('停下了，但没有交付。它最后说：我觉得差不多了'); expect(sent[0]).not.toContain('插件已经')
    await s.updateThread('t', { stopped: undefined }); await s.afterTurn(agents.sb); await settle()
    expect(t().stopped).toBe('early'); expect(mine()).toHaveLength(1)
  })
  it('从没来过这个通知：第一次照旧告诉中控时记一行日志', async () => {
    const warn = vi.spyOn(log, 'warn')
    const { ended, t } = await setup()
    await ended()
    expect(t().stopped).toBe('early'); expect(warn.mock.calls.filter(c => c[0] === '没交付接着做')).toHaveLength(1)
  })
  it('话没放进去：数退回去，下次还能催，回报里也不说“已经催过”', async () => {
    const { sent, agents, t, stopping, ended } = await setup()
    agents.sb.steer = () => { throw new Error('放不进去') }
    await expect(stopping()).rejects.toThrow('放不进去')
    expect(t().stopCarryOns).toBeUndefined()
    await ended()
    expect(sent).toHaveLength(1); expect(sent[0]).not.toContain('插件已经')
  })
  it('回报的说法：催过的写明催过；没催过的和以前一样', () => {
    const t = { name: 'branch-1', title: '导出', lastWords: '卡在登录' } as never
    expect(reportBackText(t, 'stopped')).toBe('「导出」（branch-1） 停下了，但没有交付。它最后说：卡在登录')
    expect(reportBackText({ ...(t as object), stopCarryOns: 1 } as never, 'stopped')).toBe('「导出」（branch-1） 没交付就停下了：插件已经让它接着做过一次，它又停了。它最后说：卡在登录')
  })
  it('中控的提示词：不再让它自己去催；用户叫停的不催那句还在', () => {
    const prompt = readFileSync(join(import.meta.dirname, '..', 'presets', 'coordinator.patch.yml'), 'utf8')
    for (const old of ['只催一次', '补一句让它接着做', '停在半路，让它接着做']) expect(prompt).not.toContain(old)
    expect(prompt).toContain('用户自己叫停的分支，不要去催，等他说继续。')
    expect(prompt).toContain('你不要再催。用一句话告诉用户它最后说了什么；要用户定的，问用户。')
  })
})

describe('插件放进去的那句不是用户说的', () => {
  it('不能当命令的原话、不算用户说过的话、不算在回答问题、不会先回一句；进下一步时原样放行', async () => {
    const { s, steered, agents, events, t, stopping } = await setup()
    await stopping()
    const note = steered[0], text: string = note.content[0].text
    expect(events.at(-1)).toMatchObject({ type: 'user/message', data: { id: note.id } })
    expect(userOrder(agents.sb, '做完并验证，再交付').ok).toBe(false)
    expect(verifyUserQuote(agents.sb, '做完并验证，再交付', { purpose: 'any' }).ok).toBe(false)
    expect(s.humanWords(events)).toEqual([])
    const quick = vi.spyOn(s.quick, 'start')
    s.onInbox(agents.sb, note); expect(quick).not.toHaveBeenCalled()
    // 正在问用户：这句不是回答，问题留着
    await s.ask('sb', 'sb', [{ question: '红还是蓝', options: [] }])
    expect(s.sentBeforeSeeing('sb', [note])).toBe('')
    const { preStep } = hooksFor(s.ctx, s)
    const got = await preStep({ agent: agents.sb, signal, turn: 1, step: 2, messages: [note] } as never, async () => ({ kind: 'enter', messages: [note] })) as any
    expect(got).toMatchObject({ kind: 'enter' }); expect(got.messages.map((m: any) => m.content[0].text)).toEqual([text])
    expect(t()).toMatchObject({ status: 'waiting-user', pendingQuestion: { question: '红还是蓝' }, stopCarryOns: 1 })
    expect(t().asked.at(-1).answers).toBeUndefined()
  })
})

describe('用户在那一下按了停：没读到的插件提示不留到下一轮', () => {
  it('认得出插件自己放的提示：新旧两种写法都认，别的插件的、用户的、别的 Agent 的不认', () => {
    const was = log.versions.dsh
    try { for (const v of ['0.2.9', '0.3.0-rc.5', '?']) { log.versions.dsh = v; expect(isPluginNote(pluginNote('x', 'y') as never), v).toBe(true) } } finally { log.versions.dsh = was }
    for (const source of [{ kind: 'user', rpcId: 'r' }, { kind: 'agent-message' }, { kind: 'plugin:someone-else' }, { kind: 'plugin', plugin: 'someone-else' }, { kind: 'plugin' }, undefined]) expect(isPluginNote({ source } as never), JSON.stringify(source)).toBe(false)
    expect(isPluginNote(undefined)).toBe(false)
  })
  it('下一轮开头领到的旧提示都拿掉，只照新来的话做；只领到旧提示的，这一轮不开，排在后面的话重新送一次；普通对话不管', async () => {
    const { s, steered, agents, t, stopping } = await setup()
    await stopping()
    const pushed = steered[0], older = { id: 'old', role: 'user', content: [{ type: 'text', text: '（插件提示，不是用户说的）换个办法。' }], source: { kind: 'plugin', plugin: 'tercet-dsh', form: 'notice', summary: '同一个做法一再失败' } }
    const words = { id: 'u9', role: 'user', source: { kind: 'user', rpcId: 'r9' }, content: [{ type: 'text', text: '把按钮改成蓝色' }] }, clock = { source: { kind: 'runtime-context' } }
    await s.updateThread('t', { stopped: 'user' }) // 用户按了停；那两句提示它没读到，DSH 留在了收件箱里
    const { preStep } = hooksFor(s.ctx, s), enter = (messages: unknown[]) => async () => ({ kind: 'enter', messages })
    expect(await preStep({ agent: agents.sb, signal, turn: 2, step: 1, messages: [pushed, older, words] } as never, enter([pushed, older, words, clock]))).toEqual({ kind: 'enter', messages: [words, clock] })
    expect(t().stopped).toBeUndefined(); expect(t().stopCarryOns).toBeUndefined() // 是用户的新话把它叫起来的
    // 用户的新话排在旧提示后面，DSH 一次只领一条：这一轮只领到旧提示
    await s.updateThread('t', { stopped: 'user' })
    const resent: unknown[] = []
    agents.sb.inbox = { nextStep: [], nextTurn: [words], remove: (id: string) => { agents.sb.inbox.nextTurn = agents.sb.inbox.nextTurn.filter((m: { id: string }) => m.id !== id); return true } }
    agents.sb.followup = (m: unknown) => { resent.push(m) }
    vi.useFakeTimers()
    try {
      expect(await preStep({ agent: agents.sb, signal, turn: 3, step: 1, messages: [pushed] } as never, enter([pushed, clock]))).toEqual({ kind: 'reject' })
      agents.sb.status = 'idle'
      await vi.advanceTimersByTimeAsync(1300)
    } finally { vi.useRealTimers() }
    expect(resent).toEqual([words]); expect(agents.sb.inbox.nextTurn).toEqual([]); expect(t().stopped).toBe('user')
    // 后面排着两句的：叫它接着领的时候先后不能变（拿队尾那一条出来、放回队尾，借 DSH“放进去并叫醒”的那一下）
    const first = { ...words, id: 'u10' }, second = { ...words, id: 'u11', content: [{ type: 'text', text: '不对，改成绿色' }] }, queue: Array<{ id: string }> = [first, second], woke: unknown[] = []
    agents.sb.inbox = { nextStep: [], get nextTurn() { return queue }, remove: (id: string) => { const i = queue.findIndex(m => m.id === id); if (i >= 0) queue.splice(i, 1); return i >= 0 } }
    agents.sb.followup = (m: { id: string }) => { woke.push(m); queue.push(m) } // DSH：放到队尾并叫醒
    agents.sb.status = 'running'
    vi.useFakeTimers()
    try {
      expect(await preStep({ agent: agents.sb, signal, turn: 4, step: 1, messages: [pushed] } as never, enter([pushed, clock]))).toEqual({ kind: 'reject' })
      agents.sb.status = 'idle'
      await vi.advanceTimersByTimeAsync(1300)
    } finally { vi.useRealTimers() }
    expect(woke).toHaveLength(1); expect(queue).toEqual([first, second])
    // 只有等下一步的话（用户正好插进来的）：也叫；DSH 自己放着等下一轮带上的说明，不为它开一轮
    const steer = { ...words, id: 'u12' }, steps: Array<{ id: string; source?: object }> = [{ id: 'ctx', source: { kind: 'skill-catalog' } }], steered2: unknown[] = []
    agents.sb.inbox = { nextTurn: [], get nextStep() { return steps }, remove: (id: string) => { const i = steps.findIndex(m => m.id === id); if (i >= 0) steps.splice(i, 1); return i >= 0 } }
    agents.sb.followup = () => { throw new Error('不该往“等下一轮”里放') }
    agents.sb.steer = (m: { id: string }) => { steered2.push(m); steps.push(m) }
    vi.useFakeTimers()
    try {
      s.wakeIfStuck(agents.sb as never); await vi.advanceTimersByTimeAsync(1300)
      expect(steered2).toEqual([])
      steps.push(steer)
      s.wakeIfStuck(agents.sb as never); await vi.advanceTimersByTimeAsync(1300)
    } finally { vi.useRealTimers() }
    expect(steered2).toEqual([steer]); expect(steps.map(m => m.id)).toEqual(['ctx', 'u12'])
    agents.sb.status = 'running'
    s.beforeStep = (async () => 'enter') as never
    const chat = { id: 'chat', ctx: {}, status: 'running', session: { id: 'chat', header: {}, snapshotEvents: () => [] } }
    expect(await preStep({ agent: chat, signal, turn: 1, step: 1, messages: [older] } as never, enter([older]))).toEqual({ kind: 'enter', messages: [older] })
    // DSH 没说这是第几步：分不清是不是刚放进去、正该给它看的，不动
    expect(await preStep({ agent: agents.sb, signal, turn: 4, messages: [pushed] } as never, enter([pushed]))).toEqual({ kind: 'enter', messages: [pushed] })
  })
})

describe('接到 DSH 上', () => {
  it('“一轮快结束”的通知登记上了：认不出来的、里面出错的，都不往外抛、不返回东西；认得出的分支照样催', async () => {
    const h = fakeHost(root), meta = new MemoryTable<any>(), listeners = new Map<string, (...a: any[]) => unknown>(), disposers: Array<() => unknown> = [], steered: unknown[] = []
    let service: ThreadsService | undefined
    const sb = { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => [start, task, says('差不多了')] }, inbox: { nextStep: [], nextTurn: [] }, steer: (m: unknown) => { steered.push(m) } }
    const ctx: any = {
      ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { listeners.set(name, fn); return () => undefined }, effect: (fn: () => () => unknown) => { disposers.push(fn()) },
      provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
      agents: { get: (id: string) => id === 'sb' ? sb : undefined },
      storageDomain: { open: async (spec: { name: string }) => ({ table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? h.projects : h.threads, close: async () => undefined }) },
    }
    ctx.inject = (_deps: string[], fn: (sub: any) => void) => fn({ effect: ctx.effect, connection: { fetch: { register: () => () => undefined } } })
    await apply(ctx, {})
    try {
      const stopping = listeners.get('agent/turn-stopping')!
      expect(stopping).toBeTypeOf('function')
      for (const odd of [undefined, {}, { agent: {} }, { agent: sb }, { agent: { id: 'someone-else', steer: () => undefined }, signal }]) expect(await stopping(odd)).toBeUndefined()
      await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
      await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: new Date().toISOString(), createdAt: 'x', usedTokens: 0, budgetTokens: 1000 })
      expect(await stopping({ agent: sb, turn: 1, signal })).toBeUndefined()
      expect(steered).toHaveLength(1); expect(h.threads.get('t').stopCarryOns).toBe(1)
      await h.threads.update('t', (t: any) => ({ ...t, stopCarryOns: undefined }))
      service!.onTurnStopping = async () => { throw new Error('里面出错了') }
      expect(await stopping({ agent: sb, turn: 1, signal })).toBeUndefined()
    } finally { for (const d of disposers) await d?.(); log.reset() }
  })
})
