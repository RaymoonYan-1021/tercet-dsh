/**
 * 阶段 3 / 6 的服务端逻辑：排队与自动启动、第一步前建副本（成功 / 失败）、预算用完不放行与追加后继续。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { deletedSessionIds, deleteSession, registerRoutes, viewOf } from './routes.js'
import { BUDGET_EXHAUSTED, ThreadsService } from './service.js'
import { MemoryTable } from './testing/fake-host.js'
import type { HostAgent, HostContext, ThreadProject, ThreadRecord, ThreadsConfig } from './types.js'
import { nod } from './testing/nod.js'

const config: ThreadsConfig = {
  defaultProvider: 'deepseek-account', defaultModel: 'deepseek-flash', defaultReasoningEffort: 'high',
  budgetTokens: 1000, maxRunning: 1, downloadsDir: '', isolation: true,
}

function setup(options: { worktreeFails?: boolean } = {}) {
  const agents = new Map<string, HostAgent & { status?: string; session: any }>()
  const activations: any[] = []
  const worktreeCalls: any[] = []
  const coordinator: HostAgent = { id: 'coord', session: { id: 'coord', header: { cwd: 'W' } }, ctx: {} }
  agents.set('coord', coordinator as any)
  const ctx = {
    get: (name: string) => name === 'worktrees' ? {
      create: async (agent: HostAgent, req: { name: string; from: string }) => {
        worktreeCalls.push({ agent: agent.id, ...req })
        if (options.worktreeFails) throw new Error('branch exists')
        return { path: `W/.agents/worktrees/${req.name}`, branch: req.name, baseCommit: 'abc', repositoryRoot: 'W' }
      },
    } : undefined,
    agents: { get: (id: string) => agents.get(id) },
    sessions: { get: () => undefined },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'W' }) },
    subagents: {
      startActivation: async (spec: any) => { activations.push(spec); return { childId: spec.childId, name: spec.name, result: new Promise(() => undefined), dispose: async () => undefined } },
    },
  } as unknown as HostContext
  const projects = new MemoryTable<ThreadProject>()
  const threads = new MemoryTable<ThreadRecord>()
  const service = new ThreadsService(ctx, config, projects, threads)
  const project = { id: 'p', name: 'demo', coordinatorSessionId: 'coord', workRepo: 'W', liveFolder: 'L', maxRunning: 1 } as ThreadProject
  void projects.put('p', project)
  const now = new Date().toISOString()
  const mk = (name: string, status: ThreadRecord['status'], extra: Partial<ThreadRecord> = {}): ThreadRecord => {
    const t = {
      id: name, projectId: 'p', name, title: name, goal: 'g', writeScopes: [], provider: 'deepseek-account', model: 'deepseek-flash',
      reasoningEffort: 'high', status, budgetTokens: 1000, usedTokens: 0, createdAt: now, updatedAt: now, ...extra,
    } as ThreadRecord
    void threads.put(name, t)
    return t
  }
  const childAgent = (id: string, events: any[] = [], status = 'running') => {
    const a = { id, status, ctx: {}, session: { id, header: { cwd: 'W' }, snapshotEvents: () => events } }
    agents.set(id, a as any)
    return a as any as HostAgent
  }
  return { service, threads, agents, activations, worktreeCalls, project, coordinator, mk, childAgent }
}

const signal = new AbortController().signal

describe('排队', () => {
  it('上限满时不启动，名额空出后协调者醒来就按登记先后启动', async () => {
    const s = setup()
    s.mk('a', 'working', { sessionId: 'sa' })
    s.childAgent('sa')
    s.mk('b', 'queued')
    s.mk('c', 'queued')
    expect(await s.service.beforeStep(s.coordinator, signal)).toBe('enter')
    expect(s.activations).toHaveLength(0)
    s.agents.delete('sa') // a 这一轮结束，子助手被释放
    await s.service.beforeStep(s.coordinator, signal)
    expect(s.activations.map(a => a.name)).toEqual(['b'])
    const spec = s.activations[0]
    expect(spec).toMatchObject({ provider: 'spawn', agentPreset: 'thread-worker', delivery: 'caller', cwd: 'W', parent: s.coordinator })
    expect(spec.agentOptions).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
    expect(s.threads.get('b')!.status).toBe('starting')
    expect(s.threads.get('b')!.sessionId).toBe(spec.childId)
    expect(s.threads.get('c')!.status).toBe('queued')
  })
})

describe('第一步前建副本', () => {
  it('以分支自己的身份建 thread/<名字>，登记路径并改为干活中', async () => {
    const s = setup()
    s.mk('x', 'starting', { sessionId: 'sx' })
    const agent = s.childAgent('sx')
    expect(await s.service.beforeStep(agent, signal)).toBe('enter')
    expect(s.worktreeCalls).toEqual([{ agent: 'sx', name: 'thread/x', from: 'main' }])
    expect(s.threads.get('x')).toMatchObject({ status: 'working', worktreePath: 'W/.agents/worktrees/thread/x', branch: 'thread/x', baseCommit: 'abc' })
    await s.service.beforeStep(agent, signal)
    expect(s.worktreeCalls).toHaveLength(1)
  })
  it('建副本失败就不放行，登记失败并写明留下了什么', async () => {
    const s = setup({ worktreeFails: true })
    s.mk('y', 'starting', { sessionId: 'sy' })
    const agent = s.childAgent('sy')
    expect(await s.service.beforeStep(agent, signal)).toBe('reject')
    expect(s.threads.get('y')!.status).toBe('failed')
    expect(s.threads.get('y')!.failure).toMatch(/建副本失败.*branch exists.*thread\/y/s)
    expect(await s.service.beforeStep(agent, signal)).toBe('reject')
  })
})

describe('需要你的时候提醒你', () => {
  /** 界面来取一次提醒；looking 是它说的“用户正看着的分支” */
  const take = async (s: ReturnType<typeof setup>, looking = '', page = '页面') => (await s.service.takeNotices(page, looking)).map(n => n.kind + ':' + n.threadId)
  const fresh = () => { const s = setup(); s.service.noticeDelay = 0; return s }

  it('分支在等你 / 出包 / 撞车 / 预算用完时各提醒一次，其他变化不提醒；同一件事不提醒第二遍', async () => {
    const s = fresh()
    s.mk('n', 'working', { sessionId: 'sn' })
    await s.service.updateThread('n', { status: 'working', usedTokens: 5 })
    expect(await take(s)).toEqual([])
    await s.service.updateThread('n', { status: 'waiting-user', pendingQuestion: { question: '用红色还是蓝色？', options: [] } })
    const [asked] = await s.service.takeNotices('页面')
    expect(asked).toMatchObject({ kind: 'question', threadId: 'n', sessionId: 'sn', projectId: 'p', projectName: 'demo', title: 'n' })
    expect(asked.body).toContain('用红色还是蓝色')
    expect(await take(s)).toEqual([])
    await s.service.updateThread('n', { usedTokens: 9 })
    expect(await take(s)).toEqual([])
    await s.service.updateThread('n', { status: 'working' })
    await s.service.updateThread('n', { status: 'packaged' })
    expect(await take(s)).toEqual(['packaged:n'])
    await s.service.updateThread('n', { status: 'conflict' })
    expect(await take(s)).toEqual(['conflict:n'])
    await s.service.updateThread('n', { status: 'waiting-user', failure: BUDGET_EXHAUSTED })
    expect(await take(s)).toEqual(['budget:n'])
    expect(await take(s)).toEqual([])
  })

  it('用户没在看这个分支才记“还没看”；正看着的不记、不提醒', async () => {
    const s = fresh()
    s.mk('a', 'working', { sessionId: 'sa' }); s.mk('b', 'working', { sessionId: 'sb' })
    expect(await take(s, 'a')).toEqual([])
    await s.service.updateThread('a', { status: 'packaged' })
    await s.service.updateThread('b', { status: 'packaged' })
    expect(s.threads.get('a')!.unread).toBeUndefined()
    expect(s.threads.get('b')!.unread).toMatchObject({ kind: 'packaged' })
    expect(viewOf(s.threads.get('a')!).unread).toBeUndefined()
    expect(viewOf(s.threads.get('b')!).unread).toBe(true)
    expect(await take(s, 'a')).toEqual(['packaged:b'])
    // 看着别的分支去了：a 再有事就要记
    expect(await take(s, 'b')).toEqual([])
    await s.service.updateThread('a', { status: 'conflict' })
    expect(s.threads.get('a')!.unread).toMatchObject({ kind: 'conflict' })
    // 另一个页面里的人没在看任何分支，不影响这个页面正看着的 b
    expect(await take(s, '', '另一个页面')).toEqual(['conflict:a'])
    await s.service.updateThread('b', { status: 'waiting-user', pendingQuestion: { question: '?', options: [] } })
    expect(s.threads.get('b')!.unread).toBeUndefined()
  })

  it('打开那个分支就清掉“还没看”：按分支编号、按它那个对话的编号都认；更新时间不动', async () => {
    const s = fresh()
    s.mk('c', 'working', { sessionId: 'sc' }); s.mk('d', 'working', { sessionId: 'session-sd' })
    await s.service.updateThread('c', { status: 'failed', failure: '中途出错停下了：网络断了' })
    await s.service.updateThread('d', { status: 'packaged' })
    const before = s.threads.get('c')!
    expect(before.unread).toMatchObject({ kind: 'failed' })
    expect(await take(s, 'c')).toEqual(['packaged:d'])
    expect(s.threads.get('c')!.unread).toBeUndefined()
    expect(s.threads.get('c')!.updatedAt).toBe(before.updatedAt)
    expect(await take(s, 'sd')).toEqual([])
    expect(s.threads.get('d')!.unread).toBeUndefined()
    expect(await take(s)).toEqual([])
  })

  it('这件事过去了就不算“还没看”：接着干了、写回了、答完问题放回原样', async () => {
    const s = fresh()
    s.mk('e', 'working'); s.mk('f', 'working', { goal: '' }); s.mk('g', 'packaged', { package: { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: [] } })
    await s.service.updateThread('e', { status: 'packaged' })
    await s.service.updateThread('e', { status: 'written-back' })
    await s.service.updateThread('f', { stopped: 'early' })
    expect(s.threads.get('f')!.unread).toMatchObject({ kind: 'stopped' })
    await s.service.updateThread('f', { stopped: undefined })
    await s.service.updateThread('g', { status: 'waiting-user', askedFrom: 'packaged', pendingQuestion: { question: '?', options: [] } })
    expect(s.threads.get('g')!.unread).toMatchObject({ kind: 'question' })
    await s.service.updateThread('g', { status: 'packaged' })
    expect(['e', 'f', 'g'].map(id => s.threads.get(id)!.unread)).toEqual([undefined, undefined, undefined])
    // 已写回不等用户：照旧提醒一次，但不记“还没看”
    expect(await take(s)).toEqual(['written-back:e'])
  })

  it('刚出的事先等一会儿再弹：马上自己接着干了的不打扰；还等着的到时候弹', async () => {
    const s = setup()
    s.mk('h', 'working'); s.mk('i', 'working')
    await s.service.updateThread('h', { stopped: 'early' })
    await s.service.updateThread('i', { stopped: 'early' })
    expect(await take(s)).toEqual([])
    await s.service.updateThread('h', { stopped: undefined })
    s.service.noticeDelay = 0
    expect(await take(s)).toEqual(['stopped:i'])
  })

  it('记在分支登记里：DSH 重启后还在，没弹过的补上，弹过的不弹第二遍；等用户的原因原样说出来', async () => {
    const s = fresh()
    s.mk('j', 'working'); s.mk('k', 'working')
    await s.service.updateThread('j', { status: 'packaged' })
    expect(await take(s)).toEqual(['packaged:j'])
    // 页面还没来得及取，DSH 就退出了
    await s.service.updateThread('k', { status: 'waiting-user', failure: '卡住了：同一条命令连着失败了 5 次' })
    const again = new ThreadsService(s.service.ctx, config, s.service.projects, s.service.threads)
    again.noticeDelay = 0
    expect(s.threads.get('j')!.unread).toMatchObject({ kind: 'packaged', told: true })
    const got = await again.takeNotices('重启后的页面')
    expect(got.map(n => [n.threadId, n.kind, n.body])).toEqual([['k', 'stuck', '卡住了：同一条命令连着失败了 5 次']])
    expect(await again.takeNotices('重启后的页面')).toEqual([])
    expect(['j', 'k'].map(id => viewOf(s.threads.get(id)!).unread)).toEqual([true, true])
  })

  it('两个页面同时来取，同一件事也只弹一次', async () => {
    const s = fresh()
    s.mk('l', 'working')
    await s.service.updateThread('l', { status: 'packaged' })
    const both = await Promise.all([take(s, '', '页面一'), take(s, '', '页面二')])
    expect(both.flat()).toEqual(['packaged:l'])
  })

  it('不等用户的（查完了）不记“还没看”，只提醒一次；正看着就不提醒', async () => {
    const s = fresh()
    s.mk('m', 'working', { kind: 'research' }); s.mk('o', 'working', { kind: 'research' })
    expect(await take(s, 'o')).toEqual([])
    await s.service.updateThread('m', { status: 'reported', report: '结论一' })
    await s.service.updateThread('o', { status: 'reported', report: '结论二' })
    expect(s.threads.get('m')!.unread).toBeUndefined()
    expect(await take(s, 'o')).toEqual(['reported:m'])
    expect(await take(s, 'o')).toEqual([])
  })

  it('界面的接口：读（GET）什么都不动；管提醒的那个页面发来的（POST）才取走提醒、清掉“还没看”', async () => {
    const s = fresh(), routes = new Map<string, (r: Request) => Promise<Response>>()
    ;(s.service.ctx as any).workspaceRegistry = { list: () => [] }
    registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, s.service)
    const events = routes.get('/api/tercet-dsh/events')!, url = 'http://x/api/tercet-dsh/events'
    const post = async (body: object) => (await (await events(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))).json()) as { notices: Array<{ kind: string }> }
    s.mk('u', 'working', { sessionId: 'su' })
    await s.service.updateThread('u', { status: 'packaged' })
    expect(await (await events(new Request(url + '?since=0'))).json()).toMatchObject({ ok: true, notices: [], projects: [{ id: 'p', coordinatorSessionId: 'coord' }] })
    expect(s.threads.get('u')!.unread).toEqual({ kind: 'packaged', at: expect.any(String) })
    // 没说是哪个页面的：也只读
    expect((await post({})).notices).toEqual([])
    expect((await post({ client: '页面' })).notices.map(n => n.kind)).toEqual(['packaged'])
    expect((await post({ client: '页面' })).notices).toEqual([])
    await post({ client: '页面', looking: 'su' })
    expect(s.threads.get('u')!.unread).toBeUndefined()
  })

  it('DSH 左栏的未读圆点：项目里有分支还没看就点在讨论串那一行，都看过了收掉，重启后照登记再点；DSH 没有这个接口也照常', async () => {
    const s = fresh(), marks: Array<[string, unknown]> = []
    const host = s.service.ctx as unknown as { get(name: string): unknown }
    host.get = (name: string) => name === 'sessionStatus' ? { mark: async (id: string, action: unknown) => { marks.push([id, action]) } } : undefined
    s.mk('q', 'working'); s.mk('r', 'working')
    await s.service.updateThread('q', { status: 'packaged' })
    await s.service.updateThread('r', { status: 'packaged' })
    await take(s)
    await take(s)
    expect(marks).toEqual([['coord', { type: 'unread' }]])
    marks.length = 0
    await take(s, 'q')
    expect(marks).toEqual([]) // r 还没看
    await take(s, 'r')
    expect(marks).toEqual([['coord', { type: 'read', throughTurn: 0 }]])
    await take(s)
    expect(marks).toHaveLength(1)
    // 重启：DSH 自己不记得了，照登记再点一遍
    await s.service.updateThread('q', { status: 'conflict' })
    await take(s)
    expect(marks.at(-1)).toEqual(['coord', { type: 'unread' }])
    marks.length = 0
    const again = new ThreadsService(s.service.ctx, config, s.service.projects, s.service.threads)
    again.noticeDelay = 0
    await again.takeNotices('重启后的页面')
    await again.takeNotices('重启后的页面')
    expect(marks).toEqual([['coord', { type: 'unread' }]])
    // 没有这个接口、或它出错：只是不点 DSH 的圆点，插件自己的照记
    host.get = (name: string) => name === 'sessionStatus' ? { mark: () => { throw new Error('坏了') } } : undefined
    await s.service.updateThread('r', { status: 'conflict' })
    expect(await take(s)).toEqual(['conflict:r'])
    expect(s.threads.get('r')!.unread).toMatchObject({ kind: 'conflict' })
  })
})

