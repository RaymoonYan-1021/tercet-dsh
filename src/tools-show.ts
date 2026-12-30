/** 把文件交给用户的工具（对话里的一张卡片，点开能看、能直接下载）：只有分支有（中控、帮手都没有）。规矩在 shown.ts。没有文件的文章、方案、报告是文档，另有工具（tools-doc.ts）。 */
import type { ThreadsService } from './service.js'
import { mountTool, str, textTool } from './tooling.js'
import type { HostContext } from './types.js'

export function registerShowTool(ctx: HostContext, threads: ThreadsService): void {
  mountTool(ctx, textTool({
    name: 'thread_show',
    description: '把一个文件交给用户：对话里出现一张卡片，他点开能看，鼠标移上去能直接下载，不用写回项目。用户要拿走的文件都用它交：压缩包、txt、表格、图片、视频、PDF、网页、安装包，他点名要的 Word、Excel，他让你发给他的项目里已有的文件。只在回复里写文件名不算交付，他点不开也下不到。一次一个，几个就调用几次；超过 6 个的放进一个文件夹，交那个文件夹，插件会打成一个压缩包。交之前先确认文件已经生成、打得开；工具说没放成，就照实告诉他原因，不要说已经交了。交了以后回复里用一两句话说是什么（不能什么都不说），不要把内容再写一遍，不要写完整路径，也不要让他先写回项目。没有文件的文章、方案、报告用 thread_doc_new 写成文档，不用它；他要拿去发给别人的稿子用 thread_draft。只是做给他看、给他拿走的，卡片交了就算做完：不用再交付；做的时候用的脚本、日志、中间文件删掉，不要交。改了他项目里原有的文件、写的是项目要用的代码和配置，照常用 thread_done 交付，不用它。',
    properties: {
      title: { type: 'string', description: '叫什么，写在卡片上，几个字到十几个字，例如“三家竞品对比”' },
      path: { type: 'string', description: '要交给他的文件：在你的副本里（相对路径就行）或项目文件夹里。给一个文件夹，会打成一个压缩包再交' },
    },
    required: ['title', 'path'],
    logged: args => ({ 标题: str(args.title), 文件: str(args.path) }),
    execute: (args, exec) => threads.shown.place(exec.agent, String(exec.callId ?? ''), { title: str(args.title), path: str(args.path) }),
  }))
}
