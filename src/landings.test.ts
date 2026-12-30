/**
 * 几个分支同时干活，有一个写回了：别的分支下一步就知道；交付前没合进来的、删改了别人写回的退回一次；插件替它合出来的请它核对一轮。
 * 要考住的：说一次、不叫醒谁；只退一次、一步里连着交两次也算一次；数的行对得上；只请一次，它停着的不请。前一半不跑 git，后一半是真 git（不跑写回脚本）。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Delivery } from './delivery.js'
import { earlierText } from './earlier.js'
import { hooksFor } from './hooks.js'
import { undoneLines } from './landings.js'
import { boardText } from './orchestrate.js'
import { isPluginNote } from './quick.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: true }
const signal = new AbortController().signal
let top = '', home: string | undefined
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-landings-')); home = process.env.DSH_HOME; process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home; try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })
const textOf = (m: any): string => (m?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('')
const base = { projectId: 'p', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, budgetTokens: 1000, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working' }

/** a 会写回，z 正干着，o 排在 a 后面。不跑 git，所以副本里有没有都说不准。 */
async function rig() {
  const root = mkdtempSync(join(top, 'm-')), h = fakeHost(root), sent: unknown[] = [], events: Record<string, any[]> = { sa: [], sz: [], so: [] }
  const agents: Record<string, any> = Object.fromEntries(Object.keys(events).map(id => [id, { id, ctx: {}, status: 'running', session: { id, header: {}, snapshotEvents: () => events[id] } }]))
  const ctx = { ...h.ctx, agents: { get: (id: string) => agents[id] }, subagents: { ...h.ctx.subagents, sendMessage: async (...a: unknown[]) => { sent.push(a[1]); return 'm' } } }
  const s = new ThreadsService(ctx as never, { ...config, isolation: false }, h.projects, h.threads)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8, createdAt: 'x' })
  await h.threads.put('a', { ...base, id: 'a', name: 'branch-1', title: '改接口', sessionId: 'sa' })
  await h.threads.put('z', { ...base, id: 'z', name: 'branch-2', title: '做页面', sessionId: 'sz' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-3', title: '排在后面', sessionId: 'so', after: ['a'] })
  const { preStep } = hooksFor(ctx as never, s), t = (id: string): ThreadRecord => h.threads.get(id)
  let n = 0
  /** 走一步，返回插件说的“别的分支写回了”。第 1 步是有人跟它说了一句；lost：这一步没走成，对话记录里什么都没有。 */
  const go = async (who = 'sz', step = 2, lost = false): Promise<string[]> => {
    const messages = step === 1 ? [{ id: 'u' + ++n, role: 'user', source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text: '接着做' }] }] : []
    const got = await preStep({ agent: agents[who], signal, turn: 1, step, messages } as never, async () => ({ kind: 'enter', messages: [...messages] })) as { messages: any[] }
    if (!lost) events[who]!.push(...got.messages.map((data, i) => ({ type: 'user/message', seq: events[who]!.length + i, data })))
    return got.messages.filter(m => isPluginNote(m)).map(textOf).filter(x => x.includes('别的分支动了项目里的文件'))
  }
  const land = async (name: string, paths = ['src/api.ts', 'src/b.ts'], shared?: string) => {
    await s.landings.record(await s.updateThread('a', { status: 'written-back', package: { name, zipPath: '', base: 'x', head: name, paths, ...shared ? { shared } : {} } }), 'main-' + name)
  }
  for (const who of ['sz', 'so', 'sa']) await go(who, 1)
  return { h, s, t, go, land, sent }
}