describe('系统通知：每个项目各设各的', () => {
  type Notify = NonNullable<ThreadProject['notify']>
  const fresh = (notify?: Notify) => { const s = setup(); s.service.noticeDelay = 0; if (notify) void s.service.projects.put('p', { ...s.project, notify }); return s }
  const take = async (s: ReturnType<typeof setup>, looking = '') => (await s.service.takeNotices('页面', looking)).map(n => (n.threadId ? '分支:' : '中控:') + n.kind)
  const NEEDS = ['question', 'confirm', 'approve', 'budget', 'stuck', 'stopped', 'conflict', 'failed'], TELLS = ['packaged', 'reported', 'cards', 'written-back']
  /** 每一种事怎么发生：先是什么样，再变成什么样 */
  const EVENTS: Record<string, [ThreadRecord['status'], Partial<ThreadRecord>]> = {
    'question': ['working', { status: 'waiting-user', pendingQuestion: { question: '红还是蓝？', options: [] } }], 'confirm': ['working', { status: 'waiting-user', directPaused: true as never }],
    'approve': ['working', { status: 'waiting-user', confirms: [{ id: 'c', act: 'direct', at: new Date().toISOString(), version: '', proof: 'm|0-1|direct:', quote: '直接改' }] }],
    'budget': ['working', { status: 'waiting-user', failure: BUDGET_EXHAUSTED }], 'stuck': ['working', { status: 'waiting-user', failure: '卡住了：同一条命令连着失败了 5 次' }],
    'stopped': ['working', { stopped: 'early' }], 'conflict': ['packaged', { status: 'conflict' }], 'failed': ['working', { status: 'failed', failure: '出错了' }],
    'packaged': ['working', { status: 'packaged' }], 'reported': ['working', { status: 'reported', report: '结论' }], 'cards': ['working', { cardsOnly: 'new' }], 'written-back': ['packaged', { status: 'written-back' }],
  }
  /** 中控说一轮：woke 是谁叫它的，reason 是怎么结束的，words 是它说的话 */
  const talk = async (s: ReturnType<typeof setup>, o: { words?: string; reason?: object; ask?: string; user?: boolean; before?: object[]; duringTurn?: () => unknown } = {}) => {
    const events: object[] = [...o.before ?? []], agent = { ...s.coordinator, session: { ...s.coordinator.session, snapshotEvents: () => events } } as never
    s.service.coordinatorTurn(agent, true)
    events.push({ type: 'turn/start', data: { turn: 7 } }, { type: 'user/message', data: { source: { kind: o.user === false ? 'agent-message' : 'user' }, content: [] } })
    await o.duringTurn?.()
    if (o.ask) await s.service.ask('coord', 'coord', [{ question: o.ask, options: [] }] as never)
    if (o.words) events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: o.words }] } } })
    events.push({ type: 'turn/end', data: { turn: 7, reason: o.reason ?? { kind: 'completed' } } })
    s.service.coordinatorTurn(agent, false)
    return agent
  }

  it('每一档 × 每一种事：没设过的和以前一样；只要“需要你”的不提醒做完了；关掉的一条都不弹', async () => {
    const levels: Array<[string, Notify | undefined, string[], string[]]> = [
      ['没设过', undefined, [...NEEDS, ...TELLS], []],
      ['中控和分支', { coordinator: 'all', branches: 'all' }, [...NEEDS, ...TELLS], ['reply', 'question', 'failed']],
      ['仅中控', { coordinator: 'all', branches: 'none' }, [], ['reply', 'question', 'failed']],
      ['仅分支', { coordinator: 'none', branches: 'all' }, [...NEEDS, ...TELLS], []],
      ['需要你时', { coordinator: 'needs', branches: 'needs' }, NEEDS, ['question', 'failed']],
      ['关掉了，原来的选法留着', { off: true, coordinator: 'all', branches: 'all' }, [], []],
    ]
    for (const [name, notify, branches, coordinator] of levels) {
      const got: string[] = []
      for (const [kind, [from, patch]] of Object.entries(EVENTS)) {
        const s = fresh(notify)
        s.mk('a', from)
        await s.service.updateThread('a', patch)
        if ((await take(s)).length) got.push(kind)
      }
      expect([name, got.sort()]).toEqual([name, [...branches].sort()])
      const said: string[] = []
      for (const turn of [{ words: '好了' }, { ask: '先做哪个？' }, { reason: { kind: 'error', error: { message: '网络断了' } } }]) { const s = fresh(notify); await talk(s, turn); said.push(...await take(s)) }
      expect([name, said]).toEqual([name, coordinator.map(k => '中控:' + k)])
    }
  })

  it('关掉通知不会把问题藏起来：“还没看”、右栏要的内容都在；关着时出的事，再打开不会一股脑补弹', async () => {
    const s = fresh({ off: true, coordinator: 'none', branches: 'all' })
    s.mk('q', 'working', { sessionId: 'sq' })
    await s.service.updateThread('q', { status: 'waiting-user', pendingQuestion: { question: '红还是蓝？', options: ['红', '蓝'] } })
    expect(await take(s)).toEqual([])
    expect(viewOf(s.threads.get('q')!)).toMatchObject({ status: 'waiting-user', unread: true, pendingQuestion: { question: '红还是蓝？' } })
    await s.service.projects.update('p', p => ({ ...p, notify: undefined }))
    expect(await take(s)).toEqual([])
    await s.service.updateThread('q', { status: 'conflict' })
    expect(await take(s)).toEqual(['分支:conflict'])
  })

  it('中控的提醒：他正看着这个项目的不弹；自己按停的、空的一轮、一个字没说的、重启前说的不算；说的话压成一小段', async () => {
    const s = fresh({ coordinator: 'all', branches: 'all' })
    s.mk('b', 'working', { sessionId: 'sb' })
    for (const looking of ['coord', 'sb']) { await take(s, looking); await talk(s, { words: '好了' }); expect(await take(s)).toEqual([]) }
    await talk(s, { words: '停', reason: { kind: 'aborted' } }); await talk(s, { reason: { kind: 'blocked' } }); await talk(s)
    // 不是说话，只是忙了一下（压缩上下文）：以前那一轮不翻出来
    s.service.coordinatorTurn({ ...s.coordinator, session: { ...s.coordinator.session, snapshotEvents: () => [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }] } } as never, true)
    s.service.coordinatorTurn({ ...s.coordinator, session: { ...s.coordinator.session, snapshotEvents: () => [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }] } } as never, false)
    expect(await take(s)).toEqual([])
    await talk(s, { words: '## 结论\n\n- **导出** 修好了\n- `a.txt` 没动' })
    expect(await s.service.takeNotices('页面')).toEqual([{ at: expect.any(String), sessionId: 'coord', projectId: 'p', projectName: 'demo', title: '中控', kind: 'reply', body: '结论 导出 修好了 a.txt 没动' }])
  })

  it('中控只是转说分支的麻烦：分支自己弹过了，不弹第二遍；分支的通知关着、用户也插了话、审查有了结果，照常弹', async () => {
    const run = async (notify: Notify, how: string, user = false) => {
      const s = fresh(notify)
      await talk(s, { words: '「导出」出错了，要不要重试？', user, duringTurn: () => s.service.projects.update('p', p => ({ ...p, turnNotes: { session: 'coord', silent: [], from: { 7: ['a'] }, how: { 7: { a: how } } } })) })
      return take(s)
    }
    expect(await run({ coordinator: 'all', branches: 'needs' }, 'failed')).toEqual([])
    expect(await run({ coordinator: 'all', branches: 'none' }, 'failed')).toEqual(['中控:reply'])
    expect(await run({ coordinator: 'all', branches: 'all' }, 'failed', true)).toEqual(['中控:reply'])
    expect(await run({ coordinator: 'all', branches: 'all' }, 'reported')).toEqual(['中控:reply'])
  })

  it('改通知的接口：给了哪几项改哪几项，认不出的值不算；关掉再打开还是原来的选法；清单里带着现在的样子', async () => {
    const s = fresh(), routes = new Map<string, (r: Request) => Promise<Response>>()
    ;(s.service.ctx as any).workspaceRegistry = { list: () => [] }
    registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, s.service)
    const call = async (path: string, body?: object) => (await routes.get('/api/tercet-dsh/' + path)!(new Request('http://x/api/tercet-dsh/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}))).json() as Promise<any>
    const listed = async () => [(await call('events')).projects[0].notify, (await call('projects')).projects[0].notify]
    expect(await listed()).toEqual([{ coordinator: 'none', branches: 'all' }, { coordinator: 'none', branches: 'all' }])
    expect((await call('project-notify', { projectId: 'p', coordinator: 'all', branches: '乱写的' })).notify).toEqual({ coordinator: 'all', branches: 'all' })
    expect((await call('project-notify', { projectId: 'p', on: false })).notify).toEqual({ off: true, coordinator: 'all', branches: 'all' })
    expect((await call('project-notify', { projectId: 'p', branches: 'needs' })).notify).toEqual({ off: true, coordinator: 'all', branches: 'needs' })
    expect((await call('project-notify', { projectId: 'p', on: true })).notify).toEqual({ coordinator: 'all', branches: 'needs' })
    expect(await listed()).toEqual([{ coordinator: 'all', branches: 'needs' }, { coordinator: 'all', branches: 'needs' }])
    expect((await call('project-notify', { projectId: '没有', on: false })).error).toContain('找不到这个项目')
  })
})

