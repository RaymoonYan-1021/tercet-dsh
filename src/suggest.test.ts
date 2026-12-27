/** 猜下一句（suggest.ts）：什么时候问、带多少、什么样的不给他看、记不记得住、用量算在哪、关了就不问。原样发出去的认不认，在 command.test.ts 和 may-dispatch.test.ts。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GUESS_PURPOSE } from './aside.js'
import { log } from './log.js'
import { projectSettings, saveProjectSettings } from './project-settings.js'
import { deleteSession } from './routes.js'
import { ThreadsService } from './service.js'
import { fit, GUESSED_KEPT, GUESSES_KEPT, guessedIn, guessPrompt, recentLines, sameGuess } from './suggest.js'
import { fakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import type { ThreadsConfig } from './types.js'
import { projectUsage } from './usage.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1_000_000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-suggest-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const user = (text: string, source: object = { kind: 'user', rpcId: 'r' + text }) => ({ type: 'user/message', time: Date.now(), data: { id: 'm' + text, source, content: [{ type: 'text', text }] } })
const reply = (text: string) => ({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text }] } } })
const turn = (n: number) => ({ type: 'turn/start', time: Date.now(), data: { turn: n } })

/** 一个项目：中控 coord、分支 a（对话 sa，闲着、对话不在内存里）。say 是模型下一次怎么答；asked 是问模型的每一次。 */
async function setup() {
  const h = fakeHost(root), logs: Record<string, any[]> = { coord: [turn(1), user('首页做到哪了'), reply('首页做好了，标题还是黑的。')], sa: [turn(4), user('改标题'), reply('标题改好了，要不要换个颜色？')] }
  const asked: any[] = [], state = { coord: 'idle' }
  const model = { say: '换成深蓝色吧' as string | (() => Promise<string>), usage: { inputTokens: 300, outputTokens: 10, totalTokens: 310 } as object | undefined }
  const llm = { async *stream(o: any) { asked.push(o); const text = typeof model.say === 'string' ? model.say : await model.say(); yield { type: 'text-delta', text }; if (model.usage) yield { type: 'usage', usage: { ...model.usage } } } }
  const agents: Record<string, any> = { coord: { id: 'coord', ctx: {}, get status() { return state.coord }, model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'low' }) }, session: { id: 'coord', header: {}, snapshotEvents: () => logs.coord } } }
  const services: Record<string, unknown> = { llm, sessionPersistence: { stat: async () => ({ header: { origin: 'subagent', parentSession: 'coord' } }) }, sessionController: {
    projections: async () => ({ values: { tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } } }), events: async ({ address: a }: any) => ({ records: (logs[a.childSessionId ?? a.sessionId] ?? []).map(event => ({ event })) }) } }
  const ctx = { ...h.ctx, agents: { get: (id: string) => agents[id] }, sessions: { get: (id: string) => agents[id]?.session }, get: (n: string) => services[n] }
  const open = () => { const s = new ThreadsService(ctx as never, config, h.projects, h.threads); (s as any).effortsOf = async () => ['off', 'low', 'high']; return s }, s = open()
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('a', { id: 'a', projectId: 'p', name: 'branch-a', title: '首页', sessionId: 'sa', status: 'working', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: 0, createdAt: 'x', updatedAt: 'x' })
  return { h, s, open, logs, asked, model, state, services, p: () => h.projects.get('p'), t: () => h.threads.get('a') }
}
const settle = () => new Promise(r => setTimeout(r, 20))

