/** 帮手唯一的一个插件工具：被只有用户能办的事拦住时，停下来等他。只装在帮手的模式里，分支和中控没有。规矩都在 kid-blocked.ts。 */
import { WAIT_REASONS, WAIT_TOOL } from './kid-blocked.js'
import type { ThreadsService } from './service.js'
import { mountTool, str, textTool } from './tooling.js'
import type { HostContext } from './types.js'

export function registerKidTool(ctx: HostContext, threads: ThreadsService): void {
  mountTool(ctx, textTool({
    name: WAIT_TOOL,
    description: '被拦住了，而且只有用户本人能解开的（要登录、要验证码、要他点授权、要付款），自己试过还过不去时调用：你停在这里等，插件去告诉用户。调用后立刻结束，什么都不要再做；他办好了，你会收到一条消息，从停下的地方接着做。拿不准的、想让他拿主意的、别的做不到的，都不用它，写进最后的回答。',
    properties: {
      reason: { type: 'string', enum: [...WAIT_REASONS], description: '卡在哪一种' },
      note: { type: 'string', description: '一两句平常话：卡在哪个网站或程序的哪一步，要用户做什么。会原样给他看' },
    },
    required: ['reason', 'note'],
    execute: (args, exec) => threads.kidBlocked.wait(exec.agent, str(args.reason), str(args.note)),
  }))
}