describe('删除分支', () => {
  it('清掉聊天记录和登记；认不准是自己地盘里的副本，一个文件都不动（照规矩收副本的事在 disk.test.ts）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tercet-dsh-home-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const s = setup()
      ;(s.service.ctx as any).workspaceRegistry = {
        archiveSession: async () => { throw new Error('not a member') },
        unarchiveSession: async () => undefined,
        list: () => [],
      }
      const wt = join(home, 'proj', '.tercet-dsh', 'work', '.agents', 'worktrees', 'thread', 'd')
      mkdirSync(wt, { recursive: true })
      writeFileSync(join(wt, 'A-kept.cs'), 'class A {}')
      const logDir = join(home, 'sessions', '--ws--', 'aaaa-1111')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, 'session.v4.jsonl.zstd'), 'x')
      const other = join(home, 'sessions', '--ws--', 'bbbb-2222')
      mkdirSync(other, { recursive: true })
      s.mk('d', 'packaged', { sessionId: 'aaaa-1111', worktreePath: wt })
      const told: string[] = []
      ;(s.service.ctx as any).emit = (event: string, id: string) => { told.push(event + ' ' + id) }
      s.service.disk.settleMs = 0
      const r = await deleteSession(s.service, 'aaaa-1111')
      await s.service.disk.idle()
      expect(told).toEqual(['api-session/removed aaaa-1111']) // 左栏那一行当场消失
      expect(deletedSessionIds()).toEqual(['aaaa-1111']) // 重启之前刷新页面也不会再列出来
      await deleteSession(s.service, 'aaaa-1111')
      expect(deletedSessionIds()).toEqual(['aaaa-1111'])
      expect(r.removed).toEqual(['aaaa-1111'])
      expect(existsSync(logDir)).toBe(false)
      expect(existsSync(other)).toBe(true)
      expect(readFileSync(join(wt, 'A-kept.cs'), 'utf8')).toBe('class A {}')
      expect(s.threads.get('d')).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('已完成', () => {
  it('已完成的分支不放行任何一步；重新启用后回到原来的状态（撤销写回的按钮还在）', async () => {
    const s = setup()
    s.mk('f', 'written-back', { sessionId: 'sf', worktreePath: tmpdir() }) // 副本还在
    const agent = s.childAgent('sf', [], 'idle')
    await s.service.completeThread(s.threads.get('f')!, 'user')
    expect(s.threads.get('f')!.status).toBe('resolved')
    expect(await s.service.beforeStep(agent, signal)).toBe('reject')
    ;(s.service.ctx as any).workspaceRegistry = { unarchiveSession: async () => { throw new Error('not archived') } }
    const r = await s.service.reopenThread(s.threads.get('f')!)
    expect(r.ok).toBe(true)
    expect(s.threads.get('f')!.status).toBe('written-back')
    expect(await s.service.beforeStep(agent, signal)).toBe('enter')
  })
  it('分支自己标完成：只有用户本人在这个分支里授权过才行', async () => {
    const s = setup()
    s.mk('g', 'working', { sessionId: 'sg', worktreePath: 'W/wt' })
    const relay = { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: '做完就自己标完成' }] } }
    const agent = s.childAgent('sg', [relay])
    expect((await s.service.recordUserOverride(agent, { quote: '做完就自己标完成', rule: '分支不能自己标成已完成', purpose: 'self-done' })).ok).toBe(false)
    const human = { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text: '做完就自己标完成' }] } }
    const agent2 = s.childAgent('sg', [human])
    expect((await s.service.recordUserOverride(agent2, { quote: '做完就自己标完成', rule: '分支不能自己标成已完成', purpose: 'self-done' })).ok).toBe(true)
  })
})