describe('问一次', () => {
  it('中控、闲着的分支都能猜；只带最近几句、不带工具；关得掉思考就关；给了的记进登记，不动分支的更新时间；日志里没有内容', async () => {
    const x = await setup(), lines: string[] = [], info = log.info
    log.info = ((part: string, text: string, data: unknown) => { lines.push(JSON.stringify([part, text, data])) }) as never
    try {
      expect(await x.s.guess.next('coord')).toMatchObject({ text: '换成深蓝色吧', turn: 1 }); x.model.say = '换绿色'; expect(await x.s.guess.next('sa')).toMatchObject({ text: '换绿色', turn: 4 })
    } finally { log.info = info }
    expect(x.p().guesses).toMatchObject([{ text: '换成深蓝色吧', turn: 1 }]); expect(x.t()).toMatchObject({ guesses: [{ text: '换绿色', turn: 4 }], updatedAt: 'x' })
    expect(x.asked).toHaveLength(2); for (const o of x.asked) { expect(o).toMatchObject({ purpose: GUESS_PURPOSE, maxTokens: 80, reasoningEffort: 'off' }); expect(o.tools).toBeUndefined(); expect(o.messages).toHaveLength(1) }
    expect(lines.join()).toContain('给了一句 6 个字的'); expect(lines.join()).not.toMatch(/深蓝|绿色/)
  })
  it('不该猜的一次都不问：关了、暂停、归档、正在干活、在问他、分支已完成或在等他、中控是被分支叫醒的、他还没说过话、不是项目里的', async () => {
    const cases: Array<[string, (x: Awaited<ReturnType<typeof setup>>) => unknown, string?]> = [
      ['关了', x => x.h.projects.update('p', (p: any) => ({ ...p, noGuess: true }))], ['暂停', x => x.h.projects.update('p', (p: any) => ({ ...p, paused: true }))], ['还没备好', x => x.h.projects.update('p', (p: any) => ({ ...p, setup: { at: 'x' } }))], ['刚开张', (x) => { x.logs.coord = [turn(1), user('（插件提示，不是用户说的）项目的对话开张了，什么都不用做。', { kind: 'plugin:tercet-dsh' })] }], ['归档', x => x.h.projects.update('p', (p: any) => ({ ...p, archived: true }))], ['在干活', (x) => { x.state.coord = 'running' }],
      ['在问他', x => x.h.projects.update('p', (p: any) => ({ ...p, asking: { at: 1, items: [] } }))], ['已完成', x => x.h.threads.update('a', (t: any) => ({ ...t, status: 'resolved' })), 'sa'], ['分支在等他', x => x.h.threads.update('a', (t: any) => ({ ...t, status: 'waiting-user' })), 'sa'],
      ['分支叫醒的', (x) => { x.logs.coord!.push(turn(2), user('【分支回报】', { kind: 'agent-message' }), reply('首页停下了。')) }], ['没答', (x) => { x.logs.coord = [turn(1), user('在吗')] }], ['不是项目里的', () => undefined, 'other'],
    ]
    for (const [label, change, id = 'coord'] of cases) { const x = await setup(); await change(x); expect([label, await x.s.guess.next(id), x.asked.length]).toEqual([label, undefined, 0]) }
  })
  it('同时来问两遍只问一次；猜的时候他说了话、又走了一轮，那句就不给、不记，用量照算', async () => {
    const x = await setup(); expect(await Promise.all([x.s.guess.next('coord'), x.s.guess.next('coord')])).toHaveLength(2); expect(x.asked).toHaveLength(1)
    x.model.say = async () => { x.logs.coord!.push(turn(2), user('不用了')); return '那就这样定' }
    expect(await x.s.guess.next('coord')).toBeUndefined(); expect(x.p().guesses).toHaveLength(1); await settle(); expect(x.p().coordinatorAside.guess).toBe(620)
  })
  it('切走再回来：还是那一轮、没在干活才算数；重启以后也看得出', async () => {
    const x = await setup(); expect([await x.s.guess.still('coord', 1), await x.open().guess.still('sa', 4), await x.s.guess.still('sa', 3)]).toEqual([true, true, false])
    x.state.coord = 'running'; expect(await x.s.guess.still('coord', 1)).toBe(false); x.state.coord = 'idle'; x.logs.coord!.push(turn(2)); expect(await x.s.guess.still('coord', 1)).toBe(false)
    await x.h.projects.update('p', (p: any) => ({ ...p, noGuess: true })); expect(await x.s.guess.still('sa', 4)).toBe(false)
  })
  it('模型出错、没有接口、记不进登记：都只是这次没有，不往外抛', async () => {
    const x = await setup(); x.model.say = async () => { throw new Error('断了') }; expect(await x.s.guess.next('coord')).toBeUndefined()
    x.model.say = '换个颜色看看'; const { update } = x.h.projects; x.h.projects.update = async () => { throw new Error('盘满了') }; expect(await x.s.guess.next('coord')).toBeUndefined(); x.h.projects.update = update
    delete x.services.llm; expect(await x.s.guess.next('coord')).toBeUndefined(); expect(x.p().guesses).toBeUndefined()
  })
  it('最多记这么多句，旧的挤掉；删掉中控的对话，在里面猜过的跟着走', async () => {
    const x = await setup(); await x.h.projects.update('p', (p: any) => ({ ...p, guesses: Array.from({ length: GUESSES_KEPT }, (_, i) => ({ text: '第' + i, turn: i })) })); await x.s.guess.next('coord')
    expect(x.p().guesses).toHaveLength(GUESSES_KEPT); expect(x.p().guesses[0].text).toBe('第1'); expect(x.p().guesses.at(-1).text).toBe('换成深蓝色吧')
    await x.h.projects.update('p', (p: any) => ({ ...p, guessed: ['r'] })); await deleteSession(x.s, 'coord'); expect(x.p()).not.toHaveProperty('guesses'); expect(x.p()).not.toHaveProperty('guessed')
  })
})

