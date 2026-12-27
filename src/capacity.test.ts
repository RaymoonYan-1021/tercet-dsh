/** 同时最多几个 Agent：还能不能再开、开不了怎么说；用户在「项目设置」里一选，DSH 自己的上限就跟着改，用不着了就放回原样。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CAP_CHOICES, CAP_DEFAULT, capOf, HEADROOM, hostPlan, needOf, Reservations, roomFor, shortOf, whyNotMore } from './capacity.js'
import { projectSettings, saveProjectSettings } from './project-settings.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'ds', defaultModel: 'flash', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-cap-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('还能不能再开几个', () => {
  it('没选过的照 8 个；分支和它们派出去的一起数；满了、要得太多都说清楚', () => {
    expect(capOf({})).toBe(8); expect(CAP_DEFAULT).toBe(8); expect(CAP_CHOICES).toEqual([8, 12, 16, 24, 32])
    const l = { cap: capOf({ maxAgents: 16 }), host: 16 }, alive = { branches: 3, kids: 11 }
    expect(roomFor(l, alive)).toBe(2)
    expect(whyNotMore(l, alive, 2)).toBe('')
    expect(whyNotMore(l, alive, 3)).toBe('这个项目同时最多 16 个 Agent 在干活，现在已经有 14 个（分支 3 个，它们派出去的 11 个），只能再开 2 个，这次要开 3 个。等有做完的再开；要更多，只能由用户自己在「项目设置」的“通用”里调高。')
    expect(whyNotMore(l, { branches: 3, kids: 13 })).toContain('满了')
    expect(roomFor({ cap: 8, host: 16 }, { branches: 3, kids: 13 })).toBe(0) // 刚调低，已经在干的比上限多：不再开，也不会算出负的
  })
  it('DSH 给不了那么多：照 DSH 的算，话里说的是 DSH，不叫用户再去调；读不到就当它不拦', () => {
    const l = { cap: 16, host: 8 }
    expect(roomFor(l, { branches: 2, kids: 5 })).toBe(1)
    expect(whyNotMore(l, { branches: 2, kids: 6 })).toBe('DSH 现在最多只让 8 个 Agent 一起干活，现在已经有 8 个（分支 2 个，它们派出去的 6 个），满了。等有做完的再开。')
    expect(roomFor({ cap: 16, host: undefined }, { branches: 2, kids: 5 })).toBe(9)
    expect(shortOf(l)).toContain('这个项目实际最多 8 个')
    for (const fine of [{ cap: 16, host: 16 }, { cap: 8, host: 32 }, { cap: 8, host: undefined }]) expect(shortOf(fine)).toBe('')
    expect(shortOf({ cap: 16, host: undefined })).toContain('读不到')
  })
})

describe('放行了、还没起来的先占着名额', () => {
  it('一句话连着派十个，第一个起来之前也不会放多；起来了、没起成都还掉一个，不会重复算', () => {
    const book = new Reservations(), l = { cap: 8, host: 16 }, ask = (branches: number, kids: number) => book.reserve('p', 'b1', l, { branches, kids })
    const said = Array.from({ length: 10 }, () => ask(1, 0))
    expect(said.filter(s => !s)).toHaveLength(7); expect(said.at(-1)).toContain('现在已经有 8 个（分支 1 个，它们派出去的 7 个），满了'); expect(book.count('p')).toBe(7)
    for (let i = 0; i < 6; i++) book.release('b1') // 五个起来了，一个没起成
    expect(book.count('p')).toBe(1); expect(ask(1, 5)).toBe(''); expect(ask(1, 5)).toContain('满了')
    for (let i = 0; i < 9; i++) book.release('b1')
    expect(book.count('p')).toBe(0) // 还多了也不会变成负的
  })
  it('同一个项目的分支合起来数，别的项目不算；分支停了就都还掉；漏了还的过一分钟作废', () => {
    let now = 0
    const book = new Reservations(() => now), l = { cap: 8, host: 8 }, none = { branches: 0, kids: 0 }
    for (const b of ['b1', 'b2']) for (let i = 0; i < 4; i++) expect(book.reserve('p', b, l, none)).toBe('')
    expect(book.reserve('p', 'b3', l, none)).toContain('满了'); expect(book.reserve('q', 'b9', l, none)).toBe('')
    book.clear('b1'); expect(book.count('p')).toBe(4); expect(book.count('q')).toBe(1)
    now = 59_000; expect(book.count('p')).toBe(4); now = 60_000; expect(book.count('p')).toBe(0)
  })
})

describe('DSH 的上限该是几', () => {
  const dsh = (now: number, own?: number) => ({ now, usual: 8, own })
  it('选得比默认多的、正有子 Agent 在外面的，多要一截给用户自己用；没选过、归档的不提要求', () => {
    expect(HEADROOM).toBe(8)
    expect([{ maxAgents: 16 }, { maxAgents: 8 }, {}, { maxAgents: 32, archived: true }].map(p => needOf(p))).toEqual([24, 8, 0, 0])
    expect([{ maxAgents: 16 }, { maxAgents: 8 }, {}, { archived: true }].map(p => needOf(p, true))).toEqual([24, 16, 16, 0])
  })
  it('照要得最多的；谁都没要求，DSH 是几就是几', () => {
    expect(hostPlan(dsh(8), undefined, [20, 24, 0])).toEqual({ want: 24, put: 24, memo: { set: 24 } })
    for (const own of [undefined, 4]) expect(hostPlan(dsh(own ?? 8, own), undefined, [0, 0]).want).toBe(own ?? 8) // 用户自己压低过，没人选过就不去动它
    expect(hostPlan(dsh(4, 4), undefined, [8])).toEqual({ want: 8, put: 8, memo: { set: 8, before: 4 } }) // 亲手选了 8，就给 8
  })
  it('用户在 DSH 里定得更高的不往下压；插件调高过的，用不着了放回原来写的那个数，原来没写就清掉', () => {
    expect(hostPlan(dsh(40, 40), undefined, [16])).toEqual({ want: 40, put: 40 })
    expect(hostPlan(dsh(24, 24), { set: 24 }, [12])).toEqual({ want: 12, put: 12, memo: { set: 12 } })
    expect(hostPlan(dsh(24, 24), { set: 24, before: 16 }, [12])).toEqual({ want: 16, put: 16 })
    expect(hostPlan(dsh(24, 24), { set: 24 }, [])).toEqual({ want: 8, put: undefined })
    expect(hostPlan(dsh(30, 30), { set: 24 }, [])).toEqual({ want: 30, put: 30 }) // 插件改过以后，用户又自己改了：归他，不动
  })
  it('改到一半断了：停在改之前的那个数，也认得是插件的，放得回去', () => {
    expect(hostPlan(dsh(16, 16), { set: 24, was: 16 }, [12])).toEqual({ want: 12, put: 12, memo: { set: 12 } })
    expect(hostPlan(dsh(8), { set: 24, was: 8 }, [24])).toEqual({ want: 24, put: 24, memo: { set: 24 } })
  })
})

/** 照 DSH 的样子：没写过用 8，写了用写的；ctx.subagents 上读到的是当场的。 */
async function setup(o: { own?: number; fail?: boolean; without?: 'settings' | 'both' } = {}) {
  const h = fakeHost(root), writes: string[] = [], state = { own: o.own, fail: o.fail ?? false }
  const now = () => state.own ?? 8, put = (n: number | undefined, how: string) => { if (state.fail) throw new Error('DSH 不让改'); state.own = n; writes.push(how) }
  const settings = {
    describe: () => [{ ns: 'subagent', value: { maxDepth: 1, maxActiveSubagents: now() }, base: { maxDepth: 1, maxActiveSubagents: 8 }, user: state.own === undefined ? {} : { maxActiveSubagents: state.own } }],
    update: async (ns: string, patch: Record<string, number>) => { put(patch.maxActiveSubagents, `${ns} ${JSON.stringify(patch)}`) },
    mutate: async (ns: string, ops: unknown) => { put(undefined, `${ns} ${JSON.stringify(ops)}`) },
  }
  const subagents = o.without === 'both' ? h.ctx.subagents : Object.defineProperty({ ...h.ctx.subagents }, 'maxActiveSubagents', { get: now })
  const service = new ThreadsService({ ...h.ctx, subagents, get: (n: string) => n === 'settings' && !o.without ? settings : undefined } as never, config, h.projects, h.threads)
  const saved: unknown[] = []
  service.hostLimit.save = async (memo) => { saved.push(memo) }
  for (const id of ['a', 'b']) await h.projects.put(id, { id, name: id, liveFolder: root, workRepo: join(root, id), coordinatorSessionId: 'c-' + id, maxRunning: 3 })
  const pick = async (id: string, maxAgents: unknown) => { await saveProjectSettings(service, id, { maxAgents }); return (await projectSettings(service, id)).agents }
  /** 归档、移除那几处不等它改完：排在它们后面再走一遍，就是改完了 */
  const settled = () => service.hostLimit.follow()
  return { h, service, state, writes, saved, now, pick, settled }
}

