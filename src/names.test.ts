/**
 * 用户只认得右栏里的标题，内部名字（ai-news-research）他一个都不认识；没完成的分支只有一个时，不问他是哪个。
 * 起因是 2026-12-26 17:58 那次：他说“给正在工作的这个分支追加500万预算”，中控弹卡片让他在两个内部名字里挑，其中一个还是已完成的。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { calledName, cardForOwner, fullName, notedBy, onlyChoice, threadsNamed } from './names.js'
import { boardText, ONLY_ONE } from './orchestrate.js'
import { ThreadsService } from './service.js'
import { nod } from './testing/nod.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { AskItem, ThreadRecord, ThreadsConfig } from './types.js'

const A = '甲、乙、丙三家官方动态检索', B = '甲、乙、丙、丁官方动态各前5条'
const rec = (id: string, name: string, title: string, status = 'working') => ({ id, name, title, status, projectId: 'p', goal: 'g', kind: 'research', writeScopes: [], usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: '', createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z' }) as unknown as ThreadRecord
const news = rec('a', 'ai-news-research', A, 'reported'), top5 = rec('b', 'ai-news-top5', B, 'resolved'), login = rec('c', 'login', '登录页', 'resolved')
/** 那次的卡片，一字不改。 */
const CARD = [{
  header: '追加预算', question: '现在看板上没有正在干活的分支。这 500 万要加给哪一个？',
  options: [{ label: 'ai-news-research（有结论了）', description: '甲、乙、丙三路检索那个分支' }, { label: 'ai-news-top5（已完成）', description: '甲、乙、丙、丁各前 5 条那个分支' }, { label: '先不加，我去让某个分支重新干活', description: '等有分支真正在运行时再说' }],
}]
const ask = (question: string, ...labels: string[]): AskItem[] => [{ question, options: labels.map(label => ({ label })) }]
const labels = (items: AskItem[]) => items[0].options.map(o => o.label)

describe('怎么称呼、怎么认', () => {
  it('标题在前，内部名字在括号里；没有标题的只有名字', () => {
    expect(calledName(news)).toBe(`「${A}」`); expect(fullName(news)).toBe(`「${A}」（ai-news-research）`)
    expect(fullName({ name: 'x', title: '' })).toBe('x'); expect(calledName({ name: 'x', title: '' })).toBe('「x」')
  })
  it('内部名字、标题、插件印过的两种写法、多了引号的都认；差一个字不认；重名的都给出来', () => {
    const list = [news, top5, rec('d', 'branch-9', A)]
    for (const asked of ['ai-news-research', '「ai-news-research」', `「${A}」（ai-news-research）`, `ai-news-research「${A}」`]) expect(threadsNamed(list, asked), asked).toEqual([news])
    for (const asked of [B, `「${B}」`, `“${B}”`]) expect(threadsNamed(list, asked), asked).toEqual([top5])
    expect(threadsNamed(list, 'ai-news')).toEqual([]); expect(threadsNamed(list, B.slice(1))).toEqual([]); expect(threadsNamed(list, '')).toEqual([])
    expect(threadsNamed(list, A).map(t => t.name)).toEqual(['ai-news-research', 'branch-9'])
  })
  it('记忆页上“分支记的”写标题；分支删了的不露内部名字；别人记的不动', () => {
    expect(notedBy({ by: '分支记的：login' }, [login]).by).toBe('分支记的「登录页」'); expect(notedBy({ by: '分支记的：gone-1' }, [login]).by).toBe('分支记的')
    for (const by of ['中控记的', '用户说的']) expect(notedBy({ by }, [login]).by).toBe(by)
  })
})

describe('卡片上写标题', () => {
  it('那次的卡片：两个选项都换成标题，后面的说明和别的选项一字不动', () => {
    const [q] = cardForOwner(CARD, [news, top5])
    expect(labels([q])).toEqual([`${A}（有结论了）`, `${B}（已完成）`, '先不加，我去让某个分支重新干活'])
    expect(q.question).toBe(CARD[0].question); expect(q.options.map(o => o.description)).toEqual(CARD[0].options.map(o => o.description))
  })
  it('句子里、带引号的、两种写法连着的也换，不会叠两层引号', () => {
    const say = (s: string) => cardForOwner(ask(s, `交给 ${news.name} 接着做`), [news, top5])[0]
    expect(say('ai-news-research 和“ai-news-top5”都没完成，加给哪个？').question).toBe(`「${A}」 和「${B}」都没完成，加给哪个？`)
    expect(say(`${fullName(news)}还是 ai-news-top5「${B}」？`).question).toBe(`「${A}」还是 「${B}」？`)
    expect(labels([say('x')])).toEqual([`交给 「${A}」 接着做`])
  })
  it('路径、更长的名字、句子里光一个词的名字都不动；光一个词的只有整个选项就是它才换', () => {
    for (const s of ['看 src/ai-news-research.ts', '分支 thread/ai-news-research', 'ai-news-research-v2 怎么样', 'my-ai-news-research', '改 login 页面']) expect(cardForOwner(ask(s, s), [news, login])[0]).toEqual({ question: s, options: [{ label: s }] })
    expect(labels(cardForOwner(ask('哪个', 'login', 'login（已完成）', 'login 页面'), [login]))).toEqual(['登录页', '登录页（已完成）', 'login 页面'])
  })
  it('标题有重名的，补上内部名字才分得清', () => {
    expect(labels(cardForOwner(ask('哪个', 'branch-1', 'branch-2'), [rec('1', 'branch-1', '导出'), rec('2', 'branch-2', '导出')]))).toEqual(['导出（branch-1）', '导出（branch-2）'])
  })
})

