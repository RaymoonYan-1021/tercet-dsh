/**
 * 「最近删掉的」：项目记忆、项目目标、项目指令里删掉的、改掉的旧内容各留一份，用户在「项目设置」的“记忆”页里能放回去。
 *  - 改这三样只有 change 一个入口：换下来的旧内容由它自己比出来，先存好，再改登记。从哪条路改的都一样，新加一种改法不用自己记得留底。
 *  - 上限：记忆和目标合计 100 条、留 30 天；项目指令单独留最近 3 版。过了期的由每天的磁盘清理从存储里去掉（disk.ts）。
 *  - 存在自己的一张表里（index.ts 的 tercet_dsh_bin），不进主登记：主登记动一处就整份重写一遍。
 *  - 只有用户在页面上能放回去、能彻底删掉（routes.ts 的 memory-bin）。没有给模型用的工具，内容也不进任何给模型看的东西：
 *    他取消了的要求，不能又被谁找回来照着做。
 * 「以前的」是另一层，和它存在同一行里（一起写，不会只写成一半）：项目记忆记满了，中控和分支记的里最旧的挪到这里，不算删掉。
 *  - 不进任何对话；模型用 project_recall 查得到，只当资料。用户定的和「项目概况」永远不挪，所以这里没有哪一条要照着做。
 *  - 上限 200 条，再多的从最旧的挤到「最近删掉的」；从这里删掉的也进「最近删掉的」。
 */
import { randomUUID } from 'node:crypto'
import { log } from './log.js'
import { byUser, dayOfNote, LOOKED_BY, MEMORY_LIMIT, type MemoryNote } from './orchestrate.js'
import { UserFacingError, type ThreadsService } from './service.js'
import type { KvTable, ThreadProject } from './types.js'

/** 记忆和目标合计最多留几条、留多久；项目指令留几版。100 条：一次把 40 条记忆全删了也放得下，removedOn 要看 14 天，太少了先删的就认不出来。 */
export const BIN_MAX = 100
export const BIN_KEEP_MS = 30 * 86_400_000
export const RULES_KEPT = 3
/** 「以前的」最多留几条。 */
export const OLDER_MAX = 200
/** 删掉的记忆，这么久以内模型不能自己又原样记一遍（见 removedOn）。 */
export const REMOVED_KEEP_MS = 14 * 86_400_000
/** 同一个人接着又改同一样东西，和上一次隔得不到这么久：算一口气改的，只留最早那一版。 */
export const SAME_GO_MS = 10 * 60_000
/** 谁动的：用户自己（页面上），或中控。分支写成 分支「名字」。 */
export const OWNER = '用户'
export const COORDINATOR = '中控'

export interface BinEntry {
  id: string
  kind: 'note' | 'goal' | 'rules'
  /** 删掉的（目标、指令是清空了），改掉的，还是连「以前的」也放不下、挤出来的 */
  how: 'deleted' | 'changed' | 'moved'
  who: string
  at: string
  /** 原来那条记忆，原样 */
  note?: MemoryNote
  /** 是从「以前的」里删掉、改掉、挤出来的：放回去也回到那里 */
  older?: true
  /** 原来的目标、指令 */
  text?: string
  /** 原来的目标是哪天定的 */
  goalAt?: string
  /** 改掉的：他最后一次接着改是什么时候（见 SAME_GO_MS）。放回去时换下来的没有这一项，接着改的不并进去 */
  went?: string
}
/** 一个项目的「最近删掉的」（list）和「以前的」（older），都是旧的在前。 */
export interface Bin { id: string; list: BinEntry[]; older?: MemoryNote[] }
type Kept = Pick<ThreadProject, 'goal' | 'goalAt' | 'goalUntold' | 'instructions' | 'memory' | 'memorySeq' | 'memoryTidy'>
/** 一次改动要换成什么。older：「以前的」整个换成这样；不带就是不动它。 */
type Change = Partial<Kept> & { older?: MemoryNote[] }
type Table = Pick<KvTable<Bin>, 'get' | 'entries' | 'put' | 'delete'>

