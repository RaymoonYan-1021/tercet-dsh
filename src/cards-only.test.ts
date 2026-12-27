/** 只交了卡片就算做完：副本里动过哪些文件、交过哪些卡片，各算不算；一轮停下时的样子；交付之前问的那一句。真 git。 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { leftBeside, leftText, lookAt } from './cards-only.js'
import { boardText, cardsDone, CARDS_DONE, reportBackText, stoppedEarly, waitingFor } from './orchestrate.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const A = (...paths: string[]) => paths.map(path => ({ type: 'A', path }))
const look = (changes: Array<{ type: string; path: string }>, cards: string[], files: Record<string, string> = {}, hidden: string[] = [], docs = false) => lookAt(changes, cards, hidden, docs, p => files[p])

describe('怎么认“只交了卡片”', () => {
  it('动过的新文件全都交成了卡片：算；大小写、斜杠写法不同也对得上', () => {
    expect(look(A('报价.docx'), ['报价.docx']).only).toBe(true)
    expect(look(A('图/海报.PNG', 'a.png'), ['图\\海报.png', 'A.png']).only).toBe(true)
  })
  it('网页自己写着要用的才算附属：样式、图片、脚本，样式里再用的字体和图也算；放在旁边、没写到的不算', () => {
    const files = {
      '站/首页.html': '<link href="css/a.css?v=2"><img srcset="img/小.png 1x, img/%E5%A4%A7.png 2x"><script type="module" src=./js/main.js></script><a href="第二页.html">',
      '站/css/a.css': '@import "b.css"; body{background:url(../img/bg.jpg)}', '站/css/b.css': '', '站/js/main.js': "import './lib.js'; fetch('data/菜.json')", '站/第二页.html': '<img src="/x.png">',
    }
    const all = ['站/首页.html', '站/css/a.css', '站/css/b.css', '站/img/小.png', '站/img/大.png', '站/img/bg.jpg', '站/js/main.js', '站/js/lib.js', '站/data/菜.json', '站/第二页.html']
    expect(leftBeside(all, ['站/首页.html'], p => files[p as keyof typeof files])).toEqual([])
    expect(leftBeside([...all, '站/img/没用到.png', '站/make.py'], ['站/首页.html'], p => files[p as keyof typeof files])).toEqual(['站/img/没用到.png', '站/make.py'])
    expect(leftBeside(['说明.md', '图.png'], ['说明.md'], () => '![图](图.png "标题")')).toEqual([])
  })
  it('倒过来不算：新写的脚本里提到卡片的名字，不能当成附属（那多半是忘了交付的代码）；Word 里写着什么也不看', () => {
    expect(look(A('src/export.js', 'report.html'), ['report.html'], { 'src/export.js': "write('report.html')", 'report.html': '<p>' })).toMatchObject({ only: false, rest: ['src/export.js'] })
    expect(look(A('make.js', 'a.docx'), ['a.docx'], { 'a.docx': '"make.js"' })).toMatchObject({ only: false, rest: ['make.js'] })
  })
  it('动了、删了项目里原有的文件：不算，哪怕那个文件自己也交成了卡片', () => {
    for (const type of ['M', 'D', 'T']) expect(look([...A('a.html'), { type, path: 'index.html' }], ['a.html', 'index.html'])).toMatchObject({ only: false, touched: ['index.html'] })
  })
  it('一样都没做出来的不算：只是把项目里原有的文件拿给他看。忽略规则挡着的卡片、不在副本里的文档和草稿算', () => {
    expect(look([], ['README.md']).only).toBe(false)
    expect(look([], ['out/片子.mp4'], {}, ['out/片子.mp4']).only).toBe(true); expect(look([], [], {}, [], true).only).toBe(true)
    expect(look(A('src/a.ts'), [], {}, [], true)).toMatchObject({ only: false, rest: ['src/a.ts'] })
  })
  it('催的话里说清是哪几个、怎么办；多了只写前五个', () => {
    expect(leftText(['a', 'b', 'c', 'd', 'e', 'f'], [])).toContain('a、b、c、d、e 等 6 个'); expect(leftText(['make.js'], ['x.ts'])).toMatch(/make\.js。.*删掉就行[^]*原有的文件，还没交付：x\.ts/)
  })
})

it('算做完以后：不算停在半路，等它的分支可以开始，看板和告诉中控的话都不提写回；被叫停、出包以后不算', () => {
  const t = { id: 'a', name: 'a', title: '海报', goal: 'g', status: 'working', cardsOnly: 'new', shown: [{ id: '1', kind: 'file', title: '活动海报', at: '' }], model: 'm' } as unknown as ThreadRecord
  expect(stoppedEarly(t)).toBe(false); expect(stoppedEarly({ ...t, cardsOnly: 'no' })).toBe(true); expect(stoppedEarly({ ...t, cardsOnly: undefined })).toBe(true)
  expect(waitingFor({ after: ['a'] }, [t])).toEqual([]); expect(waitingFor({ after: ['a'] }, [{ ...t, cardsOnly: 'no' }])).toHaveLength(1)
  expect(boardText([t], () => false, () => undefined)).toContain(CARDS_DONE); expect(reportBackText(t, 'cards')).toContain('「活动海报」')
  expect(cardsDone({ status: 'packaged', cardsOnly: 'new' })).toBe(false)
})

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 100_000, maxRunning: 3, downloadsDir: '', isolation: true }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const put = (dir: string, name: string, text: string) => { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text) }
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-cards-')); process.env.DSH_HOME = join(top, 'home') })
afterAll(() => { try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })

/** 一个有任务的分支，副本是真的；shown 是交成卡片的文件。 */
async function rig(shown: string[], extra: Partial<ThreadRecord> = {}) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(root, 'work'), dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  put(live, 'old.txt', 'v1\n'); put(live, 'package.json', '{}\n'); put(live, '.gitignore', 'out/\n')
  const h = fakeHost(work), agents = new Map<string, any>(), known = h.ctx.agents.get, sent: string[] = [], steered: string[] = [], woke: string[] = [], events: any[] = []
  ;(h.ctx as any).agents = { get: (id: string) => agents.get(id) ?? known(id) }
  ;(h.ctx.subagents as any).sendMessage = async (_from: unknown, to: string, c: any) => { (to === 'sb' ? sent : woke).push(c[0].text); return 'm' }
  const s = new ThreadsService(h.ctx, config, h.projects, h.threads); s.settleMs = 0; s.disk.settleMs = 0
  const project = (await s.initProject(h.agent, { liveFolder: live, downloadsDir: dl }, new AbortController().signal)).project, wt = join(work, '.agents', 'worktrees', 'thread', 'b')
  agents.set(project.coordinatorSessionId, { ...h.agent, status: 'idle', followup: (m: any) => { woke.push(m.content[0].text) }, steer: (m: any) => { woke.push(m.content[0].text) } })
  git(work, 'worktree', 'add', '-q', '-b', 'thread/b', wt, 'main')
  const sb: any = { id: 'sb', ctx: {}, status: 'running', session: { id: 'sb', header: {}, snapshotEvents: () => events }, inbox: { nextStep: [], nextTurn: [] }, steer: (m: any) => { steered.push(m.content[0].text) } }; agents.set('sb', sb)
  const now = new Date().toISOString(), main = git(work, 'rev-parse', 'main').trim()
  await h.threads.put('t', { id: 't', projectId: project.id, sessionId: 'sb', name: 'b', title: '海报', goal: 'g', writeScopes: ['.'], worktreePath: wt, branch: 'thread/b', baseCommit: main, basedOn: main, repositoryRoot: work, provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', usedTokens: 0, budgetTokens: 100_000, createdAt: now, updatedAt: now, shown: shown.map((path, i) => ({ id: 'c' + i, kind: 'file', title: path, at: now, path: join(wt, path) })), ...extra } as ThreadRecord)
  let turn = 0
  /** 分支走一轮：words 是他说的话，calls 是它叫了哪些工具；返回快结束时催没催 */
  const go = async (words: string, calls: Array<[string, object]>) => {
    sb.status = 'running'; steered.length = 0; turn++
    await s.beforeStep(sb, new AbortController().signal, [{ source: { kind: 'user', rpcId: 'r' + turn }, content: [{ type: 'text', text: words }] }] as never)
    events.push({ type: 'turn/start', data: { turn } }, { type: 'user/message', data: { id: 'u' + turn, role: 'user', source: { kind: 'user', rpcId: 'r' + turn }, content: [{ type: 'text', text: words }] } }, ...calls.map(([name, args], i) => ({ type: 'tool/call', data: { turn, callId: `c${turn}-${i}`, name, arguments: JSON.stringify(args) } })), { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好了' }] } } })
    await s.onTurnStopping(sb, new AbortController().signal)
    return steered.length
  }
  const end = async () => { events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }); sb.status = 'idle'; await s.afterTurn(sb); await new Promise(r => setTimeout(r, 20)) }
  return { s, h, sb, wt, live, sent, steered, woke, events, go, end, project, t: () => h.threads.get('t')! }
}

describe('一轮停下的时候', () => {
  it('只交了卡片：不催、不亮、不叫中控；再问一句还是；忽略规则挡着的也算；重开 DSH、标成已完成再启用，都还是做完了', async () => {
    const x = await rig(['海报.html', 'out/片子.mp4']); put(x.wt, '海报.html', '<img src="图.png">'); put(x.wt, '图.png', 'x'); put(x.wt, 'out/片子.mp4', 'x')
    expect(await x.go('做一张海报', [['write', { file_path: join(x.wt, '海报.html') }], ['write', { file_path: '图.png' }], ['thread_show', { title: '海报', path: '海报.html' }]])).toBe(0); await x.end()
    expect(x.t()).toMatchObject({ status: 'working', cardsOnly: 'new' }); expect(x.t().stopped).toBeUndefined(); expect(x.t().unread).toBeUndefined(); expect([x.sent, x.woke]).toEqual([[], []])
    expect((await x.s.takeNotices('页面')).map(n => n.kind)).toEqual(['cards'])
    // 换基线时插件替它存进 git 以后，还认得出是新文件
    git(x.wt, 'add', '-A'); git(x.wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '换基线前保存')
    expect(await x.go('这是几号的', [])).toBe(0); await x.end(); expect(x.t().cardsOnly).toBe('same'); expect(await x.s.takeNotices('页面')).toEqual([])
    await x.s.reconcile(); expect(x.t().stopped).toBeUndefined()
    await x.s.completeThread(x.t()); await x.s.kept(); expect(x.t().doneNote).toBeUndefined(); await x.s.reopenThread(x.t()); await x.s.reconcile(); expect(x.t()).toMatchObject({ status: 'working', cardsOnly: 'same' }); expect(x.t().stopped).toBeUndefined()
  })
  it('写文件的工具多写了一个、还在：当场催，说清是哪个；删掉了就算做完', async () => {
    const x = await rig(['a.docx']); put(x.wt, 'a.docx', 'x'); put(x.wt, 'make.js', 'x')
    expect(await x.go('做一份 Word', [['write', { file_path: 'make.js' }]])).toBe(1)
    rmSync(join(x.wt, 'make.js')); await x.end(); expect(x.t().cardsOnly).toBe('same'); expect(x.t().stopped).toBeUndefined()
  })
  it('写的是项目里原有的文件：当场催，说的是“原有的文件”，绝不叫它删掉；那个文件交成了卡片也一样', async () => {
    const x = await rig(['old.txt', 'a.html']); put(x.wt, 'a.html', 'x'); put(x.wt, 'old.txt', '改了')
    expect(await x.go('改一下', [['write', { file_path: 'old.txt' }]])).toBe(1); expect(x.steered[0]).toContain('原有的文件，还没交付：old.txt'); expect(x.steered[0]).not.toContain('删掉')
  })
  it('用命令写的、改的，快结束时看不出来：停下以后看清了补催一次，不当成他又说了话；再停就照旧亮、叫中控，不会没完没了', async () => {
    const x = await rig(['a.html']); put(x.wt, 'a.html', 'x'); put(x.wt, 'old.txt', '改了\n')
    expect(await x.go('改一下，再出个说明', [['pwsh', { command: 'x' }]])).toBe(0); await x.end()
    expect(x.sent).toHaveLength(1); expect(x.sent[0]).toContain('原有的文件，还没交付：old.txt'); expect(x.t()).toMatchObject({ stopCarryOns: 1 }); expect(x.t().stopped).toBeUndefined(); expect(x.woke).toEqual([])
    x.sb.status = 'running'; await x.s.beforeStep(x.sb, new AbortController().signal, [{ source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Agent c sent a message: ' }, { type: 'text', text: x.sent[0] }] }] as never); expect(x.t().stopCarryOns).toBe(1)
    x.events.push({ type: 'turn/start', data: { turn: 9 } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '就这样' }] } } }); await x.s.onTurnStopping(x.sb, new AbortController().signal); await x.end()
    expect(x.sent).toHaveLength(1); expect(x.t().stopped).toBe('early'); expect(x.woke).toHaveLength(1)
  })
  it('这些照旧催：计划没做完的、没交成卡片的、来审查别人的、照他的话交进项目却没交成的', async () => {
    const todo = (status: string) => ({ type: 'todo/write', data: { todos: [{ content: '一', status: 'completed' }, { content: '二', status }, { content: '三', status }] } })
    const x = await rig(['a.html']); put(x.wt, 'a.html', 'x'); x.events.push({ type: 'turn/start', data: {} }, todo('pending'), { type: 'assistant/message', data: {} }); await x.s.onTurnStopping(x.sb, new AbortController().signal); expect(x.t().stopCarryOns).toBe(1)
    const y = await rig([]); put(y.wt, 'b.js', 'x'); expect(await y.go('写个脚本', [['write', { file_path: 'b.js' }]])).toBe(1)
    const z = await rig(['a.html'], { reviewOf: 'q' }); put(z.wt, 'a.html', 'x'); expect(await z.go('看看', [])).toBe(1)
    const w = await rig(['a.html']); put(w.wt, 'a.html', 'x'); expect(await w.go('放进项目', [['thread_done', { into_project: '放进项目' }]])).toBe(1)
  })
  it('以前标成“停下了，还没交付”的：启动后重新看一遍，只交了卡片的改过来，不算新动静；别的不动，也不再看第二遍', async () => {
    const x = await rig(['a.html'], { stopped: 'early', lastWords: '好了', unread: { kind: 'stopped', at: '2026' } }); put(x.wt, 'a.html', 'x'); x.sb.status = 'idle'; (x.h.ctx as any).agents = { get: (id: string) => id === 'sb' ? undefined : { ...x.h.agent, status: 'idle' } }
    const at = x.t().updatedAt; await x.s.cardsOnly.recheck(); expect(x.t()).toMatchObject({ cardsOnly: 'same', updatedAt: at }); expect([x.t().stopped, x.t().unread]).toEqual([undefined, undefined]); expect(await x.s.takeNotices('页面')).toEqual([])
    await x.h.threads.put('t', { ...x.t(), stopped: 'early', cardsOnly: undefined }); put(x.wt, 'b.js', 'x'); await x.s.cardsOnly.recheck(); expect(x.t()).toMatchObject({ stopped: 'early', cardsOnly: 'no' })
  })
})

it('交付之前：全是新文件、里面有卡片的，要带着他要放进项目的原话；带的不是他说的也退回。动了原有文件的、没有卡片的、手上那一版还没写回的照常', async () => {
  const x = await rig(['a.html']); put(x.wt, 'a.html', 'x'); const ask = (quote = '') => x.s.cardsOnly.beforeDelivery(x.sb, x.t(), quote)
  expect(await ask()).toContain('这样就算做完了，不用交付'); await x.go('把那个网页放进项目', [])
  expect(await ask()).toContain('into_project'); expect(await ask('他说可以放进去')).toContain('没交付'); expect(await ask('把那个网页放进项目')).toBe('')
  put(x.wt, 'make.js', 'x'); expect(await ask()).toContain('make.js')
  await x.h.threads.put('t', { ...x.t(), package: { name: 'x', paths: [] } as never }); expect(await ask()).toBe('')
  await x.h.threads.put('t', { ...x.t(), package: undefined }); put(x.wt, 'old.txt', '改了'); expect(await ask()).toBe('')
  const y = await rig([]); put(y.wt, 'b.js', 'x'); expect(await y.s.cardsOnly.beforeDelivery(y.sb, y.t(), '')).toBe('')
})