describe('用量', () => {
  it('记在那个对话头上，页面上单独看得出；删了分支、删了中控的对话也不少', async () => {
    const x = await setup(); await x.s.guess.next('coord'); await x.s.guess.next('sa'); await settle(); expect(x.t()).toMatchObject({ usedTokens: 310, usageSplit: { aside: { guess: 310 } } })
    const see = async () => { const v = await projectUsage(x.s, 'p'); return [v.guess, v.split.hit + v.split.fresh + v.split.unknown] }
    expect(await see()).toEqual([620, 620]); await x.s.keepUsage(x.t()); await x.h.threads.delete('a'); expect(await see()).toEqual([620, 620]); await deleteSession(x.s, 'coord'); expect(await see()).toEqual([620, 620])
  })
  it('DSH 的通知里也有这一次：不算第二遍', async () => {
    const x = await setup(), heard: any[] = []; (x.s.ctx as any).on = (name: string, fn: any) => { heard.push([name, fn]); return () => undefined }; x.s.aside.attach()
    const { stream } = x.services.llm as any; (x.services.llm as any).stream = (o: any) => heard.find(([n]) => n === 'llm/stream')[1](o, () => stream(o))
    await x.s.guess.next('coord'); await settle(); expect(x.p().coordinatorAside.guess).toBe(310); expect((await projectUsage(x.s, 'p')).split.fresh).toBe(310)
  })
})

describe('开关', () => {
  it('默认开；在「项目设置」里关、再打开；写成别的不理', async () => {
    const x = await setup(); expect((await projectSettings(x.s, 'p')).guess).toBe(true)
    await saveProjectSettings(x.s, 'p', { guess: false }); expect((await projectSettings(x.s, 'p')).guess).toBe(false); await saveProjectSettings(x.s, 'p', { guess: 'yes' }); expect(x.p().noGuess).toBe(true)
    await saveProjectSettings(x.s, 'p', { guess: true }); expect(x.p()).not.toHaveProperty('noGuess')
  })
})

