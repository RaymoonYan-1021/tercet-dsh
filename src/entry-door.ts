/** 单独一个小插件，不等任何 DSH 服务：门要赶在 DSH 的网页服务开张之前就站好（见 door.ts）。 */
import { Door } from './door.js'
import { log } from './log.js'
import type { HostContext } from './types.js'

export const name = 'tercet-dsh-door'

export function apply(ctx: HostContext): void {
  log.mount('认清是谁在操作', '在 DSH 的网页服务前面站好', () => { const door = new Door(ctx); door.attach(); ctx.provide('tercetDoor', door) })
}