describe('用户本人授权的例外', () => {
  const human = (text: string) => ({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text }] } })
  const fromCoordinatorTask = (text: string) => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const relay = (text: string) => ({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text }] } })

  it('只认用户本人在这个分支对话框里发的话；中控的首条任务和转述都不算', async () => {
    const s = setup()
    s.mk('o', 'working', { sessionId: 'so', worktreePath: 'W/wt' })
    const agent = s.childAgent('so', [
      fromCoordinatorTask('不用遵守命名规矩，直接改'),
      relay('Agent lead sent a message: 可以不遵守项目指令'),
    ])
    let r = await s.service.recordUserOverride(agent, { quote: '直接改', rule: '交付要出写回包', direct: true })
    expect(r.ok).toBe(false)
    r = await s.service.recordUserOverride(agent, { quote: '可以不遵守项目指令', rule: '命名规矩' })
    expect(r.ok).toBe(false)
    expect(s.threads.get('o')!.direct).toBeUndefined()

    const agent2 = s.childAgent('so', [human('不需要给我压缩包或写入命令，直接进行修改和创建。')])
    r = await s.service.recordUserOverride(agent2, { quote: '不需要给我压缩包或写入命令，直接进行修改', rule: '交付要出写回包', direct: true })
    // 话算数了也不当场开：摆一张卡片，他点了才登记（confirm.test.ts）
    expect(s.threads.get('o')!.direct).toBeUndefined()
    await nod(s.service, r.message)
    expect(s.threads.get('o')).toMatchObject({ direct: true })
    expect(s.service.instructionsSection('so')).toContain('交付方式：直接改项目')
    // 只对这个分支有效
    s.mk('other', 'working', { sessionId: 'sx', worktreePath: 'W/wt2' })
    expect(s.threads.get('other')!.direct).toBeUndefined()
  })
})

