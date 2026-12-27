/**
 * 日志和模块隔离。
 *  - 每个模块单独跑：哪一块装不上或老出错，只停那一块，其余照常，原因写进日志、显示在「设置和自检」里；
 *  - 日志按天写在 DSH 数据目录的 tercet-dsh-logs 里，留 30 天；密码、密钥、令牌写进去之前先抹掉。
 * 写日志本身绝不能影响功能：写不了就算了。
 */
import { appendFile, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir, release } from 'node:os'
import { join } from 'node:path'

export type Level = '信息' | '警告' | '错误'
export interface ModuleState { name: string; ok: boolean; stopped: boolean; errors: number; lastError?: string; lastAt?: string }

const KEEP_DAYS = 30
const DAY_BYTES = 20 * 1024 * 1024
const REPEAT_MS = 60_000
/** 同一块连着出错这么多次就停掉它（重开 DSH 会再试）。 */
export const STOP_AFTER = 5

const SECRET_KEY = '(?:api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|secret|token|passw(?:or)?d|passphrase|passwd|pwd|db_?pass|pass|pin(?:code)?|authorization|credential|密码|口令|密钥|私钥|令牌|授权码|验证码)'
/** 把密码、密钥、令牌抹掉。宁可多抹。用量这类数字（usedTokens: 1234）留着，查问题要看。 */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(-----END [^-]*-----|$)/g, '***私钥***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/"']+@/gi, '$1***@')
    .replace(/\b((?:set-)?cookie)(["'\\]*\s*[:=]\s*)[^\r\n"']+/gi, '$1$2***')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    // 键: 值、键=值、密码是……、密码（测试环境）：……、password_2=……
    .replace(new RegExp(`(${SECRET_KEY}[A-Za-z0-9_-]*(?:（[^）]{0,20}）|\\([^)]{0,20}\\))?["'\\\\]*\\s*(?:[:=：]|是|为|改成|改为|设成|设为|换成)\\s*["'\\\\]*)([^\\s"'\\\\,;&}\\]，。；、]+)`, 'gi'), (all, head: string, value: string) => (/^\d{1,12}$/.test(value) && /tokens\W*$/i.test(head) ? all : head + '***'))
    // 只隔一个空格：账号 root 密码 Abc@12345
    .replace(/(密码|口令|密钥|私钥|令牌|授权码|验证码|password|passwd|pwd)([ \t]+)(?=[^\s]*[A-Za-z0-9])[A-Za-z0-9!-~]{4,}/gi, '$1$2***')
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|ghu|ghr|github_pat|glpat|xox[a-z]|hf|AKIA|AIza|npm)[-_]?[A-Za-z0-9_-]{16,}/g, '***')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}(\.[A-Za-z0-9_-]*)?/g, '***')
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `…（共 ${s.length} 字）` : s)

function dataText(data: unknown): string {
  if (data === undefined) return ''
  try {
    return clip(typeof data === 'string' ? data : JSON.stringify(data, (_k, v) => (typeof v === 'string' ? clip(v, 1500) : typeof v === 'bigint' ? String(v) : v)) ?? '', 6000)
  } catch { return '（数据写不出来）' }
}

function errorText(error: unknown): string {
  const seen = new Set<unknown>(), out: string[] = []
  for (let e = error, depth = 0; e !== undefined && e !== null && depth < 5 && !seen.has(e); depth++) {
    seen.add(e)
    const x = e as { stack?: string; message?: string; name?: string; stderr?: string; code?: unknown; cause?: unknown }
    out.push((depth ? '起因：' : '') + (x.stack || (x.message ? `${x.name ?? 'Error'}: ${x.message}` : String(e))) + (x.code !== undefined ? `\n代码：${String(x.code)}` : '') + (x.stderr ? `\n命令的错误输出：${clip(String(x.stderr), 4000)}` : ''))
    e = x.cause
  }
  return clip(out.join('\n'), 12_000)
}

