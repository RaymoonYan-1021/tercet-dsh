/** 左栏「项目」页的后台：选文件夹 / 克隆 / 新建空文件夹、失败时收干净、打开、改名、移除。 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gitInfo, inspectFolder, listProjects, openProject, parseRepoUrl, ProjectCreator, publicRemote, renameProject, type CreateInput, type CreateJob } from './projects.js'
import { apply } from './index.js'
import { GitCommandError } from './git.js'
import { Unclear } from './evidence.js'
import { IN_USE, UNCLEAR, whyNotReady } from './ready.js'
import { stateFor, viewOf } from './routes.js'
import { opensRoom, turnNotesOf, whoWoke } from './orchestrate.js'
import { setWorkRoot, ThreadsService } from './service.js'
import { SETTING_ITEMS, Setup } from './setup.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'
import { PACKAGE_DIR, safeFileName } from './util.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

let root: string, service: ThreadsService, creator: ProjectCreator
let workspaces: Array<{ id: string; path: string; title: string; sessionIds: string[]; setTitle(t: string): Promise<void> }>
let archived: string[], created: string[]
const saved = { home: process.env.DSH_HOME }

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tercet-dsh-projects-')))
  process.env.DSH_HOME = join(root, 'dsh-home')
  setWorkRoot(join(root, 'work'))
  mkdirSync(join(root, 'dl'))
  workspaces = []; archived = []; created = []
  const h = fakeHost(root)
  const agents = new Map<string, any>()
  const ctx = h.ctx as any
  const low = (p: string) => p.toLowerCase()
  ctx.agents = { get: (id: string) => agents.get(id) }
  ctx.workspaceRegistry = {
    list: () => workspaces,
    get archivedSessionIds() { return archived },
    resolveByPath: async (p: string) => workspaces.find(w => low(w.path) === low(p)),
    create: async (path: string, title: string) => {
      const w = { id: 'ws-' + (workspaces.length + 1), path, title, sessionIds: [] as string[], setTitle: async (t: string) => { w.title = t } }
      workspaces.push(w); return w
    },
    archiveSession: async (id: string) => { archived.push(id) },
    delete: async (id: string) => { workspaces = workspaces.filter(w => w.id !== id); return true },
  }
  const controller = {
    create: async (r: { workspaceId: string; agentPreset?: string }) => {
      const w = workspaces.find(x => x.id === r.workspaceId)!
      const id = 'session-' + (created.length + 1)
      created.push(id); w.sessionIds.push(id)
      agents.set(id, { id, ctx: {}, preset: r.agentPreset, session: { id, header: { cwd: w.path } } })
      return { sessionId: id }
    },
  }
  ctx.get = (name: string) => name === 'sessionController' ? controller
    : name === 'agentPresets' ? { presetForSession: (s: { id: string }) => agents.get(s.id)?.preset ?? null } : undefined
  ctx.sandboxPolicy = { resolve: ({ session }: any) => ({ mode: 'workspace-write', workspaceRoot: session.header.cwd }) }
  service = new ThreadsService(ctx, { ...config, downloadsDir: join(root, 'dl') }, h.projects, h.threads)
  creator = new ProjectCreator(service)
})
afterEach(() => {
  setWorkRoot(undefined)
  if (saved.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.home
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function finish(input: CreateInput): Promise<CreateJob> {
  const job = creator.start(input)
  while (job.state === 'running') await new Promise(r => setTimeout(r, 20))
  return job
}
const record = (id: string | undefined) => service.projects.get(id!)!
/** 建好项目，再等工作仓库在后面备完。 */
async function ready(input: CreateInput): Promise<CreateJob> {
  const job = await finish(input)
  if (job.projectId) await service.ready.wait(job.projectId)
  return job
}
/** 从现在起跑了哪些 git 命令（只记子命令）。 */
function gitRuns(): string[] {
  const runs: string[] = [], sub = service.ctx.subprocess as any, spawn = sub.spawn
  sub.spawn = (spec: any) => { runs.push(spec.argv.slice(1).filter((a: string, i: number, all: string[]) => a !== '-c' && all[i - 1] !== '-c' && !/^--(git-dir|work-tree)=/.test(a))[0]); return spawn.call(sub, spec) }
  return runs
}
/** 让这一条 git 命令停在那里，叫 go 才往下走。 */
function hold(name: string): { reached: Promise<void>; go: () => void } {
  const real = service.git.bind(service)
  let reach!: () => void, go!: () => void
  const reached = new Promise<void>((r) => { reach = r }), gate = new Promise<void>((r) => { go = r })
  service.git = (async (policy, cwd, args, options) => {
    if (args.includes(name)) { reach(); await Promise.race([gate, new Promise(r => options?.signal?.addEventListener('abort', r, { once: true }))]) }
    return real(policy, cwd, args, options)
  }) as typeof service.git
  return { reached, go }
}
const workDirs = () => existsSync(join(root, 'work')) ? readdirSync(join(root, 'work')).filter(n => !n.startsWith('.')) : []

