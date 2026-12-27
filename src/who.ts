/**
 * 问 Windows：连到 DSH 来的这一头是哪个程序，它是不是在 DSH 的沙箱里跑的。
 *
 * 凭的不是它自己报的什么，是系统内核记着的两件事：这条连接是哪个进程开的，那个进程的等级。
 * DSH 的沙箱把命令降到“低”那一级再跑，它起的程序也都跟着是低的，自己升不上去；用户的浏览器、桌面窗口、他自己开的终端都是“中”以上。
 * 系统调用借 DSH 自带的 koffi（DSH 的沙箱也是用它写的），插件不带东西；找不到就抛出去，由 door.ts 记日志、退回原样。
 * 这里只查，什么都不改。
 */
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { basename } from 'node:path'

/** 连接的那一头（Node 的 socket 上就有）。 */
export interface Far { remoteAddress?: string; remotePort?: number; localPort?: number }
/** boxed = 等级比“中”低，或者带着“只许少做”的限制。born 是它什么时候起的（系统的刻度，只用来比先后）。 */
export interface Program { image: string; parent: number; born: bigint; boxed: boolean }
export interface Windows {
  /**
   * 此刻谁连着谁，问一条连接是哪个进程的（这台电脑上找不到就没有）。读一次要几毫秒，同时到的几条拿同一张问。
   * 只能拿来问“读之前就已经连上”的：更早的一张里，同一个端口可能是别的程序刚用完放下的。
   */
  table(): (far: Far) => number | undefined
  /** 'service' = 别的账号的后台服务（用户自己登录的那一场里没有它），沙箱里跑不出这种；看不了的没有。 */
  program(pid: number): Program | 'service' | undefined
}
/** 桌面窗口的主程序。born、image 一起记着：编号会被系统重新发给别的程序，光看编号不算数。 */
export interface Shell { pid: number; image: string; born: bigint }
/** inside = 沙箱里的命令；outside = 确定不是；unsure = 说不准（对方已经退了，或者把自己藏起来了）。 */
export type Caller = 'inside' | 'outside' | 'unsure'

/** 这条连接（那一头是 pid，地址是 address）是谁的。 */
export function callerOf(windows: Windows, pid: number | undefined, address: string | undefined, own: () => ReadonlySet<string> = ownAddresses, self = basename(process.execPath).toLowerCase()): Caller {
  // 这台电脑上没有这一头：要么是别的机器连来的，要么它发完就退了。查网卡一次要二十几毫秒，后台这时什么都干不了：只有走到这里才查
  if (!pid) return own().has(plain(address)) ? 'unsure' : 'outside'
  const p = windows.program(pid)
  if (!p) return 'unsure'
  if (p === 'service' || !p.boxed) return 'outside'
  // 浏览器会把自己管上网的那一半也降级来跑：上级是同一个程序、没被降级、比它先起，就还是那个浏览器。
  // 沙箱里的命令冒充不了：低等级的进程没法把中等级的认作上级。只有一样要除开：DSH 给命令套沙箱的那个进程也是 DSH 自己这个程序，
  // 它套着的要是还是这个程序（拿来当 Node 用），看着就和浏览器一个样
  const up = basename(p.image) === self ? undefined : windows.program(p.parent)
  return up && up !== 'service' && !up.boxed && up.image === p.image && up.born <= p.born ? 'outside' : 'inside'
}

/**
 * 桌面版里，DSH 的后台是窗口的主程序亲手起的，所以主程序就是后台的上级进程；谁起了谁由 Windows 记着，别的程序改不了、也冒充不了。
 * 同一个程序、又比后台先起，才算；对不上的（网页版、DSH 换了起法）就是认不出，返回没有。
 */
export function shellOf(windows: Windows, up = process.ppid, me = process.pid): Shell | undefined {
  const shell = windows.program(up), own = windows.program(me)
  return shell && own && shell !== 'service' && own !== 'service' && shell.image === own.image && shell.born <= own.born ? { pid: up, image: shell.image, born: shell.born } : undefined
}

