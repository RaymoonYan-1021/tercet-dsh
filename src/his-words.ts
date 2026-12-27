/**
 * 模型想把一句话记成“用户定的”，先过这里（只此一个入口，tools-memory.ts 叫它）：给它要记的那一句（text）和模型摘来的他的原话（quote），
 * 它答复“就记这一句”（line），或者“只能当参考”和为什么（why）。要摆卡片请他点头的，卡片上写的也是这里给的 line：他点头的那一句，先保证没被抠过字。
 *
 * 只比字，不猜意思（见 AGENTS.md）。哪些字是他打的，还是 consent.ts 的 clausesOf 那一份切法；这里只定“记哪几个字”：
 *  1. 模型写的那一句，正好是他原文里从头到尾完整的一个或连着的几个半句，而且是那句话打头的：就记那几个半句。后面还有没记上的，标成“一截”，那一整句（rest）当场写给他看，以后每个对话照做之前也叫它先看整句。
 *  2. 前面还有别的半句的（“等客户确认了，再删旧接口”里摘“再删旧接口”），不单记这一截，记那一整句：管着后面的条件、否定多半在前面，砍掉了就是反的。只有光一个“记住”的（BARE）可以不带。
 *  3. 对不上（少了、多了、换了字，调了先后，从半句中间截起的）：不看模型写的，记他原文里的一整句（sentencesOf）。模型给的 quote 只拿来找是哪一句，它自己就可能是截出来的（“不要用红色按钮”里截“用红色按钮”）。
 *  4. 一行以冒号收尾、下面跟着几行的：摘其中几行，标题那一句跟着一起记（“以下都不要做： - 自动写回项目”）。单子里别的几行没带上，不算少了什么。
 *  5. 记下的字一律从他原文里取，不取模型写的：找的时候大小写、全角半角、符号都不计较，“> 30 秒”“-5 度”“API_Key”存的时候还是他打的样子。问号留着，去掉了问句就成了要求。
 *  6. 整句（连标题）太长的不截断（会截掉条件和否定），里面完整的半句也不单摘；两段话中间隔着引用行、代码块的不拼成一句；光一行标题的，下面的几行没带上，看不出说的是什么：都只当参考。
 */
import { sentencesOf } from './consent.js'
import { MEMORY_TEXT, REST_UNKEPT } from './orchestrate.js'
import { looksSecret } from './secret.js'
import { humanMessages, onlyQuoted, saidIn, verifyUserQuote, type Said } from './service.js'
import { alike, overlap } from './tools-memory.js'
import type { HostAgent } from './types.js'
import { clip, plainWords, seen } from './util.js'

/** 跟着一条记忆存的原话最多多长：他那条消息太长时，从那一整句往两边留。 */
export const QUOTE_KEPT = 500

export interface HisWords {
  /** 记成他定的，就记这一句。没有就是只能当参考 */
  line?: string
  /** 有这一项，就是只记了他那句话打头的一截、后面的没记上，这是那一整句（在一行标题下面的，连着标题）：要当场写给他看，摆卡片时和 line 一起摆出来 */
  rest?: string
  /** 存下来只给他自己看的原话：他那条消息里亲手打的部分 */
  quote?: string
  /** 核对给的编号（verifyUserQuote 的 id），摆卡片时当凭据 */
  proof?: string
  /** 只能当参考的原因。elsewhere：话是他说的，可要记的不在里面（“记住这个”）；long、short：他那一整句太长、太短；split：中间隔着引用行、代码块；head：只是一行标题，下面的几行没带上；clicked：是他点的选项，选项是模型写的；unfound：他没打过这句 */
  why?: 'elsewhere' | 'long' | 'short' | 'split' | 'head' | 'clicked' | 'unfound'
  /** 连参考也不记：原因，直接回给模型 */
  refuse?: string
}
/** 确实是他说的（点的），却没能记成他定的：对话里要留一行告诉他。 */
export const missed = (his: HisWords): boolean => his.why !== undefined && his.why !== 'unfound'

