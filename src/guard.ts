/**
 * 写入守门（plan「安全和权限」）：tools/pre-execute 上拦截分支和协调者越界的写入。
 * Pure decision function + path helpers, unit-tested in guard.test.ts.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, basename } from 'node:path'
import { log } from './log.js'
import { protectedHit, releasedPaths } from './orchestrate.js'
import { splitCommand, type Part, type Shell } from './shell.js'
import type { ThreadProject, ThreadRecord } from './types.js'

export type GuardDecision = { kind: 'allow' } | { kind: 'deny'; reason: string }

const ALLOW: GuardDecision = { kind: 'allow' }
const deny = (reason: string): GuardDecision => ({ kind: 'deny', reason: `tercet-dsh 写入守门：${reason}` })

/** Resolve symlinks of the deepest existing ancestor, keep the not-yet-existing tail. */
export function realish(path: string): string {
  let current = resolve(path)
  const tail: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    tail.unshift(basename(current))
    current = parent
  }
  let real = current
  try { real = realpathSync.native(current) } catch { /* keep */ }
  return tail.length ? join(real, ...tail) : real
}

function inside(parent: string, child: string, win32: boolean): boolean {
  const p = win32 ? parent.toLowerCase() : parent
  const c = win32 ? child.toLowerCase() : child
  const rel = relative(p, c)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Command-text patterns a thread must not run (plan 列出的明显写法；挡不干净). */
const COMMAND_PATTERNS: Array<[RegExp, string]> = [
  [/\bgit\b[^\n;|&]*\bpush\b/i, 'git push'],
  [/\bgit\b[^\n;|&]*\bremote\b/i, 'git remote'],
  [/\bgit\b[^\n;|&]*\b(checkout|switch)\b[^\n;|&]*\bmain\b/i, '切到主线分支'],
  [/\bgit\b[^\n;|&]*\bbranch\b[^\n;|&]*\s-(f|D)\b/, 'git branch -f / -D'],
  [/\bgit\b[^\n;|&]*\bupdate-ref\b/i, 'git update-ref'],
  [/\bgit\b[^\n;|&]*\bworktree\b/i, 'git worktree'],
  [/\bgit\b[^\n;|&]*\bconfig\b/i, 'git config'],
  [/\bgit\s+-C\b/, 'git -C'],
  [/--git-dir\b/i, '--git-dir'],
  [/--work-tree\b/i, '--work-tree'],
  [/(>>?|Out-File|Set-Content|Add-Content|New-Item|Copy-Item|Move-Item|Remove-Item|\brm\b|\bcp\b|\bmv\b|\bdel\b)[^\n;|&]*(^|[\s"'=\\/])\.git([\\/"'\s]|$)/i, '写 .git'],
]

/** 往电脑上（C 盘、全局）安装东西的明显写法。 */
const INSTALL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(winget|choco|scoop)\s+install\b/i, 'winget / choco / scoop install'],
  [/\bnpm\s+(install|i|add)\b[^\n;|&]*\s(-g|--global)\b/i, 'npm install -g'],
  [/\b(pnpm|yarn)\s+(add|install)\b[^\n;|&]*\s(-g|--global)\b|\byarn\s+global\s+add\b/i, '全局安装 npm 包'],
  [/\bdotnet\s+(tool\s+install\b[^\n;|&]*\s(-g|--global)\b|workload\s+install\b|new\s+install\b)/i, 'dotnet 全局工具 / workload'],
  [/\b(pip|pip3)\s+install\b(?![^\n;|&]*\s(-t|--target|--prefix)\b)/i, 'pip install（装进 Python 全局环境）'],
  [/\bInstall-(Module|Package|Script)\b/i, 'Install-Module / Install-Package'],
  [/\bmsiexec\b|\.msi\b[^\n]*\/(i|package)\b|\bsetup\.exe\b|\binstaller\.exe\b/i, '运行安装程序'],
  [/\bcargo\s+install\b|\bgo\s+install\b|\bgem\s+install\b|\brustup\b/i, '全局安装工具链'],
]

/** 老办法：把整段文字照上面两张表查。查到了返回拒绝的话。 */
function byText(text: string): string | undefined {
  for (const [re, label] of COMMAND_PATTERNS) if (re.test(text)) return `命令里出现了不允许的写法：${label}`
  for (const [re, label] of INSTALL_PATTERNS) if (re.test(text)) return `不要往电脑上安装东西（${label}）。可以直接用已经装好的工具；确实缺环境，就用 thread_ask_user 请用户自己装好再告诉你，用户同意了也不由你来装`
  return undefined
}

type GitRule = (args: string[]) => boolean
const anyArgs: GitRule = () => true
const flags = (args: string[]) => args.filter(w => w.startsWith('-'))
/** git branch 里“只列出来”的开关：带了其中一个，后面的名字才是筛选条件，不是要新建的分支。 */
const LISTING = /^--(?:list|contains|no-contains|merged|no-merged|points-at)$/
/** git config 只读的开关。 */
const CONFIG_READS = /^(?:--get|--get-all|--get-regexp|--list|-l|--global|--system|--local|--worktree|--show-origin|--show-scope|--name-only|--null|-z|--bool|--int|--path|--type=\w+)$/
/** 配置项名字的样子：节.名字。光一个词的（edit、list、set……）在新版 git 里是子命令，edit 会打开编辑器。 */
const CONFIG_KEY = /^[A-Za-z0-9][\w-]*\.\S+$/
/**
 * git 的哪些写法确定没事。只收两种：只看不改的；只动副本里的文件和暂存区的（和老办法本来就放行的 git restore 是一回事）。
 * 切分支、push、改引用、改配置、增删工作区都不在里面；没列出来的子命令、列出来但写法对不上的，一律照老办法查。
 * 用 Map 不用对象：git constructor 这种词不能碰巧查到东西。
 * config / branch / remote / worktree 这四条，guard-command.test.ts 里拿真的 git 把放行的写法都跑一遍，配置、引用、工作区一样都不能变。
 */
const GIT = new Map<string, GitRule>([
  ...['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'rev-list', 'shortlog', 'restore', 'add', 'rm', 'mv', 'commit'].map((sub): [string, GitRule] => [sub, anyArgs]),
  // -O 是“拿匹配到的文件去开一个程序”，能和别的短开关连着写（-nOnotepad）：一个横线开头、里面有 O 的都不认
  ['grep', a => !a.some(w => /^-[^-]*O/.test(w))],
  // 只认“从某个版本拿回几个文件”：checkout [版本] -- 文件…。不带 --、-- 后面没有文件、前面带开关的，都可能是切分支
  ['checkout', (a) => { const at = a.indexOf('--'); return (at === 0 || (at === 1 && !a[0].startsWith('-'))) && a.length > at + 1 }],
  ['branch', a => flags(a).every(w => LISTING.test(w) || /^(?:-[arv]+|--(?:all|remotes|verbose|show-current|color|no-color|sort=[\w:.()-]+|format=.*))$/s.test(w)) && (flags(a).length === a.length || a.some(w => LISTING.test(w)))],
  // 读配置：--list；--get 加一个名字（可再跟一个筛选值）；或者光一个名字。两个词不带 --get 是写。
  // 开关都得写在名字前面：名字后面的 git 不再当开关（config a.b set --get 是把 a.b 改成 set）。名字要是 节.名字 的样子
  ['config', (a) => {
    const at = a.findIndex(w => !w.startsWith('-')), lead = at < 0 ? a : a.slice(0, at), names = at < 0 ? [] : a.slice(at)
    const has = (re: RegExp) => lead.some(w => re.test(w))
    if (!lead.every(w => CONFIG_READS.test(w)) || names.some(w => w.startsWith('-'))) return false
    if (has(/^(?:--list|-l)$/)) return !names.length
    if (has(/^--get-regexp$/)) return names.length === 1 || names.length === 2
    return (has(/^--get(?:-all)?$/) ? names.length === 1 || names.length === 2 : names.length === 1) && CONFIG_KEY.test(names[0])
  }],
  ['remote', a => a.every(w => w === '-v' || w === '--verbose') || ((a[0] === 'show' || a[0] === 'get-url') && flags(a).every(w => w === '-n' || w === '--push' || w === '--all'))],
  ['worktree', a => a[0] === 'list' && a.slice(1).every(w => /^(?:--porcelain|-v|--verbose|-z)$/.test(w))],
])
/** 会往别处写文件、或者拿参数当程序去跑的开关：--output、--open-files-in-pager（git 认它的缩写 --op）、--ext-diff、-O 开头的。 */
const GIT_NEVER = /^(?:--out|--op|--ext|-O)/

/** git 后面这些词是不是一种确定没事的写法。子命令前面带了别的开关（-C、-c、--git-dir……）的不认，只让 --no-pager 过。 */
function gitFine(args: string[]): boolean {
  const [sub, ...rest] = args[0] === '--no-pager' ? args.slice(1) : args
  const rule = sub === undefined ? undefined : GIT.get(sub)
  return rule !== undefined && !rest.some(w => GIT_NEVER.test(w)) && rule(rest)
}

/** 看一眼磁盘上这个名字在不在、是文件还是文件夹。不跟着链接走：联接、符号链接既不算文件也不算文件夹。 */
type Look = (path: string) => { isFile(): boolean; isDirectory(): boolean } | undefined
/** 一条命令最多看这么多次磁盘，再多就算拿不准：守门是在每次调用工具之前同步跑的，不能让命令里写的路径拖住它。 */
const LOOKS = 12
/** 副本往下最多认这么多级。 */
const DEEPEST = 8

/** 命令在哪跑：哪种 shell、副本在哪、会话目录、工具的 workdir 参数（原样，可能不是字符串）。look 只有测试会换掉，用来数看了几次磁盘。 */
interface Place { shell: Shell; root: string; cwd: string; workdir?: unknown; win32: boolean; look?: Look }
/**
 * 判一条命令的时候带着的：
 *  untouched = 前面每一段都认得（那样目录没换过、环境变量没改过）；
 *  plainGit = 前面没有哪一段动过 git 本身（见 MEDDLES）；
 *  looks = 磁盘还能看几次、看过的记着。
 */
type Judging = Place & { untouched: boolean; plainGit: boolean; looks: { left: number; seen: Map<string, Found> } }
/** 磁盘上一个名字看下来是什么：文件、文件夹、别的（链接之类）、没有。 */
type Found = 'file' | 'folder' | 'other' | 'none'
/**
 * 不认得的一段里有这些字样，就说不准后面的 git 还是不是原来的意思：提到 git（起别名、定义同名函数、GIT_DIR / GIT_EXTERNAL_DIFF 这类变量），
 * 或者动环境变量（PowerShell 的 env:、[Environment]，bash 的 export / declare / 开头的 名字=值；PATH、HOME 一改，跑的 git、读的配置都可能换掉）。
 * 只看字面，宁可多算。
 */
const MEDDLES = /git|env:|Environment|\b(?:export|declare|typeset)\b|^[A-Za-z_]\w*\+?=/i
/** 这一段本身就是一条 git 命令（不管认不认得它的写法）：它动不了 git 本身。 */
const GIT_ITSELF = /^(?:&[ \t]*)?["']?git(?:\.exe)?["']?(?:[ \t]|$)/i

/** 带盘符或 \\ 开头的才算写全了；\foo、C:foo 这种跟着当前盘走，说不准。 */
const fullPath = (p: string, win32: boolean): boolean => win32 ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(p) : p.startsWith('/')

/** 命令从哪个目录开始跑：工具的 workdir（相对的接在会话目录后面），没给就是会话目录。说不准就没有。 */
function startDir({ cwd, workdir: dir, win32 }: Place): string | undefined {
  if (dir === undefined || dir === '') return fullPath(cwd, win32) ? cwd : undefined
  if (typeof dir !== 'string' || dir.startsWith('~')) return undefined
  if (fullPath(dir, win32)) return dir
  return fullPath(cwd, win32) && !isAbsolute(dir) && !/^[a-z]:/i.test(dir) ? resolve(cwd, dir) : undefined
}

/**
 * 命令里写的一个路径，光看字面是不是落在副本里。是就返回它在副本下面的那几级名字，不是、说不准都返回 undefined。
 * 不碰磁盘。网络路径（\\机器\共享）、设备路径（\\?\、\\.\）字面上就不在副本里；设备名（CON、NUL……）说不准；
 * 相对路径要知道命令从哪个目录开始跑。
 */
function below(path: string, at: Place): string[] | undefined {
  if (!path) return undefined
  const base = fullPath(path, at.win32) ? '' : /^[\\/]/.test(path) || /^[^\\/]*:/.test(path) ? undefined : startDir(at)
  if (base === undefined) return undefined
  const full = join(base, path)
  if (!inside(at.root, full, at.win32)) return undefined
  const names = relative(at.win32 ? at.root.toLowerCase() : at.root, at.win32 ? full.toLowerCase() : full).split(/[\\/]/).filter(Boolean)
  return names.some(n => /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$)/i.test(n)) ? undefined : names
}

/**
 * 副本里的这个程序现在确实在，从副本往下一路都是真文件夹（联接、符号链接不算），而且是一个没有自带 pip 配置的虚拟环境：
 * 它所在的文件夹（Scripts 或 bin）的上一级有 pyvenv.cfg，没有 pip.ini / pip.conf（那里面可以写“装到别处去”，守门不读它）。
 * 看磁盘的次数算在这条命令的额度里。
 */
function reallyThere(names: string[], at: Judging): boolean {
  if (names.length < 2 || names.length > DEEPEST) return false
  const look: Look = at.look ?? (path => lstatSync(path, { throwIfNoEntry: false }))
  /** 这个名字是什么。一个名字看一次，看过的不再看；额度用完了说不出来（undefined），看的时候出错算“别的” */
  const what = (path: string): Found | undefined => {
    let known = at.looks.seen.get(path)
    if (known === undefined && at.looks.left-- > 0) {
      try { const found = look(path); known = !found ? 'none' : found.isFile() ? 'file' : found.isDirectory() ? 'folder' : 'other' } catch { known = 'other' }
      at.looks.seen.set(path, known)
    }
    return known
  }
  let dir = at.win32 ? at.root.toLowerCase() : at.root, env = dir
  for (const name of names.slice(0, -1)) { env = dir; dir = join(dir, name); if (what(dir) !== 'folder') return false }
  const file = join(dir, names[names.length - 1])
  // Windows 上写 pip 跑的是 pip.exe；bash 还能直接跑没有后缀的脚本
  const there = !at.win32 || /\.exe$/i.test(file) ? what(file) === 'file' : (at.shell === 'bash' && what(file) === 'file') || what(file + '.exe') === 'file'
  return there && what(join(env, 'pyvenv.cfg')) === 'file' && what(join(env, at.win32 ? 'pip.ini' : 'pip.conf')) === 'none'
}

/** pip install 不带值的开关：不改装到哪、不往别处写。 */
const PIP_FLAG = /^(?:-[qvUI]+|--(?:upgrade|force-reinstall|ignore-installed|no-deps|pre|dry-run|no-cache-dir|disable-pip-version-check|quiet|verbose|no-input|no-color|prefer-binary|require-hashes|no-build-isolation|use-pep517|no-use-pep517|check-build-dependencies|ignore-requires-python|no-warn-script-location|no-warn-conflicts|compile|no-compile|no-index|isolated|require-virtualenv|no-clean|no-python-version-warning|break-system-packages))$/
/** 带一个值、值不是路径的：从哪个源下、超时几秒、已经有了怎么办…… */
const PIP_VALUE = /^(?:-i|--(?:index-url|extra-index-url|trusted-host|proxy|timeout|retries|upgrade-strategy|progress-bar|only-binary|no-binary|platform|python-version|implementation|abi|use-feature|use-deprecated|root-user-action|keyring-provider))$/
/** 带一个路径的：要读的清单、可编辑安装的目录、日志、报告、缓存、源码放哪。路径要在副本里。 */
const PIP_PATH = /^(?:-r|-c|-e|-f|--(?:requirement|constraint|editable|find-links|src|log|report|cache-dir))$/
/** 包名（可带 [附加项] 和版本要求）。网址、git+…、带 @ 的都不是。 */
const PIP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?(?:(?:===|==|~=|!=|<=|>=|<|>)[A-Za-z0-9.*+!_-]+(?:,(?:===|==|~=|!=|<=|>=|<|>)[A-Za-z0-9.*+!_-]+)*)?$/

/**
 * pip install 后面这些词是不是都认得、都不往副本外面去。一个开关一个开关地认，认不得的（--target、--prefix、--root、--user、
 * --python、--build、--download、--install-option、以后新加的……）一律说不准。
 */
function pipArgsFine(args: string[], at: Place): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i], eq = word.startsWith('--') ? word.indexOf('=') : -1, name = eq < 0 ? word : word.slice(0, eq)
    /** 这个开关的值：写在 = 后面，或者是下一个词 */
    const value = () => eq < 0 ? args[++i] : word.slice(eq + 1)
    if (!word.startsWith('-')) { if (!PIP_NAME.test(word) && !(/^\.|[\\/]/.test(word) && below(word, at))) return false }
    else if (PIP_FLAG.test(word)) continue
    else if (name === '--exists-action') { if (!/^[siwba]$/.test(value() ?? '')) return false }
    else if (PIP_VALUE.test(name)) { const v = value(); if (!v || v.startsWith('-')) return false }
    else if (PIP_PATH.test(name)) { if (!below(value() ?? '', at)) return false }
    else return false
  }
  return true
}

