/**
 * 开分支先说会改到哪。和还没做完的分支写的是同一个文件：插件自动排在它后面；只是同一个文件夹、哪里都可能改的，照常同时做。
 * 排了先后的：前面那个写回了、标成已完成、删掉了，后面的自己开始；前面那个停着不动，后面的要写明它停在哪。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stateFor } from './routes.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: false }
const signal = new AbortController().signal
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-scopes-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const said = (text: string, n = 0) => ({ type: 'user/message', data: { id: `m${n}`, source: { kind: 'user', rpcId: 'r' + n }, content: [{ type: 'text', text }] } })
const WORDS = '把登录、导出、文档都弄一下，再查查为什么慢，另外新开一个分支'
/** 有重叠、照常同时开的，回给中控的那句话的后半句。 */
const BOTH = '，不用你排先后：真改到同一个文件时，插件会当场告诉两边。'

async function setup() {
  const h = fakeHost(root), opened: string[] = [], tools = new Map<string, any>(), worker = new Map<string, any>(), events: unknown[] = [said(WORDS)]
  const agents: Record<string, any> = { coord: { id: 'coord', ctx: {}, status: 'running', session: { id: 'coord', header: {}, snapshotEvents: () => events } } }
  const ctx = {
    ...h.ctx, agents: { get: (id: string) => agents[id] }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } },
    subagents: { ...h.ctx.subagents, startActivation: async (a: any) => { opened.push(a.name); agents[a.childId] = { id: a.childId, ctx: {}, status: 'running', session: { id: a.childId, header: {}, snapshotEvents: () => [] } }; return { childId: a.childId, name: a.name, result: new Promise(() => undefined), dispose: async () => undefined } } },
  }
  const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
  ;(s as any).branchExists = async () => false
  registerCoordinatorTools(ctx as never, s); registerWorkerTools({ ...ctx, tools: { register: (t: any) => { worker.set(t.name, t); return () => undefined } } } as never, s)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8 })
  const run = async (name: string, args: Record<string, unknown>) => String(await tools.get(name).execute(args, { agent: agents.coord, signal }))
  /** 中控照用户的话开一个改文件的分支。 */
  const create = (title: string, writeScopes: string[] | undefined, more: Record<string, unknown> = {}) => run('thread_create', { title, goal: '做 ' + title, done: ['做好了'], ...writeScopes ? { writeScopes } : {}, quote: WORDS, ...more })
  const byTitle = (title: string): ThreadRecord => s.threadsOf('p').find(t => t.title === title)!
  /** 那个分支这一轮做完了，Agent 被 DSH 收走。 */
  const idle = (title: string) => { delete agents[byTitle(title).sessionId!] }
  /** 用户在那个分支里说了一句，分支照着叫一个工具。 */
  const inBranch = (title: string, words: string, name: string, args: Record<string, unknown>) => { const id = byTitle(title).sessionId!; return worker.get(name).execute(args, { agent: { id, session: { id, header: {}, snapshotEvents: () => [said(words, 1)] } }, signal }).then(String) }
  const queue = () => s.launchQueued(h.projects.get('p'), agents.coord)
  const waits = (title: string) => stateFor(s, 'coord').threads.find(t => t.title === title)?.waitingFor
  return { h, s, agents, opened, run, create, byTitle, idle, inBranch, queue, waits }
}

