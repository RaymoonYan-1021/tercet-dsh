/**
 * 文档里的图片：复制进这份文档自己的文件夹，正文里只写相对路径。原图挪走、删掉，文档照样看得到。
 *  - 正文里单独一行 ![说明](images/编号.png) 就是一张图，方括号里是图下面的说明。文件名是内容的指纹：同一张图贴几次都只存一份，存好就不再改。
 *  - images/list.json 是登记：每一张是谁加的（you 是用户，别的是模型名）、什么时候、原来叫什么、多大。大小先记下，页面上图没到时占的地方就和图一样大。编号.small.webp 是很大的图的小样，界面第一次画出来时送来的。
 *  - 上限和导出的一致（export.ts）：一份文档 PICTURES_MAX 张、一张 PICTURE_BYTES、合计 PICTURES_BYTES；旧版里用到的也占地方，整个文件夹另有上限。正文、旧版里都没有了的，留一天再收（撤销还找得回来）。
 *  - 用户放图：界面只送来字节，存好了由界面写进正文、照平常的存。模型放图（thread_doc_image）在 docs.ts。
 *  - 读图只读正文里写着、又确实在这份文档的文件夹（副本里的 Markdown 是副本）里的，写法、真实位置都比（shown.locate）。字节由界面走 DSH 的 /api/file 取，这里只给路径。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { imageWidthsIn, type ImageWidths, inTurn, readImages } from './doc-layout.js'
import { pictureOf } from './docx.js'
import { PICTURE_BYTES, PICTURES_BYTES, PICTURES_MAX, picturesFor } from './export.js'
import { log } from './log.js'
import { picturesOf, readMarkdown } from './markdown.js'
import { DOC_FILE, IMAGES_DIR, type PictureHome } from './papers.js'
import { UserFacingError, type ThreadsService } from './service.js'
import { rootsOf } from './shown.js'

/** 登记里的一张。png：Word 放不了这种格式（或者手机拍的、靠记号转正的），导出前界面要先转成 PNG。small：有小样。 */
interface Entry { by: string; at: string; name: string; w: number; h: number; png?: true; small?: true }
/** 给界面的：src 是正文里写的那个路径，path、small 是盘上的位置（走 /api/file 取）；gone 是找不到了。 */
export interface DocPicture { src: string; name: string; path?: string; small?: string; w?: number; h?: number; png?: true; gone?: true }

const LIST_FILE = 'list.json', SMALL = '.small.webp', SMALL_BYTES = 2 * 1024 * 1024, MB = 1024 * 1024
/** 连旧版里用到的一起，一份文档的图片文件夹最多这么多张、这么大。 */
export const FILES_MAX = PICTURES_MAX * 2, FILES_BYTES = PICTURES_BYTES * 2
/** 正文、旧版里都没有了的，留这么久再收。 */
const KEEP_MS = 24 * 3600_000
/** 副本里的 Markdown 用到的图没有登记，看开头这么多字节认大小。 */
const HEAD = 512 * 1024

