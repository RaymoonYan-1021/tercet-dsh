/**
 * 拆 GIF：数出一共多少张、每张停多久，把要看的那几张照浏览器的叠法画出来、缩小、写成 PNG。
 * 只用 Node 自带的东西。解别人给的文件放在单独的线程里跑（frames.ts 起的就是这个文件）：卡住了、内存爆了，掐掉那个线程就行，DSH 不受影响。
 * 这个文件不能引用插件里别的文件：考题直接拿 .ts 当线程跑。
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { crc32, deflateSync } from 'node:zlib';
/** 画面最多这么多个点（一个点占 4 字节内存）。4K 是 830 万。 */
const MAX_PIXELS = 40_000_000;
/** 文件不是能用的 GIF。说的话直接给模型看，里面不带文件里的任何内容。 */
export class BadGif extends Error {
}
/** 只看目录、不解画面：25 MB 的文件也是一眨眼。 */
export function scanGif(b) {
    const u16 = (at) => b[at] | b[at + 1] << 8;
    if (b.length < 13 || !/^GIF8[79]a$/.test(String.fromCharCode(...b.subarray(0, 6))))
        throw new BadGif('这个文件不是 GIF');
    const width = u16(6), height = u16(8), frames = [];
    if (!width || !height)
        throw new BadGif('这个 GIF 是坏的：没写画面多大');
    if (width * height > MAX_PIXELS)
        throw new BadGif(`这个 GIF 的画面太大（${width} × ${height}），看不了`);
    const shared = b[10] & 0x80 ? 2 << (b[10] & 7) : 0;
    let at = 13 + shared * 3, ms = 0, delay = 0, dispose = 0, clear = -1, ended = false;
    /** 跳过一串小块，返回后面的位置；中间断了返回 -1 */
    const skip = (p) => { for (;;) {
        if (p >= b.length)
            return -1;
        const n = b[p];
        if (!n)
            return p + 1;
        p += n + 1;
    } };
    while (at < b.length) {
        const kind = b[at];
        if (kind === 0x3b) {
            ended = true;
            break;
        }
        if (kind === 0x21) {
            if (b[at + 1] === 0xf9 && b[at + 2] === 4 && at + 7 < b.length) {
                const flags = b[at + 3];
                dispose = flags >> 2 & 7;
                delay = u16(at + 4);
                clear = flags & 1 ? b[at + 6] : -1;
            }
            const next = skip(at + 2);
            if (next < 0)
                break;
            at = next;
            continue;
        }
        if (kind !== 0x2c || at + 11 > b.length)
            break;
        const flags = b[at + 9], own = flags & 0x80 ? 2 << (flags & 7) : 0, data = at + 10 + own * 3, next = skip(data + 1);
        if (next < 0 || !(own || shared))
            break;
        // 没写停多久的，浏览器按 0.1 秒放；这里跟着，说出来的秒数才和人看到的一样
        const stay = delay <= 1 ? 100 : delay * 10;
        frames.push({ x: u16(at + 1), y: u16(at + 3), w: u16(at + 5), h: u16(at + 7), ms: stay, dispose, clear, interlaced: (flags & 0x40) !== 0, palette: own ? at + 10 : 13, colors: own || shared, data });
        ms += stay;
        delay = 0;
        dispose = 0;
        clear = -1;
        at = next;
    }
    if (!frames.length)
        throw new BadGif('这个 GIF 是坏的：里面一张画面都读不出来');
    return { width, height, frames, ms, cut: !ended };
}
/** 解一张的压缩数据，返回解出多少个点。字典里的每一串都是已经写出来的某一段，记位置和长短就行，不用另存。 */
function inflate(b, from, out, start, size) {
    const least = b[from];
    if (least < 1 || least > 11)
        return 0;
    const clear = 1 << least, end = clear + 1;
    let at = from + 1, left = 0, bits = 0, held = 0, width = least + 1, next = end + 1, prev = -1, prevLen = 0, op = 0;
    for (;;) {
        while (held < width) {
            if (!left) {
                left = at < b.length ? b[at++] : 0;
                if (!left)
                    return op;
            }
            if (at >= b.length)
                return op;
            bits |= b[at++] << held;
            held += 8;
            left--;
        }
        const code = bits & (1 << width) - 1;
        bits >>>= width;
        held -= width;
        if (code === clear) {
            width = least + 1;
            next = end + 1;
            prev = -1;
            continue;
        }
        if (code === end)
            return op;
        if (prev >= 0 && next < 4096) {
            start[next] = prev;
            size[next] = prevLen + 1;
            next++;
            if (next === 1 << width && width < 12)
                width++;
        }
        let len = 1;
        if (code < clear) {
            if (op < out.length)
                out[op] = code;
        }
        else {
            if (code >= next || code < end)
                return op;
            const src = start[code];
            len = size[code];
            const stop = Math.min(len, out.length - op);
            for (let i = 0; i < stop; i++)
                out[op + i] = out[src + i];
        }
        prev = op;
        prevLen = len;
        op += len;
        if (op >= out.length)
            return out.length;
    }
}
/** 第 k 张是从哪一张开始叠出来的：往前找到一张盖满整个画面、又不透的，再往前的都不用解。 */
function baseOf(gif, k) {
    for (let i = k; i > 0; i--) {
        const f = gif.frames[i];
        if (!f.x && !f.y && f.w >= gif.width && f.h >= gif.height && f.clear < 0 && (i === k || f.dispose !== 3))
            return i;
    }
    return 0;
}
/** 画出第几张（从小到大给）。edge：长边最多多少个点。 */
export function drawGif(b, gif, wanted, edge) {
    const { width, height, frames } = gif, canvas = new Uint32Array(width * height), start = new Int32Array(4097), size = new Int32Array(4097), palette = new Uint32Array(256);
    const starts = [];
    let t = 0;
    for (const f of frames) {
        starts.push(t);
        t += f.ms;
    }
    let done = -1, shots = [], under;
    const area = (f, row) => { const x1 = Math.min(width, f.x + f.w); for (let y = f.y; y < Math.min(height, f.y + f.h); y++)
        if (x1 > f.x)
            row(y * width + f.x, y * width + x1, y - f.y); };
    for (const k of wanted) {
        const base = baseOf(gif, k);
        if (base > done + 1) {
            canvas.fill(0);
            done = base - 1;
            under = undefined;
        }
        for (let i = done + 1; i <= k; i++) {
            const last = i > 0 && i > base ? frames[i - 1] : undefined;
            // 上一张放完以后怎么收：2 是擦掉它那一块，3 是换回它之前的样子
            if (last?.dispose === 2)
                area(last, (from, to) => { canvas.fill(0, from, to); });
            else if (last?.dispose === 3 && under)
                canvas.set(under);
            const f = frames[i];
            under = f.dispose === 3 ? canvas.slice() : undefined;
            if (f.w * f.h > MAX_PIXELS)
                throw new BadGif('这个 GIF 是坏的：有一张画面大得不正常');
            const dots = new Uint8Array(f.w * f.h), got = inflate(b, f.data, dots, start, size);
            palette.fill(0xff000000);
            for (let c = 0; c < f.colors; c++) {
                const p = f.palette + c * 3;
                palette[c] = (0xff000000 | b[p + 2] << 16 | b[p + 1] << 8 | b[p]) >>> 0;
            }
            const rows = f.interlaced ? weave(f.h) : undefined;
            area(f, (from, to, y) => {
                let src = (rows ? rows[y] : y) * f.w;
                for (let at = from; at < to && src < got; at++, src++) {
                    const dot = dots[src];
                    if (dot !== f.clear)
                        canvas[at] = palette[dot];
                }
            });
        }
        done = k;
        const small = shrink(canvas, width, height, edge);
        shots.push({ index: k, at: starts[k], width: small.width, height: small.height, png: png(small.rgb, small.width, small.height) });
    }
    return shots;
}
/** 隔行存的：第几行画面存在第几行。 */
function weave(h) {
    const rows = new Int32Array(h);
    let n = 0;
    for (const [from, step] of [[0, 8], [4, 8], [2, 4], [1, 2]])
        for (let y = from; y < h; y += step)
            rows[y] = n++;
    return rows;
}
/** 缩小：每个新点取它盖住的那一片的平均，字才不会缺笔画。透明的地方当白的。 */
function shrink(px, w, h, edge) {
    const scale = Math.min(1, edge / Math.max(w, h)), width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
    const rgb = new Uint8Array(width * height * 3), sum = new Float64Array(width * 3), row = new Float64Array(width * 3), sx = width / w, sy = height / h;
    // 一行原来的点先横着并进 row，再照它盖住新的哪一行、盖了多少，加进 sum
    let out = 0;
    for (let y = 0; y < h; y++) {
        row.fill(0);
        for (let x = 0, i = y * w; x < w; x++, i++) {
            const c = px[i] >>> 24 ? px[i] : 0xffffffff, r = c & 255, g = c >>> 8 & 255, b = c >>> 16 & 255;
            const from = x * sx, col = Math.min(width - 1, from | 0), over = col + 1 < width ? Math.max(0, from + sx - col - 1) : 0, stay = sx - over, k = col * 3;
            row[k] += r * stay;
            row[k + 1] += g * stay;
            row[k + 2] += b * stay;
            if (over > 0) {
                row[k + 3] += r * over;
                row[k + 4] += g * over;
                row[k + 5] += b * over;
            }
        }
        const from = y * sy, over = out + 1 < height ? Math.max(0, from + sy - out - 1) : 0, stay = sy - over;
        for (let i = 0; i < row.length; i++)
            sum[i] += row[i] * stay;
        if (from + sy >= out + 1 - 1e-9 || y === h - 1) {
            const at = out * width * 3;
            for (let i = 0; i < sum.length; i++) {
                rgb[at + i] = Math.min(255, sum[i] + 0.5);
                sum[i] = row[i] * over;
            }
            if (out < height - 1)
                out++;
        }
    }
    return { rgb, width, height };
}
function png(rgb, width, height) {
    const line = width * 3, raw = Buffer.alloc((line + 1) * height);
    for (let y = 0; y < height; y++)
        raw.set(rgb.subarray(y * line, (y + 1) * line), y * (line + 1) + 1);
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), head = Buffer.alloc(4), tail = Buffer.alloc(4);
        head.writeUInt32BE(data.length);
        tail.writeUInt32BE(crc32(body));
        return Buffer.concat([head, body, tail]);
    };
    const size = Buffer.alloc(13);
    size.writeUInt32BE(width, 0);
    size.writeUInt32BE(height, 4);
    size[8] = 8;
    size[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', size), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', new Uint8Array())]);
}
/** 从 from 到 to 毫秒之间均匀取 count 个时刻，各是哪一张。画面停着没变的只算一张。 */
export function pickShots(gif, count, from, to) {
    const picked = new Set();
    let i = 0, t = 0;
    for (let n = 0; n < count; n++) {
        const at = count === 1 ? from : from + (to - from) * n / (count - 1);
        while (i < gif.frames.length - 1 && t + gif.frames[i].ms <= at)
            t += gif.frames[i++].ms;
        picked.add(i);
    }
    return [...picked];
}
/** 要看的那一段（毫秒）。超出头尾的收回来；整段都在外面返回 undefined。 */
export function span(total, from, to) {
    const a = Math.max(0, from ?? 0), b = Math.min(total, to ?? total);
    return a < total && a <= b ? [a, b] : undefined;
}
/** 说一句“这一段在外面”，GIF 和视频用同一句。 */
export const outside = (ms) => `要看的那一段不在里面：一共只有 ${(ms / 1000).toFixed(2)} 秒，from 要比它小、to 不能比 from 小`;
export function lookAtGif({ bytes, count, edge, from, to }) {
    const gif = scanGif(bytes), part = span(gif.ms, from, to);
    if (!part)
        throw new BadGif(outside(gif.ms));
    return { width: gif.width, height: gif.height, count: gif.frames.length, ms: gif.ms, cut: gif.cut, shots: drawGif(bytes, gif, pickShots(gif, count, ...part), edge) };
}
if (!isMainThread && workerData?.gif) {
    try {
        parentPort.postMessage({ result: lookAtGif(workerData.gif) });
    }
    catch (error) {
        parentPort.postMessage(error instanceof BadGif ? { bad: error.message } : { error: String(error?.stack ?? error) });
    }
}
