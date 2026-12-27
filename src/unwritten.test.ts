/** 不用写回的那几种：他点了“不写回”、分支把改动全撤了、压缩包被删了。真 git、真 PowerShell。起因见 unwritten.ts 开头。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Delivery } from './delivery.js'
import { boardText, declined, waitingFor } from './orchestrate.js'
import { runWriteback } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'
import { VOIDED_SAID } from './unwritten.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
const signal = new AbortController().signal, summary = { changes: '做了一份网页', reason: 'r', verify: 'v', risks: '无', plain: '多一份网页' }
let top = '', home: string | undefined
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-unwritten-')); home = process.env.DSH_HOME; process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home; try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

/** 一个分支，已经交了一版：新文件 page.html，old.txt 改过。goal 是空的就是用户直接聊的分支。 */
async function rig(extra: Partial<ThreadRecord> = {}) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'old.txt', 'v1\n')
  const h = fakeHost(work), agents = new Map<string, any>(), known = h.ctx.agents.get, events: any[] = [], steered: string[] = []
  ;(h.ctx as any).agents = { get: (id: string) => agents.get(id) ?? known(id) }
  const s = new ThreadsService(h.ctx, config, h.projects, h.threads); s.settleMs = 0; s.disk.settleMs = 0
  s.recyclePath = async (dir: string) => { rmSync(dir, { recursive: true, force: true }); return dir }
  const project = (await s.initProject(h.agent, { liveFolder: live, downloadsDir: dl }, signal)).project, wt = join(work, '.agents', 'worktrees', 'thread', 'b')
  agents.set(project.coordinatorSessionId, { ...h.agent, status: 'idle', followup: () => undefined, steer: () => undefined })
  git(work, 'worktree', 'add', '-q', '-b', 'thread/b', wt, 'main')
  const sb: any = { id: 'sb', ctx: {}, status: 'idle', session: { id: 'sb', header: {}, snapshotEvents: () => events }, inbox: { nextStep: [], nextTurn: [] }, steer: (m: any) => { steered.push(m.content[0].text) } }; agents.set('sb', sb)
  const now = new Date().toISOString(), main = git(work, 'rev-parse', 'main').trim()
  await h.threads.put('t', { id: 't', projectId: project.id, sessionId: 'sb', name: 'b', title: '星际穿越', goal: '', writeScopes: ['.'], worktreePath: wt, branch: 'thread/b', baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now, ...extra } as ThreadRecord)
  const d = new Delivery(s), t = () => h.threads.get('t')!, seen = () => ({ name: t().package!.name, head: t().package!.head })
  put(wt, 'page.html', '<p>页</p>'); put(wt, 'old.txt', 'v2\n'); await d.deliver('t', summary, signal)
  /** 分支走一轮：它叫了哪些工具，do 是这一轮里真的做了什么；kind 是怎么收的场 */
  let turn = 0
  const go = async (calls: string[], act: () => unknown = () => undefined, kind = 'completed') => {
    sb.status = 'running'; turn++; steered.length = 0
    await s.beforeStep(sb, signal, [{ source: { kind: 'user', rpcId: 'r' + turn }, content: [{ type: 'text', text: '说一句' }] }] as never)
    events.push({ type: 'turn/start', data: { turn } }, { type: 'user/message', data: { id: 'u' + turn, role: 'user', source: { kind: 'user', rpcId: 'r' + turn }, content: [{ type: 'text', text: '说一句' }] } }, ...calls.map((name, i) => ({ type: 'tool/call', data: { turn, callId: `c${turn}-${i}`, name, arguments: '{}' } })))
    await act()
    await s.onTurnStopping(sb, signal)
    events.push({ type: 'turn/end', data: { turn, reason: { kind } } }); sb.status = 'idle'; await s.afterTurn(sb)
    return steered.length
  }
  const undo = () => { unlinkSync(join(wt, 'page.html')); put(wt, 'old.txt', 'v1\n') }
  return { s, h, d, t, seen, sb, wt, live, dl, work, project, go, undo, board: () => boardText([t()], () => false, () => undefined) }
}

