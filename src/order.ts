/**
 * 左栏里项目的先后：置顶、调整顺序。
 *
 * 先后只有一份，就是 DSH 自己那张工作区清单的先后（它存盘、重启还在，左栏照它画，你在左栏直接拖工作区改的也是它）。
 * 插件只另外记一样：项目置没置顶（登记里的 pinned）。规矩：置顶的项目排在所有别的行前面，彼此的先后照清单里的。
 * 挪的永远是项目那一行；普通工作区彼此的先后从不改。没有置顶的项目时，这里一次也不动清单，左栏和以前一样。
 */
import { UserFacingError, type ThreadsService } from './service.js'
import type { ThreadProject } from './types.js'

/** 置顶的都提到前面；置顶的彼此之间、别的彼此之间，先后都不变。 */
export function pinnedFirst(ids: readonly string[], pinned: ReadonlySet<string>): string[] {
  return [...ids.filter(id => pinned.has(id)), ...ids.filter(id => !pinned.has(id))]
}

/** 把 id 挪到 before 前面；没给 before 就挪到最后。 */
export function movedBefore(ids: readonly string[], id: string, before?: string): string[] {
  const rest = ids.filter(x => x !== id), at = before === undefined ? rest.length : rest.indexOf(before)
  return at < 0 ? [...ids] : [...rest.slice(0, at), id, ...rest.slice(at)]
}

interface Registry { list(): Array<{ id: string }>; insertBefore?(id: string, before?: string): Promise<unknown> }

export class ProjectOrder {
  /** 改先后的事一件一件做：连按几下方向键、边拖边有新工作区冒出来，不会互相踩。 */
  private last: Promise<unknown> = Promise.resolve()

  constructor(private readonly service: ThreadsService) {}

  private get registry(): Registry { return this.service.ctx.workspaceRegistry as unknown as Registry }
  private ids(): string[] { return this.registry.list().map(w => w.id) }
  /** 置顶的项目各是哪个工作区。归档着的不算：左栏里它已经不是项目那一行了；恢复以后照旧置顶。 */
  private pinned(): Set<string> {
    const ids = [...this.service.projects.entries()].filter(([, p]) => p.pinned && !p.archived).map(([, p]) => this.service.workspaceIdOf(p.workRepo))
    return new Set(ids.filter((id): id is string => id !== undefined))
  }
  private one<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last.then(run, run)
    this.last = next.catch(() => undefined)
    return next
  }
  private async put(id: string, before?: string): Promise<void> {
    if (typeof this.registry.insertBefore !== 'function') throw new UserFacingError('这个版本的 DSH 改不了左栏的先后')
    await this.registry.insertBefore(id, before)
  }

  /** 置顶：排到最前面，后置顶的在上（和 DSH 的“置顶会话”一样）。取消置顶：排到置顶的那几个下面第一个。 */
  setPinned(projectId: string, on: boolean): Promise<void> {
    return this.one(async () => {
      const project = this.service.projects.get(projectId)
      if (!project) throw new UserFacingError('找不到这个项目')
      if (Boolean(project.pinned) === on) return
      const id = this.service.workspaceIdOf(project.workRepo)
      if (id && typeof this.registry.insertBefore !== 'function') throw new UserFacingError('这个版本的 DSH 改不了左栏的先后，没置顶')
      await this.service.projects.update(projectId, p => ({ ...p, pinned: on || undefined }))
      if (id) await this.place(id, [id, ...this.ids().filter(x => x !== id)])
    })
  }

  /** 把项目那一行挪到 before（工作区编号）前面，没给就是最后。置顶的出不了置顶那一段，没置顶的也进不去：越界了就停在边上。 */
  move(projectId: string, before?: string): Promise<void> {
    return this.one(async () => {
      const project = this.service.projects.get(projectId), id = project && this.service.workspaceIdOf(project.workRepo)
      if (!id) throw new UserFacingError('左栏里找不到这个项目了')
      const ids = this.ids()
      if (before !== undefined && !ids.includes(before)) throw new UserFacingError('左栏刚刚变过，再调一次')
      if (before !== id) await this.place(id, movedBefore(ids, id, before))
    })
  }

  private async place(id: string, wish: readonly string[]): Promise<void> {
    const want = pinnedFirst(wish, this.pinned())
    await this.put(id, want[want.indexOf(id) + 1])
    await this.lift()
  }

  /** 置顶的被别的行压到下面了（新建了工作区、在左栏直接拖过），提回最前面。本来就在的，一次也不写。 */
  private async lift(): Promise<void> {
    const pinned = this.pinned()
    if (!pinned.size) return
    const want = pinnedFirst(this.ids(), pinned)
    // 从最后一个往前放，每一个都放到它后面那一个的前面；已经在那里的跳过
    for (let i = pinned.size - 1; i >= 0; i--) {
      const ids = this.ids()
      if (ids[ids.indexOf(want[i]!) + 1] !== want[i + 1]) await this.put(want[i]!, want[i + 1])
    }
  }

  /** 照左栏的先后排：插件自己列项目让用户挑的地方用。读不到清单就照原来的。 */
  sorted(projects: ThreadProject[]): ThreadProject[] {
    try {
      const ids = this.ids(), at = new Map(projects.map(p => [p.id, ids.indexOf(this.service.workspaceIdOf(p.workRepo) ?? '')]))
      const rank = (p: ThreadProject) => { const i = at.get(p.id)!; return i < 0 ? ids.length : i }
      return [...projects].sort((a, b) => rank(a) - rank(b))
    } catch { return projects }
  }

  /** DSH 的工作区清单变了、插件刚启动：看一眼置顶的还在不在最前面。 */
  settle(): Promise<void> { return this.one(() => this.lift()) }
}
