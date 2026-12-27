/** 子 Agent 单独用哪个模型：在「项目设置」里选；新派的从头一步起就用它，叫回来的不换；用不了就和分支一样，不耽误派。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KidModel } from './kid-model.js'
import { log } from './log.js'
import { registerRoutes } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'ds', defaultModel: 'pro', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const efforts = (...ids: string[]) => ({ efforts: ids.map(id => ({ id, name: id })) })
const groups = [{ id: 'ds', name: 'DS', models: [{ id: 'pro', name: 'Pro', reasoning: efforts('low', 'high') }, { id: 'plain', name: 'Plain' }] }, { id: 'cl', name: 'CL', models: [{ id: 'cheap', name: 'Cheap', reasoning: efforts('low', 'medium') }] }]
const BRANCH = { provider: 'ds', model: 'pro', reasoningEffort: 'high' }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-model-')) })
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

async function setup() {
  const h = fakeHost(root), on = new Map<string, Array<(x: any) => unknown>>(), routes = new Map<string, any>(), warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
  /** DSH 的模型那一头，照 0.4.0 的样子：清单里有没有、这个模型有哪几档 */
  const find = (p: string, m: string) => groups.find(g => g.id === p)?.models.find(x => x.id === m)
  const llm: Record<string, any> = { isModelInCatalog: async (p: string, m: string) => find(p, m) !== undefined, resolveModelInfo: async (p: string, m: string) => ({ reasoning: find(p, m)?.reasoning }) }
  const services: Record<string, unknown> = { llm, modelController: { catalog: async () => ({ routableProviders: groups.map(g => g.id), groups }) } }
  const ctx: any = {
    ...h.ctx, get: (name: string) => services[name], effect: (run: () => unknown) => { run() }, on: (name: string, fn: (x: any) => unknown) => { on.set(name, [...on.get(name) ?? [], fn]); return () => undefined },
    connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } }, inject: (_: unknown, fn: (c: unknown) => void) => { fn(ctx) },
  }
  const live = new Map<string, any>(); ctx.agents = { get: (id: string) => live.get(id), list: () => live.values() }
  const s = new ThreadsService(ctx, config, h.projects, h.threads)
  registerRoutes(ctx, s, {} as never)
  for (const id of ['p', 'q']) {
    await h.projects.put(id, { id, name: id, liveFolder: root, workRepo: root, coordinatorSessionId: 'c' + id, maxRunning: 8 })
    await h.threads.put('t' + id, { ...BRANCH, id: 't' + id, projectId: id, name: 'branch-' + id, title: id, sessionId: 's' + id, status: 'working', goal: 'g', writeScopes: [], updatedAt: '', createdAt: '', usedTokens: 0 })
  }
  s.kids.attach(); new KidModel(s, a => String((a.session.header as any).agentPreset ?? ''), 30).attach()
  const call = async (path: string, body?: unknown): Promise<any> => (await routes.get('/api/tercet-dsh/' + path.split('?')[0])(new Request('http://x/api/tercet-dsh/' + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }))).json()
  let n = 0
  /** DSH 建好一个对话，说一声“建好了”，等着；返回它开工时用的模型。 */
  const made = async (o: { parent?: string; preset?: string; source?: string; signal?: AbortSignal; silent?: boolean; odd?: boolean } = {}) => {
    let now: any = BRANCH; const id = 'k' + ++n, parent = o.parent ?? 'sp'
    const agent = { id, ctx: {}, session: { id, header: { origin: 'subagent', parentSession: parent, agentPreset: o.preset ?? 'thread-kid' }, snapshotEvents: () => [] }, model: o.odd ? {} : { current: () => now, select: (m: unknown) => { now = m } } }
    live.set(id, agent)
    if (!o.silent) for (const fn of on.get('agent/created') ?? []) expect(await fn({ agent, source: o.source ?? 'startup', ...o.signal ? { signal: o.signal } : {} })).toBeUndefined()
    for (const fn of on.get('subagent/start') ?? []) fn({ id, parentSessionId: parent })
    return now
  }
  return { h, llm, services, warned, made, view: () => call('project-settings?project=p'), save: (patch: Record<string, unknown>) => call('project-settings', { projectId: 'p', ...patch }) }
}
const CHEAP = { provider: 'cl', model: 'cheap' }