describe('DSH 跟着走', () => {
  it('选了就改，好几个项目照最大的；归档、移除、恢复都跟着；都用不着了就清掉插件写的那一项', async () => {
    const x = await setup()
    await x.settled(); expect(x.writes).toEqual([]); expect(x.saved).toEqual([]) // 没人选过：什么都不写
    expect(await x.pick('a', 16)).toEqual({ now: 16, usual: 8, choices: CAP_CHOICES, short: '' })
    expect(x.writes).toEqual(['subagent {"maxActiveSubagents":24}'])
    await x.pick('b', 12); expect(x.now()).toBe(24); expect(x.writes).toHaveLength(1)
    await x.service.setArchived('a', true); await x.settled(); expect(x.now()).toBe(20)
    await x.service.setArchived('a', false); await x.settled(); expect(x.now()).toBe(24)
    await x.service.removeProject('a'); await x.settled(); expect(x.now()).toBe(20)
    await x.pick('b', 8); expect(x.now()).toBe(8)
    expect(x.writes.at(-1)).toBe('subagent [{"op":"unset","path":["maxActiveSubagents"]}]'); expect(x.saved.at(-1)).toBeUndefined()
  })
  it('没选过的项目：派出子 Agent 时才多要一截，走光了，下次有事来对的时候放回去', async () => {
    const x = await setup(), out = new Set<string>()
    x.service.hostLimit.kidsOut = id => out.has(id)
    out.add('b'); await x.service.hostLimit.follow(); expect(x.now()).toBe(16)
    await x.service.hostLimit.follow(); expect(x.writes).toHaveLength(1) // 又派一个，不再写
    out.clear(); await x.service.setArchived('a', true); await x.settled(); expect(x.state.own).toBeUndefined()
    out.add('b'); await x.settled(); await x.service.hostLimit.giveBack(); await x.settled(); expect(x.state.own).toBeUndefined() // 一键还原以后，再派也不改回去
  })
  it('只收那几档；不认识的什么都不改', async () => {
    const x = await setup()
    for (const bad of [7, 10, 64, 'none', null, '', -8]) await expect(x.pick('a', bad), String(bad)).rejects.toThrow('没有这一档数量')
    expect(x.h.projects.get('a')).not.toHaveProperty('maxAgents'); expect(x.writes).toEqual([])
  })
  it('DSH 不让改、没有这一项：不抛错，选的照样记下，那一行下面照实说；好了以后再对一次就跟上', async () => {
    const x = await setup({ fail: true })
    expect((await x.pick('a', 16)).short).toBe('DSH 现在最多只让 8 个 Agent 一起干活，所以这个项目实际最多 8 个。')
    x.state.fail = false; await x.settled(); expect(x.now()).toBe(24)
    await x.pick('a', 8); expect(x.state.own).toBeUndefined() // 上次没改成，也没把“原来是几”记错
    const y = await setup({ without: 'settings' }), z = await setup({ without: 'both' })
    expect(await y.pick('a', 16)).toMatchObject({ now: 16, short: expect.stringContaining('实际最多 8 个') })
    expect(await z.pick('a', 16)).toMatchObject({ now: 16, short: expect.stringContaining('读不到') })
  })
  it('一键还原：放回他原来的数，重开 DSH 也不再改回去；他在项目设置里又选了，才接着跟', async () => {
    const x = await setup({ own: 10 })
    await x.pick('a', 16); expect(x.now()).toBe(24)
    expect(await x.service.hostLimit.giveBack()).toBe(true); expect(x.now()).toBe(10)
    await x.settled(); expect(x.now()).toBe(10)
    expect((await x.pick('a', 16)).short).toBe(''); expect(x.now()).toBe(24)
    await x.service.setArchived('a', true); await x.settled(); expect(x.now()).toBe(10)
    expect(await x.service.hostLimit.giveBack()).toBe(false)
  })
})
