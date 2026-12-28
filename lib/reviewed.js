/** 文件比这还多的不逐个记，登记里放不下；手上换了一版以后照实说对不出来。一个分支只留最近一次审查的这份记录。 */
export const REVIEWED_FILES = 500;
const MARK = 12, REMOVED = '-';
const markOf = (c) => c.type === 'D' ? REMOVED : c.newBlob?.slice(0, MARK) ?? '';
export function versionOf(pkg) {
    const { name, head, changes } = pkg;
    return { pkg: name, head, ...changes && changes.length <= REVIEWED_FILES ? { files: Object.fromEntries(changes.map(c => [c.path, markOf(c)])) } : {} };
}
/**
 * 手上这一版和审查看的那一版差在哪，一句话；内容都是审过的、没有记录可比的是空的。
 * 新加的、内容变了的、原来改着后来整个删掉的，都算没看过。审过的文件不在这一版里了：用户没挑的（left）、先写回了的（rest）、项目里已经有一样改动的（mergedIn）不提，其余的照实说少了。
 */
export function sinceReview(seen, pkg) {
    if (!seen || !pkg || seen.head === pkg.head)
        return '';
    const files = seen.files, changes = pkg.changes;
    if (!files || !changes)
        return '对不出这一版有几个文件没看过';
    const fresh = changes.filter(c => !Object.hasOwn(files, c.path) || !files[c.path] || files[c.path] !== markOf(c)).length;
    if (fresh)
        return `这一版有 ${fresh} 个文件没看过`;
    if (pkg.rest || pkg.mergedIn)
        return '';
    const here = new Set([...changes, ...pkg.pickedFrom?.left ?? []].map(c => c.path)), less = Object.keys(files).filter(p => !here.has(p)).length;
    return less ? `这一版比它看过的少改了 ${less} 个文件` : '';
}
/**
 * 出好新的一版时：上一版审过、已经写回了的，这一版算新的一件活，要重新审。记在登记里，请人审查时划掉（service.createReview）。
 * 没写回的不算：那是照审查的意见改的、同一件活接着改的，只审一次。插件替他出的“剩下的那一版”也不算，内容是审过的（出包那边不叫这个）。
 */
export const nextRound = (cur) => cur.reviewedBy && cur.package?.landed && !cur.package.undone ? { reviewAgain: true } : {};
export const fixItem = (i) => `审查${i + 1}`;
/**
 * 还等着它交代的那几处；没有、都交代过了是空的。交代完要等新的一版出好才算数：检查没通过、没出成的，下次交付接着问。
 * 全都不成立的没有东西要改，当场就算数：已经写回过的分支这时候出不了包，不然以后每次交付都要再答一遍。
 */
export function fixesLeft(t) {
    const f = t.reviewFixes;
    return !f || (f.told && (f.told.every(c => c.invalid) || (t.package && (t.package.name !== f.from?.name || t.package.head !== f.from.head)))) ? [] : f.asked;
}
/** 它都交代过了：改了几处、几处它认为不成立、几处没改，一句话；还没交代的是空的。 */
export function toldText(t) {
    const told = t.reviewFixes?.told;
    if (!told?.length || fixesLeft(t).length)
        return '';
    const n = told.length, no = told.filter(c => c.invalid).length, dark = told.filter(c => c.unverified).length, done = told.filter(c => c.ok).length + dark, left = n - no - done;
    const all = `查出的 ${n} 处`, every = n > 1 ? '都' : '', dim = dark ? `（${dark} 处没法验证）` : '';
    if (no === n)
        return `${all}它认为${every}不成立`;
    if (left === n)
        return `${all}${every}没改`;
    if (done === n)
        return `${all}${every}改了${dim}`;
    return [all + (done ? `改了 ${done} 处${dim}` : ''), no ? `${no} 处它认为不成立` : '', left ? `${left} 处没改` : ''].filter(Boolean).join('，');
}
const how = (c) => c.invalid ? '核对过，它认为不成立' : c.unverified ? '改了，没法验证' : c.ok ? '改了' : '没改';
/** 不是“改了、验证过”的那几处和为什么：给用户看，平时收着。 */
export const toldWhy = (t) => toldText(t) ? t.reviewFixes.told.flatMap((c, i) => c.ok ? [] : [`“${t.reviewFixes.asked[i].title}”${how(c)}：${c.evidence.replace(/\s+/g, ' ')}`]) : [];
/** 每一处现在怎么样了，一处一行：给中控看。 */
export const fixLines = (t) => (t.reviewFixes?.asked ?? []).map((f, i) => { const c = toldText(t) ? t.reviewFixes.told[i] : undefined; return `- ${fixItem(i)} ${f.title}：${c ? `${how(c)}，${c.evidence.replace(/\s+/g, ' ')}` : '还没交代'}`; }).join('\n');
