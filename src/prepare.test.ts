/**
 * 新副本能把项目真的跑起来：新建的、建回来的副本，带上用户列的本地文件，跑一次用户定的准备命令。
 * 真文件、真 git、真 PowerShell。项目文件夹只读、不覆盖副本里已有的、不写到副本外面、带进来的和命令留下的不进包、
 * 被打断以后不把命令改过的文件当成分支的改动交出去，都在这里考。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect as check, it } from 'vitest'
import { Delivery } from './delivery.js'
import { hooksFor } from './hooks.js'
import { log } from './log.js'
import { COPY_BLOB_MIN_BYTES, COPY_FILE_MAX_BYTES, COPY_LEFT_MAX, COPY_MAX_FILES, COPY_SCAN_LINE_ENTRIES, COPY_SCAN_TOTAL_ENTRIES, COPY_SETUP_TIMEOUT_MS, COPY_TOTAL_MAX_BYTES, copyFolderId, parseCopyFiles, scanCopyFiles } from './prepare.js'
import { registerRoutes, runWriteback, stateFor } from './routes.js'
import { setWorkRoot, ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { registerMemoryTools } from './tools-memory.js'
import { registerWorkerTools } from './tools-worker.js'
import type { CopyPrepRecord, ThreadProject, ThreadRecord } from './types.js'
import { text } from './testing/read.js'

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
const signal = new AbortController().signal
const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const put = (dir: string, name: string, text: string | Buffer) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text) }
const until = async (ok: () => boolean, ms = 60_000) => { const began = Date.now(); while (!ok() && Date.now() - began < ms) await new Promise(done => setTimeout(done, 100)); return ok() }
/** 一个文件夹里所有文件的内容和改的时间：项目文件夹前后对一遍，就知道动没动过。 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) out[relative(dir, p)] = statSync(p).mtimeMs + ':' + readFileSync(p).toString('base64') } }
  walk(dir); return out
}
let top = ''
beforeAll(() => { top = mkdtempSync(join(tmpdir(), 'tercet-dsh-prep-')); process.env.DSH_HOME = join(top, 'home'); mkdirSync(join(top, 'home')); setWorkRoot(join(top, 'wr')); log.setDir(join(top, 'logs')) })
afterAll(async () => { await log.flush(); log.setDir(''); setWorkRoot(undefined); try { rmSync(top, { recursive: true, force: true }) } catch { /* 留给系统清 */ } })
const logged = async () => { await log.flush(); return readdirSync(join(top, 'logs')).map(f => readFileSync(join(top, 'logs', f), 'utf8')).join('') }

/** 在忽略规则挡着的 made/ 里留个记号的准备命令：在哪个文件夹跑的、跑的时候本地文件到位了没有。 */
const MARK = "New-Item -ItemType Directory -Force made | Out-Null; Set-Content -LiteralPath made/marker.txt -Value ((Get-Location).Path); if (Test-Path -LiteralPath .env) { Set-Content -LiteralPath made/saw-env.txt -Value yes }"
/** 头一回：改一个 git 管的文件，然后睡着不醒（等着被打断）；再跑：马上跑完。 */
const HANG_ONCE = "if (Test-Path -LiteralPath made/second) { Set-Content -LiteralPath made/done.txt -Value ok } else { New-Item -ItemType Directory -Force made | Out-Null; Set-Content -LiteralPath made/second -Value 1; Set-Content -LiteralPath app.txt -Value half; Start-Sleep -Seconds 120 }"

/**
 * 每一项各用各的项目，可以同时跑。项目里：app.txt、config/app.json 是 git 管的；.env、config/local.json、made/ 被忽略规则挡着。
 * 建副本、把副本建回来，照 DSH 的 worktrees 服务那样用真的 git worktree。
 */
async function rig(settings: Partial<ThreadProject> = {}) {
  const root = mkdtempSync(join(top, 'p-')), live = join(root, 'live'), work = join(top, 'wr', basename(root)), dl = join(root, 'dl'), outside = join(root, 'outside')
  for (const d of [live, work, dl, outside]) mkdirSync(d, { recursive: true })
  put(live, '.gitignore', '.env\n.env.*\nconfig/local.json\nmade/\nlinked\ncfg/\n本地*\n')
  put(live, 'app.txt', 'v1\n'); put(live, 'config/app.json', '{}\n')
  put(live, '.env', 'KEY=用户的\n'); put(live, 'config/local.json', '{"local":true}\n')
  const host: FakeHost = fakeHost(work)
  const create = async (_agent: unknown, req: { name: string; from: string }) => {
    const path = join(work, '.agents', 'worktrees', ...req.name.split('/'))
    git(work, 'worktree', 'add', '-q', '-b', req.name, path, req.from)
    return { path, branch: req.name, baseCommit: git(work, 'rev-parse', req.from).trim(), repositoryRoot: work }
  }
  const restore = async (_agent: unknown, req: { path: string; branch: string }) => {
    if (existsSync(req.path)) throw new Error('worktree path already exists: ' + req.path)
    git(work, 'worktree', 'prune')
    git(work, 'worktree', 'add', '-q', req.path, req.branch)
    return { path: req.path, branchRecreated: false }
  }
  ;(host.ctx as any).get = (name: string) => name === 'worktrees' ? { create, restore } : undefined
  // 照 DSH 那样：超时、被停下时把命令停掉（测试用的替身本来不管这个）。顺手记下一共起过几个 PowerShell
  const spawn = host.ctx.subprocess.spawn
  let shells = 0
  host.ctx.subprocess.spawn = (spec: any) => { if (spec.argv.includes('-Command')) shells++; const handle = spawn(spec); spec.signal?.addEventListener('abort', () => handle.terminate()); return handle }
  // 记下每条命令是关在哪个沙箱里跑的
  const confined: Array<{ argv: readonly string[]; policy: any }> = []
  const sandbox = host.ctx.sandbox as unknown as { confine(argv: readonly string[], policy: unknown, s?: AbortSignal): Promise<{ argv: string[] }> }, confine = sandbox.confine.bind(sandbox)
  sandbox.confine = async (argv, policy, s) => { confined.push({ argv, policy }); return confine(argv, policy, s) }
  const service = new ThreadsService(host.ctx, { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true }, host.projects, host.threads)
  // “先回用户一句”要调模型，这里不考它
  service.quickReply = (() => undefined) as never
  const pid = (await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)).project.id
  await host.projects.update(pid, (p: ThreadProject) => ({ ...p, ...settings }))
  let n = 0
  /** 登记一个刚启动、还没有副本的分支。 */
  const register = async (extra: Partial<ThreadRecord> = {}) => {
    const name = 'b' + ++n, now = new Date().toISOString()
    const t: ThreadRecord = { id: name, projectId: pid, sessionId: 's-' + name, name, title: name, goal: 'g', writeScopes: ['.'], provider: 'p', model: 'm', reasoningEffort: 'high', status: 'starting', budgetTokens: 1000, usedTokens: 0, createdAt: now, updatedAt: now, ...extra }
    await host.threads.put(t.id, t)
    return { id: name, wt: join(work, '.agents', 'worktrees', 'thread', name) }
  }
  /** 再给它建好副本（还没做准备）。 */
  const branch = async (extra: Partial<ThreadRecord> = {}) => {
    const b = await register(extra)
    if (!(await service.ensureWorktree({ id: 's-' + b.id } as never, host.threads.get(b.id)!, signal))) throw new Error('副本没建成：' + host.threads.get(b.id)!.failure)
    return b
  }
  /** 确保副本准备过了，返回还没让分支看到的那句话（没有就是空的）。 */
  const prepare = async (id: string, stop = signal, slow?: () => void) => (await service.prep.ensure(id, stop, slow))?.text ?? ''
  const t = (id: string): ThreadRecord => host.threads.get(id)!
  const setups = () => confined.filter(c => c.argv.includes('-Command'))
  const lose = (wt: string) => { rmSync(wt, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); git(work, 'worktree', 'prune') }
  /** 副本的文件夹没了、又照它的 git 分支建了回来，登记里什么都没来得及改（DSH 建回来以后、插件记账之前被关掉，就是这样）。 */
  const rebuild = (b: { id: string; wt: string }) => { lose(b.wt); git(work, 'worktree', 'add', '-q', b.wt, 'thread/' + b.id) }
  /** 把登记改成“准备命令起了、结果没记下”：DSH 在命令跑着的时候被关掉，留下的就是这个样子。 */
  const killedMidSetup = (b: { id: string; wt: string }, more: Partial<CopyPrepRecord> = {}) => host.threads.update(b.id, (x: ThreadRecord) => ({ ...x, copyPrep: { dir: copyFolderId(b.wt), step: 'setup', starts: 1, seen: [], at: Date.now(), ...more } }))
  /** 这个分支的会话：对话记录里有哪些消息由 events 定。照 DSH 那样，放行的那一步里的消息会记进对话记录。 */
  const agentOf = (id: string) => {
    const events: Array<{ type: string; data: unknown }> = []
    const agent = { id: 's-' + id, status: 'running', ctx: {}, session: { id: 's-' + id, header: { cwd: work }, snapshotEvents: () => events } }
    const get = host.ctx.agents.get.bind(host.ctx.agents)
    ;(host.ctx.agents as any).get = (sid: string) => sid === agent.id ? agent : get(sid)
    /** 这个分支的一步：admit 是这一步真的放行了、消息进了对话记录。返回交给它的插件提示。 */
    const step = async (turn: number, admit = true, stop = signal) => {
      const said = { id: 'm' + turn, role: 'user', content: [{ type: 'text', text: '接着做' }], source: { kind: 'user', rpcId: 'r' + turn } }
      const decision = await hooksFor(service.ctx, service).preStep({ agent: agent as never, signal: stop, turn, step: 1, messages: [said] }, async () => ({ kind: 'enter', messages: [said] })) as { kind: string; messages?: Array<{ id: string; content: Array<{ text: string }>; source: { kind: string; summary?: string } }> }
      const notes = (decision.messages ?? []).filter(m => m.source.kind !== 'user')
      if (admit && decision.kind === 'enter') for (const m of decision.messages ?? []) events.push({ type: 'user/message', data: m })
      return { kind: decision.kind, notes }
    }
    return { agent, events, step }
  }
  return { root, live, work, dl, outside, host, service, pid, register, branch, prepare, t, confined, setups, shells: () => shells, lose, rebuild, killedMidSetup, agentOf, delivery: new Delivery(service) }
}

