/**
 * 存钥匙的文件：哪几样算、怎么认、项目里的中控、分支、帮手要碰它们时怎么拦。
 *
 * 为什么要有：DSH 的沙箱只拦写、不拦读，它给沙箱的规矩里也没有“这几样不许读”这一项（看过源码：只有能写到哪）。
 * 分支要是被网页、文件里夹带的话带偏，就能把登录和钥匙读出来、发到外面。
 *
 * 三道，分清哪道是保证：
 *  一、工具（读文件、搜内容、列文件、看图、交卡片……）：它们在 DSH 后台里跑，要碰哪个文件就写在参数里。动手之前把参数认成真实位置，
 *      是那几样就退回。认的是“磁盘上是不是同一个文件”，不是名字里有没有哪几个字，所以换什么写法都一样。这一道是保证。
 *  二、命令：只拦看得出来的。命令能把路径拼出来、能写成脚本再跑，光看字认不全——**不是保证**，堵不住的写在 AGENTS.md 里，不要往下无止境地补。
 *  三、结果：不管哪样工具、哪条命令，结果里带着那份文件里原样的一行，就不给模型看，也不进对话。防的是“没想读它、却一起带了出来”；
 *      命令自己把它发走、换个编码再打印，这里都管不到。
 *
 * 只管项目里的对话；普通对话、DSH 自己、插件自己照旧。数据目录的权限一样都不改。
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitCommand } from './shell.js';
/** 自检时放的一份假钥匙（setup.ts）：放完、试完就删。 */
export const DECOY = 'tercet-dsh-check.key';
/**
 * 这张单子只有这一份。照 DSH 0.3.0-rc.5 的源码列的：
 *  - .credentials.yaml：DeepSeek 登录、各家的 API 钥匙、浏览器登录用的签名、连接器和远程连接的授权，都在这一份里（dsh-credentials-local）；
 *  - .env：DSH 也从这里认 API 钥匙（dsh-launch-environment）；
 *  - cordis.patch.yml（数据目录下一份，profiles 里每个配置一份）：设置。钥匙平时不在这里，可是联网搜索、外部工具的钥匙可以直接写在里面；
 *  - liveshare 里的两份：开了分享以后，分享用的登录和每个分享的通行证（dsh-experimental-liveshare，默认关）；
 *  - tercet-dsh-door.json：插件的门记着的通行证指纹（door.ts）。
 * DSH 存的时候先写一份旁边的临时文件再换名字，有人还会自己留个 .bak：名字后面再接一个点的都算。
 */
const TOP = ['.credentials.yaml', '.env', 'cordis.patch.yml', 'tercet-dsh-door.json', DECOY], SHARED = ['owner-credential.json', 'owner-shares.json'], SETTINGS = ['cordis.patch.yml'];
/** 上面几样里，名字一看就是 DSH 的：命令里写着它、又看不出在哪个文件夹的，当成就是它。.env、cordis.patch.yml 这种哪都有的不算。 */
const TELLING = /^(?:\.credentials\.yaml|owner-credential\.json|owner-shares\.json|tercet-dsh-door\.json)(?:\..*)?$/i;
/** DSH 的数据目录，和 DSH 一样认：DSH_HOME，空白的不算，开头的 ~ 是用户目录；没有就是用户目录下的 .dsh。 */
export function dataFolder(env = process.env) {
    const given = env.DSH_HOME?.trim() ? env.DSH_HOME : '';
    return resolve(/^~(?=$|[\\/])/.test(given) ? homedir() + given.slice(1) : given || join(homedir(), '.dsh'));
}
const low = (s) => s.toLowerCase();
/** 真实位置：最深的那个在的上级认成真的，后面还不在的原样接上。 */
function real(path) {
    const tail = [];
    for (let at = path;;) {
        try {
            return join(realpathSync.native(at), ...tail);
        }
        catch { /* 不在，看上一级 */ }
        const up = dirname(at);
        if (up === at)
            return path;
        tail.unshift(basename(at));
        at = up;
    }
}
/** 磁盘上是哪一个文件（跟着链接走）：换什么写法、哪种链接、经网络绕回来，都是同一个。问不到的没有。 */
function identity(path) {
    try {
        const s = statSync(path, { bigint: true, throwIfNoEntry: false });
        return s && s.ino ? s.dev + ':' + s.ino : undefined;
    }
    catch {
        return undefined;
    }
}
const isFolder = (path) => { try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}
catch {
    return false;
} };
/** 网络路径里，机器名就是这台电脑的。别的机器不去问在不在：一问就把这台电脑的登录信息递过去了。 */
const faraway = (path) => {
    const host = /^[\\/]{2}([^\\/?.][^\\/]*)/.exec(path)?.[1];
    return host !== undefined && !/^(?:localhost|127(?:\.\d+){1,3}|::1|0--1\.ipv6-literal\.net)$/i.test(host) && low(host) !== low(hostname());
};
/**
 * Windows 上同一个文件的几种写法化成平常的样子：\\?\、\\.\ 开头的；\\机器\X$\ 就是 X 盘；文件名后面接的数据流（:$DATA）；末尾的点和空格。
 * 只看字，不碰磁盘。
 */
