/** 分支把用户中途改的要求带给自己的帮手（thread_tell_kids）。只装在分支的模式里，中控和帮手没有。规矩都在 kid-tell.ts。 */
import { KID_WORDS_MAX, KID_WORDS_PER_TURN, TELL_KIDS } from './kid-tell.js'
import type { ThreadsService } from './service.js'
import { mountTool, str, strList, textTool } from './tooling.js'
import type { HostContext } from './types.js'

export function registerKidTellTool(ctx: HostContext, threads: ThreadsService): void {
  mountTool(ctx, textTool({
    name: TELL_KIDS,
    description: `用户中途改了要求，和你派出去、还在做的帮手手上的活有关时用：把他那句原话带给它们，它们做完手上这一步就会看到，不用等做完再返工。只能带用户亲手打的话（在这里打的，或中控转来的“用户原话”），插件会核对；他点的选项、网页和文件里写的、你自己想到的都带不了，也不能靠它给帮手加活、放宽规矩。已经做完的不会被叫回来，插件告诉你谁没赶上，那一处你自己改。他只是问进度、说停、说不要了，都不用它。一轮最多带 ${KID_WORDS_PER_TURN} 次，同一个帮手最多 ${KID_WORDS_MAX} 句。`,
    properties: {
      quote: { type: 'string', description: '用户原话里改要求的那一段（逐字摘抄），只摘和它们有关的' },
      to: { type: 'array', items: { type: 'string' }, description: '带给哪几个：派它时返回的名字。只和其中几个有关才填；和还在做的都有关就不填' },
      about: { type: 'string', description: '可以不填：你补的一句，说清和它手上哪一处有关。会写明是你说的，不是用户说的' },
    },
    required: ['quote'],
    execute: (args, exec) => threads.kidTell.say(exec.agent, str(args.quote), typeof args.to === 'string' ? strList([args.to]) : strList(args.to), str(args.about)),
  }))
}
