/** 分支交给用户看的东西（thread_show）：登记、上限、只收自己地盘里的文件、从对话记录里读全文、文件不在了、提示词。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { log } from './log.js'
import { registerRoutes, stateFor } from './routes.js'
import { ThreadsService } from './service.js'
import { SHOWN_MAX, SHOWN_TEXT_MAX } from './shown.js'
import { fakeHost } from './testing/fake-host.js'
import { text } from './testing/read.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerKidTool } from './tools-kid.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: true }
const signal = new AbortController().signal
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-shown-')); for (const d of ['copy/docs', 'live', 'outside']) mkdirSync(join(root, d), { recursive: true }) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** 有 markdown 的是写一份文档，有 path 的是交一个文件。 */
const toolOf = (args: Record<string, unknown>): string => args.markdown === undefined ? 'thread_show' : 'thread_doc_new'
async function setup() {
  const h = fakeHost(root), log: any[] = [], stored: any[] = [], routes = new Map<string, (r: Request) => Promise<Response>>(), copy = join(root, 'copy'), live = join(root, 'live')
  const tools: Record<string, Map<string, any>> = { coord: new Map(), sb: new Map(), kid: new Map() }, into = (map: Map<string, any>) => ({ register: (t: any) => { map.set(t.name, t); return () => undefined } })
  const agents: Record<string, any> = Object.fromEntries(['coord', 'sb', 'kid'].map(id => [id, { id, ctx: {}, status: 'running', inbox: { nextStep: [], nextTurn: [] }, session: { id, header: {}, snapshotEvents: () => log } }]))
  const gone = new Set<string>(), asked: any[] = []
  const ctx: any = {
    ...h.ctx, agents: { get: (id: string) => gone.has(id) ? undefined : agents[id], list: () => Object.values(agents) }, sessions: { get: () => undefined }, tools: into(tools.coord),
    // 照 DSH 的样子：一页一页给，新的在后
    get: (name: string) => name === 'sessionController' ? { events: async (r: any) => { asked.push(r.address); return { records: stored.map((event, seq) => ({ event: { seq, ...event } })), hasMore: false, cursor: 0 } } } : h.ctx.get(name),
    inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { if (routes.has(r.path)) throw new Error('重复登记 ' + r.path); routes.set(r.path, r.fetch); return () => undefined } } } }),
  }
  const s = new ThreadsService(ctx, config, h.projects, h.threads)
  registerCoordinatorTools(ctx, s); registerWorkerTools({ ...ctx, tools: into(tools.sb) }, s); registerKidTool({ ...ctx, tools: into(tools.kid) }, s); registerRoutes(ctx, s)
  const now = new Date(Date.now() - 60_000).toISOString()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: live, workRepo: join(root, 'repo'), coordinatorSessionId: 'coord', maxRunning: 8 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', goal: '', sessionId: 'sb', worktreePath: copy, status: 'packaged', package: { name: 'x', zipPath: join(root, 'x.zip'), base: 'a', head: 'b', paths: [] }, writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' })
  let n = 0
  const x = {
    h, s, log, stored, agents, tools, gone, asked, copy, live, t: () => h.threads.get('t'), shown: () => s.shown.view(h.threads.get('t')) as Array<{ id: string; kind: string; title: string; path?: string; messageId?: string; at: string }>,
    turn: (turn: number) => log.push({ type: 'turn/start', time: Date.now(), data: { turn } }),
    /** 模型一步里叫几次：先有那条消息，再有每一次调用，然后并排跑 */
    step: (turn: number, step: number, ...calls: Array<Record<string, unknown>>) => {
      log.push({ type: 'assistant/message', time: Date.now(), data: { turn, step, message: { id: `msg-${turn}-${step}` } } })
      const ids = calls.map(args => { const callId = 'c' + ++n; log.push({ type: 'tool/call', time: Date.now(), data: { turn, step, callId, name: toolOf(args), arguments: JSON.stringify(args) } }); return callId })
      return Promise.all(calls.map((args, i) => tools.sb.get(toolOf(args)).execute(args, { agent: agents.sb, signal, callId: ids[i] }).then(String)))
    },
    post: async (path: string, body: object) => (await routes.get('/api/tercet-dsh/' + path)!(new Request('http://x/api/tercet-dsh/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))).json() as Promise<any>,
    raw: (path: string) => routes.get('/api/tercet-dsh/' + path.split('?')[0])!(new Request('http://x/api/tercet-dsh/' + path)),
    api: async (path: string) => (await routes.get('/api/tercet-dsh/' + path.split('?')[0])!(new Request('http://x/api/tercet-dsh/' + path))).json() as Promise<any>,
  }
  x.turn(1)
  return x
}

describe('交一张', () => {
  it('只有分支有这个工具；一步里并排交几张，一张不少；照实带着是哪条消息交的；状态、包、更新时间都不动', async () => {
    const x = await setup(), before = JSON.stringify(x.t())
    expect([...x.tools.coord.keys(), ...x.tools.kid.keys()]).not.toContain('thread_show'); expect(x.tools.sb.has('thread_show')).toBe(true)
    writeFileSync(join(x.copy, 'docs', '报告.md'), '# 大标题'); writeFileSync(join(x.live, '图.png'), 'x')
    const said = await x.step(1, 1, { title: ' 竞品\n报告 ', path: 'docs/报告.md' }, { title: '首页', path: join(x.live, '图.png') }, { title: '方案', markdown: '# 方案\n\n第一条' })
    for (const w of said.slice(0, 2)) expect(w).toMatch(/^已放成卡片.*（不能什么都不说），不要把内容再写一遍/)
    expect(x.shown()).toMatchObject([{ kind: 'file', title: '竞品 报告', path: join(x.copy, 'docs', '报告.md'), messageId: 'msg-1-1' }, { kind: 'file', title: '首页', path: expect.stringMatching(/tercet-dsh-given.*图\.png$/) }, { kind: 'text', title: '方案' }])
    expect([...x.shown()].map(i => i.at)).toEqual([...x.shown()].map(i => i.at).sort())
    expect(new Set(x.shown().map(i => i.id)).size).toBe(3)
    // 只给这个分支自己的对话：中控那一份每两秒问一次，不带
    expect(stateFor(x.s, 'sb').threads[0].shown).toHaveLength(3); expect(stateFor(x.s, 'coord').threads[0]).not.toHaveProperty('shown')
    const { shown, ...rest } = x.t(); expect(shown).toHaveLength(3); expect(JSON.stringify(rest)).toBe(before)
    // 给界面的只有标题、路径这些：正文、开头都不在每两秒来一次的那份里
    expect(Object.keys(x.shown()[2]).sort()).toEqual(['at', 'edited', 'edits', 'id', 'kind', 'messageId', 'rev', 'title']); expect(JSON.stringify(stateFor(x.s, 'sb').threads[0].shown)).not.toContain('第一条')
  })
  it('同一轮里同一个文件交两次是一张，换成新标题；下一轮再交是新的一张', async () => {
    const x = await setup(); writeFileSync(join(x.copy, 'a.md'), 'x')
    await x.step(1, 1, { title: '初稿', path: 'a.md' }); await x.step(1, 2, { title: '定稿', path: './a.md' }); expect(x.shown().map(i => i.title)).toEqual(['定稿'])
    x.turn(2); await x.step(2, 1, { title: '又改了', path: 'a.md' }); expect(x.shown().map(i => i.title)).toEqual(['定稿', '又改了'])
  })
  it('最多记 40 张，满了挤掉最旧的', async () => {
    const x = await setup()
    for (let i = 0; i < SHOWN_MAX + 3; i++) { writeFileSync(join(x.copy, i + '.md'), 'x'); await x.step(1, i + 1, { title: '第 ' + i, path: i + '.md' }) }
    expect(SHOWN_MAX).toBe(40); expect(x.shown()).toHaveLength(40); expect(x.shown()[0].title).toBe('第 3'); expect(x.shown().at(-1)!.title).toBe('第 42')
  })
  it('外面的文件、没有的文件、文件夹、指到外面的链接：都不放，说清楚', async () => {
    const x = await setup(); writeFileSync(join(root, 'outside', '密.txt'), '秘密'); symlinkSync(join(root, 'outside'), join(x.copy, 'link'), 'junction'); writeFileSync(join(x.copy, 'a.md'), 'x')
    const no = async (args: Record<string, unknown>) => (await x.step(1, 1, { title: '标题', ...args }))[0]
    for (const path of [join(root, 'outside', '密.txt'), '../outside/密.txt', 'link/密.txt', '\\\\evil.example\\share\\a.png', 'a.md:x', 'C:\\Windows\\win.ini']) expect([path, await no({ path })]).toEqual([path, expect.stringMatching(/^没放：这个文件不在你的副本里/)])
    expect(await no({ path: '没有.md' })).toMatch(/^没放：没有这个文件/); expect(await no({ path: 'docs' })).toMatch(/^没放：这个文件夹是空的/)
    await expect(no({})).rejects.toThrow('path')
    expect(x.shown()).toEqual([])
  })
  it('这一轮没结束之前，界面知道哪几张是刚交的；这一轮结束、开了新的一轮就不再算', async () => {
    const x = await setup(); await x.step(1, 1, { title: '甲', markdown: '一' }, { title: '乙', markdown: '二' })
    expect([...stateFor(x.s, 'sb').threads[0].shownNow!].sort()).toEqual(x.shown().map(i => i.id).sort()); expect(stateFor(x.s, 'coord').threads[0].shownNow).toBeUndefined()
    x.turn(2); expect(stateFor(x.s, 'sb').threads[0].shownNow).toBeUndefined()
    await x.step(2, 1, { title: '丙', markdown: '三' }); expect(stateFor(x.s, 'sb').threads[0].shownNow).toEqual([x.shown()[2].id])
    x.agents.sb.status = 'idle'; expect(stateFor(x.s, 'sb').threads[0].shownNow).toBeUndefined()
  })
})

describe('用户拿掉一张', () => {
  const remove = (x: Awaited<ReturnType<typeof setup>>, id: string) => x.post('shown-remove', { session: 'sb', id })
  it('只从登记里拿掉这一项：文件还在，别的几张、状态、更新时间都不动；拿两次、拿没有的不出错', async () => {
    const x = await setup(), before = JSON.stringify(x.t()); writeFileSync(join(x.copy, 'a.md'), '# 甲')
    await x.step(1, 1, { title: '甲', path: 'a.md' }, { title: '乙', markdown: '字' }); const [a, b] = x.shown()
    expect(await remove(x, a.id)).toMatchObject({ ok: true }); expect(x.shown().map(i => i.id)).toEqual([b.id]); expect(text(x.copy, 'a.md')).toBe('# 甲')
    expect(stateFor(x.s, 'sb').threads[0].shownNow).toEqual([b.id])
    for (const id of [a.id, '没有']) expect(await remove(x, id)).toMatchObject({ ok: true })
    await remove(x, b.id); const { shown, ...rest } = x.t(); expect(shown).toEqual([]); expect(JSON.stringify(rest)).toBe(before)
    // 同一轮里又交一次同一个文件：是新的一张
    await x.step(1, 2, { title: '甲', path: 'a.md' }); expect(x.shown()).toHaveLength(1); expect(x.shown()[0].id).not.toBe(a.id)
  })
})

describe('分支看网页', () => {
  /** 分支叫了一次工具，做成了 */
  const see = (x: Awaited<ReturnType<typeof setup>>, name: string, args: object, who = 'sb', turn = 1, result?: object) => { const callId = 'w' + Math.random(); x.log.push({ type: 'assistant/message', data: { turn, step: 9, message: { id: 'msg-web' } } }, { type: 'tool/call', data: { turn, step: 9, callId, name } }); x.s.shown.browsed({ name, arguments: args, agent: x.agents[who], callId }, result) }
  const settled = () => new Promise(r => setTimeout(r, 10))
  it('一轮只有一张，跟着换成最后看的那个；下一轮是新的一张；和文件的混在一起按时间排；状态、包、更新时间都不动', async () => {
    const x = await setup(), before = JSON.stringify(x.t()), first = { kind: 'url', title: 'a.com', url: 'https://a.com/1', messageId: 'msg-web' }
    see(x, 'web_fetch', { url: 'https://a.com/1' }); await settled(); expect(x.shown()).toMatchObject([first]); const [{ id }] = x.shown()
    expect(stateFor(x.s, 'sb').threads[0]).toMatchObject({ shown: [first], shownNow: [id] })
    await x.step(1, 2, { title: '报告', markdown: '字' }); see(x, 'mcp__b__open', { url: 'www.b.com/2?q=1' }); await settled()
    expect(x.shown()).toMatchObject([{ id, title: 'www.b.com', url: 'https://www.b.com/2?q=1' }, { kind: 'text' }])
    x.turn(2); see(x, 'web_fetch', { url: 'https://c.com' }, 'sb', 2); await settled(); expect(x.shown().map(i => i.title)).toEqual(['www.b.com', '报告', 'c.com'])
    const { shown, ...rest } = x.t(); expect(shown).toHaveLength(3); expect(JSON.stringify(rest)).toBe(before)
  })
  it('用户拿掉了这一张，同一轮里又看了别的：另起一张，拿掉的那张不回来', async () => {
    const x = await setup(); see(x, 'web_fetch', { url: 'https://a.com/1' }); await settled(); const [{ id }] = x.shown()
    await x.post('shown-remove', { session: 'sb', id }); expect(x.shown()).toEqual([])
    see(x, 'web_fetch', { url: 'https://b.com/2' }); await settled(); expect(x.shown()).toMatchObject([{ title: 'b.com' }]); expect(x.shown()[0].id).not.toBe(id)
  })
  it('接连看好几个：存盘的次数不跟着涨，最后留下的是最后那个；同一个网址再看一遍不再存；存不进去只是没有，不抛错', async () => {
    const x = await setup(), real = x.h.threads.update.bind(x.h.threads); let writes = 0
    x.h.threads.update = async (id: string, fn: (t: any) => any) => { writes++; await settled(); return real(id, fn) }
    for (let i = 0; i < 10; i++) see(x, 'web_fetch', { url: 'https://a.com/' + i })
    await new Promise(r => setTimeout(r, 80)); expect(x.shown().map(i => (i as any).url)).toEqual(['https://a.com/9']); expect(writes).toBe(2)
    see(x, 'web_fetch', { url: 'https://a.com/9' }); await settled(); expect(writes).toBe(2)
    x.h.threads.update = async () => { throw new Error('磁盘满了') }; expect(() => see(x, 'web_fetch', { url: 'https://b.com' })).not.toThrow(); await settled(); expect(x.shown()).toHaveLength(1)
    x.h.threads.update = real; see(x, 'web_fetch', { url: 'https://c.com' }); await settled(); expect(x.shown().map(i => i.title)).toEqual(['c.com'])
  })
  it('帮手看的、中控看的、不是看网页的、不是网页地址的、DSH 自己的页面，都不记', async () => {
    const x = await setup(), get = x.s.ctx.get.bind(x.s.ctx); (x.s.ctx as any).get = (name: string) => name === 'webServer' ? { getOrigin: () => 'http://127.0.0.1:19210' } : get(name)
    for (const who of ['kid', 'coord']) see(x, 'web_fetch', { url: 'https://a.com' }, who)
    see(x, 'read', { file_path: 'a' }); for (const url of ['file:///C:/a.html', 'javascript:alert(1)', 'data:text/html,x', 'http://127.0.0.1:19210/?token=abc', 'http://localhost:19210/']) see(x, 'web_fetch', { url })
    await settled(); expect(x.shown()).toEqual([])
    see(x, 'web_fetch', { url: 'http://localhost:3000/' }); await settled(); expect(x.shown()).toMatchObject([{ title: 'localhost:3000' }]) // 分支自己起的页面照记
  })
  const picture = (id: string, more: object = {}) => ({ content: [{ type: 'text', text: 'page: 秘密' }, { type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1280, height: 800, name: '秘密.png', ...more } }] })
  const shots = (x: Awaited<ReturnType<typeof setup>>) => x.shown().map(i => (i as any).shot)
  it('工具交回了截图：用这一轮最后一张；登记里只有附件的编号、大小，结果里的字、名字都不留；状态不动', async () => {
    const x = await setup(), snap = (id: string, args: object = {}, turn = 1, who = 'sb', more = {}) => see(x, 'mcp__b__whatever', args, who, turn, picture(id, more))
    snap('sha256:0'); await settled(); expect(x.shown()).toEqual([]) // 还没看过网页的图不算
    see(x, 'mcp__b__open', { url: 'https://a.com/1' }); await settled(); expect(shots(x)).toEqual([undefined])
    snap('sha256:1'); snap('sha256:2'); await settled(); expect(shots(x)).toEqual(['sha256:2'])
    expect(x.t().shown[0].shot).toEqual({ attachmentId: 'sha256:2', mediaType: 'image/png', bytes: 3, width: 1280, height: 800 }); expect(JSON.stringify(x.t())).not.toContain('秘密')
    // 帮手截的、读电脑上的一张图、不是图的，都不算
    see(x, 'mcp__other__shot', {}, 'sb', 1, picture('sha256:o')); see(x, 'mcp__other__shot', {}, 'sb', 1, picture('sha256:p')) // 不是去看网页的那个服务交回的
    for (const args of [{ image_path: 'C:/a.png' }, { filename: 'a.png' }, { file: '/home/a.jpg' }, { uri: 'file:///C:/a.png' }, { paths: ['C:\\a.png'] }, { opts: { from: '~/a.png' } }]) snap('sha256:local', args)
    snap('sha256:k', {}, 1, 'kid'); snap('sha256:f', { file_path: 'C:\\a.png' }); snap('sha256:g', { path: 'a.gif' }); snap('sha256:h', {}, 1, 'sb', { mediaType: 'image/svg+xml' }); see(x, 'mcp__b__x', {}, 'sb', 1, { content: '字' }); await settled(); expect(shots(x)).toEqual(['sha256:2'])
    // 同一个网站换一页：画面先留着；换到别的网站：拿掉，位置留着；打开网页的那一次自己带着图：就用它
    see(x, 'mcp__b__open', { url: 'https://a.com/2' }); await settled(); expect(shots(x)).toEqual(['sha256:2'])
    see(x, 'mcp__b__open', { url: 'https://b.com/' }); await settled(); expect(shots(x)).toEqual(['']); expect(x.t().shown[0].shot).toBeNull()
    snap('sha256:3', { url: 'https://c.com/' }); await settled(); expect(x.shown()).toMatchObject([{ title: 'c.com', shot: 'sha256:3' }])
    // 网页是 DSH 自己的 web_fetch 看的：它没有画面，别的工具交回的图不知道是什么
    see(x, 'web_fetch', { url: 'https://d.com/' }); snap('sha256:5'); await settled(); expect(shots(x)).toEqual(['']); see(x, 'mcp__b__open', { url: 'https://c.com/' }); snap('sha256:3'); await settled(); expect(shots(x)).toEqual(['sha256:3'])
    // 下一轮：没看网页只截了图，不动上一轮那张
    x.turn(2); snap('sha256:4', {}, 2); await settled(); expect(shots(x)).toEqual(['sha256:3'])
  })
  it('小画面只给得出登记里的那一张；附件清掉了、这个版本的 DSH 没有这个接口，都是没有', async () => {
    const x = await setup(), get = x.s.ctx.get.bind(x.s.ctx), asked: any[] = []; let store: any = { readImage: async (ref: any) => { asked.push(ref.attachmentId); if (ref.attachmentId !== 'sha256:1') throw new Error('没有'); return { data: new Uint8Array([1, 2, 3]) } } }
    ;(x.s.ctx as any).get = (name: string) => name === 'attachments' ? store : get(name)
    see(x, 'mcp__b__open', { url: 'https://a.com' }); await settled(); const id = x.shown()[0].id, fetchShot = (q: string) => x.raw('shot?' + q)
    expect((await fetchShot('session=sb&id=' + id)).status).toBe(404); see(x, 'mcp__b__s', {}, 'sb', 1, picture('sha256:1')); await settled()
    const r = await fetchShot('session=sb&id=' + id + '&v=sha256%3Aother'); expect([r.status, r.headers.get('content-type'), r.headers.get('x-content-type-options')]).toEqual([200, 'image/png', 'nosniff']); expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3]); expect(asked).toEqual(['sha256:1'])
    expect((await fetchShot('session=sb&id=nope')).status).toBe(404); expect((await fetchShot('session=coord&id=' + id)).status).toBe(404)
    see(x, 'mcp__b__s', {}, 'sb', 1, picture('sha256:2')); await settled(); expect((await fetchShot('session=sb&id=' + id)).status).toBe(404); store = undefined; expect((await fetchShot('session=sb&id=' + id)).status).toBe(404)
  })
  it('网址不进日志，最多写域名', async () => {
    const x = await setup(), lines: string[] = [], warn = log.warn; log.warn = ((...a: unknown[]) => { lines.push(JSON.stringify(a)) }) as never
    try { x.h.threads.update = async () => { throw new Error('磁盘满了') }; see(x, 'web_fetch', { url: 'https://a.com/secret?token=abc' }); await settled() } finally { log.warn = warn }
    expect(lines).toHaveLength(1); expect(lines[0]).toContain('a.com'); expect(lines[0]).not.toMatch(/secret|token/)
  })
})