describe('仓库地址', () => {
  it('认 https / ssh / git@ / file 和 GitHub 简写，名字取最后一段', () => {
    expect(parseRepoUrl('https://github.com/a/b.git')).toEqual({ url: 'https://github.com/a/b.git', name: 'b' })
    expect(parseRepoUrl(' deepseek-ai/harness ')).toEqual({ url: 'https://github.com/deepseek-ai/harness.git', name: 'harness' })
    expect(parseRepoUrl('git@github.com:a/b.git')?.name).toBe('b')
    expect(parseRepoUrl('ssh://git@host/x/y')?.name).toBe('y')
  })
  it('不认会被 git 当成选项或外部命令的写法', () => {
    for (const bad of ['', '--upload-pack=calc', 'ext::sh -c calc', 'ext::calc', 'https://-x', 'git@host:-x', 'C:\\repo', 'https://a/b c']) expect(parseRepoUrl(bad), bad).toBeUndefined()
  })
  it('显示远程地址时去掉用户名和令牌', () => {
    expect(publicRemote('https://user:SECRET@github.com/a/b.git')).toBe('https://github.com/a/b.git')
    expect(publicRemote('git@github.com:a/b.git')).toBe('git@github.com:a/b.git')
  })
})

describe('新建项目', () => {
  it('已有的 git 仓库（自带 .agents）：建好、文件同步进主线、原文件夹一个字节不动', async () => {
    const live = join(root, '我的 项目')
    mkdirSync(join(live, '.agents'), { recursive: true })
    writeFileSync(join(live, 'a.txt'), 'a'); writeFileSync(join(live, '.agents', 's.md'), 's')
    git(live, 'init', '-q'); git(live, 'remote', 'add', 'origin', 'https://u:SECRET@github.com/x/y.git')
    const before = readdirSync(live).sort()
    expect(inspectFolder(service, live)).toMatchObject({ ok: true, name: '我的 项目', git: { branch: 'main', remote: 'https://github.com/x/y.git' } })
    const job = await ready({ source: 'folder', path: live, name: '显示名/带斜杠' })
    expect(job).toMatchObject({ state: 'done', sessionId: 'session-1' })
    const [p] = listProjects(service)
    expect(p).toMatchObject({ name: '显示名/带斜杠', liveFolder: live, exists: true, threads: [] })
    expect(JSON.stringify(p)).not.toContain('SECRET')
    expect(git(p.workRepo, 'ls-files').trim()).toBe('a.txt')
    expect(readdirSync(live).sort()).toEqual(before)
    // 再建一次同一个文件夹：直接打开原来的，不会多出第二个
    expect(inspectFolder(service, live).existing?.id).toBe(p.id)
    expect((await finish({ source: 'folder', path: live })).sessionId).toBe('session-1')
    expect(listProjects(service)).toHaveLength(1)
  })

  it('一条 git 命令都不等：git 卡着不动，项目照样当场建好、能打开；放开以后自己备完', async () => {
    const init = hold('init')
    const job = await finish({ source: 'new', path: root, folderName: '马上' })
    expect(job.state).toBe('done')
    await init.reached
    expect(record(job.projectId).setup).toEqual({ at: expect.any(String) })
    expect((await openProject(service, job.projectId!)).sessionId).toBe('session-1')
    init.go(); await service.ready.wait(job.projectId!)
    expect(record(job.projectId).setup).toBeUndefined()
  })

  it('建出来的工作仓库样样都有；空文件夹只跑三四条命令，有文件的六七条；以后照常同步', async () => {
    const live = join(root, 'live'); mkdirSync(live); writeFileSync(join(live, 'a.txt'), 'a\r\n'); writeFileSync(join(live, '~$开着.docx'), 'x')
    for (const [input, most, files] of [[{ source: 'new', path: root, folderName: '空的' }, 4, ''], [{ source: 'folder', path: live }, 7, 'a.txt']] as const) {
      const runs = gitRuns(), p = record((await ready(input)).projectId), repo = p.workRepo
      expect(runs.length, runs.join(' ')).toBeLessThanOrEqual(most)
      expect(git(repo, 'symbolic-ref', 'HEAD').trim()).toBe('refs/heads/main')
      expect(git(repo, 'log', '--format=%an %ae %s').trim()).toMatch(/^tercet-dsh tercet-dsh@localhost 同步：[^\n]+$/)
      expect(git(repo, 'status', '--porcelain').trim()).toBe('')
      expect(git(repo, 'ls-files').trim()).toBe(files)
      for (const [key, value] of [['core.autocrlf', 'false'], ['core.longpaths', 'true'], ['user.name', 'tercet-dsh'], ['user.email', 'tercet-dsh@localhost'], ['core.bare', 'false']]) expect(git(repo, 'config', '--local', key).trim(), key).toBe(value)
      expect(p.gitConfigBaseline).toBe(git(repo, 'config', '--local', '--list'))
      expect(readFileSync(join(repo, '.git', 'info', 'attributes'), 'utf8')).toBe('* -text -filter -export-ignore -export-subst\n')
      expect(readFileSync(join(repo, '.agents', 'worktrees', '.gitignore'), 'utf8')).toBe('*\n')
      // 项目没动过：第一次开分支前核对基线，一条 git 都不用跑；动过了照常同步进来，删掉的也跟着没
      runs.length = 0
      const policy = service.policyFor(p), latest = () => service.withProjectLock(p.id, () => service.latestMain(p, policy))
      expect(await latest()).toEqual({ head: git(repo, 'rev-parse', 'HEAD').trim(), synced: false }); expect(runs).toEqual([])
      writeFileSync(join(p.liveFolder, 'b.txt'), 'b'); rmSync(join(p.liveFolder, 'a.txt'), { force: true })
      const next = await latest()
      expect(next).toEqual({ head: git(repo, 'rev-parse', 'HEAD').trim(), synced: true })
      expect(git(repo, 'ls-files').trim()).toBe('b.txt'); expect(readdirSync(repo).sort()).toEqual(['.agents', '.git', 'b.txt'])
    }
  })

  it('文件还在复制：中控的第一步等着，备好了才放行；等的时候按了停止马上就停；要用主线的也等它', async () => {
    const add = hold('commit'), job = await finish({ source: 'new', path: root, folderName: '慢' }), agent = service.ctx.agents.get('session-1')!, seen: string[] = []
    await add.reached
    const stop = new AbortController(), stopped = service.beforeStep(agent, stop.signal)
    stop.abort(); expect(await stopped).toBe('reject')
    const step = service.beforeStep(agent, new AbortController().signal).then((r) => { seen.push(r + (record(job.projectId).setup ? '（没备好）' : '（备好了）')) })
    const sync = service.syncMain(record(job.projectId)).then(() => { seen.push('同步') })
    await new Promise(r => setTimeout(r, 60)); expect(seen).toEqual([])
    add.go(); await Promise.all([step, sync])
    expect(seen).toContain('enter（备好了）')
  })

  it('空文件夹：建出文件夹和项目；同名文件夹里有东西就拒绝、不碰它', async () => {
    expect(await finish({ source: 'new', path: root, folderName: '新项目' })).toMatchObject({ state: 'done' })
    expect(existsSync(join(root, '新项目'))).toBe(true)
    mkdirSync(join(root, '占用')); writeFileSync(join(root, '占用', 'x'), 'x')
    const job = await finish({ source: 'new', path: root, folderName: '占用' })
    expect(job.error).toContain('已经有东西了')
    expect(readdirSync(join(root, '占用'))).toEqual(['x'])
    expect((await finish({ source: 'new', path: root, folderName: '..\\跑出去' })).error).toContain('不能当文件夹名')
  })

  it('克隆：内容拉下来并建成项目；地址不对时不留半截文件夹', async () => {
    const src = join(root, 'src'); mkdirSync(src); writeFileSync(join(src, 'r.txt'), 'r')
    git(src, 'init', '-q'); git(src, 'add', '-A'); git(src, 'commit', '-qm', 'i')
    const job = await ready({ source: 'clone', path: root, url: pathToFileURL(src).href, folderName: '克隆来的' })
    expect(job).toMatchObject({ state: 'done' })
    expect(existsSync(join(root, '克隆来的', 'r.txt'))).toBe(true)
    const bad = await finish({ source: 'clone', path: root, url: pathToFileURL(join(root, '没有这个')).href, folderName: '坏的' })
    expect(bad).toMatchObject({ state: 'failed' }); expect(bad.error).toContain('克隆失败')
    expect(existsSync(join(root, '坏的'))).toBe(false)
    expect(listProjects(service)).toHaveLength(1)
  })

  it('登记之前就不成的（下载文件夹没了）：会话、左栏那一组、工作仓库、刚建的空文件夹都收回去，不留登记', async () => {
    rmSync(join(root, 'dl'), { recursive: true })
    const job = await finish({ source: 'new', path: root, folderName: '建不成' })
    expect(job.error).toContain('下载文件夹不存在')
    expect(workspaces).toEqual([]); expect(workDirs()).toEqual([]); expect(listProjects(service)).toEqual([]); expect(existsSync(join(root, '建不成'))).toBe(false)
  })

  it('备不成：项目还在，原因写在登记上；中控照样开口、由它说明，分支开不了；弄好以后再备，半截的清空重来', async () => {
    const live = join(root, 'live'); mkdirSync(join(live, 'sub'), { recursive: true })
    git(join(live, 'sub'), 'init', '-q'); writeFileSync(join(live, 'sub', 'x'), 'x'); git(join(live, 'sub'), 'add', '-A'); git(join(live, 'sub'), 'commit', '-qm', 'i')
    const job = await ready({ source: 'folder', path: live }), id = job.projectId!, agent = service.ctx.agents.get('session-1')!, signal = new AbortController().signal
    expect(record(id).setup?.failed).toContain('嵌套的 git 仓库')
    expect(existsSync(join(live, 'sub', 'x'))).toBe(true)
    expect(await service.beforeStep(agent, signal)).toBe('enter')
    expect(service.coordinatorSetupContext('session-1')).toContain('嵌套的 git 仓库')
    expect(await service.createThread(record(id), agent, { title: '做点事' }, signal)).toMatchObject({ ok: false, message: expect.stringContaining('嵌套的 git 仓库') })
    expect(service.threadsOf(id)).toEqual([])
    writeFileSync(join(record(id).workRepo, '上次留下的.txt'), 'x')
    rmSync(join(live, 'sub', '.git'), { recursive: true, force: true })
    await service.ready.wait(id)
    expect(record(id).setup).toBeUndefined(); expect(service.coordinatorSetupContext('session-1')).toBe('')
    expect(git(record(id).workRepo, 'ls-files').trim()).toBe('sub/x'); expect(readdirSync(record(id).workRepo).sort()).toEqual(['.agents', '.git', 'sub'])
  })

  it('清空到一半断了（文件夹正被别的程序占着）：说得出原因；放开以后接着清干净，不带着剩下的东西算备好', async () => {
    const live = join(root, 'live'); mkdirSync(join(live, 'dir'), { recursive: true }); writeFileSync(join(live, 'dir', 'b.txt'), 'b'); writeFileSync(join(live, 'z.txt'), 'z')
    const id = (await ready({ source: 'folder', path: live })).projectId!, repo = record(id).workRepo
    // 仓库建好了、登记里那一笔还没拿掉就断电：下次要整个清空重来
    await service.projects.update(id, p => ({ ...p, setup: { at: new Date().toISOString() } }))
    const holder = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)'], { cwd: join(repo, 'dir'), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    try {
      await new Promise(r => holder.stdout.once('data', r))
      await service.ready.wait(id); expect(record(id).setup?.failed).toContain('正被别的程序占着')
      expect(existsSync(join(repo, '.git'))).toBe(false); expect(existsSync(join(repo, 'dir'))).toBe(true)
    } finally { const gone = new Promise(r => holder.once('exit', r)); holder.kill(); await gone }
    rmSync(join(live, 'dir'), { recursive: true }); await service.ready.wait(id)
    expect(record(id).setup).toBeUndefined(); expect(readdirSync(repo).sort()).toEqual(['.agents', '.git', 'z.txt']); expect(git(repo, 'status', '--porcelain')).toBe('')
    writeFileSync(join(live, 'z.txt'), 'z2'); expect((await service.syncMain(record(id))).committed).toBe(true)
  }, 20_000)

  it('登记退回到“还没备好”那一会儿，仓库里其实已经有分支做的东西：一样都不清，说明原因；再试还是不清；登记放回来一切照常', async () => {
    const live = join(root, 'live'); mkdirSync(live); writeFileSync(join(live, 'a.txt'), 'a')
    const id = (await ready({ source: 'folder', path: live })).projectId!, repo = record(id).workRepo, good = record(id), copy = join(repo, '.agents', 'worktrees', 'thread', 'branch-1')
    git(repo, 'worktree', 'add', '-q', '-b', 'thread/branch-1', copy); writeFileSync(join(copy, '交过的.txt'), '1'); git(copy, 'add', '-A'); git(copy, 'commit', '-qm', '交付'); writeFileSync(join(copy, '还没交.txt'), '2')
    const all = () => [git(repo, 'for-each-ref'), readdirSync(repo).sort(), readdirSync(copy).sort(), git(copy, 'status', '--porcelain')], before = all()
    await service.projects.update(id, p => ({ ...p, setup: { at: new Date().toISOString() } }))
    for (let i = 0; i < 2; i++) {
      await service.ready.wait(id); expect(record(id).setup?.failed).toBe(IN_USE); expect(all()).toEqual(before)
    }
    await expect(service.syncMain(record(id))).rejects.toThrow(IN_USE)
    expect(service.coordinatorSetupContext('session-1')).toContain('没有清空重建'); expect(await service.createThread(record(id), service.ctx.agents.get('session-1')!, { title: '做点事' }, new AbortController().signal)).toMatchObject({ ok: false })
    expect(all()).toEqual(before)
    await service.projects.put(id, good); writeFileSync(join(live, 'a.txt'), 'b'); expect((await service.syncMain(record(id))).committed).toBe(true)
    // 照说的做：移除、再用同一个文件夹新建，用的是另一个工作仓库，原来的还在
    await service.projects.update(id, p => ({ ...p, setup: { at: '' , failed: IN_USE } })); await service.removeProject(id)
    const again = record((await ready({ source: 'folder', path: live })).projectId); expect(again.setup).toBeUndefined(); expect(again.workRepo).not.toBe(repo); expect(existsSync(join(copy, '还没交.txt'))).toBe(true)
  }, 20_000)

  it('没备成的原因都是看得懂的中文，原文不给他看', () => {
    const named = (name: string, message: string, code?: string) => Object.assign(new Error(message), { name, ...code ? { code } : {} })
    expect(whyNotReady(named('SubprocessExecutableNotFoundError', 'subprocess-local: command "git" was not found on PATH'))).toBe('没找到 git：先装 git，再重开 DeepSeek Harness')
    expect(whyNotReady(named('Error', 'EBUSY: resource busy or locked, unlink \'C:\\\\x\'', 'EBUSY'))).toContain('正被别的程序占着')
    expect(whyNotReady(new GitCommandError('命令失败（128）：git add …\nerror: open("a b.txt"): Permission denied\nerror: unable to index file \'a b.txt\'', 128, ''))).toContain('“a b.txt”读不了')
    expect(whyNotReady(new GitCommandError('命令失败（128）：git …\nfatal: unable to write: No space left on device', 128, ''))).toContain('磁盘满了')
    expect(whyNotReady(new Unclear('主线那一笔读不懂'))).toBe(UNCLEAR); expect(UNCLEAR).not.toContain('分支做的东西'); for (const words of [IN_USE, UNCLEAR]) expect(words).toContain('不要勾')
    for (const odd of [new GitCommandError('命令失败（1）：git …\nfatal: weird', 1, ''), new Error('what'), 'x', undefined]) expect(whyNotReady(odd)).toMatch(/详细原因在日志里$/)
  })

  it('正复制着就移除：停下来，登记没了也不出错，项目文件夹不动', async () => {
    const live = join(root, 'live'); mkdirSync(live); writeFileSync(join(live, 'a.txt'), 'a')
    const add = hold('add'), job = await finish({ source: 'folder', path: live })
    await add.reached
    await service.removeProject(job.projectId!)
    expect(listProjects(service)).toEqual([]); expect(readdirSync(live)).toEqual(['a.txt'])
  })

  it('不能当项目的文件夹说明原因；DSH 自己的目录也不行', () => {
    expect(inspectFolder(service, 'relative').ok).toBe(false)
    expect(inspectFolder(service, join(root, 'nope')).error).toContain('不存在')
    mkdirSync(join(root, 'work', 'x'), { recursive: true })
    expect(inspectFolder(service, join(root, 'work', 'x')).error).toContain('数据目录')
  })
})