describe('不写回', () => {
  it.concurrent('点了：不再等他看、不亮，看板告诉中控别再问；文件和压缩包都在；撤销就回来；只聊天、问他话再答，都还算数', async () => {
    const x = await rig(); expect(x.t()).toMatchObject({ status: 'packaged', unread: { kind: 'packaged' } })
    expect(await x.s.unwritten.decline('t', x.seen(), true)).toBe('')
    expect(declined(x.t())).toBe(true); expect(x.t()).toMatchObject({ status: 'packaged' }); expect(x.t().unread).toBeUndefined()
    expect(x.board()).toContain('用户点了“不写回”'); expect(waitingFor({ after: ['t'] }, [x.t()])).toHaveLength(1)
    expect([existsSync(join(x.wt, 'page.html')), existsSync(x.t().package!.zipPath)]).toEqual([true, true])
    await x.go([]); expect(declined(x.t())).toBe(true)
    await x.s.updateThread('t', c => ({ ...c, askedFrom: 'packaged', status: 'waiting-user' })); await x.s.updateThread('t', { status: 'packaged' }); expect(declined(x.t())).toBe(true)
    await x.s.completeThread(x.t(), 'user'); await x.s.kept(); await x.s.reopenThread(x.t()); expect(x.t().status).toBe('packaged'); expect(declined(x.t())).toBe(true)
    expect(await x.s.unwritten.decline('t', x.seen(), false)).toBe(''); expect(declined(x.t())).toBe(false)
  })
  it.concurrent('以后改主意：照样写得回去；写回、撤销以后那一笔不算了；又交了新的一版也不算；看的不是手上这一版不收', async () => {
    const x = await rig(); await x.s.unwritten.decline('t', x.seen(), true)
    expect((await runWriteback(x.s, 't', 'Check')).ok).toBe(true); expect(declined(x.t())).toBe(true)
    expect((await runWriteback(x.s, 't', 'Apply')).ok).toBe(true); expect(x.t().status).toBe('written-back'); expect(x.t().package!.declined).toBeUndefined()
    expect(readFileSync(join(x.live, 'old.txt'), 'utf8')).toBe('v2\n')
    expect(await x.s.unwritten.decline('t', x.seen(), true)).toContain('没有等着写回的')
    expect((await runWriteback(x.s, 't', 'Undo')).ok).toBe(true); expect(x.t().status).toBe('packaged'); expect(declined(x.t())).toBe(false)
    const y = await rig(), old = y.seen(); await y.s.unwritten.decline('t', old, true); put(y.wt, 'more.txt', 'x'); await y.d.deliver('t', summary, signal)
    expect(declined(y.t())).toBe(false); expect(y.t().unread?.kind ?? 'packaged').toBe('packaged'); expect(await y.s.unwritten.decline('t', old, true)).toBe(Delivery.NEWER_VERSION)
  })
})

describe('分支把交过的改动全撤了', () => {
  it.concurrent('他报的那一种：删掉以后又来交付，那一版当场作废，告诉它不用交了；停下来不催、不亮；有任务的分支也一样', async () => {
    for (const goal of ['', '写一份文档']) {
      const x = await rig({ goal }), zip = x.t().package!.zipPath; let said = ''
      expect(await x.go(['pwsh', 'thread_done'], async () => { x.undo(); said = await x.d.deliver('t', summary, signal) })).toBe(0)
      expect(said).toBe(VOIDED_SAID); expect(x.t()).toMatchObject({ status: 'working', withdrawn: true }); expect([x.t().package, x.t().stopped, x.t().unread]).toEqual([undefined, undefined, undefined])
      expect(await x.go([])).toBe(0); expect(x.t().stopped).toBeUndefined(); await x.s.reconcile(); expect(x.t().stopped).toBeUndefined()
      await x.s.disk.idle(); expect(existsSync(zip)).toBe(false)
      // 后来又做了别的没交：照旧催；交了就是新的一版
      expect(await x.go(['write'], () => put(x.wt, 'new.txt', 'x'))).toBe(1)
      await x.d.deliver('t', summary, signal); expect(x.t()).toMatchObject({ status: 'packaged' }); expect(x.t().withdrawn).toBeUndefined()
    }
  })
  it.concurrent('只删了、没来交付的，一轮收场时自己看出来；没提交的改动、只撤了一半、他按了停、只聊天的都不动', async () => {
    const x = await rig(); await x.go(['pwsh'], x.undo); expect(x.t().package).toBeUndefined(); expect(x.t()).toMatchObject({ status: 'working', withdrawn: true })
    const y = await rig(); await y.go(['pwsh'], () => unlinkSync(join(y.wt, 'page.html'))); expect(y.t().status).toBe('packaged')
    await y.go(['pwsh'], () => { put(y.wt, 'old.txt', 'v1\n'); put(y.wt, '另一个.txt', 'x') }); expect(y.t().status).toBe('packaged')
    const z = await rig(); await z.go(['pwsh'], z.undo, 'aborted'); expect(z.t().status).toBe('packaged'); await z.go([]); expect(z.t().status).toBe('packaged')
    expect(await z.s.unwritten.settle('t')).toBe(true)
  })
  it.concurrent('以前留下来的：DSH 启动后看一遍就收走；收起来的，重新启用时收走；写回过的、正在干活的不动', async () => {
    const x = await rig(); x.undo(); await x.s.unwritten.recheck(); expect(x.t().package).toBeUndefined()
    const y = await rig(); y.undo(); await y.s.completeThread(y.t(), 'user'); await y.s.kept(); await y.s.unwritten.recheck(); expect(y.t().package).toBeDefined()
    await y.s.reopenThread(y.t()); await y.s.withProjectLock(y.project.id, async () => undefined); expect(y.t().package).toBeUndefined()
    const z = await rig(); await runWriteback(z.s, 't', 'Apply'); await z.s.unwritten.recheck(); expect(z.t()).toMatchObject({ status: 'written-back' }); expect(z.t().package).toBeDefined()
    const w = await rig(); w.undo(); w.sb.status = 'running'; await w.s.unwritten.recheck(); expect(w.t().package).toBeDefined()
  })
})