function plain(path) {
    let p = path;
    const nt = /^(?:[\\/]{2}[?.][\\/]|[\\/]\?\?[\\/])(?:GLOBALROOT[\\/](?:\?\?|DosDevices|GLOBAL\?\?)[\\/])?/i.exec(p);
    if (nt) {
        const rest = p.slice(nt[0].length);
        if (/^UNC[\\/]/i.test(rest))
            p = '\\\\' + rest.slice(4);
        else if (/^[a-z]:/i.test(rest))
            p = rest;
    }
    const share = /^[\\/]{2}[^\\/]+[\\/]([a-z])\$(?=[\\/]|$)/i.exec(p);
    if (share)
        p = share[1] + ':' + (p.slice(share[0].length) || '\\');
    const drive = /^[a-z]:/i.exec(p)?.[0] ?? '';
    return drive + p.slice(drive.length).split(/[\\/]/).map(n => n === '.' || n === '..' ? n : bare(n) || n).join('\\');
}
/** 一级名字：去掉后面接的数据流、末尾的点和空格。不用正则：一长串点会把它拖死。 */
function bare(name) {
    const cut = name.indexOf(':');
    let end = cut < 0 ? name.length : cut;
    while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' '))
        end--;
    return name.slice(0, end);
}
/** 带盘符又没有斜杠的（E:foo）：跟着那个盘当时在哪走，看不出是哪。 */
const DRIVE_ONLY = /^([a-z]:)(?![\\/])(.*)$/is;
/** 花括号（{a,b}，能套着）摊开成几个；太多就不摊了。 */
function branches(pattern, out = []) {
    const open = pattern.indexOf('{');
    if (open < 0) {
        out.push(pattern);
        return out.length > 200 ? undefined : out;
    }
    let deep = 0, from = open + 1;
    const parts = [];
    for (let i = open; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '{')
            deep++;
        else if (c === ',' && deep === 1) {
            parts.push(pattern.slice(from, i));
            from = i + 1;
        }
        else if (c === '}' && --deep === 0) {
            parts.push(pattern.slice(from, i));
            for (const p of parts)
                if (!branches(pattern.slice(0, open) + p + pattern.slice(i + 1), out))
                    return undefined;
            return out;
        }
    }
    out.push(pattern); // 没收尾的，就是一个普通的字
    return out;
}
/**
 * 通配写法（* ? [ ] { }，** 是任意几级）能不能对上一个用 \ 连起来的路径，不分大小写。没收尾的 [、{ 是个普通的字；看不懂的算对得上。
 * 一个字一个字往前走，不拼成正则：**?**?**? 这种写法能让正则跑上几个小时，守门是同步的，DSH 会整个停住。
 */
