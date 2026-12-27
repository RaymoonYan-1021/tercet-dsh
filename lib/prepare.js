/**
 * 新副本能把项目真的跑起来。
 * 副本是从插件给项目做的镜像里检出来的，镜像只收 git 管的文件：项目的忽略规则挡在外面的东西（.env 这类本地配置、装好的依赖）到不了副本，
 * 测试多半跑不起来，“验证过了”就成了空话。用户在「项目指令」里定两样，每个新副本（新建的、建回来的）各做一次：
 *  1. 要带上的文件：一行一个，从项目文件夹抄到副本里同样的位置。只抄副本里没有、副本的 git 也不收的（所以不会被提交、进包、写回）；
 *     项目文件夹只读；副本里已经有的绝不覆盖；绝不写到副本外面；不顺着链接走出项目；大小和个数都有上限，依赖的文件夹不带。
 *     带进来的每一个都记下路径和内容的指纹：出包时照这两样拦，分支把它改了名、抄到别处也进不了包。
 *  2. 准备命令：在这个分支自己的沙箱里跑一次，和出包前的检查命令一样只能写这个副本。失败、超时都不挡着开工，只告诉分支，不再跑；
 *     被打断的（被停下、DSH 被关掉）下次开工再起一次，一共最多两次。
 * 要不要做、做到哪了，只在一处定（ensure）：分支每一轮开工、出包前跑检查命令，都先过这里。
 * 凭的是登记里那一笔（copyPrep）记的文件夹编号和现在的文件夹对不对得上，不靠建副本的地方另外来说一声“建好了”（那一声可能正好没说成）：
 *  - 对得上：接着上次的做，做完了的不重来；
 *  - 对不上：这是个还没准备过的文件夹（新建的、建回来的），从头做；
 *  - 没有这一笔：项目没设置这两项时什么都不做，和以前一模一样。头一回设置时，已有的副本先记成做完了（keepOld），所以它们不补做。
 * 准备命令会动副本里的文件。它改了、删了的 git 管的文件要改回去，不然会被当成分支的改动交付；为什么敢改、什么时候不改，见 settle。
 */
import { randomUUID } from 'node:crypto';
import { constants, existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, opendir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { copyCommand, Delivery, NOT_OFFICE_TEMP } from './delivery.js';
import { runConfined } from './git.js';
import { realish } from './guard.js';
import { log } from './log.js';
import { parseProtected } from './orchestrate.js';
import { isInside } from './util.js';
/** 一个文件最多带多大、一个副本一共最多带多少、最多带多少个。本地配置都很小；再大的多半是依赖和数据，那是准备命令的事。 */
export const COPY_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const COPY_TOTAL_MAX_BYTES = 50 * 1024 * 1024;
export const COPY_MAX_FILES = 200;
/** 照带 * 的写法在项目里找文件时，一行最多看这么多个文件和文件夹；带 * 的各行加起来看过这么多以后，后面带 * 的行就不找了。 */
export const COPY_SCAN_LINE_ENTRIES = 5000;
export const COPY_SCAN_TOTAL_ENTRIES = 20_000;
/** 准备命令最多跑多久。 */
export const COPY_SETUP_TIMEOUT_MS = 15 * 60_000;
/** 准备命令留下、忽略规则没挡着的东西，最多一处处记这么多；再多就只记“太多了”。 */
export const COPY_LEFT_MAX = 200;
/**
 * 带进来的本地文件不到这么多字节的，不记内容指纹，出包时只按路径认。
 * {}、[]、true、一个换行这样又短又常见的内容，分支自己新建一个一模一样的文件再正常不过：照内容拦会拦错，它还没法改。16 个字节以上就很难碰巧一样了。
 */
export const COPY_BLOB_MIN_BYTES = 16;
/** 依赖的文件夹：不带（靠准备命令装），找文件时也不进去。 */
const HEAVY = ['node_modules', 'bower_components', '.venv', 'venv', '__pycache__', 'site-packages'];
/** 项目文件夹顶层里插件和 DSH 自己的地方（同步时也不收）。 */
const OWN = ['.tercet-dsh', '.agents'];
/** 往副本里写文件时先用的名字：写完整了才改成正式的名字，写到一半断了也不会留下半个文件。 */
const PART = '.tercet-dsh-part';
/** 一条 git 命令最多带这么多个路径（Windows 的命令行有长度上限）。 */
const CHUNK = 50;
/** 准备命令的输出：每一路最多收这么多字节，交给分支看的只留最后这么多字。 */
const OUTPUT_BYTES = 256 * 1024, TAIL_CHARS = 1000;
/** 准备命令在一个副本里最多起几次：头一次，加上被打断以后的一次。 */
const MAX_STARTS = 2;
/** 要告诉分支的那句话，放行了的步子里最多交这么多回（正常一回就够，见 untold）；交过几回的账最多记这么多句。 */
const TOLD_MAX = 3, TOLD_KEPT = 300;
const MODULE = '副本准备', NOTE = '（插件提示，不是用户说的）';
const GO_ON = '能绕开就接着做；非要不可，就用 thread_ask_user 告诉用户。';
/**
 * 副本还欠着准备，这一步不能放行：准备命令改过的文件还没能改回去、副本的样子看不了、结果没能记下。
 * 话是写给用户看的（名字照 UserFacingError：工具那边当成“没做成”，不算插件坏了）。每次再叫 ensure 都会再试。
 */
export class CopyOwed extends Error {
    constructor(message) { super(message); this.name = 'UserFacingError'; }
}
/** 认一个副本文件夹用的编号：同一个位置上换了一个文件夹（删了重建、建到一半），编号就变了。读不到是空的。 */
export function copyFolderId(path) {
    try {
        const s = statSync(path, { bigint: true });
        return s.isDirectory() ? `${s.ino}-${s.birthtimeNs}` : '';
    }
    catch {
        return '';
    }
}
/** 认副本里面的东西是不是重放过：文件夹自己不换，里面的 .git 是新写的。文件夹不在、是空的，就是空的。 */
export function copyContentId(path) {
    try {
        const s = statSync(join(path, '.git'), { bigint: true });
        return `${s.ino}-${s.birthtimeNs}`;
    }
    catch {
        return existsSync(path) && readdirSync(path).length ? '没有 .git' : '';
    }
}
const sizeText = (bytes) => bytes >= 1024 * 1024 ? Math.round(bytes / 1024 / 1024) + ' MB' : bytes + ' 字节';
const short = (error) => String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 200);
/** 是文件、文件夹，还是联接 / 符号链接；不在就是空的。 */
const kind = async (path) => {
    try {
        const s = await lstat(path);
        return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file';
    }
    catch {
        return '';
    }
};
/**
 * 用户填的“新副本要带上的文件”：一行一个，相对项目的路径，名字里可以带 *。
 * bad 是认不出、不能带的写法（完整路径、..、**、一段名字里三个以上的 *、保留的文件夹）；heavy 是依赖的文件夹。两样保存时都告诉用户，不悄悄丢掉。
 */