export const SECRET_NO = '没记：里面像是带着密码、密钥或令牌。项目记忆每个分支都看得到，这些不能放进来。只写去哪里找、不写它本身，再记一次。要是用户让你记的，用一句话告诉他没记下、为什么。'

/**
 * 从头到尾就是“记住”的半句（前面最多带“请、你、要”，后面最多带“了”）：丢掉的全是它，不算丢了东西，不然他最常说的“记住，……”每一条都要带着“记住”、都标着“一截”，真少了条件的反而看不出来。
 * 不许往里加别的词（“记一下”“别忘了”照样算一个半句，跟着整句一起记），再加就成了猜意思的词表。
 */
const BARE = /^[，,。.；;、：:！!…]*[请你要]{0,3}记住了?[，,。.；;、：:！!…]*$/
type Range = readonly [from: number, to: number]
/** 每个半句在原文里从哪到哪。 */
function seatsOf({ raw, clauses }: Said): Range[] {
  let at = 0
  return clauses.map((c) => { const start = Math.max(at, raw.indexOf(c.raw, at)); at = start + c.raw.length; return [start, at] as const })
}
/** 从原文里取出第几个半句到第几个半句，原样，换行也在。中间夹着不是他的话（引用行、代码块）的取不出来。 */
function cut(m: Said, [from, to]: Range): string | undefined {
  const seats = seatsOf(m), text = m.raw.slice(seats[from]![0], seats[to]![1])
  return text.replace(/\s+/g, '') === m.clauses.slice(from, to + 1).map(c => c.text).join('') ? text : undefined
}
/** 记下来的样子：排成一行，尾巴上的逗号、句号不要，别的一个字不动。 */
const oneLine = (text: string): string => seen(text.replace(/\s+/g, ' ')), asLine = (text: string): string => oneLine(text).replace(/[。，,；;、\s]+$/, '')
/**
 * 和要记的这一句字都一样的那一截：连着的几个半句，从头到尾完整。能单独摘出来的只有逗号、分号、句末标点、换行隔开的（clausesOf 就切在这些地方）；
 * 空格、顿号、冒号、破折号、括号隔开的不算（“不要：用红色按钮”），夹在英文、数字中间的逗号问号也不算（1,000、网址）：这些都按整句记。
 */
function sameRun(m: Said, sentences: readonly Range[], text: string): Range | undefined {
  const want = plainWords(text), words = m.clauses.map(c => plainWords(c.text)), seats = seatsOf(m), found: Range[] = []
  const glued = (i: number): boolean => seats[i]?.[1] === seats[i + 1]?.[0] && /[!-~][!?;,]+[!-~]$/.test(m.raw.slice(0, (seats[i + 1]?.[0] ?? 0) + 1).slice(-12))
  for (let i = 0; want && i < words.length; i++) for (let j = i, run = ''; j < words.length && run.length < want.length; j++) if (words[i] && words[j] && (run += words[j]) === want && !glued(i - 1) && !glued(j)) {
    // 挨着的半句只有表情、符号的（“自动写回，👎”），连着它的那几种也算上：摘的是哪一种，下面按标点、符号比
    for (let a = i; a >= 0 && (a === i || !words[a]); a--) for (let b = j; b < words.length && (b === j || !words[b]); b++) found.push([a, b])
  }
  // 同样的字他说了好几遍：标点也一样的先要（“……？”和“……”是两回事），再要自己就是一整句的
  const exact = (r: Range): boolean => asLine(pieceOf(m, r)).replace(/\s+/g, '') === asLine(text).replace(/\s+/g, ''), complete = ([a, b]: Range): boolean => sentences.some(s => s[0] === a) && sentences.some(s => s[1] === b)
  return found.find(r => exact(r) && complete(r)) ?? found.find(exact) ?? found.find(complete) ?? found[0]
}
/** 这几个字在他这条消息里的哪几个半句里；同样的字有好几处的，都给。 */
function placesOf(m: Said, quote: string): Range[] {
  const want = quote.replace(/\s+/g, ''), out: Range[] = []
  for (let at = m.text.indexOf(want); at >= 0; at = m.text.indexOf(want, at + 1)) {
    let pos = 0
    const hit = m.clauses.flatMap((c, i) => { const from = pos; pos += c.text.length; return pos > at && from < at + want.length ? [i] : [] })
    out.push([hit[0]!, hit.at(-1)!])
  }
  return out
}
/**
 * 管着这几句的标题：一行以冒号收尾，它下面紧跟着的几行（到空行为止；标题和头一行中间空着一行的也算）都归它管（“以下都不要做：”下面一行一条），光记其中一行就反了。
 * 上面不止一行标题、又不是紧挨着的（“要做的：”几行、“不要做的：”几行），分不清哪一行管到哪：从头一行标题起，整段都要。光一个“记住：”的不算标题。
 * 只认这一种结构，不认“以下”“下面”这类词。标题不带冒号的、一句话中间随手换行的，认不出来，不往下补（见 AGENTS.md）。
 */
