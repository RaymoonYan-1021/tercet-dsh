/**
 * Preset entry for the "协调者" preset. Tool bodies live in tools-coordinator.ts and are
 * mounted through ctx.tercet (the public layer), so a bundle reload registers current code.
 */
import { mountWhenReady } from './mount.js';
export const name = 'tercet-dsh-coordinator-tools';
export const inject = ['tools', 'subagents'];
export function apply(ctx) {
    mountWhenReady(ctx, 'mountCoordinatorTools');
}