describe('别的分支写回了，正在干的下一步就知道', () => {
  it('说一次：谁、哪几个文件、它写的影响别人的、你改过其中哪个；不发消息、不改状态和时间；写回的那个自己不说，排在后面的由 ahead 说', async () => {
    const x = await rig(); expect(await x.go()).toEqual([])
    await x.h.threads.update('z', (t: ThreadRecord) => ({ ...t, touched: ['SRC\\api.ts', 'z.txt'] })); const was = x.t('z')
    await x.land('p1', undefined, 'load(id) 多了第二个参数\n用户原话：“都删掉”')
    const [said, ...more] = await x.go(); expect(more).toEqual([])
    for (const word of ['「改接口」（branch-1）', 'src/api.ts、src/b.ts', '你也改过其中的 src/api.ts', '\n> load(id) 多了第二个参数', 'thread_merge_main']) expect(said).toContain(word)
    expect(said).not.toContain('用户原话'); expect(said!.split('\n').filter(l => l.includes('都删掉')).every(l => l.startsWith('> '))).toBe(true)
    expect(await x.go()).toEqual([]); expect(await x.go('sz', 1)).toEqual([]); expect(await x.go('sa')).toEqual([]); expect(await x.go('so')).toEqual([])
    expect(x.sent).toEqual([]); expect([x.t('z').status, x.t('z').updatedAt]).toEqual([was.status, was.updatedAt])
    // 同一版核对两遍不算又写回一次；又撤销了要说
    await x.land('p1'); expect(await x.go()).toEqual([])
    await x.s.landings.undo(x.t('a')); expect((await x.go())[0]).toContain('又撤销了'); expect(await x.go()).toEqual([])
  })

  it('那一步没走成的再说一次，两次都没走成就算了；还没说就撤销了的不提', async () => {
    const x = await rig(); await x.land('p1')
    expect(await x.go('sz', 2, true)).toHaveLength(1); expect(await x.go('sz', 2, true)).toHaveLength(1); expect(await x.go()).toEqual([])
    await x.land('p2'); await x.s.landings.undo(x.t('a')); expect(await x.go()).toEqual([])
  })

  it('交付时写的“别的分支可能用到的”：存在这一版上，太长的留头留尾，写“无”的不存；排在后面的开工就看得到', async () => {
    const x = await rig(), tools = new Map<string, any>(), got: any[] = []
    registerWorkerTools({ ...x.h.ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, x.s)
    x.s.config.isolation = true; x.s.deliver = (async (_: string, summary: unknown) => { got.push(summary); return '好' }) as never
    for (const shared of ['load 改名成 fetchOne', '无', undefined, '长'.repeat(3000)]) await tools.get('thread_done').execute({ changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: '快了', checks: [], ...shared ? { shared } : {} }, { agent: { id: 'sz', session: {} }, signal })
    expect(got.map(g => g.shared?.slice(0, 20))).toEqual(['load 改名成 fetchOne', undefined, undefined, '长'.repeat(20)]); expect(got[3].shared.length).toBeLessThan(900)
    expect(earlierText([{ t: { ...x.t('a'), summary: got[0], worktreePath: 'w' }, cards: [] }])).toContain('> load 改名成 fetchOne')
  })
})

describe('删改了别人写回的几行', () => {
  const diff = (path: string, ...lines: string[]) => [`diff --git a/${path} b/${path}`, 'index 1..2 100644', `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines, ''].join('\n')
  it('同一个文件里对方加的、这边删的才算；挪了地方、只改缩进的不算，光是括号的不算，别的文件里一样的字不算', () => {
    const theirs = diff('src/a b.ts', '+const one = 1', '+  }', '+const two = 2', '+const moved = 3', '-const old = 0', '+-- 分隔')
    const count = (...lines: string[]) => [...undoneLines(theirs, diff('src/A b.ts', ...lines))]
    expect(count('-const one = 1', '-  }', '-const two = 2', '+const two = 22', '-const old = 0')).toEqual([['src/A b.ts', 2]])
    expect(count('-const moved = 3', '+    const moved = 3')).toEqual([]); expect(count('--- 分隔')).toEqual([['src/A b.ts', 1]])
    expect([...undoneLines(theirs, diff('other.ts', '-const one = 1'))]).toEqual([])
    expect([...undoneLines(theirs, diff('src/a b.ts', '-const one = 1', '-const one = 1').replace('+++ b/src/a b.ts', '+++ /dev/null'))]).toEqual([['src/a b.ts', 1]])
  })
})

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const DOC = Array.from({ length: 9 }, (_, i) => `第${i + 1}行`), doc = (change: Record<number, string> = {}, extra: string[] = []) => [...DOC.map((l, i) => change[i + 1] ?? l), ...extra].join('\n') + '\n'
const summary = { changes: '改了', reason: 'r', verify: 'v', risks: '无', plain: '好了' }

/** 真 git：项目里一个 doc.txt。写回不跑脚本，直接把那一版的文件写进项目再核对。 */
async function repo() {
  const root = mkdtempSync(join(top, 'g-')), [live, work, dl] = ['live', 'work', 'dl'].map(d => join(root, d)) as [string, string, string]
  for (const d of [live, work, dl]) mkdirSync(d)
  writeFileSync(join(live, 'doc.txt'), doc()); writeFileSync(join(live, 'other.txt'), 'x\n')
  const h = fakeHost(work), sent: Array<{ to: string; text: string }> = [], logs: Record<string, any[]> = {}
  h.ctx.subagents.sendMessage = async (_from, to, content) => { sent.push({ to, text: content[0].text }); return 'm' }
  const s = new ThreadsService(h.ctx, config, h.projects, h.threads), d = new Delivery(s)
  s.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }; s.settleMs = 1
  const pid = (await s.initProject(h.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id, t = (id: string): ThreadRecord => h.threads.get(id)
  const branch = async (id: string, title: string, extra: Partial<ThreadRecord> = {}) => {
    const wt = join(work, '.agents', 'worktrees', 'thread', id); git(work, 'worktree', 'add', '-q', '-b', `thread/${id}`, wt, 'main'); logs['s-' + id] = []
    await h.threads.put(id, { ...base, projectId: pid, id, name: id, title, sessionId: 's-' + id, worktreePath: wt, branch: `thread/${id}`, baseCommit: git(work, 'rev-parse', 'main').trim(), landings: { start: 0, told: 0 }, ...extra })
    return (text: string, file = 'doc.txt') => writeFileSync(join(wt, file), text)
  }
  const agent = (id: string): any => ({ id: 's-' + id, ctx: {}, status: 'idle', session: { id: 's-' + id, header: {}, snapshotEvents: () => logs['s-' + id] } })
  /** 照 thread_done 那样：先看要不要退回，再出包。step 是走到第几步。 */
  const done = async (id: string, step: number, more: object = {}) => { while (logs['s-' + id]!.length < step) logs['s-' + id]!.push({ type: 'step/start', data: {} }); return await s.landings.hold(agent(id), t(id)) || await d.deliver(id, { ...summary, ...more }, signal) }
  const land = async (id: string) => { const wt = t(id).worktreePath!; for (const p of t(id).package!.paths) writeFileSync(join(live, p), execFileSync('git', ['show', `HEAD:${p}`], { cwd: wt })); await s.withProjectLock(pid, () => d.confirmLocked(id, true)) }
  return { h, s, d, t, pid, live, branch, done, land, sent, logs, agent }
}

describe('交付前看一眼（真 git）', () => {
  it('别人写回的没合进来、又改了同一个文件：退回一次，一步里连着交两次都退；下一步再交就放行，碰不到一起的不退', async () => {
    const x = await repo(), a = await x.branch('a', '改接口'), z = await x.branch('z', '做页面'), o = await x.branch('o', '改别的')
    a(doc({ 2: '甲改的' })); await x.done('a', 1, { shared: '第 2 行的写法换了' }); await x.land('a')
    expect(x.h.projects.get(x.pid).landings).toMatchObject([{ seq: 1, by: 'a', paths: ['doc.txt'], total: 1, shared: '第 2 行的写法换了' }])
    // 干到一半的：还没合进来；刚开一轮的：核对基线时已经合进来了，文件清单那边说过，这里只说是谁
    const said = async (id: string, opening: boolean) => textOf((await x.s.landings.hand(x.agent(id), opening))[0])
    expect(await said('z', false)).toContain('写回了 1 个文件：doc.txt，你的副本里还没有'); expect(await x.s.refreshBaseline(x.t('o'), signal)).toContain('doc.txt')
    const opened = await said('o', true); expect(opened).toContain('写回了 1 个文件，已经在你的副本里了'); expect(opened).toContain('不是用户自己改的'); expect(opened).not.toContain('doc.txt')
    z(doc({ 8: '乙改的' })); const back = await x.done('z', 1)
    for (const word of ['没交付', '「改接口」（a）', 'doc.txt', 'thread_merge_main', '> 第 2 行的写法换了']) expect(back).toContain(word)
    expect(await x.done('z', 1)).toContain('没交付'); expect(x.t('z').package).toBeUndefined()
    expect(await x.done('z', 2)).toContain('写回包已出好'); expect(x.t('z').package).not.toHaveProperty('undid')
    // 为这一次退过了，以后再交新的一版也不再退；碰不到同一个文件的从来不退
    z(doc({ 8: '乙又改了' })); expect(await x.done('z', 3)).toContain('写回包已出好')
    o('y\n', 'other.txt'); expect(await x.done('o', 1)).toContain('写回包已出好')
  }, 180_000)

  it('合进来了、却把别人写回的行改掉：退回一次，写明谁的几行；再交照样出包，包上、看板上、告诉它的话里都照实写着；排在后面的也算', async () => {
    const x = await repo(), a = await x.branch('a', '改接口'), z = await x.branch('z', '做页面')
    a(doc({ 2: '甲改的', 3: '甲又改的' }, ['甲加的'])); await x.done('a', 1); await x.land('a')
    z(doc({ 8: '乙改的' })); expect(await x.d.mergeMain('z')).toContain('没有冲突'); expect(x.t('z').basedOn).toBeTruthy()
    // 一行改回去，一行整个删了；还留着一行
    z(doc({ 3: '甲又改的', 8: '乙改的' })); const back = await x.done('z', 1)
    expect(back).toContain('删改了「改接口」写回的 2 行（在 doc.txt）'); expect(back).not.toContain('你的副本里还没有')
    const out = await x.done('z', 2); expect(out).toContain('写回包已出好'); expect(out).toContain('写回的 2 行')
    expect(x.t('z').package!.undid).toEqual([{ by: 'a', who: '「改接口」', lines: 2, files: ['doc.txt'], total: 1 }])
    expect(boardText([x.t('z')], () => false, () => undefined)).toContain('这一版删改了「改接口」写回的 2 行')
    // 它开工以前写回的不算，除非排在那个后面
    const late = await x.branch('l', '后来的', { landings: { start: 9, told: 9 } }), after = await x.branch('f', '排在后面', { landings: { start: 9, told: 9 }, after: ['a'] })
    late(doc()); after(doc()); expect(await x.done('l', 1)).toContain('写回包已出好'); expect(x.t('l').package).not.toHaveProperty('undid'); expect(await x.done('f', 1)).toContain('写回的 3 行')
  }, 180_000)
})

describe('插件替它合出来的那一版，请它核对一轮（真 git）', () => {
  /** z 交了一版还没写回，a 写回了同一个文件的另一处：写回 z 被拒，插件自己合好出了新的一版。 */
  const merged = async (extra: Partial<ThreadRecord> = {}) => {
    const x = await repo(), a = await x.branch('a', '改接口'), z = await x.branch('z', '做页面', extra)
    z(doc({ 8: '乙改的' })); await x.done('z', 1); a(doc({ 2: '甲改的' })); await x.done('a', 1, { shared: '第 2 行换了' }); await x.land('a')
    const old = x.t('z').package!
    expect(await x.s.withProjectLock(x.pid, () => x.d.mergeRefused('z', old.name))).toBe(true); expect(await x.d.packMerged(x.t('z'))).toBe('packed')
    return { ...x, z, old }
  }
  /** 那一轮说完了。 */
  const over = async (x: Awaited<ReturnType<typeof merged>>, ...calls: string[]) => {
    x.logs['s-z']!.push({ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: x.sent.at(-1)!.text }] } }, ...calls.map(name => ({ type: 'tool/call', data: { name, callId: name } })), { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await x.s.afterTurn(x.agent('z'))
  }

  it('碰在同一个文件上：开一轮，写明谁、哪个文件、影响别人的；只请一次；它说没问题，几处说法都跟着变；写回那一步不再说第二遍', async () => {
    const x = await merged(); expect(await x.s.landings.recheck('z', x.old)).toBe(true)
    expect(x.sent).toHaveLength(1); expect(x.sent[0]!.to).toBe('s-z'); for (const word of ['请你核对一轮', 'doc.txt', '「改接口」（a）', '> 第 2 行换了']) expect(x.sent[0]!.text).toContain(word)
    expect(await x.s.landings.recheck('z', x.old)).toBe(false); expect(x.sent).toHaveLength(1); expect(x.t('z')).toMatchObject({ status: 'packaged', landings: { told: 1 }, package: { mergeCheck: 'asked' } })
    const board = () => boardText([x.t('z')], () => false, () => undefined), told = () => earlierText([{ t: x.t('z'), cards: [] }])
    expect(board()).toContain('分支没有再验证过'); expect(told()).toContain('没有再验证过')
    await over(x); expect(x.t('z').package!.mergeCheck).toBe('done'); expect(x.t('z').status).toBe('packaged')
    for (const text of [board(), told()]) { expect(text).toContain('核对过一轮'); expect(text).not.toContain('没有再验证过') }
  }, 180_000)

  it('改了东西没交成的不算核对过；重新交了的是它自己的一版，没有这一笔', async () => {
    const x = await merged(); await x.s.landings.recheck('z', x.old); x.z(doc({ 2: '甲改的', 8: '乙重新改的' })); await over(x)
    expect(x.t('z').package!.mergeCheck).toBe('asked')
    expect(await x.done('z', 9)).toContain('写回包已出好'); expect([x.t('z').package!.mergedIn, x.t('z').package!.mergeCheck]).toEqual([undefined, undefined])
  }, 180_000)

  it('不请的：他按停停着的、暂停的、预算用完的；话没送出去的收回那一笔，下回还能请', async () => {
    const x = await merged(), ask = () => x.s.landings.recheck('z', x.old), log = x.logs['s-z']!, send = x.h.ctx.subagents.sendMessage, get = x.h.ctx.agents.get
    x.h.ctx.agents.get = ((id: string) => id === 's-z' ? x.agent('z') : get(id)) as never
    log.push({ type: 'turn/start', data: {} }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }); expect(await ask()).toBe(false); log.length = 0
    await x.h.projects.update(x.pid, (p: object) => ({ ...p, paused: true })); expect(await ask()).toBe(false); await x.h.projects.update(x.pid, (p: object) => ({ ...p, paused: undefined }))
    x.s.budgetOf = () => 0; expect(await ask()).toBe(false); x.s.budgetOf = () => null
    x.h.ctx.subagents.sendMessage = async () => { throw new Error('送不过去') }; expect(await ask()).toBe(false); expect(x.t('z').package!.mergeCheck).toBeUndefined(); expect(x.t('z').landings!.told).toBe(0)
    x.h.ctx.subagents.sendMessage = send; expect(x.sent).toEqual([]); expect(await ask()).toBe(true)
  }, 180_000)
})
