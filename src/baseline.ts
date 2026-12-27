/**
 * 项目文件夹从上次同步到现在动过没有。只看大小和时间，不跑 git：没动过就不用同步，开工前核对一次几乎不花时间。
 * 有一点拿不准就当成动过，去完整同步一次。
 */
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

/** 路径（相对项目文件夹，斜杠）→ 大小和时间；空串 = 同步时正好在变，下次一定重新同步。 */
export interface Snapshot { files: Map<string, string>; dirs: Map<string, string> }

const NEVER = new Set(['.git', '.agents', '.tercet-dsh'])
/** 通常不进版本库又很大的目录：里面有文件就不往里走（有进了版本库的文件时，照样会看）。 */
const HEAVY = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'target', '.vs', '.idea', '.venv', 'venv', '__pycache__'])

async function each<T>(items: Iterable<T>, fn: (item: T) => Promise<boolean | void>): Promise<boolean> {
  const it = items[Symbol.iterator]()
  let good = true
  await Promise.all(Array.from({ length: 48 }, async () => {
    for (let n = it.next(); good && !n.done; n = it.next()) if (await fn(n.value) === false) good = false
  }))
  return good
}
const fileMark = (s: { size: number; mtimeMs: number; ctimeMs: number }) => `${s.size}:${s.mtimeMs}:${s.ctimeMs}`

/** 记下现在的样子。since：这次同步开始读文件的时间，在那之后动过的一律算没看准。 */
export async function takeSnapshot(folder: string, tracked: readonly string[], since: number): Promise<Snapshot> {
  const files = new Map<string, string>(), dirs = new Map<string, string>(), wanted = new Set<string>([''])
  for (const path of tracked) for (let d = dirname(path); d !== '.' && d !== '/' && !wanted.has(d); d = dirname(d)) wanted.add(d)
  await each(tracked, async (path) => {
    const s = await fs.lstat(join(folder, path)).catch(() => undefined)
    files.set(path, s && s.mtimeMs < since && s.ctimeMs < since ? fileMark(s) : '')
  })
  // 目录里多了、少了东西，目录自己的时间会变；还没有文件进版本库的空目录也要看着
  let round = [...wanted]
  const heavy = new Set<string>() // 大目录里面的目录
  while (round.length) {
    const next: string[] = []
    await each(round, async (dir) => {
      const s = await fs.lstat(join(folder, dir)).catch(() => undefined)
      dirs.set(dir, s && s.mtimeMs < since ? String(s.mtimeMs) : '')
      const name = dir.slice(dir.lastIndexOf('/') + 1).toLowerCase()
      if (!s) return
      const inside = await fs.readdir(join(folder, dir), { withFileTypes: true }).catch(() => []), big = !wanted.has(dir) && (heavy.has(dir) || HEAVY.has(name))
      // 刚同步过，里面有文件却没进版本库，说明被忽略规则挡住了：不往里看。是空的才接着看
      if (big && inside.some(e => !e.isDirectory())) return
      for (const e of inside) {
        const path = dir ? `${dir}/${e.name}` : e.name
        if (big) heavy.add(path)
        if (e.isDirectory() && !(dir === '' && NEVER.has(e.name.toLowerCase())) && e.name !== '.git' && !wanted.has(path)) next.push(path)
      }
    })
    round = next
  }
  return { files, dirs }
}

/** 和记下的一模一样吗。 */
export async function sameAs(folder: string, snap: Snapshot): Promise<boolean> {
  const dirs = await each(snap.dirs, async ([path, mark]) => mark !== '' && String((await fs.lstat(join(folder, path)).catch(() => undefined))?.mtimeMs) === mark)
  if (!dirs) return false
  return each(snap.files, async ([path, mark]) => {
    if (!mark) return false
    const s = await fs.lstat(join(folder, path)).catch(() => undefined)
    return Boolean(s) && fileMark(s!) === mark
  })
}

export interface Change { type: string; path: string }

/** 几次变化叠在一起：加了又删等于没变，删了又加算改过。 */
export function addChanges(before: readonly Change[], now: readonly Change[]): Change[] {
  const all = new Map(before.map(c => [c.path, c.type[0]]))
  for (const { path, type } of now) {
    const was = all.get(path), is = type[0]
    if (was === 'A' && is === 'D') all.delete(path)
    else all.set(path, was === 'D' && is === 'A' ? 'M' : was === 'A' ? 'A' : is)
  }
  return [...all].map(([path, type]) => ({ path, type }))
}

/** 告诉分支：和它上次看到的相比，项目里变了什么。 */
export function changedText(changes: readonly Change[]): string {
  if (!changes.length) return ''
  const list = (kind: string, word: string) => {
    const paths = changes.filter(c => (c.type[0] === 'A' || c.type[0] === 'D' ? c.type[0] : 'M') === kind).map(c => c.path)
    return paths.length ? `${word}：${paths.slice(0, 15).join('、')}${paths.length > 15 ? ` 等 ${paths.length} 个` : ''}` : ''
  }
  return ['（插件提示，不是用户说的）开工前已经核对过最新基线：你的副本现在就是用户项目最新的样子，加上你还没写回的改动。和你上次看到的相比，用户的项目里：',
    ...[list('D', '- 没有了'), list('A', '- 新增了'), list('M', '- 改过了')].filter(Boolean),
    '以现在的文件为准。已经没有了的，是用户自己删的：不要再提，不要问要不要覆盖，也不要自己恢复。'].join('\n')
}

export const clashText = (files: readonly string[]) => [
  `（插件提示，不是用户说的）开工前核对了最新基线：你还没写回的改动，和用户自己在项目里的改动撞在这 ${files.length} 个文件上，插件没有替你合：`,
  ...files.slice(0, 20).map(f => '- ' + f),
  '要改文件的话，先调用 thread_merge_main 合好，再动手。只是回答问题就不用。',
].join('\n')
