/**
 * 分支里退回上一版：把副本里的文件放回用户某条消息之前的样子。只退文件，对话退不了（DSH 的对话记录只能往后加）。
 *  1. 记点：用户的话（他在分支里说的，或中控转来的原话）开了新的一轮，就把副本这时的样子记成一个点。副本是干净的，点就是它所在的提交；
 *     有没提交的，整个存成一个提交，挂在 refs/tercet-dsh/points/<分支>/<格子> 上（Delivery.keepState，和换基线没做完时存样子是同一个办法，只是不动副本自己的索引）。
 *     不拦着这一轮开始：在后台存，这一轮第一次用工具之前会等它存完（index.ts 写入守门那里），最多等 20 秒；等不及就放行，那一次作废、命令停下，之后谁也不再等它。
 *     存不成只少这一个点，不影响干活。存下来的样子和交付时替它提交看到的一样（只改了大小写的名字照磁盘上的记）；副本里有嵌套的 git 仓库就不存（它里面的文件存不进来）。
 *  2. 上限：每个分支最多 20 个点，格子轮着用，新的顶掉最旧的，所以一个分支最多 20 个 ref，外加撤销用的一个。30 天以前的点、没人指着的 ref 由磁盘清理收（disk.ts）。
 *  3. 作废：副本要换基线了、换过了、写回过、撤销过写回，以前的点一律不算（pointsEnd，在 updateThread 里看）。
 *     不然退回去的文件是照旧基线存的，下一个包会把项目里后来的改动盖回去。已经写回的那一版要用“撤销写回”，不走这里。
 *  4. 退：先把现在的样子存下来（撤销用），在登记里记下“正在换、换之前是什么样”（rewinding），再换文件（Delivery.putTree：只动这两个样子里有的文件，被忽略的一个不碰），
 *     换完核对副本是不是正好成了那个样子，再一次改好登记。核对不上（多半是原来被忽略着的文件，忽略规则换回去以后不再被忽略了）就照原路放回去，不算退成；
 *     要写的位置上有被忽略的文件占着，一个文件都不动就拒绝。两种都说出是哪些文件。
 *     断在半路的，下次开工、交付、合并、再退之前先照登记放回去（Delivery.settleBack）：副本要么全是原样，要么全是那个点；放不回去的这段时间，它的工具一律不放行。
 *     副本所在的提交从头到尾不动。
 *  5. 只有用户能退（界面上点，routes.ts 的 rewind）；中控和分支都没有这个工具。退完以后，分支下一轮开始时由插件告诉它。
 *     退回收回了等着写回的那一版时，对那一版的审查跟着作废（rewindVoided，见 service.handFixes）。
 */
import { blockedBy, Delivery, parseNameStatusZ } from './delivery.js'
import { log } from './log.js'
import { isPluginNote } from './quick.js'
import { answerFirst, waitingIn } from './kid-blocked.js'
import { UserFacingError, type ThreadsService } from './service.js'
import type { HostAgent, SandboxExecutionPolicy, ThreadProject, ThreadRecord } from './types.js'

/** 能退回去的一个点：用户某条消息之前副本的样子。 */
export interface RewindPoint {
  /** 开这一轮的那几条消息在对话里的编号 */
  ids: string[]
  /** 副本当时的样子（一个提交） */
  commit: string
  /** 存在第几格；没有就是当时副本是干净的，commit 就在它自己的 git 分支上 */
  slot?: number
  /** 当时副本里合进来的主线：和现在的不一样，这个点就不能用了 */
  base: string
  /** 当时手上的写回包 */
  pkg?: string
  at: string
}

/** 最近一次退回。 */
export interface Rewound {
  /** 退到哪条消息之前 */
  id: string
  at: string
  /** 退到的那个样子 */
  to: string
  /** 退之前存下的样子：还在，就能撤销这一次 */
  from?: string
  /** 那条消息开头的几个字，告诉分支时用 */
  said?: string
  /** 等着写回的那一版因此收回了 */
  withdrew?: true
  /** 撤销了（只有收回过包的才留着这一条：包不会跟着回来，要告诉分支） */
  undone?: true
  /** 已经告诉过分支；它接着干了，这次退回也就撤销不了了 */
  told?: true
  /** 退回以后副本里的文件又被别人动过（核对时发现的）：撤销会被拒绝，界面上不再给；退之前的样子照样留着 */
  changed?: true
}

