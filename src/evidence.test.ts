/** 自动删东西之前从盘上看的凭据：造的都是“登记这么写、盘上其实那样”的情形，仓库是真的 git 建的。 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changedSince, strangersIn, Unclear, workIn } from './evidence.js'

let root: string, repo: string
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_DEFAULT_REF_FORMAT: 'files' } }).trim()
const put = (path: string, body = 'x') => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), body) }
/** 备到最后一步、登记里那一笔还没拿掉就断了的样子 */
const made = () => { git('init', '-q', '-b', 'main'); put('.agents/worktrees/.gitignore', '*\n'); put('a.txt'); git('add', 'a.txt'); git('commit', '-qm', '同步') }
const objectOf = (sha: string) => join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2))

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-evidence-')); repo = join(root, 'repo'); mkdirSync(repo) })
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

describe('工作仓库里有没有不能清掉的东西', () => {
  it('确实是备到一半断了的，哪一步断的都算没有：空的、只有文件、刚 init、正记文件、提交完了、清到一半', () => {
    expect(workIn(join(repo, '没有这个'))).toEqual([]); expect(workIn(repo)).toEqual([])
    put('d/抄了一半.txt'); expect(workIn(repo)).toEqual([])
    git('init', '-q', '-b', 'main'); put('.agents/worktrees/.gitignore', '*\n'); expect(workIn(repo)).toEqual([])
    git('add', '-A'); put('.git/index.lock'); put('.git/refs/heads/main.lock'); expect(workIn(repo)).toEqual([])
    rmSync(join(repo, '.git', 'index.lock')); rmSync(join(repo, '.git', 'refs', 'heads', 'main.lock')); git('commit', '-qm', '同步'); expect(workIn(repo)).toEqual([])
    // 断电：主线记下了，提交那个文件却是空的。流水账从头记着、只有一笔，说得准只有起始那一次
    const at = objectOf(git('rev-parse', 'HEAD')); chmodSync(at, 0o666); truncateSync(at, 0); expect(workIn(repo)).toEqual([])
    // 流水账那一本也没写上：还有一本记着的说得清就行；再往后整理过根目录（reset），还是同一个提交
    rmSync(join(repo, '.git', 'logs', 'refs', 'heads', 'main')); expect(workIn(repo)).toEqual([])
    const one = readFileSync(join(repo, '.git', 'logs', 'HEAD'), 'utf8'), sha = one.split(' ')[1]!; writeFileSync(join(repo, '.git', 'logs', 'HEAD'), one + `${sha} ${sha} t <t@t> 1 +0800\treset: moving to HEAD\n`); expect(workIn(repo)).toEqual([])
    // 清到一半：主线那一笔最先删，别的删到哪都认得出
    rmSync(join(repo, '.git', 'refs', 'heads', 'main')); rmSync(join(repo, '.git', 'objects'), { recursive: true, force: true }); rmSync(join(repo, '.git', 'HEAD')); expect(workIn(repo)).toEqual([])
  })
  it('有分支、有副本、主线又往前走过：任何一样都算有，哪怕别的都没了', () => {
    const seen = (what: string) => { const got = workIn(repo); expect(got.join('；')).toContain(what); return got }
    made(); git('branch', 'thread/branch-1'); expect(seen('主线以外的 git 分支：heads/thread/branch-1')).toHaveLength(1)
    // 分支名打进一个文件里（git 整理过）
    git('pack-refs', '--all'); expect(existsSync(join(repo, '.git', 'refs', 'heads', 'thread', 'branch-1'))).toBe(false); seen('heads/thread/branch-1')
    // 分支名都没了，流水账还在
    rmSync(join(repo, '.git', 'packed-refs')); seen('heads/thread/branch-1')
    rmSync(join(repo, '.git'), { recursive: true, force: true }); expect(workIn(repo)).toEqual([])
    put('.agents/worktrees/thread/branch-1/成果.txt'); expect(seen('副本文件夹里有东西：thread/branch-1')).toHaveLength(1)
    rmSync(join(repo, '.agents', 'worktrees', 'thread'), { recursive: true }); mkdirSync(join(repo, '.agents', 'worktrees', 'thread', 'branch-1'), { recursive: true }); expect(workIn(repo)).toEqual([]) // 空文件夹里没有东西
    put('.agents/worktrees/_aside/branch-1-1/成果.txt'); seen('_aside/branch-1-1')
  })
  it('登记过的副本；存下来的样子；主线上第二次提交；git 整理过、看不清的', () => {
    made(); git('worktree', 'add', '-q', '--detach', '.agents/worktrees/thread/b'); rmSync(join(repo, '.agents', 'worktrees', 'thread'), { recursive: true, force: true }); expect(workIn(repo)).toEqual(['登记过的副本：b'])
    git('worktree', 'prune'); expect(workIn(repo)).toEqual([])
    git('update-ref', 'refs/tercet-dsh/saved/branch-1-20260101-0000', 'HEAD'); expect(workIn(repo)).toEqual(['主线以外的 git 分支：tercet-dsh/saved/branch-1-20260101-0000'])
    git('update-ref', '-d', 'refs/tercet-dsh/saved/branch-1-20260101-0000'); expect(workIn(repo)).toEqual([])
    git('gc', '-q'); expect(readdirSync(join(repo, '.git', 'objects')).sort()).toContain('pack'); expect(workIn(repo)).toEqual([]) // 整理过也只有起始那一次：流水账说得准
    put('a.txt', 'y'); git('commit', '-qam', '同步'); expect(workIn(repo)).toEqual(['主线上不止起始那一次提交'])
    git('gc', '-q'); expect(workIn(repo)).toEqual(['主线上不止起始那一次提交']) // 提交打进包里了，流水账说得清
  })
  it('看不清的另外说，不说成“有”，也不当成没有；读不了的照样往外抛', () => {
    made(); put('a.txt', 'y'); git('commit', '-qam', '同步'); git('gc', '-q'); rmSync(join(repo, '.git', 'logs'), { recursive: true }); expect(() => workIn(repo)).toThrow(Unclear)
    // 有别的凭据的，照“有”说
    git('branch', 'thread/b'); expect(workIn(repo)[0]).toContain('主线以外的 git 分支')
    rmSync(join(repo, '.git'), { recursive: true, force: true }); made(); writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), '\0'.repeat(41)); expect(() => workIn(repo)).toThrow(Unclear)
    mkdirSync(join(repo, '.git', 'packed-refs')); expect(() => workIn(repo)).toThrow(/EISDIR/)
  })
})

