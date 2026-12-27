/** 派帮手的关口：空位和用户答应的数两样都过才放行，占上的名额每条路上都正好还一次；项目满了，新分支排队等，不算启动失败。规矩本身在 capacity.test.ts、may-dispatch.test.ts。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { log } from './log.js'
import { KID_TOOL, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-gate-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }); log.reset() })

/** 一个中控、一个正在干活的分支。says 是用户答应的个数；帮手什么时候起来、走掉由考题说了算，照 DSH 的先后：清单里先有它，过一会儿才说起来了，再过一会儿才有结果。 */
async function setup(says: number, maxAgents?: number) {
  const h = fakeHost(root), on: Record<string, Array<(...a: any[]) => any>> = {}, given: string[] = [], back: string[] = [], opened: string[] = []
  const agents: Record<string, any> = { coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => [] } }, sb: { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: { origin: 'subagent', parentSession: 'coord' }, snapshotEvents: () => [] } } }
  let refuse = false
  const ctx: any = {
    ...h.ctx, on: (name: string, fn: any) => { (on[name] ??= []).push(fn); return () => undefined }, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) },
    subagents: { ...h.ctx.subagents, maxActiveSubagents: 40, startActivation: async (spec: any) => { if (refuse) throw Object.assign(new Error('subagent limit reached (active child limit: 8)'), { code: 'ACTIVATION_LIMIT_REACHED' }); opened.push(spec.name); agents[spec.childId] = { id: spec.childId, ctx: {}, status: 'running', session: { id: spec.childId, header: { origin: 'subagent', parentSession: 'coord' } } }; return { name: spec.name, childId: spec.childId } } },
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads), now = new Date().toISOString()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3, ...maxAgents ? { maxAgents } : {} })
  const branch = (id: string, more: object) => h.threads.put(id, { id, projectId: 'p', name: 'branch-' + id, title: id, goal: 'g', writeScopes: [], provider: 'p', model: 'm', status: 'queued', updatedAt: now, createdAt: now, usedTokens: 0, ...more })
  await branch('t', { status: 'working', sessionId: 'sb' })
  s.kids.attach(); s.dispatch.attach()
  s.mayDispatch = ((_agent: unknown, id: string) => { if (given.length >= says) return { ok: false, reason: '没派：派够了' }; given.push(id); return { ok: true } }) as never
  s.dispatchFailed = ((_agent: unknown, id: string) => { const i = given.indexOf(id); if (i >= 0) { given.splice(i, 1); back.push(id) } }) as never
  const tell = (event: string, ...a: unknown[]) => Promise.all((on[event] ?? []).map(fn => fn(...a)))
  let n = 0
  const x = {
    h, s, agents, given, back, opened, branch, project: () => h.projects.get('p'), refuse: (yes: boolean) => { refuse = yes },
    ask: (id = 'c' + n++) => ({ id, why: s.dispatch.ask(agents.sb, id) }),
    many: (k: number) => Array.from({ length: k }, () => x.ask()),
    listed: (kid: string) => { agents[kid] = { id: kid, ctx: {}, status: 'running', session: { id: kid, header: { origin: 'subagent', parentSession: 'sb' } } } },
    said: (kid: string) => tell('subagent/start', { id: kid, parentSessionId: 'sb' }),
    result: (id: string, isError = false) => tell('tools/post-execute', { name: KID_TOOL, agent: agents.sb, callId: id }, { isError }, async () => ({ kind: 'accept' })),
    starts: async (id: string) => { x.listed('kid-' + id); await x.said('kid-' + id); await x.result(id) },
    leaves: (id: string) => { delete agents['kid-' + id]; return tell('subagent/end', { id: 'kid-' + id, parentSessionId: 'sb', stopReason: 'completed' }) },
    idle: () => tell('agent/status', { agent: agents.sb, status: 'idle' }),
  }
  return x
}
const yes = (all: Array<{ why: string }>) => all.filter(a => !a.why).length