export interface Look { ext: string; w: number; h: number; png?: true }
/** 看字节认是什么图、多大；不看后缀。认不出的没有。手机拍的照片常常是躺着存、靠一个记号转正的，照转正以后的算。 */
export function lookAt(bytes: Uint8Array): Look | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), known = pictureOf(bytes), word = (at: number): string => b.toString('latin1', at, at + 4)
  if (known) {
    const turn = known.kind === 'jpeg' ? turned(b) : 1, side = turn > 4
    return { ext: known.kind === 'jpeg' ? 'jpg' : known.kind, w: side ? known.height : known.width, h: side ? known.width : known.height, ...turn > 1 ? { png: true } : {} }
  }
  const made = (ext: string, w: number, h: number): Look | undefined => w > 0 && h > 0 ? { ext, w: Math.round(w), h: Math.round(h), png: true } : undefined
  if (b.length > 30 && word(0) === 'RIFF' && word(8) === 'WEBP') {
    if (word(12) === 'VP8X') return made('webp', b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1)
    if (word(12) === 'VP8L') { const n = b.readUInt32LE(21); return made('webp', (n & 0x3fff) + 1, (n >>> 14 & 0x3fff) + 1) }
    return word(12) === 'VP8 ' ? made('webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff) : undefined
  }
  if (b.length > 40 && word(4) === 'ftyp' && /avi[fs]/.test(b.toString('latin1', 8, 64))) {
    let best = [0, 0]
    for (let i = b.indexOf('ispe', 0, 'latin1'); i > 0 && i + 16 <= b.length; i = b.indexOf('ispe', i + 4, 'latin1')) { const [w, h] = [b.readUInt32BE(i + 8), b.readUInt32BE(i + 12)]; if (w * h > best[0] * best[1]) best = [w, h] }
    return made('avif', best[0], best[1])
  }
  if (b.length > 22 && b.readUInt32LE(0) === 0x10000 && b.readUInt16LE(4) > 0) return made('ico', b[6] || 256, b[7] || 256)
  const text = b.toString('utf8', 0, Math.min(b.length, 64 * 1024)), svg = /^\ufeff?\s*(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg\b([^>]*)>/i.exec(text)
  if (!svg) return undefined
  const size = (name: string): number => Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, 'i').exec(svg[1])?.[1] ?? 0), box = /\sviewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)/i.exec(svg[1])
  const [vw, vh] = [Number(box?.[1] ?? 0), Number(box?.[2] ?? 0)], [w, h] = [size('width'), size('height')]
  return made('svg', w || (h && vh ? h * vw / vh : vw) || 300, h || (w && vw ? w * vh / vw : vh) || 150)
}
/** JPEG 里“怎么转正”的记号：1 是不用转，5 以上是横竖要对调。 */
function turned(b: Buffer): number {
  for (let i = 2; i + 4 < b.length && b[i] === 0xff && b[i + 1] !== 0xda;) {
    const size = b.readUInt16BE(i + 2)
    if (b[i + 1] === 0xe1 && b.toString('latin1', i + 4, i + 8) === 'Exif' && i + 20 < b.length) {
      const at = i + 10, little = b.toString('latin1', at, at + 2) === 'II', two = (n: number): number => n + 2 > b.length ? 0 : little ? b.readUInt16LE(n) : b.readUInt16BE(n), first = at + (at + 8 > b.length ? 0 : little ? b.readUInt32LE(at + 4) : b.readUInt32BE(at + 4))
      for (let k = 0; k < Math.min(two(first), 64); k++) if (two(first + 2 + k * 12) === 0x112) { const turn = two(first + 10 + k * 12); return turn >= 1 && turn <= 8 ? turn : 1 }
      return 1
    }
    i += 2 + size
  }
  return 1
}

const isEntry = (x: unknown): x is Entry => { const e = x as Entry; return Boolean(e) && typeof e.by === 'string' && typeof e.at === 'string' && typeof e.name === 'string' && e.w > 0 && e.h > 0 }
async function listOf(dir: string): Promise<Record<string, Entry>> {
  try { const all = JSON.parse(await readFile(join(dir, IMAGES_DIR, LIST_FILE), 'utf8')) as { files?: object }; return Object.fromEntries(Object.entries(all.files ?? {}).filter(([, e]) => isEntry(e))) as Record<string, Entry> } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') log.warn('文档图片', '图片的登记读不懂，照文件本身的算', error, { 文件夹: dir })
    return {}
  }
}
/** 整份写在旁边，再一下子换过去。 */
async function put(to: string, bytes: Uint8Array | string): Promise<void> {
  const part = `${to}.${randomUUID().slice(0, 8)}.tmp`
  try { await writeFile(part, bytes, { flush: true }); await rename(part, to) } catch (error) { await rm(part, { force: true }).catch(() => undefined); throw error }
}
const putList = (dir: string, files: Record<string, Entry>): Promise<void> => put(join(dir, IMAGES_DIR, LIST_FILE), JSON.stringify({ v: 1, files }))
/** 正文里写的路径 → images 里的文件名；不是那里面的没有。 */
const fileOf = (src: string): string | undefined => /^(?:\.\/)?images\/([\w-]+\.\w+)$/.exec(src)?.[1]
const plain = (src: string): string => { try { return decodeURIComponent(src) } catch { return src } }