describe('在「项目设置」里选', () => {
  it('没选过是空的；选了、换强度、改回去都记得住，和分支默认模型各记各的；没有的模型、没有的强度不收，一起改的也不动', async () => {
    const x = await setup()
    expect((await x.view()).kidModel).toBeNull(); expect(x.h.projects.get('p')).not.toHaveProperty('kidModel')
    expect((await x.save({ kidModel: CHEAP })).kidModel).toEqual(CHEAP)
    expect((await x.save({ kidModel: { ...CHEAP, reasoningEffort: 'medium' } }))).toMatchObject({ kidModel: { ...CHEAP, reasoningEffort: 'medium' }, branchModel: null })
    for (const bad of [{ provider: 'cl', model: 'nope' }, { ...CHEAP, reasoningEffort: 'high' }, {}]) expect(await x.save({ icon: 'spark', kidModel: bad }), JSON.stringify(bad)).toMatchObject({ ok: false })
    expect(x.h.projects.get('p')).toMatchObject({ kidModel: { ...CHEAP, reasoningEffort: 'medium' } }); expect(x.h.projects.get('p')).not.toHaveProperty('icon')
    await x.save({ branchModel: CHEAP }); await x.save({ kidModel: null })
    expect(x.h.projects.get('p')).not.toHaveProperty('kidModel'); expect(x.h.projects.get('p').branchModel).toEqual(CHEAP)
  })
})

describe('新派的子 Agent', () => {
  it('没选过和分支一样；选了，建好的那一下就换上；只管这个项目的', async () => {
    const x = await setup()
    expect(await x.made()).toEqual(BRANCH)
    await x.save({ kidModel: { ...CHEAP, reasoningEffort: 'low' } })
    expect(await x.made()).toEqual({ ...CHEAP, reasoningEffort: 'low' })
    expect(await x.made({ parent: 'sq' })).toEqual(BRANCH)
    // 没选强度：不带着分支的那一档，由 DSH 用这个模型默认的
    await x.save({ kidModel: CHEAP }); expect(await x.made()).toEqual(CHEAP)
    expect(x.warned).not.toHaveBeenCalled()
  })

  it('叫回来接着做的不换；分支自己、普通对话派的、别的模式的子 Agent 不碰', async () => {
    const x = await setup(); await x.save({ kidModel: CHEAP })
    for (const other of [{ source: 'resume' }, { parent: 'cp', preset: 'thread-worker' }, { parent: 'someone' }, { preset: 'default' }]) expect(await x.made(other), JSON.stringify(other)).toEqual(BRANCH)
    expect(x.warned).not.toHaveBeenCalled()
  })

  it('选的现在用不了、DSH 换了接口、问了半天没回话：照样派得出去，和分支一样，记一条日志', async () => {
    const x = await setup(); await x.save({ kidModel: CHEAP })
    const { llm } = x, usual = { ...llm }, same = async (what: string, o = {}) => { x.warned.mockClear(); expect(await x.made(o), what).toEqual(BRANCH); expect(x.warned.mock.calls.length, what).toBe(1) }
    llm.isModelInCatalog = async () => false; await same('不在清单里了')
    llm.isModelInCatalog = async () => { throw new Error('没登录') }; await same('问的时候出错')
    llm.isModelInCatalog = () => new Promise(() => undefined); await same('不回话')
    Object.assign(llm, usual); await same('不认识的来头', { source: 'reborn' }); await same('换不了模型', { odd: true }); await same('没有“建好了”这个通知', { silent: true })
    delete x.services.llm; await same('没有模型服务')
  })

  it('模型还在、选的那一档没了：用它默认的一档；还没换上就被停下的不再动它', async () => {
    const x = await setup(); await x.save({ kidModel: { ...CHEAP, reasoningEffort: 'medium' } })
    x.llm.resolveModelInfo = async () => ({ reasoning: efforts('low') }); expect(await x.made()).toEqual(CHEAP); expect(x.warned).toHaveBeenCalledTimes(1)
    expect(await x.made({ signal: AbortSignal.abort() })).toEqual(BRANCH)
  })
})
