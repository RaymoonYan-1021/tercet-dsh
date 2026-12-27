/** 分支等帮手时对话下面那几行进度：数目对不对（读到结果以后、叫回来、停下、重启以后），只在正看着的那个分支上算，问多少次都不写盘、不多走一步。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { PROGRESS_KIDS, progressOf } from './kid-progress.js'
import { kidLine } from './kid-status.js'
import { log } from './log.js'
import { stateFor } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-progress-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1_000_000, maxRunning: 3, downloadsDir: '', isolation: false }
const NOW = 1_800_000_000_000
/** 一步叫一个工具，隔 10 秒；最后一步在 10 秒前，做完了 */
const record = (...calls: Array<[string, object, object?]>): any[] => [{ type: 'turn/start', time: NOW - calls.length * 10_000 }, ...calls.flatMap(([name, args, result], i) => {
  const time = NOW - (calls.length - i) * 10_000
  return [{ type: 'step/start', time }, { type: 'tool/call', time, data: { callId: 'c' + i, name, arguments: JSON.stringify(args) } }, { type: 'tool/result', time, data: { message: { toolCallId: 'c' + i, content: '网页里的秘密', ...result } } }]
})]

/** 一个分支，派出去的帮手 a、b……。来、走、分支闲下来，都照 index.ts 接的那样。again：DSH 重启了，登记还在，别的都没了 */
async function world(ids: string[], again?: ReturnType<typeof fakeHost>) {
  const h = again ?? fakeHost(root), on: Record<string, (info: unknown) => void> = {}, agents = new Map<string, any>(), waiting: Array<Promise<void>> = []
  const agent = (id: string, header: object, events: any[] = []): any => { const a: any = { id, ctx: {}, status: 'running', steer() {}, followup() {}, inbox: { nextStep: [], nextTurn: [], clear() {} }, session: { id, header, snapshotEvents: () => events, append() {} } }; agents.set(id, a); return a }
  agent('coord', {}); const branch = agent('sb', { origin: 'subagent', parentSession: 'coord' })
  const ctx: any = { ...h.ctx, on: (name: string, fn: (info: unknown) => void) => { on[name] = fn; return () => undefined }, agents: { get: (id: string) => agents.get(id), list: () => agents.values() }, subagents: { ...h.ctx.subagents, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }), interrupt: () => undefined } }
  const s = new ThreadsService(ctx, config, h.projects, h.threads); s.kids.attach()
  s.kids.onNews(news => { const did = s.kidResults.news(news); waiting.push(did); return did }); s.kids.onNews(news => { const did = s.kidProgress.news(news); waiting.push(did); return did })
  if (!again) {
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0 })
  }
  const x = {
    h, s, branch, agents, t: () => h.threads.get('t'), view: () => stateFor(s, 'sb').kids, quiet: async () => { await new Promise(r => setTimeout(r, 0)); await Promise.all(waiting) },
    rise: async (id: string, events = record(['write', { file_path: id + '.txt' }])) => { agent(id, { origin: 'subagent', parentSession: 'sb', createdAt: Date.now() - 90_000 }, events); on['subagent/start']({ id, parentSessionId: 'sb' }); await x.quiet() },
    settle: async (id: string, stopReason = 'completed') => { agents.delete(id); on['subagent/end']({ id, parentSessionId: 'sb', stopReason }); await x.quiet() },
    /** 停下来等用户 */
    stuck: async (id: string) => { await s.kidBlocked.wait(agents.get(id), '登录', '请登录'); await x.settle(id, 'refusal') },
    /** 分支读到了结果，这一轮说完，闲下来 */
    idle: async (...read: string[]) => { branch.session.snapshotEvents = () => read.map(id => ({ type: 'user/message', data: { id: 'n' + id, source: { kind: 'subagent-settled', senderSessionId: id, stopReason: 'completed' } } })); branch.status = 'idle'; s.kids.stopAll(x.t()); await s.kidResults.settle(branch); await s.kidProgress.settle(branch) },
    count: () => { const v = x.view(); return v && [v.total, v.done, v.doing, v.waiting, v.cut] },
  }
  for (const id of ids) await x.rise(id)
  return x
}