/** 界面要知道的：哪几条消息能退回去（退了会不会收回等着写回的那一版），最近一次退到了哪条、还能不能撤销。 */
export interface RewindView { points: Array<{ id: string; withdraws?: true }>; back?: { id: string; undo?: true } }

/** 一个分支最多留几个点。 */
export const POINTS_MAX = 20
/** 点留多久。 */
export const POINTS_KEEP_MS = 30 * 86_400_000
/** 点存在哪：<分支名>/<第几格>，撤销用的那一份在 <分支名>/undo。 */
export const POINTS = 'refs/tercet-dsh/points/'
export const pointRef = (name: string, slot: number | 'undo'): string => `${POINTS}${name}/${slot}`

const GONE = '这条消息之前的样子已经退不回去了：副本后来换过基线、写回过，或者存得太久清掉了。'
const HALFWAY = '副本里的文件现在停在半路：多半有文件正被别的程序开着。关掉它再点一次，会先放回原样再接着做。'
const NOT_NOW = '它的副本这会儿退不了（正在换基线、出包，或者上一步没做完）。对它说句话，让它开工核对一次，再退。'

/** 手上这一版是不是已经写回到项目里了。 */
export const wrote = (t: ThreadRecord): boolean => Boolean(t.package) && (Boolean(t.package!.landed && !t.package!.undone) || [t.status, t.resolvedFrom, t.askedFrom].includes('written-back'))

/**
 * 分支的登记从 before 变成 next，以前记的点还算不算数。返回 true：都不算了。
 * 副本开始合新基线（moving）、合好了（basedOn）、写回或撤销留下了要换的新基线（toMerge）、刚写回、刚撤销写回，都是。
 */
export function pointsEnd(before: ThreadRecord, next: ThreadRecord): boolean {
  const same = before.package?.name === next.package?.name
  return Boolean(next.moving && next.moving !== before.moving)
    || next.basedOn !== before.basedOn || next.worktreePath !== before.worktreePath
    || (next.toMerge ?? []).some(m => !(before.toMerge ?? []).some(b => b.commit === m.commit))
    || (wrote(next) && !(same && wrote(before)))
    || (same && wrote(before) && !wrote(next))
    || Boolean(next.package?.undone && !before.package?.undone)
}

/** 在 updateThread 里调：点不算数了就从登记里划掉，最近那次退回也不能再撤销（退之前的样子同样是照旧基线存的）。 */
export function keepRewind(before: ThreadRecord, next: ThreadRecord): void {
  if ((!next.rewindPoints?.length && !next.rewound?.from) || !pointsEnd(before, next)) return
  delete next.rewindPoints
  if (next.rewound?.from) next.rewound = { ...next.rewound, from: undefined }
}

/** 副本正在换基线、等着换基线，或者还没有副本：这时存的样子、退回去的样子都对不上。mergedAhead 是别的改动留下的同一类记号，有就认。 */
const midway = (t: ThreadRecord): boolean => !t.worktreePath || !t.branch || !t.basedOn || Boolean(t.moving) || Boolean(t.toMerge?.length) || Boolean(t.package?.undone)
  || Boolean((t as { mergedAhead?: unknown }).mergedAhead) || ['queued', 'starting', 'packaging'].includes(t.status)

/** 这一轮开工时要不要记一个点：只调查的分支不改文件，不记；副本正换着基线、上次退回没做完的，等它好了再说。 */
const recordable = (t: ThreadRecord): boolean => t.kind !== 'research' && !midway(t) && !t.rewinding

/**
 * 现在能不能退（撤销也一样）。能就是空的，不能给出原因。busy：它正在干活、马上要动，或者有话排着；syncing：上次同步主线没做完。
 * 上次退回没做完（rewinding）不算不能：再点一次会先放回去再退。
 */
export function refusal(t: ThreadRecord, project: ThreadProject | undefined, busy: boolean, syncing = false): string {
  if (!project) return '找不到这个分支的项目。'
  if (project.archived) return '项目归档着，恢复以后再退。'
  if (project.paused) return '项目已暂停，先点“继续”再退。'
  if (t.status === 'resolved') return '这个分支已经完成了，先点“重新启用”再退。'
  // 停着等用户的帮手记得自己写过哪些文件：这时候退，它回来接着做就对不上了
  if (waitingIn(t).length) return answerFirst(t, '再退')
  if (busy) return '它正在干活，或者有话排着还没办：等它停下再退。'
  return midway(t) || syncing ? NOT_NOW : ''
}