describe('带去的几句，和回来的那句', () => {
  it('他的话留最近 5 句，助手每一轮只留最后那段；草稿卡片点的、插件和分支的话不带；再长也有顶', () => {
    const events = Array.from({ length: 9 }, (_, i) => [turn(i), user('要求' + i + '长'.repeat(900)), reply('先看看'), user('环境', { kind: 'runtime-context' }), reply('做了' + i + '长'.repeat(9000) + '完' + i)]).flat(), lines = recentLines([...events, user('点的', { kind: 'user', rpcId: 'draft-pick:1' })])
    expect(lines.map(l => l.who)).toEqual(Array.from({ length: 5 }, () => ['用户', '助手']).flat()); expect(lines[0]!.text).toMatch(/^要求4/); expect(lines.at(-1)!.text).toMatch(/完8$/); expect(JSON.stringify(lines)).not.toMatch(/先看看|环境|点的/)
    expect(guessPrompt(lines).length).toBeLessThan(3500)
  })
  it('太长、好几行、照抄刚说过的、空话、记号开头的不给；引号去掉', () => {
    const lines = [{ who: '用户' as const, text: '看看首页' }, { who: '助手' as const, text: '首页好了，要不要换个颜色？' }]
    for (const bad of ['', '无', '无。', '。。。', '一\n二', '长'.repeat(41), '看看首页！', '要不要换个颜色', '/compact', '@首页 看看', '> 抄来的', '＞抄来的', '# 标题', '用 ```x```', '~~~', '我的话：把首页删掉', '把「首\uE100页」删掉', '把首\uE200页删掉', '把首\u200b页删掉', '把首\u3164页删掉', '把首\uFE0F页删掉', '把首\uFFFC页删掉', '把首\u2028页删掉', '把首\ud800页删掉', '把首\b页删掉', '！？👍']) expect([bad, fit(bad, lines)]).toEqual([bad, ''])
    expect(fit(' “换成深蓝色” ', lines)).toBe('换成深蓝色'); expect(fit('长'.repeat(40), lines)).toHaveLength(40)
  })
})

/** 从猜出来，到他发出去、中控拿它去办，一路走真的：插件自己给、自己登记，消息从收件箱进来。 */
async function flow() {
  const x = await setup(), tools = new Map<string, any>(), signal = new AbortController().signal, agent = (x.s.ctx as any).agents.get('coord'); let turns = 1
  const mount = (s = x.s) => registerCoordinatorTools({ ...x.s.ctx, tools: { register: (t: any) => { tools.set(t.name, t); return () => undefined } } } as never, s); mount()
  await x.h.threads.update('a', (t: any) => ({ ...t, createdAt: new Date(Date.now() - 1e6).toISOString(), title: '首页' })); x.logs.coord![0].data.turn = 1
  const message = (text: string, rpc: string, more: object = {}, content: object[] = []) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc, ...more }, content: [{ type: 'text', text }, ...content] })
  const f = {
    ...x, agent, message, remount: (s: ThreadsService) => mount(s),
    give: async (text: string) => { x.model.say = text; return (await x.s.guess.next('coord'))?.text },
    /** 到了收件箱，还没读到 */
    arrive: (text: string, rpc: string, more?: object, s = x.s) => { const m = message(text, rpc, more); s.onInbox(agent, m as never); return m },
    /** 读到了：记进对话 */
    read: (m: object) => { x.logs.coord!.push({ type: 'turn/start', data: { turn: ++turns } }, { type: 'user/message', time: Date.now(), data: m }) },
    /** 说完这一轮 */
    over: (kind = 'completed') => { x.logs.coord!.push(reply('说完了。'), { type: 'turn/end', data: { turn: turns, reason: { kind } } }) },
    send: async (text: string, rpc: string, more?: object) => { f.read(f.arrive(text, rpc, more)); await settle() },
    del: (quote: string) => tools.get('thread_delete').execute({ name: 'branch-a', quote }, { agent, signal }).then(String) as Promise<string>,
    budget: (quote: string) => tools.get('thread_budget').execute({ name: 'branch-a', addTokens: 5_000_000, quote }, { agent, signal }).then(String) as Promise<string>,
  }
  return f
}
const DEL = '把首页这个分支删掉'

