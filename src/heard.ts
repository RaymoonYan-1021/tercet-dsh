/**
 * 新建的项目还没备好时，用户对中控说的话（登记里的 heard）。
 * 中控的第一步要等备好（ready.ts），小项目一两秒，大项目半分钟。这段时间他的话已经被 DSH 领走，还没记进对话：
 * DSH 一退出就把领走的、排着的一起清掉；强行结束的留在收件箱里，却没人再叫。所以等的时候每一句都另记一份在登记里，进了对话记录才划掉：
 *  - 平常：备好了，这一步照常走，话进了对话，划掉（settle）；
 *  - DSH 退出、被强行结束：登记里还在。对话一打开（index.ts）就把没进对话的照原来的先后重新送进去（resume），编号不变，还是他说的那一条；
 *  - 他按了停止：算他说过、自己叫停了，收件箱里的拿掉（stop），下次开口不会先做一遍旧的。话留在登记里（stopped），界面照样画着；
 *    等他下次开口、那一步真的走了，排在他新说的前面一起进对话，跟一句“不要办”（hand）。
 *    不能当场往对话里写：头一步还没走过的对话，DSH 要求第一条是它自己的系统提示，插件先写了别的，这个对话重开以后就再也打不开（真跑试出来的）。
 * 换中控时（service.handoffCoordinator）要转过去的话、分支的回报也先记在这里：转到一半断了，新中控一打开照样补送。
 * 分得清是谁停的：DSH 给的停止原因，他按的（归档也算）是 user，退出是 disposed。认不准的按退出办：宁可再送一次，不能丢他的话。
 */
import { log } from './log.js'
import { pluginNote } from './quick.js'
import type { ThreadsService } from './service.js'
import type { HostAgent, ThreadProject } from './types.js'

export interface Said { id?: string; content?: unknown[]; source?: { kind?: string }; /** 他自己叫停的 */ stopped?: true }
type Live = { status?: string; followup?(m: unknown): void; inbox?: { nextTurn?: readonly Said[]; nextStep?: readonly Said[]; remove?(id: string): boolean } }

const STOPPED = '（插件提示，不是用户说的）上面这些话说完，还没开始办，用户就自己按了停止：不要办，也不用回应。他后来又提起来，照他后来说的办。'
/** DSH 重启后自己发来的“接着做”。 */
const isResume = (m: Said): boolean => m.source?.kind === 'session-auto-resume'

/** 这一轮是用户自己按停的。 */
export const stoppedByOwner = (signal: AbortSignal | undefined): boolean => Boolean(signal?.aborted) && (signal!.reason as { kind?: unknown } | undefined)?.kind === 'user'

export class Heard {
  /** DSH 已经领走、正等着备好的，和他叫停的那几条（消息编号）：不在收件箱、也还没进对话，但没有丢 */
  private taken = new Set<string>()

  constructor(private readonly service: ThreadsService) {}

  private logged(agent: HostAgent): Set<string> {
    return new Set(this.service.agentEvents(agent).flatMap(e => e.type === 'user/message' && typeof e.data?.id === 'string' ? [e.data.id as string] : []))
  }

  private queued(agent: HostAgent): Said[] {
    const box = (agent as unknown as Live).inbox
    return [...box?.nextStep ?? [], ...box?.nextTurn ?? []]
  }

  private async forget(project: ThreadProject, gone: ReadonlySet<string>): Promise<void> {
    if (!project.heard?.some(m => gone.has(m.id!))) return
    for (const id of gone) this.taken.delete(id)
    await this.service.projects.update(project.id, ({ heard, ...p }) => { const left = (heard ?? []).filter(m => !gone.has(m.id!)); return left.length ? { ...p, heard: left } : p })
  }

  /** 他的话进了中控的收件箱，项目还没备好：记一份。同一条再来（重新送的、他在队列里改了字的）换成新的，先后不变。 */
  note(agent: HostAgent, message: Said): void {
    const project = this.service.projectOfCoordinator(agent.id)
    if (message.id) this.taken.delete(message.id)
    if (!project?.setup || message.source?.kind !== 'user' || !message.id) return
    void this.service.projects.update(project.id, (p) => {
      if (!p.setup) return p
      const heard = p.heard ?? []
      return { ...p, heard: heard.some(m => m.id === message.id) ? heard.map(m => m.id === message.id ? message : m) : [...heard, message] }
    }).catch(error => log.warn('建项目', '没备好时他说的话没能记进登记：这会儿退出 DSH 的话会丢', error))
  }