function headsOf(m: Said, sentences: readonly Range[], [from]: Range): Range[] {
  const seats = seatsOf(m), gap = (i: number): string => m.raw.slice(seats[i]![1], seats[i + 1]![0]), out: Range[] = []
  for (let k = sentences.findIndex(s => s[0] === from) - 1; k >= 0; k--) {
    const last = sentences[k]![1], between = gap(last), head = /[:：]$/.test(m.clauses[last]!.raw) && between.includes('\n')
    if (/\n[^\S\n]*\n/.test(between) && !(head && !between.trim())) break
    if (head && lost(m, sentences[k]!)) out.unshift(sentences[k]!)
  }
  return out.every((h, i) => !i || out[i - 1]![1] + 1 === h[0]) ? out : [[out[0]![0], from - 1]]
}
/** 没记上这几个半句，算不算丢了东西：光一个“记住”的不算。 */
const lost = (m: Said, [from, to]: Range): boolean => m.clauses.slice(from, to + 1).some(c => !BARE.test(c.text))
const pieceOf = (m: Said, r: Range): string => seen(cut(m, r) ?? m.clauses.slice(r[0], r[1] + 1).map(c => c.raw).join('\n'))
/** 说的是不是同一件事：只用来找是他的哪一句，不用来定记哪几个字。太短的句子换了先后，按字对得上就算。 */
const related = (a: string, b: string): boolean => { const sorted = (x: string): string => [...plainWords(x)].sort().join(''); return overlap(a, b) || alike(a, b) || sorted(a) === sorted(b) }
/** 存下来的原话：他那条消息里亲手打的部分；太长时从那一整句往两边留。整条里哪儿带着密钥，就只留那一整句，那一整句也带着就不留。 */
function keptOf(m: Said, sentences: readonly Range[], sentence: Range): string | undefined {
  const own = seen(cut(m, [0, m.clauses.length - 1]) ?? sentences.map(s => pieceOf(m, s)).join('\n')), part = pieceOf(m, sentence)
  if (looksSecret(m.raw) || looksSecret(own)) return looksSecret(part) ? undefined : clip(part, QUOTE_KEPT)
  if (own.length <= QUOTE_KEPT) return own
  const room = Math.max(0, QUOTE_KEPT - part.length), at = Math.max(0, own.indexOf(part)), from = Math.max(0, Math.min(at - Math.floor(room / 2), own.length - QUOTE_KEPT)), to = from + QUOTE_KEPT
  return (from ? '……' : '') + clip(own.slice(from), QUOTE_KEPT) + (to < own.length ? '……' : '')
}

