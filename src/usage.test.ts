/** 「项目设置」的“使用情况”页：看得见的几个数加起来要正好是最大的那个；删掉的分支、旧的中控对话用过的不会丢；读不到中控的照说。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log } from './log.js'
import { deleteSession } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { dayOf } from './spent.js'
import { branchParts, coordinatorUsage, projectUsage } from './usage.js'

const M = 1_000_000
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 20 * M, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-usage-')) })
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

const buckets = (uncachedInputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number) => ({ kind: 'sequenced', values: { tokenUsage: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } } })
/** 对话记录里的一步 */
const said = (totalTokens: number, cacheReadTokens = 0, time = Date.now()) => ({ type: 'assistant/message', time, data: { usage: { totalTokens, cacheReadTokens } } })
/** projections 是 DSH 算好的四样，events 是它存下来的记录（按对话编号给；没写的读不到） */
async function setup(projections?: (r: { sessionId: string }) => Promise<unknown>, events: Record<string, unknown[]> = {}) {
  const h = fakeHost(root), agents: Record<string, any> = {}, asked: string[] = []
  const ctx = { ...h.ctx, emit: () => undefined, agents: { get: (id: string) => agents[id] }, get: (n: string) => n === 'sessionController' ? { ...projections ? { projections } : {}, events: async (r: any) => { const id = r.address.childSessionId ?? r.address.sessionId; asked.push(id); return { records: events[id]?.map(event => ({ event })) } } } : undefined, sessions: { get: () => undefined } }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  await h.projects.put('p', { id: 'p', name: '演示', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord-' + root.slice(-6), maxRunning: 3 })
  const now = new Date().toISOString()
  const put = (id: string, usedTokens: number, more: Partial<ThreadRecord> = {}) => h.threads.put(id, { id, projectId: 'p', name: 'branch-' + id, title: '任务' + id, sessionId: 's-' + id, status: 'working', goal: 'g', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens, createdAt: now, updatedAt: now, ...more })
  return { h, s, agents, asked, put, project: () => h.projects.get('p') }
}

describe('后台给的数', () => {
  it('中控的问 DSH 要，四样加起来；对话没了是 0；没有这个接口、出错、没给、一直不回话都是读不到，不抛错', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const of = async (answer?: () => Promise<unknown>) => { const x = await setup(answer); return (await coordinatorUsage(x.s, x.project(), 30))?.total ?? null }
    expect(await of(async () => buckets(1, 20, 300, 4000))).toBe(4321)
    expect(await of(async () => null)).toBe(0)
    expect(await of()).toBeNull(); expect(await of(async () => { throw new Error('x') })).toBeNull(); expect(await of(async () => ({ kind: 'migration-required', values: {} }))).toBeNull(); expect(await of(() => new Promise(() => undefined))).toBeNull()
  })
  it('一个分支的明细：四样分开给；还没开始过、对话没了、读不到各说各的，不拿 0 充数', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const asked: string[] = [], x = await setup(async (r) => { asked.push(r.sessionId); return buckets(1, 20, 300, 4000) }); await x.put('a', 4321); await x.put('new', 0, { sessionId: undefined, status: 'queued' })
    expect(await branchParts(x.s, 'a')).toEqual({ state: 'ok', input: 1, output: 20, hit: 300, write: 4000 }); expect(asked).toEqual(['s-a'])
    expect(await branchParts(x.s, 'new')).toEqual({ state: 'new' }); expect(await branchParts(x.s, '没有这个分支')).toEqual({ state: 'gone' }); expect(asked).toHaveLength(1)
    const of = async (answer?: () => Promise<unknown>) => { const y = await setup(answer); await y.put('a', 5); return (await branchParts(y.s, 'a', 30)).state }
    expect(await of(async () => null)).toBe('gone')
    expect(await of()).toBe('unread'); expect(await of(async () => { throw new Error('x') })).toBe('unread'); expect(await of(async () => ({ kind: 'migration-required', values: {} }))).toBe('unread'); expect(await of(() => new Promise(() => undefined))).toBe('unread')
  })
  it('派过子 Agent 的：它们的四样加在一起另给一份；登记里那份混着输出，不拿它算；有一个读不到、没了、名单空的、加起来比登记的少，就不给，自己的照样给', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const of = async (kids: Record<string, unknown>, kidTokens = 1100) => {
      const x = await setup(async ({ sessionId: id }) => id === 's-a' ? { values: { tokenUsage: buckets(1, 20, 300, 4000).values.tokenUsage, subagentCatalog: Object.keys(kids).map(id => ({ id })) } } : kids[id])
      await x.put('a', 4321 + kidTokens, kidTokens ? { kidTokens, usageSplit: { kids: { hit: 900, fresh: 200, days: {} } } } : {}); return branchParts(x.s, 'a', 30)
    }
    const own = { state: 'ok', input: 1, output: 20, hit: 300, write: 4000 }, k1 = buckets(50, 40, 400, 10), k2 = buckets(60, 30, 500, 10)
    expect(await of({ k1, k2 })).toEqual({ ...own, kids: { input: 110, output: 70, hit: 900, write: 20 } })
    expect(await of(Object.fromEntries(Array.from({ length: 23 }, (_, i) => ['k' + i, k1])))).toMatchObject({ kids: { input: 23 * 50, hit: 23 * 400 } })
    for (const kids of [{}, { k1 }, { k1, k2: null }, { k1, k2: { values: {} } }, { k1, k2, k3: null }]) expect(await of(kids)).toEqual(own)
    expect(await of({ k1, k2 }, 0)).toEqual(own) // 一个都没用过：不去问
  })
  it('最近 7 天连今天在内，再往前 7 天紧挨着它：第 7 天、第 8 天、第 14 天、第 15 天各归各的；分支、帮手、删掉的、中控的都算', async () => {
    const day = (back: number) => dayOf(Date.now(), back), at = (back: number) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime() }
    const x = await setup(async r => r.sessionId.startsWith('coord') ? buckets(0, 0, 33_000, 0) : null)
    x.agents[x.project().coordinatorSessionId] = { id: 'c', session: { snapshotEvents: () => [said(1000, 1000, at(6)), said(2000, 2000, at(7)), said(30_000, 30_000, at(14))] } }
    await x.put('a', 1111, { kidTokens: 100, usageSplit: { own: { hit: 1011, fresh: 0, days: { [day(0)]: 1, [day(6)]: 10, [day(13)]: 1000 } }, kids: { hit: 0, fresh: 100, days: { [day(7)]: 100 } } } })
    await x.h.projects.update('p', (p: object) => ({ ...p, usageGone: { branches: 5_000_000, split: { hit: 5_000_000, fresh: 0, days: { [day(3)]: 2_000_000, [day(12)]: 3_000_000 } } } }))
    expect((await projectUsage(x.s, 'p')).days).toEqual({ today: 1, yesterday: 0, week: 2_001_011, weekBefore: 3_003_100 })
  })
  it('每个分支：已完成没有（和右栏“已完成”一样：写回了、有结论了但没标成已完成的不算）、快用完了没有；没用过的、没开过分支的项目都给得出；没有这个项目的说找不到', async () => {
    const x = await setup(async () => buckets(0, 5, 0, 0))
    expect(await projectUsage(x.s, 'p')).toEqual({ cap: { now: 20 * M, usual: 20 * M, choices: [10 * M, 20 * M, 30 * M, 50 * M, 100 * M, 500 * M] }, branches: [], coordinator: 5, gone: { branches: 0, coordinator: 0 }, guess: 0, split: { hit: 0, fresh: 5, unknown: 0 }, days: { today: 0, yesterday: 0, week: 0, weekBefore: 0, noCoordinator: true } })
    await x.put('zero', 0, { status: 'queued' }); await x.put('near', 16 * M); await x.put('just', 16 * M - 1); await x.put('back', 19 * M, { status: 'written-back' }); await x.put('told', 3 * M, { status: 'reported' }); await x.put('end', 19 * M, { status: 'resolved' })
    const by = Object.fromEntries((await projectUsage(x.s, 'p')).branches.map(b => [b.id, [b.used, b.near ?? false, b.done ?? false]]))
    expect(by).toEqual({ zero: [0, false, false], near: [16 * M, true, false], just: [16 * M - 1, false, false], back: [19 * M, true, false], told: [3 * M, false, false], end: [19 * M, false, true] })
    x.agents['s-end'] = { id: 's-end', status: 'running' } // 已完成的又动起来了：这会儿不算
    expect((await projectUsage(x.s, 'p')).branches.find(b => b.id === 'end')!.done).toBeUndefined()
    await expect(projectUsage(x.s, 'nope')).rejects.toThrow('找不到')
  })
  it('一轮说完，最后一步用的也记上；不算有了新动静，右栏的先后不变；只多不少', async () => {
    const x = await setup(), events = [{ type: 'assistant/message', data: { usage: { totalTokens: 700 } } }], agent = { id: 's-a', status: 'idle', session: { snapshotEvents: () => events } }
    await x.put('a', 500, { updatedAt: 'x' }); await x.s.countUsage(agent as never)
    expect(x.h.threads.get('a')).toMatchObject({ usedTokens: 700, updatedAt: 'x' })
    events.length = 0; await x.s.countUsage(agent as never); expect(x.h.threads.get('a').usedTokens).toBe(700)
    await x.s.countUsage({ ...agent, id: '别的对话' } as never) // 不是分支的什么都不做
  })
  it('删掉分支，它用过的（连没来得及记的那一步）加到项目的那一笔里，总数不变小；没用过的不记；记不上也照样删', async () => {
    const x = await setup(async () => null); await x.put('a', 500); await x.put('b', 300); await x.put('c', 0)
    x.agents['s-a'] = { id: 's-a', status: 'idle', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { totalTokens: 650 } } }] } }
    await x.s.forgetThread(x.h.threads.get('a')); await x.s.forgetThread(x.h.threads.get('c')); await x.s.forgetThread(x.h.threads.get('b'))
    expect((await projectUsage(x.s, 'p')).gone).toEqual({ branches: 950, coordinator: 0 })
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    await x.put('d', 9); vi.spyOn(x.h.projects, 'update').mockRejectedValue(new Error('盘满了')); await x.s.forgetThread(x.h.threads.get('d')); expect(x.h.threads.get('d')).toBeUndefined()
  })
  it('拆开的几样加起来就是总数，帮手的、中控的、删掉的都在里面；今天、昨天各归各的；删分支、删讨论串以后一样都不变', async () => {
    const noon = new Date(new Date().setHours(12, 0, 0, 0)).getTime(), before = noon - 86_400_000, days = { today: dayOf(noon), yesterday: dayOf(before) }
    const x = await setup(async r => r.sessionId.startsWith('coord') ? buckets(30, 20, 950, 0) : null)
    const events = [said(400, 300, before), said(600, 550, noon)]
    x.agents[x.project().coordinatorSessionId] = { id: 'c', session: { snapshotEvents: () => [said(700, 690, before), said(300, 260, noon)] } }
    await x.put('a', 1000, { usageSplit: { own: { hit: 850, fresh: 150, days: { [days.yesterday]: 400, [days.today]: 600 } } } }); await x.put('b', 90, { kidTokens: 40, usageSplit: { own: { hit: 10, fresh: 40, days: { [days.today]: 50 } }, kids: { hit: 30, fresh: 10, days: { [days.today]: 40 } } } })
    x.agents['s-a'] = { id: 's-a', status: 'idle', session: { snapshotEvents: () => events } }
    const look = async (gone = false) => { const v = await projectUsage(x.s, 'p', () => gone); expect(v.split.hit + v.split.fresh + v.split.unknown).toBe(v.branches.reduce((n, b) => n + b.used, 0) + v.coordinator! + v.gone.branches + v.gone.coordinator); return { split: v.split, days: v.days } }
    const all = await look(); expect(all).toEqual({ split: { hit: 1840, fresh: 250, unknown: 0 }, days: { today: 990, yesterday: 1100, week: 2090, weekBefore: 0 } })
    await x.s.forgetThread(x.h.threads.get('b')); expect(await look()).toEqual(all)
    events.push(said(50, 45, noon)) // 最后一步还没来得及记，就删了
    await x.s.forgetThread(x.h.threads.get('a')); expect(await look()).toEqual({ split: { hit: 1885, fresh: 255, unknown: 0 }, days: { today: 1040, yesterday: 1100, week: 2140, weekBefore: 0 } })
    vi.spyOn(log, 'warn').mockImplementation(() => undefined); const now = await look()
    await deleteSession(x.s, x.project().coordinatorSessionId); expect(await look(true)).toEqual(now); expect(x.project().usageGone).toMatchObject({ branches: 1140, coordinator: 1000 })
  })
  it('以前只记了总数的分支：打开这一页时读一遍它的对话，拆开记下，以后不再读；读不到的算“拆不开”，一分钟内不再试；没了的不再问；删的时候没拆过的先读', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const x = await setup(async () => buckets(0, 0, 0, 0), { 's-old': [said(500, 480)], 's-late': [said(70, 60)] })
    await x.put('old', 500); await x.put('bad', 300, { sessionId: 's-bad-' + root.slice(-6) }); await x.put('fresh', 0); await x.put('never', 0, { sessionId: undefined })
    expect((await projectUsage(x.s, 'p')).split).toEqual({ hit: 480, fresh: 20, unknown: 300 }); expect(x.asked).toHaveLength(2)
    const again = await projectUsage(x.s, 'p'); expect(again).toMatchObject({ split: { hit: 480, fresh: 20, unknown: 300 }, days: { today: 500, yesterday: 0 } }); expect(x.asked).toHaveLength(2)
    expect(x.h.threads.get('old').usedTokens).toBe(500); expect(x.h.threads.get('fresh').usageSplit).toBeUndefined()
    await x.put('late', 70); await x.s.forgetThread(x.h.threads.get('late')); expect(x.project().usageGone).toMatchObject({ branches: 70, split: { hit: 60, fresh: 10 } })
  })
  it('删掉讨论串：分支的、中控自己的都留下；DSH 还没忘掉那个对话时不算两遍', async () => {
    const x = await setup(async () => buckets(100, 0, 900, 0)); await x.put('a', 500)
    const before = await projectUsage(x.s, 'p'); expect([before.coordinator, before.branches[0].used]).toEqual([1000, 500])
    vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    await deleteSession(x.s, x.project().coordinatorSessionId)
    const after = await projectUsage(x.s, 'p', () => true)
    expect(after).toMatchObject({ branches: [], coordinator: 0, gone: { branches: 500, coordinator: 1000 } })
  })
})

