/**
 * 分支等帮手的时候，对话最下面那几行进度：派了几个、做完几个、还在做的各自干到哪了。插件自己画、自己更新，不问模型、不进对话、不叫醒谁。
 * 没有这几行时，用户等很久也看不出它们在不在干活。
 *
 * 几个里几个做完了，记在分支的登记里（kidsNow：帮手的对话编号 → 做完没有），不从 kidsOut 数：
 * kidsOut 只有结果还没读到的，分支读到一个划掉一个，总数会越数越少；分支闲着时它的对话也读不到。编号不变，叫回来接着做的不会数两遍，DSH 重启以后也还在。
 * 一批从派出第一个算起，到分支闲下来、没有停着等用户的为止；这件活到此为止了（kidsOver）也清掉。
 * 登记只在帮手来、走、分支闲下来时改。界面每两秒来问一次（view），那里只读，什么都不写。
 */
import { WAIT_TOOL, waitingIn } from './kid-blocked.js'
import { actionOf, effortOf, lasted, signalOf } from './kid-status.js'
import type { KidNews } from './kids.js'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import type { HostAgent, ThreadRecord } from './types.js'

/** 还在做的最多列几个，别的只说还有几个。 */
export const PROGRESS_KIDS = 4

/** done 做完的；doing 还在做的；waiting 停着等用户的；cut 没做完就停了的（出错、被停下、DSH 退出）。四样加起来是 total。lines：还在做的，一个一行，最多 PROGRESS_KIDS 行；who 是派它时写的那几个字，没写就是它的短名字。 */
export interface KidProgressView { total: number; done: number; doing: number; waiting: number; cut: number; lines: Array<{ who: string; what: string }> }
type Logged = { type: string; time?: unknown; data?: any }

/**
 * 还在做的一个，名字后面的那一段：出了什么事、干了多久走了几步、最后做的那一样。
 * 右栏窄的时候只看得到最前面十来个字，所以“是不是卡了”要看的那一句（signalOf）排在最前面，让位的是做的那一样。
 * 不用 kidLine：它给模型看，最近三样都写；读不到记录时它每次都记日志，这里两秒就来一次。
 */
export function progressOf(kid: HostAgent, now = Date.now()): string {
  let events: readonly Logged[]
  try { events = (kid.session as unknown as { snapshotEvents(): readonly Logged[] }).snapshotEvents() } catch {
    const since = Number((kid.session?.header as { createdAt?: unknown } | undefined)?.createdAt)
    return `${since > 0 ? `派出去 ${lasted(now - since)}了，` : ''}别的这会儿读不到`
  }
  // 停下来等过用户的、断过又叫回来的，从叫回来以后看：那以前被挡在登录页、正跑着的命令，说的已经不是现在了
  const all = events.filter(e => e.type === 'tool/call'), again = events.findLastIndex(e => e.type === 'turn/start'), waited = Math.max(all.findLastIndex(e => e.data?.name === WAIT_TOOL), events.slice(0, Math.max(0, again)).filter(e => e.type === 'tool/call').length - 1), calls = all.slice(waited + 1), last = calls.at(-1), effort = effortOf(events, now)
  if (!last) return `${effort}；${waited < 0 ? '还没用过工具' : '刚接着做'}`
  const results = new Map(events.filter(e => e.type === 'tool/result').map(e => [e.data?.message?.toolCallId, e.data?.message])), signalAt = (i: number): string => signalOf(calls[i].data?.name, calls[i].data?.arguments, results.get(calls[i].data?.callId)), did = (i: number): string => actionOf(calls[i].data?.name, calls[i].data?.arguments)
  // 最后一样还没有结果，就看它前面做完的那一样
  const end = calls.findLastIndex(e => results.has(e.data?.callId)), signal = end < 0 ? '' : signalAt(end), over = end === calls.length - 1
  let run = 0, same = 1
  while (signal && run <= end && signalAt(end - run) === signal) run++
  while (same < calls.length && did(calls.length - 1 - same) === did(calls.length - 1)) same++
  const ago = typeof last.time === 'number' ? `${lasted(now - last.time)}前` : '', when = over ? ago : `${ago && `${ago}开始的，`}还没做完`
  return [
    signal && `${over ? '' : '上一步'}${signal}${run > 1 ? `，连着 ${run} 次` : ''}`,
    effort,
    `${did(calls.length - 1)}${same > 1 && run < 2 ? `（连着 ${same} 次）` : ''}${when && `（${when}）`}`,
  ].filter(Boolean).join('；')
}

