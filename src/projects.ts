/**
 * 左栏「项目」页的后台：列出项目、检查一个文件夹能不能当项目、新建项目（已有文件夹 / 新建空文件夹 / 克隆仓库）、打开项目。
 * 新建可能要花时间（克隆），所以做成任务：界面先拿到任务号，再来问进度，也可以取消。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { log } from './log.js'
import { notifyOf, type ProjectNotify } from './notify.js'
import { countFiles, LARGE_FOLDER_FILES, refuseProjectFolder, UserFacingError, type ThreadsService } from './service.js'
import type { ThreadProject, ThreadRecord } from './types.js'
import { NO_GIT, safeFileName } from './util.js'

export type ProjectSource = 'folder' | 'new' | 'clone'

export interface GitInfo { branch?: string; remote?: string }

export interface ProjectCard {
  archived?: boolean
  paused?: boolean
  icon?: string
  iconColor?: string
  id: string
  name: string
  liveFolder: string
  workRepo: string
  coordinatorSessionId: string
  /** 项目文件夹还在不在 */
  exists: boolean
  /** 系统通知怎么弹（notify.ts） */
  notify: ProjectNotify
  git?: GitInfo
  /** 各分支的状态（界面用和右栏同一套规则归组计数）；unread 是在等用户、用户还没看过 */
  threads: Array<{ status: ThreadRecord['status']; running: boolean; unread?: true }>
  createdAt: string
  updatedAt: string
}

/** 去掉地址里的用户名和密码 / 令牌：只给人看是哪个仓库，不能把凭据带到界面上。 */
export function publicRemote(url: string): string {
  return url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
}

/** 看这个文件夹是不是 git 仓库、在哪个分支、远程是哪个（只读 .git 里的小文件，不启动 git）。 */
export function gitInfo(folder: string): GitInfo | undefined {
  try {
    let dir = join(folder, '.git')
    if (!existsSync(dir)) return undefined
    if (statSync(dir).isFile()) {
      const link = /^gitdir:\s*(.+)$/m.exec(readFileSync(dir, 'utf8'))?.[1]?.trim()
      if (!link) return undefined
      dir = isAbsolute(link) ? link : resolve(folder, link)
    }
    const head = readFileSync(join(dir, 'HEAD'), 'utf8').trim()
    const branch = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 8)
    let remote: string | undefined
    try {
      const config = readFileSync(join(dir, 'config'), 'utf8')
      const section = /\[remote "origin"\]([^[]*)/.exec(config)?.[1] ?? /\[remote "[^"]+"\]([^[]*)/.exec(config)?.[1]
      const url = section ? /^\s*url\s*=\s*(.+)$/m.exec(section)?.[1] : undefined
      if (url) remote = publicRemote(url)
    } catch { /* 副本（worktree）的配置在主仓库里，不显示远程也没关系 */ }
    return { branch, ...remote ? { remote } : {} }
  } catch { return undefined }
}

/** 用户填的仓库地址：支持 https / ssh / git@ / file 和 GitHub 的「用户/仓库」简写；其他写法一律不认。 */
export function parseRepoUrl(input: string): { url: string; name: string } | undefined {
  const raw = input.trim()
  if (!raw || /[\s\u0000-\u001f]/.test(raw)) return undefined
  const short = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(raw)
  const url = short ? `https://github.com/${short[1]}/${short[2]}.git` : raw
  if (!/^(https?:\/\/|ssh:\/\/|file:\/\/)[^-]/i.test(url) && !/^[A-Za-z0-9_.][A-Za-z0-9_.-]*@[A-Za-z0-9.-]+:[^-]/.test(url)) return undefined
  const last = url.replace(/[\\/]+$/, '').split(/[\\/:]/).pop()?.replace(/\.git$/i, '') ?? ''
  const name = safeFileName(last, '')
  return name && name !== '..' ? { url, name } : undefined
}

