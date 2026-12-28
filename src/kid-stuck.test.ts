/** 帮手原地打转：看这一步有没有进展，不数重复了几次。打转的几种都抓得住，正经反复试的不管；先提醒，再收走工具让它收尾，还不肯的才结束；分支知道它卡在哪。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { hooksFor } from './hooks.js'
import { judgeStep, NOTICE, stepsIn, STOP } from './kid-stuck.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-stuck-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1_000_000, maxRunning: 3, downloadsDir: '', isolation: false }
const textOf = (m: any): string => (m?.content ?? []).map((c: any) => c.text ?? '').join('')
let n = 0
/** 第 s 步里的一次调用和它的结果，照 DSH 记的样子 */
const use = (s: number, name: string, args: object, text: string, { bad = false, took = 1, code = '' } = {}): any[] => {
  const callId = 'c' + ++n, time = 1_000_000 * s
  return [{ type: 'tool/call', time, data: { turn: 1, step: s, callId, name, arguments: JSON.stringify(args) } }, { type: 'tool/result', time: time + took * 1000, data: { turn: 1, step: s, message: { toolCallId: callId, isError: bad, content: [{ type: 'text', text }] }, ...code ? { error: { name: 'AbortError', code } } : {} } }]
}
const TEST = { command: 'npm test' }, FAIL = 'FAIL src/a.test.ts > adds numbers\nExpected 3, received 4\n[exit code: 1]', disk = new Map<string, string>()
const edit = (s: number, state: string, file = 'a.ts') => { disk.set(file, state); return use(s, 'edit', { file_path: file, old_string: 'x' + s, new_string: state }, 'edited') }
/** 一直这样做下去，第几步提醒、第几步停；40 步都没事就是空的 */
function run(make: (s: number) => any[]): number[] {
  const seen = new Set<string>(), at: number[] = []; let score = 0
  for (let s = 1; s <= 40 && at.length < 2; s++) { for (const calls of stepsIn(make(s))) score = Math.max(0, score + judgeStep(calls, seen, path => disk.get(path))); if (score >= [NOTICE, STOP][at.length]) at.push(s) }
  return at
}

describe('有没有进展', () => {
  it.each<[string, (s: number) => any[], number[]]>([
    ['原样重试', s => use(s, 'pwsh', TEST, FAIL), [5, 9]],
    ['两种做法来回换', s => s % 2 ? use(s, 'pwsh', TEST, FAIL) : use(s, 'pwsh', { command: 'npx vitest run' }, 'Error: Cannot find module vitest/config\n[exit code: 1]'), [6, 10]],
    ['换着参数试同一个错', s => use(s, 'read', { file_path: `src/guess-${s}.ts` }, `cannot read "C:\\\\copy\\\\branch-1\\\\src\\\\guess-${s}.ts": not found`, { bad: true }), [5, 9]],
    ['改一版、跑一遍，还是那个错', s => s % 2 ? edit(s, 'v' + s) : use(s, 'pwsh', TEST, FAIL), [10, 18]],
    ['改和跑放在一步里，还是那个错', s => [...edit(s, 'w' + s), ...use(s, 'pwsh', TEST, FAIL)], [5, 9]],
    ['改过来又改回去', s => edit(s, 'v' + s % 2), [6, 10]],
    ['一直去写不许动的文件', s => use(s, 'write', { file_path: 'AGENTS.md', content: '第 ' + s + ' 版' }, '写入守门：这个文件用户不许动，不能写', { bad: true }), [5, 9]],
    ['隔一会儿看一眼在等的', s => use(s, 'pwsh', { command: 'Start-Sleep 60; Get-Content log.txt -Tail 3' }, 'still running, nothing new here '.repeat(4), { took: 60 }), []],
    ['错越来越少', s => s % 2 ? edit(s, 'z' + s) : use(s, 'pwsh', TEST, `FAIL\n${40 - s} failed | ${s} passed\n[exit code: 1]`), []],
    ['一个接一个读不同的文件', s => use(s, 'read', { file_path: `f${s}.ts` }, `content ${s} `.repeat(30)), []],
    ['一步里并排改同一个文件好几处', s => [...edit(s, 'p' + s, 'b.ts'), ...edit(s, 'p' + s, 'b.ts'), ...edit(s, 'p' + s, 'b.ts')], []],
    ['换着内容做、工具每次回同一句“做好了”', s => use(s, 'mcp__browser__fill', { ref: 'r' + s, text: '第 ' + s + ' 格' }, 'Filled the field. The page was updated and the change is saved, nothing else on the page moved.'), []],
    ['同一页反复看，一点没变', s => use(s, 'mcp__browser__snapshot', { tab: 'main' }, 'page: same page, same list, same buttons. '.repeat(4)), [5, 9]],
    ['被停掉的不算', s => use(s, 'pwsh', TEST, 'Error: tool call aborted before dispatch', { bad: true, code: 'ABORTED_BEFORE_DISPATCH' }), []],
  ])('%s', (_, make, at) => { expect(run(make)).toEqual(at) })
})

