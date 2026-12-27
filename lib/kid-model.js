import { log } from './log.js';
import { KID_PRESET } from './util.js';
const MODULE = '子 Agent 的模型';
export class KidModel {
    service;
    presetOf;
    waitMs;
    /** DSH 说过“建好了”的那些 */
    looked = new WeakSet();
    warned = false;
    /** presetOf：这个对话用的是哪个模式。waitMs：问 DSH 那个模型还在不在，最多等这么久，子 Agent 正等着开工。 */
    constructor(service, presetOf, waitMs = 5000) {
        this.service = service;
        this.presetOf = presetOf;
        this.waitMs = waitMs;
    }
    /** 接上 DSH 的通知（index.ts 启动时叫一次）。 */
    attach() {
        const { service } = this;
        service.ctx.on('agent/created', (made) => this.created(made ?? {}));
        service.ctx.effect(() => service.kids.onNews(news => this.started(news)));
    }
    /** 这个子 Agent 该单独用的模型；不是分支派的子 Agent、没选过，就没有。 */
    chosenFor(agent) {
        const branch = this.service.kids.branchOf(agent), chosen = branch && this.service.projects.get(branch.projectId)?.kidModel;
        return chosen && this.presetOf(agent) === KID_PRESET ? chosen : undefined;
    }
    /** 不能往外抛：抛出去，这个子 Agent 就建不成了。也不能返回东西。 */
    async created({ agent, source, signal }) {
        if (!agent)
            return;
        this.looked.add(agent);
        let chosen;
        try {
            chosen = this.chosenFor(agent);
            if (!chosen || source === 'resume')
                return;
            if (source !== 'startup')
                throw new Error(`DSH 没说清它是新建的还是叫回来的（${source}）`);
            const pick = await this.usable(chosen, signal);
            if (signal?.aborted)
                return;
            agent.model.select(pick);
            log.info(MODULE, `新派的子 Agent 用 ${pick.provider}/${pick.model}`, { 会话: agent.id, 思考强度: pick.reasoningEffort ?? '这个模型默认的' });
        }
        catch (error) {
            log.warn(MODULE, `没能让子 Agent 用选的${chosen ? ` ${chosen.provider}/${chosen.model}` : '那个模型'}，这一个和分支一样`, error, { 会话: agent.id });
        }
    }
    /** 选的那个现在用得了，返回给它用的；用不了、问不出来，抛出原因。模型还在、只是没有选的那一档了：空着，DSH 会用它默认的。 */
    async usable(chosen, signal) {
        const { provider, model, reasoningEffort } = chosen, llm = this.service.ctx.get('llm');
        let timer;
        const late = new Promise((_done, fail) => { timer = setTimeout(() => fail(new Error(`等了 ${this.waitMs} 毫秒，DSH 还没说这个模型能不能用`)), this.waitMs); });
        const ask = async () => {
            if (!await llm.isModelInCatalog(provider, model))
                throw new Error('现在的模型清单里没有它：登录掉了、钥匙没了，或者下架了');
            if (!reasoningEffort || (await llm.resolveModelInfo(provider, model, signal)).reasoning?.efforts.some(e => e.id === reasoningEffort))
                return chosen;
            log.warn(MODULE, `${provider}/${model} 没有“${reasoningEffort}”这一档思考强度了，子 Agent 先用它默认的`);
            return { provider, model };
        };
        try {
            return await Promise.race([ask(), late]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    /** 子 Agent 已经开工了，却没听见它“建好了”：这一版 DSH 没有那个通知，选的用不上。只记一次。 */
    started({ kind, agent }) {
        if (kind !== 'started' || !agent || this.warned || this.looked.has(agent) || !this.chosenFor(agent))
            return;
        this.warned = true;
        log.warn(MODULE, 'DSH 建好子 Agent 时没有通知插件，选的模型换不上，都和分支一样');
    }
}
