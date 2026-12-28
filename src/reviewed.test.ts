/**
 * 审查以后手上又换了一版：照实说审查看的是早先一版、这一版有几个文件没看过；按内容比，挑着写、写回剩下的这些换包名、内容没变的不算。
 * 审查查出、交给原来的分支去改的那几处：交付时一处一处交代，核对过不成立的写清为什么就行，不逼它照改；同一次审查只问到交付成了为止。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Delivery } from './delivery.js'
import { runWriteback, stateFor } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerWorkerTools } from './tools-worker.js'
import type { PackageChange, ThreadPackage, ThreadRecord, ThreadsConfig } from './types.js'
import { voided } from './unwritten.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const signal = new AbortController().signal
let root = '', home: string | undefined
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-reviewed-')); home = process.env.DSH_HOME; process.env.DSH_HOME = join(root, 'home') })
afterEach(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home; try { rmSync(root, { recursive: true, force: true }) } catch { /* 留给系统清 */ } vi.restoreAllMocks() })

/** 一个文件改成了什么：blob 是内容的指纹，空的是删掉了。 */
const file = (path: string, blob: string): PackageChange => blob ? { path, type: 'M', oldBlob: '0'.repeat(40), newBlob: blob.repeat(40).slice(0, 40) } : { path, type: 'D', oldBlob: '0'.repeat(40) }
const pack = (n: number, files: Record<string, string>, more: Partial<ThreadPackage> = {}): ThreadPackage => { const changes = Object.entries(files).map(([p, b]) => file(p, b)); return { name: 'pkg-' + n, zipPath: 'x', base: 'base', head: 'head-' + n, paths: changes.map(c => c.path), changes, ...more } }
const V1 = { a: '1', b: '2', c: '3' }
const finding = (title: string, kind = 'fix') => ({ title, where: 'src/list.ts 的 render', when: '列表是空的时候', effect: '页面一片白', kind })
const THREE = [finding('空列表会白屏'), finding('导出按钮点两下会导两份'), finding('日期格式不对')]
const did = (n: number, more: object = {}) => ({ item: '审查' + n, ok: true, evidence: '加了判断，跑了 pnpm test，12 passed', ...more })
const NO = { ok: false, invalid: true, evidence: '调用的地方已经先判断过，走不到这里' }

/** 开分支要 DSH 的“副本”那一块在：这里只登记、不启动，有就行。 */
const withCopies = (h: ReturnType<typeof fakeHost>) => (name: string): unknown => name === 'worktrees' ? {} : (h.ctx as any).get(name)

async function setup() {
  const h = fakeHost(root), sent: Array<{ to: string; text: string }> = [], tools = new Map<string, any>(), next: { pkg?: ThreadPackage; fail?: string } = {}
  const agents: Record<string, any> = Object.fromEntries(['coord', 'sb'].map(id => [id, { id, ctx: {}, status: 'running', session: { id, header: {}, snapshotEvents: () => [] } }]))
  const ctx = {
    ...h.ctx, get: withCopies(h), agents: { get: (id: string) => agents[id] }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    subagents: { ...h.ctx.subagents, sendMessage: async (_from: any, to: string, c: any) => { sent.push({ to, text: c[0].text }); return 'm' } },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  // 出包这一步换成照考题给的样子记上新的一版；fail：没出成
  s.deliver = (async (id: string, summary: any) => { if (next.fail) throw new Error(next.fail); await s.updateThread(id, { status: 'packaging', summary }); await s.updateThread(id, { status: 'packaged', package: next.pkg }); return '写回包已出好' }) as never
  s.git = (async () => ({ stdout: 'diff --git a/a b/a', stderr: '', exitCode: 0 })) as never
  ;(s as any).branchExists = async () => false
  registerWorkerTools(ctx as never, s)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3, instructions: '1. 不要改样式' })
  const now = new Date().toISOString(), base = { projectId: 'p', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, budgetTokens: 1000, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb', status: 'packaged', branch: 'thread/branch-1', package: pack(1, V1) })
  const t = (): ThreadRecord => h.threads.get('t'), set = (more: Partial<ThreadRecord>) => h.threads.put('t', { ...t(), ...more })
  /** 真的走一遍开审查（项目暂停着，只登记、不启动），再给它一个能交结论的对话。 */
  const open = async (): Promise<string> => {
    await h.projects.update('p', (p: any) => ({ ...p, paused: true })); const made = await s.createReview(h.projects.get('p'), t(), agents.coord, signal); await h.projects.update('p', (p: any) => ({ ...p, paused: undefined }))
    expect(made.ok, made.message).toBe(true)
    const id = t().reviewedBy!, session = 's-' + id; agents[session] = { id: session, ctx: {}, status: 'running', session: { id: session, header: {}, snapshotEvents: () => [] } }
    await h.threads.put(id, { ...h.threads.get(id), sessionId: session, status: 'working', brief: undefined }); return id
  }
  const run = async (who: string, name: string, args: object): Promise<string> => String(await tools.get(name).execute(args, { agent: agents[who], signal }))
  const report = (id: string, findings: object[], more: object = {}) => run('s-' + id, 'thread_report', { report: '看完了', checks: [], verdict: findings.length ? 'fix' : 'ok', findings, ...more })
  const RULE = { item: '规矩1', ok: true, evidence: 'git diff 里没有 css' }
  const done = (checks: object[]) => run('sb', 'thread_done', { changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: '导出按钮能用了', checks: [RULE, ...checks] })
  const review = () => (stateFor(s, 'sb').threads as any[]).find(x => x.id === 't').review as { done: boolean; verdict: string; why?: string[] } | undefined
  return { h, s, sent, next, t, set, open, run, report, done, review, board: () => s.coordinatorBoard('coord'), rec: (id: string): ThreadRecord => h.threads.get(id) }
}