function ownVersion(): string {
  try { return String((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '?') } catch { return '?' }
}

class Log {
  private folder = ''
  private queue: Promise<void> = Promise.resolve()
  private repeats = new Map<string, { at: number; count: number }>()
  private states = new Map<string, ModuleState & { row: number }>()
  /** 一加载就读好：哪怕主体没起来，日志里也有版本 */
  versions = { plugin: ownVersion(), dsh: process.env.DSH_VERSION || '?' }

  /** 日志文件夹：DSH 数据目录下，和 service.ts 的 dshHome 同一套规则（这里不引它，免得互相依赖）。 */
  dir(): string { return this.folder || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'tercet-dsh-logs') }
  setDir(dir: string): void { this.folder = dir }
  versionLine(): string { return `插件 ${this.versions.plugin} · DSH ${this.versions.dsh} · Windows ${release()} · Node ${process.versions.node}` }

  info(module: string, doing: string, data?: unknown): void { this.write('信息', module, doing, undefined, data) }
  warn(module: string, doing: string, error?: unknown, data?: unknown): void { this.write('警告', module, doing, error, data) }
  /** 出错：记日志，也记到这一块的状态上。 */
  error(module: string, doing: string, error: unknown, data?: unknown): void {
    const s = this.module(module)
    s.errors++; s.lastAt = new Date().toISOString(); s.lastError = redact(clip(`${doing}：${String((error as Error)?.message ?? error)}`, 400))
    this.write('错误', module, doing, error, data)
  }

  private write(level: Level, module: string, doing: string, error?: unknown, data?: unknown): void {
    if (process.env.VITEST && !this.folder) return // 自动测试里不往真的日志文件夹写
    try {
      const now = new Date(), key = level === '信息' ? '' : `${module}|${doing}|${String((error as Error)?.message ?? error ?? '')}`
      let again = ''
      if (key) {
        const seen = this.repeats.get(key)
        if (seen && now.getTime() - seen.at < REPEAT_MS) { seen.count++; return }
        if (seen?.count) again = `（上一分钟里同样的还出现了 ${seen.count} 次，没有重复记）`
        this.repeats.set(key, { at: now.getTime(), count: 0 })
        if (this.repeats.size > 500) this.repeats.clear()
      }
      const pad = (n: number, w = 2) => String(n).padStart(w, '0')
      const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
      const stamp = `${day} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
      const indent = (label: string, text: string) => (text ? '\n    ' + label + '：' + text.replace(/\r?\n/g, '\n        ') : '')
      const line = redact(`${stamp} [${level}] [${module}] ${doing}${again}${error === undefined ? '' : indent('报错', errorText(error))}${indent('数据', dataText(data))}${level === '错误' ? indent('版本', this.versionLine()) : ''}`) + '\n'
      this.queue = this.queue.then(() => this.append(day, line)).catch(() => undefined)
    } catch { /* 日志写不了不能影响功能 */ }
  }

  private async append(day: string, line: string): Promise<void> {
    await mkdir(this.dir(), { recursive: true })
    for (let n = 1; n < 100; n++) {
      const file = join(this.dir(), `tercet-dsh-${day}${n > 1 ? '-' + n : ''}.log`)
      const size = await stat(file).then(s => s.size, () => 0)
      if (size < DAY_BYTES) { await appendFile(file, line, 'utf8'); return }
    }
  }

  /** 等正在写的写完（测试和“复制日志”用）。 */
  flush(): Promise<void> { return this.queue }

  /** 只清自己写的、30 天以前的日志。 */
  async prune(now = Date.now()): Promise<void> {
    for (const name of await readdir(this.dir()).catch(() => [] as string[])) {
      const m = /^tercet-dsh-(\d{4}-\d{2}-\d{2})(-\d+)?\.log$/.exec(name)
      if (m && now - Date.parse(m[1]) > KEEP_DAYS * 86_400_000) await unlink(join(this.dir(), name)).catch(() => undefined)
    }
  }

  /** 最近的日志，最多这么多字。 */
  async tail(chars = 60_000): Promise<string> {
    await this.flush()
    const files = (await readdir(this.dir()).catch(() => [] as string[])).filter(n => /^tercet-dsh-.*\.log$/.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(-2)
    return (await Promise.all(files.map(f => readFile(join(this.dir(), f), 'utf8').catch(() => '')))).join('').slice(-chars)
  }

  // ---------- 模块 ----------

  private module(name: string): ModuleState & { row: number } {
    let s = this.states.get(name)
    if (!s) { s = { name, ok: true, stopped: false, errors: 0, row: 0 }; this.states.set(name, s) }
    return s
  }
  modules(): ModuleState[] { return [...this.states.values()].map(({ row: _row, ...s }) => ({ ...s })) }
  isStopped(name: string): boolean { return this.states.get(name)?.stopped === true }

  /** 装一块：装不上就只停这一块，返回 undefined。 */
  mount<T>(name: string, doing: string, fn: () => T): T | undefined {
    const s = this.module(name)
    try { return fn() } catch (error) {
      s.ok = false; s.stopped = true
      this.error(name, doing + '（装不上，这一块先停用，其他照常）', error)
      return undefined
    }
  }

  /** 跑一次定时的 / 事件里的活：出错只记日志；连着出错太多次就停掉这一块。 */
  async run(name: string, doing: string, fn: () => unknown): Promise<void> {
    const s = this.module(name)
    if (s.stopped) return
    try { await fn(); s.row = 0 } catch (error) {
      if (++s.row >= STOP_AFTER) { s.ok = false; s.stopped = true }
      this.error(name, doing + (s.stopped ? `（连着 ${s.row} 次出错，这一块先停用，重开 DSH 会再试）` : ''), error)
    }
  }

  /** 这一块确定用不了：记下来，标成停用。 */
  fail(name: string, doing: string, error: unknown): void { const s = this.module(name); s.ok = false; s.stopped = true; this.error(name, doing, error) }

  /** 界面那一半报上来：某一块画不出来 / 装不上。 */
  fromClient(name: string, doing: string, error: unknown, broken: boolean, data?: unknown): void {
    const s = this.module(name)
    if (broken) { s.ok = false; s.stopped = true }
    this.error(name, doing, error, data)
  }
  /** 界面上点了“再试一次”并且好了。 */
  recovered(name: string): void { const s = this.module(name); if (!s.ok) { s.ok = true; s.stopped = false; s.row = 0; this.info(name, '恢复正常') } }

  /** 测试用：清空状态。 */
  reset(): void { this.states.clear(); this.repeats.clear() }
}

/** 整个插件共用一份（重新加载插件时旧的一份跟着旧代码走）。 */
export const log = new Log()