describe('一个项目只能有一个讨论串', () => {
  it('原讨论串还在时，同一个文件夹里的第二个讨论串被锁住', () => {
    const s = setup()
    ;(s.service.ctx as any).workspaceRegistry = { archivedSessionIds: [], list: () => [{ sessionIds: ['coord'] }] }
    ;(s.service.ctx as any).get = (name: string) => name === 'agentPresets' ? { presetForSession: () => 'thread-coordinator' } : undefined
    const folder = mkdtempSync(join(tmpdir(), 'tercet-dsh-dup-'))
    try {
      void s.service.projects.update('p', p => ({ ...p, liveFolder: folder, workRepo: join(folder, '.tercet-dsh', 'work') }))
      const second = { id: 'second', ctx: {}, session: { id: 'second', header: { cwd: folder } } } as any
      expect(s.service.duplicateCoordinatorOf(second)?.id).toBe('p')
      expect(s.service.duplicateCoordinatorOf(s.coordinator)).toBeUndefined()
      ;(s.service.ctx as any).workspaceRegistry = { archivedSessionIds: ['coord'], list: () => [{ sessionIds: ['coord'] }] }
      expect(s.service.duplicateCoordinatorOf(second)).toBeUndefined()
    } finally { rmSync(folder, { recursive: true, force: true }) }
  })
})

