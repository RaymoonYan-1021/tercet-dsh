/** 大页面里放视频和声音的那个接口：能从中间取、只给这两样、不碰网络路径；读文件走 DSH，DSH 不让读的读不到。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { rangeOf, serveMedia } from './media.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-media-')), file = join(dir, '片段 1.mp4'), locked = join(dir, '不让读.mp4'), body = '0123456789'
for (const f of [file, locked, join(dir, 'a.txt')]) writeFileSync(f, body)
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
/** 照 DSH 的文件服务做的替身；读过哪些都记下来。no：DSH 在哪一步说不行。 */
const fsOf = (no?: { at: 'resolve' | 'read'; path: string }) => {
  const asked: string[] = [], deny = (at: string, path: string): void => { asked.push(at); if (no?.at === at && no.path === path) throw Object.assign(new Error('denied'), { code: 'FS_SANDBOX_DENIED' }) }
  return { asked, fs: {
    async resolve(path: string) { deny('resolve', path); try { return { path: await realpath(path) } } catch { return { path } } },
    async stat(t: { path: string }) { const i = await stat(t.path).catch(() => undefined); return i && { type: i.isFile() ? 'file' : 'directory', size: i.size } },
    async readByteRange(t: { path: string }, { offset, length }: { offset: number; length: number }) { deny('read', t.path); const f = await open(t.path); try { const b = Buffer.alloc(length), { bytesRead } = await f.read(b, 0, length, offset); return new Uint8Array(b.subarray(0, bytesRead)) } finally { await f.close() } },
  } }
}
const get = (path: string, range?: string, fs: unknown = fsOf().fs) => serveMedia({ get: (name: string) => name === 'fs' ? fs : undefined } as never, new Request('http://x/api/tercet-dsh/media?path=' + encodeURIComponent(path), { headers: range ? { range } : {} }))

describe('大页面里的视频', () => {
  it('整个取、从中间取、取最后几个字节', async () => {
    const all = await get(file)
    expect([all.status, all.headers.get('content-type'), all.headers.get('accept-ranges'), await all.text()]).toEqual([200, 'video/mp4', 'bytes', body])
    const part = await get(file, 'bytes=3-5')
    expect([part.status, part.headers.get('content-range'), part.headers.get('content-length'), await part.text()]).toEqual([206, 'bytes 3-5/10', '3', '345'])
    expect(await (await get(file, 'bytes=7-')).text()).toBe('789')
    expect(await (await get(file, 'bytes=-2')).text()).toBe('89')
    const sound = join(dir, '一段.MP3'); writeFileSync(sound, body); const one = await get(sound, 'bytes=0-1'); expect([one.status, one.headers.get('content-type'), await one.text()]).toEqual([206, 'audio/mpeg', '01'])
  })
  it('大的一块一块取，一个字节不差；不去读的那些不读', async () => {
    const big = join(dir, '大.webm'), bytes = Buffer.alloc(5 * 1024 * 1024 + 7, 1).map((_, i) => i % 251); writeFileSync(big, bytes)
    const { fs, asked } = fsOf(), r = await get(big, 'bytes=1-', fs)
    expect(Buffer.compare(Buffer.from(await r.arrayBuffer()), bytes.subarray(1))).toBe(0)
    expect(asked.filter(a => a === 'read')).toHaveLength(3)
    const one = fsOf(), head = await get(big, undefined, one.fs); await head.body!.cancel()
    expect(one.asked.filter(a => a === 'read')).toHaveLength(1)
  })
  it('DSH 不让读的读不到：找路径时说不行、读的时候说不行，都是当场回绝，一个字节也不给', async () => {
    for (const at of ['resolve', 'read'] as const) {
      const r = await get(locked, 'bytes=0-', fsOf({ at, path: at === 'read' ? await realpath(locked) : locked }).fs)
      expect([at, r.status, await r.text()]).toEqual([at, 403, ''])
    }
  })
  it('DSH 没有这几个接口：给 501，不自己去读', async () => {
    for (const fs of [undefined, {}, { ...fsOf().fs, readByteRange: undefined }]) expect((await get(file, undefined, fs ?? null)).status).toBe(501)
  })
  it('要的那一段超出文件、文件不在、不是文件、不是视频、网络路径、相对路径：都不给，后面几种连问都不问 DSH', async () => {
    expect((await get(file, 'bytes=50-')).status).toBe(416)
    expect((await get(join(dir, '没有.mp4'))).status).toBe(404)
    const { fs, asked } = fsOf()
    expect(await Promise.all([join(dir, 'a.txt'), '\\\\server\\share\\a.mp4', '//server/share/a.mp4', 'a.mp4', ''].map(async p => (await get(p, undefined, fs)).status))).toEqual([400, 400, 400, 400, 400])
    expect(asked).toEqual([])
  })
  it('认不出的写法当成要整个', () => {
    expect([rangeOf('items=1-2', 10), rangeOf('bytes=-', 10), rangeOf(null, 10)].map(r => r?.part)).toEqual([false, false, false])
  })
})
