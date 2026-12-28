/**
 * 审查看的是哪一版，查出的每一处后来有没有交代。都照登记算，不跑 git、不写登记：状态接口界面每两秒来问一次。
 *  1. 开审查的那一刻记下看的是哪一版（versionOf，记在审查的那个分支上）。手上换了一版以后按每个文件的内容比（sinceReview），不按包名比：
 *     用户挑着写、写回剩下的、照原样重新打包，包名都会变，内容还是审过的那些。只照实说，不拦写回，也不自己再开一次审查。
 *  2. 插件交给原来的分支去改的那几处（ReviewFixes，记在原来的分支上）编成审查1、审查2……，只在交付时一处一处问，答到新的一版出好为止。
 *     审查也是别的 Agent 说的，不是用户定的规矩：核对过不成立的、没改的，写清为什么就行，不逼它照改，也不走“放宽规矩”的卡片。
 */
import type { CheckItem, ReviewFinding } from './orchestrate.js'
import type { PackageChange, ThreadPackage, ThreadRecord } from './types.js'

/** 审查看的那一版。files：每个文件审过时的样子（内容指纹的开头几位，删掉的是 REMOVED）；没有这一项就是没法逐个比，只认是不是同一版。 */
export interface ReviewedVersion { pkg: string; head: string; files?: Record<string, string> }
/** 文件比这还多的不逐个记，登记里放不下；手上换了一版以后照实说对不出来。一个分支只留最近一次审查的这份记录。 */
export const REVIEWED_FILES = 500
const MARK = 12, REMOVED = '-'
const markOf = (c: PackageChange): string => c.type === 'D' ? REMOVED : c.newBlob?.slice(0, MARK) ?? ''

export function versionOf(pkg: ThreadPackage): ReviewedVersion {
  const { name, head, changes } = pkg
  return { pkg: name, head, ...changes && changes.length <= REVIEWED_FILES ? { files: Object.fromEntries(changes.map(c => [c.path, markOf(c)])) } : {} }
}

/**
 * 手上这一版和审查看的那一版差在哪，一句话；内容都是审过的、没有记录可比的是空的。
 * 新加的、内容变了的、原来改着后来整个删掉的，都算没看过。审过的文件不在这一版里了：用户没挑的（left）、先写回了的（rest）、项目里已经有一样改动的（mergedIn）不提，其余的照实说少了。
 */
export function sinceReview(seen: ReviewedVersion | undefined, pkg: ThreadPackage | undefined): string {
  if (!seen || !pkg || seen.head === pkg.head) return ''
  const files = seen.files, changes = pkg.changes
  if (!files || !changes) return '对不出这一版有几个文件没看过'
  const fresh = changes.filter(c => !Object.hasOwn(files, c.path) || !files[c.path] || files[c.path] !== markOf(c)).length
  if (fresh) return `这一版有 ${fresh} 个文件没看过`
  if (pkg.rest || pkg.mergedIn) return ''
  const here = new Set([...changes, ...pkg.pickedFrom?.left ?? []].map(c => c.path)), less = Object.keys(files).filter(p => !here.has(p)).length
  return less ? `这一版比它看过的少改了 ${less} 个文件` : ''
}

/** 交给它改的那几处，先后就是编号，不再变。by 是哪次审查；told 是它交付时一处一处的交代（和 asked 一一对应），from 是交代的时候手上是哪一版（包名会重用，连它停在哪个提交一起认）。 */
export interface ReviewFixes { by: string; asked: ReviewFinding[]; told?: CheckItem[]; from?: Pick<ThreadPackage, 'name' | 'head'> }
/**
 * 出好新的一版时：上一版审过、已经写回了的，这一版算新的一件活，要重新审。记在登记里，请人审查时划掉（service.createReview）。
 * 没写回的不算：那是照审查的意见改的、同一件活接着改的，只审一次。插件替他出的“剩下的那一版”也不算，内容是审过的（出包那边不叫这个）。
 */
export const nextRound = (cur: ThreadRecord): Partial<ThreadRecord> => cur.reviewedBy && cur.package?.landed && !cur.package.undone ? { reviewAgain: true } : {}

type Asked = Pick<ThreadRecord, 'reviewFixes' | 'package'>
export const fixItem = (i: number): string => `审查${i + 1}`

/**
 * 还等着它交代的那几处；没有、都交代过了是空的。交代完要等新的一版出好才算数：检查没通过、没出成的，下次交付接着问。
 * 全都不成立的没有东西要改，当场就算数：已经写回过的分支这时候出不了包，不然以后每次交付都要再答一遍。
 */
export function fixesLeft(t: Asked): ReviewFinding[] {
  const f = t.reviewFixes
  return !f || (f.told && (f.told.every(c => c.invalid) || (t.package && (t.package.name !== f.from?.name || t.package.head !== f.from.head)))) ? [] : f.asked
}

/** 它都交代过了：改了几处、几处它认为不成立、几处没改，一句话；还没交代的是空的。 */
export function toldText(t: Asked): string {
  const told = t.reviewFixes?.told
  if (!told?.length || fixesLeft(t).length) return ''
  const n = told.length, no = told.filter(c => c.invalid).length, dark = told.filter(c => c.unverified).length, done = told.filter(c => c.ok).length + dark, left = n - no - done
  const all = `查出的 ${n} 处`, every = n > 1 ? '都' : '', dim = dark ? `（${dark} 处没法验证）` : ''
  if (no === n) return `${all}它认为${every}不成立`
  if (left === n) return `${all}${every}没改`
  if (done === n) return `${all}${every}改了${dim}`
  return [all + (done ? `改了 ${done} 处${dim}` : ''), no ? `${no} 处它认为不成立` : '', left ? `${left} 处没改` : ''].filter(Boolean).join('，')
}

const how = (c: CheckItem): string => c.invalid ? '核对过，它认为不成立' : c.unverified ? '改了，没法验证' : c.ok ? '改了' : '没改'
/** 不是“改了、验证过”的那几处和为什么：给用户看，平时收着。 */
export const toldWhy = (t: Asked): string[] => toldText(t) ? t.reviewFixes!.told!.flatMap((c, i) => c.ok ? [] : [`“${t.reviewFixes!.asked[i]!.title}”${how(c)}：${c.evidence.replace(/\s+/g, ' ')}`]) : []
/** 每一处现在怎么样了，一处一行：给中控看。 */
export const fixLines = (t: Asked): string => (t.reviewFixes?.asked ?? []).map((f, i) => { const c = toldText(t) ? t.reviewFixes!.told![i]! : undefined; return `- ${fixItem(i)} ${f.title}：${c ? `${how(c)}，${c.evidence.replace(/\s+/g, ' ')}` : '还没交代'}` }).join('\n')