describe('抓住以后', () => {
  async function rig() {
    const h = fakeHost(root), agents = new Map<string, any>(), logged: any[] = [], signal = new AbortController().signal
    const agent = (id: string, header: object, events: any[]) => { const a = { id, ctx: {}, status: 'running', inbox: { nextStep: [], nextTurn: [] }, session: { id, header, snapshotEvents: () => events } }; agents.set(id, a); return a }
    agent('coord', {}, []); const branch = agent('sb', { origin: 'subagent', parentSession: 'coord' }, [{ type: 'system/message', data: {} }]), kid = agent('k1', { origin: 'subagent', parentSession: 'sb' }, logged)
    const ctx = { ...h.ctx, agents: { get: (id: string) => agents.get(id), list: () => agents.values() }, subagents: { ...h.ctx.subagents, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }) } } as any
    const s = new ThreadsService(ctx, { ...config }, h.projects, h.threads), { preStep } = hooksFor(ctx, s)
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, worktreePath: root, kidsOut: [{ id: 'k1', name: 'branch-1/k1' }] })
    let at = 0
    /** 帮手的一步：先记下它上一步做了什么，再看这一步开始前插件怎么说 */
    const step = async (did: any[] = [], messages: any[] = []): Promise<string> => { logged.push(...did); const r = await preStep({ agent: kid, signal, turn: 1, step: ++at, messages } as never, async () => ({ kind: 'enter', messages })) as any; return r.kind === 'enter' ? r.messages.map(textOf).join('\n') : r.kind }
    const spin = async (times: number): Promise<string[]> => { const out: string[] = []; for (let i = 0; i < times; i++) out.push(await step(use(at + 1, 'pwsh', TEST, FAIL))); return out }
    await step([], [{ id: 'task', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '把测试修好' }] }])
    return { s, h, kid, branch, step, spin, signal, logged }
  }

  it('先提醒一次，写明在反复做什么；还那样就收走工具让它收尾；还不写最后的回答才结束；分支知道它卡在哪，报错的字不带', async () => {
    const x = await rig(), said = await x.spin(9), told = said.map((text, i) => text ? i + 1 : 0).filter(Boolean)
    expect(told).toEqual([5, 9]); expect(said[4]).toMatch(/4 步没看到任何新东西.*「命令 npm test」（4 次）/s); expect(said[8]).toContain('只写最后的回答'); expect(x.s.kidStuck.refuses(x.kid as never)).toContain('工具已经收走了')
    expect(await x.step(use(99, 'pwsh', TEST, '没做', { bad: true }))).toContain('只写最后的回答'); expect(await x.step(use(100, 'pwsh', TEST, '没做', { bad: true }))).toBe('reject')
    x.s.kidResults.working(x.branch as never, x.signal); const notes: unknown[] = []; vi.spyOn(x.s, 'leaveNote').mockImplementation((_, note) => { notes.push(note) })
    await x.s.kidResults.news({ kind: 'settled', branchId: 't', kidId: 'k1', agent: x.kid as never, stopReason: 'refusal' }); x.s.kidResults.working(x.branch as never, x.signal)
    const line = notes.map(textOf).join('\n'); expect(line).toMatch(/branch-1\/k1：原地打转，插件让它收尾了.*8 步没有看到任何新东西.*「命令 npm test」.*收走工具以后还不写最后的回答，插件结束了它/s); expect(line).toContain('不要照原样再派一个'); expect(line).not.toContain('received 4')
  })

  it('有了进展就不算了；用户中途改了要求、有人又跟它说了话，从头看，收走的工具还给它；压缩过对话，重看一遍不算打转', async () => {
    const x = await rig(); await x.spin(5); for (let i = 0; i < 4; i++) await x.step(use(50 + i, 'read', { file_path: `n${i}.ts` }, `new ${i} `.repeat(40)))
    expect((await x.spin(3)).join('')).toBe(''); expect((await x.spin(1)).join('')).toContain('4 步没看到')
    await x.spin(4); expect(x.s.kidStuck.refuses(x.kid as never)).not.toBe(''); x.s.kidStuck.fresh('k1'); expect(x.s.kidStuck.refuses(x.kid as never)).toBe(''); expect((await x.spin(3)).join('')).toBe('')
    const read = (s: number) => use(s, 'read', { file_path: 'big.ts' }, 'same '.repeat(40)); await x.step(read(200)); for (let i = 0; i < 8; i++) expect(await x.step([{ type: 'compaction/end', data: {} }, ...read(201 + i)])).toBe('')
  })

  it('不是帮手的不看；看的时候出了错，这一步照常放行', async () => {
    const x = await rig(); expect(x.s.kidStuck.step(x.branch as never, [])).toEqual({}); vi.spyOn(x.s, 'agentEvents').mockImplementation(() => { throw new Error('读不到') }); expect(x.s.kidStuck.step(x.kid as never, [])).toEqual({})
  })
})