describe('中控的对话开张', () => {
  /** 会走空的一轮、能换模式的中控对话（DSH 里就是这样）。 */
  function talks(id: string, preset = 'thread-coordinator') {
    const agent = service.ctx.agents.get(id) as any, events: Array<{ type: string; data?: unknown }> = []
    agent.preset = preset; agent.status = 'idle'; agent.inbox = { nextTurn: [], nextStep: [] }; agent.session.snapshotEvents = () => events; agent.sent = []
    agent.followup = (m: any) => { agent.sent.push(m); events.push({ type: 'turn/start' }, { type: 'turn/end' }) }
    const get = service.ctx.get
    ;(service.ctx as any).get = (name: string) => { const s = get.call(service.ctx, name) as any; return name === 'agentPresets' ? { ...s, select: async (a: any, to: string) => { if (events.some(e => e.type === 'turn/start')) throw new Error('agent-preset/locked'); a.preset = to } } : s }
    return { agent, events }
  }

  it('走一轮空的就算开张，只走一次；DSH 换掉了模式、还没用过的，先换回来', async () => {
    const id = (await finish({ source: 'new', path: root, folderName: 'p' })).projectId!, { agent, events } = talks('session-1', 'standard')
    await openProject(service, id)
    expect(agent.preset).toBe('thread-coordinator'); expect(record(id).opened).toBe('session-1')
    expect(agent.sent).toHaveLength(1); expect(opensRoom(agent.sent[0])).toBe(true)
    expect(service.stillFresh(record(id))).toBe(true) // 还空着：界面写“建好了”那一行；用户一开口就没了
    await openProject(service, id); expect(agent.sent).toHaveLength(1)
    expect(events).toHaveLength(2)
    events.push({ type: 'user/message', data: { source: { kind: 'user' } } }); expect(service.stillFresh(record(id))).toBe(false)
    // 界面不画这一轮
    expect(whoWoke(agent.sent)).toEqual({ quiet: true, senders: [] })
    expect(turnNotesOf([{ type: 'agent/inbox/spliced', data: { inserted: agent.sent } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } }]).silent).toEqual([1])
  })

  it('用错的模式已经说过话、改不回来的：下一句话换一个真的中控来答，用户的话跟过去', async () => {
    const id = (await ready({ source: 'new', path: root, folderName: 'p' })).projectId!, { agent, events } = talks('session-1', 'standard'), sent: any[] = []
    events.push({ type: 'turn/start' })
    ;(service.ctx.get('sessionController') as any).prompt = async (r: any) => { sent.push(r) }
    await openProject(service, id); expect(record(id).opened).toBeUndefined()
    expect(await service.beforeStep(agent, new AbortController().signal, [{ content: [{ type: 'text', text: '开工' }], source: { kind: 'user', rpcId: 'r1' } }])).toBe('reject')
    expect(record(id).coordinatorSessionId).toBe('session-2')
    expect(sent).toMatchObject([{ sessionId: 'session-2', content: [{ text: '开工' }] }])
    // 记着以前那个在哪；它那边写明是以前的中控，不叫他删
    expect(record(id).pastRooms).toEqual([{ session: 'session-1', at: expect.any(String) }])
    await service.projects.update(id, p => ({ ...p, pastRooms: [{ session: 'session-1', at: new Date(Date.now() - 60_000).toISOString() }] }))
    expect(stateFor(service, 'session-1')).toMatchObject({ role: 'duplicate', former: true, project: { id, coordinatorSessionId: 'session-2' } })
    expect(stateFor(service, 'session-2').project).toMatchObject({ past: 'session-1' })
  })

  it('登记里不认得的对话换到工作仓库上：刚开的过渡对话界面会替他删，已经有过回答的（登记丢过一次）不删，记着在哪', async () => {
    const id = (await ready({ source: 'new', path: root, folderName: 'p' })).projectId!
    const { agent: fresh, events } = talks('session-1'); events.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'r' }, content: [] } }); ;(service.ctx.get('sessionController') as any).prompt = async () => undefined
    await service.handoffCoordinator(fresh, record(id), true); expect(service.moved.get('session-1')?.deleteOriginal).toBe(true); expect(record(id).pastRooms).toBeUndefined()
    const { agent: old, events: long } = talks('session-2'); long.push({ type: 'assistant/message', data: {} })
    await service.handoffCoordinator(old, record(id), true); expect(service.moved.get('session-2')?.deleteOriginal).toBe(false); expect(record(id).pastRooms).toEqual([{ session: 'session-2', at: expect.any(String) }])
  })

  it('换过中控以后，老分支在 DSH 那边还算以前那个派出去的：由它替现在的中控发话、叫停，打开对话也报它；重开以后把它叫醒', async () => {
    const id = (await ready({ source: 'new', path: root, folderName: 'p' })).projectId!, { agent: old, events } = talks('session-1', 'standard'), sent: string[] = []
    const branch = (n: number) => service.threads.put('t' + n, { id: 't' + n, projectId: id, name: 'branch-' + n, title: '分支' + n, goal: 'g', sessionId: 'sb' + n, status: 'working', writeScopes: [], provider: 'p', model: 'm', reasoningEffort: 'high', usedTokens: 0, budgetTokens: 1000, createdAt: '2026-01-0' + n, updatedAt: 'x' } as never)
    ;(service.ctx as any).subagents = { sendMessage: async (from: any, to: string) => { sent.push(from.id + '→' + to) }, interrupt: (to: string, by: any) => { sent.push(by.agent.id + '停' + to) } }
    await branch(1); events.push({ type: 'turn/start' })
    await service.beforeStep(old, new AbortController().signal, [{ id: 'm', content: [{ type: 'text', text: '开工' }], source: { kind: 'user', rpcId: 'r' } } as never])
    const now = service.ctx.agents.get(record(id).coordinatorSessionId)!; await branch(2)
    expect(now.id).toBe('session-2'); expect(['t1', 't2'].map(t => service.roomOf(service.threads.get(t)!))).toEqual(['session-1', 'session-2'])
    expect(viewOf(service.threads.get('t1')!).room).toBe('session-1')
    for (const n of [1, 2]) await service.sendToBranch(now, 'sb' + n, [], AbortSignal.timeout(1000))
    vi.spyOn(service, 'liveAgent').mockReturnValue({ status: 'running' } as never); for (const n of [1, 2]) service.stopThread(service.threads.get('t' + n)!, now)
    expect(sent).toEqual(['session-1→sb1', 'session-2→sb2', 'session-1停sb1', 'session-2停sb2'])
    // 早先的版本换过、没记过是谁派的：照分支对话开头写的上级补上；那个对话没醒的叫醒
    await service.threads.update('t1', ({ room: _, ...t }) => t)
    const real = service.ctx.get, woken: string[] = []
    service.ctx.get = ((name: string) => name === 'sessionPersistence' ? { stat: async (s: string) => ({ header: { parentSession: s === 'sb1' ? 'session-0' : 'session-2' } }) } : name === 'sessionController' ? { resolveAgent: async (s: string) => { woken.push(s); return { agent: old } } } : real(name)) as never
    await service.wakeRooms(now); expect(service.threads.get('t1')!.room).toBe('session-0'); expect(service.threads.get('t2')!.room).toBeUndefined(); expect(woken).toEqual(['session-0'])
  })

  it('换中控时排着的、以后又到旧对话的，都照先后转过去，编号和来源不变：他连发的几句、分支的回报', async () => {
    const id = (await ready({ source: 'new', path: root, folderName: 'p' })).projectId!, { agent, events } = talks('session-1', 'standard'), got: any[] = [], kept: number[] = []
    events.push({ type: 'turn/start' })
    const say = (n: number, kind = 'user') => ({ id: 'm' + n, content: [{ type: 'text', text: '第' + n }], source: kind === 'user' ? { kind, rpcId: 'r' + n } : { kind, senderSessionId: 'sb' } })
    agent.inbox = { nextStep: [say(2, 'agent-message')], nextTurn: [say(3), { id: 'x', source: { kind: 'plugin:tercet-dsh' } }], remove(x: string) { for (const q of [this.nextStep, this.nextTurn]) { const i = q.findIndex((m: any) => m.id === x); if (i >= 0) q.splice(i, 1) } return true } }
    const make = (service.ctx.get('sessionController') as any), create = make.create
    make.create = async (r: any) => { const made = await create(r); (service.ctx.agents.get(made.sessionId) as any).followup = (m: any) => { kept.push(record(id).heard?.length ?? 0); got.push(m) }; return made }
    expect(await service.beforeStep(agent, new AbortController().signal, [say(1)])).toBe('reject')
    expect(kept).toEqual([3, 3, 3]) // 转之前三句都先记进了登记：转到一半断了，重开以后还补得上
    agent.inbox.nextTurn.push(say(4)); service.onInbox(agent, say(4) as never)
    service.onInbox(agent, say(5, 'agent-message') as never)
    // DSH 重启以后（内存里的都没了），靠登记也认得
    service.moved.clear(); service.onInbox(agent, say(6) as never); await new Promise(r => setTimeout(r, 20))
    expect(got).toEqual([say(1), say(2, 'agent-message'), say(3), say(4), say(5, 'agent-message'), say(6)])
    expect(agent.inbox).toMatchObject({ nextStep: [], nextTurn: [] }); expect(record(id).coordinatorSessionId).toBe('session-2')
  })
})

