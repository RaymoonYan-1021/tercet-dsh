/** 打一个 zip：导出 Word（docx 本身就是 zip）和“Markdown 加图片”用。只管写，不加密、不分卷、不超过 4 GB。 */
import { deflateRawSync } from 'node:zlib';
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++)
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
// Node 自带的 crc32 是 20.15 才有的，插件写的下限是 20：一引用不到，整个插件都起不来
function crcOf(bytes) { let c = 0xffffffff; for (const b of bytes)
    c = TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
export function zip(entries, at = new Date()) {
    const time = at.getHours() << 11 | at.getMinutes() << 5 | at.getSeconds() >> 1, day = Math.max(0, at.getFullYear() - 1980) << 9 | at.getMonth() + 1 << 5 | at.getDate();
    const body = [], list = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8'), data = e.plain ? Buffer.from(e.bytes) : deflateRawSync(e.bytes), head = Buffer.alloc(30), row = Buffer.alloc(46);
        // 两处的这一段一样：要 2.0 版才能解、文件名是 UTF-8、怎么压的、时间、校验、压后多大、原来多大、文件名多长
        const same = Buffer.alloc(26);
        same.writeUInt16LE(20, 0);
        same.writeUInt16LE(0x800, 2);
        same.writeUInt16LE(e.plain ? 0 : 8, 4);
        same.writeUInt16LE(time, 6);
        same.writeUInt16LE(day, 8);
        same.writeUInt32LE(crcOf(e.bytes), 10);
        same.writeUInt32LE(data.length, 14);
        same.writeUInt32LE(e.bytes.length, 18);
        same.writeUInt16LE(name.length, 22);
        head.writeUInt32LE(0x04034b50, 0);
        same.copy(head, 4);
        row.writeUInt32LE(0x02014b50, 0);
        row.writeUInt16LE(20, 4);
        same.copy(row, 6);
        row.writeUInt32LE(offset, 42);
        body.push(head, name, data);
        list.push(row, name);
        offset += head.length + name.length + data.length;
    }
    const size = list.reduce((n, b) => n + b.length, 0), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(size, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...body, ...list, end]);
}