export class DocImages {
  constructor(private readonly service: ThreadsService) {}

  private must(sessionId: string, id: string): PictureHome {
    const at = this.service.papers.pictureHome(sessionId, id)
    if (!at) throw new UserFacingError('找不到这一项，或者它不能在这里改')
    if (!at.own) throw new UserFacingError('这是分支副本里的一个文件，图片放不进来：只有文档能放图片')
    return at
  }
  /** 存一张，返回它在正文里怎么写。同样的图已经有了就是原来那一份，谁先加的还是谁。had：原来就有。 */
  async add(at: PictureHome, text: string, bytes: Uint8Array, from: { by: string; name: string }): Promise<DocPicture & { had: boolean }> {
    if (bytes.byteLength > PICTURE_BYTES) throw new UserFacingError(`这张图片太大了：${Math.ceil(bytes.byteLength / MB)} MB，一张最多 ${PICTURE_BYTES / MB} MB`)
    const look = lookAt(bytes)
    if (!look) throw new UserFacingError('这个文件不是图片，或者是这里不认的格式')
    const file = `${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.${look.ext}`, dir = join(at.dir, IMAGES_DIR)
    return inTurn(at.dir, async () => {
      let files = await listOf(at.dir)
      const had = await stat(join(dir, file)).then(s => s.size === bytes.byteLength, () => false)
      if (!had) {
        const lately = Date.now() - 10 * 60_000, used = new Set(picturesFor(text).map(fileOf)), now = Object.entries(files).filter(([name, e]) => used.has(name) || Date.parse(e.at) > lately) // 刚放的可能还没写进正文
        const sizes = new Map(await Promise.all(now.map(async ([name]) => [name, await stat(join(dir, name)).then(s => s.size, () => 0)] as const))), sum = [...sizes.values()].reduce((a, b) => a + b, 0) + bytes.byteLength
        if (now.length >= PICTURES_MAX) throw new UserFacingError(`这份文档已经有 ${now.length} 张图片了，最多 ${PICTURES_MAX} 张`)
        if (sum > PICTURES_BYTES) throw new UserFacingError(`图片加起来太大了：放进去就有 ${Math.ceil(sum / MB)} MB，一份文档最多 ${PICTURES_BYTES / MB} MB`)
        const room = async (): Promise<boolean> => { const all = await this.weigh(at.dir); return all.count < FILES_MAX && all.bytes + bytes.byteLength <= FILES_BYTES }
        if (!await room()) { files = await this.prune(at.dir, 0); if (!await room()) throw new UserFacingError('这份文档的图片，连版本记录里旧版用到的，已经放满了：恢复不了那么早的旧版以后，会自己腾出地方') }
        await mkdir(dir, { recursive: true })
        await put(join(dir, file), bytes)
      }
      const { ext: _, ...size } = look, entry = files[file] ?? { by: from.by, at: new Date().toISOString(), name: basename(from.name.replace(/[\r\n]+/g, ' ')).slice(-120) || file, ...size }
      if (!files[file]) await putList(at.dir, { ...files, [file]: entry })
      return { ...this.told(at, file, entry), had }
    })
  }
  private told(at: PictureHome, file: string, e: Entry): DocPicture { const path = join(at.dir, IMAGES_DIR, file); return { src: `${IMAGES_DIR}/${file}`, name: e.name, path, w: e.w, h: e.h, ...e.png ? { png: true } : {}, ...e.small ? { small: path.replace(/\.\w+$/, SMALL) } : {} } }

  // ---------- 界面 ----------