describe('放行几个', () => {
  it('并排派十个：空位只有七个，就只放行七个；被拒绝的那几次也会报出错，不能把别人占着的还掉', async () => {
    const x = await setup(10), all = x.many(10)
    expect(yes(all)).toBe(7); expect(all[9].why).toMatch(/^没派：这个项目同时最多 8 个/); expect(x.given).toHaveLength(7) // 没空位的不占用户答应的数
    for (const a of all.slice(7)) await x.result(a.id, true)
    expect(x.back).toEqual([]); expect(x.ask().why).not.toBe('')
    for (const a of all.slice(0, 7)) await x.starts(a.id)
    expect(x.ask().why).not.toBe(''); await x.leaves(all[0].id); expect(x.ask().why).toBe('')
  })
  it('用户只答应三个：第四个不放行，占上的空位当场还掉', async () => {
    const x = await setup(3, 16), all = x.many(10)
    expect(yes(all)).toBe(3); expect(all[3].why).toBe('没派：派够了')
    for (const a of all.slice(3)) await x.result(a.id, true)
    expect(x.s.hostLimit.kidsOut('p')).toBe(true)
    for (const a of all.slice(0, 3)) await x.result(a.id, true) // 三个都没起成：两样都还回来
    expect(x.back).toHaveLength(3); expect(x.s.hostLimit.kidsOut('p')).toBe(false); expect(yes(x.many(4))).toBe(3)
  })
  it('起来的那一小会儿不算两遍：清单里已经有它、DSH 还没说起来了的时候，剩下的空位照样派得满', async () => {
    const x = await setup(99), first = x.many(3)
    for (const a of first) x.listed('kid-' + a.id)
    expect(yes(x.many(9))).toBe(4) // 分支 1 + 3 + 4 = 8
    for (const a of first) await x.said('kid-' + a.id)
    expect(x.ask().why).not.toBe('')
    for (const a of first) await x.result(a.id)
    expect(x.ask().why).not.toBe('')
  })
  it('起来了又当场没成的（结果是出错），名额只还一次', async () => {
    const x = await setup(99), [a, ...rest] = x.many(7)
    x.listed('kid-a'); await x.said('kid-a'); delete x.agents['kid-a']; await x.result(a.id, true)
    expect(yes(x.many(5))).toBe(1); expect(x.back).toEqual([a.id]); expect(rest.every(r => !r.why)).toBe(true)
  })
  it('分支一轮结束，没有下文的都还掉；核对时出错一律不放行，占上的也还掉', async () => {
    const x = await setup(99); x.many(7); await x.idle()
    expect(x.back).toHaveLength(7); expect(x.s.hostLimit.kidsOut('p')).toBe(false)
    const may = x.s.mayDispatch; x.s.mayDispatch = (() => { throw new Error('读不出来') }) as never
    expect(x.ask().why).toContain('核对不了'); expect(x.s.hostLimit.kidsOut('p')).toBe(false)
    x.s.mayDispatch = may; expect(yes(x.many(9))).toBe(7)
    expect(x.s.dispatch.ask({ id: 'nobody', ctx: {}, session: { id: 'nobody', header: {} } }, 'z')).toContain('核对不了')
  })
})

describe('新分支要开的时候', () => {
  const signal = new AbortController().signal, open = (x: Awaited<ReturnType<typeof setup>>) => (x.s as any).launchOrQueue(x.project(), x.agents.coord, x.h.threads.get('n'), 'standard', '', signal)
  it('项目满了就排队，不算启动失败，话里说清为什么；有了空位自动开', async () => {
    const x = await setup(99), all = x.many(7); for (const a of all) await x.starts(a.id)
    await x.branch('n', {})
    const r = await open(x); expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/^已排队：这个项目同时最多 8 个 Agent 在干活，现在满了（分支 1 个，它们派出去的 7 个）/) }); expect(x.h.threads.get('n').status).toBe('queued')
    expect(await x.s.launchQueued(x.project(), x.agents.coord)).toEqual([]); expect(x.opened).toEqual([])
    await x.leaves(all[0].id)
    expect(x.ask().why).toContain('新分支在排队') // 空出来的先给新分支
    expect(await x.s.launchQueued(x.project(), x.agents.coord)).toEqual(['branch-n'])
  })
  it('项目暂停着的、要等别的分支的、分支数到顶了的，不用替它们留空位', async () => {
    const x = await setup(99); await x.h.projects.put('p', { ...x.project(), maxRunning: 1 }); await x.branch('n', {})
    expect(yes(x.many(9))).toBe(7); await x.idle()
    await x.h.projects.put('p', { ...x.project(), maxRunning: 3 }); expect(yes(x.many(9))).toBe(6); await x.idle()
    await x.branch('n', { after: ['t'] }); expect(yes(x.many(9))).toBe(7)
  })
  it('问的时候有空位、DSH 却说满了：放回排队再等，不标成失败', async () => {
    const x = await setup(0); await x.branch('n', {}); x.refuse(true)
    expect(await open(x)).toMatchObject({ ok: true, message: expect.stringContaining('已排队') }); expect(x.h.threads.get('n')).toMatchObject({ status: 'queued' }); expect(x.h.threads.get('n').failure).toBeUndefined()
    expect(await x.s.launchQueued(x.project(), x.agents.coord)).toEqual([])
    x.refuse(false); expect(await x.s.launchQueued(x.project(), x.agents.coord)).toEqual(['branch-n'])
  })
})
