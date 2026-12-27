/** 「产出」：同一份只有一条、同一轮的图片合成一张、先后、什么时候写“新内容”、上限、删掉、分支没了以后。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cardsOf, FILES_MAX, fit, keyOf, listed, Outputs, PAPERS_LISTED, pickFor, TOP_MAX, UNDER_MAX, wanted, type OutputRecord } from './outputs.js'
import { registerRoutes, stateFor } from './routes.js'
import { dshHome, ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { registerWorkerTools } from './tools-worker.js'
import type { ThreadsConfig } from './types.js'

const at = (n: number): string => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString()
const rec = (id: string, n: number, more: Partial<OutputRecord> & { path?: string } = {}): OutputRecord => { const { path, ...rest } = more; return { key: id, threadId: 't', sessionId: 's', who: '甲', item: { id, kind: path ? 'file' : 'text', title: id, at: at(n), ...path ? { path } : {} }, changed: at(n), ...rest } }
const names = (cards: OutputRecord[][]): string[][] => cards.map(c => c.map(o => o.item.id))

describe('规矩（只算不碰盘）', () => {
  it('收文档、图片、视频、网页和给人看的文件；看过的网页、代码、脚本、日志、临时文件不收', () => {
    const file = (path: string) => wanted({ kind: 'file', path: 'C:\\x\\' + path })
    expect(wanted({ kind: 'text' })).toBe(true); expect(wanted({ kind: 'url' })).toBe(false)
    for (const p of ['a.md', 'a.txt', 'a.PNG', 'a.svg', 'a.mp4', 'a.mp3', 'a.html', 'a.pdf', 'a.docx', 'a.csv', 'a.json', 'a.zip', '没有后缀']) expect([p, file(p)]).toEqual([p, true])
    for (const p of ['a.ts', 'a.mjs', 'a.py', 'a.PS1', 'a.bat', 'a.sh', 'a.css', 'run.log', 'x.tmp', 'x.bak']) expect([p, file(p)]).toEqual([p, false])
  })
  it('同一份：文档认编号；文件认哪个分支的哪个文件，大小写、斜杠不算', () => {
    expect(keyOf('t', { id: 'a', kind: 'text' })).toBe('a')
    expect(keyOf('t', { id: 'a', kind: 'file', path: 'C:\\X\\图.png' })).toBe(keyOf('t', { id: 'b', kind: 'file', path: 'c:/x/图.PNG' }))
    expect(keyOf('t', { id: 'a', kind: 'file', path: 'C:\\x' })).not.toBe(keyOf('u', { id: 'a', kind: 'file', path: 'C:\\x' }))
  })
  it('同一批的图片合成一张，照交的先后；同一批里不是图片的、别的批次的各是各的', () => {
    const list = [rec('b', 2, { path: 'b.png', batch: '1' }), rec('a', 1, { path: 'a.png', batch: '1' }), rec('v', 3, { path: 'v.mp4', batch: '1' }), rec('c', 4, { path: 'c.png', batch: '2' }), rec('d', 0)]
    expect(names(cardsOf(list))).toEqual([['c'], ['v'], ['a', 'b'], ['d']])
  })
  it('先后：置顶的在前（后置顶的更前），其余最近改过的在前；一张合成的照里面最近改的那一样算', () => {
    const list = [rec('旧', 1), rec('顶一', 0, { pinned: at(50) }), rec('新', 9), rec('顶二', 2, { pinned: at(60) }), rec('p', 3, { path: 'p.png', batch: '1' }), rec('q', 3, { path: 'q.png', batch: '1', changed: at(20) })]
    expect(names(cardsOf(list))).toEqual([['顶二'], ['顶一'], ['p', 'q'], ['新'], ['旧']])
  })
  it('上限：文件挤最旧的，置顶的、刚放的不挤；文档的登记一条都不挤，只是最旧的、看过、没置顶的不列', () => {
    const files = Array.from({ length: FILES_MAX + 2 }, (_, i) => rec('f' + i, i, { path: i + '.png', ...i === 0 ? { pinned: at(1) } : {} }))
    expect(fit(files).out.map(o => o.key)).toEqual(['f1', 'f2']); expect(fit(files, files[1]).out.map(o => o.key)).toEqual(['f2', 'f3'])
    const papers = Array.from({ length: PAPERS_LISTED + 2 }, (_, i) => rec('d' + i, i, i === 0 ? { pinned: at(1) } : i === 1 ? { gone: true, fresh: true } : i === 2 ? { gone: true } : {})), all = new Set(listed(papers))
    expect(fit(papers).out).toEqual([]); expect(papers.filter(o => !all.has(o)).map(o => o.key)).toEqual(['d2', 'd3']); expect(listed(papers.slice(2))).toHaveLength(PAPERS_LISTED)
    expect(listed([...papers, ...files])).toHaveLength(PAPERS_LISTED + files.length)
  })
  it(`跟着状态给的：最前面 ${TOP_MAX} 张，加上正在做的分支各自最多 ${UNDER_MAX} 张`, () => {
    const cards = cardsOf([...Array.from({ length: 12 }, (_, i) => rec('x' + i, 100 + i)), ...Array.from({ length: 12 }, (_, i) => rec('y' + i, i, { threadId: 'u' }))])
    expect(pickFor(cards, new Set())).toHaveLength(TOP_MAX); expect(pickFor(cards, new Set(['t']))).toHaveLength(TOP_MAX)
    expect(names(pickFor(cards, new Set(['u']))).slice(TOP_MAX).flat()).toEqual(['y11', 'y10', 'y9', 'y8', 'y7', 'y6', 'y5', 'y4'])
  })
})

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 8, downloadsDir: '', isolation: true }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-outputs-')); for (const d of ['copy', 'live']) mkdirSync(join(root, d)) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
async function setup() {
  const h = fakeHost(root), log: any[] = [], routes = new Map<string, (r: Request) => Promise<Response>>(), copy = join(root, 'copy'), live = join(root, 'live'), tools = new Map<string, any>()
  const agent: any = { id: 'sb', ctx: {}, status: 'running', inbox: { nextStep: [], nextTurn: [] }, session: { id: 'sb', header: {}, snapshotEvents: () => log } }
  const ctx: any = { ...h.ctx, agents: { get: (id: string) => id === 'sb' ? agent : undefined, list: () => [agent] }, sessions: { get: () => undefined }, tools: { register: () => () => undefined }, get: (name: string) => h.ctx.get(name), inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: any) => { routes.set(r.path, r.fetch); return () => undefined } } } }) }
  const s = new ThreadsService(ctx, config, h.projects, h.threads), table = new MemoryTable<any>()
  registerWorkerTools({ ...ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } }, s); registerRoutes(ctx, s); s.outputs.open(table)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: live, workRepo: join(root, 'repo'), coordinatorSessionId: 'coord', maxRunning: 8 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '导出', goal: '', sessionId: 'sb', worktreePath: copy, status: 'working', writeScopes: [], updatedAt: at(0), createdAt: at(0), usedTokens: 0 } as any)
  let n = 0
  const x = {
    s, table, agent, copy, live, t: () => h.threads.get('t') as any, top: () => stateFor(s, 'coord').outputs?.list ?? [], out: () => stateFor(s, 'coord').outputs,
    turn: (turn: number) => log.push({ type: 'turn/start', time: Date.now(), data: { turn } }),
    use: async (turn: number, name: string, args: object): Promise<string> => { const callId = 'c' + ++n; log.push({ type: 'assistant/message', time: Date.now(), data: { turn, step: n, message: { id: 'm' + n } } }, { type: 'tool/call', time: Date.now(), data: { turn, step: n, callId, name, arguments: JSON.stringify(args) } }); return String(await tools.get(name).execute(args, { agent, signal: new AbortController().signal, callId })) },
    show: (turn: number, title: string, path: string) => x.use(turn, 'thread_show', { title, path }), write: (turn: number, title: string, markdown = '正文') => x.use(turn, 'thread_doc_new', { title, markdown }),
    api: async (path: string, body?: object) => (await routes.get('/api/tercet-dsh/' + path.split('?')[0])!(new Request('http://x/api/tercet-dsh/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'coord', ...body }) } : {}))).json() as Promise<any>,
    put: (name: string, text: string) => writeFileSync(join(copy, name), text), said: () => x.top().map(o => [o.title, Boolean(o.fresh)]),
  }
  x.turn(1); return x
}

describe('登记', () => {
  it('一样都没有就没有这一项；交了就有，都是新内容；点开过的没了标签；分支再改，还是那一张，标签再出现', async () => {
    const x = await setup(); expect(x.out()).toBeUndefined()
    await x.write(1, '方案'); await x.write(1, '周报'); expect(x.said()).toEqual([['周报', true], ['方案', true]]); expect(x.out()).toMatchObject({ top: 2, total: 2 })
    const plan = x.top()[1]!; expect(plan).toMatchObject({ session: 'sb', threadId: 't', kind: 'text', edits: true }); expect(plan).not.toHaveProperty('who')
    await x.api('output', { key: plan.key, act: 'seen' }); expect(x.said()).toEqual([['周报', true], ['方案', false]])
    await x.use(1, 'thread_doc_read', { doc: '方案' }); expect(await x.use(1, 'thread_doc_replace', { doc: '方案', find: '正文', replace: '新的正文' })).toMatch(/^改好了/)
    expect(x.said()).toEqual([['方案', true], ['周报', true]])
  })
  it('他自己改的不算新内容；改了大标题，这里跟着换', async () => {
    const x = await setup(); await x.write(1, '方案'); const o = x.top()[0]!; await x.api('output', { key: o.key, act: 'seen' })
    const { base } = await x.api(`paper?session=sb&id=${o.id}`); expect(await x.api('paper-save', { session: 'sb', id: o.id, text: '# 新方案\n\n他写的', base })).toMatchObject({ ok: true })
    expect(x.said()).toEqual([['新方案', false]]); expect(x.t().shown[0].title).toBe('新方案')
  })
  it('一轮里交的几张图片是一张，下一轮的另算；又交了其中一张还在原来那张里；点开过、置顶都是整张', async () => {
    const x = await setup(); for (const n of ['a', 'b', 'c', 'd']) x.put(n + '.png', n)
    for (const n of ['a', 'b', 'c']) await x.show(1, '图 ' + n, n + '.png')
    x.turn(2); await x.show(2, '图 d', 'd.png'); expect(x.said()).toEqual([['图 d', true], ['3 张图片', true]]); expect(x.top()[1]!.pictures!.map(p => p.title)).toEqual(['图 a', '图 b', '图 c'])
    await x.api('output', { key: x.top()[1]!.key, act: 'seen' }); await x.api('output', { key: x.top()[1]!.key, act: 'pin' }); expect(x.said()).toEqual([['3 张图片', false], ['图 d', true]]); expect(x.top()[0]!.pinned).toBe(true)
    await x.show(2, '图 b 改', 'B.png'); expect(x.said()).toEqual([['3 张图片', true], ['图 d', true]]); expect(x.top()[0]!.pictures!.map(p => p.title)).toEqual(['图 a', '图 b 改', '图 c'])
  })
  it('没有再交、直接把文件改了：一轮说完时认得出；内容没变的、只是时间变了的不算', async () => {
    const x = await setup(); x.put('a.png', '一'); await x.show(1, '图', 'a.png'); await x.api('output', { key: x.top()[0]!.key, act: 'seen' })
    await new Promise(r => setTimeout(r, 20)); x.put('a.png', '一'); await x.s.outputs.turnOver(x.agent); expect(x.said()).toEqual([['图', false]])
    await new Promise(r => setTimeout(r, 20)); x.put('a.png', '二'); await x.s.outputs.turnOver(x.agent); expect(x.said()).toEqual([['图', true]])
  })
  it('代码、日志交了卡片也不列；删除：对话里的卡片一起没了，文件不动；从对话那边拿掉，这里也没了', async () => {
    const x = await setup(); x.put('a.ts', 'x'); x.put('a.md', '# 甲'); await x.show(1, '代码', 'a.ts'); await x.show(1, '说明', 'a.md'); x.turn(2); await x.show(2, '说明二', 'a.md'); await x.write(2, '方案')
    expect(x.said().map(([t]) => t)).toEqual(['方案', '说明二']); expect(x.t().shown).toHaveLength(4)
    await x.api('output', { key: x.top()[1]!.key, act: 'remove' }); expect(x.said().map(([t]) => t)).toEqual(['方案']); expect(x.t().shown.map((s: any) => s.title)).toEqual(['代码', '方案']); expect(existsSync(join(x.copy, 'a.md'))).toBe(true)
    await x.api('shown-remove', { session: 'sb', id: x.top()[0]!.id }); expect(x.out()).toBeUndefined()
  })
  it('同一个文件交过两张，拿掉后一张：换成前一张，不是没了', async () => {
    const x = await setup(); x.put('a.md', '# 甲'); await x.show(1, '一', 'a.md'); x.turn(2); await x.show(2, '二', 'a.md'); await x.api('shown-remove', { session: 'sb', id: x.t().shown[1].id })
    expect(x.said()).toEqual([['一', true]])
  })
  it('分支删了：文档还在、打得开、导得出、改得动；没写回的图片照实说没有，写回过的换成项目里的；“在哪个讨论串”用它最后的名字', async () => {
    const x = await setup(); await x.write(1, '方案', '字字字'); x.put('写回过.png', '图'); x.put('没写回.png', '图'); await x.show(1, '写回过', '写回过.png'); x.turn(2); await x.show(2, '没写回', '没写回.png'); writeFileSync(join(x.live, '写回过.png'), '图')
    await x.s.threads.update('t', c => ({ ...c, title: '改过的名字' })); await x.s.forgetThread(x.t()); expect(x.s.threads.get('t')).toBeUndefined()
    const [no, yes, doc] = x.top(); expect([no, yes, doc].map(o => [o!.title, o!.who])).toEqual([['没写回', '改过的名字'], ['写回过', '改过的名字'], ['方案', '改过的名字']]); expect(yes!.path).toBe(join(x.live, '写回过.png'))
    expect(await x.api(`shown-peek?session=sb&id=${no!.id}`)).toMatchObject({ gone: true }); expect((await x.api(`shown-peek?session=sb&id=${yes!.id}`)).gone).toBeUndefined()
    expect((await x.api(`shown-peek?session=sb&id=${doc!.id}`)).text).toContain('字字字')
    const { text, base, held } = await x.api(`paper?session=sb&id=${doc!.id}`); expect([text, held]).toEqual(['# 方案\n\n字字字', '']); expect(await x.api('paper-save', { session: 'sb', id: doc!.id, text: '# 方案二\n\n改', base })).toMatchObject({ ok: true }); expect(x.top().find(o => o.id === doc!.id)!.title).toBe('方案二')
    await x.api('output', { key: doc!.key, act: 'remove' }); expect(x.top()).toHaveLength(2); expect((await x.api(`paper?session=sb&id=${doc!.id}`)).ok).toBe(false)
  })
  it('文档超过上限：最旧的不列，正文和版本一份都不删，分支删了、每天的清理、DSH 重开也一样；删掉一份，它就又列出来', async () => {
    const x = await setup(); await x.write(1, '最旧的', '很要紧的字'); await x.write(1, '第二旧的'); const oldest = x.t().shown[0].id as string, dir = join(dshHome(), 'tercet-dsh-papers', oldest)
    for (const o of x.top()) await x.api('output', { key: o.key, act: 'seen' })
    await x.s.forgetThread(x.t()); await x.s.outputs.close()
    const row = x.table.get('p'), more = Array.from({ length: PAPERS_LISTED - 1 }, (_, i) => rec('n' + i, 60_000_000 + i, { threadId: 'x', gone: true })); for (const o of more) mkdirSync(join(dshHome(), 'tercet-dsh-papers', o.key), { recursive: true })
    await x.table.put('p', { id: 'p', list: [...row.list, ...more] }); x.s.outputs.open(x.table)
    const all = async (): Promise<string[]> => (await x.api('outputs?session=coord')).list.map((o: any) => o.title)
    expect(await all()).toHaveLength(PAPERS_LISTED); expect(await all()).not.toContain('最旧的'); expect(x.out()!.total).toBe(PAPERS_LISTED)
    await x.s.papers.sweep(); expect(existsSync(dir)).toBe(true); expect((await x.api(`paper?session=sb&id=${oldest}`)).text).toContain('很要紧的字')
    await x.api('output', { key: 'n0', act: 'remove' }); expect(await all()).toContain('最旧的'); expect(await all()).toHaveLength(PAPERS_LISTED)
  })
  it('分支删了：文档的列宽、图片和图片的大小跟着留下，还能接着调、接着放图；每天的清理也不收', async () => {
    const x = await setup(); await x.write(1, '方案', '| 甲 | 乙 |\n|---|---|\n| 1 | 2 |'); const id = x.top()[0]!.id, q = `?session=sb&id=${id}`, table = { id: 't1', cols: 2, keys: ['a1', 'b2'], under: 'h' }
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), put = async () => { const { picture } = await x.s.docImages.upload('sb', id, png, '图.png'); return picture.src }
    const src = await put(), { text, base } = await x.api('paper' + q); expect(await x.api('paper-save', { session: 'sb', id, text: `${text}\n\n![图](${src})\n`, base })).toMatchObject({ ok: true })
    expect((await x.api('doc-layout-save', { session: 'sb', id, tables: [table], widths: { t1: [100, 200] } })).tables[0].widths).toEqual([100, 200]); await x.s.forgetThread(x.t()); await x.s.papers.sweep(); await x.s.docImages.sweep()
    expect((await x.api('doc-layout' + q)).tables[0].widths).toEqual([100, 200]); expect((await x.api('doc-layout-save', { session: 'sb', id, tables: [table], widths: { t1: [70, 80] } })).tables[0].widths).toEqual([70, 80])
    const { pictures } = await x.s.docImages.view('sb', id); expect(pictures).toHaveLength(1); expect(existsSync(pictures[0]!.path!)).toBe(true); expect(await put()).toBe(src)
    writeFileSync(join(x.live, '另一张.png'), Buffer.concat([png, Buffer.from('x')])); expect((await x.s.docImages.copyIn('sb', id, join(x.live, '另一张.png'))).picture.name).toBe('另一张.png')
    await x.api('output', { key: id, act: 'remove' }); expect(existsSync(join(dshHome(), 'tercet-dsh-papers', id))).toBe(false)
  })
  it('账读不懂的文档：分支没了也留着登记，正文不被清掉', async () => {
    const x = await setup(); await x.write(1, '方案'); const id = x.top()[0]!.id, dir = join(dshHome(), 'tercet-dsh-papers', id)
    await x.s.outputs.close(); await x.s.threads.delete('t'); writeFileSync(join(dir, 'paper.json'), '坏了')
    const again = new ThreadsService(x.s.ctx, config, x.s.projects, x.s.threads); again.outputs.open(x.table); await again.papers.sweep(); expect(existsSync(join(dir, 'document.md'))).toBe(true)
  })
  it('DSH 重开：置顶、看没看过都在；以前没有登记的项目照卡片补上，都算看过', async () => {
    const x = await setup(); await x.write(1, '一'); await x.write(1, '二'); await x.api('output', { key: x.top()[1]!.key, act: 'pin' }); await x.api('output', { key: x.top()[1]!.key, act: 'seen' }); await x.s.outputs.close()
    const again = (table: any) => { const o = new Outputs(x.s); o.open(table); return o.view(x.s.projects.get('p')!)!.list.map(v => [v.title, Boolean(v.fresh), Boolean(v.pinned)]) }
    expect(again(x.table)).toEqual([['一', true, true], ['二', false, false]]); expect(again(new MemoryTable())).toEqual([['二', false, false], ['一', false, false]])
  })
  it('每两秒来一次的那份：不带正文、不带内部的指纹；别的项目看不到、动不了', async () => {
    const x = await setup(); await x.write(1, '方案', '很长的正文'); const said = JSON.stringify(x.out()); expect(said).not.toContain('很长的正文'); expect(said).not.toContain('look')
    await x.s.projects.put('q', { ...x.s.projects.get('p')!, id: 'q', coordinatorSessionId: 'other' }); expect(stateFor(x.s, 'other').outputs).toBeUndefined()
    await x.api('output', { session: 'other', key: x.top()[0]!.key, act: 'remove' }); expect(x.top()).toHaveLength(1); expect((await x.api('outputs?session=coord')).list).toHaveLength(1)
  })
})