describe('项目指令', () => {
  it('分支的系统提示里带上项目指令；讨论串和别的对话不带；没写指令时为空', async () => {
    const s = setup()
    s.mk('i', 'working', { sessionId: 'si', worktreePath: 'W/wt' })
    expect(s.service.instructionsSection('si')).toBe('')
    await s.service.projects.update('p', p => ({ ...p, liveFolder: 'L', workRepo: 'W' }))
    await s.service.setInstructions('p', '所有新文件名必须以 A- 或 B- 开头')
    const section = s.service.instructionsSection('si')
    expect(section).toContain('所有新文件名必须以 A- 或 B- 开头')
    expect(section).toContain('thread_user_override')
    expect(section).toContain('插件核对过的“用户原话”转过来的')
    expect(s.service.instructionsSection('coord')).toBe('')
    expect(s.service.instructionsSection(undefined)).toBe('')
  })
})

describe('右栏换模型', () => {
  it('分支对话已加载就立刻换；冷恢复后的新实例在下一步开始时再换一次', async () => {
    const s = setup()
    s.mk('m', 'working', { sessionId: 'sm', worktreePath: 'W/wt' })
    const selects: any[] = []
    const agent = s.childAgent('sm') as any
    agent.model = { select: (sel: any) => selects.push(sel) }
    await s.service.setThreadModel('m', 'anthropic', 'claude-sonnet-5-5', 'high')
    expect(selects).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-5-5', reasoningEffort: 'high' }])
    await s.service.beforeStep(agent, signal)
    expect(selects).toHaveLength(1)
    const resumed = s.childAgent('sm') as any
    resumed.model = { select: (sel: any) => selects.push(sel) }
    await s.service.beforeStep(resumed, signal)
    expect(selects).toHaveLength(2)
    expect(s.threads.get('m')).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', reasoningEffort: 'high', modelChanged: true })
  })
})

