/** Pure helpers shared by the service and the tools; unit-tested in util.test.ts. */
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 没装 git：建项目、克隆仓库都这么说。 */
export const NO_GIT = '没找到 git：先装 git，再重开 DeepSeek Harness'

/**
 * 这条消息是不是主人自己发的（在输入框里打的、在卡片上点的）。DSH 开了分享时，来客也能往对话里发话：来源照样是 user，只多一个 principal 写着是谁，主人的从来没有这一样。
 * 有这一样、又看不懂写的是谁的，也不算主人的。
 */
export const byOwner = (source: { kind?: string; principal?: unknown } | undefined): boolean => source?.kind === 'user' && source.principal === undefined

/** 落单的半个字符（一个表情符号被切成两半剩下的那一半）去掉：留着的话，有的模型服务整条消息都不收，那个对话从此每次都失败。 */
export const whole = (text: string): string => (text as { isWellFormed?: () => boolean }).isWellFormed?.() ? text : text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
/** 截短一段字，不留半个字符。 */
export const clip = (text: string, max: number): string => whole(text.slice(0, max))
/** 去掉看不见的字（零宽的、改变先后的、控制符），换行留着：要原样写给他看、点了又照着登记的话都先过它，他看到的和登记的才是同一份。 */
export const seen = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, c => c === '\n' ? c : '').trim()

/** 只剩字和数字：空格、标点、大小写都不计较，拿来比两段话是不是同样的字。 */
export const plainWords = (x: string): string => x.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

/** 本插件装在哪个文件夹（lib 的上一层）。放在这个不引用别人的文件里：routes.ts 一读进来就要用它，而 routes.ts 和 service.ts 互相引用，放在 service.ts 里的话，换个先后就还没准备好，整个插件都装不上。 */
export const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url))

/** DSH 工作区清单里和文件夹有关的那几样。 */
export interface HostWorkspace { id: string; path?: string; defaultEnvironmentId?: string; sessionIds: readonly string[] }
export interface HostWorkspaces { environments?: { get(id: string): { resources: ReadonlyArray<{ kind: string; path?: string }> } | undefined } }
/**
 * 一个工作区的文件夹，头一个是主文件夹。DSH 0.4 起一个工作区能放几个文件夹，记在它的“环境”里，工作区上没有 path 了；0.3 和更早的只有一个，就在 path 上。
 * 要读工作区的文件夹都走这里。读不出来的是空的：拿它比文件夹，只会“都不是”，不会认错。
 */
export function foldersOf(registry: HostWorkspaces, workspace: Pick<HostWorkspace, 'path' | 'defaultEnvironmentId'>): string[] {
  if (typeof workspace.path === 'string') return [workspace.path]
  const kept = workspace.defaultEnvironmentId === undefined ? undefined : registry.environments?.get(workspace.defaultEnvironmentId)
  return (kept?.resources ?? []).flatMap(r => r.kind === 'dir' && typeof r.path === 'string' ? [r.path] : [])
}
/** 这个工作区的主文件夹合不合条件；读不出来的算不合。认“是哪个工作区”只看主文件夹。 */
export const mainFolderIs = (registry: HostWorkspaces, workspace: Pick<HostWorkspace, 'path' | 'defaultEnvironmentId'>, fits: (folder: string) => boolean): boolean => {
  const main = foldersOf(registry, workspace)[0]
  return main !== undefined && fits(main)
}

/** 帮手用的模式（presets/kid.patch.yml）。 */
export const KID_PRESET = 'thread-kid'

/** 分支写文档的工具（tools-doc.ts）：列大纲（或者直接写短的）、写一节、改大纲、写完；写完以后读、改、放图片；插图表、改图表。守门（office.ts）一读进来就要用它们的名字，所以也放在这里。 */
export const NEW_DOC = 'thread_doc_new', SECTION_DOC = 'thread_doc_section', OUTLINE_DOC = 'thread_doc_outline', FINISH_DOC = 'thread_doc_finish'
export const READ_DOC = 'thread_doc_read', REPLACE_DOC = 'thread_doc_replace', INSERT_DOC = 'thread_doc_insert', IMAGE_DOC = 'thread_doc_image'
export const ADD_CHART = 'thread_doc_chart_insert', SET_CHART = 'thread_doc_chart_update'
/** 排在别人后面的分支，读前面那几个分支交下的结论全文、交付说明和文档：只看，改不了（tools-earlier.ts）。 */
export const READ_EARLIER = 'thread_read_earlier'
/**
 * 做的时候一个字都不往分支的副本里写的工具：写文档的（文档存在 DSH 的数据目录里），问别的分支、答别的分支的（asks.ts，只记登记），把用户的话带给帮手的（kid-tell.ts，也只记登记；等久了帮手就收场了），和只看的（READ_EARLIER 也是）。这几样不用等“开工前的样子”存完（rewind.settled）：写文档时大纲早就出来了，却要干等好几秒。
 * 名单上没有的一律照旧等：命令、写文件、交付、派帮手、别的插件的工具，拿不准它写不写的也等。
 */
export const HANDS_OFF: ReadonlySet<string> = new Set([NEW_DOC, SECTION_DOC, OUTLINE_DOC, FINISH_DOC, READ_DOC, REPLACE_DOC, INSERT_DOC, IMAGE_DOC, ADD_CHART, SET_CHART, READ_EARLIER, 'thread_ask', 'thread_answer', 'thread_tell_kids', 'read', 'grep', 'glob', 'web_fetch', 'web_search'])
/** 分支已经有文档了，却要换个格式、另做一份来代替时，说的都是这一句。守门（office.ts）和文档工具（docs.ts）都用它，所以放在这里。不念用户的话。 */
export const EDIT_IN_PLACE = `请在原文档里修改：先用 ${READ_DOC} 读一遍，再用 ${INSERT_DOC} 加内容（表格也是它）、${ADD_CHART} 加图表、${REPLACE_DOC} 换掉要改的那一段。别的字不要动，不要另做网页、图片、Word 或者另一份文档来代替。文档做不到的效果，先把做得到的做了，再告诉用户做不到的是哪一项，由他决定`

