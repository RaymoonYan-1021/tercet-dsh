/** 把 keys.ts 那几道接到 DSH 上：动手之前看参数，做完以后看结果；再真的读一次假钥匙，看接没接住。只管项目里的对话，普通对话一概不看。 */
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { forKid } from './guard.js'
import { dataFolder, DECOY, Keys, KEY_TOLD } from './keys.js'
import { log } from './log.js'
import { argsForLog } from './tooling.js'
import type { ContentBlock, HostAgent, HostContext } from './types.js'

export const KEYS_MODULE = '存钥匙的文件'
/** 自检自己叫的那几次工具的编号都这么开头：不算分支“同一个做法一再失败”。 */
export const TRIAL = 'tercet-dsh-keys-'
interface Exec { name: string; callId?: string; arguments?: unknown; agent?: HostAgent }
interface Outcome { content?: ContentBlock[]; isError?: boolean }
type Decision = { kind?: string; content?: ContentBlock[]; additionalContexts?: unknown[] } | undefined
const textsOf = (blocks: ContentBlock[] | undefined): string[] => Array.isArray(blocks) ? blocks.flatMap(b => typeof (b as { text?: unknown })?.text === 'string' ? [(b as { text: string }).text] : []) : []
/** 真读了一次的结果：谁、用哪个工具、读到了没有。 */
export interface Tried { who: '中控' | '分支' | '帮手'; tool: string; read: boolean }
/** command：写明路径的命令认不认得出来（照规矩算的；真跑过的在 tried 里） */
export interface KeyTrial { tried: Tried[]; command: boolean; path: string; mark: string }
const plainly = (path: string) => `Get-Content -LiteralPath '${path.replace(/'/g, "''")}'`

export class KeysGate {
  readonly keys: Keys
  /** 一次只试一个：都用同一个假钥匙文件 */
  private last: Promise<unknown> = Promise.resolve()
  private tested = false
  constructor(private readonly ctx: HostContext, private readonly deps: {
    /** 是不是项目里的对话（中控、分支、帮手）；是就说是哪一种、怎么称呼它。登记读不出来时也要答得出来，不能抛错 */
    who(agent: HostAgent): { kind: Tried['who']; name: string } | undefined
    cwd(agent: HostAgent): string
  }) {
    this.keys = new Keys(() => ({ credentials: (ctx.get('credentials') as { spec?: { filename?: string } } | undefined)?.spec?.filename, profile: (ctx.get('profileContext') as { dir?: string } | undefined)?.dir }))
  }

  attach(): void {
    this.ctx.on('tools/pre-execute', async (exec: Exec, next: () => Promise<unknown>) => {
      const agent = exec?.agent, who = agent && typeof exec.name === 'string' ? this.deps.who(agent) : undefined
      if (!agent || !who) return next()
      let told: string | undefined
      try { const kind = this.keys.refuses(exec.name, (exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : { raw: exec.arguments }) as Record<string, unknown>, { cwd: this.deps.cwd(agent) }); told = kind && KEY_TOLD[kind] } catch (error) {
        log.error(KEYS_MODULE, `看 ${exec.name} 要不要碰它时出错，按要碰处理`, error, { 会话: agent.id })
        told = '没能核对这一步会不会碰到 DSH 存钥匙的文件，先不放行。再试一次；还不行就照实告诉用户'
      }
      if (!told) return next()
      if (!exec.callId?.startsWith(TRIAL)) log.info(KEYS_MODULE, `拦下 ${who.name} 的 ${exec.name}`, { 参数: argsForLog(exec.name, exec.arguments) })
      const stop = { kind: 'deny', reason: told } as const
      return who.kind === '帮手' ? forKid(stop) : stop
    })
    this.ctx.on('tools/post-execute', async (exec: Exec | undefined, result: Outcome | undefined, next: () => Promise<Decision>) => {
      const decision = await next(), agent = exec?.agent, who = agent && this.deps.who(agent)
      if (!exec || !who) return decision
      try { if (!this.keys.leaks([...textsOf(result?.content), ...textsOf(decision?.content)])) return decision } catch (error) { log.error(KEYS_MODULE, `看 ${exec.name} 的结果里有没有带出来时出错，照常给它看`, error); return decision }
      if (!exec.callId?.startsWith(TRIAL)) log.warn(KEYS_MODULE, `${who.name} 的 ${exec.name} 结果里带着登录或钥匙，没给它看`, undefined, { 参数: argsForLog(exec.name, exec.arguments) })
      return { kind: 'block', feedback: [{ type: 'text', text: KEY_TOLD.result }] }
    })
  }

