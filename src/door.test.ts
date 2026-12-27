/**
 * 守住：拿着通行证、但不是真的界面的请求，办不成事（door.ts）。
 * 这里搭了一个小 DSH：照它的先后走“网页服务 → 认通行证 → 接口”，通行证是玩具的写法——谁都写得出一张 DSH 认的，
 * 等于“钥匙已经被人拿走了”。接口用的是插件真登记的那一整套，以后新加的接口自动在里面。
 */
import { createServer, request as ask, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Door, doorPrint, KINDS, type DoorMemo } from './door.js'
import { log } from './log.js'
import { registerRoutes } from './routes.js'
import type { HostContext } from './types.js'
import { callerOf, isShell, shellOf, type Program, type Windows } from './who.js'

type Spec = { path: string; methods: string[]; fetch: (r: Request) => Promise<Response> }
type Listener = (...args: any[]) => any
const LINK = '/?token=only-he-has-it', WINDOW = 'dsh-desktop-session=in-memory-only', FORGED = 'dsh-auth-x=signed.by-the-key-on-disk'
/** 敲门的是谁：browser = 他的浏览器，或窗口里上网的那一个进程；shell = 桌面版窗口的主程序；command = 沙箱里的命令；gone = 发完就退了；relay = 本机的代理转了一道 */
type Who = 'browser' | 'shell' | 'command' | 'gone' | 'relay'
const stops: Array<() => void> = []
afterEach(() => { for (const stop of stops.splice(0)) stop(); log.reset(); vi.restoreAllMocks() })

