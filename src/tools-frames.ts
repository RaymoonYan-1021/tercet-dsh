/** 看动图和视频的工具，只给分支：中控不亲自干活，帮手只有一个插件工具。怎么看都在 frames.ts。 */
import { FRAMES_DEFAULT, FRAMES_MAX, lookAt, type Look } from './frames.js'
import type { ThreadsService } from './service.js'
import { mountTool, textTool } from './tooling.js'
import type { HostContext, ThreadRecord } from './types.js'

/** DSH 存好的一张图的凭据，字段照它自带的 read_image。 */
const SIZE = { type: 'object', additionalProperties: false, required: ['width', 'height'], properties: { width: { type: 'integer' }, height: { type: 'integer' } } }
const IMAGE = { type: 'object', additionalProperties: false, required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'], properties: { attachmentId: { type: 'string' }, mediaType: { type: 'string' }, bytes: { type: 'integer' }, ...SIZE.properties, name: { type: 'string' }, originalDimensions: SIZE } }

export function registerFramesTool(ctx: HostContext, threads: ThreadsService, requireThread: (agentId: string | undefined) => ThreadRecord): void {
  mountTool(ctx, textTool({
    name: 'thread_frames',
    description: `看动图（GIF）和视频：按时间均匀取几张画面给你看，每张写着是第几秒，还有一共多长、多少张、画面多大。read_image 只给得出动图的第一张、打不开视频，所以这两种都用它看，不用自己写脚本拆。你读得到的文件它都能看，不在电脑上留文件。用户拖进对话里的动图，你在对话里只看得到第一张：path 填那张图旁边写的只读路径。`,
    properties: {
      path: { type: 'string', description: '动图或视频的路径，绝对路径，或相对你的副本' },
      frames: { type: 'number', description: `取几张，默认 ${FRAMES_DEFAULT}，最多 ${FRAMES_MAX}` },
      from: { type: 'number', description: '只看其中一段时填：从第几秒开始' },
      to: { type: 'number', description: '只看其中一段时填：到第几秒' },
    },
    required: ['path'],
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['text', 'frames'],
        properties: {
          text: { type: 'string' },
          frames: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['label', 'image'], properties: { label: { type: 'string' }, image: IMAGE } } },
        },
      },
      render: (_args, value: Look) => [{ type: 'text', text: value.text }, ...value.frames.flatMap(f => [{ type: 'text' as const, text: f.label }, { type: 'image' as const, attachment: f.image }])],
    },
    async execute(args, exec) {
      const t = requireThread(exec.agent?.id), look = await lookAt(ctx, threads.keptGifs, exec, args, t.worktreePath)
      return { text: look.text, log: `${look.text.slice(0, 120)}（${look.frames.length} 张）`, value: look }
    },
  }))
}