export class KidProgress {
  /** 这一批是现在这个进程里派的（分支的登记编号）。登记里有、这里没有的，是上次没收场就退出了的 */
  private readonly ours = new Set<string>()
  private failed = false
  constructor(private readonly service: ThreadsService) {}

  /** 帮手来了、走了。 */
  async news({ kind, branchId, kidId, stopReason }: KidNews): Promise<void> {
    const { service } = this, t = service.threads.get(branchId)
    // 分支没在干活时来的，不是它派的（kid-results.ts 的 news 也这样认）
    if (!t || (kind === 'started' && service.liveAgent(t)?.status !== 'running')) return
    if (kind === 'settled') {
      const done = stopReason === 'completed'
      await service.threads.update(branchId, cur => cur.kidsNow?.[kidId] === undefined ? cur : { ...cur, kidsNow: { ...cur.kidsNow, [kidId]: done } })
      return
    }
    const mine = this.ours.has(branchId), out = new Set(service.kids.out(t).map(kid => kid.id))
    this.ours.add(branchId)
    await service.threads.update(branchId, (cur) => {
      const was = cur.kidsNow ?? {}, goesOn = mine || was[kidId] !== undefined || waitingIn(cur).length > 0 || Object.keys(was).some(id => out.has(id))
      return { ...cur, kidsNow: { ...goesOn ? was : {}, [kidId]: false } }
    })
  }

  /** 分支闲下来了：它的帮手都跟着停。没有停着等用户的，这一批就完了；临时断的先不清，叫回来的接着数（news），没叫、另派了新的就从头数。 */
  async settle(agent: HostAgent): Promise<void> {
    const { service } = this, t = service.threadOfSession(agent.id)
    if (!t || waitingIn(t).length) return
    this.ours.delete(t.id)
    if (this.service.kidBack.broke(agent)) return
    if (t.kidsNow) await service.threads.update(t.id, (cur) => { if (waitingIn(cur).length) return cur; const { kidsNow: _, ...rest } = cur; return rest })
  }

  /** 界面要画的；没有还在做、也没有停着等用户的，就没有。只读，从不抛错：界面靠这个接口活着。 */
  view(t: ThreadRecord | undefined): KidProgressView | undefined {
    try {
      if (!t) return undefined
      const { kids } = this.service, stopped = new Set(waitingIn(t).map(kid => kid.id)), was = t.kidsNow ?? {}, order = Object.keys(was), at = (id: string): number => (i => i < 0 ? order.length : i)(order.indexOf(id))
      // 叫停了、还没走干净的不算还在做
      const doing = kids.out(t).filter(kid => !stopped.has(kid.id) && !kids.told(kid.id)).sort((a, b) => at(a.id) - at(b.id))
      if (!doing.length && !stopped.size) return undefined
      const branch = this.service.liveAgent(t), whoOf = (kid: HostAgent): string => (branch && this.service.kidBlocked.about(branch, kid.id)) || kids.nameOf(kid).replace(/^.*\//, '')
      const busy = new Set(doing.map(kid => kid.id)), total = new Set([...order, ...busy, ...stopped]).size, done = order.filter(id => was[id] && !busy.has(id) && !stopped.has(id)).length
      return { total, done, doing: busy.size, waiting: stopped.size, cut: total - done - busy.size - stopped.size, lines: doing.slice(0, PROGRESS_KIDS).map(kid => ({ who: whoOf(kid), what: progressOf(kid) })) }
    } catch (error) {
      if (!this.failed) { this.failed = true; log.warn('帮手', '没能算出分支的帮手干到哪了，对话下面那几行进度这次不显示', error) }
      return undefined
    }
  }
}