describe('没什么可挑的不问', () => {
  it('只有一个没完成、别的选项都是已完成的：给出这一个。写标题的也认', () => {
    expect(onlyChoice(CARD, [news, top5])).toBe(news)
    expect(onlyChoice(ask('哪个', A, `「${B}」（已完成）`), [news, top5])).toBe(news)
  })
  it('没完成的有两个、选项里没有它、选项不是在挑分支：照常问', () => {
    expect(onlyChoice(CARD, [news, { ...top5, status: 'working' }])).toBeUndefined()
    expect(onlyChoice(ask('重新启用哪个', 'ai-news-top5', 'login'), [news, top5, login])).toBeUndefined()
    expect(onlyChoice(ask('怎么做', 'ai-news-research 接着做', '新开一个'), [news, top5])).toBeUndefined()
    expect(onlyChoice(ask('写回吗', 'ai-news-research', '先不写'), [news, top5])).toBeUndefined()
  })
  it('看板：只有一个没完成的写明；有两个就不写；标题在前', () => {
    const board = (...list: ThreadRecord[]) => boardText(list, () => false, () => undefined)
    expect(board(news, top5)).toContain(ONLY_ONE); expect(board(news, top5)).toContain(`- 「${A}」（ai-news-research）：有结论了`)
    expect(board(news, { ...top5, status: 'working' })).not.toContain(ONLY_ONE)
  })
})

describe('中控的工具（照那次的经过）', () => {
  const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
  const SAID = '给正在工作的这个分支追加500万预算'
  let root = ''
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-names-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })
  async function setup(...list: ThreadRecord[]) {
    const h = fakeHost(root), tools = new Map<string, any>(), events: any[] = []
    const say = (text: string) => { events.push({ type: 'user/message', data: { id: 'm' + events.length, source: { kind: 'user', rpcId: 'r' + events.length }, content: [{ type: 'text', text }] } }) }
    const coord = { id: 'coord', ctx: {}, status: 'running', session: { id: 'coord', header: {}, snapshotEvents: () => events } }
    const ctx = { ...h.ctx, agents: { get: (id: string) => id === 'coord' ? coord : undefined }, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } }
    const s = new ThreadsService(ctx as never, config, h.projects, h.threads)
    registerCoordinatorTools(ctx as never, s)
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8 })
    for (const t of list) await h.threads.put(t.id, t)
    const run = async (name: string, args: Record<string, unknown> = {}) => nod(s, String(await tools.get(name).execute(args, { agent: coord, signal: new AbortController().signal })))
    return { h, s, say, run, asking: () => h.projects.get('p')?.asking }
  }
  it('只有一个没完成的：卡片不弹，照原话直接加成；回的话里只有标题', async () => {
    const x = await setup(top5, news); x.say(SAID)
    const list = await x.run('thread_list'); expect(list).toContain(ONLY_ONE); expect(list.indexOf(A)).toBeLessThan(list.indexOf('已完成的，1 个：')); expect(list.indexOf('已完成的，1 个：')).toBeLessThan(list.indexOf(B))
    const no = await x.run('ask_user', { questions: CARD }); expect(no).toContain('没问'); expect(no).toContain(fullName(news)); expect(x.asking()).toBeUndefined()
    const done = await x.run('thread_budget', { name: A, addTokens: 5_000_000, quote: SAID }); expect(done).toContain(`「${A}」的预算上限现在是 500.1万`); expect(done).not.toContain('ai-news')
  })
  it('核对没有放宽：他没说过的话，写对了标题也不加', async () => {
    const x = await setup(top5, news); x.say('你好')
    expect(await x.run('thread_budget', { name: A, addTokens: 5_000_000, quote: SAID })).toContain('没做'); expect(x.h.threads.get('a').budgetOwn).toBeUndefined()
  })
  it('退回过一次还要问的，让它问；他又说了一句，重新算', async () => {
    const x = await setup(top5, news); x.say('把那个没用的分支删掉')
    expect(await x.run('ask_user', { questions: CARD })).toContain('没问'); expect(await x.run('ask_user', { questions: CARD })).toContain('已向用户提问')
    expect(x.asking()!.items[0].options[0].label).toBe(`${A}（有结论了）`)
    x.say(SAID); expect(await x.run('ask_user', { questions: CARD })).toContain('没问')
  })
  it('两个没完成的：卡片照弹，写的是标题', async () => {
    const x = await setup({ ...top5, status: 'working' }, news); x.say(SAID)
    await x.run('ask_user', { questions: CARD }); expect(labels(x.asking()!.items)).toEqual([`${A}（有结论了）`, `${B}（已完成）`, '先不加，我去让某个分支重新干活'])
  })
})
