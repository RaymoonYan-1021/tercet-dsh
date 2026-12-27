/**
 * 一段话里是不是带着密码、密钥、令牌：记进项目记忆之前用（tools-memory.ts），带了就不记。
 * 不用 log.ts 的 redact：那边写日志，宁可多抹，“密码是必填的”“token：放在请求头里”也会抹掉。这里拦错了，正经的一句就记不进去，所以宁可漏掉：
 * 只认写出来的那个值本身像不像，光提到“密码”“token”这些字不算。值像不像，看两种地方：
 *  - 跟在“密码”后面的：人起的密码多半是一个词加几个数字，所以带字母又带数字就算；说的是算法、格式、单位、代码里的名字的不算（sha256+salt、bcrypt(cost=12)、config.db2.password）；
 *  - 跟在“密钥、token、cookie”后面的：这些常常跟着名字（oauth2、x-auth-token2、httpOnly+Secure），只有字母和数字搅在一起、一看就是机器生成的才算（tangled）。
 */

/** 认得出是哪家的钥匙：固定的开头，后面跟着一长串（snake_case、npm-run-xxx 这种一节一节都是词的不算，见 mixed）。 */
const ISSUED = /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|ghr|github_pat|glpat|xox[a-z]|hf|npm)[-_]([A-Za-z0-9_-]{16,})|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{30,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.?/g
const PRIVATE_KEY = /-----BEGIN [^-]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\s]{20,}/
const BEARER = /\b(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{16,})/gi
/** 网址里的账号密码：postgres://root:密码@主机 */
const IN_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:([^\s/@"']+)@/gi
/** 两种命令里密码的固定写法：mysql -p密码（紧挨着）、redis-cli -a 密码 */
const IN_COMMAND = /\bmysql(?:dump|admin)?\b[^\n|;&]*?\s-p["']?([!-~]{4,})|\bredis-cli\b[^\n|;&]*?\s-a\s+["']?([!-~]{4,})/g
/** 账号和密码写在一起：账号 admin/密码 */
const PAIR = /(?:账号|账户|用户名|\buser(?:name)?)\s*(?:[:=：]|是|为)?\s*[\w.@-]+\/([!-~]{6,})/gi

const PASSWORD = '(?:密码|口令|passw(?:or)?d|passwd|pwd|passphrase|passcode|(?<=[A-Za-z0-9][_-])pass)'
const KEY = '(?:密钥|私钥|令牌|授权码|(?:api|access|secret|private)[-_ ]?key|secret|token|credential|cookie|\\bkey)'
/** 词和值之间：冒号、等号、“是”“就是”“改成了”这些；“密码（测试环境）：”中间隔着的那一段也认。 */
const GIVES = '[A-Za-z0-9_-]*(?:（[^）]{0,20}）|\\([^)]{0,20}\\))?["\'`]?\\s*(?:[:=：]|[就还仍都]?(?:现在)?(?:是|为|改成|改为|设成|设为|换成)了?[:：]?|\\bis\\b)'
const OPEN = '[\\s"\'`“「]*', VALUE = '([!-~]{4,})', UNIT = '(?=(\\s*[年月日位个秒天次分条小版届号级])?)'
const PASSWORD_GIVEN = new RegExp(PASSWORD + GIVES + OPEN + VALUE + UNIT, 'gi'), PASSWORD_BESIDE = new RegExp(PASSWORD + '[ \\t]+' + VALUE, 'gi')
const KEY_GIVEN = new RegExp(KEY + GIVES + OPEN + VALUE, 'gi')

const mixed = (s: string): boolean => /[A-Za-z]/.test(s) && /\d/.test(s)
/** 一段连着的字母数字拆成一截一截：Xk|29|pq|77、get|User|V|2。 */
const pieces = (s: string): string[] => s.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? []
const segments = (s: string): string[] => s.split(/[^A-Za-z0-9]+/).filter(Boolean)
/** 算法、格式、协议的名字。 */
const TERM = /^(?:sha\d*|md\d|aes\d*|3?des|rsa\d*|hmac|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|(?:hs|rs|es|ps)(?:256|384|512)|base(?:32|58|64)(?:url)?|utf8(?:mb4)?|oauth2?|http[123]?|e?d?x?25519|x509|secp\w+|p(?:256|384|521)|uuid(?:v?\d)?|jwt|sm[234]|v?\d+(?:alpha|beta|rc)\d*|1password)$/i
/** 字母和数字搅在一起、换来换去的一截：机器生成的多半这样。一个词后面跟几个数字（exp2、token2、RSA2048）的不算。 */
function tangled(seg: string, least: number): boolean {
  const cut = pieces(seg), turns = seg.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0
  return seg.length >= least && turns >= 2 && seg.length <= cut.length * 2.5 && !TERM.test(seg)
}
/** 机器生成的一整串，中间可以有 + / = - _：大小写和数字都有，拆开以后一截一截都很碎（正经的路径、名字是一个个词，碎不成这样）。 */
function shredded(value: string): boolean {
  const run = /^[A-Za-z0-9+/=_-]{20,}/.exec(value)?.[0] ?? '', bare = segments(run).join('')
  return /[a-z]/.test(bare) && /[A-Z]/.test(bare) && /\d/.test(bare) && bare.length <= segments(run).flatMap(pieces).length * 3
}
const keyLike = (value: string): boolean => shredded(value) || segments(value).some(seg => tangled(seg, 8))

/** 跟在“密码”后面、说的却不是密码本身：函数、占位、字符范围、几选一；数量和单位；代码里的名字；邮箱；文件；版本号；min_length=8 这种。 */
const NOT_PASSWORD = [
  /^[A-Za-z_][\w.]*\(/, /^[$%<{([^]/, /a-z|A-Z|0-9/, /\|/, /^\d+(?:[-~]\d+)?(?:bytes?|bits?|chars?|hours?|hrs?|h|min(?:ute)?s?|m|s|secs?|seconds?|days?|d|ms|k|kb|mb|w|weeks?|months?|years?|x)$/i,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/, /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/, /^v?\d+(?:\.\d+)+$/, /^[A-Za-z_]+[:=<>]=?\d{1,3}$/,
  /\.(?:json|ya?ml|env|local|txt|pem|key|md|toml|ini|conf|cfg|js|ts|py|xml|csv|log|properties|crt|cer|p12|pfx|jks|kdbx|php|java|go|rs|sh|ps1|bat|sql|docx?|xlsx?)$/i,
]
/** 名字里的一截：纯字母，或者一个词后面带一两个数字。 */
const wordy = (seg: string): boolean => /^(?:[A-Za-z]+|[A-Za-z]+\d|[A-Za-z]{3,}\d{1,3}|\d{1,4})$/.test(seg)
/** 写在“密码”后面的这个值像不像密码。beside：只隔了个空格（“密码 md5 加密”），要更像才算。 */
function passwordLike(raw: string, beside = false): boolean {
  const value = raw.replace(/["'`)\]},.;:?]+$/, ''), segs = segments(value), symbol = /[A-Za-z].*[!@#$^&*~]|[!@#$^&*~].*[A-Za-z]/.test(value.replace(/!+$/, ''))
  if (value.length < 6 || NOT_PASSWORD.some(p => p.test(value)) || segs.some(seg => TERM.test(seg))) return false
  // kebab-case2 这种：几截都是词，最多带一个数字，是名字
  if (segs.length > 1 && !symbol && segs.every(seg => /^[A-Za-z]+\d?$/.test(seg))) return false
  // 路径、config.db2.password：每一截都是词
  if (/[\\/]|^[A-Za-z_]\w*(?:\.\w+)+$/.test(value) && !symbol && segs.every(wordy)) return false
  if (!mixed(value) && !symbol) return false
  return !beside || symbol || /[\\/]/.test(value) || segs.some(seg => tangled(seg, 6) || /^[A-Za-z]+\d{3,}$/.test(seg))
}

/** 没说是什么、但只会是钥匙的一长串：32 个以上，大小写和数字来回换。很长的驼峰名字（数字少、一段一段的）不算；网址里的编号不算。 */
function scrambled(text: string): boolean {
  return (text.replace(/\bhttps?:\/\/\S+/g, ' ').match(/[A-Za-z0-9+=]{32,}/g) ?? []).some((run) => {
    const kinds = [...run].map(c => /[a-z]/.test(c) ? 'a' : /[A-Z]/.test(c) ? 'A' : '0'), turns = kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length
    return new Set(kinds).size === 3 && kinds.filter(k => k === '0').length >= 3 && turns >= run.length * 0.4
  })
}

export function looksSecret(text: string): boolean {
  const some = (re: RegExp, test: (value: string, unit?: string) => boolean): boolean => [...text.matchAll(re)].some(m => test(m[1], m[2]))
  if (PRIVATE_KEY.test(text) || scrambled(text)) return true
  if (some(ISSUED, rest => rest === undefined || rest.split(/[-_]/).some(part => part.length >= 16 && mixed(part)))) return true
  return some(BEARER, keyLike) || some(KEY_GIVEN, keyLike) || some(IN_URL, value => passwordLike(value) || /^\d{4,}$/.test(value)) || some(PAIR, value => passwordLike(value, true))
    || some(PASSWORD_GIVEN, (value, unit) => passwordLike(value) || (!unit && /^\d{4,}$/.test(value))) || some(PASSWORD_BESIDE, value => passwordLike(value, true) || /^\d{6,}$/.test(value))    || [...text.matchAll(IN_COMMAND)].some(m => passwordLike(m[1] ?? m[2]) || /^\d{4,}$/.test(m[1] ?? m[2]))
}