describe('给界面看', () => {
  it('长文字的全文从对话记录里那一次调用读：开着的在内存里找，闲着的去存下来的记录里找；编号重了也认得准；读不到、认不出的说清楚', async () => {
    const x = await setup(), long = '# 方案\n\n' + '第一条。'.repeat(500); await x.step(1, 1, { title: '方案', markdown: long }); const { id } = x.shown()[0]
    expect(x.t().shown[0]).not.toHaveProperty('head')
    expect(await x.api(`shown?session=sb&id=${id}`)).toEqual({ ok: true, title: '方案', markdown: long }); expect((await x.api(`shown?session=session-sb&id=${id}`)).markdown).toBe(long)
    // 模型那边后来又用了同一个编号
    const later = { type: 'tool/call', time: Date.now() + 60_000, data: { turn: 9, step: 1, callId: x.t().shown[0].call, name: 'thread_show', arguments: JSON.stringify({ title: 'x', markdown: '别的' }) } }
    x.log.push(later); expect((await x.api(`shown?session=sb&id=${id}`)).markdown).toBe(long)
    x.stored.push(...x.log.splice(0)); x.gone.add('sb')
    expect((await x.api(`shown?session=sb&id=${id}`)).markdown).toBe(long); expect(x.asked[0]).toMatchObject({ kind: 'subagent', parentSessionId: 'coord', childSessionId: 'sb' })
    x.stored.length = 0; expect(await x.api(`shown?session=sb&id=${id}`)).toMatchObject({ ok: false, error: expect.stringContaining('读不到了') })
    for (const q of [`session=sb&id=nope`, `session=nobody&id=${id}`, '']) expect(await x.api('shown?' + q)).toMatchObject({ ok: false, error: expect.stringContaining('找不到这一项') })
  })
  it('缩略图：文字给开头；网页给源码，全靠脚本画的不给；图片、视频只说在不在；删掉了、副本里换成指到外面的链接了，都说不在了', async () => {
    const x = await setup(), put = (name: string, body: string | Buffer) => writeFileSync(join(x.copy, name), body)
    put('a.md', '# 标题\n' + '字'.repeat(9000)); put('b.html', '<!doctype html><title>t</title><h1>你好</h1><script>1</script>'); put('c.html', '<title>t</title><div id="root"></div><script src="x.js"></script>'); put('d.png', 'x'); put('e.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3])); put('f.bin', Buffer.from([1, 0, 2]))
    for (const [i, path] of ['a.md', 'b.html', 'c.html', 'd.png', 'e.txt', 'f.bin'].entries()) await x.step(1, i + 1, { title: path, path })
    const peek = async (i: number) => { const { ok, ...r } = await x.api(`shown-peek?session=sb&id=${x.shown()[i].id}`); expect(ok).toBe(true); return r }
    expect((await peek(0)).text).toMatch(/^# 标题\n字+$/); expect((await peek(1)).html).toContain('<h1>你好</h1>'); expect(await peek(2)).toEqual({}); expect(await peek(3)).toEqual({ size: 1 }); expect(await peek(4)).toEqual({ text: '你好' }); expect(await peek(5)).toEqual({ size: 3 })
    // 谁都看不了的，放的时候就认好；有地方看的（图片）、是文字的不算
    expect(x.shown().map(i => Boolean(i.raw))).toEqual([false, false, false, false, false, true])
    put('v.mp4', '12345'); await x.step(1, 8, { title: 'v', path: 'v.mp4' }); const v = (await peek(6)).v; expect(v).toMatch(/^5-\d+$/); put('v.mp4', '123456'); expect((await peek(6)).v).toBe(v); /* 卡片是交的时候那一份：原来的后来改了，它不变 */ put('s.mp3', Buffer.from([0, 1])); await x.step(1, 10, { title: 's', path: 's.mp3' }); expect((await peek(7)).v).toMatch(/^2-/); expect(x.shown()[7].raw).toBeUndefined()
    expect(await x.api(`shown?session=sb&id=${x.shown()[0].id}`)).toMatchObject({ ok: false, error: expect.stringContaining('不是一份文字') })
    rmSync(join(x.copy, 'a.md')); expect(await peek(0)).toEqual({ gone: true })
    expect(await x.api('shown-peek?session=sb&id=nope')).toEqual({ ok: true, gone: true })
    // 放的时候还是好的，后来那个文件夹换成了指到外面的链接：不给
    mkdirSync(join(x.copy, 'sub')); put('sub/z.txt', '好的'); await x.step(1, 9, { title: 'z', path: 'sub/z.txt' }); expect(await peek(8)).toEqual({ text: '好的' })
    writeFileSync(join(root, 'outside', 'z.txt'), '秘密'); rmSync(join(x.copy, 'sub'), { recursive: true }); symlinkSync(join(root, 'outside'), join(x.copy, 'sub'), 'junction'); expect(await peek(8)).toEqual({ gone: true })
  })
  it('副本收走以后：写回过的文件去项目文件夹的同一个位置看，没写回的看交的时候另存的那一份', async () => {
    const x = await setup()
    for (const name of ['写回过.md', '没写回.md']) writeFileSync(join(x.copy, 'docs', name), '内容')
    await x.step(1, 1, { title: '甲', path: 'docs/写回过.md' }, { title: '乙', path: 'docs/没写回.md' })
    mkdirSync(join(x.live, 'docs')); writeFileSync(join(x.live, 'docs', '写回过.md'), '内容'); rmSync(join(x.copy, 'docs'), { recursive: true }); await x.h.threads.update('t', (t: any) => ({ ...t, status: 'resolved', copyAway: { head: 'abc' }, package: { ...t.package, landed: 'l', paths: ['docs/写回过.md'] } }))
    expect(x.shown()[0].path).toBe(join(x.live, 'docs', '写回过.md')); expect(x.shown()[1].path).toMatch(/tercet-dsh-given.*没写回\.md$/)
    expect(await Promise.all(x.shown().map(i => x.s.shown.peek('sb', i.id)))).toEqual([{ text: '内容' }, { text: '内容' }])
  })
  it('交的文件另存一份：原来的后来改了、删了，卡片还是交的时候那一份；下一轮再交是新的一张；空文件不放；交文件夹打成压缩包、列得出里面有什么；拿掉卡片另存的跟着删', async () => {
    const x = await setup(), at = (name: string) => join(x.copy, name)
    writeFileSync(at('包.zip'), 'v1'); writeFileSync(at('空.txt'), '')
    expect((await x.step(1, 1, { title: '包', path: '包.zip' }))[0]).toMatch(/^已放成卡片/)
    const kept = x.shown()[0].path!
    expect(kept).toMatch(/tercet-dsh-given/); expect(readFileSync(kept, 'utf8')).toBe('v1')
    writeFileSync(at('包.zip'), 'v2-改了'); expect(readFileSync(x.shown()[0].path!, 'utf8')).toBe('v1')
    rmSync(at('包.zip')); expect(await x.s.shown.peek('sb', x.shown()[0].id)).toEqual({ text: 'v1' })
    x.turn(2); writeFileSync(at('包.zip'), 'v2-改了'); await x.step(2, 1, { title: '包', path: '包.zip' })
    expect(x.shown().map(i => readFileSync(i.path!, 'utf8'))).toEqual(['v1', 'v2-改了'])
    expect((await x.step(2, 2, { title: '空', path: '空.txt' }))[0]).toMatch(/^没放：.*是空的/)
    mkdirSync(at('图/小'), { recursive: true }); writeFileSync(at('图/一.txt'), '一'); writeFileSync(at('图/小/二.txt'), '二二')
    expect((await x.step(2, 3, { title: '图', path: '图' }))[0]).toMatch(/^已放成卡片/)
    const zipped = x.shown().at(-1)!
    expect(zipped.path).toMatch(/图\.zip$/); expect(await x.api(`shown-zip?session=sb&id=${zipped.id}`)).toMatchObject({ ok: true, total: 2, files: [{ name: '一.txt', size: 3 }, { name: '小/二.txt', size: 6 }] })
    await x.s.shown.remove('sb', x.shown()[0].id); expect(existsSync(kept)).toBe(false)
  })
})

