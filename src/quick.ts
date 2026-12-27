/**
 * 干活时你发来消息，先马上回一句。
 *
 * DSH 只有一条线：正在干活时，新消息要等手上那一步做完才被看到（跑测试可能要几分钟）。
 * 这里单独调一次模型，沿用同一段对话（走缓存，快也便宜），不给它动手，只让它马上答一两句；
 * 干活那条线不停，等它看到你的消息时，把“已经替你答了什么”一起告诉它，免得重复或对不上。
 */
import { randomUUID } from 'node:crypto'
import { log } from './log.js'
import type { HostAgent, HostContext } from './types.js'
import { byOwner, whole } from './util.js'

/** idle：来的时候它闲着，还没开始干这一轮 */
export interface QuickReply { messageId: string; said: string; text: string; at: string; done: boolean; idle?: boolean }
interface Message { id?: string; role?: string; content?: Array<{ type?: string; text?: string; id?: string; toolCallId?: string; name?: string; arguments?: string }>; source?: { kind?: string; rpcId?: string } }
interface Live { reply: QuickReply; finished: Promise<void>; /** 干活那条线先看到了，这一句说了也不用 */ dropped?: true }
interface Selection { provider: string; model: string; reasoningEffort: string }

/** 回得慢就不等了：正文来了的给它收尾，一个字都没有的作罢，让干活那条线自己答。 */
const WAIT_FIRST = 1500, WAIT_REST = 2500, GIVE_UP = 20_000
/** 问题摆出来这么久以内到的话，算他还没看到问题。 */
const UNSEEN_MS = 5000

