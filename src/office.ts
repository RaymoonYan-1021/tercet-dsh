/**
 * 分支和它派出去的帮手，不许为了“写文档”去启动 Office、加载 office 技能、用脚本生成文件。只写提示词不够，程序也要拦；
 * 用户自己点名要打开这些软件时除外。
 *
 * 规矩只写在这一个文件，接在 index.ts 的 tools/pre-execute 上（排在 guard.ts 前面：同样是装 python-docx，那边会叫它去请用户装）。
 *  - 拦什么：officeUse，只看这次调用本身，看不准的不拦。它不是安全边界，是把常走的那几条路堵上；看漏了没有危险，误拦了会耽误正经活；
 *  - 什么时候不拦：用户自己的话里点了名（namedIn，名单只有 NAMES 一份）；这个项目的代码本来就在做这类文件（Folder）；
 *  - 拦下时说什么：USE_DOC，写死的一句。
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { clausesOf, QUOTED, type Clause } from './consent.js'
import { visitedUrl } from './kid-status.js'
import { log } from './log.js'
import { humanMessages, saidIn, voidedIn, type ThreadsService } from './service.js'
import { splitCommand, type Shell } from './shell.js'
import type { HostSession, ThreadRecord } from './types.js'
import { ADD_CHART, EDIT_IN_PLACE, IMAGE_DOC, INSERT_DOC, isInside, NEW_DOC, OUTLINE_DOC, REPLACE_DOC, SECTION_DOC, SET_CHART } from './util.js'

/** 拦下时说的，每次都是这一句。不念用户的话。 */
export const USE_DOC = `tercet-dsh 写入守门：没做。写文档、整理内容，不要启动 Office、WPS、LibreOffice、记事本，不要打开电脑上的浏览器，不要用脚本生成或改文件，也不要起本地网页看版式。写文档用 ${NEW_DOC}，改已有的那一份用 ${REPLACE_DOC} 或 ${INSERT_DOC}：正文只写 Markdown，版式不用你管，工具失败了重试一次，还不行就把原因告诉用户，不要改用别的软件。用户点了名要 Word、Excel、PPT 或 PDF，才做那种文件。读一份现成的，可以用脚本只读不存。拦下的这一步，不要换个写法再试`

/** 已经有文档了，又去做网页来代替时说的。最后一句是给另一种情形留的路：他要的真是另一样东西，问一句，他点了头（卡片上点的也算）就放行。 */
export const KEEP_DOC = `tercet-dsh 写入守门：没做。${EDIT_IN_PLACE}。他要的要是另一样东西、不是改这份文档，用 thread_ask_user 问他一句，选项里写明“做成网页”。拦下的这一步，不要换个写法再试`

/** 哪一样：Word、表格、幻灯片、PDF、记事本和写字板、说不出是哪一样的整套（office 技能、WPS、LibreOffice）、打开浏览器（电脑上的，或者去看本地网页）、做成网页。 */
export type Kind = 'word' | 'sheet' | 'slides' | 'pdf' | 'note' | 'suite' | 'browser' | 'web'

// ---------- 用户点了名没有 ----------
// 只认名字出没出现，不猜他是不是想要。例外只有一种：一句话紧挨着名字说不要（“不要用 Word”“Word 就不用了”“怎么又用 Word”）。
// “紧挨着”是中间只有 FILL 里的字：“不要太长的 Word”不算说不要。认不出的一律当点了名。

/** 一张名单，和照它拼出来的几条规则。 */
interface Names { kinds: string[]; any: RegExp; alone: RegExp }
type Row = readonly [kind: string, names: string]
/** 点名的名单，只此一份。照小写、半角比；英文名前后不能还连着字母数字（password、word-wrap、break-word 不算）。 */
const LATIN: readonly Row[] = [
  ['word', 'word|docx|docm|dotx|(?<=\\.)doc'], ['sheet', 'excel|xlsx|xlsm|xls'], ['slides', 'powerpoint|pptx|ppt'], ['pdf', 'pdf'],
  ['note', 'notepad|wordpad'], ['suite', 'office|libreoffice|openoffice|wps'], ['browser', 'browser|chrome|msedge|edge|firefox'], ['web', 'html?|h5|css|web|webpage|website'],
]
const CHINESE: readonly Row[] = [['slides', '幻灯片|演示文稿'], ['note', '记事本|写字板'], ['browser', '浏览器'], ['web', '网页|网站|页面|站点|官网|前端|界面|小工具|小程序|小游戏']]
/** 文档工具（docs.ts）放宽用的另一张：他这一句里明说了要另写一份的（copy）、整篇都要改的（whole）。只用来放行，认不出的照旧退回去改原来那份。 */
const REWRITES: readonly Row[] = [['copy', '另外?再?[写做存起出弄来]|另外?一份|新的一份|新写|新建|再[写做来出]一|重新[写做]一份|复制|单独|备份|翻译'], ['whole', '全文|整篇|全篇|通篇|整份|全部|重写|重新写']]
const namesOf = (latin: readonly Row[], chinese: readonly Row[]): Names => {
  const all = [...latin.map(([, n]) => `(?<![a-z0-9_]|[a-z]-)(${n})(?![a-z0-9_]|-[a-z])`), ...chinese.map(([, n]) => `(${n})`)].join('|')
  return { kinds: [...latin, ...chinese].map(([kind]) => kind), any: new RegExp(all, 'g'), alone: new RegExp(`^(?:${all}|${TAIL})+$`) }
}

