/**
 * 门：插件（和 DSH）给界面用的接口，只有真的界面敲得开。
 *
 * 为什么要有：规矩是“命令只能来自用户本人”，核对原话、弹确认卡片都建在“点这一下的是他”上面。可 DSH 的接口只认通行证，
 * 不问拿着它的是谁；分支的命令又读得到这台电脑上几乎所有文件。所以不能光看“通行证对不对”，还要看两件它做不了假的事：
 *  一、这张通行证是不是 DSH 亲手发出去的（保证）。桌面窗口自己那一张只在内存里，别的程序拿不到；浏览器登录的，DSH 发的那一下从门口过，
 *     当场记下。别的不管写得多像，进门前就摘掉，DSH 看到的就是一个没带通行证的。
 *  二、敲门的是不是沙箱里的命令（多一道）。问的是 Windows（who.ts），和通行证对不对没有关系：真的通行证被偷了去，从命令里也用不成。
 * 守的是整个 DSH，不只是插件自己那几个接口：DSH 自己的接口能替他发话、能开一个不进沙箱的终端，漏了那边，这边等于没守。
 *
 * **宁可晚一天生效，也不能把他关在外面**：门一错，他连 DSH 都打不开，界面上的开关也够不着。所以先看后拦：
 *  - 换了 DSH 的版本、或门自己的代码变了（doorPrint），头一次启动只记数、什么都不拦；这一次启动里几类请求都见过用成的、窗口的主程序发来的
 *    没有一次认不出来，下一次启动才真拦。每次启动重新数：DSH 临时出过一下错，不该让门从此再也不开。
 *    “认不出来”只数窗口主程序发来的（fromShell）：别的也数的话，分支经本机的代理软件敲一下，就能让门永远不开。
 *  - 桌面版认不出窗口的主程序是哪个，就一直只看。
 *  - 真拦以后不自己退回（那也会变成一个关门的开关），要关只有他自己双击「关掉界面的门.cmd」。
 * 放行只看通行证，不看“是不是从窗口出来的”：分支写的网页也在窗口里显示，和界面的长连接从同一个进程出去。
 * DSH 的接口变了、门没接上，照原样放行，记日志，「项目」页和「设置和自检」里看得到。通行证的内容不进日志。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { log } from './log.js'
import type { HostContext } from './types.js'
import { callerOf, isShell, realWindows, shellOf, type Caller, type Far, type Shell, type Windows } from './who.js'

const MODULE = '认清是谁在操作'
/** 这个文件自己在哪。不从 util.ts 拿插件的位置：那个文件常为别的事改，一引用它，门就跟着“变了”（见 doorPrint）。 */
const SELF = fileURLToPath(import.meta.url)
/** 桌面窗口自己的通行证叫什么。只用来挑出它，真假由 DSH 判。 */
const WINDOW_PASS = 'dsh-desktop-session'
/** 通行证都这么开头。同一台电脑上别的网站的 cookie 也会一起带过来，那些不记、摘了也不提。 */
const PASS = /^dsh-/i
/** 记着的通行证最多这么多张；再多，最久没用过的先忘。 */
const KEEP = 500
const MONTH_MS = 30 * 86_400_000
/** 他双击「关掉界面的门.cmd」留下的记号：在，门就整个不管事。界面打不开时，界面上的开关没有用，所以是一个文件。放在插件文件夹里，沙箱里的命令写不进来。 */
const OFF_MARK = join(dirname(SELF), '..', 'door-is-off')
/** 隔这么久看一次记号还在不在。 */
const LOOK_MS = 1000
/** 数变了以后，攒这么久再存一次。 */
const SAVE_MS = 60_000