  /** 他粘贴、拖进来、从工具里选的一张。 */
  async upload(sessionId: string, id: string, bytes: Uint8Array, name: string): Promise<{ picture: DocPicture }> {
    const at = this.must(sessionId, id), { had: _, ...picture } = await this.add(at, (await this.service.papers.version(sessionId, id, 0)).text, bytes, { by: 'you', name })
    return { picture }
  }
  /** 看着单独交付的一张图，点了“插入到文档”。path 只收这个分支副本和项目文件夹里的。 */
  async copyIn(sessionId: string, id: string, path: string): Promise<{ picture: DocPicture }> {
    const at = this.must(sessionId, id), { bytes, name } = await this.fetch(this.service.shown.find(sessionId, id)!.t, path), { had: _, ...picture } = await this.add(at, (await this.service.papers.version(sessionId, id, 0)).text, bytes, { by: 'you', name })
    return { picture }
  }
  /** 分支副本、项目文件夹里的一个图片文件的字节。 */
  async fetch(t: Parameters<typeof rootsOf>[0], path: string): Promise<{ bytes: Uint8Array; name: string }> {
    const project = this.service.projects.get(t.projectId), real = project && isAbsolute(path) ? await this.service.shown.locate(path, rootsOf(t, project)) : 'outside'
    if (real === 'outside') throw new UserFacingError('这个文件不在分支的副本里，也不在项目文件夹里')
    if (real === 'gone') throw new UserFacingError(`没有这个文件：${basename(path)}`)
    const { size } = await stat(real.path)
    if (size > PICTURE_BYTES) throw new UserFacingError(`这张图片太大了：${Math.ceil(size / MB)} MB，一张最多 ${PICTURE_BYTES / MB} MB`)
    return { bytes: await readFile(real.path), name: basename(path) }
  }
  /** 很大的图：界面第一次画出来以后送来一张小样，下次打开先看得到它。 */
  async small(sessionId: string, id: string, src: string, bytes: Uint8Array): Promise<object> {
    const at = this.must(sessionId, id), file = fileOf(src)
    if (!file || bytes.byteLength > SMALL_BYTES || lookAt(bytes)?.ext !== 'webp') return {}
    return inTurn(at.dir, async () => {
      const files = await listOf(at.dir), e = files[file]
      if (!e || e.small) return {}
      const path = join(at.dir, IMAGES_DIR, file.replace(/\.\w+$/, SMALL))
      await put(path, bytes); await putList(at.dir, { ...files, [file]: { ...e, small: true } })
      return { small: path }
    })
  }
  /** 正文里用到的每一张（网上的不管）在哪、多大，和调过的宽度。 */
  async view(sessionId: string, id: string): Promise<{ pictures: DocPicture[]; widths: ImageWidths }> {
    const at = this.service.papers.pictureHome(sessionId, id)
    if (!at) throw new UserFacingError('找不到这一项，或者它不能在这里改')
    const { text } = await this.service.papers.version(sessionId, id, 0)
    return { pictures: await this.inText(at, text), widths: await readImages(at.dir) }
  }
  private async inText(at: PictureHome, text: string): Promise<DocPicture[]> {
    const all = picturesFor(text), files = all.length ? await listOf(at.dir) : {}
    return Promise.all(all.map(async (src): Promise<DocPicture> => {
      const file = fileOf(src), e = at.own && file ? files[file] : undefined, words = plain(src), name = e?.name ?? words.split(/[\\/]/).pop()!
      if (e && await stat(join(at.dir, IMAGES_DIR, file!)).then(s => s.isFile(), () => false)) return this.told(at, file!, e)
      const size = e ? { w: e.w, h: e.h } : {}, path = resolve(at.home, words), real = /^[\\/]{2}/.test(words) ? 'outside' : await this.service.shown.locate(path, [at.root])
      if (typeof real === 'string') return { src, name, ...size, gone: true }
      const look = await headOf(real.path).then(lookAt, () => undefined)
      return { src, name, path, ...look ? { w: look.w, h: look.h, ...look.png ? { png: true } : {} } : {} }
    }))
  }
  /** 正文里写着、可是读不到的那几张：模型自己写了路径，要告诉它。 */
  async lost(at: PictureHome, text: string): Promise<string[]> { return (await this.inText(at, text)).filter(p => p.gone).map(p => p.src) }