describe('副本里从那天起还有没有人写过文件', () => {
  it('新写的、改过的算，嵌在里面的也算；差几分钟的、.git、Office 和 Windows 自己放的不算；带着老时间拷进来的也算', async () => {
    const now = Date.now(), hour = 3600_000; put('a.txt'); put('.git', 'gitdir: x'); put('d/e/片子.mp4'); expect(await changedSince(repo, now)).toBe('')
    expect(await changedSince(repo, now - hour)).toMatch(/a\.txt|片子/); rmSync(join(repo, 'a.txt')); expect(await changedSince(repo, now - hour)).toBe('d/e/片子.mp4')
    utimesSync(join(repo, 'd', 'e', '片子.mp4'), new Date('2020-01-01'), new Date('2020-01-01')); if (process.platform === 'win32') expect(await changedSince(repo, now - hour), '放进来的时间是新的').toBe('d/e/片子.mp4')
    rmSync(join(repo, 'd'), { recursive: true }); put('~$报告.docx'); put('d/Thumbs.db'); expect(await changedSince(repo, now - hour)).toBe(''); await expect(changedSince(join(repo, '没有'), now)).rejects.toThrow()
  })
})

describe('解开的写回包里有没有他自己的东西', () => {
  it('包里带来的、原样没动的不算；多出来的、改过的、清单读不懂的都不许当成没有', async () => {
    const blob = (s: string) => createHash('sha1').update(`blob ${Buffer.byteLength(s)}\0${s}`).digest('hex')
    put('manifest.json', '\uFEFF' + JSON.stringify({ files: [{ path: 'src/甲.txt', type: 'M', newBlob: blob('新\n') }, { path: 'gone.txt', type: 'D' }] })); put('交付说明.md'); put('writeback.ps1'); put('files/src/甲.txt', '新\n'); expect(await strangersIn(repo)).toEqual([])
    put('files/gone.txt'); put('files/src/writeback.ps1'); expect((await strangersIn(repo)).sort()).toEqual(['files/gone.txt', 'files/src/writeback.ps1']); rmSync(join(repo, 'files', 'gone.txt')); rmSync(join(repo, 'files', 'src', 'writeback.ps1'))
    put('files/src/甲.txt', '他改的\n'); expect(await strangersIn(repo)).toEqual(['files/src/甲.txt']); put('manifest.json', '坏了'); await expect(strangersIn(repo)).rejects.toThrow()
  })
})
