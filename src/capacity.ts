/**
 * 一个项目同时最多几个 Agent 在干活（「项目设置 → 通用」里用户自己选的），只有这一份规矩：
 * 还能不能再开几个、开不了怎么说、DSH 自己的上限要跟着改成几。这里只算和记数，不碰 DSH；真去改 DSH 的只有 host-limit.ts。
 *
 * DSH 那边是整台电脑一个数（默认 8），一个中控底下的分支、分支再派出去的子 Agent 合起来数：正在起的、正在停的也占着名额，中控自己不算。
 */
import type { ThreadProject } from './types.js'

/** 没选过的项目，和 DSH 自己的默认一样。 */
export const CAP_DEFAULT = 8
/** 能选的几档。页面和核对都用这一份：加一档只改这里。 */
export const CAP_CHOICES: readonly number[] = [8, 12, 16, 24, 32]
/**
 * DSH 的上限要比项目的上限多出这么多。名额被派出去的子 Agent 占满时，用户给闲着的分支发消息，DSH 不问插件就去叫醒它，没有空名额就直接拒绝；
 * 多出来的就是留给这个的。8 是一个项目最多同时干活的分支数（maxRunning 的顶）：就算它们都闲着、一起被叫醒，也都放得下。
 */
export const HEADROOM = 8
/** 放行以后这么久还没真起来的，名额不再替它留着：平时一两秒就起来了，久了就是半路没了。 */
const HOLD_MS = 60_000

/** 这个项目选的是几个。 */
export const capOf = (project: Pick<ThreadProject, 'maxAgents'>): number => project.maxAgents ?? CAP_DEFAULT

/** 一个项目的上限：cap 是项目选的，host 是 DSH 现在最多让几个（读不到就是 undefined，当它不拦）。两个里小的那个算数。 */
export interface Limits { cap: number; host: number | undefined }
/** 现在占着名额的：分支几个，它们派出去的子 Agent 几个。 */
export interface Alive { branches: number; kids: number }

/** 这个项目实际最多几个。 */
export const reallyMost = (l: Limits): number => Math.min(l.cap, l.host ?? l.cap)
/** 还能再开几个。 */
export const roomFor = (l: Limits, alive: Alive): number => Math.max(0, reallyMost(l) - alive.branches - alive.kids)

/** 再开 want 个行不行：行就是空的，不行就是一句能直接说给模型和用户的话。 */
export function whyNotMore(l: Limits, alive: Alive, want = 1): string {
  const room = roomFor(l, alive), most = reallyMost(l)
  if (want <= room) return ''
  const now = `现在已经有 ${alive.branches + alive.kids} 个（分支 ${alive.branches} 个，它们派出去的 ${alive.kids} 个），${room ? `只能再开 ${room} 个，这次要开 ${want} 个` : '满了'}`
  return most < l.cap
    ? `DSH 现在最多只让 ${most} 个 Agent 一起干活，${now}。等有做完的再开。`
    : `这个项目同时最多 ${most} 个 Agent 在干活，${now}。等有做完的再开；要更多，只能由用户自己在「项目设置」的“通用”里调高。`
}

/** 项目选的，DSH 给不了那么多时，写在那一行下面的一句；给得了就是空的。 */
export function shortOf(l: Limits): string {
  if (l.host === undefined) return l.cap > CAP_DEFAULT ? '读不到 DSH 自己最多让几个 Agent 一起干活，这里选的不一定都用得上。' : ''
  return l.host < l.cap ? `DSH 现在最多只让 ${l.host} 个 Agent 一起干活，所以这个项目实际最多 ${l.host} 个。` : ''
}

/**
 * 放行了、还没真正起来的子 Agent 先占着的名额。模型一句话能连着派十个，第一个起来之前十个都已经问过了，只数活着的会放多。
 * 只记数，不管是谁：放行时 reserve，真起来了、没起成都 release 一个，分支一轮结束就 clear。漏了 release 的，过一分钟自己作废。
 */
export class Reservations {
  private readonly held = new Map<string, { projectId: string; at: number[] }>()
  constructor(private readonly clock: () => number = Date.now) {}

  /** 这个项目现在留着几个。 */
  count(projectId: string): number {
    let n = 0
    for (const [branch, h] of this.held) {
      h.at = h.at.filter(at => this.clock() - at < HOLD_MS)
      if (!h.at.length) this.held.delete(branch); else if (h.projectId === projectId) n += h.at.length
    }
    return n
  }
  /** 这个分支要再派一个：放得下就当场占上，返回空的；放不下返回那句话。alive 只数真活着的，留着的这里自己加。 */
  reserve(projectId: string, branchId: string, l: Limits, alive: Alive): string {
    const why = whyNotMore(l, { ...alive, kids: alive.kids + this.count(projectId) })
    if (!why) { const h = this.held.get(branchId) ?? { projectId, at: [] }; h.at.push(this.clock()); this.held.set(branchId, h) }
    return why
  }
  /** 有一个起来了（从此算在活着的里），或者没起成：还掉一个。 */
  release(branchId: string): void { this.held.get(branchId)?.at.shift() }
  /** 这个分支的一轮结束了、被停下了：都还掉。 */
  clear(branchId: string): void { this.held.delete(branchId) }
}

/**
 * 这个项目要 DSH 至少让几个。选得比默认多的、正有子 Agent 在外面的（kidsOut），要多出 HEADROOM；别的只要它选的那个数，没选过就不提要求：
 * 没人用这个功能时，DSH 一个字都不改，用户的普通对话也不跟着变。归档的不算。
 */
export const needOf = (p: Pick<ThreadProject, 'maxAgents' | 'archived'>, kidsOut = false): number => p.archived ? 0 : capOf(p) > CAP_DEFAULT || kidsOut ? capOf(p) + HEADROOM : p.maxAgents ?? 0

/** DSH 那边的上限：now 现在是几，usual 谁都没改过时是几，own 是写在 DSH 设置里的那个数（没写过就没有，用的就是 usual）。 */
export interface HostNow { now: number; usual: number; own?: number }
/**
 * 插件记着的：上一次把 DSH 改成了几（set），改之前 DSH 设置里写着几（before，没写过就没有）。
 * was：正要从几改过去，改成了就划掉；还在，说明改到一半断了，那时 DSH 可能还停在 was 上，那个数也是插件的，不是用户新定的。
 */
export interface HostMemo { set: number; was?: number; before?: number }

/**
 * DSH 的上限该是几：各个项目要的（needOf）里最大的那个。用户自己在 DSH 里定得更高的不往下压；插件调高过的，用不着了就放回原来的样子。
 * put 是要写进 DSH 设置的数，没有就是把那一项清掉、回到 DSH 的默认；want 和现在一样就不用写。memo 是改完要记着的，没有就是不用记了。
 */
export function hostPlan(host: HostNow, memo: HostMemo | undefined, needs: readonly number[]): { want: number; put?: number; memo?: HostMemo } {
  const ours = memo !== undefined && (host.now === memo.set || host.now === memo.was)
  const before = ours ? memo.before : host.own, rest = ours ? before ?? host.usual : host.now
  const want = Math.max(rest, ...needs)
  return want === rest ? { want, put: before } : { want, put: want, memo: { set: want, ...before === undefined ? {} : { before } } }
}
