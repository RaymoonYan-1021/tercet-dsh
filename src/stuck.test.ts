/** 分支卡住了：同一个做法同样地一再失败时，先提醒、再停下交给用户；预算用到八成提醒收尾。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hooksFor } from './hooks.js'
import { apply } from './index.js'
import { log } from './log.js'
import { BUDGET_EXHAUSTED, REPORT_PREFIX, ThreadsService } from './service.js'
import { BUDGET_NEAR, callKey, freshStuck, isStuck, observe, outcomeOf, REMIND_AFTER, REMIND_WITHIN, STOP_AFTER, STOP_WITHIN, STUCK_PREFIX, stuckFailure, tryingText, watched, type StuckState } from './stuck.js'
import { MemoryTable } from './testing/fake-host.js'
import type { HostAgent, HostContext, ThreadProject, ThreadRecord, ThreadsConfig } from './types.js'

/** DSH 的 pwsh / bash 跑完一条命令给出来的样子（退出码不是 0 也算“成功”的结果）。 */
const shell = (exitCode: number | null, stderr = '', extra: Record<string, unknown> = {}) => ({
  isError: false, content: [{ type: 'text', text: stderr }],
  value: { kind: 'foreground', cwd: 'W', exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: 120000, stdout: { text: '', truncated: false }, stderr: { text: stderr, truncated: false }, ...extra },
})
const toolError = (message: string, code = 'TOOL_ERROR') => ({ isError: true, error: { message, info: { name: 'Error', code } }, content: [{ type: 'text', text: 'Error: ' + message }] })

describe('这次调用是成是败', () => {
  it('工具报错、命令退出码不是 0、超时算失败；成功、转后台、被人停掉、被取消的不算；认不出来的说认不出', () => {
    expect(outcomeOf('edit', toolError('old_string not found'))).toMatchObject({ failed: true, error: 'old_string not found' })
    expect(outcomeOf('pwsh', shell(1, '找不到 npm\n'))).toMatchObject({ failed: true, error: '找不到 npm（退出码 1）' })
    expect(outcomeOf('bash', shell(null, '', { timedOut: true }))).toMatchObject({ failed: true, error: '没有输出（超时）' })
    expect(outcomeOf('pwsh', shell(0, '有警告'))?.failed).toBe(false)
    expect(outcomeOf('pwsh', shell(1, 'killed', { stopped: 'stopped by the user' }))?.failed).toBe(false)
    expect(outcomeOf('pwsh', { isError: false, value: { kind: 'promoted', cwd: 'W', jobId: 'bash-1', timeoutMs: 1, output: '' } })?.failed).toBe(false)
    expect(outcomeOf('pwsh', { isError: false, value: { kind: 'background', jobId: 'bash-1', cwd: 'W' } })?.failed).toBe(false)
    for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH']) expect(outcomeOf('pwsh', toolError('tool call aborted', code))?.failed).toBe(false)
    expect(outcomeOf('read', { isError: false, value: 'x' })?.failed).toBe(false)
    for (const odd of [undefined, null, {}, { isError: 'no' }, { isError: false, value: 'plain text' }, { isError: false, value: { kind: 'foreground' } }]) expect(outcomeOf('pwsh', odd)).toBeUndefined()
  })
  it('两次报的错只差几点几分、用了多久，算一样；行号、还剩几个错、退出码变了，就不一样', () => {
    const how = (stderr: string, exit = 1) => outcomeOf('pwsh', shell(exit, stderr))!.how
    const a = how('FAIL a.test.ts:12:5\n Start at 20:44:17\n Duration 2.31s (transform 526ms, setup 0ms)\n2026-12-24 Done in 640 ms')
    expect(how('FAIL a.test.ts:12:5\n Start at 21:09:41\n Duration 11.02s (transform 88ms, setup 1ms)\n2026-12-25 Done in 7 ms')).toBe(a)
    for (const other of ['FAIL a.test.ts:15:5', 'FAIL b.test.ts:12:5']) expect(how(other + '\n Start at 20:44:17\n Duration 2.31s (transform 526ms, setup 0ms)\n2026-12-24 Done in 640 ms')).not.toBe(a)
    expect(how('Found 5 errors.')).not.toBe(how('Found 4 errors.')); expect(how('boom', 2)).not.toBe(how('boom', 1))
  })
})

