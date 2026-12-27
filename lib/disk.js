/**
 * 磁盘不能越用越多。插件留在磁盘上的东西各有各的上限，由它自己照规矩收：
 *  1. 每个分支只留一个写回包：出了新的，旧的压缩包和解开的文件夹就删。写回过、还能撤销的那一版留着，等下一次写回顶掉它，或者分支被删。
 *  2. 备份只留撤销最近一次写回要用的那一份，旧的放进回收站。
 *  3. 删掉分支：副本收走，它的包和备份清掉。副本里没提交的先存进它的 git 分支，分支本身一直留着；副本不完整的不替它提交，多出来的另存一份（refs/tercet-dsh/saved）；被忽略的文件（装的依赖、生成的文件）不留。
 *  4. 已完成满一天、歇着的分支：副本收走，改动都在它的 git 分支里（没提交的先替它提交；被忽略的文件同样不留，建回来以后照项目的设置重新准备，见 prepare.ts）。
 *     再用到它（重新启用、叫它开工、让它重新出包）时照它的 git 分支建回来，核对过才给用。
 *     副本在哪、还没收走的记在项目上（copiesLeft）：正被占着、DSH 这时候关了的，照这一笔下次再收。
 *  5. 没有分支认领、也没记着是用户删掉的副本（以前的版本留下的、建到一半的）：先把没提交的存进 git 再收走；里面还有 git 管不到的文件（被忽略的）就不收，放多久都留着，写日志，「上下文」页写明几份、多大。
 *     登记可能只是读旧了、读缺了：和上一次的名单对不上的那一次（roster.ts），这一条和第 4 条都不做。
 *  6. 换基线没做完时存下来的样子（refs/tercet-dsh/saved）留 30 天，每个分支最新的一份一直留；清完让 git 自己整理一次。每个项目一天一遍。
 *  7. 分支里退回用的样子（refs/tercet-dsh/points）：一个分支最多 20 格、轮着用，这个上限由 rewind.ts 自己守；这里把 30 天以前的、没有点指着的清掉。
 *  8. 写回前挑文件时挂的名字（refs/tercet-dsh/picked）：一个分支一个。挑的那一版被顶掉了，清旧包时一起去掉；每天清理时再看一遍。
 *     这两样，用户删掉分支时当场去掉它的；别的时候“登记里没有人认”不够，还要盘上对得上（letGo）。
 *  9. 草稿卡片的稿子（drafts.ts，单独一张表 tercet_dsh_drafts）：一份、一个对话各有上限，由它自己守；对话、分支、项目删了当场跟着删，这里每次清理再收走那个对话在 DSH 里也没有了的。
 * 10. 「最近删掉的」（存储里的 tercet_dsh_bin）：记忆和目标合计 100 条、项目指令 3 版，同一行里「以前的」200 条，上限都由 memory-bin.ts 自己守；这里只把放了 30 天的去掉；项目移除时当场跟着删，登记里没有这个项目不算移除。
 * 11. 分支写的文档、大页面里改过的文件（papers.ts，数据目录下的 tercet-dsh-papers）：一个分支最多 30 份文档（docs.ts），一份最多 20 个旧版，旧版合计 50 MB，由它自己守；卡片拿掉、项目移除了当场跟着删，这里每次清理再收走没有卡片认领的、超出合计的。
 *     分支删了，文档留着：右栏的「产出」里还列着它（outputs.ts，单独一张表 tercet_dsh_outputs，一个项目最多记 200 个文件；文档的登记不挤，列到 300 份为止，没列出来的正文也不收）。
 * 登记里还有分支指着的副本一个都不收（ownerOf）。例外只有第 4 条那一种，另走一条路（releaseDone），什么时候能收只有 resting 一份规矩，拿不准的不收。
 * 收走的副本要再建回来，而 DSH 建副本不是一下子的事（先建文件夹、再登记、再放文件）：建到一半断了会留下半个副本，照它提交就会把缺的文件都当成删掉了，
 * 出的包就是“删掉项目里的全部文件”。三道关，各管各的：
 *  · 登记里那一笔（copyAway）：收之前先记上，建回来核对过和它的 git 分支一个样（exact）才划掉。这一笔还在，谁都不能在那个文件夹里提交、合并、出包：
 *    要用副本的地方先叫 bringBack（接在 prepare.ts 的 ensure 里），替分支跑 git 的地方看 away（delivery.ts）；
 *  · 分支还在的副本，文件夹自己从不换：收走只是清空它（clear），建回来是在这个空文件夹里原地放回（fill）。DSH 把“这个分支能写它的副本”的权限记在文件夹上，
 *    一次运行里只给一次；换成另一个文件夹（在别处建好再挪过来也算），分支就写不进去了，要到 DSH 重开才好（在真的 DSH 里试出来的）。
 *    文件夹自己也不在了的（用户手动删的、以前的版本收走的）才让 DSH 建在别处（_new），核对过了整个挪到原来的位置；
 *  · 登记里没有那一笔的也不能信（旧版直接在原处建，用户也可能自己删过里面的文件）：清理时替副本提交的只有 save 一处，它自己先看副本完不完整（look），看不出完整的一个提交都不做。
 * 登记可能退回旧的、缺了、读不出来，所以自动收什么都要当场从盘上看一眼凭据（evidence.ts）：登记说歇着的副本，里面后来又有人写过东西，就不收。
 * 安全：只动插件自己记下、又确实在自己地盘里的路径（先解开联接再比）；任何一个项目文件夹里的东西都不动；
 * 用户在 git 里自己上了锁的副本不动；备份只进回收站，不直接删；每收一样都写日志；收不掉的（文件正被占着）记一笔，下次再收，绝不往外抛。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { compactStamp, Delivery, NOT_OFFICE_TEMP } from './delivery.js';
import { changedSince, strangersIn } from './evidence.js';
import { GitCommandError } from './git.js';
import { realish } from './guard.js';
import { log } from './log.js';
import { calledName } from './names.js';
import { expirePoints, pinnedRefs, POINTS, POINTS_MAX } from './rewind.js';
import { dshHome, UserFacingError, workRoot } from './service.js';
import { gitlinkPaths, isInside } from './util.js';
const DAY = 86_400_000;
/** 已完成多久以后收走副本。 */
const RESOLVED_KEEP_MS = DAY;
/** 存下来的样子留多久。 */
const SAVED_KEEP_MS = 30 * DAY;
/** 没有分支在用的副本，至少放这么久再动：可能是正在建的。 */
const ORPHAN_GRACE_MS = 3_600_000;
/** 每个项目多久整个清一遍。 */
const SWEEP_EVERY_MS = DAY;
/** 一个分支的账上最多记这么多个旧包，删掉的分支留下的最多记这么多；一次最多清这么多份存下来的样子（每份要跑一条 git，剩下的明天再清）。 */
const LIST_MAX = 30, LEFT_MAX = 500, PRUNE_MAX = 20;
const LONG = 30 * 60_000;
/** 收走的副本先整个挪开再删：挪是一下子的事，要么整个挪走、要么原样没动，不会留下半个副本。刚挪开、还没再看一眼的在 _aside；看过、里面的都在 git 里了的在 _released，只等着删。 */
const ASIDE = '_aside', RELEASED = '_released';
/** 让 DSH 把副本建在这里，核对过了才整个挪到原来的位置：原来的位置上从来没有过没建完的副本。 */
const MAKING = '_new';
const SAVED = 'refs/tercet-dsh/saved/';
/** 写回前只挑一部分文件时，照挑的造出来的那两个提交挂在这下面（delivery.ts 的 pickLocked），一个分支一个：refs/tercet-dsh/picked/<分支>。 */
export const PICKED = 'refs/tercet-dsh/picked/';
/** git worktree add 建到一半时自己上的那把锁，理由固定是这一个词（git 的 builtin/worktree.c）；建完它自己去掉，还在就是被杀在半路了。 */
const GIT_OWN_LOCK = 'initializing';
/** 一个副本里只改了大小写的文件名，最多替它记这么多个（一个一条 git）。 */
const RENAME_MAX = 20;
/** 只被用户自己的忽略清单挡着的文件，另存时最多带这么多个。 */
const HIDDEN_MAX = 200;
/** 看副本干不干净。会改变“干净”是什么意思的设置都写明，不照用户自己的 git 设置来：他设了不显示新文件，没提交的新文件就会当成没有、跟着副本一起删掉。 */
const STATUS = ['-c', 'core.untrackedCache=false', '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];
const UNREADABLE = /could not open directory/i;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const mb = (bytes) => bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + ' GB' : (bytes / 1024 ** 2).toFixed(1) + ' MB';
const pause = (ms) => new Promise(done => { setTimeout(done, ms).unref?.(); });
/** git ls-tree -r -z、ls-files -s -z（带不带 -v 都行）列出来的文件名（嵌套的 git 仓库不是文件，不算）。 */
const namesIn = (listed) => listed.split('\0').filter(line => line && !/^(?:\w )?160000 /.test(line)).map(line => line.slice(line.indexOf('\t') + 1));
const lowered = (names) => new Set(names.map(n => n.toLowerCase()));
const lacking = (missing) => `少了 ${missing.length} 个 git 管着的文件：${missing.slice(0, 5).join('、')}${missing.length > 5 ? ' 等' : ''}`;
/** 登记里“副本收走了”那一笔划掉以后的样子：连键一起去掉，和从来没收过的登记一个样。 */
function here(t) {
    if (!t.copyAway)
        return t;
    const next = { ...t };
    delete next.copyAway;
    return next;
}
/** 是文件、文件夹，还是联接 / 符号链接；不在就是空的。 */
function kindOf(path) {
    try {
        const s = lstatSync(path);
        return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file';
    }
    catch {
        return '';
    }
}
/** 副本的管理目录不全：git worktree add 被杀在半路留下的，git 自己都不认。 */
const stub = (admin) => ['HEAD', 'commondir'].some(f => kindOf(join(admin, f)) !== 'file');
/** git 跑起来了、却说看不了（索引坏了之类）：这个副本算不完整的，重建就好了。没跑成的（超时、沙箱出错）、文件夹读不了的照样往外抛：那不等于副本坏了。 */
function refused(error) {
    if (error instanceof GitCommandError && error.exitCode !== null)
        return undefined;
    throw error;
}
/** 原处只剩一个空文件夹：分支还在的副本收走以后特意留着的（clear）。 */
function hollow(path) {
    try {
        return lstatSync(path).isDirectory() && !readdirSync(path).length;
    }
    catch {
        return false;
    }
}
/**
 * 把一个文件夹里的东西都挪到另一个文件夹里，它自己留在原地（空的）。挪到一半有一样挪不动（正被别的程序开着）：已经挪走的放回去，再把错抛出来；
 * 放不回去的留在 to 里，登记里那一笔还在，下次用它之前照样核对、另存。动手前先问 still，不该挪了返回 false。
 */
async function clear(from, to, still = () => true, times = 3) {
    const made = !existsSync(to);
    mkdirSync(to, { recursive: true });
    if (!still())
        return false;
    const moved = [];
    try {
        for (const name of readdirSync(from)) {
            for (let tries = 1;; tries++) {
                try {
                    renameSync(join(from, name), join(to, name));
                    break;
                }
                catch (error) {
                    if (tries >= times)
                        throw error;
                }
                await pause(300);
            }
            moved.push(name);
        }
        return true;
    }
    catch (error) {
        for (const name of moved.reverse()) {
            try {
                renameSync(join(to, name), join(from, name));
            }
            catch { /* 留在 to 里 */ }
        }
        // 本来就在的文件夹不删（往回放的时候，to 就是要留着的那个副本文件夹）
        if (made) {
            try {
                rmdirSync(to);
            }
            catch { /* 里面还有没放回去的 */ }
        }
        throw error;
    }
}
/** 把一个文件夹整个挪个位置（改名，一下子的事）。里面有文件正被别的程序开着就挪不动：隔一会儿再试，试够了把错抛出来。每次动手前先问 still，不该挪了返回 false。 */
async function shift(from, to, still = () => true, times = 3) {
    mkdirSync(dirname(to), { recursive: true });
    for (let tries = 1;; tries++) {
        if (!still())
            return false;
        try {
            renameSync(from, to);
            return true;
        }
        catch (error) {
            if (tries >= times)
                throw error;
        }
        await pause(300);
    }
}
/**
 * git 里的这些路径，在磁盘上各叫什么（大小写可能不一样）。不在的、成了文件夹的、路上隔着联接的，都查不到。
 * 直接看磁盘，不问 git：索引里要是有“当它没变”之类的标记，git 会说文件都在。文件夹读不了往外抛：那不等于文件不在。
 */
async function onDisk(root, paths) {
    const dirs = new Map(), found = new Map();
    const inside = async (dir) => {
        const known = dirs.get(dir);
        if (known)
            return known;
        const all = await readdir(join(root, dir), { withFileTypes: true }), names = new Map(all.map(e => [e.name.toLowerCase(), e]));
        // 区分大小写的文件夹里可能两个都有：名字一模一样的优先
        for (const e of all)
            names.set(e.name, e);
        dirs.set(dir, names);
        return names;
    };
    for (const path of paths) {
        const parts = path.split('/');
        let at = '', hit;
        for (const [i, part] of parts.entries()) {
            const names = await inside(at);
            hit = names.get(part) ?? names.get(part.toLowerCase());
            if (!hit || hit.isDirectory() !== (i < parts.length - 1)) {
                hit = undefined;
                break;
            }
            at = at ? `${at}/${hit.name}` : hit.name;
        }
        if (hit)
            found.set(path, at);
    }
    return found;
}
/**
 * 做一件停得下来的事，最多等 ms。到点了、signal 喊停了：先让它停（stop），再等它 grace 收尾，还不收场就不等了。
 * 它以后是成是败都有人接着，不会成为没人接的失败（DSH 遇到那种会整个退出）。
 */
async function bounded(ms, grace, signal, run) {
    signal?.throwIfAborted();
    const stop = new AbortController();
    let late = false, timer, giveUp = () => undefined;
    const over = new Promise((_, reject) => { giveUp = reject; });
    const cut = (why) => { clearTimeout(timer); timer = setTimeout(() => giveUp(why), grace); stop.abort(why); };
    const asked = () => cut(signal.reason);
    timer = setTimeout(() => { late = true; cut(new Error('等的时间到了')); }, ms);
    signal?.addEventListener('abort', asked, { once: true });
    try {
        return await Promise.race([run(stop.signal), over]);
    }
    catch (error) {
        throw late ? new UserFacingError('等了很久还没建好，先不等了，再试一次就重新建') : error;
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', asked);
    }
}
/** 这个文件或文件夹占多少字节。不顺着联接和符号链接走，读不到的不算；一次只查几十个，不抢 DSH 自己读写文件的功夫。 */
export async function sizeOf(path) {
    const top = await lstat(path).catch(() => undefined);
    if (!top || top.isSymbolicLink())
        return 0;
    if (!top.isDirectory())
        return top.size;
    let total = 0;
    const dirs = [path];
    while (dirs.length) {
        const dir = dirs.pop(), files = [];
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            if (e.isSymbolicLink())
                continue;
            if (e.isDirectory())
                dirs.push(join(dir, e.name));
            else
                files.push(join(dir, e.name));
        }
        for (let i = 0; i < files.length; i += 64)
            for (const s of await Promise.all(files.slice(i, i + 64).map(f => lstat(f).catch(() => undefined))))
                total += s?.size ?? 0;
    }
    return total;
}
/** 分支手上的包换了（或被拿掉了）：换下来的那一版记到账上，清理时照规矩处理。写回过、没撤销的标上“还能撤销”。在 updateThread 里调。 */
export function supersede(before, next) {
    const old = before.package;
    if (!old || next.package?.name === old.name)
        return;
    const rest = (next.diskPackages ?? []).filter(p => p.name !== old.name);
    if (rest.length >= LIST_MAX)
        log.warn('磁盘', `${next.name}：旧的写回包一直清不掉，账上记不下了，最早的那个不再管`, undefined, { 不再管的: rest[0] });
    next.diskPackages = [...rest, { name: old.name, zipPath: old.zipPath, ...old.landed && !old.undone ? { undoable: true } : {} }].slice(-LIST_MAX);
}
/**
 * 一个包的压缩包这就要放进下载文件夹，还没成为分支手上那一版：先记到账上。
 * 之后成了手上那一版，清理时只是从账上划掉；没成（正好这时 DSH 被关掉），就照旧包清掉，下载文件夹里不留没人管的文件。
 */