  /** DSH 从收件箱里领走了一条，要开一步。 */
  claimed(agent: HostAgent | undefined, message: Said | undefined): void {
    if (agent && message?.id && this.service.projectOfCoordinator(agent.id)?.heard?.some(m => m.id === message.id)) this.taken.add(message.id)
  }

  /** 收件箱里拿掉了一条。他自己从队列里删的，登记里也划掉；DSH 退出时也会清空收件箱，所以过一会儿再看：对话还开着、哪里都找不到它，才是他删的。 */
  dropped(agent: HostAgent | undefined, message: Said | undefined): void {
    if (!agent || !message?.id || !this.service.projectOfCoordinator(agent.id)?.heard?.some(m => m.id === message.id)) return
    setTimeout(() => {
      void log.run('建项目', '划掉他从队列里删掉的话', async () => {
        const project = this.service.projectOfCoordinator(agent.id), id = message.id!
        if (!project || this.service.ctx.agents.get(agent.id) !== agent || this.taken.has(id) || this.queued(agent).some(m => m.id === id)) return
        await this.forget(project, new Set([id]))
      })
    }, 500).unref?.()
  }

  /**
   * DSH 自己的“重启后接着做”（可选的功能）：打断的那一轮只是在等备好，什么都没做过，要接着的就是他那几句话，由 resume 送。
   * 这一步只领到它的，不开（true）；领到他的话的，把排在后面的它拿掉。
   */
  insteadOfResume(agent: HostAgent, claimed: readonly Said[]): boolean {
    const project = this.service.projectOfCoordinator(agent.id)
    if (!project?.heard?.length) return false
    if (claimed.length && claimed.every(isResume)) return true
    for (const m of this.queued(agent)) if (m.id && isResume(m)) (agent as unknown as Live).inbox?.remove?.(m.id)
    return false
  }

  /** 他按了停止，领到的话还没进对话：留在登记里，写明是他叫停的；等备好时后来排着的几句也一样。这一轮里什么都没有，“已停止”由插件画在他的话下面。 */
  async stop(agent: HostAgent, claimed: readonly Said[], turn: number | undefined): Promise<void> {
    const project = this.service.projectOfCoordinator(agent.id)
    if (!project) return
    const known = this.logged(agent), heard = project.heard ?? []
    // 登记可能还没来得及记上刚领到的这几条：排在早先叫停过的后面、还排着的前面
    const left = [...heard.filter(m => m.stopped), ...claimed.filter(m => m.source?.kind === 'user' && !heard.some(h => h.id === m.id)), ...heard.filter(m => !m.stopped)].filter(m => m.id && !known.has(m.id)), ids = new Set(left.map(m => m.id!))
    for (const id of ids) this.taken.add(id)
    // DSH 会把领到的放回收件箱：一放回来就拿掉（service.onInbox）
    this.service.dropStopped(claimed as never)
    for (const m of this.queued(agent)) if (m.id && ids.has(m.id)) (agent as unknown as Live).inbox?.remove?.(m.id)
    if (left.length) await this.service.projects.update(project.id, p => ({ ...this.quiet(p, agent, turn), halts: [...new Set([...p.halts ?? [], left.at(-1)!.id!])].slice(-20), heard: [...left.map(m => ({ ...m, stopped: true as const })), ...(p.heard ?? []).filter(m => !ids.has(m.id!))] }))
  }

  /** 中控的一轮真要走了：他叫停过、还没进对话的那几句，连同一句“不要办”，排在这一步领到的前面。 */
  hand(agent: HostAgent): unknown[] {
    try {
      // 读登记也在里面：每个对话的每一轮都会走到这里，登记读不出来时抛错，普通对话也走不成（哪块坏了只停哪块）
      const heard = this.service.projectOfCoordinator(agent.id)?.heard?.filter(m => m.stopped)
      if (!heard?.length) return []
      const known = this.logged(agent), left = heard.filter(m => !known.has(m.id!))
      return left.length ? [...left.map(({ stopped: _, ...m }) => m), pluginNote(STOPPED, '用户按了停止')] : []
    } catch (error) { log.warn('建项目', '没能把他叫停过的话放进对话，下次再放', error, { 会话: agent.id }); return [] }
  }