describe('是不是同一个做法', () => {
  it('参数先后、给人看的说明、命令里多的空白不算；命令、目录、超时不一样就不是同一个', () => {
    const base = callKey('pwsh', { description: '跑测试', command: 'npm  test', workdir: 'W' })
    expect(callKey('pwsh', { workdir: 'W', command: ' npm test\n', description: '再跑一次测试', justification: '要看结果' })).toBe(base)
    for (const other of [{ command: 'npm run build', workdir: 'W' }, { command: 'npm test', workdir: 'W/sub' }, { command: 'npm test', workdir: 'W', timeoutMs: 600000 }]) expect(callKey('pwsh', other)).not.toBe(base)
    expect(callKey('edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' })).toBe(callKey('edit', { new_string: 'y', old_string: 'x', file_path: 'a.ts' }))
    expect(callKey('edit', { file_path: 'a.ts', description: '甲' })).not.toBe(callKey('edit', { file_path: 'a.ts', description: '乙' })) // 别的工具里 description 可能就是正经参数
    expect(callKey('read', { file_path: 'a.ts' })).not.toBe(callKey('edit', { file_path: 'a.ts' }))
  })
  it('插件自己的工具和任务清单不看', () => {
    for (const name of ['thread_done', 'thread_ask_user', 'thread_report', 'project_remember', 'ask_user', 'todo_write']) expect(watched(name), name).toBe(false)
    for (const name of ['pwsh', 'bash', 'edit', 'write', 'read', 'web_fetch', 'job_output', 'mcp__x__thread_y']) expect(watched(name), name).toBe(true)
  })
})