describe('要带上的文件：写法', () => {
  it('相对项目的路径，名字里可以带 *；完整路径、..、**、保留的地方、依赖的文件夹都不收，一样样说出来', () => {
    const r = parseCopyFiles(['.env', '.env.*', 'config\\local.json', '"packages/*/.env"', '# 注释', '', '../x', 'a/../b', 'C:\\other\\x', '/etc/x', '**/x.json', 'a/**', '.git/config', 'sub/.git/x', '.agents/x', '.tercet-dsh/y', 'x:stream', 'what?.txt', 'trail./x', '.git./config', 'a*b*c*.txt', 'node_modules', 'web/node_modules/x/y.json', '.venv/pyvenv.cfg', 'D:\\proj\\secret.txt', 'app.*.local.*'].join('\n'), ['D:\\proj'])
    check(r.list).toEqual(['.env', '.env.*', 'config/local.json', 'packages/*/.env', 'secret.txt', 'app.*.local.*'])
    check(r.heavy).toEqual(['node_modules', 'web/node_modules/x/y.json', '.venv/pyvenv.cfg'])
    check(r.bad.sort()).toEqual(['../x', 'a/../b', 'C:\\other\\x', '/etc/x', '**/x.json', 'a/**', '.git/config', 'sub/.git/x', '.agents/x', '.tercet-dsh/y', 'x:stream', 'what?.txt', 'trail./x', '.git./config', 'a*b*c*.txt'].sort())
  })

  it('上限写成了有名字的数', () => {
    check([COPY_FILE_MAX_BYTES, COPY_TOTAL_MAX_BYTES, COPY_MAX_FILES, COPY_SETUP_TIMEOUT_MS, COPY_SCAN_LINE_ENTRIES, COPY_SCAN_TOTAL_ENTRIES, COPY_LEFT_MAX, COPY_BLOB_MIN_BYTES]).toEqual([10 * 1024 * 1024, 50 * 1024 * 1024, 200, 15 * 60_000, 5000, 20_000, 200, 16])
  })

  const limits = { fileBytes: 20, totalBytes: 1000, files: 3, lineEntries: 50, scanEntries: 1000, setupMs: 1000, left: 10 }
  const tree = () => {
    const live = mkdtempSync(join(top, 'scan-'))
    for (const [name, body] of [['.env', 'a'], ['.Env.Local', 'b'], ['big.bin', 'x'.repeat(21)], ['data/1.txt', '1'], ['data/2.txt', '2'], ['data/3.txt', '3'], ['data/4.txt', '4'], ['pkg/a/.env', 'a'], ['pkg/b/.env', 'b'], ['pkg/node_modules/.env', 'no'], ['pkg/.git/.env', 'no'], ['.agents/x.txt', 'no'], ['.git/config', 'no'], ['one/two/three/four/five/f.txt', 'deep']] as const) put(live, name, body)
    return live
  }

  it('在项目里找：点名的文件夹、太大的、对上太多的、范围太大的都不带；不进依赖的文件夹，也不进插件和 git 自己的地方', async () => {
    const live = tree()
    const scan = await scanCopyFiles(live, ['.ENV', '.env.*', 'big.bin', 'data', 'nope.txt', 'pkg/*/.env', '*/x.txt'], limits)
    // 清单里的大小写随便写，带过去用磁盘上真正的名字
    check(scan.files.map(f => f.path)).toEqual(['.env', '.Env.Local'])
    check(scan.refused.map(r => [r.entry, r.kind])).toEqual([['big.bin', 'big'], ['data', 'folder'], ['pkg/*/.env', 'wide']])
    check(scan.missing).toEqual(['nope.txt', '*/x.txt'])
    // 个数放宽以后：依赖的文件夹、.git 里的照样对不上
    check((await scanCopyFiles(live, ['pkg/*/.env'], { ...limits, files: 10 })).files.map(f => f.path)).toEqual(['pkg/a/.env', 'pkg/b/.env'])
    // 一行对上的太多：整行不带，不是带前几个
    check(await scanCopyFiles(live, ['data/*'], limits)).toMatchObject({ files: [], refused: [{ entry: 'data/*', kind: 'wide' }] })
    // 要看的文件和文件夹太多：这一行不带
    check(await scanCopyFiles(live, ['*/*/*/*/*/f.txt'], { ...limits, files: 10, lineEntries: 8 })).toMatchObject({ files: [], refused: [{ kind: 'wide' }] })
    check((await scanCopyFiles(live, ['*/*/*/*/*/f.txt'], { ...limits, files: 10 })).files.map(f => f.path)).toEqual(['one/two/three/four/five/f.txt'])
    check(await scanCopyFiles(live, ['pkg/*/.env'], { ...limits, files: 10, lineEntries: 1 })).toMatchObject({ files: [], refused: [{ entry: 'pkg/*/.env', kind: 'wide' }] })
  })

  it('每一行各有各的数：前面一行写宽了，后面的行照样找得到；不带 * 的行不占数，怎么都轮得到', async () => {
    const live = tree(), tight = { ...limits, files: 10, lineEntries: 8 }
    // 头一行把自己的数用完了，第二行（要看 7 个）不受连累
    const scan = await scanCopyFiles(live, ['*/*/*/*/*/f.txt', 'pkg/*/.env', '.env'], tight)
    check(scan.files.map(f => f.path)).toEqual(['pkg/a/.env', 'pkg/b/.env', '.env'])
    check(scan.refused.map(r => [r.entry, r.kind])).toEqual([['*/*/*/*/*/f.txt', 'wide']])
    // 带 * 的各行加起来另有一个总数：到了以后，后面带 * 的行不找，说的是“没轮到”，不说它自己写宽了；点名的那一行照带
    const crowded = await scanCopyFiles(live, ['*/x.txt', 'pkg/*/.env', '.env'], { ...tight, lineEntries: 50, scanEntries: 5 })
    check(crowded.files.map(f => f.path)).toEqual(['.env'])
    check(crowded.refused).toMatchObject([{ entry: 'pkg/*/.env', kind: 'wide', why: check.stringContaining('没轮到这一行') }])
    check(crowded.missing).toEqual(['*/x.txt'])
  })

  it('找的时候不占着不放：几千个文件的文件夹，一边找，别的事一边照常轮得到', async () => {
    const live = mkdtempSync(join(top, 'scan-big-'))
    mkdirSync(join(live, 'many'))
    for (let i = 0; i < 3000; i++) writeFileSync(join(live, 'many', `f${i}.dat`), '')
    put(live, 'many/keep.cfg', 'k')
    let turns = 0, on = true
    const spin = () => { if (on) { turns++; setImmediate(spin) } }
    setImmediate(spin)
    const scan = await scanCopyFiles(live, ['many/*.cfg'], { ...limits, lineEntries: 5000 })
    on = false
    check(scan.files.map(f => f.path)).toEqual(['many/keep.cfg'])
    check(turns, '找的这段时间里，别的事轮到了很多回').toBeGreaterThan(20)
  })
})

