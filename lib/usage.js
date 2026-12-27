/**
 * 「项目设置」的“使用情况”页：这个项目到今天一共用了多少 token，其中多少走了缓存，今天、昨天、最近 7 天各多少，每个分支用掉了自己预算的几成。
 * 只在那一页开着时才算（routes.ts 的 usage），每几秒来一次的那两个接口不碰这里。
 * 分支的数就是登记里的 usedTokens，它派出去的帮手用的也在里面（spent.ts）：预算用完时让分支停下的也是它。中控的插件不记，问 DSH 要。
 * 帮手来、走的时候记账也在这里（countKid、countLostKids）：要问 DSH 一个对话用了多少（session-usage.ts）。
 */
import { BUDGET_CHOICES, isDone, ownBudget } from './budget.js';
import { log } from './log.js';
import { UserFacingError } from './service.js';
import { sessionParts, storedSteps } from './session-usage.js';
import { addSplit, dayOf, kidCame, kidGone, ownSpent, sizeOf, splitOf, splitSum, totalOf } from './spent.js';
import { BUDGET_NEAR } from './stuck.js';
const count = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
/** 帮手走了：最后一步用的算上，把它从“还没走的”里划掉。读不到它用了多少也划掉、写日志：最多少记一步；留着的话登记会越来越长。 */
async function kidLeft(service, branchId, kidId, known) {
    const steps = known ?? await storedSteps(service.ctx, kidId, service.threads.get(branchId)?.sessionId);
    if (steps === null)
        log.warn('使用情况', '没读到一个帮手一共用了多少，它的最后一步没算进分支', undefined, { 会话: kidId });
    if (service.threads.get(branchId))
        await service.threads.update(branchId, cur => kidGone(cur, kidId, steps === 'gone' ? null : steps));
}
/** 有帮手来、走了（index.ts 接上）。它干活时用的在它每一步开始前记（service.kidOutOfBudget）；走了以后最后一步没有下一步了，在这里补。 */
export async function countKid(service, { kind, branchId, kidId, agent }) {
    const steps = agent && service.usageOf(agent);
    if (kind === 'settled')
        await kidLeft(service, branchId, kidId, steps);
    else
        await service.threads.update(branchId, cur => kidCame(cur, kidId, totalOf(steps ?? [])));
}
/** 启动后看一次：DSH 退出、插件重装时还没走的帮手，没人来说它走了，照它存下来的对话补上。还在干活的不动，它走的时候会说。 */
export async function countLostKids(service) {
    for (const [, t] of [...service.threads.entries()])
        for (const kidId of Object.keys(t.kidsCounted ?? {}))
            if (!service.ctx.agents.get(kidId))
                await kidLeft(service, t.id, kidId);
}
/** 对话记录里没有的那几次，照四样给。 */
const asideParts = (a) => a ? { input: a.fresh - a.write - a.output, hit: a.hit, write: a.write, output: a.output } : { input: 0, hit: 0, write: 0, output: 0 };
const addParts = (a, b) => ({ input: a.input + b.input, hit: a.hit + b.hit, write: a.write + b.write, output: a.output + b.output });
const AT_ONCE = 4, KIDS_MS = 8000;
/**
 * 一个分支派过的帮手，四样用量加在一起。登记里帮手那一份的 fresh 是输入和输出混着的，算不出命中率，所以照 DSH 的名单一个一个问。
 * 有一个读不到、时间不够、加起来比登记的还少（有对话没了），就是 undefined：不拿缺一块的数算。
 */
