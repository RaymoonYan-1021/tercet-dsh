/**
 * 子 Agent 单独用哪个模型：用户在「项目设置」里选的（登记的 kidModel，只有他在界面上能改）。没选过就和派它的分支一样，什么都不做。
 *
 * 接在 DSH 的“对话建好了”（agent/created）上：这时派给它的那段话还没放进去，DSH 又等这里做完才往下走，所以头一个请求就是选的那个。
 * 换用的是 DSH 自己给对话换模型的那一下（model.select），记在子 Agent 自己的对话里：以后把它叫回来，DSH 照那里的来，不看现在选的是哪个。
 * 不去包 startActivation、替它填 agentOptions：选的那个用不了时，DSH 会让这一次整个派不成；包着的东西插件卸掉时还要还原。
 * 从这里走，不管哪一步出错，最多就是和分支一样。
 */
import type { KidNews } from './kids.js'
import { log } from './log.js'
import type { ThreadsService } from './service.js'
import type { HostAgent, ThreadProject } from './types.js'
import { KID_PRESET } from './util.js'

const MODULE = '子 Agent 的模型'

type Chosen = NonNullable<ThreadProject['kidModel']>
/** DSH 的模型服务里用到的两样：清单里现在有没有（登录掉了、下架了的不在里面），这个模型有哪几档思考强度 */
interface Llm {
  isModelInCatalog(provider: string, model: string): Promise<boolean>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: ReadonlyArray<{ id: string }> } }>
}
interface Created { agent?: HostAgent; source?: string; signal?: AbortSignal }

export class KidModel {
  /** DSH 说过“建好了”的那些 */
  private readonly looked = new WeakSet<HostAgent>()
  private warned = false
  /** presetOf：这个对话用的是哪个模式。waitMs：问 DSH 那个模型还在不在，最多等这么久，子 Agent 正等着开工。 */
  constructor(private readonly service: ThreadsService, private readonly presetOf: (agent: HostAgent) => string, private readonly waitMs = 5000) {}

  /** 接上 DSH 的通知（index.ts 启动时叫一次）。 */
  attach(): void {
    const { service } = this
    service.ctx.on('agent/created', (made: Created | undefined) => this.created(made ?? {}))
    service.ctx.effect(() => service.kids.onNews(news => this.started(news)))
  }

  /** 这个子 Agent 该单独用的模型；不是分支派的子 Agent、没选过，就没有。 */
  private chosenFor(agent: HostAgent): Chosen | undefined {
    const branch = this.service.kids.branchOf(agent), chosen = branch && this.service.projects.get(branch.projectId)?.kidModel
    return chosen && this.presetOf(agent) === KID_PRESET ? chosen : undefined
  }

  /** 不能往外抛：抛出去，这个子 Agent 就建不成了。也不能返回东西。 */
  private async created({ agent, source, signal }: Created): Promise<void> {
    if (!agent) return
    this.looked.add(agent)
    let chosen: Chosen | undefined
    try {
      chosen = this.chosenFor(agent)
      if (!chosen || source === 'resume') return
      if (source !== 'startup') throw new Error(`DSH 没说清它是新建的还是叫回来的（${source}）`)
      const pick = await this.usable(chosen, signal)
      if (signal?.aborted) return
      ;(agent as unknown as { model: { select(selection: Chosen): void } }).model.select(pick)
      log.info(MODULE, `新派的子 Agent 用 ${pick.provider}/${pick.model}`, { 会话: agent.id, 思考强度: pick.reasoningEffort ?? '这个模型默认的' })
    } catch (error) { log.warn(MODULE, `没能让子 Agent 用选的${chosen ? ` ${chosen.provider}/${chosen.model}` : '那个模型'}，这一个和分支一样`, error, { 会话: agent.id }) }
  }

  /** 选的那个现在用得了，返回给它用的；用不了、问不出来，抛出原因。模型还在、只是没有选的那一档了：空着，DSH 会用它默认的。 */
  private async usable(chosen: Chosen, signal?: AbortSignal): Promise<Chosen> {
    const { provider, model, reasoningEffort } = chosen, llm = this.service.ctx.get('llm') as Llm
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(new Error(`等了 ${this.waitMs} 毫秒，DSH 还没说这个模型能不能用`)), this.waitMs) })
    const ask = async (): Promise<Chosen> => {
      if (!await llm.isModelInCatalog(provider, model)) throw new Error('现在的模型清单里没有它：登录掉了、钥匙没了，或者下架了')
      if (!reasoningEffort || (await llm.resolveModelInfo(provider, model, signal)).reasoning?.efforts.some(e => e.id === reasoningEffort)) return chosen
      log.warn(MODULE, `${provider}/${model} 没有“${reasoningEffort}”这一档思考强度了，子 Agent 先用它默认的`)
      return { provider, model }
    }
    try { return await Promise.race([ask(), late]) } finally { clearTimeout(timer) }
  }

  /** 子 Agent 已经开工了，却没听见它“建好了”：这一版 DSH 没有那个通知，选的用不上。只记一次。 */
  private started({ kind, agent }: KidNews): void {
    if (kind !== 'started' || !agent || this.warned || this.looked.has(agent) || !this.chosenFor(agent)) return
    this.warned = true
    log.warn(MODULE, 'DSH 建好子 Agent 时没有通知插件，选的模型换不上，都和分支一样')
  }
}