export function expecting(t, pkg) {
    return { ...t, diskPackages: [...(t.diskPackages ?? []).filter(p => p.name !== pkg.name), pkg].slice(-LIST_MAX) };
}
export class Disk {
    service;
    /** 删掉分支以后等多久再收它的副本：DSH 要先把它的进程停下。 */
    settleMs = 3000;
    /** 让 DSH 建一个副本最多等多久（它自己一条命令最多五分钟，一共十来条）；到点了、被喊停了，再等它多久收尾。 */
    makeMs = 10 * 60_000;
    graceMs = 5000;
    jobs = new Set();
    queued = new Set();
    /** 各项目上次量出来占了多少地方。 */
    used = new Map();
    /** 正在收副本的已完成分支。这时候要用它副本的，等收完再看登记（bringBack）。只在内存里；收完、没收成都拿掉（releaseDone 的 finally）。 */
    leaving = new Set();
    /** 每个分支正建着副本的那一次（从不失败，做完就拿掉）：同一个分支一次只建一个，后来的等前面的做完再看。只在内存里。 */
    making = new Map();
    /** DSH 正往里建的文件夹（在 _new 里）：每天的清理不动它们。只在内存里；DSH 那边收场了才拿掉（rebuild 的 finally），重开以后就是空的。 */
    building = new Set();
    sweeping = false;
    toldNoRebuild = false;
    /** 登记对不上的原因，上次写进日志的那一句：十分钟看一次，同一句只写一遍。 */
    toldOdd = '';
    constructor(service) {
        this.service = service;
    }
    // ---------- 外面调的 ----------
    /** 等后台的活都做完（测试用）。 */
    async idle() { while (this.jobs.size)
        await Promise.all([...this.jobs]); }
    /**
     * 这个分支的副本现在不能用：收走了、正在建回来、还没核对过（登记里那一笔），或者一看就是没建完的。
     * 登记里那一笔不看文件夹在不在。它为真的时候，谁都不能在那个文件夹里提交、合并、出包（delivery.ts 的 worktreeGit、prepare.ts 的 owes）。
     */
    away(t) { return Boolean(t.copyAway) || this.unfinished(t); }
    /**
     * 登记里没有那一笔，但一看就是没建完的副本：工作仓库认得它，却没有索引（DSH 建副本最后才写索引）。
     * 发布过的旧版直接在原处建，建到一半被关掉就留下这样的，而且它只看文件夹在不在，会把这样的分支重新启用、接着干活。只看两个文件，不跑 git。
     * 只剩一个空文件夹的也是：那是收走以后特意留着的，登记里却没有记着（登记退回过旧的，那时候收走的，又放回了新的）。
     */
    unfinished(t) {
        const repo = this.service.projects.get(t.projectId)?.workRepo;
        if (t.copyAway || !repo || !t.worktreePath || !existsSync(t.worktreePath))
            return false;
        if (hollow(t.worktreePath))
            return existsSync(join(repo, '.git'));
        try {
            const admin = this.adminOf(repo, t.worktreePath);
            return Boolean(admin) && !existsSync(join(admin, 'index'));
        }
        catch {
            return false; /* 读不了工作仓库的记录：接下来跑 git 的地方自己会报错 */
        }
    }
    /**
     * 要用这个分支的副本了（重新启用、开工、出包）：不能用的（away），照它的 git 分支建回来，核对过才算数。能用的什么都不做，和以前一模一样。
     * reopening：正要重新启用一个已完成的分支。它的副本歇着的时候没人管，登记里没有那一笔也看一眼：不在了、不完整了的也建。
     * 返回空的：能用了。建不回来：返回原因（写给用户看的），登记里那一笔留着，下次再用到它时再试。从不往外抛。
     * 自己拿项目的锁，不能在锁里叫；让 DSH 建的那一段不占锁。slow：真要建的时候叫一下（用户正等着，先回他一句）。
     */
    async bringBack(threadId, signal, slow, reopening = false) {
        const service = this.service, first = service.threads.get(threadId);
        if (!first?.worktreePath || !(reopening || this.leaving.has(threadId) || this.away(first)))
            return '';
        const failed = (why) => `${calledName(first)}的副本现在用不了，没能建回来（${why}）。`;
        const ahead = this.making.get(threadId), work = (async () => {
            await ahead;
            try {
                signal?.throwIfAborted();
                await this.rebuild(threadId, reopening, signal, slow);
                return '';
            }
            catch (error) {
                if (signal?.aborted)
                    return failed('被停下了');
                log.warn('磁盘', `${first.name}：副本没能建回来，登记照旧记着它不能用，再用到它时再试`, error);
                return failed(service.describeError(error).replace(/^Error: /, '').slice(0, 300));
            }
        })();
        this.making.set(threadId, work);
        void work.then(() => { if (this.making.get(threadId) === work)
            this.making.delete(threadId); });
        if (!signal)
            return work;
        // 喊停了马上就走，不等它收尾：它自己会停下、收拾好
        let stop = () => undefined;
        const stopped = new Promise((done) => { stop = () => done(failed('被停下了')); if (signal.aborted)
            stop();
        else
            signal.addEventListener('abort', stop, { once: true }); });
        try {
            return await Promise.race([work, stopped]);
        }
        finally {
            signal.removeEventListener('abort', stop);
        }
    }
    /** 这个项目的副本和写回包占了多少字节；还没量过就没有。 */
    usage(projectId) { return this.used.get(projectId); }
    /** 有分支换了包、或刚写回：稍后照规矩清一遍这个项目的包。 */
    packagesSoon(projectId) {
        if (this.queued.has(projectId))
            return;
        this.queued.add(projectId);
        this.later('清旧的写回包', async () => { this.queued.delete(projectId); await this.packages(projectId); });
    }
    /** 分支的登记要删了：它的包、它的副本在哪记到项目账上，稍后在后台收走。没收成的（正被占着、DSH 这时候关了）照这一笔下次再收，不靠“登记里没有它”。在删登记之前调，自己不抛错。 */
    async threadGone(given) {
        const t = this.service.threads.get(given.id) ?? given;
        try {
            const project = this.service.projects.get(t.projectId);
            if (!project)
                return;
            const left = [...t.diskPackages ?? [], ...t.package ? [t.package] : []].map(p => ({ name: p.name, zipPath: p.zipPath }));
            const copy = t.worktreePath ? { path: t.worktreePath, name: t.name, ...t.branch ? { branch: t.branch } : {}, ...t.sessionId ? { session: t.sessionId } : {} } : undefined;
            if (left.length)
                await this.service.projects.update(project.id, p => ({ ...p, diskLeft: [...(p.diskLeft ?? []).filter(x => !left.some(l => l.name === x.name)), ...left].slice(-LEFT_MAX) }));
            if (copy)
                await this.service.projects.update(project.id, p => ({ ...p, copiesLeft: [...(p.copiesLeft ?? []).filter(x => !same(x.path, copy.path)), copy].slice(-LEFT_MAX) }));
            if (!left.length && !copy)
                return;
            this.later(`收走 ${t.name} 的副本和写回包`, async () => {
                if (copy)
                    await this.dropCopies(project.id, [copy]);
                await this.packages(project.id);
                await this.dropNames(project.id, t.name);
            }, this.settleMs);
        }
        catch (error) {
            log.warn('磁盘', `${t.name}：没能安排收走它的副本和写回包，之后清理时再收`, error);
        }
    }
    /** 整个清一遍：每个项目一天一遍。讨论串没打开的项目跑不了 git，这次只清写回包，等它打开再补。在定时器里调，出错不往外抛。 */
    async sweep(now = Date.now()) {
        if (this.sweeping)
            return;
        this.sweeping = true;
        try {
            // 登记里一个项目都没有：多半是登记这一次没读出来（文件不在了、被清掉了），什么都不清
            if (![...this.service.projects.entries()].length) {
                log.info('磁盘', '登记里一个项目都没有，这次什么都不清');
                return;
            }
            // 登记读成旧的、缺了的时候，还有人要的东西看着都像没人认领：凭“登记里没有”去收的、照登记里写的状态收副本的，这一次都不做
            const odd = this.service.roster.why();
            if (odd && odd !== this.toldOdd)
                log[this.service.roster.memo ? 'warn' : 'info']('磁盘', `${odd}：没人认领的副本、稿子、旧内容这次都不收，已完成分支的副本也不收`);
            this.toldOdd = odd;
            await this.service.roster.note();
            for (const [, project] of [...this.service.projects.entries()])
                await this.sweepProject(project.id, now, !odd).catch(error => log.warn('磁盘', `「${project.name}」这次没清成，下次再试`, error));
            if (!odd)
                await this.service.drafts.sweep(now).catch(error => log.warn('磁盘', '没人认领的稿子这次没清成，下次再试', error));
            await this.service.papers.sweep().catch(error => log.warn('磁盘', '改文档留的旧版这次没清成，下次再试', error));
            await this.service.docImages.sweep().catch(error => log.warn('磁盘', '文档里用不着的图片这次没清成，下次再试', error));
            if (!odd)
                await this.service.bin.expire(now).catch(error => log.warn('磁盘', '「最近删掉的」里过期的这次没清成，下次再试', error));
        }
        catch (error) {
            log.warn('磁盘', '读不到项目登记，这次没清', error);
        }
        finally {
            this.sweeping = false;
        }
    }
    // ---------- 一个项目清一遍 ----------
    /** sure：登记和上一次的名单对得上（roster.ts）。对不上的，凭登记收的几步都跳过，明天再看。 */
    async sweepProject(projectId, now, sure) {
        const service = this.service, project = service.projects.get(projectId);
        if (!project || project.setup)
            return; // 工作仓库还没备好的：里面没有东西可清
        const step = async (doing, fn) => { try {
            await fn();
        }
        catch (error) {
            log.warn('磁盘', `「${project.name}」${doing}这次没做成，下次再试`, error);
        } };
        if (now - Date.parse(project.diskSweptAt ?? '') < SWEEP_EVERY_MS) {
            if (!this.used.has(projectId))
                await step('量占了多少地方', () => this.measure(project));
            return;
        }
        await step('清旧的写回包', () => this.packages(projectId));
        let policy;
        try {
            policy = service.policyFor(project);
        }
        catch {
            // 讨论串没打开，跑不了 git：副本和存下来的样子等它打开再清
            if (!this.used.has(projectId))
                await step('量占了多少地方', () => this.measure(project));
            return;
        }
        const confined = policy;
        // 先记下今天清过了：后面哪一步不成（文件被占着、git 出错）都等明天，不能十分钟就重来一遍
        await service.projects.update(projectId, p => ({ ...p, diskSweptAt: new Date(now).toISOString() }));
        if (sure)
            await step('收已完成分支的副本', () => this.resolved(project, now));
        if (sure)
            await step('收删掉的分支没收成的副本', () => this.retryCopies(projectId));
        if (sure)
            await step('收没有分支在用的副本', () => this.orphans(project, now));
        await step('清没收拾完的', () => this.leftovers(project, confined));
        if (sure)
            await step('清退回用不着的样子', () => service.withProjectLock(projectId, () => this.prunePoints(project, confined, now)));
        await step('清挑文件时挂的名字', () => service.withProjectLock(projectId, () => this.prunePicked(projectId, now)));
        // 清完让 git 自己整理一次（够多了它才真的动）。占着项目的锁做：和插件自己的提交错开。
        // 整理时不许它顺手去掉副本的记录：文件夹不在了的副本，记录留着，重新启用时由 clearWay 去掉再建
        await step('清存了很久的样子', () => service.withProjectLock(projectId, async () => {
            await this.pruneSaved(project, confined, now);
            await service.git(confined, project.workRepo, ['-c', 'gc.worktreePruneExpire=never', 'gc', '--auto', '--quiet'], { timeoutMs: LONG });
        }));
        await step('量占了多少地方', () => this.measure(service.projects.get(projectId) ?? project));
    }
    // ---------- 写回包和备份 ----------
    /** 照规矩清这个项目的写回包和备份：每个分支只留手上这一版，和写回过、还能撤销的那一版；删掉的分支一个不留。清掉了包，挑文件时挂的名字也跟着看一遍。 */
    async packages(projectId) {
        const service = this.service;
        await service.withProjectLock(projectId, async () => {
            let dropped = false;
            for (const t of service.threadsOf(projectId)) {
                const project = service.projects.get(projectId), list = t.diskPackages ?? [];
                // 正在出包的先不碰，等它出完
                if (!project || !list.length || t.status === 'packaging')
                    continue;
                try {
                    const now = t.package, written = Boolean(now?.landed && !now.undone);
                    // 手上这一版写回了，以前那一版的备份就用不着了；不然留着最近写回的那一版，撤销还要用
                    const keep = written ? undefined : [...list].reverse().find(p => p.undoable);
                    const done = [];
                    for (const p of list) {
                        if (p === keep)
                            continue;
                        if (p.name === now?.name || await this.dropPackage(project, p, written && p.undoable ? `${t.name} 又写回了新的一版` : `${t.name} 出了新的一版`))
                            done.push(p.name);
                    }
                    if (done.length)
                        await service.updateThread(t.id, cur => { const left = (cur.diskPackages ?? []).filter(p => !done.includes(p.name)); return { ...cur, diskPackages: left.length ? left : undefined }; });
                    dropped ||= done.length > 0;
                }
                catch (error) {
                    log.warn('磁盘', `${t.name}：旧的写回包这次没清成，下次再试`, error);
                }
            }
            const project = service.projects.get(projectId), done = [];
            for (const p of project?.diskLeft ?? [])
                if (await this.dropPackage(project, p, '分支已删除'))
                    done.push(p.name);
            if (done.length)
                await service.projects.update(projectId, cur => { const left = (cur.diskLeft ?? []).filter(p => !done.includes(p.name)); return { ...cur, diskLeft: left.length ? left : undefined }; });
            // 有包被顶掉、有分支删了：它们挑文件时挂的名字也用不着了。没清掉什么就不去查（查一次要跑一条 git）
            if (dropped || done.length)
                await this.prunePicked(projectId).catch(error => log.warn('磁盘', '挑文件时挂的名字这次没清成，下次再试', error));
        });
    }
    /** 用户删掉了这个分支：给它挂的名字（退回用的、挑文件时的）这就去掉，不留给每天的清理去猜。讨论串没打开、没去成的，放满 30 天再清。 */
    async dropNames(projectId, name) {
        const service = this.service, project = service.projects.get(projectId);
        if (!project || service.threadsOf(projectId).some(t => t.name === name))
            return;
        let policy;
        try {
            policy = service.policyFor(project);
        }
        catch {
            return;
        }
        await service.withProjectLock(projectId, async () => {
            const mine = (await this.refs(project, policy, POINTS + name + '/', PICKED + name)).slice(0, POINTS_MAX + 2);
            for (const r of mine)
                await service.git(policy, project.workRepo, ['update-ref', '-d', r.ref, r.at], { allowedExitCodes: [0, 1, 128] });
        });
    }
    /** 挂着的这几类名字：叫什么、指着哪个提交、那个提交是什么时候的（毫秒）。 */
    async refs(project, policy, ...under) {
        const listed = (await this.service.git(policy, project.workRepo, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(creatordate:unix)', ...under])).stdout;
        return listed.split('\n').map(line => line.trim().split('\t')).filter(x => x.length === 3 && under.some(u => x[0].startsWith(u))).map(([ref, at, made]) => ({ ref: ref, at: at, made: Number(made) * 1000 }));
    }
    /**
     * 登记里没有人认的一个名字，现在能不能去掉。登记可能是旧的，所以再照盘上看：
     *  · 登记里还有这个分支：这个提交比它最近一次动静早，才说明登记知道它、是真的不用了；更新的，登记多半退回过，先留着；
     *  · 登记里没有这个分支：他删掉的当场就去掉了（dropNames），剩下的放满 30 天再说。它的副本文件夹还在，就说明不是他删的（删分支会把文件夹收走），一直留着。
     */
    letGo(project, name, made, now) {
        const t = this.service.threadsOf(project.id).find(x => x.name === name);
        if (t && made <= Date.parse(t.updatedAt))
            return true;
        return now - made > SAVED_KEEP_MS && (Boolean(t) || !existsSync(join(project.workRepo, '.agents', 'worktrees', 'thread', name)));
    }
    /**
     * 写回前挑文件时挂的名字（refs/tercet-dsh/picked/<分支>）：只留还有分支认的，也就是那个分支手上这一版就是照它挑出来的，或者它指的提交还等着合进那个分支的副本。
     * 别的去掉（还要过 letGo 那一关）：挑的那一版没写就被新的一版顶掉了、照挑的出包时没做完留下的。一次最多清 PRUNE_MAX 个。要在项目锁里调（挑文件也在这把锁里挂名字）。
     * 讨论串没打开时跑不了 git，这次不清，等每天那一遍。
     */
    async prunePicked(projectId, now = Date.now()) {
        const service = this.service, project = service.projects.get(projectId);
        if (!project || service.roster.why())
            return; // 登记对不上：分不清还有没有分支认，不清
        let policy;
        try {
            policy = service.policyFor(project);
        }
        catch {
            return;
        }
        const threads = service.threadsOf(projectId), wanted = (ref, at) => threads.some(t => ref === PICKED + t.name && (t.package?.pickedFrom?.join === at || Boolean(t.toMerge?.some(m => m.commit === at))));
        const loose = (await this.refs(project, policy, PICKED)).filter(r => !wanted(r.ref, r.at) && this.letGo(project, r.ref.slice(PICKED.length), r.made, now)).slice(0, PRUNE_MAX);
        const gone = [];
        // 带着刚看到的值去删：这一下正好又挑了一回、换了新的，git 不会删
        for (const { ref, at } of loose)
            if ((await service.git(policy, project.workRepo, ['update-ref', '-d', ref, at], { allowedExitCodes: [0, 1, 128] })).exitCode === 0)
                gone.push(ref.slice(PICKED.length));
        if (gone.length)
            log.info('磁盘', `「${project.name}」去掉了 ${gone.length} 个挑文件时挂的、已经用不着的名字`, { 去掉的: gone });
    }
    /** 清掉一个包：压缩包、解开的文件夹直接删（内容都在 git 里），写回时的备份放进回收站。返回这个包还用不用再管：有没清掉的就留在账上，下次再清。 */
    async dropPackage(project, p, why) {
        const no = this.packageRefusal(project, p);
        if (no) {
            log.warn('磁盘', `没有清写回包 ${p.name}：${no}（什么都没删）`, undefined, { 记下的位置: p.zipPath });
            return true;
        }
        const dir = dirname(p.zipPath), zip = join(dir, p.name + '.zip'), folder = join(dir, p.name), backup = join(dir, 'tercet-dsh-backup', p.name);
        // 放包的文件夹现在不在（移动硬盘、网盘没连上）：先记着，等它回来再清
        if (!existsSync(dir))
            return false;
        const freed = {};
        let all = true, bytes = 0;
        const take = async (label, path, want, remove, note = '') => {
            const is = kindOf(path);
            if (!is)
                return;
            if (is !== want || this.touchesLive(realish(path))) {
                log.warn('磁盘', `${p.name} 的${label}不是插件放的样子，没动`, undefined, { 路径: path });
                return;
            }
            const size = await sizeOf(path);
            try {
                await remove();
                freed[label] = mb(size) + note;
                bytes += size;
            }
            catch (error) {
                all = false;
                log.warn('磁盘', `${p.name} 的${label}这次没清掉（多半正被别的程序开着），下次再清`, error, { 路径: path });
            }
        };
        await take('压缩包', zip, 'file', () => rm(zip, { force: true, maxRetries: 2, retryDelay: 100 }));
        // 解开的包里一定有 manifest.json；没有的（又不是空的）不是插件解出来的，不动
        if (kindOf(folder) === 'dir' && kindOf(join(folder, 'manifest.json')) !== 'file' && readdirSync(folder).length)
            log.warn('磁盘', `${p.name}：同名的文件夹不像是解开的写回包，没动`, undefined, { 路径: folder });
        // 他往里面放过自己的文件、改过里面的：那就是他的了，整个留着，不再管它
        else if (kindOf(folder) === 'dir' && await this.his(p, folder)) { /* 日志在 his 里写了 */ }
        else
            await take('解开的文件夹', folder, 'dir', async () => {
                // manifest.json 留到最后删：删到一半被打断，下次还认得出这是自己的
                for (const name of readdirSync(folder))
                    if (name !== 'manifest.json')
                        await rm(join(folder, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
                await rm(join(folder, 'manifest.json'), { force: true });
                rmdirSync(folder);
            });
        await take('写回时的备份', backup, 'dir', () => this.service.recyclePath(backup), '，在回收站里');
        if (bytes || Object.keys(freed).length) {
            log.info('磁盘', `清掉了写回包 ${p.name}（${why}）`, freed);
            this.shrink(project.id, 'packages', bytes);
        }
        return all;
    }
    /** 解开的这个包里有没有用户自己的东西（evidence.ts 的 strangersIn）；看不清的也算有。上次清到一半的（清单还在、别的没了）不算。 */
    async his(p, folder) {
        if (!readdirSync(folder).length)
            return false;
        let odd;
        try {
            odd = await strangersIn(folder);
        }
        catch (error) {
            log.warn('磁盘', `${p.name}：解开的文件夹看不清里面有什么，没动`, error, { 路径: folder });
            return true;
        }
        if (odd.length)
            log.info('磁盘', `${p.name}：解开的文件夹里有后来放进去、改过的文件，没有删`, { 路径: folder, 是这几个: odd.slice(0, 10) });
        return odd.length > 0;
    }
    /** 这个包能不能清。能清返回空，不能返回原因：名字和位置要对得上，而且就在这个项目放写回包的两个地方之一。 */
    packageRefusal(project, p) {
        if (typeof p.name !== 'string' || typeof p.zipPath !== 'string' || !p.name.trim() || /[\\/:*?"<>|]/.test(p.name) || /^\.+$/.test(p.name))
            return '包的名字不对';
        if (!same(resolve(p.zipPath), join(resolve(dirname(p.zipPath)), p.name + '.zip')))
            return '记下的位置和包的名字对不上';
        const dir = realish(dirname(p.zipPath));
        const homes = [project.downloadsDir, join(dshHome(), 'tercet-dsh-packages', project.id)].filter(Boolean).map(d => realish(d));
        if (!homes.some(h => same(h, dir)))
            return '不在这个项目放写回包的文件夹里';
        return '';
    }
    // ---------- 副本 ----------
    /** 没有分支认领的副本：以前的版本删分支时留下的、建到一半的，或者登记里少了的。名字和登记里某个分支一样的不算（可能正在建），记着是用户删掉的也不算（copiesLeft）。 */
    unclaimed(project, now) {
        const pool = this.pool(project);
        if (!pool)
            return [];
        const home = join(pool, 'thread'), mine = new Set(this.service.threadsOf(project.id).map(t => t.name.toLowerCase())), out = [];
        const used = new Set([...[...this.service.threads.entries()].flatMap(([, t]) => t.worktreePath ?? []), ...(project.copiesLeft ?? []).map(x => x.path)].map(p => realish(p).toLowerCase()));
        for (const e of existsSync(home) ? readdirSync(home, { withFileTypes: true }) : []) {
            const path = join(home, e.name);
            if (!e.isDirectory() || mine.has(e.name.toLowerCase()) || used.has(realish(path).toLowerCase()))
                continue;
            try {
                if (now - lstatSync(path).mtimeMs >= ORPHAN_GRACE_MS)
                    out.push({ path, name: e.name });
            }
            catch { /* 刚好没了 */ }
        }
        return out;
    }
    async orphans(project, now) { for (const x of this.unclaimed(project, now))
        await this.release(project.id, { ...x, why: '没有分支在用它', loose: true }); }
    /** 用户删掉的分支的副本（threadGone 记下的）：收走了的从账上划掉，没收成的留着下次再收。 */
    async dropCopies(projectId, copies) {
        const done = [];
        for (const x of copies)
            if (await this.release(projectId, { ...x, why: '分支已删除' }))
                done.push(x.path);
        await this.strike(projectId, done);
    }
    /** 每天再收一次上次没收成的。登记里又有分支指着的，是当时没删成（存储出错），不算用户删掉了：划掉。这一条只在这里看：删的那一会儿登记还没删完，在 threadGone 那边看就会划错。 */
    async retryCopies(projectId) {
        const left = this.service.projects.get(projectId)?.copiesLeft ?? [], kept = left.filter(x => this.ownerOf(x.path));
        await this.strike(projectId, kept.map(x => x.path));
        await this.dropCopies(projectId, left.filter(x => !kept.includes(x)));
    }
    async strike(projectId, paths) {
        if (paths.length && this.service.projects.get(projectId))
            await this.service.projects.update(projectId, ({ copiesLeft, ...p }) => { const left = (copiesLeft ?? []).filter(x => !paths.includes(x.path)); return { ...p, ...left.length ? { copiesLeft: left } : {} }; });
    }
    /** 上次没收拾完的：没建完的副本、挪开了还没再看一眼的、看过了没删干净的、出包时留下的临时文件。 */
    async leftovers(project, policy) {
        const pool = this.pool(project);
        if (!pool)
            return;
        const inside = (home) => existsSync(join(pool, home)) ? readdirSync(join(pool, home), { withFileTypes: true }).filter(e => !e.isSymbolicLink()).map(e => join(pool, home, e.name)).filter(path => isInside(join(pool, home), realish(path))) : [];
        // 这几个文件夹都只在项目锁里动：拿着锁的时候还在里面的，都是以前失败、被关掉留下的（DSH 正建着的除外）
        await this.service.withProjectLock(project.id, async () => {
            for (const path of this.halfMade(project))
                if (![...this.building].some(b => same(realish(b), realish(path))))
                    await this.scrap(project, policy, path);
            for (const path of inside(ASIDE)) {
                // 登记里找不到它的分支、也没记着是他删掉的：登记可能是旧的，照没人认领的办
                const name = basename(path).replace(/-\d+$/, ''), t = this.service.threadsOf(project.id).find(x => x.name === name), his = this.service.projects.get(project.id)?.copiesLeft?.some(x => x.name === name);
                try {
                    await this.rescue(project, policy, { path, name, why: '', branch: t?.branch, ...t ? { thread: t.id } : his ? {} : { loose: true } }, path);
                    await shift(path, join(pool, RELEASED, basename(path)));
                }
                catch (error) {
                    log.warn('磁盘', `${name}：上次挪开的副本这次没看成，先留着，下次清理再看`, error, { 路径: path });
                }
            }
            for (const path of inside('_packages'))
                await this.erase(path, '出包时留下的临时文件');
        });
        // 看过了的：里面的东西都已经在 git 里了
        for (const path of inside(RELEASED))
            await this.erase(path, '上次收走的副本没删干净');
    }
    /** 收走一个副本：没进 git 的先存进去（被忽略的文件不存），再整个挪开、删掉。收不了（登记里还有分支在用、正被占着、存不进去、认不准是自己的）就原样留着，返回 false。 */
    release(projectId, copy) {
        return this.releaseNow(projectId, copy).catch(error => { log.warn('磁盘', `${copy.name}：副本这次没收成，原样留着，下次再试`, error, { 路径: copy.path }); return false; });
    }
    async releaseNow(projectId, copy) {
        const service = this.service;
        if (!existsSync(copy.path))
            return true;
        // 在锁外面量：大的副本要量好几秒，不能让别的分支等着
        const bytes = await sizeOf(copy.path);
        let trash = '';
        const released = await service.withProjectLock(projectId, async () => {
            const project = service.projects.get(projectId);
            if (!project || !existsSync(copy.path))
                return false;
            // 登记里还有分支指着它（登记没删成，或者正好有分支用上了）：不收，不然就成了登记着副本、副本却没了的坏分支
            const owner = this.ownerOf(copy.path);
            if (owner) {
                log.warn('磁盘', `没有收 ${copy.name} 的副本：登记里的分支 ${owner} 还在用它（什么都没删）`, undefined, { 路径: copy.path });
                return false;
            }
            if (copy.session && (service.ctx.agents.get(copy.session)?.status === 'running' || service.kids.under(copy.session).length)) {
                log.info('磁盘', `${copy.name}：它的进程还没停下，副本之后清理时再收`);
                return false;
            }
            const no = this.copyRefusal(project, copy.path) || this.lockOf(project.workRepo, copy.path);
            if (no) {
                log.warn('磁盘', `没有收 ${copy.name} 的副本：${no}（什么都没删）`, undefined, { 路径: copy.path });
                return false;
            }
            let policy;
            try {
                policy = service.policyFor(project);
            }
            catch {
                log.info('磁盘', `${copy.name}：讨论串没打开，副本等它打开以后再收`);
                return false;
            }
            // 收走以后留着的空文件夹（它的分支现在删了）：里面什么都没有，直接去掉
            if (hollow(copy.path)) {
                rmdirSync(copy.path);
                await this.unregister(project, policy, copy);
                return true;
            }
            const saved = await this.save(project, policy, copy);
            if (!saved)
                return false;
            // 没人认领的：登记可能只是读旧了、读缺了。没提交的已经存进 git；git 管不到的（被忽略的）还有，就留在原处，放多久都不删
            const stray = copy.loose ? await this.strays(project, policy, copy, Boolean(saved.doubt)) : [];
            if (stray.length) {
                log.info('磁盘', `没有收 ${copy.name} 的副本：登记里没有分支认领它，里面又有 git 管不到的文件，留在原处`, { 路径: copy.path, 大小: mb(bytes), 前几个: stray.slice(0, 5) });
                return false;
            }
            // 不完整的（doubt）没有替它提交：整个挪走，它的 git 分支上没有的另存一份。挪之前再看一眼：存的这几秒里也不能有分支用上它
            const gone = await this.takeAway(project, policy, copy, !saved.doubt, () => !this.ownerOf(copy.path));
            if (!gone)
                return false;
            trash = gone.trash;
            await this.unregister(project, policy, copy);
            log.info('磁盘', `收走了 ${copy.name} 的副本（${copy.why}）`, { 路径: copy.path, 大小: mb(bytes), 没提交的改动: saved.doubt ? `副本不完整（${saved.doubt}），没有替它提交` : saved.how, ...gone.kept ? { 它的分支上没有的东西: `另存成了 ${gone.kept}` } : {} });
            return true;
        });
        if (trash)
            await this.erase(trash);
        if (released)
            this.shrink(projectId, 'copies', bytes);
        return released;
    }
    /** 登记里哪个分支指着这个副本（按真实路径比）；没有就是空的。 */
    ownerOf(path) {
        const real = realish(path);
        for (const [, t] of this.service.threads.entries())
            if (t.worktreePath && same(realish(t.worktreePath), real))
                return t.name;
        return '';
    }
    /**
     * 把副本挪走，返回挪到了哪（trash，只等着删；空的是留给下次清理了）和另存成了什么（kept）。没挪成返回空的，副本原样在原处。
     * 分支还在的（copy.thread）只挪里面的东西，文件夹自己留在原地（clear）：分支写它的权限记在这个文件夹上。没有分支的整个挪走。
     * sure：刚存好、核对过是完整的。存好到挪走的那一会儿里别的程序还可能往里写，所以挪走以后再看一眼，还干净才算；
     * 不干净的，和本来就不完整的一样：它的 git 分支上没有的东西另存一份（rescue）。存不下来就挪回原处，什么都不删。
     * 还没看完 DSH 就被关掉了：文件夹留在 _aside 里，下一次清理时先看再删（leftovers）。still：每次动手挪之前再看一眼还该不该挪。
     */
    async takeAway(project, policy, copy, sure, still) {
        const bin = join(project.workRepo, '.agents', 'worktrees'), aside = join(bin, ASIDE, `${copy.name}-${Date.now()}`), trash = join(bin, RELEASED, basename(aside));
        const admin = this.adminOf(project.workRepo, copy.path);
        const stays = Boolean(copy.thread);
        try {
            if (!await (stays ? clear(copy.path, aside, still) : shift(copy.path, aside, still)))
                return undefined;
        }
        catch (error) {
            log.warn('磁盘', `${copy.name}：副本里有文件正被别的程序开着，这次没收，下次再试`, error, { 路径: copy.path });
            return undefined;
        }
        let kept = '';
        try {
            if (!sure || await this.unsaved(policy, admin, aside))
                kept = await this.rescue(project, policy, copy, aside);
        }
        catch (error) {
            log.warn('磁盘', `${copy.name}：副本里有东西存不下来，挪回原处，这次没收`, error, { 路径: copy.path });
            const put = stays ? hollow(copy.path) && await clear(aside, copy.path).then(() => { rmdirSync(aside); return true; }, () => false) : await shift(aside, copy.path, () => !existsSync(copy.path));
            if (!put)
                throw new UserFacingError(`原来的位置上又有了东西，挪开的副本先放在 ${aside}`);
            return undefined;
        }
        return { trash: await shift(aside, trash).then(() => trash, () => ''), kept };
    }
    /** 一个挪开了的副本里，它的 git 分支上没有的东西另存一份，返回存成了什么，没有就是空的。登记还在的分支记上一笔（savedAside），下次开工时照平时那样告诉它去哪里取。 */
    async rescue(project, policy, copy, at) {
        const kept = await this.keepExtras(project, policy, copy, at);
        if (kept && copy.thread)
            await this.service.threads.update(copy.thread, cur => ({ ...cur, savedAside: kept.commit }));
        return kept?.ref ?? '';
    }
    /**
     * 工作仓库里一个副本的登记去掉，它的文件夹这时已经不在那里了。去不掉只记一行：再用到它时还会再来一遍（clearWay）。
     * git worktree add 被杀在半路的，git 自己那把“正在建”的锁还在，照 git 的说明要写两个 --force 才去得掉。用户自己上的锁不解（lockOf）。
     * 杀得更早的，管理目录里连 HEAD 都还没有，git 自己都不认：那半截直接删掉，不然以后会把它认成是这个副本。
     */
    async unregister(project, policy, copy) {
        const repo = project.workRepo;
        try {
            // 杀得最早的只来得及上锁，连副本在哪都没写：管理目录的名字就是文件夹的名字
            const early = join(repo, '.git', 'worktrees', basename(copy.path));
            if (existsSync(early) && stub(early) && !existsSync(join(early, 'gitdir')))
                rmSync(early, { recursive: true, force: true });
            const admin = this.adminOf(repo, copy.path);
            if (!admin || this.lockOf(repo, copy.path))
                return;
            // 文件夹还在、里面的 .git 没了（收走时留下的空文件夹）：git 不认它是副本，不肯 remove。它的登记就是 admin 这一个目录，直接去掉（git worktree prune 做的也是这件事），文件夹不碰
            if (!stub(admin) && existsSync(copy.path) && kindOf(join(copy.path, '.git')) !== 'file')
                rmSync(admin, { recursive: true, force: true });
            else if (!stub(admin))
                await this.service.git(policy, repo, ['worktree', 'remove', '--force', ...existsSync(join(admin, 'locked')) ? ['--force'] : [], '--', copy.path]);
            for (const r of this.registry(repo))
                if (same(realish(r.path), realish(copy.path)) && stub(r.admin))
                    rmSync(r.admin, { recursive: true, force: true });
        }
        catch (error) {
            log.warn('磁盘', `${copy.name}：工作仓库里它的登记没去掉，再用到它时再去`, error);
        }
    }
    /** 这个副本在 git 里被用户上了锁（git worktree lock）没有：上了就返回怎么说，没有是空的。git 建副本时自己上的那一把（理由固定是 initializing，建完就去掉）不算。 */
    lockOf(repo, path) {
        const admin = this.adminOf(repo, path);
        let why;
        try {
            if (admin)
                why = readFileSync(join(admin, 'locked'), 'utf8').trim();
        }
        catch { /* 没有锁 */ }
        return why === undefined || why === GIT_OWN_LOCK ? '' : `它在 git 里上了锁（git worktree lock${why ? '，写的理由是：' + why.slice(0, 100) : ''}）`;
    }
    // ---------- 已完成分支的副本：收走，再用到时建回来 ----------
    /** 已完成、歇着的分支：副本收走，改动留在它的 git 分支里。这个 DSH 没有“建回来”的接口时一个都不收。 */
    async resolved(project, now) {
        if (!this.rebuilder()) {
            if (!this.toldNoRebuild) {
                this.toldNoRebuild = true;
                log.warn('磁盘', '这个 DSH 没有把副本建回来的接口（worktrees.restore），已完成分支的副本先都留着');
            }
            return;
        }
        for (const t of this.service.threadsOf(project.id)) {
            if (!this.resting(t, project, now) || !existsSync(t.worktreePath))
                continue;
            await this.releaseDone(project.id, t.id, now).catch(error => log.warn('磁盘', `${t.name}：副本这次没收成，下次再试`, error, { 路径: t.worktreePath }));
        }
    }
    /**
     * 这个分支的副本现在能不能收。只有这一份规矩，收之前看三遍（挑的时候、进了项目的锁、在登记里记“收走了”的那一下）。
     * 要已完成满一天，项目没暂停、没归档（讨论串在 DSH 里归档着的也算），而且没有一样东西说它的副本正用着、还要用；拿不准的一律不收。
     * 写回过、还能撤销的不挡着：撤销只动工作仓库里的提交和项目文件夹，用不着副本（delivery.ts 的 undoneLocked、restoreWork）。
     */
    resting(t, project, now) {
        const service = this.service, agent = service.liveAgent(t), reviewer = t.reviewedBy ? service.threads.get(t.reviewedBy) : undefined;
        const waiting = agent?.inbox?.nextTurn?.length;
        return t.status === 'resolved' && now - Date.parse(t.updatedAt) >= RESOLVED_KEEP_MS
            // 项目没暂停、没归档，讨论串也没在 DSH 里归档着
            && !project.paused && !project.archived && !service.coordinatorArchived(project)
            // 建回来要用的几样都记着
            && Boolean(t.worktreePath && t.branch && t.baseCommit && t.repositoryRoot)
            // 正干着（它的帮手也算）、有话排着等它、等着插件到点叫它
            && !service.inUse(t) && !waiting && !t.pickUp?.midTurn && !t.pickUp?.cutOff && t.pickUp?.retryAt === undefined
            // 换基线换到一半、还有没合进副本的基线、撤销了还没算回来、插件替它合进来的还没出成包、插件正替它合着
            && !t.moving && !t.toMerge?.length && !t.package?.undone && !t.mergedAhead && !Delivery.merging(t)
            // 准备命令正跑着、跑到一半被打断还没收拾好（只是还没准备过的照收）。登记里已经记着收走了的不用看：那是上次收到一半的
            && (Boolean(t.copyAway?.head) || !service.prep.midway(t))
            // 审查它的那个分支还没交结论
            && !(reviewer && (service.liveAgent(reviewer)?.status === 'running' || (!reviewer.report && !['resolved', 'failed', 'reported'].includes(reviewer.status))))
            // 主线同步到一半
            && !service.syncBroken(project);
    }
    /** “登记里还有分支指着的副本不收”唯一的例外是已完成的那个分支自己的副本：指着它的只能是它一个。还有别的分支也指着，照 ownerOf 的规矩不收。 */
    onlyOwner(path, threadId) {
        const real = realish(path);
        for (const [, t] of this.service.threads.entries())
            if (t.id !== threadId && t.worktreePath && same(realish(t.worktreePath), real))
                return false;
        return true;
    }
    /**
     * 收走一个已完成分支的副本。先从盘上核对它真的歇着（changedSince）：登记里标成已完成以后，副本里又有人写过文件，就是登记退回了旧的，不收。顺序不能换：
     *  ① 进了项目的锁再照 resting 看一遍；
     *  ② 没提交的替它提交（save）：副本得是完整的、正停在它自己的分支上，不然一个提交都不做，也不收；
     *  ③ 核对（exact）：和它的 git 分支一个样、git 什么都看不出来，才说明里面的东西全在 git 里了；
     *  ④ 在登记里记下“收走了”（copyAway）。记的那一下再照 resting 看一遍：这中间它被重新启用了，就不收；
     *  ⑤ 记上以后才挪文件夹，挪走以后再看一眼（takeAway）。没挪成就把那一笔划掉，副本原样留着。
     * 在哪一步 DSH 被关掉都不要紧：④ 之前登记没动，副本照常用；④ 之后登记说“收走了”，原处的文件夹再用之前会先核对（clearWay）。
     * 登记里已经记着、文件夹却还在的（上次停在 ④ 之后）：核对得上就接着挪走，核对不上的不能算它的副本（discard）。
     */
    async releaseDone(projectId, threadId, now) {
        const service = this.service, path = service.threads.get(threadId)?.worktreePath;
        // 已经收过、只剩空文件夹的：不用再进项目的锁看一遍
        if (!path || hollow(path))
            return false;
        this.leaving.add(threadId);
        try {
            // 在锁外面看、在锁外面量：大的副本要好几秒，不能让别的分支等着
            const was = service.threads.get(threadId), later = await changedSince(path, Date.parse(was.updatedAt));
            if (later) {
                log.info('磁盘', `${was.name}：标成已完成以后，副本里又有人写过文件，不收（登记可能是旧的）`, { 路径: path, 头一个: later });
                return false;
            }
            const bytes = await sizeOf(path);
            let trash = '';
            const released = await service.withProjectLock(projectId, async () => {
                const project = service.projects.get(projectId), t = service.threads.get(threadId);
                if (!project || !t || t.worktreePath !== path || this.making.has(threadId) || !this.resting(t, project, now) || !existsSync(path) || hollow(path))
                    return false;
                const copy = { path, name: t.name, why: '已完成满一天，再用到它时会建回来', branch: t.branch, thread: t.id };
                if (!this.onlyOwner(path, threadId)) {
                    log.warn('磁盘', `没有收 ${t.name} 的副本：登记里还有别的分支也指着它（什么都没删）`, undefined, { 路径: path });
                    return false;
                }
                const no = this.copyRefusal(project, path) || this.lockOf(project.workRepo, path);
                if (no) {
                    log.warn('磁盘', `没有收 ${t.name} 的副本：${no}（什么都没删）`, undefined, { 路径: path });
                    return false;
                }
                let policy;
                try {
                    policy = service.policyFor(project);
                }
                catch {
                    log.info('磁盘', `${t.name}：讨论串没打开，副本等它打开以后再收`);
                    return false;
                }
                let head = '', how = '没有';
                if (t.copyAway?.head) {
                    head = await this.exact(project, policy, path, t.branch);
                    if (!head) {
                        await this.discard(project, policy, t);
                        return true;
                    }
                }
                else {
                    const saved = await this.save(project, policy, copy, t.branch);
                    if (!saved)
                        return false;
                    if (saved.doubt) {
                        log.info('磁盘', `${t.name}：副本不完整（${saved.doubt}），没有替它提交，也不收；重新启用它时照它的 git 分支重建`, { 路径: path });
                        return false;
                    }
                    how = saved.how;
                    head = await this.exact(project, policy, path, t.branch);
                    if (!head) {
                        log.info('磁盘', `${t.name}：副本里还有 git 没收下的东西，或者和它的 git 分支对不上，先不收`, { 路径: path });
                        return false;
                    }
                }
                let mine = false;
                await service.threads.update(threadId, (cur) => {
                    const p = service.projects.get(projectId);
                    mine = Boolean(p) && cur.worktreePath === path && this.resting(cur, p, now);
                    return mine && !cur.copyAway?.head ? { ...cur, copyAway: { head } } : cur;
                });
                if (!mine)
                    return false;
                const gone = await this.takeAway(project, policy, copy, true);
                if (!gone) {
                    // 没挪成：副本原样在原处，是刚核对过的，那一笔划掉
                    await service.threads.update(threadId, here);
                    return false;
                }
                trash = gone.trash;
                await this.unregister(project, policy, copy);
                log.info('磁盘', `收走了 ${t.name} 的副本（${copy.why}）`, { 路径: path, 大小: mb(bytes), 没提交的改动: how, 它的分支停在: head, ...gone.kept ? { 挪走前刚写进来的: `另存成了 ${gone.kept}` } : {} });
                return true;
            });
            if (trash)
                await this.erase(trash);
            if (released)
                this.shrink(projectId, 'copies', bytes);
            return released;
        }
        finally {
            this.leaving.delete(threadId);
        }
    }
    /** DSH 把副本建回来的接口；这个 DSH 没有，或者 Change requests & worktrees 没打开，就是空的。 */
    rebuilder() {
        try {
            const worktrees = this.service.ctx.get('worktrees');
            return typeof worktrees?.restore === 'function' ? worktrees : undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * bringBack 做的事。做不成往外抛（原因是写给用户看的），登记里那一笔留着，下次再来一遍。顺序不能换：
     *  ① 占着项目的锁看一眼、收拾好（clearWay）：副本好好的就到此为止；要重建的，先在登记里记下“不能用”，再把原处不完整的、以前没建完的挪走；
     *  ② 原处留着空文件夹的（收走时留的，平常都是这样）：在里面原地放回（fill），到此为止。文件夹自己也不在了的才往下走：
     *     让 DSH 照它的 git 分支建（worktrees.restore），建在 _new 里，不建在原来的位置上：建到一半被关掉，原来的位置上什么都没有，
     *     换回哪个旧版来看都不会把半个副本当成好的。这一步慢，而且碰不到别的分支，所以不占项目的锁；最多等 makeMs，叫它的那一方喊停就停；
     *  ③ 再占着锁：核对过（exact）是完整的，整个挪到原来的位置（一下子的事），改好工作仓库里的登记，最后才划掉那一笔。
     * 在哪一步 DSH 被关掉都不要紧：登记里那一笔还在，原处的文件夹（要么没有，要么是完整的）再用之前会先核对；_new 里剩下的下次用它时、每天清理时收拾掉（scrap）。
     */
    async rebuild(threadId, reopening, signal, slow) {
        const service = this.service, t = service.threads.get(threadId), path = t?.worktreePath;
        if (!t || !path)
            return;
        const project = service.projects.get(t.projectId);
        if (!project)
            throw new UserFacingError('找不到这个分支所属的项目');
        // 讨论串没打开就先请回来：在这个项目里跑 git 要用它的权限
        const agent = service.liveAgent(t), parent = agent && service.coordinatorSession(project) ? agent : await bounded(this.makeMs, 0, signal, () => service.coordinatorAgent(project));
        const dsh = await service.withProjectLock(project.id, () => { signal?.throwIfAborted(); return this.clearWay(project, threadId, reopening); });
        if (!dsh)
            return;
        signal?.throwIfAborted();
        try {
            slow?.();
        }
        catch (error) {
            log.warn('磁盘', '建副本要一会儿，没能先回用户一句', error);
        }
        if (hollow(path))
            return this.fill(project, t, signal);
        const at = join(dirname(dirname(path)), MAKING, `${t.name}-${Date.now()}`), branch = t.branch;
        let placed = false, job;
        this.building.add(at);
        try {
            const made = await bounded(this.makeMs, this.graceMs, signal, (stop) => {
                const going = Promise.resolve(dsh.restore(agent ?? parent, { path: at, branch, baseCommit: t.baseCommit, repositoryRoot: t.repositoryRoot }, stop));
                job = going;
                return going;
            });
            await service.withProjectLock(project.id, async () => {
                const policy = service.policyFor(project);
                if (made?.branchRecreated) {
                    // 它的 git 分支刚刚没了，DSH 从起点另开了一个同名的：不是原来那个，不能留着让下一次当成是它
                    await service.git(policy, project.workRepo, ['update-ref', '-d', `refs/heads/${branch}`, t.baseCommit]);
                    throw new UserFacingError(`它的 git 分支 ${branch} 是从起点另建的，和原来的不是一个`);
                }
                if (!await this.exact(project, policy, at, branch))
                    throw new UserFacingError('建回来的副本和它的 git 分支对不上，可能没建完');
                if (existsSync(path))
                    throw new UserFacingError('原来的位置上又有了东西，没有把建好的副本放回去');
                // 刚写出来的文件常常正被杀毒软件看着，多试几次
                placed = await shift(at, path, () => { const cur = service.threads.get(threadId); return Boolean(cur?.copyAway) && cur.worktreePath === path; }, 10);
                if (!placed)
                    throw new UserFacingError('建的时候这个分支删掉了，或者登记变了');
                // 挪过的副本要告诉 git 一声（git worktree repair）。它顺便看别的副本，别的有毛病也会报错，所以只看自己的改好没有
                await service.git(policy, project.workRepo, ['worktree', 'repair', '--', path], { allowedExitCodes: [0, 1] });
                if (!this.adminOf(project.workRepo, path))
                    throw new UserFacingError('建好的副本放回去了，工作仓库里的登记没能跟着改');
                await this.back(t, '照它的 git 分支建回来，核对过了。文件夹是新的：这一次 DSH 运行里分支要是写不进去，完全退出 DSH 再打开就好');
            });
        }
        finally {
            // 不等它了以后，DSH 还可能在那里写：它真的收场了才从名单上拿掉、收拾掉。一直不收场的，名单上留到 DSH 重开，那时每天的清理会收拾
            void Promise.resolve(job).then(() => undefined, () => undefined).then(() => {
                this.building.delete(at);
                if (!placed)
                    this.later('收拾没用上的副本', () => service.withProjectLock(project.id, () => this.scrap(project, service.policyFor(project), at)));
            });
        }
    }
    /**
     * 原处留着的空文件夹里，照它的 git 分支把文件原地放回去（git worktree add 认空文件夹）。文件是在这个文件夹里新写出来的，分支写它的权限跟着就有。
     * 慢，所以不占项目的锁；核对和划掉登记里那一笔在锁里。放到一半被关掉、对不上：那一笔还在，下次用它之前照样核对、清空、重放（clearWay）。
     */
    async fill(project, t, signal) {
        const service = this.service, path = t.worktreePath, branch = t.branch;
        await bounded(this.makeMs, this.graceMs, signal, async (stop) => {
            const policy = service.policyFor(project), how = { timeoutMs: this.makeMs, signal: stop };
            // 登记和放文件分两步：git worktree add 自己放文件放到一半出错，会把整个文件夹（连同上面的权限）一起删掉
            await service.git(policy, project.workRepo, ['worktree', 'add', '--no-checkout', '--', path, branch], how);
            await service.git(policy, path, [`--git-dir=${this.adminOf(project.workRepo, path)}`, `--work-tree=${path}`, 'reset', '--hard', '-q', '--no-recurse-submodules', 'HEAD'], how);
        });
        await service.withProjectLock(project.id, async () => {
            const cur = service.threads.get(t.id);
            if (!cur?.copyAway || cur.worktreePath !== path)
                throw new UserFacingError('放的时候这个分支删掉了，或者登记变了');
            if (!await this.exact(project, service.policyFor(project), path, branch))
                throw new UserFacingError('放回来的副本和它的 git 分支对不上，可能没放完');
            await this.back(t, '在原来的文件夹里照它的 git 分支放回来，核对过了');
        });
    }
    /**
     * rebuild 的第一步，在项目的锁里做：副本好好的返回空的，什么都不动（登记里有一笔的划掉）；要重建的，把路清干净，返回 DSH 建副本的接口。
     * 登记里没有那一笔的只看两种：正要重新启用的已完成分支（reopening），和一看就是没建完的（unfinished）；别的照旧不管。
     */
    async clearWay(project, threadId, reopening) {
        const service = this.service, t = service.threads.get(threadId), path = t?.worktreePath;
        if (!t || !path)
            return undefined;
        // 只剩收走时留下的空文件夹：算没有
        const was = t.copyAway, there = existsSync(path) && !hollow(path);
        // 已经不是“已完成”的（刚被别处重新启用）、正在里面干活的：它的副本正用着，不看
        if (!was && !this.unfinished(t) && !(reopening && t.status === 'resolved' && service.liveAgent(t)?.status !== 'running'))
            return undefined;
        if (!t.branch || !t.baseCommit || !t.repositoryRoot) {
            if (!was && there)
                return undefined;
            throw new UserFacingError('登记里没记着它的 git 分支');
        }
        const policy = service.policyFor(project);
        const tip = (await service.git(policy, project.workRepo, ['rev-parse', '-q', '--verify', `refs/heads/${t.branch}^{commit}`], { allowedExitCodes: [0, 1] })).stdout.trim();
        if (was?.head && tip && was.head !== tip)
            log.warn('磁盘', `${t.name}：副本收走以后它的 git 分支动过，以现在的为准`, undefined, { 收走时: was.head, 现在: tip });
        // 收走的（有 head）要和它的 git 分支一模一样才接着用；只是没核对过的，完整就行，没提交的改动照旧在里面
        if (there && (was?.head ? await this.exact(project, policy, path, t.branch) : await this.usable(project, policy, t))) {
            if (was)
                await this.back(t, '本来就在原处，核对过了');
            return undefined;
        }
        // 登记里记着收走了，原处的却是完整的、停在它自己的分支上，后来又有人在里面写过文件：是登记退回了旧的，这就是它正用着的副本，照现在的样子接着用
        if (there && was?.head && await this.usable(project, policy, t) && await changedSince(path, Date.parse(t.updatedAt))) {
            await this.back(t, '登记里记着收走了，可它是完整的，后来又有人在里面做过事：登记是旧的，照现在的样子接着用');
            return undefined;
        }
        const dsh = this.rebuilder();
        if (!dsh)
            throw new UserFacingError('请先在插件页打开 Change requests & worktrees');
        // 分支不在了的不建：DSH 会从起点另开一个同名的分支，它做过的就都不在里面了
        if (!tip)
            throw new UserFacingError(`它的 git 分支 ${t.branch} 不在了`);
        const no = this.copyRefusal(project, path, true) || this.lockOf(project.workRepo, path) || (this.onlyOwner(path, threadId) ? '' : '登记里还有别的分支也指着这个副本');
        if (no)
            throw new UserFacingError(`${no}，插件不动它`);
        // 先记下“不能用”再动手：从这里起，DSH 在哪一步被关掉，原处的文件夹都要核对过才给用
        if (!was?.head)
            await service.threads.update(threadId, cur => cur.copyAway?.head ? cur : { ...cur, copyAway: { head: tip } });
        if (there)
            await this.discard(project, policy, t);
        // 旧的登记不去掉，git 就说这个分支还在别处用着，不让再建：原处的（文件夹早没了），和上次没建完、留在 _new 里的
        else
            await this.unregister(project, policy, { path, name: t.name });
        for (const old of this.halfMade(project))
            if (basename(old).replace(/-\d+$/, '') === t.name)
                await this.scrap(project, policy, old);
        // 被忽略的文件（带进来的本地文件、装的依赖）不在它的 git 分支里，建回来以后要重新准备。文件夹还是原来那一个，编号认不出来，在这里就划掉
        if (t.copyPrep)
            await service.threads.update(threadId, cur => cur.copyPrep ? { ...cur, copyPrep: { ...cur.copyPrep, dir: '' } } : cur);
        return dsh;
    }
    /** 副本核对过、能用了：登记里那一笔划掉。 */
    async back(t, how) {
        await this.service.threads.update(t.id, here);
        log.info('磁盘', `${t.name}：副本能用了（${how}）`, { 路径: t.worktreePath });
    }
    /** _new 里的副本，没建完的、建好了还没挪走的都在这里：文件夹在的，和文件夹没了、工作仓库里还登记着的。名字是“分支名-时间”。 */
    halfMade(project) {
        const pool = this.home(project), home = join(pool, MAKING);
        if (!pool)
            return [];
        const there = existsSync(home) ? readdirSync(home, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(home, e.name)) : [];
        return [...there, ...this.registry(project.workRepo).map(r => r.path).filter(path => !existsSync(path) && same(realish(dirname(path)), home))];
    }
    /** 没建完的、建好了却没用上的副本（都在 _new 里，没有分支在里面干过活）：连它在工作仓库里的登记一起收拾掉。要在项目的锁里调用。 */
    async scrap(project, policy, path) {
        const trash = join(dirname(dirname(path)), RELEASED, basename(path));
        try {
            if (existsSync(path) && await shift(path, trash))
                this.later('删掉没建完的副本', () => this.erase(trash));
        }
        catch (error) {
            log.warn('磁盘', `${basename(path)}：没建完的副本还被占着，下次清理再删`, error, { 路径: path });
        }
        await this.unregister(project, policy, { path, name: basename(path) });
        // 杀得最早的只来得及上锁，连副本在哪都没写：管理目录的名字就是文件夹的名字，_new 里的名字带着时间，不会是别人的
        const early = join(project.workRepo, '.git', 'worktrees', basename(path));
        try {
            if (existsSync(early) && stub(early))
                rmSync(early, { recursive: true, force: true });
        }
        catch (error) {
            log.warn('磁盘', `${basename(path)}：没建完的副本留下的半截登记没删掉（不影响使用）`, error);
        }
    }
    /**
     * 原处有个文件夹，却不能算它的副本：登记里记着收走了的对不上，或者不完整（建到一半 DSH 被关掉留下的、被人删过文件的）。
     * 绝不照它替分支提交：整个挪走，里面有它的 git 分支上没有的就另存一份，它的 git 分支不动。做不成往外抛，文件夹原样留着。要在项目的锁里调用。
     */
    async discard(project, policy, t) {
        const copy = { path: t.worktreePath, name: t.name, why: '', branch: t.branch, thread: t.id };
        const gone = await this.takeAway(project, policy, copy, false);
        if (!gone)
            throw new UserFacingError('原来的位置上留着一个不完整的副本，挪不走：里面有文件正被别的程序开着，或者有嵌套的 git 仓库、存不下来');
        await this.unregister(project, policy, copy);
        log.warn('磁盘', `${t.name}：原来的位置上是一个不完整、或者和它的 git 分支对不上的副本，已经挪走，没有照它提交；副本以它的 git 分支为准重建`, undefined, { 路径: copy.path, 它的分支上没有的东西: gone.kept ? `另存成了 ${gone.kept}` : '没有' });
        if (gone.trash)
            this.later('删掉挪走的副本', () => this.erase(gone.trash));
    }
    // ---------- 看一个副本是什么样子 ----------
    /** 在一个副本里跑 git，git 目录固定用工作仓库里的那一份（admin）。path：文件夹这会儿在哪，挪开了的也能看。 */
    gitIn(policy, admin, path) {
        return (args, allowedExitCodes = [0]) => this.service.git(policy, path, [`--git-dir=${admin}`, `--work-tree=${path}`, '-c', 'core.quotePath=false', ...args], { timeoutMs: LONG, allowedExitCodes });
    }
    /**
     * 一个副本里 git 还没收下的东西，没有是空的。读不了的文件夹 git 只在错误输出里提一句，不能当成没有。
     * 只被用户自己那份忽略清单（core.excludesFile）挡着的文件也算没收下：项目的忽略规则里没有它，没人说过可以不留。theirs：照那份清单来，不算。
     */
    async unsaved(policy, admin, path, only = [], theirs = false) {
        const { stdout, stderr } = await this.gitIn(policy, admin, path)([...theirs ? [] : ['-c', 'core.excludesFile='], ...STATUS, ...only]);
        return stdout.trim() || (UNREADABLE.test(stderr) ? stderr.trim() : '');
    }
    /**
     * 替一个副本提交之前、把它当成好的接着用之前，先看它完不完整。看得出不完整的返回空的：工作仓库不认得它，或者管理目录里少东西
     * （DSH 建副本是先登记、再放文件、最后才写索引：没有索引，就是没建完）。看得下去的，返回它的样子，missing 是缺了哪些文件。
     * 缺文件的，分不清是它自己删了还没提交、被人删了，还是没建完：一律不算完整，照它提交就可能把项目里的文件都当成删掉了。
     * 正合并着的，对方也没有的文件本来就该没有，不算缺。
     */
    look(project, policy, path) { return this.lookNow(project, policy, path).catch(refused); }
    async lookNow(project, policy, path) {
        const admin = this.adminOf(project.workRepo, path);
        if (!admin || stub(admin) || kindOf(join(admin, 'index')) !== 'file' || kindOf(path) !== 'dir' || kindOf(join(path, '.git')) !== 'file')
            return undefined;
        const git = this.gitIn(policy, admin, path);
        const [on, head, other, listed] = await Promise.all([
            git(['symbolic-ref', '-q', '--short', 'HEAD'], [0, 1]),
            git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], [0, 1]),
            git(['rev-parse', '-q', '--verify', 'MERGE_HEAD^{commit}'], [0, 1]),
            git(['ls-files', '-s', '-v', '-z']),
        ]);
        if (head.exitCode !== 0)
            return undefined;
        const files = async (commit) => namesIn((await git(['ls-tree', '-r', '-z', '--full-tree', commit])).stdout);
        const [mine, theirs] = await Promise.all([files('HEAD'), other.exitCode === 0 ? files('MERGE_HEAD').then(list => new Set(list)) : undefined]);
        const due = theirs ? mine.filter(p => theirs.has(p)) : mine, index = [...new Set(namesIn(listed.stdout))], staged = lowered(index), disk = await onDisk(path, new Set([...due, ...index]));
        return {
            admin, due, branch: on.exitCode === 0 ? on.stdout.trim() : '', merging: other.exitCode === 0 || /(?:^|\0)\w \d+ [0-9a-f]+ [123]\t/.test(listed.stdout),
            unwatched: namesIn(listed.stdout.split('\0').filter(line => /^[a-zS] /.test(line)).join('\0')),
            missing: due.filter(p => !disk.has(p) || !staged.has(p.toLowerCase())),
            renamed: index.flatMap((p) => { const now = disk.get(p); return now && now !== p ? [[p, now]] : []; }),
        };
    }
    /**
     * 登记里没有“收走了”那一笔的副本能不能接着用：完整、停在它自己的分支上。没提交的改动不碍事。换基线换到一半的，缺的文件由 delivery.ts 的 settle 放回去，不算。
     * 缺文件的一律当成不完整、照它的 git 分支重建：分不清是它自己删了还没交付，还是被人删了，而后一种照着用下去，出的包会删用户的文件。
     * 代价是：已完成的分支带着没交付的删除、改名，重新启用时那个删除会被放回来（它别的没交付的改动另存一份）。
     */
    async usable(project, policy, t) {
        const seen = await this.look(project, policy, t.worktreePath);
        return Boolean(seen) && seen.branch === t.branch && (Boolean(t.moving) || !seen.missing.length);
    }
    /**
     * 这个文件夹是不是它的 git 分支完完整整检出来的样子，一样不多、一样不少。是就返回它停在的提交，不是返回空的。
     * 四样都要对：工作仓库认得它（有登记）、停在自己的分支上、就是分支最新的那个提交、git 看不出任何没提交的东西（工作仓库不转换行，比的是原样的内容）。
     * “文件夹在”不算数。建到一半留下的：只有文件夹的没有登记；登记了还没放文件的、文件放到一半的，git 都会说一堆文件删掉了。
     */
    exact(project, policy, path, branch) { return this.exactNow(project, policy, path, branch).catch(refused).then(at => at ?? ''); }
    async exactNow(project, policy, path, branch) {
        const admin = this.adminOf(project.workRepo, path);
        if (!admin || stub(admin) || kindOf(path) !== 'dir' || kindOf(join(path, '.git')) !== 'file')
            return '';
        const git = this.gitIn(policy, admin, path);
        const [on, head, tip, left] = await Promise.all([
            git(['symbolic-ref', '-q', '--short', 'HEAD'], [0, 1]),
            git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], [0, 1]),
            this.service.git(policy, project.workRepo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`], { allowedExitCodes: [0, 1] }),
            this.unsaved(policy, admin, path),
        ]);
        const at = head.stdout.trim();
        return on.exitCode === 0 && on.stdout.trim() === branch && Boolean(at) && at === tip.stdout.trim() && !left ? at : '';
    }
    // ---------- 存进 git ----------
    /**
     * 一个不完整、或者对不上的副本文件夹里，有没有它的 git 分支上没有的东西（新文件、内容不一样的文件）。有：把“分支的样子 + 这些东西”存成一个提交，
     * 挂在 refs/tercet-dsh/saved 下，返回它；分支本身不动。没有（只是缺文件，建到一半留下的就是这样）：什么都不存。缺的文件不算删掉的。
     * at：文件夹这会儿在哪。用一份临时的索引，不碰副本自己那一份（可能是坏的）。被忽略的文件不存。存不了（里面有嵌套的 git 仓库、有读不了的文件夹）往外抛。
     */
    async keepExtras(project, policy, copy, at) {
        const service = this.service, repo = project.workRepo;
        if (!readdirSync(at).some(name => name !== '.git'))
            return undefined;
        return this.byTip(project, policy, copy, at, async (git, tip, env) => {
            // 只剩一半的（收走时挪到一半被关掉、被人删过文件）可能正好缺了忽略规则，装的依赖就会被当成它写的东西存进去：缺的规则先照分支补上
            const rules = (await git('ls-files', '-z', '--', ':(glob)**/.gitignore')).stdout.split('\0').filter(p => p && !existsSync(join(at, p)));
            if (rules.length)
                await git('checkout-index', '-q', '--', ...rules);
            const added = await git('add', '--ignore-removal', '--', ...NOT_OFFICE_TEMP);
            if (UNREADABLE.test(added.stderr))
                throw new UserFacingError('里面有读不了的文件夹，存不进去');
            // 登记还在的分支、登记里找不到又不是他删的：只被用户自己那份忽略清单挡着的也不能悄悄丢，一起存。多得像是装的依赖就不存，记下来
            const hidden = copy.thread || copy.loose ? (await git('-c', 'core.excludesFile=', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...NOT_OFFICE_TEMP)).stdout.split('\0').filter(Boolean) : [];
            if (hidden.length > HIDDEN_MAX)
                log.warn('磁盘', `${copy.name}：副本里有 ${hidden.length} 个只被用户自己的 git 忽略清单挡着的文件，太多了，没有另存`, undefined, { 前几个: hidden.slice(0, 20) });
            else if (hidden.length)
                await git('-c', 'core.excludesFile=', 'add', '--ignore-removal', '--', ...NOT_OFFICE_TEMP);
            const listed = (await service.git(policy, repo, ['ls-files', '-s', '-z'], { env })).stdout;
            if (this.nested(copy, listed))
                throw new UserFacingError('里面有嵌套的 git 仓库，存不进去');
            const tree = (await service.git(policy, repo, ['write-tree'], { env })).stdout.trim();
            if (tip ? tree === (await service.git(policy, repo, ['rev-parse', `${tip}^{tree}`])).stdout.trim() : !listed)
                return undefined;
            return await this.storeWhole(project, policy, copy, tree, tip ? [tip] : [], `${copy.name} 的副本里，它的分支上没有的东西（副本不完整或对不上，没有替它提交）`);
        });
    }
    /** 照它的 git 分支另备一份索引，看 at 那个文件夹：副本自己的索引没了、坏了也看得了。要在项目锁里调。 */
    async byTip(project, policy, copy, at, fn) {
        const service = this.service, repo = project.workRepo;
        // 登记没了的，照 DSH 建副本时的规矩找它的分支：thread/<名字>
        const tip = (await service.git(policy, repo, ['rev-parse', '-q', '--verify', `refs/heads/${copy.branch ?? 'thread/' + copy.name}^{commit}`], { allowedExitCodes: [0, 1] })).stdout.trim();
        const dir = join(repo, '.agents', 'worktrees', '_packages'), index = join(dir, `disk-${copy.name}-index`), env = { GIT_INDEX_FILE: index };
        mkdirSync(dir, { recursive: true });
        try {
            // 上次做到一半被关掉的话，git 给它上的锁也还在；这里占着项目的锁，没有别人在用
            for (const old of [index, index + '.lock'])
                rmSync(old, { force: true });
            await service.git(policy, repo, ['read-tree', tip || '--empty'], { env });
            return await fn((...args) => service.git(policy, at, [`--git-dir=${join(repo, '.git')}`, `--work-tree=${at}`, '-c', 'core.quotePath=false', ...args], { env, timeoutMs: LONG }), tip, env);
        }
        finally {
            rmSync(index, { force: true });
        }
    }
    /**
     * 一个没人认领的副本里 git 管不到的文件（被忽略的），整个文件夹都是的只列文件夹；没有是空的。存完（save）才看：该进 git 的都进了，剩下的就是。
     * doubt：副本不完整、没替它提交，剩下的里头还有等着另存的（keepExtras），只数被忽略的；忽略规则自己也缺了的分不清，有多出来的就都算。读不了的文件夹抛出去，不当成没有。
     */
    async strays(project, policy, copy, doubt) {
        const read = ({ stdout, stderr }) => { if (UNREADABLE.test(stderr))
            throw new UserFacingError('里面有读不了的文件夹，分不清有没有 git 管不到的文件'); return stdout.split('\0').filter(p => p && p !== '.git'); };
        const all = ['ls-files', '--others', '--directory', '--no-empty-directory', '-z'], admin = this.adminOf(project.workRepo, copy.path);
        if (!doubt && admin)
            return read(await this.gitIn(policy, admin, copy.path)([...all, '--', ...NOT_OFFICE_TEMP]));
        return this.byTip(project, policy, copy, copy.path, async (git) => {
            const extra = read(await git(...all, '--', ...NOT_OFFICE_TEMP));
            if (!extra.length)
                return [];
            const rules = (await git('ls-files', '-z', '--', ':(glob)**/.gitignore')).stdout.split('\0').filter(p => p && !existsSync(join(copy.path, p)));
            return rules.length ? extra : read(await git(...all, '--ignored', '--exclude-standard', '--', ...NOT_OFFICE_TEMP));
        });
    }
    /** 把一棵树存成一个提交，挂在 refs/tercet-dsh/saved 下面（名字不和已有的重）。 */
    async storeWhole(project, policy, copy, tree, parents, message) {
        const service = this.service, repo = project.workRepo;
        const commit = (await service.git(policy, repo, ['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message])).stdout.trim();
        const taken = (await service.git(policy, repo, ['for-each-ref', '--format=%(refname)', SAVED])).stdout.split('\n').map(s => s.trim());
        let ref = `${SAVED}${copy.name}-${compactStamp()}`;
        for (let n = 2; taken.includes(ref); n++)
            ref = `${SAVED}${copy.name}-${compactStamp()}-${n}`;
        await service.git(policy, repo, ['update-ref', ref, commit]);
        return { commit, ref };
    }
    /** 索引里有没有嵌套的 git 仓库（存不进外面这个仓库）；有就记一行日志。 */
    nested(copy, listed) {
        const inside = gitlinkPaths(listed);
        if (inside.length)
            log.warn('磁盘', `${copy.name}：副本里有嵌套的 git 仓库，存不进去，先不收`, undefined, { 位置: inside.slice(0, 10) });
        return inside.length > 0;
    }
    /**
     * 把副本里没进 git 的东西存进去，返回存到了哪（how）；存不了、不该动的返回 undefined，副本原样留着。被忽略的文件（装的依赖、生成的文件）不存。
     * 完不完整在这里面自己看（look），叫的人不用记着先看：看不出完整的、看不全改了什么的，一个提交都不做，返回为什么（doubt），由叫的人决定留着不动，还是另存一份再收走。
     * 在自己分支上的：替它提交，和交付时一样。合并到一半、不在任何分支上的：把整个样子存成一个提交，挂在 refs/tercet-dsh/saved 下面。
     * own：已完成分支的副本以后要照它的 git 分支建回来，所以它得正停在这个分支上、没合并到一半，不然不收（返回 undefined）；
     * 只被用户自己的忽略清单挡着的文件也不能悄悄丢，存不进去就不收（unsaved）。
     */
    async save(project, policy, copy, own) {
        const seen = await this.look(project, policy, copy.path);
        if (!seen)
            return { how: '', doubt: '工作仓库里没有它的登记，或者没建完' };
        if (seen.missing.length)
            return { how: '', doubt: lacking(seen.missing) };
        if (seen.unwatched.length)
            return { how: '', doubt: `有 ${seen.unwatched.length} 个文件在 git 里标成了不看它的改动：${seen.unwatched.slice(0, 5).join('、')}` };
        const { branch, merging } = seen, plain = Boolean(branch) && !merging, git = this.gitIn(policy, seen.admin, copy.path);
        if (own !== undefined && (!plain || branch !== own)) {
            log.info('磁盘', `${copy.name}：副本${merging ? '合并到一半' : '不在它自己的分支上'}，先不收`, { 路径: copy.path });
            return undefined;
        }
        this.dropStaleLock(seen.admin, copy.name);
        // 只改了大小写的文件名，Windows 上 git 看不出来：和交付时一样记成改名（delivery.ts 的 renameCase），不然建回来又成了旧名字
        if (plain && seen.renamed.length > RENAME_MAX) {
            log.info('磁盘', `${copy.name}：副本里有 ${seen.renamed.length} 个文件只改了名字的大小写，太多了，没有一个个替它记${own !== undefined ? '，先不收' : ''}`, { 路径: copy.path });
            if (own !== undefined)
                return undefined;
        }
        else if (plain)
            for (const [from, to] of seen.renamed)
                await git(['--literal-pathspecs', 'mv', '-f', '--', from, to]);
        const dirty = () => this.unsaved(policy, seen.admin, copy.path, ['--', ...NOT_OFFICE_TEMP], own === undefined);
        const status = await dirty();
        if (status || !plain)
            await git(['add', '-A', ...plain ? ['--', ...NOT_OFFICE_TEMP] : []]);
        const listed = (await git(['ls-files', '-s', '-z'])).stdout;
        if (this.nested(copy, listed))
            return undefined;
        // 真要提交的样子再对一遍：看完到这里的一会儿里有文件被删了，也不能成了“删掉的”
        const staged = lowered(namesIn(listed)), lost = seen.due.filter(p => !staged.has(p.toLowerCase()));
        if (lost.length) {
            if (plain)
                await git(['reset', '-q']);
            return { how: '', doubt: lacking(lost) };
        }
        if (!plain)
            return { how: `整个存成了 ${(await this.storeWhole(project, policy, copy, (await git(['write-tree'])).stdout.trim(), [(await git(['rev-parse', 'HEAD'])).stdout.trim()], `${copy.name} 收走副本时的样子`)).ref}`, doubt: '' };
        if (!status)
            return { how: '没有', doubt: '' };
        await git(['-c', 'commit.gpgSign=false', 'commit', '-q', '-m', '收走副本前保存'], [0, 1]);
        // 提交完还有没存进去的（文件正在变、提交没成）：不收
        const left = await dirty();
        if (left) {
            log.warn('磁盘', `${copy.name}：副本里的改动没能都存进 git，先不收`, undefined, { 还没存的: left.split('\n').slice(0, 10) });
            return undefined;
        }
        return { how: `替它提交到了 ${branch}`, doubt: '' };
    }
    /**
     * 工作仓库里登记着的副本：管理目录、文件夹在哪。照仓库自己的记录读，不读副本里的 .git 文件（那个文件分支改得到）。
     * 没有这个文件的不算（杀在半路的）；有却一时读不了的往外抛：当成没登记的话，好好的副本会被当成不完整的。
     */
    registry(repo) {
        const root = join(repo, '.git', 'worktrees');
        return (existsSync(root) ? readdirSync(root) : []).flatMap((name) => {
            const file = join(root, name, 'gitdir'), at = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
            return at ? [{ admin: join(root, name), path: dirname(resolve(root, name, at)) }] : [];
        });
    }
    /** 这个副本在工作仓库里的 git 管理目录；git 不认得它就是空的。 */
    adminOf(repo, path) {
        const all = this.registry(repo), want = resolve(path);
        let mine = all.filter(r => same(r.path, want));
        if (!mine.length) {
            const real = realish(path);
            mine = all.filter(r => same(realish(r.path), real));
        }
        // 杀在半路的残登记和好的可能同时在：认好的那一个
        return (mine.find(r => !stub(r.admin)) ?? mine[0])?.admin ?? '';
    }
    /** 上次 DSH 被强行关掉时留下的锁（十分钟以前的）：这个副本已经没人用了，不清掉就什么都存不了。 */
    dropStaleLock(admin, name) {
        const lock = join(admin, 'index.lock');
        try {
            if (Date.now() - lstatSync(lock).mtimeMs < 600_000)
                return;
            rmSync(lock);
            log.warn('磁盘', `${name}：清掉了上次没正常退出留下的锁`, undefined, { 文件: lock });
        }
        catch { /* 没有锁，或清不掉：清不掉的话后面提交会报错，副本原样留着 */ }
    }
    /** 删掉挪到一边的东西（里面的已经存进 git 了）。不顺着联接往外删；删不掉的留在原地，下次清理再删。 */
    async erase(path, why = '') {
        const bytes = await sizeOf(path);
        try {
            await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
            if (why)
                log.info('磁盘', `清掉了${why}`, { 路径: path, 大小: mb(bytes) });
        }
        catch (error) {
            log.warn('磁盘', '收走的东西没删干净，下次清理再删', error, { 路径: path, 大小: mb(bytes) });
        }
    }
    // ---------- 认路：只动自己地盘里的 ----------
    /** 这个项目放副本的文件夹（真实路径）；不在它的工作仓库里面的返回空。 */
    home(project) {
        const repo = realish(project.workRepo), home = realish(join(project.workRepo, '.agents', 'worktrees'));
        return isInside(repo, home) ? home : '';
    }
    /** 清理能动的那个放副本的文件夹。工作仓库不在插件的工作根里面的（以后换过位置）、和某个项目文件夹有重叠的，一律不动，返回空。 */
    pool(project) {
        const repo = realish(project.workRepo), root = realish(workRoot());
        return !isInside(root, repo) || same(root, repo) || this.touchesLive(repo) ? '' : this.home(project);
    }
    /**
     * 这个路径是不是这个项目的一个副本。是就返回空，不是返回原因。
     * using：不是来清理的，是它的分支自己要用（重建）：文件夹可以不在；工作仓库在哪都行，不然换过工作根以后，以前的分支就再也重新启用不了。
     */
    copyRefusal(project, path, using = false) {
        const pool = using ? this.home(project) : this.pool(project);
        if (!pool)
            return '这个项目的工作仓库不在插件自己放工作仓库的地方';
        const real = realish(path), parts = relative(pool, real).split(sep);
        if (!isInside(pool, real) || parts.length !== 2 || parts[0].toLowerCase() !== 'thread')
            return '不在这个项目放副本的地方';
        if (kindOf(path) !== 'dir' && !(using && !existsSync(path)))
            return '不是一个普通的文件夹';
        return this.touchesLive(real) ? '和项目文件夹有重叠' : '';
    }
    /** 这个路径在某个项目文件夹里面，或者包着某个项目文件夹：那是用户的东西，碰都不碰。 */
    touchesLive(real) {
        for (const [, p] of this.service.projects.entries()) {
            if (!p.liveFolder)
                continue;
            const live = realish(p.liveFolder);
            if (isInside(live, real) || isInside(real, live))
                return true;
        }
        return false;
    }
    // ---------- 存下来的样子 ----------
    /** 30 天以前存下来的样子清掉，每个分支最新的一份一直留。要在项目锁里调。 */
    async pruneSaved(project, policy, now) {
        const listed = (await this.service.git(policy, project.workRepo, ['for-each-ref', '--format=%(refname)%09%(creatordate:unix)', SAVED])).stdout;
        const refs = listed.split('\n').map(line => line.trim().split('\t')).filter(x => x.length === 2 && x[0].startsWith(SAVED) && Number(x[1]) > 0)
            .map(([ref, at]) => ({ ref, at: Number(at) * 1000, owner: ref.slice(SAVED.length).replace(/-\d{8}-\d{4}(-\d+)?$/, '') }));
        const newest = new Map();
        for (const r of refs)
            newest.set(r.owner, Math.max(newest.get(r.owner) ?? 0, r.at));
        const old = refs.filter(r => now - r.at > SAVED_KEEP_MS && r.at !== newest.get(r.owner)).slice(0, PRUNE_MAX);
        for (const r of old)
            await this.service.git(policy, project.workRepo, ['update-ref', '-d', r.ref]);
        if (old.length)
            log.info('磁盘', `「${project.name}」清掉了 ${old.length} 份 30 天以前存下来的样子`, { 清掉的: old.map(r => r.ref.slice(SAVED.length)) });
    }
    /**
     * 分支里退回用的样子（rewind.ts，refs/tercet-dsh/points）。本来就有上限：一个分支最多 20 格，轮着用。这里收剩下的：
     * 30 天以前的点从登记里划掉；登记里没有点指着的 ref（点划掉了、分支删了）过了 letGo 那一关的清掉，一次最多清 PRUNE_MAX 个。要在项目锁里调。
     */
    async prunePoints(project, policy, now) {
        const service = this.service;
        for (const t of service.threadsOf(project.id))
            if (expirePoints(t, now) !== t)
                await service.threads.update(t.id, cur => expirePoints(cur, now));
        const threads = service.threadsOf(project.id), wanted = new Set(threads.flatMap(pinnedRefs));
        // 正在存点的分支：它刚写的 ref 可能还没记进登记，这一次不动它的
        const saving = threads.filter(t => service.rewind.isSaving(t.id)).map(t => `${POINTS}${t.name}/`);
        const loose = (await this.refs(project, policy, POINTS)).filter(r => !wanted.has(r.ref) && !saving.some(s => r.ref.startsWith(s)) && this.letGo(project, r.ref.slice(POINTS.length).replace(/\/[^/]*$/, ''), r.made, now)).slice(0, PRUNE_MAX);
        const gone = [];
        // 带着刚看到的值去删：这一下正好被新存的样子用上了的，git 不会删
        for (const { ref, at } of loose)
            if ((await service.git(policy, project.workRepo, ['update-ref', '-d', ref, at], { allowedExitCodes: [0, 1, 128] })).exitCode === 0)
                gone.push(ref.slice(POINTS.length));
        if (gone.length)
            log.info('磁盘', `「${project.name}」清掉了 ${gone.length} 份退回用不着的样子`, { 清掉的: gone });
    }
    // ---------- 占了多少地方 ----------
    async measure(project) {
        const recorded = [...this.service.threadsOf(project.id).flatMap(t => [...t.package ? [t.package] : [], ...t.diskPackages ?? []]), ...project.diskLeft ?? []];
        let packages = 0;
        for (const p of recorded) {
            const dir = dirname(p.zipPath);
            for (const path of [join(dir, p.name + '.zip'), join(dir, p.name), join(dir, 'tercet-dsh-backup', p.name)])
                packages += await sizeOf(path);
        }
        const loose = this.unclaimed(project, Date.now());
        let bytes = 0;
        for (const x of loose)
            bytes += await sizeOf(x.path);
        this.used.set(project.id, { copies: await sizeOf(join(project.workRepo, '.agents', 'worktrees')), packages, ...loose.length ? { loose: { count: loose.length, bytes } } : {} });
    }
    shrink(projectId, what, bytes) {
        const now = this.used.get(projectId);
        if (now)
            this.used.set(projectId, { ...now, [what]: Math.max(0, now[what] - bytes) });
    }
    /** 在后台做一件事：出错只记日志，不往外抛。 */
    later(doing, fn, delay = 0) {
        const job = pause(delay).then(fn).then(() => undefined, error => log.warn('磁盘', `${doing}这次没做成，下次清理时再试`, error)).finally(() => { this.jobs.delete(job); });
        this.jobs.add(job);
    }
}