async function kidParts(service, t, ms) {
    const ids = await service.kids.chats(t, ms), end = Date.now() + KIDS_MS, sum = { input: 0, hit: 0, write: 0, output: 0 };
    let missing = false;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, ids.length) }, async () => {
        for (let id = ids.shift(); id && !missing; id = ids.shift()) {
            const p = Date.now() < end ? await sessionParts(service.ctx, id, ms) : null;
            if (!p || p === 'gone')
                missing = true;
            else
                for (const k of ['input', 'hit', 'write', 'output'])
                    sum[k] += p[k];
        }
    }));
    const aside = t.usageSplit?.kidsAside;
    return missing || sum.input + sum.hit + sum.write + sum.output < count(t.kidTokens) - sizeOf(aside) ? undefined : addParts(sum, asideParts(aside));
}
export async function branchParts(service, threadId, ms = 5000) {
    const t = service.threads.get(threadId);
    if (!t)
        return { state: 'gone' };
    if (!t.sessionId)
        return { state: 'new' };
    const [p, kids] = await Promise.all([sessionParts(service.ctx, t.sessionId, ms), t.kidTokens ? kidParts(service, t, ms) : undefined]);
    return p === 'gone' ? { state: 'gone' } : p ? { state: 'ok', ...addParts(p, asideParts(t.usageSplit?.aside)), ...kids ? { kids } : {} } : { state: 'unread' };
}
/** 中控这个对话一共用了多少：记录里的，加上记录里没有的那几次。 */
export async function coordinatorUsage(service, project, ms = 5000) {
    const got = await coordinatorRecord(service, project, ms), aside = service.projects.get(project.id)?.coordinatorAside;
    return got && aside ? { ...got, total: got.total + sizeOf(aside), split: addSplit(got.split, aside) } : got;
}
/** 照中控的对话记录数，拆开。对话没了是 0，读不到是 null；undated 是读不到哪天用了多少，days 空着。 */
export async function coordinatorRecord(service, project, ms = 5000) {
    const id = project.coordinatorSessionId, p = await sessionParts(service.ctx, id, ms);
    if (!p)
        return null;
    const { input, hit, write, output } = p === 'gone' ? { input: 0, hit: 0, write: 0, output: 0 } : p, fresh = input + write + output, total = hit + fresh;
    if (!total)
        return { total, split: { hit, fresh, days: {} } };
    const session = service.coordinatorSession(project), steps = (session && service.usageOf({ session })) ?? await storedSteps(service.ctx, id, undefined, ms);
    return Array.isArray(steps) ? { total, split: { hit, fresh, days: splitOf(steps).days } } : { total, split: { hit, fresh, days: {} }, undated: true };
}
const SPLIT_MS = 10_000, WAIT_MS = 60_000;
/** 刚才没读到的分支（登记编号 → 到什么时候再试） */
const later = new Map();
/**
 * 以前的分支只记了总数：它的对话还在的，打开这一页时读一遍，拆开记下，以后不再读。
 * 几个一起读，最多忙 SPLIT_MS；没读到的、没轮到的先算“拆不开的”，下次再说（没读到的过一会儿才再试）。
 */
async function splitOld(service, projectId) {
    const start = Date.now(), old = service.threadsOf(projectId).filter(t => t.usedTokens > 0 && !t.usageSplit?.own && (later.get(t.id) ?? 0) <= start);
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, old.length) }, async () => {
        for (let t = old.shift(); t && Date.now() - start < SPLIT_MS; t = old.shift()) {
            const { id } = t, steps = await service.ownSteps(t);
            if (!steps) {
                later.set(id, Date.now() + WAIT_MS);
                continue;
            }
            later.delete(id);
            if (service.threads.get(id))
                await service.threads.update(id, cur => ownSpent(cur, steps)).catch(error => log.warn('使用情况', '没能把以前的用量拆开记下', error, { 分支: id }));
        }
    }));
}
/** coordinatorGone：中控的对话刚删掉、DSH 这次运行里还没忘掉它，用量已经记进 gone 了，不能再算一遍。 */
export async function projectUsage(service, projectId, coordinatorGone = () => false) {
    const at = service.projects.get(projectId);
    if (!at)
        throw new UserFacingError('找不到这个项目');
    const [middle] = await Promise.all([coordinatorGone(at.coordinatorSessionId) ? undefined : coordinatorUsage(service, at), splitOld(service, projectId)]);
    // 等 DSH 的这会儿可能有分支删掉了：都读完再一起取，不然它会两边都不算、或者算两遍
    const project = service.projects.get(projectId) ?? at;
    const cap = service.budgetCap(project), threads = service.threadsOf(projectId), coordinator = middle === null ? null : middle?.total ?? 0;
    const gone = { branches: count(project.usageGone?.branches), coordinator: count(project.usageGone?.coordinator) };
    const all = addSplit(middle?.split, project.usageGone?.split, ...threads.map(t => splitSum(t.usageSplit)));
    const total = threads.reduce((n, t) => n + count(t.usedTokens), 0) + (coordinator ?? 0) + gone.branches + gone.coordinator, now = Date.now();
    /** 从 back 天前起，往回数 n 天，一共用了多少；0 是今天 */
    const days = (back, n = 1) => Array.from({ length: n }, (_, i) => all.days[dayOf(now, back + i)] ?? 0).reduce((a, b) => a + b, 0);
    return {
        cap: { now: cap === 'none' ? null : cap, usual: service.config.budgetTokens, choices: BUDGET_CHOICES },
        branches: threads.map((t) => {
            const used = count(t.usedTokens), budget = service.budgetOf(t), done = isDone(t) && service.liveAgent(t)?.status !== 'running';
            return { id: t.id, title: t.title || t.name, used, ...t.kidTokens ? { kids: count(t.kidTokens) } : {}, budget, ...done ? { done: true } : { ...ownBudget(t) === undefined ? {} : { own: true }, ...budget !== null && used >= budget * BUDGET_NEAR ? { near: true } : {} } };
        }),
        coordinator, gone,
        guess: count(project.usageGone?.guess) + count(project.coordinatorAside?.guess) + threads.reduce((n, t) => n + count(t.usageSplit?.aside?.guess), 0),
        split: { hit: all.hit, fresh: all.fresh, unknown: Math.max(0, total - all.hit - all.fresh) },
        days: { today: days(0), yesterday: days(1), week: days(0, 7), weekBefore: days(7, 7), ...middle?.undated ? { noCoordinator: true } : {} },
    };
}