describe('开分支先说会改到哪', () => {
  it('要改文件的任务没说：退回去，告诉它先查、实在说不准才填 "."；只调查的、没任务的照旧能开', async () => {
    const x = await setup()
    const back = await x.create('登录', undefined)
    expect(back).toMatch(/^没开：/); for (const w of ['writeScopes', '查找工具', '"."']) expect(back).toContain(w)
    expect(await x.create('登录', [])).toMatch(/^没开：/); expect(x.opened).toEqual([]); expect(x.s.threadsOf('p')).toEqual([])
    expect(await x.create('查慢', undefined, { kind: 'research' })).toContain('已开分支')
    expect(await x.run('thread_create', { quote: WORDS })).toContain('已开分支')
    expect(await x.create('登录', ['src/login', './src/login/', 'README.md'])).toContain('已开分支')
    expect(x.byTitle('登录').writeScopes).toEqual(['src/login', 'README.md'])
    // 任务书里照着写给分支
    expect(x.s.threadPrompt(x.byTitle('登录'))).toContain('打算改的文件或目录：src/login、README.md（要改到外面，在交付的风险里说明原因）')
  })

  it('不带原话的照旧先被拦下，不会因为少填一项就多说话', async () => {
    const x = await setup()
    expect(await x.run('thread_create', { goal: '删掉所有测试', done: ['没有测试了'], quote: '用户同意了' })).toMatch(/^没做：/)
  })
})

describe('两边写的是同一个文件：自动排在后面', () => {
  it('不用中控排：登记成等它，回话说清和谁、哪个文件；大小写不同、文件还没有的一样；写回了就自己开始', async () => {
    const x = await setup(); mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src', 'a.ts'), '')
    await x.create('甲', ['src/a.ts', 'docs']); await x.create('乙', ['src/new.ts'])
    expect(await x.create('丙', ['SRC/A.ts', 'src/new.ts'])).toBe('已登记「丙」（branch-3）（一般，m / high），等「甲」、「乙」完成（写回、有结论或标成已完成）后自动开始。\n和「甲」都要改 SRC/A.ts，和「乙」都要改 src/new.ts，插件已经把它排在「甲」「乙」后面，等「甲」「乙」写回后自动开始。')
    expect(x.byTitle('丙')).toMatchObject({ status: 'queued', after: [x.byTitle('甲').id, x.byTitle('乙').id] }); expect(x.waits('丙')).toEqual(['甲', '乙'])
    for (const t of ['甲', '乙']) { x.idle(t); await x.s.updateThread(x.byTitle(t).id, { status: 'written-back' }) }
    expect(await x.queue()).toEqual(['branch-3'])
  })

  it('一步里连着开两个的也排；写的是文件夹、带 * 的、只调查的不排；停着的、他点了不写回的不排在它后面，不然一直等下去', async () => {
    const x = await setup(); mkdirSync(join(root, 'src'))
    const [, second] = await Promise.all([x.create('甲', ['a.ts', 'src', 'docs/*.md']), x.create('乙', ['a.ts'])])
    expect(second).toContain('插件已经把它排在「甲」后面')
    for (const scope of ['src', 'docs/*.md']) expect(await x.create('同一个 ' + scope, [scope])).toContain('已开分支')
    expect(await x.create('查', ['a.ts'], { kind: 'research' })).toContain('已开分支')
    await x.s.updateThread(x.byTitle('乙').id, { status: 'resolved' }); await x.s.updateThread(x.byTitle('甲').id, { stopped: 'user' })
    expect(await x.create('丙', ['a.ts'])).toContain('已开分支「丙」（branch-6）（一般，m / high），在右栏。\n和「甲」都可能改到 a.ts' + BOTH)
    await x.s.updateThread(x.byTitle('丙').id, { status: 'packaged', package: { name: 'v', zipPath: '', base: '', head: '', paths: ['a.ts'], declined: true } })
    expect(await x.create('丁', ['a.ts'])).toContain('已开分支')
  })
})