export const THREAD_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

/** 分支名字：符合 ^[a-z][a-z0-9-]{0,31}$ 且不是 lead。 */
export function checkThreadName(name: string): string | undefined {
  if (!THREAD_NAME_RE.test(name)) return `名字 "${name}" 不合规：只能用小写字母、数字和连字符，以字母开头，最多 32 个字符`
  if (name === 'lead') return '名字不能是 lead（框架保留给顶层对话）'
  return undefined
}

/** 移进项目的普通对话的编号（对话-N，中间的横线和空格可有可无）：中控用 thread_read 点名时和分支共用 name，所以分支的显示名不能长成这样。 */
export const CHAT_KEY_RE = /^对话\s*-?\s*(\d+)$/

/** 分支的显示名：不能长成“对话-数字”（留给移进项目的普通对话当编号）。 */
export function checkThreadTitle(title: string): string | undefined {
  return CHAT_KEY_RE.test(title.trim()) ? `名字不能是“${title.trim()}”这种样子（“对话-数字”留给移进项目的普通对话当编号），换一个` : undefined
}

/** Normalise one write scope: relative to repo root, '/'-separated, no trailing '/'. */
export function normalizeScope(scope: string): string | undefined {
  let s = scope.trim().replace(/\\/g, '/')
  while (s.startsWith('./')) s = s.slice(2)
  s = s.replace(/\/+/g, '/').replace(/\/$/, '')
  if (s === '' || s === '.') return '.'
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return undefined
  if (s.split('/').some(part => part === '..')) return undefined
  return s
}

/** Two scopes overlap when equal or one is an ancestor of the other ('.' covers everything). */
export function scopesOverlap(a: string, b: string): boolean {
  const x = a.toLowerCase(), y = b.toLowerCase()
  if (x === '.' || y === '.') return true
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
}

/** 两个有重叠的范围里更具体的那个：一个包着另一个时取里面的；'.' 哪里都算，最不具体。 */
export function deeperScope(a: string, b: string): string {
  return a === '.' ? b : b === '.' ? a : a.length >= b.length ? a : b
}

export interface OverlapHit { thread: string; scope: string; other: string }

export function findOverlaps(
  scopes: readonly string[],
  others: ReadonlyArray<{ name: string; writeScopes: readonly string[] }>,
): OverlapHit[] {
  const hits: OverlapHit[] = []
  for (const other of others) {
    for (const mine of scopes) {
      for (const theirs of other.writeScopes) {
        if (scopesOverlap(mine, theirs)) hits.push({ thread: other.name, scope: mine, other: theirs })
      }
    }
  }
  return hits
}

/** Is `child` the same as or inside `parent`? Case-insensitive on Windows. */
export function isInside(parent: string, child: string, win32 = process.platform === 'win32'): boolean {
  const p = win32 ? resolve(parent).toLowerCase() : resolve(parent)
  const c = win32 ? resolve(child).toLowerCase() : resolve(child)
  const rel = relative(p, c)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Parse "git version 2.55.0.windows.3" → [2, 55, 0]. */
export function parseGitVersion(text: string): [number, number, number] | undefined {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text)
  if (!m) return undefined
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
}

export function versionAtLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    const a = v[i] ?? 0, b = min[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** Compare `git config --local --list` outputs line by line (exact, order-sensitive). */
export function configDiff(baseline: string, current: string): string[] {
  const a = baseline.split(/\r?\n/).filter(Boolean)
  const b = current.split(/\r?\n/).filter(Boolean)
  const out: string[] = []
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) {
      if (a[i] !== undefined) out.push(`- ${a[i]}`)
      if (b[i] !== undefined) out.push(`+ ${b[i]}`)
    }
  }
  return out
}

/** 变成能放心当文件夹名 / 包名用的样子：换掉 Windows 不允许的字符，和 PowerShell 双引号里会被展开的 $ 和反引号。 */
export function safeFileName(name: string, fallback = 'project'): string {
  const clean = name.replace(/[<>:"/\\|?*$`\u0000-\u001f]/g, '_').trim().slice(0, 60).replace(/[. ]+$/g, '')
  return clean || fallback
}

const pad = (n: number) => String(n).padStart(2, '0')
/** Local "YYYY-MM-DD". */
export function dayOf(date = new Date()): string { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` }
/** Local "YYYY-MM-DD HH:mm". */
export function stamp(date = new Date()): string { return `${dayOf(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}` }

/** Entries of `git ls-files -s -z` whose mode is 160000 (gitlinks = nested repositories). */
export function gitlinkPaths(lsFilesZ: string): string[] {
  const out: string[] = []
  for (const entry of lsFilesZ.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    const meta = tab >= 0 ? entry.slice(0, tab) : entry
    if (meta.startsWith('160000 ')) out.push(entry.slice(tab + 1))
  }
  return out
}

/** 请他自己打的那半句，说给模型、再由它转告他。只这一份（suggest.ts、service.ts、kid-permit.ts 都要用，所以放这里）。 */
export const TYPE_IT = '这件事要他在输入框里自己打：换个说法，或者多打一个字（比如加个“吧”）都行；一个字不改、再发一遍还是不算'
