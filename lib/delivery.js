/**
 * 出写回包（plan「出写回包」1–9 步）和写回核对（thread_confirm_writeback）。
 * Every git command runs through the sandbox under the coordinator policy (git.ts);
 * Node itself only writes manifest.json / 交付说明.md / am.lst and copies the
 * verified zip to the downloads folder.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { addChanges } from './baseline.js';
import { expecting, PICKED } from './disk.js';
import { runConfined } from './git.js';
import { log } from './log.js';
import { nextRound } from './reviewed.js';
import { runWriteback } from './routes.js';
import { dshHome, PACKAGE_DIR, UserFacingError } from './service.js';
import { calledName } from './names.js';
import { leftUnwritten, outsideScopes, undidText } from './orchestrate.js';
import { holdsUnwritten, voided, VOIDED_SAID } from './unwritten.js';
import { gitlinkPaths, safeFileName } from './util.js';
const DIRECT_APPLY = '\u0000direct-apply\u0000';
/** 检查命令的超时（毫秒）：config.checkTimeoutMinutes，默认 15 分钟。 */
export function checkTimeoutMs(config) {
    const minutes = config.checkTimeoutMinutes && config.checkTimeoutMinutes > 0 ? config.checkTimeoutMinutes : 15;
    return minutes * 60_000;
}
/**
 * 在一个分支的副本里跑用户定的命令（出包前的检查命令、新副本的准备命令）：用哪个壳、关在哪个沙箱里。
 * 和分支自己执行命令一样的限制（写不到项目文件夹、写不到 DSH 的数据和插件目录），由 DSH 的沙箱进程执行，不是本插件用你的权限直接跑。
 * 只能写这个分支自己的副本：这种命令会跑分支写的代码、项目里的脚本，不能让它碰到仓库的 .git 和别的分支。
 */
export function copyCommand(worktreePath, command) {
    return {
        policy: { mode: 'workspace-write', workspaceRoot: worktreePath },
        argv: process.platform === 'win32'
            ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]
            : ['bash', '-lc', command],
    };
}
/** Parse `git diff --name-status -z` output: STATUS NUL PATH NUL … */
export function parseNameStatusZ(out) {
    const parts = out.split('\0');
    const result = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
        const type = parts[i], path = parts[i + 1];
        if (!type)
            break;
        result.push({ type, path });
    }
    return result;
}
/** Parse `git ls-tree -r -z --full-tree` output into path → blob id. */
export function parseLsTreeZ(out) {
    const map = new Map();
    for (const entry of out.split('\0')) {
        if (!entry)
            continue;
        const tab = entry.indexOf('\t');
        const [, type, object] = entry.slice(0, tab).split(' ');
        if (type === 'blob')
            map.set(entry.slice(tab + 1), object);
    }
    return map;
}
/** 包名不能重：同一分钟里交两次，后一次会解压到前一次的文件夹里，多出来的旧文件会让整包被拒。旧包清掉以后名字会空出来，但它的备份还在的话也不能用：撤销时会拿错备份。 */
function freshName(name, folders) {
    for (let n = 1;; n++) {
        const tried = n === 1 ? name : `${name}-${n}`;
        if (!folders.some(f => existsSync(join(f, tried)) || existsSync(join(f, tried + '.zip')) || existsSync(join(f, 'tercet-dsh-backup', tried))))
            return tried;
    }
}
export function compactStamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}
export function commandsFor(project, pkgName) {
    const dl = project.downloadsDir, live = project.liveFolder;
    const expand = `Expand-Archive -LiteralPath "${dl}\\${pkgName}.zip" -DestinationPath "${dl}" -Force`;
    const run = (mode) => `powershell -NoProfile -ExecutionPolicy Bypass -File "${dl}\\${pkgName}\\writeback.ps1" -Project "${live}" -Mode ${mode}`;
    return {
        check: `${expand}; ${run('Check')}`,
        apply: run('Apply'),
        undo: run('Undo'),
        publish: project.publishCommand ? `cd "${live}"; ${project.publishCommand}` : '这个项目没设置发布命令',
    };
}
/** merged：这一版是插件合出来的，checked 是合好以后请分支核对过一轮。undid：这一版删改了别的分支写回的。left：这一版只是用户从分支交的那一版里挑出来的，另外还有这么多个文件没挑（pickLocked 出的）。 */
function deliveryNote(project, t, summary, entries, pkgName, checkRan, merged, undid = [], left = 0) {
    const cmds = commandsFor(project, pkgName);
    const count = (k) => entries.filter(e => e.type === k).length;
    return [
        `# 交付说明：${t.title}`,
        '',
        `- 项目：${project.name}（${project.liveFolder}）`,
        `- 分支：${t.title || t.name}（git 分支 ${t.branch}）`,
        `- 改动：新增 ${count('A')} 个，修改 ${count('M')} 个，删除 ${count('D')} 个`,
        `- 检查命令：${project.checkCommand ? (checkRan ? `已在副本里跑过并通过：${project.checkCommand}` : project.checkCommand) : '没跑检查（项目没设置检查命令）'}`,
        ...left ? [`- 这一版只有用户挑出来的 ${entries.length} 个文件，另外 ${left} 个他没挑，不在这个包里，还留在分支里。分支交付时的验证是连那 ${left} 个一起做的，只写这一部分没有单独验证过`] : [],
        ...merged ? ['- 这一版是插件把项目里别的改动合进来以后重新出的，下面的说明是分支当时写的，' + (merged === 'checked' ? '合好以后插件请它核对过一轮，它没有再改' : '合完以后它没有再验证过')] : [],
        ...undid.length ? [`- 这一版删改了${undidText(undid)}`] : [],
        '',
        ...summary.plain ? ['## 写回以后', summary.plain, ''] : [],
        '## 改了什么', summary.changes, '',
        '## 为什么', summary.reason, '',
        '## 怎么验证的', summary.verify, '',
        '## 风险', summary.risks, '',
        '## 文件清单',
        ...entries.map(e => `- ${e.type} ${e.path}`),
        '',
        '## 你要跑的命令（PowerShell）',
        '写回前先关掉正开着这些文件的程序；还开着的话，脚本会停下来告诉你是哪个文件，什么都不写。',
        '',
        '1. 解压并检查（不写任何东西）：', '```', cmds.check, '```',
        '2. 写回（先备份，写完自动核对）：', '```', cmds.apply, '```',
        '3. 需要撤销时：', '```', cmds.undo, '```',
        '4. 发布：', '```', cmds.publish, '```',
        '',
        `写回成功后，对中控说“${t.title || t.name} 写回好了”。`,
        '',
    ].join('\n');
}
/** 插件合出来的那一版，交付说明里怎么说它验证过没有。 */
const checkedNote = (pkg) => pkg.mergedIn ? pkg.mergeCheck === 'done' ? 'checked' : true : false;
/** 除了 ~$ 开头的（Office 打开文档时的临时文件），其余都算。 */
export const NOT_OFFICE_TEMP = ['.', ':(exclude,glob)**/~$*'];
/** 一删一加、只差大小写的，其实是改名：[旧名字, 新名字]。 */
const caseRenames = (changes) => changes.filter(c => c.type === 'D')
    .flatMap(d => { const a = changes.find(x => x.type === 'A' && x.path.toLowerCase() === d.path.toLowerCase()); return a ? [[d.path, a.path]] : []; });
/**
 * 挑出来要写的和留下不写的里，有没有其实是同一个东西的两条：只改了名字的大小写（Windows 上是同一个文件），或者同一个名字从文件变成了文件夹、从文件夹变成了文件。
 * 拆开写，写回脚本要么整包写不进去，要么把文件删了却不放新的。有就返回一句原因，没有返回空。
 */
function tiedApart(chosen, left) {
    const low = (path) => path.toLowerCase(), under = (a, b) => low(a).startsWith(low(b) + '/');
    for (const c of chosen) {
        const l = left.find(x => low(x.path) === low(c.path) || under(x.path, c.path) || under(c.path, x.path));
        if (l)
            return `「${c.path}」和「${l.path}」是同一个名字（只改了大小写，或者文件和文件夹换了过来），要么都写、要么都留下。这次没有动项目。`;
    }
    return '';
}
/** 只带挑出来那一部分的包，它停在的提交在写回、合进副本之前没有分支指着：挂在这个名字下面，git 自己整理时才不会清掉。一个分支一个；用不着了由 disk.ts 收（prunePicked）。 */
const pickedRef = (t) => PICKED + t.name;
/**
 * 新的一版要顶掉的那一版是用户挑过的（还有没挑的文件）：在新的一版上照实记一笔，界面只在该说的地方说一次（见 types.ts）。
 *  · 那一版已经写回了（只写了一部分），这是插件替它出的剩下的那一版：先写进去的那一部分从此不能在界面上撤销（rest）。
 *    剩下的那一版还没写就又被顶掉（插件合出来的、重新出的包），这一笔跟着走：先写进去的还是撤销不了。
 *  · 那一版还没写、这一版是插件合出来的：他去掉的勾没有带过来，这一版里又是全部文件（pickLost）。
 */
function replacesPicked(t, merged) {
    const old = t.package, left = Boolean(old?.pickedFrom?.left.length);
    if (t.status === 'written-back')
        return left ? { rest: true } : {};
    return { ...old?.rest && !old.landed ? { rest: true } : {}, ...left && merged && t.status === 'packaged' ? { pickLost: true } : {} };
}
/** 写回、撤销时插件又造了几个等着换过去的提交：记下是哪些，只留最近几十个（比下面往回看的步数多）。 */
const madeToo = (made, ...commits) => [...made ?? [], ...commits].slice(-60);
/** 出“剩下的那一版”时，顺着副本的提交往回最多看这么多个；再多就不看了，当成看不准。 */
const REST_STEPS = 40;
const REST_STOPPED = '剩下的没出成：出到一半停下了（项目暂停了、让它停下了、它自己开工了，或者这期间它的副本、手上这一版又动过），没有出新的一版。还要出就再点一次。';
const REST_NOT_READY = '剩下的没出成：这个分支的副本还没换到项目现在的样子（上一次换到一半，或者它有东西要自己先收拾），插件不替它动。在下面跟它说一声，让它交付，没写回的会跟着新的一版一起出来。';
const REST_MORE = '剩下的没出成：这个分支的副本里，除了它交付过的那一版，还有交付以后才有、还没交付的改动（比如它自己又改过，或者检查命令留下了文件），插件不能替它交出去。在下面让它交付，没写回的会跟着新的一版一起出来。';
const REST_UNSURE = '剩下的没出成：插件没能确认这个分支的副本里只有它交付过的改动，所以没有替它出。在下面让它交付，没写回的会跟着新的一版一起出来。';
/** 交付那一套里报的错是写给模型的：给用户看时只留第一行，提到工具名的那几句去掉。 */
const forOwner = (text) => text.split('\n')[0].split(/(?<=。)/).filter(s => !/thread_[a-z_]+/.test(s)).join('').trim();
/** 副本刚放回原样时告诉分支的话。what：是哪件事没做完（换基线，或者退回）。 */
export const settledText = (saved, what = '开工前换基线没做完，你的副本已经放回换之前的样子') => `${what}。放回之前的内容都存着：git diff HEAD ${saved.slice(0, 12)} --stat 看有哪些，git show ${saved.slice(0, 12)}:路径 看内容。里面有你自己改过、现在副本里没有的，照着重新写进去（不是你改的不用管）。`;
/** 上次退回没做完、副本刚放回退之前的样子时，settledText 的开头。 */
export const BACK_SETTLED = '上次把文件退回去没做完，你的副本已经放回退之前的样子';
/**
 * 要写的这些位置里，哪些现在被“被忽略的文件”占着：就是它，或者它是个文件夹、要写的文件在它里面，或者它在某个要写成文件的位置下面。
 * ignored 是 git 列出来的（文件夹带着结尾的斜杠）。Windows 上文件名不分大小写，比的时候也不分。
 */
export function inTheWay(ignored, written) {
    const files = new Set(written.map(p => p.toLowerCase())), dirs = new Set();
    for (const p of files)
        for (let at = p.lastIndexOf('/'); at > 0; at = p.lastIndexOf('/', at - 1))
            dirs.add(p.slice(0, at));
    return ignored.filter((raw) => {
        const e = raw.replace(/\/+$/, '').toLowerCase();
        if (files.has(e) || dirs.has(e))
            return true;
        for (let at = e.lastIndexOf('/'); at > 0; at = e.lastIndexOf('/', at - 1))
            if (files.has(e.slice(0, at)))
                return true;
        return false;
    });
}
/**
 * 要放回去的位置上有被忽略的文件：照着放，git 会直接盖掉它们，谁也找不回来。报这个错的时候，副本里的文件一个都还没动。
 * 不写成 UserFacingError 的子类：这个文件和 service.ts 互相引用，在最外层用到它的时候它可能还没定义好。
 */