/** 这个点现在还能不能用：副本里的主线没换过，手上也没有在它之后写回的包。 */
const usable = (t: ThreadRecord, p: RewindPoint): boolean => p.base === t.basedOn && !(wrote(t) && p.pkg !== t.package!.name)

/** 现在能退回去的点；这会儿不能退就一个都不给。 */
function offered(t: ThreadRecord, project: ThreadProject | undefined, busy: boolean, syncing = false): RewindPoint[] {
  return refusal(t, project, busy, syncing) ? [] : (t.rewindPoints ?? []).filter(p => usable(t, p))
}

/** 退到这个点，手上等着写回的那一版要不要收回：它是在这个点之后才交的，退回去以后就和副本对不上了。 */
const withdraws = (t: ThreadRecord, p: RewindPoint): boolean => Boolean(t.package) && !wrote(t) && p.pkg !== t.package!.name

/**
 * 收回等着写回的那一版以后，登记是什么样：手上没有包了，闲着，等用户的下一句。正问着用户的问题留着。
 * 手上有一版时交的结论是在那一版之后交的，也跟着不算：留着的话，等着它的分支会当它做完了。
 * 对那一版的审查也跟着作废：和审查它的分支断开，记下收回的时间 at（在那之前开的审查交上来的，不交给它、也不去叫中控，见 service.handFixes）。
 */
function withdrawn(t: ThreadRecord, at: string): Partial<ThreadRecord> {
  const asking = t.status === 'waiting-user' && !t.directPaused
  return {
    package: undefined, redo: undefined, summary: undefined, checks: undefined, report: undefined, followUpDone: undefined, askedFrom: undefined, directPaused: undefined,
    reviewedBy: undefined, reviewFixRounds: undefined, reviewFixes: undefined, reviewAgain: undefined, rewindVoided: at,
    ...asking ? {} : { status: 'working' as const, stopped: 'user' as const, lastWords: undefined, failure: undefined },
  }
}

export function rewindView(t: ThreadRecord, project: ThreadProject | undefined, busy: boolean, syncing = false): RewindView | undefined {
  const no = refusal(t, project, busy, syncing), last = t.rewound && !t.rewound.undone ? t.rewound : undefined
  const points = offered(t, project, busy, syncing).flatMap(p => p.ids.map(id => ({ id, ...withdraws(t, p) ? { withdraws: true as const } : {} })))
  if (!points.length && !last) return undefined
  return { points, ...last ? { back: { id: last.id, ...last.from && !last.told && !last.changed && !no ? { undo: true as const } : {} } } : {} }
}

/** 磁盘清理用：太久以前的点从登记里划掉；还能撤销的那次退回，它退到的那个点先留着（撤销时要拿它核对）。没有要划的就原样返回。 */
export function expirePoints(t: ThreadRecord, now: number): ThreadRecord {
  // 退到一半还没放回去的：放回去要用的样子一个都不能少
  if (t.rewinding) return t
  const old = (at: string): boolean => now - Date.parse(at) > POINTS_KEEP_MS, last = t.rewound
  const stale = last?.from && old(last.at) ? { ...last, from: undefined } : last
  const points = (t.rewindPoints ?? []).filter(p => !old(p.at) || (Boolean(stale?.from) && p.commit === stale!.to))
  if (points.length === (t.rewindPoints ?? []).length && stale === last) return t
  return { ...t, rewindPoints: points.length ? points : undefined, ...stale ? { rewound: stale } : {} }
}

/** 磁盘清理用：这个分支还用得着的 ref。 */
export function pinnedRefs(t: ThreadRecord): string[] {
  return [...(t.rewindPoints ?? []).flatMap(p => p.slot === undefined ? [] : [pointRef(t.name, p.slot)]), ...t.rewound?.from || t.rewinding ? [pointRef(t.name, 'undo')] : []]
}

/** 退回以后告诉分支的话（插件提示，不是用户说的）。 */
export function backText(r: Rewound): string {
  const again = '之前交付、等他写回的那一版也已经收回：他要写回的时候，得重新调用 thread_done 交付。'
  if (r.undone) return `（插件提示，不是用户说的）用户把你副本里的文件退回过一次，又撤销了：文件还是你上次留下的样子。${r.withdrew ? '但' + again : ''}`
  return [
    `（插件提示，不是用户说的）用户把你副本里的文件退回到了${r.said ? `他那条消息「${r.said}」` : '他早先一条消息'}之前的样子：从那以后你对文件做的改动都不在了。`,
    '对话退不回去，所以你还看得到后来说过的话，但里面说“改好了”的那些已经不算数。接着做之前，先重新读要用到的文件，以文件现在的样子为准，不要照记忆以为它们还是你改过的样子。',
    '他没有让你重做，就不要自己把退掉的改动再做一遍。' + (r.withdrew ? again : ''),
  ].join('\n')
}