describe('数失败', () => {
  const bad = { failed: true, how: 'boom' }, good = { failed: false, how: '' }
  const feed = (calls: Array<[string, { failed: boolean; how: string }]>, state: StuckState = freshStuck()) => { const actions: string[] = []; for (const [key, outcome] of calls) { const r = observe(state, key, outcome); state = r.state; actions.push(r.action) } return { state, actions } }
  it('门槛：最近 6 次里第 3 次失败提醒一次，最近 10 次里第 5 次失败停下', () => {
    expect([REMIND_AFTER, REMIND_WITHIN, STOP_AFTER, STOP_WITHIN]).toEqual([3, 6, 5, 10])
    expect(feed(Array.from({ length: 5 }, () => ['A', bad] as [string, typeof bad])).actions).toEqual(['', '', 'remind', '', 'stop'])
  })
  it('成功的重复不算，叫多少次都不提醒', () => {
    expect(feed(Array.from({ length: 30 }, () => ['A', good] as [string, typeof good])).actions.filter(Boolean)).toEqual([])
  })
  it('中间夹着别的调用也数得出来；隔得太开就不算', () => {
    expect(feed([['A', bad], ['x', good], ['A', bad], ['y', good], ['A', bad]]).actions.at(-1)).toBe('remind')
    expect(feed([['A', bad], ['x', good], ['A', bad], ['y', good], ['A', bad], ['z', good], ['A', bad], ['w', good], ['A', bad]]).actions.at(-1)).toBe('stop')
    const spaced: Array<[string, typeof bad]> = []
    for (let i = 0; i < 8; i++) spaced.push(['A', bad], ['r1', good], ['r2', good], ['r3', good])
    expect(feed(spaced).actions.filter(Boolean)).toEqual([]) // 每试一次中间都看了三处：最近 6 次里只有 2 次
    // 两个做法轮着失败：各数各的
    expect(feed([['A', bad], ['B', bad], ['A', bad], ['B', bad], ['A', bad], ['B', bad]]).actions).toEqual(['', '', '', '', 'remind', 'remind'])
  })
  it('这个做法终于成了，以前的失败一笔勾销', () => {
    expect(feed([['A', bad], ['A', bad], ['A', good], ['A', bad], ['A', bad]]).actions.filter(Boolean)).toEqual([])
    const again = feed([['A', bad], ['A', bad], ['A', bad], ['A', good], ['A', bad], ['A', bad], ['A', bad]])
    expect(again.actions).toEqual(['', '', 'remind', '', '', '', 'remind']) // 成了以后又卡住，是新的一回
  })
  it('报的错不一样不算同样地失败（改一处、再跑、换了个错：是在往前走）', () => {
    const moving = Array.from({ length: 12 }, (_, i) => ['A', { failed: true, how: '还剩 ' + 'x'.repeat(i) }] as [string, typeof bad])
    expect(feed(moving).actions.filter(Boolean)).toEqual([])
  })
  it('一回卡住只升一次档；成了以后再卡住才算新的一回', () => {
    let state = freshStuck()
    const raises: boolean[] = []
    for (const [key, outcome] of [['A', bad], ['B', bad], ['A', bad], ['B', bad], ['A', bad], ['B', bad], ['A', good], ['B', good], ['C', bad], ['C', bad], ['C', bad]] as Array<[string, typeof bad]>) { const r = observe(state, key, outcome); state = r.state; if (r.action === 'remind') raises.push(r.raise) }
    expect(raises).toEqual([true, false, true])
  })
  it('写进登记的原因：以“卡住了：”开头，两百字以内，说清一直在试什么、最后报的什么', () => {
    const text = stuckFailure(tryingText('pwsh', { command: 'npm run test -- ' + 'x'.repeat(300) }), 'E'.repeat(500))
    expect(text.startsWith(STUCK_PREFIX)).toBe(true); expect(isStuck(text)).toBe(true); expect(text.length).toBeLessThanOrEqual(200)
    expect(stuckFailure(tryingText('edit', { file_path: 'src/a.ts', old_string: 'x' }), 'old_string not found')).toBe('卡住了：一直在试「edit src/a.ts」，每次都是同样的失败。最后的报错：old_string not found')
    expect(tryingText('pwsh', { command: 'npm   test\n' })).toBe('命令 npm test'); expect(tryingText('job_output', {})).toBe('job_output')
    for (const no of [undefined, '', '预算用完', '启动失败：x']) expect(isStuck(no)).toBe(false)
  })
})

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
const settle = () => new Promise(r => setTimeout(r, 5))
const said = (kind: string, text = '换个办法') => ({ id: 'm-' + kind + text, source: { kind }, content: [{ type: 'text', text }] })

function setup() {
  const sent: Array<{ from: string; to: string; text: string }> = [], events: Array<{ type: string; data?: unknown }> = [], selected: unknown[] = []
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } },
    sb: { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => events }, model: { select: (x: unknown) => { selected.push(x) } } },
    chat: { id: 'chat', ctx: {}, status: 'running', session: { id: 'chat', header: {}, snapshotEvents: () => [] } },
  }
  const ctx = {
    get: () => undefined, agents: { get: (id: string) => agents[id] }, sessions: { get: () => undefined },
    subagents: { sendMessage: async (from: HostAgent, to: string, c: Array<{ text: string }>) => { sent.push({ from: from.id, to, text: c[0].text }); return 'm' } },
  } as unknown as HostContext
  const projects = new MemoryTable<ThreadProject>(), threads = new MemoryTable<ThreadRecord>()
  const s = new ThreadsService(ctx, config, projects, threads), now = new Date().toISOString()
  void projects.put('p', { id: 'p', name: 'demo', coordinatorSessionId: 'coord', workRepo: 'W', liveFolder: 'L', maxRunning: 3 } as ThreadProject)
  void threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', budgetTokens: 1000, usedTokens: 0, createdAt: now, updatedAt: now } as ThreadRecord)
  const fail = (agent = 'sb', command = 'npm test', error = 'npm ERR! boom') => s.afterTool({ name: 'pwsh', arguments: { command, description: '跑测试' }, agent: agents[agent] }, shell(1, error)) as { content: Array<{ text: string }>; source: { kind: string } } | undefined
  const t = () => threads.get('t')!
  return { s, sent, events, selected, agents, threads, projects, fail, t }
}