/** 存储打不开时记在内存里：这次运行里照样能撤销，DSH 重开就没了。 */
function inMemory(): Table {
  const map = new Map<string, Bin>()
  return { get: id => map.get(id), entries: () => map.entries(), put: async (id, bin) => { map.set(id, bin) }, delete: async id => map.delete(id) }
}

/** 用户定的：目标和他自己的那几条。放不下时先挤掉别的。 */
const his = (e: BinEntry): boolean => e.kind === 'goal' || Boolean(e.note && byUser(e.note))
const expired = (e: BinEntry, now: number): boolean => e.kind !== 'rules' && now - Date.parse(e.at) > BIN_KEEP_MS
const sameNote = (a: MemoryNote, b: MemoryNote): boolean => a.id === b.id && a.text === b.text && a.detail === b.detail
/** 「以前的」里现在算数的：已经回到项目记忆里的不算（挪回去时有一小会儿两边都有，见 change）。内容不一样的不能跟着藏掉，那是另一版。 */
const olderOf = (bin: Bin | undefined, p: ThreadProject): MemoryNote[] => (bin?.older ?? []).filter(o => !p.memory?.some(n => sameNote(n, o)))
/** 这一条说的内容现在正用着：已经放回去了，或者他又照原样写了一遍。 */
const inUse = (p: ThreadProject, older: readonly MemoryNote[], e: BinEntry): boolean => e.kind === 'goal' ? p.goal === e.text : e.kind === 'rules' ? p.instructions === e.text : [...p.memory ?? [], ...older].some(n => sameNote(n, e.note!))

/**
 * 照 patch 改了以后，哪几样旧内容没了。had、older 是「以前的」原来和以后的样子，asked 是还没照上限收的。
 * 换了一层的（挪过去、挪回来）不算没；编号还在、内容换了的算改掉的。
 */
function takenOut(p: ThreadProject, patch: Partial<Kept>, had: readonly MemoryNote[], asked: readonly MemoryNote[], older: readonly MemoryNote[]): Array<Pick<BinEntry, 'kind' | 'how' | 'note' | 'text' | 'goalAt' | 'older'>> {
  const out: ReturnType<typeof takenOut> = [], was = p.memory ?? [], now = patch.memory ?? was, after = [...now, ...older]
  if ('goal' in patch && p.goal && patch.goal !== p.goal) out.push({ kind: 'goal', how: patch.goal ? 'changed' : 'deleted', text: p.goal, ...p.goalAt ? { goalAt: p.goalAt } : {} })
  if ('instructions' in patch && p.instructions?.trim() && patch.instructions !== p.instructions) out.push({ kind: 'rules', how: patch.instructions?.trim() ? 'changed' : 'deleted', text: p.instructions })
  const gone = (note: MemoryNote): boolean => !after.some(n => sameNote(n, note)), kept = (note: MemoryNote): boolean => after.some(n => n.id === note.id)
  for (const note of was) if (gone(note)) out.push({ kind: 'note', how: kept(note) ? 'changed' : 'deleted', note })
  // 「以前的」里有一样的一句，这次又记了一遍（新编号）：详情也接过去了的不算没；详情换了的，旧的那份要留底
  const again = after.filter(n => ![...was, ...had].some(o => o.id === n.id))
  for (const note of had) {
    const twin = again.find(n => n.text === note.text)
    if (gone(note) && !(twin && (!note.detail || twin.detail === note.detail))) out.push({ kind: 'note', how: kept(note) || twin ? 'changed' : asked.includes(note) ? 'moved' : 'deleted', older: true, note })
  }
  return out
}
/** 照上限收一收。刚放进来的那条不挤：先挤中控和分支记的，再挤最旧的。 */
function trimmed(list: BinEntry[], now: number): BinEntry[] {
  const live = list.filter(e => !expired(e, now)), rules = live.filter(e => e.kind === 'rules').slice(-RULES_KEPT), rest = live.filter(e => e.kind !== 'rules')
  while (rest.length > BIN_MAX) { const i = rest.findIndex(e => !his(e)); rest.splice(i < 0 || i === rest.length - 1 ? 0 : i, 1) }
  return live.filter(e => rules.includes(e) || rest.includes(e))
}