  /** 导出用：每张图的字节和各多宽。pngs 是界面先转好的（Word 放不了的那几种格式），照原来的大小放。 */
  async forExport(sessionId: string, id: string, text: string, pngs: ReadonlyMap<string, Uint8Array>): Promise<{ pictures: Map<string, Uint8Array>; widths: Array<number | undefined> }> {
    const at = this.service.papers.pictureHome(sessionId, id)
    if (!at) return { pictures: new Map(), widths: [] }
    const all = (await this.inText(at, text)).filter(p => p.path), pictures = new Map<string, Uint8Array>(), asked = await imageWidthsIn(at.dir, text)
    for (const p of all) { const png = pngs.get(p.src), bytes = png && pictureOf(png) ? png : await readFile(p.path!).catch(() => undefined); if (bytes) pictures.set(p.src, bytes) }
    return { pictures, widths: picturesOf(readMarkdown(text)).map((src, i) => asked[i] ?? (pngs.has(src) ? all.find(p => p.src === src)?.w : undefined)) }
  }

  // ---------- 收 ----------

  private async weigh(dir: string): Promise<{ count: number; bytes: number }> {
    const names = (await readdir(join(dir, IMAGES_DIR)).catch(() => [] as string[])).filter(n => n !== LIST_FILE), sizes = await Promise.all(names.map(n => stat(join(dir, IMAGES_DIR, n)).then(s => s.size, () => 0)))
    return { count: names.filter(n => !n.endsWith(SMALL)).length, bytes: sizes.reduce((a, b) => a + b, 0) }
  }
  /** 刚放进来、没写进正文的那一张，拿掉（模型给的位置对不上）。 */
  async drop(at: PictureHome, src: string): Promise<void> { const file = fileOf(src); if (file) await inTurn(at.dir, async () => { const { [file]: gone, ...files } = await listOf(at.dir); if (gone) { await rm(join(at.dir, IMAGES_DIR, file), { force: true }); await putList(at.dir, files) } }) }
  /** 正文、哪一版旧版里都没有的收走；刚放进来不久的留着。返回剩下的登记。在这一份的队里叫。 */
  private async prune(dir: string, keep = KEEP_MS): Promise<Record<string, Entry>> {
    const files = await listOf(dir), names = await readdir(join(dir, IMAGES_DIR)).catch(() => [] as string[])
    if (!names.length) return files
    const papers = (await readdir(dir)).filter(n => n.endsWith('.md'))
    if (!papers.includes(DOC_FILE)) return files // 正文不在：分不清哪张还用着，一张都不收
    const words = (await Promise.all(papers.map(n => readFile(join(dir, n), 'utf8')))).join('\n'), young = Date.now() - Math.max(keep, 10 * 60_000) // 读不到哪一份就整个不收
    const stays = new Set<string>()
    for (const name of names) {
      const whole = names.find(n => !n.endsWith(SMALL) && n !== LIST_FILE && n.replace(/\.\w+$/, SMALL) === name) ?? name
      if (name === LIST_FILE || words.includes(`${IMAGES_DIR}/${whole}`) || await stat(join(dir, IMAGES_DIR, name)).then(s => s.mtimeMs > young, () => false)) stays.add(name); else await rm(join(dir, IMAGES_DIR, name), { force: true }).catch(() => undefined)
    }
    const left = Object.fromEntries(Object.entries(files).filter(([name]) => stays.has(name)))
    if (Object.keys(left).length < Object.keys(files).length) await putList(dir, left)
    return left
  }
  /** 每天一次（disk.ts）。 */
  async sweep(): Promise<void> { for (const dir of this.service.papers.folders()) await inTurn(dir, () => this.prune(dir)).catch(error => log.warn('文档图片', '有一份文档里用不着的图片没收成，下次再收', error, { 文件夹: dir })) }
}

async function headOf(path: string): Promise<Uint8Array> {
  const file = await open(path, 'r')
  try { const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD), 0, HEAD, 0); return buffer.subarray(0, bytesRead) } finally { await file.close() }
}