/** 界面会发来的几类请求。MUST 那三类界面一打开就都有，见过它们用成了才算看够；别的他不一定碰（不看视频就没有视频），见过照记。 */
export const KINDS = ['普通接口', '长连接', '网页和插件文件', '取文件和图片', '视频和声音', '导出'] as const
export type Kind = typeof KINDS[number]
const MUST: readonly Kind[] = ['普通接口', '长连接', '网页和插件文件']
const kindOf = (path: string, upgrade: boolean): Kind => upgrade ? '长连接' : path === '/api/tercet-dsh/media' ? '视频和声音' : path === '/api/tercet-dsh/export' ? '导出'
  : /^\/api\/(?:file|tercet-dsh\/shot|tercet-dsh\/doc-picture)/.test(path) ? '取文件和图片' : path.startsWith('/api/') ? '普通接口' : '网页和插件文件'

type Counts = Partial<Record<Kind, number>>
/**
 * 门自己是哪一版：真在跑的那几个文件（从小入口和这个文件起，顺着 import 一路找，用到谁就算谁）按内容算一个指纹，不看插件的版本号。
 * 只去掉“整行都是说明”的行，所以光改说明、重新编译不算变；代码行后面跟着的说明改了照样算变：拿不准就多重看一次，不能漏。
 * 有哪个文件读不到就返回空的，那样一直只看。
 */
export function doorPrint(dir = dirname(SELF), ext = extname(SELF)): { files: string[]; print: string } {
  const texts = new Map<string, string>(), todo = ['entry-door', basename(SELF, extname(SELF))]
  try {
    for (let name = todo.pop(); name; name = todo.pop()) {
      if (texts.has(name)) continue
      const text = readFileSync(join(dir, name + ext), 'utf8').replace(/\r\n/g, '\n')
      texts.set(name, text.replace(/^[ \t]*\/\*(?:(?!\*\/)[\s\S])*\*\/[ \t]*$/gm, '').replace(/^[ \t]*\/\/.*$/gm, '').replace(/\n\s*\n/g, '\n'))
      for (const [, next] of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]\.\/([\w-]+)\.js['"]/g)) todo.push(next)
    }
  } catch (error) { log.warn(MODULE, '读不到门自己的文件，认不出是哪一版', error); return { files: [], print: '' } }
  const files = [...texts.keys()].sort()
  return { files, print: createHash('sha256').update(files.map(n => n + '\0' + texts.get(n)).join('\0')).digest('base64url').slice(0, 16) }
}

/**
 * 一种档位（桌面版、网页版分开）这一次启动看到了什么。key 是 DSH 的版本加门自己的指纹，变了就重新看；ready = 以前有一次启动看够了。
 * seen = 带着认得的通行证用成了的；doubt = 窗口的主程序发来、通行证却认不出的。
 */
interface Watched { key: string; ready: boolean; starts: number; seen: Counts; doubt: Counts }
/** 存在 DSH 数据目录里的一份（沙箱里的命令写不进去）。发出去过的通行证只存指纹，从指纹推不回去。 */
export interface DoorMemo { profiles?: Record<string, Watched>; issued?: Array<[print: string, until: number]> }
interface Knock { headers: Record<string, string | string[] | undefined>; url?: string | URL; socket?: Far }
interface Pass { name: string; text: string }
type Judged = Pass & { from: 'window' | 'login' | 'nobody' | 'unclear' }
/** 拦下的缘故：沙箱里的命令；看不清是哪个程序。 */
type No = 'inside' | 'unsure'
interface Who { caller: Caller; shell: boolean }
/** 问不了的时候：当成外面来的，只剩认通行证那一道。 */
const STRANGER: Who = { caller: 'outside', shell: false }

const passesIn = (cookie: unknown): Pass[] => typeof cookie !== 'string' ? [] : cookie.split(';').flatMap((part) => { const at = part.indexOf('='); return at < 0 ? [] : [{ name: part.slice(0, at).trim(), text: `${part.slice(0, at).trim()}=${part.slice(at + 1).trim()}` }] })
const printOf = (text: string) => createHash('sha256').update(text).digest('base64url')
/** 网址里“主机:端口”那一截，照网址的规矩念出来：0x7f.1、2130706433 都是 127.0.0.1。念不出来的没有。 */
const placeOf = (host: unknown): URL | undefined => { try { return new URL('http://' + String(host)) } catch { return undefined } }
const LOCAL = /^(?:localhost|127\..*|\[::1\])$/
const pathOf = (url: string | URL | undefined) => { try { return new URL(url ?? '/', 'http://x').pathname } catch { return '?' } }
const memoFile = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'tercet-dsh-door.json')