/** 头尾不算数的：空白和句读、引号、括号。# % + & 这类是内容（“C#”“50%”），不动。 */
const EDGE = String.raw`[\s。.，,；;：:！!？?、…~"'“”‘’()（）\[\]【】「」『』《》<>·—-]+`
/** 比两句是不是一字不差之前先收拾一下：全角半角、大小写不算，连着的几个空格算一个，头尾的句读不算。 */
const bare = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(new RegExp(`^${EDGE}|${EDGE}$`, 'g'), '')
/** 是不是同一句。只认一字不差，不猜意思：猜过两轮，拦错的（改正过来的那一句）和漏掉的一样多。 */
export const sameWords = (a: string, b: string): boolean => bare(a) !== '' && bare(a) === bare(b)

export const FULL = `记满了，${MEMORY_LIMIT} 条全是定下的要求，没有能挪走的：先在「项目设置」的“记忆”页里删掉一条不要的`
/** 要再放一条：满了就把中控和分支记的里最旧的一条让出来（pushed，挪到「以前的」）。没有能让的（全是用户定的和「项目概况」）返回空的。 */
export function makeRoom(notes: readonly MemoryNote[]): { left: MemoryNote[]; pushed?: MemoryNote } | undefined {
  if (notes.length < MEMORY_LIMIT) return { left: [...notes] }
  const oldest = notes.find(n => !byUser(n) && n.by !== LOOKED_BY)
  if (!oldest) return undefined
  const { pushed: _, ...pushed } = oldest
  return { left: notes.filter(n => n !== oldest), pushed }
}
export class MemoryBin {
  /** index.ts 打开自己那张表以后换上 */
  table: Table = inMemory()
  private readonly turns = new Map<string, Promise<unknown>>()

  constructor(private readonly service: ThreadsService) {}

  /** 同一个项目的一次一个来：DSH 的存储写完盘才读得到新的，连着改两次时，后一次要等前一次写完再看。 */
  private inTurn<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const mine = (this.turns.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(fn), over = mine.catch(() => undefined)
    this.turns.set(projectId, over)
    void over.then(() => { if (this.turns.get(projectId) === over) this.turns.delete(projectId) })
    return mine
  }

  private async save({ id, list, older }: Bin): Promise<void> { if (list.length || older?.length) await this.table.put(id, { id, list, ...older?.length ? { older } : {} }); else await this.table.delete(id) }