describe('压缩包被删了', () => {
  it.concurrent('检查时说人话、带 gone，什么都不动；重新打包还是原来那一版，接着能写回', async () => {
    const x = await rig(), was = structuredClone(x.t().package!); unlinkSync(was.zipPath)
    const r = await runWriteback(x.s, 't', 'Check'); expect(r).toMatchObject({ ok: false, gone: true, status: 'packaged' }); expect(r.output).not.toMatch(/Expand-Archive|path/i)
    // 分支后来又改的不带进去
    put(x.wt, 'old.txt', 'v3\n')
    expect(await x.d.rebuild('t', x.seen())).toBe(''); expect(x.t().package).toEqual(was); expect(existsSync(was.zipPath)).toBe(true)
    expect((await runWriteback(x.s, 't', 'Check')).ok).toBe(true); expect((await runWriteback(x.s, 't', 'Apply')).ok).toBe(true); expect(readFileSync(join(x.live, 'old.txt'), 'utf8')).toBe('v2\n')
  })
  it.concurrent('解开的那一份还在就接着用；写回、撤销时连它也没了，自己照原样补上，撤销找得到备份', async () => {
    const x = await rig(), zip = x.t().package!.zipPath, dir = zip.replace(/\.zip$/, '')
    expect((await runWriteback(x.s, 't', 'Check')).ok).toBe(true); unlinkSync(zip); expect((await runWriteback(x.s, 't', 'Check')).ok).toBe(true)
    writeFileSync(join(dir, 'files', 'old.txt'), '被改过'); expect(await runWriteback(x.s, 't', 'Check')).toMatchObject({ ok: false, gone: true })
    rmSync(dir, { recursive: true }); expect((await runWriteback(x.s, 't', 'Apply')).ok).toBe(true); expect(existsSync(join(x.live, 'page.html'))).toBe(true)
    await x.s.withProjectLock(x.project.id, async () => undefined); await x.s.disk.idle(); rmSync(dir, { recursive: true, force: true }); rmSync(zip, { force: true })
    expect((await runWriteback(x.s, 't', 'Undo')).ok).toBe(true); expect([existsSync(join(x.live, 'page.html')), readFileSync(join(x.live, 'old.txt'), 'utf8')]).toEqual([false, 'v1\n'])
  })
  it.concurrent('放压缩包的文件夹没了、看的不是手上这一版：说清楚，不硬来', async () => {
    const x = await rig(); expect(await x.d.rebuild('t', { ...x.seen(), head: 'x' })).toBe(Delivery.NEWER_VERSION)
    rmSync(x.dl, { recursive: true }); expect(await x.d.rebuild('t', x.seen())).toContain('文件夹不存在'); expect(x.t().status).toBe('packaged')
  })
})