  /** 这一轮里什么都没有，不画。 */
  private quiet(p: ThreadProject, agent: HostAgent, turn: number | undefined): ThreadProject {
    if (turn === undefined) return p
    const notes = p.turnNotes?.session === agent.id ? p.turnNotes : { session: agent.id, silent: [], from: {} }
    return { ...p, turnNotes: { ...notes, silent: [...new Set([...notes.silent, turn])] } }
  }

  /** 上次只是在等备好、被退出打断的那一轮：“已停止”那一行不画。 */
  private async hideCut(project: ThreadProject, agent: HostAgent): Promise<void> {
    const events = this.service.agentEvents(agent), end = events.findLastIndex(e => e.type === 'turn/end'), start = events.findLastIndex((e, i) => i < end && e.type === 'turn/start'), turn = events[end]?.data?.turn
    if (start < 0 || typeof turn !== 'number' || events.slice(start, end).some(e => e.type === 'step/start' || e.type === 'user/message')) return
    await this.service.projects.update(project.id, p => this.quiet(p, agent, turn))
  }

  /** 中控的对话又打开了：上次没进对话的，照原来的先后重新送进去。没备好也送：那一步照样等，他也看得到自己的话还在。 */
  async resume(agent: HostAgent | undefined): Promise<void> {
    const project = agent && this.service.projectOfCoordinator(agent.id)
    if (!agent || !project?.heard?.length) return
    const known = this.logged(agent), live = agent as unknown as Live
    await this.forget(project, known)
    const left = project.heard.filter(m => !m.stopped && !known.has(m.id!))
    if (!left.length || typeof live.followup !== 'function') return
    const box = this.queued(agent), inBox = new Set(box.map(m => m.id)), idle = live.status !== 'running'
    // 闲着的：还在收件箱里的（强行结束留下的）先都拿出来，再一条条送，先后才不乱；备好以后他又说的、排在后面的，照样排在后面。正跑着的只补不见了的
    const ids = new Set(left.map(m => m.id)), later = (live.inbox?.nextTurn ?? []).filter(m => m.id && !ids.has(m.id) && m.source?.kind === 'user')
    const send = idle ? [...left, ...later] : left.filter(m => !inBox.has(m.id) && !this.taken.has(m.id!))
    if (idle) for (const m of send) if (inBox.has(m.id)) live.inbox?.remove?.(m.id!)
    if (send.length) await this.hideCut(project, agent)
    for (const m of send) live.followup(m)
    if (send.length) log.info('建项目', `「${project.name}」还没备好时他说的 ${send.length} 句话，重新送给中控`)
  }

  /** 给界面：他说了、DSH 已经领走或他自己叫停了、还没进对话的那几句（排着的 DSH 自己会显示）。刷新页面、重开 DSH 以后，DSH 那边在备好之前不画它们，由插件画。 */
  view(project: ThreadProject): Array<{ id: string; text: string; stopped?: true }> {
    const agent = project.heard?.length ? this.service.ctx.agents.get(project.coordinatorSessionId) : undefined
    if (!agent) return []
    const known = this.logged(agent), box = new Set(this.queued(agent).map(m => m.id))
    return project.heard!.filter(m => m.source?.kind === 'user' && !known.has(m.id!) && !box.has(m.id)).map(m => ({ id: m.id!, ...m.stopped ? { stopped: true as const } : {}, text: (m.content ?? []).map(c => String((c as { text?: unknown }).text ?? '')).join('\n').trim() })).filter(m => m.text)
  }

  /** 中控闲下来了：已经进了对话的划掉。 */
  async settle(agent: HostAgent): Promise<void> {
    const project = this.service.projectOfCoordinator(agent.id)
    if (project?.heard?.length) await this.forget(project, this.logged(agent))
  }
}