/** “不要”和名字之间可以夹着的字。夹了别的，就不是在说不要它。最多 12 样：这些字能有几种拆法，不设上限，遇到很长的一串会卡住。 */
const FILL = '(?:再|又|还|也|都|去|来|给|我|你|您|它|他|把|帮|使?用|拿|[做弄整写搞转改变换存排]成?|重新?|另外?|生成|输出|导出|保存|交|发|出|启动|打?开|运行|跑|调用?|加载|安?装|碰|动|让|叫|要|任何|什么|[这那][种个]|一?[份个]|成|到|在|电脑上|本[地机]|微软|microsoft|ms|他妈|你妈|妈|逼|的|了|\\.|\\s){0,12}'
const NO_BEFORE = new RegExp(`(?:不(?:要|用|许|准|需要|想要|做)|(?<![特分区级类个性识辨告差鉴])别(?![的人处])|勿|甭|禁止|无需|没有?(?:让|叫|说|要)|谁(?:他妈的?)?(?:让|叫|要)|(?:怎么|为什么|为啥|干嘛)又是?)${FILL}$`)
/** 跟在名字后面、还是在说这样东西的字。 */
const TAIL = '(?:文档|文件|格式|版本?|[这那]种|之类|什么的|软件|的|\\s)'
const NO_AFTER = new RegExp(`^(?:${TAIL}|就|都|也|我)*(?:不要|不用|不需要|别|免了|算了)${FILL}[啊吧哈呢呀嘛]*$`)
/** 几个名字并排（Word、WPS 或者记事本），是一起说的。 */
const JOINED = new RegExp(`^(?:${TAIL}|[、/,]|和|或者?|跟|与|以?及|还有)*$`)
/** “要不要、能不能、是不是”是在问，“怎么不、为什么不”是在催，都不是在说不要。 */
const ASKING = /(.)不\1|(?:怎么|为什么|为啥|干嘛)还?不/g

const NAMES = namesOf(LATIN, CHINESE), REWRITE = namesOf([], REWRITES)
/** 去掉末尾的标点、空白。 */
const trimmed = (text: string): string => text.replace(/[\s\p{P}]+$/u, '')

/**
 * 他这一条消息里点了哪几样的名（true），又说了不要哪几样（false）；没提到的没有。同一条里两样都有的，算点了名：“给我 docx，别用 Word 打开”。
 * 给的是 clausesOf 切好的半句，引用来的行、代码块里的已经不在里面。引号里的不算，除非引号里就是这个名字（给我一份“Word”）。
 */
export const namedIn = (clauses: readonly Clause[]): Map<Kind, boolean> => said(clauses, NAMES) as Map<Kind, boolean>
/** 他这一条里有没有说要另写一份（copy）；要整篇都改（whole），要另写一份的也算。 */
export const rewrites = (clauses: readonly Clause[], what: 'copy' | 'whole'): boolean => { const got = said(clauses, REWRITE); return got.get('copy') === true || (what === 'whole' && got.get('whole') === true) }
function said(clauses: readonly Clause[], names: Names): Map<string, boolean> {
  const out = new Map<string, boolean>()
  let before: boolean | undefined // 上一个半句最后说的那几样要不要；这半句只有名字时接着它算（不要 Word，WPS，记事本）
  for (const { raw } of clauses) {
    const text = raw.replace(QUOTED, (q) => { const inner = q.slice(1, -1).normalize('NFKC').toLowerCase().trim(); return names.alone.test(inner) ? ` ${inner} ` : '◇' })
      .normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(ASKING, '◇')
    const hits = [...text.matchAll(names.any)].map(m => ({ from: m.index, to: m.index + m[0].length, kind: names.kinds[m.slice(1).findIndex(Boolean)]! }))
    let last: boolean | undefined
    for (let i = 0; i < hits.length;) {
      let j = i
      while (hits[j + 1] && JOINED.test(text.slice(hits[j]!.to, hits[j + 1]!.from))) j++
      const lead = text.slice(i ? hits[i - 1]!.to : 0, hits[i]!.from), rest = text.slice(hits[j]!.to, hits[j + 1]?.from)
      last = before !== undefined && !i && j === hits.length - 1 && JOINED.test(trimmed(lead)) && JOINED.test(trimmed(rest)) ? before : !NO_BEFORE.test(lead) && !NO_AFTER.test(trimmed(rest))
      for (const { kind } of hits.slice(i, j + 1)) out.set(kind, out.get(kind) || last)
      i = j + 1
    }
    before = /[,，]\s*$/.test(raw) ? last : undefined
  }
  return out
}

/**
 * 从开工到现在他说过的话加起来，这一样现在让不让做：点过名的就让，哪一样都行（要 PDF 的，先做成 Word 再转也是一种做法）；
 * 例外是他最后提到这一样时说的是不要。只点了记事本、浏览器、网页的，只算那一样，不算点了 Office 的名；做成网页，要点了网页的名才行。
 */