/**
 * pip 装东西：pip 或 python 本身就是副本里一个虚拟环境的，装的才确定落在副本里；返回 install 起的那些词。
 * 光写 pip、python 的（哪怕先激活了环境）说不准是哪一个，照老办法拦。
 * 前面要每一段都认得才算数（untouched）：不然目录可能换过、PIP_TARGET 这类环境变量可能改过、那个 pip 可能是刚造出来的。
 * 检查的时候那个 pip 得已经在磁盘上：先建环境、再装东西写在一条命令里的，说不准，分两次跑。
 */
function localInstall(words: string[], at: Judging): string[] | undefined {
  const [program] = words, file = program.split(/[\\/]/).pop() ?? ''
  if (!at.untouched || file === program) return undefined
  const rest = /^pip(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(file) ? words.slice(1) : /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(file) && words[1] === '-m' && words[2] === 'pip' ? words.slice(3) : undefined
  if (rest?.[0] !== 'install' || !pipArgsFine(rest.slice(1), at)) return undefined
  const names = below(program, at)
  return names && reallyThere(names, at) ? rest : undefined
}

/** 这一段（已经拆成词）是不是确定没事的写法。是就返回程序名后面的词，不是返回 undefined。 */
function understood(words: string[], at: Judging): string[] | undefined {
  const program = at.shell === 'pwsh' ? words[0].toLowerCase() : words[0]
  if (program === 'git' || program === 'git.exe') return at.plainGit && gitFine(words.slice(1)) ? words.slice(1) : undefined
  return localInstall(words, at)
}

/** 只筛、只数、只排版的命令：不会把接进来的东西当命令跑，也不往文件里写。 */
const SIFTERS: Record<Shell, Set<string>> = {
  pwsh: new Set(['select-object', 'select', 'select-string', 'sls', 'sort-object', 'measure-object', 'measure', 'out-string', 'out-null', 'out-host', 'format-table', 'ft', 'format-list', 'fl', 'findstr', 'head', 'tail', 'grep', 'wc']),
  bash: new Set(['head', 'tail', 'grep', 'wc']),
}
/** 这一段是不是上面那种命令。带 -OutVariable 的不算：那是把接进来的东西存进变量，之后还能拿去跑。 */
function sifts(part: Part | undefined, shell: Shell): boolean {
  const words = part?.words
  return words !== undefined && SIFTERS[shell].has(shell === 'pwsh' ? words[0].toLowerCase() : words[0]) && !words.some(w => /^-(?:ov|outv)/i.test(w))
}

/** 抹掉一段以后垫的字：不是空白、不是字母、不是分隔符，上面两张表里哪一条都用不上它。 */
const BLANK = '\u0000'
/** 比这长的多半是整段脚本：不拆，照老办法查（守门每次调用工具都要跑，不能慢）。 */
const LONGEST = 10_000
let oddSplit = false

/**
 * 这条命令该不该拦；该拦就返回拒绝的话。
 * 不变的规矩：拆开来看只用来放行“老办法误拦的”，而且只在确实看懂那一段的时候。
 * 老办法放行的照旧放行；看不懂的、拆的时候出错的，一律照老办法整段查，绝不比老办法松。
 * 做法：把看懂了、确定没事的那几段从命令里抹掉，剩下的原样再照老办法查一遍。
 * 看懂的那一段，参数自己又能拼出一条老办法会拦的命令（提交说明里写着 git push 之类），也不算看懂。
 * 认定 git 就是 git：同一条命令里前面有一段像是把它换成了别的（别名、函数、环境变量、PATH），后面的 git 就不算看懂。
 * 只有认 pip 在不在副本里的时候会看磁盘，一条命令最多看 LOOKS 次，而且只看字面上已经在副本里的路径。
 * split 只有测试会换掉，用来考“拆的那一步出错、乱给结果时退回老办法”。
 */
export function refusedCommand(command: string, at: Place, split: typeof splitCommand = splitCommand): string | undefined {
  if (!byText(command)) return undefined
  let rest = ''
  try {
    const parts = (command.length > LONGEST ? undefined : split(command, at.shell)) ?? []
    // 第一遍：哪几段看懂了。参数自己又拼得出一条老办法会拦的命令的，不算
    const judging: Judging = { ...at, untouched: true, plainGit: true, looks: { left: LOOKS, seen: new Map() } }
    let from = 0
    const fine = parts.map((part) => {
      if (part.start < from || part.end < part.start || part.end > command.length) throw new Error('拆出来的段落位置不对')
      from = part.end
      const args = part.words?.length ? understood(part.words, judging) : undefined
      const ok = args !== undefined && !byText(args.join(' '))
      if (!ok) judging.untouched = false
      // 不认得的那一段：是不是动了 git 本身。git fetch 这样的不算
      const text = command.slice(part.start, part.end)
      if (!ok && !GIT_ITSELF.test(text) && MEDDLES.test(text)) judging.plainGit = false
      return ok
    })
    // 第二遍，从后往前：它的输出只能直接出来，或者经过只筛只数的命令再出来；用 | 接进别的程序的，不算看懂
    const keep: boolean[] = []
    for (let i = parts.length - 1, out = true; i >= 0; i--) {
      out = !parts[i].piped || (out && (fine[i + 1] || sifts(parts[i + 1], at.shell)))
      keep[i] = fine[i] && out
    }
    from = 0
    parts.forEach((part, i) => { if (keep[i]) { rest += command.slice(from, part.start) + BLANK; from = part.end } })
    rest += command.slice(from)
  } catch (error) {
    if (!oddSplit) { oddSplit = true; log.warn('写入守门', '拆命令时出错，这条照老办法整段查', error, { 命令: command.slice(0, 500) }) }
    rest = command
  }
  return byText(rest)
}

function normalizeForSearch(text: string): string {
  return text.replace(/\\\\/g, '\\').replace(/\//g, '\\').toLowerCase()
}

export interface GuardInput {
  toolName: string
  args: Record<string, unknown>
  /** Current working directory of the calling agent. */
  cwd: string
  win32?: boolean
}

export function decideForThread(t: ThreadRecord | undefined, project: ThreadProject | undefined, input: GuardInput, isolation: boolean): GuardDecision {
  const win32 = input.win32 ?? process.platform === 'win32'
  const name = input.toolName
  if (/^(set_)?working_directory$|worktree/.test(name)) return deny(`分支不能用 ${name} 把自己切出副本`)
  if (/^cua(_|$)/.test(name)) return deny('分支不能操作电脑桌面：那样改东西绕过了沙箱，也没有备份')
  if (!isolation) return ALLOW
  const writes = name === 'write' || name === 'edit' || name === 'apply_patch'
  const shell = name === 'pwsh' || name === 'bash'
  // MCP 之类的外部工具不在沙箱里：参数里带着项目文件夹、下载文件夹路径的一律不放行
  if (!writes && !shell) return outsideTool(project, input) ?? ALLOW
  if (!t || !project) return deny('认不出这个分支（没有登记），一律拒绝写入')
  if (!t.worktreePath) return deny('这个分支的副本还没建好，暂时不能写入')
  if (name === 'apply_patch') return deny('分支不提供 apply_patch，请用 write / edit')
  if (writes) {
    const raw = typeof input.args.file_path === 'string' ? input.args.file_path : ''
    if (!raw) return deny('缺少 file_path')
    const target = realish(isAbsolute(raw) && !/^[\\/](?![\\/])/.test(raw) ? raw : /^[\\/]/.test(raw) ? resolve(input.cwd, raw) : join(input.cwd, raw)) // 没写盘符、以斜杠开头的，DSH 按工作文件夹在哪个盘算
    const root = realish(t.worktreePath)
    if (inside(root, target, win32)) {
      if (inside(join(root, '.git'), target, win32)) return deny('不能写副本里的 .git')
      if (t.kind === 'research') return deny('这个分支只调查、不改文件：查清楚后用 thread_report 交结论')
      const banned = protectedHit(relative(root, target), project.protectedPaths, releasedPaths(t))
      if (banned) return deny(`用户说了不许动 ${banned}。换个办法；非动不可就用 thread_ask_user 问用户`)
      return ALLOW
    }
    // “直接改项目”也不例外：分支只写自己的副本，写回由本包出包后自动检查、备份再写
    return deny(`只能写自己的副本 ${t.worktreePath}，不能写 ${raw}`)
  }
  // shell
  const command = typeof input.args.command === 'string' ? input.args.command : ''
  const refused = refusedCommand(command, { shell: name === 'pwsh' ? 'pwsh' : 'bash', root: t.worktreePath, cwd: input.cwd, workdir: input.args.workdir, win32 })
  if (refused) return deny(refused)
  // 工作仓库在项目文件夹里面（.tercet-dsh\work）：先去掉工作仓库的路径，再查项目文件夹的路径
  let text = normalizeForSearch(command)
  if (project.workRepo) text = text.split(normalizeForSearch(project.workRepo)).join('<work>')
  for (const [label, path] of [['项目文件夹', project.liveFolder], ['下载文件夹', project.downloadsDir]] as const) {
    if (path && touches(text, path)) return deny(`命令里出现了${label}的路径（${path}），分支不能碰它`)
  }
  return ALLOW
}

/** 帮手照它那个分支的规矩判；拦下来的，话要换成它做得到的：叫它去用分支的工具（thread_…，它没有）的那半句去掉，办不了的都交回给分支。 */
export function forKid(decision: GuardDecision): GuardDecision {
  return decision.kind === 'allow' ? decision : { kind: 'deny', reason: `${decision.reason.replace(/[；。：][^；。：]*用 thread_\w+[^；。]*/g, '')}。你是分支派出来的帮手，问不了用户、也交付不了：不要换个写法再试，把卡在哪写进最后的回答，交给派你的分支来办` }
}

/** 文字里有没有出现这个文件夹（或它里面的东西）。D:\\p 不算 D:\\pp。 */
function touches(text: string, folder: string): boolean {
  const want = normalizeForSearch(folder).replace(/[\\/]+$/, ''), bare = /[\\/]$/.test(folder.trim())
  for (let at = text.indexOf(want); want && at >= 0; at = text.indexOf(want, at + 1)) {
    const after = text[at + want.length]
    if (bare || after === undefined || /[\\/"'`\s,;:)\]}|&<>*]/.test(after)) return true
  }
  return false
}

/** 外部工具（mcp__…）碰到用户的文件夹：那里没有备份、没有确认，也查不了“不许动的文件”。 */
function outsideTool(project: ThreadProject | undefined, input: GuardInput): GuardDecision | undefined {
  if (!project || !/^mcp__/.test(input.toolName)) return undefined
  const text = normalizeForSearch(JSON.stringify(input.args ?? {}).replace(/\\\\/g, '\\')).split(normalizeForSearch(project.workRepo || '\u0000')).join('<work>')
  for (const [label, path] of [['项目文件夹', project.liveFolder], ['下载文件夹', project.downloadsDir]] as const) {
    if (path && touches(text, path)) return deny(`${input.toolName} 要碰${label}（${path}），不放行：项目文件只能由用户点“写回到项目”来改`)
  }
  return undefined
}

export function decideForCoordinator(input: GuardInput, project?: ThreadProject): GuardDecision {
  if (/^(set_)?working_directory$|worktree/.test(input.toolName)) {
    return deny(`协调者不能用 ${input.toolName}`)
  }
  if (/^cua(_|$)/.test(input.toolName)) return deny('中控不亲自动手：操作电脑桌面绕过了确认和备份。要用这个功能，请用户开一个普通的新会话')
  if (/^schedule_(create|edit)$/.test(input.toolName) && /^new/.test(String(input.args?.target ?? ''))) return deny('项目里的定时任务要把 target 设成 this_session：另开的对话在项目里不会干活')
  const outside = outsideTool(project, input)
  if (outside) return outside
  return ALLOW
}
