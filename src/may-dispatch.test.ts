/** 分支能不能派帮手：只听用户亲手打的话，说几个就几个，那件活做完就到此为止，他一叫停当场没有（kid-permit.ts 的 mayDispatch）。怎么说才算在 consent.test.ts，弹卡片在 kid-cards.test.ts。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changeNotesText } from './orchestrate.js'
import { pluginNote } from './quick.js'
import { KID_TOOL, RELAY_PREFIX, TASK_PREFIX, ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-dispatch-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

type Event = { type: string; time: number; data: any }
/** 时间一条比一条晚；都比现在早，这样“刚才交付了”一定排在它们后面。 */
let clock = 0
beforeEach(() => { clock = Date.now() - 100_000 })
const event = (type: string, data: unknown): Event => ({ type, time: clock += 10, data })
const message = (text: string, rpc: string) => ({ id: 'm-' + rpc, source: { kind: 'user', rpcId: rpc }, content: [{ type: 'text', text }] })
/** 用户亲手打的一句，已经读到了。 */
const said = (text: string, rpc = 'r' + clock) => event('user/message', message(text, rpc))
const from = (source: object, text: string) => event('user/message', { id: 'x' + clock, source, content: [{ type: 'text', text: 'Agent coord sent a message:' }, { type: 'text', text }] })
const relay = (text: string) => from({ kind: 'agent-message', senderSessionId: 'coord' }, `${RELAY_PREFIX}用户原话（插件核对过，是他本人在中控说的）：“${text}”\n照做`)
/** DSH 记下的一次派帮手：调用，和它的结果。 */
const kid = (callId: string, isError = false) => [event('tool/call', { callId, name: KID_TOOL, arguments: '{}' }), event('tool/result', { message: { toolCallId: callId, isError, content: [{ type: 'text', text: isError ? 'Error' : 'started subagent' }] } })]

async function setup(...events: Event[]) {
  const h = fakeHost(root), own: Event[] = [...events], room: Event[] = []
  const inbox = { nextStep: [] as unknown[], nextTurn: [] as unknown[] }, roomInbox = { nextStep: [] as unknown[], nextTurn: [] as unknown[] }
  const agents: Record<string, any> = {
    coord: { id: 'coord', ctx: {}, status: 'idle', inbox: roomInbox, session: { id: 'coord', header: {}, snapshotEvents: () => room } },
    sb: { id: 'sb', ctx: {}, status: 'running', inbox, session: { id: 'sb', header: {}, snapshotEvents: () => own } },
  }
  const ctx = { ...h.ctx, agents: { get: (id: string) => agents[id] } }, start = () => new ThreadsService(ctx as never, config, h.projects, h.threads)
  const now = new Date(clock - 1000).toISOString(), base = { projectId: 'p', status: 'working', goal: 'g', writeScopes: [], updatedAt: now, createdAt: now, usedTokens: 0, provider: 'p', model: 'm', reasoningEffort: 'high' }
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root, workRepo: root, coordinatorSessionId: 'coord', maxRunning: 8 })
  await h.threads.put('t', { ...base, id: 't', name: 'branch-1', title: '导出', sessionId: 'sb' })
  await h.threads.put('o', { ...base, id: 'o', name: 'branch-2', title: '登录', sessionId: 'so' })
  let calls = 0
  const x = {
    h, own, room, inbox, roomInbox, agents, start, s: start(), t: () => h.threads.get('t'),
    /** 并排问 n 次，放行了几次。 */
    try: (n: number, s = x.s) => Array.from({ length: n }, () => s.mayDispatch(agents.sb, 'c' + calls++)).filter(r => r.ok).length,
    why: (s = x.s) => { const r = s.mayDispatch(agents.sb, 'c' + calls++); return r.ok ? '' : r.reason },
    /** 现在能派吗；问完就还回去。 */
    can: () => { const id = 'c' + calls++, { ok } = x.s.mayDispatch(agents.sb, id); x.s.dispatchFailed(agents.sb, id); return ok },
  }
  return x
}
const ASK = '这件事开 3 个子 Agent 并行做'