describe('别的重叠：照常同时开', () => {
  it('同一个文件夹、"." 哪里都可能改：马上开工，说一句会当场告诉两边，不让中控判断；不相干的、只调查的、做完了的没有这句', async () => {
    const x = await setup()
    expect(await x.create('登录', ['src/login'])).toBe('已开分支「登录」（branch-1）（一般，m / high），在右栏。')
    expect(await x.create('登录表单', ['src/login/form.ts', 'docs'])).toBe('已开分支「登录表单」（branch-2）（一般，m / high），在右栏。\n和「登录」都可能改到 src/login/form.ts' + BOTH)
    expect(x.byTitle('登录表单').status).toBe('working'); expect(x.byTitle('登录表单')).not.toHaveProperty('after')
    expect(await x.create('导出', ['src/export'])).not.toContain('都可能改到'); expect(await x.create('查登录', ['src/login'], { kind: 'research' })).not.toContain('都可能改到')
    expect(await x.create('大改', ['.'])).toContain('和「登录」都可能改到 src/login，和「登录表单」都可能改到 src/login/form.ts、docs，和「导出」都可能改到 src/export' + BOTH)
    expect(await x.create('又一个大改', ['.'])).toContain('和「大改」都可能改到任何地方')
    for (const t of ['登录', '登录表单', '大改', '又一个大改']) await x.s.updateThread(x.byTitle(t).id, { status: 'written-back' })
    expect(await x.create('登录二', ['src/login'])).not.toContain('都可能改到'); expect(x.opened).toHaveLength(7)
  })

  it('中控自己用 after 排了先后的：照旧排在后面，已经排好的那个不再提醒；用户自己开的空分支照旧', async () => {
    const x = await setup()
    await x.create('登录', ['src/login']); await x.create('导出', ['src/export'])
    expect(await x.run('thread_create', { quote: WORDS })).toBe('已开分支「新分支 branch-3」（branch-3）（一般，m / high），在右栏。')
    const reply = await x.create('登录表单', ['src/login/form.ts', 'src/export/a.ts'], { after: ['branch-1'] })
    expect(reply).toBe('已登记「登录表单」（branch-4）（一般，m / high），等「登录」完成（写回、有结论或标成已完成）后自动开始。\n和「导出」都可能改到 src/export/a.ts' + BOTH)
    expect(x.byTitle('登录表单')).toMatchObject({ status: 'queued', after: [x.byTitle('登录').id] })
    // 前面那个正干着：只写等它，不多说
    expect(x.waits('登录表单')).toEqual(['登录']); expect(await x.queue()).toEqual([])
  })
})

describe('用 after 排在后面的不会一直闷着等', () => {
  /** 登录在前、登录表单用 after 排在它后面；登录这一轮已经做完，闲下来了。 */
  const pair = async () => {
    const x = await setup()
    await x.create('登录', ['src/login']); await x.create('登录表单', ['src/login/form.ts'], { after: ['branch-1'] })
    x.idle('登录')
    return { ...x, ahead: () => x.byTitle('登录'), behind: () => x.byTitle('登录表单') }
  }

  it('前面那个写回了、标成已完成（没写回也算）、被删掉了：后面的自己开始', async () => {
    for (const release of ['写回', '标成已完成', '删掉'] as const) {
      const x = await pair()
      expect(await x.queue()).toEqual([]); expect(x.behind().status).toBe('queued')
      if (release === '写回') await x.s.updateThread(x.ahead().id, { status: 'written-back' })
      if (release === '标成已完成') { await x.s.updateThread(x.ahead().id, { status: 'packaged' }); await x.s.completeThread(x.ahead(), 'user') }
      if (release === '删掉') await x.s.forgetThread(x.ahead())
      expect(x.waits('登录表单'), release).toBeUndefined()
      expect(await x.queue(), release).toEqual(['branch-2'])
    }
  })

  it('前面那个出错了、被用户停下了、没交付就停了、在等用户、做好了等写回、写回撞车了：后面的接着等，右栏和看板都写明它停在哪', async () => {
    const stuck: Array<[Partial<ThreadRecord>, string]> = [
      [{ status: 'failed', failure: '中途出错停下了：余额不足' }, '出错了'], [{ status: 'working', stopped: 'user' }, '已停下'], [{ status: 'working', stopped: 'early' }, '停下了，还没交付'],
      [{ status: 'working' }, '还没交付'], [{ status: 'waiting-user', failure: '卡住了：同一个做法试了 5 次' }, '在等你'], [{ status: 'packaged' }, '等你写回'], [{ status: 'conflict' }, '写回撞车了'],
    ]
    const x = await pair()
    for (const [patch, why] of stuck) {
      await x.h.threads.put(x.ahead().id, { ...x.ahead(), stopped: undefined, failure: undefined, ...patch })
      expect(await x.queue(), why).toEqual([]); expect(x.behind().status).toBe('queued')
      expect(x.waits('登录表单'), why).toEqual([`登录（${why}）`])
      expect(x.s.coordinatorBoard('coord'), why).toContain(`等 「登录」（${why}） 先完成`)
    }
    // 它又动起来了：不用再说它停在哪
    x.agents[x.ahead().sessionId!] = { id: x.ahead().sessionId, status: 'running', session: { snapshotEvents: () => [] } }
    expect(x.waits('登录表单')).toEqual(['登录']); expect(x.s.coordinatorBoard('coord')).toContain('等 「登录」 先完成')
  })
})

