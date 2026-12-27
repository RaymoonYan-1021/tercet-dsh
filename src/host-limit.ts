/**
 * 让 DSH 自己的“子智能体并行数量上限”跟着「项目设置」走：用户在项目里选了几个，DSH 就让得下几个，不用他再去 DSH 里改一遍。
 * 改成几由 capacity.ts 定（needOf、hostPlan），这里只管读和写；整个插件只有这一个文件碰 DSH 的这一项。
 * 那是整台电脑一个数：调高以后，用户的普通对话能同时派的也跟着多。每个项目自己的上限由插件守着，不靠它。
 * 走的是 DSH 自己的设置接口（和用户在它「插件 → 子智能体」页上改是同一处）：当场生效，DSH 自己存盘，重开还在；正在干活的不受影响。
 */
import { capOf, hostPlan, needOf, type HostMemo, type HostNow, type Limits } from './capacity.js'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import type { ThreadProject } from './types.js'

/** DSH 设置里的哪一项 */
const NS = 'subagent', KEY = 'maxActiveSubagents'
type Values = Record<string, unknown> | undefined
interface Settings {
  /** value 现在的，base 没写过时的，user 写进设置里的。0.2 的 value 叫 values，没有后两样 */
  describe(): Array<{ ns: string; value?: Values; values?: Values; base?: Values; user?: Values }>
  update(ns: string, patch: Record<string, unknown>): Promise<void>
  mutate?(ns: string, ops: Array<{ op: 'unset'; path: string[] }>): Promise<void>
}
const count = (v: Values): number | undefined => typeof v?.[KEY] === 'number' && v[KEY] >= 1 ? v[KEY] : undefined

export class HostLimit {
  /** 上次改成了几、改之前是几；'off' 是用户点过“一键还原”，他没再在项目设置里选之前都不动。存在插件的元数据里（index.ts） */
  memo: HostMemo | 'off' | undefined
  save: (memo: HostMemo | 'off' | undefined) => Promise<void> = async () => undefined
  /** 一次一次地改：前一次还没写完，后一次不能照着旧的数算 */
  private last: Promise<unknown> = Promise.resolve()
  private told = false
  /** 这个项目现在有没有分支派出去的子 Agent（留着名额、还没起来的也算）。由管子 Agent 的那一块接上，没接就是没有 */
  kidsOut: (projectId: string) => boolean = () => false

  constructor(private readonly service: ThreadsService) {}

  /** DSH 现在最多让几个一起干活；读不到是 undefined。 */
  now(): number | undefined {
    try { return count(this.service.ctx.subagents as unknown as Values) ?? this.read()?.now } catch { return undefined }
  }

  /** 这个项目的上限：它自己选的，和 DSH 现在让的。 */
  limits(project: ThreadProject): Limits { return { cap: capOf(project), host: this.now() } }

  /**
   * 照现在的项目对一遍，要改就改；一样就什么都不写。用户改了某个项目的上限（asked）、项目建了、归档了、恢复了、移除了、插件刚启动、放行了一个子 Agent，都来叫它。
   * 子 Agent 走了不用叫：调高过的放在那里不碍事，下次有别的事来叫时顺便放回去，免得派一回就来回改两次。
   * 自己不抛错：改不了的记日志，页面那一行下面会照实说（capacity.ts 的 shortOf）。
   */
  follow(asked = false): Promise<void> {
    return this.one(async () => {
      if (this.memo === 'off' && !asked) return
      await this.settle(this.projects().map(p => needOf(p, this.kidsOut(p.id))))
      if (this.memo === 'off') await this.keep(undefined)
    }).then(() => undefined, error => log.error('同时干活的上限', '让 DSH 的上限跟着项目设置走', error))
  }

  /** “一键还原”：插件调高过的放回原来的样子。返回动没动。 */
  giveBack(): Promise<boolean> {
    return this.one(async () => {
      const changed = await this.settle([])
      if (changed || this.projects().some(p => p.maxAgents !== undefined)) await this.keep('off')
      return changed
    })
  }

  private one<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last.then(run, run)
    this.last = next.catch(() => undefined)
    return next
  }

  private projects(): ThreadProject[] { return [...this.service.projects.entries()].map(([, p]) => p) }
  private get settings(): Settings | undefined { return this.service.ctx.get('settings') as Settings | undefined }
  private read(): HostNow | undefined {
    const entry = this.settings?.describe().find(d => d.ns === NS), now = count(entry?.value ?? entry?.values), usual = count(entry?.base)
    if (now === undefined) return undefined
    // 没说默认是几的（老版本）：把现在这个数当成用户自己定的，以后照它放回去
    return usual === undefined ? { now, usual: now, own: now } : { now, usual, own: count(entry?.user) }
  }
  private async keep(memo: HostMemo | 'off' | undefined): Promise<void> {
    if (JSON.stringify(memo) === JSON.stringify(this.memo)) return
    this.memo = memo
    await this.save(memo)
  }

  /** 照各个项目要的，把 DSH 的上限改到该是的那个数。返回动没动。 */
  private async settle(needs: number[]): Promise<boolean> {
    const host = this.read(), memo = this.memo === 'off' ? undefined : this.memo
    if (!host) {
      if (!this.told) { this.told = true; log.warn('同时干活的上限', '这个版本的 DSH 没有给出这一项设置，它的上限没法跟着项目设置走') }
      return false
    }
    const plan = hostPlan(host, memo, needs), move = plan.want !== host.now
    if (move) {
      // 先记下再改：改到一半断了，下次还认得出那个数是插件改的
      await this.keep({ ...plan.memo ?? { ...memo, set: plan.want }, was: host.now })
      await this.write(plan.put, host.usual)
      const now = this.now()
      if (now !== plan.want) throw new Error(`DSH 说改好了，读回来还是 ${now}，要的是 ${plan.want}`)
      log.info('同时干活的上限', `DSH 的上限：${host.now} → ${plan.want}`)
    }
    if (memo || plan.memo) await this.keep(plan.memo)
    return move
  }

  /** 真去改 DSH 的就这一处。没有 put 就是把插件写的那一项清掉。 */
  private async write(put: number | undefined, usual: number): Promise<void> {
    const settings = this.settings!
    if (put === undefined && settings.mutate) await settings.mutate(NS, [{ op: 'unset', path: [KEY] }])
    else await settings.update(NS, { [KEY]: put ?? usual })
  }
}
