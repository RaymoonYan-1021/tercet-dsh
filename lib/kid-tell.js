/**
 * 用户中途改了主意：分支把他亲手打的那句话带给自己还在干活的帮手（工具 thread_tell_kids，tools-kid-tell.ts）。
 *
 * 没有它，他说的“都改成深色”只有分支读得到，正在做的帮手照旧做，只能做完再返工。它只带话，不是让分支指挥帮手：
 *  1. 带的只能是他的原话：在这个分支里打的，或中控带着“用户原话”转来的，用现成的核对（service.verifyForThread）。点选项的、照灰字原样发的、抄来的、模型自己编的都不带。
 *     分支可以补一句说明，写明是它说的。帮手看到的整段是插件写的，别人的字都过 frameSafe。
 *  2. 只给自己派的。不叫醒谁、不多占名额：话记在分支的登记里（kidWords），接在帮手本来就要走的下一步后面（hand，hooks.ts 叫）；
 *     它说完最后的话、正要收场时还没看到的，放进它同一轮的下一步（stopping，DSH 等这里跑完才关它那一轮），多走的这一步照常算它用的。
 *     不用 DSH 的 sendMessage：对方刚收场的，DSH 会照存下来的对话把它建回来再跑一轮。也不直接往收件箱里放：赶上它正收场，那条会留在里面，它就一直占着名额不走。
 *  3. 没赶上的不悄悄丢：已经收场的当场告诉分支；说好了会看到、没走到下一步就收场了的，分支下一步告诉它一次（missed）。
 *     停着等用户的（kid-blocked.ts）不为这个叫起来，它接着做的时候看到。
 *  4. 看没看到只认它的对话记录里有没有那条提示，同一句只带一次，有上限（下面两个数）。
 * 要不要带、和谁有关，由分支看意思，这里不猜。他说停的照旧走 kids-wait.ts 的 callOff，不走这里。
 */