describe('他说几个就几个', () => {
  it('一条消息里并排派十个：只放行三个，前面的还没起来也算数；没派成的还回来，能再派', async () => {
    const x = await setup(said(ASK))
    expect(Array.from({ length: 10 }, (_, i) => x.s.mayDispatch(x.agents.sb, 'k' + i).ok)).toEqual([true, true, true, ...Array(7).fill(false)])
    x.s.dispatchFailed(x.agents.sb, 'k1')
    expect(x.try(2)).toBe(1)
  })
  it('派成了的照对话记录数：DSH 重启以后不从头数；记着出错的不算，占的数也自己松开', async () => {
    const x = await setup(said(ASK))
    expect([x.s.mayDispatch(x.agents.sb, 'k1').ok, x.s.mayDispatch(x.agents.sb, 'k2').ok]).toEqual([true, true])
    x.own.push(...kid('k1'), ...kid('k2', true))
    expect(x.try(3)).toBe(2)
    expect(x.try(3, x.start())).toBe(2)
    x.own.push(...kid('k3'), ...kid('k4'))
    expect(x.try(3, x.start())).toBe(0)
  })
  it('同一次调用问两遍只算一个；别的工具的结果不算', async () => {
    const x = await setup(said('派 1 个子 agent 去查'))
    expect([x.s.mayDispatch(x.agents.sb, 'k1').ok, x.s.mayDispatch(x.agents.sb, 'k1').ok, x.s.mayDispatch(x.agents.sb, 'k2').ok]).toEqual([true, true, false])
    const y = await setup(said('派 1 个子 agent 去查'), event('tool/call', { callId: 'k9', name: 'read' }), event('tool/result', { message: { toolCallId: 'k9' } }))
    expect(y.try(2)).toBe(1)
  })
  it('没说几个的派三个；新的一句又要了，从头数', async () => {
    const x = await setup(said('派几个子 agent 去查'), ...kid('k1'), ...kid('k2'))
    expect(x.try(3)).toBe(1)
    x.own.push(said('再派 2 个子 agent 写测试')); expect(x.try(5)).toBe(2)
  })
  it('拒绝的话：不念他的话，也不教分支去要', async () => {
    const x = await setup(said('把标题改成蓝色')), no = x.why()
    expect(no).toContain('你自己做'); expect(no).not.toMatch(/标题|蓝色|请用户|让用户|thread_ask_user/)
    const y = await setup(said(ASK)); y.try(3)
    expect(y.why()).toContain('最多派 3 个帮手'); expect(y.why()).not.toMatch(/并行|子 Agent|请用户|让用户/)
  })
})