  /**
   * 改项目的目标、指令、记忆。fn 只算要换成什么（返回空的就是不用改），它抛错就什么都不动；一次改动里它只算一遍。older 是现在的「以前的」。
   * 返回换下来的旧内容放在哪一条里（页面上的“撤销”用）：没换下什么、或者换来换去又回到了原样，就没有。
   * swap：这次是放回去，换下来的那一版自己单独留一条。
   */
  async change(projectId: string, who: string, fn: (p: ThreadProject, older: MemoryNote[]) => Change | undefined, swap = false): Promise<string | undefined> {
    const entry = await this.changeInTurn(projectId, who, fn, swap)
    // 正摆着的“要改项目指令吗”是照旧的样子写的，改过就不作数了（confirm.ts）
    await this.service.confirms.settled(projectId)
    return entry
  }
  private changeInTurn(projectId: string, who: string, fn: (p: ThreadProject, older: MemoryNote[]) => Change | undefined, swap: boolean): Promise<string | undefined> {
    return this.inTurn(projectId, async () => {
      const before = this.service.projects.get(projectId)
      if (!before) throw new UserFacingError('找不到这个项目')
      let old: Bin = { id: projectId, list: [] }, unread: unknown
      try { old = this.table.get(projectId) ?? old } catch (error) { unread = error; log.warn('最近删掉的', '读不出来：没有东西要留底的改动照常', error) }
      const had = olderOf(old, before), got = fn(before, had)
      if (!got) return undefined
      // 一个编号只能有一条：项目记忆里有了，「以前的」里同编号的那一版就让开（内容不一样的由 takenOut 留底）
      const { older: next, ...patch } = got, asked = next ?? had, older = asked.filter(n => !(patch.memory ?? before.memory)?.some(m => m.id === n.id)).slice(-OLDER_MAX)
      const now = Date.now(), at = new Date(now).toISOString()
      let list = [...old.list], entry: string | undefined
      for (const gone of takenOut(before, patch, had, asked, older)) {
        const last = list.filter(e => e.kind === gone.kind && e.note?.id === gone.note?.id).at(-1)
        if (!swap && gone.how === 'changed' && !gone.older && last?.went && last.who === who && now - Date.parse(last.went) < SAME_GO_MS) {
          list = list.map(e => e === last ? { ...e, went: at } : e); entry = last.id
          continue
        }
        entry = randomUUID()
        list.push({ id: entry, ...gone, who, at, ...gone.how === 'changed' && !swap && !gone.older ? { went: at } : {} })
      }
      const wrote = Boolean(entry || next), moves = Object.keys(patch).length > 0
      // 读不出来的时候不能往上写：里面还有什么都不知道，一写就全盖掉了
      if (wrote && unread) throw unread
      // 先存这里、再改登记，最后收尾。从「以前的」里走的（挪回去的那条）要等登记写好了才拿掉：中间断了（DSH 被强行结束），最多两边都有，不会两边都没有
      if (wrote) await this.save({ id: projectId, list: trimmed(list, now), older: moves ? [...had, ...older.filter(n => !had.some(h => h.id === n.id))] : older })
      let after = before
      try { if (moves) after = await this.service.projects.update(projectId, p => ({ ...p, ...patch })) } catch (error) {
        if (wrote) await this.save(old).catch(e => log.warn('最近删掉的', '没改成，刚留的底也没能收回（下次改的时候会收）', e))
        throw error
      }
      if (unread) return undefined
      // 现在正用着的不算删掉的、也不算以前的：放回去、挪回去的那一条从这里去掉
      const kept = this.table.get(projectId), left = olderOf(wrote ? { id: projectId, list: [], older } : kept, after), rest = kept?.list.filter(e => !inUse(after, left, e))
      if (kept && rest && (rest.length < kept.list.length || left.length !== (kept.older?.length ?? 0) || left.some((n, i) => n.id !== kept.older![i].id))) await this.save({ ...kept, list: rest, older: left })
      return !entry || rest?.some(e => e.id === entry) ? entry : undefined
    })
  }
  /** 给页面看的，新的在前。 */
  list(projectId: string): BinEntry[] {
    const project = this.service.projects.get(projectId), now = Date.now()
    if (!project) return []
    const bin = this.table.get(projectId), older = olderOf(bin, project)
    return (bin?.list ?? []).filter(e => !expired(e, now) && !inUse(project, older, e)).reverse()
  }

  /** 「以前的」，后挪来的在后。读不出来就当没有：拼给模型看的那份、界面每两秒来一次的接口都要用，不能抛。 */
  older(projectId: string): MemoryNote[] {
    try { const project = this.service.projects.get(projectId); return project ? olderOf(this.table.get(projectId), project) : [] } catch (error) { log.warn('最近删掉的', '“以前的”读不出来，这次当没有', error); return [] }
  }

  /** 因为记满了、给这条记忆让位置挪到「以前的」的那一条写着什么。已经挪回去、删掉的就没有了。 */
  pushedBy(projectId: string, note: MemoryNote): string | undefined {
    return note.pushed ? this.older(projectId).find(n => n.id === note.pushed)?.text : undefined
  }

