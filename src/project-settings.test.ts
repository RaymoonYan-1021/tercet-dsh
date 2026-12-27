/** 「项目设置」：图标和颜色、中控的思考强度（只有这里能调）、分支默认模型（盖过全局的，盖不过点名的）；项目指令改了，中控和分支都看得到。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { coordinatorEffort, resolveLevel } from './orchestrate.js'
import { ICON_COLORS } from './project-settings.js'
import { registerRoutes } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'ds', defaultModel: 'flash', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const efforts = (...ids: string[]) => ({ efforts: ids.map(id => ({ id, name: id })) })
const groups = [
  { id: 'ds', name: 'DS', models: [{ id: 'flash', name: 'Flash', reasoning: efforts('off', 'low', 'high', 'max') }, { id: 'plain', name: 'Plain' }] },
  { id: 'cl', name: 'CL', models: [{ id: 'big', name: 'Big', reasoning: efforts('low', 'medium', 'high') }] },
]
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-settings-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

async function setup() {
  const h = fakeHost(root), tools = new Map<string, any>(), routes = new Map<string, (r: Request) => Promise<Response>>(), sent: string[] = []
  let model = { provider: 'ds', model: 'flash', reasoningEffort: 'high' }, message = 0
  const events: unknown[] = []
  const agents: Record<string, any> = { coord: { id: 'coord', ctx: {}, status: 'idle', session: { id: 'coord', header: {}, snapshotEvents: () => events }, model: { current: () => model, select: (m: typeof model) => { model = { ...m }; sent.push(m.reasoningEffort ?? '') } } } }
  const ctx = {
    ...h.ctx, agents: { get: (id: string) => agents[id] }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    get: (name: string) => name === 'modelController' ? { catalog: async () => ({ routableProviders: ['ds', 'cl'], groups }) } : undefined,
    subagents: { ...h.ctx.subagents, startActivation: async (a: any) => ({ childId: a.childId, name: a.name, result: new Promise(() => undefined), dispose: async () => undefined }) },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  ;(s as any).branchExists = async () => false
  registerCoordinatorTools(ctx as never, s)
  registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, s)
  await h.projects.put('p', { id: 'p', name: '演示', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8 })
  const call = async (path: string, body?: unknown): Promise<any> => (await routes.get('/api/tercet-dsh/' + path.split('?')[0])!(new Request('http://x/api/tercet-dsh/' + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }))).json()
  const save = (patch: Record<string, unknown>) => call('project-settings', { projectId: 'p', ...patch })
  /** 中控照用户刚说的话开一个只调查的分支，返回它用的模型和强度。 */
  const open = async (title: string, more: Record<string, unknown> = {}) => {
    const quote = '新开一个分支查' + title; events.push({ type: 'user/message', data: { id: 'm' + ++message, source: { kind: 'user', rpcId: 'r' + message }, content: [{ type: 'text', text: quote }] } })
    const said = String(await tools.get('thread_create').execute({ title, goal: '查 ' + title, done: ['查清了'], kind: 'research', quote, ...more }, { agent: agents.coord, signal: new AbortController().signal }))
    const t = s.threadsOf('p').find(x => x.title === title) as ThreadRecord | undefined
    return t ? `${t.provider}/${t.model}/${t.reasoningEffort}` : said
  }
  return { h, s, agents, sent, call, save, open, now: () => model, use: (m: typeof model) => { model = m } }
}

describe('分支默认模型', () => {
  it('挑模型的先后：项目自己定的，盖过全局按难易定的，再是默认；项目定的在这台电脑上没有了就当没定', () => {
    const d = [{ provider: 'ds', model: 'flash' }], tiers = { hard: { provider: 'ds', model: 'plain' } }, own = { provider: 'cl', model: 'big' }
    expect(resolveLevel('hard', groups, tiers, d).model).toBe('plain')
    expect(resolveLevel('hard', groups, tiers, d, 'high', own)).toEqual({ provider: 'cl', model: 'big', reasoningEffort: 'high' })
    expect(resolveLevel('light', groups, tiers, d, 'high', own).reasoningEffort).toBe('low') // 没定强度的照样按难易
    expect(resolveLevel('light', groups, tiers, d, 'high', { ...own, reasoningEffort: 'medium' }).reasoningEffort).toBe('medium')
    expect(resolveLevel('hard', groups, tiers, d, 'high', { provider: 'gone', model: 'x' }).model).toBe('plain')
    expect(resolveLevel('light', [], {}, d, 'high', own).model).toBe('big') // 清单一时读不到
  })

  it('没点名的新分支用项目定的，点名的用点名的；清掉以后回到原来', async () => {
    const x = await setup()
    x.s.tiers = { light: { provider: 'ds', model: 'plain' } }
    expect(await x.open('甲', { level: 'light' })).toBe('ds/plain/')
    expect((await x.save({ branchModel: { provider: 'cl', model: 'big', reasoningEffort: 'medium' } })).branchModel).toEqual({ provider: 'cl', model: 'big', reasoningEffort: 'medium' })
    expect(await x.open('乙', { level: 'light' })).toBe('cl/big/medium')
    expect(await x.open('丙', { level: 'light', provider: 'ds', model: 'flash', reasoningEffort: 'max' })).toBe('ds/flash/max')
    await x.save({ branchModel: { provider: 'cl', model: 'big' } })
    expect(await x.open('丁', { level: 'hard' })).toBe('cl/big/high')
    await x.save({ branchModel: null })
    expect(x.h.projects.get('p')).not.toHaveProperty('branchModel')
    expect(await x.open('戊', { level: 'light' })).toBe('ds/plain/')
  })
})