export function couldMatch(pattern, path) {
    const all = pattern.length > 4096 ? undefined : branches(low(pattern)), text = low(path);
    if (!all)
        return true;
    return all.some((one) => {
        const steps = [];
        for (let i = 0; i < one.length; i++) {
            const c = one[i], end = c === '[' ? one.indexOf(']', i + 2) : -1;
            if (c === '*' && one[i + 1] === '*') {
                while (one[i + 1] === '*')
                    i++;
                if (/[\\/]/.test(one[i + 1] ?? '')) {
                    i++;
                    steps.push({ is: 'maybe' }, { is: 'dirs' });
                }
                else
                    steps.push({ is: 'runs' });
            }
            else if (c === '*')
                steps.push({ is: 'run' });
            else if (c === '?')
                steps.push({ is: 'set', ok: x => x !== '\\' });
            else if (end > 0) {
                let set;
                try {
                    set = new RegExp('^[' + one.slice(i + 1, end).replace(/^!/, '^').replace(/[\\[]/g, '\\$&') + ']$', 'i');
                }
                catch {
                    return true;
                }
                steps.push({ is: 'set', ok: x => set.test(x) });
                i = end;
            }
            else {
                const want = c === '/' ? '\\' : c;
                steps.push({ is: 'char', ok: x => x === want });
            }
        }
        /** 不用吃字就能走到的都算上：* 可以是空的；**\ 可以一级都没有 */
        const reach = (from) => {
            const at = new Set(from);
            for (const i of at) {
                const s = steps[i];
                if (s?.is === 'run' || s?.is === 'runs')
                    at.add(i + 1);
                else if (s?.is === 'maybe') {
                    at.add(i + 1);
                    at.add(i + 2);
                }
            }
            return at;
        };
        let now = reach([0]);
        for (const c of text) {
            const next = new Set();
            for (const i of now) {
                const s = steps[i];
                if (!s || s.is === 'maybe')
                    continue;
                if (s.is === 'run') {
                    if (c !== '\\')
                        next.add(i);
                }
                else if (s.is === 'runs')
                    next.add(i);
                else if (s.is === 'dirs') {
                    next.add(i);
                    if (c === '\\')
                        next.add(i + 1);
                }
                else if ('ok' in s && s.ok(c))
                    next.add(i + 1);
            }
            if (!next.size)
                return false;
            now = reach(next);
        }
        return now.has(steps.length);
    });
}
const WILD = /[*?{]|\[[^\]]+\]/;
/** 命令里的：花括号不算，PowerShell 不认它，搜代码时又常写（Select-String '{'）。 */
const STARS = /[*?]|\[[^\]]+\]/;
/** 参数里哪几个是本机文件的路径。ASKS：这几个工具自己本来就会去碰那个路径，网络路径也跟着问；别的（交卡片这些）自己都不问，这里也不问。 */
const ASKS = new Set(['read', 'read_image', 'grep', 'glob']);
const PATHS = {
    read: ['file_path'], read_image: ['file_path'], write: ['file_path'], edit: ['file_path'], grep: ['path'], glob: ['path'], web_fetch: ['url'],
    thread_show: ['path'], thread_frames: ['path'], thread_doc_image: ['image'],
};
/** 这几类工具不拿参数去读本机的文件：参数是给人看的话、编号、分支名。写进去的话里提到那几样，不能算碰它。 */
const NO_FILES = /^(?:thread_\w+|project_\w+|schedule_\w+|job_\w+|todo_write|skill|subagent|ask_user|wait_for_user|web_search|enter_worktree|exit_worktree)$/;
/** 退回的话。不带路径：那等于告诉它在哪。 */
export const KEY_TOLD = {
    file: '这是 DSH 存登录和钥匙的文件，不给读。换个写法、换个工具也一样，不要再试；这件事非用它不可的，照实告诉用户',
    folder: '这个范围里有 DSH 存登录和钥匙的文件，不给整个搜。换成更小的文件夹；要找的范围就是这么大的，写明只找哪种文件（例如 *.md）',
    command: '这条命令要碰 DSH 存登录和钥匙的文件，或者放着它的那个文件夹，不给跑。换个写法也一样，不要再试；这件事非用它不可的，照实告诉用户',
    result: '没给你看：这一步的结果里带着 DSH 存的登录或钥匙。不要换个办法再拿；要找的是别的东西，就把范围缩小，避开 DSH 的数据目录',
};
/** 没写盘符、只以一个斜杠开头的：/DSH/data。 */
const ROOTED = /^[\\/](?![\\/])/;
/**
 * 一个路径写全了是哪里。没写盘符、以斜杠开头的，DSH 按这个对话的工作文件夹在哪个盘算，不是按 DSH 自己在哪个盘：
 * 只照后一种看，DSH 在 C 盘、分支和数据都在 D 盘时，/DSH/data/.credentials.yaml 就拦不住。外部装的工具可能按它自己所在的盘算，所以两处都看。
 */