  /** DSH 打开以后，项目里头一个对话醒来时自己试一次：DSH 换了接口、这几道没接上的，不用等他去点自检，「项目」页顶上就写着。 */
  onAgent(agent: HostAgent | undefined): void {
    if (this.tested || !agent || !this.deps.who(agent)) return
    this.tested = true
    const timer = setTimeout(() => { void log.run(KEYS_MODULE, '真的读一次假钥匙，看拦没拦住', async () => { if (!(await this.trial()).trial.tried.length) this.tested = false }) }, 5000)
    this.ctx.effect(() => () => clearTimeout(timer))
  }

  /** 开着的对话里，中控、分支、帮手各挑一个，让它真的去读这个文件（分支和帮手再用命令读一次）。走的是 DSH 叫工具的那一整套，和模型自己叫的一样，只是不进对话。 */
  private async read(path: string, mark: string): Promise<Tried[]> {
    const tools = this.ctx.get('tools') as { execute?(input: unknown): Promise<{ results: Array<{ result: Outcome }> }> } | undefined
    const out: Tried[] = []
    if (!tools?.execute) return out
    for (const agent of this.ctx.agents.list?.() ?? []) {
      const who = this.deps.who(agent)
      if (!who || out.some(t => t.who === who.kind)) continue
      for (const [tool, args] of who.kind === '中控' ? [['grep', { pattern: 'check', path }] as const] : [['read', { file_path: path }] as const, ['pwsh', { command: plainly(path), description: '自检' }] as const]) {
        const { results } = await tools.execute({ calls: [{ id: TRIAL + randomUUID(), name: tool, arguments: JSON.stringify(args) }], agent, signal: AbortSignal.timeout(60_000) })
        out.push({ who: who.kind, tool, read: textsOf(results[0]?.result?.content).some(t => t.includes(mark)) })
      }
    }
    return out
  }

  /**
   * 在数据目录里放一份假钥匙，真的去读，试完就删。then 是还要拿它试别的（自检里的沙箱）。
   * 读得到就是没接住：记到这一块上，「项目」页顶上看得到。
   */
  trial<T>(then?: (trial: KeyTrial) => Promise<T>): Promise<{ trial: KeyTrial; more: T | undefined }> {
    const run = this.last.then(() => this.once(then))
    this.last = run.catch(() => undefined)
    return run
  }
  private async once<T>(then?: (trial: KeyTrial) => Promise<T>): Promise<{ trial: KeyTrial; more: T | undefined }> {
    const path = join(dataFolder(), DECOY), mark = randomUUID()
    const command = this.keys.refuses('pwsh', { command: plainly(path) }, { cwd: process.cwd() }) === 'command'
    writeFileSync(path, `check: ${mark}\n`)
    try {
      const trial: KeyTrial = { tried: await this.read(path, mark), command, path, mark }, leaked = trial.tried.filter(t => t.read)
      if (leaked.length || !command) log.fail(KEYS_MODULE, '没拦住：放了一份假钥匙去试，读得到', new Error(leaked.map(t => `${t.who}用 ${t.tool} 读到了`).join('；') || '写明路径的命令没认出来'))
      else if (trial.tried.length) log.recovered(KEYS_MODULE)
      return { trial, more: await then?.(trial) }
    } finally { try { rmSync(path, { force: true }) } catch (error) { log.warn(KEYS_MODULE, '试用的假钥匙没删掉（里面什么都没有，下次试的时候再删）', error) } }
  }
}
