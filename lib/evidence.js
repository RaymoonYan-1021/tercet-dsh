/**
 * 自动删东西之前，当场从盘上看的凭据。登记（DSH 数据目录 storages 下的 tercet_dsh.json 这些）可能退回旧的、缺了、读不出来，
 * 所以“登记里没有”“登记里是这么写的”都不算凭据：读不出来 ≠ 没有，登记里没有 ≠ 用户删了。
 * 这里只看，不删、不写、不跑 git（备到一半的仓库 git 自己可能都不认）。看不清的往外抛：叫它的人就当作不能删。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
/** 看过了，可是看不清：分不清有没有。叫它的人当作不能删，话要照“看不清”说，不能说成“有”。 */
export class Unclear extends Error {
    constructor(message) { super(message); this.name = 'Unclear'; }
}
/** 不在就是空的；别的读不了（没权限、被占着）照样往外抛。 */
function unlessGone(read, none) {
    try {
        return read();
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code ?? ''))
            return none;
        throw error;
    }
}
const list = (dir) => unlessGone(() => readdirSync(dir, { withFileTypes: true }), []);
const text = (file) => unlessGone(() => readFileSync(file, 'utf8'), '');
/** 这个文件、文件夹在不在。看不清的（没权限、正被占着）往外抛，不能当成不在。 */
export const there = (path) => unlessGone(() => Boolean(statSync(path)), false);
/** 一份文档的文件夹里有没有存成过的样子：正文、留着的全文、旧版，有一样就是存成过。只有一本账、只调过列宽的不算。 */
export const storedIn = (dir) => list(dir).some(e => e.name === 'document.md' || /^[vn]\d+\.md$/.test(e.name));
/** .git/refs（和 .git/logs/refs）下面除了主线还有哪些名字。锁文件不算。 */
function namesUnder(dir, at = '') {
    return list(join(dir, at)).flatMap(e => e.isDirectory() ? namesUnder(dir, at + e.name + '/') : e.name.endsWith('.lock') || at + e.name === 'heads/main' ? [] : [at + e.name]);
}
/** 一个还没打进包里的提交有几个上一版；读不出来（打进包了、断电留下空文件）是空的。 */
function parentsOf(git, commit) {
    try {
        const raw = inflateSync(readFileSync(join(git, 'objects', commit.slice(0, 2), commit.slice(2)))).toString('latin1'), head = raw.slice(raw.indexOf('\0') + 1).split('\n\n')[0];
        return raw.startsWith('commit ') ? head.split('\n').filter(line => line.startsWith('parent ')).length : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * 一个工作仓库里有没有不能清掉的东西，看到了什么，一样一句；没有是空的。
 * 新建项目备到一半断了留下的，只有主线（最多就是起始那一次提交）和抄来的文件：没有别的 git 分支、没有登记过的副本、副本文件夹是空的。多出任何一样，就是已经用起来了。
 */
export function workIn(repo) {
    const git = join(repo, '.git'), pool = join(repo, '.agents', 'worktrees'), seen = [];
    const copies = list(pool).filter(e => e.isDirectory()).flatMap(home => list(join(pool, home.name)).filter(e => !e.isDirectory() || list(join(pool, home.name, e.name)).length).map(e => `${home.name}/${e.name}`));
    if (copies.length)
        seen.push(`副本文件夹里有东西：${copies.slice(0, 5).join('、')}`);
    const known = list(join(git, 'worktrees')).map(e => e.name);
    if (known.length)
        seen.push(`登记过的副本：${known.slice(0, 5).join('、')}`);
    const packed = text(join(git, 'packed-refs')).split(/\r?\n/).flatMap((line) => { const m = /^([0-9a-f]{40,64}) refs\/(\S+)/.exec(line); return m ? [{ at: m[1], name: m[2] }] : []; });
    const names = [...new Set([...namesUnder(join(git, 'refs')), ...namesUnder(join(git, 'logs', 'refs')), ...packed.map(r => r.name).filter(name => name !== 'heads/main')])];
    if (names.length)
        seen.push(`主线以外的 git 分支：${names.slice(0, 5).join('、')}`);
    if (seen.length)
        return seen;
    const noted = text(join(git, 'refs', 'heads', 'main')).trim(), tip = /^[0-9a-f]{40,64}$/.exec(noted)?.[0] ?? packed.find(r => r.name === 'heads/main')?.at;
    if (!tip) {
        // 进程被强行结束不会留下这样的（git 先写旁边的锁文件，再一下子改名）；断电才会把写好的变成一串空字节
        if (noted)
            throw new Unclear('主线那一笔读不懂');
        return [];
    }
    const parents = parentsOf(git, tip);
    if (parents !== undefined)
        return parents ? ['主线上不止起始那一次提交'] : [];
    // 提交读不出来（断电，或者 git 整理过、打进包里了）：看流水账。从头记着、只有一笔的，才是只有起始那一次；两本里有一本说得清就行，都不全就说不准
    const books = [join(git, 'logs', 'refs', 'heads', 'main'), join(git, 'logs', 'HEAD')].map(file => text(file).split('\n').filter(Boolean).map(line => /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /.exec(line)));
    // 起始那一次以后只有原地的整理（reset 记的是同一个提交到同一个提交），没有往前走过
    const only = (lines) => lines.length > 0 && lines.every((m, i) => m && (i ? m[1] === tip : /^0+$/.test(m[1])) && m[2] === tip);
    if (books.some(only))
        return [];
    if (books.some(lines => lines.length > 1 && lines.every(Boolean) && lines.at(-1)[2] === tip))
        return ['主线上不止起始那一次提交'];
    throw new Unclear('主线上的提交读不出来，流水账也不全');
}
/** 登记里记的时间和文件的时间差这么一点不算：标成已完成的那一下，它手上的命令、替它提交还要几秒收尾。 */
const SLACK_MS = 10 * 60_000;
/** Windows 和 Office 自己放的，不算谁动过。 */
const NOBODYS = /^(?:~\$.*|thumbs\.db|desktop\.ini)$/i;
/**
 * 一个副本里有没有 since（毫秒）以后新写、改过的文件：有就给出头一个，没有是空的。登记说它从那以后就歇着了，靠这个核对：盘上后来又有人写过东西，登记就是旧的。
 * 看的是文件写下的时间和放进来的时间，取晚的那个：解压、拷来的文件会带着老的修改时间。不顺着联接走，不看 .git。文件夹读不了往外抛：不等于没人动过。
 */
export async function changedSince(dir, since) {
    const after = since + SLACK_MS, dirs = [''];
    while (dirs.length) {
        const at = dirs.pop(), files = [];
        for (const e of await readdir(join(dir, at), { withFileTypes: true })) {
            const path = at ? `${at}/${e.name}` : e.name;
            if (e.isSymbolicLink() || path === '.git' || NOBODYS.test(e.name))
                continue;
            if (e.isDirectory())
                dirs.push(path);
            else
                files.push(path);
        }
        for (let i = 0; i < files.length; i += 64) {
            const some = files.slice(i, i + 64), times = await Promise.all(some.map(f => lstat(join(dir, f)).then(s => Math.max(s.mtimeMs, s.birthtimeMs), () => 0))), hit = times.findIndex(ms => ms > after);
            if (hit >= 0)
                return some[hit];
        }
    }
    return '';
}
/**
 * 解开的写回包里，有没有不是包里带来的东西：用户自己放进去的文件、改过的文件。这个文件夹在他的下载文件夹里，插件清旧包时会整个删掉。返回是哪几个，没有是空的。
 * 包里有什么照它自己的 manifest.json 认，改没改过照里面记的指纹（git 存文件的那种算法）。清单读不懂的往外抛。
 */
export async function strangersIn(folder) {
    const manifest = JSON.parse((await readFile(join(folder, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''));
    const known = new Map((manifest.files ?? []).flatMap(f => typeof f.path === 'string' && f.type !== 'D' ? [[`files/${f.path}`.toLowerCase(), String(f.newBlob ?? '')]] : [])), odd = [], dirs = [''];
    while (dirs.length) {
        const at = dirs.pop();
        for (const e of await readdir(join(folder, at), { withFileTypes: true })) {
            const path = at ? `${at}/${e.name}` : e.name;
            if (NOBODYS.test(e.name))
                continue;
            if (e.isDirectory() && !e.isSymbolicLink()) {
                dirs.push(path);
                continue;
            }
            if (!at && ['manifest.json', '交付说明.md', 'writeback.ps1'].includes(e.name))
                continue;
            const blob = known.get(path.toLowerCase());
            if (blob === undefined || !e.isFile()) {
                odd.push(path);
                continue;
            }
            if (!blob)
                continue;
            const body = await readFile(join(folder, path)), hash = createHash(blob.length > 40 ? 'sha256' : 'sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
            if (hash !== blob)
                odd.push(path);
        }
    }
    return odd;
}
