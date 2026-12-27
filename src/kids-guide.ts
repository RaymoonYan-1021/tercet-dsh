/**
 * 分支的系统提示里“怎么用 subagent”那一段：DSH 自带的整段换成插件的。
 *
 * DSH 那段叫模型“它们干活时你接着干有用的”“最后由你看全部改动、跑测试”，和这里的规矩正相反。两种说法摆在一起，弱一点的模型多半照它那句做：
 * 第一次真跑，分支就这样把帮手的活又做了一遍。它那段里还写着 DSH 此刻的上限：一派帮手上限就跟着调（capacity.ts），DSH 会把整段再说一遍，
 * 正好说在刚派完的那一步。所以不和它争，那几句根本不让分支看到。
 * 只接在分支那个模式自己的 ctx 上：中控、帮手、普通对话的系统提示一个字都不动。
 * 换不成的（DSH 不发这个通知了、那一段改了名字）照 DSH 原样，记一次日志；开工说明里有一句“以这里为准”，两种情况都说得通。
 */
import { log } from './log.js'

/** DSH 给那一段起的名字。那个工具用不了的时候，这一段是空的。 */
const SECTION = 'tool:subagent'

/** 只说怎么用。派不派、派几个、派了以后自己做什么，写在开工说明里（presets/worker.patch.yml），那几句换没换成都要有。 */
export const KIDS_GUIDE = `# subagent 怎么用
- 一个帮手一件事，互不依赖的在同一条消息里一次派出去。派了马上返回它的名字，它在后台做；做完了，结果自动送到你这里，不用反复去看，也不用 sleep。
- 它看不到你的对话，派出去以后你也不能再给它加活：prompt 要一次写全，做什么、要守的规矩、动哪几个文件、怎样算做完。name 不要填。只有一样能带给它：用户中途改了要求、和它手上的活有关，用 thread_tell_kids 把他那句原话带过去，它下一步就看得到。
- 大家用的是同一份副本：两个帮手不能改同一处；整个项目排版、生成代码、批量替换这类命令会盖掉别人正在改的，它们还在做的时候不要跑。
- 它们不能交付、不能提问，也找不到别的分支。被要登录、验证码、授权这类只有用户能办的事拦住的，会停在那里等他，由插件去问；他答了还是它自己往下做，你不用管，也不要另派一个。`

interface Section { name: string; text: string; interpolate?: boolean; retire?: boolean }

export class KidsGuide {
  private asked = false
  private warned = false

  /** DSH 拼好了分支的系统提示：把那一段换掉，别的原样。自己不抛错：抛出去，分支这一步就开不了。 */
  swap<T extends { sections: Section[] }>(prompt: T): T {
    this.asked = true
    try {
      if (prompt.sections.some(s => s.name === SECTION)) return { ...prompt, sections: prompt.sections.map(s => s.name === SECTION && s.text && !s.retire ? { ...s, text: KIDS_GUIDE, interpolate: false } : s) }
      this.kept(`系统提示里没有叫 ${SECTION} 的那一段`)
    } catch (error) { this.kept('DSH 给的系统提示看不懂', error) }
    return prompt
  }

  /** 有分支走到第二步了：DSH 要是一次都没来问过，就是这个版本没有这个通知。 */
  stepped(): void { if (!this.asked) this.kept('DSH 拼系统提示时没有通知插件') }

  private kept(why: string, error?: unknown): void {
    if (this.warned) return
    this.warned = true
    log.warn('派帮手的说明', `没能把 DSH 自带的那段换成插件的：${why}。分支照 DSH 原样用，和开工说明不一样的以开工说明为准`, error)
  }
}