export function released(kind: Kind, messages: ReadonlyArray<ReadonlyMap<Kind, boolean>>): boolean {
  const now = new Map(messages.flatMap(m => [...m]))
  return now.get(kind) !== false && [...now].some(([k, yes]) => yes && (k === kind || (kind !== 'web' && k !== 'note' && k !== 'browser' && k !== 'web')))
}
/** 打开电脑上的浏览器让不让：要点了浏览器、网页的名才行，点了 Word 不算（做一份 Word 用不着开浏览器）。最后一次提到浏览器时说的是不要，就是不让。 */
export function browserAsked(messages: ReadonlyArray<ReadonlyMap<Kind, boolean>>): boolean { const now = new Map(messages.flatMap(m => [...m])); return now.get('browser') ?? now.get('web') === true }

// ---------- 这个项目的代码是不是本来就在做这类文件 ----------

/** 依赖清单。用户的项目文件夹里有它，就是一个写代码的项目。 */
const MANIFEST = /^(?:package\.json|requirements[\w.-]*\.txt|pyproject\.toml|pipfile|setup\.(?:py|cfg)|environment\.ya?ml|[^\\/]+\.(?:cs|fs|vb)proj)$/i
const READ_MAX = 512 * 1024
/** 读一个小文件；不在、太大、不是普通文件的都是空的。网络路径不碰。 */
function peek(file: string): string {
  if (/^[\\/]{2}/.test(file)) return ''
  try { const s = lstatSync(file); return s.isFile() && s.size <= READ_MAX ? readFileSync(file, 'utf8') : '' } catch { return '' }
}

/** 要拦之前才看的几样：项目是不是写代码的、清单里有没有这个库、同一个文件在用户的项目里本来是什么样。都只看，不写。 */
export class Folder {
  constructor(readonly copy: string, private readonly live: string) {}
  private manifests(root: string): string[] {
    const out: string[] = []
    let dirs = root ? [root] : [], left = 200
    for (let depth = 0; depth < 3; depth++) {
      const next: string[] = []
      for (const dir of dirs) {
        if (left-- <= 0) return out
        try {
          for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (e.isFile() && MANIFEST.test(e.name)) out.push(join(dir, e.name))
            else if (e.isDirectory() && !/^(?:\.|node_modules$|venv$|__pycache__$)/.test(e.name)) next.push(join(dir, e.name))
          }
        } catch { /* 读不了的当没有 */ }
      }
      dirs = next
    }
    return out
  }
  /** 用户那边的项目就是写代码的：看的是他的文件夹，分支写不进去，不会因为分支自己建了一个清单就变成是。 */
  readonly isCode = once(() => this.manifests(this.live).length > 0)
  /** 写代码的项目，而且副本里的清单写着这个库：它的代码本来就要用，或者正在给项目加这个功能。 */
  declares(lib: RegExp): boolean { return this.isCode() && this.manifests(this.copy).some(f => lib.test(peek(f))) }
  /** 用户的项目里同一个文件现在的内容；不在副本里的、那边没有的是空的。 */
  before(file: string): string { const own = this.twin(file); return own ? peek(own) : '' }
  /** 用户的项目里本来就有这份文件。 */
  has(file: string): boolean { const own = this.twin(file); try { return Boolean(own) && lstatSync(own).isFile() } catch { return false } }
  private twin(file: string): string {
    if (this.live && isInside(this.live, file)) return file // 给的就是用户那边的
    const rel = this.copy && this.live ? relative(this.copy, isAbsolute(file) ? file : resolve(this.copy, file)) : ''
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? join(this.live, rel) : ''
  }
}
function once<T>(read: () => T): () => T { let got: { value: T } | undefined; return () => (got ??= { value: read() }).value }

// ---------- 代码里是不是在做这类文件 ----------

/**
 * 一个库的写法。use：用上了它；makes：凭空新建一份；opens：打开现成的；saves：存盘；lib：在依赖清单里、装它的时候叫什么。
 * 没写 opens 的只会写、不会读，用上了就算。写了 opens、没写 makes 的，新建和打开的写法分不开，存盘才算。
 */