describe('打开、改名、移除', () => {
  it('讨论串被归档后再打开：在同一个工作仓库上新开一个接手；改名同步左栏标题', async () => {
    const job = await ready({ source: 'new', path: root, folderName: 'p' })
    expect((await openProject(service, job.projectId!)).sessionId).toBe('session-1')
    archived.push('session-1')
    expect((await openProject(service, job.projectId!)).sessionId).toBe('session-2')
    expect(service.projects.get(job.projectId!)!.coordinatorSessionId).toBe('session-2')
    await renameProject(service, job.projectId!, '新名字')
    expect(workspaces.map(w => w.title)).toEqual(['新名字'])
  })

  it('左栏在项目上点“新会话”开出来的普通对话被锁住，不会直接改主线', async () => {
    const job = await ready({ source: 'new', path: root, folderName: 'p' })
    const workRepo = service.projects.get(job.projectId!)!.workRepo
    const plain = { id: 'plain', ctx: {}, session: { id: 'plain', header: { cwd: workRepo } } } as any
    expect(service.duplicateCoordinatorOf(plain)?.id).toBe(job.projectId)
    // 在项目文件夹本身开普通对话不受影响
    expect(service.duplicateCoordinatorOf({ ...plain, session: { id: 'plain', header: { cwd: join(root, 'p') } } })).toBeUndefined()
  })

  it('移除：登记和左栏那一组都没了，项目文件夹和工作仓库都在', async () => {
    const job = await ready({ source: 'new', path: root, folderName: 'p' })
    const p = service.projects.get(job.projectId!)!
    await service.removeProject(p.id)
    expect(listProjects(service)).toEqual([]); expect(workspaces).toEqual([]); expect(archived).toEqual(['session-1'])
    expect(existsSync(p.liveFolder)).toBe(true); expect(existsSync(p.workRepo)).toBe(true)
  })
})

