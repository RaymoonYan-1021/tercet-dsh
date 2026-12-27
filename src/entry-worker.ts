/**
 * Preset entry for the "分支" preset; tool bodies live in tools-worker.ts and are mounted
 * through ctx.tercet so reloads always register current code.
 */
import { mountWhenReady } from './mount.js'
import type { HostContext } from './types.js'

export const name = 'tercet-dsh-worker-tools'
export const inject = ['tools']

export function apply(ctx: HostContext): void {
  mountWhenReady(ctx, 'mountWorkerTools')
}