/** 换完以后副本和要放成的样子对不上：多出来了哪些（extra），哪些没放成（other），为什么不能就这样算成了。 */
function wrongText(extra: readonly string[], other: readonly string[]): string {
  const some = (paths: readonly string[]): string => {
    // 太多就按最上面那层文件夹说
    const shown = paths.length > 6 ? [...new Set(paths.map(p => p.includes('/') ? p.slice(0, p.indexOf('/') + 1) : p))] : paths
    return shown.slice(0, 6).join('、') + (shown.length > 6 ? ` 等 ${shown.length} 处` : '')
  }
  return [
    '副本还是原来的样子，没有动成。照要放成的样子放好以后核对不上：',
    extra.length ? `多出来 ${some(extra)}（多半是现在被忽略着的文件：换过去以后就不算被忽略了，会留在副本里、混进下一个包。先让它把这些删掉或挪走，再试）` : '',
    extra.length && other.length ? '；' : '', other.length ? `没能放成该有的样子的有 ${some(other)}` : '', '。',
  ].join('')
}

const excerpt = (text: string | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)

type Queued = { source?: { kind?: string; plugin?: unknown } }
type Inbox = { nextStep?: readonly Queued[]; nextTurn?: readonly Queued[] }

/**
 * 一次在后台存的点。late：等不及已经放行了，它的命令被停下（stop），存下来的不算数；这以后它只是在收尾，不再算“正在存”。
 * dropped：一变成 late 就兑现（release），正等着它的几处同时放行，不用各自再等满。
 */
interface Saving { done: Promise<void>; late: boolean; stop: AbortController; dropped: Promise<void>; release: () => void }

export class Rewind {
  /** 开工时多久还没存完就不等了。 */
  gateMs = 20_000
  /** 存得太慢、没等它的分支，歇多久再给它存：副本里没提交的东西太多时，不能每一轮都让它的工具白等。 */
  restMs = 10 * 60_000
  /** 在后台存着的点：分支 → 这一次。存完、出错、被停下，都在 save 的 finally 里拿掉 */
  private readonly saving = new Map<string, Saving>()
  /** 存得太慢的分支：什么时候慢的。到点由 resting 拿掉，分支删了由 forget 拿掉 */
  private readonly slow = new Map<string, number>()
  /** “消息没有编号”已经记过日志 */
  private noIds = false

  constructor(private readonly service: ThreadsService) {}

  // ---------- 记点 ----------

  /**
   * 分支新的一轮要开始了（hooks.ts，核对完基线以后）。opened 是开这一轮的用户的话（他自己说的，或中控转来的原话），没有就是空的。
   * 做两件事：上次退回过、还没告诉它的，给出要告诉它的话；这一轮是用户的话开的头，就在后台把副本现在的样子记成一个点。
   * 从不抛错：这里出了错不能拦着它干活。
   */
  async begin(t: ThreadRecord, opened: ReadonlyArray<{ id?: string }>): Promise<string> {
    try {
      const now = this.service.threads.get(t.id), last = now?.rewound
      const text = last && !last.told ? backText(last) : ''
      // 告诉它了，它就要接着干了：这次退回从此撤销不了
      if (text) await this.service.threads.update(t.id, cur => cur.rewound ? { ...cur, rewound: { ...cur.rewound, told: true, from: undefined } } : cur)
      const ids = opened.flatMap(m => typeof m.id === 'string' && m.id ? [m.id] : [])
      if (opened.length && !ids.length && !this.noIds) { this.noIds = true; log.warn('退回', 'DSH 传来的消息没有编号（接口变了）：记不了退回用的点，界面上不会出现“退回”，别的照常') }
      // 上一次还在收尾（被停下的命令还没退干净）的也不存：两次不能同时用那一份临时索引
      if (now && ids.length && recordable(now) && !this.saving.has(t.id) && !this.resting(t.id)) this.save(t.id, ids)
      return text
    } catch (error) {
      log.warn('退回', `${t.name}：开工时没能准备好退回用的东西，这一轮照常做`, error)
      return ''
    }
  }