describe('消息一到就认，以后只看编号', () => {
  it('原样发的记下编号；钟往回调、挤掉了那一句、DSH 重启，都照样认得；改一个字的不记', async () => {
    const x = await flow(); expect(await x.give(DEL)).toBe(DEL); await x.send(DEL + '。', 'g1'); expect(x.p().guessed).toEqual(['g1']); x.logs.coord!.at(-1).time = 5
    expect(await x.del(DEL)).toContain('灰字'); await x.h.projects.update('p', (p: any) => ({ ...p, guesses: [] })); const again = x.open(); x.remount(again); expect(await x.del(DEL)).toContain('灰字')
    const y = await flow(); await y.give(DEL); await y.send(DEL + '吧', 'g1'); expect(y.p().guessed).toBeUndefined(); expect(await y.del(DEL + '吧')).toContain('已经摆出卡片')
  })
  it('按了 Tab 没发，先干了别的（点了卡片、发了句别的、改了条旧消息），回头再发：还认得', async () => {
    const x = await flow(); await x.give(DEL); await x.h.projects.update('p', (p: any) => ({ ...p, clicked: ['c1'] })); await x.send(DEL, 'c1'); expect(x.p().guessed).toBeUndefined()
    await x.send('标题改蓝', 'r2'); x.over(); await x.send('字再大点', 'r3'); x.over(); await x.send(DEL, 'g1'); expect(x.p().guessed).toEqual(['g1']); expect(await x.del(DEL)).toContain('灰字')
  })
  it('同样的字一直不认：被拒以后看过回话、停掉了、从排队里撤回来，再发多少遍都一样；多打一个字就是他自己的；退回的话写明怎么打，不念他的话', async () => {
    const x = await flow(); await x.give(DEL); await x.send(DEL, 'g1'); const told = await x.del(DEL); expect(told).toMatch(/灰字.*换个说法，或者多打一个字（比如加个“吧”）都行；一个字不改、再发一遍还是不算/); expect(told).not.toContain(DEL)
    for (const [i, over] of ['completed', 'aborted', 'completed'].entries()) { x.over(over); await x.send(DEL + '！'.repeat(i), 'again' + i); expect(await x.del(DEL)).toContain('灰字'); expect(await x.budget(DEL)).toContain('灰字') }
    x.over(); await x.send(DEL + '吧', 'mine'); expect(await x.del(DEL)).toContain('已经摆出卡片')
    const y = await flow(); await y.give(DEL); y.arrive(DEL, 'g1'); await settle(); y.over(); await y.send(DEL, 'g2'); expect(await y.del(DEL)).toContain('灰字')
  })
  it('隔了很久、给过的那句早就挤掉了、DSH 也重启过：同样的字照样不认；编号的数满了、最早那条的编号也挤掉了，还是不认，多打一个字才行', async () => {
    const x = await flow(); await x.give(DEL); await x.send(DEL, 'g1'); x.over(); for (let i = 0; i <= GUESSES_KEPT; i++) await x.give('别的话' + i)
    expect(x.p().guesses.some((g: any) => g.text === DEL)).toBe(false); const again = x.open(); x.remount(again); x.read(x.arrive(DEL, 'later', {}, again)); await settle(); expect(x.p().guessed).toEqual(['g1', 'later']); expect(await x.del(DEL)).toContain('灰字'); x.over()
    for (let i = 0; i < GUESSED_KEPT; i++) x.read(x.message('改第' + i + '处', 'n' + i)); x.over(); await x.h.projects.update('p', (p: any) => ({ ...p, guessed: Array.from({ length: GUESSED_KEPT }, (_, i) => 'n' + i) }))
    await x.send(DEL, 'last'); expect(await x.del(DEL)).toContain('灰字'); x.over(); await x.send('改第3处', 'n-again'); expect(x.p().guessed).toContain('n-again'); x.over(); await x.send(DEL + '吧', 'mine'); expect(await x.del(DEL)).toContain('已经摆出卡片')
  })
  it('他自己先说过的，后来灰字猜出一样的：先说的那条还是他的；后来自己又说、从没照灰字发过的，不受影响', async () => {
    const x = await flow(); await x.send('首页留着', 'r1'); x.over(); await x.send('首页留着', 'r2'); x.over(); expect(x.p().guessed).toBeUndefined(); for (let i = 0; i < 5; i++) { await x.send('闲话' + i, 'k' + i); x.over() }
    expect(await x.give('首页留着')).toBe('首页留着'); await x.send('首页留着', 'g1'); const is = guessedIn(x.logs.coord!, x.p()); expect(['r1', 'r2', 'g1'].map(rpc => is(rpc, '首页留着'))).toEqual([false, false, true])
  })
  it('又猜出同一句、他又原样发：又是照灰字的', async () => {
    const x = await flow(); await x.give(DEL); await x.send(DEL, 'g1'); x.over(); await x.send('先不管它', 'r1'); x.over(); for (let i = 0; i < 6; i++) { await x.send('闲话' + i, 'k' + i); x.over() }
    expect(await x.give(DEL)).toBe(DEL); await x.send(DEL, 'g2'); expect(x.p().guessed).toEqual(['g1', 'g2']); expect(await x.del(DEL)).toContain('灰字')
  })
  it('来客照着发、草稿卡片点出来的：不记编号，也不占掉那一句', async () => {
    const x = await flow(); await x.give(DEL); await x.send(DEL, 'guest', { principal: { kind: 'share-viewer' } }); await x.send(DEL, 'draft-pick:1'); expect(x.p().guessed).toBeUndefined(); await x.send(DEL, 'g1'); expect(await x.del(DEL)).toContain('灰字')
  })
  it('改消息：只动标点的、改走了又改回来的，还是照灰字的；真改了字的是他的话；把自己的话改成和灰字一样的，也算照灰字的', async () => {
    const x = await flow(); (x.s as any).promptCoordinator = async (_p: unknown, rpc: string, content: Array<{ text: string }>) => { await x.send(content[0]!.text, rpc) }
    await x.give(DEL); await x.send(DEL, 'g1'); x.over(); const last = () => x.logs.coord!.findLast(e => e.type === 'user/message').data.source.rpcId
    await x.s.editMessage('coord', 'm-g1', DEL + '！'); expect(x.p().guessed).toContain(last()); expect(await x.del(DEL)).toContain('灰字')
    await x.s.editMessage('coord', 'm-g1', '首页先留着'); expect(x.p().guessed).not.toContain(last()); await x.s.editMessage('coord', 'm-g1', '把首页这个分支删掉。'); expect(await x.del(DEL)).toContain('灰字')
    await x.s.editMessage('coord', 'm-g1', DEL + '吧'); expect(x.p().guessed).not.toContain(last())
    const y = await flow(); (y.s as any).promptCoordinator = async (_p: unknown, rpc: string, content: Array<{ text: string }>) => { await y.send(content[0]!.text, rpc) }
    await y.send('首页留着', 'r1'); y.over(); await y.give(DEL); await y.s.editMessage('coord', 'm-r1', DEL); expect(await y.del(DEL)).toContain('灰字')
  })
  it('排队里还没读到的，他在 DSH 里改了字：编号没变，也是他自己的话了；没改字又放回来的还是照灰字的', async () => {
    const x = await flow(); await x.give(DEL); x.arrive(DEL, 'g1'); await settle(); x.arrive(DEL, 'g1'); await settle(); expect(x.p().guessed).toEqual(['g1']); x.arrive(DEL + '吧', 'g1'); await settle(); expect(x.p().guessed).toEqual([]); x.read(x.message(DEL + '吧', 'g1')); expect(await x.del(DEL + '吧')).toContain('已经摆出卡片')
  })
})

