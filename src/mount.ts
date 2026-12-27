/** Mount preset-scoped tools through ctx.tercet once the public layer has provided it. */
import { log } from './log.js'
import type { HostContext } from './types.js'

const PARTS = { mountCoordinatorTools: '中控的工具', mountWorkerTools: '分支的工具', mountKid: '帮手看的规矩和它的工具' } as const

export function mountWhenReady(ctx: HostContext, method: keyof typeof PARTS): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const attempt = (n: number): void => {
    if (stopped) return
    const service = ctx.get('tercet') as Record<string, unknown> | undefined
    const mount = service?.[method]
    // 这里常在定时器里跑：抛出去没人接，DSH 会当成严重错误整个退出
    const part = PARTS[method]
    if (typeof mount === 'function') { log.mount(part, '装工具和上下文', () => (mount as (c: HostContext) => void).call(service, ctx)); return }
    if (n < 600) timer = setTimeout(() => attempt(n + 1), 100)
    else log.error(part, '等插件主体加载', new Error('等了一分钟主体也没有加载起来，工具没装上'))
  }
  ctx.effect(() => () => { stopped = true; if (timer) clearTimeout(timer) })
  attempt(0)
}