describe('中控的思考强度', () => {
  it('没选就是最低一档；选了的，模型有这一档才用；从不完全关掉思考', () => {
    expect(coordinatorEffort(['off', 'low', 'high'])).toBe('low')
    expect(coordinatorEffort(['off', 'low', 'high'], 'high')).toBe('high')
    expect(coordinatorEffort(['low', 'medium'], 'high')).toBe('low')
    expect(coordinatorEffort(['off', 'low'], 'off')).toBe('low')
  })

  it('选了当场换上；换了模型、重开了对话都还是它；新模型没有这一档就先用最低，换回来又是它；选回最低等于没选', async () => {
    const x = await setup()
    await x.s.steadyCoordinator(x.agents.coord)
    expect(x.now().reasoningEffort).toBe('low')
    expect((await x.save({ coordinatorEffort: 'max' })).coordinator).toMatchObject({ effort: 'max', lowest: 'low', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] })
    expect(x.now()).toEqual({ provider: 'ds', model: 'flash', reasoningEffort: 'max' })
    const times = x.sent.length
    await x.s.steadyCoordinator(x.agents.coord); expect(x.sent).toHaveLength(times) // 对过的不重复设
    await x.s.setCoordinatorModel(x.h.projects.get('p'), 'cl', 'big'); expect(x.now()).toEqual({ provider: 'cl', model: 'big', reasoningEffort: 'low' })
    await x.s.setCoordinatorModel(x.h.projects.get('p'), 'ds', 'flash'); expect(x.now().reasoningEffort).toBe('max')
    x.agents.coord = { ...x.agents.coord }; x.use({ provider: 'ds', model: 'flash', reasoningEffort: 'high' }) // DSH 重开，换了一个 Agent
    await x.s.steadyBeforeWork(x.agents.coord); expect(x.now().reasoningEffort).toBe('max')
    await x.save({ coordinatorEffort: 'low' })
    expect(x.now().reasoningEffort).toBe('low'); expect(x.h.projects.get('p')).not.toHaveProperty('coordinatorEffort')
  })
})

describe('项目设置的接口', () => {
  it('不认识的都拒绝，有一样不对就什么都不改；没提到的不动', async () => {
    const x = await setup()
    await x.save({ icon: 'blocks' })
    for (const bad of [{ icon: '../x' }, { iconColor: 'mauve' }, { iconColor: '#ff0000' }, { coordinatorEffort: 'off' }, { coordinatorEffort: 'huge' }, { branchModel: { provider: 'cl', model: 'nope' } }, { branchModel: { provider: 'cl', model: 'big', reasoningEffort: 'max' } }, { branchModel: {} }]) {
      expect(await x.save({ icon: 'spark', ...bad }), JSON.stringify(bad)).toMatchObject({ ok: false, error: expect.any(String) })
    }
    expect(x.h.projects.get('p')).toMatchObject({ icon: 'blocks' }); expect(Object.keys(x.h.projects.get('p'))).not.toContain('branchModel')
    expect(await x.call('project-settings', { projectId: 'nope', icon: 'blocks' })).toMatchObject({ ok: false })
    expect((await x.call('events')).projects).toMatchObject([{ id: 'p', name: '演示', icon: 'blocks' }])
    await x.save({ icon: '' }); expect(x.h.projects.get('p')).not.toHaveProperty('icon')
  })

  it('图标的颜色：九个里的一个，和图标分开存；取图标的地方都一起带上；没选过的、选回不上色的，登记里没有这一项', async () => {
    const x = await setup(), cards = async () => (await x.call('projects')).projects[0], rows = async () => (await x.call('events')).projects[0]
    expect((await x.call('project-settings?project=p')).iconColor).toBe('')
    for (const seen of [await cards(), await rows()]) expect(seen).not.toHaveProperty('iconColor')
    expect(ICON_COLORS).toHaveLength(9)
    for (const iconColor of ICON_COLORS) expect(await x.save({ iconColor })).toMatchObject({ ok: true, icon: '', iconColor })
    // 接着只改图标：颜色还在；两样一起送也行
    await x.save({ icon: 'blocks' }); expect(x.h.projects.get('p')).toMatchObject({ icon: 'blocks', iconColor: 'pink' })
    await x.save({ icon: 'spark', iconColor: 'teal' })
    for (const seen of [await cards(), await rows()]) expect(seen).toMatchObject({ icon: 'spark', iconColor: 'teal' })
    await x.save({ icon: '', iconColor: '' })
    for (const seen of [x.h.projects.get('p'), await cards(), await rows()]) { expect(seen).not.toHaveProperty('icon'); expect(seen).not.toHaveProperty('iconColor') }
  })

  it('项目指令走原来那个接口：别的几栏不动，中控和分支看到的都是新的', async () => {
    const x = await setup()
    await x.h.projects.update('p', (p: any) => ({ ...p, checkCommand: 'pnpm test', protectedPaths: ['a.txt'] }))
    await x.h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: '', createdAt: '', usedTokens: 0, budgetTokens: 10 })
    expect(await x.call('instructions', { session: 'coord', text: '- 注释用中文写' })).toMatchObject({ ok: true })
    expect((await x.call('project-settings?project=p')).instructions).toBe('- 注释用中文写')
    for (const words of [x.s.coordinatorInstructions('coord'), x.s.instructionsSection('sb')]) expect(words).toContain('注释用中文写')
    expect(x.h.projects.get('p')).toMatchObject({ checkCommand: 'pnpm test', protectedPaths: ['a.txt'] })
  })
})