  /** 刚因为存得太慢没等它：这一阵先不给它存。顺手把到点了的都拿掉（哪个分支的都拿）。 */
  private resting(id: string): boolean {
    const now = Date.now()
    for (const [who, at] of this.slow) if (now - at >= this.restMs) this.slow.delete(who)
    return this.slow.has(id)
  }

  private save(id: string, ids: string[]): void {
    let release = (): void => undefined
    const dropped = new Promise<void>((done) => { release = done })
    const entry: Saving = { late: false, done: Promise.resolve(), stop: new AbortController(), dropped, release: () => release() }
    this.saving.set(id, entry)
    entry.done = this.record(id, ids, entry)
      // 等不及让它停下的不算出错，那时已经记过一笔了
      .catch((error) => { if (!entry.late) log.warn('退回', '没能存下这一轮开工前的样子：这条消息之前退不回去，别的照常', error) })
      .finally(() => { if (this.saving.get(id) === entry) this.saving.delete(id) })
  }

  /** 把副本现在的样子记成一个点。不占项目的锁：只读副本里的文件，用自己的一份临时索引，写自己的 ref；要动这个副本的地方都先等它（settled）。每条命令都带着“停下”的信号。 */
  private async record(id: string, ids: string[], entry: Saving): Promise<void> {
    const service = this.service, t = service.threads.get(id), project = t && service.projects.get(t.projectId), signal = entry.stop.signal
    if (!t || !project) return
    const policy = service.policyFor(project), delivery = new Delivery(service)
    const [state, renamed] = await Promise.all([delivery.copyState(project, t, policy, signal), delivery.caseDrift(project, t, policy, signal)])
    // 合并到一半的不存：存的时候会把没解决的冲突当成解决了
    if (entry.late || state.left.length || state.merging) return
    let commit = state.head, slot: number | undefined
    if (state.dirty || renamed) {
      const taken = (service.threads.get(id)?.rewindSeq ?? 0) % POINTS_MAX
      // 这一格里原来的点要被顶掉了：先从登记里划掉，再动 git。反过来的话，断在中间就会留下一个指着别的样子的点
      await service.threads.update(id, cur => ({ ...cur, rewindSeq: (cur.rewindSeq ?? 0) + 1, rewindPoints: cur.rewindPoints?.filter(p => p.slot !== taken) }))
      commit = await delivery.keepState(project, t, policy, state.head, `${t.name} 开工前的样子`, pointRef(t.name, taken), { name: 'point', signal })
      slot = taken
    }
    if (entry.late) return
    const at = new Date().toISOString()
    // 存的这几秒里基线不会动（要动的都先等这里存完）；万一动了，这个点就不记
    await service.threads.update(id, cur => recordable(cur) && cur.basedOn === t.basedOn ? {
      ...cur, rewindPoints: [...(cur.rewindPoints ?? []).filter(p => !p.ids.some(x => ids.includes(x))), { ids, commit, ...slot === undefined ? {} : { slot }, base: cur.basedOn!, ...cur.package ? { pkg: cur.package.name } : {}, at }].slice(-POINTS_MAX),
    } : cur)
  }

  /**
   * 等这个分支正在存的点存完，最多等 gateMs。它这一轮第一次用工具之前、插件自己要动它的副本之前都先来这里。
   * 等不及就放行：那个点作废，它的命令停下，从这以后谁来都不再等（哪怕命令一时停不下来）。从不抛错。
   */
  async settled(id: string): Promise<void> {
    const entry = this.saving.get(id)
    if (!entry || entry.late) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((done) => { timer = setTimeout(() => done(true), this.gateMs); timer.unref?.() })
    const waited = await Promise.race([entry.done.then(() => false), entry.dropped.then(() => false), late])
    clearTimeout(timer)
    if (waited && !entry.late) this.drop(id, entry, `等了 ${this.gateMs} 毫秒`)
  }

  /** 不等这一次了：让它的命令停下，存下来的不算数，这个分支歇一阵再存。 */
  private drop(id: string, entry: Saving, why: string): void {
    entry.late = true
    entry.stop.abort()
    entry.release()
    this.slow.set(id, Date.now())
    log.warn('退回', `存开工前的样子太慢，不等了（${why}）：这条消息之前退不回去，别的照常；这个分支先歇一阵再存`, undefined, { 歇多久毫秒: this.restMs })
  }