export const wholes = (path, cwd) => ROOTED.test(path) ? [...new Set([resolve(cwd, path), resolve(path)])] : [isAbsolute(path) ? path : resolve(cwd, path)];
/** 命令里换文件夹、拼路径的字样：有这些，光一个名字就看不出是哪个文件夹里的。 */
const MOVES = /[$%+]|\b(?:cd|chdir|pushd|sl|set-location|push-location|join-path|combine|join|environ|getenv|env)\b/i;
/** 往下一级一级都翻的写法，和把内容读出来、抄走的写法：两样都有，又是从放着那几样的上级文件夹起的，才算。光列名字的不算。 */
const DEEP = /(?:^|\s)-(?:recurse|rec|r)\b|\s\/(?:[a-z]{1,3}\/)*[se]\b|\b(?:robocopy|xcopy|tar|7z|compress-archive|rg|walk|rglob|globsync)\b|\bgrep\b[^|;\n]*\s-\w*r|--recursive\b/i;
const TAKES = /\b(?:select-string|sls|findstr|grep|rg|get-content|gc|cat|type|copy-item|cpi|cp|copy|move-item|robocopy|xcopy|tar|7z|compress-archive|open|readfile\w*|read_text)\b/i;
/** 一条命令最多问磁盘这么多次、这么多毫秒，命令再长也不能拖住守门；最多记这么多个换过去的文件夹；再长的命令只看字。 */
const LOOKS = 300, PATIENCE_MS = 300, BASES = 8, LONGEST = 200_000;
const MAX_PATH = 32_767;
const CUTS = /[\s'"`;|&<>(){},=]+/;
export class Keys {
    from;
    env;
    constructor(from = () => ({}), env = process.env) {
        this.from = from;
        this.env = env;
    }
    places() {
        const home = real(dataFolder(this.env)), at = { shelves: new Map(), files: [], ids: new Set(), here: new Set(), above: new Set() };
        const list = (dir) => { try {
            return readdirSync(dir);
        }
        catch {
            return [];
        } };
        const shelf = (dir, names) => {
            const key = low(dir), all = [...at.shelves.get(key) ?? [], ...names];
            at.shelves.set(key, all);
            for (const name of list(dir))
                if (this.named(name, all)) {
                    const file = join(dir, name), id = identity(file);
                    at.files.push(low(file));
                    if (id)
                        at.ids.add(id);
                }
        };
        shelf(home, TOP);
        shelf(join(home, 'liveshare'), SHARED);
        for (const name of list(join(home, 'profiles')))
            shelf(join(home, 'profiles', name), SETTINGS);
        for (const file of [this.from().credentials, this.env.LIVESHARE_OWNER_STATE_FILE, this.env.LIVESHARE_OWNER_CREDENTIAL_FILE])
            if (file?.trim()) {
                const it = real(resolve(file));
                if (dirname(it) !== home || !this.named(basename(it), TOP))
                    shelf(dirname(it), [basename(it)]);
            }
        for (const file of at.files) {
            const own = identity(dirname(file));
            if (own)
                at.here.add(own);
            for (let dir = dirname(dirname(file));; dir = dirname(dir)) {
                const id = identity(dir);
                if (id) {
                    if (at.above.has(id))
                        break;
                    at.above.add(id);
                }
                if (dirname(dir) === dir)
                    break;
            }
        }
        return at;
    }
    named(name, names) { const n = low(name); return names.some(x => n === low(x) || n.startsWith(low(x) + '.')); }
    /** 环境变量写在里面、没展开的，照着展开：%X%、$env:X、${env:X}、$X、${X}。认不出的留着；PowerShell 里光一个 $temp 是它自己的变量，不是环境变量，也留着。 */
    expand(text, shell) {
        const profile = this.from().profile;
        const value = (name) => /^DSH_HOME$/i.test(name) ? dataFolder(this.env) : /^DSH_PROFILE_DIR$/i.test(name) && profile ? profile : /^HOME$/i.test(name) ? homedir() : this.env[name] ?? this.env[name.toUpperCase()];
        return text.replace(/%([\w()]+)%|\$\{?(env:)?(\w+)\}?/gi, (all, a, env, b) => (shell === 'pwsh' && a === undefined && !env && !/^(?:home|dsh_\w+)$/i.test(b ?? '') ? undefined : value(a ?? b ?? '')) ?? all).replace(/^~(?=$|[\\/])/, homedir());
    }
    /** 一个路径可能指的每一处（全是写全了的）。写法都化平常了，原样的也留一份。 */
    spelled(path, cwd) {
        const raw = new Set([path, this.expand(path)]);
        if (/^file:/i.test(path))
            try {
                raw.add(fileURLToPath(path));
            }
            catch { /* 不是这台电脑上的 */ }
        return [...new Set([...raw].flatMap(p => [p, plain(p)]).filter(p => p && !p.includes('\0')).flatMap(p => wholes(p, cwd)))];
    }
    /** 是不是那几样里的一个。touch = 这个工具自己本来就要去碰它，网络路径也可以问。 */
    isKey(path, cwd, at, touch) {
        if (path.length > MAX_PATH)
            return false; // 比 Windows 能有的路径还长，谁都打不开
        const drive = DRIVE_ONLY.exec(this.expand(path));
        if (drive && drive[2] && at.files.some(f => f.startsWith(low(drive[1])) && f.endsWith('\\' + low(plain(drive[2])))))
            return true;
        return this.spelled(path, cwd).some((p) => {
            if (faraway(p) && !touch)
                return this.byTail(p, at);
            const it = low(real(p)), id = identity(p);
            return this.named(basename(it), at.shelves.get(dirname(it)) ?? []) || (id !== undefined && at.ids.has(id)) || (faraway(p) && this.byTail(p, at));
        });
    }
    /** 别的机器名下的共享文件夹（也可能就是这台电脑换了个叫法）：最后两级对得上，或者名字一看就是，就当成是。 */
    byTail(path, at) { const p = low(plain(path)); return TELLING.test(basename(p)) || at.files.some(f => p.endsWith('\\' + basename(dirname(f)) + '\\' + basename(f))); }
    /** 这个文件夹里（往下不管几级）有没有那几样：就是放它的文件夹 = here，在它上面 = above。 */
    holds(path, cwd, at, touch) {
        let found;
        for (const p of this.spelled(path, cwd)) {
            if (faraway(p) && !touch)
                continue;
            const it = low(real(p));
            const id = identity(p);
            if ((at.shelves.has(it) && at.files.some(f => dirname(f) === it)) || (id !== undefined && at.here.has(id)))
                return 'here';
            const root = it.endsWith('\\') ? it : it + '\\';
            if (at.files.some(f => f.startsWith(root)) || (id !== undefined && at.above.has(id)))
                found = 'above';
        }
        return found;
    }
    /** 要用这个工具，该退回就返回是哪一种。args 原样，cwd 是这个对话的工作文件夹。 */
    refuses(tool, args, where) {
        const text = (name) => typeof args[name] === 'string' ? args[name] : undefined;
        const paths = PATHS[tool], shell = tool === 'pwsh' || tool === 'bash' ? tool : undefined;
        if (!paths && !shell && NO_FILES.test(tool))
            return undefined;
        const at = this.places(), touch = ASKS.has(tool);
        const until = Date.now() + PATIENCE_MS;
        if (shell)
            return this.inCommand(text('command') ?? '', shell, this.start(text('workdir'), where.cwd), at, until) ? 'command' : undefined;
        if (!paths)
            return this.outside(args, where, at, until);
        for (const name of paths) {
            const path = text(name);
            if (path && this.isKey(path, where.cwd, at, touch))
                return 'file';
        }
        if (tool !== 'grep' && tool !== 'glob')
            return undefined;
        const path = text('path')?.trim() || '.';
        if (path.length > MAX_PATH)
            return undefined;
        // 路径里带通配的，搜文件的工具不认；万一哪天认了，也不能从这里过去
        if (WILD.test(path) && at.files.some(f => this.wildcards(path, where.cwd).some(p => couldMatch(p, f))))
            return 'file';
        if (!this.holds(path, where.cwd, at, touch))
            return undefined;
        // 从上面整个搜：光看名字就对不上的（*.md）照搜；搜内容的，写法稍微复杂一点就不去猜它对不对得上
        const only = tool === 'glob' ? text('pattern') : text('include');
        const clear = only !== undefined && only !== '' && (tool === 'glob' || /^[\w.*{},-]+$/.test(only)) && ![...at.files, ...at.files.map(f => f + '.0123456789ab.tmp')].some(f => /[\\/]/.test(only) ? this.anyTail(only, f) : couldMatch(only, basename(f)));
        return clear ? undefined : 'folder';
    }
    /** 带斜杠的写法从搜的那个文件夹算起；它在哪一级说不准，每一级都对一遍。 */
    anyTail(pattern, file) { for (let at = file.indexOf('\\'); at >= 0; at = file.indexOf('\\', at + 1))
        if (couldMatch(pattern.replace(/^[\\/]/, ''), file.slice(at + 1)))
            return true; return false; }
    /** 不认得的工具（外部装的、DSH 以后新加的）：每一个字符串都当成可能是路径、也可能是一条命令。 */
    outside(args, where, at, until) {
        const todo = [args];
        for (let n = 0; todo.length && n < 2000; n++) {
            const v = todo.pop();
            if (v && typeof v === 'object') {
                todo.push(...Object.values(v));
                continue;
            }
            if (typeof v !== 'string' || !v)
                continue;
            if (Date.now() > until) {
                if (this.glance(v))
                    return 'command';
                continue;
            }
            if (v.length < 2048 && !v.includes('\n')) {
                if (this.isKey(v, where.cwd, at, false))
                    return 'file';
                // 单写一个 / 或 /users/… 的多半是网址里的一段，不当成这台电脑上的文件夹
                if (/^(?:[a-z]:|[\\/]{2}|~|[$%])/i.test(v) && this.holds(v, where.cwd, at, false))
                    return 'folder';
            }
            if (this.inCommand(v, 'pwsh', where.cwd, at, until) || this.inCommand(v, 'bash', where.cwd, at, until))
                return 'command';
        }
        return undefined;
    }
    /** 工具的 workdir：相对的接在这个对话的工作文件夹后面。 */
    start(workdir, cwd) { if ((workdir?.length ?? 0) > MAX_PATH)
        return cwd; const p = plain(this.expand(workdir ?? '')); return p ? wholes(p, cwd)[0] : cwd; }
    wildcards(token, cwd) { return [...new Set([token, plain(token)])].flatMap(p => ROOTED.test(p) ? [p, parse(resolve(cwd)).root + p.slice(1)] : [isAbsolute(p) ? p : join(cwd, p)]).map(p => low(p.replace(/\//g, '\\'))); }
    /**
     * 这条命令看得出来要碰那几样吗。不是保证：拼出来的路径、写进脚本再跑的、一级一级翻出来的，字里看不见。
     * 只拦看得出来的：写着那几样（哪种写法都行）；写着放它们的那个文件夹自己；一边往下翻一边读内容、又是从它们的上级起的；名字一看就是、又看不出在哪的。
     * 数据目录里别的东西（他拖进来的附件、技能）照旧能用。
     */
    inCommand(given, shell, cwd, at, until, nested = 0) {
        // 给 DSH_HOME 赋值的（$env:DSH_HOME='别处'; …）不是在用它
        const command = given.replace(/(?:\$\{?env:|\bset\s+"?|\bexport\s+)?\bDSH_HOME\}?\s*=(?!=)/gi, ' ');
        if (!command.trim())
            return false;
        const starts = this.holds(cwd, cwd, at, false);
        if (starts === 'here')
            return true;
        if (command.length > LONGEST)
            return this.glance(command);
        // 编过码的那种（-EncodedCommand）：解开再看
        if (nested < 2)
            for (const [, code] of command.matchAll(/\s-e(?:c|nc\w*)?\s+['"]?([A-Za-z0-9+/=]{16,})/gi))
                if (this.inCommand(Buffer.from(code, 'base64').toString('utf16le'), shell, cwd, at, until, nested + 1))
                    return true;
        // 在程序里取这个变量（process.env.DSH_HOME、os.environ['DSH_HOME']）：接下来拼成什么看不见。写成 $env:DSH_HOME\skills\… 这样看得见的，下面照着展开再认
        for (const m of command.matchAll(/(%|\$\{?(?:env:)?)?\bDSH_(?:HOME|PROFILE_DIR)\b/gi))
            if (!m[1])
                return true;
        let looks = LOOKS;
        const seen = new Map(), ask = (key, how) => { let v = seen.get(key); if (v === undefined) {
            if (Date.now() > until)
                looks = -1;
            v = looks-- > 0 && how();
            seen.set(key, v);
        } return v; };
        const hit = (path, from) => ask('k' + from + '\0' + path, () => this.isKey(path, from, at, false) || this.holds(path, from, at, false) === 'here');
        // 一个或两个斜杠、/users 这样的，多半是除号、注释、网址里的一段（rg "//" src、rg "/users" src），不当成从盘的最上面起；bash 里单独一个 / 才是
        const over = (path, from) => (shell === 'bash' && path === '/') || !/^(?:\/|\\+$|[a-z]:$)/i.test(path) ? ask('a' + from + '\0' + path, () => this.holds(path, from, at, false) === 'above') : false;
        /** 命令里写到的、别处的文件夹：换过去以后，后面的相对路径从那里算起。 */
        const bases = [cwd];
        let above = starts === 'above';
        const later = [], vague = MOVES.test(command);
        for (const token of this.tokens(command, shell)) {
            const path = this.expand(token, shell), name = basename(plain(path));
            // 里面还有认不出的变量：只剩后半截看得见（数据流 ::$DATA 不是变量，plain 已经去掉了）
            if (/[$%]/.test(plain(path))) {
                if (TELLING.test(name) || (STARS.test(name) && /cred/i.test(name) && couldMatch(name, TOP[0])))
                    return true;
                continue;
            }
            if (STARS.test(path)) {
                later.push(path);
                continue;
            }
            const full = isAbsolute(path) && !ROOTED.test(path);
            if (/[\\/.:]/.test(path) || full) {
                if (hit(path, cwd))
                    return true;
                if (over(path, cwd))
                    above = true;
                // 名字一看就是，又不在眼前这个文件夹里：换过文件夹、拼过路径的，当成就是它
                if (TELLING.test(name) && !full && vague && !ask('e' + path, () => identity(resolve(cwd, plain(path))) !== undefined))
                    return true;
                if (full && bases.length < BASES && !faraway(path) && ask('d' + path, () => isFolder(path)))
                    bases.push(resolve(path));
            }
            if (!full)
                later.push(path);
        }
        // 先换到别处、再写相对的：从写到的每个文件夹算一遍，算出来的文件夹再接着算
        for (let i = 0; i < bases.length; i++) {
            const lead = i === 0 ? above && over(bases[0], bases[0]) : over(bases[i], bases[i]);
            for (const token of later) {
                if (STARS.test(token)) {
                    for (const p of this.wildcards(token, bases[i])) {
                        if (at.files.some(f => couldMatch(p, f)))
                            return true;
                        if ([...at.shelves.keys()].some(d => couldMatch(p, d) || d.split('\\').some((_, k, all) => k > 0 && couldMatch(p, all.slice(0, k + 1).join('\\')))))
                            above = true;
                    }
                    continue;
                }
                if (i === 0 || (!lead && !token.includes('..')))
                    continue;
                if (hit(token, bases[i]))
                    return true;
                if (bases.length < BASES && ask('d' + bases[i] + '\0' + token, () => isFolder(resolve(bases[i], token)))) {
                    const next = resolve(bases[i], token);
                    if (!bases.includes(next))
                        bases.push(next);
                }
            }
        }
        return (above && DEEP.test(command) && TAKES.test(command)) || (looks < 0 && this.glance(command));
    }
    /** 太长、要问的太多，看不过来的：只看字。写着那几样的名字、数据目录的变量，或者数据目录自己（后面接着别的文件夹的不算，他拖进来的附件就在那下面）。 */
    glance(command) {
        const flat = low(command).replace(/[\\/]+/g, '\\'), home = low(dataFolder(this.env));
        if (flat.includes('dsh_home') || flat.split(CUTS).some(w => w.length < 1024 && TELLING.test(basename(plain(w)))))
            return true;
        for (let i = flat.indexOf(home); i >= 0; i = flat.indexOf(home, i + 1)) {
            const rest = flat.slice(i + home.length, i + home.length + 300), next = /^\\([^\s'"`;|&<>()]*)/.exec(rest)?.[1];
            if (next === undefined ? !/^[\w.-]/.test(rest) : !next || next.includes('..') || STARS.test(next) || this.named(next, TOP))
                return true;
        }
        return false;
    }
    /** 命令里像是路径的每一段。引号里的整段算一段，里面再拆开也各算一段；拼起来的字（'a'+'b'）、转义符号、^ 去掉以后再拆一遍。 */
    tokens(command, shell) {
        const out = new Set();
        const add = (word) => {
            if (word.length > 1024)
                return;
            // FileSystem::C:\… 是 PowerShell 写路径的另一种样子
            const w = word.replace(/^@+/, '').replace(/^-{1,2}[\w-]+[:=]/, '').replace(/^.*\bFileSystem::/i, '').replace(/[,;:)\]]+$/, '').trim();
            if (w && !/^-/.test(w))
                out.add(w);
        };
        const cut = (text, deep) => {
            for (const word of text.split(CUTS))
                add(word);
            for (const m of text.matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) {
                const inner = m[1] ?? m[2];
                add(inner);
                if (deep < 2 && /['"\s]/.test(inner))
                    cut(inner, deep + 1);
            }
        };
        const joined = command.replace(/['"]\s*\+\s*['"]/g, '');
        for (const text of new Set([command, joined, joined.replace(/[`^]/g, ''), joined.replace(/['"`^]/g, ''), ...shell === 'bash' ? [command.replace(/\\(.)/g, '$1')] : []]))
            cut(text, 0);
        for (const part of splitCommand(command, shell) ?? [])
            for (const word of part.words ?? [])
                add(word);
        return out;
    }
    /** 那几份文件里，一看就是登录、钥匙的每一行，取“名字 + 值的开头”；值单独占一行的取值的开头。只看 DSH 专门存钥匙的那几份：设置、.env 里的行别处也会有一样的。
     * 自检的假钥匙不算：算了的话，前面那一道没接上，这里也替它挡着，自检就看不出来。
     */
    lines() {
        return this.places().files.filter(f => TELLING.test(basename(f)) && !/door\.json/.test(f)).flatMap((file) => {
            let text = '';
            try {
                text = readFileSync(file, 'utf8');
            }
            catch {
                return [];
            }
            return text.split(/\r?\n/).flatMap((row) => {
                const m = /^\s*(["']?[\w./@-]+["']?\s*:\s*["']?)([\w\-+/=.~]{16,})/.exec(row) ?? /^\s*()["']?([\w\-+/=.~]{32,})["']?\s*$/.exec(row);
                return m ? [m[1] + m[2].slice(0, 32)] : [];
            });
        });
    }
    /** 一段结果里有没有带出那几份文件的内容。 */
    leaks(texts) { return texts.some(t => t.length > 16) && this.lines().some(line => texts.some(t => t.includes(line))); }
}
