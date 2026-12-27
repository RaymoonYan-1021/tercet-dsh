/** 分支派出去的帮手：认不认得出、数得对不对、停不停得下、来去的通知；开工和写入两道关口拿它当分支的一部分，对别人一点不松。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { forKid } from './guard.js'
import { apply } from './index.js'
import { Kids, LIMIT_WHEN_UNKNOWN, type KidNews } from './kids.js'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import type { HostAgent, ThreadRecord } from './types.js'

const top = mkdtempSync(join(tmpdir(), 'tercet-dsh-kids-'))
afterAll(() => rmSync(top, { recursive: true, force: true }))
const agent = (id: string, header: Record<string, unknown> = {}, more: Record<string, unknown> = {}): any => ({ id, ctx: {}, status: 'running', session: { id, header, snapshotEvents: () => [] }, ...more })
const kidOf = (parent: string, id: string, cwd = 'W', more: Record<string, unknown> = {}) => agent(id, { cwd, origin: 'subagent', parentSession: parent, delegationDepth: 2, agentPreset: 'thread-kid' }, more)

describe('认、数、停', () => {
  const branches = [{ id: 't1', name: 'branch-1', sessionId: 's1' }, { id: 't2', name: 'branch-2', sessionId: 's2' }] as ThreadRecord[]
  function setup(live: HostAgent[], subagents: Record<string, unknown> = {}) {
    const on: Record<string, (info: unknown) => void> = {}, ctx: any = { on: (name: string, fn: (info: unknown) => void) => { on[name] = fn; return () => undefined }, agents: { get: (id: string) => live.find(a => a.id === id), list: () => live.values() }, subagents }
    return { ctx, on, kids: new Kids(ctx, id => branches.find(b => b.sessionId === id)) }
  }
  it('只有上级是分支的子 Agent 才是帮手；分支、中控、普通对话、从分支岔出去的旁聊、别处的子 Agent 都不是', () => {
    const { kids } = setup([]) // 分支的 Agent 这会儿不在内存里也认得出
    expect(kids.branchOf(kidOf('s1', 'k'))?.id).toBe('t1')
    for (const a of [agent('s1', { origin: 'subagent', parentSession: 'coord' }), agent('coord', { cwd: 'W' }), agent('chat'), agent('side', { origin: 'side', parentSession: 's1' }), agent('fork', { parentSession: 's1' }), kidOf('chat', 'x'), { id: 'odd', ctx: {}, session: {} } as any]) expect(kids.branchOf(a), a.id).toBeUndefined()
  })
  it('只停这一个分支的；收件箱一起清，不然它占着名额不走；有一个停不下来，别的照样停', () => {
    const stopped: unknown[] = [], cleared: string[] = [], box = (id: string) => ({ inbox: { clear: () => { cleared.push(id) } } })
    const live = [agent('s1', { origin: 'subagent', parentSession: 'coord' }), kidOf('s1', 'a', 'W', box('a')), kidOf('s1', 'bad'), kidOf('s1', 'b', 'W', { status: 'idle', ...box('b') }), kidOf('s2', 'other')]
    const { kids } = setup(live, { interrupt: (id: string, who: unknown) => { if (id === 'bad') throw new Error('正在收'); stopped.push([id, who]) } })
    expect(kids.alive(branches[0]).map(a => a.id)).toEqual(['a', 'bad', 'b'])
    expect(kids.stopAll(branches[0])).toBe(2)
    expect(stopped).toEqual([['a', { kind: 'user' }], ['b', { kind: 'user' }]]); expect(cleared).toEqual(['a', 'b'])
  })
  it('名额每次现问 DSH，不认死 8；问不到占了几个就只说上限，DSH 什么都不说才用 8', () => {
    let limit = 12
    const host = { capacityOf: (a: HostAgent) => { if (a.id === 'gone') throw new Error('UNAUTHORIZED'); return { running: 3, limit } }, get maxActiveSubagents() { return limit } }
    const { kids } = setup([], host)
    expect(kids.slots(agent('s1'))).toEqual({ running: 3, limit: 12 }); limit = 20
    expect(kids.slots(agent('s1'))).toEqual({ running: 3, limit: 20 }); expect(kids.slots(agent('gone'))).toEqual({ limit: 20 })
    expect(setup([]).kids.slots(agent('s1'))).toEqual({ limit: LIMIT_WHEN_UNKNOWN })
  })
  it('来了、走了各说一次，走的时候对话记录还在；别的子 Agent 不说；听的人出错不连累别人', async () => {
    const live: HostAgent[] = [kidOf('s1', 'k'), agent('s1', { origin: 'subagent', parentSession: 'coord' })], { kids, on } = setup(live), heard: KidNews[] = []
    kids.attach(); kids.onNews(() => { throw new Error('听的人坏了') }); kids.onNews(async () => { throw new Error('晚一点才坏') }); const off = kids.onNews(n => { heard.push(n) })
    on['subagent/start']({ id: 's1', parentSessionId: 'coord' }); on['subagent/start']({ id: 'k', parentSessionId: 's1' })
    const kid = live.shift()
    on['subagent/end']({ id: 'k', parentSessionId: 's1', stopReason: 'aborted' }); on['subagent/end']({ id: 's1', parentSessionId: 'coord', stopReason: 'completed' })
    expect(heard).toEqual([{ kind: 'started', branchId: 't1', kidId: 'k', agent: kid }, { kind: 'settled', branchId: 't1', kidId: 'k', agent: kid, stopReason: 'aborted' }])
    off(); on['subagent/start']({ id: 'k2', parentSessionId: 's2' }); expect(heard).toHaveLength(2)
    await new Promise(done => setTimeout(done, 5)); log.reset()
  })
})

describe('接在 DSH 上：开工和写入两道关口', () => {
  async function plugin() {
    const work = mkdtempSync(join(top, 'w-')), copy = join(work, '.agents', 'worktrees', 'thread', 'branch-1'), live = mkdtempSync(join(top, 'live-'))
    mkdirSync(copy, { recursive: true })
    const h = fakeHost(work), on: Record<string, (...a: any[]) => any> = {}, stops: Array<() => unknown> = [], agents: Record<string, any> = { coord: agent('coord', { cwd: work }) }
    let service!: ThreadsService
    const ctx: any = {
      ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { on[name] = fn; return () => undefined }, effect: (fn: () => () => unknown) => { stops.push(fn()) }, inject: () => undefined,
      provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
      get: (name: string) => name === 'agentPresets' ? { presetForSession: (s: any) => s.header.agentPreset ?? null } : name === 'workingDirectory' ? { get: () => copy } : undefined,
      agents: { get: (id: string) => agents[id], list: () => Object.values(agents) },
      storageDomain: { open: async (spec: { name: string }) => { const meta = new MemoryTable<any>(); return { table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? h.projects : h.threads, close: async () => undefined } } },
    }
    await apply(ctx, { isolation: true })
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: live, workRepo: work, coordinatorSessionId: 'coord', maxRunning: 3, protectedPaths: ['docs/keep.txt'] })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 's1', status: 'working', goal: 'g', worktreePath: copy, writeScopes: ['src'], updatedAt: 'x', createdAt: 'x', usedTokens: 0 })
    const said = { id: 'm', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '改 src/a.txt' }] }
    return {
      h, service, work, live, copy, running: () => { agents.s1 = agent('s1', { cwd: work, origin: 'subagent', parentSession: 'coord' }) }, close: async () => { for (const stop of stops) await stop?.() },
      step: (a: any) => on['agent/pre-step']({ agent: a, signal: new AbortController().signal, turn: 1, step: 1, messages: [said] }, async () => ({ kind: 'enter', messages: [said] })),
      use: (a: any, name: string, args: Record<string, unknown>) => on['tools/pre-execute']({ name, arguments: args, agent: a }, async () => ({ kind: 'allow' })),
    }
  }
  it('分支正干着，帮手能开工；上级不是分支的、岔出去的旁聊，照旧当成第二个讨论串不放行；登记读不出来时帮手也停住', async () => {
    const x = await plugin()
    x.running()
    try {
      expect(await x.step(kidOf('s1', 'k', x.work))).toMatchObject({ kind: 'enter' })
      for (const a of [kidOf('nobody', 'lost', x.work), agent('side', { cwd: x.work, origin: 'side', parentSession: 's1' }), agent('chat', { cwd: x.work })]) expect(await x.step(a), a.id).toEqual({ kind: 'reject' })
      ;(x.service as any).threadOfSession = () => { throw new Error('存储坏了') }
      expect(await x.step(kidOf('s1', 'k', x.work))).toEqual({ kind: 'reject' })
    } finally { await x.close(); log.reset() }
  })
  it('帮手的读写和命令照分支的规矩：副本里能写，副本外、不许动的、危险的命令都拦，话里说清交回给分支；找不到分支的帮手什么都写不了', async () => {
    const x = await plugin()
    try {
      const kid = kidOf('s1', 'k', x.work), ok = { kind: 'allow' }
      for (const [name, args] of [['read', { file_path: 'src/a.txt' }], ['write', { file_path: 'src/a.txt' }], ['edit', { file_path: join(x.copy, 'docs', 'other.txt') }], ['pwsh', { command: 'Set-Content src/b.txt 1; git status' }]] as const) expect(await x.use(kid, name, args), name).toEqual(ok)
      for (const [name, args] of [['write', { file_path: join(x.live, 'a.txt') }], ['write', { file_path: join(x.work, 'a.txt') }], ['edit', { file_path: 'docs/keep.txt' }], ['pwsh', { command: 'git push origin main' }], ['pwsh', { command: `cat "${x.live}\\a"` }], ['pwsh', { command: 'winget install x' }], ['enter_worktree', { name: 'x' }], ['cua_run_code', {}]] as const) {
        const got = await x.use(kid, name, args); expect(got, JSON.stringify(args)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('交给派你的分支') }); expect(got.reason).not.toContain('thread_')
        expect((await x.use(agent('s1', { cwd: x.work, origin: 'subagent', parentSession: 'coord', agentPreset: 'thread-worker' }), name, args)).reason, '分支自己的话不变').not.toContain('帮手')
      }
      for (const [name, args] of [['write', { file_path: 'src/a.txt' }], ['pwsh', { command: 'ls' }]] as const) expect(await x.use(kidOf('nobody', 'lost', x.work), name, args), name).toMatchObject({ kind: 'deny' })
      await x.h.threads.put('t', { ...x.h.threads.get('t'), kind: 'research' }); expect(await x.use(kid, 'write', { file_path: 'src/a.txt' })).toMatchObject({ kind: 'deny' }) // 分支只调查，帮手也只能看
    } finally { await x.close(); log.reset() }
  })
  it('刚问了用户、刚标成已完成的分支不能再派帮手（这一轮马上结束，没有人等它们）；用户让派的平时照旧放行；帮手不受影响', async () => {
    const x = await plugin()
    try {
      const branch = agent('s1', { cwd: x.work, origin: 'subagent', parentSession: 'coord', agentPreset: 'thread-worker' }), send = () => x.use(branch, 'subagent', { description: 'd', prompt: 'p' })
      // 用户让不让派是另一道关（may-dispatch.test.ts），这里只看“这一轮马上结束”这一条
      x.service.mayDispatch = (() => ({ ok: true })) as never
      expect(await send()).toEqual({ kind: 'allow' })
      x.service.justAsked.add('s1'); expect(await send()).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/^没派：/) }); expect(await x.use(branch, 'read', { file_path: 'src/a.txt' })).toEqual({ kind: 'allow' })
      x.service.justAsked.clear(); await x.h.threads.put('t', { ...x.h.threads.get('t'), status: 'resolved' }); expect(await send()).toMatchObject({ kind: 'deny' })
    } finally { await x.close(); log.reset() }
  })
  it('放行的原样放行；叫它用分支的工具的那半句去掉，别的话留着', () => {
    expect(forKid({ kind: 'allow' })).toEqual({ kind: 'allow' })
    const said = (reason: string) => (forKid({ kind: 'deny', reason }) as { reason: string }).reason.split('。你是分支')[0]
    expect(said('写入守门：用户说了不许动 a.txt。换个办法；非动不可就用 thread_ask_user 问用户')).toBe('写入守门：用户说了不许动 a.txt。换个办法')
    expect(said('写入守门：这个分支只调查、不改文件：查清楚后用 thread_report 交结论')).toBe('写入守门：这个分支只调查、不改文件')
    expect(said('写入守门：不能写 C:\\x\\thread_done.txt')).toContain('不能写')
  })
})

describe('模式', () => {
  const read = (name: string) => readFileSync(join(import.meta.dirname, '..', 'presets', name + '.patch.yml'), 'utf8'), mounts = (yml: string) => [...yml.matchAll(/^\s+name: '?((?:@deepseek-ai|tercet-dsh)\/[\w/-]+)/gm)].map(m => m[1])
  it('只有分支有派帮手的工具，派出去的是帮手的模式，只能派一层；没有这个包就只少这一样', () => {
    expect(mounts(read('worker')).filter(n => n.includes('subagent'))).toEqual(['@deepseek-ai/dsh-tool-subagent'])
    expect(read('worker')).toMatch(/dsh-tool-subagent'\n\s+disabled: !!js .*dsh-tool-subagent\/package\.json[\s\S]*?agentPreset: thread-kid\n\s+maxDepth: 2 /)
    for (const other of ['coordinator', 'kid']) expect(mounts(read(other)).filter(n => n.includes('subagent')), other).toEqual([])
  })
  it('帮手只有读、写、跑命令、查资料的零件：本包的工具（交付、问用户、通气、记忆）一个都没有；写的零件和分支一样，不给 apply_patch', () => {
    const kid = read('kid')
    expect(mounts(kid).map(n => n.replace('@deepseek-ai/dsh-', ''))).toEqual(['agent-preset', 'persona', 'agent-instructions', 'time-context', 'tool-web', 'skill-filesystem', 'tool-skill', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'compaction-basic', 'command-compact', 'compaction-tool-result-pruner', 'tercet-dsh/preset/kid']) // 最后一个只挂一段用户定的规矩，不装工具（kids-wait.test.ts）
    expect(kid).toContain('applyPatch: false')
    expect(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).dsh.bundle.patch).toContain('./presets/kid.patch.yml')
  })
})