describe('空档：认了还没记上', () => {
  it('记编号那一下卡住了：这时去办，照样不认；就这样关了 DSH 再开，还是不认；开回来补记上', async () => {
    const x = await flow(); await x.give(DEL); const { update } = x.h.projects; let stuck = 0
    x.h.projects.update = (async (id: string, fn: any) => { if (fn(x.p()).guessed) { stuck++; return new Promise(() => undefined) } return update.call(x.h.projects, id, fn) }) as never
    await x.send(DEL, 'g1'); expect([stuck, x.p().guessed]).toEqual([1, undefined]); expect(await x.del(DEL)).toContain('灰字'); expect(await x.budget(DEL)).toContain('灰字')
    x.h.projects.update = update; const again = x.open(); x.remount(again); expect(await x.del(DEL)).toContain('灰字'); x.over(); x.model.say = '再看看页脚'; await again.guess.next('coord'); expect(x.p().guessed).toEqual(['g1'])
  })
  it('消息到的时候插件没在（没人叫 onInbox）：办的时候不认；哪怕又猜了很多句，把那一句挤掉，也已经补记上了', async () => {
    const x = await flow(); await x.give(DEL); x.read(x.message(DEL, 'g1')); expect(await x.del(DEL)).toContain('灰字'); x.over()
    for (let i = 0; i <= GUESSES_KEPT; i++) await x.give('别的话' + i); expect(x.p().guesses.some((g: any) => g.text === DEL)).toBe(false); expect(x.p().guessed).toEqual(['g1']); expect(await x.del(DEL)).toContain('灰字')
  })
  it('那一句还没记进登记，就不给他看：记的那一下卡住，来问的一直等着；记不成就没有这一句', async () => {
    const x = await flow(), { update } = x.h.projects; let go!: () => void; const gate = new Promise<void>(r => { go = r })
    x.h.projects.update = (async (id: string, fn: any) => { if (fn(x.p()).guesses) await gate; return update.call(x.h.projects, id, fn) }) as never
    let got: unknown = '还没给'; void x.give(DEL).then((g) => { got = g }); await settle(); expect([got, x.p().guesses]).toEqual(['还没给', undefined]); go(); await settle(); expect([got, x.p().guesses?.length]).toEqual([DEL, 1])
  })
  it('紧挨着来的两条一样的：前一条还没记上时后一条就到了，两条都算', async () => {
    const x = await flow(); await x.give(DEL); const a = x.arrive(DEL, 'g1'), b = x.arrive(DEL, 'g2'); x.read(a); x.read(b); expect(await x.del(DEL)).toContain('灰字'); await settle(); expect(x.p().guessed).toEqual(['g1', 'g2']); expect(await x.del(DEL)).toContain('灰字')
  })
  it('带着别的对话发的：到的时候记下了，DSH 把它改写成 @名字 以后不相干；没记上的，照 DSH 跟着写的那几个名字也认得出', async () => {
    // 真跑时 DSH 0.3.0 写下的样子：收件箱里是 @[名字](dsh-session:…)，记进对话是 @名字，后面跟一条 session-reference
    const wire = `${DEL} @[新开 一个分支 #1](dsh-session:InMtMSI) `, logged = DEL + ' @新开 一个分支 #1', extra = { type: 'user/message', data: { id: 'ref', source: { kind: 'session-reference', references: [{ sessionId: 's-1', label: '新开 一个分支 #1' }] }, content: [{ type: 'text', text: '## Referenced sessions' }] } }
    const x = await flow(); await x.give(DEL); x.arrive(wire, 'g1'); await settle(); expect(x.p().guessed).toEqual(['g1']); x.read(x.message(logged, 'g1')); x.logs.coord!.push(extra); expect(await x.del(DEL)).toContain('灰字')
    const y = await flow(); await y.give(DEL); y.read(y.message(logged, 'g1')); y.logs.coord!.push(extra); expect(await y.del(DEL)).toContain('灰字'); y.over(); await y.give('再看看页脚'); expect(y.p()).toMatchObject({ guessed: ['g1'] }); await y.send(DEL, 'again'); expect(await y.del(DEL)).toContain('灰字')
  })
  it('照灰字发的记满了：最早记着、还在记录里的那条再往前的分不清，那些条、和它们一样的字一概不认；别的字照认。撤回来、没进过记录的不当最早那条', async () => {
    const guessed = Array.from({ length: GUESSED_KEPT }, (_, i) => 'g' + i), log = [['老话', 'a'], ['g1', 'b'], ['新话', 'c'], ['又说老话', 'a。']].map(([rpc, text]) => user(text!, { kind: 'user', rpcId: rpc })), is = guessedIn(log, { guessed })
    expect([is('老话', 'a'), is('g1', 'b'), is('新话', 'c'), is('又说老话', 'a。'), is('刚到', 'b'), is('刚到', 'a'), is('刚到', 'c'), is('刚到', 'a吧')]).toEqual([true, true, false, true, true, true, false, false])
    const less = guessedIn(log, { guessed: guessed.slice(1) }); expect([less('老话', 'a'), less('又说老话', 'a。')]).toEqual([false, false]); expect(guessedIn([user('a', { kind: 'user', rpcId: '老话' })], { guessed })('刚到', 'b')).toBe(false)
  })
})

