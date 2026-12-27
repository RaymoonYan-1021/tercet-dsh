/** 分支系统提示里“怎么用 subagent”那一段：换成插件的，别的一个字不动；换不成就照 DSH 原样、记一次日志，分支照常干活。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { hooksFor } from './hooks.js'
import { KIDS_GUIDE, KidsGuide } from './kids-guide.js'
import { log } from './log.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { text } from './testing/read.js'
import type { ThreadsConfig } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kids-guide-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks(); log.reset() })
const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const DSH = 'Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.'
const persona = { name: 'deployment:persona-prefix', order: 0, text: '你是分支' }, own = { name: 'tool:subagent', order: 2800, text: DSH, interpolate: false }, web = { name: 'tool:web', order: 2000, text: '{{x}}' }
const prompt = (...sections: object[]) => ({ sections: sections as Array<typeof own>, contexts: [{ name: 'c', text: 'ctx' }], variables: { x: '1' } })
const warned = () => vi.spyOn(log, 'warn').mockImplementation(() => undefined)

describe('换成插件的', () => {
  it('只换那一段，别的原样；那个工具用不了（那一段是空的）、已经撤下的不动', () => {
    const warn = warned(), g = new KidsGuide(), before = prompt(persona, web, own)
    expect(g.swap(before)).toEqual({ ...before, sections: [persona, web, { ...own, text: KIDS_GUIDE }] }); expect(before.sections[2].text).toBe(DSH)
    for (const same of [{ ...own, text: '' }, { ...own, text: 'no longer available', retire: true }]) expect(g.swap(prompt(persona, same)).sections[1]).toEqual(same)
    g.stepped(); expect(warn).not.toHaveBeenCalled()
  })
  it('只接在分支的模式上，中控和帮手的不碰；DSH 自己拼的时候出错，照样报出去', async () => {
    const h = fakeHost(root), s = new ThreadsService({ ...h.ctx } as never, config, h.projects, h.threads)
    const mounted = (mount: (scoped: never) => void) => { const on = new Map<string, any>(); mount({ ...h.ctx, on: (name: string, fn: unknown) => { on.set(name, fn); return () => undefined }, effect: (f: () => unknown) => { f() }, get: () => undefined } as never); return on.get('system-prompt/assemble') }
    expect(mounted(c => s.mountCoordinatorTools(c))).toBeUndefined(); expect(mounted(c => s.mountKid(c))).toBeUndefined()
    const listen = mounted(c => s.mountWorkerTools(c)); expect((await listen({}, {}, async () => prompt(own))).sections[0].text).toBe(KIDS_GUIDE)
    await expect(listen({}, {}, async () => { throw new Error('拼不出来') })).rejects.toThrow('拼不出来')
  })
  it('换上的这段和开工说明不打架：没有 DSH 那两句的意思；开工说明里那句“以这一节为准”一直在，没换成的时候靠它', () => {
    expect(KIDS_GUIDE).not.toMatch(/接着干|接着做|useful|diff|测试/)
    const preset = text(join(import.meta.dirname, '..', 'presets'), 'worker.patch.yml')!; expect(preset.split('工具自带的说明和这一节不一样的，以这一节为准').length).toBe(2); expect(preset).not.toContain('useful work')
  })
  it('被只有用户能办的事拦住（要登录、验证码、授权）：帮手和分支都是自己最多试两次，还过不去就停。帮手停下来等他，由插件问，他答了还是它接着做；分支自己卡住的，自己问', () => {
    const dir = join(import.meta.dirname, '..', 'presets'), kid = text(dir, 'kid.patch.yml')!, worker = text(dir, 'worker.patch.yml')!, rule = '只有用户本人能解开的（要登录、要验证码、要他点授权、要付款）：可以自己想办法试，最多两次；还过不去就马上'
    for (const preset of [kid, worker]) { expect(preset.split(rule).length).toBe(2); expect(preset).toContain('不要一直换路硬找') }
    expect(kid).toContain(rule + '用 wait_for_user'); expect(kid).toMatch(/他办了，你会收到一条消息：先重新看一眼是不是真的过去了，再从停下的地方接着做/)
    expect(worker).toContain(rule + '用 thread_ask_user 告诉他卡在哪、要他做什么'); expect(worker).not.toContain('wait_for_user')
    for (const text of [worker, KIDS_GUIDE]) { expect(text).toMatch(/他答了还是(?:原来那个帮手|它自己)往下做/); expect(text).toContain('不要另派一个'); expect(text).not.toMatch(/由你来问|帮手交回来/) }
    expect(worker).toContain('被只有用户能办的事拦住），只有两种情况才问') // “默认不问”的那张单子里有它，不然这条规矩和单子打架
  })
})

describe('换不成的', () => {
  it('那一段改了名字、给的东西看不懂：原样交回去，不抛错，只记一次日志', () => {
    for (const odd of [prompt(persona, { ...own, name: 'tool:delegation' }), {}, { sections: [undefined] }, { sections: 'x' }] as any[]) {
      const warn = warned(), g = new KidsGuide()
      expect(g.swap(odd)).toBe(odd); g.swap(odd); g.stepped(); expect(warn).toHaveBeenCalledTimes(1); expect(warn.mock.calls[0][1]).toMatch(/^没能把 DSH 自带的那段换成插件的：/); vi.restoreAllMocks()
    }
  })
  it('DSH 根本不发这个通知：分支走到第二步时记一次，照常往下走；中控、普通对话的不算', async () => {
    const h = fakeHost(root), agents = Object.fromEntries(['coord', 'sb', 'chat'].map(id => [id, { id, ctx: {}, status: 'running', session: { id, header: id === 'sb' ? { origin: 'subagent', parentSession: 'coord' } : {}, snapshotEvents: () => [] }, inbox: { nextStep: [], nextTurn: [] } }])) as Record<string, any>
    const s = new ThreadsService({ ...h.ctx, agents: { get: (id: string) => agents[id], list: () => Object.values(agents) } } as never, config, h.projects, h.threads), warn = warned()
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', sessionId: 'sb', worktreePath: root, status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, budgetTokens: 1000 })
    const step = (id: string, n: number) => hooksFor(s.ctx, s).preStep({ agent: agents[id], signal: new AbortController().signal, turn: 1, step: n, messages: [] } as never, async () => ({ kind: 'enter', messages: [] })), told = () => warn.mock.calls.filter(c => c[0] === '派帮手的说明')
    await step('coord', 2); await step('chat', 2); expect(told()).toEqual([])
    for (const n of [2, 3]) expect(await step('sb', n)).toEqual({ kind: 'enter', messages: [] })
    expect(told()).toHaveLength(1); expect(told()[0][1]).toContain('没有通知插件')
  })
})
