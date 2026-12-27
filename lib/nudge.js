/**
 * 长命令正跑着时来了消息：命令不停，转到后台接着跑，让模型马上看到消息。
 *
 * DSH 的前台命令其实是“登记成后台任务，再原地等它”，等超时了就转后台。这里让那个“原地等”在消息到的时候提前结束，
 * 走的还是 DSH 自己那条转后台的路。只管项目里的对话；接口变了就不接管，和没有这个功能时一样。
 */
import { log } from './log.js';
/** 眼看就要跑完的短命令，等它跑完更省事。 */
export const GRACE = 1000;
export class Nudge {
    waiting = new Map();
    /** 消息到了：叫醒这个会话正在原地等的命令。 */
    wake(sessionId) { for (const cb of [...this.waiting.get(sessionId) ?? []])
        cb(); }
    attach(jobs, isOurs, grace = GRACE) {
        if (typeof jobs?.wait !== 'function') {
            log.warn('长命令转后台', '这个版本的 DSH 没有这个接口，长命令要等它跑完才看得到消息');
            return () => undefined;
        }
        const original = jobs.wait, waiting = this.waiting;
        const wait = function (id, timeoutMs, owner, signal) {
            const running = original.call(jobs, id, timeoutMs, owner, signal);
            let ours = false;
            try {
                ours = Boolean(owner) && isOurs(owner);
            }
            catch { /* 认不出就按 DSH 原样 */ }
            if (!ours)
                return running;
            return new Promise((resolve, reject) => {
                const mine = waiting.get(owner) ?? new Set();
                waiting.set(owner, mine);
                let timer;
                const over = () => { clearTimeout(timer); mine.delete(onWake); if (!mine.size)
                    waiting.delete(owner); };
                const onWake = () => {
                    timer ??= setTimeout(() => {
                        // 只等 1 毫秒：拿到“还在跑”的现状，DSH 就会把它转到后台
                        original.call(jobs, id, 1, owner, signal).then((view) => { over(); if (view.status === 'running')
                            log.info('长命令转后台', '用户发来消息，命令转到后台接着跑', { 会话: owner, 任务: id }); resolve(view); }, () => undefined);
                    }, grace);
                };
                mine.add(onWake);
                running.then((view) => { over(); resolve(view); }, (error) => { over(); reject(error); });
            });
        };
        // DSH 给出来的是代理，读回来的不是同一个函数，没法比；换不上会直接抛错，由外面记日志
        jobs.wait = wait;
        return () => { jobs.wait = original; };
    }
}
