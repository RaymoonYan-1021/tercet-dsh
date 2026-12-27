import { describe, expect, it } from 'vitest'
import {
  checkThreadName, configDiff, deeperScope, findOverlaps, foldersOf, gitlinkPaths, isInside, mainFolderIs, normalizeScope,
  parseGitVersion, scopesOverlap, versionAtLeast,
} from './util.js'

describe('工作区的文件夹（新旧两版 DSH）', () => {
  const dir = (path: string) => ({ kind: 'dir', path }), now = { environments: { get: (id: string) => id === 'e1' ? { resources: [dir('D:\\主'), { kind: '别的' }, dir('D:\\副')] } : undefined } }
  it('0.3 和更早：工作区上只有一个 path', () => {
    expect(foldersOf({}, { path: 'D:\\主' })).toEqual(['D:\\主'])
    expect(mainFolderIs({}, { path: 'D:\\主' }, f => f === 'D:\\主')).toBe(true)
  })
  it('0.4：在它的环境里，头一个是主文件夹；不是文件夹的不算', () => {
    expect(foldersOf(now, { defaultEnvironmentId: 'e1' })).toEqual(['D:\\主', 'D:\\副'])
    expect(['D:\\主', 'D:\\副'].map(x => mainFolderIs(now, { defaultEnvironmentId: 'e1' }, f => f === x))).toEqual([true, false])
  })
  it('读不出来的是空的，怎么比都不是', () => {
    for (const w of [{}, { defaultEnvironmentId: '没有' }]) expect([foldersOf(now, w), foldersOf({}, w), mainFolderIs(now, w, () => true)]).toEqual([[], [], false])
  })
})

describe('thread names', () => {
  it('accepts short lowercase names', () => {
    expect(checkThreadName('fix-export')).toBeUndefined()
    expect(checkThreadName('a')).toBeUndefined()
  })
  it('rejects bad names and lead', () => {
    expect(checkThreadName('Fix')).toBeDefined()
    expect(checkThreadName('1abc')).toBeDefined()
    expect(checkThreadName('a_b')).toBeDefined()
    expect(checkThreadName('a'.repeat(33))).toBeDefined()
    expect(checkThreadName('lead')).toBeDefined()
  })
})

describe('write scopes', () => {
  it('normalises', () => {
    expect(normalizeScope('src\\export\\')).toBe('src/export')
    expect(normalizeScope('./src//a/')).toBe('src/a')
    expect(normalizeScope('.')).toBe('.')
    expect(normalizeScope('')).toBe('.')
  })
  it('rejects escapes and absolute paths', () => {
    expect(normalizeScope('../x')).toBeUndefined()
    expect(normalizeScope('a/../b')).toBeUndefined()
    expect(normalizeScope('C:/x')).toBeUndefined()
    expect(normalizeScope('/x')).toBeUndefined()
  })
  it('detects overlap by equality or ancestry, not by prefix', () => {
    expect(scopesOverlap('src', 'src/a')).toBe(true)
    expect(scopesOverlap('src/a', 'src')).toBe(true)
    expect(scopesOverlap('src/a', 'src/a')).toBe(true)
    expect(scopesOverlap('src/a', 'src/ab')).toBe(false)
    expect(scopesOverlap('.', 'docs')).toBe(true)
    expect(scopesOverlap('Src', 'src/x')).toBe(true)
  })
  it('lists overlaps against other threads', () => {
    const hits = findOverlaps(['src/a', 'docs'], [{ name: 'one', writeScopes: ['src'] }, { name: 'two', writeScopes: ['tools'] }])
    expect(hits).toEqual([{ thread: 'one', scope: 'src/a', other: 'src' }])
  })
  it('names the more specific of two overlapping scopes', () => {
    expect([deeperScope('src', 'src/a.ts'), deeperScope('src/a.ts', 'src'), deeperScope('.', 'docs'), deeperScope('docs', '.'), deeperScope('.', '.'), deeperScope('src', 'src')]).toEqual(['src/a.ts', 'src/a.ts', 'docs', 'docs', '.', 'src'])
  })
})

describe('paths', () => {
  it('isInside is case-insensitive on win32', () => {
    expect(isInside('C:\\Work\\Repo', 'c:\\work\\repo\\.agents\\x', true)).toBe(true)
    expect(isInside('C:\\Work\\Repo', 'C:\\Work\\Repo2', true)).toBe(false)
    expect(isInside('C:\\Work\\Repo', 'C:\\Work', true)).toBe(false)
  })
})

describe('git helpers', () => {
  it('parses versions', () => {
    expect(parseGitVersion('git version 2.55.0.windows.3')).toEqual([2, 55, 0])
    expect(versionAtLeast([2, 55, 0], [2, 43, 0])).toBe(true)
    expect(versionAtLeast([2, 42, 9], [2, 43, 0])).toBe(false)
    expect(versionAtLeast([2, 43, 0], [2, 43, 0])).toBe(true)
  })
  it('diffs config listings line by line', () => {
    expect(configDiff('a=1\nb=2\n', 'a=1\nb=2\n')).toEqual([])
    expect(configDiff('a=1\nb=2\n', 'a=1\nb=2\nalias.x=y\n')).toEqual(['+ alias.x=y'])
    expect(configDiff('a=1\nb=2\n', 'a=1\n')).toEqual(['- b=2'])
  })
  it('finds gitlinks in ls-files -s -z output', () => {
    const z = ['100644 abc 0\tsrc/a.cs', '160000 def 0\tvendor/lib', '100755 123 0\t中文 名.txt', ''].join('\x00')
    expect(gitlinkPaths(z)).toEqual(['vendor/lib'])
  })
})