export interface DoorParts { windows?: Windows; mark?: string; file?: string }

export class Door {
  /** 真的在拦（true），还是只在看。 */
  on = false
  /** 这次启动以来，认出了几个从沙箱里的命令发来的请求（只看的时候也认，自检用）。 */
  commands = 0
  private issued = new Map<string, number>()
  private watched: Watched = { key: '', ready: false, starts: 0, seen: {}, doubt: {} }
  /** 上一次启动为什么没看够：没见过哪几类、哪几类认不出来。 */
  private short: { missing: Kind[]; doubts: Kind[] } = { missing: [], doubts: [] }
  /** 桌面版还是网页版。一开始就记下：DSH 退出时最后存那一次，已经问不到了。 */
  private readonly profile: string
  private windows: Windows | undefined
  /** 桌面版：窗口的主程序是哪个进程；认不出的没有。 */
  private readonly shell: Shell | undefined
  private readonly mark: string
  private readonly file: string
  private readonly callers = new WeakMap<object, Who>()
  private batch: Array<{ socket: Far; done: (who: Who) => void }> | undefined
  private readonly through = new AsyncLocalStorage<true>()
  private warned = false
  /** 说过一次的假通行证不再说：每个请求都会带着它来 */
  private readonly told = new Set<string>()
  private looked = { at: -LOOK_MS, off: false }
  /** DSH 打开时门就是关着的：这一次什么都不装、不接，连问 Windows 用的零件也不碰（万一正是它们让 DSH 起不来，双击关门才救得了）。开回来要重启。 */
  private readonly asleep: boolean
  private saving: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly ctx: HostContext, parts: DoorParts = {}) {
    this.mark = parts.mark ?? OFF_MARK; this.file = parts.file ?? memoFile()
    this.profile = (ctx.get('profileContext') as { name?: string } | undefined)?.name ?? '?'
    this.asleep = existsSync(this.mark)
    if (this.asleep) { log.warn(MODULE, '门关着：他双击过「关掉界面的门」。这次启动什么都不装、什么都不拦；开回来要重启 DSH'); return }
    this.windows = parts.windows ?? this.askWindows()
    if (this.desktop) try { this.shell = this.windows && shellOf(this.windows) } catch (error) { log.warn(MODULE, '认不出窗口是哪个程序', error) }
    this.start()
  }

  private get base(): string | undefined { return (this.ctx as unknown as { baseUrl?: string }).baseUrl }
  private get desktop(): boolean { return this.profile === 'desktop' }
  /** DSH 是哪个版本。读不出来就是空的，那样一直只看：它升没升级都不知道。 */
  private get dsh(): string { try { return String((JSON.parse(readFileSync(createRequire(this.base!).resolve('@deepseek-ai/dsh-client-connection/package.json'), 'utf8')) as { version?: string }).version ?? '') } catch { return '' } }

  private askWindows(): Windows | undefined {
    if (process.platform !== 'win32') return undefined
    try { return realWindows(this.base!) } catch (error) { log.warn(MODULE, '这个版本的 DSH 里找不到查“是哪个程序”用的零件', error); return undefined }
  }

  /** 接着上次看到的：看够了，这次就真拦。 */
  private start(): void {
    let memo: DoorMemo = {}
    try { if (existsSync(this.file)) memo = JSON.parse(readFileSync(this.file, 'utf8')) as DoorMemo } catch (error) { log.warn(MODULE, '上次看到了什么读不出来，从头看起', error) }
    const now = Date.now(), dsh = this.dsh, { print } = doorPrint(), key = dsh && print && `${dsh}|${print}`, saved = memo.profiles?.[this.profile], last = key && saved?.key === key ? saved : undefined
    this.issued = new Map((Array.isArray(memo.issued) ? memo.issued : []).filter(([, until]) => until > now))
    if (last) this.short = { missing: last.ready ? [] : MUST.filter(k => !last.seen[k]), doubts: KINDS.filter(k => last.doubt[k]) }
    const ready = last !== undefined && !this.short.missing.length && !this.short.doubts.length
    this.watched = { key, ready, starts: (last?.starts ?? 0) + 1, seen: {}, doubt: {} }
    this.on = ready && (!this.desktop || Boolean(this.shell))
    log.info(MODULE, this.on ? '在拦' : '只在看，还没拦', { 第几次启动: this.watched.starts, 上次没见过的: this.short.missing, 上次认不出的: this.short.doubts, ...this.desktop ? { 认出窗口了: Boolean(this.shell) } : {} })
    this.keep()
  }

  /** 他亲手把门关了没有。双击完一秒内生效，不用重启。 */
  get off(): boolean {
    if (this.asleep) return true
    const now = performance.now()
    if (now - this.looked.at >= LOOK_MS) {
      const off = existsSync(this.mark)
      if (off !== this.looked.off) log.warn(MODULE, off ? '门关着：他双击过「关掉界面的门」。什么都不拦，和没有这道门时一样' : '门开回来了：「关掉界面的门」留下的记号没有了')
      this.looked = { at: now, off }
    }
    return this.looked.off
  }

  /** 门现在是什么情况，一句话。normal = 在拦，或者刚装上、刚升级（照常用就行），不用拿去打扰他。 */
  state(): { on: boolean; normal: boolean; say: string } {
    if (this.off) return { on: false, normal: false, say: '界面的门关着：你双击过「关掉界面的门」。关着的时候，分支的命令有可能冒充你去点界面。要开回来，双击插件文件夹里的「打开界面的门」，再完全退出 DSH 重新打开。' }
    const no = (why: string) => ({ on: false, normal: false, say: `界面的门没开：${why}。按钮照常能用，只是分支的命令有可能冒充你去点界面：先别让分支看来路不明的网页和文件，把「设置 / 自检」里最近的日志发给我。` })
    if (this.warned) return no('这个版本的 DSH 换了接口，门没接上')
    if (this.on) return { on: true, normal: true, say: '在拦：只认 DSH 亲手发的通行证，分支的命令一律不办' }
    const now = KINDS.filter(k => this.watched.doubt[k]), { missing, doubts } = this.short, list = (kinds: Kind[]) => `「${kinds.join('」「')}」`
    if (now.length) return no(`窗口发来的${list(now)}这一类请求有认不出来的，怕把你关在外面，所以不拦`)
    if (!this.watched.key) return no('读不出 DSH 或门自己是哪一版')
    if (this.desktop && !this.shell) return no('认不出 DSH 的窗口是哪个程序，怕把你关在外面，所以不拦')
    if (doubts.length) return no(`上次打开时，窗口发来的${list(doubts)}这一类请求有认不出来的，怕把你关在外面，这次先不拦。这次要是都认得，下次打开就开始拦`)
    if (missing.length) return no(`上次打开时没见到窗口发来的${list(missing)}这一类请求，没看全不敢拦。这次见全了，下次打开就开始拦`)
    return { on: false, normal: true, say: '只在看，还没开始拦：刚装上，或者 DSH、门刚换了一版，先认一认哪些是界面自己发来的。照常用就行，下次完全退出 DSH 再打开就开始拦。在那之前，分支的命令仍有可能冒充你去点界面' }
  }

  /** 接上 DSH。排在所有人前面：登录、网页、接口、长连接都先过这里。 */
  attach(): void {
    if (this.asleep) return
    this.ctx.on('webserver/request', async (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>) => {
      const no = await this.knock(request)
      if (no) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        response.end((no === 'inside' ? '这个请求不是从界面来的，不办。' : '看不清这个请求是哪个程序发来的，不办。你正在浏览器里登录的话，多半是浏览器用了“以管理员身份运行”：全关掉，照平常那样打开，再登录一次。') + '要是你自己的 DSH 界面打不开了：双击插件文件夹里的「关掉界面的门.cmd」，再重开 DSH。')
        return
      }
      this.watch(request, response)
      await this.through.run(true, next)
    }, { prepend: true })
    // 长连接不走上面那条路，在 DSH 认通行证的那一步拦
    this.ctx.on('webserver/authorize', (request: (Knock & { transport?: string }) | undefined) => request?.transport === 'upgrade' && this.upgrade(request) ? { kind: 'deny', status: 403 } : undefined, { prepend: true })
    this.ctx.effect(() => () => { if (this.saving) { clearTimeout(this.saving); this.keep() } })
  }

  /** 插件的每个接口都来问一声：这个请求是从门里进来的吗。不是，说明 DSH 换了路子，门没接上。 */
  expect(): void {
    if (this.asleep || this.warned || this.through.getStore()) return
    this.warned = true
    log.fail(MODULE, '接上 DSH 的网页服务', new Error('这个版本的 DSH 换了接口，插件的门没接上。按钮照常能用；分支的命令有可能冒充他去点界面'))
  }

  /** 普通请求：要不要拦下，拦的话是哪一种。这里不能抛错：抛出去，DSH 会把这个请求整个作废。 */
  private async knock(request: Knock): Promise<No | undefined> {
    try {
      const seen = this.off ? undefined : this.sort(request, false)
      return seen && this.judge(request, seen, false, await this.ask(request.socket))
    } catch (error) { log.error(MODULE, '看一个请求时出错，这一个照 DSH 原来的办', error); return undefined }
  }

  /** 长连接：DSH 在这里不等人，当场就要答。 */
  private upgrade(request: Knock): No | undefined {
    try {
      const seen = this.off ? undefined : this.sort(request, true)
      return seen && this.judge(request, seen, true, this.identify(request.socket))
    } catch (error) { log.error(MODULE, '看一条长连接时出错，这一条照 DSH 原来的办', error); return undefined }
  }

  /**
   * 带来的通行证各是谁发的。拿得出窗口自己那一张的就是窗口，直接放（返回没有）：那一张只在内存里，别的程序拿不到。
   * 这时不去问 Windows 它是哪个程序：界面一下子要几十样东西，样样问一遍会慢。
   */
  private sort({ headers, url }: Knock, upgrade: boolean): Judged[] | undefined {
    const all = passesIn(headers.cookie).map(p => ({ ...p, from: this.issuer(p, headers.host) }))
    if (!all.some(p => p.from === 'window')) return all
    this.count('seen', kindOf(pathOf(url), upgrade))
    return undefined
  }

  /** 不是窗口的：沙箱里的命令、认不出的拦下，别的把认不得的通行证摘掉。只在看的时候两样都不做，只记。 */
  private judge({ headers, url }: Knock, all: Judged[], upgrade: boolean, who: Who): No | undefined {
    const path = pathOf(url), kind = kindOf(path, upgrade), mine = all.filter(p => p.from !== 'nobody')
    if (!this.desktop && who.caller === 'outside' && mine.some(p => p.from === 'login')) this.count('seen', kind)
    else if (all.length && this.fromShell(who.shell, headers, upgrade)) this.count('doubt', kind)
    if (who.caller === 'inside') this.commands++
    if (who.caller !== 'outside') {
      log.warn(MODULE, `${this.on ? '拦下' : '只在看，没有拦'}：${who.caller === 'inside' ? '从沙箱里的命令发来的' : '认不出是哪个程序发来的'}请求 ${path}`)
      return this.on ? who.caller : undefined
    }
    // 自己那张也带着的不提：别的几张是同一台电脑上别的端口登录留下的
    const odd = mine.length ? undefined : all.find(p => PASS.test(p.name) && !this.told.has(printOf(p.text)))
    if (odd && this.told.size < KEEP) { this.told.add(printOf(odd.text)); log.warn(MODULE, `有个请求带着的通行证不是 DSH 发的（也可能是装这一版以前登录的，重新打开一次登录链接就好），${this.on ? '不认' : '只在看，没有摘'}：${path}`) }
    // 一律照门自己念出来的重写一遍：DSH 看到的和门判过的是同一份字
    if (this.on && headers.cookie !== undefined) {
      if (mine.length) headers.cookie = mine.map(p => p.text).join('; ')
      else delete headers.cookie
    }
    return undefined
  }

  /**
   * 是不是桌面版窗口的主程序发给后台的。只用来数“认不出来的”，不拿来放行。照 DSH 0.3 桌面主程序的代码核对过：
   * 界面的普通请求都由主程序代发，发之前把 cookie 整个换成窗口那一张，网页没法叫它带上别的通行证；所以主程序发来的认不出来，只能是门认错了。
   * 界面的长连接、窗口里的网页自己直接发的，都从浏览器内核上网的那一个进程出去，分不开，不算。
   */
  private fromShell(shell: boolean, headers: Knock['headers'], upgrade: boolean): boolean {
    const here = placeOf(headers.host), port = (this.ctx.get('webServer') as { port?: number } | undefined)?.port
    return shell && !upgrade && here !== undefined && port !== undefined && LOCAL.test(here.hostname) && here.port === String(port)
  }

  /**
   * 这张通行证是谁发的：桌面窗口自己那一张（真假问 DSH）、DSH 当着门的面发给浏览器的、都不是。问不出来的（DSH 变了）留给 DSH 自己认，不摘，免得把他关在门外。
   * 桌面版在这台电脑上只有窗口一个界面，登录链接也不给人看：用本机网址登录的不认（手机、别的电脑登录用的不是本机网址，照认）。
   */
  private issuer(pass: Pass, host: unknown): Judged['from'] {
    if (pass.name === WINDOW_PASS) {
      try { return (this.ctx.get('connection.authentication') as { authenticate(request: unknown): { peer?: unknown } }).authenticate({ headers: { cookie: pass.text } }).peer ? 'window' : 'nobody' } catch (error) { log.error(MODULE, '问不出桌面窗口的通行证是真是假', error); return 'unclear' }
    }
    const print = printOf(pass.text), until = this.issued.get(print), here = placeOf(host)
    if (until === undefined || until <= Date.now() || (this.desktop && (!here || LOCAL.test(here.hostname)))) return 'nobody'
    this.issued.delete(print); this.issued.set(print, until) // 刚用过的排到最后
    return 'login'
  }

  /** 只在看的时候才数：已经在拦了，看够没看够都不用再记。 */
  private count(what: 'seen' | 'doubt', kind: Kind): void {
    if (this.on) return
    const n = this.watched[what][kind] = (this.watched[what][kind] ?? 0) + 1
    if (n === 1) { log.info(MODULE, what === 'seen' ? `见过「${kind}」用成了` : `窗口发来的「${kind}」认不出来`, { 见过用成的: this.watched.seen, 认不出的: this.watched.doubt }); this.keep() }
    else this.saving ??= setTimeout(() => { this.saving = undefined; this.keep() }, SAVE_MS).unref()
  }

  /** 是谁发来的。同时到的几个并成一批，等它们都连上了，读一次系统的表一起认：一个个读，网页版一打开就要慢几倍。 */
  private ask(socket: Far | undefined): Who | Promise<Who> {
    if (!this.windows || !socket?.remotePort) return STRANGER
    return this.callers.get(socket) ?? new Promise((done) => {
      this.batch ??= (setImmediate(() => {
        const all = this.batch!
        this.batch = undefined
        let table: ReturnType<Windows['table']> | undefined
        for (const one of all) one.done(this.identify(one.socket, far => (table ??= this.windows!.table())(far)))
      }), [])
      this.batch.push({ socket, done })
    })
  }

  private identify(socket: Far | undefined, holder = (far: Far) => this.windows!.table()(far)): Who {
    if (!this.windows || !socket?.remotePort) return STRANGER
    const known = this.callers.get(socket)
    if (known) return known
    try {
      const pid = holder(socket), who = { caller: callerOf(this.windows, pid, socket.remoteAddress), shell: Boolean(pid && this.shell && isShell(this.windows, this.shell, pid)) }
      if (who.caller !== 'unsure') this.callers.set(socket, who)
      return who
    } catch (error) {
      this.windows = undefined
      log.fail(MODULE, '问 Windows 这个请求是哪个程序发来的（问不了，少了这一道；认通行证的那一道照常）', error)
      return STRANGER
    }
  }

  /** DSH 发通行证的那一下：记下它的指纹。DSH 都是在 writeHead 里把它写出去的。门关着、只在看的时候也记，不然以后真拦了认不得他。 */
  private watch(request: Knock, response: ServerResponse): void {
    const write = response.writeHead, door = this
    response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
      try { door.note(request, args.at(-1), this.getHeader('set-cookie')) } catch (error) { log.error(MODULE, '没能记下 DSH 刚发的通行证', error) }
      return Reflect.apply(write, this, args) as ServerResponse
    } as typeof write
  }

  private note(request: Knock, given: unknown, already: unknown): void {
    const sent = given && typeof given === 'object' && !Array.isArray(given) ? Object.entries(given).filter(([name]) => name.toLowerCase() === 'set-cookie').flatMap(([, value]) => value as string | string[]) : []
    let changed = false
    for (const line of [...sent, ...[already ?? []].flat()]) {
      const [pass] = passesIn(String(line).split(';')[0]), age = /;\s*max-age=(-?\d+)/i.exec(String(line))?.[1]
      if (!pass || !PASS.test(pass.name) || pass.text.endsWith('=')) continue
      // 命令自己登录拿到的不记：只在看的那一次拦不住它登录，记下了，真拦以后就成了留好的后门
      if (this.identify(request.socket).caller !== 'outside') { log.warn(MODULE, '沙箱里的命令（或认不出的程序）自己登录了一次，它拿到的通行证不认'); return }
      this.issued.set(printOf(pass.text), Date.now() + (age === undefined ? MONTH_MS : Number(age) * 1000)); changed = true
    }
    if (!changed) return
    for (const print of this.issued.keys()) { if (this.issued.size <= KEEP) break; this.issued.delete(print) }
    this.keep()
  }

  /** 存一次。网页版和桌面版可能同时开着，各记各的那一份，通行证合在一起。 */
  private keep(): void {
    try {
      let memo: DoorMemo = {}
      try { memo = JSON.parse(readFileSync(this.file, 'utf8')) as DoorMemo } catch { /* 头一次，或者坏了：重新写 */ }
      const issued = new Map([...Array.isArray(memo.issued) ? memo.issued : [], ...this.issued].filter(([, until]) => until > Date.now()))
      const text = JSON.stringify({ profiles: { ...memo.profiles, [this.profile]: this.watched }, issued: [...issued].slice(-KEEP) } satisfies DoorMemo), temp = this.file + '.tmp'
      writeFileSync(temp, text); renameSync(temp, this.file)
    } catch (error) { log.warn(MODULE, '没能存下这次看到的（下次启动接着从头看）', error) }
  }
}