afterEach(() => { vi.restoreAllMocks() })

describe('分支卡住了', () => {
  it('第 3 次提醒它换办法，第 5 次以后在下一步开始前停下：在等你、原因写清楚、不算“停在半路”；只告诉中控一次；用户开口就接着干', async () => {
    const { s, sent, agents, fail, t } = setup()
    expect([fail(), fail()]).toEqual([undefined, undefined])
    const note = fail()!
    expect(note.source.kind).toMatch(/^plugin/); expect(note.content[0].text).toContain('已经失败 3 次'); expect(note.content[0].text).toContain('thread_ask_user'); expect(note.content[0].text).toContain('npm test')
    expect(fail()).toBeUndefined()
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(t().status).toBe('working') // 还没到第 5 次
    expect(fail()).toBeUndefined()
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('reject')
    expect(t()).toMatchObject({ status: 'waiting-user', failure: '卡住了：一直在试「命令 npm test」，每次都是同样的失败。最后的报错：npm ERR! boom（退出码 1）' })
    expect(t().stopped).toBeUndefined()
    await settle()
    expect(sent).toHaveLength(1); expect(sent[0]).toMatchObject({ from: 'sb', to: 'coord' })
    for (const w of [REPORT_PREFIX, '「导出」（branch-1） 卡住了：', 'npm test', '已经让它停下', '不要自己让它再试']) expect(sent[0].text).toContain(w)
    // 用户没在看这个分支：记成“还没看”，是“卡住了”这一种
    expect(t().unread).toMatchObject({ kind: 'stuck' })
    await s.updateThread('t', { usedTokens: 5 }); await settle(); expect(sent).toHaveLength(1) // 还卡着，不说第二遍
    // 用户在分支里开口：回到干活中，原因清掉，账从头数
    expect(await s.beforeStep(agents.sb, signal, [said('user')])).toBe('enter')
    expect(t().status).toBe('working'); expect(t().failure).toBeUndefined()
    expect([fail(), fail()]).toEqual([undefined, undefined]); expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter')
    await settle(); expect(sent).toHaveLength(1)
  })
  it('手上有一版的分支卡住：用户开口以后回到“包已出”，写回的按钮还在', async () => {
    const { s, agents, fail, t } = setup(), pkg = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'A' }] } as never
    await s.updateThread('t', { status: 'packaged', package: pkg })
    for (let i = 0; i < STOP_AFTER; i++) fail()
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('reject')
    expect(t()).toMatchObject({ status: 'waiting-user', askedFrom: 'packaged' }); expect(isStuck(t().failure)).toBe(true)
    expect(await s.beforeStep(agents.sb, signal, [said('user')])).toBe('enter')
    expect(t().status).toBe('packaged'); expect(t().package).toBeTruthy(); expect(t().failure).toBeUndefined()
  })
  it('用户或中控说了新的话，账从头数，正要停的也不停了；做法终于成了也从头数', async () => {
    const { s, agents, fail, t } = setup()
    for (let i = 0; i < 4; i++) fail()
    expect(await s.beforeStep(agents.sb, signal, [said('user')])).toBe('enter')
    for (let i = 0; i < 4; i++) fail()
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter') // 前后一共 8 次，但中间用户说过话
    fail() // 第 5 次：记下要停
    expect(await s.beforeStep(agents.sb, signal, [said('agent-message', '【中控转述】换 pnpm 试试')])).toBe('enter'); expect(t().status).toBe('working')
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter')
    for (let i = 0; i < 4; i++) fail()
    s.afterTool({ name: 'pwsh', arguments: { command: 'npm test' }, agent: agents.sb }, shell(0))
    for (let i = 0; i < 4; i++) fail()
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(t().status).toBe('working')
  })
  it('只看分支：中控、普通对话不管；插件自己的工具、成功的重复、程序里套着叫的、被取消的都不算', async () => {
    const { s, agents, fail, t, sent } = setup()
    for (let i = 0; i < 8; i++) { expect(fail('coord')).toBeUndefined(); expect(fail('chat')).toBeUndefined() }
    for (let i = 0; i < 8; i++) {
      expect(s.afterTool({ name: 'thread_done', arguments: { summary: 'x' }, agent: agents.sb }, toolError('检查命令没通过'))).toBeUndefined()
      expect(s.afterTool({ name: 'todo_write', arguments: { todos: [] }, agent: agents.sb }, toolError('bad'))).toBeUndefined()
      expect(s.afterTool({ name: 'read', arguments: { file_path: 'a.ts' }, agent: agents.sb }, { isError: false, value: 'x', content: [] })).toBeUndefined()
      expect(s.afterTool({ name: 'pwsh', arguments: { command: 'npm test' }, agent: agents.sb, parent: { token: Symbol('outer') } }, shell(1, 'boom'))).toBeUndefined()
      expect(s.afterTool({ name: 'pwsh', arguments: { command: 'npm test' }, agent: agents.sb, signal: AbortSignal.abort() }, shell(1, 'boom'))).toBeUndefined()
    }
    for (const id of ['sb', 'coord', 'chat']) expect(await s.beforeStep(agents[id], signal, [])).toBe('enter')
    await settle(); expect(t().status).toBe('working'); expect(sent).toEqual([])
    // 守门拦下的写入也是失败：老撞同一堵墙一样提醒
    const denied = () => s.afterTool({ name: 'write', arguments: { file_path: 'L/a.txt', content: 'x' }, agent: agents.sb }, toolError('只能写自己的副本'))
    expect([denied(), denied(), Boolean(denied())]).toEqual([undefined, undefined, true])
  })
  it('提醒的时候顺手升一档，一回只升一次；模型是用户亲自选的不升', async () => {
    const { s, agents, fail, t, selected, threads } = setup()
    ;(s as any).pickModel = async (level: string) => ({ provider: 'p', model: 'strong-' + level, reasoningEffort: 'max' })
    await s.updateThread('t', { level: 'light' })
    for (let i = 0; i < 3; i++) fail()
    await settle()
    expect(t()).toMatchObject({ level: 'standard', model: 'strong-standard', modelChanged: true }); expect(selected).toHaveLength(1)
    for (let i = 0; i < 3; i++) fail('sb', 'npm run build') // 同一回里换了个做法又卡住：提醒，但不再升
    await settle(); expect(t().level).toBe('standard'); expect(selected).toHaveLength(1)
    await threads.put('t', { ...t(), level: 'light', model: 'm', modelByUser: true, modelChanged: true })
    await s.beforeStep(agents.sb, signal, [said('user')]); selected.length = 0
    for (let i = 0; i < 3; i++) fail()
    await settle(); expect(t()).toMatchObject({ level: 'light', model: 'm' }); expect(selected).toEqual([])
  })
  it('一步里连着叫了好几次同一个失败的命令：也只停一次，原因是头一回记下的', async () => {
    const { s, agents, fail, t, sent } = setup()
    for (let i = 0; i < 12; i++) fail('sb', 'npm test', i < 5 ? '第一种错' : '第二种错')
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('reject'); expect(t().failure).toContain('第一种错')
    await settle(); expect(sent).toHaveLength(1)
  })
})