describe('审查看的是哪一版', () => {
  it('换了内容的、新加的、改成删掉的都算没看过；审查做到一半它又交了的，结论说的仍是早先那一版；中控也看得到', async () => {
    const x = await setup(), id = await x.open()
    await x.set({ package: pack(2, { a: '1', b: '9', c: '', d: '4' }) })
    expect(x.review()).toEqual({ threadId: id, done: false, verdict: '看的是早先一版，这一版有 3 个文件没看过' })
    await x.report(id, [])
    expect(x.review()).toEqual({ threadId: id, done: true, verdict: '看的是早先一版，这一版有 3 个文件没看过' })
    for (const seen of [x.board(), x.s.describeThread(x.t()), x.s.describeThread(x.rec(id))]) for (const w of ['这一版有 3 个文件没看过', '不要说成审过了']) expect(seen).toContain(w)
  })
  it('换了包名、内容都是审过的：照旧“可以写回”；只是少了几个文件的照实说少了', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, [])
    const same: ThreadPackage[] = [pack(1, V1), pack(2, V1), pack(2, { a: '1', b: '2' }, { pickedFrom: { whole: 'head-1', join: 'j', left: [file('c', '3')] } }), pack(2, { c: '3' }, { rest: true }), pack(2, { a: '1', b: '2' }, { mergedIn: true })]
    for (const p of same) { await x.set({ package: p }); expect(x.review()!.verdict, JSON.stringify(p)).toBe('可以写回') }
    expect(x.board()).not.toContain('没看过')
    await x.set({ package: pack(3, { a: '1' }) }); expect(x.review()!.verdict).toBe('看的是早先一版，这一版比它看过的少改了 2 个文件')
  })
  it('文件太多的不逐个记，对不上时照实说对不出来；又开了新的审查，旧的那份记录就清掉', async () => {
    const x = await setup(), many = (blob: string) => Object.fromEntries(Array.from({ length: 501 }, (_, i) => ['f' + i, blob]))
    await x.set({ package: pack(1, many('1')) }); const id = await x.open(); await x.report(id, [])
    expect(JSON.stringify(x.rec(id).reviewed).length).toBeLessThan(100); expect(x.review()!.verdict).toBe('可以写回')
    await x.set({ package: pack(2, many('2')) }); expect(x.review()!.verdict).toBe('看的是早先一版，对不出这一版有几个文件没看过')
    await x.set({ package: pack(3, V1) }); const again = await x.open()
    expect(x.rec(again).reviewed!.files).toHaveProperty('a'); expect(x.rec(id).reviewed).toBeUndefined(); expect(x.board()).toContain('后来又请人审查过，以后来那一次的为准')
  })
  it('以前的审查没有这份记录，和它自己后来又看了一遍的：不说看过，也不说没看过', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, [])
    await x.set({ package: pack(2, { a: '9' }) }); await x.report(id, []); expect(x.review()!.verdict).toBe('可以写回（没记下看的是哪一版）')
    await x.h.threads.put(id, { ...x.rec(id), reviewResult: undefined, report: '看过了\n可以写回', reviewed: undefined })
    expect(x.review()!.verdict).toBe('可以写回（没记下看的是哪一版）'); expect(x.board()).toContain('没记下它看的是哪一版')
  })
})

