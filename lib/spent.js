/** 按天的数留几天，连今天在内。 */
export const DAYS_KEPT = 31;
const count = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
/**
 * 一步报上来的用量算多少：DSH 给了总数（totalTokens）就用总数；没给，就把四样加起来——没走缓存的输入、从缓存读的输入、写进缓存的输入、输出。
 * 走缓存的也算：预算管的是让模型过了多少字，不是花了多少钱。
 */
export function stepTokens(usage) {
    const u = (usage ?? {});
    return typeof u.totalTokens === 'number' ? count(u.totalTokens) : count(u.inputTokens) + count(u.cacheReadTokens) + count(u.cacheWriteTokens) + count(u.outputTokens);
}
/**
 * 这条记录是不是问了一次模型、报了多少用量。DSH 每问一次只写一条，不会两条说的是同一次：
 *  - 答成了是 assistant/message；中途失败的（不管后来重试成了没有）是 assistant/attempt，用量只在 stream 里，取最后报的那一个；
 *  - 自动压缩问的那一次是 compaction/summary（没压成的，DSH 不留用量）。
 */
export function usageIn(e) {
    if (e.type === 'compaction/summary')
        return e.data?.usage;
    if (e.type !== 'assistant/message' && e.type !== 'assistant/attempt')
        return undefined;
    const stream = e.data?.stream;
    return e.data?.usage ?? (Array.isArray(stream) ? stream.findLast(r => r?.type === 'chunk' && r.chunk?.type === 'usage')?.chunk.usage : undefined);
}
/** 一段对话记录里，用掉了 token 的每一次。 */
export function stepsIn(events) {
    return events.flatMap((e) => {
        const usage = usageIn(e), used = stepTokens(usage);
        return used ? [{ ...typeof e.time === 'number' ? { at: e.time } : {}, used, hit: Math.min(used, count(usage?.cacheReadTokens)) }] : [];
    });
}
/** 这些步一共用了多少。 */
export const totalOf = (steps) => steps.reduce((n, s) => n + s.used, 0);
/** 这个时刻是哪一天，写成 2026-12-26；back 是再往前数几天。照这台电脑自己的日子，半夜零点换。 */
export function dayOf(at, back = 0) {
    const d = new Date(at);
    d.setDate(d.getDate() - back);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}
const oldestDay = () => dayOf(Date.now(), DAYS_KEPT - 1);
/** 几笔拆开的加成一笔；太早的日子不留，hit 和 fresh 不受影响。 */
export function addSplit(...list) {
    const out = { hit: 0, fresh: 0, days: {} }, oldest = oldestDay();
    for (const one of list) {
        if (!one)
            continue;
        out.hit += one.hit;
        out.fresh += one.fresh;
        for (const [day, n] of Object.entries(one.days))
            if (day >= oldest)
                out.days[day] = (out.days[day] ?? 0) + n;
    }
    return out;
}
/** 把这些步拆开；from 是前面已经算过多少，只拆后面多出来的。一步算在它说完的那一天。 */
export function splitOf(steps, from = 0) {
    let seen = 0;
    return addSplit(...steps.map((s) => {
        seen += s.used;
        const used = Math.min(s.used, Math.max(0, seen - from)), hit = Math.min(s.hit, used);
        return { hit, fresh: used - hit, days: used && s.at !== undefined ? { [dayOf(s.at)]: used } : {} };
    }));
}
/** 一个分支四份加成一笔。 */
export const splitSum = (s) => addSplit(s?.own, s?.kids, s?.aside, s?.kidsAside);
export const sizeOf = (s) => s ? s.hit + s.fresh : 0;
/** 对话记录里没有的一次，加进那一份里。 */
export function addAside(had, usage, at, guess = false) {
    const u = (usage ?? {}), used = stepTokens(u), hit = Math.min(used, count(u.cacheReadTokens));
    const write = Math.min(used - hit, count(u.cacheWriteTokens)), output = Math.min(used - hit - write, count(u.outputTokens));
    return { ...addSplit(had, splitOf([{ at, used, hit }])), write: (had?.write ?? 0) + write, output: (had?.output ?? 0) + output, ...guess || had?.guess ? { guess: (had?.guess ?? 0) + (guess ? used : 0) } : {} };
}
/** 记到分支头上；kid：是它的帮手问的。 */
export function asideSpent(t, usage, at, kid = false, guess = false) {
    const used = stepTokens(usage), which = kid ? 'kidsAside' : 'aside';
    return { ...t, usedTokens: (t.usedTokens || 0) + used, ...kid ? { kidTokens: (t.kidTokens ?? 0) + used } : {}, usageSplit: { ...t.usageSplit, [which]: addAside(t.usageSplit?.[which], usage, at, guess) } };
}
/** 分支自己的对话到现在走过的每一步；读不到是 undefined，什么都不动。拆开的每次从头算，所以升级以前用掉的，它的对话还在就也拆得开。 */
export function ownSpent(t, steps) {
    if (!steps)
        return t;
    const own = totalOf(steps), used = Math.max(t.usedTokens || 0, own + (t.kidTokens ?? 0) + sizeOf(t.usageSplit?.aside)), had = t.usageSplit?.own;
    if (had ? own <= had.hit + had.fresh : !used)
        return t;
    return { ...t, usedTokens: used, usageSplit: { ...t.usageSplit, own: splitOf(steps) } };
}
/** 帮手来了，它的对话这会儿已经用了 now：从这里开始算。新来的是 0；用户在它的对话里又把它叫起来的，以前用的早算过了。已经记着的不动。 */
export function kidCame(t, kidId, now) {
    return t.kidsCounted?.[kidId] === undefined ? { ...t, kidsCounted: { ...t.kidsCounted, [kidId]: now } } : t;
}
/** 帮手的对话到现在走过的每一步：比上次多出来的，加到分支头上。 */
export function kidSpent(t, kidId, steps) {
    const known = t.kidsCounted?.[kidId], now = totalOf(steps), more = now - (known ?? 0);
    if (known !== undefined && more <= 0)
        return t;
    return {
        ...t, usedTokens: (t.usedTokens || 0) + more, kidTokens: (t.kidTokens ?? 0) + more, kidsCounted: { ...t.kidsCounted, [kidId]: now },
        usageSplit: { ...t.usageSplit, kids: addSplit(t.usageSplit?.kids, splitOf(steps, known)) },
    };
}
/** 帮手走了：最后一步用的加上，名字划掉。读不到它的对话是 null，只划掉。没记着它的不算：它已经走过一次了。 */
export function kidGone(t, kidId, steps) {
    if (t.kidsCounted?.[kidId] === undefined)
        return t;
    const next = { ...steps ? kidSpent(t, kidId, steps) : t }, { [kidId]: _, ...rest } = next.kidsCounted;
    if (Object.keys(rest).length)
        next.kidsCounted = rest;
    else
        delete next.kidsCounted;
    return next;
}
