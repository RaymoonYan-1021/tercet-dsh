/** 日志和模块隔离：坏了只停那一块、说得清哪里坏、密码密钥不落盘。 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { log, redact, STOP_AFTER } from './log.js'
import { mountWhenReady } from './mount.js'
import { NEEDED } from './needed.js'
import { registerRoutes } from './routes.js'
import { registerCoordinatorTools } from './tools-coordinator.js'
import { look } from './watchdog.js'

let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tercet-dsh-log-')); log.setDir(dir); log.reset(); log.versions = { plugin: '9.9.9', dsh: '0.5.0' } })
afterEach(async () => { await log.flush(); log.setDir(''); log.reset(); rmSync(dir, { recursive: true, force: true }) })
const text = async () => { await log.flush(); return readdirSync(dir).map(f => readFileSync(join(dir, f), 'utf8')).join('') }

describe('日志', () => {
  it('写清时间、哪一块、在做什么、完整报错（带起因）、当时的数据和版本', async () => {
    const inner = Object.assign(new Error('EBUSY: 文件被占用'), { code: 'EBUSY' })
    log.error('写回', '把 3 个文件写进项目', new Error('写不进去', { cause: inner }), { 分支: 'branch-1' })
    const s = await text()
    expect(s).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[错误\] \[写回\] 把 3 个文件写进项目/)
    for (const x of ['写不进去', 'log.test.ts', '起因：', 'EBUSY: 文件被占用', '代码：EBUSY', 'branch-1', '插件 9.9.9 · DSH 0.5.0']) expect(s).toContain(x)
  })
  it('同一个错一分钟内只记一次，不会刷屏', async () => {
    for (let i = 0; i < 50; i++) log.error('界面接口', '读状态', new Error('坏了'))
    expect((await text()).match(/\[错误\]/g)).toHaveLength(1)
    expect(log.modules().find(m => m.name === '界面接口')!.errors).toBe(50)
  })
  it('密码、密钥、令牌、带账号的地址都抹掉；数字用量这类留着', () => {
    const secret = ['hunter2xyz', 's' + 'k-abcdefghijklmnopqrstuvwx', 'gh' + 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', 'Zm9vYmFyYmF6cXV4', 'tok123456789', 'mima888']
    const s = redact(`password=${secret[0]} {"apiKey":"${secret[1]}"} ${secret[2]} Authorization: Bearer ${secret[3]} https://me:${secret[4]}@github.com/a/b 密码是${secret[5]} {"usedTokens":1234}`)
    for (const x of secret) expect(s).not.toContain(x)
    expect(s).toContain('github.com/a/b'); expect(s).toContain('"usedTokens":1234')
    for (const [text, hidden] of [['密码是123456', '123456'], ['账号 root 密码 Abc@12345', 'Abc@12345'], ['密码改成 Abc12345', 'Abc12345'], ['密码（测试环境）：abc123', 'abc123'], ['DB_PASSWORD_2=qwerty99', 'qwerty99'], ['private_key: zzz999', 'zzz999'], ['Cookie: a=1; sid=secret77', 'secret77'], ['https://u:p@55w@host/x', '55w']] as const) expect(redact(text), text).not.toContain(hidden)
    for (const text of ['密码输入框的样式改一下', '把 token 用量显示出来', '{"budgetTokens":10000000}', '修复登录页的验证码按钮']) expect(redact(text)).toBe(text) // 正常说话不会被抹花
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----')).toBe('***私钥***')
  })
  it('只清自己写的、30 天以前的日志，别的文件不动', async () => {
    for (const f of ['tercet-dsh-2020-01-01.log', 'tercet-dsh-2020-01-01-2.log', '我的笔记.log', 'tercet-dsh-2099-01-01.log']) writeFileSync(join(dir, f), 'x')
    await log.prune()
    expect(readdirSync(dir).sort()).toEqual(['tercet-dsh-2099-01-01.log', '我的笔记.log'])
  })
})

describe('模块隔离', () => {
  it('一块装不上：只停它，别的照装；原因看得到', async () => {
    const done: string[] = []
    expect(log.mount('甲', '装', () => { throw new TypeError('ctx.xx.register is not a function') })).toBeUndefined()
    log.mount('乙', '装', () => { done.push('乙') })
    expect(done).toEqual(['乙'])
    expect(log.modules()).toEqual([expect.objectContaining({ name: '甲', ok: false, stopped: true, lastError: expect.stringContaining('is not a function') }), expect.objectContaining({ name: '乙', ok: true })])
    expect(await text()).toContain('这一块先停用，其他照常')
  })
  it('定时的活偶尔出错不停；连着出错才停，停了就不再跑', async () => {
    let n = 0
    for (let i = 0; i < 3; i++) await log.run('排队', '启动', () => { n++; throw new Error('x') })
    await log.run('排队', '启动', () => { n++ }) // 好了一次，重新数
    for (let i = 0; i < STOP_AFTER + 4; i++) await log.run('排队', '启动', () => { n++; throw new Error('x') })
    expect(n).toBe(3 + 1 + STOP_AFTER)
    expect(log.isStopped('排队')).toBe(true)
  })
  it('某一个接口登记不上，其余接口照样能用；接口出错回给界面，不往外抛', async () => {
    const routes = new Map<string, any>()
    const ctx = { inject: (_d: string[], fn: (s: any) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: any) => { if (r.path.endsWith('/tiers')) throw new Error('duplicate route'); routes.set(r.path, r.fetch); return () => undefined } } } }) }
    const service = { modelGroups: async () => [], projects: { entries: () => { throw new Error('存储坏了') }, get: () => undefined }, threads: { entries: () => [] }, ctx: { agents: { get: () => undefined } }, moved: new Map(), describeError: (e: Error) => e.message }
    registerRoutes(ctx as never, service as never)
    expect(routes.size).toBeGreaterThan(20)
    expect(log.modules().filter(m => !m.ok).map(m => m.name)).toEqual(['接口·模型安排'])
    const r = await routes.get('/api/tercet-dsh/events')(new Request('http://x/api/tercet-dsh/events?since=0'))
    expect([r.status, await r.json()]).toEqual([500, { ok: false, error: '存储坏了' }])
    expect(await text()).toContain('存储坏了')
  })
})

describe('DSH 变了的时候', () => {
  it('有一个工具 DSH 不收：只少那一个，其余照装，也不会抛到外面', () => {
    const got: string[] = []
    const ctx = { tools: { register: (t: any) => { if (t.name === 'thread_rename') throw new Error('schema changed'); got.push(t.name) } }, effect: (f: any) => f(), get: (n: string) => n === 'tercet' ? { mountCoordinatorTools: (c: any) => registerCoordinatorTools(c, {} as never) } : undefined }
    mountWhenReady(ctx as never, 'mountCoordinatorTools')
    expect(got).toContain('thread_create'); expect(got).toContain('thread_budget'); expect(got).not.toContain('thread_rename')
    expect(log.modules().filter(m => !m.ok).map(m => m.name)).toEqual(['工具·thread_rename'])
  })
  it('整套工具都装不上也只记日志，不抛出去（抛出去 DSH 会整个退出）', () => {
    const ctx = { effect: (f: any) => f(), get: () => ({ mountWorkerTools: () => { throw new Error('boom') } }) }
    expect(() => mountWhenReady(ctx as never, 'mountWorkerTools')).not.toThrow()
    expect(log.modules()).toEqual([expect.objectContaining({ name: '分支的工具', ok: false })])
  })
  it('看门的：说清少了哪个服务、哪块用不了、哪个模式没装好', async () => {
    const services: Record<string, unknown> = Object.fromEntries([...NEEDED, 'tercet', 'sessionController', 'systemPrompt', 'connection'].map(n => [n, {}]))
    services.agentPresets = { list: async () => [{ id: 'thread-coordinator' }, { id: 'thread-worker', broken: "Cannot find package '@deepseek-ai/dsh-tool-web'" }, { id: 'thread-kid' }] }
    const ctx = { get: (n: string) => services[n] }
    await look(ctx as never)
    expect(log.modules().filter(m => !m.ok)).toEqual([expect.objectContaining({ name: '分支', lastError: expect.stringContaining('dsh-tool-web') })])
    log.reset(); delete services.tercet; delete services.sandbox; delete services.connection
    await look(ctx as never)
    const broken = log.modules().filter(m => !m.ok).map(m => m.name + m.lastError).join('\n')
    for (const s of ['总体', 'sandbox', 'connection']) expect(broken).toContain(s)
  })
})
