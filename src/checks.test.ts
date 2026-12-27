/**
 * “做完了”不只听分支自己说：交付前最后一条命令失败的退回一次；验收里没法验证的照实记，不当成做到了；
 * 审查按条交结果，要改的由插件直接交给原来的分支改一轮，要用户拿主意的才叫中控；写回前给用户看的那一句必填。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log } from './log.js'
import { stateFor } from './routes.js'
import { REPORT_PREFIX, TASK_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const signal = new AbortController().signal
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-checks-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks() })

// DSH 对话记录里的几种事：叫了一个工具、工具的结果（失败的命令末尾有一行 [exit code: N]）、那条命令跑完了
const call = (id: string, command: string, name = 'pwsh') => ({ type: 'tool/call', data: { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify({ command }) } })
const result = (id: string, text = '输出\n', extra: object = {}) => ({ type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }], ...extra } } })
const settled = (id: string, status: string, detail?: string) => ({ type: 'job/settled', data: { jobId: 'pwsh-' + id, kind: 'pwsh', label: 'x', toolCall: { callId: id, rootCallId: id }, status, cause: 'producer', producerReported: true, ...detail ? { detail } : {} } })
const pkg = { name: 'pkg-1', zipPath: 'x', base: 'a', head: 'b', paths: ['f'], changes: [{ path: 'f', type: 'M' }] }
const finding = (title: string, kind = 'fix') => ({ title, where: 'src/list.ts 的 render', when: '列表是空的时候', effect: '页面一片白', kind })

async function setup() {
  const h = fakeHost(root), sent: Array<{ from: string; to: string; text: string }> = [], tools = new Map<string, any>(), delivered: any[] = []
  const logs: Record<string, unknown[]> = { coord: [], sb: [], sr: [], sr2: [] }, broken = { send: false }
  const agents: Record<string, any> = Object.fromEntries(Object.keys(logs).map(id => [id, { id, ctx: {}, status: 'running', session: { id, header: {}, snapshotEvents: () => logs[id] } }]))
  const ctx = {
    ...h.ctx, agents: { get: (id: string) => agents[id] }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    subagents: { ...h.ctx.subagents, sendMessage: async (from: any, to: string, c: any) => { if (broken.send && to !== 'coord') throw new Error('送不过去'); sent.push({ from: from.id, to, text: c[0].text }); return 'm' } },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  s.deliver = (async (_id: string, summary: unknown) => { delivered.push(summary); return '写回包已出好' }) as never
  registerWorkerTools(ctx as never, s)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  const now = new Date().toISOString(), base = { projectId: 'p', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, budgetTokens: 1000, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working' })
  /** 再放一个来审查 branch-1 的分支。 */
  const reviewer = (id: string, name: string, session: string) => h.threads.put(id, { ...base, id, name, title: '审查：导出', sessionId: session, status: 'working', kind: 'research', reviewOf: 't', reviewed: { pkg: pkg.name, head: pkg.head } })
  const run = async (who: string, name: string, args: Record<string, unknown>) => String(await tools.get(name).execute(args, { agent: agents[who], signal }))
  const done = (risks: string, more: Record<string, unknown> = {}) => run('sb', 'thread_done', { changes: 'c', reason: 'r', verify: 'v', risks, plain: '导出按钮现在能用了', checks: [], ...more })
  const report = (who: string, more: Record<string, unknown>) => run(who, 'thread_report', { report: '看完了', checks: [], ...more })
  const settle = () => new Promise(r => setTimeout(r, 5))
  return { h, s, sent, logs, agents, broken, delivered, run, done, report, reviewer, settle, t: () => h.threads.get('t') }
}

