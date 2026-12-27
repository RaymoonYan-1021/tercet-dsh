/** Small helper for raw ToolDefinitions (no @deepseek-ai runtime imports) returning text. */
import { log } from './log.js'
import type { HostContext, ToolDefinition, ToolExec } from './types.js'
import { whole } from './util.js'

type Prop = Record<string, unknown>

/** 装一个工具：DSH 不收这一个，就只少这一个，其余照装。 */
export function mountTool(ctx: HostContext, definition: ToolDefinition): void {
  log.mount('工具·' + definition.name, '登记', () => ctx.tools.register(definition))
}

/** 模型自己填错了（名字、参数），不是插件坏了：记警告，不算故障。 */
export class ToolInputError extends Error {
  constructor(message: string) { super(message); this.name = 'UserFacingError' }
}

/** 写了什么不进日志，只记各多少个字。open：这几样写法对得上的照记（编号、哪一种）。不是字的（数、开关）照记。 */
export const sizesOnly = (input: Record<string, unknown>, open: Record<string, RegExp>): Record<string, unknown> => Object.fromEntries(Object.entries(input).map(([key, value]) =>
  [key, typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined || (typeof value === 'string' && (!value || open[key]?.test(value))) ? value : `（${(typeof value === 'string' ? value : JSON.stringify(value) ?? '').length} 个字）`]))

/** 写了 open 的工具：别处（守门拦下它时）也要记它的参数的，照同一份规矩。 */
const quiet = new Map<string, Record<string, RegExp>>()
export const argsForLog = (name: string, args: unknown): unknown => { const open = quiet.get(name); return open ? sizesOnly((args ?? {}) as Record<string, unknown>, open) : args }

export function textTool(spec: {
  name: string
  description: string
  properties: Record<string, Prop>
  required: string[]
  timeoutMs?: number
  /** 结果里有不该抄进日志的东西（用户别的对话里的话）时，给回 { text, log }：text 照常交给模型，日志里只记 log。交出去的不只是文字时，另带 value，由 output 说怎么摆 */
  execute: (args: Record<string, any>, exec: ToolExec) => Promise<string | { text: string; log: string; value?: unknown }>
  output?: ToolDefinition['output']
  /** 参数里有不该抄进日志的东西（用户的稿子）时，日志里改记这个 */
  logged?: (args: Record<string, any>) => unknown
  /**
   * 参数和回话里都是不该进日志的字（目标、指令、记忆写了什么）：参数只有这里列的、写法又对得上的才照记，别的一律只记多少个字；回话只记开头那几个字（成没成、编号）。
   * 列的是能记的，不是不能记的：以后多一个参数、模型自己多填一个，都不会漏进去。
   */
  open?: Record<string, RegExp>
}): ToolDefinition {
  if (spec.open) quiet.set(spec.name, spec.open)
  return {
    name: spec.name,
    description: spec.description,
    parameters: { type: 'object', additionalProperties: false, properties: spec.properties, required: spec.required },
    output: spec.output ?? { schema: { type: 'string' }, render: (_args, value: string) => [{ type: 'text', text: value }] },
    ...spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {},
    async execute(args, exec) {
      const input = (args ?? {}) as Record<string, any>, shown = spec.logged?.(input) ?? argsForLog(spec.name, input)
      const started = Date.now(), who = exec?.agent?.id
      try {
        for (const key of spec.required) {
          const v = input[key]
          if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) throw new ToolInputError(`缺少参数 ${key}`)
        }
        // 给模型看的都从这里出去：哪一处截短时切开了一个表情，剩下的半个在这里去掉
        const out = await spec.execute(input, exec), answer = whole(typeof out === 'string' ? out : out.text)
        log.info('工具', `${spec.name}（${Date.now() - started} 毫秒）`, { 会话: who, 参数: shown, 返回: typeof out !== 'string' ? out.log : spec.open ? /^[^：:「。\n]*/.exec(answer)![0].slice(0, 60) : answer.slice(0, 600) })
        return typeof out === 'string' ? answer : out.value ?? answer
      } catch (error) {
        if ((error as Error)?.name === 'UserFacingError') log.warn('工具', `${spec.name} 没做成`, (error as Error).message, { 会话: who, 参数: shown })
        else log.error('工具', `${spec.name} 出错`, error, { 会话: who, 参数: shown, 毫秒: Date.now() - started })
        throw error
      }
    },
  }
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim()) : []
}