export function parseCopyFiles(text, roots = []) {
    const parsed = parseProtected(text, roots), list = [], bad = [...parsed.bad], heavy = [];
    for (const p of parsed.list) {
        const parts = p.split('/').map(x => x.toLowerCase());
        if (parts.some(x => HEAVY.includes(x)))
            heavy.push(p);
        // 结尾的点和空格 Windows 会自己去掉（“.git.”就是“.git”），冒号后面是文件的另一条流：都不认。一段名字里的 * 最多两个：再多，拿去对很长的文件名会算上很久
        else if (p.includes('**') || /[<>:"|?\u0000-\u001f]/.test(p) || parts.some(x => !x || x === '.' || x === '.git' || /[. ]$/.test(x) || x.split('*').length > 3) || OWN.includes(parts[0]))
            bad.push(p);
        else
            list.push(p);
    }
    return { list, bad, heavy };
}
/**
 * 照清单在项目文件夹里找要带的文件。只读，不顺着链接和联接进文件夹；off 是不许从里面拿的地方（工作仓库）。
 * 一行对上的文件太多、要看的范围太大的，整行不带：那多半是把依赖或数据的文件夹写进来了。
 * 每一行各有各的数（lineEntries），一行写宽了不连累别的行；不带 * 的行只看它点名的那一个位置，不占数。带 * 的各行加起来另有一个总数（scanEntries），到了以后后面带 * 的行不找。
 * 文件夹是一小批一小批读的，每读一批、每查一个文件都把手松开一下：项目再大，也不会让 DSH 卡住。
 */
export async function scanCopyFiles(liveFolder, list, limits, off = []) {
    const live = realish(liveFolder), files = [], refused = [], missing = [], taken = new Set();
    let spent = 0;
    for (const entry of list) {
        const parts = entry.split('/'), starred = entry.includes('*'), found = [], no = [];
        if (starred && spent >= limits.scanEntries) {
            refused.push({ entry, path: entry, kind: 'wide', why: '清单里带 * 的行加起来要找的范围太大，没轮到这一行' });
            continue;
        }
        let looked = 0, wide = false;
        /** 这一行又看了一个文件或文件夹；看得太多就不看了。 */
        const look = () => { if (++looked > limits.lineEntries)
            wide = true; return !wide; };
        /** dir 下面对得上 part 的：folders 是要接着往下找的文件夹，否则是最后一层的文件。 */
        const under = async (dir, part, folders) => {
            if (!part.includes('*'))
                return [dir ? dir + '/' + part : part];
            const want = new RegExp('^' + part.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i'), hit = [];
            try {
                for await (const e of await opendir(join(live, dir))) {
                    if (!look())
                        break;
                    const name = e.name.toLowerCase();
                    // 链接、联接在这里不算文件夹：中间的每一层都得是真的文件夹
                    if (want.test(e.name) && name !== '.git' && !HEAVY.includes(name) && !(!dir && OWN.includes(name)) && e.isDirectory() === folders)
                        hit.push(dir ? dir + '/' + e.name : e.name);
                }
            }
            catch { /* 读不了的文件夹当它是空的 */ }
            return hit.sort();
        };
        let at = [''];
        for (const part of parts.slice(0, -1)) {
            const next = [];
            for (const dir of at) {
                if (wide)
                    break;
                // 点名的那一层没在文件夹里对过，这里看一眼它是不是真的文件夹
                for (const sub of await under(dir, part, true))
                    if (part.includes('*') || (look() && await kind(join(live, sub)) === 'dir'))
                        next.push(sub);
            }
            at = next;
        }
        for (const dir of at) {
            if (wide)
                break;
            for (const rel of await under(dir, parts.at(-1), false)) {
                if (!look())
                    break;
                if (found.length + no.length > limits.files) {
                    wide = true;
                    break;
                }
                const abs = join(live, rel), what = await kind(abs);
                if (!what)
                    continue;
                // 带 * 的那一行对上的文件夹、指到文件夹的链接之类，不用一个个说；点名的才说
                if (what === 'dir') {
                    if (!starred)
                        no.push({ entry, path: entry, kind: 'folder', why: '是文件夹，这里只带单个文件' });
                    continue;
                }
                let real = '', size = -1;
                try {
                    real = await realpath(abs);
                    const info = await stat(real);
                    if (info.isFile())
                        size = info.size;
                }
                catch { /* 断了的链接、读不了的 */ }
                if (size < 0) {
                    if (!starred)
                        no.push({ entry, path: rel, kind: 'odd', why: '不是普通文件，或者读不了' });
                    continue;
                }
                const inside = relative(live, real).split(sep).map(x => x.toLowerCase());
                if (!isInside(live, real) || off.some(o => isInside(o, real)) || inside.includes('.git') || OWN.includes(inside[0]) || inside.some(x => HEAVY.includes(x))) {
                    no.push({ entry, path: rel, kind: 'outside', why: '是个链接，指到项目外面或不带的地方' });
                    continue;
                }
                if (size > limits.fileBytes) {
                    no.push({ entry, path: rel, kind: 'big', why: `太大（超过 ${sizeText(limits.fileBytes)}）` });
                    continue;
                }
                // 没经过链接的，用磁盘上真正的大小写（清单里可能写成了别的大小写）
                const path = real.toLowerCase() === abs.toLowerCase() ? relative(live, real).split(sep).join('/') : rel;
                if (!taken.has(path.toLowerCase()) && !found.some(f => f.path.toLowerCase() === path.toLowerCase()))
                    found.push({ path, from: real, size });
            }
        }
        if (starred)
            spent += looked;
        if (wide || files.length + found.length > limits.files) {
            refused.push({ entry, path: entry, kind: 'wide', why: `对上的文件太多，或者要找的范围太大（一个副本最多带 ${limits.files} 个）` });
            continue;
        }
        for (const f of found) {
            taken.add(f.path.toLowerCase());
            files.push(f);
        }
        refused.push(...no);
        if (!found.length && !no.length)
            missing.push(entry);
    }
    return { files, refused, missing };
}
/** 这个相对位置在副本里落在哪（真实路径）；会落到副本外面的（路上有个指到外面的联接）不给。 */
function spot(copy, path) {
    const dest = join(copy, ...path.split('/')), home = realish(dirname(dest));
    return isInside(copy, home) ? join(home, basename(dest)) : undefined;
}
const guardsOf = (r) => ({ ...r?.leftMany ? { leftMany: true } : r?.left?.length ? { left: r.left } : {}, ...r?.unsure?.length ? { unsure: r.unsure } : {} });
const missedText = (missed) => [
    '用户让新副本带上的本地文件里，这几个没带进来：',
    ...missed.slice(0, 20).map(m => `- ${m.path}：${m.why}`), ...missed.length > 20 ? [`……一共 ${missed.length} 个`] : [],
    '没有它们也能做的就接着做；非要不可，就用 thread_ask_user 告诉用户缺哪个。',
].join('\n');
const leftText = (r) => r.leftMany
    ? '准备命令在副本里留下了很多东西，项目的忽略规则都没挡着。插件分不清以后哪些新文件是你建的：这个副本交付时，包里只要有新增的文件就出不了包。先用 thread_ask_user 告诉用户，项目要加上忽略规则。'
    : r.left?.length ? ['这些是准备命令留下的，不是你建的，忽略规则也没挡着：', ...r.left.slice(0, 20).map(p => '- ' + p), ...r.left.length > 20 ? [`……一共 ${r.left.length} 处`] : [], '它们进不了写回包。是依赖、编译结果这一类，现在就在 .gitignore 里加上；用不着的删掉。'].join('\n') : '';
export class CopyPrep {
    service;
    /** 各项上限（测试里会调小）。 */
    limits = { fileBytes: COPY_FILE_MAX_BYTES, totalBytes: COPY_TOTAL_MAX_BYTES, files: COPY_MAX_FILES, lineEntries: COPY_SCAN_LINE_ENTRIES, scanEntries: COPY_SCAN_TOTAL_ENTRIES, setupMs: COPY_SETUP_TIMEOUT_MS, left: COPY_LEFT_MAX };
    /** 每个分支正做着的那一次准备（做完就拿掉，不会失败）：同一个分支一次只做一个，它自己开工、中控让它重新出包可能同时到。 */
    busy = new Map();
    /** 准备命令正跑着的分支。只在内存里：右栏那一行靠它写“正在准备副本”。 */
    running = new Set();
    /** 要告诉分支的那句话交出去过几回（放行了的那几步才算），按话的编号记。只在内存里 */
    told = new Map();
    constructor(service) {
        this.service = service;
    }
    /** 这个分支的准备命令是不是正跑着。 */
    runningIn(threadId) { return this.running.has(threadId); }
    /** ensure 给的那句话，这一步放行了、交出去了。 */
    handed(note) {
        this.told.set(note.id, (this.told.get(note.id) ?? 0) + 1);
        // 只记最近的：换了副本、删了分支的那些话不会再来问，不让这本账一直长
        if (this.told.size > TOLD_KEPT)
            this.told.delete(this.told.keys().next().value);
    }
    /** 保存设置时先在项目里试找一遍（只读），好当场告诉用户哪几行现在带不了。找不了就当都没问题。 */
    async preview(project, list) {
        try {
            return await scanCopyFiles(project.liveFolder, list, this.limits, [realish(project.workRepo)]);
        }
        catch (error) {
            log.warn(MODULE, '保存设置时没能在项目里试找一遍要带的文件', error);
            return { files: [], refused: [], missing: [] };
        }
    }
    /**
     * 用户头一回给项目设置这两项（原来都没设置）：已有的副本都记成“准备过了”，它们不补带文件、不补跑命令（界面上也是这么写的）；以后建回来的才做。
     * 要在存设置之前叫：这一步做到一半断了，设置还没存上，多记的几笔不碍事。登记里那一笔说的就是现在这个文件夹的不动：它可能正做到一半。
     */
    async keepOld(projectId) {
        for (const t of this.service.threadsOf(projectId)) {
            // 这会儿刚被删掉的分支不用记
            if (!t.worktreePath || !this.service.threads.get(t.id))
                continue;
            const dir = copyFolderId(t.worktreePath);
            if (t.copyPrep?.dir !== dir)
                await this.service.threads.update(t.id, cur => cur.copyPrep?.dir === dir ? cur : { ...cur, copyPrep: { dir, step: 'done', ...this.carried(cur) } });
        }
    }
    /**
     * 这个分支现在的副本，准备的事到哪了。只看登记和文件夹，什么都不动。没有要做、要说的是 undefined；
     * owed：还欠着准备（rec 是接着做的那一笔，没有就是从头做）；不欠的 rec 是做完的那一笔。
     */
    where(t) {
        const project = this.service.projects.get(t.projectId), rec = t.copyPrep;
        if (!t.worktreePath || !project)
            return undefined;
        const wanted = Boolean(project.copyFiles?.length || project.copySetup);
        // 没用这两项的项目、设置之前就有的登记：到此为止，和以前一模一样
        if (!wanted && !rec)
            return undefined;
        const dir = copyFolderId(t.worktreePath);
        // 文件夹不在、认不出：不动。建回来以后编号就不一样了，那时再准备
        if (!dir)
            return undefined;
        // 登记里那一笔说的是别的文件夹：这个文件夹还没准备过。两项现在都没设置就不用准备，那一笔留着不碍事
        if (rec?.dir !== dir)
            return wanted ? { dir, owed: true } : undefined;
        return { dir, rec, owed: rec.step !== 'done' };
    }
    /**
     * 这个分支的副本是不是还欠着准备。欠着的，准备命令随时可能起、可能正跑着、可能刚被打断还没收拾：
     * 这时候不能在它自己开工、交付以外的地方替它提交（闲时换基线不动它，替分支提交的那一处也不收，见 delivery 的 refresh 和 commitWork），不然命令改到一半的文件就成了分支的改动。
     * 副本收走了、还没建回来核对过的（disk.ts 的 copyAway）也算欠着：原处就算有个文件夹，也可能只是建到一半的半个副本，照它提交会把缺的文件都当成删掉的。
     */
    owes(t) { return this.service.disk.away(t) || Boolean(this.where(t)?.owed); }
    /** 正准备着，或者准备命令跑到一半被打断、它动过的文件还没收拾好：这时候副本里分不清哪些是分支的，磁盘清理不收它（disk.ts 的 resting）。只是还没开始准备的不算。 */
    midway(t) { return this.busy.has(t.id) || this.running.has(t.id) || (t.copyPrep?.step === 'setup' && t.copyPrep.dir === copyFolderId(t.worktreePath)); }
    /**
     * 换了文件夹、从头准备时，以前的副本里准备命令留下的东西还要不要记着：已经被提交进分支的要（新检出的文件夹里就有它），出包时照样拦；
     * 别的随旧文件夹一起没了，不记。“太多了”没法一处处对，一直记着；没核对过的那几个文件也记着（出包时它们和主线一样了才划掉）。
     */
    carried(t) {
        const old = t.copyPrep;
        return guardsOf(old && { leftMany: old.leftMany, left: old.left?.filter(path => existsSync(join(t.worktreePath, path))), unsure: old.unsure });
    }
    /** 这个分支的对话记录（它的会话正开着才读得到，读不到是空的）。 */
    events(t) {
        try {
            const session = this.service.liveAgent(t)?.session;
            return typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
        }
        catch {
            return [];
        }
    }
    /**
     * 确保这个分支现在的副本准备过了：该带的本地文件带上，准备命令跑过。分支每一轮开工、出包前跑检查命令，都先叫这一个；做过的不重来，叫几次都一样。
     * 返回还没让分支看到的话（都顺利、已经看到了，就没有）。slow：用户正等着、这一步又要好一会儿时叫一下（先回他一句）。
     * 准备不成不挡着开工，只有两种情况往外抛、这一步不能放行：用户喊停；准备命令起过、它改过的文件却还没收拾好，或者结果没能记下（CopyOwed）。
     * 后一种放行了，它的改动就会被当成分支的提交出去，下次也分不清副本里哪些是它改的：登记留在 setup 上，副本算还欠着，每次叫到这里都再收拾一遍。
     * 登记里记着副本收走了的（disk.ts），先在这里建回来、核对过，再谈准备；建不回来也抛 CopyOwed，这一步不放行，每次叫到这里都再试一次。
     * 所以不能在项目的锁里叫：建回来要拿那把锁。
     */
    async ensure(threadId, signal, slow) {
        // 前面有一次正做着：等它做完再看（多半已经不用做了）。等的时候被喊停，就不等了
        for (let ahead = this.busy.get(threadId); ahead; ahead = this.busy.get(threadId)) {
            signal.throwIfAborted();
            let stop = () => { };
            const stopped = new Promise((done) => { stop = done; signal.addEventListener('abort', stop, { once: true }); });
            // 不管等到的是哪一个，挂在“停止”上的那一下都拿掉
            try {
                await Promise.race([ahead, stopped]);
            }
            finally {
                signal.removeEventListener('abort', stop);
            }
        }
        const work = this.once(threadId, signal, slow), over = work.then(() => undefined, () => undefined);
        this.busy.set(threadId, over);
        void over.then(() => { if (this.busy.get(threadId) === over)
            this.busy.delete(threadId); });
        return work;
    }
    async once(threadId, signal, slow) {
        const service = this.service, gone = await service.disk.bringBack(threadId, signal, slow);
        signal.throwIfAborted();
        if (gone)
            throw new CopyOwed(`${gone}建回来之前这个分支不开工；再跟它说一句，插件就再试一次。`);
        const t = service.threads.get(threadId), at = t && this.where(t), project = t && service.projects.get(t.projectId);
        if (!t || !at || !project)
            return undefined;
        if (!at.owed)
            return at.rec && this.untold(t, at.rec);
        signal.throwIfAborted();
        const dir = at.dir;
        try {
            return await this.untold(t, await this.prepare(project, t, at.rec ?? await this.record(threadId, { dir, step: 'files', ...this.carried(t) }), signal, slow));
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            const now = service.threads.get(threadId)?.copyPrep;
            // 准备命令起过、还没收拾好或者结果没记下：不放行（见 ensure），下次再收拾
            if (now?.dir === dir && now.step === 'setup')
                throw error instanceof CopyOwed ? error : new CopyOwed(`用户给新副本定的准备命令跑过了，结果没能记下来（${short(error)}）。记下来之前这个分支不开工；再跟它说一句，插件就再试一次。`);
            // 没料到的错：记下、告诉它，这个副本就算准备过了，不让它每一轮都撞同一个错。这一笔记不上，这一轮照样告诉它，下一轮再准备一次
            log.warn(MODULE, `${t.name}：副本没能准备好，照常开工`, error);
            const note = { id: randomUUID(), text: `${NOTE}这个副本没能照用户定的准备好（${short(error)}）：要带上的本地文件、准备命令可能没做全。${GO_ON}` };
            await this.record(threadId, { dir, step: 'done', ...now?.dir === dir ? guardsOf(now) : this.carried(t), note }).catch(e => log.warn(MODULE, `${t.name}：没能记下这个副本准备过了`, e));
            return note;
        }
    }
    /** 存下这一笔。不走 updateThread：这是记账，不算分支有了动静（不改它的更新时间，右栏的顺序不跟着变）。 */
    async record(threadId, rec) {
        await this.service.threads.update(threadId, cur => ({ ...cur, copyPrep: rec }));
        return rec;
    }
    /**
     * 准备完了、还有话没让分支看到。上次交给过它的那条，在它的对话记录里找得到（编号对得上）才算看到了，从登记里划掉；
     * 找不到（那一步没放行，或者放行以后还没轮到模型就被停下了）就再交一次。
     * 放行了、交出去好几回（TOLD_MAX），对话记录里还是认不出来：那是 DSH 记消息的办法变了，不是它没看到。不再重复，记一行日志。
     */
    async untold(t, rec) {
        const note = rec.note;
        if (!note)
            return undefined;
        // 读不了对话记录的当它没看到，再交一次
        const got = this.events(t).some(e => e.type === 'user/message' && e.data?.id === note.id);
        if (!got && (this.told.get(note.id) ?? 0) < TOLD_MAX)
            return note;
        if (!got)
            log.warn(MODULE, `${t.name}：副本准备的情况交给过它 ${TOLD_MAX} 回，在它的对话记录里都认不出来，不再重复`, undefined, { 那句话: note.text.slice(0, 200) });
        this.told.delete(note.id);
        await this.service.threads.update(t.id, cur => cur.copyPrep?.note?.id === note.id ? { ...cur, copyPrep: { ...cur.copyPrep, note: undefined } } : cur).catch(error => log.warn(MODULE, `${t.name}：没能划掉它已经看到的那句话，下一轮还会再说一遍`, error));
        return undefined;
    }
    /** 从 since 起它自己走过步子没有。它的对话正开着就看内存里的，没开着的去 DSH 存下来的记录里找；读不到的算走过：读不出来不等于没有。since 没记过（很早的登记）的照旧当没走过。 */
    async stepped(t, since) {
        if (since === undefined)
            return false;
        const after = (e) => e.type === 'step/start' && typeof e.time === 'number' && e.time > since;
        if (typeof this.service.liveAgent(t)?.session?.snapshotEvents === 'function')
            return this.events(t).some(after);
        try {
            return Boolean(await this.service.threadEvent(t, after));
        }
        catch (error) {
            log.warn(MODULE, `${t.name}：读不到它的对话记录，不知道起准备命令以后它干过活没有，当它干过`, error);
            return true;
        }
    }
    /** 把欠着的准备做完，返回做完以后的那一笔（已经存下）。往外抛的只有：用户喊停、登记存不上、准备命令改过的文件还没收拾好（CopyOwed）。 */
    async prepare(project, t, was, signal, slow) {
        const said = [], command = project.copySetup?.trim();
        let rec = was, files = true, start = Boolean(command);
        // 改回去凭的那条理由（settle 的 ②）还成不成立，要照它的对话记录看：登记停在 setup 上不算数，登记可能退回过旧的，它其实早就在里面干过活了。读不到记录的也当它干过
        const worked = was.step === 'setup' && await this.stepped(t, was.at);
        if (was.step === 'setup' && was.said !== undefined && !worked) {
            // 命令上次已经停下了，要说的话也记下了，只差把它改过的文件改回去。改回去就算做完：不用再带文件、再起命令
            rec = { ...was, ...await this.settle(project, t, was) };
            said.push(was.said);
            files = start = false;
        }
        else if (worked) {
            // 起命令以后它的对话里有走过的步子（或者读不到，说不准），副本里可能有它自己的活。没有哪样自动做是稳妥的：
            // 不改回去、不再起，副本照常用；把说不清的那几个文件告诉它、记下来，出包时它们还和主线不一样就不出（screen）
            const all = await this.status(project, t).then(now => [...now].filter(([, code]) => code !== '??').map(([path]) => path), (error) => { log.warn(MODULE, `${t.name}：没能看清副本现在的样子`, error); return []; });
            // 太多了记不全：记得下的照记，记不下的明说，不装作都记了
            const changed = all.slice(0, this.limits.left), over = all.length > changed.length ? `还有 ${all.length - changed.length} 个改过的文件多得记不下，插件拦不了，交付前自己全都看一遍。` : '';
            log.warn(MODULE, `${t.name}：准备命令上次跑到一半 DSH 被关掉了；那以后它已经干过活，没有替它改回去`, undefined, { 命令: command, 说不清是谁改的: changed, 一共: all.length });
            rec = { ...was, unsure: [...new Set([...was.unsure ?? [], ...changed])] };
            said.push(`用户给新副本定的准备命令上次跑到一半 DSH 被关掉了。那以后你已经在这个副本里干过活，${changed.length ? ['插件分不清下面这些文件里哪些改动是它留下的，没有替你改回去，也没有再跑：', ...changed.slice(0, 20).map(p => '- ' + p), ...changed.length > 20 ? [`……一共 ${changed.length} 个`] : [], '不是你改的，就改回原样（git checkout -- <文件>）。它们改回项目里原来的样子之前，带着它们出不了写回包。' + over].join('\n') : '所以没有再跑。'}`);
            start = false;
        }
        else if (was.step === 'setup') {
            // DSH 被关掉的时候准备命令正跑着：先把它动过的收拾好，再重新起（起过两次的不再起）
            rec = await this.record(t.id, { dir: was.dir, step: 'files', starts: was.starts, ...guardsOf(await this.settle(project, t, was)) });
            log.warn(MODULE, `${t.name}：准备命令上次跑到一半 DSH 被关掉了`, undefined, { 命令: command, 起过几次: was.starts });
        }
        if (files) {
            // 被打断以后接着做的也再对一遍（带过的不会重带）：哪几个没带进来，上次还没来得及告诉它
            try {
                const missed = await this.bring(project, t, rec, signal);
                if (missed.length)
                    said.push(missedText(missed));
            }
            catch (error) {
                if (signal.aborted)
                    throw error;
                // 文件没带成不耽误跑准备命令
                log.warn(MODULE, `${t.name}：没能带上本地文件`, error);
                said.push(`用户让新副本带上的本地文件没能带进来（${short(error)}）。没有它们也能做的就接着做；非要不可，就用 thread_ask_user 告诉用户。`);
            }
        }
        signal.throwIfAborted();
        if (command && start) {
            const { started, said: outcome } = await this.setup(project, t, rec, command, signal, slow);
            said.push(...outcome);
            // 进程起过：把它动过的收拾好。收拾不了的，先把到这会儿要说的话记进登记再往外抛（这一步不放行）：下次只接着收拾，命令不重来，话也不丢
            if (started)
                rec = { ...rec, ...await this.settle(project, t, started).catch(async (error) => { await this.record(t.id, { ...started, said: said.filter(Boolean).join('\n\n') }).catch(e => log.warn(MODULE, `${t.name}：没能记下准备命令已经跑过了，下次会当它是被打断的`, e)); throw error; }) };
        }
        if (command || was.step === 'setup')
            said.push(leftText(rec));
        const text = said.filter(Boolean).join('\n\n');
        return this.record(t.id, { dir: rec.dir, step: 'done', ...guardsOf(rec), ...text ? { note: { id: randomUUID(), text: NOTE + text } } : {} });
    }
    // ---------- 带上本地文件 ----------
    /** 把清单里的文件抄进副本，返回列了、项目里也有、却没带进来的。 */
    async bring(project, t, rec, signal) {
        const service = this.service, copy = realish(t.worktreePath), repo = realish(project.workRepo), list = project.copyFiles ?? [], stale = rec.writing ?? [];
        // 上次写到一半 DSH 被关掉留下的半个文件：名字是自己起的，位置是自己记下的，先清掉
        for (const path of stale) {
            const dest = spot(copy, path);
            if (dest)
                await rm(dest + PART, { force: true }).catch(error => log.warn(MODULE, `${t.name}：上次留下的半个文件没清掉`, error, { 文件: dest + PART }));
        }
        if (!list.length)
            return [];
        // 只往工作仓库里的副本写：登记的位置不对（就是工作仓库本身、在别处），一个都不带
        if (!isInside(repo, copy) || copy.toLowerCase() === repo.toLowerCase())
            throw new Error(`副本不在工作仓库里面：${t.worktreePath}`);
        const scan = await scanCopyFiles(project.liveFolder, list, this.limits, [repo]);
        signal.throwIfAborted();
        const missed = scan.refused.map(r => ({ path: r.path, why: r.why })), have = [], ask = [];
        for (const f of scan.files) {
            const dest = spot(copy, f.path);
            if (!dest)
                missed.push({ path: f.path, why: '它在副本里的位置指到了副本外面' });
            else if (await kind(dest))
                have.push(f.path);
            else
                ask.push(f);
        }
        const take = [], tracked = [], delivery = new Delivery(service);
        if (ask.length) {
            // 副本的 git 不收的（被忽略规则挡着、也没被跟踪）才带：这样的文件不会被提交，也就进不了包。主线里有的不带：副本里没有，是分支自己删的，或者还没合进来
            const policy = service.policyFor(project), paths = ask.map(f => f.path);
            // 两条命令都是一行（或一段）回一个路径。check-ignore 把给它的每一个都当成原样的路径（不认 --literal-pathspecs，也用不着），不喂标准输入就不能用 -z；Windows 的文件名里没有要它加引号转义的字符，按行读就行
            const listed = async (run) => {
                const out = new Set();
                for (let i = 0; i < paths.length; i += CHUNK)
                    for (const p of (await run(paths.slice(i, i + CHUNK))).stdout.split(/\0|\r?\n/))
                        if (p)
                            out.add(p.toLowerCase());
                return out;
            };
            const [ignored, main] = await Promise.all([
                listed(some => delivery.copyGit(project, t, ['check-ignore', '--', ...some], [0, 1])),
                listed(some => service.git(policy, project.workRepo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', 'main', '--', ...some])),
            ]);
            for (const f of ask) {
                if (main.has(f.path.toLowerCase()))
                    tracked.push(f.path);
                else if (!ignored.has(f.path.toLowerCase()))
                    missed.push({ path: f.path, why: '副本的忽略规则没挡着它，带进来会被算成你的改动' });
                else
                    take.push(f);
            }
        }
        const known = (had, path) => (had ?? []).some(b => b.path.toLowerCase() === path.toLowerCase());
        // 动手之前先记下要写哪几个：写到一半 DSH 被关掉，下次知道去哪清半个的；它们也从此记成“插件带进来的”，出包时不让进包
        if (take.length)
            await service.threads.update(t.id, cur => ({ ...cur, copyPrep: { ...rec, writing: take.map(f => f.path) }, copyBrought: [...cur.copyBrought ?? [], ...take.filter(f => !known(cur.copyBrought, f.path)).map(f => ({ path: f.path }))].slice(-COPY_MAX_FILES) }));
        const brought = [];
        let total = 0;
        for (const f of take) {
            signal.throwIfAborted();
            if (total + f.size > this.limits.totalBytes) {
                missed.push({ path: f.path, why: `和前面的加起来太大（一个副本一共最多带 ${sizeText(this.limits.totalBytes)}）` });
                continue;
            }
            try {
                if (await this.put(copy, f)) {
                    brought.push(f.path);
                    total += f.size;
                }
                else
                    have.push(f.path);
            }
            catch (error) {
                missed.push({ path: f.path, why: `没抄成（${short(error)}）` });
            }
        }
        // 记下带进来的每一个的内容指纹（上次写完了、没来得及记的也补上）：出包时照内容认，改了名、抄到别处的也拦得住。太短的不记（见 COPY_BLOB_MIN_BYTES）。
        // 同一个文件以前带进来时是别的内容，那一笔也留着（以前的副本里可能已经被抄走了），和路径加起来最多记 COPY_MAX_FILES 笔
        const marks = await this.blobs(delivery, project, t, [...new Set([...brought, ...stale])].filter((path) => { try {
            return statSync(join(copy, ...path.split('/'))).size >= COPY_BLOB_MIN_BYTES;
        }
        catch {
            return false;
        } }));
        if (marks.size)
            await service.threads.update(t.id, cur => ({ ...cur, copyBrought: [...(cur.copyBrought ?? []).filter(b => !marks.has(b.path) || (b.blob && b.blob !== marks.get(b.path))), ...[...marks].map(([path, blob]) => ({ path, blob }))].slice(-COPY_MAX_FILES) }));
        log.info(MODULE, `${t.name}：带进了 ${brought.length} 个本地文件${missed.length ? `，${missed.length} 个没带` : ''}`, { 带进来的: brought, 没带的: missed, 副本里本来就有的: have, 主线里有的: tracked, 项目里现在没有的: scan.missing });
        return missed;
    }
    /** 这几个文件照副本的 git 存进去会是什么指纹（和提交时一样算，换行怎么转也算在内）。算不了的就没有：出包时那几个只按路径认。 */
    async blobs(delivery, project, t, paths) {
        const out = new Map();
        try {
            for (let i = 0; i < paths.length; i += CHUNK) {
                const some = paths.slice(i, i + CHUNK), marks = (await delivery.copyGit(project, t, ['hash-object', '--', ...some])).stdout.split(/\r?\n/).filter(Boolean);
                if (marks.length === some.length)
                    some.forEach((path, n) => out.set(path, marks[n]));
            }
        }
        catch (error) {
            log.warn(MODULE, `${t.name}：没能记下带进来的文件的内容指纹，出包时这几个只按路径认`, error, { 文件: paths.slice(0, 20) });
        }
        return out;
    }
    /** 把一个文件抄进副本。副本里已经有同名的就不动它（返回 false）：以副本里的为准。先写成旁边的临时名字，写完整了再改名。 */
    async put(copy, f) {
        const dest = spot(copy, f.path);
        if (!dest)
            throw new Error('它在副本里的位置指到了副本外面');
        if (await kind(dest))
            return false;
        const part = dest + PART;
        await mkdir(dirname(dest), { recursive: true });
        try {
            // 临时名字上要是已经有东西（上次留下的，哪怕是个链接），先拿掉；再用“已经有就不写”的方式抄，绝不顺着链接写出去
            await rm(part, { force: true });
            await copyFile(f.from, part, constants.COPYFILE_EXCL);
            // 项目里那一份是只读的，抄过来的也会是只读：副本里的文件分支都改得了，这一份也一样
            await chmod(part, 0o666).catch(() => undefined);
            if (await kind(dest))
                return false;
            await rename(part, dest);
            return true;
        }
        finally {
            await rm(part, { force: true }).catch(() => undefined);
        }
    }
    // ---------- 准备命令 ----------
    /** 副本里 git 看得见的没提交的改动：路径 → 两位状态码。?? 是 git 不认识、忽略规则也没挡着的；整个文件夹都是这样的只报文件夹（以 / 结尾）。 */
    async status(project, t) {
        const out = (await new Delivery(this.service).copyGit(project, t, ['--no-optional-locks', 'status', '--porcelain', '-z', '--', ...NOT_OFFICE_TEMP])).stdout.split('\0'), map = new Map();
        for (let i = 0; i < out.length; i++) {
            if (out[i].length < 4)
                continue;
            map.set(out[i].slice(3), out[i].slice(0, 2));
            if (/[RC]/.test(out[i].slice(0, 2)))
                i++; // 改名的后面还跟着一条旧名字
        }
        return map;
    }
    /**
     * 准备命令停下以后（跑完、失败、被停下，或者 DSH 被关掉后重新打开），把它对副本做的事收拾好：
     * 它改了、删了的 git 管的文件改回去（装依赖时顺手重写的锁文件之类），不然这些会被当成分支的改动交付；
     * 它新留下、忽略规则没挡着的记下来（不删：可能正是装出来要用的），出包时拦着不让进包。返回改回了哪些和现在要照着拦的那几项。
     * 看不了副本现在的样子、有文件改不回去：抛 CopyOwed。登记原样留在 setup 上，副本就还欠着准备：不放行、别处也不替它提交，下次叫 ensure 再来。
     *
     * 为什么现在 git 管的文件里有改动，就一定是这条命令留下的（所以改回去不会碰到分支自己的活）。DSH 被关掉以后内存里什么都没有，靠的是登记停在 setup 上这件事：
     *  ① 命令只在这些文件一个都没改的时候起：起之前看过，不是这样就不起（见 setup）；
     *  ② 从起命令到这里，没放行过这个分支的任何一步：登记从 setup 改成别的之前，ensure 不会正常返回。
     *     DSH 被关掉又打开以后，这一条还照它的对话记录对一遍（prepare）：万一有哪一步没经过插件（那时插件没装上、换回过旧版），就不改；
     *  ③ 这期间也没有别处替它提交、换基线：还欠着准备的副本，闲时换基线不动它，替分支提交的那一处（delivery.commitWork）也不收；开工时核对基线、交付都排在 ensure 后面。
     * 起命令之前 git 就不认识的东西（rec.seen）不是它留下的：不记，也不动。
     */
    async settle(project, t, rec) {
        const look = () => this.status(project, t).then(now => [...now], (error) => { throw new CopyOwed(`用户给新副本定的准备命令跑过以后，插件看不了副本现在的样子（${short(error)}），不知道它动了哪些文件。弄清楚之前这个分支不开工；再跟它说一句，插件就再看一次。`); });
        const first = await look(), seen = new Set(rec.seen ?? []);
        const changed = first.filter(([, code]) => code !== '??').map(([path]) => path);
        const back = async () => { for (let i = 0; i < changed.length; i += CHUNK)
            await new Delivery(this.service).copyGit(project, t, ['--literal-pathspecs', 'checkout', 'HEAD', '--', ...changed.slice(i, i + CHUNK)]); };
        // 文件可能还被刚停下的进程占着：没改成就等一下再试一次
        await back().catch(() => new Promise((done) => { setTimeout(done, 1000).unref?.(); }).then(back)).catch((error) => {
            log.warn(MODULE, `${t.name}：准备命令改动了副本里原有的文件，没能改回去`, error, { 文件: changed });
            throw new CopyOwed(`用户给新副本定的准备命令改动了项目里的这些文件，插件还没能把它们改回去（可能正被别的程序占着）：${changed.slice(0, 10).join('、')}${changed.length > 10 ? ` 等 ${changed.length} 个` : ''}。改回去之前这个分支不开工，免得把这些改动当成它的交出去；再跟它说一句，插件就再试一次。`);
        });
        if (changed.length)
            log.info(MODULE, `${t.name}：准备命令改过的原有文件改回去了`, { 改回去的: changed });
        // 改回去以后再看一遍它留下了什么：忽略规则本身（.gitignore）也是 git 管的文件，它要是动过，改回去以后哪些东西没被挡着才作得准
        const now = changed.length ? await look() : first;
        const left = [...new Set([...rec.left ?? [], ...now.filter(([path, code]) => code === '??' && !seen.has(path)).map(([path]) => path)])];
        // 留下的太多：不截掉一部分装作记全了，记成“太多了”
        return { back: changed, ...guardsOf({ unsure: rec.unsure, ...rec.leftMany || left.length > this.limits.left ? { leftMany: true } : { left } }) };
    }
    /**
     * 跑一次准备命令（起过两次的不再起）。返回要告诉分支的话；进程起过的还返回起的时候那一笔（started），它动过的由叫的人收拾（settle）。
     * 被喊停的在这里就收拾：改回去了记成“起过、被打断了”，下次开工再起。
     */
    async setup(project, t, rec, command, signal, slow) {
        const service = this.service, copy = t.worktreePath, shown = command.length > 500 ? command.slice(0, 500) + '…' : command, starts = rec.starts ?? 0;
        const unrun = (why, tail) => ({ said: [`${why}：${shown}\n${tail}`] });
        if (starts >= MAX_STARTS)
            return unrun(`用户给新副本定的准备命令起了 ${MAX_STARTS} 次都被打断了（被停下，或者 DSH 中途被关掉），不会再自动跑`, '依赖可能没装全：' + GO_ON);
        // 起之前看一眼副本：git 管的文件得是一个都没改的（刚建好、刚建回来的副本就是这样）。不是这样就不起：它跑完以后插件分不清哪些是它改的、哪些是分支的活
        let before;
        try {
            before = await this.status(project, t);
        }
        catch (error) {
            log.warn(MODULE, `${t.name}：没能看清副本现在的样子，准备命令没有跑`, error, { 命令: command });
            return unrun(`没能看清副本现在的样子（${short(error)}），用户给新副本定的准备命令没有跑`, '依赖可能没装：' + GO_ON);
        }
        const seen = [...before].filter(([, code]) => code === '??').map(([path]) => path);
        if (seen.length < before.size || seen.length > this.limits.left) {
            log.warn(MODULE, `${t.name}：副本里已经有没提交的改动，准备命令没有跑`, undefined, { 命令: command, 改动: [...before].slice(0, 20) });
            return unrun('副本里已经有没提交的改动，用户给新副本定的准备命令没有跑（它跑完以后，插件分不清哪些是它改的）', '依赖可能没装：要用就自己在副本里跑一遍；跑不成又非要不可，就用 thread_ask_user 告诉用户。');
        }
        signal.throwIfAborted();
        const { policy, argv } = copyCommand(copy, command), began = Date.now(), run = {};
        try {
            run.result = await runConfined(service.ctx, policy, copy, argv, {
                signal, lenient: true, timeoutMs: this.limits.setupMs, maxOutputBytes: OUTPUT_BYTES,
                // 真要起进程的这一下才记“起了”，先记上再起：之后不管怎么断，下次开工都知道它起过、要收拾
                starting: async () => {
                    const started = await this.record(t.id, { dir: rec.dir, step: 'setup', starts: starts + 1, seen, at: Date.now(), ...guardsOf(rec) });
                    // 记这一笔的工夫被喊停了：进程不会起了，把这一笔退回去，下次照常跑
                    if (signal.aborted) {
                        await this.record(t.id, rec).catch(error => log.warn(MODULE, `${t.name}：准备命令没起成，没能把“起了”那一笔退回去（算它起过一次）`, error));
                        signal.throwIfAborted();
                    }
                    run.rec = started;
                    this.running.add(t.id);
                    try {
                        slow?.();
                    }
                    catch (error) {
                        log.warn(MODULE, '没能先回用户一句', error);
                    }
                },
            });
        }
        catch (error) {
            if (signal.aborted) {
                // 被喊停了。进程起过的（已经停掉）：它动过的改回去，记成“起过、被打断了”，下次开工再起；没收拾成，那一笔就留在 setup 上，下次接着收拾
                const started = run.rec;
                if (started) {
                    await this.settle(project, t, started).then(tidy => this.record(t.id, { dir: rec.dir, step: 'files', starts: started.starts, ...guardsOf(tidy) }))
                        .then(() => log.warn(MODULE, `${t.name}：准备命令跑到一半被停下了`, undefined, { 命令: command, 起过几次: started.starts }), e => log.warn(MODULE, `${t.name}：准备命令被停下以后没能收拾好，下次开工再收拾`, e));
                }
                throw error;
            }
            run.unstarted = service.describeError(error);
        }
        finally {
            this.running.delete(t.id);
        }
        const r = run.result, seconds = Math.round((Date.now() - began) / 1000);
        const why = !r ? `没跑起来：${(run.unstarted ?? '').replace(/\s+/g, ' ').slice(0, 300)}` : r.timedOut ? `跑了 ${Math.round(this.limits.setupMs / 60_000)} 分钟还没完，已经停掉` : r.exitCode !== 0 ? `退出码 ${r.exitCode}，跑了 ${seconds} 秒` : '';
        const tail = r ? [r.stdout, r.stderr].map(x => x.trim().slice(-TAIL_CHARS)).filter(Boolean).join('\n') : '';
        if (why)
            log.warn(MODULE, `${t.name}：准备命令没跑完（${why}）`, undefined, { 命令: command, 输出的最后一段: tail });
        else
            log.info(MODULE, `${t.name}：准备命令跑完了（${seconds} 秒）`, { 命令: command });
        return {
            started: run.rec,
            said: [why ? [
                    `用户给新副本定的准备命令没跑完（${why}）：${shown}`,
                    '它和你自己跑的命令一样关在沙箱里：只能写这个副本里面，要联网、要往副本外面写（比如电脑上公用的缓存）的都可能失败。',
                    tail ? '输出的最后一段：\n' + tail : '它什么都没输出。',
                    '这条命令不会自动再跑。依赖可能没装全：能绕开就接着做；非要不可，就用 thread_ask_user 把上面的情况告诉用户。',
                ].join('\n') : ''],
        };
    }
    // ---------- 出包前 ----------
    /**
     * 出包前看一眼这个包（changes 是它相对主线的改动；已经在项目锁里，或者包里什么都没有）：带着准备命令留下的东西、带着被打断以后没核对过的文件，就不出，返回原因。
     * 已经不成问题的顺手从登记里划掉：没核对过的文件，包里不再改它（和主线一样了）；留下的东西，包里没带、项目的忽略规则现在也挡着了。
     */
    async screen(project, t, changes) {
        const rec = t.copyPrep, left = rec?.left ?? [], was = rec?.unsure ?? [];
        if (!left.length && !was.length && !rec?.leftMany)
            return '';
        const low = (path) => path.toLowerCase(), added = changes.filter(c => c.type[0] === 'A').map(c => low(c.path)), touched = new Set(changes.map(c => low(c.path)));
        const unsure = was.filter(path => touched.has(low(path))), stray = left.filter(l => added.some(path => l.endsWith('/') ? path.startsWith(low(l)) : path === low(l)));
        // 包里没带的那几处：项目的忽略规则现在要是挡着它们了（用户补了规则、随基线进了副本），以后也带不进包，不用再记。问不了 git 就照旧记着
        const rest = left.filter(l => !stray.includes(l)), covered = new Set();
        try {
            for (let i = 0; i < rest.length; i += CHUNK)
                for (const path of (await new Delivery(this.service).copyGit(project, t, ['check-ignore', '--', ...rest.slice(i, i + CHUNK)], [0, 1])).stdout.split(/\r?\n/))
                    if (path)
                        covered.add(path);
        }
        catch (error) {
            log.warn(MODULE, `${t.name}：没能问清准备命令留下的东西现在有没有被忽略规则挡着，照旧记着`, error);
        }
        const keep = left.filter(l => !covered.has(l));
        if (keep.length < left.length || unsure.length < was.length)
            await this.service.updateThread(t.id, cur => cur.copyPrep ? { ...cur, copyPrep: { ...cur.copyPrep, left: keep.length ? keep : undefined, unsure: unsure.length ? unsure : undefined } } : cur);
        if (unsure.length)
            return `这些文件在准备命令被打断以后没能核对，里面可能有它留下的改动，不能进写回包：${unsure.slice(0, 10).join('、')}。把它们改回项目里原来的样子（还没提交的改动用 git checkout -- <文件>），再调用 thread_done：这样交过一次（哪怕没有别的改动），这一条就过去了，确实要改它们的到时候再改`;
        if (stray.length)
            return `这些是准备命令在副本里留下的，不是你的改动，项目的忽略规则又没挡着，不能进写回包：${stray.slice(0, 10).join('、')}。项目需要给它们加忽略规则：在 .gitignore 里加上，把它们从副本里删掉（还要用就交付以后再装），再调用 thread_done`;
        return rec?.leftMany && added.length ? `准备命令在这个副本里留下的东西太多，项目的忽略规则都没挡着，插件分不清包里新增的 ${added.length} 个文件哪些是你建的，不出包。用 thread_ask_user 告诉用户：项目需要先加上忽略规则，把准备命令装出来、生成出来的东西挡住，再另开一个分支来做` : '';
    }
}