/** 门存着的那一份：看够了、下一次启动就真拦的样子。 */
const enough = (profile: string, key: string, over: object = {}): DoorMemo => ({ profiles: { [profile]: { key, ready: false, starts: 1, seen: { 普通接口: 3, 长连接: 1, 网页和插件文件: 2 }, doubt: {}, ...over } }, issued: [] })
const DSH = '9.9.9', KEY = `${DSH}|${doorPrint().print}`
/** 一台装着 DSH `version` 的电脑：门从这里读 DSH 是哪个版本。同一个 home 再起一次，就是重启。 */
function computer(version = DSH) {
  const home = mkdtempSync(join(tmpdir(), 'tercet-dsh-door-')), file = join(home, 'door.json'), mark = join(home, 'door-is-off')
  stops.push(() => rmSync(home, { recursive: true, force: true }))
  const upgrade = (v: string) => { const at = join(home, 'node_modules', '@deepseek-ai', 'dsh-client-connection'); mkdirSync(at, { recursive: true }); writeFileSync(join(at, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-connection', version: v })) }
  upgrade(version)
  return { home, file, mark, upgrade, memo: () => JSON.parse(readFileSync(file, 'utf8')) as DoorMemo, put: (memo: DoorMemo) => writeFileSync(file, JSON.stringify(memo)) }
}

async function tinyDsh(options: { profile?: string; on?: boolean; pc?: ReturnType<typeof computer>; windows?: Partial<Windows>; events?: boolean; door?: boolean } = {}) {
  const profile = options.profile ?? 'web', pc = options.pc ?? computer()
  if (options.on) pc.put(enough(profile, KEY))
  const listeners = new Map<string, Listener[]>(), routes = new Map<string, Spec>(), done: string[] = [], state: { who: Who; pass: string } = { who: 'browser', pass: WINDOW }, web: { port?: number } = {}, gone = { profile: false }, ends: Array<() => unknown> = []
  // DSH 认通行证：窗口那张对上内存里的；浏览器的只看“签名”像不像，不记得自己发没发过
  const authentication = { authenticate: ({ headers }: { headers: { cookie?: string } }) => { const has = (headers.cookie ?? '').split('; '); return has.includes(state.pass) || has.some(p => p.startsWith('dsh-auth-x=signed.')) ? { peer: {} } : { rejection: 401 } } }
  const ctx = {
    baseUrl: pathToFileURL(pc.home + '/').href,
    effect: (fn: () => () => unknown) => { const end = fn(); ends.push(end); stops.unshift(end) },
    on: (event: string, fn: Listener, opt?: { prepend?: boolean }) => { const at = listeners.get(event) ?? []; if (options.events !== false) at[opt?.prepend ? 'unshift' : 'push'](fn); listeners.set(event, at) },
    get: (name: string) => name === 'connection.authentication' ? authentication : name === 'profileContext' ? gone.profile ? undefined : { name: profile } : name === 'webServer' ? web : undefined,
    inject: (_deps: string[], fn: (sub: unknown) => void) => fn({ effect: (f: () => unknown) => f(), connection: { fetch: { register: (r: Spec) => { routes.set(r.path, { ...r, fetch: async (q) => { done.push(r.path); return r.fetch(q) } }); return () => undefined } } } }),
  }
  const waterfall = (event: string, args: unknown[], last: () => unknown) => { const all = [...listeners.get(event) ?? []]; const next = (): unknown => { const fn = all.shift(); return fn ? fn(...args, next) : last() }; return next() }
  // 窗口的主程序就是后台的上级；别的都是 7 号
  const same = (born: bigint): Program => ({ image: 'c:\\d\\dsh.exe', parent: 1, born, boxed: false })
  const windows: Windows = { table: () => () => state.who === 'gone' ? undefined : state.who === 'shell' ? process.ppid : 7, program: pid => pid === process.ppid ? same(1n) : pid === process.pid ? same(2n) : { image: 'c:\\x\\x.exe', parent: 1, born: 3n, boxed: state.who === 'command' }, ...options.windows }
  const door = options.door === false ? undefined : new Door(ctx as unknown as HostContext, { windows, mark: pc.mark, file: pc.file })
  door?.attach()
  // DSH 自己的登录：排在后面，和真的一样写在“网页服务”那一步里
  ctx.on('webserver/request', async (q: IncomingMessage, r: ServerResponse, next: () => Promise<void>) => { if (q.url !== LINK) return next(); r.writeHead(303, { 'location': './', 'set-cookie': `dsh-auth-x=signed.${Math.random().toString(36).slice(2)}; Max-Age=3600; Path=/; HttpOnly` }); r.end() })
  const admit = (q: IncomingMessage, transport: string) => { for (const fn of listeners.get('webserver/authorize') ?? []) { const said = fn({ headers: q.headers, url: new URL(q.url!, 'http://x'), transport, socket: q.socket }); if (said) return said.status as number } return 'peer' in authentication.authenticate(q as never) ? 200 : 401 }
  const server: Server = createServer((q, r) => {
    void Promise.resolve(waterfall('webserver/request', [q, r], async () => {
      const status = admit(q, 'http'), spec = routes.get(new URL(q.url!, 'http://x').pathname)
      if (status !== 200) { r.writeHead(status); r.end(); return }
      if (!spec?.methods.includes(q.method!)) { r.writeHead(404); r.end(); return }
      const parts: Buffer[] = []; for await (const p of q) parts.push(p as Buffer)
      const answer = await spec.fetch(new Request('http://x' + q.url, { method: q.method!, headers: { 'content-type': 'application/json' }, ...q.method === 'POST' ? { body: Buffer.concat(parts) } : {} }))
      r.writeHead(answer.status); r.end(await answer.text())
    })).catch(() => { r.writeHead(400); r.end() })
  })
  server.on('upgrade', (q, socket) => { socket.end(`HTTP/1.1 ${admit(q, 'upgrade') === 200 ? '101 ok' : String(admit(q, 'upgrade'))}\r\nConnection: close\r\n\r\n`) })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok)); stops.push(() => { server.closeAllConnections(); server.close() })
  const port = web.port = (server.address() as AddressInfo).port
  /** 每次一条新连接，和不同的程序各连各的一样 */
  const send = (who: Who, path: string, cookie = '', extra: { method?: string; upgrade?: boolean; host?: string; origin?: 'self' } = {}) => new Promise<{ status: number; cookie: string }>((ok, fail) => {
    state.who = who
    const q = ask({ host: '127.0.0.1', port, path, method: extra.method ?? 'GET', agent: false, headers: { ...cookie ? { cookie } : {}, ...extra.host ? { host: extra.host } : {}, ...extra.origin ? { 'origin': `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } : {}, ...extra.upgrade ? { connection: 'Upgrade', upgrade: 'websocket' } : {} } }, (r) => { r.resume(); r.on('end', () => ok({ status: r.statusCode!, cookie: (r.headers['set-cookie']?.[0] ?? '').split(';')[0] })) })
    q.on('upgrade', (r, socket) => { socket.destroy(); ok({ status: r.statusCode!, cookie: '' }) }); q.on('error', fail)
    if (extra.method === 'POST') q.write('{}')
    q.end()
  })
  return { ctx, door: door!, routes, done, send, port, pc, state, gone, stop: () => { for (const end of ends) end() } }
}
const service = (door?: Door) => ({ door, ctx: { get: () => undefined }, projects: { get: () => undefined, entries: () => [][Symbol.iterator]() }, threads: { get: () => undefined, entries: () => [][Symbol.iterator]() }, describeError: (e: unknown) => String(e), threadsOf: () => [], projectOfCoordinator: () => undefined, threadOfSession: () => undefined }) as never

const PROBE = '/api/tercet-dsh/deleted-sessions'
/** 一台 DSH，插件的接口都登记好 */
const booted = async (options: Parameters<typeof tinyDsh>[0] = {}) => { const d = await tinyDsh(options); registerRoutes(d.ctx as never, service(d.door)); return d }

describe('在拦的时候：拿着通行证、但不是界面的请求', () => {
  it('插件登记的每一个接口（读的、改的，以后新加的也在里面）：自己造的通行证、沙箱里的命令、转了一道的，一个都走不到；真的界面照常走得到', async () => {
    const d = await booted({ on: true }), his = (await d.send('browser', LINK)).cookie; expect(his).toMatch(/^dsh-auth-x=signed\../); expect(d.door.on).toBe(true)
    const all = [...d.routes.values()]
    // 要紧的几样确实在这一套里：名字改了、挪走了，这里要跟着改
    for (const name of ['direct', 'delete-thread', 'delete-session', 'remove-project', 'writeback', 'write-picked', 'mark', 'answer', 'project-settings', 'project-notify', 'project-context', 'memory-bin', 'instructions', 'paper-save', 'paper-restore', 'edit-message', 'setup', 'full-power']) expect(all.map(r => r.path)).toContain('/api/tercet-dsh/' + name)
    d.done.length = 0
    for (const { path, methods } of all) for (const method of methods) {
      expect([path, (await d.send('command', path, FORGED, { method })).status]).toEqual([path, 403])
      expect([path, (await d.send('relay', path, FORGED, { method })).status]).toEqual([path, 401])
      // 真的通行证被偷了去，从命令里也用不成
      expect([path, (await d.send('command', path, his, { method })).status]).toEqual([path, 403])
    }
    expect(d.done).toEqual([])
    for (const { path, methods } of all) if (!/open-folder|project-reveal|logs$|setup$/.test(path)) await d.send('browser', path, his, { method: methods[0] })
    expect(new Set(d.done).size).toBeGreaterThan(all.length - 6)
  }, 60_000)

  it('没有门的时候，自己造的那张真的走得到（不然上面那条等于没考）', async () => {
    expect((await (await booted({ door: false })).send('command', PROBE, FORGED)).status).toBe(200)
  })

  it('桌面版：只认窗口自己那一张，不看它从哪个进程来；瞎编的、自己造的、偷了登录链接登录的（网址绕着弯写也一样）都不认，从窗口里的网页发的也一样。手机用别的网址登录的照认', async () => {
    const d = await booted({ profile: 'desktop', on: true }); expect(d.door.on).toBe(true)
    for (const who of ['shell', 'browser', 'gone'] as const) expect((await d.send(who, PROBE, WINDOW)).status).toBe(200)
    // browser 在桌面版里就是“窗口里上网的那一个进程”：界面的长连接、分支写的网页都从它出去
    for (const who of ['relay', 'browser'] as const) { for (const pass of [FORGED, 'dsh-desktop-session=guess', `dsh-desktop-session=guess; ${FORGED}`]) { expect((await d.send(who, PROBE, pass)).status).toBe(401); expect((await d.send(who, '/api/remote.mux', pass, { upgrade: true, origin: 'self' })).status).toBe(401) } }
    const stolen = (await d.send('relay', LINK)).cookie
    for (const host of [undefined, 'localhost:1', '0x7f.1:1', '2130706433', '[::1]:9', '127.9.9.9', '写坏了 的']) expect([host, (await d.send('relay', PROBE, stolen, { host: host && Buffer.from(host).toString('latin1') })).status]).toEqual([host, 401])
    expect((await d.send('relay', PROBE, stolen, { host: 'my-home.example.com' })).status).toBe(200)
  })

  it('长连接也过门；登录那一步也过门：沙箱里的命令拿着真的登录链接，也登录不了', async () => {
    const d = await booted({ on: true }), his = (await d.send('browser', LINK)).cookie
    expect((await d.send('browser', '/api/remote.mux', his, { upgrade: true })).status).toBe(101)
    expect((await d.send('command', '/api/remote.mux', his, { upgrade: true })).status).toBe(403)
    expect((await d.send('relay', '/api/remote.mux', FORGED, { upgrade: true })).status).toBe(401)
    expect(await d.send('command', LINK)).toEqual({ status: 403, cookie: '' })
    expect((await d.send('gone', PROBE, his)).status).toBe(403)
  })
})

describe('分支写的网页变不成“后台自己的页面”', () => {
  it('把文件、文档的字原样给出去的接口，都带着“不许跑脚本”；别的一律是 JSON', () => {
    const here = fileURLToPath(new URL('.', import.meta.url)), given = ['routes.ts', 'media.ts'].flatMap(f => readFileSync(join(here, f), 'utf8').split('\n').map(line => ({ f, line })).filter(x => /new Response\(/.test(x.line)))
    expect(given.length).toBeGreaterThan(4)
    for (const { f, line } of given) expect([f, line.trim().slice(0, 80), /const json = |new Response\(null|\.\.\.headers|sandbox; default-src 'none'|new Response\(body \?\? null, \{$/.test(line)]).toEqual([f, line.trim().slice(0, 80), true])
    for (const f of ['routes.ts', 'media.ts']) for (const m of readFileSync(join(here, f), 'utf8').matchAll(/headers = \{[^}]*\}/g)) expect(m[0]).toContain("sandbox; default-src 'none'")
  })
})

describe('先看后拦：宁可晚一天生效，也不能把他关在外面', () => {
  const look = async (d: Awaited<ReturnType<typeof booted>>, pass = WINDOW) => { await d.send('shell', PROBE, pass); await d.send('shell', '/plugins/x.js', pass); await d.send('browser', '/api/remote.mux', pass, { upgrade: true }) }

  it('头一次启动什么都不拦、只记数；几类都见过窗口用成，下一次启动才拦；换了 DSH 的版本重新看', async () => {
    const pc = computer(), one = await booted({ profile: 'desktop', pc })
    expect(one.door.state()).toMatchObject({ on: false, normal: true })
    // 只在看：造的通行证、沙箱里的命令这时候都还走得通（说明里也是这么写的），认是认出来了
    expect((await one.send('command', PROBE, FORGED)).status).toBe(200); expect(one.door.commands).toBe(1)
    await look(one); expect(one.door.on).toBe(false)
    const two = await booted({ profile: 'desktop', pc }); expect(two.door.on).toBe(true)
    expect((await two.send('command', PROBE, FORGED)).status).toBe(403); expect((await two.send('relay', PROBE, FORGED)).status).toBe(401)
    pc.upgrade('10.0.0'); const three = await booted({ profile: 'desktop', pc }); expect(three.door.state()).toMatchObject({ on: false, normal: true })
  })

  it('门自己变没变：用到的几个文件都算进去；光改整行的说明不算变，改了哪一个文件的代码都算；读不到就认不出', async () => {
    const here = fileURLToPath(new URL('.', import.meta.url)), dir = mkdtempSync(join(tmpdir(), 'tercet-dsh-print-')); stops.push(() => rmSync(dir, { recursive: true, force: true }))
    const write = (change: Record<string, (js: string) => string> = {}, comments = true) => { for (const name of ['door', 'who', 'entry-door', 'log']) { const js = ts.transpileModule(readFileSync(join(here, name + '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, removeComments: !comments } }).outputText; writeFileSync(join(dir, name + '.js'), (change[name] ?? (x => x))(js)) } return doorPrint(dir, '.js') }
    const now = write()
    // 照编译出来的 import 找的：用到的都在，别的（常为别的事改的 util、service）不在。这里多出一个，就要想一想该不该让门跟着它重看
    expect(now.files).toEqual(['door', 'entry-door', 'log', 'who']); expect(now.print).toMatch(/^[\w-]{16}$/)
    expect(write({ door: js => '// 新加一行说明\n/**\n * 又一段\n */\n' + js.replace(/^( *)\/\*\* .*\*\/$/m, '$1/** 改了说法 */') }).print).toBe(now.print)
    for (const name of ['door', 'who', 'entry-door', 'log']) expect(write({ [name]: js => js + '\nconst more = 1' }).print).not.toBe(now.print)
    expect(write({ who: js => js.replace('0x2000', '0x1000') }).print).not.toBe(now.print)
    rmSync(join(dir, 'who.js')); expect(doorPrint(dir, '.js').print).toBe('')
    // 去说明的那几句没有把代码也去掉：去完以后再交给编译器去掉剩下的说明，和编译器自己从头去的一样
    const bare = (s: string) => s.replace(/^[ \t]*\/\*(?:(?!\*\/)[\s\S])*\*\/[ \t]*$/gm, '').replace(/^[ \t]*\/\/.*$/gm, '')
    const compile = (s: string, removeComments: boolean) => ts.transpileModule(s, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, removeComments } }).outputText.replace(/\r/g, '')
    for (const name of ['door', 'who', 'entry-door', 'log']) { const source = readFileSync(join(here, name + '.ts'), 'utf8'), only = (s: string) => compile(s, true).replace(/\s+/g, ' ').trim(); expect(only(bare(compile(source, false)))).toBe(only(source)) }
  })

  it('只在看的那一次，命令自己登录拿到的通行证不记：真拦以后，经代理转一道也用不成；他自己登录的照认', async () => {
    const pc = computer(), one = await booted({ pc }), theirs = (await one.send('command', LINK)).cookie, his = (await one.send('browser', LINK)).cookie
    expect(theirs).toMatch(/^dsh-auth-x=signed\../); expect(theirs).not.toBe(his); expect(pc.memo().issued).toHaveLength(1)
    await look(one, his); const two = await booted({ pc }); expect(two.door.on).toBe(true)
    expect((await two.send('relay', PROBE, theirs)).status).toBe(401); expect((await two.send('browser', PROBE, his)).status).toBe(200)
  })

  it('有一类没见过，就一直不拦，写明是哪一类；不看视频、不导出不碍事', async () => {
    const pc = computer(), one = await booted({ profile: 'desktop', pc }); await one.send('shell', PROBE, WINDOW); await one.send('shell', '/plugins/x.js', WINDOW)
    const two = await booted({ profile: 'desktop', pc }); expect(two.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('长连接') }); expect(two.door.state().say).not.toContain('视频')
    await two.send('browser', '/api/remote.mux', WINDOW, { upgrade: true })
    // 每次启动重新数：这一次只见过长连接，别的两类没见过，还是不拦
    const three = await booted({ profile: 'desktop', pc }); expect(three.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('普通接口') }); await look(three)
    expect((await booted({ profile: 'desktop', pc })).door.on).toBe(true); expect((await booted({ profile: 'desktop', pc })).door.on).toBe(true)
  })

  it('DSH 把窗口的通行证改了样子：窗口照样能用，门不开，写明是哪一类；以后每次启动都不拦', async () => {
    const pc = computer(), one = await booted({ profile: 'desktop', pc }); one.state.pass = 'dsh-new-name=in-memory-only'
    await look(one, one.state.pass); expect((await one.send('shell', PROBE, one.state.pass)).status).toBe(200)
    const two = await booted({ profile: 'desktop', pc }); two.state.pass = one.state.pass
    expect(two.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('普通接口') }); expect((await two.send('shell', PROBE, two.state.pass)).status).toBe(200)
  })

  it('DSH 临时出过一下错，有一次认不出来：下一次启动先不拦、写明白；那一次都认得，再下一次就拦，不会从此不开', async () => {
    const pc = computer(), one = await booted({ profile: 'desktop', pc }); await look(one)
    const auth = one.ctx.get('connection.authentication') as { authenticate: unknown }, real = auth.authenticate; auth.authenticate = () => { throw new Error('一下') }
    await one.send('shell', PROBE, WINDOW); auth.authenticate = real; expect((await one.send('shell', PROBE, WINDOW)).status).toBe(200)
    const two = await booted({ profile: 'desktop', pc }); expect(two.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('上次打开时') }); await look(two)
    expect((await booted({ profile: 'desktop', pc })).door.on).toBe(true)
  })

  it('窗口的请求不去问 Windows，查网卡只在找不到那一头时才查：界面一下子要几十样也不慢', async () => {
    let asked = 0; const d = await booted({ profile: 'desktop', on: true, windows: { table: () => { asked++; return () => 7 } } })
    for (let i = 0; i < 5; i++) await d.send('shell', PROBE, WINDOW); expect(asked).toBe(0); await d.send('relay', PROBE, FORGED); expect(asked).toBe(1)
    // 别的请求一起来：并成几批问，不是一个问一次
    asked = 0; await Promise.all(Array.from({ length: 24 }, () => d.send('relay', PROBE, FORGED))); expect(asked).toBeGreaterThan(0); expect(asked).toBeLessThan(12)
    let looked = 0; const own = () => { looked++; return new Set(['127.0.0.1']) }, some: Program = { image: 'a', parent: 1, born: 1n, boxed: false }
    callerOf({ table: () => () => 7, program: () => some }, 7, '127.0.0.1', own, 'x'); expect(looked).toBe(0); callerOf({ table: () => () => 7, program: () => some }, undefined, '127.0.0.1', own, 'x'); expect(looked).toBe(1)
  })

  it('DSH 退出时最后存那一次：还记在原来那一栏里（那时已经问不出是桌面版还是网页版）', async () => {
    const d = await booted({ profile: 'desktop' }); await look(d); await d.send('shell', PROBE, WINDOW); d.gone.profile = true; d.stop()
    expect(Object.keys(d.pc.memo().profiles!)).toEqual(['desktop']); expect(d.pc.memo().profiles!.desktop.seen['普通接口']).toBe(2)
  })

  it('分支没法让门不开：经本机代理敲的、窗口里的网页发的，认不出来也不算数；在拦的时候怎么敲都不退回', async () => {
    const pc = computer(), one = await booted({ profile: 'desktop', pc }); await look(one)
    for (let i = 0; i < 5; i++) { await one.send('relay', PROBE, FORGED); await one.send('browser', PROBE, FORGED); await one.send('browser', '/api/remote.mux', FORGED, { upgrade: true, origin: 'self' }) }
    expect(pc.memo().profiles!.desktop.doubt).toEqual({})
    const two = await booted({ profile: 'desktop', pc }); expect(two.door.on).toBe(true)
    for (const who of ['relay', 'browser', 'shell'] as const) await two.send(who, PROBE, FORGED)
    expect(two.door.on).toBe(true); expect((await booted({ profile: 'desktop', pc })).door.on).toBe(true)
  })

  it('认不出窗口的主程序是哪个（上级不是同一个程序、比后台还晚起、查不了）：一直只看，写明白', async () => {
    const own: Program = { image: 'c:\\d\\dsh.exe', parent: 1, born: 5n, boxed: false }
    for (const up of [{ ...own, image: 'c:\\n\\node.exe', born: 1n }, { ...own, born: 9n }, undefined, 'service' as const]) {
      const d = await booted({ profile: 'desktop', on: true, windows: { program: pid => pid === process.ppid ? up : own } })
      expect(d.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('认不出 DSH 的窗口') }); expect((await d.send('browser', PROBE, WINDOW)).status).toBe(200)
    }
  })

  it('存着的那一份坏了：从头看起，不出错', async () => {
    const pc = computer(); writeFileSync(pc.file, '{坏了'); const d = await booted({ profile: 'desktop', pc }); expect(d.door.state()).toMatchObject({ on: false, normal: true }); expect(pc.memo().profiles!.desktop.starts).toBe(1)
  })

  it('他双击「关掉界面的门」：什么都不拦；开回来又拦；关着的时候登录的，开回来照样认得', async () => {
    let now = 1000; vi.spyOn(performance, 'now').mockImplementation(() => now += 2000)
    const d = await booted({ on: true }); expect((await d.send('command', PROBE, FORGED)).status).toBe(403)
    writeFileSync(d.pc.mark, ''); expect((await d.send('command', PROBE, FORGED)).status).toBe(200); expect(d.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('打开界面的门') })
    const his = (await d.send('browser', LINK)).cookie
    rmSync(d.pc.mark); expect((await d.send('command', PROBE, FORGED)).status).toBe(403); expect((await d.send('browser', PROBE, his)).status).toBe(200)
  })

  it('DSH 打开时记号就在：问 Windows 的零件一下都不碰、什么都不接；这时拿掉记号也要重启才回来，重启以后照常拦', async () => {
    let touched = 0; const windows = { table: () => { touched++; return () => 7 }, program: () => { touched++; return undefined } }, fail = vi.spyOn(log, 'fail').mockImplementation(() => undefined), pc = computer()
    pc.put(enough('desktop', KEY)); writeFileSync(pc.mark, ''); const d = await booted({ profile: 'desktop', pc, windows })
    expect((await d.send('command', PROBE, FORGED)).status).toBe(200); expect((await d.send('shell', PROBE, WINDOW)).status).toBe(200)
    rmSync(pc.mark); expect((await d.send('command', PROBE, FORGED)).status).toBe(200)
    expect(d.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('再完全退出 DSH 重新打开') }); expect(touched).toBe(0); expect(fail).not.toHaveBeenCalled()
    const next = await booted({ profile: 'desktop', pc }); expect(next.door.on).toBe(true); expect((await next.send('command', PROBE, FORGED)).status).toBe(403)
  })

  it('网页版重启以后还认得上次发的；存下来的只有指纹', async () => {
    const pc = computer(); pc.put(enough('web', KEY)); const d = await booted({ pc }), his = (await d.send('browser', LINK)).cookie
    expect(pc.memo().issued).toHaveLength(1); expect(JSON.stringify(pc.memo())).not.toContain(his.split('=')[1])
    expect((await (await booted({ pc })).send('browser', PROBE, his)).status).toBe(200)
  })

  it('同一台电脑上别的网站的 cookie 一起带来：不碍事，也不当成假通行证记日志；通行证的字不进日志', async () => {
    const warn = vi.spyOn(log, 'warn'), d = await booted({ on: true }), his = (await d.send('browser', LINK)).cookie; warn.mockClear()
    for (let i = 0; i < 2; i++) expect((await d.send('browser', PROBE, `theme=dark; ${his}; sid=1`)).status).toBe(200)
    await d.send('browser', PROBE, `${his}; ${FORGED}`); expect(warn).not.toHaveBeenCalled()
    await d.send('browser', '/x', FORGED); await d.send('browser', '/y', `theme=dark; ${FORGED}`)
    expect(warn).toHaveBeenCalledTimes(1); expect(JSON.stringify(warn.mock.calls)).not.toContain('by-the-key')
  })

  it('DSH 换了接口、门没接上：按钮照常能用，标成坏了、说清楚，只说一次', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => undefined), d = await booted({ on: true, events: false })
    for (let i = 0; i < 2; i++) expect((await d.send('browser', PROBE, FORGED)).status).toBe(200)
    expect(fail).toHaveBeenCalledTimes(1); expect(d.door.state()).toMatchObject({ on: false, normal: false, say: expect.stringContaining('没接上') }); expect(d.door.on).toBe(true)
  })

  it('问 Windows 时出错：少了这一道，认通行证的那一道还在', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => undefined), d = await booted({ on: true, windows: { table: () => { throw new Error('换了') } } }), his = (await d.send('browser', LINK)).cookie
    expect((await d.send('browser', PROBE, his)).status).toBe(200); expect((await d.send('command', PROBE, FORGED)).status).toBe(401); expect(fail).toHaveBeenCalledTimes(1)
  })

  it('几类请求的叫法都是给他看的话', () => { for (const kind of KINDS) expect(kind).toMatch(/^[\u4e00-\u9fff]+$/) })
})

describe('这条连接是谁的（who.ts）', () => {
  const own = new Set(['127.0.0.1', '::1', '192.168.1.5'])
  const app = (over: Partial<Program> = {}): Program => ({ image: 'c:\\b\\browser.exe', parent: 1, born: 5n, boxed: false, ...over })
  const see = (programs: Record<number, Program | 'service'>): Windows => ({ table: () => () => undefined, program: p => programs[p] })
  const who = (programs: Record<number, Program | 'service'>, pid: number | undefined = 9, address = '127.0.0.1') => callerOf(see(programs), pid, address, () => own, 'dsh.exe')
  it('等级够的、别的账号的后台服务，不是命令；等级低的、受限的是', () => {
    expect(who({ 9: app() })).toBe('outside'); expect(who({ 9: 'service' })).toBe('outside'); expect(who({ 9: app({ boxed: true }) })).toBe('inside')
  })
  it('浏览器自己降级的那一半还是浏览器；上级也被降级的、不是同一个程序的、比它晚起的（编号被别人捡去了）、DSH 自己这个程序，都不算', () => {
    const low = app({ boxed: true })
    expect(who({ 9: low, 1: app({ born: 1n }) })).toBe('outside')
    expect(who({ 9: low, 1: app({ born: 1n, boxed: true }) })).toBe('inside'); expect(who({ 9: low, 1: app({ born: 1n, image: 'c:\\w\\shell.exe' }) })).toBe('inside'); expect(who({ 9: low, 1: app({ born: 6n }) })).toBe('inside')
    expect(who({ 9: { ...low, image: 'c:\\d\\dsh.exe' }, 1: app({ born: 1n, image: 'c:\\d\\dsh.exe' }) })).toBe('inside')
  })
  it('查不到是谁：从这台电脑来的说不准（不放），从别的机器来的不归这里管', () => {
    expect(who({}, 9)).toBe('unsure'); expect(who({}, 0)).toBe('unsure')
    for (const address of ['::ffff:127.0.0.1', '::1', '192.168.1.5']) expect(who({}, 0, address)).toBe('unsure')
    expect(who({}, 0, '192.168.1.77')).toBe('outside')
  })
  it('窗口的主程序：编号、启动时间、是哪个程序，三样都对上才是；编号被别人捡走的不算', () => {
    const up = app({ born: 1n }), me = app({ born: 2n }), shell = shellOf(see({ 1: up, 2: me }), 1, 2)!
    expect(shell).toEqual({ pid: 1, image: up.image, born: 1n }); expect(isShell(see({ 1: up }), shell, 1)).toBe(true)
    expect(isShell(see({ 1: app({ born: 8n }) }), shell, 1)).toBe(false); expect(isShell(see({ 1: app({ born: 1n, image: 'c:\\w\\shell.exe' }) }), shell, 1)).toBe(false); expect(isShell(see({}), shell, 1)).toBe(false); expect(isShell(see({ 1: up, 3: up }), shell, 3)).toBe(false)
  })
})