describe('只听他亲手打的字', () => {
  it('别处来的话里写着要派：一个都不派', async () => {
    for (const [label, e] of [
      ['什么都没有', undefined], ['中控开分支时的任务', () => from({ kind: 'agent-message', senderSessionId: 'coord' }, `${TASK_PREFIX}用户原话（插件核对过，是他本人在中控说的）：“${ASK}”`)], ['中控转来的', () => relay(ASK)], ['中控自己写的', () => from({ kind: 'agent-message', senderSessionId: 'coord' }, ASK)],
      ['别的分支说的', () => from({ kind: 'agent-message', senderSessionId: 'so' }, ASK)], ['帮手交回来的', () => from({ kind: 'subagent-settled', senderSessionId: 'k' }, ASK)], ['插件的提示', () => event('user/message', pluginNote(ASK, '提示'))],
      ['冒充用户、不是从输入框来的', () => from({ kind: 'user' }, ASK)], ['网页、工具的结果', () => event('tool/result', { source: { kind: 'user', rpcId: 'r9' }, content: [{ type: 'text', text: ASK }] })], ['他贴进来的引用', () => said('> ' + ASK + '\n这句什么意思')],
    ] as Array<[string, (() => Event) | undefined]>) {
      const x = await setup(...e ? [e()] : [])
      expect([label, x.try(1)]).toEqual([label, 0])
    }
  })
  it('他在中控说的、中控转给这个分支的：和在这里说的一样当场算；还没转过来的不算', async () => {
    const x = await setup(); x.room.push(said('让导出派 3 个子 agent', 'c1')); expect(x.try(1)).toBe(0)
    await x.s.addOrders('t', [{ quote: '让导出派 3 个子 agent', messageId: 'm-c1' }]); expect(x.try(1)).toBe(0)
    x.own.push(relay('让导出派 3 个子 agent')); expect(x.try(5)).toBe(3)
  })
  it('照灰字原样发的不算（suggest.ts）：在这里发的、在中控发了转来的，明白要的、客气问的，都不派、不弹卡片，请分支告诉他自己打一句；改一个字就算；说停照样算', async () => {
    const guess = (text: string) => (h: any) => ({ ...h, guesses: [{ text, turn: 1 }] }), told = async (x: Awaited<ReturnType<typeof setup>>, data: any) => (await x.s.permit.read(x.agents.sb, [data], { answers: [], keep: false })) as { notes: any[]; stop: boolean }
    for (const text of [ASK, '能不能派 3 个子 agent 一起查']) for (const change of ['', '呀']) {
      const x = await setup(); await x.h.threads.update('t', guess(text)); const sent = said(text + change, 'r1')
      const { notes, stop } = await told(x, sent.data); expect([text, change, notes.some(n => n.content[0].text.includes('灰字')), stop]).toEqual([text, change, !change, Boolean(change) && text !== ASK]); expect(JSON.stringify(notes)).not.toContain(text)
      x.own.push(sent); expect([text, change, x.try(5)]).toEqual([text, change, change && text === ASK ? 3 : 0])
    }
    const y = await setup(), said1 = '让导出派 3 个子 agent'; await y.h.projects.update('p', guess(said1)); y.room.push(said(said1, 'c1')); await y.s.addOrders('t', [{ quote: said1, messageId: 'm-c1' }])
    const passed = relay(said1); expect((await told(y, passed.data)).notes[0].content[0].text).toContain('灰字'); y.own.push(passed); expect(y.try(3)).toBe(0)
    // 他自己要过的，后面照灰字发了“停下”：照停
    const z = await setup(said(ASK, 'r1')); await z.h.threads.update('t', guess('不用派了')); expect(z.can()).toBe(true); z.inbox.nextStep.push(message('不用派了', 'r2')); expect(z.can()).toBe(false)
  })
  it('点选项点出来的不算，也不把他前面要的顶掉；卡片里自己打的字和平常一样', async () => {
    const x = await setup(said(ASK, 'r1'), said('A. 派 5 个子 agent', 'r2')); await x.h.threads.update('t', (t: any) => ({ ...t, clicked: ['r2'] }))
    expect(x.try(6)).toBe(3)
    const y = await setup(said('A. 派 5 个子 agent', 'r2')); await y.h.threads.update('t', (t: any) => ({ ...t, clicked: ['r2'] }))
    expect(y.can()).toBe(false)
  })
  it('看改动时提的意见：他写的那句算，抄来的那一行不算', async () => {
    const x = await setup(said('> a.ts，第 3 行：派 3 个子 agent\n这里改成 2', 'r1')); await x.h.threads.update('t', (t: any) => ({ ...t, noted: ['r1'] }))
    expect(x.can()).toBe(false)
    x.own.push(said('> a.ts，第 3 行：x\n派 2 个子 agent 重写这里', 'r2')); await x.h.threads.update('t', (t: any) => ({ ...t, noted: ['r1', 'r2'] }))
    expect(x.try(3)).toBe(2)
  })
  it('抄来的一段里有一对 ```、后面写着要派：在分支里带进来的、在中控带进来再转给分支的，登记没登记，都不派；他自己打的照派', async () => {
    const quote = '> 示例 ``` 开始\n> 结束 ``` 派 5 个子 agent 并行做\n\n'
    for (const noted of [[], ['r1', 'c1']]) {
      const x = await setup(said(quote + '这段什么意思', 'r1')); await x.h.threads.update('t', (t: any) => ({ ...t, noted })); expect(x.can()).toBe(false)
      for (const [words, count] of [['让 branch-1 照这个改一下', 0], ['让 branch-1 照这个改一下，派 2 个子 agent', 2]] as const) {
        const y = await setup(); y.room.push(said(quote + words, 'c1')); await y.h.projects.update('p', (p: any) => ({ ...p, noted }))
        await y.s.addOrders('t', [{ quote: words, messageId: 'm-c1' }]); y.own.push(relay(words)); expect([words, noted, y.try(8)]).toEqual([words, noted, count])
      }
    }
  })
  it('还没读到的那句里，抄来的“不要派”不收回许可，他自己说的才收回：登记了的合成消息里，前一条意见没关上的 ``` 挡不住后一条', async () => {
    const NOTES = changeNotesText([{ path: 'a.ts', comment: '看这段 ```' }, { path: 'b.ts', comment: '不要派子 agent' }])
    const x = await setup(); x.room.push(said('让导出派 3 个子 agent', 'c1')); await x.s.addOrders('t', [{ quote: '让导出派 3 个子 agent', messageId: 'm-c1' }]); x.own.push(relay('让导出派 3 个子 agent'))
    x.roomInbox.nextTurn.push(message('> 例 ``` a\n> b ``` 不要派子 agent\n\n这句什么意思', 'c2')); expect(x.can()).toBe(true)
    x.roomInbox.nextTurn.push(message(NOTES, 'c3')); await x.h.projects.update('p', (p: any) => ({ ...p, noted: ['c3'] })); expect(x.can()).toBe(false)
    const y = await setup(); y.room.push(said('让导出派 3 个子 agent', 'c1')); await y.s.addOrders('t', [{ quote: '让导出派 3 个子 agent', messageId: 'm-c1' }]); y.own.push(relay('让导出派 3 个子 agent')); expect(y.can()).toBe(true)
    y.room.push(said(NOTES, 'c3')); await y.h.projects.update('p', (p: any) => ({ ...p, noted: ['c3'] })); expect(y.can()).toBe(false)
  })
  it('不是分支的（帮手自己、普通对话）一律不放', async () => {
    const x = await setup(said(ASK))
    expect(x.s.mayDispatch({ id: 'kid', session: { id: 'kid', header: {}, snapshotEvents: () => x.own } } as never, 'k1').ok).toBe(false)
  })
})

