/**
 * 分支要派一个帮手时的那道关口：项目还有没有空位（capacity.ts）、用户让不让派和派几个（service.mayDispatch），两样都过才放行；
 * 新分支要开时，也来这里问有没有空位。规矩都不在这里，这里只管按什么先后问、占上的名额什么时候还。
 *
 * 模型一句话能并排派十个，第一个起来之前十个都已经问过了，所以放行就当场占上，一直到它真起来、或者没起成。
 * 名额记到每一次调用头上：被拒绝的那次 DSH 也会报“工具出错”，不认是哪一次就还，还掉的会是别人占着的。
 */
import { reallyMost, Reservations, roomFor, whyNotMore } from './capacity.js';
import { log } from './log.js';
import { KID_TOOL } from './service.js';
const BROKEN = '没派：插件这会儿核对不了能不能派帮手。这些活你自己做，不要再试';
const QUEUE_FIRST = '没派：项目里有新分支在排队等空位，先让给它。这些活你自己做，或者等有做完的再派';
export class Dispatch {
    service;
    slots = new Reservations();
    /** 放行了、还没有结果的那几次：分支的对话编号 → 哪几次调用；up 是名额已经还了（它的帮手起来了，从此算在活着的里） */
    calls = new Map();
    /** DSH 说过已经起来了、还没走的帮手。DSH 的清单里会早几毫秒就有它，那一会儿它的名额还占在调用头上，不能算两遍 */
    risen = new Set();
    constructor(service) {
        this.service = service;
    }
    /** 接上：帮手起来了、调用有了结果、分支一轮结束，占着的都要还；DSH 的上限要知道哪个项目有帮手在外面（正要叫回来的也算；停着等用户的不算，不能为它一直高着）。启动时叫一次。 */
    attach() {
        const { service } = this, { ctx } = service;
        service.hostLimit.kidsOut = projectId => this.slots.count(projectId) > 0 || service.threadsOf(projectId).some(t => service.kids.alive(t).length > 0) || service.kidBlocked.calling.has(projectId);
        service.kids.onNews((news) => { if (news.kind === 'started') {
            this.risen.add(news.kidId);
            this.up(news.branchId);
        }
        else
            this.risen.delete(news.kidId); });
        ctx.on('tools/post-execute', async (exec, result, next) => {
            const decision = await next();
            if (exec?.name === KID_TOOL && exec.agent)
                this.over(exec.agent, String(exec.callId ?? ''), Boolean(result?.isError) || decision?.kind === 'block');
            return decision;
        });
        ctx.on('agent/status', (payload) => { if (payload?.agent && payload.status === 'idle')
            this.forget(payload.agent); });
    }
    /**
     * 这个分支现在要派一个。放行返回空的，不放行返回说给它听的那句。
     * 中间不能有等待：并排问的几个会都看到同一个数。先问空位、再问用户让不让：用户那边放行就占他说的一个数，没空位的不该占。
     * 核对的时候出了错，一律不放行，占上的还掉。
     */
    ask(agent, callId) {
        const { service } = this, t = service.threadOfSession(agent.id), project = t && service.projects.get(t.projectId);
        if (!t || !project)
            return BROKEN;
        const mine = this.calls.get(agent.id) ?? new Map();
        let allowed = false;
        try {
            const limits = service.hostLimit.limits(project), alive = this.alive(project.id);
            const full = this.slots.reserve(project.id, t.id, limits, alive);
            if (full)
                return '没派：' + full;
            mine.set(callId, { branchId: t.id, up: false });
            this.calls.set(agent.id, mine);
            // 用户开的新分支在等空位：有空出来的先给它，不能让一直派帮手的分支把它挤在外面
            const held = this.slots.count(project.id) - 1;
            if (whyNotMore(limits, { branches: alive.branches + this.waiting(project), kids: alive.kids + held }))
                return QUEUE_FIRST;
            const may = service.mayDispatch(agent, callId);
            if (!may.ok)
                return may.reason;
            allowed = true;
            void service.hostLimit.follow();
            return '';
        }
        catch (error) {
            log.error('派帮手', `${t.name}：核对能不能派帮手时出错，按不能派处理`, error);
            return BROKEN;
        }
        finally {
            if (!allowed)
                this.over(agent, callId, true);
        }
    }
    /** 把一个停着等用户的帮手叫回来（kid-blocked.ts）之前占一个位置，和派新的是同一笔账。放不下返回 false；占上了的，叫成没叫成都要 cameBack。中间不能有等待，理由同 ask。 */
    takeBack(agent, kidId) {
        const { service } = this, t = service.threadOfSession(agent.id), project = t && service.projects.get(t.projectId);
        if (!t || !project || this.room(project) < 1 || this.slots.reserve(project.id, t.id, service.hostLimit.limits(project), this.alive(project.id)))
            return false;
        this.calls.set(agent.id, (this.calls.get(agent.id) ?? new Map()).set(kidId, { branchId: t.id, up: false }));
        return true;
    }
    cameBack(agent, kidId) { this.over(agent, kidId, false); }
    /** 项目里还放不放得下一个新分支；放不下返回一句话，它就在排队里等。 */
    whyNoBranch(project) {
        const limits = this.service.hostLimit.limits(project), alive = this.alive(project.id), kids = alive.kids + this.slots.count(project.id);
        return roomFor(limits, { ...alive, kids }) ? '' : `这个项目同时最多 ${reallyMost(limits)} 个 Agent 在干活，现在满了（分支 ${alive.branches} 个，它们派出去的 ${kids} 个）`;
    }
    /** 现在还能再派几个帮手：排着队等空位的新分支要的先留出来，和 ask 放行时数的是同一笔账。 */
    room(project) {
        const alive = this.alive(project.id);
        return roomFor(this.service.hostLimit.limits(project), { branches: alive.branches + this.waiting(project), kids: alive.kids + this.slots.count(project.id) });
    }
    /** 现在占着名额的。正在起的、刚叫起来还没动的分支也算。 */
    alive(projectId) {
        const { service } = this, all = service.threadsOf(projectId);
        const kids = (t) => { const now = service.kids.alive(t); return now.length - Math.min(now.filter(k => !this.risen.has(k.id)).length, this.pending(t.id)); };
        return { branches: all.filter(t => t.status === 'starting' || service.liveAgent(t) !== undefined || service.wokenLately(t.id)).length, kids: all.reduce((n, t) => n + kids(t), 0) };
    }
    /** 现在就能开、只等空位的新分支有几个：等别的分支先完成的、项目暂停着的、分支数已经到顶的不算。 */
    waiting(project) {
        if (project.paused)
            return 0;
        return Math.min(this.service.readyToStart(project.id).length, Math.max(0, project.maxRunning - this.service.runningCount(project.id)));
    }
    /** 这个分支放行了、还没起来的有几个。 */
    pending(branchId) { return [...this.calls.values()].flatMap(mine => [...mine.values()]).filter(c => c.branchId === branchId && !c.up).length; }
    /** 这个分支有一个帮手起来了。DSH 不说是哪一次调用起的：算在最早那次还没起来的头上，总数是对的。 */
    up(branchId) {
        for (const mine of this.calls.values())
            for (const call of mine.values())
                if (call.branchId === branchId && !call.up) {
                    call.up = true;
                    this.slots.release(branchId);
                    return;
                }
    }
    /** 这一次调用有了结果。名额还没还的还掉；没派成的，用户答应的数也还回去。 */
    over(agent, callId, failed) {
        const mine = this.calls.get(agent.id), call = mine?.get(callId);
        if (!mine || !call)
            return;
        mine.delete(callId);
        if (!mine.size)
            this.calls.delete(agent.id);
        if (!call.up)
            this.slots.release(call.branchId);
        if (failed)
            this.service.dispatchFailed(agent, callId);
    }
    /** 分支一轮结束了：半路没了下文的调用（刚派就被停下，DSH 不会再报结果）都还掉。 */
    forget(agent) {
        const mine = this.calls.get(agent.id);
        if (!mine)
            return;
        for (const callId of [...mine.keys()])
            this.over(agent, callId, true);
        const t = this.service.threadOfSession(agent.id);
        if (t)
            this.slots.clear(t.id);
    }
}