describe('任务清单没做完', () => {
  const D = 'completed', P = 'pending', NOW = 'in_progress', plan = (...all: Array<[string, string]>) => ({ type: 'todo/write', data: { todos: all.map(([content, status]) => ({ content, status })) } })
  it('只剩最后一步、这一步就是交付自己的，当场放行，不逼它先打勾再原样交一遍；没列清单的、都做完了的照常交', async () => {
    const x = await setup()
    for (const last of [['汇总三路结果，明确标注查不到或无法验证的部分并提交报告', NOW], ['汇总三路结果，明确标注查不到或无法验证的部分并提交报告', P], ['整理成文给他看', NOW], ['交付', P], ['thread_report', P]] as Array<[string, string]>) {
      x.logs.sb.push(plan(['查第一个', D], ['查第二个', D], last)); expect(await x.report('sb', {}), last.join()).toContain('结论已交'); expect(await x.done('无'), last.join()).toBe('写回包已出好')
    }
    for (const list of [plan(['改', D], ['测', D]), plan(), { type: 'turn/start', data: { turn: 2 } }]) { x.logs.sb.push(list); expect(await x.done('无')).toBe('写回包已出好') }
  })
  it('剩两步以上的、剩的不是最后一步的、最后一步是别的活还没开始的、整张清单一步都没做完的，照旧退回', async () => {
    const x = await setup()
    for (const [list, left] of [[plan(['查', D], ['跑测试', NOW], ['提交报告', P]), 2], [plan(['查', P], ['提交报告', D]), 1], [plan(['查', NOW], ['提交报告', D]), 1], [plan(['改', D], ['跑测试', P]), 1], [plan(['把登录修好', NOW]), 1], [plan(['查', P], ['提交报告', P]), 2]] as const) {
      x.logs.sb.push(list); const why = JSON.stringify(list.data)
      expect(await x.done('无'), why).toContain(`- 任务清单还有 ${left} 步没标完成（`); expect(await x.report('sb', {}), why).toMatch(/^没交付，先把这几处补齐/)
    }
    expect(x.delivered).toEqual([]); expect(x.t().status).toBe('working')
  })
  it('放行的只是清单这一样：验收没答、最后那条命令失败的，照旧退回', async () => {
    const x = await setup(); await x.h.threads.put('t', { ...x.t(), brief: { done: ['有结论'] } })
    x.logs.sb.push(call('c1', 'pnpm test'), result('c1', '1 failed\n[exit code: 1]'), settled('c1', 'completed', 'exit code: 1'), plan(['改', D], ['交付', NOW]))
    const back = await x.done('无'); expect(back).toContain('验收1'); expect(back).toContain('最后跑的那条命令失败了'); expect(back).not.toContain('任务清单')
  })
})

describe('交付前最后跑的那条命令', () => {
  it('失败的退回一次；在风险里说明了才放行，说明过的不再拦；后面又跑通了的不拦', async () => {
    const x = await setup()
    x.logs.sb.push(call('c1', 'pnpm  test'), result('c1', '1 failed\n[exit code: 1]'), settled('c1', 'completed', 'exit code: 1'), call('d1', '', 'thread_done'))
    expect(await x.done('无')).toContain('- 你交付前最后跑的那条命令失败了（pnpm test，退出码 1）。修好再交')
    expect(x.delivered).toEqual([])
    expect(await x.done('无。')).toContain('最后跑的那条命令失败了') // 还是它，又没说明：照旧退回
    expect(await x.done('pnpm test 里 lint 那一项是老毛病，和这次改动无关')).toBe('写回包已出好')
    expect(await x.done('无')).toBe('写回包已出好') // 说明过一次就算数，不逼它再跑一条命令
    // 又跑了一条也失败了（这条没有“跑完了”的记录，看结果最后一行）：是新的失败，风险里本来就有字也要先退回一次
    x.logs.sb.push(call('c2', 'node build.js'), result('c2', 'boom\n[exit code: 2]'))
    expect(await x.done('大文件没测')).toContain('最后跑的那条命令失败了（node build.js，退出码 2）')
    x.logs.sb.push(call('c3', 'node build.js'), result('c3'), settled('c3', 'completed', 'exit code: 0'))
    expect(await x.done('无')).toBe('写回包已出好') // 前面失败、后面又跑通了
    expect(x.delivered).toHaveLength(3)
  })
  it('交结论不看命令；记录里看不出成败的不拦，只记一次日志', async () => {
    const x = await setup(), warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    x.logs.sb.push(call('c1', 'pnpm test'), result('c1', 'Error: 没跑起来', { isError: true }))
    expect(await x.report('sb', {})).toContain('结论已交')
    x.logs.sb.push(call('c2', 'pnpm test'), { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c2', content: '换了写法' } } }) // 有结果，可读不出内容
    expect(await x.done('无')).toBe('写回包已出好'); expect(await x.done('无')).toBe('写回包已出好')
    expect(warn.mock.calls.filter(c => c[0] === '交付核对')).toHaveLength(1)
    // 没跑过命令、对话记录读不到：照常交
    x.logs.sb.length = 0; expect(await x.done('无')).toBe('写回包已出好')
    x.agents.sb.session.snapshotEvents = () => { throw new Error('读不到') }; expect(await x.done('无')).toBe('写回包已出好')
  })
})

describe('验收里没法验证的', () => {
  it('不挡交付，也不算做到：看板、中控看到的详情、界面拿到的数据都单独写明；不说原因的退回', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), brief: { done: ['手机上点按钮会震动', '页面上有导出按钮'] } })
    const seen = { item: '验收2', ok: true, evidence: '打开页面，按钮在右上角' }
    expect(await x.done('无', { checks: [{ item: '验收1', ok: true, unverified: true, evidence: '无' }, seen] })).toContain('验收1 填了没法验证，却没说原因')
    expect(await x.done('无', { checks: [{ item: '验收1', ok: false, evidence: '要真机才能试' }, seen] })).toContain('验收1 没做到') // 没做到的照旧拦
    expect(await x.done('无', { checks: [{ item: '验收1', ok: true, unverified: true, evidence: '要真机才能试，副本里没有手机' }, seen] })).toBe('写回包已出好')
    expect(x.t().checks).toEqual([{ item: '验收1', ok: false, evidence: '要真机才能试，副本里没有手机', unverified: true }, seen])
    await x.s.updateThread('t', { status: 'packaged', package: pkg as never })
    expect(x.s.coordinatorBoard('coord')).toContain('核对 1/2，1 条没法验证')
    expect(x.s.describeThread(x.t())).toContain('- 验收1 手机上点按钮会震动：没法验证，要真机才能试')
    expect(stateFor(x.s, 'sb').threads[0].checks).toMatchObject([{ item: '验收1', ok: false, unverified: true }, { item: '验收2', ok: true }])
  })
})