  /** 这个分支是不是正在存点。等不及放掉的那一次不算：它不挡着谁。磁盘清理也用：正在存的，它刚写的 ref 可能还没记进登记，不能当成没人要的清掉。 */
  isSaving(id: string): boolean { return this.saving.get(id)?.late === false }

  /** 分支的登记删掉了：正在存的停下，记着它的都拿掉。 */
  forget(id: string): void {
    const entry = this.saving.get(id)
    if (entry) { entry.late = true; entry.stop.abort(); entry.release() }
    this.slow.delete(id)
  }

  /** 插件要卸下了（DSH 关掉、重新加载）：后台存着的都停下。 */
  close(): void {
    for (const id of [...this.saving.keys()]) this.forget(id)
    this.slow.clear()
  }

  // ---------- 给界面 ----------

  /** 它（或它的帮手）正在干活、马上要动，或者有话排着。插件自己放着、它还没读到的提示不算话：退的时候会拿掉。 */
  private busy(t: ThreadRecord): boolean {
    const agent = this.service.liveAgent(t) as (HostAgent & { inbox?: Inbox }) | undefined
    return this.service.inUse(t) || [...agent?.inbox?.nextStep ?? [], ...agent?.inbox?.nextTurn ?? []].some(m => !isPluginNote(m))
      || this.service.wokenLately(t.id) || (agent !== undefined && t.pickUp?.midTurn === true) || this.isSaving(t.id)
  }

  view(t: ThreadRecord): RewindView | undefined {
    const project = this.service.projects.get(t.projectId)
    return rewindView(t, project, this.busy(t), Boolean(project) && this.service.syncBroken(project!))
  }

  // ---------- 退、撤销 ----------

  /** 退和撤销共用的开头：占着项目的锁，核对现在能不能动；上次退到一半的先放回去。 */
  private async locked<T>(threadId: string, fn: (t: ThreadRecord, project: ThreadProject, policy: SandboxExecutionPolicy, delivery: Delivery) => Promise<T>): Promise<T> {
    const service = this.service, first = service.threads.get(threadId)
    if (!first) throw new UserFacingError('找不到这个分支')
    await this.settled(threadId)
    return service.withProjectLock(first.projectId, async () => {
      const t = service.threads.get(threadId), project = t && service.projects.get(t.projectId)
      if (!t) throw new UserFacingError('找不到这个分支')
      const no = refusal(t, project, this.busy(t), Boolean(project) && service.syncBroken(project!))
      if (no || !project) throw new UserFacingError(no)
      const policy = service.policyFor(project), delivery = new Delivery(service)
      await delivery.settleBack(project, t, policy)
      return fn(service.threads.get(threadId)!, project, policy, delivery)
    })
  }

  /** 动手之前，现在的样子就没存下来：什么都还没动，说清楚。 */
  private unsaved(error: unknown): never {
    throw new UserFacingError(`副本一点没动：${error instanceof UserFacingError ? error.message : '它现在的样子存不下来（多半有文件正被别的程序开着）。' + this.service.describeError(error).slice(0, 300)}`)
  }

  private async treeOf(project: ThreadProject, policy: SandboxExecutionPolicy, commit: string): Promise<string> {
    const r = await this.service.git(policy, project.workRepo, ['rev-parse', '-q', '--verify', `${commit}^{tree}`], { allowedExitCodes: [0, 1, 128] })
    return r.exitCode === 0 ? r.stdout.trim() : ''
  }