  /**
   * 要记的这一句，是不是和 14 天内删掉的哪一条一字不差（谁删的都算：用户、中控、分支、整理时）；是就返回哪天删的，不带内容：删掉的不给模型看。
   * 读不出来就当没有，照常记。
   */
  removedOn(projectId: string, text: string): string | undefined {
    try {
      const hit = this.list(projectId).find(e => e.note && e.how === 'deleted' && Date.now() - Date.parse(e.at) < REMOVED_KEEP_MS && sameWords(e.note.text, text))
      return hit && dayOfNote(hit)
    } catch (error) { log.warn('最近删掉的', '读不出来，没能核对是不是删掉过的，照常记', error); return undefined }
  }
  /** 把「以前的」里的一条挪回项目记忆：编号、谁记的、哪天记的照旧；排到最后，免得下次记满又头一个挪走它。满了就换最旧的一条过去。 */
  async bring(projectId: string, id: string): Promise<void> {
    await this.change(projectId, OWNER, (p, older) => {
      const note = older.find(n => n.id === id), live = p.memory ?? []
      if (!note) throw new UserFacingError('这一条已经不在了')
      if (live.some(n => n.text === note.text)) throw new UserFacingError('现在已经有一样的一条了')
      const room = makeRoom(live)
      if (!room) throw new UserFacingError(FULL)
      return { memory: [...room.left, { ...note, ...room.pushed ? { pushed: room.pushed.id } : {} }], older: [...older.filter(n => n !== note), ...room.pushed ? [room.pushed] : []] }
    }, true)
  }
  /**
   * 放回去：编号、谁说的、哪天记的都照旧。这个编号现在还有一版在用的，就把那一版换下来（它在「以前的」，放回去的也在「以前的」），换下来的留在这里；
   * 没有了的，从哪里删掉的就回到哪里。返回的 older 是最后放在了「以前的」。
   */
  async putBack(projectId: string, id: string): Promise<BinEntry> {
    let back!: BinEntry
    await this.change(projectId, OWNER, (p, older) => {
      const e = this.list(projectId).find(x => x.id === id)
      if (!e) throw new UserFacingError('这一条已经不在了')
      back = e
      if (e.kind === 'goal') return { goal: e.text, goalAt: e.goalAt, goalUntold: undefined }
      if (e.kind === 'rules') return { instructions: e.text }
      const { pushed: _, ...note } = e.note!, live = p.memory ?? [], used = (list: readonly MemoryNote[]) => list.some(n => n.id === note.id)
      const toOlder = !used(live) && (used(older) || e.older === true)
      back = { ...e, older: toOlder || undefined }
      if (toOlder) return { older: used(older) ? older.map(n => n.id === note.id ? note : n) : [...older, note] }
      const others = live.filter(n => n.id !== note.id)
      if (others.some(n => n.text === note.text && (n.by === note.by || byUser(n)))) throw new UserFacingError('现在已经有一样的一条了')
      if (note.by === LOOKED_BY && others.some(n => n.by === LOOKED_BY)) throw new UserFacingError('现在已经有一条项目概况了')
      const room = makeRoom(others)
      if (!room) throw new UserFacingError(FULL)
      const { left, pushed } = room, at = left.findIndex(n => n.at > note.at)
      left.splice(at < 0 ? left.length : at, 0, { ...note, ...pushed ? { pushed: pushed.id } : {} })
      return { memory: left, ...pushed ? { older: [...older, pushed] } : {} }
    }, true)
    return back
  }

  /** 彻底删掉：存储里也没有了。 */
  purge(projectId: string, id: string): Promise<void> {
    return this.inTurn(projectId, async () => {
      const bin = this.table.get(projectId)
      if (!bin?.list.some(e => e.id === id)) throw new UserFacingError('这一条已经不在了')
      await this.save({ ...bin, list: bin.list.filter(e => e.id !== id) })
    })
  }

  /** 用户点了“移除项目”：这里的跟着删掉。整行删的只有这一处。 */
  drop(projectId: string): Promise<unknown> { return this.inTurn(projectId, () => this.table.delete(projectId)) }

  /**
   * 放了 30 天的从存储里去掉（disk.ts 定时来叫）。没有要去掉的就不写。
   * 登记里没有这个项目的，也只去掉过期的，不整行删：登记可能丢过一次、退回了旧的，项目还会回来，“以前的”删了就找不回来（真出过）。
   * 这样留下的一行有上限（“以前的” 200 条、项目指令 3 版）；有几行，只跟着登记丢过几个项目走，平常移除项目时 drop 当场就删了。
   */
  async expire(now = Date.now()): Promise<void> {
    for (const [id] of [...this.table.entries()]) await this.inTurn(id, async () => {
      const bin = this.table.get(id)
      if (!bin) return
      const list = trimmed(bin.list, now)
      if (list.length < bin.list.length) await this.save({ ...bin, list })
    })
  }
}