interface Lib { kind: Kind; use: RegExp; makes?: RegExp; opens?: RegExp; saves?: RegExp; lib: RegExp }
/** python 的 import：在一行开头，或者跟在 ; 和引号后面（python -c "import docx"）。 */
const py = (name: string): RegExp => new RegExp(`(?:^|[\\n;"'])[ \\t]*(?:from[ \\t]+(?:${name})(?:\\.\\w+)*[ \\t]+import\\b|import[ \\t]+(?:${name})\\b)`)
const js = (name: string): RegExp => new RegExp(`(?:\\brequire\\(|\\bfrom|\\bimport\\(?)\\s*["'](?:${name})["']`)
const named = (name: string): RegExp => new RegExp(`(?<![\\w-])(?:${name})(?![\\w-])`, 'i')
/** python 那几个库的存盘；存图片的不算。 */
const SAVE = /\.save\((?![^)\n]*\.(?:png|jpe?g|webp|gif|bmp)["'])/
const LIBS: readonly Lib[] = [
  { kind: 'word', use: py('docx'), makes: /\bDocument\(\s*\)/, opens: /\bDocument\(\s*[^)\s]/, saves: SAVE, lib: named('python-docx') },
  { kind: 'word', use: py('docxtpl|docx2pdf'), lib: named('docxtpl|docx2pdf') },
  { kind: 'word', use: js('docx|docxtemplater|html-to-docx|officegen'), lib: named('docx|docxtemplater|html-to-docx|officegen') },
  { kind: 'sheet', use: py('openpyxl'), makes: /\bWorkbook\(/, opens: /\bload_workbook\(/, saves: SAVE, lib: named('openpyxl') },
  { kind: 'sheet', use: /\.to_excel\(|\bExcelWriter\(/, lib: named('openpyxl|xlsxwriter') },
  { kind: 'sheet', use: py('xlsxwriter|xlwings'), lib: named('xlsxwriter|xlwings') },
  { kind: 'sheet', use: js('exceljs|xlsx|xlsx-js-style'), opens: /\bxlsx\.(?:readFile|read|load)/i, saves: /\bxlsx\.write/i, lib: named('exceljs|xlsx|xlsx-js-style') },
  { kind: 'slides', use: py('pptx'), makes: /\bPresentation\(\s*\)/, opens: /\bPresentation\(\s*[^)\s]/, saves: SAVE, lib: named('python-pptx') },
  { kind: 'slides', use: js('pptxgenjs'), lib: named('pptxgenjs') },
  { kind: 'pdf', use: py('reportlab|fpdf|weasyprint|pdfkit'), lib: named('reportlab|fpdf2?|weasyprint|pdfkit') },
  // 不用库，自己拿压缩包拼一份
  { kind: 'word', use: /^(?=[^]*\[Content_Types\]\.xml)(?=[^]*(?:writestr|ZipArchive|CreateEntry|CreateFromDirectory|zipSync|\.file\())/i, lib: /(?!)/ },
]
const OFFICE_FILE = '\\.(?:docx?|docm|xlsx?|xlsm|pptx?)'
const FILES_NAMED = new RegExp(`["']([^"'\\n]+${OFFICE_FILE})["']`, 'gi')

/** 自动化接口的名字，和真去开它的写法：两样都有才算。光查一下装没装（GetTypeFromProgID、读注册表）不算。 */
const PROG_ID = /\b(word|excel|powerpoint|kwps|wps|ket|et|kwpp|wpp)\.application\b|\bMicrosoft\.Office\.Interop\.(word|excel|powerpoint)\b/i
const COM_START = /\bNew-Object\b|\bCreateInstance\b|\bCreateObject\b|\bDispatch(?:Ex|WithEvents)?\s*\(|\bEnsureDispatch\b|\bGetActiveObject\b|\bnew\s+[\w.]*Application/i
const COM_KIND: Readonly<Record<string, Kind>> = { word: 'word', excel: 'sheet', powerpoint: 'slides' }
const COM_LIB = named('pywin32|pypiwin32|comtypes|winax|Microsoft\\.Office\\.Interop\\.\\w+')
function comUse(text: string): Kind | undefined {
  const m = PROG_ID.exec(text)
  return m && COM_START.test(text) ? COM_KIND[(m[1] ?? m[2])!.toLowerCase()] ?? 'suite' : undefined
}

const APPS: ReadonlyArray<readonly [Kind, string]> = [
  ['word', 'winword|docx2pdf'], ['sheet', 'excel'], ['slides', 'powerpnt'], ['note', 'notepad|wordpad|write(?=\\.exe)'],
  ['suite', 'soffice|libreoffice|swriter|lowriter|scalc|localc|simpress|loimpress|unoconv|wps|wpsoffice|ksolaunch|et(?=\\.exe)|wpp(?=\\.exe)'],
]
const APP = APPS.map(([, names]) => names).join('|')
const kindOfApp = (name: string): Kind => APPS.find(([, names]) => new RegExp(`^(?:${names.replace(/\(\?=[^)]*\)/g, '')})$`, 'i').test(name))?.[0] ?? 'suite'
const kindOfFile = (path: string): Kind => /\.do/i.test(path) ? 'word' : /\.xl/i.test(path) ? 'sheet' : 'slides'
/** 代码里去开程序的：subprocess.run(["soffice", …])、os.startfile("a.docx")。 */
const CODE_RUNS = new RegExp(`\\b(?:subprocess\\.\\w+|Popen|os\\.(?:system|startfile)|exec(?:File)?(?:Sync)?|spawn(?:Sync)?)\\s*\\(\\s*\\[?\\s*[rfbu]*["'\`](?:start[ \\t]+)?(?:[^"'\`\\n]*[\\\\/])?(${APP})(?:\\.exe|\\.com)?["'\`\\s]`, 'i')
/** LibreOffice 在后台转格式，不管它是怎么被叫起来的。 */
const converts = (text: string): boolean => /--convert-to\b/.test(text) && /--headless\b/.test(text)
const CODE_OPENS = new RegExp(`\\bstartfile\\([^\\n]*?(${OFFICE_FILE})["']`, 'i')

/**
 * 这段代码是不是在做、在改这类文件，或者去开 Office。是就说是哪一样。
 * 不算的：只读一份现成的（打开了、没存、也没新建）；改的是用户项目里本来就有的那一份；项目的依赖清单里写着这个库。
 */
function codeUse(code: string, folder: Folder): Kind | undefined {
  const com = comUse(code)
  if (com && !folder.declares(COM_LIB)) return com
  const app = CODE_RUNS.exec(code)?.[1], opened = CODE_OPENS.exec(code)?.[1]
  if (app) return kindOfApp(app)
  if (opened) return kindOfFile(opened)
  if (converts(code)) return 'suite'
  for (const l of LIBS) {
    if (!l.use.test(code)) continue
    const makes = l.makes?.test(code), opens = l.opens?.test(code)
    if (l.opens && !makes && !l.saves!.test(code) && (opens || !l.makes)) continue // 只读
    if (opens && !makes && [...code.matchAll(FILES_NAMED)].some(m => folder.has(m[1]!))) continue // 改他本来就有的那一份
    if (!folder.declares(l.lib)) return l.kind
  }
  return undefined
}

// ---------- 命令 ----------

/** 只看、只找、只提交的命令：里面写着什么都不会跑起来。输出接给了别的程序的不在此列。 */
const LOOKING = /^(?:git|rg|grep|findstr|select-string|sls|get-content|gc|cat|type|head|tail|less|echo|write-output|write-host|get-process|gps|ps|tasklist|stop-process|kill|taskkill|get-command|gcm|which|where(?:\.exe)?|test-path|get-item|gi|get-childitem|gci|ls|dir|find|fd|get-itemproperty|gp|reg|get-appxpackage|get-package|resolve-path|remove-item|rm|del|copy-item|cp|move-item|mv)$/i
/** 一条命令开头的地方。PowerShell 里 $x = 后面也是；带引号的在 PowerShell 里要有 & 才是去跑它，不然只是一句字符串。 */
const HERE: Readonly<Record<Shell, string>> = { pwsh: '(?:^|[\\n;|&(]|(?<!\\$)\\{|(?<=\\$[\\w:]+[ \\t]*)=)[ \\t]*(?:[&.][ \\t]*(?=["\'])|(?:&[ \\t]*)?(?=[^"\'\\s]))', bash: '(?:^|[\\n;|&(]|(?<!\\$)\\{|\\bthen\\b|\\bdo\\b)[ \\t]*' }
/** 一个程序或文件，后面到头了：带引号的里面可以有空格。前面可以带路径。 */
const TARGET = (what: string, before = '(?:', after = '[\\\\/])?'): string => `(?:["']${before}[^"'\\n]*${after}${what}["']|${before}[^\\s"'|;&<>()=,]*${after}${what})(?=$|[\\s;|&)},])`
const OPENER = '(?:start-process|saps|start|invoke-item|ii|explorer(?:\\.exe)?|cmd(?:\\.exe)?[ \\t]+/c(?:[ \\t]+start)?|cygstart|\\[(?:system\\.)?diagnostics\\.process\\]::start\\()[ \\t]*(?:(?:-(?:wait|passthru|nonewwindow|filepath|literalpath|path)|-(?:windowstyle|verb)[ \\t]+\\w+|/\\w+|"")[ \\t]+)*'
const runs = (target: string): Readonly<Record<Shell, RegExp>> => ({ pwsh: new RegExp(`${HERE.pwsh}(?:${OPENER})?${target}`, 'i'), bash: new RegExp(`${HERE.bash}(?:${OPENER})?${target}`, 'i') })
const RUNS_APP = runs(TARGET(`(${APP})(?:\\.exe|\\.com)?`))
const OPENS_FILE = runs(TARGET(`(${OFFICE_FILE})`, '', ''))
/** 上面两条里抓到的那个名字。 */
const caught = (m: RegExpExecArray | null): string | undefined => m?.slice(1).find(Boolean)
const PANDOC = /\bpandoc\b[^\n;|&]*?(?:[ \t](?:-o|--output)[= \t]*["']?[^"'\n;|&]*?\.(docx|pptx|pdf)\b|[ \t](?:-t|--to)[= \t]*(docx|pptx|pdf)\b)/i
const EXPORT_EXCEL = /\bExport-Excel\b/i
const PRINTS_PDF = /--print-to-pdf\b/i
/** 装库的命令，和 LIBS 里的名字一起用。 */
const INSTALLS = /\b(?:pip3?|npm|pnpm|yarn|bun|uv)(?:\.exe|\.cmd)?["']?[ \t]+(?:pip[ \t]+)?(?:install|i|add)\b([^\n;|&]*)/gi
const SCRIPT = 'py|pyw|js|mjs|cjs|ts|mts|ps1|vbs|wsf|bat|cmd|sh'
const INTERPRETER = '(?:python[\\d.]*|py|node|deno|bun|tsx|ts-node|cscript|wscript|powershell|pwsh|bash|sh)(?:\\.exe)?["\']?'
const RUNS_CODE = new RegExp(`(?:^|[\\s;|&"'\\\\/=(])${INTERPRETER}(?=\\s|$)`, 'i')
/** 跑一个脚本文件：交给解释器的，或者直接敲它的名字。 */
const RUNS_SCRIPT = new RegExp(`(?:(?:^|[\\s;|&"'\\\\/=(])${INTERPRETER}[ \\t][^\\n;|&]{0,300}?|(?:^|[\\n;|&({])[ \\t]*(?:[&.][ \\t]+|&)?)(?:"([^"\\n]+\\.(?:${SCRIPT}))"|'([^'\\n]+\\.(?:${SCRIPT}))'|([^\\s"'|;&<>()]+\\.(?:${SCRIPT})))(?=$|[\\s;|&)}])`, 'gi')
const SAVES_SCRIPT = new RegExp(`(?:\\b(?:set-content|out-file|add-content|writealltext|tee)\\b|>)[^\\n]*\\.(?:${SCRIPT})\\b|\\.(?:${SCRIPT})\\b[^\\n]*\\b(?:set-content|out-file|writealltext)\\b`, 'i')
/** cmd /c "…"、powershell -Command "…"：里面又是一条命令。 */
const INNER = /\b(?:cmd(?:\.exe)?[ \t]+\/c|(?:powershell|pwsh)(?:\.exe)?[ \t][^\n;|&"']*-c(?:ommand)?|(?:bash|sh)(?:\.exe)?[ \t]+-l?c)[ \t]+(?:"([^"\n]*)"|'([^'\n]*)')/gi
/** 起一个本地网页。 */
const SERVES = /-m['", \t]+http\.server\b|\b(?:http-server|live-server)\b|\bnpx[ \t]+(?:-y[ \t]+)?serve\b/i

/** 整段的文字（here-string、heredoc、带换行或带分隔符的引号）换成空引号：里面写着什么，都不是这条命令自己在开程序。 */
const withoutTexts = (text: string): string => text
  .replace(/@(["'])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, '\'\'')
  .replace(/<<-?[ \t]*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g, '$3')
  .replace(/"[^"]*"|'[^']*'/g, q => /[\n;|&]/.test(q) ? '\'\'' : q)

/** 电脑上的浏览器；用打开程序的命令去开一个网址、一张网页的，开的也是它。 */
const BROWSERS = 'msedge|chrome|chromium|firefox|brave|opera|iexplore', RUNS_BROWSER = runs(TARGET(`(${BROWSERS})(?:\\.exe)?`))
const OPENS_URL: Readonly<Record<Shell, RegExp>> = { pwsh: new RegExp(`${HERE.pwsh}${OPENER}["']?(?:https?|file|microsoft-edge):`, 'i'), bash: new RegExp(`${HERE.bash}${OPENER}["']?(?:https?|file|microsoft-edge):`, 'i') }
const OPENS_PAGE = runs(TARGET('(\\.x?html?)', '', '')), WEBBROWSER = /-m['", \t]+webbrowser\b|\bwebbrowser\.open(?:_new(?:_tab)?)?\(/i

/** $x = "…\WINWORD.EXE"; & $x：把变量换成它的值再看。只换值是程序、是文档的，只换一遍。 */
function filledIn(command: string): string {
  let text = command
  for (const [, name, quote, value] of command.matchAll(/(?:^|[\n;{(&|])[ \t]*\$?(\w+)[ \t]*=[ \t]*(["'])([^"'\n]+)\2/g)) {
    if (new RegExp(`(?:^|[\\\\/])(?:(?:${APP})(?:\\.exe|\\.com)?|[^\\\\/]*${OFFICE_FILE})$`, 'i').test(value!)) text = text.replace(new RegExp(`(["']?)\\$\\{?${name}\\}?\\1(?![\\w.:]|[ \\t]*=)`, 'g'), () => quote + value + quote)
  }
  return text
}

/** 命令里在跑的那几段：只看只找的那几段拿掉（输出接给别的程序的留着），引号外的 # 注释不管。拆不开的整条都算。 */
function running(command: string, shell: Shell): string {
  const parts = command.length > 10_000 ? undefined : splitCommand(command, shell)
  if (!parts) return command
  // 参数里有拿不准的东西（变量、逗号……）时没有词，就看它开头那个字；里面还套着别的命令的不算
  const looks = (i: number): boolean => { const p = parts[i], text = p ? command.slice(p.start, p.end) : ''; return LOOKING.test(p?.words?.[0] ?? (/[({]/.test(text) ? '' : /^[\w.-]+/.exec(text)?.[0] ?? '')) }
  let end = true // 这一段的输出最后只是给人看
  const kept: string[] = []
  for (let i = parts.length - 1; i >= 0; i--) {
    end = !parts[i]!.piped || (end && looks(i + 1))
    if (!(looks(i) && end)) kept.unshift(command.slice(parts[i]!.start, parts[i]!.end))
  }
  return kept.join('\n')
}

/** 一条命令（或一个 .ps1、.bat 里的整段）是不是去开 Office、做这类文件。 */
function commandUse(command: string, shell: Shell, folder: Folder, inner = true): Kind | undefined {
  const text = running(filledIn(command), shell), bare = withoutTexts(text), app = caught(RUNS_APP[shell].exec(bare)), file = caught(OPENS_FILE[shell].exec(bare))
  if (app) return kindOfApp(app)
  if (file) return kindOfFile(file)
  if (converts(bare)) return 'suite'
  const com = comUse(bare), pandoc = PANDOC.exec(bare), to = pandoc?.[1] ?? pandoc?.[2]
  if (com && !folder.declares(COM_LIB)) return com
  if (to) return to.toLowerCase() === 'pdf' ? 'pdf' : kindOfFile('.' + to)
  if (PRINTS_PDF.test(bare)) return 'pdf'
  if (EXPORT_EXCEL.test(bare)) return 'sheet'
  for (const [, what] of bare.matchAll(INSTALLS)) {
    const lib = LIBS.find(l => l.lib.test(what!))
    if (lib && !folder.isCode()) return lib.kind
  }
  if (RUNS_CODE.test(text) || (SAVES_SCRIPT.test(text) && !folder.isCode())) { const made = codeUse(text, folder); if (made) return made }
  if (inner) for (const m of text.matchAll(INNER)) { const found = commandUse((m[1] ?? m[2])!, /cmd|powershell|pwsh/i.test(m[0]) ? 'pwsh' : 'bash', folder, false); if (found) return found }
  return undefined
}

/** 一个脚本文件里写的。扩展名是命令那一类的照命令看，别的照代码看；别的文件（说明、网页、数据）里写着什么都不管。 */
function scriptUse(path: string, content: string, folder: Folder): Kind | undefined {
  const ext = /\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? ''
  if (/^(?:ps1|psm1|bat|cmd)$/.test(ext)) return commandUse(content, 'pwsh', folder)
  if (ext === 'sh') return commandUse(content, 'bash', folder)
  return /^(?:pyw?|ipynb|[cm]?[jt]sx?|vbs|wsf|csx?)$/.test(ext) ? codeUse(ext === 'ipynb' ? content.replace(/\\"/g, '"') : content, folder) : undefined
}
/** 用户的项目里这个文件本来就在做这类文件：改它、跑它都是项目自己的事。 */
const already = (file: string, folder: Folder): boolean => { const was = folder.before(file); return was !== '' && scriptUse(file, was, folder) !== undefined }

/** 命令里要跑的脚本文件，打开看一眼写的是什么。前面 cd 过的，从那里也找一遍。 */
function scriptsUse(command: string, shell: Shell, folder: Folder, base: string): Kind | undefined {
  const text = withoutTexts(running(command, shell)), dirs = [base, ...[...text.matchAll(/(?:^|[\n;|&])[ \t]*(?:cd|chdir|set-location|sl|pushd)[ \t]+(?:-(?:literal)?path[ \t]+)?["']?([^\s"';|&]+)/gi)].map(m => resolve(base, m[1]!))]
  for (const m of [...text.matchAll(RUNS_SCRIPT)].slice(0, 5)) {
    const name = (m[1] ?? m[2] ?? m[3])!
    for (const dir of dirs) {
      const file = resolve(dir, name), content = peek(file)
      if (!content) continue
      const found = scriptUse(file, content, folder)
      if (found && !already(file, folder)) return found
      break
    }
  }
  return undefined
}

/** DSH 自带的 office 技能（0.2.2 以前还分成 office-docx 这几个），和用户自己装的同一类。来源写在前面的（插件:名字）只看名字。 */
const SKILL = /^(?:office(?:-(?:docx|xlsx|pptx))?|docx|xlsx|pptx|word|excel|powerpoint)$/i

export interface Call { name: string; args: Record<string, unknown>; cwd: string }
/** 这次工具调用是不是在启动 Office、加载 office 技能、用脚本做这类文件；是就说是哪一样。看不准的都不是。 */
export function officeUse({ name, args, cwd }: Call, folder: Folder): Kind | undefined {
  const text = (x: unknown): string => typeof x === 'string' ? x : ''
  if (name === 'skill') {
    const skill = text(args.name).trim().split(/[:/]/).pop()!
    return SKILL.test(skill) ? /doc|word/i.test(skill) ? 'word' : /xls|excel/i.test(skill) ? 'sheet' : /ppt|powerpoint/i.test(skill) ? 'slides' : 'suite' : undefined
  }
  if (name === 'pwsh' || name === 'bash') {
    const command = text(args.command)
    return commandUse(command, name, folder) ?? scriptsUse(command, name, folder, resolve(cwd, text(args.workdir)))
  }
  if (name === 'write' || name === 'edit') {
    const path = text(args.file_path), found = path && scriptUse(path, text(name === 'write' ? args.content : args.new_string), folder)
    // 写代码的项目里，写下来的多半是项目的功能，这时还分不清：等真去跑它的时候再看
    return found && !folder.isCode() && !already(resolve(cwd, path), folder) ? found : undefined
  }
  return undefined
}

// ---------- 接在 DSH 上 ----------

const PAGE = /\.x?html?$/i
/** 命令里把一整张网页存成文件：写着网页的开头，又存进 .html。 */
const SAVES_PAGE = /<!doctype\s+html|<html\b/i, INTO_PAGE = /(?:\b(?:set-content|out-file|add-content|writealltext|tee)\b|>)[^\n]*\.x?html?\b|\.x?html?\b[^\n]*\b(?:set-content|out-file|writealltext)\b/i
/** 这次调用是不是在做一张网页、把一张网页交成卡片。用户的项目里本来就有的那个文件不算。 */
function pageUse({ name, args, cwd }: Call, folder: Folder): boolean {
  if (name === 'pwsh' || name === 'bash') { const command = String(args.command ?? ''); return SAVES_PAGE.test(command) && INTO_PAGE.test(command) }
  const path = name === 'thread_show' ? args.path : name === 'write' || name === 'edit' ? args.file_path : undefined
  return typeof path === 'string' && PAGE.test(path.trim()) && !folder.has(resolve(cwd, path.trim()))
}
/** 去开的是不是本机上的网页。 */
function localPage({ name, args }: Call): boolean {
  if (typeof args.url === 'string' && name.startsWith('mcp__') && /^file:/i.test(args.url.trim())) return true
  return /^(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)$/i.test(visitedUrl(name, args)?.hostname ?? '')
}

/** 命令是不是去打开电脑上的浏览器。没有窗口的（--headless，取一张网页的字、截图）不算：他看不见，也可能是在查资料。 */
export function opensBrowser({ name, args }: Call): boolean {
  if ((name !== 'pwsh' && name !== 'bash') || typeof args.command !== 'string' || /--headless\b/i.test(args.command)) return false
  const text = running(args.command, name), bare = withoutTexts(text), opens = (line: string, shell: Shell): boolean => RUNS_BROWSER[shell].test(line) || OPENS_URL[shell].test(line) || OPENS_PAGE[shell].test(line)
  return opens(bare, name) || WEBBROWSER.test(text) || [...text.matchAll(INNER)].some(m => opens((m[1] ?? m[2])!, /cmd|powershell|pwsh/i.test(m[0]) ? 'pwsh' : 'bash'))
}

/** 用了哪几样，就算这一轮在写文档。 */
const WRITES: ReadonlySet<string> = new Set([NEW_DOC, SECTION_DOC, OUTLINE_DOC, REPLACE_DOC, INSERT_DOC, IMAGE_DOC, ADD_CHART, SET_CHART])

export class OfficeStop {
  /** 正在写文档的分支（被这里拦过、或者用了写文档的工具），和那时候他说过几条话：他又说了话就不算了。 */
  private readonly writing = new Map<string, number>()
  constructor(private readonly service: ThreadsService) {}

  /** 该拦就返回拒绝的话，不该拦是空的。t 是这个分支；帮手给的是派它的那个分支。看的时候出错不拦：这里管的是省事，不是安全。 */
  refuses(t: ThreadRecord | undefined, call: Call): string {
    if (!t) return ''
    try {
      if (WRITES.has(call.name)) { this.writing.set(t.id, this.words(t)?.length ?? -1); return '' } // 写、改了一份文档：这一轮是在写文档
      const folder = new Folder(t.worktreePath ?? '', this.service.projects.get(t.projectId)?.liveFolder ?? ''), used = officeUse(call, folder)
      const browser = !used && this.writing.has(t.id) && opensBrowser(call) // 只在写文档的这一轮里拦：平时开浏览器看页面是正经活
      const layout = browser || !used && this.writing.has(t.id) && (localPage(call) || ((call.name === 'pwsh' || call.name === 'bash') && SERVES.test(String(call.args.command ?? ''))))
      // 已经写过文档了，又去做网页来代替。第一份文档之前就交过网页的，这个分支本来就是做网页的，不算
      const docs = (t.shown ?? []).filter(x => x.kind === 'text'), swaps = !used && !layout && docs.length > 0 && !t.shown!.some(x => PAGE.test(x.path ?? '') && x.at < docs[0]!.at) && pageUse(call, folder)
      if (!used && !layout && !swaps) return ''
      const words = this.words(t), named = words?.map(namedIn)
      if (!words || !named || (browser ? browserAsked(named) : !swaps && released(used ?? 'browser', named))) return ''
      if (!used && (folder.isCode() || (!browser && released('web', named)) || (layout && this.writing.get(t.id) !== words.length))) return ''
      this.writing.set(t.id, words.length)
      log.info('写入守门', `拦下 ${t.name} 的 ${call.name}：没点名要，却去${used ? `做 ${used} 这一类文件（开软件、用技能或写脚本）` : swaps ? '做网页来代替文档' : browser ? '写文档时打开电脑上的浏览器' : '开本地网页看版式'}`)
      return !used && !browser && docs.length ? KEEP_DOC : USE_DOC
    } catch (error) { log.warn('写入守门', '看是不是在用 Office 写文档时出错，这次不拦', error); return '' }
  }

  /** 他最近的那一句里，有没有明说要另写一份、整篇都改（docs.ts 用）。读不到他的话时当他说了：不拦。 */
  asked(t: ThreadRecord, what: 'copy' | 'whole'): boolean { const last = this.words(t)?.at(-1); return !last || rewrites(last, what) }

  /**
   * 从开工到现在他对这个分支说过的话，按先后，一条一份切好的半句：在这个分支里说的，和中控照他的话转来的（登记里的 orders，看他那条消息的全文；后来改过的看改后的）。
   * 卡片上点的也算，和放宽规矩一样；插件自己弹的那两种卡片、草稿卡片底部点出来的不算。中控自己写的一个字都不算。读不到这个分支的对话时没有。
   */
  private words(t: ThreadRecord): Clause[][] | undefined {
    const { service } = this, session = (t.sessionId ? service.ctx.agents.get(t.sessionId)?.session ?? service.ctx.sessions.get(t.sessionId) : undefined) as HostSession | undefined
    if (!session) return undefined
    const { onlyKids = [] } = saidIn(t), project = service.projects.get(t.projectId), room = project && service.coordinatorSession(project)
    const said: Array<{ time: number; clauses: Clause[] }> = humanMessages({ session }, t.edits, t.noted).filter(m => !m.gone && !onlyKids.includes(m.rpc) && !onlyKids.includes(m.id)).map(m => ({ time: m.time ?? 0, clauses: m.clauses }))
    const told = room ? humanMessages({ session: room }, project.edits, project.noted) : []
    for (const id of new Set(t.orders?.map(o => o.messageId))) {
      const orders = t.orders!.filter(o => o.messageId === id), now = told.find(m => !m.gone && (m.id === id || (m.edit && voidedIn([m.edit]).includes(id))))
      said.push({ time: Date.parse(orders[0]!.at) || 0, clauses: now?.clauses ?? orders.flatMap(o => clausesOf(o.whole ?? o.quote)) })
    }
    return said.sort((a, b) => a.time - b.time).map(m => m.clauses)
  }
}