  /**
   * 把副本里的文件从 from 的样子换成 to 的样子。先在登记里记下“正在换，换之前是 from”；换完核对副本是不是正好成了 to（和交付时看到的一样）。
   * 没换成、核对不上，都照原路放回去，说清楚为什么。放也放不回去的，记号留着，下次动这个副本之前先放。
   */
  private async move(t: ThreadRecord, project: ThreadProject, policy: SandboxExecutionPolicy, delivery: Delivery, from: string, to: string): Promise<void> {
    const service = this.service, unmark = () => service.threads.update(t.id, cur => ({ ...cur, rewinding: undefined }))
    await service.threads.update(t.id, cur => ({ ...cur, rewinding: { from, to } }))
    let wrong = ''
    try {
      const left = await delivery.putTree(project, t, policy, from, to)
      // 多出来的先说（不用把它们读一遍）；没有，再整个核对一次：和交付时看到的样子要一模一样
      if (left.length) wrong = wrongText(left, [])
      else {
        const [now, want] = await Promise.all([delivery.treeNow(project, t, policy), this.treeOf(project, policy, to)])
        if (now !== want) {
          const diff = parseNameStatusZ((await service.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', want, now])).stdout)
          wrong = wrongText(diff.filter(c => c.type[0] === 'A').map(c => c.path), diff.filter(c => c.type[0] !== 'A').map(c => c.path))
        }
      }
    } catch (error) {
      // 有被忽略的文件挡着：一个文件都还没动
      if (blockedBy(error)) { await unmark(); throw new UserFacingError(`副本一点没动：${service.describeError(error)}，再试。`) }
      log.warn('退回', `${t.name}：文件换到一半没换成，放回原样`, error)
      await delivery.settleBack(project, service.threads.get(t.id)!, policy).catch(() => undefined)
      throw new UserFacingError(service.threads.get(t.id)?.rewinding
        ? HALFWAY
        : `副本还是原来的样子，没有动成：${error instanceof UserFacingError ? error.message : '多半有文件正被别的程序开着。' + service.describeError(error).slice(0, 300)}`)
    }
    if (!wrong) return
    // 是我们自己刚换完、这中间没有别人动过：照原路换回去就是原样，不用另存一份
    try { await delivery.putTree(project, t, policy, to, from); await unmark() } catch (error) {
      log.warn('退回', `${t.name}：换完核对不上，又没能放回原样`, error)
      throw new UserFacingError(HALFWAY)
    }
    throw new UserFacingError(wrong)
  }

  /** 把分支副本里的文件退回到用户这条消息之前的样子。只有用户能调（界面上点的）。 */
  async back(threadId: string, messageId: string): Promise<{ withdrew: boolean }> {
    const service = this.service, session = service.threads.get(threadId)?.sessionId
    // 那条消息的头几个字，告诉分支时用。读不到（不是他亲手打的）就不带
    const said = excerpt(session ? await service.messageText(session, messageId).catch(() => undefined) : undefined)
    return this.locked(threadId, async (t, project, policy, delivery) => {
      const point = offered(t, project, false).find(p => p.ids.includes(messageId))
      if (!point) throw new UserFacingError(GONE)
      const ask = (args: string[]) => service.git(policy, project.workRepo, args, { allowedExitCodes: [0, 1, 128] })
      const [state, kept, mine, its, tip] = await Promise.all([
        delivery.copyState(project, t, policy), ask(['cat-file', '-e', `${point.commit}^{commit}`]), ask(['merge-base', t.branch!, 'main']), ask(['merge-base', point.commit, 'main']), ask(['rev-parse', '-q', '--verify', `refs/heads/${t.branch}`]),
      ])
      if (state.left.length || state.merging) throw new UserFacingError('它的副本正合并到一半，还有冲突没处理完：等它合好再退。')
      // 副本不在它自己那个 git 分支的最新提交上：下面核对主线看的是那个分支，对不上就不能信
      if (tip.stdout.trim() !== state.head) throw new UserFacingError(NOT_NOW)
      // 那个样子不在了（工作仓库被清理过），或者它和现在的副本不是照同一条主线来的：这个点作废，界面上也不再给。照它退，下一个包会把项目里后来的改动盖回去
      if (kept.exitCode !== 0 || mine.exitCode !== 0 || !mine.stdout.trim() || mine.stdout.trim() !== its.stdout.trim()) {
        await service.threads.update(t.id, cur => ({ ...cur, rewindPoints: cur.rewindPoints?.filter(p => p.commit !== point.commit) }))
        log.warn('退回', `${t.name}：这个点用不了，已经划掉`, undefined, { 点: point, 副本的主线: mine.stdout.trim(), 点的主线: its.stdout.trim(), 样子还在: kept.exitCode === 0 })
        throw new UserFacingError(GONE)
      }
      const saved = await this.keepNow(t, project, policy, delivery, state.head)
      // 等着自己再试、等着重启后接上的：不让它照旧的想法自己动起来
      await service.cancelPickUp(t.id)
      await this.move(t, project, policy, delivery, saved.now, point.commit)
      const withdrew = withdraws(service.threads.get(t.id)!, point), at = new Date().toISOString()
      await service.updateThread(t.id, cur => ({
        ...cur, rewinding: undefined,
        rewound: { id: messageId, at, to: point.commit, from: saved.undo, ...said ? { said } : {}, ...withdrew || cur.rewound?.withdrew && !cur.rewound.told ? { withdrew: true as const } : {} },
        ...withdrew ? withdrawn(cur, at) : {},
      }))
      const agent = service.liveAgent(t)
      if (agent) service.dropParkedNotes(agent)
      log.info('退回', `${t.name}：副本里的文件退回到一条消息之前的样子${withdrew ? '，等着写回的那一版收回了' : ''}`, { 消息: messageId, 退到: point.commit, 退之前: saved.now, 撤销会回到: saved.undo })
      return { withdrew }
    })
  }

  /**
   * 退之前把现在的样子存下来。now 是现在的样子（断在半路时照它放回去），undo 是撤销时要回到的样子；和副本所在的提交一模一样的，就是那个提交，不另存。
   * 平常这两个是同一份。上一次退回还能撤销（它没接着干过活）：现在的样子就该是上一次退到的那个点，不用再存，撤销要回到的还是最早那一份；
   * 要是对不上（有人在这中间动过副本），就不退：不能拿一个说不清的样子把撤销用的那一份顶掉。
   */
  private async keepNow(t: ThreadRecord, project: ThreadProject, policy: SandboxExecutionPolicy, delivery: Delivery, head: string): Promise<{ now: string; undo: string }> {
    const tree = await delivery.treeNow(project, t, policy).catch(error => this.unsaved(error)), last = t.rewound
    if (last?.from && !last.told) {
      if (await this.treeOf(project, policy, last.to) !== tree) {
        await this.changed(t.id)
        throw new UserFacingError('上一次退回以后，副本里的文件又变过（不是这个分支干活改的），现在再退，分不清该留哪一份。先对它说句话让它接着干，之后再退。')
      }
      return { now: last.to, undo: last.from }
    }
    if (await this.treeOf(project, policy, head) === tree) return { now: head, undo: head }
    const now = await delivery.pin(project, policy, tree, head, `${t.name} 退回之前的样子`, pointRef(t.name, 'undo')).catch(error => this.unsaved(error))
    return { now, undo: now }
  }

  /** 核对时发现：退回以后副本里的文件又被别人动过。记下来，界面上不再给“撤销”（点了也只会被拒绝）。 */
  private changed(id: string): Promise<unknown> {
    return this.service.threads.update(id, cur => cur.rewound && !cur.rewound.changed ? { ...cur, rewound: { ...cur.rewound, changed: true } } : cur)
  }

  /** 撤销最近那一次退回：副本放回退之前存下的样子。只能在它接着干活之前撤销，只能撤销一次。 */
  async undo(threadId: string): Promise<{ undone: true }> {
    const service = this.service
    return this.locked(threadId, async (t, project, policy, delivery) => {
      const last = t.rewound
      if (!last?.from || last.told || last.undone) throw new UserFacingError('这次退回已经撤销不了了：它已经接着干活了，或者副本后来换过基线。')
      const [state, before, after] = await Promise.all([delivery.copyState(project, t, policy), this.treeOf(project, policy, last.from), this.treeOf(project, policy, last.to)])
      if (state.left.length || state.merging) throw new UserFacingError('它的副本正合并到一半，还有冲突没处理完：等它合好再撤销。')
      if (!before || !after) {
        await service.threads.update(t.id, cur => cur.rewound ? { ...cur, rewound: { ...cur.rewound, from: undefined } } : cur)
        throw new UserFacingError('退回之前存下的样子已经不在了，这次退回撤销不了。')
      }
      // 退回以后副本里又变过（不是插件动的）：不撤销，免得把后来的东西盖掉
      if (await delivery.treeNow(project, t, policy).catch(error => this.unsaved(error)) !== after) {
        await this.changed(t.id)
        throw new UserFacingError('退回以后，副本里的文件又变过，这次退回撤销不了。')
      }
      await this.move(t, project, policy, delivery, last.to, last.from)
      // 收回的那一版不会跟着回来：留一条，下一轮告诉分支要重新交付
      await service.updateThread(t.id, cur => ({ ...cur, rewinding: undefined, rewound: cur.rewound?.withdrew ? { ...cur.rewound, from: undefined, undone: true } : undefined }))
      log.info('退回', `${t.name}：撤销了刚才那次退回，副本放回退之前的样子`, { 放回: last.from })
      return { undone: true as const }
    })
  }
}