describe('一句话只管那一件活', () => {
  it('他又说了别的、中控又照他的话交代了别的，就到此为止；插件的提示、帮手交回来的不影响', async () => {
    const x = await setup(said(ASK), event('user/message', pluginNote('提醒', '提醒')), from({ kind: 'subagent-settled', senderSessionId: 'k' }, 'done'), from({ kind: 'agent-message', senderSessionId: 'coord' }, TASK_PREFIX + '接着做'))
    expect(x.can()).toBe(true)
    x.own.push(said('标题用蓝色')); expect(x.can()).toBe(false)
    const y = await setup(said(ASK), relay('导出的标题用蓝色')); expect(y.can()).toBe(false)
  })
  it('交付了、交了结论、标成已完成了：到此为止。撞车了接着弄不算；之后他再要，再派', async () => {
    const pkg = { name: 'x', zipPath: 'x', base: 'a', head: 'b', paths: ['f'] } as never
    for (const [label, steps] of [['出了包', [{ status: 'packaging' }, { status: 'packaged', package: pkg }]], ['交了结论', [{ status: 'reported', report: '查完了' }]], ['标成已完成', [{ status: 'resolved' }, { status: 'working' }]]] as const) {
      clock = Date.now() - 1000
      const x = await setup(said(ASK)); expect([label, x.can()]).toEqual([label, true])
      for (const step of steps) await x.s.updateThread('t', step as never)
      expect([label, x.can()]).toEqual([label, false])
      clock = Date.now() + 1000; x.own.push(said('派 2 个子 agent 复查一遍')); expect([label, x.try(5)]).toEqual([label, 2])
    }
    clock = Date.now() - 1000
    // 直接改项目的：写进去了才算交付
    const z = await setup(said(ASK)); await z.s.updateThread('t', { direct: true, status: 'packaged', package: pkg }); expect(z.can()).toBe(true)
    await z.s.updateThread('t', { status: 'written-back' }); expect(z.can()).toBe(false)
    const y = await setup(said(ASK)); await y.s.updateThread('t', { status: 'packaging' }); await y.s.updateThread('t', { status: 'conflict', package: pkg }); await y.s.updateThread('t', { status: 'waiting-user' }); await y.s.updateThread('t', { status: 'working' })
    expect(y.can()).toBe(true)
  })
  it('他按了停、中控照他的话让停的：到此为止，点“接着做”也不再派。DSH 退出打断的、出错的不算停', async () => {
    const ended = (reason: object) => event('turn/end', { turn: 1, reason })
    for (const [reason, can] of [[{ kind: 'aborted', reason: { kind: 'user' } }, false], [{ kind: 'aborted', reason: { kind: 'parent' } }, true], [{ kind: 'aborted', reason: { kind: 'disposed' } }, true], [{ kind: 'error' }, true], [{ kind: 'completed' }, true]] as const) {
      const x = await setup(said(ASK), ended(reason)); await x.s.turnOver(x.agents.sb)
      x.own.push(from({ kind: 'agent-message', senderSessionId: 'coord' }, TASK_PREFIX + '用户点了“接着做”。'))
      expect([reason, x.can()]).toEqual([reason, can])
    }
    const y = await setup(said(ASK)); (y.s as any).orderedStops.add('t'); y.own.push(ended({ kind: 'aborted', reason: { kind: 'parent' } })); await y.s.turnOver(y.agents.sb)
    expect(y.can()).toBe(false)
  })
  it('出错等着自己再试的，他让停：也到此为止', async () => {
    const x = await setup(said(ASK)); await x.h.threads.update('t', (t: any) => ({ ...t, pickUp: { cutOff: true } }))
    expect(await x.s.cancelPickUp('t')).toBe(true); expect(x.can()).toBe(false)
  })
})

