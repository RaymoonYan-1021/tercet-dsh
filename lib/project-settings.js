/**
 * 「项目设置」窗口（左栏项目那一行的「…」菜单里）：图标和它的颜色、中控的思考强度、分支默认模型、子 Agent 用的模型、同时最多几个 Agent 在干活、没说派几个子 Agent 时最多派几个、分支自己能不能定派不派、猜不猜他下一句、每个分支的预算上限。
 * 只有用户本人在界面上点才会走到这里（routes.ts 的 project-settings），没有给模型用的工具能改这几样。
 * 项目名和项目指令也在那个窗口里，但各有原来的接口，和别处改是同一份，不在这里再存一遍。
 */
import { BUDGET_CHOICES } from './budget.js';
import { CAP_CHOICES, CAP_DEFAULT, capOf, shortOf } from './capacity.js';
import { KIDS_UNSAID } from './consent.js';
import { unsaidChoices, unsaidOf } from './kid-permit.js';
import { coordinatorEffort, lowestEffort, thinkingEfforts } from './orchestrate.js';
import { UserFacingError } from './service.js';
/** 图标能上的颜色，只记这些编号；画成什么颜色由界面定（client.js 的 ICON_COLORS，两边要一样）。 */
export const ICON_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
function projectOf(service, id) {
    const project = service.projects.get(id);
    if (!project)
        throw new UserFacingError('找不到这个项目');
    return project;
}
const entryOf = (groups, provider, model) => groups.find(g => g.id === provider)?.models.find(m => m.id === model);
export async function projectSettings(service, id) {
    const project = projectOf(service, id), groups = await service.modelGroups().catch(() => []);
    const now = service.coordinatorModel(project) ?? { provider: '', model: '' }, entry = entryOf(groups, now.provider, now.model);
    const all = entry?.reasoning?.efforts ?? [], ids = all.map(e => e.id), can = thinkingEfforts(ids);
    return {
        id: project.id, name: project.name, icon: project.icon ?? '', iconColor: project.iconColor ?? '', instructions: project.instructions ?? '',
        coordinator: {
            ...now, modelName: entry?.name ?? now.model, efforts: all.filter(e => can.includes(e.id)).map(e => ({ id: e.id, name: e.name })),
            effort: coordinatorEffort(ids, project.coordinatorEffort), lowest: lowestEffort(ids),
        },
        branchModel: project.branchModel ?? null,
        kidModel: project.kidModel ?? null,
        agents: { now: capOf(project), usual: CAP_DEFAULT, choices: CAP_CHOICES, short: shortOf(service.hostLimit.limits(project)) },
        kids: { now: unsaidOf(project), usual: KIDS_UNSAID, choices: unsaidChoices(project), free: project.kidsFree === true },
        guess: !project.noGuess,
        groups,
    };
}
/** 改其中几样；没提到的不动。先全部核对完再存，有一样不对就什么都不改。 */
export async function saveProjectSettings(service, id, b) {
    const project = projectOf(service, id), patch = [];
    if (typeof b.icon === 'string') {
        const icon = b.icon;
        if (icon && !/^[a-z0-9-]{1,40}$/.test(icon))
            throw new UserFacingError('没有这个图标');
        patch.push((p) => { if (icon)
            p.icon = icon;
        else
            delete p.icon; });
    }
    if (typeof b.iconColor === 'string') {
        const color = b.iconColor;
        if (color && !ICON_COLORS.includes(color))
            throw new UserFacingError('没有这个颜色');
        patch.push((p) => { if (color)
            p.iconColor = color;
        else
            delete p.iconColor; });
    }
    if (typeof b.coordinatorEffort === 'string') {
        const want = b.coordinatorEffort, now = service.coordinatorModel(project), ids = now ? entryOf(await service.modelGroups(), now.provider, now.model)?.reasoning?.efforts.map(e => e.id) ?? [] : [];
        if (want && !thinkingEfforts(ids).includes(want))
            throw new UserFacingError(`中控现在用的模型没有“${want}”这一档思考强度`);
        // 选的就是最低一档：和没选一样，不记。以后换了模型，还是跟着那个模型的最低一档
        patch.push((p) => { if (want && want !== lowestEffort(ids))
            p.coordinatorEffort = want;
        else
            delete p.coordinatorEffort; });
    }
    for (const which of ['branchModel', 'kidModel']) {
        if (b[which] === null)
            patch.push((p) => { delete p[which]; });
        else if (b[which] !== undefined) {
            const m = b[which];
            const provider = String(m.provider ?? ''), model = String(m.model ?? ''), reasoningEffort = String(m.reasoningEffort ?? '');
            if (!provider || !model)
                throw new UserFacingError('缺少模型');
            const found = await service.checkModel(provider, model, reasoningEffort);
            if (typeof found === 'string')
                throw new UserFacingError(found);
            // 没写强度的不替他补上默认那一档：空着的意思，分支是“按难易选”，子 Agent 是“用这个模型默认的”
            patch.push((p) => { p[which] = { provider, model, ...reasoningEffort && found.reasoningEffort ? { reasoningEffort } : {} }; });
        }
    }
    if (b.maxAgents !== undefined) {
        const most = Number(b.maxAgents);
        if (!CAP_CHOICES.includes(most))
            throw new UserFacingError('没有这一档数量');
        patch.push((p) => { p.maxAgents = most; });
    }
    if (b.kidsUnsaid !== undefined) {
        const most = b.kidsUnsaid;
        if (!unsaidChoices(project).includes(most))
            throw new UserFacingError('没有这一档数量');
        // 选的就是默认的：和没选一样，不记
        patch.push((p) => { if (most === KIDS_UNSAID)
            delete p.kidsUnsaid;
        else
            p.kidsUnsaid = most; });
    }
    if (typeof b.kidsFree === 'boolean') {
        const on = b.kidsFree;
        patch.push((p) => { if (on)
            p.kidsFree = true;
        else
            delete p.kidsFree; });
    }
    if (typeof b.guess === 'boolean') {
        const on = b.guess;
        patch.push((p) => { if (on)
            delete p.noGuess;
        else
            p.noGuess = true; });
    }
    const cap = b.budget === undefined ? undefined : b.budget === 'none' ? 'none' : Number(b.budget);
    if (typeof cap === 'number' && !BUDGET_CHOICES.includes(cap))
        throw new UserFacingError('没有这一档预算');
    // “无限制”要用户在页面上看过警告、又点了一次确认，才带着 confirmed 来
    if (cap === 'none' && b.confirmed !== true)
        throw new UserFacingError('改成无限制要先确认：分支不会再因为用量停下来');
    if (cap !== undefined)
        await service.setBudgetCap(id, cap === service.config.budgetTokens ? undefined : cap); // 选的就是默认的：和没选一样，不记
    if (!patch.length)
        return;
    const next = await service.projects.update(id, (p) => { const out = { ...p }; for (const run of patch)
        run(out); return out; });
    // 中控正开着就当场换上，下一轮就按新的来；没开着的，它下次活过来时会自己对一次
    if (b.coordinatorEffort !== undefined)
        await service.steadyCoordinator(service.ctx.agents.get(next.coordinatorSessionId));
    // DSH 自己的上限跟着改。等它改完再回话：页面上那一行要照改完的样子写
    if (b.maxAgents !== undefined)
        await service.hostLimit.follow(true);
}