export function listProjects(service: ThreadsService): ProjectCard[] {
  return [...service.projects.entries()].map(([, p]) => {
    const threads = service.threadsOf(p.id)
    const exists = existsSync(p.liveFolder)
    const git = exists ? gitInfo(p.liveFolder) : undefined
    return {
      ...p.archived ? { archived: true } : {}, ...p.paused ? { paused: true } : {}, ...p.icon ? { icon: p.icon } : {}, ...p.iconColor ? { iconColor: p.iconColor } : {},
      id: p.id, name: p.name, liveFolder: p.liveFolder, workRepo: p.workRepo, coordinatorSessionId: p.coordinatorSessionId, exists, notify: notifyOf(p),
      ...git ? { git } : {},
      threads: threads.map(t => ({ status: t.status, ...t.stopped ? { stopped: t.stopped } : {}, ...t.unread ? { unread: true as const } : {}, running: service.liveAgent(t)?.status === 'running' })),
      createdAt: p.createdAt,
      updatedAt: threads.reduce((latest, t) => (t.updatedAt > latest ? t.updatedAt : latest), p.createdAt),
    }
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export interface FolderReport { ok: boolean; error?: string; name?: string; git?: GitInfo; large?: boolean; existing?: { id: string; name: string } }

/** 选好文件夹后立刻告诉用户：能不能用、是不是仓库、是不是已经有项目了。 */
export function inspectFolder(service: ThreadsService, input: string): FolderReport {
  const raw = input.trim()
  if (!raw || !isAbsolute(raw)) return { ok: false, error: '请选一个文件夹，或填完整路径（例如 D:\\我的项目）' }
  if (!existsSync(raw) || !statSync(raw).isDirectory()) return { ok: false, error: '这个文件夹不存在' }
  const folder = realpathSync.native(raw)
  const existing = service.projectOfFolder(folder)
  const git = gitInfo(folder)
  const base = { name: basename(folder), ...git ? { git } : {} }
  if (existing) return { ok: true, ...base, existing: { id: existing.id, name: existing.name } }
  const refusal = refuseProjectFolder(folder)
  if (refusal) return { ok: false, error: refusal }
  return { ok: true, ...base, ...countFiles(folder) > LARGE_FOLDER_FILES ? { large: true } : {} }
}

export interface CreateInput {
  source: ProjectSource
  /** source = folder：项目文件夹；new / clone：放在哪个文件夹下面 */
  path: string
  /** new / clone：新文件夹的名字（clone 不填就用仓库名） */
  folderName?: string
  /** clone：仓库地址 */
  url?: string
  /** 项目显示名，不填用文件夹名 */
  name?: string
  /** 想在这个项目里做什么（可不填）：变成项目目标 */
  goal?: string
  /** 用户已经同意把文件很多的文件夹建成项目 */
  confirmLarge?: boolean
}

export interface CreateJob {
  id: string
  phase: string
  state: 'running' | 'done' | 'failed'
  error?: string
  /** 需要用户再点一次确认（文件很多） */
  needsConfirm?: 'large'
  projectId?: string
  sessionId?: string
}

/** 克隆：用用户自己的 git 和凭据（和在终端里敲 git clone 一样），不弹终端提问；取消时结束进程。 */
function gitClone(url: string, dest: string, signal: AbortSignal, progress: (text: string) => void): Promise<void> {
  return new Promise((done, fail) => {
    const child = execFile('git', ['-c', 'protocol.ext.allow=never', 'clone', '--progress', '--', url, dest], {
      encoding: 'utf8', windowsHide: true, signal, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, _stdout, stderr) => {
      if (!error) { done(); return }
      if (signal.aborted) { fail(new UserFacingError('已取消')); return }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { fail(new UserFacingError(NO_GIT)); return }
      const why = String(stderr).split(/\r?\n/).filter(l => /fatal|error|denied|not found/i.test(l)).slice(-3).join('\n') || String(stderr).trim().slice(-300)
      fail(new UserFacingError(`克隆失败：${why.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1')}`))
    })
    // git 边做边说做到百分之几（Receiving objects:  45% …）：照抄数字，认不出就只写在做哪一步
    child.stderr?.on('data', (chunk: string) => {
      const last = [...String(chunk).matchAll(/(Receiving objects|Resolving deltas|Updating files):\s+(\d+)%/g)].at(-1)
      if (last) progress(`${last[1] === 'Receiving objects' ? '正在下载仓库' : last[1] === 'Resolving deltas' ? '下载好了，正在整理' : '正在放好文件'}… ${last[2]}%`)
    })
  })
}

function isEmptyDir(dir: string): boolean {
  try { return readdirSync(dir).length === 0 } catch { return false }
}

export class ProjectCreator {
  private jobs = new Map<string, { view: CreateJob; abort: AbortController; key: string }>()

  constructor(private readonly service: ThreadsService) {}

  job(id: string): CreateJob | undefined { return this.jobs.get(id)?.view }

  cancel(id: string): boolean {
    const job = this.jobs.get(id)
    if (!job || job.view.state !== 'running') return false
    job.abort.abort()
    return true
  }

  start(input: CreateInput): CreateJob {
    // 连点两下：第二下直接看第一下的进度。两个一起跑会抢同一个工作仓库
    const key = JSON.stringify([input.source, input.path.trim().toLowerCase(), (input.folderName ?? '').trim().toLowerCase()])
    const same = [...this.jobs.values()].find(j => j.key === key && j.view.state === 'running')
    if (same) return same.view
    const view: CreateJob = { id: randomUUID(), phase: '准备中…', state: 'running' }
    const abort = new AbortController()
    this.jobs.set(view.id, { view, abort, key })
    void this.run(input, view, abort.signal).then(
      (r) => { Object.assign(view, { state: 'done', phase: '建好了', projectId: r.projectId, sessionId: r.sessionId }) },
      (error: unknown) => {
        Object.assign(view, { state: 'failed', phase: '', error: abort.signal.aborted ? '已取消' : this.service.describeError(error) })
      },
    )
    // 只留最近的几个，界面早就读完旧的了
    for (const [id, job] of this.jobs) { if (this.jobs.size <= 20) break; if (job.view.state !== 'running') this.jobs.delete(id) }
    return view
  }

  private async run(input: CreateInput, view: CreateJob, signal: AbortSignal): Promise<{ projectId: string; sessionId: string }> {
    const base = input.path.trim()
    if (!base || !isAbsolute(base)) throw new UserFacingError('请先选一个文件夹')
    let folder = base
    let made = false
    if (input.source !== 'folder') {
      const repo = input.source === 'clone' ? parseRepoUrl(input.url ?? '') : undefined
      if (input.source === 'clone' && !repo) throw new UserFacingError('仓库地址看不懂：要写成 https://…、git@…:…，或 GitHub 的 用户名/仓库名')
      if (!existsSync(base) || !statSync(base).isDirectory()) throw new UserFacingError(`这个位置不存在：${base}`)
      const wanted = (input.folderName ?? '').trim() || repo?.name || ''
      if (!wanted) throw new UserFacingError('给新文件夹起个名字')
      if (safeFileName(wanted) !== wanted || wanted === '.' || wanted === '..') throw new UserFacingError(`“${wanted}”不能当文件夹名：不能有 \\ / : * ? " < > | $ \` 这些符号，也不能以点或空格结尾`)
      folder = join(base, wanted)
      const refusal = refuseProjectFolder(folder)
      if (refusal) throw new UserFacingError(refusal)
      if (existsSync(folder) && !isEmptyDir(folder)) throw new UserFacingError(`“${folder}”已经有东西了：换个名字，或改用“已有文件夹”`)
      if (repo) {
        view.phase = '正在克隆仓库…'
        try { await gitClone(repo.url, folder, signal, (text) => { view.phase = text }) } catch (error) {
          // 开始前这里没有东西（上面查过），剩下的半截只可能是这次克隆留下的
          try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* 还被占用就留着 */ }
          throw error
        }
      } else if (!existsSync(folder)) { mkdirSync(folder); made = true }
    }
    try {
      const report = inspectFolder(this.service, folder)
      if (!report.ok) throw new UserFacingError(report.error ?? '这个文件夹不能当项目')
      if (report.existing) {
        view.phase = '这个文件夹已经是项目了，正在打开…'
        return await openProject(this.service, report.existing.id)
      }
      if (report.large && input.confirmLarge !== true) {
        view.needsConfirm = 'large'
        throw new UserFacingError(`这个文件夹里超过 ${LARGE_FOLDER_FILES} 个文件，建项目会比较慢、也比较占空间`)
      }
      view.phase = '正在建项目…'
      const service = this.service, project = await service.createProjectAt(realpathSync.native(folder), (input.name ?? '').trim() || basename(folder), signal)
      if (input.goal?.trim()) await service.setGoal(project.id, input.goal)
      const agent = service.ctx.agents.get(project.coordinatorSessionId)
      await service.steadyBeforeWork(agent)
      await service.openRoom(agent)
      // 建仓库、复制文件在后面做，做完文件夹里有东西的让中控自己先看一遍。都不等：现在就能进去了
      service.ready.begin(project.id)
      return { projectId: project.id, sessionId: project.coordinatorSessionId }
    } catch (error) {
      // 刚建的空文件夹收走（里面有东西就会失败，留着不动）；克隆下来的内容保留，用户可以用“已有文件夹”再来一次
      if (made) { try { rmdirSync(folder) } catch { /* 不是空的就留着 */ } }
      throw error
    }
  }
}

/** 打开项目：讨论串还在就用它；被归档或删掉了就在同一个工作仓库上新开一个接手。 */
const openings = new Map<string, Promise<{ projectId: string; sessionId: string }>>()
/** 打开项目：回到它的讨论串；讨论串被删过就重新开一个。同时点两次只开一个。 */
export function openProject(service: ThreadsService, projectId: string): Promise<{ projectId: string; sessionId: string }> {
  const running = openings.get(projectId)
  if (running) return running
  const job = openOnce(service, projectId).finally(() => openings.delete(projectId))
  openings.set(projectId, job)
  return job
}

async function openOnce(service: ThreadsService, projectId: string): Promise<{ projectId: string; sessionId: string }> {
  const project = service.projects.get(projectId)
  if (!project) throw new UserFacingError('找不到这个项目')
  if (project.archived) await service.setArchived(projectId, false)
  if (project.setup && !project.setup.failed) service.ready.begin(projectId) // 上次没备完 DSH 就关了的
  if (service.coordinatorStillExists(project)) {
    // 还没开过张的（以前的版本建的，一句话没说过）：先开张再让人进去；开不了也照样打开
    if (project.opened !== project.coordinatorSessionId) await service.coordinatorAgent(project).then(agent => service.openRoom(agent)).catch(error => log.warn('打开项目', '没能先给中控的对话开张', error))
    return { projectId, sessionId: project.coordinatorSessionId }
  }
  if (!existsSync(project.workRepo)) throw new UserFacingError(`工作仓库不在了（${project.workRepo}）：请先移除这个项目，再用原来的文件夹重新建`)
  const { agent, workspaceId } = await service.newCoordinatorSession(project.workRepo, project.name)
  await service.projects.update(project.id, p => ({ ...p, coordinatorSessionId: agent.id, workspaceId }))
  await service.steadyBeforeWork(agent)
  await service.openRoom(agent)
  return { projectId, sessionId: agent.id }
}

/** 改项目的显示名（文件夹名不变）；左栏那一组的标题一起改。 */
export async function renameProject(service: ThreadsService, projectId: string, name: string): Promise<ThreadProject> {
  const clean = name.trim().slice(0, 80)
  if (!clean) throw new UserFacingError('名字不能为空')
  if (!service.projects.get(projectId)) throw new UserFacingError('找不到这个项目')
  const next = await service.projects.update(projectId, p => ({ ...p, name: clean }))
  const registry = service.ctx.workspaceRegistry as unknown as { list(): Array<{ id: string; setTitle?(t: string): Promise<void> }> }
  try { const id = service.workspaceIdOf(next.workRepo); if (id) await registry.list().find(w => w.id === id)?.setTitle?.(clean) } catch { /* 标题改不了不影响项目 */ }
  return next
}

/** 新建对话框里“放在哪里”的默认位置：最近一个项目所在的文件夹。 */
export function defaultParent(service: ThreadsService): string {
  const latest = listProjects(service).find(p => p.exists)
  return latest ? dirname(latest.liveFolder) : ''
}