describe('DSH 0.4 适配', () => {
  it('工作区上没有 path、文件夹在它的环境里：找得到项目那一行、改名同步标题；插件在工作区的哪个文件夹里都认得出来', async () => {
    const job = await ready({ source: 'new', path: root, folderName: 'p' }), project = service.projects.get(job.projectId!)!
    const registry = (service.ctx as any).workspaceRegistry, extra: Array<{ kind: string; path: string }> = []
    registry.list = () => workspaces.map(({ path: _, ...w }) => ({ ...w, defaultEnvironmentId: 'env-' + w.id }))
    registry.environments = { get: (id: string) => { const w = workspaces.find(x => 'env-' + x.id === id); return w && { resources: [{ kind: 'dir', path: w.path }, ...extra] } } }
    expect(service.workspaceIdOf(project.workRepo)).toBe(project.workspaceId)
    await renameProject(service, project.id, '新版的名字')
    expect(workspaces[0].title).toBe('新版的名字')
    expect(() => service.assertPluginOutsideWorkspaces()).not.toThrow()
    extra.push({ kind: 'dir', path: join(PACKAGE_DIR, '..') })
    expect(() => service.assertPluginOutsideWorkspaces()).toThrow('安装目录')
  })
})

describe('DSH 0.3 适配', () => {
  it('设置值的字段名 value（0.3）和 values（0.2）都认', async () => {
    for (const field of ['value', 'values']) {
      const settings = { describe: () => [{ ns: 'ui-conversation', [field]: { busyEnter: 'steer' } }], update: async () => undefined }
      const setup = new Setup({ get: (n: string) => n === 'settings' ? settings : undefined } as any, { workRoot: () => root, loadApplied: () => ({}), saveApplied: () => undefined, setWorkRoot: () => undefined, isDone: () => true, markDone: () => undefined })
      setup.checks = async () => []
      expect((await setup.status()).items.find(i => i.id === 'busy-enter'), field).toMatchObject({ current: 'steer', changed: true })
    }
  })
  it('不再改“新会话默认预设”，但老版本改过的还能一键还原', async () => {
    expect(SETTING_ITEMS.map(i => i.id)).not.toContain('default-preset')
    const updates: unknown[] = []
    const settings = { describe: () => [{ ns: 'agent-preset-registry', value: { selectedDefault: 'thread-coordinator' } }], update: async (ns: string, patch: object) => { updates.push([ns, patch]) } }
    const setup = new Setup({ get: (n: string) => n === 'settings' ? settings : undefined } as any, { workRoot: () => root, loadApplied: () => ({ 'default-preset': 'standard' }), saveApplied: () => undefined, setWorkRoot: () => undefined, isDone: () => true, markDone: () => undefined })
    expect((await setup.revert()).restored).toEqual(['default-preset'])
    expect(updates).toEqual([['agent-preset-registry', { selectedDefault: 'standard' }]])
  })
})