describe('他一说不要，当场就没有', () => {
  it('还没读到的、点出来的都算；没读到的别的话不影响', async () => {
    for (const queue of ['nextStep', 'nextTurn'] as const) {
      const x = await setup(said(ASK)); x.inbox[queue].push(message('做完以后标题用蓝色', 'q1')); expect([queue, x.can()]).toEqual([queue, true])
      x.inbox[queue].push(message('不要再派了', 'q2')); expect([queue, x.can()]).toEqual([queue, false])
    }
    const y = await setup(said(ASK, 'r1'), said('先停一下', 'r2')); await y.h.threads.update('t', (t: any) => ({ ...t, clicked: ['r2'] }))
    expect(y.can()).toBe(false)
  })
  it('还没读到的话里要派，要等分支读到才算', async () => {
    const x = await setup(said('先看看')); x.inbox.nextTurn.push(message(ASK, 'q1')); expect(x.can()).toBe(false)
    x.inbox.nextTurn.length = 0; x.own.push(said(ASK, 'q1')); expect(x.can()).toBe(true)
  })
  it('在中控说的：点了这个分支的名、或没点名，当场算；说的是别的分支、是更早以前说的，不影响', async () => {
    for (const [text, can] of [['导出别再派子 agent 了', false], ['都先停一下', false], ['登录先停一下', true], ['登录别派子 agent', true], ['标题用蓝色', true]] as const) {
      const x = await setup(said(ASK)); x.room.push(said(text)); expect([text, x.can()]).toEqual([text, can])
      const y = await setup(said(ASK)); y.roomInbox.nextStep.push(message(text, 'q1')); expect(['没读到', text, y.can()]).toEqual(['没读到', text, can])
    }
    const z = await setup(); z.room.push(said('别派子 agent 了')); z.own.push(said(ASK)); expect(z.can()).toBe(true)
  })
})

describe('他改了发出去的话', () => {
  /** 把 rpc 那条改成 text：登记和 editMessage 记的一样，改后的那条是否已经读到由 read 定。 */
  const edit = async (x: Awaited<ReturnType<typeof setup>>, rpc: string, before: string, text: string, read = true) => {
    await x.h.threads.update('t', (t: any) => ({ ...t, edits: [...t.edits ?? [], { id: 'm-' + rpc, text, before: [before], sent: [{ rpc: rpc + 'e', id: `m-${rpc}e` }] }] }))
    if (read) x.own.push(said(text, rpc + 'e')); else x.inbox.nextStep.push(message(text, rpc + 'e'))
  }
  it('只改错字：还是那一句，派过的照样算；改成五个，再补两个', async () => {
    const x = await setup(said('派 3 个子 agent 去查登陆', 'r1'), ...kid('k1'), ...kid('k2'), ...kid('k3'))
    await edit(x, 'r1', '派 3 个子 agent 去查登陆', '派 3 个子 agent 去查登录'); expect(x.try(3)).toBe(0)
    const y = await setup(said('派 3 个子 agent 去查', 'r1'), ...kid('k1'), ...kid('k2'), ...kid('k3'))
    await edit(y, 'r1', '派 3 个子 agent 去查', '派 5 个子 agent 去查'); expect(y.try(5)).toBe(2)
  })
  it('改成不要的、改没了的：当场没有，更早的一句也不会活过来', async () => {
    for (const read of [true, false]) for (const text of ['先别派子 agent', '标题用蓝色']) {
      const x = await setup(said('派 2 个子 agent 去查', 'r0'), said(ASK, 'r1')); await edit(x, 'r1', ASK, text, read)
      expect([read, text, x.can()]).toEqual([read, text, false])
    }
  })
  it('本来没要、改成要的：读到以后算，从头数', async () => {
    const x = await setup(said('查一下登录', 'r1'), ...kid('k1')); await edit(x, 'r1', '查一下登录', '派 2 个子 agent 查一下登录', false); expect(x.can()).toBe(false)
    x.own.push(said('派 2 个子 agent 查一下登录', 'r1e')); expect(x.try(5)).toBe(2)
  })
  it('后来又说了别的、或者已经交付了，回头改错字不会让它又算数', async () => {
    const x = await setup(said('派 3 个子 agent 去查登陆', 'r1'), said('标题用蓝色', 'r2')); await edit(x, 'r1', '派 3 个子 agent 去查登陆', '派 3 个子 agent 去查登录'); expect(x.can()).toBe(false)
    const y = await setup(said('派 3 个子 agent 去查登陆', 'r1')); await y.s.updateThread('t', { status: 'reported', report: '查完了' })
    clock = Date.now() + 1000; await edit(y, 'r1', '派 3 个子 agent 去查登陆', '派 3 个子 agent 去查登录'); expect(y.can()).toBe(false)
  })
})