describe('预算快用完', () => {
  it('用到八成提醒它收尾，一份预算只说一次，不告诉用户也不叫中控；追加以后到了新的八成再说；用完照旧停下', async () => {
    const { s, agents, events, t, sent } = setup(), use = (n: number) => { events.length = 0; events.push({ type: 'assistant/message', data: { usage: { totalTokens: n } } }) }
    use(1000 * BUDGET_NEAR - 1)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(s.takeNotes('sb')).toEqual([])
    use(800)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter')
    const notes = s.takeNotes('sb') as Array<{ content: Array<{ text: string }>; source: { kind: string } }>
    expect(notes).toHaveLength(1); expect(notes[0].source.kind).toMatch(/^plugin/); for (const w of ['不是用户说的', '八成', '交付', 'thread_ask_user']) expect(notes[0].content[0].text).toContain(w)
    use(900)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(s.takeNotes('sb')).toEqual([])
    await settle(); expect(sent).toEqual([]); expect(t().unread).toBeUndefined(); expect(t().status).toBe('working')
    await s.setBudgetOwn('t', 2000)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(s.takeNotes('sb')).toEqual([]) // 900 / 2000
    use(1700)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('enter'); expect(s.takeNotes('sb')).toHaveLength(1)
    use(2000)
    expect(await s.beforeStep(agents.sb, signal, [])).toBe('reject'); expect(t()).toMatchObject({ status: 'waiting-user', failure: BUDGET_EXHAUSTED })
  })
})