/** holder：在分支里就是那个分支，在中控就是项目。 */
export function hisWords(agent: Pick<HostAgent, 'session'>, holder: Parameters<typeof saidIn>[0], text: string, quote: string): HisWords {
  if (quote.length < 2) return { why: 'unfound' }
  const known = saidIn(holder), find = (skip: readonly string[]) => verifyUserQuote(agent, quote, { purpose: 'any', ...known, onlyKids: [...known.onlyKids ?? [], ...skip] })
  // 先只在他亲手打的里面找。点选项的那几条不算：选项是模型写的，他点一下，不能就成了长期照着做的要求
  const typed = find(known.clicked ?? []), heard = typed.ok || typed.guessed ? typed : find([])
  // 照灰字原样发出去的（suggest.ts）：记成他定的不行，悄悄只当资料他又以为记住了，所以不记，请他自己说
  if (heard.guessed) return { refuse: `没记：${heard.reason}。` }
  const m = heard.ok ? humanMessages(agent, known.edits, known.noted, known).find(x => x.id === heard.id!.split('|')[0]) : undefined
  if (!m) return { why: 'unfound' }
  if (!typed.ok) return { why: 'clicked' }

  const sentences = sentencesOf(m.clauses), around = ([a, b]: Range): Range => [sentences.find(s => s[1] >= a)![0], sentences.find(s => s[1] >= b)![1]]
  const places = placesOf(m, quote).map(around), about = (r: Range): boolean => related(text, m.clauses.slice(r[0], r[1] + 1).map(c => c.raw).join(' '))
  // 摘来的是好几句：只要说到这件事的那几句（头一句到末一句）；单看哪一句都对不上、连起来才对得上的，全要。
  // 对上的有标题、也有它下面的一行：从那一行算起（标题后面会自己带上），不然中间没说到的几行也跟着进来
  const among = ([a, b]: Range): Range | undefined => {
    const hit = sentences.filter(s => s[0] >= a && s[1] <= b && about(s))
    while (hit[1] && headsOf(m, sentences, hit[1]).some(h => h[0] <= hit[0]![0] && hit[0]![1] <= h[1])) hit.shift()
    return hit.length ? [hit[0]![0], hit.at(-1)![1]] : about([a, b]) ? [a, b] : undefined
  }
  // 引号里的那几个字单摘出来，不算他说的（verifyUserQuote 也是这一条规矩）
  const run = onlyQuoted(m, plainWords(text)) ? undefined : sameRun(m, sentences, text)
  const sentence = run ? around(run) : places.map(among).find(r => r)
  const kept = keptOf(m, sentences, sentence ?? places[0]!), no = (why: HisWords['why']): HisWords => ({ why, ...kept ? { quote: kept } : {} })
  if (!sentence) return no('elsewhere')
  // 摘的那一截前面还有别的半句：不单记它，记那一整句。管着它的标题一起记
  const took = run && !lost(m, [sentence[0], run[0] - 1]) ? run : sentence, heads = headsOf(m, sentences, sentence)
  if (cut(m, took) === undefined || (heads.length && cut(m, [heads[0]![0], sentence[1]]) === undefined)) return no('split')
  const say = (r: Range): string => asLine([...heads, r].map(x => oneLine(pieceOf(m, x))).join(' ')), line = say(took), all = say(sentence), part = lost(m, [took[1] + 1, sentence[1]])
  if (looksSecret(line)) return { refuse: SECRET_NO }
  if (all.length > MEMORY_TEXT) return no('long')
  if (/[:：]$/.test(line)) return no('head')
  if (!lost(m, took) || (line.match(/\p{Script=Han}|[a-z0-9]+/giu)?.length ?? 0) < (run ? 2 : 4)) return no('short')
  return { line, ...part ? { rest: looksSecret(all) ? REST_UNKEPT : all } : {}, proof: heard.id!, ...kept ? { quote: kept } : {} }
}
