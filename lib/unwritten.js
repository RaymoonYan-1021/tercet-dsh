/**
 * 手上那一版交了、还没写回，可是不用写回了。两种情形：
 *  - 他点了“不写回”（decline）：只在包上记一笔（ThreadPackage.declined）。包、状态、分支里的文件都不动，输入框上面那一行收走，右栏归到「空闲」；
 *    要写回时在「⋯」里点，或者跟中控说。换了一版、写回了、撤销了，那一笔就不算了（service.updateThread）。
 *  - 分支后来把改动全撤了（settle）：这一版作废，当场收走（voided）。凭据是 git：副本和主线分开的地方比，提交过的、没提交的、新冒出来的，一样都没有才算。
 * 起因：分支交了一份网页，他说不要，分支删了、再交付时被告知“没有改动”，可原来那一版一直摆着“写回到项目”；真点了，写进项目的是他说过不要的那份网页。
 */
import { existsSync } from 'node:fs';
import { Delivery } from './delivery.js';
import { log } from './log.js';
import { leftUnwritten } from './orchestrate.js';
/** 手上有一版还没写进项目（写回了又撤销的也算没写）。已完成的不算：重新启用时再看。 */
export const holdsUnwritten = (t) => Boolean(t.package) && !(t.package.landed && !t.package.undone) && !['written-back', 'resolved'].includes(t.status);
/**
 * 手上那一版作废以后，登记是什么样：没有包了，闲着，不欠交付（withdrawn）。压缩包归旧包那一套清理（updateThread 里的 supersede）。
 * 对那一版的审查跟着作废，和退回时收回那一版是同一条规矩（rewind.ts 的 withdrawn）。
 */
export const voided = (t) => ({
    ...t, package: undefined, redo: undefined, summary: undefined, checks: undefined, askedFrom: undefined, directPaused: undefined, failure: undefined, stopped: undefined,
    reviewedBy: undefined, reviewFixRounds: undefined, reviewFixes: undefined, reviewAgain: undefined, rewindVoided: new Date().toISOString(), status: 'working', withdrawn: true,
});
/** 分支又来交付、可副本里已经什么改动都没有了：那一版作废以后告诉它的话。 */
export const VOIDED_SAID = '没有要交付的了：你之前交的那一版，改动已经全部撤掉，插件把它作废了，用户那边的“写回到项目”也收走了。不用再交付，用一句话告诉用户就行。';
export class Unwritten {
    service;
    /** 启动以后看过的那几版：一版只看一次，以后分支每动一次手，收场时自己会看 */
    seen = new Set();
    constructor(service) {
        this.service = service;
    }
    /** 他点了“不写回”（on），或者点了那句话后面的“撤销”。返回没做成的原因，做成了是空的。 */
    async decline(threadId, seen, on) {
        const t = this.service.threads.get(threadId);
        if (!t)
            return '找不到这个分支';
        if (Delivery.merging(t))
            return '插件正在替这个分支出新的一版，还没做完。等它出好再点。';
        let why = '';
        await this.service.updateThread(threadId, (cur) => {
            why = !Delivery.sameVersion(cur.package, seen) ? Delivery.NEWER_VERSION : on && !['packaged', 'conflict'].includes(cur.status) && !leftUnwritten(cur) ? '它这会儿没有等着写回的，不用点了。' : '';
            return why ? cur : { ...cur, package: { ...cur.package, declined: on || undefined } };
        });
        if (!why)
            log.info('写回', `${t.name}：用户点了“${on ? '不写回' : '撤销不写回'}”，文件都还在分支里`, { 包: seen.name });
        return why;
    }
    /** 这会儿看得了吗：等着写回、没人在动它、副本好好的。插件替它合到一半、换基线换到一半、退到一半的都不看。 */
    ready(t) {
        return holdsUnwritten(t) && ['packaged', 'conflict'].includes(t.status) && Boolean(t.worktreePath && t.branch) && !this.service.inUse(t) && !Delivery.merging(t)
            && !t.moving && !t.rewinding && !t.toMerge?.length && (!t.mergedAhead || Boolean(t.mergedAhead.handed)) && !this.service.disk.away(t) && existsSync(t.worktreePath);
    }
    /** 看一眼手上那一版是不是已经被分支全撤了，是就作废。返回作废了没有。只看 git，不提交、不动副本；看不成的往外抛，什么都不改。 */
    async settle(threadId) {
        const service = this.service, t = service.threads.get(threadId), project = t && service.projects.get(t.projectId), held = t?.package;
        if (!t || !project || !held || !this.ready(t))
            return false;
        const still = (cur) => cur !== undefined && Delivery.sameVersion(cur.package, held) && this.ready(cur);
        return service.withProjectLock(project.id, async () => {
            const cur = service.threads.get(threadId);
            if (!still(cur) || (await new Delivery(service).beside(cur, [])).changes.length)
                return false;
            let done = false;
            await service.updateThread(threadId, (now) => { done = still(now); return done ? voided(now) : now; });
            if (done)
                log.info('写回', `${t.name}：分支把交过的改动全撤了，等着写回的那一版作废，不再摆着`, { 标题: t.title, 包: held.name });
            return done;
        });
    }
    /** DSH 启动以后看一遍（index.ts）：以前的版本留下来的，也收走。没打开的中控先请回来才跑得了 git，它自己不会因此开口（和 cards-only.ts 的 recheck 一样）。 */
    async recheck() {
        const service = this.service;
        for (const [, t] of [...service.threads.entries()]) {
            const project = service.projects.get(t.projectId), key = `${t.id}\n${t.package?.name}\n${t.package?.head}`;
            if (!project || project.archived || this.seen.has(key) || !this.ready(t) || service.coordinatorArchived(project))
                continue;
            try {
                await service.coordinatorAgent(project);
                await this.settle(t.id);
                this.seen.add(key);
            }
            catch (error) {
                log.warn('写回', `${t.name}：没能看它交过的改动还在不在，过一个钟头再看`, error);
            }
        }
    }
}
