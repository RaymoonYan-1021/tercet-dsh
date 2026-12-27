/** 解开导出来的 zip、docx，几处考题共用。 */
import { inflateRawSync } from 'node:zlib'
import { expect } from 'vitest'

/** 照 zip 最后那张清单解开，顺便核对每个文件的校验和。 */
export function unzip(b: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>(), end = b.length - 22
  expect(b.readUInt32LE(end)).toBe(0x06054b50)
  let at = b.readUInt32LE(end + 16)
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    expect(b.readUInt32LE(at)).toBe(0x02014b50)
    const how = b.readUInt16LE(at + 10), crc = b.readUInt32LE(at + 16), size = b.readUInt32LE(at + 20), full = b.readUInt32LE(at + 24), len = b.readUInt16LE(at + 28), head = b.readUInt32LE(at + 42), name = b.toString('utf8', at + 46, at + 46 + len)
    expect([b.readUInt32LE(head), b.toString('utf8', head + 30, head + 30 + b.readUInt16LE(head + 26))]).toEqual([0x04034b50, name])
    const raw = b.subarray(head + 30 + len, head + 30 + len + size), bytes = how ? inflateRawSync(raw) : Buffer.from(raw)
    expect([name, bytes.length, crcSlow(bytes)]).toEqual([name, full, crc])
    out.set(name, bytes); at += 46 + len
  }
  expect(at).toBe(end)
  return out
}
export function crcSlow(bytes: Uint8Array): number { let c = ~0; for (const x of bytes) { c ^= x; for (let k = 0; k < 8; k++) c = c >>> 1 ^ (c & 1 ? 0xedb88320 : 0) } return ~c >>> 0 }
