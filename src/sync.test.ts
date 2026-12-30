/**
 * Project setup and sync against real git, outside DSH (commands unconfined).
 * Covers stage-2 acceptance: Chinese file names and CRLF bytes survive, ignored
 * files stay out, nested repositories stop the sync, the live folder is never
 * written, a dirty work repo or changed git config stops the sync.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { allocateWorkRepo, countFiles, refuseProjectFolder, repoGone, setWorkRoot, ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = {
  defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high',
  budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false,
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  walk(dir)
  return out
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })

let root: string, live: string, work: string, downloads: string, host: FakeHost, service: ThreadsService

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tercet-dsh-'))
  live = join(root, 'live'); work = join(root, 'work'); downloads = join(root, 'dl')
  for (const d of [live, work, downloads]) mkdirSync(d)
  mkdirSync(join(live, '中文 目录 [x]'))
  writeFileSync(join(live, '中文 目录 [x]', '名字 有空格.txt'), '内容\n')
  writeFileSync(join(live, 'crlf.txt'), Buffer.from('a\r\nb\r\n'))
  writeFileSync(join(live, '.gitignore'), 'obj/\n')
  mkdirSync(join(live, 'obj'))
  writeFileSync(join(live, 'obj', 'ignored.txt'), 'x')
  writeFileSync(join(live, '.gitattributes'), '* text=auto eol=lf\n') // must be overridden by info/attributes
  host = fakeHost(work)
  service = new ThreadsService(host.ctx, config, host.projects, host.threads)
})

afterEach(() => { setWorkRoot(undefined); rmSync(root, { recursive: true, force: true }) })

describe('project init + sync', () => {
  it('creates main with an exact copy of the live folder and never writes the live folder', async () => {
    const before = snapshot(live)
    const { project, files } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)
    expect(snapshot(live)).toEqual(before)
    expect(files).toBe(4) // crlf.txt, .gitignore, .gitattributes, 中文 文件
    expect(git(work, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main')
    expect(git(work, 'log', '--format=%s').trim()).toMatch(/^同步：/)
    expect(readFileSync(join(work, 'crlf.txt'))).toEqual(Buffer.from('a\r\nb\r\n'))
    expect(readFileSync(join(work, '中文 目录 [x]', '名字 有空格.txt'), 'utf8')).toBe('内容\n')
    expect(() => statSync(join(work, 'obj', 'ignored.txt'))).toThrow()
    expect(readFileSync(join(work, '.agents', 'worktrees', '.gitignore'), 'utf8')).toBe('*\n')
    expect(project.gitConfigBaseline).toContain('user.name=tercet-dsh')
  })

  it('commits only when the live folder changed', async () => {
    const { project } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)
    const same = await service.syncMain(project)
    expect(same.committed).toBe(false)
    writeFileSync(join(live, 'new.txt'), 'n')
    const changed = await service.syncMain(project)
    expect(changed.committed).toBe(true)
    expect(readFileSync(join(work, 'new.txt'), 'utf8')).toBe('n')
    rmSync(join(live, 'new.txt'))
    const removed = await service.syncMain(project)
    expect(removed.committed).toBe(true)
    expect(() => statSync(join(work, 'new.txt'))).toThrow()
    expect((await service.syncMain(project)).committed).toBe(false)
  })

  it('stops on a nested repository and undoes the staging', async () => {
    const { project } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)
    mkdirSync(join(live, 'vendor', 'lib'), { recursive: true })
    git(join(live, 'vendor', 'lib'), 'init', '-q')
    writeFileSync(join(live, 'vendor', 'lib', 'f.txt'), 'x')
    git(join(live, 'vendor', 'lib'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.')
    git(join(live, 'vendor', 'lib'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')
    await expect(service.syncMain(project)).rejects.toThrow(/vendor\/lib/)
    expect(git(work, 'diff', '--cached', '--name-only').trim()).toBe('')
  })

  it('stops when the work repo root was modified', async () => {
    const { project } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)
    writeFileSync(join(work, 'crlf.txt'), 'tampered')
    await expect(service.syncMain(project)).rejects.toThrow(/被改动过/)
  })

  it('stops when local git config changed (e.g. an alias was added)', async () => {
    const { project } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)
    appendFileSync(join(work, '.git', 'config'), '[alias]\n\tx = status\n')
    await expect(service.syncMain(project)).rejects.toThrow(/alias\.x=status/)
  })

  it('新会话选的文件夹本身就是项目：工作仓库放在项目文件夹外面（DSH 数据目录下），项目文件夹一个文件都不多', async () => {
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(root, 'dsh-home')
    try {
      const proj = join(root, 'proj')
      mkdirSync(join(proj, 'src'), { recursive: true })
      writeFileSync(join(proj, 'src', 'a.cs'), 'class A {}\n')
      mkdirSync(join(proj, '.agents'))
      writeFileSync(join(proj, '.agents', 'note.md'), 'dsh own')
      setWorkRoot(join(root, 'dsh-home', 'tercet-dsh-work'))
      const h2 = fakeHost(proj)
      const s2 = new ThreadsService(h2.ctx, config, h2.projects, h2.threads)
      const before = snapshot(proj)
      const { project, files } = await s2.initProject(h2.agent, { downloadsDir: downloads }, new AbortController().signal)
      expect(project.liveFolder.toLowerCase()).toBe(proj.toLowerCase())
      // 工作仓库目录名 = 项目名 + 项目文件夹完整路径的短哈希（两个同名文件夹也不会撞）
      expect(project.workRepo.toLowerCase()).toMatch(new RegExp('^' + join(root, 'dsh-home', 'tercet-dsh-work', 'proj').toLowerCase().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + '-[0-9a-f]{8}$'))
      expect(files).toBe(1)
      expect(snapshot(proj)).toEqual(before) // 项目文件夹：一个字节都没变，也没多出任何东西
      expect(readFileSync(join(project.workRepo, 'src', 'a.cs'), 'utf8')).toBe('class A {}\n')
      writeFileSync(join(proj, 'src', 'b.cs'), 'class B {}\n')
      const r = await s2.syncMain(project)
      expect(r.committed).toBe(true)
      expect(r.files).toBe(2)
      expect(git(project.workRepo, 'ls-files').split('\n').filter(Boolean).sort()).toEqual(['src/a.cs', 'src/b.cs'])
      // 本包跑 git 的可写范围只有工作仓库
      expect(s2.policyFor(project).workspaceRoot.toLowerCase()).toBe(project.workRepo.toLowerCase())
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
    }
  })

  it('不能当项目的文件夹直接拒绝；重名的工作仓库加序号；数文件不进 .git、不顺着链接走', async () => {
    const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } as NodeJS.ProcessEnv
    const home = 'C:\\Users\\u'
    for (const bad of ['C:\\', 'D:', home, home + '\\Desktop', home + '\\Downloads', home + '\\Documents', home + '\\Documents\\deepseek-harness\\default-workspace', 'C:\\Windows\\System32', 'C:\\Program Files\\App', home + '\\AppData\\Roaming']) {
      expect(refuseProjectFolder(bad, env, home), bad).not.toBe('')
    }
    for (const ok of [home + '\\Desktop\\猫和老鼠', 'E:\\Snaplate', home + '\\Documents\\项目A']) {
      expect(refuseProjectFolder(ok, env, home), ok).toBe('')
    }
    const wr = join(root, 'wr')
    mkdirSync(wr, { recursive: true })
    // 两个名字一样的文件夹（不同路径）：工作仓库不同
    const a = allocateWorkRepo('猫和老鼠', 'C:\\a\\猫和老鼠', wr)
    const b = allocateWorkRepo('猫和老鼠', 'C:\\b\\猫和老鼠', wr)
    expect(a).not.toBe(b)
    expect(a).toMatch(/猫和老鼠-[0-9a-f]{8}$/)
    expect(allocateWorkRepo('猫和老鼠', 'C:\\a\\猫和老鼠', wr)).toBe(a) // 同一个文件夹再算一次还是同一个名字
    // 同一个名字算两遍、目录已存在但有内容：加序号，不覆盖
    mkdirSync(a, { recursive: true })
    writeFileSync(join(a, 'x'), 'x')
    expect(allocateWorkRepo('猫和老鼠', 'C:\\a\\猫和老鼠', wr)).toBe(a + '-2')
    // 这一次运行里拿走过的名字不再用：DSH 不会给原处新建的那个再开一次写权限
    repoGone(b); expect(allocateWorkRepo('猫和老鼠', 'C:\\b\\猫和老鼠', wr)).toBe(b + '-2')
    expect(allocateWorkRepo('a:b?c', 'C:\\x', wr)).toMatch(/^.*a_b_c-[0-9a-f]{8}$/)
    const big = join(root, 'big')
    mkdirSync(join(big, '.git'), { recursive: true })
    for (let i = 0; i < 5; i++) writeFileSync(join(big, `f${i}.txt`), '')
    for (let i = 0; i < 50; i++) writeFileSync(join(big, '.git', `o${i}`), '')
    if (process.platform === 'win32') execFileSync('cmd', ['/c', 'mklink', '/J', join(big, 'link'), live])
    expect(countFiles(big, 100)).toBe(5)
    expect(countFiles(big, 3)).toBe(4) // 数到上限 +1 就停
  })
  it('refuses a non-empty work repo, nested folders, and a non workspace-write coordinator', async () => {
    writeFileSync(join(work, 'stray.txt'), 'x')
    await expect(service.initProject(host.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)).rejects.toThrow(/已经有文件/)
    rmSync(join(work, 'stray.txt'))
    await expect(service.initProject(host.agent, { liveFolder: join(work, '..'), downloadsDir: downloads }, new AbortController().signal)).rejects.toThrow(/互相包含/)
    const ro = fakeHost(work, 'danger-full-access')
    const s2 = new ThreadsService(ro.ctx, config, ro.projects, ro.threads)
    await expect(s2.initProject(ro.agent, { liveFolder: live, downloadsDir: downloads }, new AbortController().signal)).rejects.toThrow(/workspace-write/)
  })
})
