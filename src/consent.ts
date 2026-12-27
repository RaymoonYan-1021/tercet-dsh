/**
 * 用户的一句话能不能当成授权。
 *
 * 模型会摘一段“用户原话”来证明用户同意了。只核对“用户打过这几个字”不够：
 * “先别直接改项目”里也有“直接改项目”，“branch-2 误删了一个文件”里也有“branch-2”和“删”。
 * 所以把那条消息切成半句，看这段话所在的半句是不是真的在要求这件事：
 *  - 有没有对应的说法，说的对象对不对；
 *  - 有没有反对（不、没、别、禁止……）、是不是在问、是不是有条件（等……再、如果……）；
 *  - 紧跟着的半句是不是反悔（算了、先别）或把它变成了问句（可以吗？）；
 *  - 引用来的（> 开头、代码块、引号里的）不算用户自己的意思。前两种在 clausesOf 里就去掉了，只有那一份切法。
 * 宁可少认，不要错认：认不出时中控 / 分支会去问用户。都是纯函数，考题在 consent.test.ts。
 */

export type Purpose =
  | 'direct' | 'delete' | 'done' | 'writeback' | 'undo' | 'self-done' | 'relax' | 'unlock' | 'change'
  | 'rule' | 'running' | 'quiet' | 'loud' | 'pause' | 'resume' | 'goal' | 'any'

/** raw：带空格的原文；text：去掉空白。 */
export interface Clause { raw: string; text: string }

/** 成对的引号连同里面的字：他引的别人的话、要改成的字，不是他自己的意思，认意思时遮掉。一对引号总在同一个半句里（halves），所以不管里面有没有换行。 */
export const QUOTED = /“[^”]*”|‘[^’]*’|"[^"]*"|「[^」]*」|『[^』]*』|`[^`]*`/g
const MINE = 'Ⓜ', OTHER = 'Ⓞ'

// ---------- 哪些字是他自己打的（只此一份） ----------
// 一条消息里不算他的话的有两种：抄来的行（> 开头：DSH 的引用、从大页面选来的、看改动时提意见带过去的那几行），和代码块里的字。
// 顺序定死：先一行一行去掉抄来的，再在剩下的行里认代码块（outsideCode）。认代码块时手上只有他自己打的行，所以抄来的字怎么写都影响不了他的话从哪断、到哪止；
// 他自己代码块里有 > 开头的行（npm 的输出就是），也不会把代码块切成两半。是哪种来源、登没登记，走的都是这一条路，整条一起看。
// 凡是要看他这句话是什么意思的地方，都用 clausesOf 切好的半句，不拿整条原文去认。

/** 抄来的一行：> 开头的，前面有空白、看不见的字符也算。 */
export const isQuoted = (line: string): boolean => /^[\s\p{Cf}]*[>＞]/u.test(line)

/** 看改动时提的意见合成一条消息时，他写的哪一行正好以 > 开头，就在那一行前面加上这几个字。 */
const FROM_HIM = '我的话：'
/** 登记（noted）里有没有这一条：有的带着抄来的行，加上去的“我的话：”要拿掉。只看登没登记，内容照旧整条一起看：排着队的消息他还能改，编号不变。 */
export const madeOf = (rpc: string | undefined, noted: readonly string[] | undefined): boolean => rpc !== undefined && Boolean(noted?.includes(rpc))
/** 他自己打的那几行，代码块还在里面。noted：登记过的，加上去的“我的话：”拿掉。 */
const ownLines = (raw: string, noted: boolean): string[] => raw.split(/\r?\n/).filter(l => !isQuoted(l)).map(l => noted && l.startsWith(FROM_HIM) ? l.slice(FROM_HIM.length) : l)

const width = (blank: string): number => [...blank].reduce((n, ch) => n + (ch === '\t' ? 4 : 1), 0)
/**
 * 去掉代码块，照 Markdown 的规矩认（和画出来的一样）：三个以上的反引号或 ~~~ 开头，到自己占一行、一样长的那一串为止；“```x```”这样同一行里就收尾的，只去掉中间那段。
 * 只有第一个代码块之前、最后一个代码块之后的算他的话，两个中间夹着的不算（同一行里收尾的也是一个）：他可能是用 ``` 包着贴了一段本来就带代码块的东西，外层的开头和里层的开头配成一对，
 * 里层的字就露在中间，字面上和他在两段代码中间说的话一模一样。他包起来的东西里不管有什么，都在他打的第一串和最后一串之间，所以一个字也漏不出来。
 * 连最后一个在哪都说不准的，第一个后面的也不算，宁可少认：有一个没关上（他忘了收尾、后面又贴了一段时，后一段的开头会被当成前一段的收尾，代码里的字就露在外面了）；
 * 代码里还有一样长或更长的一串；话说到一半冒出一串、后面又接着说。messy：就是这一种，给出第一个代码块从哪一行的第几个字起。
 */