describe('每一步开始前', () => {
  const reminder = { id: 'dsh', role: 'user', content: [{ type: 'text', text: 'You are repeating the exact same tool call' }], source: { kind: 'repeat-tool-reminder', form: 'notice' } }
  const enter = (messages: unknown[]) => async () => ({ kind: 'enter', messages: [...messages] })
  it('插件提醒过了，DSH 自己那条重复调用的提醒就不再说一遍；插件没提醒时原样留着', async () => {
    const { s, agents, fail } = setup(), { preStep } = hooksFor(s.ctx, s)
    fail(); fail()
    const ours = fail()!, both = [ours, reminder]
    const got = await preStep({ agent: agents.sb, signal, turn: 1, step: 2, messages: both } as never, enter(both)) as { messages: unknown[] }
    expect(got.messages).toEqual([ours])
    const alone = await preStep({ agent: agents.sb, signal, turn: 1, step: 3, messages: [reminder] } as never, enter([reminder])) as { messages: unknown[] }
    expect(alone.messages).toEqual([reminder]) // 成功的重复只有 DSH 在提醒：不动它
  })
  it('该停的在这里停；预算的提醒在这里交给它', async () => {
    const { s, agents, fail, events, t } = setup(), { preStep } = hooksFor(s.ctx, s)
    events.push({ type: 'assistant/message', data: { usage: { totalTokens: 850 } } })
    const first = await preStep({ agent: agents.sb, signal, turn: 1, step: 2, messages: [] } as never, enter([])) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(first.messages.map(m => m.content[0].text).join('')).toContain('预算已经用掉八成')
    for (let i = 0; i < STOP_AFTER; i++) fail()
    expect(await preStep({ agent: agents.sb, signal, turn: 1, step: 3, messages: [] } as never, enter([]))).toEqual({ kind: 'reject' })
    expect(isStuck(t().failure)).toBe(true)
  })
})