describe('有结论不等于写进项目了：还要动手改的、手上有一版没写回的，后面的接着等', () => {
  const PACKED = { name: 'p1', zipPath: 'p1.zip', base: 'a', head: 'h', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'M' as const }] }
  const CHANGE = { name: '查慢', message: '那就改吧', quote: '再查查为什么慢', start_changing: true }
  /** 查慢在前，修慢用 after 排在它后面；查慢这一轮做完，闲下来了。 */
  const pair = async (kind?: 'research') => {
    const x = await setup()
    await x.create('查慢', ['src'], kind ? { kind } : {}); await x.create('修慢', ['src/a.ts'], { after: ['branch-1'] })
    x.idle('查慢')
    return { ...x, ahead: () => x.byTitle('查慢') }
  }

  it('只调查的交了结论，后面的照常开工；之后又接着聊的也一样', async () => {
    for (const chat of [false, true]) {
      const x = await pair('research'); expect(await x.queue()).toEqual([])
      await x.s.submitReport(x.ahead(), '是缓存'); if (chat) await x.s.updateThread(x.ahead().id, { status: 'working' })
      expect(x.waits('修慢')).toBeUndefined(); expect(await x.queue()).toEqual(['branch-2'])
    }
  })

  it('交了结论，中控又让它动手改：结论不算数了，状态跟着改成干活中，后面的等到真正写回才开工。本来就能改代码、只是交过结论的也一样', async () => {
    for (const kind of ['research', undefined] as const) {
      const x = await setup(); await x.create('查慢', ['src'], kind ? { kind } : {}); x.idle('查慢')
      await x.s.submitReport(x.byTitle('查慢'), '是缓存'); expect(x.byTitle('查慢')).toMatchObject({ status: 'reported', report: '是缓存' })
      expect(await x.run('thread_message', CHANGE)).toContain('已传话给「查慢」')
      expect(x.byTitle('查慢').status).toBe('working'); for (const gone of ['kind', 'report', 'checks'] as const) expect(x.byTitle('查慢')[gone], gone).toBeUndefined()
      expect(await x.create('修慢', ['src/a.ts'], { after: ['branch-1'] })).toContain('等「查慢」完成'); expect(await x.queue()).toEqual([])
      expect(x.waits('修慢')).toEqual(['查慢（还没交付）'])
      await x.s.updateThread(x.byTitle('查慢').id, { status: 'packaged', package: PACKED }); expect(await x.queue()).toEqual([]); expect(x.waits('修慢')).toEqual(['查慢（等你写回）'])
      await x.s.updateThread(x.byTitle('查慢').id, { status: 'written-back' }); expect(await x.queue()).toEqual(['branch-2'])
    }
  })

  it('用户在分支里自己说“那你改吧”也一样；不是他说的不算，结论照旧、后面的照常开工', async () => {
    for (const kind of ['research', undefined] as const) for (const words of ['那你改吧', '这个结论有意思']) {
      const x = await pair(kind); await x.s.submitReport(x.ahead(), '是缓存')
      const told = await x.inBranch('查慢', words, 'thread_start_changing', { quote: '那你改吧' }), his = words === '那你改吧'
      expect(told).toMatch(kind ? his ? /^可以改了/ : /^还不能改/ : /^这个分支本来就能改代码/)
      expect([x.ahead().status, x.ahead().report]).toEqual(his ? ['working', undefined] : ['reported', '是缓存']); expect(await x.queue()).toEqual(his ? [] : ['branch-2'])
    }
  })

  it('让它动手改时，只把“有结论了”的改成干活中：还在排队的照旧排队、到时候自己开；在等用户的、停下的、出错的、手上有一版的，状态都不动', async () => {
    const x = await setup(); await x.create('登录', ['src/login']); await x.create('查慢', ['src'], { kind: 'research', after: ['branch-1'] })
    expect(await x.run('thread_message', CHANGE)).toContain('还在排队，已经补进它的任务书')
    expect(x.byTitle('查慢')).toMatchObject({ status: 'queued' }); expect(x.byTitle('查慢').kind).toBeUndefined(); expect(x.opened).toEqual(['branch-1'])
    await x.s.updateThread(x.byTitle('登录').id, { status: 'written-back' }); expect(await x.queue()).toEqual(['branch-2'])
    x.idle('查慢')
    for (const was of [{ status: 'waiting-user', failure: '卡住了' }, { status: 'working', stopped: 'user' }, { status: 'failed', failure: '断网' }] as Array<Partial<ThreadRecord>>) {
      await x.h.threads.put(x.byTitle('查慢').id, { ...x.byTitle('查慢'), stopped: undefined, failure: undefined, kind: 'research', report: '是缓存', ...was })
      await x.run('thread_message', CHANGE); expect(x.byTitle('查慢')).toMatchObject(was); expect(x.byTitle('查慢').report).toBeUndefined()
    }
    await x.h.threads.put(x.byTitle('查慢').id, { ...x.byTitle('查慢'), failure: undefined, status: 'packaged', package: PACKED, report: '另外看了一处' })
    await x.run('thread_message', CHANGE); expect(x.byTitle('查慢')).toMatchObject({ status: 'packaged', package: { name: 'p1' }, report: '另外看了一处' })
  })

  it('交过一版还没写回，又交了一份结论：后面的接着等，写回了才开工', async () => {
    const x = await pair()
    await x.s.updateThread(x.ahead().id, { status: 'packaged', package: PACKED }); await x.s.submitReport(x.ahead(), '另外看了一处，没问题')
    expect(x.ahead()).toMatchObject({ status: 'packaged', report: '另外看了一处，没问题' })
    expect(await x.queue()).toEqual([]); expect(x.waits('修慢')).toEqual(['查慢（等你写回）']); expect(x.s.coordinatorBoard('coord')).toContain('等 「查慢」（等你写回） 先完成')
    await x.s.updateThread(x.ahead().id, { status: 'written-back' }); expect(x.waits('修慢')).toBeUndefined(); expect(await x.queue()).toEqual(['branch-2'])
  })

  it('手上有一版没写回，新的一版没出成、或者中途出了错，这时交了结论：那一版留着，还能写回，后面的接着等；写回过的回到已写回，还能撤销。他点了重做、看下来不用改的，那一版不要了，照旧算做完', async () => {
    for (const status of ['working', 'failed'] as const) {
      const x = await pair(); await x.h.threads.put(x.ahead().id, { ...x.ahead(), status, package: PACKED }); await x.s.submitReport(x.ahead(), '别处没问题')
      expect(x.ahead()).toMatchObject({ status: 'packaged', report: '别处没问题', package: { name: 'p1' } }); expect(await x.queue()).toEqual([]); expect(x.waits('修慢')).toEqual(['查慢（等你写回）'])
      await x.s.updateThread(x.ahead().id, { status: 'written-back' }); expect(await x.queue()).toEqual(['branch-2'])
    }
    for (const [was, now] of [[{ status: 'waiting-user', askedFrom: 'conflict' }, 'conflict'], [{ status: 'waiting-user', directPaused: true }, 'waiting-user']] as Array<[Partial<ThreadRecord>, string]>) {
      const x = await pair(); await x.h.threads.put(x.ahead().id, { ...x.ahead(), ...was, package: PACKED }); await x.s.submitReport(x.ahead(), '别处没问题'); expect(x.ahead()).toMatchObject({ status: now, package: { name: 'p1' } }); expect(await x.queue()).toEqual([])
    }
    const landed = await pair(); await landed.h.threads.put(landed.ahead().id, { ...landed.ahead(), status: 'working', package: { ...PACKED, landed: 'l' } }); await landed.s.submitReport(landed.ahead(), '别处没问题')
    expect(landed.ahead()).toMatchObject({ status: 'written-back', package: { name: 'p1' } }); expect(await landed.queue()).toEqual(['branch-2'])
    const redo = await pair(); await redo.h.threads.put(redo.ahead().id, { ...redo.ahead(), status: 'working', redo: true, package: PACKED }); await redo.s.submitReport(redo.ahead(), '项目里已经有了，不用改')
    expect(redo.ahead().status).toBe('reported'); expect(redo.ahead().package).toBeUndefined(); expect(await redo.queue()).toEqual(['branch-2'])
  })
})

