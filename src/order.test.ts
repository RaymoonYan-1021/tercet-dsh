/** 左栏里项目的先后：置顶、取消置顶、一格一格地挪到头、新建的排在哪、重启、普通工作区不动。工作区清单照 DSH 的样子造：新建的排最前，insertBefore 没给锚点是最后。 */
import { beforeEach, describe, expect, it } from 'vitest'
import { apply } from './index.js'
import { movedBefore, pinnedFirst } from './order.js'
import { registerRoutes } from './routes.js'
import { ThreadsService } from './service.js'
import { MemoryTable } from './testing/fake-host.js'
import type { HostContext, ThreadProject, ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 1, downloadsDir: '', isolation: true }

let order: string[], writes: string[], changed: () => void
let ctx: HostContext, projects: MemoryTable<ThreadProject>, service: ThreadsService
const registry = {
  list: () => order.map(id => ({ id, path: 'W:\\' + id, sessionIds: [] })),
  resolveByPath: async () => undefined,
  insertBefore: async (id: string, before?: string) => {
    if (!order.includes(id) || (before !== undefined && !order.includes(before))) throw new Error('unknown workspace')
    const next = id === before ? order : movedBefore(order, id, before)
    // 和 DSH 一样：先发通知，清单晚一点才换上
    if (next.join() !== order.join()) { writes.push(id); changed(); await Promise.resolve(); order = next }
    return order
  },
}
/** A、B、C、D 是项目，x、y 是普通工作区。 */
const add = (id: string, more: Partial<ThreadProject> = {}) => projects.put(id, { id, name: id, workRepo: 'W:\\' + id, liveFolder: 'L:\\' + id, coordinatorSessionId: 'c-' + id, maxRunning: 1, createdAt: '', ...more } as ThreadProject)
const pinned = () => [...projects.entries()].filter(([, p]) => p.pinned).map(([id]) => id).sort().join('')

beforeEach(async () => {
  order = ['A', 'x', 'B', 'C', 'y', 'D']; writes = []; changed = () => undefined
  ctx = { get: () => undefined, on: () => () => undefined, effect: () => undefined, agents: { get: () => undefined }, sessions: { get: () => undefined }, workspaceRegistry: registry } as unknown as HostContext
  projects = new MemoryTable<ThreadProject>()
  for (const id of ['A', 'B', 'C', 'D']) await add(id)
  service = new ThreadsService(ctx, config, projects, new MemoryTable<ThreadRecord>())
})