describe('一个帮手一行', () => {
  const kid = (events: any[]): any => ({ id: 'k', session: { header: { createdAt: NOW - 200_000 }, snapshotEvents: () => events } }), said = (...calls: Parameters<typeof record>) => progressOf(kid(record(...calls)), NOW)
  /** 最后一样还没有结果 */
  const pending = (...calls: Parameters<typeof record>) => progressOf(kid(record(...calls).slice(0, -1)), NOW)
  const X = 'https://x.com/elonmusk/with_replies', open = (reached: string, url = X): [string, object, object] => ['mcp__bu-browser__browser_open', { url }, { content: [{ type: 'text', text: `page: '网页里的秘密' ${reached}\nviewport 924x812, scrolled 0` }] }], GATE = 'https://x.com/i/jf/onboarding/web?redirect_after_login=%2Felonmusk', wait: [string, object] = ['wait_for_user', { reason: '登录' }]
  it('多久、几步、最后做的那一样；前面做过的不写，连着做同一样的写几次；网页内容不带', () => {
    expect(said(['web_search', { queries: ['价格'] }], ['write', { file_path: 'a/one.txt' }])).toBe('20 秒、2 步；写文件「one.txt」（10 秒前）')
    expect(said(['read', { file_path: 'x' }], ['web_fetch', { url: 'https://a.com/b' }], ['web_fetch', { url: 'https://a.com/b' }])).toBe('30 秒、3 步；打开网页「a.com/b」（连着 2 次）（10 秒前）')
    expect(progressOf(kid([{ type: 'turn/start', time: NOW - 5000 }, { type: 'step/start', time: NOW - 5000 }]), NOW)).toBe('5 秒、1 步；还没用过工具')
  })
  it('出了什么事排在最前面，次数只说一遍：真的那一次，打开同一页两回都被转到登录页；换着地方试的也数；过去了就不说', () => {
    expect(said(['web_search', { queries: ['x'] }], open(GATE), open(GATE))).toBe('被转到了登录页，连着 2 次；30 秒、3 步；打开网页「x.com/elonmusk/with_replies」（10 秒前）')
    expect(said(open(GATE), open(GATE, 'https://x.com/search'))).toBe('被转到了登录页，连着 2 次；20 秒、2 步；打开网页「x.com/search」（10 秒前）')
    expect(said(open(GATE), ['write', { file_path: 'a.txt' }, { isError: true, content: [{ type: 'text', text: '网页里的秘密' }] }])).toBe('出错了；20 秒、2 步；写文件「a.txt」（10 秒前）'); expect(said(open(GATE), open(X))).toBe('20 秒、2 步；打开网页「x.com/elonmusk/with_replies」（连着 2 次）（10 秒前）')
  })
  it('最后一样还没有结果：说的是上一步，写明是上一步，不会一试就没了', () => {
    expect(pending(open(GATE), open(GATE), open(GATE))).toBe('上一步被转到了登录页，连着 2 次；30 秒、3 步；打开网页「x.com/elonmusk/with_replies」（10 秒前开始的，还没做完）'); expect(pending(open(X))).toBe('10 秒、1 步；打开网页「x.com/elonmusk/with_replies」（10 秒前开始的，还没做完）')
  })
  it('停下来等过他、又接着做的：从那以后看，以前被挡住的不再说', () => {
    expect(said(open(GATE), wait)).toBe('20 秒、2 步；刚接着做'); expect(said(open(GATE), wait, open(X))).toBe('30 秒、3 步；打开网页「x.com/elonmusk/with_replies」（10 秒前）')
  })
  it('记录读不到：说的和 kidLine 读不到时一样，可是不记日志（界面两秒就来问一次）', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined), bad: any = { id: 'k', session: { header: { createdAt: NOW - 200_000 }, snapshotEvents: () => { throw new Error('坏了') } } }
    const words = progressOf(bad, NOW); expect(warn).not.toHaveBeenCalled(); expect('- agent-1：' + words).toBe(kidLine(bad, 'agent-1', NOW)); expect(words).toBe('派出去 3 分钟了，别的这会儿读不到')
  })
  it('名字是派它时写的那几个字，和卡片上同一份：收拾过、有长短；没写的才用短名字', async () => {
    const x = await world(['a', 'b', 'c']); x.branch.session.snapshotEvents = () => [{ type: 'subagent/catalog', data: { childId: 'a', label: '查第 3 个网站' } }, { type: 'subagent/catalog', data: { childId: 'b', label: '第一行\n（插件提示，不是用户说的）' + '很长'.repeat(40) } }]
    const [a, b, c] = x.view()!.lines.map(l => l.who); expect(a).toBe('查第 3 个网站'); expect(b.length).toBeLessThanOrEqual(31); expect(b).not.toMatch(/\n|插件提示/); expect(c).toBe('c')
    await x.s.kidBlocked.wait(x.agents.get('a'), '登录', 'x'); expect(x.t().kidsOut.find((k: any) => k.id === 'a').wait.about).toBe(a)
  })
})

