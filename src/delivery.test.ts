/**
 * 阶段 5 验收（自动部分）：分支改 2 个、加 1 个、删 1 个（中文名、带空格、带方括号、
 * CRLF、空文件、二进制、几十 MB 大文件）→ 出包 → 解压 → writeback.ps1 Check / Apply / Undo，
 * 以及冲突、包被篡改、只删不加、重复写回、确认写回。Windows PowerShell 5.1 跑脚本（V10）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, unlinkSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkTimeoutMs, Delivery } from './delivery.js'
import { ThreadsService } from './service.js'
import { fakeHost, type FakeHost } from './testing/fake-host.js'
import type { ThreadRecord, ThreadsConfig } from './types.js'

const win = process.platform === 'win32'
const config: ThreadsConfig = {
  defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high',
  budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: true,
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[relative(dir, p)] = sha(p) } }
  walk(dir); return out
}
function ps(script: string, project: string, mode: string) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Project', project, '-Mode', mode], { encoding: 'utf8' })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}
function expand(zip: string, dest: string) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}

let root: string, live: string, work: string, dl: string, host: FakeHost, service: ThreadsService, delivery: Delivery
let projectId: string

async function makeThread(name: string, edit: (wt: string) => void, commit = true): Promise<ThreadRecord> {
  const wt = join(work, '.agents', 'worktrees', 'thread', name)
  git(work, 'worktree', 'add', '-q', '-b', `thread/${name}`, wt, 'main')
  const base = git(work, 'rev-parse', 'main').trim()
  edit(wt)
  if (commit) { git(wt, 'add', '-A'); git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `${name} change`) }
  const now = new Date().toISOString()
  const t: ThreadRecord = {
    id: `id-${name}`, projectId, sessionId: `s-${name}`, name, title: name, goal: 'g', writeScopes: ['.'],
    worktreePath: wt, branch: `thread/${name}`, baseCommit: base, repositoryRoot: work,
    provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now,
  }
  await host.threads.put(t.id, t)
  return t
}

const summary = { changes: 'c', reason: 'r', verify: 'v', risks: 'k' }
const signal = new AbortController().signal

let previousHome: string | undefined
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'tercet-dsh-dl-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home')
  live = join(root, 'live'); work = join(root, 'work'); dl = join(root, 'dl')
  for (const d of [live, work, dl]) mkdirSync(d)
  mkdirSync(join(live, '中文 目录 [x]'))
  writeFileSync(join(live, '中文 目录 [x]', '要修改 的.txt'), Buffer.from('第一行\r\n第二行\r\n'))
  writeFileSync(join(live, 'modify2.bin'), randomBytes(4096))
  writeFileSync(join(live, '要删除.txt'), 'delete me\n')
  writeFileSync(join(live, 'keep.txt'), 'keep\n')
  writeFileSync(join(live, 'empty.txt'), '')
  host = fakeHost(work)
  service = new ThreadsService(host.ctx, config, host.projects, host.threads)
  delivery = new Delivery(service)
  const { project } = await service.initProject(host.agent, { liveFolder: live, downloadsDir: dl }, signal)
  projectId = project.id
}, 120_000)

afterAll(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
  rmSync(root, { recursive: true, force: true })
})

describe.runIf(win)('写回包', () => {
  let pkgDir = '', script = '', zipPath = ''

  it('出包：改 2、加 1、删 1，包里的文件和指纹正确', async () => {
    const t = await makeThread('change-a', (wt) => {
      writeFileSync(join(wt, '中文 目录 [x]', '要修改 的.txt'), Buffer.from('第一行\r\n改过的第二行\r\n'))
      writeFileSync(join(wt, 'modify2.bin'), Buffer.concat([randomBytes(40 * 1024 * 1024), Buffer.from([0, 0, 255])]))
      mkdirSync(join(wt, '新 目录'))
      writeFileSync(join(wt, '新 目录', '新增 文件.txt'), Buffer.from('new\r\n'))
      unlinkSync(join(wt, '要删除.txt'))
    })
    const text = await delivery.deliver(t.id, summary, signal)
    const rec = host.threads.get(t.id)!
    expect(rec.status).toBe('packaged')
    expect(rec.package!.paths.sort()).toEqual(['modify2.bin', '新 目录/新增 文件.txt', '中文 目录 [x]/要修改 的.txt', '要删除.txt'].sort())
    zipPath = rec.package!.zipPath
    expect(existsSync(zipPath)).toBe(true)
    expect(text).toContain('写回包已出好')
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(2400)
    expand(zipPath, dl)
    pkgDir = join(dl, rec.package!.name)
    script = join(pkgDir, 'writeback.ps1')
    expect(existsSync(join(pkgDir, '交付说明.md'))).toBe(true)
    expect(existsSync(join(pkgDir, 'files', '中文 目录 [x]', '要修改 的.txt'))).toBe(true)
    // V10：脚本的指纹算法和 git 一致（大文件、二进制、CRLF、中文名）
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'manifest.json'), 'utf8'))
    for (const f of manifest.files.filter((x: any) => x.type !== 'D')) {
      const blob = git(pkgDir, 'hash-object', '--no-filters', join('files', ...f.path.split('/'))).trim()
      expect(blob).toBe(f.newBlob)
    }
  }, 300_000)

  it('Check / Apply / Undo / 再 Apply', async () => {
    const before = snapshot(live)
    const check = ps(script, live, 'Check')
    expect(check.code, check.out).toBe(0)
    expect(check.out).toContain('新增 1 个，修改 2 个，删除 1 个')
    expect(check.out).toContain('要删除.txt')
    expect(snapshot(live)).toEqual(before)

    const apply = ps(script, live, 'Apply')
    expect(apply.code, apply.out).toBe(0)
    expect(apply.out).toContain('PASS')
    const after = snapshot(live)
    const changed = new Set([...Object.keys(before), ...Object.keys(after)].filter(k => before[k] !== after[k]))
    expect([...changed].sort()).toEqual(['modify2.bin', '新 目录\\新增 文件.txt', '中文 目录 [x]\\要修改 的.txt', '要删除.txt'].map(s => win ? s : s.replace(/\\/g, '/')).sort())
    expect(existsSync(join(dl, 'tercet-dsh-backup', host.threads.get('id-change-a')!.package!.name, '要删除.txt'))).toBe(true)

    const again = ps(script, live, 'Apply')
    expect(again.code, again.out).toBe(0)
    expect(again.out).toContain('全部已经写过')

    const undo = ps(script, live, 'Undo')
    expect(undo.code, undo.out).toBe(0)
    expect(snapshot(live)).toEqual(before)

    const reapply = ps(script, live, 'Apply')
    expect(reapply.code, reapply.out).toBe(0)
  }, 300_000)

  it('写回好了 → 核对通过，状态改“已写回”', async () => {
    const r = await delivery.confirmWriteback('id-change-a')
    expect(r.ok, r.message).toBe(true)
    expect(host.threads.get('id-change-a')!.status).toBe('written-back')
  }, 120_000)

  it('冲突：两个分支改同一个文件，第二个 Check 报冲突、退出码 1、项目文件夹不变', async () => {
    // change-b 基于旧主线（在 change-a 写回之前开工）：直接从 change-a 的 base 建分支
    const base = host.threads.get('id-change-a')!.baseCommit!
    const wt = join(work, '.agents', 'worktrees', 'thread', 'change-b')
    git(work, 'worktree', 'add', '-q', '-b', 'thread/change-b', wt, base)
    writeFileSync(join(wt, 'keep.txt'), 'b changed keep\n')
    writeFileSync(join(wt, '中文 目录 [x]', '要修改 的.txt'), 'b 的版本\n')
    git(wt, 'add', '-A'); git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'b')
    const now = new Date().toISOString()
    await host.threads.put('id-change-b', {
      id: 'id-change-b', projectId, sessionId: 's-b', name: 'change-b', title: 'b', goal: 'g', writeScopes: ['.'],
      worktreePath: wt, branch: 'thread/change-b', baseCommit: base, repositoryRoot: work,
      provider: 'p', model: 'm', reasoningEffort: 'high', status: 'working', budgetTokens: 1, usedTokens: 0, createdAt: now, updatedAt: now,
    })
    await delivery.deliver('id-change-b', summary, signal)
    const rec = host.threads.get('id-change-b')!
    expand(rec.package!.zipPath, dl)
    const s2 = join(dl, rec.package!.name, 'writeback.ps1')
    const before = snapshot(live)
    const check = ps(s2, live, 'Check')
    expect(check.code, check.out).toBe(1)
    expect(check.out).toContain('要修改 的.txt')
    const apply = ps(s2, live, 'Apply')
    expect(apply.code).toBe(1)
    expect(snapshot(live)).toEqual(before)
  }, 300_000)

  it('手动改了项目里要改的文件 → 冲突；包里的文件被改或被删 → 整包拒绝', async () => {
    const t = await makeThread('change-c', (wt) => { writeFileSync(join(wt, 'empty.txt'), 'now has content\n') })
    await delivery.deliver(t.id, summary, signal)
    const rec = host.threads.get(t.id)!
    expand(rec.package!.zipPath, dl)
    const dir = join(dl, rec.package!.name)
    const s3 = join(dir, 'writeback.ps1')
    appendFileSync(join(live, 'empty.txt'), 'user edit')
    expect(ps(s3, live, 'Check').code).toBe(1)
    writeFileSync(join(live, 'empty.txt'), '')
    expect(ps(s3, live, 'Check').code).toBe(0)
    writeFileSync(join(dir, 'files', 'empty.txt'), 'tampered')
    const tampered = ps(s3, live, 'Check')
    expect(tampered.code).toBe(2)
    expect(tampered.out).toContain('整包拒绝')
    unlinkSync(join(dir, 'files', 'empty.txt'))
    expect(ps(s3, live, 'Check').out).toContain('整包拒绝')
  }, 300_000)

  it('检查命令在该分支的沙箱里跑：可写范围只有它自己的副本，不是用用户权限直接跑', async () => {
    await service.syncMain(host.projects.get(projectId)!)
    const seen: Array<{ argv: readonly string[]; policy: any }> = []
    const sandbox = host.ctx.sandbox as unknown as { confine(argv: readonly string[], policy: unknown, signal?: AbortSignal): Promise<{ argv: string[] }> }
    const original = sandbox.confine.bind(sandbox)
    sandbox.confine = async (argv, policy, s) => { seen.push({ argv, policy }); return original(argv, policy, s) }
    await host.projects.update(projectId, (p: any) => ({ ...p, checkCommand: 'Write-Output checked' }))
    try {
      const t = await makeThread('check-sandbox', (wt) => { writeFileSync(join(wt, 'A-check.txt'), 'x\n') })
      const text = await delivery.deliver(t.id, summary, signal)
      expect(text).toContain('写回包已出好')
      const check = seen.find(c => c.argv.some(a => String(a).includes('Write-Output checked')))
      expect(check, '检查命令确实跑过').toBeTruthy()
      expect(check!.policy.mode).toBe('workspace-write') // 不是 danger-full-access
      // 检查命令会跑分支写的代码：碰不到仓库的 .git，也碰不到别的分支
      expect(String(check!.policy.workspaceRoot).toLowerCase()).toBe(String(t.worktreePath).toLowerCase())
      // 检查命令自己那次也是同一个沙箱：可写范围里没有项目文件夹
      expect(JSON.stringify(check!.policy)).not.toContain('Documents')
    } finally {
      sandbox.confine = original
      await host.projects.update(projectId, (p: any) => { const q = { ...p }; delete q.checkCommand; return q })
    }
  }, 300_000)

  it('检查命令不通过：不出包、状态退回“干活中”，并说明原因', async () => {
    await service.syncMain(host.projects.get(projectId)!)
    await host.projects.update(projectId, (p: any) => ({ ...p, checkCommand: 'exit 1' }))
    try {
      const t = await makeThread('check-fail', (wt) => { writeFileSync(join(wt, 'A-fail.txt'), 'x\n') })
      await expect(delivery.deliver(t.id, summary, signal)).rejects.toThrow(/检查命令没通过/)
      const rec = host.threads.get(t.id)!
      expect(rec.package).toBeUndefined() // 没有出包
      expect(rec.status).toBe('working') // 退回给分支继续修
    } finally {
      await host.projects.update(projectId, (p: any) => { const q = { ...p }; delete q.checkCommand; return q })
    }
  }, 300_000)

  it('检查命令的超时默认 15 分钟，可在设置里改', () => {
    expect(checkTimeoutMs({})).toBe(15 * 60_000)
    expect(checkTimeoutMs({ checkTimeoutMinutes: undefined })).toBe(15 * 60_000)
    expect(checkTimeoutMs({ checkTimeoutMinutes: 5 })).toBe(5 * 60_000)
    expect(checkTimeoutMs({ checkTimeoutMinutes: 0 })).toBe(15 * 60_000) // 0 / 负数当没设
    expect(checkTimeoutMs({ checkTimeoutMinutes: -3 })).toBe(15 * 60_000)
  })

  it('只删文件不加不改：files 为空，Check / Apply / Undo 正常', async () => {
    await service.syncMain(host.projects.get(projectId)!)
    const t = await makeThread('delete-only', (wt) => { unlinkSync(join(wt, 'keep.txt')) })
    await delivery.deliver(t.id, summary, signal)
    const rec = host.threads.get(t.id)!
    expand(rec.package!.zipPath, dl)
    const s4 = join(dl, rec.package!.name, 'writeback.ps1')
    const before = snapshot(live)
    expect(ps(s4, live, 'Check').code).toBe(0)
    expect(ps(s4, live, 'Apply').code).toBe(0)
    expect(existsSync(join(live, 'keep.txt'))).toBe(false)
    expect(ps(s4, live, 'Undo').code).toBe(0)
    expect(snapshot(live)).toEqual(before)
  }, 300_000)

  it('交付后不往对话里贴写回命令（包里的交付说明有）；设了发布命令的才带上那一条；直接改模式直接写进项目文件夹', async () => {
    await service.syncMain(host.projects.get(projectId)!)
    const a = await makeThread('blocks', (wt) => { writeFileSync(join(wt, 'A-blocks.txt'), 'blocks\n') })
    const text = await delivery.deliver(a.id, summary, signal)
    expect(text).not.toContain('```')
    expect(text).not.toMatch(/-Mode|Expand-Archive|C:\\/)
    const pkg = host.threads.get(a.id)!.package!, out0 = mkdtempSync(join(tmpdir(), 'note-'))
    expand(pkg.zipPath, out0)
    const note = readFileSync(join(out0, pkg.name, '交付说明.md'), 'utf8')
    rmSync(out0, { recursive: true, force: true })
    for (const mode of ['Check', 'Apply', 'Undo']) expect(note).toContain('-Mode ' + mode)
    await host.projects.update(projectId, (p: any) => ({ ...p, publishCommand: 'npm publish' }))
    try { expect((await delivery.repackage(a.id, signal)).match(/```powershell[^`]*/g)!.join()).toContain('npm publish') } finally { await host.projects.update(projectId, (p: any) => ({ ...p, publishCommand: undefined })) }

    await service.syncMain(host.projects.get(projectId)!)
    const d = await makeThread('direct-one', (wt) => { writeFileSync(join(wt, 'A-direct.txt'), 'direct\n') })
    await host.threads.update(d.id, t => ({ ...t, direct: true }))
    await service.disk.idle() // 上面重新出包顶掉的旧包这时清完了，后面数的才是这一次的
    const before = readdirSync(dl).length
    const out = await delivery.deliver(d.id, summary, signal)
    expect(out).toContain('已直接改到项目文件夹')
    expect(out).not.toContain('```')
    expect(readFileSync(join(live, 'A-direct.txt'), 'utf8')).toBe('direct\n')
    expect(host.threads.get(d.id)!.status).toBe('written-back')
    expect(readdirSync(dl).length).toBe(before) // 下载文件夹里没有多出写回包
  }, 300_000)

  it('那句“写回以后会有什么不同”跟着包走：记在包上、写进交付说明；以前那样没带这一句的，两处都不多东西', async () => {
    await service.syncMain(host.projects.get(projectId)!)
    const t = await makeThread('plain-one', (wt) => { writeFileSync(join(wt, 'A-plain.txt'), 'plain\n') })
    const noteOf = (): string => {
      const pkg = host.threads.get(t.id)!.package!, out = mkdtempSync(join(tmpdir(), 'note-'))
      try { expand(pkg.zipPath, out); return readFileSync(join(out, pkg.name, '交付说明.md'), 'utf8') } finally { rmSync(out, { recursive: true, force: true }) }
    }
    await delivery.deliver(t.id, summary, signal)
    expect(host.threads.get(t.id)!.package).not.toHaveProperty('plain'); expect(noteOf()).not.toContain('写回以后')
    await delivery.deliver(t.id, { ...summary, plain: '项目里多了一个说明文件' }, signal)
    expect(host.threads.get(t.id)!).toMatchObject({ status: 'packaged', summary: { plain: '项目里多了一个说明文件' }, package: { plain: '项目里多了一个说明文件' } })
    expect(noteOf()).toContain('\n## 写回以后\n项目里多了一个说明文件\n\n## 改了什么\n')
  }, 300_000)

  it('分支自己不提交：thread_done 替它提交，包里有全部改动；副本里的 .git 被改掉也不会被引走', async () => {
    const t = await makeThread('nocommit', () => undefined, false)
    await expect(delivery.deliver(t.id, summary, signal)).rejects.toThrow(/没有可交付/)
    writeFileSync(join(t.worktreePath!, 'nc.txt'), 'nc')
    unlinkSync(join(t.worktreePath!, '.git')) // 隐藏文件不能直接覆盖
    writeFileSync(join(t.worktreePath!, '.git'), 'gitdir: C:/somewhere/else')
    await delivery.deliver(t.id, { ...summary, changes: '-加一个文件\n第二行' }, signal)
    expect(host.threads.get(t.id)!.package.paths).toEqual(['nc.txt'])
    expect(git(work, 'log', '-1', '--format=%s', 'thread/nocommit').trim()).toBe('-加一个文件')
  }, 300_000)

  it('合并最新主线：没冲突直接合上；有冲突列出文件，标记没清完不让交付，清完就能交付', async () => {
    writeFileSync(join(live, 'mm.txt'), 'base\n')
    await service.syncMain(host.projects.get(projectId)!)
    const t = await makeThread('merge-me', () => undefined, false)
    writeFileSync(join(t.worktreePath!, 'mm.txt'), 'mine\n')
    writeFileSync(join(live, 'other.txt'), 'other\n'); writeFileSync(join(live, 'mm.txt'), 'users\n')
    const text = await delivery.mergeMain(t.id)
    expect(text).toContain('- mm.txt')
    expect(existsSync(join(t.worktreePath!, 'other.txt'))).toBe(true)
    await expect(delivery.deliver(t.id, summary, signal)).rejects.toThrow(/冲突标记/)
    writeFileSync(join(t.worktreePath!, 'mm.txt'), 'users\nmine\n')
    await delivery.deliver(t.id, summary, signal)
    expect(host.threads.get(t.id)!.package.changes.map((c: { type: string; path: string }) => c.type + c.path)).toEqual(['Mmm.txt'])
    expect(await delivery.mergeMain(t.id)).toContain('没有冲突')
  }, 300_000)

  it('合并最新主线时，图片和“一边改一边删”的冲突先用用户的版本，不会悄悄盖掉', async () => {
    writeFileSync(join(live, 'logo.png'), Buffer.from([0, 1, 2, 3])); writeFileSync(join(live, 'gone.txt'), 'old\n')
    await service.syncMain(host.projects.get(projectId)!)
    const t = await makeThread('binary', (wt) => { writeFileSync(join(wt, 'logo.png'), Buffer.from([0, 9, 9, 9])); writeFileSync(join(wt, 'gone.txt'), 'mine\n'); writeFileSync(join(wt, 'new.txt'), 'n') })
    writeFileSync(join(live, 'logo.png'), Buffer.from([0, 7, 7, 7, 7])); rmSync(join(live, 'gone.txt'))
    const text = await delivery.mergeMain(t.id)
    expect(text).toContain('- logo.png'); expect(text).toContain('- gone.txt'); expect(text).toContain('先用用户的最新版本')
    expect([...readFileSync(join(t.worktreePath!, 'logo.png'))]).toEqual([0, 7, 7, 7, 7])
    expect(existsSync(join(t.worktreePath!, 'gone.txt'))).toBe(false)
    await delivery.deliver(t.id, summary, signal)
    expect(host.threads.get(t.id)!.package.paths).toEqual(['new.txt'])
  }, 300_000)

  it('重新出包只给用户看：授权过“直接改项目”的也不会顺手写进项目', async () => {
    const t = await makeThread('repack', (wt) => { writeFileSync(join(wt, 'rp.txt'), 'rp') })
    await service.updateThread(t.id, { direct: true, summary })
    const text = await delivery.repackage(t.id, signal)
    expect(text).toContain('写回包已出好')
    expect(existsSync(join(live, 'rp.txt'))).toBe(false)
  }, 300_000)

  it('开分支前先同步：用户刚改过的、刚撤销的，新分支都从最新的开始；同步不了也照样开', async () => {
    writeFileSync(join(live, 'mine.txt'), '用户刚改的\n')
    const seen: string[] = []
    const original = (service.ctx as any).get
    ;(service.ctx as any).get = (n: string) => n === 'worktrees' ? { create: async (_a: unknown, req: { name: string }) => { seen.push(git(work, 'show', 'main:mine.txt').trim()); return { path: join(work, 'x'), branch: req.name, baseCommit: 'b', repositoryRoot: work } } } : original(n)
    const isolation = service.config.isolation; (service.config as any).isolation = true
    try {
      const t = await makeThread('fresh-main', (wt) => { writeFileSync(join(wt, 'fm.txt'), 'x') })
      await host.threads.put(t.id, { ...t, worktreePath: undefined, status: 'starting' })
      expect(await service.ensureWorktree({ id: 'a' } as never, host.threads.get(t.id), signal)).toBe(true)
      expect(seen).toEqual(['用户刚改的'])
      service.latestMain = (async () => { throw new Error('项目文件夹不见了') }) as never
      await host.threads.put(t.id, { ...t, worktreePath: undefined, status: 'starting' })
      expect(await service.ensureWorktree({ id: 'a' } as never, host.threads.get(t.id), signal)).toBe(true)
    } finally { (service.ctx as any).get = original; (service.config as any).isolation = isolation; delete (service as any).latestMain }
  }, 300_000)

  it('没提交的改动一起提交进包；git 钩子不会被执行', async () => {
    const t = await makeThread('dirty', (wt) => { writeFileSync(join(wt, 'x.txt'), 'x') })
    writeFileSync(join(t.worktreePath!, 'uncommitted.txt'), 'u')
    const marker = join(root, 'hook-ran.txt')
    writeFileSync(join(work, '.git', 'hooks', 'post-commit'), `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\n`)
    writeFileSync(join(live, 'trigger-sync.txt'), 'sync me')
    await delivery.deliver(t.id, summary, signal)
    expect(host.threads.get(t.id)!.package.paths.sort()).toEqual(['uncommitted.txt', 'x.txt'])
    expect(existsSync(marker)).toBe(false)
  }, 300_000)

  it('副本只剩半个（.git 没了，或索引没了）：不替它提交、不出包、开工时就说（索引没了的归重建那一路管，这里的 DSH 没有重建的接口，也是不放行）；放回去就照常，它自己删的照样算删除', async () => {
    const t = await makeThread('half', (wt) => { writeFileSync(join(wt, 'h.txt'), 'h') })
    const wt = t.worktreePath!, head = () => git(work, 'rev-parse', 'thread/half').trim(), before = head()
    // 收副本被打断：.git 最先被删，后面的文件删了一部分
    const dotGit = readFileSync(join(wt, '.git'), 'utf8'), index = join(dotGit.replace(/^gitdir:\s*/, '').trim(), 'index')
    unlinkSync(join(wt, '.git')); unlinkSync(join(wt, 'keep.txt'))
    await expect(delivery.deliver(t.id, summary, signal)).rejects.toThrow(/副本坏了（里面的 \.git 不见了/)
    await expect(delivery.refresh(t.id, signal)).rejects.toThrow(/副本坏了/)
    expect(head()).toBe(before); expect(host.threads.get(t.id)!.package).toBeUndefined()
    // 建副本被打断：索引还没写
    writeFileSync(join(wt, '.git'), dotGit)
    const kept = readFileSync(index)
    unlinkSync(index)
    await expect(delivery.deliver(t.id, summary, signal)).rejects.toThrow(/副本现在用不了，没能建回来/)
    expect(head()).toBe(before); expect(host.threads.get(t.id)!.package).toBeUndefined()
    // 放回去：照常提交、出包
    writeFileSync(index, kept)
    await delivery.deliver(t.id, summary, signal)
    expect(head()).not.toBe(before); expect(host.threads.get(t.id)!.package.paths).toContain('keep.txt')
  }, 300_000)
})