describe('左栏里项目的先后', () => {
  it('只排先后的那两个：置顶的提到前面，别的先后不变；挪到谁前面，不认识的就不动', () => {
    expect(pinnedFirst(['A', 'x', 'B', 'C'], new Set(['C', 'B']))).toEqual(['B', 'C', 'A', 'x'])
    expect(movedBefore(['A', 'B', 'C'], 'C', 'A')).toEqual(['C', 'A', 'B'])
    expect(movedBefore(['A', 'B', 'C'], 'A')).toEqual(['B', 'C', 'A'])
    expect(movedBefore(['A', 'B', 'C'], 'A', '没有')).toEqual(['A', 'B', 'C'])
  })

  it('置顶：排到最前面，后置顶的在上；取消：排到置顶的那几个下面第一个；普通工作区彼此的先后不变', async () => {
    await service.order.setPinned('C', true)
    expect(order.join('')).toBe('CAxByD')
    await service.order.setPinned('D', true)
    expect(order.join('')).toBe('DCAxBy')
    await service.order.setPinned('D', true) // 再点一次不算
    expect([order.join(''), writes.length]).toEqual(['DCAxBy', 2])
    await service.order.setPinned('D', false)
    expect([order.join(''), pinned()]).toEqual(['CDAxBy', 'C'])
    expect('pinned' in projects.get('D')! && projects.get('D')!.pinned).toBeFalsy()
  })

  it('挪：置顶的只在置顶的之间，没置顶的在其余的行之间；到头了就停在边上', async () => {
    await service.order.setPinned('B', true); await service.order.setPinned('A', true) // A B | x C y D
    expect(order.join('')).toBe('ABxCyD')
    await service.order.move('B', 'A'); expect(order.join('')).toBe('BAxCyD')
    await service.order.move('B', 'D'); expect(order.join('')).toBe('ABxCyD') // 想拖到下面去：停在置顶的最后
    await service.order.move('A'); expect(order.join('')).toBe('BAxCyD')
    await service.order.move('D', 'y'); expect(order.join('')).toBe('BAxCDy')
    await service.order.move('D', 'B'); expect(order.join('')).toBe('BADxCy') // 想挪到置顶的上面：停在它们下面
    await service.order.move('D'); expect(order.join('')).toBe('BAxCyD')
    const n = writes.length
    await service.order.move('D'); await service.order.move('B', 'A') // 已经在那儿：不写
    expect(writes.length).toBe(n)
    await expect(service.order.move('D', '没有')).rejects.toThrow('再调一次')
    await expect(service.order.move('没有这个项目')).rejects.toThrow('找不到')
    // 连着按几下不会互相踩
    await Promise.all([service.order.move('D', 'y'), service.order.move('D', 'C'), service.order.move('D', 'x')])
    expect(order.join('')).toBe('BADxCy')
  })

  it('没有置顶的项目：谁也不动；归档着的不算置顶；老版 DSH 改不了先后就说清楚，不记成置顶', async () => {
    await service.order.settle(); expect(writes).toEqual([])
    await add('D', { pinned: true, archived: true })
    await service.order.settle(); expect(writes).toEqual([])
    ;(ctx as any).workspaceRegistry = { list: registry.list }
    await expect(service.order.setPinned('B', true)).rejects.toThrow('改不了左栏的先后')
    expect(projects.get('B')!.pinned).toBeUndefined()
  })

  it('重启、新建项目、在左栏直接拖过以后：置顶的还在最上面，彼此的先后不变，新建的排在它们下面第一个', async () => {
    await service.order.setPinned('B', true); await service.order.setPinned('D', true) // D B | A x C y
    // 重启：登记和工作区清单都是存盘的那一份
    const disposers: Array<() => unknown> = [], heard: Array<(c: unknown) => void> = []
    const host: any = {
      ...ctx, provide: () => () => undefined, inject: () => undefined, tools: { register: () => () => undefined },
      on: (name: string, fn: (c: unknown) => void) => { if (name === 'domain/changed') heard.push(fn); return () => undefined },
      effect: (fn: () => () => unknown) => { disposers.push(fn()) },
      storageDomain: { open: async () => ({ table: (n: string) => n === 'projects' ? projects : new MemoryTable<any>(), close: async () => undefined }) },
    }
    order = ['x', 'D', 'A', 'B', 'C', 'y'] // 插件没开着的时候被拖乱过
    changed = () => { for (const fn of heard) fn({ domain: 'workspace', table: '', operation: 'put' }) }
    await apply(host, {})
    try {
      const settled = () => new Promise(r => setTimeout(r, 80))
      await settled(); expect(order.join('')).toBe('DBxACy')
      await add('E'); changed(); await Promise.resolve(); order = ['E', ...order]
      await settled(); expect(order.join('')).toBe('DBExACy')
      const n = writes.length; changed(); await settled(); expect(writes.length).toBe(n)
    } finally { for (const d of disposers) await d?.() }
  })

  it('接口：带 pinned 是置顶，带 before 是挪；左栏那份清单里说清楚谁置顶了；让用户挑项目的地方照左栏的先后', async () => {
    const routes = new Map<string, (r: Request) => Promise<Response>>()
    ;(ctx as any).inject = (_d: string[], fn: (sub: any) => void) => fn({ effect: (run: () => unknown) => run(), connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } } })
    registerRoutes(ctx, service)
    const post = async (body: object) => (await routes.get('/api/tercet-dsh/project-order')!(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>
    expect((await post({ projectId: 'D', pinned: true })).ok).toBe(true)
    expect((await post({ projectId: 'C', before: 'A' })).ok).toBe(true)
    expect((await post({ projectId: 'C', before: null })).ok).toBe(true)
    expect(order.join('')).toBe('DAxByC')
    expect((await post({ projectId: '没有', pinned: true })).ok).toBe(false)
    const events = await (await routes.get('/api/tercet-dsh/events')!(new Request('http://x/'))).json() as any
    expect(events.projects.filter((p: any) => p.pinned).map((p: any) => p.id)).toEqual(['D'])
    expect(service.order.sorted([...projects.entries()].map(([, p]) => p)).map(p => p.id).join('')).toBe('DABC')
  })
})
