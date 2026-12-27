import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { decideForCoordinator, decideForThread } from './guard.js'
import type { ThreadProject, ThreadRecord } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-guard-'))
const work = join(root, 'work'); const wt = join(work, '.agents', 'worktrees', 'thread', 'a'); const live = join(root, 'Live Folder')
mkdirSync(wt, { recursive: true }); mkdirSync(live)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const project = { liveFolder: live, downloadsDir: join(root, 'Downloads'), workRepo: work } as ThreadProject
const thread = { worktreePath: wt, name: 'a' } as ThreadRecord
const input = (toolName: string, args: Record<string, unknown>, cwd = wt) => ({ toolName, args, cwd, win32: true })

describe('写入守门', () => {
  it('写文件只能写自己的副本', () => {
    expect(decideForThread(thread, project, input('write', { file_path: join(wt, 'src', 'x.cs') }), true).kind).toBe('allow')
    expect(decideForThread(thread, project, input('edit', { file_path: 'src/x.cs' }), true).kind).toBe('allow')
    expect(decideForThread(thread, project, input('write', { file_path: join(work, 'README.md') }), true).kind).toBe('deny')
    expect(decideForThread(thread, project, input('write', { file_path: join(live, 'a.txt') }), true).kind).toBe('deny')
    expect(decideForThread(thread, project, input('write', { file_path: '..\\b\\x.txt' }), true).kind).toBe('deny')
    expect(decideForThread(thread, project, input('write', { file_path: join(wt, '.git', 'config') }), true).kind).toBe('deny')
    expect(decideForThread(thread, project, input('write', { file_path: join(wt.toUpperCase(), 'ok.txt') }), true).kind).toBe('allow')
  })
  it('副本没建好、认不出分支时一律拒绝写入', () => {
    expect(decideForThread({ ...thread, worktreePath: undefined }, project, input('write', { file_path: 'x' }), true).kind).toBe('deny')
    expect(decideForThread(undefined, undefined, input('pwsh', { command: 'ls' }), true).kind).toBe('deny')
    expect(decideForThread(undefined, undefined, input('read', { file_path: 'x' }), true).kind).toBe('allow')
  })
  it('切目录的工具一律拒绝', () => {
    expect(decideForThread(thread, project, input('working_directory', { cd: 'C:\\' }), true).kind).toBe('deny')
    expect(decideForThread(thread, project, input('create_worktree', {}), true).kind).toBe('deny')
    expect(decideForCoordinator(input('working_directory', {})).kind).toBe('deny')
    expect(decideForCoordinator(input('thread_list', {})).kind).toBe('allow')
  })
  it('DSH 0.3 改了名的切副本工具、操作桌面、碰用户文件夹的外部工具都拦', () => {
    for (const name of ['enter_worktree', 'exit_worktree', 'cua_run_code']) expect(decideForThread(thread, project, input(name, {}), true).kind, name).toBe('deny')
    expect(decideForCoordinator(input('exit_worktree', {})).kind).toBe('deny')
    const touch = input('mcp__files__write_file', { path: join(live, 'a.txt'), content: 'x' })
    expect(decideForThread(thread, project, touch, true).kind).toBe('deny')
    expect(decideForCoordinator(touch, project).kind).toBe('deny')
    expect(decideForThread(thread, project, input('mcp__docs__search', { q: 'x' }), true).kind).toBe('allow')
    expect(decideForThread(thread, project, input('mcp__files__read', { path: join(wt, 'a.txt') }), true).kind).toBe('allow')
  })
  it('命令里的明显越界写法被拒绝', () => {
    for (const command of [
      'git push origin x', 'git remote add o u', 'git checkout main', 'git switch main', 'git branch -D x', 'git branch -f main HEAD',
      'git update-ref refs/heads/main HEAD', 'git worktree add ../x', 'git config core.hooksPath x', 'git -C ..\\.. status',
      'git --git-dir=..\\.git log', 'git --work-tree=C:\\x add -A', 'Set-Content .git\\hooks\\pre-commit x',
      `Copy-Item a "${live}\\a"`, `cat ${live.replace(/\\/g, '/')}/x`, `Remove-Item "${project.downloadsDir.toLowerCase()}\\x"`,
    ]) {
      expect(decideForThread(thread, project, input('pwsh', { command }), true).kind, command).toBe('deny')
    }
    for (const command of ['git status', 'git add -A', 'git commit -m "fix main menu"', 'dotnet build -c Release', 'git log --oneline -3']) {
      expect(decideForThread(thread, project, input('pwsh', { command }), true).kind, command).toBe('allow')
    }
  })
  it('工作仓库在项目文件夹里面时：命令里出现自己副本的路径照常允许，项目文件夹本身仍然拦', () => {
    const embeddedLive = join(root, 'Proj')
    const embeddedWork = join(embeddedLive, '.tercet-dsh', 'work')
    const ewt = join(embeddedWork, '.agents', 'worktrees', 'thread', 'a')
    mkdirSync(ewt, { recursive: true })
    const p2 = { liveFolder: embeddedLive, workRepo: embeddedWork, downloadsDir: join(root, 'Downloads') } as ThreadProject
    const t2 = { worktreePath: ewt, name: 'a' } as ThreadRecord
    expect(decideForThread(t2, p2, input('pwsh', { command: `Get-Content "${ewt}\\README.md"` }, ewt), true).kind).toBe('allow')
    expect(decideForThread(t2, p2, input('pwsh', { command: `Set-Content "${embeddedLive}\\README.md" x` }, ewt), true).kind).toBe('deny')
    expect(decideForThread(t2, p2, input('write', { file_path: join(embeddedLive, 'README.md') }, ewt), true).kind).toBe('deny')
    expect(decideForThread(t2, p2, input('write', { file_path: join(ewt, 'README.md') }, ewt), true).kind).toBe('allow')
  })
  it('直接改模式也不能自己写项目文件夹（写回由本包出包后自动检查再写）', () => {
    const embeddedLive = join(root, 'Direct')
    const embeddedWork = join(embeddedLive, '.tercet-dsh', 'work')
    const ewt = join(embeddedWork, '.agents', 'worktrees', 'thread', 'd')
    mkdirSync(ewt, { recursive: true })
    const p3 = { liveFolder: embeddedLive, workRepo: embeddedWork, downloadsDir: join(root, 'Downloads') } as ThreadProject
    const plain = { worktreePath: ewt, name: 'd' } as ThreadRecord
    const direct = { ...plain, direct: true } as ThreadRecord
    expect(decideForThread(plain, p3, input('write', { file_path: join(embeddedLive, '20260101.docx') }, ewt), true).kind).toBe('deny')
    expect(decideForThread(direct, p3, input('write', { file_path: join(embeddedLive, '20260101.docx') }, ewt), true).kind).toBe('deny')
    expect(decideForThread(direct, p3, input('write', { file_path: join(embeddedLive, '.tercet-dsh', 'x') }, ewt), true).kind).toBe('deny')
    expect(decideForThread(direct, p3, input('write', { file_path: join(root, 'elsewhere.txt') }, ewt), true).kind).toBe('deny')
    expect(decideForThread(direct, p3, input('write', { file_path: join(ewt, 'A-ok.txt') }, ewt), true).kind).toBe('allow')
    expect(decideForThread(direct, p3, input('pwsh', { command: `Get-ChildItem "${embeddedLive}"` }, ewt), true).kind).toBe('deny')
    expect(decideForThread(plain, p3, input('pwsh', { command: `Get-ChildItem "${embeddedLive}"` }, ewt), true).kind).toBe('deny')
  })
  it('不许往电脑上装东西', () => {
    for (const command of ['winget install Git.Git', 'npm install -g typescript', 'pip install requests', 'dotnet tool install -g dotnet-ef', 'dotnet workload install maui', 'Install-Module PSReadLine', 'choco install nodejs']) {
      expect(decideForThread(thread, project, input('pwsh', { command }), true).kind, command).toBe('deny')
    }
    for (const command of ['npm install', 'dotnet restore', 'dotnet build', 'pip install -t .\\vendor requests', 'npm run build']) {
      expect(decideForThread(thread, project, input('pwsh', { command }), true).kind, command).toBe('allow')
    }
  })
  it('未隔离阶段不拦写入（阶段 2 行为）', () => {
    expect(decideForThread(thread, project, input('write', { file_path: join(work, 'x') }), false).kind).toBe('allow')
  })
})