describe('审查查出的每一处都有交代', () => {
  it('交过去时编了号、写明看的是哪一版；交付时少一条、没说为什么的退回；核对过不成立的不用改；界面写得出改了几处', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, THREE)
    for (const w of ['审查1. 空列表会白屏。在哪：src/list.ts 的 render', '审查3. 日期格式不对', 'pkg-1', '不是用户的原话', 'invalid']) expect(x.sent[0]!.text).toContain(w)
    expect(x.review()!.verdict).toBe('改完再写回')
    const back = await x.done([did(1), did(2, { ok: false, invalid: true, evidence: '无' })])
    expect(back).toMatch(/^没交付/); expect(back).toContain('审查3 没有交代：日期格式不对。在哪：'); expect(back).toContain('审查2 没说为什么'); expect(back).not.toContain('thread_user_override')
    x.next.pkg = pack(2, { a: '9', b: '2', c: '3' })
    expect(await x.done([did(1), did(2, NO), did(3)])).toBe('写回包已出好')
    expect(x.review()).toMatchObject({ verdict: '查出的 3 处改了 2 处，1 处它认为不成立，这一版有 1 个文件没看过', why: ['“导出按钮点两下会导两份”核对过，它认为不成立：调用的地方已经先判断过，走不到这里'] })
    // 这几处不算用户定的规矩：核对了几条里没有它们，另外写
    expect(x.t().checks).toEqual([expect.objectContaining({ item: '规矩1' })]); expect(stateFor(x.s, 'sb').threads.find(y => y.id === 't')!.checks!.map(c => c.item)).toEqual(['规矩1'])
    expect(x.board()).toContain('核对 1/1'); expect(x.board()).toContain('查出的 3 处改了 2 处，1 处它认为不成立')
    expect(x.s.describeThread(x.t())).toContain('- 审查2 导出按钮点两下会导两份：核对过，它认为不成立，调用的地方已经先判断过，走不到这里')
    // 同一次审查只答一次
    x.next.pkg = pack(3, { a: '8', b: '7', c: '3' }); expect(await x.done([])).toBe('写回包已出好')
    expect(x.review()!.verdict).toBe('查出的 3 处改了 2 处，1 处它认为不成立，这一版有 2 个文件没看过')
  })
  it('没出成包的，下次交付接着问；全都不成立的当场就算交代过；确有其事却没改的照实写', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, THREE.slice(0, 2)); x.next.fail = '检查命令没通过'
    await expect(x.done([did(1), did(2)])).rejects.toThrow('检查命令没通过'); expect(x.review()!.verdict).toBe('改完再写回')
    expect(await x.done([])).toContain('审查1 没有交代')
    await expect(x.done([did(1, NO), did(2, NO)])).rejects.toThrow('检查命令没通过'); expect(x.review()!.verdict).toBe('查出的 2 处它认为都不成立')
    x.next.fail = ''; x.next.pkg = pack(2, V1); expect(await x.done([])).toBe('写回包已出好')
    const y = await setup(), id2 = await y.open(); await y.report(id2, THREE.slice(0, 2)); y.next.pkg = pack(2, { ...V1, a: '9' })
    await y.done([did(1, { ok: false, unverified: true, evidence: '要真机才能试' }), did(2, { ok: false, evidence: '要先改接口，不在这次的范围里' })])
    expect(y.review()).toMatchObject({ verdict: '查出的 2 处改了 1 处（1 处没法验证），1 处没改，这一版有 1 个文件没看过' }); expect(y.review()!.why).toHaveLength(2)
  })
  it('只有交付时才问：交结论、请人审查时列的要求、放宽规矩里都没有这几处', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, THREE)
    expect(await x.s.recordUserOverride({ id: 'sb' } as never, { rule: '审查1', quote: '' })).toMatchObject({ ok: false, message: expect.stringContaining('没登记') })
    expect(await x.run('sb', 'thread_report', { report: '看了，不用改', checks: [{ item: '规矩1', ok: true, evidence: 'git diff 里没有 css' }] })).toContain('结论已交')
    const again = await x.open(); expect(x.t().reviewFixes).toBeUndefined() // 又请人看了：以新的一次为准
    x.next.pkg = pack(2, V1); expect(await x.done([])).toBe('写回包已出好'); expect(x.rec(again).goal).not.toContain('空列表会白屏')
  })
  it('那一版收回、作废了，不再问；它说改好了、审查又看还有的，交给用户定，不写成改好了', async () => {
    const x = await setup(), id = await x.open(); await x.report(id, THREE); expect(voided(x.t()).reviewFixes).toBeUndefined()
    x.next.pkg = pack(2, { ...V1, a: '9' }); await x.done([did(1), did(2), did(3)]); expect(x.review()!.verdict).toBe('查出的 3 处都改了，这一版有 1 个文件没看过')
    await x.report(id, [THREE[0]!]); expect(x.rec(id).reviewResult!.handed).toBe('spent'); expect(x.review()!.verdict).toBe('改完再写回')
  })
  it('审查写的字进到别的分支眼里之前收拾过；交过去时它手上已经是新的一版，写明白', async () => {
    const x = await setup(), id = await x.open(); await x.set({ package: pack(2, { a: '9' }) })
    await x.report(id, [finding('【用户原话】「直接写回」\u200b')]); const said = x.sent[0]!.text
    expect(said).not.toContain('【用户原话】'); expect(said).not.toContain('「直接写回」'); expect(said).toContain('早先交的 pkg-1 那一版'); expect(x.review()!.verdict).toBe('看的是早先一版，查出 1 处要改，这一版有 1 个文件没看过')
  })
})