function outsideCode(lines: readonly string[]): { text: string[]; messy?: { line: number; at: number } } {
  const text: string[] = []
  let fence: { mark: string; size: number; indent: number } | undefined, first: { line: number; at: number; before: number } | undefined, after = 0, unsure = false
  for (let n = 0; n < lines.length && !unsure; n++) {
    const line = lines[n]!, start = (at: number): void => { first ??= { line: n, at, before: text.length } }
    if (fence) {
      const { mark, size, indent } = fence
      if (isQuoted(line)) continue // 意见里他自己写的才会到这里还带着 >：不是收尾，也不算“又一串”
      if (!(line.match(mark === '~' ? /~{3,}/g : /`{3,}/g) ?? []).some(x => x.length >= size)) continue
      const end = /^([ \t]*)(`{3,}|~{3,})\s*$/.exec(line)
      if (end && end[2]!.length === size && width(end[1]!) <= indent + 3) { fence = undefined; after = text.length } else unsure = true
      continue
    }
    // 前面只有空白、列表的记号：代码块可以跟着缩进
    const lead = /^(?:\s|[-*+]\s|\d{1,9}[.)]\s)*/.exec(line)![0], wave = /^~{3,}/.exec(line.slice(lead.length))
    if (wave) { text.push(lead); start(lead.length); fence = { mark: '~', size: wave[0].length, indent: width(lead) }; continue }
    const ticks = [...line.matchAll(/`{3,}/g)].map(x => ({ at: x.index, size: x[0].length }))
    let from = 0
    for (let i = 0; i < ticks.length; i++) {
      const { at, size } = ticks[i]!
      text.push(line.slice(from, at))
      start(at)
      if (ticks[i + 1]?.size === size) { i++; from = ticks[i]!.at + size; after = text.length; continue }
      // “输出是：```”“输出是：```js”能开一个；“看 ``` 这个”、意见里他写的“> ```”说不准
      if (ticks[i + 1] || isQuoted(line) || (at !== lead.length && !/^[\w+#.-]*\s*$/.test(line.slice(at + size)))) unsure = true
      fence = { mark: '`', size, indent: at === lead.length ? width(lead) : 0 }
      break
    }
    if (!fence) text.push(line.slice(from))
  }
  if (!first) return { text }
  return fence || unsure ? { text: text.slice(0, first.before), messy: first } : { text: [...text.slice(0, first.before), ...text.slice(after)] }
}

/**
 * 他写的一条意见放进合成的消息里的样子。> 开头的行加上“我的话：”（本来就以这几个字开头的也加一遍），所以那条消息里 > 开头的只有插件抄来的行。
 * 代码块没写全的，从第一个代码块起整段用更长的一串包起来：模型看着不会把后一条也当成代码，这一条的代码也不会和后一条的配成一对。
 * 合成的那条和他平时打的一样整条一起看，不按 > 开头的行分段：排着队的消息他还能改，改完编号不变，分段就会把他贴的代码里的字切出来。几条意见都带代码块时，中间那几条不算他的话，宁可少认。
 */
export function asNote(comment: string): string {
  const lines = comment.split(/\r?\n/), { messy } = outsideCode(lines)
  if (messy) {
    const wrap = '`'.repeat(Math.max(...(comment.match(/`+/g) ?? ['```']).map(x => x.length), 3) + 1), line = lines[messy.line]!, before = line.slice(0, messy.at)
    lines.splice(messy.line, 1, ...before.trim() ? [before] : [], wrap, line.slice(messy.at)); lines.push(wrap)
  }
  return lines.map(l => isQuoted(l) || l.startsWith(FROM_HIM) ? FROM_HIM + l : l).join('\n')
}

/**
 * 列给模型看的：他这条消息原来怎么写的，代码块留着。只给人和模型看前后文，不能拿去认他的意思（那要用 clausesOf）。
 * 他自己打的一条，一个字不动：> 开头的也可能是他打的（“>=18 岁才算”）。noted 的那种，抄来的行去掉。
 */
export const ownWords = (raw: string, noted = false): string => noted ? ownLines(raw, true).join('\n') : raw

/**
 * 这条消息里有没有他从大页面里选了带进来的一段（client.js 的 pickedText）：DSH 把选的那一段每行加上 > 放进他的话里，头一行是插件写的这一句。
 * 有的那条记进 noted：那一段是分支写的，不是他的话。这时他自己打的哪一行要是也以 > 开头，也不当他的话：宁可少认。
 */
export const hasPicked = (text: string): boolean => /^> 从「[^\n]*」里选的一段（抄来的，不是我的话）：[ \r]*$/m.test(text)

const BREAKS = '。！？!?；;，,'
/** 引号的前半边和它的后半边；" 和 ` 前后是同一个字。和 QUOTED 是同一批。 */
const CLOSES: Readonly<Record<string, string>> = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', '`': '`' }
/**
 * 他的话切成半句：换行处、引号外面的句读处断开。一对引号连同里面的逗号、句号、换行留在同一个半句里：先切再认引号的话，
 * “客户发来：‘首页不要了，删掉 branch-3。尽快’”里那一句会被单独切出来，认不出是引着的（0.2.36 以前一直这样，真跑里删掉过分支）。
 * 只有前半边、找不到后半边的，当成普通的一个字，和以前一样切：英寸号（27" 的屏）、单独一个反引号、忘了收尾的引号平常就有，
 * 从那里起都不算的话，他后面说的普通要求、叫停都认不出来（试过，代价太大）。
 * 所以这里只管得住成对、没套着的引号；套着的、打反的、只配上一半的，程序分不准，不再往下补（见 AGENTS.md）。
 */
function halves(said: string): string[] {
  const out: string[] = []
  let now = ''
  const cut = (): void => { if (now) out.push(now); now = '' }
  for (let i = 0; i < said.length;) {
    const ch = said[i]!, close = CLOSES[ch]
    const end = close ? said.indexOf(close, i + 1) : -1
    if (end >= 0) { now += said.slice(i, end + 1); i = end + 1 } else if (ch === '\n') { cut(); i++ } else if (BREAKS.includes(ch)) {
      while (i < said.length && BREAKS.includes(said[i]!)) now += said[i++]
      cut()
    } else { now += ch; i++ }
  }
  cut()
  return out
}

/** 他自己说的话，切成半句。noted 见上面的 madeOf。 */
export const clausesOf = (raw: string, noted = false): Clause[] => halves(outsideCode(ownLines(raw, noted)).text.join('\n'))
  .map(c => ({ raw: c.trim(), text: c.replace(/\s+/g, '') })).filter(c => c.text)

const OPENS = '“‘「『（(【《', SHUTS = '”’」』）)】》'
/**
 * 他的话里一整句一整句，各从哪个半句到哪个半句（两头都算在内）：把 clausesOf 切好的半句接回去，不另切。要照搬他整句话的地方用它（his-words.ts）。
 * 句号、问号、叹号、分号、换行算一句完了。拿不准的当没完，宁可长：连着几个句号是省略号，“1。”是编号，英文的 ? ! ; 网址、代码里都有，引号、括号还没收尾。
 */
export function sentencesOf(clauses: readonly Clause[]): Array<readonly [from: number, to: number]> {
  const out: Array<[number, number]> = []
  let from = 0, depth = 0
  clauses.forEach(({ raw }, i) => {
    for (const ch of raw) depth = OPENS.includes(ch) ? depth + 1 : SHUTS.includes(ch) ? Math.max(0, depth - 1) : depth
    const over = !/[。！？!?；;，,]$/.test(raw) || /[！？；][。！？!?；;，,]*$|(?:[^。]|^)。$/.test(raw) && !/(?:^|[^\p{L}\p{N}.])\d{1,2}。$/u.test(raw)
    if (i < clauses.length - 1 && (depth > 0 || !over)) return
    // 只剩半个括号这种光有标点的，接在前一句后面
    if (out.length && clauses.slice(from, i + 1).every(c => /^[\s\p{P}]*$/u.test(c.raw))) out.at(-1)![1] = i; else out.push([from, i])
    from = i + 1
  })
  return out
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 一个分支名在文字里长什么样：字之间可以有空格；英文名字前后不能还连着字母数字（branch-1 不是 branch-10）。 */
function nameRe(name: string): RegExp | undefined {
  const tight = name.replace(/\s+/g, '')
  // 名字只有一个字的（“丙”）到处都会碰上：放在引号里的、紧挨着“分支”的、“把丙删掉”这样夹在中间的，才算点了它的名
  if (tight.length === 1) { const one = escape(tight); return new RegExp(`(?<=["“‘「『《\`]\\s*)${one}(?=\\s*["”’」』》\`])|${one}(?=\\s*(?:这个|那个)?分支)|(?<=分支\\s*)${one}(?![\\p{L}\\p{N}])|(?<=(?:^|[，,。；;\\s])(?:把|将|给|让)\\s*)${one}(?=\\s*(?:删|写回|标|加|撤|直接|停))`, 'giu') }
  if (!tight) return undefined
  const auto = /^branch-(\d+)$/i.exec(tight)
  if (auto) return new RegExp(`(?<![a-z0-9-])(?:branch|分支)\\s*[-–]?\\s*${auto[1]}(?!\\d|-[a-z0-9])`, 'gi')
  const head = /^[a-z0-9]/i.test(tight) ? '(?<![a-z0-9-])' : '', tail = /[a-z0-9]$/i.test(tight) ? '(?![a-z0-9]|-[a-z0-9])' : ''
  return new RegExp(head + [...tight].map(escape).join('\\s*') + tail, 'gi')
}

/** 把分支名换成记号：这个分支 Ⓜ，别的分支 Ⓞ。长的名字先换，“导出按钮”不会被当成“导出”。 */
function mark(raw: string, names: readonly string[], others: readonly string[]): string {
  const tight = (s: string) => s.replace(/\s+/g, '').toLowerCase(), taken = new Set(others.map(tight))
  const all = [...names.filter(n => !taken.has(tight(n))).map(n => [n, MINE] as const), ...others.map(n => [n, OTHER] as const)].sort((a, b) => tight(b[0]).length - tight(a[0]).length)
  let out = raw
  for (const [name, token] of all) { const re = nameRe(name); if (re) out = out.replace(re, token) }
  return out.replace(/["“‘「『`]\s*([ⓂⓄ])\s*["”’」』`]/g, '$1')
}

/** 这句话有没有点名这个分支。 */
export function namesThread(text: string, names: readonly string[], others: readonly string[] = []): boolean {
  return mark(text, names, others).includes(MINE)
}

// ---------- 通用的“不算数” ----------

/** 带“不 / 没”但不是反对的说法，先拿掉。 */
const HARMLESS = /不要了|不用了|不需要了|没用了?|没问题|没事|不错|差不多|不好意思|没关系/g
const NO = /不|没|别(?!的|人|处|名)|勿|未|无需|无须|禁止|谁让|谁叫|甭/
const NO_EN = /\b(?:not|never|cannot|don[’']?t|can[’']?t|won[’']?t|shouldn[’']?t|isn[’']?t|doesn[’']?t|didn[’']?t)\b/i
const ASK = /吗|呢|[？?]|什么|怎么|怎样|咋|啥|为何|是谁|哪(?!怕)|是不是|多少|几时|会有|(.)不\1|(?:了|过)(?:没|没有|么)[。！!，,]*$|没[。！!，,]*$|么[。！!，,]*$/
const WHEN = /如果|要是|假如|万一|等.{0,24}(?:再|后|完|好|了)|之后|以后再|后再|然后再|到时候|快(?:好|完)了?|再(?:删|改|说|标|动)|下次|下回|回头|改天|晚点|晚些|明天|但是?|不过|可是|怕|想想|考虑/
/** 后半句反悔了。 */
const TAKE_BACK = /^(?:算了|还是(?:别|不|留|先|给|出)|先别|先不|先等|先留|别(?:删|改|动|写|急|标|停)?(?:它|了|吧|先)?$|等等|等一下|等会|不要$|不行|不对|取消|留着)/

const strip = (s: string) => s.replace(/[。！!，,；;、～~…]+$/, '')
const refused = { ask: '用户是在问，不是在要求', no: '用户说的是不要', when: '用户说的是以后或有条件时才做', back: '用户后面又说先不要了' }

function objection(c: Clause, next: Clause | undefined, body: string, opts: { when?: boolean } = {}): string {
  const plain = body.replace(HARMLESS, '')
  if (ASK.test(plain)) return refused.ask
  if (NO.test(plain) || NO_EN.test(c.raw.replace(QUOTED, ''))) return refused.no
  if (opts.when !== false && WHEN.test(plain)) return refused.when
  if (next && TAKE_BACK.test(strip(next.text))) return refused.back
  if (next && /^(?:你说呢|可以|行|好|这样|对|是).{0,4}(?:吗|吧？|不|[？?])/.test(next.text)) return refused.ask
  return ''
}

// ---------- 各件事怎么说才算 ----------

const NAMES = `[ⓂⓄ](?:(?:和|、|与|及|跟|以及|还有)*[ⓂⓄ])*`
const DELETE = '(?:删除|删掉|删了|删|移除|去掉|清理掉|清掉|扔掉|扔了|丢掉|丢了|delete|remove)'
const HELP = '(?:这个|那个|这几个|这两个|分支|都|全部|全|就|给我|帮我|也|直接|可以|统统|一起|请|麻烦|你|先)*'
/** 半句到这里就结束了（只剩语气词，或接着说另一件事）：后面还跟着东西的，“删除按钮”“删掉的文件”，说的就不是这个分支。 */
const END = '(?:掉|了|一下|吧|就行|就好|就可以|好了|啊|呗|哈|please)*(?:(?:然后|并且|顺便|同时).*)?$'
/** 说的是删这个分支，不是删分支里的什么东西。 */
const DELETES = [new RegExp(`(?:把|将)?(${NAMES})${HELP}${DELETE}${END}`, 'i'), new RegExp(`${DELETE}(?:掉|了)?(?:一下)?(?:the)?(?:分支)?(${NAMES})(?:这个|那个|这几个)?(?:分支)?${END}`, 'i')]
const DELETES_IT = new RegExp(`^(?:那|就|都|全|请|帮我|给我|直接|把)*(?:它|它们|这个|这两个|这几个)?(?:都|就)?${DELETE}(?:掉|了|它|它们|吧|就行)*$`, 'i')

const DONE = '(?:完成|做完|搞定|弄完|做好|好|结束|可以|ok|收起来?|收掉|收|收工|关掉|关|关闭|归档|done|finished|closed?)'
const DONES = [new RegExp(`(${NAMES})(?:这个|那个|这边|那边|分支|都|已经|也|就|算|算是|可以|给我|帮我|全|是|is|already)*(?:标(?:记)?(?:成|为|上)?(?:已)?)?${DONE}(?:了|啦|吧|掉|的了)*$`, 'i'), new RegExp(`(?:把|将)?(${NAMES}).{0,6}(?:标(?:记)?(?:成|为|上)(?:已)?完成|收起来?|收掉|关掉|归档)(?:了|吧|一下)*$`, 'i')]
const DONE_IT = new RegExp(`^(?:它|这个|那个|都|已经|就|算|可以|把它|请|帮我|给我)*(?:标(?:记)?(?:成|为|上)?(?:已)?)?${DONE}(?:了|啦|吧|掉)*$`, 'i')

/** 写回、撤销：说的是这个分支，而且是在要求，不是在说“已经写回了”。 */
const ONLY = '(?:一下|吧|就行|就好|就可以|啊|呗|哈)*(?:(?:然后|并且|顺便|同时).*)?$'
const WRITE = '(?:写回|写进|写入|写到|合进|合到|合并到|合并进|应用到)(?:去|来)?(?:我的|这个)?(?:项目(?:文件夹|里|中)?|原文件)?(?:里|去)?'
const LEAD = '^(?:那|就|都|全|请|帮我|给我|直接|可以|现在|没问题|好|行|把)*'
const WRITES = [new RegExp(`(?:把|将)?(${NAMES})(?:的?(?:改动|修改))?${HELP}${WRITE}(?:了(?=吧|$))?${ONLY}`, 'i'), new RegExp(`(?:${LEAD}|${DELETE}(?:并|并且|然后|再)?)${WRITE}(?:分支)?(${NAMES})(?:这个|那个|分支|的改动|的修改)*${ONLY}`, 'i')]
const WRITE_IT = new RegExp(`${LEAD}(?:它|它们|这个|这几个)?(?:都|就)?${WRITE}${ONLY}`, 'i')
const UNDO = '(?:撤销|撤回|回滚|还原|恢复原样|undo|revert)'
const UNDOS = [new RegExp(`(?:把|将)?(${NAMES})(?:的?(?:写回|改动|修改))?${HELP}${UNDO}(?:掉|了)?${ONLY}`, 'i'), new RegExp(`${LEAD}${UNDO}(?:掉|了)?(?:分支)?(${NAMES})(?:这个|那个|分支)*(?:的?(?:写回|改动|修改))?${ONLY}`, 'i')]
const UNDO_IT = new RegExp(`${LEAD}(?:它|这个)?(?:的?(?:写回|改动|修改))?(?:都|就)?${UNDO}(?:掉|了|它|(?:写回|改动|修改))*${ONLY}`, 'i')

const PACK = '(?:写回包|压缩包|压缩文件|zip包?|包(?!含|括|围|裹|装)|(?:写入|写回)?命令)'
const NO_PACK = new RegExp(`(?:不要|不用|不需要|不必|无需|别|甭)(?:再)?(?:给我|帮我|给)?(?:出|打|弄|发|搞|做|来)?(?:我)?(?:什么)?${PACK}(?:(?:了|和|或|、|及|还有)*${PACK})*了?`, 'ig')
const PACK_NO = new RegExp(`${PACK}(?:也|就|都)?(?:再)?(?:不要|不用|不需要|免)(?:再)?(?:出|给|打|了|我)*$`, 'i')
const INTO = '(?:项目|原文件|源文件|正式文件|项目文件夹|项目文件|我的文件)'
const DIRECT = [
  new RegExp(`直接(?:进行|给我|帮我|去|就|把(?:它|改动)?)*(?:修改|改|写|合并|覆盖|替换|应用|更新|落)(?:到|进|入|回|在)*(?:我的|这个|整个)?${INTO}`),
  new RegExp(`直接(?:在|往|到|进)(?:我的|这个)?${INTO}(?:夹)?(?:里|上|中|里面)*(?:.{0,4})(?:改|写|动)`),
  /^(?:那|那就|就|你|可以|行|好|嗯|请|麻烦|这次|以后都?|都|给我)*直接(?:进行)?(?:修改|改|写|写进去|改进去|上手改|动手改|合并|应用|覆盖)(?:和创建|和新建|进去)?(?:吧|就行|就好|就可以|好了|了)*$/,
]

const CHANGE = /改|修|动手|实现|开始|开工|搞|弄|处理|解决|照做|按你说的|fix|go\s*ahead|do\s*it|change\s*it/i
const RELAX = /不用|不必|不需要|不要求|免了|免掉|别管|不管|不做|可以不|允许不|跳过|忽略|例外|算了|无所谓|没关系|省了|省掉|放开|取消|不遵守|不守|不按|就行|就好|可以(?:用|改|叫|写)|这次(?:用|叫|改|按|就)|随便|随你|skip|ignore/i
const RELAX_NOT = /不能(?:省|跳|少|免|不)|不许|不准|不得|不可以|不行|必须|一定要|务必|照样要|还是要/
const TOUCH = /改|动|写|删|加|更新|换|编辑|修|放开|例外/

const SETTINGS: Partial<Record<Purpose, { say: RegExp; label: string; no?: boolean }>> = {
  rule: { say: /指令|规矩|规则|以后|每次|每个|都要|不许|不准|必须|一律|加上?|去掉|删掉|统一/, label: '改项目指令', no: true },
  running: { say: /同时|一起|并行|最多|上限|(?:一次|每次|只).{0,4}(?:开|跑)/, label: '改同时干活的分支数', no: true },
  quiet: { say: /(?:不用|不必|不要|别|甭|少).{0,10}(?:说|报|提醒|告诉|通知)|安静/, label: '要你拿主意或出错时不在这里说', no: true },
  loud: { say: /(?:要|都|继续|还是|恢复|可以|记得).{0,8}(?:说|报|提醒|告诉|通知)/, label: '要你拿主意或出错时在这里说' },
  pause: { say: /暂停|停/, label: '暂停项目' },
  resume: { say: /继续|恢复|接着|开始/, label: '继续项目' },
  goal: { say: /目标/, label: '改项目目标' },
}

/** 分支名在这半句、没有就往前找最近提到分支的那半句、再没有看后一句。 */
function namedNear(marked: readonly string[], at: number): boolean {
  if (/[ⓂⓄ]/.test(marked[at])) return marked[at].includes(MINE)
  for (let i = at - 1; i >= 0; i--) if (/[ⓂⓄ]/.test(marked[i])) return marked[i].includes(MINE)
  return marked[at + 1]?.includes(MINE) === true
}

export interface JudgeInput { purpose: Purpose; clauses: readonly Clause[]; first: number; last: number; names?: readonly string[]; others?: readonly string[]; path?: string }

/** 看引用的那几个半句里，有没有一句真的在要求这件事。返回那一句的位置，或不算数的原因。 */
export function judge(input: JudgeInput): { ok: true; at: number } | { ok: false; reason: string } {
  const { purpose, clauses, first, last } = input
  if (purpose === 'any') return { ok: true, at: first }
  const marked = clauses.map(c => mark(c.raw, input.names ?? [], input.others ?? []).replace(/\s+/g, ''))
  let reason = ''
  for (let i = first; i <= last; i++) {
    const c = clauses[i], next = clauses[i + 1], body = strip(marked[i].replace(QUOTED, m => '□'.repeat(m.length)))
    // 在中控说的（给了名字）：这句话点的是别的分支，就不能拿来给这个分支用
    const elsewhere = Boolean(input.names?.length) && marked.some(m => /[ⓂⓄ]/.test(m)) && !namedNear(marked, i)
    const problem = one(purpose, c, next, body, marked, i, input) || (elsewhere ? '这句话说的是别的分支' : '')
    if (!problem) return { ok: true, at: i }
    // “说的不是这件事”最没用，有更具体的原因就换成更具体的
    if (!reason || /^这句话说的不是/.test(reason)) reason = problem
  }
  return { ok: false, reason }
}

function one(purpose: Purpose, c: Clause, next: Clause | undefined, body: string, marked: readonly string[], i: number, input: JudgeInput): string {
  const off = (label: string) => `这句话说的不是“${label}”`
  switch (purpose) {
    case 'delete': case 'done': {
      const clean = body.replace(HARMLESS, ''), res = purpose === 'delete' ? DELETES : DONES
      const hit = res.map(re => re.exec(clean)).find(m => m?.[1]?.includes(MINE))
      const it = !/[ⓂⓄ]/.test(clean) && (purpose === 'delete' ? DELETES_IT : DONE_IT).test(clean)
      const why = objection(c, next, body)
      if (!hit && !it) return why && new RegExp(purpose === 'delete' ? DELETE : DONE, 'i').test(body) ? why : off(purpose === 'delete' ? '删除这个分支' : '这个分支完成了')
      if (why) return why
      return hit || namedNear(marked, i) ? '' : '这句原话里没有点名这个分支：请用户明确说是哪个分支'
    }
    case 'writeback': case 'undo': {
      const write = purpose === 'writeback', clean = body.replace(HARMLESS, ''), label = write ? '把这个分支写回项目' : '撤销这个分支的写回'
      const hit = (write ? WRITES : UNDOS).map(re => re.exec(clean)).find(m => m?.[1]?.includes(MINE)), it = !/[ⓂⓄ]/.test(clean) && (write ? WRITE_IT : UNDO_IT).test(clean)
      const why = objection(c, next, body)
      if (!hit && !it) return why && new RegExp(write ? WRITE : UNDO, 'i').test(body) ? why : off(label)
      if (write && /已经|写回(?:好|过|成功|完)/.test(clean)) return off(label)
      if (why) return why
      return hit || namedNear(marked, i) ? '' : '这句原话里没有点名这个分支：请用户明确说是哪个分支'
    }
    case 'direct': {
      const rest = body.replace(NO_PACK, '').replace(PACK_NO, ''), noPack = rest !== body
      if (!noPack && !DIRECT.some(re => re.test(body))) return off('直接改项目、不要写回包')
      return objection(c, next, rest)
    }
    case 'self-done':
      if (!/(?:标|标记|设|算|记)(?:成|为|上|个|一下)?(?:已)?(?:完成|做完)|(?:自己|自动).{0,4}收(?:起来|掉|了)/.test(body)) return off('可以自己标成已完成')
      return objection(c, next, body, { when: false })
    case 'relax':
      if (ASK.test(body)) return refused.ask
      if (RELAX_NOT.test(body)) return refused.no
      return RELAX.test(body) ? '' : off('这条可以不守')
    case 'unlock': {
      const name = nameOfPath(input.path ?? '')
      const near = [marked[i], marked[i - 1], marked[i + 1]].filter(Boolean).join('').toLowerCase()
      if (!name || !near.includes(name)) return `用户这句话里没有点名 ${name || '这个文件'}`
      if (!TOUCH.test(body)) return off('可以动这个文件')
      if (/参考|照着|照抄|仿照|对照|根据|按照?|看|读|原样|保持/.test(body)) return off('可以动这个文件')
      return objection(c, next, body)
    }
    case 'change':
      if (!CHANGE.test(body) && !CHANGE.test(c.raw)) return off('动手改')
      if (/只看|只查|结论就行|报告就行/.test(body)) return refused.no
      return objection(c, next, body)
    default: {
      const s = SETTINGS[purpose]!
      if (!s.say.test(body)) return off(s.label)
      if (ASK.test(body)) return refused.ask
      return s.no ? '' : objection(c, next, body, { when: false })
    }
  }
}

/** 不许动的文件叫什么：最后一段；像 config/* 这种就往前找有字的那一段。至少两个字，找不到返回空。 */
export function nameOfPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').map(p => p.replace(/\*/g, '').replace(/\s+/g, '').toLowerCase()).filter(p => p.length >= 2)
  return parts.at(-1) ?? ''
}

/** 之后的消息又说先别了：前面那句就不算了。点没点名也只看切好的半句：引用来的那一段里有谁的名字，不算他点名。 */
export function takenBack(purpose: Purpose, later: ReadonlyArray<{ clauses: readonly Clause[] }>, names: readonly string[], others: readonly string[]): boolean {
  if (!['delete', 'done', 'direct', 'writeback', 'undo'].includes(purpose)) return false
  const words = purpose === 'direct' ? /(?:先|还是)?(?:别|不要)(?:再)?直接|还是(?:给|出)|先(?:给|出).{0,4}包|等等|先别|算了/ : /等等|先别|先不|别(?:删|动|收|标|写|撤)|留着|算了|不要(?:删|收|标|写|撤)/
  return later.some(({ clauses }) => clauses.some(c => words.test(c.text)) && (!names.length || namesOnly(clauses, names, others)))
}
/** 这几句点了这个分支的名，或者一个分支的名都没点。 */
function namesOnly(clauses: readonly Clause[], names: readonly string[], others: readonly string[]): boolean {
  const said = clauses.map(c => c.raw).join('\n')
  return namesThread(said, names, others) || !/[ⓂⓄ]/.test(mark(said, names, others))
}

// ---------- 派帮手（子 Agent） ----------
// 分支能派帮手，可只有他亲口说了才派：多派一个就多花他一份钱，还没人看着。所以这里比上面更严，拿不准一律当没说。
// 一句话要有“派 / 用 / 开 / 分给”这样的动作、说的是子 Agent、后面接着要做的事或者到此为止；前面不能有反对、有条件、说的是别人。
// 分三种：明白地说了的，当场算；客气地问的（能不能、是否可以、……吗），由插件弹卡片让他点头（wish，见 kid-permit.ts）；只是打听、说这个功能的，都不算。

/** 他要派、又没说几个时，最多派几个：少了他再说一句就行，多了花的是他的钱。这是没改过时的数，每个项目能自己定（kid-permit.ts 的 unsaidOf）。 */
export const KIDS_UNSAID = 3
/** 他让派几个。named：他说了数；没说的没有 count，最多几个是项目里定的，这里不管。wish：是客气地问的，要他点头才算。 */
export interface KidsAsk { count?: number; named: boolean; wish?: true }
/**
 * 这个分支叫什么、别的分支叫什么。relayed：话是在中控说的、转给了这个分支。only 是只转给了它，说的就是它，不用点名；
 * shared 是同一句话转给了几个分支：那里说的“派 5 个 agent”多半就是开五个分支，要点了名、或者说了“每个分支”才算。没有 relayed 的是在这个分支自己的对话里说的。
 */
export interface Whose { names: readonly string[]; others: readonly string[]; relayed?: 'only' | 'shared' }

const NOBODY: Whose = { names: [], others: [] }

/** 英文的词前后还连着字母、点、斜杠的，是文件名、代码里的名字，不算。 */
const WORD = '(?<![a-z0-9_./\\\\#@-])', WORD_END = '(?![a-z0-9_/\\\\-]|\\.[a-z0-9])'
const KID = `(?:子(?:agents?${WORD_END}|代理|助手|助理|智能体)|${WORD}sub[- ]?agents?${WORD_END}|帮手)`
/** 只说“agent”的，要带着数才算：光一个 agent 可能是他项目里的东西。 */
const AGENT = `(?:(?:${WORD}(?:ai|deepseek|claude|opus|sonnet|haiku|gpt|codex|gemini)[a-z0-9.-]* ?)?(?:${WORD}agents?${WORD_END}|智能体))`
const NUMBER = '\\d{1,3}|[一二两俩三仨四五六七八九十]{1,3}'
const AMOUNT = `(?:最多|至多|不超过|大概|大约|差不多|至少|起码|整)*(?:(?<n>${NUMBER})(?:(?:-|~|～|–|—|到|至|或者?|、)(?<m>${NUMBER}))?[多几]?(?:个|名|位|只|路)?|(?<some>好几|几|多|数|若干|很多|许多|不少|一些|一批|一组|一群)(?:个|名|位)?|(?<one>个))`
/** 数和“子 agent”中间：并行的、独立的、用什么模型的。只说“agent”的不许夹英文：“3 个 user agent”是别的东西。 */
const KIND = '(?:(?:并行|平行|同时|独立|单独|不同|新|专门|专职|后台|小|轻量|便宜|最强|强)的?){0,3}', MODEL = '(?:[a-z][a-z0-9. -]{0,30}(?:模型|思考强度|强度)?的?)?'
const SEND = '派(?:出去?|遣|给)?|(?:分|分派|指派|分配|分发|分摊|交|拆|拆分|丢|扔)给|分派|指派'
const EMPLOY = '(?<![打展离公分放张避切断召揭敞拉])开|(?<![一发引想看说提拿做])起|启动|启用|使用|利用|运用|采用|动用|调用|(?<![作费占复引通应可耐])用上?|(?<![协强空])调|叫上?|(?<![查寻])找|让|安排|分成|分为|(?<![部十百])分|(?<![起原后本从出下过回未向])来|请|(?<![a-z])(?:use|using|spawn|launch) (?=\\d*[^\\x21-\\x7e\\s])'
/** 这几个词平时多半是在说做功能（“增加 3 个子 agent”），后面写明去干什么才算。 */
const MAKE = '开启|新建|创建|建|新增|增加|加|搞|弄|需要'
const PUT = new RegExp(`(?:(?<send>${SEND})|${EMPLOY}|(?<make>${MAKE}))(?:给我|一下子?|你的)?(?:${AMOUNT})?${KIND}(?:${MODEL}(?<kid>${KID})|${AGENT})们?`, 'gi')
/** “子 agent 派 3 个”；“子 agent 并行做”“3 个 agent 一起查”；“一项一个子 agent”。 */
const KID_FIRST = new RegExp(`^(?<head>.*?)${KID}(?:的话)?(?:就|也|可以|给我|先|再|你|只|直接|多)*(?:派|开|用|来|起|要)${AMOUNT}(?<rest>.*)$`, 'i')
const TOGETHER = new RegExp(`^(?<head>(?:那|就|好的?|嗯|请|麻烦|你|帮我|给我|直接|现在|这次|这个任务|这件事|这个活|要|需要|我要|我想要|我希望|最好|一共|总共|还是|可以|#+|-|\\*|\\d+[.)]|\\s)*)(?:${AMOUNT}${KIND}(?:${MODEL}${KID}|${AGENT})|${KID})们?(?<rest>(?:并行|并发|同时|一起|一块|分头|分工|分别|各).*)$`, 'i')
const ONE_EACH = new RegExp(`^(?<head>.*?)(?<each>每|一)(?:个|项|条|块|份|处|步|类|种|页|张|章|段|篇)[^，最只限]{0,8}?一个${KIND}${MODEL}${KID}(?<rest>.*)$`, 'i')
const ENGLISH = new RegExp(`^(?<head>.*?)(?<![a-z])(?:use|using|spawn|launch|start|dispatch|deploy|run|with|across|among|between|into)\\s+(?:up to |at most |about |around )?(?:(?<n>\\d{1,3}|an?|one|two|three|four|five|six|seven|eight|nine|ten)\\s+|(?<some>a few|several|some|multiple|a couple of)\\s+)?(?:(?:parallel|separate|independent|different|concurrent|more|extra)\\s+){0,3}(?:(?<kid>sub[- ]?agents?)|agents?)${WORD_END}(?<rest>.*)$`, 'i')
/** 前半句说过子 agent，这半句只说个数：“……，开 3 个就行”“……，最多 2 个”。 */
const ONLY_COUNT = new RegExp(`^(?<head>.*?)(?<verb>派|开|用|起)?${AMOUNT.replace('?|(?<some>', '|(?<some>')}(?<rest>.*)$`, 'i')
const TOPIC = new RegExp(`${KID}们?(?:的话|呢|嘛|吧|不够|太|去|来|做|并行|一起|$)`, 'i')

/** 话说到“子 agent”为止，或者接着说要它们做什么。 */
const ENDS = /^(?:吧|呀|啊|哦|呗|哈|啦|嘛|就行了?|就好了?|就够了?|就可以了?|好了|即可|也行|左右|以内|[）)\s])*$/
const WORKS = /^\s*(?:一起|一块|并行|并发|同时|分头|分工|分别|各|每|轮流|去|来(?!回)|帮|给我|给你|把|将|对(?!话|应|象)|按|照|跟|从|在(?=后台|这|里)|负责|协助|配合|接着|继续|做|干|跑|查|看(?!板|起来|上去)|改|写|搞|弄|修|测|审|找|搜|读|翻|盯|试|处理|完成|执行|分析|研究|调研|调查|检查|核对|整理|重构|重写|实现|开发|优化|排查|验证|复查|复核|对比|统计|收集|梳理|生成|设计|规划|推进|加速|加快|提速|复现|补|清理|更新|[-—→(（:：]|(?:to|for|in|on|at|and|each|working|together|simultaneously|please|now)\b)/i
/** 动作是“派 / 分给”、又说了几个的，已经够明白：后面只要不是这些（在说子 agent 怎么样、或者“子 agent 的什么东西”）就算。 */
const ABOUT_THEM = /^(?:的|了|过|功能|按钮|页|列表|图标|名|数(?!据)|上限|限制|选项|设置|文件|代码|目录|工具|提示|模式|机制|能力|服务|状态|太|很|挺|会|能|可以|是|有|比|更|最|时|之后|以后|以前|之前|出错|失败|没|不|行|好(?!了)|怎|如何|合适|够|这|那|别|停|在(?!后台|这|里)|已|刚|贵|慢|快(?!点|速|些)|多|少|可能|得|要花|要不要|大概|大约|就(?!行|好|够|可以|去|这)|前(?!端)|先(?:跟|问|告诉|和)|[?？])/
/** 说的是已经发生的，不是要做的。 */
const HAPPENED = /^.{0,6}?(?:过了?(?!来|去|程)|完了|得(?=怎|不|很|挺|还))/
/** 同一个半句里（省略号、破折号后面）就收回了的。 */
const DROPPED = /算了|还是(?:不|别|我)|(?:不要|别|不)(?:再)?派/

/** 前半截里带“不 / 别 / 没”但不是反对的。 */
const FINE = /不同(?!意)|不少|不仅|不止|不只|不光|不管|不论|不过|不急|不超过|不断|分别|特别|级别|区别|类别|识别|个别|辨别|判别|性别|来不及|忙不过来|做不完|没空|没时间/g
const FORBID = /(?:不要|不用|不必|不许|不准|不能|不可以|不得|不想|不需要|不让|不该|不应该|别(?!的|人|处|名)|禁止|严禁|无需|无须|甭|勿)(?![^把将让给]{0,6}的)|谁让|谁叫|休想|避免|拒绝|反对|停止|暂停|取消|除了|代替|而不是/
const MAYBE = /如果|要是|假如|万一|(?<!相)等(?!等).{0,24}?(?:再|后|完|好|了)|到时候|下次|下回|回头|改天|晚点|晚些|明天|想想|考虑|必要|需要(?:时|的时候)|的话|实在|除非|不得已|酌情|看情况|视情况|你(?:自己)?(?:觉得|看着|判断|决定)|怕|(?<!完|好|了|成|出来)(?:之后|以后)|是否|有没有|难道/
/** 说的是能不能、会不会、以前、打算，不是现在要做。 */
const NOT_NOW = /(?<![功可性智职技效])能(?!力)|(?<!尽)可能|会(?!议|话|员|计)|支持|(?<!^|我|现在|这次)允许(?!你)|打算|准备|(?<![按照])计划|也许|本来|原来|已经|刚|之前|上次|上回|昨天|曾|当时|正在|在$|每次|经常|总是|老是|一般|通常|平时|默认|自动(?!化)|比如|例如|譬如|好比|假设|据说|听说|所谓|试过|以为|觉得|发现|看到|(?<!至)少$|限制|(?<![重优缺一有])(?:点|按)(?:一下|击|.{0,6}(?:就|后|时))|(?:实现|支持|增加|加|做|写|讨论|介绍|说明|解释|演示|模拟|测试|(?<!试)试|验证|检查|确认|优化|修复|修改|改|删|去掉)(?:一下|一?个|了)?$|(?:写|做|加|实现|新增|开发|设计)一?个.{0,8}(?:函数|方法|接口|按钮|开关|脚本|考题|用例|提示词|菜单|选项)$/
const SOMEONE = '别人|人家|对方|有人|大家|用户|中控|主控|总控|协调者|claude|codex|gemini|gpt|dsh|deepseek', DOING = '(?:能|可以|会|就|要|想|去|来|也|再|先|自己|直接|那边|里面?)*$'
const NOT_ME = new RegExp(`(?:${SOMEONE})们?${DOING}|(?<![帮给让跟和替叫])我(?:自己|这边|来|先|去)*$`, 'i')
/** 在分支自己的对话里，“它”“那个分支”说的是别人；在中控说的，就是前面点了名的、或者刚开的那个。光说“分支”的，在这里是在讲这个功能。 */
const NOT_ME_HERE = new RegExp(`(?:它|他|她)们?${DOING}|那(?:个|边的?)分支$|(?<!这个?|本)分支(?:里面?)?$`, 'i')
const ELSEWHERE = /(?:别的|其他|其它|另一个|另外的?|隔壁)(?:那个|的)?分支(?!的)/
const QUOTING = new RegExp(`(?:它|他|她|客户|老板|同事|文档|网上|文章|readme|${SOMEONE})[^，。的]{0,6}(?:说|写|讲|建议|提到|要求)|你(?:刚才?|之前|上面)?说|(?:加|写|改成|填|显示|提示|文案|标题|一句|考题|例子?|功能|问|叫|回复|输出)[^：:]{0,6}[：:]`, 'i')
/** 客气地问的几种：放在“派”前面的，和放在一句话末尾的。去掉以后剩下的，要和明白说的一样站得住。 */
const POLITE = /我?想?请?问(?:你)?一?下|能不能够?|可不可以|可以不可以|是否(?:可以|能够?|要|需要)?|能否|可否|要不要|需不需要|该不该|是不是(?:可以|能|要|该|应该)|要不(?!是|然)|不如|考虑(?:一下|下)?|(?:can|could|would|should|shall|may) (?:you|we|i)(?: please)?|is it (?:possible|ok|okay|fine) to/gi
const PLEASE = /(?:(?:可以|(?<![并进执可施])行|好|成|合适)(?:吗|么|不)|行不行|好不好|可不可以|可以不可以|怎么样|如何|(?<![什怎那这多])[吗么]|呢)[？?]*$|[？?]+$/
/** “你能派 3 个……吗”“你觉得派 3 个……怎么样”：这两种要连着末尾那半截才算客气地问。 */
const YOU_CAN = /(?<=^|你|我们|咱们|这里|这次|这个任务|现在|还|再|也)能够?(?=(?:帮我|给我|直接|再|也|先|多)*$)|你(?:觉得|看)$/
/** 只是在打听：贵不贵、快不快、派了没有。 */
const WONDERS = /(?:会(?:不会)?(?:更|很|太|比).{0,6}|会不会.{0,8}|多少钱?|多久|多长时间|更(?:快|慢|好|贵|省).{0,2}|划算|靠谱|了吗|了没有?|过吗|什么意思|有(?:用|必要))(?:吗|呢|么)?[？?]*$/
const NO_ENGLISH = /(?<![a-z])(?:not|never|no|without|\w+n[’']t|cannot|avoid|stop|instead|if|when|whenever|unless|should|could|would|can (?:we|i|it|they|you)|do(?:es)? (?:we|i|you|they|it)|did|is|are|was|were|has|had|will|might|how|why|what|which|who|whether|ability|supports?|allows?|feature|they|he|she|users?|already|previously|before|after)(?![a-z])/i
/** 后半句整句就是在收回。 */
const NEVER_MIND = /^(?:算了|先别|先不|先等等?|等等|等一下|等会儿?|还是(?:算了|别|不)|不要|不用|不行|不对|不+|取消|别)(?:了|吧|派|开|用|急|先|它|这样)*$/
/** 改口：前面说的数不算，以这句为准。 */
const CORRECTS = /还是|改成|换成|只/
const THEN_ASKS = /^(?:你说呢|(?:可以|行|好|这样|对|是|成).{0,4}(?:吗|不|[？?])|你觉得|你看(?:呢|行|好|可以|怎么样|如何)|怎么样|如何|能不能|是不是|合适)/, THEN_WONDERS = /^(?:会不会|会更|是不是更|能不能更|有没有必要|(?:大概)?要?多(?:久|少).{0,4}$|快不快|贵不贵|划算|怎么(?!样)|为什么)/

const NAMES_KID = new RegExp(`${KID}|${AGENT}`, 'i')
/** 这半句拿来认的样子：分支名换成记号，引号里的遮掉，中文前后的空格去掉（英文词之间的留着），全角数字换成半角。名字里就写着子 agent 的不换：分支名常常就是照他那句话起的。 */
function kidsBody(c: Clause, { names, others }: Whose): string {
  const plain = (list: readonly string[]) => list.filter(n => !NAMES_KID.test(n))
  return strip(mark(c.raw, plain(names), plain(others)).replace(QUOTED, m => '□'.repeat(m.length)).replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)).replace(/(?<=[^\x21-\x7e\s])\s+|\s+(?=[^\x21-\x7e\s])/g, '').trim())
}
const ENGLISH_NUMBERS = ['a', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
/** “12”“十二”“二十”“两”；“三四”“三五”这种挨着说的，取大的那个。 */
function numberOf(s: string): number {
  if (/^\d+$/.test(s)) return Number(s)
  if (/^[a-z]+$/i.test(s)) return Math.max(1, ENGLISH_NUMBERS.indexOf(s.toLowerCase()))
  const digit = (c: string): number => '零一二三四五六七八九'.indexOf(c.replace(/[两俩]/, '二').replace('仨', '三')), [tens, ones] = s.split('十')
  return ones === undefined ? digit(s.at(-1)!) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0)
}

interface KidsHit { head: string; rest: string; wish?: boolean; groups: Record<string, string | undefined>; /** 每样东西一个：一共几个他没说 */ each?: boolean; english?: boolean; /** 这半句只有个数 */ extra?: boolean }
/** 半句里说到派帮手的各处。before：前面的半句说到过子 agent（topic），或者已经要了（asked），这半句就可以只说个数。 */
function kidsHits(body: string, before: '' | 'topic' | 'asked'): KidsHit[] {
  const hits: KidsHit[] = [...body.matchAll(PUT)].filter(m => m.groups!.kid || m.groups!.n || m.groups!.some)
    .map(m => ({ head: body.slice(0, m.index), rest: body.slice(m.index + m[0].length), groups: m.groups! }))
  for (const re of [KID_FIRST, TOGETHER, ONE_EACH, ENGLISH]) {
    const g = re.exec(body)?.groups
    if (!g || (re === ENGLISH && !g.kid && !g.n && !g.some) || (re === TOGETHER && /了(?!吧|$)|过|会|能|的(?:时候|话)/.test(g.rest!))) continue
    hits.push({ head: g.head!, rest: g.rest!, groups: g, ...re === ONE_EACH ? { each: true } : {}, ...re === ENGLISH ? { english: true } : {} })
  }
  const only = before && !hits.length ? ONLY_COUNT.exec(body)?.groups : undefined
  if (only && (only.verb || (before === 'asked' && /^(?:还是|改成|换成|只要?|就|那|共|一共|总共)*$/.test(only.head!)))) hits.push({ head: only.head!, rest: only.rest!, groups: only, extra: true })
  return hits
}
/** 后面接得上吗。 */
function restFits({ rest, groups: g }: KidsHit): boolean {
  if (HAPPENED.test(rest) || DROPPED.test(rest)) return false
  return WORKS.test(rest) || (!g.make && ENDS.test(rest)) || Boolean(g.send && (g.n || (g.kid && g.some)) && !ABOUT_THEM.test(rest))
}
/** “的”、冒号前面说的是活（“没做完的”“登录页的重构”），只留后面这一截。 */
const nearest = (head: string): string => head.slice(Math.max(...['的', '：', ':'].map(c => head.lastIndexOf(c))) + 1)
/** 前面有没有不算数的：反对、在问、有条件、不是现在要做、说的是别人。 */
function headFits({ head, english }: KidsHit, relayed: boolean): boolean {
  if (english) return !NO_ENGLISH.test(head)
  const all = head.replace(HARMLESS, '').replace(FINE, ''), near = nearest(all)
  return ![ASK, MAYBE, FORBID, QUOTING, ELSEWHERE].some(re => re.test(all)) && ![NO, NOT_NOW, NOT_ME, ...relayed ? [] : [NOT_ME_HERE]].some(re => re.test(near))
}
const NEW_BRANCH = /(?:开|建|起)(?:出?一?个|一条)?(?:新的?)?分支/
/** 说的是不是这个分支。before 是前面的几个半句。在中控说的，没点名就往前找最近说到的是哪个：点了它的名、刚说新开一个分支，都是它。 */
function kidsHere(before: readonly string[], body: string, { head }: KidsHit, relayed: Whose['relayed']): boolean {
  if (body.includes(MINE) && (relayed || head.includes(MINE))) return true
  if (!relayed) return !nearest(head).includes(OTHER)
  if (head.includes(OTHER)) return false
  if (relayed === 'shared') return /每个分支$|分支各自?$/.test(head) || (Boolean(before.at(-1)?.includes(MINE)) && !before.at(-1)!.includes(OTHER) && !/再|另|还(?!是)|又/.test(head))
  const near = [...before].reverse().find(b => /[ⓂⓄ]/.test(b) || NEW_BRANCH.test(b))
  return !near || near.includes(MINE) || !near.includes(OTHER) || NEW_BRANCH.test(near)
}
/** 这半句是不是在让这个分支派：明白说的、客气地问的（wish），都不是就没有。unsure：这半句或后半句在问。 */
function kidsHit(bodies: readonly string[], i: number, before: '' | 'topic' | 'asked', relayed: Whose['relayed']): KidsHit | undefined {
  const body = bodies[i], next = bodies[i + 1] ?? '', earlier = bodies.slice(0, i), nextAsks = THEN_ASKS.test(next) && !kidsHits(next, '').length
  if (NEVER_MIND.test(next) || THEN_WONDERS.test(next) || WONDERS.test(body)) return undefined
  for (const hit of kidsHits(body, before)) {
    const ends = PLEASE.test(hit.rest), rest = hit.rest.replace(PLEASE, '')
    let head = hit.head.replace(POLITE, '')
    const wish = ends || nextAsks || head !== hit.head
    if (ends) head = head.replace(YOU_CAN, '')
    // “分支开出来以后派”：话转到它这里时，分支已经开出来了
    if (relayed) head = head.replace(/等?(?:这个|那个|新的?)?分支(?:开|建|起)(?:出来|起来|好|完|了)*(?:之后|以后|后|就|再)*/, '')
    // 前面说了开几个分支的，“每个派 2 个”“各派 2 个”说的是每个分支
    if (relayed && earlier.some(b => b.includes('分支'))) head = head.replace(/(?:每个|各自?)$/, '每个分支')
    const plain = { ...hit, head, rest, ...wish ? { wish } : {} }, g = hit.groups
    if (!restFits(plain) || !headFits(plain, Boolean(relayed)) || !kidsHere(earlier, body, plain, relayed)) continue
    // 光一句“能不能派子 agent”是在打听；说了几个、说了去做什么、或者前后还有别的话的，才是想派。“派几个合适”是在问数
    if (wish && !(g.n || g.one || g.some || WORKS.test(rest) || bodies.some((b, j) => j !== i && b.length > 3 && !THEN_ASKS.test(b)))) continue
    if (wish && /(?:插件|程序|系统|软件)(?:里面?|也|可以|能)*$/.test(head)) continue
    if (g.some && /(?:合适|够)(?:吗|呢)?[？?]*$/.test(body)) continue
    return plain
  }
  return undefined
}
/** 又说到一处，合起来是几个。“再派 2 个”加上去，“还是派 3 个”换掉，别的取大的（同一拨常常说两遍）；说过几个了，后面光一个数的多半说的是别的。 */
function kidsTotal(ask: KidsAsk | undefined, { head, groups: g, each, extra }: KidsHit): KidsAsk | undefined {
  const said = g.n ? Math.max(numberOf(g.n), g.m ? numberOf(g.m) : 0) : g.one ? 1 : undefined
  const perItem = each || /每(?!次|一?个分支)/.test(head) || (said === 1 && /一(?:个|项|条|块|份|处|步|类|种|页|张|章|段|篇).{0,8}$/.test(head))
  if (said === undefined || perItem) return ask ?? { named: false }
  if (said === 0) return ask
  if (ask?.count === undefined || CORRECTS.test(head)) return { count: said, named: true }
  return extra ? ask : { count: /再|另|额外|还/.test(head) ? ask.count + said : Math.max(ask.count, said), named: true }
}

/**
 * 他说的这条消息，有没有让这个分支派帮手、派几个。没有、拿不准的都是空的。
 * 一个半句一个半句地看：后面又说算了、别派的，前面要的就不算了；没说几个的，看别的半句补没补数。有一句是明白说的，就照明白的那几句算。
 */
export function kidsAsked(clauses: readonly Clause[], whose: Whose = NOBODY): KidsAsk | undefined {
  const bodies = clauses.map(c => kidsBody(c, whose))
  let ask: KidsAsk | undefined, topic = false
  for (const [i, body] of bodies.entries()) {
    if (NEVER_MIND.test(body)) { ask = undefined; continue }
    const hit = kidsHit(bodies, i, ask ? 'asked' : topic ? 'topic' : '', whose.relayed)
    if (hit?.wish ? !ask || ask.wish : hit) {
      const total = kidsTotal(ask?.wish && !hit!.wish && !hit!.extra ? undefined : ask, hit!)
      ask = total && { count: total.count, named: total.named, ...hit!.wish || (hit!.extra && ask?.wish) ? { wish: true } : {} }
    }
    // “查完就不要再派了”“不要派更多”说的是别超过，不是不派
    else if (ask && !hit && !/再|更多|多派/.test(body) && offIn(body)) ask = undefined
    topic ||= TOPIC.test(body)
  }
  return ask
}

const NOD = /^(?:那|就|嗯+|好+的?|行|可以的?|没问题|同意|确认|对|是的?|要|派|ok|okay|yes|sure|吧|啊|呀|了|[!\s])+$/i
const NOD_COUNT = new RegExp(`^(?:那|就|好的?|行|可以|先|只|要)*派?${AMOUNT}(?:${KIND}(?:${KID}|${AGENT}))?(?:吧|就行|就好|就够了?|即可)*$`, 'i')
/** 问他派不派 want 个的卡片还摆着，他没点、打了一句：点头的给出派几个（光说好就是 want），别的都是 0，不派。 */
export function kidsReply(clauses: readonly Clause[], want: number): number {
  let count = clauses.length ? want : 0
  for (const body of clauses.map(c => kidsBody(c, NOBODY))) {
    if (NOD.test(body)) continue
    const n = NOD_COUNT.exec(body)?.groups?.n
    if (!n) return 0
    count = numberOf(n)
  }
  return count
}

const NOT_TO = '(?:不要|不用|不必|不许|不准|不能|不需要|不想|不|别|甭|勿|禁止|停止|暂停|无需|取消|没有?(?:让|叫|说)(?:过|你)*|谁(?:让|叫)你?)'
const TO_SEND = '(?:派出?|开|用|使用|启动|启用|调用|叫|让|找|安排|起|交给|分给|拆给)'
const OFF = [
  // 不要派子 agent、不需要子 agent；不要再派了；子 agent 不要了、都停掉
  new RegExp(`${NOT_TO}(?:再|继续|又|给我|先|同时|任何|什么)*(?:${TO_SEND}(?:${AMOUNT.replace(/\?<\w+>/g, '?:')})?)?(?:任何|什么|新的?|更多的?|别的|其他的?)*(?:${KID}|${AGENT})(?!.*${KID})`, 'i'),
  new RegExp(`${NOT_TO}(?:再|继续|又|给我|先|往下|接着)*(?:派|开)(?:人|新的|它们|了|吧|啦)*$`),
  new RegExp(`${KID}们?(?:就|都|也|先|全部?|给我|暂时|那边|可以|那几个)*(?:不要|不用|不需要|别|不|停(?:下来?|一下|掉|了|止)?|撤掉?|取消|算了|关掉?|收掉?|收工)(?:再)?(?:派|开|用)?(?:了|吧|先)*$`, 'i'),
  /(?<![a-z])(?:no|without|don[’']?t|do not|stop|cancel|kill|avoid|never)(?![a-z])(?! more than)[^,.;]{0,30}(?<![a-z])(?:sub[- ]?agents?|agents)(?![a-z])/i,
]
/** 叫停的话，和叫它先放放的话；都要整个半句就是在说这个。 */
const HALT = '停(?:下来?|一下|一停|住|手|止|掉|了)?|暂停(?:一下)?|打住|别(?:做|干|搞|弄)|不[用要](?:再|继续)?做了|不做|(?:stop|pause|halt)(?: please)?', PARK = '放一放|先放着|先放一下|缓一缓|先缓缓'
const TO_IT = `^(?:好的?|嗯|行了?|那|就|你|都|全部?|所有|先|请|麻烦|让|叫|把|它们?|这[个块些边]?|那[个块些边]|分支|${KID}们?|现在|马上|立刻|赶紧|快|可以|给我|我说|手上|手头|的|活|事|工作|和|、|也|停|please |ok |just |[${MINE}${OTHER}\\s.])*`, SO = '(?:了|吧|啊|先|\\s|~)*(?:$|[手我等])'
/** 叫它停下。“停止按钮”“做完就停”“点一下暂停”说的是活，不算。后面能跟着“我看看”“手上的”。 */
const STOPS = new RegExp(`${TO_IT}(?:${HALT}|${PARK})${SO}`, 'i'), HALTS = new RegExp(`${TO_IT}(?:${HALT})${SO}`, 'i')
/** 光说不要了、取消、算了的。“这个不要了”“取消登录按钮”多半说的是活，不算。 */
const GIVES_UP = /^(?:好的?|嗯|行了?|那|就|都|全部?|先|我|也|整个|它们|\s)*(?:(?:算了|不要了|取消(?:掉|了)?)[吧啊了\s]*)+$/
/** 先放着、晚点、缓一缓、等一下这类。 */
const LATER = /^(?:好的?|嗯|行|那|就|都|先|我|你|这个?|那个?|它们?|\s)*(?:放着|放一?下|放一放|晚点|晚些|待会|等会|等一?下|等等(?!都)|缓一?缓|缓一下|回头再)/
/** 只说“等等”“算了”的：先不派新的，正在做的不为这个停。 */
const WAITS = /^(?:那|就|先)*(?:算了|等等|等一下|等会儿?|先等|别动)(?:吧|啊|先)*$/
/** 停掉那几个子 agent、取消所有子 agent。 */
const STOP_THEM = new RegExp(`(?<!不要|不用|不能|[不别没])(?:停(?:下|掉|止|了)?|叫停|取消|撤(?:掉|回|销)?|关(?:掉|了|闭)|收(?:掉|回)|结束)(?:所有|全部|那些|这些|那几个|这几个|那|这|你的|派出去的|${NUMBER}|个|的)*${KID}们?(?:了|吧)*$`, 'i')
/**
 * 他明明白白叫停了没有。叫停的规矩只有这一份：分支正派着帮手的，照它当场停掉帮手（service.kidsNote）；派帮手的许可，照它当场收回（kidsCalledOff）。
 * 认错了，帮手做到一半的就白做了，所以只认整个半句就是在说停的。
 */
export const callsOff = (said: readonly Clause[]): boolean => said.map(c => kidsBody(c, NOBODY)).some(b => STOPS.test(b) || STOP_THEM.test(b))
/**
 * 停着等他办事的帮手（kid-blocked.ts）还等不等。只有停着的、没有正在干活的时候，“先放着、晚点、缓一缓”这类话不算叫停，它接着等；
 * 说“停、不要了、取消、算了”才算。同一条里两样都有，叫停的算数。有正在干活的时候照 callsOff（service.kidsNote）。
 */
export const endsWork = (said: readonly Clause[]): boolean => said.map(c => kidsBody(c, NOBODY)).some(b => HALTS.test(b) || GIVES_UP.test(b) || STOP_THEM.test(b))
/** 他说算了、停、不要了，说的又不是别的分支：正摆着的确认卡片收走（confirm.ts）。怎么说才算，就是上面两份。 */
export const givesUp = (said: readonly Clause[], names: readonly string[], others: readonly string[]): boolean => (endsWork(said) || callsOff(said)) && (!names.length || namesOnly(said, names, others))
/** 他说的是先放着、晚点再说，没有叫停。 */
export const putsOff = (said: readonly Clause[]): boolean => !endsWork(said) && said.map(c => kidsBody(c, NOBODY)).some(b => LATER.test(b))
/** 太多、超过几个：说的是别派那么多，不是不派。帮手自己不许再派的，说的也不是这个分支。 */
const offIn = (body: string): boolean => !/太多|超过|那么多|这么多|多于/.test(body) && !new RegExp(`${KID}.*${NOT_TO}.*${KID}`, 'i').test(body) && OFF.some(re => re.test(body))

/** 他这条消息里有没有这样的半句，说的又是这个分支（在中控没点名的，算所有分支）。在问的不算。 */
function kidsOff(clauses: readonly Clause[], whose: Whose, says: (body: string) => boolean): boolean {
  const bodies = clauses.map(c => kidsBody(c, whose)), named = bodies.some(b => /[ⓂⓄ]/.test(b))
  return bodies.some((b, i) => says(b) && !ASK.test(b) && (!named || namedNear(bodies, i)))
}
/** 他这条消息是不是在叫停、或者说不要再派了。 */
export const kidsCalledOff = (clauses: readonly Clause[], whose: Whose = NOBODY): boolean => kidsOff(clauses, whose, b => offIn(b) || STOPS.test(b) || STOP_THEM.test(b) || WAITS.test(b))
/** 上面那些里，说的就是不派子 agent 的；光叫它停一停、等一等的不算。分支自己能定派不派时，他这么说过，这件活就一直不派（kid-permit.ts）。 */
export const kidsRefused = (clauses: readonly Clause[], whose: Whose = NOBODY): boolean => kidsOff(clauses, whose, b => offIn(b) || STOP_THEM.test(b))
