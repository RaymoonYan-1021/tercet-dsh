/** 每一步开始之前的关口。单独一个文件，好测：这里出错会影响所有对话，不只是项目里的。 */
import { isDraftPick } from './drafts.js';
import { log } from './log.js';
import { stoppedByOwner } from './heard.js';
import { opensRoom } from './orchestrate.js';
import { CopyOwed } from './prepare.js';
import { isKidNotice } from './kid-results.js';
import { isPluginNote, pluginNote } from './quick.js';
import { STUCK_PREFIX } from './stuck.js';
import { byOwner } from './util.js';
/** 比路径用：斜杠方向、转义、大小写都不管。 */
const flat = (s) => s.replace(/[\\/]+/g, '/').toLowerCase();
export function hooksFor(ctx, service) {
    /** 登记读不出来时，靠会话用的模式认：这个判断不碰插件自己的存储。 */
    const oursByPreset = (agent) => {
        try {
            return String(ctx.get('agentPresets')?.presetForSession(agent.session) ?? '');
        }
        catch {
            return '';
        }
    };
    const ours = (agent) => {
        try {
            return Boolean(service.threadOfSession(agent.id) || service.projectOfCoordinator(agent.id) || service.kids.branchOf(agent));
        }
        catch {
            return oursByPreset(agent).startsWith('thread-');
        }
    };
    let oddStep = false;
    const preStep = async (payload, next) => {
        const agent = payload.agent;
        if (!agent) {
            if (!oddStep) {
                oddStep = true;
                log.error('分支开工', 'DSH 传来的内容变了，认不出是哪个会话', new Error('agent/pre-step 里没有 agent，只有：' + Object.keys(payload ?? {}).join('、')));
            }
            return next();
        }
        const claimed = payload.messages ?? [], step = payload.step ?? 1;
        // 刚提了问：这一轮到此为止，不再让它多说一句“卡片已经弹出”。有新消息、或后面还排着话的，照常往下走
        if (step <= 1)
            service.justAsked.delete(agent.id);
        else if (service.justAsked.delete(agent.id)) {
            // 帮手停下来等用户（kid-blocked.ts）：不管又到了什么，都停在这里
            if (service.kids.branchOf(agent))
                return { kind: 'reject' };
            // 问的是停着的帮手等他办的事、别的帮手的结果正好一起到：先记进对话，不为它多调一次模型，他答了再一起看
            const inbox = agent.inbox;
            if (claimed.every(isKidNotice) && inbox?.nextTurn && !inbox.nextTurn.length && !(claimed.length && service.permit.leave(agent, claimed))) {
                service.wakeIfStuck(agent);
                return { kind: 'reject' };
            }
        }
        // 帮手原地打转（kid-stuck.ts，平时什么都不做）：提醒它；提醒过还那样，收走工具让它收尾；还不肯收尾的，这一步不放行
        const spin = service.kidStuck.step(agent, claimed);
        if (spin.reject)
            return { kind: 'reject' };
        let messages = claimed, prepared, opening = step <= 1, owed;
        const notes = spin.note ? [spin.note] : [];
        try {
            // 问话（asks.ts，平时什么都不做）：被一句问话、一句回答叫起来的那一轮只说话，下面开工要做的一样都不做；叫它的那一声拿掉，不给模型看
            const ask = await service.asks.beforeStep(agent, payload.turn, step, claimed);
            if (ask.reject) {
                if (!ask.parked)
                    service.wakeIfStuck(agent);
                return { kind: 'reject' };
            }
            if (ask.quiet) {
                if (!await service.quietStep(agent, payload.signal))
                    return { kind: 'reject' };
                const decision = await next(), left = ask.messages.filter(m => step > 1 || !isPluginNote(m));
                return decision?.kind === 'enter' && Array.isArray(decision.messages) ? { ...decision, messages: [...decision.messages.filter(m => !claimed.includes(m) || left.includes(m)), ...ask.notes] } : decision;
            }
            if (ask.messages.length < claimed.length)
                messages = claimed.filter(m => ask.messages.includes(m));
            // 正答着一句问话，他开口了：从这一步起是平常的一轮，开工该做的（核对基线、记退回点）都补上
            if (ask.joined)
                opening = true;
            notes.push(...ask.notes);
            // 给中控的对话开张的那一轮（service.openRoom）：到这里就完，不叫模型。正好有用户的话排在后面的，过一会儿替他重新送
            if (claimed.length && claimed.every(opensRoom)) {
                await service.noteTurn(agent, payload.turn, claimed);
                service.wakeIfStuck(agent);
                return { kind: 'reject' };
            }
            // 新建项目后中控先看的那一遍：是插件叫起来的一轮，到了上限就停；用户或分支的话一到就让路（firstlook.ts，平时什么都不做）
            const look = await service.firstLook.beforeStep(agent, payload.turn, step, claimed);
            if (look.reject)
                return { kind: 'reject' };
            notes.push(...look.notes);
            // DSH 自己的英文“子助手完成”通知：分支的事由【分支回报】说，不再说第二遍。平常送进来之前就拦下了（kid-results.ts 的 quietLead），
            // 走到这里的是没拦住的：DSH 换了送法；或者 DSH 退出时直接放进收件箱、下次才领出来的（跟着用户的话一起，只去掉它）
            if (claimed.some(m => m.source?.kind === 'subagent-settled') && service.projectOfCoordinator(agent.id)) {
                messages = claimed.filter(m => !(m.source?.kind === 'subagent-settled' && m.source.senderSessionId && service.threadOfSession(m.source.senderSessionId)));
                // 只是被这个通知叫醒的：不说话。正说到一半时来的（第 2 步以后）绝不能拒绝，拒绝会把整轮掐断。这一眨眼里用户正好说了话的，过一会儿替他送进去
                if (!messages.length && (payload.step ?? 1) <= 1) {
                    await service.noteTurn(agent, payload.turn, claimed);
                    service.wakeIfStuck(agent);
                    return { kind: 'reject' };
                }
            }
            // 上一轮被停下时，插件放进去、它还没读到的说明（让它接着做的那句、跟在工具结果后面的提醒）会留在收件箱里，下一轮一开头又被领出来：
            // 早过时了，不给它看。这一步要加的说明是接在后面的（notes），从不经过收件箱，所以第一步领到的一定是剩下的。
            // DSH 没说这是第几步的不动：同一轮后面几步领到的是刚放进去、正该给它看的。“先看一遍项目”“整理项目记忆”的那条请求是这一轮的正事，留着
            if (payload.step === 1 && messages.some(isPluginNote) && ours(agent)) {
                messages = messages.filter(m => !isPluginNote(m) || m === look.request || service.memoryTidy.wanted(agent, m));
                // 只领到这一条的：这一轮不用开（第一步，拒绝不会掐断什么）。排在它后面的话 DSH 不会自己再送，过一会儿重新送一次
                if (!messages.length) {
                    service.wakeIfStuck(agent);
                    return { kind: 'reject' };
                }
            }
            // “先看一遍项目”没开始就作罢了的那条请求：DSH 没说这是第几步、上面没筛掉的，这里也不给模型看（它只会在一轮的开头被领出来）
            if (look.drop && messages.includes(look.drop)) {
                messages = messages.filter(m => m !== look.drop);
                if (!messages.length) {
                    service.wakeIfStuck(agent);
                    return { kind: 'reject' };
                }
            }
            // 用户叫停时一起停下的帮手，各自还会来一条“被停下了”：已经告诉过分支了（kids-wait.ts），不为它们再走一步
            const fresh = messages.filter(m => !service.kidsWait.isStale(m));
            if (fresh.length < messages.length) {
                messages = fresh;
                if (!messages.length && step <= 1) {
                    service.wakeIfStuck(agent);
                    return { kind: 'reject' };
                }
            }
            // 一轮的开头只有帮手的结果：分支停着，被这个叫醒了（平常送进来之前就拦下，见 kid-results.ts）。这一轮不开，结果下次开工补给它
            if (payload.step === 1 && messages.length && messages.every(isKidNotice) && service.threadOfSession(agent.id)) {
                for (const m of messages)
                    service.kidResults.missed(agent, m);
                return { kind: 'reject' };
            }
            if (service.projectOfCoordinator(agent.id)) {
                if ((payload.step ?? 1) <= 1) {
                    await service.noteTurn(agent, payload.turn, claimed);
                    await service.steadyCoordinator(agent);
                }
                // 它正说着话时到的回报：算进这一轮，分支名才有地方显示
                else
                    await service.noteTurn(agent, payload.turn, claimed.filter(m => m.source?.kind === 'agent-message'));
            }
            // 副本刚建好时 DSH 补发的“工作目录变了”：开工时的说明里已经是新目录，再说一遍只会让模型把话重复一次
            const own = (payload.step ?? 1) > 1 ? service.threadOfSession(agent.id)?.worktreePath : undefined;
            if (own)
                messages = messages.filter(m => !(m.source?.kind === 'working-directory' && flat((m.content ?? []).map(c => c.text ?? '').join('')).includes('to "' + flat(own) + '"')));
            const asked = service.sentBeforeSeeing(agent.id, messages);
            // 用户改了发出去的消息：告诉它以前怎么说、现在以哪句为准。改了几次的，只给最后一版
            const rpcOf = (m) => m.source?.kind === 'user' ? m.source.rpcId : undefined;
            const current = messages.filter(m => !service.replaced(agent.id, rpcOf(m)));
            if (current.length)
                messages = current;
            // 草稿卡片底部点出来的不算他说了话：正问着他的问题留着
            const fixes = messages.flatMap(m => service.editOf(agent.id, rpcOf(m)) ?? []), said = messages.filter(m => byOwner(m.source) && !isDraftPick(rpcOf(m)));
            for (const e of fixes)
                notes.push(pluginNote(`（插件提示，不是用户说的）用户上面这条「${e.text.slice(0, 200)}」是他改了之前发的一条消息，不是新加的事。以前写的${[...new Set(e.before)].map(x => `「${x.slice(0, 200)}」`).join('')}都作废，以改后的为准（原来那条带的图片和文件还算数）。只是改了错字、不影响做法的，接着做，说一句知道了就行；影响做法的，没做的照新的做，做过的按新的改过来。他后来喊停过的事，不因为改了这条就重新做。`, '用户改了之前的消息'));
            const onlyFixes = said.length > 0 && fixes.length === said.length;
            // 插件刚提醒过它“同一个做法一再失败”：DSH 自己那条重复调用的提醒说的是同一件事，不说两遍
            if (service.stuckReminded.delete(agent.id))
                messages = messages.filter(m => m.source?.kind !== 'repeat-tool-reminder');
            if (step > 1)
                service.toolsUnheard(agent);
            // 分支开工：哪条是在回答它问的问题，要趁 beforeStep 还没把问题收走时看好，下面核对基线慢了、要先回一句时用
            const about = new Map(step <= 1 && service.threadOfSession(agent.id) ? messages.map(m => [m, service.arrivalOf(agent.id, m)]) : []);
            // 【确认卡片】他说先不要了的收走（confirm.ts）。到的那一刻看过一次；那时卡片还没摆出来、话先排着队的，这里才看得到
            await service.confirms.heard(agent.id, messages);
            // 【派帮手的卡片】哪条是在答它，也要趁问题还没收走时看（kid-permit.ts）
            const kids = service.permit.heard(agent, messages);
            const verdict = await service.beforeStep(agent, payload.signal, messages, onlyFixes || kids.keep);
            // 中控这一步还没开始，他就按了停止（多半是新项目还没备好、在那里等）：话算他说过、自己叫停的，不留到下一轮去办（heard.ts）
            if (step <= 1 && stoppedByOwner(payload.signal) && service.projectOfCoordinator(agent.id)) {
                await service.heard.stop(agent, claimed, payload.turn);
                return { kind: 'reject' };
            }
            if (verdict === 'reject') {
                // 这一步领到的帮手结果，分支没读到（预算用完了之类）：留着，下次开工补给它
                if (messages.some(isKidNotice) && service.threadOfSession(agent.id))
                    for (const m of messages)
                        service.kidResults.missed(agent, m);
                return { kind: 'reject' };
            }
            notes.push(...service.takeNotes(agent.id));
            const branch = service.threadOfSession(agent.id);
            if (branch && step > 1)
                service.kidsGuide.stepped();
            if (branch && opening) {
                await service.confirms.worked(branch);
                // 用户刚让它停、马上又说话：上一轮的帮手叫停了还没走干净，可能还在写副本，等它们走了再往下
                if (!await service.kids.gone(branch, 5000, payload.signal))
                    log.warn('帮手', `${branch.name}：开工时上一轮的帮手还没走干净`);
                // 之前派出去的帮手没做完就停了（它停过、预算用完过、DSH 重启过）：说清楚，免得它一直等。DSH 自己那条“被停下了”说的是同一件事，不说两遍
                // 插件自己接上的、用户点了“接着做”的这一轮，临时断了的那几个不在这里说：下面把它们叫回来，再一起说（kid-back.ts）
                const cut = await service.kidResults.owed(agent, messages, service.kidBack.byPlugin(messages));
                owed = cut;
                if (cut) {
                    if (cut.note)
                        notes.push(cut.note);
                    messages = messages.filter(m => !(isKidNotice(m) && cut.kids.has(m.source?.senderSessionId ?? '')));
                }
            }
            // 帮手（kids-wait.ts）：刚派出去的归它们做；结果来了，还有没有没做完的，一起告诉它。用户叫停、当场跟着停的那几个，这一句说过了，下次开工不再说
            const picked = branch && service.kidBlocked.picked(branch, messages);
            const helped = branch && !owed?.back.length && await service.kidsNote(branch, messages, opening, Boolean(picked));
            if (helped) {
                const note = pluginNote(helped, '帮手的情况');
                notes.push(note);
                await service.kidResults.covered(branch, note.id);
            }
            if (said.length)
                await (onlyFixes ? service.askStale(agent.id) : service.closeAsking(agent.id));
            if (asked)
                notes.push(pluginNote(onlyFixes ? `（插件提示，不是用户说的）你问的「${asked.slice(0, 200)}」还在等他答，卡片还在，不用再问一遍。改消息不是在回答它，别替他定；改后的话已经不用问了的，直接照做；要换个问法、多问几个的，重新问一次，会换掉原来那张卡片。` : `（插件提示，不是用户说的）用户上面这条是在你问「${asked.slice(0, 200)}」之前、或者刚问完就发的，他还没看到问题，这句话不是在回答它。照他的话做；问题里他没答到的，按你推荐的办，做完说一句怎么定的。猜错了会全白做的，才再问一次。`, '用户可能还没看到问题'));
            // 【派帮手的卡片】客气地问能不能派的、要的比放得下的多的：插件替它弹卡片，这一轮停在这里，副本不用准备、模型也不调
            const card = await service.permit.read(agent, messages, kids);
            notes.push(...card.notes);
            if (card.stop) {
                const told = await service.quick.settle(agent.id, messages), stay = service.permit.leave(agent, [...messages, ...notes, ...told]);
                if (!stay) {
                    service.wakeIfStuck(agent);
                    return { kind: 'reject' };
                }
                notes.push(...told, stay);
            }
            // 开工第一件事：核对最新基线。新分支旧分支都一样，每一轮开始时一次
            // 它的帮手还在副本里干活（用户中途说了句话，另开了一轮），或者停着等用户、写到一半的还在：这时替它提交、换基线，会把它们写到一半的搅乱。这一轮不核对，也不记退回点
            const thread = opening && branch && !service.kidsHold(service.threads.get(branch.id) ?? branch) ? branch : undefined;
            if (thread) {
                try {
                    // 准备副本、核对基线得慢：该先回一句的先回（回不回由 service.quickReply 按同一份规矩定），两处都慢也只回一次。这是定时器里叫的，出错不能漏出去
                    let told = false;
                    const slow = () => {
                        if (told)
                            return;
                        told = true;
                        try {
                            for (const m of messages)
                                service.quickReply(agent, m, true, about.get(m));
                        }
                        catch (error) {
                            log.warn('先回一句', '开工前的准备慢了，没能先回一句，干活那条线会照常答', error);
                        }
                    };
                    // 副本是新建的、建回来的：带上用户列的本地文件，跑一次准备命令。做不成不挡着开工，只告诉它缺了什么。
                    // 排在核对基线前面：核对基线会替分支提交，准备命令上次被打断、动过的文件要先在这里改回去。
                    // 这句话用登记里记下的编号发：它的对话里有了这个编号，才算它看到了；没看到的下一轮再说（见 prepare.ts）
                    prepared = await service.prep.ensure(thread.id, payload.signal, slow);
                    if (prepared)
                        notes.push({ ...pluginNote(prepared.text, '副本准备的情况'), id: prepared.id });
                    const note = await service.refreshBaseline(thread, payload.signal, slow);
                    if (note)
                        notes.push(pluginNote(note, '已核对最新基线'));
                    // 用户把它副本里的文件退回过：告诉它。这一轮是用户的话开的头，再记一个以后能退回来的点
                    const back = await service.rewindNote(thread, messages);
                    if (back)
                        notes.push(pluginNote(back, '文件退回过'));
                }
                finally {
                    service.quick.heard(agent.id);
                }
            }
            // 他在卡片上答了停着等他的那几个帮手：这时把它们叫回来（kid-blocked.ts）
            if (branch && picked)
                notes.push(...await service.kidBlocked.callBack(agent, branch.id, picked, payload.signal));
            // 断在半路的那几个，也这时叫回来：副本准备好了、基线核对过了，它们看到的就是现在的样子（kid-back.ts）
            if (branch && owed?.back.length && !card.stop)
                notes.push(...await service.kidBack.resume(agent, branch.id, owed.back, payload.signal));
            // 准备到一半被用户停下了，和核对基线时一样办：这几条拿掉。不然他点的那一下还在收件箱里，下次他一开口，先照旧的那一下做一遍
            if (branch && opening)
                payload.signal?.throwIfAborted();
        }
        catch (error) {
            // 正核对着基线、正叫回帮手，被用户停下了（暂停项目的不算：继续以后还要做）
            const stopped = payload.signal?.aborted ? service.threadOfSession(agent.id) : undefined;
            if (stopped) {
                if (!service.projects.get(stopped.projectId)?.paused)
                    service.dropStopped(claimed);
                return { kind: 'reject' };
            }
            // 副本还欠着准备（准备命令改过的文件还没能改回去）：这一步不放行，原因写到分支上，和“卡住了”摆在同一个地方；用户再跟它说一句，就再试一次
            if (error instanceof CopyOwed) {
                try {
                    const held = service.threadOfSession(agent.id);
                    if (held)
                        await service.haltThread(held.id, STUCK_PREFIX + error.message);
                }
                catch (e) {
                    log.warn('分支开工', '没能把副本还没准备好的原因写到分支上', e);
                }
                return { kind: 'reject' };
            }
            log.error('分支开工', '开始一步之前的准备出错', error, { 会话: agent.id });
            if (ours(agent))
                return { kind: 'reject' };
        }
        // 这几条用户消息已经先回过一句的，把回了什么一起告诉它
        try {
            notes.push(...await service.quick.settle(agent.id, messages));
        }
        catch (error) {
            log.warn('先回一句', '没能告诉它已经回过什么', error);
        }
        const decision = await next();
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages))
            return decision;
        if (prepared)
            service.prep.handed(prepared);
        // 去掉那条通知；一条都不剩时，连跟着它来的运行环境提示也不要，免得白白多调一次模型
        const kept = messages.length === claimed.length ? decision.messages : decision.messages.filter(m => messages.includes(m) || (!claimed.includes(m) && !(messages.length === 0 && m.source?.kind === 'runtime-context')));
        // 他之前说了又叫停的话，这时才进对话，排在前面（heard.ts，平时什么都不做）
        const before = step <= 1 && kept.length ? service.heard.hand(agent) : [];
        // 他在草稿卡片里改过的字，跟着他这句话告诉它；点的是稿子底部的一条，附上那份稿子（drafts.ts，平时什么都不做）
        notes.push(...await service.drafts.hand(agent, messages));
        // 他在大页面里直接改过的地方、分支提的修改他点了什么，也跟着这句话说一次（papers.ts）
        notes.push(...await service.papers.hand(agent, messages));
        // 确认卡片他点了什么、作废了没有，也跟着说一次（confirm.ts）
        notes.push(...await service.confirms.hand(agent, messages));
        // 手上没写完的文档写到哪一节了（docs.ts）
        notes.push(...await service.docs.hand(agent, step));
        // 他正开着哪份文档：他没说清是哪一份时，说的就是它（doc-focus.ts，没有文档的分支什么都不说）
        notes.push(...service.focus.hand(agent, messages));
        // 别的分支、中控说给它的情况（tell.ts）：只接在本来就要走的这一步后面，绝不为它多走一步、多开一轮。
        // 第 2 步以后什么都没领到的，是工具有了结果接着走的一步，一定会走；领到过东西的，要筛完还有剩（或者插件自己有话要接）才一定会走：
        // 一轮快结束时只领到一条被筛掉的通知，这一轮就该结束，这时接上去就成了替它多调一次模型。DSH 没说第几步的，按第一步办
        // 排在它前面的分支后来又变了的（ahead.ts）、别的分支写回了的（landings.ts），也只接在这样的一步后面
        // 用户中途改了要求、分支带给它的（是帮手时），和哪句话帮手没赶上（是分支时），也一样（kid-tell.ts）
        if ((step > 1 && !claimed.length) || kept.length || notes.length)
            notes.push(...await service.ahead.hand(agent, opening), ...await service.landings.hand(agent, opening), ...await service.tells.hand(agent), ...await service.asks.hand(agent), ...await service.kidTell.hand(agent, messages), ...await service.kidTell.missed(agent));
        return kept === decision.messages && !notes.length && !before.length ? decision : { ...decision, messages: [...before, ...kept, ...notes] };
    };
    return { preStep, ours, oursByPreset };
}