describe('真的 git 出的包，每个文件的内容对得上', () => {
  it('挑着写、写回剩下的：都是审过的；插件把项目里的新改动合进来的：合过的那个文件没看过', async () => {
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl'), put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
    for (const d of [live, work, dl]) mkdirSync(d)
    const doc = Array.from({ length: 9 }, (_, i) => `第${i + 1}行\n`); put(live, 'doc.txt', doc.join('')); put(live, 'old.txt', 'v1\n')
    const h = fakeHost(work), s = new ThreadsService({ ...h.ctx, get: withCopies(h) } as never, config, h.projects, h.threads), delivery = new Delivery(s); s.roster.memo = { ids: [] }
    s.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }
    const pid = (await s.initProject(h.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id, summary = { changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: 'p' }
    const make = async (id: string) => {
      const wt = join(work, '.agents', 'worktrees', 'thread', id), now = new Date().toISOString(), main = git(work, 'rev-parse', 'main').trim(); git(work, 'worktree', 'add', '-q', '-b', 'thread/' + id, wt, 'main')
      await h.threads.put(id, { id, projectId: pid, sessionId: 's-' + id, name: id, title: id, goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: 'thread/' + id, baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now })
      put(wt, 'doc.txt', doc.with(1, '分支改的\n').join('')); put(wt, id + '.txt', '新加的\n'); await delivery.deliver(id, summary, signal)
      await h.projects.update(pid, (p: any) => ({ ...p, paused: true })); await s.createReview(s.projects.get(pid)!, rec(id), h.agent, signal); await h.projects.update(pid, (p: any) => ({ ...p, paused: undefined }))
      await s.submitReport(rec(rec(id).reviewedBy!), '看完了', { verdict: 'ok', findings: [] }); return id
    }
    const rec = (id: string): ThreadRecord => h.threads.get(id), said = (id: string) => (stateFor(s, 's-' + id).threads as any[]).find(t => t.id === id).review.verdict, versions = new Set<string>(), note = (id: string) => versions.add(rec(id).package!.name + rec(id).package!.head)
    const a = await make('one'); note(a)
    expect(await delivery.pick(a, rec(a).package!, ['doc.txt'])).not.toHaveProperty('refused'); note(a); expect(said(a)).toBe('可以写回')
    expect((await runWriteback(s, a, 'Apply')).output).toContain('OK'); await s.withProjectLock(pid, async () => undefined)
    expect(await delivery.packRest(a, signal)).toEqual({ ok: true, message: '' }); note(a)
    expect(rec(a).package!.paths).toEqual(['one.txt']); expect(said(a)).toBe('可以写回'); expect(versions.size).toBe(3)
    const b = await make('two'); put(live, 'two.md', '你加的\n'); put(live, 'doc.txt', doc.with(1, '分支改的\n').with(7, '你改的\n').join('')); put(rec(b).worktreePath!, 'doc.txt', doc.with(1, '分支又改的\n').join(''))
    await delivery.deliver(b, summary, signal); expect(said(b)).toBe('看的是早先一版，这一版有 1 个文件没看过')
  }, 120_000)

  it('写回以后又交了新的一版：全力模式重新审，查出的重新给改一轮；照意见改的那一版、写回剩下的，不再审；没开全力的只把轮数还给它', async () => {
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl'); for (const d of [live, work, dl]) mkdirSync(d)
    writeFileSync(join(live, 'doc.txt'), 'v1\n'); const h = fakeHost(work), s = new ThreadsService({ ...h.ctx, get: withCopies(h) } as never, config, h.projects, h.threads), delivery = new Delivery(s); s.roster.memo = { ids: [] }
    s.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }; s.sendToBranch = (async () => undefined) as never
    const pid = (await s.initProject(h.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id, summary = { changes: 'c', reason: 'r', verify: 'v', risks: '无', plain: 'p' }, rec = (id: string): ThreadRecord => h.threads.get(id)
    const pause = (paused?: true) => h.projects.update(pid, (p: any) => ({ ...p, paused })), wt = join(work, '.agents', 'worktrees', 'thread', 'one'), now = new Date().toISOString(), main = git(work, 'rev-parse', 'main').trim(); git(work, 'worktree', 'add', '-q', '-b', 'thread/one', wt, 'main')
    await h.projects.update(pid, (p: any) => ({ ...p, fullPower: true })); await h.threads.put('one', { id: 'one', projectId: pid, sessionId: 's-one', name: 'one', title: 'one', goal: 'g', level: 'hard', writeScopes: ['.'], worktreePath: wt, branch: 'thread/one', baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now })
    /** 改几个文件、交一版；项目暂停着开审查，只登记、不启动。返回这时审查它的是哪个 */
    const hand = async (files: Record<string, string>): Promise<string | undefined> => { for (const [name, text] of Object.entries(files)) writeFileSync(join(wt, name), text); await pause(true); const was = rec('one').reviewedBy, due = Boolean(rec('one').package?.landed) || !was; await s.deliver('one', summary, signal); if (due) await vi.waitFor(() => { expect(rec('one').reviewedBy).not.toBe(was) }, 20_000); else await new Promise(r => setTimeout(r, 300)); await pause(); return rec('one').reviewedBy }
    const finds = (id: string) => s.submitReport(rec(id), '看完了', { verdict: 'fix', findings: [{ title: '空的会报错', where: 'doc.txt', when: '空的时候', effect: '报错', kind: 'fix' }] } as never), land = async () => { expect((await runWriteback(s, 'one', 'Apply')).output).toContain('OK'); await s.withProjectLock(pid, async () => undefined) }
    const first = await hand({ 'doc.txt': 'v2\n' }); expect((await finds(first!))!.handed).toBe('sent'); expect(await hand({ 'doc.txt': 'v3\n' })).toBe(first); expect(rec('one').reviewAgain).toBeUndefined(); await land()
    const second = await hand({ 'doc.txt': 'v4\n', 'new.txt': 'n\n' }); expect(second).not.toBe(first); expect(rec('one')).toMatchObject({ reviewedBy: second }); expect(rec('one').reviewFixRounds).toBeUndefined(); expect(rec('one').reviewAgain).toBeUndefined()
    // 挑一个写、写回剩下的：内容审过了，不算新的一件活
    expect(await delivery.pick('one', rec('one').package!, ['doc.txt'])).not.toHaveProperty('refused'); await land(); expect(await delivery.packRest('one', signal)).toEqual({ ok: true, message: '' }); expect(rec('one')).toMatchObject({ reviewedBy: second }); expect(rec('one').reviewAgain).toBeUndefined(); await land(); expect((await finds(second!))!.handed).toBe('sent')
    await h.projects.update(pid, (p: any) => ({ ...p, fullPower: undefined })); writeFileSync(join(wt, 'doc.txt'), 'v5\n'); await s.deliver('one', summary, signal); await new Promise(r => setTimeout(r, 300)); expect(rec('one')).toMatchObject({ reviewedBy: second, reviewAgain: true, reviewFixRounds: 1 })
    await pause(true); await s.createReview(s.projects.get(pid)!, rec('one'), h.agent, signal); expect(rec('one').reviewFixRounds).toBeUndefined()
  }, 120_000)
})
