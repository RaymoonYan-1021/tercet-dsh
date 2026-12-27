/**
 * 登记这一次读出来的全不全（disk.ts 收“没人认领”的东西之前先问）。
 * 登记读成旧的、读成缺的时候，还有人要的东西看着都像没人认领。所以另记一份名单：上一次看的时候，登记里有哪些项目、哪些分支。名单放在另一个文件里（元数据，index.ts），登记退回旧的、不在了，它不会跟着变。
 * 怎么算对不上只有一条，不猜“少多少才算多”：名单上有、登记里没有，插件自己又没删过它，有一个就算。
 *  - 插件自己要删一条登记（用户删分支、移除项目）：先叫 drop 从名单上划掉，再删登记。新加一条删登记的路子也要叫，不然以后一直算对不上。
 *  - 还没有名单（刚装上这一版、名单没读出来）：没有上一次可比，也算对不上；这一次记下名单，下一次就能比了。
 *  - 对不上的不会从名单上去掉：登记回来了自己就好；一直不回来，“没人认领”这一类就一直不清，宁可多占地方。
 */
import { log } from './log.js'
import type { ThreadsService } from './service.js'

export class Roster {
  /** 上一次的名单：项目、分支的编号。 */
  memo?: { ids: string[] }
  /** 存名单（index.ts 接到元数据上）。 */
  save: (memo: { ids: string[] }) => Promise<unknown> = async () => undefined
  private stored = ''
  constructor(private readonly service: ThreadsService) {}

  private now(): string[] { return [...this.service.projects.entries(), ...this.service.threads.entries()].map(([id]) => id) }
  /** 对不上的原因；对得上是空的。只看，不记。 */
  why(): string {
    if (!Array.isArray(this.memo?.ids)) return '还没有上一次的名单可比'
    const here = new Set(this.now()), lost = this.memo.ids.filter(id => !here.has(id))
    return lost.length ? `登记里少了 ${lost.length} 个项目或分支，插件自己没有删过它们` : ''
  }
  /** 把这一次登记里有的加进名单。 */
  async note(): Promise<void> { await this.put([...new Set([...this.memo?.ids ?? [], ...this.now()])]) }
  /** 插件自己要删这几条登记了。从不抛错：没记下的，以后只是多算一次对不上。 */
  async drop(ids: readonly string[]): Promise<void> { if (this.memo?.ids.some(id => ids.includes(id))) await this.put(this.memo.ids.filter(id => !ids.includes(id))) }
  private async put(ids: string[]): Promise<void> {
    const memo = { ids: ids.sort() }, text = JSON.stringify(memo)
    this.memo = memo
    if (text === this.stored) return
    try { await this.save(memo); this.stored = text } catch (error) { log.warn('磁盘', '登记里有哪些项目和分支，这次没能记下，下次再记', error) }
  }
}
