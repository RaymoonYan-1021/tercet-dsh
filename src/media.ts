/**
 * 大页面里放的视频和声音：把本机的一个文件一段一段地给出去。
 * DSH 自己的 /api/file 有大小上限、也不能从中间取，拖不动进度条，所以另开一个。只给视频和声音，只有本机已登录的窗口能取（和别的接口一样）。
 * 读文件一律走 DSH 的文件服务（和 frames.ts 一样）：DSH 不让读的，这里也读不到。
 */
import { extname, isAbsolute } from 'node:path'
import { log } from './log.js'
import type { HostContext } from './types.js'

const TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.weba': 'audio/webm' }
/** 一口气从 DSH 要这么多，取完一块再要下一块：几个 G 的视频也不整个读进内存。 */
const CHUNK = 2 * 1024 * 1024

interface HostFs {
  resolve(path: string, options: { signal?: AbortSignal }): Promise<unknown>
  stat(target: unknown, signal?: AbortSignal): Promise<{ type: string; size?: number } | undefined>
  readByteRange(target: unknown, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array>
}

/** 要的是哪一段：没写就是整个；写了认不出的当成没写；超出文件的是 null。 */
export function rangeOf(header: string | null, size: number): { from: number; to: number; part: boolean } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!m || (!m[1] && !m[2])) return { from: 0, to: size - 1, part: false }
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return from > to || from >= size ? null : { from, to, part: true }
}

/** 501：这个版本的 DSH 没有要用的接口，界面看到它就改用 DSH 自己的查看器（client.js 的 mediaFailed）。 */
export async function serveMedia(ctx: Pick<HostContext, 'get'>, request: Request): Promise<Response> {
  const path = new URL(request.url).searchParams.get('path') ?? '', type = TYPES[extname(path).toLowerCase()]
  const headers = { 'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'private, no-cache', 'accept-ranges': 'bytes' }
  const no = (status: number, extra: Record<string, string> = {}) => new Response(null, { status, headers: { ...headers, ...extra } })
  // 网络路径（\\别的电脑\…）不去碰：光是去取就会把这台电脑的登录信息递出去
  if (!type || !isAbsolute(path) || /^[\\/]{2}/.test(path) || path.includes('\0')) return no(400)
  const fs = ctx.get('fs') as HostFs | undefined
  if (typeof fs?.resolve !== 'function' || typeof fs.stat !== 'function' || typeof fs.readByteRange !== 'function') { once(); return no(501) }
  let target: unknown, size: number
  try {
    target = await fs.resolve(path, { signal: request.signal })
    const info = await fs.stat(target, request.signal)
    if (info?.type !== 'file') return no(404)
    size = info.size ?? 0
  } catch (error) { return no(notThere(error) ? 404 : 403) }
  const range = rangeOf(request.headers.get('range'), size)
  if (!range) return no(416, { 'content-range': `bytes */${size}` })
  // 头一块先读出来再答应：DSH 不让读的，当场说不行，不是给了 200 再断掉
  const read = (at: number): Promise<Uint8Array> => fs.readByteRange(target, { offset: at, length: Math.min(CHUNK, range.to - at + 1) }, request.signal)
  let next = range.from, first: Uint8Array | undefined
  if (size) { try { first = await read(next) } catch (error) { return no(notThere(error) ? 404 : 403) } }
  const body = first && new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const bytes = first ?? await read(next)
        first = undefined; next += bytes.byteLength
        if (bytes.byteLength) out.enqueue(bytes)
        // 读着读着文件变短了：到这儿为止
        if (!bytes.byteLength || next > range.to) out.close()
      } catch (error) { out.error(error) }
    },
  }, { highWaterMark: 0 })
  return new Response(body ?? null, {
    status: range.part ? 206 : 200,
    headers: { ...headers, 'content-type': type, 'content-length': String(size ? range.to - range.from + 1 : 0), ...range.part ? { 'content-range': `bytes ${range.from}-${range.to}/${size}` } : {} },
  })
}

const notThere = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === 'FS_NOT_FOUND'
let told = false
const once = (): void => { if (!told) { told = true; log.warn('大页面', '这个版本的 DSH 没有要用的接口（fs.resolve、stat、readByteRange），视频和声音改用 DSH 自己的查看器打开') } }