describe('页面上的数', () => {
  const source = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'client.js'), 'utf8')
  const require = createRequire(import.meta.url), React = require('react'), { renderToStaticMarkup } = require('react-dom/server')
  const lib = source.slice(source.indexOf('const tokenStep ='), source.indexOf('function fmtBytes('))
  const { usageSums, fmtTokens, usageParts, hitRate } = new Function(lib + '; return { usageSums, fmtTokens, usageParts, hitRate }')()
  const cap = { now: 20 * M, usual: 20 * M, choices: [10 * M, 20 * M] }
  /** 整页画出来，标签换成竖线，剩下的就是看得见的字。 */
  const page = (data: object, stateOf = (init: unknown) => React.useState(init)) => {
    const cut = source.slice(source.indexOf('const USAGE_FOLD ='), source.indexOf('function UsagePage('))
    const View = new Function('React', 'h', 'C', 'FS', 'PICKED', 'SetLine', 'SetSelect', 'Pill', 'RowAction', lib + cut + '; return UsageView')({ ...React, useState: stateOf }, React.createElement, {}, { title: 14, body: 13, sub: 12 }, '', (p: any) => React.createElement('div', null, p.label, '。', p.hint, p.children), (p: any) => React.createElement('i', null, p.text, p.hint, p.items.map((i: any) => i.label ? '·' + i.label + (i.hint ?? '') : '')), (p: any) => React.createElement('button', null, p.children), (p: any) => React.createElement('button', null, p.children))
    return renderToStaticMarkup(React.createElement(View, { data: { cap, coordinator: 0, gone: { branches: 0, coordinator: 0 }, branches: [], ...data }, onCap: () => undefined })) as string
  }
  const words = (html: string) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|')
  const branch = (id: string, used: number, more: object = {}) => ({ id, title: '任务' + id, used, budget: 20 * M, ...more })

  it('每一项先取整再往上加：不管零头多少，分支、中控、删掉的加起来正好是总数', () => {
    for (let round = 0; round < 200; round++) {
      const n = (k: number) => Math.floor(((round * 7919 + k * 104729) % 1000) / 1000 * (round % 2 ? 40 * M : 90_000)), data = { branches: Array.from({ length: round % 30 }, (_, i) => branch(String(i), n(i))), coordinator: n(50), gone: { branches: n(51), coordinator: n(52) } }
      const s = usageSums(data)
      expect(s.add([...s.live, ...s.done]) + s.coordinator + s.gone.branches + s.gone.coordinator).toBe(s.total)
      expect(s.total % s.step).toBe(0); expect(Math.abs(s.total - data.branches.reduce((a, b) => a + b.used, 0) - data.coordinator - n(51) - n(52))).toBeLessThanOrEqual(s.step / 2 * (data.branches.length + 3))
    }
  })
  it('拆开的几个数，取整以后加起来还是正好等于最大的那个；没有更早的，今天加昨天也正好', () => {
    for (let round = 0; round < 300; round++) {
      let seed = round * 7919 + 1; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n, big = round % 3 ? 40 * M : round % 2 ? 90_000 : 900
      const data = { branches: Array.from({ length: rnd(30) }, (_, i) => branch(String(i), rnd(big))), coordinator: rnd(big), gone: { branches: rnd(big), coordinator: 0 } }, s = usageSums(data)
      const all = data.branches.reduce((a, b) => a + b.used, 0) + data.coordinator + data.gone.branches, unknown = round % 2 ? 0 : rnd(all + 1), hit = rnd(all - unknown + 1), today = rnd(all - unknown + 1)
      const days = { today, yesterday: round % 4 ? all - unknown - today : 0 }, p = usageParts({ ...data, split: { hit, fresh: all - unknown - hit, unknown }, days }, s)
      if (!s.total) { expect(p).toBeNull(); continue }
      expect(p.hit + p.fresh + p.unknown).toBe(s.total); expect(p.today + p.yesterday).toBeLessThanOrEqual(s.total)
      if (days.today + days.yesterday === all) expect(p.today + p.yesterday).toBe(s.total)
      // 带上最近 7 天：不比今天加昨天少，不比总数多；全是这 7 天用的就正好是总数
      const week = round % 3 ? today + days.yesterday + rnd(all - unknown - today - days.yesterday + 1) : all, w = usageParts({ ...data, split: { hit, fresh: all - unknown - hit, unknown }, days: { ...days, week, weekBefore: 0 } }, s)
      expect(w.week).toBeGreaterThanOrEqual(w.today + w.yesterday); expect(w.week).toBeLessThanOrEqual(s.total); expect(w.week % s.step).toBe(0); expect(w.more).toBeUndefined()
      if (week === all) expect(w.week).toBe(s.total)
      for (const n of Object.values(p) as number[]) { expect(n).toBeGreaterThanOrEqual(0); expect(n % s.step).toBe(0) }
    }
  })
  it('总数下面两句：多少走了缓存、多少没走，今天、昨天各多少；拆不开的、读不到中控的照说；后台还是旧的、一点没用过就没有这两句', () => {
    const data = { coordinator: 154 * 1e4, branches: [branch('a', 1125 * 1e4)], split: { hit: 1196 * 1e4, fresh: 83 * 1e4, unknown: 0 }, days: { today: 500 * 1e4, yesterday: 779 * 1e4 } }, text = words(page(data))
    expect(text).toContain('|1,279|万|到今天一共用的 token|'); expect(text).toContain('|其中 |1,196万| 走了缓存（便宜得多），|83万| 是没走缓存的输入和写出来的|今天 |500万|，|昨天 |779万|每个分支的预算上限'); expect(text).not.toContain('拆不开')
    const old = words(page({ ...data, split: { hit: 1000 * 1e4, fresh: 79 * 1e4, unknown: 200 * 1e4 }, days: { today: 0, yesterday: 3000, noCoordinator: true } }))
    expect(old).toContain('|79万| 是没走缓存的输入和写出来的，|200万| 是以前记的，拆不开|今天 |0|，|昨天 |不到 1万|这会儿读不到中控哪天用了多少，按天的数里没算它。|'); expect(old).toContain('没算进按天的数'); expect(text + old).not.toMatch(/重读前文|最近 7 天/)
    expect(words(page({ ...data, split: undefined, days: undefined }))).not.toMatch(/其中|今天 \|/); expect(words(page({ split: { hit: 0, fresh: 0, unknown: 0 }, days: { today: 0, yesterday: 0 } }))).not.toMatch(/其中|今天 \|/)
  })
  it('最近 7 天：一共多少，比再往前 7 天多、少多少；取整以后看不出差别的说差不多；再往前没有数的只写一共', () => {
    const of = (week: number, weekBefore: number) => /最近 7 天[^。]*?(?=\|每个分支)/.exec(words(page({ coordinator: 0, branches: [branch('a', 1279 * 1e4)], split: { hit: 1279 * 1e4, fresh: 0, unknown: 0 }, days: { today: 0, yesterday: 0, week, weekBefore } })))![0]
    expect(of(900 * 1e4, 300 * 1e4)).toBe('最近 7 天（连今天）|900万|，|比再往前 7 天多 |600万'); expect(of(300 * 1e4, 900 * 1e4)).toBe('最近 7 天（连今天）|300万|，|比再往前 7 天少 |600万')
    expect(of(0, 900 * 1e4)).toBe('最近 7 天（连今天）|0|，|比再往前 7 天少 |900万'); expect(of(900 * 1e4, 0)).toBe('最近 7 天（连今天）|900万'); expect(of(0, 0)).toBe('最近 7 天（连今天）|0')
    for (const before of [900 * 1e4, 900 * 1e4 + 4999, 900 * 1e4 - 4999]) expect(of(900 * 1e4, before)).toBe('最近 7 天（连今天）|900万|，|和再往前 7 天差不多')
  })
  it('命中率：命中的 ÷ 全部输入（写进缓存的也算输入），和 DSH 自己的取整一样，差一点才全中的不写成 100%；没有输入就没有', () => {
    const of = (input: number, hit: number, write = 0) => hitRate({ input, hit, write, output: 999 })
    expect([of(82, 821), of(1, 2, 1), of(5, 0), of(0, 7), of(4, 996), of(1, 9999), of(0, 0)]).toEqual(['91%', '50%', '0%', '100%', '99.6%', '99.99%', ''])
  })
  it('万、亿的写法；用过一点点的不写成 0', () => {
    expect([0, 499, 1500, 352_000, 9_120_000, 10_000_000, 12_345_678, 99_994_999, 126_450_000, 500_000_000].map(fmtTokens)).toEqual(['0', '不到 0.1万', '0.2万', '35.2万', '912万', '1,000万', '1,235万', '9,999万', '1.2645亿', '5亿'])
  })
  it('离上限最近的排最前；还没完成的写剩多少，已完成的写百分之几；单独定的有记号；快用完、用完的说清楚', () => {
    const text = words(page({ coordinator: 3.95 * M, branches: [branch('a', 2 * M), branch('b', 17 * M, { near: true }), branch('c', 6 * M, { budget: 5 * M, near: true, own: true }), branch('d', 8 * M, { done: true }), branch('e', 0, { done: true })] }))
    expect(text).toContain('|3,695|万|到今天一共用的 token|3,300万|5 个分支|395万|中控，没有预算|')
    expect(text).toContain('|还没完成|1 个用完了，1 个快用完了|任务c|单独定的|600| / 500万|用完了|任务b|1,700| / 2,000万|剩 300万|任务a|200| / 2,000万|剩 1,800万|已完成|任务d|800| / 2,000万|40%|任务e|0| / 2,000万|0%|')
  })
  it('没有上限的不画条、不写剩多少；中控读不到的照说，总数里写明没算；一个分支都没有的也画得出', () => {
    const free = page({ cap: { ...cap, now: null }, coordinator: null, branches: [branch('a', 90 * M, { budget: null }), branch('b', 1 * M, { budget: 5 * M, own: true })] }), text = words(free)
    expect(text).toContain('|无限制·'); expect(text).toContain('|任务b|单独定的|100| / 500万|剩 400万|任务a|9,000万|没有上限|'); expect(free.match(/role="img"/g)).toHaveLength(1)
    expect(text).toContain('token，没算中控|'); expect(text).toContain('|读不到|中控，没有预算|')
    expect(words(page({}))).toContain('还没有分支。')
  })
  it('停在一行上的明细：四样各多少，没写进缓存的不提；对不上时才说一句；读不到的照说；下面放不下摆上面，不出窗口', () => {
    const cut = source.slice(source.indexOf('function UsageTip('), source.indexOf('/** 整页的样子')), box = { left: 200, right: 900, top: 0, bottom: 700 }
    const draw = (props: object, at = { row: { top: 300, bottom: 334 }, bar: { left: 400 }, box }) => { (globalThis as any).window = { innerHeight: 800 }; const Tip = new Function('React', 'h', 'C', 'FS', 'reactDom', 'document', lib + cut + '; return UsageTip')(React, React.createElement, {}, {}, { createPortal: (x: unknown) => x }, {}); return renderToStaticMarkup(React.createElement(Tip, { at, name: '', used: 912 * 1e4, ...props })) as string }
    const ok = { state: 'ok', input: 82 * 1e4, hit: 821 * 1e4, write: 0, output: 9 * 1e4 }
    expect(words(draw({ parts: ok }))).toBe('|输入（没命中缓存）|82万|输入（命中缓存）|821万|输出|9万|命中率（占输入）|91%|')
    expect(words(draw({ parts: { ...ok, write: 40 * 1e4 }, name: '很长的名字' }))).toMatch(/^\|很长的名字\|.*\|写进缓存\|40万\|输出\|9万\|命中率（占输入）\|87%\|刚用掉的、以前漏算还没补上的/)
    expect(words(draw({}))).toBe('|输入（没命中缓存）|…|输入（命中缓存）|…|输出|…|命中率（占输入）|…|')
    // 派过子 Agent 的：多一行，几行加起来还是这一行的数，不用另外解释
    expect(words(draw({ parts: ok, used: 1000 * 1e4, kids: 88 * 1e4 }))).toBe('|输入（没命中缓存）|82万|输入（命中缓存）|821万|输出|9万|它派的子 Agent|88万|命中率（不含子 Agent）|91%|')
    // 它们的读得全：连它们一起算，(821 + 19) ÷ (903 + 77)；上面几行不变
    expect(words(draw({ parts: { ...ok, kids: { input: 50 * 1e4, hit: 19 * 1e4, write: 8 * 1e4, output: 11 * 1e4 } }, used: 1000 * 1e4, kids: 88 * 1e4 }))).toBe('|输入（没命中缓存）|82万|输入（命中缓存）|821万|输出|9万|它派的子 Agent|88万|命中率（含子 Agent）|86%|')
    // 各自取整是 0.8 + 26.4 + 0.5，比这一行的 27.6 万多 0.1 万：一起取整，正好对上。本来就对不上的（出错重试过），照各自的数写，不硬凑
    const near = { state: 'ok', input: 7500, hit: 263_500, write: 0, output: 4700 }, sums = (html: string) => (words(html).match(/[\d.]+(?=万)/g) ?? []).reduce((a, n) => a + Math.round(Number(n) * 10), 0)
    expect(sums(draw({ parts: near, used: 275_700 }))).toBe(276)
    expect(words(draw({ parts: near, used: 276_100 }))).toBe('|输入（没命中缓存）|0.8万|输入（命中缓存）|26.4万|输出|0.5万|命中率（占输入）|97%|')
    for (const [state, say] of [['new', '还没开始干活'], ['gone', '对话记录不在了'], ['unread', '这会儿读不到']]) { const text = words(draw({ parts: { state } })); expect(text).toContain(say); expect(text).not.toMatch(/\d|差一点/) }
    expect(draw({ parts: ok })).toMatch(/left:400px;top:334px/); expect(draw({ parts: ok })).toContain('pointer-events:none')
    expect(draw({ parts: ok }, { row: { top: 640, bottom: 674 }, bar: { left: 880 }, box })).toMatch(/left:664px;bottom:160px/)
  })
  it('已完成的多了收起来，收起来的那些一共多少写着；删掉的单独一行', () => {
    const text = words(page({ gone: { branches: 3 * M, coordinator: 0 }, branches: Array.from({ length: 14 }, (_, i) => branch(String(i), 1 * M, { done: true })) }))
    expect(text.match(/\|任务\d+\|/g)).toHaveLength(10); expect(text).toContain('还有 4 个，一共 400万，全部列出来'); expect(text).toContain('|已经删掉的分支|300万|'); expect(text).toContain('|1,700|万|'); expect(text).not.toContain('以前的中控对话')
    expect(words(page({ branches: Array.from({ length: 11 }, (_, i) => branch(String(i), 1, { done: true })) }))).not.toContain('全部列出来') // 只多一个，不值得收
  })
  it('选“无限制”只是先问一遍：点了确认才发出去，发的时候带着确认；点别的一档当场就改', () => {
    const cut = source.slice(source.indexOf('function BudgetCap('), source.indexOf('/** 整页的样子')), picked: unknown[] = []
    let asking = false, items: any[] = [], pills: any[] = []
    const draw = () => { pills = []; const Cap = new Function('React', 'h', 'C', 'FS', 'SetLine', 'SetSelect', 'Pill', lib + cut + '; return BudgetCap')({ useState: () => [asking, (v: boolean) => { asking = v }] }, React.createElement, {}, {}, (p: any) => React.createElement('div', null, p.children), (p: any) => { items = p.items; return null }, (p: any) => { pills.push(p); return null }); return renderToStaticMarkup(React.createElement(Cap, { cap, onPick: (n: unknown) => { picked.push(n) } })) as string }
    draw(); expect(items.at(-1).label).toBe('无限制'); items.at(-1).onClick(); expect(picked).toEqual([])
    const warned = draw(); expect(warned).toContain('一直用下去'); pills[0].onClick(); expect([picked, asking]).toEqual([[], false]) // 取消
    items.at(-1).onClick(); draw(); pills[1].onClick(); expect(picked).toEqual(['none'])
    draw(); items[0].onClick(); expect(picked).toEqual(['none', 10 * M])
    expect(source).toContain("...budget === 'none' ? { confirmed: true } : {}")
    expect(cut).not.toMatch(/window\.confirm|\bconfirm\(/)
  })
})