describe('DSH 变了的时候', () => {
  it('结果的样子认不出：不算失败，只记一次日志', () => {
    const { s, agents } = setup(), warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    for (let i = 0; i < 8; i++) expect(s.afterTool({ name: 'pwsh', arguments: { command: 'npm test' }, agent: agents.sb }, { ok: false, exit: 1 })).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1); expect(String(warn.mock.calls[0][1])).toContain('认不出')
  })
  it('这个版本不报工具调用的结果：分支用过工具以后记一次日志，功能不开；报过就不记', () => {
    const { s, agents, events, fail } = setup(), warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    events.push({ type: 'turn/start' }, { type: 'tool/call' })
    s.toolsUnheard(agents.sb); s.toolsUnheard(agents.coord); expect(warn).not.toHaveBeenCalled() // 还没有结果
    events.push({ type: 'tool/result' })
    s.toolsUnheard(agents.chat); expect(warn).not.toHaveBeenCalled() // 普通对话不管
    s.toolsUnheard(agents.sb); s.toolsUnheard(agents.sb)
    expect(warn).toHaveBeenCalledTimes(1); expect(String(warn.mock.calls[0][1])).toContain('tools/post-execute')
    const other = setup(); other.events.push({ type: 'turn/start' }, { type: 'tool/result' })
    other.fail(); other.s.toolsUnheard(other.agents.sb); expect(warn).toHaveBeenCalledTimes(1)
    expect(fail()).toBeUndefined()
  })
  it('接在 DSH 的 tools/post-execute 上：只在结果后面加提醒，别人加的留着；自己出错不连累工具', async () => {
    const listeners: Record<string, (...args: any[]) => any> = {}, disposers: Array<() => unknown> = [], tables: Record<string, MemoryTable<any>> = {}
    let service: ThreadsService | undefined
    const sb = { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => [] } }
    const ctx: any = {
      provide: (name: string, value: ThreadsService) => { if (name === 'tercet') service = value; return () => undefined },
      // 同一个事件有几个监听时照 DSH 的样子一个套一个：先登记的在外面，next 是下一个
      on: (event: string, fn: (...args: any[]) => any) => { const outer = listeners[event]; listeners[event] = outer ? (...args) => outer(...args.slice(0, -1), () => fn(...args)) : fn; return () => undefined },
      effect: (fn: () => () => unknown) => { disposers.push(fn()) }, get: () => undefined,
      inject: () => undefined, agents: { get: (id: string) => id === 'sb' ? sb : undefined }, sessions: { get: () => undefined },
      storageDomain: { open: async (spec: { name: string }) => ({ table: (n: string) => tables[spec.name + '/' + n] ??= new MemoryTable(), close: async () => undefined }) },
      subagents: { sendMessage: async () => 'm' },
    }
    await apply(ctx, {})
    try {
      const post = listeners['tools/post-execute'], now = new Date().toISOString()
      expect(post).toBeTypeOf('function')
      await service!.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', budgetTokens: 1000, usedTokens: 0, modelByUser: true, createdAt: now, updatedAt: now })
      const exec = { name: 'pwsh', arguments: { command: 'npm test' }, agent: sb }, theirs = { id: 'x', role: 'user', content: [], source: { kind: 'someone-else' } }
      const accept = { kind: 'accept', additionalContexts: [theirs] }
      expect(await post(exec, shell(1, 'boom'), async () => accept)).toBe(accept)
      expect(await post(exec, shell(1, 'boom'), async () => accept)).toBe(accept)
      const third = await post(exec, shell(1, 'boom'), async () => accept)
      expect(third.kind).toBe('accept'); expect(third.additionalContexts).toHaveLength(2); expect(third.additionalContexts[0]).toBe(theirs); expect(third.additionalContexts[1].content[0].text).toContain('已经失败 3 次')
      // 命令本身成了，却被排在后面的拦下：照失败算，拦下的决定原样留着
      const build = { ...exec, arguments: { command: 'npm run build' } }, block = { kind: 'block', feedback: [{ type: 'text', text: '不许这样做' }] }
      expect(await post(build, shell(0), async () => block)).toBe(block); expect(await post(build, shell(0), async () => block)).toBe(block)
      expect(await post(build, shell(0), async () => block)).toMatchObject({ kind: 'block', feedback: block.feedback, additionalContexts: [{ content: [{ text: expect.stringContaining('npm run build') }] }] })
      vi.spyOn(log, 'warn').mockImplementation(() => undefined)
      service!.afterTool = () => { throw new Error('插件自己坏了') }
      expect(await post(exec, shell(1, 'boom'), async () => accept)).toBe(accept)
      await expect(post(exec, shell(1, 'boom'), async () => { throw new Error('后面的坏了') })).rejects.toThrow('后面的坏了') // 别人的错照原样往外走
    } finally { for (const d of disposers) await d() }
  })
})