describe('初始设置存得住', () => {
  it('应用后记下原值，连点两次也不丢，一键还原能还原（存储写盘有延迟时也一样）', async () => {
    const disposers: Array<() => unknown> = [], routes = new Map<string, (r: Request) => Promise<Response>>()
    const slow = () => { const m = new Map<string, any>(); return { get: (k: string) => m.get(k), entries: () => m.entries(), put: async (k: string, v: any) => { await new Promise(r => setTimeout(r, 20)); m.set(k, v) } } }
    const value = { busyEnter: 'queue' as string }
    const ctx: any = {
      ...service.ctx, provide: () => () => undefined, on: () => () => undefined,
      effect: (fn: () => () => unknown) => { disposers.push(fn()) },
      storageDomain: { open: async () => { const t = slow(); return { table: () => t, close: async () => undefined } } },
      get: (n: string) => n === 'settings' ? { describe: () => [{ ns: 'ui-conversation', value }], update: async (_ns: string, p: any) => { Object.assign(value, p) } } : undefined,
    }
    ctx.inject = (_deps: string[], fn: (sub: any) => void) => fn({ effect: ctx.effect, connection: { fetch: { register: (r: any) => { if (routes.has(r.path)) throw new Error('重复登记 ' + r.path); routes.set(r.path, r.fetch); return () => undefined } } } })
    await apply(ctx, {})
    try {
      const post = async (body: object) => (await routes.get('/api/tercet-dsh/setup')!(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>
      expect((await post({ ids: ['busy-enter'] })).changed).toEqual(['busy-enter'])
      await post({ ids: ['busy-enter'] })
      expect(value.busyEnter).toBe('steer')
      expect((await post({ action: 'revert' })).restored).toEqual(['busy-enter'])
      expect(value.busyEnter).toBe('queue')
    } finally { for (const d of disposers) await d() }
  })
})

describe('文件名', () => {
  it('去掉 Windows 不允许的字符和 PowerShell 会展开的符号', () => {
    expect(safeFileName('a/b:c$d`e')).toBe('a_b_c_d_e')
    expect(safeFileName('结尾有点. . ')).toBe('结尾有点')
    expect(safeFileName('  ')).toBe('project')
    expect(gitInfo(root)).toBeUndefined()
  })
})