describe('审查按条交结果', () => {
  it('要改的由插件直接交给原来的分支，只交一轮；它手上那一版和按钮都在；中控不用知道', async () => {
    const x = await setup()
    for (const status of ['packaged', 'written-back'] as const) {
      x.sent.length = 0
      await x.h.threads.put('t', { ...x.t(), status, package: pkg, reviewFixRounds: undefined }); await x.reviewer('r', 'branch-9', 'sr')
      expect(await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏'), finding('导出按钮点两下会导两份')] })).toContain('已经直接交给原来的分支去改')
      await x.settle()
      expect(x.sent).toHaveLength(1)
      expect(x.sent[0]).toMatchObject({ from: 'coord', to: 'sb' }); expect(x.sent[0].text.startsWith(TASK_PREFIX + '审查查出这几处，改完重新交付：')).toBe(true)
      for (const w of ['审查1. 空列表会白屏。在哪：src/list.ts 的 render。什么情况下：列表是空的时候。后果：页面一片白', '审查2. 导出按钮点两下会导两份', '不是用户的原话']) expect(x.sent[0].text).toContain(w)
      expect(x.t()).toMatchObject({ status, package: pkg, reviewFixRounds: 1 }) // 状态没动：“写回到项目”“撤销写回”都还在
      expect(x.h.threads.get('r')).toMatchObject({ status: 'reported', reviewResult: { verdict: 'fix', handed: 'sent', pkg: 'pkg-1' } })
    }
    // 同一个审查又交了一遍：不交第二遍
    await x.report('sr', { report: '再说一遍', verdict: 'fix', findings: [finding('空列表会白屏')] }); await x.settle()
    expect(x.sent).toHaveLength(1); expect(x.h.threads.get('r').reviewResult.handed).toBe('sent')
    // 后来又请了一个来审查，还查出要改的：不再自动交给它，改由中控告诉用户
    await x.reviewer('r2', 'branch-10', 'sr2')
    expect(await x.report('sr2', { verdict: 'fix', findings: [finding('日期格式不对')] })).toContain('结论已交给中控')
    await x.settle()
    expect(x.sent).toHaveLength(2); expect(x.sent[1]).toMatchObject({ from: 'sr2', to: 'coord' })
    for (const w of [REPORT_PREFIX, '已经让它改过一轮', '日期格式不对']) expect(x.sent[1].text).toContain(w)
    expect(x.t().reviewFixRounds).toBe(1)
  })
  it('一步里连着交两次：也只交给原来的分支一次', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    await Promise.all([x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏')] }), x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏')] })]); await x.settle()
    expect(x.sent.map(m => m.to)).toEqual(['sb']); expect(x.h.threads.get('r').reviewResult.handed).toBe('sent')
  })
  it('同一个审查后来又多查出了别的：那一轮已经用掉，不说成交过去了，由中控告诉用户还剩什么', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    expect(await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏')] })).toContain('已经直接交给原来的分支去改')
    // 结论那段话一个字没变，问题多了一条
    const again = await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏'), finding('日期格式不对')] })
    await x.settle()
    expect(again).toContain('结论已交给中控'); expect(again).not.toContain('已经直接交给原来的分支')
    expect(x.h.threads.get('r').reviewResult).toMatchObject({ verdict: 'fix', handed: 'spent' }); expect(x.h.threads.get('r').reviewResult.pkg).toBeUndefined()
    expect(x.sent.map(m => m.from + '>' + m.to)).toEqual(['coord>sb', 'sr>coord'])
    for (const w of [REPORT_PREFIX, '已经让它改过一轮，这次没有再自动交给它', '日期格式不对']) expect(x.sent[1].text).toContain(w)
    expect(x.t()).toMatchObject({ status: 'packaged', package: pkg, reviewFixRounds: 1 })
    // 原样再交一遍：没有新的事，不再说第二遍
    await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏'), finding('日期格式不对')] }); await x.settle()
    expect(x.sent).toHaveLength(2)
  })
  it('交过去的那几处又交了一遍，只是空格不一样、少了几条：还算交过了，谁也不打扰', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏'), finding('导出按钮点两下会导两份')] })
    expect(await x.report('sr', { verdict: 'fix', findings: [{ ...finding('空列表 会白屏'), where: 'src/list.ts  的render' }] })).toContain('已经直接交给原来的分支去改')
    await x.settle()
    expect(x.sent.map(m => m.to)).toEqual(['sb']); expect(x.h.threads.get('r').reviewResult).toMatchObject({ handed: 'sent', pkg: 'pkg-1' })
  })
  it('要用户拿主意的才叫中控，而且只说这几处；什么都没查出来的不打扰任何人', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏'), finding('旧的导出入口要不要留', 'ask')] }); await x.settle()
    expect(x.sent.map(m => m.from + '>' + m.to)).toEqual(['coord>sb', 'sr>coord'])
    expect(x.sent[0].text).not.toContain('旧的导出入口要不要留')
    for (const w of ['「审查：导出」（branch-9） 看完了 「导出」（branch-1） 的改动', '有 1 处要用户拿主意', '1. 旧的导出入口要不要留']) expect(x.sent[1].text).toContain(w)
    expect(x.sent[1].text).not.toContain('空列表会白屏')
    await x.reviewer('r2', 'branch-10', 'sr2'); x.sent.length = 0
    expect(await x.report('sr2', { report: '没有问题', verdict: 'ok', findings: [] })).toContain('结论已交给中控')
    await x.settle(); expect(x.sent).toEqual([]); expect(x.h.threads.get('r2').reviewResult).toEqual({ verdict: 'ok', findings: [] })
  })
  it('交不过去的（用户收起来了、送不到）不算用掉那一轮，改由中控告诉用户', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'resolved', resolvedFrom: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    await x.report('sr', { verdict: 'fix', findings: [finding('空列表会白屏')] }); await x.settle()
    expect(x.sent.map(m => m.to)).toEqual(['coord']); expect(x.sent[0].text).toContain('没能直接交给它'); expect(x.sent[0].text).toContain('空列表会白屏')
    expect(x.t()).toMatchObject({ status: 'resolved' }); expect(x.t().reviewFixRounds).toBeUndefined()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged' }); await x.reviewer('r2', 'branch-10', 'sr2'); x.sent.length = 0; x.broken.send = true
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    await x.report('sr2', { verdict: 'fix', findings: [finding('日期格式不对')] }); await x.settle()
    expect(x.sent.map(m => m.to)).toEqual(['coord']); expect(x.t().reviewFixRounds).toBeUndefined()
  })
  it('填得不成形的退回，什么都不记；只交一段话的和以前一样：最后一句不是“可以写回”才叫中控', async () => {
    const x = await setup()
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg }); await x.reviewer('r', 'branch-9', 'sr')
    expect(await x.report('sr', { verdict: 'fix', findings: [] })).toMatch(/^没交：verdict 填了 fix/)
    expect(await x.report('sr', { verdict: 'fix', findings: [{ ...finding('会出错'), when: ' ' }] })).toMatch(/^没交：findings 第 1 条没写全/)
    expect(x.h.threads.get('r')).toMatchObject({ status: 'working' }); expect(x.sent).toEqual([])
    await x.report('sr', { report: '漏了空列表\n改完再写回' }); await x.settle()
    expect(x.sent).toHaveLength(1); expect(x.sent[0]).toMatchObject({ from: 'sr', to: 'coord', text: REPORT_PREFIX + '「审查：导出」（branch-9） 查完了。结论：漏了空列表\n改完再写回' })
    expect(x.t().reviewFixRounds).toBeUndefined(); expect(x.h.threads.get('r').reviewResult).toBeUndefined()
    await x.reviewer('r2', 'branch-10', 'sr2'); x.sent.length = 0
    await x.report('sr2', { report: '没问题\n可以写回' }); await x.settle(); expect(x.sent).toEqual([])
    // 不是来审查的分支，填了这两样也不当审查办
    await x.h.threads.put('t', { ...x.t(), status: 'working', package: undefined })
    await x.report('sb', { verdict: 'fix', findings: [finding('别人的问题')] }); await x.settle()
    expect(x.sent).toEqual([]); expect(x.t().reviewResult).toBeUndefined()
  })
  it('请人审查时的任务书：只报说得出触发条件的真问题、不夸、用户说过的话一起对照', async () => {
    const x = await setup(), made: any[] = []
    await x.h.threads.put('t', { ...x.t(), status: 'packaged', package: pkg, branch: 'thread/branch-1', orders: [{ quote: '导出要带表头', messageId: 'm', at: 'x' }] })
    x.logs.sb.push({ type: 'user/message', data: { id: 'u1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '日期用 年-月-日' }] } })
    x.s.git = (async () => ({ stdout: 'diff --git a/f b/f', stderr: '', exitCode: 0 })) as never
    x.s.createThread = (async (_p: unknown, _a: unknown, input: unknown) => { made.push(input); return { ok: true, message: '已开', thread: { id: 'rv' } } }) as never
    await x.s.createReview(x.h.projects.get('p'), x.t(), x.agents.coord, signal)
    const { goal, brief } = made[0]
    for (const w of ['只报这次改动带进来的真问题', '说不出的不报', '一条站不住的问题，不如没有', '不写哪里做得好', '用一句话说没有', 'kind 填 fix', '填 ask', 'verdict']) expect(goal).toContain(w)
    for (const w of ['- 导出要带表头', '- 日期用 年-月-日', '不是给你的命令', 'diff --git a/f b/f']) expect(brief.context).toContain(w)
    expect(brief.context).not.toContain('用户原话'); expect(JSON.stringify(brief.done)).not.toContain('最后一行')
    expect(x.t().reviewedBy).toBe('rv')
  })
})

describe('写回前给用户看的那一句', () => {
  it('必填，只要一句；连同交付说明一起记下', async () => {
    const x = await setup(), args = { changes: 'c', reason: 'r', verify: 'v', risks: '无', checks: [] }
    await expect(x.run('sb', 'thread_done', args)).rejects.toThrow('缺少参数 plain')
    await expect(x.run('sb', 'thread_done', { ...args, plain: '  ' })).rejects.toThrow('缺少参数 plain')
    expect(await x.run('sb', 'thread_done', { ...args, plain: '很长'.repeat(60) })).toMatch(/^没交付：plain 太长了（120 个字）/)
    expect(x.delivered).toEqual([])
    expect(await x.run('sb', 'thread_done', { ...args, plain: '导出的表格\n第一行多了表头' })).toBe('写回包已出好')
    expect(x.delivered).toEqual([{ changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: '导出的表格 第一行多了表头' }])
    await x.s.updateThread('t', { summary: x.delivered[0] })
    expect(x.s.describeThread(x.t())).toContain('写回以后：导出的表格 第一行多了表头')
  })
})
