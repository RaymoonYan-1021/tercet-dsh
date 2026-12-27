/**
 * 打发布包：把整个插件文件夹（不含 .git、node_modules）装进一个 zip。
 * 用法：node scripts/pack.mjs [输出目录]
 * 输出：<输出目录>/tercet-dsh-<版本>-win32.zip
 */
import { createWriteStream, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createDeflateRaw, crc32 } from 'node:zlib'

const root = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const outDir = process.argv[2] ? process.argv[2] : join(root, 'dist')
const outFile = join(outDir, `tercet-dsh-${pkg.version}-win32.zip`)

/** 整个文件夹都进包，除了这些：别人拿到以后能直接装，也能接着改、跑测试。 */
const SKIP = new Set(['.git', 'node_modules', 'dist', '.runtime', 'door-is-off'])
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (dir === root && SKIP.has(entry.name)) continue
    if (entry.isDirectory()) yield* walk(full)
    else if (entry.isFile()) yield full
  }
}
const files = [...walk(root)]
for (const must of ['client.js', 'package.json', 'lib/index.js', '一键安装.cmd']) if (!files.includes(join(root, must))) { console.error(`没打包：缺少 ${must}`); process.exit(1) }

/** 最小 zip 写入：不压缩（stored），够用且不会引入依赖。 */
function makeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xffff
  const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff
  for (const { name, data, mtime } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crc32(data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 name
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(dosTime(mtime), 10)
    local.writeUInt16LE(dosDate(mtime), 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, data)
    const centralEntry = Buffer.alloc(46)
    centralEntry.writeUInt32LE(0x02014b50, 0)
    centralEntry.writeUInt16LE(20, 4)
    centralEntry.writeUInt16LE(20, 6)
    centralEntry.writeUInt16LE(0x0800, 8)
    centralEntry.writeUInt16LE(0, 10)
    centralEntry.writeUInt16LE(dosTime(mtime), 12)
    centralEntry.writeUInt16LE(dosDate(mtime), 14)
    centralEntry.writeUInt32LE(crc, 16)
    centralEntry.writeUInt32LE(data.length, 20)
    centralEntry.writeUInt32LE(data.length, 24)
    centralEntry.writeUInt16LE(nameBuf.length, 28)
    centralEntry.writeUInt16LE(0, 30)
    centralEntry.writeUInt16LE(0, 32)
    centralEntry.writeUInt16LE(0, 34)
    centralEntry.writeUInt16LE(0, 36)
    centralEntry.writeUInt32LE(0, 38)
    centralEntry.writeUInt32LE(offset, 42)
    central.push(centralEntry, nameBuf)
    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, centralBuf, end])
}

const entries = files.map(full => ({
  name: relative(root, full).split('\\').join('/'),
  data: readFileSync(full),
  mtime: statSync(full).mtime,
}))
mkdirSync(outDir, { recursive: true })
const zip = makeZip(entries)
await new Promise((resolve, reject) => {
  const stream = createWriteStream(outFile)
  stream.on('finish', resolve)
  stream.on('error', reject)
  stream.end(zip)
})
console.log(`打包完成：${outFile}`)
console.log(`文件数：${entries.length}，大小：${(zip.length / 1024 / 1024).toFixed(2)} MB`)
for (const e of entries.slice(0, 200)) console.log('  ' + e.name)
