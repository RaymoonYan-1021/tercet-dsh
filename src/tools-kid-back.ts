/** 分支把断在半路的帮手叫回来接着做（thread_kids_back）。只装在分支的模式里，中控和帮手没有。规矩都在 kid-back.ts。 */
import { BACKS_MAX, KIDS_BACK } from './kid-back.js'
import type { ThreadsService } from './service.js'
import { mountTool, strList, textTool } from './tooling.js'
import type { HostContext } from './types.js'

export function registerKidBackTool(ctx: HostContext, threads: ThreadsService): void {
  mountTool(ctx, textTool({
    name: KIDS_BACK,
    description: `你派的帮手断在半路（DSH 关了、断网、限流、预算用完），插件告诉你“还能叫回来”时用：把原来那几个叫回来，从停下的地方接着做，做到哪它们都记得。先看用户现在要什么：那部分还要做的才叫；他改了主意、不要了的不叫。只能填叫哪几个，带不了话，也不能靠它加活。做完了的、用户叫停的叫不回来；同一个最多叫回来 ${BACKS_MAX} 次。`,
    properties: { kids: { type: 'array', items: { type: 'string' }, description: '叫回哪几个：派它时返回的名字' } },
    required: ['kids'],
    execute: (args, exec) => threads.kidBack.call(exec.agent, typeof args.kids === 'string' ? strList([args.kids]) : strList(args.kids), exec.signal),
  }))
}