/** 这个进程就是窗口的主程序吗。编号对上还不算：主程序没了以后，编号可能被别的程序捡走，所以再核对启动的时间和是哪个程序。 */
export function isShell(windows: Windows, shell: Shell, pid: number): boolean {
  const now = pid === shell.pid ? windows.program(pid) : undefined
  return now !== undefined && now !== 'service' && now.born === shell.born && now.image === shell.image
}

/** 去掉网卡名（%12）和 IPv4 套在 IPv6 里的写法。 */
const plain = (address = '') => address.replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '')
const ownAddresses = () => new Set(['127.0.0.1', '::1', ...Object.values(networkInterfaces()).flatMap(list => list?.map(x => plain(x.address)) ?? [])])

/** 地址写成系统表里的那几个字节。 */
function bytesOf(address: string): Buffer | undefined {
  if (/^\d+(?:\.\d+){3}$/.test(address)) return Buffer.from(address.split('.').map(Number))
  const [head, tail] = address.split('::').map(part => part ? part.split(':') : [])
  if (!head) return undefined
  const groups = tail ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head
  return groups.length === 8 ? Buffer.from(groups.map(g => g.padStart(4, '0')).join(''), 'hex') : undefined
}

// Windows 头文件里的数
const AF_INET = 2, AF_INET6 = 23, CONNECTIONS_WITH_PID = 4, SEE_LITTLE = 0x1000, TOKEN_QUERY = 8, ACCESS_DENIED = 5
const TOKEN_RESTRICTED = 11, TOKEN_LEVEL = 25, MEDIUM = 0x2000
const ALL_PROCESSES = 5, TOO_SMALL = 0xC0000004 | 0