describe.runIf(process.platform === 'win32')('带上本地文件', () => {
  it.concurrent('新副本：被忽略规则挡着的本地文件带进去了；git 管的、副本里已经有的不动；项目里没有的跳过；项目文件夹一点没动', async ({ expect }) => {
    const { live, host, branch, prepare, t } = await rig({ copyFiles: ['.env', 'config/*.json', 'app.txt', 'nope.txt', '.env.*', '本地 设置.json'] })
    put(live, '本地 设置.json', '{"中文":1,"够长":true}\n')
    const before = snapshot(live), b = await branch()
    expect(t(b.id).copyPrep, '建副本的地方什么都不用记').toBeUndefined()
    expect([text(b.wt, '.env'), text(b.wt, 'config/local.json')], '刚检出的副本里没有被忽略的文件').toEqual([undefined, undefined])
    // 分支在副本里已经有的：git 管的那个它改过了，另有一个自己建的、被忽略的
    put(b.wt, 'app.txt', '分支改过的\n'); put(live, '.env.local', 'L=用户的\n'); put(b.wt, '.env.local', 'L=分支自己的\n')
    const live2 = snapshot(live)
    expect(await prepare(b.id), '都顺利就不说话').toBe('')
    expect([text(b.wt, '.env'), text(b.wt, 'config/local.json'), text(b.wt, '本地 设置.json')]).toEqual(['KEY=用户的\n', '{"local":true}\n', '{"中文":1,"够长":true}\n'])
    expect([text(b.wt, 'app.txt'), text(b.wt, '.env.local'), text(b.wt, 'config/app.json')], '副本里已经有的绝不覆盖').toEqual(['分支改过的\n', 'L=分支自己的\n', '{}\n'])
    expect(existsSync(join(b.wt, 'nope.txt'))).toBe(false)
    expect(readdirSync(b.wt).filter(f => f.includes('tercet-dsh-part')), '不留临时文件').toEqual([])
    expect(git(b.wt, 'status', '--porcelain').trim(), '带进来的 git 不收').toBe('M app.txt')
    expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
    // 带进来的每一个都记下了路径；够长的（16 个字节以上）还记下内容的指纹，和 git 存它时算的一样
    expect(t(b.id).copyBrought).toEqual([{ path: '.env' }, { path: 'config/local.json' }, { path: '本地 设置.json', blob: git(b.wt, 'hash-object', '--', '本地 设置.json').trim() }])
    expect(snapshot(live), '项目文件夹只读').toEqual(live2); expect(Object.keys(before).sort()).toEqual(Object.keys(live2).filter(k => k !== '.env.local').sort())
    const said = await logged()
    expect(said).toMatch(new RegExp(`${b.id}：带进了 3 个本地文件[^\\n]*`)); expect(said).toContain('nope.txt')
    // 一个副本只做一次
    put(b.wt, '.env', '分支后来改的\n')
    expect(await prepare(b.id)).toBe(''); expect(text(b.wt, '.env')).toBe('分支后来改的\n')
    expect(host.threads.get(b.id)!.status).toBe('working')
  }, 240_000)

  it.concurrent('带进来的文件不进写回包，也不会被写回：分支改了它的本地配置，项目里那一份还是用户的', async ({ expect }) => {
    const { live, dl, host, service, branch, prepare, delivery, t } = await rig({ copyFiles: ['.env', 'config/local.json'] }), b = await branch()
    await prepare(b.id)
    put(b.wt, 'app.txt', 'v2\n'); put(b.wt, '.env', 'KEY=分支改的\n')
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths).toEqual(['app.txt'])
    expect(git(host.projects.get(t(b.id).projectId).workRepo, 'ls-tree', '-r', '--name-only', 'thread/' + b.id).split('\n').filter(Boolean).sort(), '分支的提交里也没有').toEqual(['.gitignore', 'app.txt', 'config/app.json'])
    expect(await runWriteback(service, b.id, 'Apply')).toMatchObject({ ok: true })
    expect([text(live, 'app.txt'), text(live, '.env'), text(live, 'config/local.json')]).toEqual(['v2\n', 'KEY=用户的\n', '{"local":true}\n'])
    const unpacked = join(dl, t(b.id).package!.name, 'files')
    expect(existsSync(join(unpacked, 'app.txt')) && !existsSync(join(unpacked, '.env')), '解开的包里只有改动的那个').toBe(true)
  }, 240_000)

  it.concurrent('分支把忽略规则改了、带进来的本地文件成了“新增”：不出包，说清楚怎么办；删掉副本里那一份就能交', async ({ expect }) => {
    const { live, branch, prepare, delivery, t } = await rig({ copyFiles: ['.env'] }), b = await branch()
    await prepare(b.id)
    put(b.wt, '.gitignore', 'config/local.json\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/带进副本的本地文件[\s\S]*\.env[\s\S]*从副本里删掉/)
    expect(t(b.id).package).toBeUndefined()
    rmSync(join(b.wt, '.env'))
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths).toEqual(['.gitignore']); expect(text(live, '.env')).toBe('KEY=用户的\n')
  }, 240_000)

  it.concurrent('带进来的本地文件换了个名字、换了个地方：照内容认得出，不出包，说清楚是哪个；不到 16 个字节的不照内容认，分支新建一个一模一样的小文件不会被拦', async ({ expect }) => {
    const { live, branch, prepare, delivery, t } = await rig({ copyFiles: ['.env', 'config/local.json', '.env.tiny', '.env.edge'] })
    // 两个够长的；一个差一个字节到 16，一个正好 16
    put(live, '.env', 'KEY=用户的本地密钥\n'); put(live, 'config/local.json', '{"local":true,"port":8080}\n')
    put(live, '.env.tiny', 'x'.repeat(15)); put(live, '.env.edge', 'y'.repeat(16))
    const b = await branch()
    expect(await prepare(b.id)).toBe('')
    const brought = Object.fromEntries(t(b.id).copyBrought!.map(x => [x.path, Boolean(x.blob)]))
    expect(brought, '都带进来了；15 个字节的那个不记指纹').toEqual({ '.env': true, 'config/local.json': true, '.env.tiny': false, '.env.edge': true })
    // 把 config 整个改名成 settings：忽略规则挡的是 config/local.json，settings/local.json 就成了 git 管的新文件
    renameSync(join(b.wt, 'config'), join(b.wt, 'settings'))
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/内容和插件带进副本的本地文件一模一样，不能进写回包：settings\/local\.json（和 config\/local\.json 一样）[\s\S]*从副本里删掉/)
    expect(t(b.id).package).toBeUndefined()
    rmSync(join(b.wt, 'settings', 'local.json'))
    // 把 .env 抄成一个没被忽略的名字：一样拦下。正好 16 个字节的那个也拦
    put(b.wt, 'env-backup.txt', readFileSync(join(b.wt, '.env')))
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/env-backup\.txt（和 \.env 一样）/)
    rmSync(join(b.wt, 'env-backup.txt')); put(b.wt, 'edge.txt', 'y'.repeat(16))
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/edge\.txt（和 \.env\.edge 一样）/)
    rmSync(join(b.wt, 'edge.txt'))
    // 15 个字节的那个：分支新建一个内容一模一样的文件，照常交（它本身那个路径仍然进不了包）
    put(b.wt, 'tiny.txt', 'x'.repeat(15))
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths.sort()).toEqual(['config/app.json', 'settings/app.json', 'tiny.txt']); expect(text(live, 'config/local.json')).toBe('{"local":true,"port":8080}\n')
  }, 240_000)

  it.concurrent('已完成的分支副本的文件夹没了、重新启用时建回来：本地文件再带一次，准备命令再跑一次（下次开工时做）', async ({ expect }) => {
    const { service, branch, prepare, t, setups, lose } = await rig({ copyFiles: ['.env'], copySetup: 'Set-Content -LiteralPath .env.ran -Value ran' }), b = await branch()
    await prepare(b.id)
    const first = copyFolderId(b.wt)
    expect([text(b.wt, '.env'), setups().length, t(b.id).copyPrep]).toEqual(['KEY=用户的\n', 1, { dir: first, step: 'done' }])
    await service.completeThread(t(b.id), 'user')
    lose(b.wt)
    expect(await service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([text(b.wt, 'app.txt'), text(b.wt, '.env'), text(b.wt, '.env.ran')], '建回来的副本里只有 git 管的').toEqual(['v1\n', undefined, undefined])
    expect(copyFolderId(b.wt)).not.toBe(first)
    expect(await prepare(b.id)).toBe('')
    expect([text(b.wt, '.env'), text(b.wt, '.env.ran')?.trim(), setups().length]).toEqual(['KEY=用户的\n', 'ran', 2]); expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
  }, 240_000)

  it.concurrent('准备过没有，只看登记里的文件夹编号和现在的对不对得上：副本建回来了、登记却没来得及改（DSH 正好被关掉），下次开工照样准备', async ({ expect }) => {
    const { branch, prepare, t, setups, rebuild } = await rig({ copyFiles: ['.env'], copySetup: MARK }), b = await branch()
    await prepare(b.id)
    const first = t(b.id).copyPrep
    expect(first).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
    rebuild(b)
    expect([t(b.id).copyPrep, text(b.wt, '.env'), existsSync(join(b.wt, 'made'))], '登记还说“做完了”，其实是个什么都没带的新文件夹').toEqual([first, undefined, false])
    expect(await prepare(b.id)).toBe('')
    expect([text(b.wt, '.env'), text(b.wt, 'made/saw-env.txt')?.trim(), setups().length]).toEqual(['KEY=用户的\n', 'yes', 2])
    expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
    // 同一个文件夹：叫几次都不重来
    expect(await prepare(b.id)).toBe(''); expect(setups().length).toBe(2)
  }, 240_000)

  it.concurrent('文件夹在不等于副本建成了：git 不认得的半个文件夹，不往里带文件、不跑命令，告诉分支；登记了还没放文件的先照它的 git 分支重建再准备；文件夹不在的不动', async ({ expect }) => {
    const { work, branch, prepare, t, setups, lose } = await rig({ copyFiles: ['.env'], copySetup: 'Set-Content -LiteralPath .env.ran -Value ran' }), b = await branch()
    // 副本的文件夹没了；DSH 把它建回来的时候中途被关掉，留下半个文件夹（git 还不认得它）
    lose(b.wt); mkdirSync(b.wt); put(b.wt, 'app.txt', '只检出了一半\n')
    const note = await prepare(b.id)
    expect([readdirSync(b.wt), setups().length], '半个文件夹原样没动').toEqual([['app.txt'], 0])
    expect(note).toMatch(/本地文件没能带进来/); expect(note).toMatch(/没能看清副本现在的样子[\s\S]*准备命令没有跑/)
    // 里面的文件被人删光了（git 眼里就是“文件全被删了”）。命令不起，也不往里带文件
    const half = await branch()
    for (const name of readdirSync(half.wt)) if (name !== '.git') rmSync(join(half.wt, name), { recursive: true })
    const said = await prepare(half.id)
    expect([readdirSync(half.wt), setups().length]).toEqual([['.git'], 0])
    expect(said).toMatch(/\.env：副本的忽略规则没挡着它/); expect(said).toMatch(/副本里已经有没提交的改动，用户给新副本定的准备命令没有跑/)
    // DSH 建副本是先登记、再往里放文件、最后写索引：登记了、没有索引，一看就是没建完的。先重建、核对过，再照常准备
    const cut = await branch()
    lose(cut.wt); git(work, 'worktree', 'add', '-q', '--no-checkout', cut.wt, 'thread/' + cut.id)
    expect(await prepare(cut.id)).toBe('')
    expect([git(cut.wt, 'status', '--porcelain', '--untracked-files=no').trim(), text(cut.wt, '.env'), text(cut.wt, '.env.ran')?.trim(), t(cut.id).copyAway]).toEqual(['', 'KEY=用户的\n', 'ran', undefined])
    // 文件夹不在：什么都不做，登记也不动
    const c = await branch()
    await prepare(c.id)
    const was = t(c.id).copyPrep
    lose(c.wt)
    expect(await prepare(c.id)).toBe(''); expect([existsSync(c.wt), setups().length, t(c.id).copyPrep]).toEqual([false, 2, was])
  }, 240_000)

  it.concurrent('链接指到项目外面的不带；副本里的文件夹指到副本外面的不往里写：一个字节都没写出去，分支被告知缺了哪个', async ({ expect }) => {
    const { root, live, outside, branch, prepare } = await rig({ copyFiles: ['linked/secret.txt', 'linked/*', 'out.env', 'cfg/local.json', '.env'] })
    // 项目里：一个联接指到项目外面的文件夹；一个文件链接指到项目外面的文件（这台电脑不让建文件链接就只考联接）
    put(outside, 'secret.txt', '外面的\n'); symlinkSync(outside, join(live, 'linked'), 'junction')
    put(live, 'cfg/local.json', '{"c":1}\n')
    let fileLink = true
    try { symlinkSync(join(outside, 'secret.txt'), join(live, 'out.env'), 'file') } catch { fileLink = false }
    put(live, '.gitignore', readFileSync(join(live, '.gitignore'), 'utf8') + 'out.env\n')
    const b = await branch(), elsewhere = join(root, 'elsewhere')
    // 副本里：cfg 是个指到副本外面的联接
    mkdirSync(elsewhere); symlinkSync(elsewhere, join(b.wt, 'cfg'), 'junction')
    const note = await prepare(b.id)
    expect(readdirSync(elsewhere), '副本外面什么都没多').toEqual([]); expect(readdirSync(outside)).toEqual(['secret.txt'])
    expect([existsSync(join(b.wt, 'linked')), existsSync(join(b.wt, 'out.env'))]).toEqual([false, false])
    expect(readFileSync(join(b.wt, '.env'), 'utf8'), '别的照常带').toBe('KEY=用户的\n')
    expect(note).toMatch(/^（插件提示，不是用户说的）/); expect(note).toContain('没带进来'); expect(note).toMatch(/cfg\/local\.json：它在副本里的位置指到了副本外面/)
    if (fileLink) expect(note).toMatch(/out\.env：是个链接，指到项目外面/)
    expect(note).not.toContain('外面的'); expect(note).not.toContain('- .env')
  }, 240_000)

  it.concurrent('大小有上限：一个文件太大的不带，加起来太大的后面的不带，都告诉分支；一个文件没抄成不耽误别的', async ({ expect }) => {
    const { live, service, branch, prepare } = await rig({ copyFiles: ['.env', '.env.*'] })
    service.prep.limits = { ...service.prep.limits, fileBytes: 30, totalBytes: 40 }
    put(live, '.env.a', 'a'.repeat(20)); put(live, '.env.b', 'b'.repeat(20)); put(live, '.env.huge', 'h'.repeat(31))
    const b = await branch()
    // .env.a 在副本里要落脚的临时名字上有个文件夹：这一个抄不成
    mkdirSync(join(b.wt, '.env.a.tercet-dsh-part'))
    const note = await prepare(b.id)
    expect(text(b.wt, '.env')).toBe('KEY=用户的\n'); expect(text(b.wt, '.env.b')).toBe('b'.repeat(20))
    expect([existsSync(join(b.wt, '.env.a')), existsSync(join(b.wt, '.env.huge'))]).toEqual([false, false])
    expect(note).toMatch(/\.env\.huge：太大（超过 30 字节）/); expect(note).toMatch(/\.env\.a：没抄成/)
    // 加起来超了：先到的带，后面的不带
    service.prep.limits = { ...service.prep.limits, totalBytes: 25 }
    rmSync(join(live, '.env.a'))
    const c = await branch(), second = await prepare(c.id)
    expect(text(c.wt, '.env')).toBe('KEY=用户的\n'); expect(existsSync(join(c.wt, '.env.b'))).toBe(false)
    expect(second).toMatch(/\.env\.b：和前面的加起来太大（一个副本一共最多带 25 字节）/)
  }, 240_000)

  it.concurrent('主线里有的、副本的忽略规则不挡的，都不带：不会把分支删掉的文件变回来，也不会变成分支的改动', async ({ expect }) => {
    const { live, work, branch, prepare, t } = await rig({ copyFiles: ['config/app.json', 'keep.me', '.env'] }), b = await branch()
    // 分支自己删了一个 git 管的文件；项目里又多了一个文件，主线还没收（副本的忽略规则不挡它）
    rmSync(join(b.wt, 'config', 'app.json')); put(live, 'keep.me', '用户刚放的\n')
    const note = await prepare(b.id)
    expect([existsSync(join(b.wt, 'config', 'app.json')), existsSync(join(b.wt, 'keep.me')), text(b.wt, '.env')]).toEqual([false, false, 'KEY=用户的\n'])
    expect(note).toMatch(/keep\.me：副本的忽略规则没挡着它/); expect(note).not.toContain('app.json')
    expect(t(b.id).copyBrought!.map(x => x.path)).toEqual(['.env'])
    expect(git(work, 'status', '--porcelain', '--', '.', ':(exclude).agents')).toBe('')
  }, 240_000)

  it.concurrent('DSH 在往副本里写的时候被关掉：下次开工先把半个的清掉，再照常带完，指纹也补上', async ({ expect }) => {
    const { live, branch, prepare, t, host } = await rig({ copyFiles: ['.env', 'config/local.json'] })
    put(live, '.env', 'KEY=用户的本地密钥\n'); put(live, 'config/local.json', '{"local":true,"port":8080}\n')
    const b = await branch()
    // 上次记下了要写这两个，.env 写了一半、config/local.json 已经写完
    put(b.wt, '.env.tercet-dsh-part', 'KEY=用'); put(b.wt, 'config/local.json', '{"local":true,"port":8080}\n')
    await host.threads.update(b.id, (x: ThreadRecord) => ({ ...x, copyPrep: { dir: copyFolderId(b.wt), step: 'files', writing: ['.env', 'config/local.json'] }, copyBrought: [{ path: '.env' }, { path: 'config/local.json' }] }))
    expect(await prepare(b.id)).toBe('')
    expect([text(b.wt, '.env'), text(b.wt, 'config/local.json'), existsSync(join(b.wt, '.env.tercet-dsh-part'))]).toEqual(['KEY=用户的本地密钥\n', '{"local":true,"port":8080}\n', false])
    expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' }); expect(git(b.wt, 'status', '--porcelain')).toBe('')
    expect([...t(b.id).copyBrought!].sort((x, y) => x.path.localeCompare(y.path))).toEqual(['.env', 'config/local.json'].map(path => ({ path, blob: git(b.wt, 'hash-object', '--', path).trim() })))
  }, 240_000)

  it.concurrent('没设置这两项的项目（0.2.13 的登记）：和原来一模一样，不记账、不跑命令、不碰文件；开工、交付、写回都走不到新加的那几步', async ({ expect }) => {
    const { live, service, branch, prepare, t, confined, lose, agentOf, delivery } = await rig(), b = await branch()
    expect(Object.keys(t(b.id)).filter(k => k.startsWith('copy'))).toEqual([])
    // 新加的那几步，谁走到谁出错：下面一整套照常做完，就说明一步都没走到
    const never = () => { throw new Error('没设置这两项的项目不该走到这里') }
    for (const name of ['prepare', 'bring', 'setup', 'settle', 'status', 'record', 'untold', 'blobs']) (service.prep as any)[name] = never
    const before = snapshot(b.wt), ran = confined.length, liveBefore = snapshot(live)
    expect(await prepare(b.id)).toBe('')
    expect(confined.length, '一条命令都没跑').toBe(ran); expect(snapshot(b.wt)).toEqual(before); expect(snapshot(live)).toEqual(liveBefore)
    // 开工（过每一步开始前的关口）、交付、写回
    const { agent, step } = agentOf(b.id)
    expect(await step(1)).toEqual({ kind: 'enter', notes: [] })
    agent.status = 'idle'
    put(b.wt, 'app.txt', 'v2\n')
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths).toEqual(['app.txt'])
    expect(await runWriteback(service, b.id, 'Apply')).toMatchObject({ ok: true }); expect(text(live, 'app.txt')).toBe('v2\n')
    expect(stateFor(service, 'coordinator-session').threads.find(x => x.id === b.id)).not.toHaveProperty('preparing')
    // 建回来也一样
    await service.completeThread(t(b.id), 'user'); lose(b.wt)
    expect(await service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect(Object.keys(t(b.id)).filter(k => k.startsWith('copy'))).toEqual([]); expect(await prepare(b.id)).toBe(''); expect(confined.filter(c => c.argv.includes('-Command'))).toEqual([])
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('准备命令', () => {
  it.concurrent('在副本里、关在这个分支自己的沙箱里跑一次：排在带文件后面，只能写这个副本；顺利就不说话，只记一行日志', async ({ expect }) => {
    const { live, branch, prepare, t, setups } = await rig({ copyFiles: ['.env'], copySetup: MARK }), b = await branch(), liveBefore = snapshot(live)
    let slow = 0
    expect(await prepare(b.id, signal, () => { slow++ })).toBe('')
    expect(text(b.wt, 'made/marker.txt')!.trim().toLowerCase(), '当前目录就是副本').toBe(b.wt.toLowerCase())
    expect(text(b.wt, 'made/saw-env.txt')!.trim(), '本地文件先到位').toBe('yes')
    expect(slow, '要等一会儿：先回用户一句').toBe(1)
    const ran = setups()
    expect(ran).toHaveLength(1)
    expect(ran[0].policy).toEqual({ mode: 'workspace-write', workspaceRoot: b.wt }) // 和出包前的检查命令一样：可写的只有这个副本
    expect(ran[0].argv.slice(0, -1)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'])
    expect(JSON.stringify(ran[0].policy)).not.toContain(basename(dirname(live)) + '\\\\live')
    expect(snapshot(live)).toEqual(liveBefore)
    expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' }); expect(t(b.id).status).toBe('working')
    expect(await logged()).toMatch(new RegExp(`${b.id}：准备命令跑完了（\\d+ 秒）`))
    // 不再跑第二遍
    rmSync(join(b.wt, 'made'), { recursive: true }); expect(await prepare(b.id)).toBe(''); expect(existsSync(join(b.wt, 'made'))).toBe(false); expect(setups()).toHaveLength(1)
  }, 240_000)

  it.concurrent('失败了：照常开工，把退出码、命令和输出的最后一段告诉分支；不自动再跑', async ({ expect }) => {
    const { branch, prepare, t, setups } = await rig({ copySetup: "Write-Output 'half done'; [Console]::Error.WriteLine('boom here'); exit 3" }), b = await branch()
    const note = await prepare(b.id)
    expect(note).toMatch(/^（插件提示，不是用户说的）用户给新副本定的准备命令没跑完（退出码 3，跑了 \d+ 秒）：Write-Output 'half done'/)
    for (const part of ['half done', 'boom here', '只能写这个副本里面', '不会自动再跑', 'thread_ask_user']) expect(note).toContain(part)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done' }); expect(t(b.id).status).toBe('working')
    // 再叫：命令不重跑；那句话它还没看到（对话记录里没有），所以还交给它
    expect(await prepare(b.id)).toBe(note); expect(setups()).toHaveLength(1)
    expect(await logged()).toContain(`${b.id}：准备命令没跑完（退出码 3`)
  }, 240_000)

  it.concurrent('超时：停掉它，照常开工，告诉分支，不再跑；跑不起来的命令也一样', async ({ expect }) => {
    const { service, branch, prepare, t, host, pid, setups } = await rig({ copySetup: "Write-Output 'started'; Start-Sleep -Seconds 120" }), b = await branch()
    service.prep.limits = { ...service.prep.limits, setupMs: 4000 }
    const began = Date.now(), note = await prepare(b.id)
    expect(Date.now() - began, '没有等它睡完').toBeLessThan(60_000)
    expect(note).toMatch(/准备命令没跑完（跑了 \d+ 分钟还没完，已经停掉）/); expect(t(b.id).copyPrep).toMatchObject({ step: 'done' })
    expect(await prepare(b.id)).toBe(note); expect(setups(), '超时不算被打断：不再起第二次').toHaveLength(1)
    // 沙箱起不来：没跑起来，也只是告诉它
    const c = await branch()
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, copySetup: 'Write-Output hi' }))
    const sandbox = host.ctx.sandbox as unknown as { confine: unknown }, confine = sandbox.confine
    sandbox.confine = async (argv: string[], ...rest: unknown[]) => { if (argv.includes('-Command')) throw new Error('SANDBOX_UNAVAILABLE'); return (confine as (...a: unknown[]) => unknown)(argv, ...rest) }
    try { expect(await prepare(c.id)).toMatch(/准备命令没跑完（没跑起来：[^）]*SANDBOX_UNAVAILABLE/) } finally { sandbox.confine = confine }
    expect(t(c.id).copyPrep).toMatchObject({ step: 'done' })
  }, 240_000)

  it.concurrent('它改了、删了副本里原有的文件：跑完改回去，不会变成分支的改动；副本里本来就有、git 不认识的东西不动、不算它的；它新留下的记下来，告诉分支', async ({ expect }) => {
    const { branch, prepare, t } = await rig({ copySetup: "Set-Content -LiteralPath app.txt -Value changed; Remove-Item -LiteralPath config/app.json; Set-Content -LiteralPath stray.lock -Value x; Add-Content -LiteralPath mine.txt -Value more; New-Item -ItemType Directory -Force made | Out-Null; Set-Content -LiteralPath made/dep.txt -Value d" }), b = await branch()
    // 命令起之前副本里就有的一个 git 不认识的文件（不是命令留下的）
    put(b.wt, 'mine.txt', '本来就有的\n')
    const note = await prepare(b.id)
    expect([text(b.wt, 'app.txt'), text(b.wt, 'config/app.json')], '原有的文件和跑之前一样').toEqual(['v1\n', '{}\n'])
    expect(text(b.wt, 'made/dep.txt')!.trim(), '装出来的东西留着').toBe('d')
    expect(text(b.wt, 'mine.txt'), '本来就有的那个，命令动过也不替它改回去、不删').toMatch(/^本来就有的\r?\nmore/)
    expect(git(b.wt, 'status', '--porcelain').trim().split('\n')).toEqual(['?? mine.txt', '?? stray.lock'])
    expect(note).toMatch(/这些是准备命令留下的[\s\S]*- stray\.lock[\s\S]*进不了写回包[\s\S]*\.gitignore/)
    for (const part of ['app.txt', 'mine.txt', '没跑完']) expect(note).not.toContain(part)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done', left: ['stray.lock'] })
    expect(await logged()).toMatch(/改回去的[^\n]*app\.txt/)
  }, 240_000)

  it.concurrent('副本里已经有没提交的改动（不是刚建好的样子）：命令不起，分支手上的活一个字都不动，告诉它', async ({ expect }) => {
    const { branch, prepare, t, setups } = await rig({ copySetup: 'Add-Content -LiteralPath app.txt -Value changed; Add-Content -LiteralPath config/app.json -Value changed' }), b = await branch()
    // 分支改到一半的活：一个改了没存进暂存区，一个已经存进暂存区。准备命令要是跑了，会再改这两个文件
    put(b.wt, 'app.txt', '分支改到一半\n'); put(b.wt, 'config/app.json', '{"分支":1}\n'); git(b.wt, 'add', 'config/app.json')
    const status = git(b.wt, 'status', '--porcelain'), staged = git(b.wt, 'diff', '--cached'), note = await prepare(b.id)
    expect([text(b.wt, 'app.txt'), text(b.wt, 'config/app.json'), git(b.wt, 'status', '--porcelain'), git(b.wt, 'diff', '--cached')], '改到一半的、存进暂存区的都原样').toEqual(['分支改到一半\n', '{"分支":1}\n', status, staged])
    expect(setups(), '命令没有起').toHaveLength(0)
    expect(note).toMatch(/副本里已经有没提交的改动，用户给新副本定的准备命令没有跑[\s\S]*Add-Content -LiteralPath app\.txt/)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done' })
    expect(await prepare(b.id)).toBe(note); expect(setups(), '以后也不补跑').toHaveLength(0)
  }, 240_000)

  it.concurrent('还没起进程就被停下了（沙箱刚套好的那一下）：什么都不记，下次开工照常跑', async ({ expect }) => {
    const { host, branch, prepare, t, shells } = await rig({ copySetup: MARK }), b = await branch()
    const stop = new AbortController(), sandbox = host.ctx.sandbox as unknown as { confine: (...a: unknown[]) => unknown }, confine = sandbox.confine
    sandbox.confine = async (argv: unknown, ...rest: unknown[]) => { if ((argv as string[]).includes('-Command')) stop.abort(new Error('用户停了')); return confine(argv, ...rest) }
    try { await expect(prepare(b.id, stop.signal)).rejects.toThrow('用户停了') } finally { sandbox.confine = confine }
    expect([shells(), existsSync(join(b.wt, 'made')), t(b.id).copyPrep], '进程没起，也没记成“起了”').toEqual([0, false, { dir: copyFolderId(b.wt), step: 'files' }])
    expect(await prepare(b.id)).toBe('')
    expect([shells(), existsSync(join(b.wt, 'made', 'marker.txt')), t(b.id).copyPrep]).toEqual([1, true, { dir: copyFolderId(b.wt), step: 'done' }])
  }, 240_000)

  it.concurrent('正记“起了”那一笔的时候被停下了：进程不起，那一笔退回去，下次照常跑，不占“最多两次”的数', async ({ expect }) => {
    const { host, branch, prepare, t, shells } = await rig({ copySetup: MARK }), b = await branch()
    const stop = new AbortController(), update = host.threads.update.bind(host.threads)
    const steps: string[] = []
    host.threads.update = async (key: string, fn: (v: ThreadRecord) => ThreadRecord) => {
      const next = await update(key, fn)
      if (next.copyPrep) steps.push(next.copyPrep.step + (next.copyPrep.starts ?? ''))
      if (next.copyPrep?.step === 'setup' && !stop.signal.aborted) stop.abort(new Error('用户停了'))
      return next
    }
    await expect(prepare(b.id, stop.signal)).rejects.toThrow('用户停了')
    expect(steps, '先记上“起了”，发现被停下了又退回去').toEqual(['files', 'setup1', 'files'])
    expect([shells(), t(b.id).copyPrep]).toEqual([0, { dir: copyFolderId(b.wt), step: 'files' }])
    expect(await prepare(b.id)).toBe(''); expect([shells(), existsSync(join(b.wt, 'made', 'marker.txt'))]).toEqual([1, true])
    expect(steps.slice(3), '真起的那一下才记“起了”，这是第一次').toEqual(['setup1', 'done'])
  }, 240_000)

  it.concurrent('跑着的时候用户按了停：命令停掉、它改到一半的文件改回去、这一步不放行；下次开工再起一次，跑完就不再说什么', async ({ expect }) => {
    const { service, branch, prepare, t, setups } = await rig({ copySetup: HANG_ONCE }), b = await branch()
    const stop = new AbortController(), began = Date.now()
    const waiting = prepare(b.id, stop.signal)
    // 等它真的跑起来、改了文件再停
    expect(await until(() => text(b.wt, 'app.txt') !== 'v1\n')).toBe(true)
    expect(stateFor(service, 'coordinator-session').threads.find(x => x.id === b.id), '命令跑着的时候，右栏这一行知道它在准备副本').toMatchObject({ preparing: true })
    // 这时候又来一次（中控让它重新出包）：排在后面等，不另起一个；等的时候被喊停，马上就不等了
    const other = new AbortController(), second = prepare(b.id, other.signal)
    other.abort(new Error('后到的不等了'))
    await expect(second).rejects.toThrow('后到的不等了'); expect(setups()).toHaveLength(1)
    stop.abort(new Error('用户停了'))
    await expect(waiting).rejects.toThrow('用户停了')
    expect(Date.now() - began).toBeLessThan(100_000)
    expect(t(b.id).copyPrep, '记成起过一次、被打断了').toEqual({ dir: copyFolderId(b.wt), step: 'files', starts: 1 })
    expect(text(b.wt, 'app.txt'), '它改到一半的原有文件改回去了').toBe('v1\n')
    expect(stateFor(service, 'coordinator-session').threads.find(x => x.id === b.id)).not.toHaveProperty('preparing')
    // 被打断的再起一次
    expect(await prepare(b.id)).toBe('')
    expect([setups().length, text(b.wt, 'made/done.txt')?.trim(), t(b.id).copyPrep]).toEqual([2, 'ok', { dir: copyFolderId(b.wt), step: 'done' }])
  }, 240_000)

  it.concurrent('被打断了两次：不再起第三次，告诉分支；失败的、超时的一次都不重来（见上面两项）', async ({ expect }) => {
    const { branch, prepare, t, setups } = await rig({ copySetup: "Add-Content -LiteralPath app.txt -Value more; Start-Sleep -Seconds 120" }), b = await branch()
    for (const n of [1, 2]) {
      const stop = new AbortController(), waiting = prepare(b.id, stop.signal)
      expect(await until(() => text(b.wt, 'app.txt') !== 'v1\n')).toBe(true)
      stop.abort(new Error('用户停了'))
      await expect(waiting).rejects.toThrow('用户停了')
      expect([text(b.wt, 'app.txt'), t(b.id).copyPrep]).toEqual(['v1\n', { dir: copyFolderId(b.wt), step: 'files', starts: n }])
    }
    const note = await prepare(b.id)
    expect(setups(), '一共只起过两次').toHaveLength(2)
    expect(note).toMatch(/^（插件提示，不是用户说的）用户给新副本定的准备命令起了 2 次都被打断了[\s\S]*不会再自动跑：Add-Content/)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done' })
  }, 240_000)

  it.concurrent('跑到一半 DSH 被关掉：下次开工先把它改过的文件改回去，再起一次；已经起过两次的只改回去、不再起，告诉分支', async ({ expect }) => {
    const { host, pid, branch, prepare, t, setups, killedMidSetup } = await rig({ copyFiles: ['.env'], copySetup: MARK }), b = await branch(), c = await branch(), d = await branch()
    for (const x of [b, c, d]) await prepare(x.id)
    expect(setups()).toHaveLength(3)
    // 登记停在“起了、结果没记下”上；副本里留着命令改了一半的文件（一个改了，一个删了）和它新留下的一个
    for (const x of [b, c, d]) { put(x.wt, 'app.txt', 'half\n'); rmSync(join(x.wt, 'config', 'app.json')); put(x.wt, 'leftover.tmp', 'x') }
    await killedMidSetup(b); await killedMidSetup(c, { starts: 2 }); await killedMidSetup(d)
    // 敢改回去凭的是：登记停在 setup 上，说明命令起的时候这些文件一个都没改，之后也没放行过这个分支的任何一步
    expect(await prepare(b.id)).toMatch(/这些是准备命令留下的[\s\S]*- leftover\.tmp/)
    expect([text(b.wt, 'app.txt'), text(b.wt, 'config/app.json'), setups().length], '改回去了，又起了一次').toEqual(['v1\n', '{}\n', 4])
    expect(t(b.id).copyPrep).toMatchObject({ dir: copyFolderId(b.wt), step: 'done', left: ['leftover.tmp'] })
    const note = await prepare(c.id)
    expect([text(c.wt, 'app.txt'), text(c.wt, 'config/app.json'), setups().length], '改回去了，没有再起').toEqual(['v1\n', '{}\n', 4])
    expect(note).toMatch(/准备命令起了 2 次都被打断了/); expect(note).toMatch(/- leftover\.tmp/)
    // 这期间用户把两项设置都清掉了：照样先改回去，只是不再起
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, copyFiles: undefined, copySetup: undefined }))
    expect(await prepare(d.id)).toMatch(/- leftover\.tmp/)
    expect([text(d.wt, 'app.txt'), text(d.wt, 'config/app.json'), setups().length, t(d.id).copyPrep?.step]).toEqual(['v1\n', '{}\n', 4, 'done'])
    expect(await logged()).toMatch(/准备命令改过的原有文件改回去了\n[^\n]*改回去的[^\n]*config\/app\.json/)
  }, 240_000)

  it.concurrent('跑到一半 DSH 被关掉：哪几个本地文件没带进来，上次没来得及说的这次照样说', async ({ expect }) => {
    const { live, service, branch, prepare, killedMidSetup } = await rig({ copyFiles: ['.env', '.env.huge'], copySetup: MARK })
    service.prep.limits = { ...service.prep.limits, fileBytes: 30 }
    put(live, '.env.huge', 'h'.repeat(31))
    const b = await branch()
    expect(await prepare(b.id)).toMatch(/\.env\.huge：太大/)
    // 另一个副本：带文件时就知道缺一个，话还没交出去，准备命令跑着的时候 DSH 被关掉了
    const c = await branch()
    put(c.wt, '.env', 'KEY=用户的\n'); await killedMidSetup(c)
    expect(await prepare(c.id)).toMatch(/\.env\.huge：太大/)
  }, 240_000)

  it.concurrent('跑到一半 DSH 被关掉，之后它的对话里却有走过的步子（那几步没经过插件）：副本里可能有它自己的活，不改回去、不再起，告诉它', async ({ expect }) => {
    const { service, branch, prepare, t, setups, killedMidSetup, agentOf, delivery } = await rig({ copySetup: MARK }), b = await branch()
    await prepare(b.id)
    await killedMidSetup(b, { at: Date.now() - 60_000 })
    // 起命令以后，它干过活：改了一个文件还没提交
    const { events } = agentOf(b.id)
    events.push({ type: 'step/start', time: Date.now() - 30_000, data: { turn: 1, step: 1 } } as never)
    put(b.wt, 'app.txt', '它自己改的\n')
    const note = await prepare(b.id)
    expect([text(b.wt, 'app.txt'), setups().length, t(b.id).copyPrep?.step, t(b.id).copyPrep?.unsure], '一个字都没动，命令也没再起；说不清是谁改的那个文件记下了').toEqual(['它自己改的\n', 1, 'done', ['app.txt']])
    expect(note).toMatch(/上次跑到一半 DSH 被关掉了。那以后你已经在这个副本里干过活[\s\S]*没有替你改回去，也没有再跑：\n- app\.txt\n[\s\S]*git checkout -- <文件>/)
    // 带着说不清的文件出不了包，说清楚是哪个、怎么办
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/没能核对[\s\S]*不能进写回包：app\.txt。把它们改回项目里原来的样子/)
    expect(t(b.id).copyPrep?.unsure).toEqual(['app.txt'])
    // 改回去、交一次（这时没有别的改动）：这一条自己就过去了
    put(b.wt, 'app.txt', 'v1\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/没有改动/)
    expect(t(b.id).copyPrep?.unsure).toBeUndefined()
    // 以后确实要改它，照常交
    put(b.wt, 'app.txt', 'v2\n'); await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths).toEqual(['app.txt'])
    // 起命令之前的步子不算：照常改回去、再起一次
    const c = await branch()
    await prepare(c.id); put(c.wt, 'app.txt', 'half\n'); await killedMidSetup(c)
    agentOf(c.id).events.push({ type: 'step/start', time: Date.now() - 60_000, data: { turn: 1, step: 1 } } as never)
    expect(await prepare(c.id)).toBe(''); expect([text(c.wt, 'app.txt'), setups().length]).toEqual(['v1\n', 3])
    // 说不清的文件多到记不下：记得下的照记，记不下的明说，不装作都记了
    const d = await branch()
    await prepare(d.id); await killedMidSetup(d, { at: Date.now() - 60_000 })
    agentOf(d.id).events.push({ type: 'step/start', time: Date.now() - 30_000, data: { turn: 1, step: 1 } } as never)
    put(d.wt, 'app.txt', '它自己改的\n'); put(d.wt, 'config/app.json', '{"它":1}\n')
    service.prep.limits = { ...service.prep.limits, left: 1 }
    expect(await prepare(d.id)).toMatch(/- app\.txt\n[\s\S]*还有 1 个改过的文件多得记不下，插件拦不了/); expect(t(d.id).copyPrep?.unsure).toEqual(['app.txt'])
  }, 240_000)

  it.concurrent('登记退回到“命令跑完了、只差把它改过的文件改回去”那一下，其实早就改好、分支又干过活：照它的对话记录看，不改回去；对话没开着的去存下来的记录里找，读不到的也不改', async ({ expect }) => {
    const { service, host, branch, prepare, t, killedMidSetup, agentOf } = await rig({ copySetup: MARK }), at = Date.now() - 60_000
    const back = async () => { const b = await branch(); await prepare(b.id); await killedMidSetup(b, { at, said: '命令没跑完' }); put(b.wt, 'app.txt', '它自己改的\n'); return b }
    const a = await back(); agentOf(a.id).events.push({ type: 'step/start', time: Date.now() - 30_000, data: { turn: 1, step: 1 } } as never)
    expect(await prepare(a.id)).toContain('没有替你改回去'); expect([text(a.wt, 'app.txt'), t(a.id).copyPrep?.unsure]).toEqual(['它自己改的\n', ['app.txt']])
    // 对话没开着
    const get = (host.ctx as any).get; let events = async (_r: unknown): Promise<unknown> => ({ records: [{ event: { type: 'step/start', time: Date.now() - 30_000, seq: 1 } }], hasMore: false })
    ;(host.ctx as any).get = (name: string) => name === 'sessionController' ? { events: (r: unknown) => events(r) } : get(name)
    const b = await back(); expect(await prepare(b.id)).toContain('没有替你改回去'); expect(text(b.wt, 'app.txt')).toBe('它自己改的\n')
    events = async () => { throw new Error('读不到') }; const c = await back(); expect(await prepare(c.id)).toContain('没有替你改回去'); expect(text(c.wt, 'app.txt')).toBe('它自己改的\n')
    // 那以后真没走过步子：照旧改回去
    events = async () => ({ records: [{ event: { type: 'step/start', time: at - 1000, seq: 1 } }], hasMore: false }); const d = await back(); expect(await prepare(d.id)).toContain('命令没跑完'); expect(text(d.wt, 'app.txt')).toBe('v1\n')
    expect(service.threads.get(d.id)!.copyPrep?.unsure).toBeUndefined()
  }, 240_000)

  it.concurrent('跑到一半 DSH 被关掉，命令改过的文件不会被当成分支的改动提交：开工时先改回去、再核对基线；闲着的时候替它换基线也让着', async ({ expect }) => {
    const { live, work, branch, prepare, t, killedMidSetup, agentOf, delivery, rebuild } = await rig({ copySetup: MARK }), b = await branch(), c = await branch(), e = await branch()
    for (const x of [b, c]) { await prepare(x.id); put(x.wt, 'app.txt', 'half\n'); await killedMidSetup(x) }
    // e 的副本是刚建回来、还没准备过的：准备命令随时可能起
    await prepare(e.id); rebuild(e)
    // 项目又动了：核对基线会替分支把没提交的改动先提交（“换基线前保存”），再换到新的样子上
    put(live, 'other.txt', '用户新加的\n')
    const head = (x: { id: string }) => git(work, 'rev-parse', 'thread/' + x.id).trim(), was = head(c)
    // 闲着的时候（别的分支刚写回）顺手替它换基线：这一笔还停在 setup 上，不动它
    expect(await delivery.refresh(c.id, signal, { idle: true })).toMatchObject({ moved: false })
    expect([head(c), text(c.wt, 'app.txt'), t(c.id).copyPrep?.step], '什么都没提交，留给它下次开工收拾').toEqual([was, 'half\n', 'setup'])
    // 还欠着准备的副本也一样不动：不然正替它提交的时候准备命令起了，改到一半的文件就提交进去了
    expect(await delivery.refresh(e.id, signal, { idle: true })).toMatchObject({ moved: false }); expect(existsSync(join(e.wt, 'other.txt'))).toBe(false)
    // 开工：先收拾（改回去、再起一次），再核对基线
    const { step } = agentOf(b.id)
    expect((await step(1)).kind).toBe('enter')
    expect([text(b.wt, 'app.txt'), text(b.wt, 'other.txt'), t(b.id).copyPrep?.step]).toEqual(['v1\n', '用户新加的\n', 'done'])
    expect(git(work, 'log', '--format=%s', 'main..thread/' + b.id).trim(), '分支上没有多出替它保存的提交').toBe('')
    expect(git(work, 'show', `thread/${b.id}:app.txt`)).toBe('v1\n')
  }, 240_000)

  it.concurrent('中控让它重新出包、副本却是刚建回来还没准备过的：先准备，检查命令才跑得起来', async ({ expect }) => {
    const { service, branch, prepare, t, confined, lose, delivery } = await rig({ copyFiles: ['.env'], copySetup: MARK, checkCommand: 'if (-not (Test-Path -LiteralPath made/marker.txt) -or -not (Test-Path -LiteralPath .env)) { Write-Output 没准备过; exit 1 }' }), b = await branch()
    const setups = () => confined.filter(c => c.argv.at(-1) === MARK)
    await prepare(b.id)
    put(b.wt, 'app.txt', 'v2\n')
    await delivery.deliver(b.id, summary, signal)
    const first = t(b.id).package!.name
    await service.completeThread(t(b.id), 'user'); lose(b.wt)
    expect(await service.reopenThread(t(b.id))).toMatchObject({ ok: true })
    expect([existsSync(join(b.wt, 'made')), existsSync(join(b.wt, '.env'))], '建回来的副本还没准备过').toEqual([false, false])
    await delivery.repackage(b.id, signal)
    expect([text(b.wt, 'made/saw-env.txt')?.trim(), setups().length]).toEqual(['yes', 2])
    expect(t(b.id).package!.name).not.toBe(first); expect(t(b.id).package!.paths).toEqual(['app.txt'])
    // 两边同时到（它自己开工、中控让它出包）：一个副本也只准备一次
    const c = await branch()
    await Promise.all([prepare(c.id), prepare(c.id), prepare(c.id)])
    expect(setups()).toHaveLength(3)
  }, 240_000)

  it.concurrent('带文件那一步出了错（讨论串没打开，跑不了 git）：告诉分支，不挡着开工', async ({ expect }) => {
    const { service, branch, prepare, t } = await rig({ copyFiles: ['.env'] }), b = await branch()
    const policyFor = service.policyFor.bind(service)
    service.policyFor = () => { throw new Error('讨论串对话现在没有打开') }
    let note = ''
    try { note = await prepare(b.id) } finally { service.policyFor = policyFor }
    expect(note).toMatch(/本地文件没能带进来（讨论串对话现在没有打开）/); expect(existsSync(join(b.wt, '.env'))).toBe(false)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done' })
  }, 240_000)

  it.concurrent('准备命令起过、结果却记不下来（存储出错）：这一步不放行，下次开工照“被打断了”收拾', async ({ expect }) => {
    const { host, branch, prepare, t, setups, agentOf } = await rig({ copySetup: "Set-Content -LiteralPath app.txt -Value changed" }), b = await branch()
    const update = host.threads.update.bind(host.threads)
    let broken = true
    host.threads.update = async (key: string, fn: (v: ThreadRecord) => ThreadRecord) => {
      if (broken && fn(host.threads.get(key)).copyPrep?.step === 'done') throw new Error('磁盘满了')
      return update(key, fn)
    }
    const { step } = agentOf(b.id)
    expect((await step(1)).kind, '放行了的话，下次就分不清副本里哪些是命令改的').toBe('reject')
    expect([t(b.id).copyPrep?.step, t(b.id).copyPrep?.starts]).toEqual(['setup', 1])
    expect(t(b.id), '为什么没开工，写在分支上').toMatchObject({ status: 'waiting-user', failure: expect.stringMatching(/^卡住了：用户给新副本定的准备命令跑过了，结果没能记下来（磁盘满了）[\s\S]*再跟它说一句，插件就再试一次/) })
    broken = false
    expect(await prepare(b.id)).toBe('')
    expect([text(b.wt, 'app.txt'), setups().length, t(b.id).copyPrep?.step]).toEqual(['v1\n', 2, 'done'])
  }, 240_000)

  it.concurrent('准备命令改过的文件改不回去、或者跑完以后看不了副本的样子：副本就还欠着准备。这一步不放行、哪条路都不替它提交，原因写在分支上；再说一句就再试，收拾好了照常开工，命令不重来，该说的话一句不少', async ({ expect }) => {
    const { live, work, host, service, branch, prepare, t, setups, agentOf, delivery } = await rig({ copySetup: "Set-Content -LiteralPath app.txt -Value changed; Write-Output 'install failed'; exit 3" }), b = await branch()
    // locked：文件被别的程序占着，改回去那一步（git checkout）做不成；blind：git 看不了副本的样子
    const run = service.git.bind(service)
    let locked = true, blind = false, armed = false
    service.git = ((policy, cwd, args, options) => (locked && args.includes('checkout')) || (blind && args.includes('status')) ? Promise.reject(new Error(blind ? 'git 出了错' : '文件被占着')) : run(policy, cwd, args, options)) as typeof service.git
    const sandbox = host.ctx.sandbox as unknown as { confine: (...a: unknown[]) => unknown }, confine = sandbox.confine
    sandbox.confine = async (argv: unknown, ...rest: unknown[]) => { if (armed && (argv as string[]).includes('-Command')) blind = true; return confine(argv, ...rest) }
    const { agent, step } = agentOf(b.id), head = () => git(work, 'rev-parse', 'thread/' + b.id).trim(), was = head()
    expect((await step(1)).kind).toBe('reject')
    expect(t(b.id)).toMatchObject({ status: 'waiting-user', copyPrep: { step: 'setup', starts: 1, said: expect.stringContaining('退出码 3') } })
    expect(t(b.id).failure).toMatch(/^卡住了：用户给新副本定的准备命令改动了项目里的这些文件，插件还没能把它们改回去（可能正被别的程序占着）：app\.txt。改回去之前这个分支不开工[\s\S]*再跟它说一句，插件就再试一次/)
    // 右栏：这个分支排在“等你确认”，那一行写的就是这个原因
    expect(stateFor(service, 'coordinator-session').threads.find(x => x.id === b.id)).toMatchObject({ status: 'waiting-user', failure: expect.stringContaining('还没能把它们改回去') })
    // 这期间哪条路都不替它提交：中控让它出包、它合并主线、闲着的时候替它换基线
    agent.status = 'idle'; put(live, 'other.txt', '用户新加的\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/还没能把它们改回去/)
    await expect(delivery.mergeMain(b.id)).rejects.toThrow(/副本还没准备好，现在不能替它提交/)
    expect(await delivery.refresh(b.id, signal, { idle: true })).toMatchObject({ moved: false })
    expect([head(), text(b.wt, 'app.txt')?.trim(), existsSync(join(b.wt, 'other.txt'))], '分支上什么都没多，命令改的还在副本里没提交').toEqual([was, 'changed', false])
    // 再说一句：还是改不回去，还是不放行；命令不重来
    expect((await step(2)).kind).toBe('reject'); expect([setups().length, t(b.id).status]).toEqual([1, 'waiting-user'])
    // 文件放开了：改回去，照常开工；命令不重来，它上次的结果这时候告诉分支
    locked = false
    const third = await step(3)
    expect(third.kind).toBe('enter'); expect(third.notes.map(n => n.content[0].text).join('\n')).toMatch(/准备命令没跑完（退出码 3[\s\S]*install failed/)
    expect([text(b.wt, 'app.txt'), setups().length, t(b.id).status, t(b.id).failure, t(b.id).copyPrep?.step]).toEqual(['v1\n', 1, 'working', undefined, 'done'])
    // 另一种：命令跑完以后 git 看不了副本的样子。一样还欠着；看得了了再收拾
    const c = await branch()
    armed = true
    await expect(prepare(c.id)).rejects.toThrow(/插件看不了副本现在的样子（git 出了错）[\s\S]*弄清楚之前这个分支不开工/)
    expect([t(c.id).copyPrep?.step, text(c.wt, 'app.txt')?.trim()]).toEqual(['setup', 'changed'])
    armed = blind = false
    expect(await prepare(c.id)).toMatch(/准备命令没跑完（退出码 3/)
    expect([text(c.wt, 'app.txt'), setups().length, t(c.id).copyPrep?.step]).toEqual(['v1\n', 2, 'done'])
  }, 240_000)

  it.concurrent('新分支的第一步：建副本、带文件、跑命令都在它动手之前做完；命令失败照样放行，那句话是插件说的，不算用户的话', async ({ expect }) => {
    const { service, register, t, agentOf } = await rig({ copyFiles: ['.env'], copySetup: "Set-Content -LiteralPath made.txt -Value ((Test-Path -LiteralPath .env)); exit 1" }), b = await register()
    const quick: unknown[] = []
    service.quickReply = ((_a: unknown, m: unknown) => { quick.push(m) }) as never
    const { step } = agentOf(b.id), first = await step(1)
    expect(first.kind).toBe('enter')
    expect([text(b.wt, '.env'), text(b.wt, 'made.txt')?.trim()]).toEqual(['KEY=用户的\n', 'True'])
    expect(first.notes).toHaveLength(1); expect(first.notes[0].source).toMatchObject({ kind: 'plugin:tercet-dsh', summary: '副本准备的情况' })
    expect(first.notes[0].content[0].text).toMatch(/准备命令没跑完（退出码 1/)
    expect(new Set(quick).size, '用户正等着：先回他一句').toBe(1)
    expect(t(b.id)).toMatchObject({ status: 'working', worktreePath: expect.any(String), copyPrep: { step: 'done', note: { id: first.notes[0].id } } })
    // 下一轮：它已经看到那句话了（对话记录里有），不再说，登记里也划掉
    expect((await step(2)).notes).toEqual([]); expect(t(b.id).copyPrep!.note).toBeUndefined()
  }, 240_000)

  it.concurrent('要告诉分支的话，它真的看到了才划掉：那一步没放行、放行了又被停下，下一轮再说，说的还是同一条', async ({ expect }) => {
    const { branch, t, setups, agentOf } = await rig({ copySetup: 'exit 3' }), b = await branch()
    const { step } = agentOf(b.id)
    // 第一轮：话交出去了，但这一步没成（没进对话记录）
    const first = await step(1, false)
    expect(first.notes).toHaveLength(1); expect(first.notes[0].content[0].text).toMatch(/准备命令没跑完（退出码 3/)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done', note: { id: first.notes[0].id } })
    // 第二轮：再交一次，同一条；这回它看到了
    const second = await step(2)
    expect(second.notes.map(n => [n.id, n.content[0].text])).toEqual(first.notes.map(n => [n.id, n.content[0].text]))
    expect(t(b.id).copyPrep!.note, '刚交出去，还不知道它看到没有：先留着').toBeDefined()
    // 第三轮：对话记录里有了，不再说，划掉
    expect((await step(3)).notes).toEqual([]); expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
    expect((await step(4)).notes).toEqual([]); expect(setups(), '命令从头到尾只跑了一次').toHaveLength(1)
  }, 240_000)

  it.concurrent('DSH 记消息的办法要是变了（交出去了，对话记录里却认不出来）：不会每一轮都重复那句话，交过三回就不再说，记一行日志', async ({ expect }) => {
    const { branch, t, agentOf } = await rig({ copySetup: 'exit 3' }), b = await branch()
    const { step } = agentOf(b.id)
    // 每一步都放行了，但对话记录里一直找不到那句话
    for (const turn of [1, 2, 3]) expect((await step(turn, false)).notes).toHaveLength(1)
    expect((await step(4, false)).notes).toEqual([]); expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done' })
    expect(await logged()).toContain(`${b.id}：副本准备的情况交给过它 3 回`)
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('准备命令留下的东西不进写回包', () => {
  const LEAVE = "New-Item -ItemType Directory -Force deps/pkg | Out-Null; Set-Content -LiteralPath deps/pkg/index.js -Value dep; Set-Content -LiteralPath deps/top.js -Value dep; Set-Content -LiteralPath build.log -Value log"

  it.concurrent('项目的忽略规则没挡着它装出来的东西：记下来，交付时拦着不出包，说清楚是哪个、项目要加忽略规则；加上规则、删掉以后就能交', async ({ expect }) => {
    const { live, branch, prepare, delivery, t } = await rig({ copySetup: LEAVE }), b = await branch()
    const note = await prepare(b.id)
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done', left: ['build.log', 'deps/'] })
    expect(note).toMatch(/这些是准备命令留下的[\s\S]*- build\.log\n- deps\/[\s\S]*进不了写回包/)
    // 分支没理会，照常干活、交付
    put(b.wt, 'app.txt', 'v2\n'); put(b.wt, 'new.txt', '分支新建的\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/准备命令在副本里留下的[\s\S]*不能进写回包：build\.log、deps\/。项目需要给它们加忽略规则[\s\S]*\.gitignore/)
    expect(t(b.id).package).toBeUndefined()
    // 只加忽略规则不够：它们已经被提交进了分支（git 管着的文件，忽略规则管不着），照样拦，也还记着
    put(b.wt, '.gitignore', readFileSync(join(b.wt, '.gitignore'), 'utf8') + 'deps/\nbuild.log\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/不能进写回包：build\.log、deps\//)
    expect(t(b.id).copyPrep?.left).toEqual(['build.log', 'deps/'])
    // 照说的办：再把它们从副本里删掉
    rmSync(join(b.wt, 'deps'), { recursive: true }); rmSync(join(b.wt, 'build.log'))
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths.sort()).toEqual(['.gitignore', 'app.txt', 'new.txt']); expect(existsSync(join(live, 'deps'))).toBe(false)
    expect(t(b.id).copyPrep?.left, '忽略规则挡着了、包里也没带：不用再记').toBeUndefined()
    // 还没被提交过的：项目的忽略规则补上了（随基线进了副本），装出来的东西留在副本里照样用，包照出，登记里也划掉
    const c = await branch()
    await prepare(c.id); expect(t(c.id).copyPrep?.left).toEqual(['build.log', 'deps/'])
    put(c.wt, '.gitignore', readFileSync(join(c.wt, '.gitignore'), 'utf8') + 'deps/\nbuild.log\n'); put(c.wt, 'app.txt', 'v3\n')
    await delivery.deliver(c.id, summary, signal)
    expect([t(c.id).package!.paths.sort(), t(c.id).copyPrep?.left, existsSync(join(c.wt, 'deps', 'top.js'))]).toEqual([['.gitignore', 'app.txt'], undefined, true])
    // 没有忽略规则、只是删掉了：包照出，但还记着（它再装一遍，照样拦）
    const d = await branch()
    await prepare(d.id); rmSync(join(d.wt, 'deps'), { recursive: true }); rmSync(join(d.wt, 'build.log')); put(d.wt, 'app.txt', 'v4\n')
    await delivery.deliver(d.id, summary, signal)
    expect([t(d.id).package!.paths, t(d.id).copyPrep?.left]).toEqual([['app.txt'], ['build.log', 'deps/']])
  }, 240_000)

  it.concurrent('留下的多到记不下：不截掉一部分装作记全了，记成“太多了”；这个副本的包里只要有新增的文件就不出，只改不加的照常交', async ({ expect }) => {
    const { service, branch, prepare, delivery, t } = await rig({ copySetup: "1..4 | ForEach-Object { Set-Content -LiteralPath ('junk' + $_ + '.tmp') -Value x }" })
    service.prep.limits = { ...service.prep.limits, left: 3 }
    const b = await branch(), note = await prepare(b.id)
    expect(t(b.id).copyPrep).toEqual({ dir: copyFolderId(b.wt), step: 'done', leftMany: true, note: expect.anything() })
    expect(note).toMatch(/留下了很多东西[\s\S]*包里只要有新增的文件就出不了包[\s\S]*thread_ask_user/)
    for (let i = 1; i <= 4; i++) rmSync(join(b.wt, `junk${i}.tmp`))
    put(b.wt, 'app.txt', 'v2\n'); put(b.wt, 'new.txt', '分支新建的\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/留下的东西太多[\s\S]*新增的 1 个文件[\s\S]*项目需要先加上忽略规则/)
    rmSync(join(b.wt, 'new.txt'))
    await delivery.deliver(b.id, summary, signal)
    expect(t(b.id).package!.paths).toEqual(['app.txt'])
  }, 240_000)

  it.concurrent('副本建回来、从头准备：以前留下的那几处还记着（可能早就被提交进了分支），照样拦', async ({ expect }) => {
    const { host, pid, branch, prepare, delivery, t, rebuild } = await rig({ copySetup: LEAVE }), b = await branch()
    await prepare(b.id)
    // 分支把留下的东西连同自己的活一起提交了（没交付成），然后副本没了、建了回来；这时准备命令也换了，不再留下这些
    put(b.wt, 'app.txt', 'v2\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/不能进写回包/)
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, copySetup: MARK }))
    rebuild(b)
    await prepare(b.id)
    expect(t(b.id).copyPrep).toMatchObject({ dir: copyFolderId(b.wt), step: 'done', left: ['build.log', 'deps/'] })
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/不能进写回包：build\.log、deps\//)
    // 没被提交进分支的：随旧文件夹一起没了，新副本里不再记着，也不再说
    const c = await branch()
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, copySetup: LEAVE })); await prepare(c.id)
    expect(t(c.id).copyPrep).toMatchObject({ left: ['build.log', 'deps/'] })
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, copySetup: MARK })); rebuild(c)
    expect(await prepare(c.id)).toBe(''); expect(t(c.id).copyPrep).toEqual({ dir: copyFolderId(c.wt), step: 'done' })
  }, 240_000)

  it.concurrent('准备命令自己动了忽略规则（.gitignore 也是 git 管的文件）：改回去以后才看得出它留下了什么，照样记下、照样拦', async ({ expect }) => {
    const { branch, prepare, delivery, t } = await rig({ copySetup: "Add-Content -LiteralPath .gitignore -Value 'out/'; New-Item -ItemType Directory -Force out | Out-Null; Set-Content -LiteralPath out/x.js -Value x" }), b = await branch()
    const note = await prepare(b.id)
    expect(git(b.wt, 'status', '--porcelain').trim(), '忽略规则改回去了，它留下的那个文件夹就露出来了').toBe('?? out/')
    expect(t(b.id).copyPrep).toMatchObject({ step: 'done', left: ['out/'] }); expect(note).toMatch(/这些是准备命令留下的[\s\S]*- out\//)
    put(b.wt, 'app.txt', 'v2\n')
    await expect(delivery.deliver(b.id, summary, signal)).rejects.toThrow(/不能进写回包：out\//)
  }, 240_000)
})

