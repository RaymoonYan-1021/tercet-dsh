/** 「帮手」模式里本包的那一块：多看一段用户定的规矩（service.kidSection），和一个停下来等用户的工具（tools-kid.ts），别的都不给。 */
import { mountWhenReady } from './mount.js'
import type { HostContext } from './types.js'

export const name = 'tercet-dsh-kid-context'
export const inject = ['systemPrompt', 'tools']

export function apply(ctx: HostContext): void {
  mountWhenReady(ctx, 'mountKid')
}