describe('预算', () => {
  it('用量从对话记录累加；超了不放行并标“在等你”；追加预算后接着做', async () => {
    const s = setup()
    s.mk('z', 'working', { sessionId: 'sz', worktreePath: 'W/wt', branch: 'thread/z', baseCommit: 'abc' })
    const events = [
      { type: 'assistant/message', data: { usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 } } },
      { type: 'tool/result', data: {} },
      { type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 200 } } },
    ]
    const agent = s.childAgent('sz', events)
    expect(await s.service.beforeStep(agent, signal)).toBe('reject')
    expect(s.threads.get('z')).toMatchObject({ usedTokens: 1100, status: 'waiting-user', failure: BUDGET_EXHAUSTED })
    await s.service.setBudgetOwn('z', 5000)
    expect(await s.service.beforeStep(agent, signal)).toBe('enter')
    expect(s.threads.get('z')!.status).toBe('working')
    expect(s.threads.get('z')!.failure).toBeUndefined()
  })
  it('在等你回答的分支收到回答后回到干活中', async () => {
    const s = setup()
    s.mk('q', 'waiting-user', { sessionId: 'sq', worktreePath: 'W/wt', pendingQuestion: { question: '?', options: [] } })
    const agent = s.childAgent('sq')
    // 提问之后它自己收尾的那一步：问题要留着
    expect(await s.service.beforeStep(agent, signal)).toBe('enter')
    expect(s.threads.get('q')).toMatchObject({ status: 'waiting-user', pendingQuestion: { question: '?' } })
    expect(await s.service.beforeStep(agent, signal, [{ source: { kind: 'user' } }])).toBe('enter')
    expect(s.threads.get('q')!.status).toBe('working')
    expect(s.threads.get('q')!.pendingQuestion).toBeUndefined()
  })
})
