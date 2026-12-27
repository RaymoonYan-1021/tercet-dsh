/** 给用户看的卡片的工具：只有分支有（中控、帮手都没有）。规矩在 shown.ts。没有文件的文章、方案、报告是文档，另有工具（tools-doc.ts）。 */
import type { ThreadsService } from './service.js'
import { mountTool, str, textTool } from './tooling.js'
import type { HostContext } from './types.js'

export function registerShowTool(ctx: HostContext, threads: ThreadsService): void {
  mountTool(ctx, textTool({
    name: 'thread_show',
    description: '把做出来的一个文件放成对话里的一张卡片给用户看，他点开是一张大页面：图片、视频、PDF、网页，他点名要的 Word、Excel，或者项目里的一份 Markdown。一次一个，几个就调用几次。放了卡片，回复里说一两句就好（不能什么都不说），不要把内容再写一遍。没有文件的文章、方案、报告用 thread_doc_new 写成文档，不用它；他要拿去发给别人的稿子用 thread_draft。做出来的只是给他看的东西，卡片交了就算做完：不用再交付，不要跟他提写回项目；做的时候用的脚本、中间文件删掉。改了他项目里原有的文件，照常用 thread_done 交付。',
    properties: {
      title: { type: 'string', description: '叫什么，写在卡片上，几个字到十几个字，例如“三家竞品对比”' },
      path: { type: 'string', description: '要给他看的文件：在你的副本里（相对路径就行）或项目文件夹里' },
    },
    required: ['title', 'path'],
    logged: args => ({ 标题: str(args.title), 文件: str(args.path) }),
    execute: (args, exec) => threads.shown.place(exec.agent, String(exec.callId ?? ''), { title: str(args.title), path: str(args.path) }),
  }))
}