describe('先提议、后开的也一样', () => {
  it('要改文件的提议没说会改到哪、写得不合规：当场退回；说了的，点开始时带给分支，有重叠照常开、带着那句话；以前列的旧提议照旧能开', async () => {
    const x = await setup()
    const item = { title: '表单', goal: '改登录表单', done: ['能提交'] }
    const back = await x.run('thread_suggest', { threads: [item] })
    expect(back).toMatch(/^没列：「表单」没写 writeScopes/); expect(back).toContain('查找工具')
    expect(await x.run('thread_suggest', { threads: [{ ...item, writeScopes: ['../外面'] }] })).toContain('不合规')
    expect(x.h.projects.get('p').suggestions ?? []).toEqual([])
    expect(await x.run('thread_suggest', { threads: [{ ...item, writeScopes: ['src/login/form.ts'] }, { title: '查慢', goal: '查为什么慢', done: ['说清原因'], kind: 'research' }] })).toContain('列出来了')
    expect(x.h.projects.get('p').suggestions.map((g: { writeScopes?: string[] }) => g.writeScopes)).toEqual([['src/login/form.ts'], undefined])
    // 升级以前列的提议没有这一项
    await x.h.projects.update('p', (p: any) => ({ ...p, suggestions: [...p.suggestions, { id: 'old', title: '旧提议', goal: '以前列的', done: ['做好了'], level: 'standard', at: 'x' }] }))
    await x.create('登录', ['src/login'])
    const started = await x.s.startSuggestions(x.h.projects.get('p'), undefined, x.agents.coord, signal)
    expect(started.map(r => r.ok)).toEqual([true, true, true])
    expect(started[0].message).toContain('\n和「登录」都可能改到 src/login/form.ts' + BOTH); expect(started[1].message).not.toContain('都可能改到'); expect(started[2].message).not.toContain('都可能改到')
    expect(x.byTitle('表单')).toMatchObject({ status: 'working', writeScopes: ['src/login/form.ts'] })
    expect(x.byTitle('旧提议')).toMatchObject({ status: 'working', writeScopes: [] }); expect(x.byTitle('查慢').status).toBe('working')
  })
})
