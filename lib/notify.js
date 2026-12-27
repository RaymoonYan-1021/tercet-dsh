/**
 * 系统通知（电脑右下角弹出来的那种）：每个项目各设各的，哪些事弹、哪些不弹，规矩只在这一个文件里。
 * 只管弹不弹。右栏的圆点、“几个分支在等你”、要不要中控在对话里说一声（项目的 quiet），都不归它管，关掉通知也不受影响。
 */
/** 没设过的项目：分支有动静就弹，中控说话不弹。和能单独设之前一模一样 */
const USUAL = { coordinator: 'none', branches: 'all' };
/** 要用户出手的那几种。别的（做完出包、查完、写回、中控回了话）只是告诉他一声 */
const NEEDS_YOU = ['question', 'approve', 'budget', 'stuck', 'stopped', 'conflict', 'failed'];
const isWhen = (v) => v === 'all' || v === 'needs' || v === 'none';
export const notifyOf = (project) => project?.notify ?? USUAL;
/** 界面改了哪几项，就改哪几项；别的照旧。认不出的值不算。 */
export function changeNotify(now, change) {
    const off = typeof change.on === 'boolean' ? !change.on : now.off === true;
    return { ...off ? { off: true } : {}, coordinator: isWhen(change.coordinator) ? change.coordinator : now.coordinator, branches: isWhen(change.branches) ? change.branches : now.branches };
}
/**
 * 这一条弹不弹。有 threadId 的是分支的事，没有的是中控的。
 * relays：中控这一轮只是转说分支遇到的麻烦。那件事分支自己已经弹过一次，一件事不弹两遍；分支的通知关着时才照中控的算。
 */
export function wantsNotice(project, notice) {
    const set = notifyOf(project);
    if (set.off || (notice.relays && set.branches !== 'none'))
        return false;
    const when = notice.threadId ? set.branches : set.coordinator;
    return when === 'all' || (when === 'needs' && NEEDS_YOU.includes(notice.kind));
}
/** 通知里只放得下一小段：去掉排版记号，压成一行。 */
const brief = (text) => text.replace(/^\s*(?:#{1,6}|>|[-*]|\d+\.)\s+/gm, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
/**
 * 中控刚说完的一轮，要告诉用户的是哪一种：在问他、出错停下、回了话。空的是没有：他自己按停的、被插件拦下的空一轮、一个字没说的。
 * asked：这一轮里新提的问题；words：这一轮最后说的话。
 */
export function talkKind(reason, asked, words) {
    if (asked)
        return { kind: 'question', body: '在问你：' + brief(asked) };
    if (reason?.kind === 'error')
        return { kind: 'failed', body: '出错停下了：' + brief(reason.error?.message ?? '原因不明') };
    const said = reason?.kind === 'completed' || reason?.kind === 'max-tokens' ? brief(words) : '';
    return said ? { kind: 'reply', body: said } : undefined;
}