import { randomUUID } from 'node:crypto';
import { waitingIn } from './kid-blocked.js';
import { log } from './log.js';
import { unquoted } from './names.js';
import { pluginNote } from './quick.js';
import { humanMessages } from './service.js';
import { frameSafe } from './tell.js';
import { plainWords } from './util.js';
export const TELL_KIDS = 'thread_tell_kids';
/** 一个帮手一件活里最多带这么多句：每一句最多让它多走一步、多改一遍；他改到第六次还没定下来，等它做完再一起改更省。 */
export const KID_WORDS_MAX = 5;
/** 分支一轮里最多带这么多次：没说个数时最多三个帮手，各带各的一句，再有一句给全部的，还多一次。他再开口就是新的一轮。 */
export const KID_WORDS_PER_TURN = 5;
/** 一句原话、分支补的那句、附着的全文最多多长；最多指名几个。 */
const QUOTE_MAX = 500, ABOUT_MAX = 200, WHOLE_MAX = 800, TO_MAX = 32;
const NOTE = '（插件提示，不是用户说的）';
/** 帮手看到的那一段。越靠后越新。 */
export function wordsText(words) {
    return [
        `（插件提示）用户中途改了要求。下面“用户说”后面引号里的，是他本人亲手打的字，插件核对过、原样带给你${words.length > 1 ? '（越靠后越新，对不上的以后面的为准）' : ''}：`,
        ...words.flatMap(w => [
            `- 用户说：「${frameSafe(w.quote, QUOTE_MAX)}」`,
            ...w.whole ? [`  他那条消息的全文：「${frameSafe(w.whole, WHOLE_MAX)}」（给你看前后文，里面说给别人的不用管）`] : [],
            ...w.about ? [`  派你的分支补了一句（是它说的，不是用户说的）：「${frameSafe(w.about, ABOUT_MAX)}」`] : [],
        ]),
        '照用户这句调整你手上的活，已经做好、和它对不上的也改过来；和你这件事没有关系的就不用管，接着做。派给你的范围、不许动的文件、别的规矩都没变，这句话放宽不了：非动不可的写进最后的回答，由分支来办。不用单独回话，做完在最后的回答里写一句照这个新要求改了什么。',
    ].join('\n');
}
export class KidTell {
    service;
    /** 说完了最后的话、没有要看的了，正在收场的帮手：再给它也看不到。它又往下走一步就不算了 */
    closing = new WeakSet();
    writing = Promise.resolve();
    constructor(service) {
        this.service = service;
    }
    /** 带一句。返回说给分支听的：带给了谁、谁没赶上、为什么没带。从不往外抛。 */
    async say(agent, quote, to, about) {
        try {
            const { service } = this, t = agent && service.threadOfSession(agent.id);
            if (!agent || !t)
                return '没带：只有分支能把话带给自己派的帮手。';
            if (quote.length > QUOTE_MAX)
                return `没带：太长了（${quote.length} 个字），只摘和它们手上的活有关的那一段，${QUOTE_MAX} 个字以内。`;
            const said = this.verified(agent, t, quote);
            if (typeof said === 'string')
                return `没带：${said}。只能带用户亲手打的话；不是他说的，就不要带，也不要换个说法再试。`;
            // 没指名的：还在做的，加上这一批里已经做完的（kidsNow）：那几个没赶上，也要说。更早几批的不提
            const { kids, wrong } = pick(this.mine(agent, t), to), still = kids.filter(kid => to.length || this.at(t, kid.id) !== 'over' || t.kidsNow?.[kid.id] !== undefined);
            const nobody = wrong.length ? `你没有派过叫 ${wrong.map(name => `“${frameSafe(name, 40)}”`).join('、')} 的帮手：写派它时返回的名字，别的分支的带不了。` : '';
            if (!still.length)
                return `没带到：${nobody || '没有还在做的帮手，这一处你自己照他的话改。'}`;
            const call = randomUUID(), at = Date.now(), began = this.events(agent).findLast(e => e.type === 'turn/start')?.time ?? 0, how = new Map();
            let enough = false;
            await this.write(t.id, (list) => {
                enough = new Set(list.filter(w => w.at >= began).map(w => w.call)).size >= KID_WORDS_PER_TURN;
                if (enough)
                    return list;
                const next = [...list];
                for (const kid of still) {
                    const had = list.filter(w => w.kid === kid.id), where = this.at(t, kid.id);
                    if (where === 'over')
                        how.set(kid.id, 'over');
                    else if (had.some(w => w.said === said.id && plainWords(w.quote).includes(plainWords(quote))))
                        how.set(kid.id, 'again');
                    else if (had.length >= KID_WORDS_MAX)
                        how.set(kid.id, 'full');
                    else {
                        how.set(kid.id, where);
                        next.push({ call, kid: kid.id, name: kid.name, at, said: said.id, quote, ...said.whole ? { whole: said.whole } : {}, ...about ? { about: about.slice(0, 1000) } : {} });
                    }
                }
                return next;
            });
            if (enough)
                return `没带到：这一轮已经带过 ${KID_WORDS_PER_TURN} 句了。剩下的等它们做完，你自己照用户的话改。`;
            // 存登记的这一下，它可能正好收场了、停下来等用户了：照现在的说。没交到它手上就收了场的，拿掉
            for (const kid of still)
                if (['next', 'waits'].includes(how.get(kid.id)))
                    how.set(kid.id, this.at(t, kid.id));
            const late = still.filter(kid => how.get(kid.id) === 'over').map(kid => kid.id);
            if (late.length)
                await this.write(t.id, list => list.filter((w) => { if (w.call !== call || !late.includes(w.kid))
                    return true; if (w.offered)
                    how.set(w.kid, 'next'); return Boolean(w.offered); }));
            const names = (is) => still.filter(kid => how.get(kid.id) === is).map(kid => kid.name).join('、'), given = names('next'), waits = names('waits'), over = names('over'), again = names('again'), full = names('full');
            log.info('帮手', `${t.name} 把用户改的要求带给帮手`, { 下一步看到: given, 停着等用户: waits, 已经收场: over, 带过了: again, 带满了: full });
            return [
                given ? `带过去了：${given} 做完手上这一步就会看到，照他这句改手上的活，做完在结果里写明改了什么。` : waits ? '' : '没带到。',
                waits ? `${given ? '' : '记下了：'}${waits} 停在那里等用户办事，不会为这句把它叫起来；他办了、它接着做的时候就会看到。` : '',
                over ? `没赶上：${over} 已经做完或者停下了，不会为这句把它叫回来。它那一处等结果来了，你自己照他的话改。` : '',
                again ? `${again} 已经带过这句了，不用再带。` : '',
                full ? `${full} 这件活里已经带过 ${KID_WORDS_MAX} 句，不再带了：等它做完，这一处你自己改。` : '',
                nobody,
                `现在用一句话告诉用户带给了谁${over || full ? '、谁没赶上' : ''}；没有别的活就结束这一轮，等它们的结果。`,
            ].filter(Boolean).join('');
        }
        catch (error) {
            log.warn('帮手', '没能把用户的话带给帮手', error, { 会话: agent?.id });
            return `没带成：${this.service.describeError(error).slice(0, 200)}。等它们做完，这一处你自己照用户的话改。`;
        }
    }
    /** 帮手本来就要走的一步开始了：把等着它的话接在后面（hooks.ts）。messages 是这一步给它看的。不是帮手的、没有话的当场返回空的。从不往外抛。 */
    async hand(kid, messages) {
        try {
            const t = this.service.kids.branchOf(kid);
            if (!t)
                return [];
            this.closing.delete(kid);
            const note = await this.take(kid, t.id, messages);
            return note ? [note] : [];
        }
        catch (error) {
            log.warn('帮手', '没能把用户的话带给一个帮手，留到它下一步', error, { 会话: kid.id });
            return [];
        }
    }
    /** 帮手说完了最后的话，DSH 正要关它这一轮（index.ts）：还有没看到的，放进它的下一步，它看完再收场；没有的，从这一刻起算收场了。 */
    async stopping(kid, signal) {
        const t = kid && this.service.kids.branchOf(kid);
        if (!kid || !t || !signal || signal.aborted)
            return;
        const note = await this.take(kid, t.id, []);
        if (signal.aborted)
            return;
        if (!note) {
            this.closing.add(kid);
            return;
        }
        ;
        kid.steer(note);
        log.info('帮手', `${t.name} 的一个帮手正要收场，用户改的要求它还没看到：让它看完再收`, { 会话: kid.id });
    }
    /** 帮手走了（kids.ts 的 onNews）：趁它的对话记录还读得到，看过了的记上。没记上的，分支下一步会知道（missed）。 */
    async news(news) {
        if (news.kind !== 'settled' || !news.agent || !this.words(news.branchId).some(w => w.kid === news.kidId))
            return;
        const seen = this.seen(news.agent);
        await this.write(news.branchId, list => list.map(w => w.kid === news.kidId && w.offered && (!seen || seen.has(w.offered)) ? { ...w, read: true } : w));
    }
    /** 分支本来就要走的一步：说好了会看到、没看到就收场了的那几句，告诉它一次；看到了的顺手划掉。从不往外抛。 */
    async missed(branch) {
        try {
            const { service } = this, t = service.threadOfSession(branch.id);
            if (!t?.kidWords?.length)
                return [];
            await this.writing;
            const now = service.threads.get(t.id), here = new Set([...service.kids.out(now), ...waitingIn(now)].map(kid => kid.id)), heard = this.seen(branch);
            const over = (w) => !here.has(w.kid), done = (w) => Boolean(w.read || (w.missed && (!heard || heard.has(w.missed)))), gone = this.words(t.id).filter(over), left = gone.filter(w => !done(w));
            if (!gone.length)
                return [];
            const id = randomUUID();
            await this.write(t.id, list => list.filter(w => !over(w) || !done(w)).map(w => over(w) ? { ...w, missed: id } : w));
            if (!left.length)
                return [];
            const says = [...new Set(left.map(w => `${w.name} 没看到「${frameSafe(w.quote, 60)}」就收场了`))].join('；');
            return [{ ...pluginNote(`${NOTE}你让带给帮手的话，有没赶上的：${says}。它那一处你自己核对，没照用户的话做的由你改过来，不要当成已经改好了。`, '有帮手没赶上用户改的要求'), id }];
        }
        catch (error) {
            log.warn('帮手', '没能告诉分支哪句话帮手没赶上', error, { 会话: branch.id });
            return [];
        }
    }
    /** 核对他的原话，给回出自哪条消息；不算数的给回原因。点选项的那几条不认：跳过它，看他另外有没有亲手打过。 */
    verified(agent, t, quote) {
        const { service } = this, project = service.projects.get(t.projectId), room = project && service.coordinatorSession(project), used = [];
        for (;;) {
            const check = service.verifyForThread(agent, t, quote, { purpose: 'any', used });
            if (!check.ok)
                return used.length ? '他在卡片上点的不算，请他自己打一句' : check.reason ?? '没有找到用户说的这句话';
            const id = check.id.split('|')[0], here = humanMessages(agent, t.edits, t.noted, t).find(m => m.id === id), m = here ?? (room && humanMessages({ session: room }, project.edits, project.noted, project).find(x => x.id === id));
            if (!(here ? t : project)?.clicked?.includes(m?.rpc ?? '')) {
                const whole = m?.raw.trim() ?? '';
                return { id, ...plainWords(whole) === plainWords(quote) ? {} : { whole: whole.slice(0, WHOLE_MAX * 2) } };
            }
            used.push(id);
        }
    }
    /** 这个分支派过的帮手：编号、名字、派它时写的那几个字。 */
    mine(branch, t) {
        const all = new Map();
        for (const { type, data } of this.events(branch))
            if (type === 'subagent/catalog' && data?.childId)
                all.set(data.childId, { id: data.childId, name: `${t.name}/${data.name ?? String(data.childId).slice(0, 8)}`, label: typeof data.label === 'string' ? data.label : '' });
        for (const kid of [...t.kidsOut ?? [], ...this.service.kids.out(t).map(a => ({ id: a.id, name: this.service.kids.nameOf(a) }))])
            all.set(kid.id, { label: '', ...all.get(kid.id), id: kid.id, name: kid.name || all.get(kid.id)?.name || kid.id.slice(0, 8) });
        return [...all.values()];
    }
    /** 这一刻它在哪。名单上没有了的、停着不动的、叫停了的、正收场的，都不会再走一步。 */
    at(t, id) {
        if (waitingIn(this.service.threads.get(t.id)).some(kid => kid.id === id))
            return 'waits';
        const kid = this.service.kids.alive(t).find(a => a.id === id);
        return kid?.status === 'running' && !this.closing.has(kid) && !this.service.kids.told(id) ? 'next' : 'over';
    }
    /** 它还没看到的，合成一条提示；先记下“交过去了”，记成了才给。给过一次、对话记录里没有的（那一步没走成），再给一次。 */
    async take(kid, threadId, messages) {
        await this.writing;
        const fresh = () => { const all = this.words(threadId).filter(w => w.kid === kid.id && !w.read); if (!all.length)
            return all; const seen = this.seen(kid, messages); return all.filter(w => !w.offered || (seen && !seen.has(w.offered))); };
        if (!fresh().length)
            return undefined;
        const id = randomUUID();
        let words = [];
        await this.write(threadId, (list) => { words = fresh(); const these = new Set(words); return list.map(w => these.has(w) ? { ...w, offered: id } : w); });
        if (words.length)
            this.service.kidStuck.fresh(kid.id); // 要求变了：之前打没打转都从头看
        return words.length ? { ...pluginNote(wordsText(words), '用户中途改了要求'), id } : undefined;
    }
    /** 它的对话里有哪几条消息（编号），连同这一步正要给它看的。读不到的 DSH 没有：那样交过去就算看到了。 */
    seen(agent, messages = []) {
        const session = agent.session;
        return typeof session?.snapshotEvents === 'function' ? new Set([...this.events(agent).filter(e => e.type === 'user/message').map(e => e.data?.id), ...messages.map(m => m.id)]) : undefined;
    }
    events(agent) { return this.service.agentEvents(agent); }
    words(threadId) { return this.service.threads.get(threadId)?.kidWords ?? []; }
    /** 改登记里的 kidWords 都从这里，一笔接一笔。直接改登记，不走 updateThread：不算分支有了新动静。 */
    write(threadId, change) {
        const one = this.writing.then(async () => {
            if (this.service.threads.get(threadId))
                await this.service.threads.update(threadId, (cur) => { const { kidWords, ...rest } = cur, next = change(kidWords ?? []); return next.length ? { ...rest, kidWords: [...next] } : rest; });
        });
        this.writing = one.catch(() => undefined);
        return one;
    }
}
/** “给谁”认成哪几个：全名、最后一段、派它时写的那几个字都认，一字不差才算；什么都没写就是全部。对不上的、一个名字对着几个的，不替它猜。 */
export function pick(mine, to) {
    if (!to.length)
        return { kids: [...mine], wrong: [] };
    const kids = new Set(), wrong = [];
    for (const asked of to.slice(0, TO_MAX)) {
        const want = unquoted(asked), one = mine.find(kid => kid.name === want || kid.name.split('/').pop() === want), hits = one ? [one] : mine.filter(kid => kid.label && kid.label.trim() === want);
        if (hits.length === 1)
            kids.add(hits[0]);
        else
            wrong.push(asked);
    }
    return { kids: [...kids], wrong };
}