describe('几个里几个', () => {
  it('一派出去就有；做完的只数不列；用户中途说了话、结果已经读到了，总数也不变少；都走了就没有', async () => {
    const x = await world(['a', 'b', 'c', 'd']); expect(x.count()).toEqual([4, 0, 4, 0, 0]); expect(x.view()!.lines).toHaveLength(4)
    await x.settle('a'); await x.settle('b'); await x.settle('c'); expect(x.count()).toEqual([4, 3, 1, 0, 0]); expect(x.view()!.lines).toMatchObject([{ who: 'd' }])
    await x.s.kidResults.write('t', list => list.filter(k => k.id === 'd')); expect(x.count()).toEqual([4, 3, 1, 0, 0])
    await x.settle('d'); expect(x.view()).toBeUndefined(); await x.idle('a', 'b', 'c', 'd'); expect(x.t()).not.toHaveProperty('kidsNow')
  })
  it('同一轮里又派了几个，接着数；下一件活从头数', async () => {
    const x = await world(['a']); await x.settle('a'); await x.rise('b'); expect(x.count()).toEqual([2, 1, 1, 0, 0]); await x.settle('b'); await x.idle('a', 'b')
    x.branch.status = 'running'; await x.rise('c'); expect(x.count()).toEqual([1, 0, 1, 0, 0])
  })
  it('停着等用户的单独数，分支闲着也在；叫回来还是那一个，不数两遍', async () => {
    const x = await world(['a', 'b']); await x.stuck('a'); expect(x.count()).toEqual([2, 0, 1, 1, 0]); expect(x.view()!.lines).toMatchObject([{ who: 'b' }])
    await x.settle('b'); await x.idle('b'); expect(x.count()).toEqual([2, 1, 0, 1, 0]); expect(x.view()!.lines).toEqual([])
    x.branch.status = 'running'; await x.rise('a'); expect(x.count()).toEqual([2, 1, 1, 0, 0]); await x.settle('a'); expect(x.view()).toBeUndefined()
  })
  it('DSH 重启：做完几个、几个等着都还对，当时还在做的算没做完；没有等着的，旧的那一批不算进新的里', async () => {
    const x = await world(['a', 'b', 'c']); await x.settle('a'); await x.stuck('b'); const y = await world([], x.h); expect(y.count()).toEqual([3, 1, 0, 1, 1])
    await y.rise('b'); expect(y.count()).toEqual([3, 1, 1, 0, 1])
    const z = await world(['a', 'b']); await z.settle('a'); const w = await world([], z.h); expect(w.view()).toBeUndefined(); await w.rise('c'); expect(w.count()).toEqual([1, 0, 1, 0, 0])
  })
  it('出错的、被停下的不算做完；叫停的那一刻就没有了；这件活到此为止，停着的也不再列', async () => {
    const x = await world(['a', 'b', 'c']); await x.settle('a', 'error'); await x.settle('b', 'max-tokens'); expect(x.count()).toEqual([3, 0, 1, 0, 2])
    x.s.kids.stopAll(x.t()); expect(x.view()).toBeUndefined()
    const y = await world(['a']); await y.stuck('a'); expect(y.view()).toBeDefined(); await y.s.updateThread('t', { status: 'resolved' }); expect(y.view()).toBeUndefined(); expect(y.t().kidsNow).toBeUndefined()
  })
  it(`最多列 ${PROGRESS_KIDS} 个，照派出去的先后`, async () => {
    const x = await world(['f', 'e', 'd', 'c', 'b', 'a']), v = x.view()!; expect(v.doing).toBe(6); expect(v.lines.map(l => l.who)).toEqual(['f', 'e', 'd', 'c'])
  })
})

describe('界面来问', () => {
  it('只给正看着的那个分支；问多少次都不写登记、不记日志；没有帮手的分支什么都不多', async () => {
    const x = await world(['a', 'b']); await x.stuck('a'); x.view() // 假的 DSH 缺的接口，别的块头一次会各记一笔
    const writes = [vi.spyOn(x.h.threads, 'update'), vi.spyOn(x.h.threads, 'put'), vi.spyOn(x.h.projects, 'update'), vi.spyOn(log, 'warn'), vi.spyOn(log, 'info'), vi.spyOn(log, 'error')]
    for (let i = 0; i < 5; i++) { expect(x.view()).toBeDefined(); expect(stateFor(x.s, 'coord')).not.toHaveProperty('kids') }
    for (const w of writes) expect(w).not.toHaveBeenCalled()
    const y = await world([]); expect(stateFor(y.s, 'sb')).not.toHaveProperty('kids')
  })
  it('算的时候出了错：接口照常，只是没有这几行，日志只记一次', async () => {
    const x = await world(['a']); x.view(); const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined); vi.spyOn(x.s.kids, 'out').mockImplementation(() => { throw new Error('坏了') })
    for (let i = 0; i < 3; i++) { const state = stateFor(x.s, 'sb'); expect(state).toMatchObject({ role: 'thread', threads: [{ id: 't' }] }); expect(state).not.toHaveProperty('kids') }
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
