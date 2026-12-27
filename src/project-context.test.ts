/** 项目记忆、提议、回报、暂停、项目设置、一周不动自动收起、模型认用户选的。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUDGET_EXHAUSTED, REPORT_PREFIX, ThreadsService, verifyUserQuote } from './service.js'
import { decideForThread } from './guard.js'
import { hooksFor } from './hooks.js'
import { nod } from './testing/nod.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerMemoryTools } from './tools-memory.js'
import { stateFor } from './routes.js'
import { STUCK_PREFIX } from './stuck.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
const human = (text: string, n = 0) => ({ type: 'user/message', data: { id: 'msg' + n + text, source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] } })
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-context-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

async function setup() {
  const h = fakeHost(root), sent: Array<{ from: string; to: string; text: string }> = [], interrupted: string[] = [], events: unknown[] = []
  const tools = new Map<string, any>()
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => events } },
    sb: { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => [] } },
  }
  const ctx = {
    ...h.ctx, agents: { get: (id: string) => agents[id] },
    tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    subagents: { ...h.ctx.subagents, sendMessage: async (from: any, to: string, c: any) => { sent.push({ from: from.id, to, text: c[0].text }); return 'm' }, interrupt: (id: string) => { interrupted.push(id) } },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  registerCoordinatorTools(ctx as never, s); registerMemoryTools(ctx as never, s)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: new Date().toISOString(), createdAt: 'x', usedTokens: 0, budgetTokens: 10 })
  const run = async (name: string, args: Record<string, unknown>, agent = 'coord') => nod(s, String(await tools.get(name).execute(args, { agent: agents[agent], signal })))
  const settle = () => new Promise(r => setTimeout(r, 5))
  return { h, s, sent, interrupted, events, agents, run, settle }
}

describe('项目记忆', () => {
  it('中控和分支都能记，两边都看得到；重复的不记两遍；能查详情、能删；太长会说明白，太多挪走最旧的', async () => {
    const { h, s, run } = await setup()
    expect(await run('project_remember', { text: '先提议  再开' })).toContain('m1')
    expect(await run('project_remember', { text: '测试前要先建库', detail: '跑 init.sql' }, 'sb')).toContain('m2')
    expect(await run('project_remember', { text: '先提议 再开' })).toContain('m1')
    expect(h.projects.get('p').memory).toHaveLength(2)
    for (const id of ['coord', 'sb']) { expect(s.memorySection(id)).toContain('先提议 再开'); expect(s.memorySection(id)).toMatch(/分支记的：branch-1，\d{4}-\d\d-\d\d，有详情/) }
    expect(s.memorySection('someone-else')).toBe('')
    expect(await run('project_recall', { id: 'm2' })).toContain('跑 init.sql')
    expect(await run('project_forget', { id: 'm1' }, 'sb')).toContain('不是你记的') // 分支只能删自己记的
    expect(await run('project_forget', { id: 'm1' })).toContain('删掉了')
    expect(await run('project_forget', { id: 'm1' })).toContain('没有')
    await expect(run('project_remember', { text: '长'.repeat(201) })).rejects.toThrow('200')
    await s.remember('p', { text: '用户定的', by: '用户写的' })
    const mine = h.projects.get('p').memory.at(-1)
    expect(await run('project_forget', { id: mine.id })).toContain('只有他自己能删')
    await s.remember('p', { text: '用户定的', detail: '分支想改的详情', by: '分支记的：branch-1' })
    expect(h.projects.get('p').memory.find((n: any) => n.id === mine.id)).not.toHaveProperty('detail') // 不会顶着“用户写的”换内容
    for (let i = 0; i < 38; i++) await s.remember('p', { text: '第' + i, by: 'x' })
    expect(await run('project_remember', { text: '再来一条' })).toContain('已经挪到“以前的”') // 满了不拒收
    expect(new Set(h.projects.get('p').memory.map((n: any) => n.id)).size).toBe(40) // 删过之后编号也不重复
  })
})

describe('先提议、后开', () => {
  it('提议不会自己开工；连点两下只开一个；开失败的提议还在；能不要', async () => {
    const { h, s, run, agents, events } = await setup()
    const made: string[] = []
    s.createThread = (async (_p: unknown, _a: unknown, input: any) => { made.push(input.title); if (input.title === '坏') return { ok: false, message: '没开' }; await new Promise(r => setTimeout(r, 5)); return { ok: true, message: '已开 ' + input.title, thread: { id: 'x' } } }) as never
    expect(await run('thread_suggest', { threads: [{ title: '甲', goal: 'g' }] })).toContain('没列')
    await run('thread_suggest', { threads: [{ title: '甲', goal: 'g', done: ['x'], writeScopes: ['a'] }, { title: '坏', goal: 'g', done: ['x'], writeScopes: ['b'] }, { title: '丙', goal: 'g', done: ['x'], writeScopes: ['c'] }] })
    const [a, , c] = h.projects.get('p').suggestions
    expect(made).toEqual([])
    await Promise.all([s.startSuggestions(h.projects.get('p'), [a.id], agents.coord, signal), s.startSuggestions(h.projects.get('p'), [a.id], agents.coord, signal)])
    expect(made).toEqual(['甲'])
    await s.dismissSuggestions('p', [c.id])
    await expect(run('thread_start_suggested', {})).rejects.toThrow('quote') // 没有用户的话，不会自己把提议变成分支
    expect(made).toEqual(['甲'])
    events.push(human('都开吧'))
    expect(await run('thread_start_suggested', { quote: '都开吧' })).toContain('没开')
    expect(h.projects.get('p').suggestions.map((x: any) => x.title)).toEqual(['坏'])
  })
})

describe('分支回报', () => {
const pkg = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'A' }] } as never
  it('做完、查完、直接写进项目：都不去打扰中控，用户在分支里自己看', async () => {
    const { s, sent, settle } = await setup()
    for (const patch of [{ status: 'packaged', package: pkg }, { status: 'written-back' }, { status: 'working', direct: true }, { status: 'packaged' }, { status: 'written-back' }, { status: 'reported', report: '查完了' }]) { await s.updateThread('t', patch as never); await settle() }
    expect(sent).toEqual([])
  })
  it('分支问用户的问题：只在分支里，不叫醒中控，也不插进它正说着的话；右栏、输入框上面那一行、圆点、通知照旧；中控的看板上有，用户在中控里答的照样传到', async () => {
    const { h, s, sent, agents, events, run, settle } = await setup(), told: string[] = [], marks: unknown[] = []
    agents.coord.followup = agents.coord.steer = (m: any) => { told.push(m.content[0].text) }
    ;(s.ctx as any).get = (n: string) => n === 'sessionStatus' ? { mark: async (id: string, action: { type: string }) => { marks.push([id, action.type]) } } : undefined
    s.noticeDelay = 0; await h.projects.update('p', (p: any) => ({ ...p, workRepo: root }))
    const branch = agents.sb, tell = vi.spyOn(s as any, 'tell'), ask = (question: string) => s.ask('sb', 'sb', [{ question, options: [{ label: '红' }, { label: '蓝' }] }])
    // 中控闲着、正说着话，分支的 Agent 还在、已经收走，交代过“做完以后”的：都不叫
    for (const [status, gone, then] of [['idle', false, undefined], ['running', false, undefined], ['idle', true, undefined], ['idle', false, '做完告诉我']] as const) {
      await h.threads.put('t', { ...h.threads.get('t'), status: 'working', pendingQuestion: undefined, unread: undefined, followUp: then }); agents.coord.status = status; if (gone) delete agents.sb; else agents.sb = branch
      await ask('红还是蓝？'); await ask('大还是小？'); await settle(); expect([sent, told]).toEqual([[], []]); expect(tell).not.toHaveBeenCalled() // 也不是等几秒再叫
    }
    // 用户从这几处知道：右栏和输入框上面那一行看的是这个状态，圆点看 unread，通知由界面来取，DSH 左栏的圆点点在讨论串上
    const seen = stateFor(s, 'coord').threads[0]
    expect(seen).toMatchObject({ status: 'waiting-user', unread: true, pendingQuestion: { question: '红还是蓝？　大还是小？' } }); expect(stateFor(s, 'coord').project).not.toHaveProperty('turnFrom')
    expect(await s.takeNotices('页面')).toMatchObject([{ kind: 'question', threadId: 't', sessionId: 'sb', body: '在问你：红还是蓝？　大还是小？' }]); expect(marks).toEqual([['coord', 'unread']])
    // 中控下次开口时看得到；用户在中控里答，带着他的原话传过去，分支接着干
    expect(s.coordinatorBoard('coord')).toContain('在问用户：红还是蓝？　大还是小？')
    events.push(human('蓝的，要大的')); expect(await run('thread_message', { name: 'branch-1', message: '蓝的，要大的', quote: '蓝的，要大的' })).toContain('已传话')
    expect(sent).toHaveLength(1); expect(sent[0]).toMatchObject({ from: 'coord', to: 'sb' })
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'agent-message' }, content: [{ type: 'text', text: sent[0].text }] }])
    expect(h.threads.get('t')).toMatchObject({ status: 'working' }); expect(h.threads.get('t').pendingQuestion).toBeUndefined(); expect(h.threads.get('t').unread).toBeUndefined()
  })
  it('别的几种照旧叫醒中控，一件事一次，写明是哪一种：停在半路、出错、卡住、预算用完、要确认删除文件、直接写项目撞车', async () => {
    for (const [kind, patch, words] of [
      ['stopped', { stopped: 'early', lastWords: '我不确定' }, '停下了，但没有交付'], ['failed', { status: 'failed', failure: 'boom' }, '出错了：boom'],
      ['stuck', { status: 'waiting-user', failure: STUCK_PREFIX + '同一条命令一直失败。' }, '插件已经让它停下'], ['budget', { status: 'waiting-user', failure: BUDGET_EXHAUSTED }, '预算用完了'],
      ['confirm', { status: 'waiting-user', direct: true, directPaused: true, package: pkg }, '要从项目里删除文件'], ['conflict', { status: 'conflict', direct: true, package: pkg }, '没能直接写进项目'],
    ] as const) {
      const { h, s, sent, agents, settle } = await setup(), { preStep } = hooksFor(s.ctx, s), report = { source: { kind: 'agent-message', senderSessionId: 'sb' } }
      await s.updateThread('t', patch as never); await s.updateThread('t', { usedTokens: 1 }); await settle()
      expect(sent, kind).toHaveLength(1); expect(sent[0], kind).toMatchObject({ from: 'sb', to: 'coord', text: expect.stringContaining(REPORT_PREFIX) }); expect(sent[0].text, kind).toContain(words)
      await preStep({ agent: agents.coord, signal, turn: 2, step: 1, messages: [report] } as never, async () => ({ kind: 'enter', messages: [report] }))
      expect(h.projects.get('p').turnNotes, kind).toMatchObject({ from: { 2: ['t'] }, how: { 2: { t: kind } } })
    }
  })
  it('审查只在查出问题时说；关掉就都不说', async () => {
    const { h, s, sent, settle } = await setup()
    const review = { ...h.threads.get('t'), id: 'r', name: 'branch-9', sessionId: 'sb', status: 'working', reviewOf: 't' }
    await h.threads.put('r', review); await s.updateThread('r', { status: 'reported', report: '没问题\n可以写回' }); await settle(); expect(sent).toEqual([])
    await h.threads.put('r', review); await s.updateThread('r', { status: 'reported', report: '漏了空列表\n改完再写回' }); await settle(); expect(h.threads.get('r').status).toBe('reported'); expect(sent).toHaveLength(1)
    await h.projects.update('p', (p: any) => ({ ...p, quiet: true })); const n = sent.length
    await s.updateThread('t', { status: 'working' }); await s.updateThread('t', { status: 'failed', failure: 'boom' }); await settle(); expect(sent).toHaveLength(n)
  })
  it('用户事先交代过“做完以后”：带着那句去叫一次；几个分支交代同一句的，最后一个做完才叫', async () => {
    const { h, s, sent, settle } = await setup(), then = '三个都做完后告诉用户'
    await s.updateThread('t', { followUp: then }); await h.threads.put('b', { ...h.threads.get('t'), id: 'b', name: 'branch-2', title: '导入', sessionId: 'sx' })
    await s.updateThread('t', { status: 'packaged', package: pkg }); await settle(); expect(sent).toEqual([])
    await h.threads.put('b', { ...h.threads.get('b'), sessionId: 'sb' }); await s.updateThread('b', { status: 'packaged', package: pkg }); await settle()
    expect(sent).toHaveLength(1); for (const w of ['branch-1', 'branch-2', '用户事先交代：' + then]) expect(sent[0].text).toContain(w)
    await settle(); expect([h.threads.get('t').followUp, h.threads.get('b').followUp]).toEqual([undefined, undefined])
  })
  it('“都做完以后”：以前交过的旧结果不算；用户不要的、删掉的不等；失败的还等着，并说清楚；关掉回报、审查分支也照样办', async () => {
    const { h, s, sent, settle } = await setup(), then = '两个都改完后告诉用户', pack = async (id: string) => { await s.updateThread(id, { status: 'packaging' }); await s.updateThread(id, { status: 'packaged', package: pkg }); await settle(); await settle() }
    const two = async (extra = {}) => { sent.length = 0; for (const id of ['t', 'b']) await h.threads.put(id, { ...h.threads.get('t'), id, name: 'branch-' + id, sessionId: 'sb', status: 'packaged', package: pkg, followUp: then, followUpDone: undefined, reviewOf: undefined, report: undefined, ...extra }) }
    await two(); await pack('t'); expect(sent).toEqual([]); await pack('b'); expect(sent).toHaveLength(1)
    await two(); await pack('t'); await s.completeThread(h.threads.get('b'), 'self'); await settle(); expect(sent).toHaveLength(1); expect(sent[0].text).toContain(then)
    await two(); await pack('t'); await s.forgetThread(h.threads.get('b')); await settle(); expect(sent).toHaveLength(1)
    await two(); await pack('t'); await s.updateThread('b', { status: 'failed', failure: 'boom' }); await settle(); expect(sent).toHaveLength(1); expect(sent[0].text).toContain('还在等它'); expect(sent[0].text).not.toContain('现在照这句做')
    await pack('b'); expect(sent).toHaveLength(2); expect(sent[1].text).toContain('现在照这句做')
    await h.projects.update('p', (p: any) => ({ ...p, quiet: true })); await two(); await pack('t'); await pack('b'); expect(sent).toHaveLength(1)
    await h.projects.update('p', (p: any) => ({ ...p, quiet: false }))
    await h.threads.delete('b'); await h.threads.put('t', { ...h.threads.get('t'), status: 'working', reviewOf: 'x', followUp: '审查完告诉我' }); sent.length = 0
    await s.updateThread('t', { status: 'reported', report: '没问题\n可以写回' }); await settle(); await settle(); expect(sent).toHaveLength(1)
    for (const [last, n] of [['还不可以写回', 1], ['修好这两处就可以写回', 1], ['结论：可以写回。', 0]] as const) { sent.length = 0; await h.threads.put('t', { ...h.threads.get('t'), status: 'working', followUp: undefined }); await s.updateThread('t', { status: 'reported', report: '看过了\n' + last }); await settle(); expect(sent, last).toHaveLength(n) }
  })
  it('手上有一版时问你问题：答完“写回到项目”“撤销写回”还在，也不会再说一遍“做完了”；写回后你接着聊，那行才收走', async () => {
    const { h, s, agents, sent, settle } = await setup(), mine = { id: 'm', content: [{ type: 'text', text: '蓝的' }], source: { kind: 'user', rpcId: 'r' } }
    for (const status of ['packaged', 'written-back'] as const) {
      await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', askedFrom: status, package: pkg, movedOn: undefined, followUp: '做完告诉我', pendingQuestion: { question: 'q', options: [], at: 1 } }); sent.length = 0
      await s.beforeStep(agents.sb, signal, [mine] as never); await settle(); expect(h.threads.get('t').status).toBe(status); expect(sent).toEqual([])
    }
    await s.beforeStep(agents.sb, signal, [mine] as never); expect(h.threads.get('t').movedOn).toBe(true)
    await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', directPaused: true, askedFrom: undefined }); await s.beforeStep(agents.sb, signal, [mine] as never); expect(h.threads.get('t').status).toBe('packaged')
  })
  it('改发出去的消息：改后的马上送进去、告诉它原来那句作废；能反复改；改掉的话不能再当命令；不是你打的改不了', async () => {
    const { h, s, run, events, agents } = await setup(), { preStep } = hooksFor(s.ctx, s), next = async () => ({ kind: 'enter', messages: [] as unknown[] }), prompted: any[] = []
    ;(s as any).coordinatorSession = () => agents.coord.session; (s.ctx as any).get = (n: string) => n === 'sessionController' ? { prompt: async (r: any) => { prompted.push(r); events.push({ type: 'user/message', data: { id: 'new' + prompted.length, source: { kind: 'user', rpcId: r.requestId }, content: r.content } }) } } : undefined
    events.push({ type: 'user/message', data: { id: 'one', source: { kind: 'user', rpcId: 'a' }, content: [{ type: 'text', text: '停掉 branch-1' }] } }, { type: 'user/message', data: { id: 'web', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '别人说的' }] } })
    expect(await s.messageText('coord', 'one')).toBe('停掉 branch-1'); expect(await s.messageText('coord', 'web')).toBeUndefined(); await expect(s.editMessage('coord', 'web', 'x')).rejects.toThrow('改不了')
    await s.editMessage('coord', 'one', '看看 branch-1 做到哪了'); expect(prompted[0]).toMatchObject({ mode: 'queue', content: [{ text: '看看 branch-1 做到哪了' }] })
    expect(await run('thread_stop', { name: 'branch-1', quote: '停掉 branch-1' })).toContain('没做') // 改掉了的不算
    const got = (await preStep({ agent: agents.coord, signal, turn: 2, step: 1, messages: [{ id: 'new1', content: prompted[0].content, source: { kind: 'user', rpcId: prompted[0].requestId } }] } as never, next)) as any
    expect(got.messages.at(-1).content[0].text).toContain('以前写的「停掉 branch-1」都作废')
    await s.editMessage('coord', 'one', '停掉 branch-1 吧'); agents.coord.status = 'running'; await s.editMessage('coord', 'one', '停掉 branch-1，马上'); expect(prompted.at(-1).mode).toBe('steer')
    expect(h.projects.get('p').edits).toHaveLength(1); expect(h.projects.get('p').edits[0]).toMatchObject({ id: 'one', text: '停掉 branch-1，马上', before: ['停掉 branch-1', '看看 branch-1 做到哪了', '停掉 branch-1 吧'] })
    expect(await run('thread_stop', { name: 'branch-1', quote: '看看 branch-1' })).toContain('没做'); expect(await run('thread_stop', { name: 'branch-1', quote: '马上' })).not.toContain('没有在这个对话里说过')
    // 正问着他的时候改前面的话，不是在回答问题
    await h.projects.update('p', (p: any) => ({ ...p, asking: { at: 1, items: [{ question: '用哪个？', options: [] }] } })); agents.coord.status = 'idle'; await s.editMessage('coord', 'one', '停掉 branch-1，现在'); s.onInbox(agents.coord as never, { id: 'late', source: { kind: 'user', rpcId: prompted.at(-1).requestId }, content: prompted.at(-1).content })
    expect(s.sentBeforeSeeing('coord', [{ id: 'late', source: { kind: 'user', rpcId: prompted.at(-1).requestId } }])).toContain('用哪个？'); expect(s.sentBeforeSeeing('coord', [{ id: 'other', source: { kind: 'user', rpcId: 'zz' } }])).toBe('')
    await s.editMessage('coord', 'one', '停掉 branch-1，马上')
    const n = prompted.length; await s.editMessage('coord', 'one', ' 停掉 branch-1，马上 '); expect(prompted).toHaveLength(n) // 没改动就不送
  })
  it('一口气问好几次：都留着，答完一张出下一张；答过的、用户改过话的才换成新的；写回的按钮不丢', async () => {
    const { h, s, agents } = await setup(), q = (question: string) => ({ question, options: [{ label: '好' }, { label: '不好' }] }), p = () => h.projects.get('p'), t = () => h.threads.get('t'), names = (x: any) => x?.items.map((i: any) => i.question)
    // 中控：同一步里问两次（用户要“2张卡片”时模型就是这么做的）
    const [, second] = await Promise.all([s.ask('coord', 'coord', [q('工作')]), s.ask('coord', 'coord', [q('生活')])])
    expect(names(p().asking)).toEqual(['工作', '生活']); expect(second).toContain('一共 2 个'); expect(p().asked).toHaveLength(1); expect(names(p().asked[0])).toEqual(['工作', '生活']); expect(p().asked[0].at).toBe(p().asking.at)
    await s.ask('coord', 'coord', [q('工作')]); expect(names(p().asking)).toEqual(['工作', '生活']) // 同一个问题不问两遍
    await h.projects.update('p', (x: any) => ({ ...x, asking: { ...x.asking, answered: true } })); await s.ask('coord', 'coord', [q('新的')]); expect(names(p().asking)).toEqual(['新的']); expect(p().asked).toHaveLength(2)
    await s.askStale('coord'); await s.ask('coord', 'coord', [q('改过以后')]); expect(names(p().asking)).toEqual(['改过以后'])
    // 分支：手上有一版没写回的，连问两次以后答完，还要能写回
    await s.updateThread('t', (x: any) => ({ ...x, status: 'packaged', package: { name: 'x', zipPath: 'x.zip', base: 'a', head: 'b', paths: [], changes: [] } }))
    await Promise.all([s.ask('sb', 'sb', [q('颜色')]), s.ask('sb', 'sb', [q('大小')])]); expect(names(t().pendingQuestion)).toEqual(['颜色', '大小']); expect(t()).toMatchObject({ status: 'waiting-user', askedFrom: 'packaged' })
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'user' }, content: [{ type: 'text', text: '好' }] }] as never); expect(t().status).toBe('packaged')
  })
  it('只改错字，不会让喊停过的、用过的重新算数；真的改了要求才算新说的', () => {
    const msg = (id: string, text: string, time: number) => ({ type: 'user/message', time, data: { id, source: { kind: 'user', rpcId: 'r-' + id }, content: [{ type: 'text', text }] } })
    const ask = (events: unknown[], edits: any[], quote: string, more: object = {}) => verifyUserQuote({ session: { snapshotEvents: () => events } } as never, quote, { purpose: 'writeback', names: ['branch-1'], others: ['branch-2'], edits, ...more })
    const first = '把 branch-1 写回项目，再看看登陆页', fixed = '把 branch-1 写回项目，再看看登录页', edits = [{ id: 'a', text: fixed, before: [first], sent: [{ rpc: 'r-c', id: 'c' }] }]
    const stopped = [msg('a', first, 1), msg('b', 'branch-1 先别写回', 2), msg('c', fixed, 3)]
    expect(ask(stopped, edits, '把 branch-1 写回项目').reason).toContain('先不要了'); expect(ask(stopped, edits, fixed).reason).toContain('先不要了')
    // 没喊停过的照常；用过的、之后情况变了的，改个错字也不会再来一次
    const plain = [stopped[0], stopped[2]]
    expect(ask(plain, edits, '把 branch-1 写回项目').ok).toBe(true)
    expect(ask(plain, edits, '把 branch-1 写回项目', { target: 't', used: ['a|0-13|writeback:t'] }).reason).toContain('用过了'); expect(ask(plain, edits, '把 branch-1 写回项目', { since: 2 }).reason).toContain('更早说的')
    // 原来没这么要求，改了才要求：算新说的。先改掉又改回来，也算新说的
    expect(ask([msg('a', '看看 branch-1', 1), msg('b', 'branch-1 先别写回', 2), msg('c', '把 branch-1 写回项目', 3)], [{ id: 'a', text: '把 branch-1 写回项目', before: ['看看 branch-1'], sent: [{ rpc: 'r-c', id: 'c' }] }], '把 branch-1 写回项目').ok).toBe(true)
    expect(ask([msg('a', first, 1), msg('b', 'branch-1 先别写回', 2), msg('c', '看看 branch-1', 3), msg('d', fixed, 4)], [{ id: 'a', text: fixed, before: [first, '看看 branch-1'], sent: [{ rpc: 'r-c', id: 'c' }, { rpc: 'r-d', id: 'd' }] }], '把 branch-1 写回项目').ok).toBe(true)
    // 改掉的那句本身不算
    expect(ask([msg('a', '把 branch-1 写回项目', 1), msg('c', '看看 branch-1', 3)], [{ id: 'a', text: '看看 branch-1', before: ['把 branch-1 写回项目'], sent: [{ rpc: 'r-c', id: 'c' }] }], '把 branch-1 写回项目').ok).toBe(false)
  })
  it('改了那句话，他自己说的那句删了，同样的字只剩在引用来的行、代码块里：转给分支的原话也收回；换了个标点的留着', async () => {
    for (const [left, kept] of [['> 可以改 config.json\n\n这句什么意思', 0], ['```\n可以改 config.json\n```\n这句什么意思', 0], ['> 别的\n\n可以改 config.json。', 1]] as const) {
      const { h, s, events, agents } = await setup(); (s as any).coordinatorSession = () => agents.coord.session; (s.ctx as any).get = (n: string) => n === 'sessionController' ? { prompt: async () => {} } : undefined
      events.push({ type: 'user/message', data: { id: 'one', source: { kind: 'user', rpcId: 'a' }, content: [{ type: 'text', text: '> 可以改 config.json\n\n可以改 config.json' }] } })
      await s.updateThread('t', (x: any) => ({ ...x, orders: [{ quote: '可以改 config.json', messageId: 'one', at: '' }] }))
      await s.editMessage('coord', 'one', left); expect(h.threads.get('t').orders, left).toHaveLength(kept)
    }
  })
  it('改了那句话：照它登记的许可当场收回，还这么说的留着；连改两次只给最后一版；图片还在；名字只跟自动起的', async () => {
    const { h, s, events, agents } = await setup(), { preStep } = hooksFor(s.ctx, s), next = async () => ({ kind: 'enter', messages: [] as unknown[] }), prompted: any[] = [], t = () => h.threads.get('t')
    ;(s as any).coordinatorSession = () => agents.coord.session; (s.ctx as any).get = (n: string) => n === 'sessionController' ? { prompt: async (r: any) => { prompted.push(r) } } : undefined
    events.push({ type: 'user/message', data: { id: 'one', source: { kind: 'user', rpcId: 'a' }, content: [{ type: 'text', text: 'branch-1 直接改项目就行，可以改 config.json' }, { type: 'image', data: 'x' }] } })
    const mark = (q: string, purpose: string, more: object = {}) => ({ rule: q, quote: q, at: '', messageId: `one|0-9|${purpose}`, ...more }), direct = mark('branch-1 直接改项目就行', 'direct:'), file = mark('可以改 config.json', 'unlock:config.json', { path: 'config.json' })
    await s.updateThread('t', (x: any) => ({ ...x, direct: true, overrides: [direct, file], usedQuotes: [direct.messageId, file.messageId], orders: [{ quote: '可以改 config.json', messageId: 'one', at: '' }], title: 'branch-1', titleAuto: undefined }))
    await s.editMessage('coord', 'one', 'branch-1 直接改项目吧，可以改 config.json'); expect(t().direct).toBe(true); expect(t().overrides).toHaveLength(2); expect(t().orders).toHaveLength(1)
    await s.editMessage('coord', 'one', 'branch-1 改完先给我看，别动 config.json'); expect(t().direct).toBeUndefined(); expect(t().directRevokedAt).toBeGreaterThan(0); expect(t().overrides).toHaveLength(0); expect(t().usedQuotes).toHaveLength(0); expect(t().orders).toHaveLength(0); expect(t().title).toBe('branch-1')
    // 两版一起送到：只留最后一版，以前的都说作废
    const sent = prompted.map((p, i) => ({ id: 'n' + i, content: p.content, source: { kind: 'user', rpcId: p.requestId } }))
    const got = (await preStep({ agent: agents.coord, signal, turn: 2, step: 1, messages: sent } as never, next)) as any, texts = got.messages.map((m: any) => m.content[0].text)
    expect(texts).not.toContain('branch-1 直接改项目吧，可以改 config.json'); expect(texts.at(-1)).toContain('「branch-1 直接改项目就行，可以改 config.json」「branch-1 直接改项目吧，可以改 config.json」都作废')
    events.push({ type: 'user/message', data: { ...sent[1], id: 'n1' } }); expect(s.latestAttachments(agents.coord as never)).toEqual([{ type: 'image', data: 'x' }])
    // 正问着他的时候改前面的话：卡片留着
    await h.projects.update('p', (p: any) => ({ ...p, asking: { at: 1, items: [{ question: '用哪个？', options: [] }] } })); await s.editMessage('coord', 'one', 'branch-1 改完给我看'); await preStep({ agent: agents.coord, signal, turn: 3, step: 1, messages: [{ id: 'n2', content: prompted.at(-1).content, source: { kind: 'user', rpcId: prompted.at(-1).requestId } }] } as never, next)
    expect(h.projects.get('p').asking?.items).toHaveLength(1)
    // 没送出去：退回上一版，能再存一次
    ;(s.ctx as any).get = () => ({ prompt: async () => { throw new Error('断了') } }); await expect(s.editMessage('coord', 'one', '又改')).rejects.toThrow('断了'); expect(await s.messageText('coord', 'one')).toBe('branch-1 改完给我看')
  })
  it('中控问你：卡片点的不算你打的命令；你直接打字也算回答，卡片收走；问完不再多说一句', async () => {
    const { h, s, run, events, agents } = await setup(), { preStep } = hooksFor(s.ctx, s), next = async () => ({ kind: 'enter', messages: [] })
    expect(await run('ask_user', { questions: [{ question: '先做哪个？', options: [{ label: '删掉 branch-1' }, { label: '导入' }] }] })).toContain('直接结束这一轮')
    const asking = h.projects.get('p').asking; expect(asking.items[0].question).toBe('先做哪个？'); agents.coord.inbox = { nextTurn: [] }
    expect(await preStep({ agent: agents.coord, signal, turn: 1, step: 2, messages: [] } as never, next)).toEqual({ kind: 'reject' }) // 到此为止
    await h.projects.update('p', (p: any) => ({ ...p, clicked: ['r1'] })); events.push(human('删掉 branch-1', 1))
    expect(await run('thread_delete', { name: 'branch-1', quote: '删掉 branch-1' })).toContain('没删'); expect(await run('thread_stop', { name: 'branch-1', quote: '删掉 branch-1' })).toContain('没做')
    await preStep({ agent: agents.coord, signal, turn: 2, step: 1, messages: [{ id: 'x', content: [{ type: 'text', text: '导入吧' }], source: { kind: 'user', rpcId: 'r2' } }] } as never, next); expect(h.projects.get('p').asking).toBeUndefined()
  })
  it('交结论不会弄丢“写回”“撤销写回”：手上有包的状态不变，等着它的“做完以后”照样办；以前弄丢的，启动时找回来', async () => {
    const { h, s, sent, settle } = await setup()
    for (const status of ['written-back', 'packaged', 'conflict'] as const) {
      await h.threads.put('t', { ...h.threads.get('t'), status, package: pkg, report: undefined, followUp: '查完告诉我', followUpDone: undefined }); sent.length = 0
      await s.submitReport(h.threads.get('t'), '只有两个文件'); await settle(); await settle()
      expect(h.threads.get('t')).toMatchObject({ status, report: '只有两个文件' }); expect(sent, status).toHaveLength(1); expect(sent[0].text).toContain('只有两个文件')
    }
    await h.threads.put('t', { ...h.threads.get('t'), status: 'working', package: undefined, report: undefined }); await s.submitReport(h.threads.get('t'), '没有包的'); expect(h.threads.get('t').status).toBe('reported')
    s.liveAgent = (() => undefined) as never
    for (const [landed, back] of [['abc', 'written-back'], [undefined, 'packaged']] as const) { await h.threads.put('t', { ...h.threads.get('t'), status: 'reported', package: { ...(pkg as object), landed } }); await s.reconcile(); expect(h.threads.get('t').status).toBe(back) }
  })
  it('没说到就不划掉：讨论串没打开时留着，暂停时做完的等继续了再说', async () => {
    const { h, s, sent, agents, settle } = await setup(); await s.updateThread('t', { followUp: '做完告诉我' })
    await h.projects.update('p', (p: any) => ({ ...p, paused: true })); await s.updateThread('t', { status: 'packaged', package: pkg }); await settle(); expect(sent).toEqual([])
    const branch = agents.sb; delete agents.sb; await s.setPaused('p', false); await settle(); await settle(); expect(h.threads.get('t').followUp).toBe('做完告诉我')
    agents.sb = branch; await s.setPaused('p', false); await settle(); await settle(); expect(sent).toHaveLength(1); expect(h.threads.get('t').followUp).toBeUndefined()
  })
  it('中控正说着话时来的回报：也算进这一轮；以前的版本记过提问卡片的，照样读得进来、别的都还在，卡片那一项不再带着', async () => {
    const { h, s, agents, settle } = await setup(), old = { session: 'coord', silent: [1], from: { 2: ['t'] }, how: { 2: { t: 'question' } }, cards: { 2: [{ id: 't', at: 42 }] } }
    const { preStep } = hooksFor(s.ctx, s), report = { source: { kind: 'agent-message', senderSessionId: 'sb' } }
    await h.projects.update('p', (p: any) => ({ ...p, turnNotes: old })); await h.threads.put('t', { ...h.threads.get('t'), asked: [{ at: 42, items: [{ question: '红还是蓝？', options: [] }], answers: ['红'] }] })
    expect(stateFor(s, 'coord').project).toMatchObject({ silentTurns: [1], turnFrom: { 2: ['t'] }, turnHow: { 2: { t: 'question' } } }); expect(stateFor(s, 'coord').project).not.toHaveProperty('turnCards')
    await s.updateThread('t', { status: 'waiting-user', directPaused: true, direct: true }); await settle()
    await preStep({ agent: agents.coord, signal, turn: 3, step: 2, messages: [report] } as never, async () => ({ kind: 'enter', messages: [report] }))
    expect(h.projects.get('p').turnNotes).toEqual({ session: 'coord', silent: [1], from: { 2: ['t'], 3: ['t'] }, how: { 2: { t: 'question' }, 3: { t: 'confirm' } } })
  })
  it('预算正好在提问时用完：追加以后问题重新摆出来，刚点过的那次不算数', async () => {
    const { h, s, run, events, agents } = await setup(); events.push(human('给 branch-1 追加预算'))
    await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', budgetOwn: 0, pendingQuestion: { question: 'q', options: [], at: 1, answered: true }, asked: [{ at: 1, items: [], answers: ['A'] }] })
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('reject'); expect(h.threads.get('t').failure).toContain('预算用完')
    await run('thread_budget', { name: 'branch-1', addTokens: 100, quote: '给 branch-1 追加预算' })
    expect(h.threads.get('t').failure).toBeUndefined(); expect(h.threads.get('t').pendingQuestion.answered).toBeUndefined(); expect(h.threads.get('t').asked).toEqual([{ at: 1, items: [] }])
  })
  it('用户没起名的分支，用 DSH 给对话起的标题；自己起过名的不动', async () => {
    const { h, s, agents } = await setup(), events = [{ type: 'session/title', data: { title: '建一个 txt 文件' } }]
    agents.sb.session.snapshotEvents = () => events; await h.threads.put('t', { ...h.threads.get('t'), title: '新分支 branch-1' })
    await s.beforeStep(agents.sb, signal, []); expect(h.threads.get('t').title).toBe('建一个 txt 文件')
    events.push({ type: 'session/title', data: { title: '别的' } }); await s.beforeStep(agents.sb, signal, []); expect(h.threads.get('t').title).toBe('建一个 txt 文件')
  })
})

describe('项目设置、暂停、自动收起', () => {
  it('没有用户原话不改；有原话才改，项目指令一条一条加减', async () => {
    const { h, run, events, s } = await setup()
    expect(await run('project_settings', { quote: '同时开两个', max_running: 2 })).toContain('没改')
    events.push(human('以后最多同时开两个，提交说明用中文写'))
    expect(await run('project_settings', { quote: '最多同时开两个', max_running: 2, add_rule: '提交说明用中文写' })).toContain('加了一条项目指令「提交说明用中文写」')
    expect(h.projects.get('p')).toMatchObject({ maxRunning: 2, instructions: '- 提交说明用中文写' })
    expect(s.coordinatorInstructions('coord')).toContain('【规矩1】提交说明用中文写')
    // 用过的那句不能再拿来改别的
    expect(await run('project_settings', { quote: '最多同时开两个', max_running: 8 })).toContain('用过了')
    expect(await run('project_settings', { quote: '最多同时开两个', goal: '别的' })).toContain('说的不是') // 一句话没提到的项，填了也不改
    expect(h.projects.get('p').maxRunning).toBe(2)
    events.push(human('那条提交说明的规矩不要了', 1))
    expect(await run('project_settings', { quote: '那条提交说明的规矩不要了', remove_rule: '不许用外部库' })).toContain('对不上')
    expect(await run('project_settings', { quote: '那条提交说明的规矩不要了', remove_rule: '提交说明用英文' })).toContain('没有「提交说明用英文」这一条')
    // 填错一次不算把用户的话用掉；带着【规矩1】抄过来也认
    expect(await run('project_settings', { quote: '那条提交说明的规矩不要了', remove_rule: '【规矩1】提交说明用中文写' })).toContain('删掉了')
    expect(h.projects.get('p').instructions).toBe('')
  })
  it('暂停：在干活的停下、排队的不启动；继续后恢复', async () => {
    const { h, s, interrupted, agents } = await setup()
    await h.threads.put('q', { ...h.threads.get('t'), id: 'q', name: 'branch-2', sessionId: undefined, status: 'queued' })
    const started: string[] = []
    s.startThread = (async (t: any) => { started.push(t.name); return { name: t.name } }) as never
    expect(await s.setPaused('p', true)).toEqual({ stopped: 1 })
    expect(interrupted).toEqual(['sb'])
    expect(await s.launchQueued(h.projects.get('p'), agents.coord)).toEqual([])
    await s.setPaused('p', false)
    expect(await s.launchQueued(h.projects.get('p'), agents.coord)).toEqual(['branch-2'])
  })
  it('一周没动静的收进已完成，能记得原来是什么状态；在等人的不动', async () => {
    const { h, s, agents } = await setup()
    agents.sb.status = 'idle'
    const old = new Date(Date.now() - 8 * 86400_000).toISOString()
    await h.threads.put('t', { ...h.threads.get('t'), status: 'written-back', updatedAt: old })
    await h.threads.put('w', { ...h.threads.get('t'), id: 'w', name: 'branch-2', status: 'packaged', updatedAt: old })
    expect(await s.resolveStale()).toBe(1)
    expect(h.threads.get('t')).toMatchObject({ status: 'resolved', resolvedFrom: 'written-back' })
    expect(h.threads.get('w').status).toBe('packaged')
  })
  it('用户在分支输入框里换了模型：登记跟着换，以后不自动升档；插件自己换的不算', async () => {
    const { h, s, agents } = await setup()
    let now = { provider: 'p', model: 'm', reasoningEffort: 'high' }
    agents.sb.model = { current: () => now, select: (x: any) => { now = x } }
    await h.threads.put('t', { ...h.threads.get('t'), provider: 'p', model: 'm', reasoningEffort: 'high', worktreePath: root })
    await s.beforeStep(agents.sb, signal)
    expect(h.threads.get('t').modelByUser).toBeUndefined()
    now = { provider: 'p', model: 'big', reasoningEffort: 'max' }
    await s.beforeStep(agents.sb, signal)
    expect(h.threads.get('t')).toMatchObject({ model: 'big', reasoningEffort: 'max', modelByUser: true })
  })
})

describe('审查指出的几处', () => {
  it('同一个排队的分支同时被启动两次，只真的启动一次', async () => {
    const { h, s, agents } = await setup()
    await h.threads.put('q', { ...h.threads.get('t'), id: 'q', name: 'branch-2', sessionId: undefined, status: 'queued' })
    const started: string[] = []
    ;(s.ctx as any).subagents.startActivation = async (x: any) => { started.push(x.childId); await new Promise(r => setTimeout(r, 5)); return { name: x.name } }
    await Promise.all([s.launchQueued(h.projects.get('p'), agents.coord), s.launchQueued(h.projects.get('p'), agents.coord)])
    expect(started).toHaveLength(1)
    expect(h.threads.get('q').sessionId).toBe(started[0])
  })
  it('有任务却没交付就停下：说清楚并告诉中控；用户停的、后台还在跑的、出错的分别对待；再开口就清掉', async () => {
    const { h, s, agents, sent, settle } = await setup()
    s.settleMs = 0
    const end = (reason: unknown, words = '我觉得差不多了') => { agents.sb.status = 'idle'; agents.sb.session.snapshotEvents = () => [{ type: 'turn/start', data: {} }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: words }] } } }, { type: 'turn/end', data: { reason } }] }
    const again = () => s.updateThread('t', { status: 'working', stopped: undefined, failure: undefined })
    ;(s.ctx as any).get = (n: string) => n === 'jobs' ? { list: () => [{ status: 'running' }] } : undefined
    end({ kind: 'completed' }); await s.afterTurn(agents.sb)
    expect(h.threads.get('t').stopped).toBeUndefined() // 后台命令还在跑
    ;(s.ctx as any).get = () => undefined
    await s.afterTurn(agents.sb); await settle()
    expect(h.threads.get('t')).toMatchObject({ status: 'working', stopped: 'early', lastWords: '我觉得差不多了' })
    expect(sent.at(-1)!.text).toContain('没有交付。它最后说：我觉得差不多了')
    await s.beforeStep(agents.sb, signal, [{ source: { kind: 'user' } }])
    expect(h.threads.get('t').stopped).toBeUndefined()
    end({ kind: 'aborted', reason: {} }); await s.afterTurn(agents.sb)
    expect(h.threads.get('t').stopped).toBe('user')
    await again()
    end({ kind: 'error', error: { message: '余额不足' } }); await s.afterTurn(agents.sb)
    expect(h.threads.get('t')).toMatchObject({ status: 'failed', failure: '中途出错停下了：余额不足' })
    await h.threads.put('t', { ...h.threads.get('t'), status: 'working', failure: undefined, goal: '' })
    end({ kind: 'completed' }); await s.afterTurn(agents.sb)
    expect(h.threads.get('t').stopped).toBeUndefined() // 用户直接聊的，停下是正常的
  })
  it('上次退出时停在启动、出包的，重开后能接着用，不占名额', async () => {
    const { h, s } = await setup()
    await h.threads.put('a', { ...h.threads.get('t'), id: 'a', name: 'a', sessionId: 'gone', status: 'starting' })
    await h.threads.put('b', { ...h.threads.get('t'), id: 'b', name: 'b', sessionId: 'gone2', status: 'packaging' })
    await s.reconcile()
    expect(h.threads.get('a')).toMatchObject({ status: 'failed', failure: expect.stringMatching(/^启动失败/) })
    expect(h.threads.get('b')).toMatchObject({ status: 'working', stopped: 'early' })
  })
  it('提议开到一半抛错：没开的都还在，并说明原因', async () => {
    const { h, s, agents } = await setup()
    await s.suggest('p', [{ title: '甲', goal: 'g', done: ['x'], level: 'light' }, { title: '乙', goal: 'g', done: ['x'], level: 'light' }])
    s.createThread = (async () => { throw new Error('权限不够') }) as never
    const r = await s.startSuggestions(h.projects.get('p'), undefined, agents.coord, signal)
    expect(r.map(x => x.ok)).toEqual([false, false]); expect(r[0].message).toContain('权限不够')
    expect(h.projects.get('p').suggestions.map((x: any) => x.title)).toEqual(['甲', '乙'])
  })
  it('用户在输入框里换的模型，DSH 重建对话以后也认得', async () => {
    const { h, s, agents } = await setup()
    let now = { provider: 'p', model: 'm', reasoningEffort: 'high' }
    const fresh = () => { agents.sb = { ...agents.sb, model: { current: () => now, select: (x: any) => { now = x } } }; return agents.sb }
    await h.threads.put('t', { ...h.threads.get('t'), provider: 'p', model: 'm', reasoningEffort: 'high', modelChanged: true, worktreePath: root })
    await s.beforeStep(fresh(), signal)
    now = { provider: 'p', model: 'big', reasoningEffort: 'max' } // 空闲时换的，下一轮是新的 Agent
    await s.beforeStep(fresh(), signal)
    expect(now.model).toBe('big')
    expect(h.threads.get('t')).toMatchObject({ model: 'big', modelByUser: true })
  })
  it('有分支在等它的，不会自动收起；两个分支同名时要求说清是哪个', async () => {
    const { h, s, agents } = await setup()
    agents.sb.status = 'idle'
    const old = new Date(Date.now() - 9 * 86400_000).toISOString()
    await h.threads.put('t', { ...h.threads.get('t'), updatedAt: old })
    await h.threads.put('w', { ...h.threads.get('t'), id: 'w', name: 'branch-2', status: 'queued', after: ['t'] })
    expect(await s.resolveStale()).toBe(0)
    expect(() => s.threadByName('p', '导出')).toThrow('branch-1（干活中）、branch-2（排队中）')
  })
  it('只放开点名的那个不许动的文件；没点名的登记不了', async () => {
    const { h, s, agents } = await setup()
    await h.projects.update('p', (p: any) => ({ ...p, protectedPaths: ['docs'] }))
    agents.sb.session.snapshotEvents = () => [human('可以改 docs/a.md')]
    expect((await s.recordUserOverride(agents.sb, { quote: '可以改 docs/a.md', rule: '可以改 docs/b.md', path: 'docs/b.md' })).message).toContain('没有点名 b.md')
    expect((await s.recordUserOverride(agents.sb, { quote: '可以改 docs/a.md', rule: '可以改 docs/a.md', path: 'docs/a.md' }).then(r => nod(s, r.message)))).toContain('现在可以改 docs/a.md 了')
    const t = h.threads.get('t'), p = h.projects.get('p')
    expect(s.protectedBy(p, t, 'docs/a.md')).toBeUndefined()
    expect(s.protectedBy(p, t, 'docs/b.md')).toBe('docs')
  })
  it('传话：等用户回答的分支，没有用户原话不传；有原话才标成用户说的；排队的补进任务书', async () => {
    const { h, run, events, sent } = await setup()
    await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', pendingQuestion: { question: '要哪种颜色？', options: ['红', '蓝'] } })
    await expect(run('thread_message', { name: 'branch-1', message: '用蓝色' })).rejects.toThrow('quote')
    expect(await run('thread_message', { name: 'branch-1', message: '用蓝色', quote: '用蓝色' })).toContain('没做')
    events.push(human('蓝色吧'), human('让 branch-2 记得加测试'))
    expect(await run('thread_message', { name: 'branch-1', message: '用蓝色', quote: '蓝色吧' })).toContain('已传话')
    expect(sent.at(-1)!.text).toContain('“蓝色吧”')
    await h.threads.put('q', { ...h.threads.get('t'), id: 'q', name: 'branch-2', title: 'x', sessionId: undefined, status: 'queued', pendingQuestion: undefined })
    expect(await run('thread_message', { name: 'branch-2', message: '记得加测试', quote: '让 branch-2 记得加测试' })).toContain('补进它的任务书')
    expect(h.threads.get('q').brief.context).toContain('记得加测试')
    expect(await run('thread_read', { name: 'branch-1' })).toContain('要哪种颜色？')
  })
})

describe('复核指出的几处', () => {
  const words = (s: string) => ({ content: [{ type: 'text', text: s }], source: { kind: 'agent-message' } })
  it('DSH 已经收走分支的 Agent 时，停下、出错照样告诉中控；来源绝不写成用户；关掉就不说', async () => {
    const { h, s, agents, settle } = await setup()
    s.settleMs = 0
    const got: Array<[string, any]> = []
    agents.coord.followup = (m: any) => { got.push(['followup', m]) }; agents.coord.steer = (m: any) => { got.push(['steer', m]) }
    const gone = agents.sb; gone.status = 'idle'
    gone.session.snapshotEvents = () => [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }]
    delete agents.sb // DSH 0.3：一轮结束马上就收走
    await s.afterTurn(gone); await settle()
    expect(h.threads.get('t').stopped).toBe('early')
    expect(got).toHaveLength(1)
    expect(got[0][0]).toBe('followup')
    expect(got[0][1].content[0].text).toContain(REPORT_PREFIX)
    expect(got[0][1].source).toMatchObject({ kind: 'agent-message', senderSessionId: 'sb' })
    agents.coord.status = 'running'
    await s.updateThread('t', { status: 'failed', failure: 'x' }); await settle()
    expect(got[1][0]).toBe('steer')
    await h.projects.update('p', (p: any) => ({ ...p, quiet: true }))
    await s.updateThread('t', { status: 'waiting-user' }); await settle()
    expect(got).toHaveLength(2)
  })
  it('没有任务书、你直接在右栏派活的分支：动过手却没交成、计划没做完，才算停在半路；问一句答一句、计划都做完了的不算', async () => {
    const turn = (...events: unknown[]) => [{ type: 'turn/start', data: { turn: 1 } }, ...events, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
    const call = (name: string) => ({ type: 'tool/call', data: { name } }), plan = (...status: string[]) => ({ type: 'todo/write', data: { todos: status.map(x => ({ content: 'x', status: x })) } }), said = (text: string) => ({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text }] } })
    for (const [events, expected] of [[turn(call('todo_write'), call('pwsh'), call('thread_done')), 'early'], [turn(plan('completed', 'pending')), 'early'], [turn(call('edit')), 'early'], [turn(plan('completed', 'completed'), call('pwsh')), undefined], [turn(said('先停下')), 'user'], [turn(call('read')), undefined], [turn(), undefined], [[...turn(call('thread_done')), ...turn(call('read'))], undefined]] as const) {
      const { h, s, agents, settle } = await setup()
      s.settleMs = 0
      await h.threads.put('t', { ...h.threads.get('t'), goal: '' })
      agents.sb.status = 'idle'; agents.sb.session.snapshotEvents = () => events
      await s.afterTurn(agents.sb); await settle()
      expect(h.threads.get('t').stopped).toBe(expected)
    }
  })
  it('重开 DSH：上次没做完的说清楚、能接着做，但不为每个旧分支叫醒中控', async () => {
    const { h, s, agents, sent, settle } = await setup()
    delete agents.sb
    await h.threads.put('chat', { ...h.threads.get('t'), id: 'chat', name: 'c', goal: '' })
    await h.threads.put('done', { ...h.threads.get('t'), id: 'done', name: 'd', package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] } })
    await h.threads.put('redo', { ...h.threads.get('done'), id: 'redo', name: 'r', redo: true })
    await s.reconcile(); await settle()
    expect(['t', 'chat', 'done', 'redo'].map(id => h.threads.get(id).stopped)).toEqual(['early', undefined, undefined, 'early'])
    expect(sent).toEqual([])
  })
  it('出了包、写回、收起来以后，不再挂着“停下了”', async () => {
    const { h, s } = await setup()
    await s.updateThread('t', { stopped: 'early', lastWords: 'x' })
    await s.updateThread('t', { status: 'packaged' })
    expect(h.threads.get('t')).not.toHaveProperty('stopped')
  })
  it('“主线变了”不会把刚问用户的问题冲掉；带着用户原话的转述才算回答', async () => {
    const { h, s, agents } = await setup()
    await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', worktreePath: root, pendingQuestion: { question: '红还是蓝', options: [] } })
    await s.beforeStep(agents.sb, signal, [words('【中控转述】主线变了')])
    expect(h.threads.get('t')).toMatchObject({ status: 'waiting-user', pendingQuestion: { question: '红还是蓝' } })
    await s.beforeStep(agents.sb, signal, [words('【中控转述】用户原话：“蓝”')])
    expect(h.threads.get('t').status).toBe('working')
  })
  it('DSH 永久记着用过的名字：新分支、重新排队都避开', async () => {
    const { h, s, agents, events } = await setup()
    ;(s as any).branchExists = async () => false
    ;(s as any).pickModel = async () => ({ provider: 'p', model: 'm', reasoningEffort: '' })
    events.push({ type: 'subagent/catalog', data: { name: 'branch-2' } }, { type: 'subagent/catalog', data: { name: 'branch-3' } })
    expect(await s.nextBranchName(h.projects.get('p'), {} as never)).toBe('branch-4')
    await h.threads.put('f', { ...h.threads.get('t'), id: 'f', name: 'branch-3', status: 'failed', failure: '启动失败：x' })
    expect((await s.requeue(h.threads.get('f'))).name).toBe('branch-4')
    void agents
  })
  it('归档前自己就暂停了的，恢复后还是暂停；停在“确认删除”的重新启用后还能写回', async () => {
    const { h, s, agents } = await setup()
    await s.setPaused('p', true); await s.setArchived('p', true); await s.setArchived('p', true); await s.setArchived('p', false)
    expect(h.projects.get('p')).toMatchObject({ paused: true }); expect(h.projects.get('p').archived).toBeUndefined()
    await s.setPaused('p', false); await s.setArchived('p', true); await s.setArchived('p', false)
    expect(h.projects.get('p').paused).toBeUndefined()
    agents.sb.status = 'idle'
    await h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', directPaused: true, package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['g'] } })
    await s.completeThread(h.threads.get('t'), 'self'); await s.reopenThread(h.threads.get('t'))
    expect(h.threads.get('t').status).toBe('packaged'); expect(h.threads.get('t').directPaused).toBeUndefined()
  })
  it('排队时补进任务书的话，启动时带上最新的', async () => {
    const { h, s, agents } = await setup()
    await h.threads.put('q', { ...h.threads.get('t'), id: 'q', name: 'branch-2', sessionId: undefined, status: 'queued', brief: { done: ['x'] } })
    const old = h.threads.get('q'); let prompt = ''
    ;(s.ctx as any).subagents.startActivation = async (x: any) => { prompt = x.prompt[0].text; return { name: x.name } }
    await s.updateThread('q', { brief: { done: ['x'], context: '后来补的要求' } })
    await s.startThread(old, h.projects.get('p'), agents.coord, signal)
    expect(prompt).toContain('后来补的要求')
  })
  it('提议有先后：前面的先开，后面的等它；前面的还没开，后面的不会抢跑', async () => {
    const { h, s, agents } = await setup()
    const made: any[] = []
    s.createThread = (async (_p: unknown, _a: unknown, input: any) => { made.push(input); return { ok: true, message: 'ok', thread: { name: 'n-' + input.title } } }) as never
    await s.suggest('p', [{ title: '乙', goal: 'g', done: ['x'], level: 'light', after: ['甲'] }, { title: '甲', goal: 'g', done: ['x'], level: 'light' }] as never)
    const [b] = h.projects.get('p').suggestions
    const alone = await s.startSuggestions(h.projects.get('p'), [b.id], agents.coord, signal)
    expect(alone[0].message).toContain('先开「甲」'); expect(made).toEqual([])
    await s.startSuggestions(h.projects.get('p'), undefined, agents.coord, signal)
    expect(made.map(m => [m.title, m.after])).toEqual([['甲', undefined], ['乙', ['n-甲']]])
  })
  it('放开过的文件，守门和出包认的是同一份：真的能改，别的照样拦', async () => {
    const { h, s, agents } = await setup()
    await h.projects.update('p', (p: any) => ({ ...p, protectedPaths: ['docs', '.env'], workRepo: join(root, 'w') }))
    await h.threads.put('t', { ...h.threads.get('t'), worktreePath: root })
    agents.sb.session.snapshotEvents = () => [human('可以改 docs/a.md'), human('不要动 .env', 1)]
    expect((await s.recordUserOverride(agents.sb, { quote: '不要动 .env', rule: '.env', path: '.env' })).ok).toBe(false)
    expect((await s.recordUserOverride(agents.sb, { quote: '可以改 docs/a.md', rule: '用户说可以改', path: 'docs/a.md' }).then(r => nod(s, r.message)))).toContain('现在可以改 docs/a.md 了')
    const can = (f: string) => decideForThread(h.threads.get('t'), h.projects.get('p'), { toolName: 'edit', args: { file_path: join(root, f) }, cwd: root, win32: true }, true).kind
    expect([can('docs/a.md'), can('docs/b.md'), can('.env')]).toEqual(['allow', 'deny', 'deny'])
  })
})
describe('每一步之前的关口', () => {
  const notice = { source: { kind: 'subagent-settled', senderSessionId: 'sb' } }, clock = { source: { kind: 'runtime-context' } }, said = { source: { kind: 'user' } }
  const enter = (messages: unknown[]) => async () => ({ kind: 'enter', messages })
  it('DSH 的英文通知：叫醒时不说话；中控正说到一半时来的只去掉它，绝不掐断这一轮', async () => {
    const { s, agents } = await setup()
    const { preStep } = hooksFor(s.ctx, s)
    const go = (step: number, messages: any[], next = messages) => preStep({ agent: agents.coord, signal, step, messages } as never, enter(next))
    expect(await go(1, [notice])).toEqual({ kind: 'reject' })
    expect(await go(3, [notice], [notice, clock])).toEqual({ kind: 'enter', messages: [] })
    expect(await go(1, [notice, said], [notice, said, clock])).toEqual({ kind: 'enter', messages: [said, clock] })
  })
  it('拦下这条通知的那一眨眼里用户正好对中控说了话：过一会儿替他送进去，不会一直排着没人看', async () => {
    const { s, agents } = await setup(), woke = vi.spyOn(s, 'wakeIfStuck').mockImplementation(() => undefined), { preStep } = hooksFor(s.ctx, s)
    expect(await preStep({ agent: agents.coord, signal, step: 1, messages: [notice] } as never, enter([notice]))).toEqual({ kind: 'reject' }); expect(woke).toHaveBeenCalledWith(agents.coord)
  })
  it('只有 DSH 通知的那一轮记成空轮次，以前的也补上；夹着别的消息的不算；换了对话就作废', async () => {
    const { h, s, agents } = await setup()
    const { preStep } = hooksFor(s.ctx, s)
    const splice = (...kinds: string[]) => ({ type: 'agent/inbox/spliced', data: { inserted: kinds.map(kind => ({ source: { kind, ...kind === 'agent-message' ? { senderSessionId: 'sb' } : {} } })) } }), end = (turn: number, kind: string) => ({ type: 'turn/end', data: { turn, reason: { kind } } })
    const old = [splice('user'), end(1, 'completed'), splice('subagent-settled'), splice(), end(2, 'blocked'), splice('user'), end(3, 'blocked'), splice('subagent-settled', 'user'), end(4, 'blocked'), splice('subagent-settled'), end(5, 'completed'), splice('agent-message'), end(6, 'completed')]
    agents.coord.session.snapshotEvents = () => old
    const session = h.projects.get('p').coordinatorSessionId
    const report = { source: { kind: 'agent-message', senderSessionId: 'sb' } }, stranger = { source: { kind: 'agent-message', senderSessionId: '不认识' } }
    await preStep({ agent: agents.coord, signal, turn: 7, step: 1, messages: [said] } as never, enter([said]))
    expect(h.projects.get('p').turnNotes).toEqual({ session, silent: [2], from: { 6: ['t'] } }) // 用户说话那一轮也会把以前的补上
    expect(await preStep({ agent: agents.coord, signal, turn: 8, step: 1, messages: [notice] } as never, enter([notice]))).toEqual({ kind: 'reject' })
    await preStep({ agent: agents.coord, signal, turn: 9, step: 1, messages: [report, report] } as never, enter([report]))
    await preStep({ agent: agents.coord, signal, turn: 10, step: 1, messages: [stranger] } as never, enter([stranger]))
    expect(h.projects.get('p').turnNotes).toEqual({ session, silent: [2, 8], from: { 6: ['t'], 9: ['t'] } })
    await h.projects.update('p', (p: any) => ({ ...p, turnNotes: { session: '别的对话', silent: [1, 9], from: {} } }))
    await preStep({ agent: agents.coord, signal, turn: 11, step: 1, messages: [notice] } as never, enter([notice]))
    expect(h.projects.get('p').turnNotes).toEqual({ session, silent: [2, 11], from: { 6: ['t'] } })
    // 记不下来也不影响这一轮
    const update = h.projects.update; h.projects.update = async () => { throw new Error('存储坏了') }
    try { expect(await preStep({ agent: agents.coord, signal, turn: 12, step: 1, messages: [notice] } as never, enter([notice]))).toEqual({ kind: 'reject' }) } finally { h.projects.update = update }
  })
  it('副本刚建好时补发的“工作目录变了”不再让分支把话说两遍；去别的目录的通知、用户的话照常送到', async () => {
    const { h, s, agents } = await setup()
    const own = 'C:\\work\\副本\\branch-1'
    await h.threads.put('t', { ...h.threads.get('t'), worktreePath: own })
    s.beforeStep = (async () => 'enter') as never
    const { preStep } = hooksFor(s.ctx, s)
    const moved = (to: string) => ({ source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'The working directory changed from "C:\\\\work" to ' + JSON.stringify(to) + '.' }] })
    const go = (step: number, messages: any[]) => preStep({ agent: agents.sb, signal, turn: 1, step, messages } as never, enter([...messages, clock]))
    expect(await go(2, [moved(own)])).toEqual({ kind: 'enter', messages: [] })
    const other = moved('D:\\elsewhere')
    expect(await go(2, [other])).toEqual({ kind: 'enter', messages: [other, clock] })
    expect(await go(2, [moved(own), said])).toEqual({ kind: 'enter', messages: [said, clock] })
    const first = moved(own)
    expect(await go(1, [first])).toEqual({ kind: 'enter', messages: [first, clock] })
  })
  it('每一轮开工先核对最新基线，变了什么告诉分支；同一轮后面几步、中控、普通对话都不核对；正在同步时先回用户一句', async () => {
    const { s, agents } = await setup(), checked: string[] = [], quick: unknown[] = []
    s.beforeStep = (async () => 'enter') as never; s.quickReply = ((_a: unknown, m: unknown) => { quick.push(m) }) as never
    s.refreshBaseline = (async (t: any, _s: unknown, slow: () => void) => { checked.push(t.name); slow(); return checked.length === 1 ? '没有了：ABC.docx' : '' }) as never
    const { preStep } = hooksFor(s.ctx, s), mine = { ...said, source: { kind: 'user' } }
    const go = (agent: any, step: number) => preStep({ agent, signal, turn: 1, step, messages: [mine] } as never, enter([mine])) as Promise<any>
    const first = await go(agents.sb, 1)
    expect(first.messages).toHaveLength(2); expect(first.messages[1]).toMatchObject({ source: { form: 'notice' }, content: [{ text: '没有了：ABC.docx' }] }); expect(quick).toEqual([mine])
    expect((await go(agents.sb, 2)).messages).toEqual([mine]); await go(agents.coord, 1); await go({ id: 'x', session: {} }, 1)
    expect(checked).toEqual(['branch-1'])
    expect((await go(agents.sb, 1)).messages).toEqual([mine]) // 没有变化就不多说
  })
  it('刚问完问题就到的话：告诉分支用户多半还没看到问题；隔久了的才当成回答', async () => {
    const { h, s, agents } = await setup(), { preStep } = hooksFor(s.ctx, s), mine = { ...said, source: { kind: 'user' } }
    s.quickReply = (() => undefined) as never; s.cardAnswers.set('card', 1)
    const ask = async (ago: number, rpcId: string) => {
      const m = { ...mine, content: [{ type: 'text', text: '标题打错了' }], id: 'm' + ago + rpcId, source: { kind: 'user', rpcId } }
      const put = () => { const at = Date.now() - ago; return h.threads.put('t', { ...h.threads.get('t'), status: 'waiting-user', pendingQuestion: { question: 'TXT 叫什么？', options: [], at }, asked: [{ at, items: [] }] }) }
      // ago 是负的：先发了话，分支才提问
      if (ago < 0) { ago = 0; await h.threads.put('t', { ...h.threads.get('t'), status: 'working', pendingQuestion: undefined }); s.onInbox(agents.sb, m); await new Promise(r => setTimeout(r, 5)); await put() } else { await put(); s.onInbox(agents.sb, m) }
      return { m, got: (await preStep({ agent: agents.sb, signal, turn: 1, step: 2, messages: [m] } as never, enter([m])) as any).messages }
    }
    const soon = await ask(500, 'r'); expect(soon.got).toHaveLength(2); expect(soon.got[1].content[0].text).toContain('他还没看到问题')
    const before = await ask(-1, 'r'); expect(before.got).toHaveLength(2)
    for (const [ago, rpc] of [[60_000, 'r'], [500, 'card']] as const) { const later = await ask(ago, rpc); expect(later.got).toEqual([later.m]) } // 隔久了的、在卡片上答的，都是回答
  })
  it('插件的登记读不出来时，普通对话照常；项目里的停住', async () => {
    const { s } = await setup()
    const boom = () => { throw new Error('存储坏了') }
    ;(s as any).beforeStep = boom; (s as any).threadOfSession = boom; (s as any).projectOfCoordinator = boom
    const ctx = { ...s.ctx, get: (n: string) => n === 'agentPresets' ? { presetForSession: (x: any) => x.preset } : undefined }
    const { preStep } = hooksFor(ctx as never, s)
    const step = (preset: string) => preStep({ agent: { id: 'x', session: { preset } }, signal, messages: [said] } as never, enter([said]))
    expect(await step('standard')).toEqual({ kind: 'enter', messages: [said] })
    expect(await step('thread-worker')).toEqual({ kind: 'reject' })
  })
})