/** 真的去问系统的那一份。base 是 DSH 找插件零件的起点（ctx.baseUrl）；找不到、装不上都抛。 */
export function realWindows(base: string): Windows {
  const near = createRequire(createRequire(base).resolve('@deepseek-ai/dsh-win32-process/package.json')), found = near('koffi')
  const koffi = found.default ?? found
  const kernel = koffi.load('kernel32.dll'), security = koffi.load('advapi32.dll'), net = koffi.load('iphlpapi.dll'), nt = koffi.load('ntdll.dll')
  const tcpTable = net.func('GetExtendedTcpTable', 'uint32_t', ['void *', 'void *', 'int', 'uint32_t', 'int', 'uint32_t'])
  const openProcess = kernel.func('OpenProcess', 'intptr_t', ['uint32_t', 'int', 'uint32_t']), close = kernel.func('CloseHandle', 'int', ['intptr_t']), lastError = kernel.func('GetLastError', 'uint32_t', [])
  const imageName = kernel.func('QueryFullProcessImageNameW', 'int', ['intptr_t', 'uint32_t', 'void *', 'void *']), times = kernel.func('GetProcessTimes', 'int', ['intptr_t', 'void *', 'void *', 'void *', 'void *'])
  const aboutProcess = nt.func('NtQueryInformationProcess', 'int', ['intptr_t', 'int', 'void *', 'uint32_t', 'void *']), aboutSystem = nt.func('NtQuerySystemInformation', 'int', ['int', 'void *', 'uint32_t', 'void *'])
  const openToken = security.func('OpenProcessToken', 'int', ['intptr_t', 'uint32_t', 'void *']), aboutToken = security.func('GetTokenInformation', 'int', ['intptr_t', 'int', 'void *', 'uint32_t', 'void *'])

  /** 这一种地址的全部连接。照上次的大小先留好地方，读一遍就够；不够大（又多了连接）再来。 */
  const room = new Map<number, number>()
  const connections = (family: number): Buffer | undefined => {
    const size = Buffer.alloc(4)
    for (let n = 0; n < 6; n++) {
      const table = Buffer.alloc(room.get(family) ?? 1 << 16)
      size.writeUInt32LE(table.length)
      if (tcpTable(table, size, 0, family, CONNECTIONS_WITH_PID, 0) === 0) return table
      room.set(family, Math.max(table.length, size.readUInt32LE()) + (1 << 14))
    }
    return undefined
  }
  /** 先问要多大，再要。 */
  const token = (handle: number, what: number): Buffer | undefined => {
    const size = Buffer.alloc(4)
    aboutToken(handle, what, null, 0, size)
    const out = Buffer.alloc(size.readUInt32LE())
    return out.length && aboutToken(handle, what, out, out.length, size) ? out : undefined
  }
  /** 打不开的那个是不是在“服务”那一场里（那一场的编号是 0，不是用户登录的）。这张表谁都能看，对面改不了。 */
  const isService = (pid: number): boolean => {
    const size = Buffer.alloc(4)
    let all = Buffer.alloc(1 << 20)
    for (let n = 0; aboutSystem(ALL_PROCESSES, all, all.length, size) === TOO_SMALL; n++) { if (n > 4) return false; all = Buffer.alloc(size.readUInt32LE() + (1 << 18)) }
    let mine: number | undefined, its: number | undefined
    for (let at = 0; ;) {
      const id = Number(all.readBigUInt64LE(at + 80)), session = all.readUInt32LE(at + 100), next = all.readUInt32LE(at)
      if (id === pid) its = session
      if (id === process.pid) mine = session
      if (!next) return its === 0 && mine !== undefined && mine !== 0
      at += next
    }
  }
  return {
    table() {
      const read = new Map<number, Buffer | undefined>()
      return ({ remoteAddress, remotePort, localPort }) => {
        const address = bytesOf(plain(remoteAddress))
        if (!address || !remotePort || !localPort) return undefined
        // 表里一行：对方那一头的地址、端口，我们这一头的端口，进程编号
        const [family, row, port, ours, owner] = address.length === 4 ? [AF_INET, 24, 8, 16, 20] : [AF_INET6, 56, 20, 44, 52], from = address.length === 4 ? 4 : 0
        if (!read.has(family)) read.set(family, connections(family))
        const table = read.get(family)
        for (let n = 0, at = 4; table && n < table.readUInt32LE(0); n++, at += row) {
          if (table.readUInt16BE(at + port) === remotePort && table.readUInt16BE(at + ours) === localPort && address.equals(table.subarray(at + from, at + from + address.length))) return table.readUInt32LE(at + owner)
        }
        return undefined
      }
    },
    program(pid) {
      const handle = openProcess(SEE_LITTLE, 0, pid)
      if (!handle) return lastError() === ACCESS_DENIED && isService(pid) ? 'service' : undefined
      try {
        const name = Buffer.alloc(65_536), length = Buffer.alloc(4), basic = Buffer.alloc(48), born = Buffer.alloc(8), rest = Buffer.alloc(24), slot = Buffer.alloc(8)
        length.writeUInt32LE(name.length / 2)
        if (!imageName(handle, 0, name, length) || aboutProcess(handle, 0, basic, basic.length, null) !== 0 || !times(handle, born, rest.subarray(0, 8), rest.subarray(8, 16), rest.subarray(16)) || !openToken(handle, TOKEN_QUERY, slot)) return undefined
        const card = Number(slot.readBigInt64LE())
        try {
          // 等级写成一个“身份”跟在 16 个字节的表头后面：版本 1、一段、归 16 管，最后四个字节就是等级。样子对不上当成看不了
          const level = token(card, TOKEN_LEVEL), limits = token(card, TOKEN_RESTRICTED)
          if (!level || !limits || level.length < 28 || level[16] !== 1 || level[17] !== 1 || level[23] !== 16) return undefined
          return { image: name.toString('utf16le', 0, length.readUInt32LE() * 2).toLowerCase(), parent: Number(basic.readBigUInt64LE(40)), born: born.readBigUInt64LE(), boxed: level.readUInt32LE(24) < MEDIUM || limits.readUInt32LE(0) > 0 }
        } finally { close(card) }
      } finally { close(handle) }
    },
  }
}
