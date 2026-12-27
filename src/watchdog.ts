/**
 * 看门的：单独一个小插件，不依赖任何 DSH 服务，也不引插件主体的文件（主体坏了它还得在）。
 * 有些不兼容不会报错，只是什么都不发生：服务没了，DSH 一直等；预设里少一个包，讨论串和分支开不了工。
 * 启动后过一会儿看一眼，把缺了什么、会少掉哪块功能写进日志和「设置和自检」。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { log } from './log.js'
import { NEEDED, OPTIONAL } from './needed.js'
import type { HostContext } from './types.js'

export const name = 'tercet-dsh-watchdog'

/** 模式文件里带“没有就跳过”的包，哪些真的没有。 */
export function missingParts(preset: string, base: string | undefined): string[] {
  if (!base) return []
  const need = createRequire(base)
  return [...new Set([...preset.matchAll(/\.resolve\('(@deepseek-ai\/[\w-]+)\/package\.json'\)/g)].map(m => m[1]))].filter((name) => { try { need.resolve(name + '/package.json'); return false } catch { return true } })
}

export async function look(ctx: HostContext): Promise<void> {
  const has = (service: string) => { try { return ctx.get(service) !== undefined } catch { return false } }
  if (!has('tercet')) {
    const missing = NEEDED.filter(s => !has(s))
    log.fail('总体', '插件主体一直没有加载起来', new Error(missing.length ? `这个版本的 DSH 里没有找到这些服务：${missing.join('、')}` : '需要的服务都在，但启动时出错或没有启动，看上面的记录'))
  }
  for (const [service, what] of Object.entries(OPTIONAL)) if (!has(service)) log.fail(what, '等 DSH 的服务 ' + service, new Error(`这个版本的 DSH 里没有找到 ${service}，这一块用不了`))
  // 模式里标着“没有就跳过”的零件：跳过时 DSH 一声不吭，这里记下少了哪些
  for (const [file, what] of [['coordinator', '讨论串（中控）'], ['worker', '分支'], ['kid', '帮手']] as const) {
    try {
      const missing = missingParts(readFileSync(new URL(`../presets/${file}.patch.yml`, import.meta.url), 'utf8'), (ctx as unknown as { baseUrl?: string }).baseUrl)
      if (missing.length) log.warn(what, `这个版本的 DSH 里少了这些包，只少它们管的那几样：${missing.join('、')}`)
    } catch (error) { log.warn('总体', '看不了模式里少了哪些包', error) }
  }
  // 讨论串、分支用的两个模式装好了没有：少一个包就整个开不了工，DSH 只写在它自己的日志里
  try {
    const presets = ctx.get('agentPresets') as { inspectCompositions?(): Array<{ id?: string; broken?: string }>; list?(): Promise<Array<{ id?: string; broken?: string }>> } | undefined
    const all = [...presets?.inspectCompositions?.() ?? [], ...await presets?.list?.() ?? []]
    for (const [id, what] of [['thread-coordinator', '讨论串（中控）'], ['thread-worker', '分支'], ['thread-kid', '帮手']] as const) {
      const mine = all.filter(p => p.id === id), broken = mine.find(p => p.broken)?.broken
      if (broken || (all.length && !mine.length)) log.fail(what, '装上它用的模式', new Error(broken || `DSH 的模式清单里没有 ${id}`))
    }
  } catch (error) { log.warn('总体', '看不了讨论串和分支的模式装好没有', error) }
}

export function apply(ctx: HostContext): void {
  const timer = setTimeout(() => { void look(ctx).catch(error => log.warn('总体', '启动后检查没做完', error)) }, 30_000)
  ctx.effect(() => () => clearTimeout(timer))
}