const blockedError = (paths) => Object.assign(new UserFacingError(`这些被忽略的文件（或文件夹）正占着要放回去的位置，照着放会把它们盖掉，而且找不回来：${paths.slice(0, 8).join('、')}${paths.length > 8 ? ` 等 ${paths.length} 处` : ''}。先把它们挪走或删掉`), { inTheWay: true });
/** 这个错是不是“有被忽略的文件挡着，一个文件都没动”。 */
export const blockedBy = (error) => error?.inTheWay === true;
export class Delivery {
    service;
    constructor(service) {
        this.service = service;
    }
    git(policy, cwd, args, env, allowedExitCodes) {
        return this.service.git(policy, cwd, args, { timeoutMs: 30 * 60_000, ...env ? { env } : {}, ...allowedExitCodes ? { allowedExitCodes } : {} });
    }
    /**
     * 这个副本在工作仓库里的 git 管理目录（<工作仓库>\.git\worktrees\<名>）。按仓库自己的记录找，
     * 不读副本里的 .git 文件：那个文件分支改得到，照它走就可能被引到别的 git 设置上。
     */
    adminDir(project, t) {
        const root = join(project.workRepo, '.git', 'worktrees');
        const want = resolve(t.worktreePath, '.git').toLowerCase();
        for (const name of existsSync(root) ? readdirSync(root) : []) {
            let own = false;
            try {
                own = resolve(readFileSync(join(root, name, 'gitdir'), 'utf8').trim()).toLowerCase() === want;
            }
            catch { /* 不是副本的记录 */ }
            if (own) {
                this.dropStaleLocks(project, t, join(root, name));
                return join(root, name);
            }
        }
        throw new UserFacingError(`工作仓库里没有这个副本的记录（${t.worktreePath}），不能提交或合并`);
    }
    /** 上次 DSH 被强行关掉时，正跑着的 git 会留下锁，这个分支以后就什么都做不了。这次启动后第一次碰这个副本时清掉：那时还没有自己的 git 在跑，分支的沙箱也写不到这里。 */
    static unlocked = new Set();
    dropStaleLocks(project, t, admin) {
        if (Delivery.unlocked.has(admin))
            return;
        Delivery.unlocked.add(admin);
        for (const lock of [join(admin, 'index.lock'), join(admin, 'HEAD.lock'), ...t.branch ? [join(project.workRepo, '.git', 'refs', 'heads', ...t.branch.split('/')) + '.lock'] : []]) {
            if (!existsSync(lock))
                continue;
            try {
                rmSync(lock);
                log.warn('基线', `${t.name}：清掉了上次没正常退出留下的锁`, undefined, { 文件: lock });
            }
            catch (error) {
                log.warn('基线', `${t.name}：上次留下的锁清不掉`, error, { 文件: lock });
            }
        }
    }
    /**
     * 在副本里跑 git，git 目录固定用工作仓库里的那一份。
     * 一定要是 async：工作仓库里没有这个副本的记录时，得到的是一次普通的失败。不然它会在一串并排的命令中间当场抛出来，
     * 排在它前面、已经发出去的那条就成了没人接的失败，DSH 遇到没人接的失败会整个退出。
     * 副本收走了、还没建回来核对过的（disk.ts 的 copyAway）一条都不跑：原处就算有个文件夹，也可能只是建到一半的半个副本。要用副本的地方都先过 prep.ensure，正常走不到这里。
     */
    async worktreeGit(project, t, policy, args, allowedExitCodes = [0], more = {}) {
        if (this.service.disk.away(this.service.threads.get(t.id) ?? t))
            throw new UserFacingError(`${calledName(t)}的副本收走了，还没建回来，现在不能动它`);
        return this.service.git(policy, t.worktreePath, [`--git-dir=${this.adminDir(project, t)}`, `--work-tree=${t.worktreePath}`, '-c', 'core.quotePath=false', ...args], { timeoutMs: 30 * 60_000, allowedExitCodes, ...more });
    }
    /** 副本现在的样子，一次问全：没解决的冲突、有没有没提交的改动、是不是合并到一半、在哪个提交上。 */
    async copyState(project, t, policy, signal) {
        const more = signal ? { signal } : {};
        const [left, status, merge, head] = await Promise.all([
            this.unmerged(project, t, policy, signal),
            this.worktreeGit(project, t, policy, ['--no-optional-locks', 'status', '--porcelain', '--', ...NOT_OFFICE_TEMP], [0], more),
            this.worktreeGit(project, t, policy, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], [0, 1], more),
            this.worktreeGit(project, t, policy, ['rev-parse', 'HEAD'], [0], more),
        ]);
        return { left, dirty: Boolean(status.stdout.trim()), merging: merge.exitCode === 0, head: head.stdout.trim() };
    }
    /**
     * 副本里有没有只改了大小写的文件名。平常那条 status 看不出来（Windows 上 git 不分大小写），这里让它分着看一遍。
     * 开工存点时用：没有别的改动、只改了名字大小写的，也要存一份。
     */
    async caseDrift(project, t, policy, signal) {
        return Boolean((await this.worktreeGit(project, t, policy, ['-c', 'core.ignorecase=false', '--no-optional-locks', 'status', '--porcelain', '--', ...NOT_OFFICE_TEMP], [0], signal ? { signal } : {})).stdout.trim());
    }
    /** 副本里有没有改了还没交的东西。 */
    async dirty(t) {
        const project = this.service.projects.get(t.projectId);
        if (!project || !t.worktreePath)
            return false;
        return Boolean((await this.worktreeGit(project, t, this.service.policyFor(project), ['--no-optional-locks', 'status', '--porcelain', '--', ...NOT_OFFICE_TEMP])).stdout.trim());
    }
    /**
     * 副本比项目多了、改了、少了哪些：从它和主线分开的地方算起，提交过的、没提交的、还没进 git 的都算（写回过的已经在主线里，不算）。
     * hidden 是 cards 里面 git 不管的那几个（忽略规则挡着的）。只看不改，给 cards-only.ts 用。
     */
    async beside(t, cards) {
        const project = this.service.projects.get(t.projectId);
        if (!project || !t.worktreePath)
            return { changes: [], hidden: [] };
        const run = async (args) => (await this.worktreeGit(project, t, this.service.policyFor(project), ['--no-optional-locks', ...args])).stdout;
        const [diff, fresh, hidden] = await Promise.all([
            run(['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', '--merge-base', 'main', '--', ...NOT_OFFICE_TEMP]),
            run(['ls-files', '-z', '--others', '--exclude-standard', '--', ...NOT_OFFICE_TEMP]),
            cards.length ? run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...cards.map(p => ':(literal)' + p)]) : '',
        ]);
        return { changes: [...parseNameStatusZ(diff), ...fresh.split('\0').filter(Boolean).map(path => ({ type: 'A', path }))], hidden: hidden.split('\0').filter(Boolean) };
    }
    /** 在分支的副本里跑一条 git，git 目录照工作仓库自己的记录找（见 adminDir）。副本刚建好、要带本地文件和跑准备命令时用（prepare.ts）。 */
    copyGit(project, t, args, allowedExitCodes) {
        return this.worktreeGit(project, t, this.service.policyFor(project), args, allowedExitCodes);
    }
    /** 还没解决的冲突文件。 */
    async unmerged(project, t, policy, signal) {
        return (await this.worktreeGit(project, t, policy, ['diff', '--name-only', '--diff-filter=U', '-z'], [0], signal ? { signal } : {})).stdout.split('\0').filter(Boolean);
    }
    /**
     * 用户亲手把分支标成已完成：副本里没交付的改动（新写的、改的、删的）这就替它提交进它的 git 分支，以后收走、重新启用都是现在这个样子。
     * 这一刻缺的文件就当成是它删的。不在这时候存下，重新启用时分不清是它删的还是副本坏了，只能都放回来（disk.ts 的 usable）。
     * 存了返回各有几个；没有没交付的改动返回 undefined；存不了（副本只剩半个、欠着准备、换到一半、合并到一半、有冲突标记）往外抛，原因是写给用户看的。
     */
    async keep(threadId) {
        const service = this.service, first = service.threads.get(threadId), project = first && service.projects.get(first.projectId);
        if (!first || !project || !first.worktreePath || !first.branch || service.disk.away(first))
            return undefined;
        const policy = service.policyFor(project);
        return service.withProjectLock(project.id, async () => {
            const t = service.threads.get(threadId);
            // 等锁的这一会儿他又重新启用了：它接着干它的，不替它存
            if (!t?.worktreePath || t.status !== 'resolved' || service.disk.away(t))
                return undefined;
            if (t.moving || t.rewinding || (t.mergedAhead && !t.mergedAhead.handed) || Delivery.merging(t))
                throw new UserFacingError('它的副本正换到一半');
            const now = await this.copyState(project, t, policy);
            if (now.merging || now.left.length)
                throw new UserFacingError('它合并到一半，还有冲突没解决');
            await this.renameCase(project, t, policy);
            if (!await this.commitWork(project, t, policy, `标成已完成时存下：${t.title}`))
                return undefined;
            const changes = parseNameStatusZ((await this.worktreeGit(project, t, policy, ['diff', '--no-renames', '--name-status', '-z', 'HEAD~1', 'HEAD'])).stdout);
            const count = (type) => changes.filter(c => c.type === type).length;
            return { added: count('A'), changed: changes.length - count('A') - count('D'), deleted: count('D') };
        });
    }
    /**
     * 副本是不是只剩半个。DSH 建副本、收副本都不是一下子的事，断在半路就留下半个；照它提交，缺的文件全算成“删掉了”，出的包会删用户的文件。
     * 这里只认一样分支干活弄不出来的：副本里的 .git 没了（收副本时最先删的就是它）。索引没了的（建副本时最后才写索引）归 disk.away 管，会照它的 git 分支重建。
     * 别的缺文件分不清是不是它自己删的，照旧放行，写回前的改动清单里看得到。只剩半个就抛错：不提交、不换基线。
     */
    mustBeWhole(project, t) {
        // 仓库里连它的记录都没有的，照旧由 adminDir 说那一句
        this.adminDir(project, t);
        if (existsSync(join(t.worktreePath, '.git')))
            return;
        log.warn('交付', `${t.name} 的副本只剩半个（里面的 .git 不见了），没有替它提交`, undefined, { 副本: t.worktreePath });
        throw new UserFacingError(`${calledName(t)}的副本坏了（里面的 .git 不见了，多半是建副本或收副本时被打断），文件不全。插件没有替它提交：照现在的样子提交，缺的文件都会算成“删除”。不要再改这个副本、不要再交付，告诉用户这个分支的副本坏了，请他让中控照最新的项目另开一个分支来做；副本里还在的文件没有动。`);
    }
    /**
     * 替分支把副本里的改动提交到它自己的 git 分支。DSH 0.3 起，分支的沙箱只能写自己的副本，写不到仓库的 .git，
     * 自己 git commit 会被拒绝，所以由本包来提交。冲突标记还没清掉就不提交。
     */
    async commitWork(project, t, policy, message, known) {
        // 副本还欠着准备（prepare.ts）：准备命令改过的文件可能还没改回去，这时候提交，就把它的改动提交成分支的了。开工、交付都先过 prep.ensure，正常走不到这里
        const now = this.service.threads.get(t.id);
        if (now && this.service.prep.owes(now))
            throw new UserFacingError(`${calledName(t)}的副本还没准备好，现在不能替它提交`);
        // 帮手还占着副本（正在写的，停着等用户、写到一半的）：各条路子进来之前都看过（service.inUse），这里再守一道，半截的活绝不提交
        if (now && this.service.kidsHold(now))
            throw new UserFacingError(`${calledName(t)}派的子 Agent 还没做完，现在不能替它提交`);
        this.mustBeWhole(project, t);
        const { left, dirty, merging } = known ?? await this.copyState(project, t, policy);
        const marked = left.filter(path => {
            try {
                return /^(<{7}|>{7}) /m.test(readFileSync(join(t.worktreePath, path), 'utf8'));
            }
            catch {
                return false;
            }
        });
        if (marked.length)
            throw new UserFacingError(`这些文件里还有冲突标记（<<<<<<< / >>>>>>>），处理完再调用：\n${marked.join('\n')}`);
        if (!dirty && !merging)
            return false;
        await this.worktreeGit(project, t, policy, ['add', '-A', '--', ...NOT_OFFICE_TEMP]);
        await this.worktreeGit(project, t, policy, ['commit', '-q', '-m', message.trim().split('\n')[0].slice(0, 120) || t.title]);
        return true;
    }
    /** 只改了大小写的文件名：Windows 上 git 看不出来，替分支记成改名。paths、more：存样子时用的是另一份索引，里面有哪些路径由它给。 */
    async renameCase(project, t, policy, paths, more = {}) {
        const seen = new Map(); // 目录 → 小写名 → 磁盘上真正的名字
        const real = (path) => {
            const parts = [];
            for (const part of path.split('/')) {
                const dir = parts.join('/');
                if (!seen.has(dir)) {
                    try {
                        seen.set(dir, new Map(readdirSync(join(t.worktreePath, dir)).map(n => [n.toLowerCase(), n])));
                    }
                    catch {
                        return undefined;
                    }
                }
                const name = seen.get(dir).get(part.toLowerCase());
                if (name === undefined)
                    return undefined;
                parts.push(name);
            }
            return parts.join('/');
        };
        for (const path of paths ?? (await this.worktreeGit(project, t, policy, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean)) {
            const now = real(path);
            if (now && now !== path)
                await this.worktreeGit(project, t, policy, ['--literal-pathspecs', 'mv', '-f', '--', path, now], [0], more);
        }
    }
    /** 把用户说了不许动的文件改回主线上的样子（分支用命令绕过守门改了也没用），返回还原了哪些。 */
    async restoreProtected(project, t, policy) {
        if (!project.protectedPaths?.length)
            return [];
        const base = (await this.git(policy, project.workRepo, ['merge-base', 'main', t.branch])).stdout.trim();
        const changed = parseNameStatusZ((await this.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', base, t.branch])).stdout)
            .filter(c => this.service.protectedBy(project, t, c.path));
        if (!changed.length)
            return [];
        for (const c of changed) {
            await this.worktreeGit(project, t, policy, ['--literal-pathspecs', ...(c.type[0] === 'A' ? ['rm', '-q', '-f', '--', c.path] : ['checkout', '-q', base, '--', c.path])]);
        }
        await this.worktreeGit(project, t, policy, ['commit', '-q', '-m', '还原用户不许动的文件']);
        return changed.map(c => c.path);
    }
    // ---------- 基线：开工前核对，写回后换新，撤销后留住改动 ----------
    /**
     * 把 commit 合进副本。撞上了就放回原样，返回撞上的文件（要解决冲突用 thread_merge_main）。
     * 写回后的新基线和副本里的内容本来就一样，正常情况下不会撞。
     * record：合好以后要跟着记下的，和“换完了”在同一下写进登记。中间 DSH 被关掉，要么还标着没换完（下次照 moving 放回去），要么都记上了，不会合了却没记。
     */
    async take(project, t, policy, commit, record) {
        // 先在库里试合一遍，不碰副本里的文件：撞上了就什么都不动
        const [trial, head] = await Promise.all([
            this.worktreeGit(project, t, policy, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', commit], [0, 1]),
            this.worktreeGit(project, t, policy, ['rev-parse', 'HEAD']),
        ]);
        if (trial.exitCode === 1)
            return [...new Set(trial.stdout.split('\0').slice(1).filter(Boolean))];
        await this.service.updateThread(t.id, { moving: head.stdout.trim() });
        try {
            await this.worktreeGit(project, t, policy, ['merge', '--no-edit', commit]);
        }
        catch (error) {
            await this.settle(project, this.service.threads.get(t.id), policy).catch(e => log.error('基线', `${t.name}：换到一半，没能放回原样`, e));
            throw error;
        }
        await this.service.updateThread(t.id, { ...await record?.(), moving: undefined });
        return [];
    }
    /** 换基线只做了一半（文件被别的程序开着、DSH 被关掉）：把副本放回换之前的样子。放之前先存一份，什么都不会丢。 */
    async settle(project, t, policy) {
        if (!t.moving)
            return '';
        // 真没换完的，副本停在换之前的那个提交上，或者正好是合出来的那一个（它的头一个上一版就是换之前的）。都不是，就是换完以后又往前走过了：登记是旧的，照着放回去会丢掉后来交的
        const at = (await this.worktreeGit(project, t, policy, ['rev-list', '--parents', '-n', '1', 'HEAD'])).stdout.trim().split(' ');
        if (at[0] !== t.moving && at[1] !== t.moving) {
            await this.service.updateThread(t.id, { moving: undefined });
            log.warn('基线', `${t.name}：登记里记着换基线没做完，可副本早就换好、又往前走过了，没有放回去`, undefined, { 登记里换之前的: t.moving, 副本现在在: at[0] });
            return '';
        }
        await this.worktreeGit(project, t, policy, ['add', '-A']);
        const tree = (await this.worktreeGit(project, t, policy, ['write-tree'])).stdout.trim();
        const saved = await this.pin(project, policy, tree, t.moving, `${t.name} 换基线没做完时的样子`, `refs/tercet-dsh/saved/${t.name}-${compactStamp()}`);
        await this.worktreeGit(project, t, policy, ['reset', '--hard', '-q', t.moving]);
        await this.service.updateThread(t.id, { moving: undefined });
        log.warn('基线', `${t.name}：上次换基线没做完，已放回换之前的样子`, undefined, { 当时的样子存在: saved });
        // 本来就和换之前一样，没什么要取回的
        return (await this.git(policy, project.workRepo, ['diff', '--quiet', '--no-ext-diff', t.moving, saved], undefined, [0, 1])).exitCode ? saved : '';
    }
    /**
     * 不是它开工的时候把副本放回原样（点写回时、写回后在后台换基线时）：没有人等着听。存下了东西就记在登记里（savedAside），
     * 它下次开工时由 refresh 照平时那样告诉它去哪里取。返回存下的那一份，没有就是空的。
     */
    async settleAside(project, t, policy) {
        const saved = await this.settle(project, t, policy);
        if (saved)
            await this.service.updateThread(t.id, { savedAside: saved });
        return saved;
    }
    /** 分支已经干完活才发现开工时的基线没换好：放回原样会把这一轮的改动也放回去，要告诉它去哪里取，不能当成“没有改动”。 */
    async settleOrStop(project, t, policy) {
        const saved = await this.settle(project, t, policy);
        if (saved)
            throw new UserFacingError(settledText(saved) + '补好以后再调用一次。');
    }
    // ---------- 存下副本的样子、把副本放回一个样子（分支里退回用，见 rewind.ts；存成提交、挂上 ref 那一步和上面换基线没做完时是同一个） ----------
    /** 把一棵树存成一个提交，挂在 ref 上。 */
    async pin(project, policy, tree, parent, message, ref, signal) {
        const more = { timeoutMs: 30 * 60_000, ...signal ? { signal } : {} };
        const saved = (await this.service.git(policy, project.workRepo, ['commit-tree', tree, '-p', parent, '-m', message], more)).stdout.trim();
        await this.service.git(policy, project.workRepo, ['update-ref', ref, saved], more);
        return saved;
    }
    /**
     * 副本现在的样子是哪棵树，和交付时替它提交看到的一样：没提交的、没进 git 的都算，只改了大小写的名字照磁盘上的记，
     * 被忽略的文件和 ~$ 开头的 Office 临时文件不算。
     * 用一份临时的索引算（抄副本自己的那份，所以快），副本自己的索引不动：动了的话，它后来才写进 .gitignore 的文件会被当成早就进了 git，交付时带进包里。
     * name：临时索引叫什么，后台存点的和占着项目锁的那几处各用各的，不会撞。signal：不想等了就停下。
     * 副本里有嵌套的 git 仓库时，它里面的文件存不进来，照这个样子放不回去，所以报错；nested 是只为留个底、不指望照它放回去的时候用。
     */
    async treeNow(project, t, policy, more = {}) {
        const admin = this.adminDir(project, t), index = join(admin, `tercet-dsh-${more.name ?? 'back'}-index`), own = { env: { GIT_INDEX_FILE: index }, ...more.signal ? { signal: more.signal } : {} };
        const clear = () => { for (const left of [index, index + '.lock'])
            rmSync(left, { force: true }); };
        try {
            // 上次存到一半 DSH 被关掉，会留下一把锁：这份索引只有这里用，直接清掉
            clear();
            if (existsSync(join(admin, 'index')))
                copyFileSync(join(admin, 'index'), index);
            await this.worktreeGit(project, t, policy, ['add', '-A', '--', ...NOT_OFFICE_TEMP], [0], own);
            const listed = (await this.worktreeGit(project, t, policy, ['ls-files', '-s', '-z'], [0], own)).stdout, inside = gitlinkPaths(listed);
            if (inside.length && !more.nested)
                throw new UserFacingError(`副本里有嵌套的 git 仓库（${inside.slice(0, 5).join('、')}），它里面的文件存不下来，也就放不回去`);
            await this.renameCase(project, t, policy, listed.split('\0').filter(Boolean).map(entry => entry.slice(entry.indexOf('\t') + 1)), own);
            return (await this.worktreeGit(project, t, policy, ['write-tree'], [0], own)).stdout.trim();
        }
        finally {
            clear();
        }
    }
    /** 把副本现在的样子整个存成一个提交，挂在 ref 上。副本自己的文件、索引、所在的提交都不动。 */
    async keepState(project, t, policy, parent, message, ref, more = {}) {
        const tree = await this.treeNow(project, t, policy, more);
        more.signal?.throwIfAborted();
        return this.pin(project, policy, tree, parent, message, ref, more.signal);
    }
    /**
     * 把副本里的文件从 from 的样子换成 to 的样子。只动这两个样子里有的文件：别的（被忽略的、后来多出来的）一个不碰，副本所在的提交不动。
     * 副本现在不一定正好是 from（上一次换到一半断了也行）：先把索引换成 from（只换索引；没变的文件，索引里记的大小和时间留着，不用把整个副本重读一遍），
     * 再让它照实记下不一样的那些文件眼下的样子，然后换，所以不管断在哪一步，重来一遍都能做完；
     * 已经是 to 那样的文件不重写（正被别的程序开着也不碍事）。删什么不看忽略规则：换到一半时 .gitignore 自己可能就是半新半旧的。
     * 要写的位置上现在有被忽略的文件（或文件夹），就不换，报错（blockedBy 认得出）；这时文件一个都还没动。
     * 返回换完以后多出来的：既不在 to 里、又不算被忽略的文件（整个文件夹都是的只说文件夹）。有，就说明副本没有正好成为 to；
     * 多半是原来被忽略着的东西，忽略规则跟着换回去以后不再被忽略了。只是列出来，不去读它们的内容。
     */
    async putTree(project, t, policy, from, to) {
        const list = join(this.adminDir(project, t), 'tercet-dsh-swap.lst'), git = (args, allowed) => this.worktreeGit(project, t, policy, args, allowed);
        try {
            const [diff] = await Promise.all([this.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', from, to]), git(['read-tree', '--reset', from])]);
            const changes = parseNameStatusZ(diff.stdout), written = changes.filter(c => c.type[0] !== 'D').map(c => c.path);
            // 要写的位置上，现在有没有被忽略的文件占着。要先查这个、再往索引里记：记进索引的就不算“被忽略的”了，查不出来
            const ignored = (await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])).stdout.split('\0').filter(Boolean), blocked = [];
            for (const entry of inTheWay(ignored, written)) {
                // 正好就是要写的那个文件，内容也已经是要写成的样子（上一次换到一半留下的，这会儿的忽略规则又正好盖着它）：不算挡着
                const path = written.find(p => p.toLowerCase() === entry.toLowerCase());
                const [have, want] = path ? await Promise.all([git(['hash-object', '--', path], [0, 1, 128]), this.git(policy, project.workRepo, ['rev-parse', '-q', '--verify', `${to}:${path}`], undefined, [0, 1, 128])]) : [];
                if (!have || have.exitCode !== 0 || have.stdout.trim() !== want.stdout.trim())
                    blocked.push(entry);
            }
            if (blocked.length)
                throw blockedError(blocked);
            // 这两个样子不一样的那些位置，磁盘上眼下是什么就记成什么。文件夹不记（不能把里面被忽略的东西也卷进索引）；to 里才有、磁盘上还没有的，没什么可记
            const actual = changes.filter((c) => {
                try {
                    return !lstatSync(join(t.worktreePath, c.path)).isDirectory();
                }
                catch {
                    return c.type[0] !== 'A';
                }
            }).map(c => c.path);
            if (actual.length) {
                writeFileSync(list, actual.map(p => p + '\0').join(''), 'utf8');
                await git(['--literal-pathspecs', 'add', '-f', '-A', `--pathspec-from-file=${list}`, '--pathspec-file-nul']);
            }
            // 没动过的文件和索引对上号，下一步才不会把整个副本重写一遍
            await git(['update-index', '-q', '--refresh'], [0, 1]);
            await git(['read-tree', '--reset', '-u', to]);
            return (await git(['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z', '--', ...NOT_OFFICE_TEMP])).stdout.split('\0').filter(Boolean);
        }
        finally {
            rmSync(list, { force: true });
            // 索引放回副本所在的提交：没提交的改动还是没提交的样子。这一下没做成不算没换成：下一次提交、下一次换的时候索引自己会对上
            await git(['reset', '-q']).catch(error => log.warn('退回', `${t.name}：换完文件以后没能把索引放回去（文件不受影响）`, error));
        }
    }
    /**
     * 退回只做了一半（文件被别的程序开着、DSH 被关掉）：照登记把副本放回退之前存下的样子，所以副本要么全是原样、要么全是退到的那个点。
     * 放之前先把这时的样子存一份。里面有既不是退之前、也不是退到的那个样子的内容（换到一半以后又有人往副本里写过东西），就返回存下来的那个提交：
     * 叫它的人要告诉分支去哪里取，不能当成什么都没发生。只是换到一半的，返回空的。
     * 放不回去就抛错，记号留着，下次再放；这期间不能提交、合并、出包，分支的工具也不放行（index.ts）。要在项目锁里调用。
     */
    async settleBack(project, t, policy) {
        if (!t.rewinding)
            return '';
        const { from, to } = t.rewinding;
        let half = '', extra = false;
        try {
            half = await this.keepState(project, t, policy, from, `${t.name} 退回没做完时的样子`, `refs/tercet-dsh/saved/${t.name}-${compactStamp()}`, { nested: true });
            const differs = async (other) => new Set((await this.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', '-z', half, other])).stdout.split('\0').filter(Boolean));
            const [before, after] = await Promise.all([differs(from), differs(to)]);
            extra = [...before].some(path => after.has(path));
            await this.putTree(project, t, policy, to, from);
        }
        catch (error) {
            log.warn('退回', `${t.name}：上次退回没做完，这次也没能放回原样`, error);
            throw new UserFacingError(`上次退回没做完，副本里的文件停在半路，现在放不回原样：${error instanceof UserFacingError ? error.message : '多半有文件正被别的程序开着。' + this.service.describeError(error).slice(0, 300)}`);
        }
        await this.service.threads.update(t.id, cur => ({ ...cur, rewinding: undefined }));
        log.warn('退回', `${t.name}：上次退回没做完，已放回退之前的样子`, undefined, { 退之前的样子: from, 放回之前的样子存在: half, 里面有两边都没有的内容: extra });
        return extra ? half : '';
    }
    /** 分支已经干完活才发现上次退回没放回原样：放回去会把它这一轮改的也放回去，要告诉它去哪里取，不能照样出包。 */
    async settleBackOrStop(project, t, policy) {
        const saved = await this.settleBack(project, t, policy);
        if (saved)
            throw new UserFacingError(settledText(saved, BACK_SETTLED) + '补好以后再调用一次。');
    }
    /** 把等着的新基线（写回、撤销留下的）合进副本。已经合好的从登记里划掉。 */
    async takeWaiting(project, t, policy) {
        let main;
        for (const next of t.toMerge ?? []) {
            let clash = [];
            main = next.main || undefined;
            try {
                clash = await this.take(project, t, policy, next.commit);
            }
            catch (error) {
                // 只有那个提交真的不在了（工作仓库被清理过）才划掉，后面直接合主线；一时的错留着，下次再试
                if ((await this.git(policy, project.workRepo, ['cat-file', '-e', `${next.commit}^{commit}`], undefined, [0, 1, 128])).exitCode === 0)
                    throw error;
                log.warn('基线', `${t.name}：写回时记下的基线用不了，改用现在的主线`, error);
                main = undefined;
            }
            if (clash.length)
                return { clash };
            await this.service.updateThread(t.id, cur => ({ ...cur, ...main ? { basedOn: main } : {}, toMerge: cur.toMerge?.filter(m => m.commit !== next.commit) }));
            // 只写了挑出来一部分时挂的那个名字（pickLocked）：副本合进了它指的提交，就用不着了。还指着这个提交才去掉，后来又挑过一回的不动
            if (next.commit === t.package?.pickedFrom?.join)
                await this.git(policy, project.workRepo, ['update-ref', '-d', pickedRef(t), next.commit], undefined, [0, 1, 128]).catch(error => log.warn('基线', `${t.name}：挑文件时挂的名字没去掉（不影响使用）`, error));
        }
        return { clash: [], main };
    }
    /** 旧版插件写回的包没记下新基线：在主线历史里找到写回那一刻，补上。 */
    async backfillLanded(project, t, policy, wasWritten = t.status === 'written-back' || t.resolvedFrom === 'written-back') {
        const pkg = t.package;
        if (!pkg?.changes || pkg.landed || !wasWritten)
            return t;
        // 只看动过这个包里文件的那几次
        const recent = (await this.git(policy, project.workRepo, ['--literal-pathspecs', 'rev-list', '--first-parent', '-n', '30', 'main', '--', ...pkg.paths.slice(0, 60)])).stdout.split('\n').map(s => s.trim()).filter(Boolean);
        for (const main of recent) {
            const same = !(await this.git(policy, project.workRepo, ['--literal-pathspecs', 'diff', '--no-renames', '--name-only', '-z', main, pkg.head, '--', ...pkg.paths.slice(0, 300)])).stdout;
            if (same)
                return this.landed(project, t, policy, main);
        }
        return t;
    }
    /** 写回成功：这个包的改动从此是项目的一部分，分支从写回后的样子接着往下算。 */
    async landed(project, t, policy, main, hidden = []) {
        // hidden：写进去了、主线却不收的文件（被项目的忽略规则挡住），副本里要留着
        const tree = hidden.length ? await this.treeWith(project, t, policy, main, t.package.head, hidden) : `${main}^{tree}`;
        const commit = (await this.git(policy, project.workRepo, ['commit-tree', tree, '-p', t.package.head, '-p', main, '-m', `已写回：${t.package.name}`])).stdout.trim();
        // 只写了用户挑出来的那一部分（pickLocked）：这一版停在的那个提交不在分支上。先让副本认得它（join，内容和副本里的一样），
        // 再合新基线时，没挑的那些就和“出包以后又做的活”一样留在副本里，不会跟着新基线没了，也不会和自己写回的撞上
        const seam = t.package.pickedFrom?.join;
        return this.service.updateThread(t.id, cur => ({ ...cur, package: { ...cur.package, landed: commit, undone: undefined }, toMerge: [...cur.toMerge ?? [], ...seam && !cur.toMerge?.some(m => m.commit === seam) ? [{ commit: seam, main: '' }] : [], { commit, main }], madeBases: madeToo(cur.madeBases, commit) }));
    }
    /** 撤销了写回：项目退回去了，但改动还是这个分支的“没写回的改动”，不能跟着项目一起没了。要在项目锁里、同步之后调用。 */
    async restoreWork(project, t, policy, main) {
        const pkg = t.package;
        if (!pkg.landed)
            return this.service.updateThread(t.id, cur => ({ ...cur, package: { ...cur.package, undone: undefined } }));
        const make = async (tree, message, ...parents) => (await this.git(policy, project.workRepo, ['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message])).stdout.trim();
        const differs = async (from) => (await this.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', '-z', from, main])).stdout.split('\0').filter(p => pkg.paths.includes(p));
        // 撤销以后、同步之前，用户又亲手改了这些文件：既不是写回前的样子，也不是这个包的样子
        const [old, packed] = await Promise.all([differs(pkg.base), differs(pkg.head)]), twins = caseRenames(pkg.changes ?? []).flat();
        const edited = old.filter(p => packed.includes(p) && !twins.includes(p));
        let next;
        if (!edited.length)
            next = [{ commit: await make(await this.treeWith(project, t, policy, main, pkg.head, pkg.paths), `撤销写回：${pkg.name}`, pkg.landed, main), main }];
        else {
            // 先造出“刚撤销完”的样子，再让用户的改动从那里正常合进来：改到同一处会撞上，由分支去合，不会悄悄盖掉
            const undone = await make(await this.treeWith(project, t, policy, main, pkg.base, pkg.paths), `刚撤销完：${pkg.name}`, `${pkg.landed}^2`);
            const mine = await make(await this.treeWith(project, t, policy, undone, pkg.head, pkg.paths), `撤销写回：${pkg.name}`, pkg.landed, undone);
            next = [{ commit: mine, main: '' }, { commit: await make(`${main}^{tree}`, `撤销后用户又改了：${edited.length} 个文件`, main, undone), main }];
        }
        // 这里面已经包含写回时的那个，前面排着的不用再合。只有 join 要留着（只写了挑出来的一部分、副本还没认得那个提交）：它得排在最前面，见 landed
        return this.service.updateThread(t.id, cur => ({ ...cur, package: { ...cur.package, landed: undefined, undone: undefined }, toMerge: [...(cur.toMerge ?? []).filter(m => m.commit === pkg.pickedFrom?.join), ...next], madeBases: madeToo(cur.madeBases, ...next.map(n => n.commit)) }));
    }
    /** base 的样子，但 paths 这些文件换成 from 里的（from 里没有的就去掉）。返回一棵 git 树。 */
    async treeWith(project, t, policy, base, from, paths) {
        const dir = join(project.workRepo, '.agents', 'worktrees', '_packages');
        mkdirSync(dir, { recursive: true });
        const index = join(dir, `tree-${t.name}-index`), list = join(dir, `tree-${t.name}.lst`), env = { GIT_INDEX_FILE: index };
        try {
            rmSync(index, { force: true });
            writeFileSync(list, paths.map(p => p + '\0').join(''), 'utf8');
            await this.git(policy, project.workRepo, ['read-tree', base], env);
            await this.git(policy, project.workRepo, ['--literal-pathspecs', 'reset', '-q', from, `--pathspec-from-file=${list}`, '--pathspec-file-nul'], env);
            return (await this.git(policy, project.workRepo, ['write-tree'], env)).stdout.trim();
        }
        finally {
            rmSync(index, { force: true });
            rmSync(list, { force: true });
        }
    }
    /** 撤销写回之后：同步主线，并把改动留在分支里。没做成也记着，下次开工再做。要在项目锁里调用。 */
    async undoneLocked(threadId) {
        const service = this.service, t = await service.updateThread(threadId, cur => ({ ...cur, ...cur.package ? { package: { ...cur.package, undone: true } } : {} }));
        await service.landings.undo(t);
        const project = service.projects.get(t.projectId);
        if (!project)
            return;
        const policy = service.policyFor(project);
        // 旧版插件写回的：趁主线还是写回后的样子，先补上新基线，改动才留得住
        await this.backfillLanded(project, service.threads.get(threadId), policy, true);
        const { head } = await service.syncLocked(project, policy);
        await this.restoreWork(project, service.threads.get(threadId), policy, head);
    }
    /** 开工前核对最新基线，见 service.refreshBaseline。idle：只在分支闲着时做（写回后顺手先做好）。 */
    async refresh(threadId, signal, options = {}) {
        const service = this.service;
        const first = service.threads.get(threadId), project = first ? service.projects.get(first.projectId) : undefined;
        if (!first || !project)
            throw new UserFacingError('找不到这个分支的登记');
        const policy = service.policyFor(project), nothing = (main) => ({ main, moved: false, changes: [], clash: [] });
        // 半秒还没核对完（在同步，或在等别的分支交付）：先让外面回用户一句
        const timer = setTimeout(() => options.slow?.(), 500);
        // 上一轮开工时在后台存的样子（rewind.ts）还没存完就先等一下：两边不能同时动这个副本的索引
        if (service.rewind.isSaving(threadId))
            await service.rewind.settled(threadId);
        return service.withProjectLock(project.id, async () => {
            // 它要用副本了（或者副本这就要换基线）：插件替它合进来、还没出成包的那一次让开，从此只用来标包。
            // 拿到锁以后第一件事就记：后面哪一步不成，它都照样会开工。排队要在进来的那一下就排上，所以不放到锁外面先等一步
            await this.handOver(first);
            // 副本还欠着准备（prepare.ts）：准备命令随时可能起、可能正跑着、可能刚被打断还没收拾，这时候替它提交会把命令改到一半的文件提交成它的改动。等它自己开工、交付时再说。
            // 退回退到一半被打断、还没放回去的（rewind.ts）也一样：放回去时存下的东西要有人听，留给它开工、交付时做
            if (options.idle && (service.inUse(first) || service.prep.owes(service.threads.get(threadId)) || service.threads.get(threadId).rewinding))
                return nothing('');
            // 副本只剩半个：一开工就说，不等它白干一轮、交付时才知道
            this.mustBeWhole(project, first);
            const undone = await this.settleBack(project, service.threads.get(threadId), policy);
            // 放回原样时存下的东西要告诉它去哪里取。这次不是它开工（写回后在后台换基线），没人听：记着（settleAside），等它开工。
            // 这次是开工：刚存下的当场交出去；没有刚存下的，交上回记着的那一份（service.refreshBaseline 告诉了它才划掉）
            const cur = service.threads.get(threadId), settled = options.idle ? await this.settleAside(project, cur, policy) : await this.settle(project, cur, policy);
            const saved = options.idle ? '' : settled || cur.savedAside || '', kept = { ...saved ? { saved } : {}, ...undone ? { undone } : {} }, still = (main) => ({ ...nothing(main), ...kept });
            const { head: main } = await service.latestMain(project, policy, signal);
            signal.throwIfAborted();
            let t = service.threads.get(threadId);
            if (t.basedOn === main && !t.toMerge?.length && !t.package?.undone)
                return still(main);
            const now = await this.copyState(project, t, policy);
            if (now.left.length)
                return still(main); // 正在解决上一次的冲突，先不动它
            t = t.package?.undone ? await this.restoreWork(project, t, policy, main) : await this.backfillLanded(project, t, policy);
            const before = await this.commitWork(project, t, policy, `换基线前保存：${t.title}`, now) ? (await this.worktreeGit(project, t, policy, ['rev-parse', 'HEAD'])).stdout.trim() : now.head;
            const waiting = await this.takeWaiting(project, t, policy);
            const clash = waiting.clash.length || waiting.main === main ? waiting.clash : await this.take(project, t, policy, main);
            const changes = parseNameStatusZ((await this.worktreeGit(project, t, policy, ['diff', '--no-renames', '--name-status', '-z', before, 'HEAD'])).stdout);
            // 变了什么先记着，等真的告诉了分支再划掉：这一步可能是写回后在后台做的，也可能中途被停下
            await service.updateThread(t.id, cur => ({ ...cur, ...clash.length ? {} : { basedOn: main }, unseen: addChanges(cur.unseen ?? [], changes) }));
            return { main, moved: !clash.length, changes, clash, ...kept };
        }, signal).finally(() => clearTimeout(timer));
    }
    /** thread_merge_main：把最新主线合并进这个分支的副本。有冲突就列出文件，分支改完直接 thread_done。 */
    async mergeMain(threadId) {
        const service = this.service;
        const t = service.threads.get(threadId);
        const project = t ? service.projects.get(t.projectId) : undefined;
        if (!t || !project)
            throw new UserFacingError('找不到这个分支的登记');
        if (!t.worktreePath || !t.branch)
            throw new UserFacingError('这个分支还没有自己的副本');
        const policy = service.policyFor(project);
        const conflictText = (files) => [
            `有 ${files.length} 个文件冲突：`, ...files.map(f => '- ' + f),
            '逐个打开，保留用户在项目里的改动，再把你的改动加上去，删掉 <<<<<<<、=======、>>>>>>> 这些标记。改好后直接调用 thread_done，提交由它完成。',
        ].join('\n');
        return service.withProjectLock(project.id, async () => {
            await this.handOver(t);
            const pending = await this.unmerged(project, t, policy);
            if (pending.length)
                return conflictText(pending);
            const { head: main } = await service.syncLocked(project, policy);
            await this.settleBackOrStop(project, service.threads.get(threadId), policy);
            await this.settleOrStop(project, service.threads.get(threadId), policy);
            await this.commitWork(project, t, policy, `合并前保存：${t.title}`);
            // 写回、撤销留下的新基线排在前面：先合它，自己交过的改动才不会和自己撞
            const waiting = await this.takeWaiting(project, await this.backfillLanded(project, service.threads.get(threadId), policy), policy);
            const from = waiting.clash.length ? service.threads.get(threadId).toMerge[0].commit : 'main';
            await service.updateThread(t.id, { moving: (await this.worktreeGit(project, t, policy, ['rev-parse', 'HEAD'])).stdout.trim() });
            const r = await this.worktreeGit(project, t, policy, ['merge', '--no-edit', from], [0, 1, 2, 128]);
            const files = r.exitCode === 0 ? [] : await this.unmerged(project, t, policy);
            if (r.exitCode !== 0 && !files.length) {
                // 合到一半失败（例如副本里有文件被别的程序开着）：放回合之前的样子，不能让半套内容混进分支的改动
                await this.settle(project, service.threads.get(threadId), policy);
                throw new UserFacingError(`合并没有成功，副本已经放回合并之前的样子：${(r.stderr || r.stdout).trim().slice(0, 500)}`);
            }
            await service.updateThread(t.id, { moving: undefined, ...r.exitCode === 0 ? { basedOn: main } : {} });
            if (r.exitCode === 0)
                return '已把最新主线合并进你的副本，没有冲突。检查一下结果，再调用 thread_done。';
            // 图片这类二进制、一边改一边删的：git 不写冲突标记，默认留着分支那份，直接提交就会盖掉用户的。先换成用户的最新版
            const kept = [];
            for (const file of files) {
                let marked = false;
                try {
                    marked = /^(<{7}|>{7}) /m.test(readFileSync(join(t.worktreePath, file), 'utf8'));
                }
                catch { /* 文件不在了 */ }
                if (marked)
                    continue;
                const inMain = (await this.git(policy, project.workRepo, ['--literal-pathspecs', 'ls-tree', '--name-only', '-z', from, '--', file])).stdout !== '';
                if (inMain) {
                    await this.worktreeGit(project, t, policy, ['--literal-pathspecs', 'checkout', from, '--', file]);
                }
                else
                    await this.worktreeGit(project, t, policy, ['--literal-pathspecs', 'rm', '-q', '-f', '--', file]);
                kept.push(file);
            }
            const left = files.filter(f => !kept.includes(f));
            return [
                left.length ? conflictText(left) : '已合并最新主线。',
                kept.length ? `这 ${kept.length} 个文件两边都动过、又没法逐行合并，已经先用用户的最新版本（用户删了的就是删了）：\n${kept.map(f => '- ' + f).join('\n')}\n你的改动要重新加在用户的版本上；拿不准要哪一版就用 thread_ask_user 问。` : '',
            ].filter(Boolean).join('\n');
        });
    }
    /**
     * 在副本里跑项目的检查命令。跑在**这个分支自己的沙箱里**：和分支自己执行命令一样的限制（写不到项目文件夹、
     * 写不到 DSH 的数据和插件目录），由 DSH 的沙箱进程执行，不是本插件用你的权限直接跑。
     * 只能写这个分支自己的副本：检查命令会跑分支写的代码，不能让它碰到仓库的 .git 和别的分支。
     */
    runCheck(command, copy, signal) {
        const { policy: checkPolicy, argv } = copyCommand(copy, command);
        return runConfined(this.service.ctx, checkPolicy, copy, argv, { ...signal ? { signal } : {}, allowedExitCodes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 255], timeoutMs: checkTimeoutMs(this.service.config) })
            .catch(e => ({ exitCode: -1, stdout: '', stderr: String(e) }));
    }
    /**
     * 插件正替它合着、还没出成新包的分支（项目 + 分支 → 这一次）。检查命令在锁外面跑的那一段，它自己要用副本了
     * （开工、交付、合主线）就让给它：检查停下，副本和记号都留着不动。只记在内存里；DSH 重开以后靠登记里的 mergedAhead 接上。
     */
    static checking = new Map();
    static key(t) { return t.projectId + '\n' + t.id; }
    /**
     * 这个分支自己要用副本了（开工、交付、合主线）：插件正替它合着的那一次让开，检查命令当场结束。
     * 登记里的记号也记一笔 handed，DSH 重开以后还认：从此副本里可能有它自己的东西，记号只用来标包，不再接着上次做，更不把副本放回去。
     */
    async handOver(t) {
        const mine = Delivery.checking.get(Delivery.key(t));
        if (mine) {
            mine.taken = true;
            mine.stop.abort();
        }
        await this.labelOnly(t.id);
    }
    /** 登记里的记号记一笔 handed（已经记过、没有记号的不动）：副本里有了不是插件合进来的东西，从此记号只用来标包。 */
    async labelOnly(threadId) {
        const mark = this.service.threads.get(threadId)?.mergedAhead;
        if (mark && !mark.handed)
            await this.service.updateThread(threadId, cur => cur.mergedAhead && !cur.mergedAhead.handed ? { ...cur, mergedAhead: { ...cur.mergedAhead, handed: true } } : cur);
    }
    /** 插件这会儿是不是正替它把项目里的新改动合进去（合、跑检查、出新包，哪一步都算）。 */
    static merging(t) { return Delivery.checking.has(Delivery.key(t)); }
    /** 正合着的其实是在替它出“剩下的那一版”（packRest）：和 merging 用同一份登记，话要说对。 */
    static packingRest(t) { return Delivery.resting.has(Delivery.key(t)); }
    /** 让它停下（中控让停、暂停项目、收起、删除）时，插件正替它合着、正替它出剩下的那一次也停：检查命令当场结束。返回有没有这回事。 */
    static stopCheck(t) {
        const key = Delivery.key(t), stop = Delivery.checking.get(key)?.stop ?? Delivery.resting.get(key);
        stop?.abort();
        return stop !== undefined;
    }
    /** 正在干活（它的帮手也算，停着等用户的也算）、正被停下、被打断了等着接上：副本它自己要用。 */
    busy(t) { return this.service.inUse(t) || Boolean(t.pickUp?.midTurn || t.pickUp?.cutOff); }
    /** 提交过的文件有没有没提交的改动。新冒出来、还没进 git 的文件不算：检查命令留下的东西，出包时本来就不带。 */
    async trackedDirty(project, t, policy) {
        return Boolean((await this.worktreeGit(project, t, policy, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no', '--', ...NOT_OFFICE_TEMP])).stdout.trim());
    }
    /**
     * 写回被拒（包里的文件，项目里在出包以后又变了）：定成“撞车”之前，插件自己先合一次，不叫模型。分两段，这是第一段。
     * 要在项目锁里调用（和写回是同一把，调用的人拿着）：同步主线，把它合进副本，在登记里记下 mergedAhead。
     * 返回 true：合好了，调用的人放开锁以后必须接着调 packMerged（检查命令不占着锁跑，跑完再拿锁出新包）。
     * 返回 false：这次不合，或者没合上，副本和原来一样，照旧算撞车。
     * 一个包只合一次。上次合好了还没出成包的（DSH 被关掉了），副本还停在合好的地方就接着做，不重新合。从不往外抛。
     */
    async mergeRefused(threadId, pkgName) {
        const service = this.service, t = service.threads.get(threadId), project = t ? service.projects.get(t.projectId) : undefined, pkg = t?.package;
        if (!t || !project || !pkg || pkg.name !== pkgName)
            return false;
        // 只带用户挑出来那一部分的包（pickedFrom），副本停在分支交的那一版上，不在这个包自己的 head 上
        const key = Delivery.key(t), mine = { stop: new AbortController(), taken: false }, before = pkg.pickedFrom?.whole ?? pkg.head;
        const declined = (why) => { log.info('写回', `${t.name}：写回被拒，这次不由插件自己合（${why}），照旧办`); return false; };
        let policy, waiting = false, recording = false;
        try {
            const no = this.whyNotMerge(t, project) || (Delivery.checking.has(key) ? '插件正替它合着，还没做完' : '');
            if (no)
                return declined(no);
            // 从这里起登记着“正合着”：它自己这时要用副本（交付、开工），这一次就让开
            Delivery.checking.set(key, mine);
            const pol = policy = service.policyFor(project);
            // 上次合到一半、放回去到一半时 DSH 被关掉了：先照记号放回去，副本和手上这一版才对得上。
            // 放回去时存下了东西，说明副本里不只是当初那一版：这次不合。存下的记着，它下次开工时照平时那样告诉它去哪里取
            if (t.moving && await this.settleAside(project, t, pol))
                return declined('刚把上次没放完的放回去了，放之前的样子另存着');
            const cur = service.threads.get(t.id), now = await this.copyState(project, cur, pol), mark = cur.mergedAhead;
            const whole = !now.left.length && !now.merging;
            if (mark) {
                // 上次已经合好、只差出包（DSH 被关掉了）：它自己没用过副本、副本还停在合好的地方，才接着做。
                // 它用过副本的（handed）绝不接着做：接着做不成还要往回放，它没交付的东西就在那下面
                if (mark.handed || mark.pkg !== pkg.name || !whole || now.head !== mark.head || (now.dirty && await this.trackedDirty(project, cur, pol)))
                    return declined('上次合进去以后，它自己用过副本，或者副本又动过了');
                waiting = true;
                return true;
            }
            if (pkg.mergeTried)
                return declined('这个包已经试过一次');
            // 副本要正好停在出这个包的地方、一点没动：没提交的、出包以后又提交的，都是分支还没交付的活，不能由插件替它交出去
            if (!whole || now.dirty || now.head !== before)
                return declined('副本里有它交付以后又动过的东西');
            // mergeTried 的规矩：一个包，插件只替它合一次。
            //  · 动手之前先记下：合到哪一步 DSH 被关掉，重开以后都不会再合第二遍（合好只差出包的接着做完，不算再合）。
            //  · 合不上、检查没过、哪一步出了错、它自己把副本拿去用了：都算试过，留着。
            //  · 只有一种情况划掉：这一次是被人停下的（让写回的那一轮停了、暂停、让它停、收起），而且副本已经放回得干干净净（unmerge 的 again）。那等于没试过，再点还会合。
            //    划掉和“放回完了”是同一下写进登记的：放到一半 DSH 被关掉，记着的还是试过。
            await service.updateThread(t.id, c => ({ ...c, package: { ...c.package, mergeTried: true } }));
            const { head: main } = await service.syncLocked(project, pol);
            if (mine.taken)
                return declined('它自己要用副本了');
            let head = before, changes = [];
            // take 先在库里试合，撞上了一个文件都不碰；真合到一半失败，它自己会把副本放回去（moving）。
            // 合好以后的记号、合到了哪条主线、副本里变了什么，和“换完了”同一下写进登记：不会出现合了却没记上的时候
            const clash = await this.take(project, cur, pol, main, async () => {
                recording = true;
                head = (await this.worktreeGit(project, cur, pol, ['rev-parse', 'HEAD'])).stdout.trim();
                if (head === before)
                    return {};
                changes = parseNameStatusZ((await this.worktreeGit(project, cur, pol, ['diff', '--no-renames', '--name-status', '-z', before, 'HEAD'])).stdout);
                return { basedOn: main, unseen: addChanges(cur.unseen ?? [], changes), mergedAhead: { pkg: pkg.name, before, head, ...cur.basedOn ? { basedOn: cur.basedOn } : {}, ...cur.unseen?.length ? { unseen: cur.unseen } : {} } };
            });
            if (clash.length) {
                log.info('写回', `${t.name}：项目里的新改动和它改到了同一处，插件合不了，照旧算撞车`, { 撞上的: clash.slice(0, 20) });
                return false;
            }
            // 什么都没合进来（挡住写回的文件主线看不到，多半被项目的忽略规则挡着）：再出一个包也还是写不进去，不能让用户一遍遍白点
            if (head === before) {
                log.info('写回', `${t.name}：主线上没有能合进来的新改动，插件帮不上，照旧算撞车`);
                return false;
            }
            log.info('写回', `${t.name}：项目里的新改动已经合进它的副本，接着跑检查、出新的一版`, { 被拒的包: pkgName, 合进来的: changes.slice(0, 40) });
            waiting = true;
            return true;
        }
        catch (error) {
            log.warn('写回', `${t.name}：插件自己合项目里的新改动没成，照旧算撞车`, error);
            // 合完了、还没来得及记上就出了错（moving 还在）：照记号放回去。合的那一下自己失败的，take 已经放回去过了
            const left = service.threads.get(t.id);
            if (policy && recording && left?.moving)
                await this.settleAside(project, left, policy).catch(e => log.error('基线', `${t.name}：没能把副本放回合之前的样子，下次开工时会接着放回去`, e));
            return false;
        }
        finally {
            if (!waiting && Delivery.checking.get(key) === mine)
                Delivery.checking.delete(key);
        }
    }
    /**
     * 第二段：mergeRefused 返回 true 以后，在锁外面调。检查命令不占着项目的锁跑（和交付时一样），别的分支照常开工、出包、写回；
     * 跑完再拿锁，确认副本和登记还是合完那一刻的样子，才照它出新的一版（不写进项目）。从不往外抛。
     * signal：让写回的那一轮被停下了（见 runWriteback）；另外项目暂停了、分支被收起或删掉了、让它停下了、它自己开工了，检查也当场停下。
     * 返回：packed = 出了新的一版；stopped = 被人停下了，副本已经放回得干干净净，不算试过；空 = 没出成。
     * 没出成的：它自己用过副本的、副本里有人动过的，副本和记号都留着；否则副本放回合之前的样子，记号划掉。
     */
    async packMerged(of, signal) {
        const service = this.service, key = Delivery.key(of), mine = Delivery.checking.get(key);
        if (!mine)
            return '';
        const stop = mine.stop, cut = () => stop.abort();
        let watch;
        // 从这里起不管从哪里出去，“正合着”的登记都划掉（finally）：留下一条，这个分支以后每次都会被当成正在合
        try {
            const t = service.threads.get(of.id), project = t ? service.projects.get(t.projectId) : undefined, mark = t?.mergedAhead;
            if (!t || !project || !mark)
                return '';
            // 这一次还作不作数：分支还在、手上还是那一版、记号没变、项目没暂停、它自己没用过副本也没开工
            const stale = () => {
                const cur = service.threads.get(of.id), p = service.projects.get(project.id);
                return !cur || !p || Boolean(p.paused || p.archived) || cur.status !== 'packaged' || cur.package?.name !== mark.pkg || cur.mergedAhead?.head !== mark.head || Boolean(cur.mergedAhead.handed) || this.busy(cur);
            };
            // 定时看一眼；这里出什么错都当成不作数，绝不往定时器外面抛
            watch = setInterval(() => { try {
                if (stale())
                    cut();
            }
            catch {
                cut();
            } }, 1000);
            watch.unref?.();
            if (signal?.aborted)
                cut();
            signal?.addEventListener('abort', cut, { once: true });
            let failed = false, checkRan = false;
            if (!stop.signal.aborted && project.checkCommand) {
                const r = await this.runCheck(project.checkCommand, t.worktreePath, stop.signal);
                checkRan = r.exitCode === 0;
                // 被停下的不算检查没过
                failed = !checkRan && !stop.signal.aborted;
                if (failed)
                    log.info('写回', `${t.name}：合好以后检查命令没通过（退出码 ${r.exitCode}），不出新的一版`, { 输出: (r.stderr || r.stdout).trim().slice(-500) });
            }
            return await service.withProjectLock(project.id, () => this.packOrPutBack(of.id, mark, mine, failed, checkRan, stale));
        }
        catch (error) {
            log.warn('写回', `${service.threads.get(of.id)?.name ?? of.id}：合好以后没能出成新的一版`, error);
            return '';
        }
        finally {
            clearInterval(watch);
            signal?.removeEventListener('abort', cut);
            if (Delivery.checking.get(key) === mine)
                Delivery.checking.delete(key);
        }
    }
    /** packMerged 的最后一步，在项目锁里：副本和登记都没人动过、也没人叫停，才出包；出不了就把副本放回合之前。别人动过的，一样都不碰。 */
    async packOrPutBack(threadId, mark, mine, failed, checkRan, stale) {
        const service = this.service, cur = service.threads.get(threadId), project = cur ? service.projects.get(cur.projectId) : undefined;
        // 记号不是合完那一刻的了：它自己交付了、别人替它重新出了包，都不归这里管
        if (!cur || !project || cur.mergedAhead?.head !== mark.head || cur.package?.name !== mark.pkg)
            return '';
        // 它自己用过副本了：副本归它。合进来的留着（和它开工时核对基线合进来的一样），记号也留着，之后不是它自己交付的包都会写明没验证过
        if (mine.taken || cur.mergedAhead.handed || this.busy(cur))
            return '';
        const policy = service.policyFor(project), now = await this.copyState(project, cur, policy);
        // 副本不在合好的地方了、提交过的文件又有改动：有人动过，放回去会丢他的东西，所以不出包也不放回，记号从此只用来标包
        if (now.head !== mark.head || now.merging || now.left.length || (now.dirty && await this.trackedDirty(project, cur, policy))) {
            await this.labelOnly(threadId);
            return '';
        }
        // 检查过了、排队等这把锁的时候才让它停下、才暂停的，也算数：到要出包的这一刻再看一遍，停下了、不作数了的绝不出包
        const stopped = mine.stop.signal.aborted || stale();
        let broken = failed;
        if (!failed && !stopped && cur.summary) {
            try {
                await this.packageLocked(project, cur, policy, cur.summary, checkRan, true);
                log.info('写回', `${cur.name}：项目里有别的改动，插件自己合好，出了新的一版（还没写进项目，等用户看过再点）`, { 原来的包: mark.pkg, 新的包: service.threads.get(threadId)?.package?.name });
                return 'packed';
            }
            catch (error) {
                broken = true;
                log.warn('写回', `${cur.name}：合好以后没能出成新的一版，副本放回合之前的样子`, error);
            }
        }
        if (stopped)
            log.info('写回', `${cur.name}：插件合到一半被停下了（让写回的那一轮停了、项目暂停了、让它停下了，或者它被收起来了），不出新的一版`);
        // 被人停下、不是哪里出了毛病，副本又放回得干干净净：这一次不算试过（见 mergeTried 的规矩）
        const again = stopped && !broken;
        const clean = await this.unmerge(project, cur, policy, mark, again).catch((e) => { log.error('基线', `${cur.name}：没能把副本放回合之前的样子，下次会照记号接着放回去`, e); return false; });
        return again && clean ? 'stopped' : '';
    }
    /**
     * 这个分支现在为什么不能由插件自己合；能合返回空。要手上是一版交付了、还没写回的包，它自己又闲着：拿不准的一律不合，照旧办。
     */
    whyNotMerge(t, project) {
        const pkg = t.package;
        // 直接改项目的不合：它写回时自己正干着活，而且合出来的东西用户没看过就会写进去
        if (t.direct || t.directPaused)
            return '它是直接改项目的';
        if (t.status !== 'packaged' || t.redo || t.kind === 'research' || !t.summary || pkg.landed || pkg.undone)
            return '它手上不是一版交付了、还没写回的包';
        // 暂停是“都停下”：检查命令也是干活
        if (project.paused || project.archived)
            return '项目暂停着';
        if (t.toMerge?.length)
            return '它的副本还有没换完的基线';
        if (!t.worktreePath || !t.branch || !existsSync(t.worktreePath))
            return '它的副本不在';
        if (this.busy(t))
            return '它正在干活，或者被打断了等着接上';
        return this.fixesOut(t, pkg) ? '审查让它改的还没改完' : '';
    }
    /**
     * 审查查出要改的已经交给它改了，它还没交新的一版。这时候插件不能替它换一版（包名一换，界面会以为它改过一轮了）：
     * 被拒以后自己合（whyNotMerge）、照挑的出一版（whyNotPick）、出剩下的那一版（packRest）都看这一条。
     */
    fixesOut(t, pkg) {
        const result = t.reviewedBy ? this.service.threads.get(t.reviewedBy)?.reviewResult : undefined;
        return result?.handed === 'sent' && result.pkg === pkg.name;
    }
    /**
     * 合好以后出不成包：副本放回合之前的样子。先记下要放回哪里再动手：放到一半 DSH 被关掉，下次会照这个记号接着放（settle，它会先把副本里的都存下）。
     * 记号、“已经合到哪条主线”、“副本里变了什么”也在同一下改回去：不然接着放回去以后，登记还说副本是合好的、是最新的，下次开工就不会再合。
     * 用 reset --keep，不用 --hard：副本里有没进 git 的文件正好挡在要放回的路径上（合的时候删掉的文件又被写了出来），git 会一个文件都不动地拒绝。
     * 那就不放回了：合进来的留着，记号留着、记成 handed，返回 false。--hard 会把那个文件直接盖掉，没有地方找回。
     * （提交过的文件有改动的，调用的人事先就挡掉了。被忽略规则挡着的文件 git 不护着，和 settle 存不下它们是一回事。）
     * again：这一次是被人停下的。放回得干干净净，就把包上的 mergeTried 划掉（等于没试过）。
     */
    async unmerge(project, t, policy, mark, again) {
        const service = this.service;
        await service.updateThread(t.id, { moving: mark.before, mergedAhead: undefined, basedOn: mark.basedOn, unseen: mark.unseen });
        try {
            await this.worktreeGit(project, t, policy, ['reset', '--keep', '-q', mark.before]);
        }
        catch (error) {
            const now = await this.copyState(project, t, policy);
            // 动到一半才失败的（文件被别的程序开着），或者这一眨眼里提交过的文件被人改了：moving 留着，下次照它接着放（那时会先全存下）
            if (now.head !== mark.head || now.merging || now.left.length || (now.dirty && await this.trackedDirty(project, t, policy)))
                throw error;
            await service.updateThread(t.id, { moving: undefined, mergedAhead: { ...mark, handed: true }, basedOn: t.basedOn, unseen: t.unseen });
            log.warn('写回', `${t.name}：副本里有没进 git 的文件挡在要放回的路径上，不放回了，合进来的留在副本里`, error);
            return false;
        }
        await service.updateThread(t.id, (cur) => {
            const next = { ...cur, moving: undefined };
            if (again && next.package?.name === mark.pkg) {
                next.package = { ...next.package };
                delete next.package.mergeTried;
            }
            return next;
        });
        return true;
    }
    /** thread_done（隔离开启后）：替分支提交 → 检查命令 → 同步 → 出包 → 复制到下载文件夹。 */
    async deliver(threadId, summary, signal, onlyPackage = false) {
        const service = this.service;
        const t = service.threads.get(threadId);
        if (!t)
            throw new UserFacingError('找不到这个分支的登记');
        const project = service.projects.get(t.projectId);
        if (!project)
            throw new UserFacingError('找不到这个分支所属的项目');
        if (!t.worktreePath || !t.branch || !t.baseCommit)
            throw new UserFacingError('这个分支还没有自己的副本，不能出包');
        const policy = service.policyFor(project);
        if (t.kind === 'research')
            throw new UserFacingError('这个分支只调查、不改文件：用 thread_report 交结论');
        // 这边要提交、出包了：插件替它合进来、还没出成包的那一次让开（合进来的留在副本里），从此只用来标包
        await this.handOver(t);
        // 退回退到一半被打断的：先放回原样；放回时存下了它的东西就停下，不出包（见 rewind.ts）。排在准备副本前面：副本得先是完整的
        if (t.rewinding)
            await service.withProjectLock(project.id, () => this.settleBackOrStop(project, service.threads.get(t.id), policy));
        // 副本要是建回来以后还没准备过（中控让它重新出包时，它自己还没开过工）：先带上本地文件、跑准备命令，检查命令才跑得起来。排在提交前面，原因见 prepare.ts
        await service.prep.ensure(t.id, signal);
        if (t.moving)
            await service.withProjectLock(project.id, () => this.settleOrStop(project, service.threads.get(t.id), policy));
        await this.renameCase(project, t, policy);
        await this.commitWork(project, t, policy, summary.changes);
        // 干活途中你点过写回或撤销：先换到新基线，交过的不再交第二遍
        if (service.threads.get(t.id)?.toMerge?.length) {
            const { clash } = await service.withProjectLock(project.id, () => this.takeWaiting(project, service.threads.get(t.id), policy));
            if (clash.length)
                throw new UserFacingError(`用户自己在项目里也改了这些文件：${clash.slice(0, 10).join('、')}。先调用 thread_merge_main 合好，再调用 thread_done`);
        }
        const restored = await this.restoreProtected(project, t, policy);
        const restoredNote = restored.length ? `\n用户不许动的文件已自动还原，没有进包：${restored.join('、')}。` : '';
        const fresh = await this.git(policy, project.workRepo, ['diff', '--quiet', '--no-ext-diff', `main...${t.branch}`], undefined, [0, 1]);
        if (fresh.exitCode === 0) {
            // 什么改动都没有：准备命令那边记着要拦的几样，也就都不成问题了，顺手划掉
            await service.prep.screen(project, service.threads.get(t.id) ?? t, []);
            // 交过一版、还没写回，现在改动全撤了：那一版也作废，不能一直摆着“写回到项目”（unwritten.ts）
            let gone = false;
            await service.updateThread(t.id, (cur) => { gone = holdsUnwritten(cur); return gone ? voided(cur) : cur; });
            if (gone) {
                log.info('写回', `${t.name}：分支把交过的改动全撤了，等着写回的那一版作废，不再摆着`, { 标题: t.title, 包: t.package?.name });
                return VOIDED_SAID;
            }
            throw new UserFacingError(`分支 ${t.branch} 上没有改动，没有可交付的东西（交过又写回了的不算）。不用改文件的话：中控派的活用 thread_report 说明，用户在这里说的直接回答`);
        }
        let checkRan = false;
        if (project.checkCommand) {
            const r = await this.runCheck(project.checkCommand, t.worktreePath, signal);
            if (r.exitCode !== 0) {
                throw new UserFacingError(`检查命令没通过（退出码 ${r.exitCode}），不出包。修好后再调用 thread_done。\n${(r.stderr || r.stdout).trim().slice(-2000)}${await service.escalate(service.threads.get(t.id) ?? t)}`);
            }
            checkRan = true;
        }
        await service.updateThread(t.id, { status: 'packaging', summary, checkFailures: 0 });
        try {
            const result = await service.withProjectLock(project.id, () => {
                // 不是它自己交付的（thread_package 替它重新打一遍）：副本里有插件合进来、它没验证过的东西，或者手上这一版本来就是插件合出来的，这句实话要跟着新包走。
                // 在锁里照最新的登记看，不看进来时的那一份：点写回和重新出包撞在一起时，那一份是旧的
                const cur = service.threads.get(t.id);
                return this.packageLocked(project, { ...cur, ...onlyPackage ? { direct: undefined } : {} }, policy, summary, checkRan, onlyPackage && Boolean(cur.mergedAhead || cur.package?.mergedIn));
            });
            if (result.startsWith(DIRECT_APPLY)) {
                // 直接改项目：包里要删文件时先停下等你确认，绝不自动删
                const packed = service.threads.get(t.id);
                const deletions = (packed?.package?.changes ?? []).filter(c => c.type === 'D');
                if (deletions.length) {
                    await service.updateThread(t.id, { status: 'waiting-user', directPaused: true });
                    return [
                        `写回包已出好，但“直接改项目”暂时停下：这个包要删除 ${deletions.length} 个文件，需要你确认后才会写。`,
                        ...deletions.slice(0, 20).map(d => '· 删除 ' + d.path),
                        '在右栏这个分支的卡片上点“确认写回”才会真的写（会先备份，可以撤销）；点“先看改动”可以先看清单。',
                    ].join('\n');
                }
                const applied = await runWriteback(service, t.id, 'Apply');
                if (!applied.ok) {
                    return `没能直接改到项目文件夹（没有写入任何东西）：\n${applied.output}\n可以在右栏点“写回到项目”重试，或让用户处理冲突。`;
                }
                return result.slice(DIRECT_APPLY.length) + restoredNote;
            }
            return result + restoredNote;
        }
        catch (error) {
            await service.updateThread(t.id, { status: 'working' });
            throw error;
        }
    }
    /** thread_package：重新出包（包丢了，或处理完冲突后）。 */
    async repackage(threadId, signal) {
        const t = this.service.threads.get(threadId);
        if (!t?.summary)
            throw new UserFacingError('这个分支还没有交付说明（先让它调用 thread_done）');
        // 重新出包只是给用户看的，绝不顺手写进项目
        return this.deliver(threadId, t.summary, signal, true);
    }
    /**
     * merged：这个包里有插件合进来、分支自己没验证过的东西（packMerged 出的，或者中控让它把这样的副本重新打一遍）。包上标 mergedIn；分支交过的结论、说明都照旧留着。
     * rest：出剩下的那一版时给（packRest）。打包要一两秒，这期间让它停下、暂停、标成已完成了的，就什么都不记、压缩包也不留，返回空的。
     */
    async packageLocked(project, t, policy, summary, checkRan, merged = false, rest) {
        const service = this.service;
        const repo = project.workRepo;
        await service.syncLocked(project, policy);
        const [base, head] = (await Promise.all([this.git(policy, repo, ['merge-base', 'main', t.branch]), this.git(policy, repo, ['rev-parse', t.branch])])).map(r => r.stdout.trim());
        const [names, lines, oldTree, newTree] = await Promise.all([
            this.git(policy, repo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', base, head]),
            this.git(policy, repo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--numstat', '-z', base, head]),
            this.git(policy, repo, ['ls-tree', '-r', '-z', '--full-tree', base]),
            this.git(policy, repo, ['ls-tree', '-r', '-z', '--full-tree', head]),
        ]);
        const changes = parseNameStatusZ(names.stdout);
        if (!changes.length)
            throw new UserFacingError('和最新主线相比没有改动（可能已经写回过了），不出包');
        const reserved = changes.filter(c => /^\.(git|agents|tercet-dsh)(\/|$)/i.test(c.path)).map(c => c.path);
        if (reserved.length)
            throw new UserFacingError(`这些文件放在 .agents 这类保留的文件夹里，写不回项目，不出包：${reserved.slice(0, 10).join('、')}。挪到别处或删掉，再调用 thread_done`);
        // 插件带进副本的本地文件（项目里本来就有，靠忽略规则挡在包外面）成了“新增”：多半是分支改了忽略规则。打进包就把本地配置带出去了，写回还会和项目里那一份撞上
        const local = changes.filter(c => c.type[0] === 'A' && t.copyBrought?.some(b => b.path.toLowerCase() === c.path.toLowerCase()) && existsSync(join(project.liveFolder, c.path))).map(c => c.path);
        if (local.length)
            throw new UserFacingError(`这些是插件从项目里带进副本的本地文件，项目里本来就有，不能进写回包：${local.slice(0, 10).join('、')}。把它们从副本里删掉（项目里那一份不受影响），忽略规则不该动的也改回去，再调用 thread_done`);
        // 换了名字、抄到别处的也一样：包里新增、改过的文件，内容和带进来时的哪一个一模一样，就是把本地文件带出去了
        const headTree = parseLsTreeZ(newTree.stdout);
        const copied = changes.flatMap((c) => { const from = c.type[0] === 'D' ? undefined : t.copyBrought?.find(b => b.blob && b.blob === headTree.get(c.path)); return from ? [`${c.path}（和 ${from.path} 一样）`] : []; });
        if (copied.length)
            throw new UserFacingError(`这些文件的内容和插件带进副本的本地文件一模一样，不能进写回包：${copied.slice(0, 10).join('、')}。本地文件不交付：把它们从副本里删掉，或者改成不带本地内容的样子，再调用 thread_done`);
        // 准备命令在副本里留下的东西、被打断以后没核对过的文件（prepare.ts 记下的）：不是分支的改动，不能跟着进包
        const held = await service.prep.screen(project, t, changes);
        if (held)
            throw new UserFacingError(held);
        // 还原是在检查命令之前做的，出包前再对一遍
        const banned = changes.filter(c => service.protectedBy(project, t, c.path)).map(c => c.path);
        if (banned.length)
            throw new UserFacingError(`包里有用户不许动的文件，不出包：${banned.slice(0, 10).join('、')}。再调用一次 thread_done，会先还原它们`);
        const baseTree = parseLsTreeZ(oldTree.stdout);
        const entries = changes.map(({ type, path }) => {
            const kind = (type[0] === 'A' || type[0] === 'D' ? type[0] : 'M');
            const entry = { path, type: kind };
            if (kind !== 'A')
                entry.oldBlob = baseTree.get(path);
            if (kind !== 'D')
                entry.newBlob = headTree.get(path);
            if ((kind !== 'A' && !entry.oldBlob) || (kind !== 'D' && !entry.newBlob)) {
                throw new UserFacingError(`无法确定 ${path} 的指纹（可能是子模块或符号链接），不出包`);
            }
            return entry;
        });
        // 每个文件增删了几行（给用户写回前看）
        const numstat = new Map();
        for (const rec of lines.stdout.split('\0')) {
            const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
            if (m)
                numstat.set(m[3], m[1] === '-' ? { binary: true } : { added: Number(m[1]), removed: Number(m[2]) });
        }
        const recordedChanges = entries.map(e => ({ ...e, ...numstat.get(e.path) ?? {} }));
        // 别的分支先前写回的，这一版删改了多少：照实写，有意没意看交付的风险
        const undid = await service.landings.undid(project, t, policy, base, head, entries);
        const { pkgName, dir, zipPath } = await this.zipUp(project, t, policy, base, head, entries, name => deliveryNote(project, t, summary, entries, name, checkRan, merged, undid));
        const count = (k) => entries.filter(e => e.type === k).length;
        const changeLine = `改动：新增 ${count('A')} 个，修改 ${count('M')} 个，删除 ${count('D')} 个。`;
        const outside = outsideScopes(entries.map(e => e.path), t.writeScopes);
        // 那句“写回以后会有什么不同”跟着这个包走：以后再交新的一版，旧包旁边不会摆着新的话
        const noted = { ...outside.length ? { outOfScope: outside } : {}, ...summary.plain ? { plain: summary.plain } : {}, ...summary.shared ? { shared: summary.shared } : {}, ...undid.length ? { undid } : {}, ...merged ? { mergedIn: true } : {}, ...replacesPicked(t, merged) };
        // 出成了：交付前退回过的那一次了结，下一版有新的还能再退
        const settled = t.heldBack?.open ? { heldBack: { ...t.heldBack, open: undefined } } : {}, undidLine = undid.length ? [`这一版删改了${undidText(undid)}：最后的回复里用一句平常话告诉用户改掉了什么、为什么。`] : [];
        // 直接改项目（用户本人授权过）：包放在分支碰不到的 DSH 数据目录里，出包后自动检查、备份再写回，不给命令。
        if (t.direct) {
            const keep = join(dshHome(), 'tercet-dsh-packages', project.id);
            mkdirSync(keep, { recursive: true });
            const target = join(keep, `${pkgName}.zip`);
            copyFileSync(zipPath, target);
            rmSync(dir, { recursive: true, force: true });
            await service.updateThread(t.id, {
                status: 'packaged', summary, failure: undefined, report: undefined, mergedAhead: undefined, ...settled,
                package: { name: pkgName, zipPath: target, base, head, paths: entries.map(e => e.path), changes: recordedChanges, ...noted },
            });
            // 写回要在项目锁外面做（写回后的核对会再拿一次项目锁）
            return DIRECT_APPLY + [
                `已直接改到项目文件夹 ${project.liveFolder}。${changeLine}`,
                ...entries.map(e => `- ${e.type === 'A' ? '新增' : e.type === 'D' ? '删除' : '修改'} ${e.path}`),
                '原文件已备份，需要撤销时在右栏点“撤销写回”。', ...undidLine,
            ].join('\n');
        }
        if (!existsSync(project.downloadsDir))
            throw new UserFacingError(`下载文件夹不存在：${project.downloadsDir}`);
        const target = join(project.downloadsDir, `${pkgName}.zip`);
        if (rest) {
            if (!rest.still(service.threads.get(t.id))) {
                rmSync(dir, { recursive: true, force: true });
                return '';
            }
            // 出剩下的那一版不经过“出包中”，断在这里没人知道：先在账上记下再放压缩包，没成为手上那一版的，清旧包时收走
            await service.updateThread(t.id, cur => expecting(cur, { name: pkgName, zipPath: target }));
        }
        copyFileSync(zipPath, target);
        rmSync(dir, { recursive: true, force: true });
        // 新的一版记下的同一下，把“插件合进来还没出成包”的记号划掉：包里有没有分支没验证过的东西，从此看包上的 mergedIn
        const packed = {
            status: 'packaged', summary, failure: undefined, ...merged ? {} : { report: undefined }, mergedAhead: undefined, ...settled,
            package: { name: pkgName, zipPath: target, base, head, paths: entries.map(e => e.path), changes: recordedChanges, ...noted },
        };
        if (!rest)
            await service.updateThread(t.id, { ...packed, ...nextRound(service.threads.get(t.id) ?? t) });
        else {
            // 作不作数和记下新的一版是同一下定的：定下来以前叫停的都停得住，定下来以后就是出好了，再叫停也没有可停的（settled）
            let taken = false;
            await service.updateThread(t.id, (cur) => { taken = rest.still(cur); if (taken)
                rest.settled(); return taken ? { ...cur, ...packed } : cur; });
            // 账上记着那个压缩包：排着清旧包的时候收走
            if (!taken) {
                service.disk.packagesSoon(project.id);
                return '';
            }
        }
        const cmds = commandsFor(project, pkgName);
        const block = (cmd) => ['```powershell', cmd, '```'].join('\n');
        return [
            `写回包已出好：${pkgName}.zip，在下载文件夹里。${changeLine.trim()}`,
            '最后回复里不要贴这段话，也不要贴路径和命令：用户点这个分支底部的“写回到项目”就行。', ...undidLine,
            ...project.publishCommand ? ['这个项目设置了发布命令，把下面这个代码块原样放进回复，写明“写回以后要发布时运行”：', block(cmds.publish)] : [],
        ].join('\n');
    }
    /**
     * 照一份改动清单打出压缩包：起个没用过的包名，在工作仓库的临时文件夹里写清单和交付说明，从 head 里取出要新增、修改的文件，核对指纹，连同写回脚本一起压好。
     * again：压缩包没了、照原样再打一份（rebuild）时给原来的名字：撤销靠这个名字找备份，换了就找不到。
     * 返回包名、临时文件夹和压缩包的位置；放到哪里、怎么记进登记由调用的人定，用完由调用的人把临时文件夹删掉。没压成的，临时文件夹当场删掉。要在项目锁里调用。
     */
    async zipUp(project, t, policy, base, head, entries, note, again = '') {
        const repo = project.workRepo;
        const pkgName = again || freshName(`${safeFileName(project.name)}-${t.name}-${compactStamp()}`, [project.downloadsDir, join(dshHome(), 'tercet-dsh-packages', project.id)]);
        const dir = join(repo, '.agents', 'worktrees', '_packages', pkgName);
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        try {
            const manifest = {
                format: 1, project: project.name, thread: t.name, title: t.title, base, head,
                files: entries, publishCommand: project.publishCommand ?? null,
            };
            const manifestPath = join(dir, 'manifest.json');
            const notePath = join(dir, '交付说明.md');
            const amPath = join(dir, 'am.lst');
            const indexPath = join(dir, 'tmp-index');
            writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
            writeFileSync(notePath, note(pkgName), 'utf8');
            const am = entries.filter(e => e.type !== 'D');
            writeFileSync(amPath, am.map(e => e.path + '\0').join(''), 'utf8');
            const env = { GIT_INDEX_FILE: indexPath };
            if (am.length) {
                await this.git(policy, repo, ['--literal-pathspecs', 'reset', '-q', head, `--pathspec-from-file=${amPath}`, '--pathspec-file-nul'], env);
            }
            else {
                await this.git(policy, repo, ['read-tree', '--empty'], env);
            }
            const tree = (await this.git(policy, repo, ['write-tree'], env)).stdout.trim();
            const inTree = parseLsTreeZ((await this.git(policy, repo, ['ls-tree', '-r', '-z', '--full-tree', tree])).stdout);
            const mismatch = [];
            for (const e of am)
                if (inTree.get(e.path) !== e.newBlob)
                    mismatch.push(e.path);
            for (const path of inTree.keys())
                if (!am.some(e => e.path === path))
                    mismatch.push(path);
            if (mismatch.length || inTree.size !== am.length) {
                throw new UserFacingError(`打包核对没通过（文件清单或指纹不一致），不出包：${mismatch.slice(0, 10).join('、')}`);
            }
            const zipPath = join(dir, `${pkgName}.zip`);
            const script = join(PACKAGE_DIR, 'assets', 'writeback.ps1');
            if (!existsSync(script))
                throw new UserFacingError(`本包缺少 ${script}`);
            await this.git(policy, repo, [
                'archive', '--format=zip', '-o', zipPath,
                `--prefix=${pkgName}/`, `--add-file=${manifestPath}`, `--add-file=${notePath}`, `--add-file=${script}`,
                `--prefix=${pkgName}/files/`, tree,
            ]);
            rmSync(indexPath, { force: true });
            rmSync(amPath, { force: true });
            return { pkgName, dir, zipPath };
        }
        catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    }
    /**
     * 压缩包没了（多半是他从下载文件夹里删掉了）：照登记里那一版的起点、终点和清单，从 git 里原样再打一份，放回原来的位置。
     * 名字、内容、登记都不变，所以他看过的改动、撤销用的备份都还对得上；不跑检查命令，也不带分支后来又改的。返回空：打好了（本来就在的也算）；不然是一句原因。
     */
    async rebuild(threadId, seen) {
        const service = this.service, first = service.threads.get(threadId);
        if (!first)
            return '找不到这个分支';
        return service.withProjectLock(first.projectId, async () => {
            const t = service.threads.get(threadId), project = t && service.projects.get(t.projectId), pkg = t?.package;
            if (!t || !project || !pkg || !Delivery.sameVersion(pkg, seen))
                return Delivery.NEWER_VERSION;
            if (existsSync(pkg.zipPath))
                return '';
            const policy = service.policyFor(project), missing = '分支里也找不到这一版了，没法重新打包。在下面跟它说一声“重新交付”，它会出新的一版。';
            if (!pkg.changes || (await this.git(policy, project.workRepo, ['cat-file', '-e', `${pkg.head}^{commit}`], undefined, [0, 1, 128])).exitCode !== 0)
                return missing;
            if (!existsSync(dirname(pkg.zipPath)))
                return `放压缩包的文件夹不存在：${dirname(pkg.zipPath)}`;
            const entries = pkg.changes.map(c => ({ path: c.path, type: c.type, ...c.oldBlob ? { oldBlob: c.oldBlob } : {}, ...c.newBlob ? { newBlob: c.newBlob } : {} }));
            const said = t.summary ?? { changes: '', reason: '', verify: '', risks: '' };
            const { dir, zipPath } = await this.zipUp(project, t, policy, pkg.base, pkg.head, entries, n => deliveryNote(project, t, said, entries, n, false, checkedNote(pkg), pkg.undid, pkg.pickedFrom?.left.length), pkg.name);
            try {
                copyFileSync(zipPath, pkg.zipPath);
            }
            finally {
                rmSync(dir, { recursive: true, force: true });
            }
            log.info('写回', `${t.name}：压缩包不在了，照原来那一版重新打了一份`, { 包: pkg.name });
            return '';
        });
    }
    // ---------- 写回前只挑一部分文件 ----------
    /** 用户看到的那一版已经不是分支手上这一版了（它又交了、插件替它重出了）：挑的文件、写的意见都是对着旧的那一版的，不能拿到新的上面用。 */
    static NEWER_VERSION = '它手上已经是新的一版了，这次什么都没动。看过新的改动以后再点一次。';
    /** 分支手上这一版是不是界面上看到的那一版。 */
    static sameVersion(pkg, seen) { return pkg !== undefined && pkg.name === seen.name && pkg.head === seen.head; }
    /**
     * 这一版的写回脚本写进项目的东西现在还在不在（写到一半被关掉了，或者写完了还没来得及记上）。只看脚本自己留下的那份清单（备份文件夹里的 .tercet-dsh-applied.txt）：
     * 它动第一个文件之前先把要写的记进去；写到一半出错、又全放回去了，就把清单删掉（备份文件夹留着）；撤销以后清单是空的。
     * 所以清单不在、或是空的，项目里就没有这一版写的东西；里面有内容才是写过。清单在却读不出来的（“没有这个文件”以外的错），拿不准，当成写过，宁可不让挑。
     */
    started(pkg) {
        try {
            return Boolean(readFileSync(join(dirname(pkg.zipPath), 'tercet-dsh-backup', pkg.name, '.tercet-dsh-applied.txt'), 'utf8').replace(/^\uFEFF/, '').trim());
        }
        catch (error) {
            return error?.code !== 'ENOENT';
        }
    }
    /** 这个分支手上这一版现在为什么不能只挑一部分写；能挑返回空。拿不准的一律不让挑：整包写回照旧能用。 */
    whyNotPick(t, pkg) {
        if (t.direct || t.directPaused)
            return '这个分支是直接改项目的，只能整包写。这次没有动项目。';
        if (!pkg.changes)
            return '这一版是旧版插件出的，没有记下改动清单，只能整包写。这次没有动项目。';
        if (t.status !== 'packaged' || t.redo || t.kind === 'research' || !t.summary || pkg.landed || pkg.undone)
            return '它手上不是一版交付了、还没写回的包，不能挑着写。这次没有动项目。';
        if (Delivery.merging(t))
            return '插件正在把项目里的新改动合进这个分支，等它做完再来一次。这次没有动项目。';
        if (this.busy(t))
            return this.service.whyInUse(t, '再写回') || '这个分支正在干活，等它停下再写回。';
        if (this.fixesOut(t, pkg))
            return '审查查出要改的已经交给它了，它还没交新的一版：等它交了再挑，或者整包写回。这次没有动项目。';
        // 写到一半的那一版要是换掉，它的备份就跟着旧包进了回收站，已经写进去的那几个文件再也撤销不了
        if (this.started(pkg))
            return '这一版上次已经往项目里写过一部分：先不要改挑的文件，照原样点“确认写回”把它写完，写完以后可以撤销。这次没有动项目。';
        return '';
    }
    /**
     * 写回前用户在界面上去掉了几个文件：照他挑的重新出一版，只带挑出来的。
     * 做法：造一个只带挑出来那些改动的提交（起点 + 挑的），新的一版就是“那个提交的整包”。所以检查、写回、备份、核对、撤销、撤销后留住改动，走的都是整包的那一套，
     * writeback.ps1 一个字不用改；没挑的还在分支上，写回以后和“出包以后又做的活”一样留在副本里，下一版里正好是它们（见 landed）。
     * 全挑上了（上次挑过、这次又都要）：照分支交的那一版原样重出，不再带记号。
     * 要在项目锁里调用，里面只有几条短的 git，不跑检查命令。返回空：出好了，已经是手上这一版（挑的和手上这一版本来就一样时什么都不做）；
     * 不然是一句不能办的原因，登记里手上那一版没变。先在账上记下、再往下载文件夹放压缩包：哪一步 DSH 被关掉，都不会留下没人管的文件。
     */
    async pickLocked(threadId, seen, only) {
        const service = this.service, t = service.threads.get(threadId), project = t ? service.projects.get(t.projectId) : undefined, pkg = t?.package;
        if (!t || !project || !pkg)
            return '这个分支还没有写回包。';
        if (!Delivery.sameVersion(pkg, seen))
            return Delivery.NEWER_VERSION;
        const want = new Set(only);
        if (want.size === pkg.paths.length && pkg.paths.every(p => want.has(p)))
            return '';
        const no = this.whyNotPick(t, pkg);
        if (no)
            return no;
        // 照 git 列改动的顺序排（按路径的字节）：挑过又都改回来的，清单和分支交的那一版一个样
        const all = [...pkg.changes ?? [], ...pkg.pickedFrom?.left ?? []].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
        const chosen = all.filter(c => want.has(c.path)), left = all.filter(c => !want.has(c.path));
        if (!chosen.length || chosen.length !== want.size)
            return '挑的文件和这一版对不上。这次没有动项目，重新点“写回到项目”再挑一次。';
        const tied = tiedApart(chosen, left);
        if (tied)
            return tied;
        if (!existsSync(project.downloadsDir))
            return `下载文件夹不存在：${project.downloadsDir}。这次没有动项目。`;
        const policy = service.policyFor(project), repo = project.workRepo, whole = pkg.pickedFrom?.whole ?? pkg.head, anchor = pickedRef(t);
        const make = async (tree, message, ...parents) => (await this.git(policy, repo, ['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message])).stdout.trim();
        const entries = chosen.map(c => ({ path: c.path, type: c.type, ...c.oldBlob ? { oldBlob: c.oldBlob } : {}, ...c.newBlob ? { newBlob: c.newBlob } : {} }));
        let head = whole, seam = '';
        if (left.length) {
            head = await make(await this.treeWith(project, t, policy, pkg.base, whole, entries.map(e => e.path)), `只带挑出来的 ${entries.length} 个文件：${pkg.name}`, pkg.base);
            // 造出来的和起点比，要正好是挑的这些，一个不多一个不少：对不上就不出
            const kinds = new Map(entries.map(e => [e.path, e.type])), got = parseNameStatusZ((await this.git(policy, repo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', pkg.base, head])).stdout);
            if (got.length !== entries.length || got.some(g => kinds.get(g.path) !== (g.type[0] === 'A' || g.type[0] === 'D' ? g.type[0] : 'M')))
                throw new UserFacingError('照挑的文件造出来的那一版和挑的对不上');
            seam = await make(`${whole}^{tree}`, `只写挑出来的一部分：${pkg.name}`, whole, head);
            // 这两个提交要等写回以后才合进副本，在那之前没有分支指着：挂一个名字，git 自己整理时才不会清掉。一个分支只挂一个，新的顶掉旧的
            await this.git(policy, repo, ['update-ref', anchor, seam]);
        }
        // 检查命令是连着没挑的一起跑的，这一部分没有单独跑过：说明里不写“跑过并通过”
        const undid = await service.landings.undid(project, t, policy, pkg.base, head, entries);
        const { pkgName: name, dir, zipPath } = await this.zipUp(project, t, policy, pkg.base, head, entries, n => deliveryNote(project, t, t.summary, entries, n, false, checkedNote(pkg), undid, left.length));
        const target = join(project.downloadsDir, `${name}.zip`);
        try {
            await service.updateThread(t.id, cur => expecting(cur, { name, zipPath: target }));
            copyFileSync(zipPath, target);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
        const outside = outsideScopes(entries.map(e => e.path), t.writeScopes);
        // 交付时的那句话、是不是插件合出来的、插件替它合过没有，都跟着走；状态、结论、检查的回答一样不动
        await service.updateThread(t.id, cur => ({
            ...cur, package: {
                name, zipPath: target, base: pkg.base, head, paths: entries.map(e => e.path), changes: chosen,
                ...outside.length ? { outOfScope: outside } : {}, ...pkg.plain ? { plain: pkg.plain } : {}, ...pkg.shared ? { shared: pkg.shared } : {}, ...undid.length ? { undid } : {}, ...pkg.mergedIn ? { mergedIn: true } : {}, ...pkg.mergeCheck ? { mergeCheck: pkg.mergeCheck } : {}, ...pkg.mergeTried ? { mergeTried: true } : {}, ...pkg.rest ? { rest: true } : {},
                ...left.length ? { pickedFrom: { whole, join: seam, left } } : {},
            },
        }));
        // 都挑上了：上一回挂的名字用不着了（它指的提交还等着合进副本的除外），清旧包时一起收走（disk.ts 的 prunePicked）
        log.info('写回', `${t.name}：用户在界面上挑了文件，照挑的出了一版（还没写进项目）`, { 原来的包: pkg.name, 新的包: name, 挑了: entries.length, 没挑: left.length });
        return '';
    }
    /** 自己拿项目锁做 pickLocked。出好了给出手上这一版是哪一版，不能办的给出原因。从不往外抛：出了错就是这次没挑成，登记里手上那一版没变。 */
    async pick(threadId, seen, only) {
        const service = this.service, first = service.threads.get(threadId);
        if (!first)
            return { refused: '找不到这个分支的登记。' };
        try {
            return await service.withProjectLock(first.projectId, async () => {
                const refused = await this.pickLocked(threadId, seen, only), now = service.threads.get(threadId)?.package;
                return refused || !now ? { refused: refused || '这个分支的写回包不见了。' } : { name: now.name, head: now.head };
            });
        }
        catch (error) {
            log.warn('写回', `${first.name}：没能照用户挑的文件出包，手上那一版没变`, error);
            // 压缩包要是已经放进了下载文件夹，账上记着：这就清掉，不等明天
            service.disk.packagesSoon(first.projectId);
            return { refused: `没能照你挑的出包，这次没有动项目：${service.describeError(error)}` };
        }
    }
    /**
     * 正在出“剩下的那一版”的分支（项目 + 分支 → 怎么叫停这一次）。一个分支同时只出一次，在这里定，不靠界面把按钮变灰。只记在内存里。
     * 从点下去就登记，比 checking 早：前面准备副本、换基线的那一段也停得住。
     */
    static resting = new Map();
    /**
     * 副本停在 head 上，里面除了“分支交的那一版（whole）+ 插件替它合进来的东西”，还有没有别的。有返回 more，没有返回空，看不准返回 unsure。
     * 不拿交的那一版和现在的主线重新合一遍来比：那是从老起点合，会撞上真合的时候没撞的（用户又改了刚写进去的那一行；改名只挑了删旧名字的那一半）。
     * 顺着副本自己的提交（只走第一个来源）往回走到交的那一版，一个个看：
     *  · 插件自己造的（made：写回后的新基线、撤销后留住改动的那几个）：里面只有它交过的和项目里的。副本上没有别的提交时会直接停到它们上面。
     *    它们有两个来源，却不是照平常那样合出来的（撤销后留住改动，就是要和合出来的不一样），所以靠登记认，不靠再合一次；
     *  · 内容和它前一步一模一样：什么都没添。挑文件时造的那个提交（join）就是这样；
     *  · 合并：照它的两个来源原样再合一次（和当初合的时候是同一套办法），结果一样就是插件合的。不一样的看不准：可能是它解过冲突，也可能是以前的版本替它造的；
     *  · 只有一个来源的提交：就是交付以后才有的（它又做的活、换基线前替它存下的、检查命令留下又被存进去的）。
     */
    async beyondDelivered(project, policy, whole, head, made) {
        const repo = project.workRepo;
        const [walk, under] = await Promise.all([
            this.git(policy, repo, ['rev-list', '--first-parent', '--parents', `--max-count=${REST_STEPS + 1}`, `${whole}..${head}`]),
            this.git(policy, repo, ['merge-base', '--is-ancestor', whole, head], undefined, [0, 1]),
        ]);
        const steps = walk.stdout.split('\n').map(l => l.trim().split(' ')).filter(x => x[0]);
        if (under.exitCode !== 0 || steps.length > REST_STEPS)
            return 'unsure';
        const seen = await Promise.all(steps.filter(([commit]) => !made.includes(commit)).map(async ([commit, ...from]) => {
            if ((await this.git(policy, repo, ['diff', '--quiet', '--no-ext-diff', from[0], commit], undefined, [0, 1])).exitCode === 0)
                return '';
            if (from.length !== 2)
                return from.length === 1 ? 'more' : 'unsure';
            const [again, tree] = await Promise.all([this.git(policy, repo, ['merge-tree', '--write-tree', '--no-messages', from[0], from[1]], undefined, [0, 1]), this.git(policy, repo, ['rev-parse', `${commit}^{tree}`])]);
            return again.exitCode === 0 && again.stdout.trim().split('\n')[0] === tree.stdout.trim() ? '' : 'unsure';
        }));
        return seen.includes('more') ? 'more' : seen.includes('unsure') ? 'unsure' : '';
    }
    /**
     * 出“剩下的那一版”之前，在项目锁里看一眼副本：换没换到项目现在的样子、里面是不是只有它交付过的东西、还有没有没写回的。
     * 返回 head：可以出，副本停在这个提交上；none：分支里已经没有没写回的了（“还有几个没写”当场划掉）；no：不能出的原因。只说看到的，不猜是谁动的。
     */
    async restReady(threadId, pkgName) {
        const service = this.service, t = service.threads.get(threadId), project = t ? service.projects.get(t.projectId) : undefined, picked = t?.package?.pickedFrom;
        if (!t || !project || !picked || t.package?.name !== pkgName || !leftUnwritten(t))
            return { no: REST_STOPPED };
        // 副本没换到项目现在的样子（它正忙、还欠着准备、上次换到一半或退到一半、有另存着等它取的东西），或者正解着冲突：插件不替它收拾，等它自己开工、交付
        if (!t.branch || !t.basedOn || !t.worktreePath || !existsSync(t.worktreePath) || t.toMerge?.length || t.moving || t.rewinding || t.savedAside || t.package.undone || service.prep.owes(t))
            return { no: REST_NOT_READY };
        const policy = service.policyFor(project), now = await this.copyState(project, t, policy);
        if (now.left.length || now.merging)
            return { no: REST_NOT_READY };
        // 没提交的、还没进 git 的：出包不会带上它们，可检查命令会连它们一起跑，跑出来的结果就不是这一版的
        const more = now.dirty ? 'more' : await this.beyondDelivered(project, policy, picked.whole, now.head, t.madeBases ?? []);
        if (more)
            return { no: more === 'more' ? REST_MORE : REST_UNSURE };
        if ((await this.git(policy, project.workRepo, ['diff', '--quiet', '--no-ext-diff', `main...${t.branch}`], undefined, [0, 1])).exitCode !== 0)
            return { head: now.head };
        // 分支里其实已经没有没写回的了（用户自己在项目里做了一样的改动）：“还有几个没写”那句话不能再留着
        await service.updateThread(threadId, cur => cur.package?.pickedFrom ? { ...cur, package: { ...cur.package, pickedFrom: { ...cur.package.pickedFrom, left: [] } } } : cur);
        return { none: true };
    }
    /**
     * packRest 的最后一步，在项目锁里：还作数、副本还停在检查时的地方、没人动过，才出包。返回空：出好了；不然是没出成的原因，登记一点没变。
     * 新的一版和“包已出”是 packageLocked 同一下记上的，在那之前它一直是“已写回”、手上一直是写回过的那一版。
     */
    async packRestLocked(threadId, head, checkRan, gate) {
        const service = this.service, cur = service.threads.get(threadId), project = cur ? service.projects.get(cur.projectId) : undefined;
        if (!cur?.package || !project || !cur.summary || !gate.still(cur))
            return REST_STOPPED;
        const policy = service.policyFor(project), now = await this.copyState(project, cur, policy);
        // 检查命令新留下、还没进 git 的文件不算（出包只带提交过的）；别的不一样，都是这期间有人动过副本
        if (now.head !== head || now.merging || now.left.length || cur.toMerge?.length || cur.moving || (now.dirty && await this.trackedDirty(project, cur, policy)))
            return REST_STOPPED;
        // 重新出的包只是给用户看的，绝不顺手写进项目（direct）。手上那一版本来就是插件合出来的，这句实话跟着新包走
        return await this.packageLocked(project, { ...cur, direct: undefined }, policy, cur.summary, checkRan, Boolean(cur.mergedAhead || cur.package.mergedIn), gate) ? '' : REST_STOPPED;
    }
    /**
     * 只写回了挑出来的一部分以后，用户点“写回剩下的”：把还留在分支里的出成新的一版，等他看过再写。绝不顺手写进项目。
     * 从头到尾它的状态都是“已写回”、手上都是写回过的那一版，不经过“出包中”“干活中”：所以哪一步不成、被停下、DSH 被关掉，
     * 留下的都是原来那一版和它的“撤销写回”，重开以后也没有“干到一半”要接。
     * 步子和交付时一样（准备副本 → 换到项目最新的样子 → 检查命令不占着项目锁跑 → 拿锁出包），只是不替它提交：
     * 副本里有交付以后才有的东西，就不出，那些要它自己交付（和 mergeRefused 是同一条规矩）。
     * 一个分支同时只出一次（resting）。检查命令跑着的时候它自己要用副本了、让它停下了，这一次就让开：和插件替它合的那一次用同一份登记（checking），
     * 所以 handOver、stopCheck 不用另外认它。从不往外抛。
     */
    async packRest(threadId, signal) {
        const service = this.service, was = service.threads.get(threadId), project = was ? service.projects.get(was.projectId) : undefined, held = was?.package;
        const no = (message) => ({ ok: false, message });
        if (!was || !project || !held || !leftUnwritten(was))
            return no('这个分支没有挑剩下、还没写回的文件');
        const key = Delivery.key(was);
        if (Delivery.resting.has(key) || Delivery.checking.has(key))
            return no('剩下的那一版正在出，等它出好。');
        if (this.fixesOut(was, held))
            return no('审查查出要改的已经交给它了，它还没交新的一版：等它交了，没写回的会跟着新的一版一起出来。');
        if (this.busy(was))
            return no(service.whyInUse(was, '再点') || '这个分支正在干活，或者被打断了等着接上：等它停下再点。');
        const mine = { stop: new AbortController(), taken: false }, cut = () => mine.stop.abort();
        const gate = {
            // 没让它停下、它自己没要用副本；分支还在、手上还是写回过的那一版、还有没写的（撤销了、标成已完成了就没有了）、项目没暂停、它自己没开工、审查没在这期间让它改
            still: (cur) => {
                const p = service.projects.get(project.id);
                return Boolean(cur && p && !mine.stop.signal.aborted && !mine.taken && !p.paused && !p.archived && cur.package?.name === held.name && leftUnwritten(cur) && !this.busy(cur) && !this.fixesOut(cur, held));
            },
            settled: () => over(),
        };
        const stale = () => !gate.still(service.threads.get(threadId));
        /** 这一次完了：两处登记都划掉（只划自己的）。 */
        const over = () => { if (Delivery.checking.get(key) === mine)
            Delivery.checking.delete(key); if (Delivery.resting.get(key) === mine.stop)
            Delivery.resting.delete(key); };
        let watch;
        Delivery.resting.set(key, mine.stop);
        // 从这里起不管从哪里出去，这两处登记都划掉（finally）：留下一条，这个分支以后每次都会被当成正在出
        try {
            if (signal.aborted)
                cut();
            signal.addEventListener('abort', cut, { once: true });
            // 副本要是建回来以后还没准备过：先带上本地文件、跑准备命令，检查命令才跑得起来（和交付时一样，见 prepare.ts）
            await service.prep.ensure(threadId, mine.stop.signal);
            const fresh = await this.refresh(threadId, mine.stop.signal, { idle: true });
            if (fresh.clash.length)
                return no(`剩下的没出成：你在项目里也改了这些文件，和它没写回的改动撞上了：${fresh.clash.slice(0, 10).join('、')}。在下面跟它说一声，让它合好再交付。`);
            // 准备副本、换基线这一会儿里，它被停下了、撤销了又去写回（插件正替它合着）了：这一次让开，不去顶掉那一次的登记
            if (Delivery.checking.has(key) || stale())
                return no(REST_STOPPED);
            // 排在 refresh 后面登记：refresh 自己会让“正用着它副本的那一次”让开
            Delivery.checking.set(key, mine);
            const ready = await service.withProjectLock(project.id, () => this.restReady(threadId, held.name));
            if ('none' in ready)
                return { ok: true, message: '分支里已经没有没写回的改动了。' };
            if ('no' in ready)
                return no(ready.no);
            // 定时看一眼；这里出什么错都当成不作数，绝不往定时器外面抛
            watch = setInterval(() => { try {
                if (stale())
                    cut();
            }
            catch {
                cut();
            } }, 1000);
            watch.unref?.();
            let checkRan = false;
            if (project.checkCommand && !mine.stop.signal.aborted) {
                const r = await this.runCheck(project.checkCommand, was.worktreePath, mine.stop.signal);
                if (r.exitCode !== 0 && !mine.stop.signal.aborted) {
                    log.info('写回', `${was.name}：出剩下的那一版时检查命令没通过（退出码 ${r.exitCode}），不出`, { 输出: (r.stderr || r.stdout).trim().slice(-500) });
                    return no(`剩下的没出成：检查命令没通过（退出码 ${r.exitCode}），不出包。要它来处理的，在下面跟它说一声。`);
                }
                checkRan = r.exitCode === 0;
            }
            const failed = await service.withProjectLock(project.id, () => this.packRestLocked(threadId, ready.head, checkRan, gate));
            if (failed)
                return no(failed);
            log.info('写回', `${was.name}：把没写回的那几个文件出成了新的一版（还没写进项目，等用户看过再点）`, { 写回过的那一版: held.name, 新的一版: service.threads.get(threadId)?.package?.name });
            return { ok: true, message: '' };
        }
        catch (error) {
            log.info('写回', `${was.name}：剩下的没出成新的一版`, { 原因: service.describeError(error) });
            // 压缩包要是已经放进了下载文件夹，账上记着：这就清掉，不等明天
            service.disk.packagesSoon(project.id);
            return no(mine.stop.signal.aborted ? REST_STOPPED : `剩下的没出成：${forOwner(service.describeError(error)) || '出包时出了错。'}要它来处理的，在下面跟它说一声。`);
        }
        finally {
            clearInterval(watch);
            signal.removeEventListener('abort', cut);
            over();
        }
    }
    /**
     * thread_confirm_writeback：同步后核对包里的文件和分支交的完全一样。
     * written：写回脚本刚写完、已经逐个文件核对过指纹；这时对不上，只可能是主线不收那几个文件（项目的忽略规则），不算失败。
     */
    async confirmWriteback(threadId) {
        const t = this.service.threads.get(threadId);
        if (!t)
            throw new UserFacingError('找不到这个分支的登记');
        const busy = this.service.whyInUse(t, '再核对', '用户');
        return busy ? { ok: false, message: '没核对：' + busy } : this.service.withProjectLock(t.projectId, () => this.confirmLocked(threadId));
    }
    async confirmLocked(threadId, written = false) {
        const service = this.service;
        const t = service.threads.get(threadId);
        if (!t?.package)
            throw new UserFacingError('这个分支还没有出过写回包');
        const project = service.projects.get(t.projectId);
        const policy = service.policyFor(project);
        const { head: synced } = await service.syncLocked(project, policy);
        const main = written ? await service.recordCase(project, policy, synced, caseRenames(t.package.changes ?? [])) : synced;
        const diff = parseNameStatusZ((await this.git(policy, project.workRepo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', t.package.head, main])).stdout);
        const wanted = new Set(t.package.paths);
        const off = diff.filter(d => wanted.has(d.path)), different = off.map(d => d.path);
        // 主线里没有、磁盘上却有：被项目的忽略规则挡住了。其余对不上的，是写完这几秒里用户又动过，以用户的为准
        const hidden = off.filter(d => d.type[0] === 'D' && existsSync(join(project.liveFolder, d.path))).map(d => d.path);
        if (different.length && !written) {
            return { ok: false, message: `核对没通过：项目文件夹里这些文件和分支交的不一样（状态不变）：\n${different.join('\n')}` };
        }
        const done = await service.updateThread(t.id, { status: 'written-back' });
        try {
            if (!done.package?.landed)
                await this.landed(project, done, policy, main, hidden);
        }
        catch (error) {
            log.warn('基线', `${t.name}：写回后没能记下新基线，下次开工再补`, error);
        }
        // 正在干的别的分支照这一笔知道谁写回了什么（landings.ts）
        await service.landings.record(done, main);
        return { ok: true, message: `核对通过：${calledName(t)}的 ${wanted.size} 个文件已经和项目文件夹一致，状态改为“已写回”。主线已同步。` };
    }
}