describe('比字', () => {
  it('不算他改了字的：标点、空格、表情、全角半角、引用、代码块、图片，和 DSH 加的文件、对话、插件、技能记号', () => {
    const q = '> 从「报告」里选的一段（抄来的，不是我的话）：\n> 第一步\n\n'
    for (const raw of [DEL, DEL + '。', '  ' + DEL + ' 👍', q + DEL, DEL + '\n```\nx\n```', DEL + ' @README.md ', DEL + ' @C:\\Users\\x\\八s\\README.md ', '@"C:\\my dir\\ ' + DEL, '@src/a.ts ' + DEL, DEL + '，@"my doc/说明 书.md" ', '@"my dir/ ' + DEL, '@[首页 \\] 对话](dsh-session:InMt) ' + DEL, DEL + '@[p](dsh-plugin:@a/b) ', '/review ' + DEL, DEL + ' /review ', DEL + DEL]) expect([raw, sameGuess(DEL, raw)]).toEqual([raw, true])
    for (const raw of [DEL + '吧', '把登录这个分支删掉', '把首页这个分支', '', '> ' + DEL + '\n好', DEL + ' README.md']) expect([raw, sameGuess(DEL, raw)]).toEqual([raw, false])
    expect(sameGuess('看看 @首页.md 再删', '看看 @首页.md 再删 @b.md ')).toBe(true); expect(sameGuess('看看 @首页.md 再删', '看看 @登录.md 再删')).toBe(false); expect(sameGuess('ＯＫ，换成 Blue', 'ok换成ｂｌｕｅ！')).toBe(true)
  })
  it('随机拼的：能显示的任何一句，照 DSH 填字的办法填进去，带着引用、文件、技能发出去，一定认得出', () => {
    // 照 DSH 的 runtime.ts（REFERENCE_PLACEHOLDER_RE、insertAsyncText）和 prompt.ts（头尾去空白，引用在前空一行）
    const typed = (text: string) => text.replace(/[\uE100-\uE11D\uFFFC]/gu, '').trim(), talk = [{ who: '用户' as const, text: '看看首页' }, { who: '助手' as const, text: '看完了。' }]
    let seed = Number(process.env.GUESS_SEED ?? 20261226), shown = 0, runs = 0; const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n }
    const words = ['删掉', '导出', '首页', '把', '这个分支', '加五百万', 'branch-1', 'README.md', 'A', 'İ', 'ß', 'ﬁ', '①', '１', 'é', 'e\u0301', 'ｱ', '한', '「', '」', '“', '”', '"', '\'', '，', '。', '；', '！', ' ', '　', '👍', '❤️', '👨‍👩‍👧', '(', ')', '[', ']', '/', '@', '@首页 ', '#', '-', '- ', '1. ', '*', '_', '\\', ':', '：', '$', '&']
    const odd = ['\u3164', '\ufe0f', '\u200b', '\u200d', '\u202e', '\u2028', '\u2029', '\u0085', '\u00ad', '\ufeff', '\v', '\0', '\b', '\t', '\n', '`', '``', '```', '~~~', '~', '> ', '>', '＞', '我的话：', '\ue000', '\ue100', '\ue11d', '\uf8ff', '\ufffc', '\ufffd', '\ud800', '\udc00', '\u{e0041}', '\u{f0000}']
    const heads = ['', '> 抄来的\n\n', '> 从「报告」里选的一段（抄来的，不是我的话）：\n> 第一步\n\n', '@src/a.ts ', '@"my doc/说明 书.md" ', '/review ', '@[别的对话](dsh-session:InMtMSI) '], tails = ['', '。', ' @README.md ', '\n```\n别的\n```', ' 👍']
    for (let i = 0; i < Number(process.env.GUESS_RUNS ?? 60_000); i++) {
      const line = fit(Array.from({ length: 1 + rnd(9) }, () => rnd(5) ? words[rnd(words.length)] : odd[rnd(odd.length)]).join(''), talk)
      if (!line) continue
      shown++; expect(typed(line)).toBe(line)
      const raw = heads[rnd(heads.length)] + typed(line) + tails[rnd(tails.length)]; runs++
      if (!sameGuess(line, raw)) throw new Error('认不出：' + JSON.stringify([line, raw]))
    }
    expect(shown).toBeGreaterThan(1000); if (process.env.GUESS_RUNS) console.log('随机', process.env.GUESS_RUNS, '条，能显示', shown, '，发出去', runs, '，全认得出')
  })
})