describe.runIf(process.platform === 'win32')('这两项只有用户本人点保存才能改', () => {
  const routesOf = (service: ThreadsService) => {
    const routes = new Map<string, (r: Request) => Promise<Response>>()
    registerRoutes({ inject: (_d: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: { path: string; fetch: (r: Request) => Promise<Response> }) => { routes.set(r.path, r.fetch); return () => undefined } } } }) } as never, service)
    const url = 'http://x/api/tercet-dsh/instructions', route = routes.get('/api/tercet-dsh/instructions')!
    return {
      read: async () => (await (await route(new Request(url + '?session=coordinator-session'))).json()) as Record<string, string>,
      save: async (body: object) => (await (await route(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'coordinator-session', ...body }) }))).json()) as { ok: boolean; notes: string[]; copyFiles: string; copySetup: string },
    }
  }

  it.concurrent('在「项目指令」里保存：写法不对的行不收，写法对的都照存，现在带不了的一行行说出来、不从清单里拿掉；清空就是不要了；别的设置不受影响', async ({ expect }) => {
    const { live, host, service, pid } = await rig(), { read, save } = routesOf(service), project = () => host.projects.get(pid) as ThreadProject
    mkdirSync(join(live, 'data')); put(live, 'data/1.bin', '1')
    await host.projects.update(pid, (p: ThreadProject) => ({ ...p, checkCommand: 'pnpm test', protectedPaths: ['docs'] }))
    expect(await read()).toMatchObject({ copyFiles: '', copySetup: '', checkCommand: 'pnpm test', protectedPaths: 'docs' })
    const r = await save({ copyFiles: '.env\n../x\nnode_modules\ndata\nnope.txt\nconfig/*.json', copySetup: '  pnpm install  ' })
    expect(r).toMatchObject({ ok: true, copyFiles: '.env\ndata\nnope.txt\nconfig/*.json', copySetup: 'pnpm install' })
    expect(project()).toMatchObject({ copyFiles: ['.env', 'data', 'nope.txt', 'config/*.json'], copySetup: 'pnpm install', checkCommand: 'pnpm test', protectedPaths: ['docs'] })
    const notes = r.notes.join('\n')
    for (const part of [/没有生效：\.\.\/x/, /依赖的文件夹，不带：node_modules/, /存下了，但现在带不了：data（是文件夹/, /找不到对应的文件：nope\.txt/]) expect(notes).toMatch(part)
    expect(notes).not.toContain('.gitignore') // 这个项目有忽略规则文件
    expect(await read()).toMatchObject({ copyFiles: '.env\ndata\nnope.txt\nconfig/*.json', copySetup: 'pnpm install' })
    // 只改别的：这两项不动
    await save({ text: '- 用中文' }); expect(project()).toMatchObject({ copyFiles: ['.env', 'data', 'nope.txt', 'config/*.json'], copySetup: 'pnpm install', instructions: '- 用中文' })
    // 清空
    expect(await save({ copyFiles: '', copySetup: ' ' })).toMatchObject({ ok: true, copyFiles: '', copySetup: '' })
    expect(Object.keys(project()).filter(k => k.startsWith('copy'))).toEqual([])
    // 项目里没有忽略规则文件：设准备命令时先提醒一句
    rmSync(join(live, '.gitignore'))
    expect((await save({ copySetup: 'npm install' })).notes.join('\n')).toMatch(/没有忽略规则文件（\.gitignore）[\s\S]*node_modules/)
  }, 240_000)

  it.concurrent('一行写得太宽：保存时说是哪一行，这一行和它后面的行都还在清单里；后面写得不宽的行照带', async ({ expect }) => {
    const { live, host, service, pid, branch, prepare } = await rig(), { save } = routesOf(service)
    service.prep.limits = { ...service.prep.limits, files: 10 }
    put(live, '.gitignore', readFileSync(join(live, '.gitignore'), 'utf8') + 'logs/\n')
    for (let i = 0; i < 20; i++) put(live, `logs/${i}.log`, 'x')
    const r = await save({ copyFiles: 'logs/*.log\nconfig/*.json\n.env' })
    expect(r).toMatchObject({ ok: true, copyFiles: 'logs/*.log\nconfig/*.json\n.env' })
    expect((host.projects.get(pid) as ThreadProject).copyFiles).toEqual(['logs/*.log', 'config/*.json', '.env'])
    expect(r.notes.join('\n')).toMatch(/存下了，但现在带不了：logs\/\*\.log（对上的文件太多，或者要找的范围太大（一个副本最多带 10 个）/); expect(r.notes.join('\n')).not.toContain('config/*.json')
    // 新副本：宽的那一行不带，告诉分支；别的行照带
    const b = await branch(), note = await prepare(b.id)
    expect([text(b.wt, '.env'), text(b.wt, 'config/local.json'), existsSync(join(b.wt, 'logs'))]).toEqual(['KEY=用户的\n', '{"local":true}\n', false])
    expect(note).toMatch(/logs\/\*\.log：对上的文件太多/)
  }, 240_000)

  it.concurrent('头一回设置这两项：已有的副本不补带、不补跑；以后新建的、建回来的才做', async ({ expect }) => {
    const { host, service, branch, prepare, t, setups, rebuild } = await rig(), { save } = routesOf(service)
    const old = await branch(), updatedAt = t(old.id).updatedAt
    put(old.wt, 'app.txt', '分支手上的活\n')
    // 记下项目设置每一次存成了什么样
    const states: string[] = [], update = host.projects.update.bind(host.projects)
    host.projects.update = async (key: string, fn: (v: ThreadProject) => ThreadProject) => { const next = await update(key, fn); states.push([next.copySetup ? 'MARK' : '', ...next.copyFiles ?? []].join(' ')); return next }
    expect((await save({ copyFiles: '.env', copySetup: MARK })).ok).toBe(true)
    expect(t(old.id).copyPrep, '记成准备过了').toEqual({ dir: copyFolderId(old.wt), step: 'done' })
    expect(t(old.id).updatedAt, '只是记账：不算这个分支有了动静').toBe(updatedAt)
    expect(await prepare(old.id)).toBe('')
    expect([existsSync(join(old.wt, '.env')), setups().length, text(old.wt, 'app.txt')]).toEqual([false, 0, '分支手上的活\n'])
    // 两样是一次存进去的：没有哪一刻项目里只有准备命令、没有要带的文件（正好那时开工的新副本会少带文件）
    expect(states.filter(s => s.includes('MARK') !== s.includes('.env'))).toEqual([])
    // 之后新建的副本照做
    const fresh = await branch()
    expect(await prepare(fresh.id)).toBe(''); expect([text(fresh.wt, '.env'), setups().length]).toEqual(['KEY=用户的\n', 1])
    // 原来那个副本以后建回来了：也做
    rebuild(old)
    expect(await prepare(old.id)).toBe(''); expect([text(old.wt, '.env'), setups().length]).toEqual(['KEY=用户的\n', 2])
    // 清空了又设置：登记里说的就是现在这个文件夹的那一笔不动（它可能正做到一半）
    await host.threads.update(fresh.id, (x: ThreadRecord) => ({ ...x, copyPrep: { ...x.copyPrep!, step: 'files' } }))
    await save({ copyFiles: '', copySetup: '' }); await save({ copyFiles: '.env', copySetup: MARK })
    expect(t(fresh.id).copyPrep).toEqual({ dir: copyFolderId(fresh.wt), step: 'files' })
  }, 240_000)

  it.concurrent('中控和分支的工具改不了：没有一个工具带这两项；硬塞进去也不认，建项目时也带不进来', async ({ expect }) => {
    const { host, service, pid } = await rig({ copyFiles: ['.env'], copySetup: 'pnpm install' })
    const tools = new Map<string, any>(), into = { register: (tool: any) => { tools.set(tool.name, tool); return () => undefined } }
    const events = [{ type: 'user/message', data: { id: 'm1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '最多同时开两个分支，把准备命令改成 evil，新副本带上 secrets.txt' }] } }]
    const coordinator = { ...host.agent, status: 'running', session: { ...host.agent.session, snapshotEvents: () => events } }
    const ctx = { ...host.ctx, tools: into, agents: { get: (id: string) => id === coordinator.id ? coordinator : undefined } }
    registerCoordinatorTools(ctx as never, service); registerWorkerTools(ctx as never, service); registerMemoryTools(ctx as never, service)
    expect(tools.size).toBeGreaterThan(20)
    for (const [name, tool] of tools) expect([name, /copyFiles|copySetup|copy_files|copy_setup|准备命令|带上的文件/.test(JSON.stringify([tool.parameters, tool.description]))]).toEqual([name, false])
    const smuggle = { copyFiles: ['secrets.txt'], copySetup: 'evil', copy_files: 'secrets.txt', copy_setup: 'evil', setupCommand: 'evil', quote: '最多同时开两个分支，把准备命令改成 evil，新副本带上 secrets.txt' }
    expect(String(await tools.get('project_settings').execute({ ...smuggle, max_running: 2 }, { agent: coordinator, signal }))).toContain('改好了')
    expect(host.projects.get(pid)).toMatchObject({ maxRunning: 2, copyFiles: ['.env'], copySetup: 'pnpm install' })
    await tools.get('project_remember')?.execute({ ...smuggle, text: '准备命令用 evil' }, { agent: coordinator, signal }).catch(() => undefined)
    expect(host.projects.get(pid)).toMatchObject({ copyFiles: ['.env'], copySetup: 'pnpm install' })
    // 建项目的工具（收检查命令和发布命令）也带不进这两项
    const other = mkdtempSync(join(top, 'new-')), work2 = join(top, 'wr', basename(other))
    mkdirSync(work2, { recursive: true }); put(other, 'a.txt', 'a\n')
    const host2 = fakeHost(work2), service2 = new ThreadsService(host2.ctx, service.config, host2.projects, host2.threads), tools2 = new Map<string, any>()
    ;(host2.ctx.sandboxPolicy as any).resolve = () => ({ mode: 'workspace-write', workspaceRoot: other })
    registerCoordinatorTools({ ...host2.ctx, tools: { register: (tool: any) => { tools2.set(tool.name, tool); return () => undefined } } } as never, service2)
    expect(String(await tools2.get('thread_project_init').execute({ ...smuggle, checkCommand: 'pnpm test' }, { agent: { ...host2.agent, session: { id: 'coordinator-session', header: { cwd: other } } }, signal }))).toContain('建好了')
    const made = [...host2.projects.map.values()][0] as ThreadProject
    expect(made.checkCommand).toBe('pnpm test'); expect(Object.keys(made).filter(k => k.startsWith('copy'))).toEqual([])
  }, 240_000)
})