const textOf = (m: Message) => (m.content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join('').trim()

/**
 * 定一条刚到的消息怎么对待时要知道的事，由外面从登记里查好给进来。
 * clicked、asked 存在登记里，DSH 重启以后还在；carded、arrivedAt、resent 只在这次运行里记着，重启就没有了，所以不能只靠它们。
 */
export interface Arrival {
  /** 点选项回答的那几条（rpcId） */
  clicked?: readonly string[]
  /** 问过的每一次：在卡片上答的，记着回答是对话里的哪条消息 */
  asked?: ReadonlyArray<{ messageId?: string }>
  /** 这次运行里记着：这条是从提问卡片送出来的（点的选项、在卡片里自己打的字都算） */
  carded?: boolean
  /** 它正问着、还没人答的那个问题是什么时候问的；没在问就不给 */
  askedAt?: number
  /** 这条是什么时候到的；不知道就不给 */
  arrivedAt?: number
  /** 这条是用户改了之前发的一条、重新送进来的 */
  edited?: boolean
  /** 这条是插件替用户重新送的旧话（讨论串换到工作仓库时，把他更早说过的转过去） */
  resent?: boolean
  /** 这条会弹“派不派帮手”的卡片（kid-permit.ts）：卡片就是回话，不先答应下来 */
  willAsk?: boolean
  /** 项目关掉了“先回一句”，或者暂停了 */
  off?: boolean
  /** 这条是它正干着活时到的（不是开工那一下领到的）：它要过一会儿才读到 */
  working?: boolean
}

/**
 * 用户这条话是不是在回答它问的问题。只有这一份规矩：提醒它“他还没看到问题”、要不要先回一句，都看这里。
 *  card：在提问卡片上答的，不用看先后；
 *  answer：问题摆出来一会儿以后才发的，算回答（到的时间不知道的也这么算）；
 *  early：提问之前就发了、排着队的，问题刚出来几秒就到的，回头改前面消息的，都不是在回答；
 *  空的：没在问，或者这条不是用户发的（分享时来客发的也不是）。
 * 看的是它什么时候到的，不是什么时候被读到的：排着队的话可能是提问之前发的。
 */
export function answerKind(m: Message, a: Arrival): 'card' | 'answer' | 'early' | '' {
  const rpc = m.source?.rpcId
  if (!byOwner(m.source) || !m.id) return ''
  if (a.carded || (rpc !== undefined && a.clicked?.includes(rpc)) || a.asked?.some(x => x.messageId === m.id)) return 'card'
  if (a.askedAt === undefined) return ''
  return (a.arrivedAt ?? Infinity) < a.askedAt + UNSEEN_MS || a.edited ? 'early' : 'answer'
}
/** 这条是在回答它问的问题（在卡片上答的，或问题摆出来一会儿以后才发的）。 */
export function answersQuestion(m: Message, a: Arrival): boolean {
  const kind = answerKind(m, a)
  return kind === 'card' || kind === 'answer'
}

/**
 * 一条刚到的消息要不要先回一句。只有这一份规矩，两处（干活时到的、开工核对基线慢了的）都看这里。
 * 只回一种：用户刚在这个对话的输入框里亲手打的新要求（改了之前发的一条也算，那也是他刚打的）。其余都不回：
 *  - 在回答它问的问题的（卡片上点的、卡片里打的、问题摆出来一会儿以后在输入框里答的）：不是新要求，照着答的往下做就行。
 *    只有一种照回：它正干着别的活、问题还摆着，他在输入框里打了一句（working）。这句它要过一会儿才读到，不回他就不知道收没收到；卡片上答的仍然不回；
 *  - 不是用户在这里亲手打的：中控的安排和转来的话、分支回报、插件自己放的提示、DSH 自己的通知、定时的、插件替他重新送的旧话。
 *    认“亲手打的”和核对命令时是同一条：来源是 user，而且带着输入框那一次的编号（rpcId）；
 *  - 会弹“派不派帮手”的卡片的：卡片马上就到，先回一句多半会先答应下来；
 *  - 没有文字的（只有图片、文件）；项目关掉了这一项，或暂停了。
 * 说“回”的，一定有编号、有文字：QuickReplies.start 不再自己查一遍。
 */
export function wantsQuickReply<M extends Message>(m: M, a: Arrival): m is M & { id: string } {
  if (!byOwner(m.source) || typeof m.source!.rpcId !== 'string' || !m.id || !textOf(m) || a.off || a.resent || a.willAsk) return false
  const kind = answerKind(m, a)
  return kind !== 'card' && (kind !== 'answer' || Boolean(a.working))
}

/** 对话里最后那一步可能只叫了工具、还没有结果：模型不收这种半截的，截到上一个完整的地方，手上在做什么另外说。 */
export function wholeSteps(messages: readonly Message[]): { messages: Message[]; doing: string } {
  const answered = new Set(messages.flatMap(m => (m.content ?? []).filter(c => c.type === 'tool-result').map(c => c.toolCallId ?? c.id)))
  const cut = messages.findIndex(m => m.role === 'assistant' && (m.content ?? []).some(c => c.type === 'tool-call' && !answered.has(c.id)))
  if (cut < 0) return { messages: [...messages], doing: '' }
  const calls = (messages[cut].content ?? []).filter(c => c.type === 'tool-call' && !answered.has(c.id))
  return { messages: messages.slice(0, cut), doing: [textOf(messages[cut]), ...calls.map(c => `${c.name} ${String(c.arguments ?? '').slice(0, 300)}`)].filter(Boolean).join('\n') }
}

/** asked：刚问过用户、他可能还没看到的问题。 */
export function askText(said: string, doing: string, extra = 0, asked = '', idle = false, first: readonly string[] = [], before: readonly string[] = []): string {
  return [
    idle ? '（插件提示，不是用户说的）用户刚发来下面这条新消息。你现在闲着，还没开始办这一条。前面已经做完的事不要再提；他说“继续”、或是在答你问过的问题，就接着没做完的那件说。插件正在把你的副本换成项目最新的样子，还要几秒，换好你就开始办这一条。现在只做一件事：先回用户一两句话，让他马上知道你收到了、你是怎么理解的。'
      : '（插件提示，不是用户说的）用户在你干活时发来了下面这条消息。干活的那条线没有停，做完手上这一步就会看到它。现在只做一件事：替自己先回用户一两句话，让他马上知道你收到了、你是怎么理解的。',
    doing ? `手上正在做：\n${doing}` : '',
    first.length ? `你马上要办的是他前面几秒发的：\n${first.join('\n')}` : '',
    asked ? `你几秒前刚问了用户「${asked.slice(0, 200)}」。下面这条来得太快，他多半还没看到这个问题：除非明显是在回答，不要当成回答。` : '',
    before.length ? `他这是改了之前发的一条，不是新加的事。原来写的是「${before.at(-1)!.slice(0, 200)}」，以下面改后的为准：说清楚你会照改后的哪一点来，只是改了错字的说一句知道了就行。` : '',
    `用户的消息：\n${said}${extra ? `\n（还附了 ${extra} 个图片或文件，你现在看不到内容）` : ''}`,
    ['怎么回：',
      '- 只说这一条要你做的事。前面做过的、提过的不要带进来，不要说成接下来要做；他只让你看、让你汇报的，就只说去看，不说要建、要改、要写什么。',
      '- 先弄清他说的是哪件事：和他自己前面的话、你手上的事对照。只有几个字、像在纠正的（例如只给出一个字或一个词），多半是在改他前面那句话里写错的地方，不是在给新要求，也不是在回答你刚问的问题：说清楚你会把哪里的什么改成什么。',
      '- 拿不准他指什么，只说收到、会先对照前面的话弄清楚；不要猜一个意思当成事实说。',
      idle ? '- 上面对话里说到的文件情况可能已经变了：不要拿来当现状回答，只说现在去看。' : '- 从上面的内容就能答的，直接答。问进度，就说做完了什么、正在做什么、还剩什么。',
      '- 要你停下、改方向、加要求的，说清楚你理解成要做什么，会按新的来。',
      '- 要去查、去做才知道的，只说接下来先看什么；没什么要查的，直接说马上去做，不要编一个检查步骤。不承诺具体做法、结果和时间，没做的不要说成做了。',
      '- 用户指出你错了，直接承认错在哪，不辩解。',
      '- 不调用工具。不用标题和列表，不客套，不重复用户的原话。80 个字以内，用用户的语言。'].join('\n'),
  ].filter(Boolean).join('\n\n')
}

export const noteText = (reply: QuickReply) => `（插件提示，不是用户说的）用户上面那条「${reply.said.slice(0, 40)}」到的时候${reply.idle ? '还在核对最新基线' : '你正在干活'}，插件已经替你先回了一句，用户看到了：\n「${reply.text}」\n把它当成你说过的话，不要重复。现在照用户的消息往下做；这句话说错了，或者已经有了结果，再补一句。`

export class QuickReplies {
  private live = new Map<string, Map<string, Live>>()
  /** 正在核对基线的那一轮开头领到、对话里还看不到、又没先回一句的话。会话 → 那几句 */
  private unheard = new Map<string, string[]>()
  /** 这条消息是不是在问题刚出来、用户还没看到时发的；是就给出那个问题 */
  askedOf: (messageId: string) => string = () => ''
  /** 说一声“说完了”，由外面存进登记。 */
  constructor(private readonly ctx: HostContext, private readonly pick: (agent: HostAgent) => Promise<Selection | undefined>, private readonly save: (sessionId: string, reply: QuickReply) => Promise<void>,
    /** 单独问的这一次不在对话记录里，用了多少从这里报（aside.ts）：给一个报的办法，答完报一次 */
    private readonly meter: (sessionId: string) => ((usage: Record<string, unknown>) => void) | undefined = () => undefined) {}

  listFor(sessionId: string): QuickReply[] { return [...this.live.get(sessionId)?.values() ?? []].map(l => ({ ...l.reply })) }

  /** 这一轮开头领到、又不先回一句的话（答问题的）：只在核对基线的这几秒里记着，这时又来一句，要一起告诉它。 */
  hold(sessionId: string, message: Message): void {
    const said = textOf(message)
    if (said) this.unheard.set(sessionId, [...this.unheard.get(sessionId) ?? [], said.slice(0, 200)])
  }
  /** 基线核对完了（或被停下了）：这几句它马上就看到，不用再记。 */
  heard(sessionId: string): void { this.unheard.delete(sessionId) }

  /** 回这一条。该不该回由 wantsQuickReply 定，这里不再看。 */
  start(agent: HostAgent, message: Message & { id: string }, idle = false, before: readonly string[] = []): void {
    const said = textOf(message)
    const mine = this.live.get(agent.id) ?? new Map<string, Live>()
    this.live.set(agent.id, mine)
    if (mine.has(message.id)) return
    // 还在核对基线时又来一句：前面那几句对话里还看不到，要一起告诉它（没先回一句的也算）
    const first = [...this.unheard.get(agent.id) ?? [], ...[...mine.values()].filter(l => l.reply.idle).map(l => l.reply.said)]
    if (first.length) idle = true
    const stop = new AbortController(), reply: QuickReply = { messageId: message.id, said: said.slice(0, 200), text: '', at: new Date().toISOString(), done: false, ...idle ? { idle } : {} }
    const timer = setTimeout(() => stop.abort(new Error('太久没回')), GIVE_UP), began = Date.now()
    const finished = this.ask(agent, said, (message.content ?? []).filter(c => c.type !== 'text').length, reply, stop.signal, first, before)
      .then(async () => {
        reply.text = reply.text.trim()
        if (!reply.text || live.dropped) return
        reply.done = true
        log.info('先回一句', `${((Date.now() - began) / 1000).toFixed(1)} 秒`, { 会话: agent.id, 用户说: reply.said, 回的: reply.text })
        await this.save(agent.id, { ...reply })
      })
      .catch((error) => { if (!stop.signal.aborted) log.warn('先回一句', '这次没回成，干活那条线会照常答', error) })
      .finally(() => { clearTimeout(timer); if (!reply.done) mine.delete(reply.messageId) })
    const live: Live = { reply, finished }
    mine.set(message.id, live)
  }

  private async ask(agent: HostAgent, said: string, extra: number, reply: QuickReply, signal: AbortSignal, first: readonly string[] = [], before: readonly string[] = []): Promise<void> {
    const llm = this.ctx.get('llm') as { stream(options: Record<string, unknown>): AsyncIterable<{ type: string; text?: string; usage?: Record<string, unknown>; reason?: { kind?: string; failure?: { message?: string } } }> } | undefined
    const session = agent.session as unknown as { id?: string; deriveMessages?(): Message[]; requestHeader?(): { tools?: unknown[] } | undefined; toolHistory?(): unknown }
    if (!llm?.stream || !session.deriveMessages) throw new Error('这个版本的 DSH 没有单独调模型的接口')
    const selection = await this.pick(agent)
    if (!selection) throw new Error('不知道这个对话用的是哪个模型')
    const { messages, doing } = wholeSteps(session.deriveMessages()), tools = session.requestHeader?.()?.tools
    const spent = this.meter(agent.id)
    let usage: Record<string, unknown> | undefined
    const request = {
      provider: selection.provider, model: selection.model, ...selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {},
      // 前面和干活那条线一字不差，才能用上缓存；所以工具表也照带，只是说明不许用
      messages: [...messages, { role: 'user', content: [{ type: 'text', text: askText(said, doing, extra, this.askedOf(reply.messageId), reply.idle, first, before) }] }],
      ...session.toolHistory ? { toolHistory: session.toolHistory() } : {}, ...tools ? { tools: [...tools] } : {},
      maxTokens: 600, sessionId: session.id ?? agent.id, signal,
    }
    sideAsks.add(request)
    const stream = llm.stream(request)
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') reply.text += chunk.text ?? ''
        if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage
        if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') && !reply.text) throw new Error(chunk.reason.failure?.message ?? '模型没有答')
      }
    } finally { if (usage) spent?.(usage) } // 没回成、说到一半被停下的，报过用量的也算
  }

  /** 干活那条线要看到这几条消息了：等正在说的说完，给它一份“已经替你答了什么”。 */
  async settle(sessionId: string, claimed: ReadonlyArray<Message>): Promise<unknown[]> {
    const mine = this.live.get(sessionId)
    if (!mine?.size) return []
    const notes: unknown[] = []
    const within = (work: Promise<void>, ms: number) => new Promise<void>((done) => { const timer = setTimeout(done, ms); void work.finally(() => { clearTimeout(timer); done() }) })
    for (const m of claimed) {
      const live = m.id ? mine.get(m.id) : undefined
      if (!live) continue
      if (!live.reply.done) {
        await within(live.finished, WAIT_FIRST)
        if (!live.reply.done && live.reply.text) await within(live.finished, WAIT_REST)
      }
      if (live.reply.done) notes.push(this.note(live.reply))
      else live.dropped = true // 还没说完就不用它了，免得两边各答一遍。不去掐断：读进去的已经花掉了，掐断 DSH 就不报用了多少，这一次便算不进用量
      mine.delete(live.reply.messageId)
    }
    return notes
  }

  private note(reply: QuickReply): unknown { return pluginNote(noteText(reply), '已经先回了一句') }
}

/** “先马上回一句”单独问模型的那几次。它带着工具表，可说好了不许用：模型真写了工具调用，也不会执行（docs.ts 靠它认出来，不当成正在写文档）。 */
export const sideAsks = new WeakSet<object>()

/** 插件自己插进对话的一条说明（不显示成用户说的话）。 */
export function pluginNote(text: string, summary: string): unknown {
  // DSH 0.3 起插件的消息写成 plugin:名字，更早的写成 plugin + 名字
  const old = /^0\.[0-2]\./.test(log.versions.dsh)
  const source = old ? { kind: 'plugin', plugin: 'tercet-dsh', form: 'notice', summary } : { kind: 'plugin:tercet-dsh', form: 'notice', summary }
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: whole(text) }], source }
}

/** 这条消息是不是 pluginNote 做出来的（上面两种写法都认）。 */
export function isPluginNote(m: { source?: { kind?: string; plugin?: unknown } } | undefined): boolean {
  return m?.source?.kind === 'plugin:tercet-dsh' || (m?.source?.kind === 'plugin' && m.source.plugin === 'tercet-dsh')
}
