/**
 * 每个分支的预算上限是多少，只有这一份规矩（budgetOf）：拦下用完的、提醒快用完的、右栏和“使用情况”页上写的，都来问它。
 * 平时不记在分支上：还没完成的分支都照项目现在的上限，所以上限一改，它们当场都跟着变。用户给某一个分支单独定过的，照单独定的。
 */
import type { ThreadRecord } from './types.js'

/** 没设过的项目，每个分支的上限。 */
export const BUDGET_DEFAULT = 20_000_000
/** 0.2.27 以前新开的分支一律记着这么多；那时只能加。记着的比它多，才是用户单独追加过的。 */
export const BUDGET_BEFORE = 10_000_000
/** “使用情况”页上能选的几档，后面还有一个“无限制”。页面和核对都用这一份：加一档只改这里。 */
export const BUDGET_CHOICES: readonly number[] = [10_000_000, 20_000_000, 30_000_000, 50_000_000, 100_000_000, 500_000_000]
/** 给某一个分支单独定的，是多少就多少，不用在上面那几档里（500万、8亿都行）。这两个数只防写错单位、多写了零：10万到 50亿之间都给。 */
export const BUDGET_ONE_MIN = 100_000
export const BUDGET_ONE_MAX = 5_000_000_000

/** 登记里的写法：'none' 是用户选了“无限制”。 */
export type Budget = number | 'none'
/** 用的时候的写法：null 是没有上限。 */
export type Limit = number | null
const limitOf = (b: Budget): Limit => b === 'none' ? null : b

type Budgeted = Pick<ThreadRecord, 'status' | 'budgetTokens' | 'budgetOwn' | 'budgetSettled'>

/** 已完成：和右栏“已完成”那一组是同一条规矩。写回了、交了结论但还没标成已完成的不算：再给它活，它照样接着用。 */
export const isDone = (t: Pick<ThreadRecord, 'status'>): boolean => t.status === 'resolved'
/** 用户给这一个分支单独定的；没有就是跟着项目。 */
export const ownBudget = (t: Budgeted): number | undefined => t.budgetOwn ?? ((t.budgetTokens ?? 0) > BUDGET_BEFORE ? t.budgetTokens : undefined)

/**
 * 这个分支的预算上限，null 是没有上限。cap 是项目现在的上限，busy 是它正在干活。
 *  - 已完成、也没在干活的：停在标成已完成时的那个数，以后改上限不动它；
 *  - 用户单独定过的：照单独定的，比项目的多还是少都一样；
 *  - 别的：项目的上限。
 */
export function budgetOf(t: Budgeted, cap: Budget, busy = false): Limit {
  if (isDone(t) && !busy) return limitOf(t.budgetSettled ?? t.budgetTokens ?? ownBudget(t) ?? cap)
  return limitOf(ownBudget(t) ?? cap)
}
/** 给中控看、它多半会照着念给用户听的数：写成“1,500万”“8亿”，不写一长串零。 */
export const tokensText = (n: number): string => n >= 1e8 ? (n / 1e8).toLocaleString('en-US', { maximumFractionDigits: 4 }) + '亿' : (n / 1e4).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '万'
/** 用到上限了没有。 */
export const spentOut = (used: number, limit: Limit): boolean => limit !== null && used >= limit

/** 登记要从 before 改成 next 了（next 当场改）：刚标成已完成的，记下这时的上限；不是已完成的，划掉。 */
export function settleBudget(before: ThreadRecord, next: ThreadRecord, cap: Budget): void {
  if (!isDone(next)) delete next.budgetSettled
  else if (!isDone(before)) next.budgetSettled = budgetOf(before, cap) ?? 'none'
}

/** 给这一个分支单独定成 own；undefined 是改回跟着项目。已完成的，显示的还是标成已完成时的数。 */
export function withOwn(t: ThreadRecord, own: number | undefined, cap: Budget): ThreadRecord {
  const next: ThreadRecord = { ...t, ...isDone(t) ? { budgetSettled: budgetOf(t, cap) ?? 'none' } : {} }
  delete next.budgetTokens // 以前记的不再算数
  if (own === undefined) delete next.budgetOwn; else next.budgetOwn = own
  return next
}

/** 预算又够用了：用完时正好在问用户的，把问题重新摆出来，等用户答；刚点了回答、它还没看到的，要再答一次。单独加、改项目的上限，都走这里。 */
export function askAgain(t: ThreadRecord): ThreadRecord {
  return t.pendingQuestion ? { ...t, failure: undefined, pendingQuestion: { ...t.pendingQuestion, answered: undefined }, asked: t.asked?.map((a, i, all) => i === all.length - 1 ? { at: a.at, items: a.items, ...a.kids ? { kids: true as const } : {} } : a) } : t
}

/** 上限调高了、轮到它就自己接着做的，写在“停下了”后面的话，和到时候对它说的话。 */
export const BUDGET_BACK_SOON = '（预算调高了，轮到它就自己接着做。）'
export const BUDGET_BACK = '（预算调高了，点“接着做”继续。）'
export const BUDGET_BACK_TEXT = '刚才是因为预算用完停下的，用户已经把预算调高了。先看清单、任务书和用户最后交代的事还差什么，接着做完并验证，再交付；真做不下去，就用 thread_ask_user 说清楚卡在哪。'
