/**
 * Authenticated browser routes for the three-column UI (registered on the shared
 * /api channel through ctx.connection.fetch). DSH only checks the pass, not who holds it:
 * that the caller really is the UI is settled earlier, at the door (door.ts), for every route here and DSH's own.
 *   GET  /api/tercet-dsh/state?session=<id>  → project + threads for a coordinator or thread session
 *   POST /api/tercet-dsh/answer {session,text} → send the user's choice to a waiting thread
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Delivery } from './delivery.js';
import { readCharts, readTables, saveCharts, saveImages, saveTables, widthsIn } from './doc-layout.js';
import { FIRST_LOOK_MARK, lookTurn } from './firstlook.js';
import { runConfined, psQuote } from './git.js';
import { changeNotify, notifyOf } from './notify.js';
import { GO_ON_TEXT } from './pickup.js';
import { parseCopyFiles } from './prepare.js';
import { defaultParent, inspectFolder, listProjects, openProject, ProjectCreator, renameProject } from './projects.js';
import { projectSettings, saveProjectSettings } from './project-settings.js';
import { runningFingerprint, updateNotice } from './built.js';
import { BUDGET_EXHAUSTED, refuseProjectFolder, TASK_PREFIX, UserFacingError, workRoot } from './service.js';
import { asLevel, BY_HAND, byUser, cardsDone, expectedChecks, leftUnwritten, LEVEL_LABEL, LEVELS, parseProtected, rulesNote, STOPPED_LABEL, reviewVerdict, waitingFor, waitingNames } from './orchestrate.js';
import { log } from './log.js';
import { serveMedia } from './media.js';
import { canPdf, chartsFor, exportAs } from './export.js';
import { OWNER } from './memory-bin.js';
import { sizesOnly } from './tooling.js';
import { calledName, notedBy } from './names.js';
import { toldWhy } from './reviewed.js';
import { STATUS_LABEL } from './types.js';
import { addSplit, sizeOf } from './spent.js';
import { branchParts, coordinatorRecord, projectUsage } from './usage.js';
import { PACKAGE_DIR } from './util.js';
/** 换掉中控以后，原来那个对话多久以内还算“刚换”。 */
const JUST_MOVED_MS = 15_000;
const placeOf = (p) => ({ id: p.id, name: p.name, liveFolder: p.liveFolder, workRepo: p.workRepo, downloadsDir: p.downloadsDir, maxRunning: p.maxRunning, coordinatorSessionId: p.coordinatorSessionId });
/** Session ids arrive either bare (subagent children) or with the session- prefix. */
function sameSession(a, b) {
    if (!a)
        return false;
    const strip = (s) => s.replace(/^session-/, '');
    return strip(a) === strip(b);
}
/** 这个对话里带着他的话记的那几条。只当参考的，记满了会直接放进、或者后来被挪到「以前的」：也还在这里，不能不声不响就没了。 */
function notedIn(service, project, sessionId) {
    const line = (n, older) => {
        const own = byUser(n), moved = own && service.bin.pushedBy(project.id, n);
        return { id: n.id, at: n.saidAt ?? n.at, text: n.text, ...moved ? { moved } : {}, ...n.rest ? { rest: n.rest } : {}, ...own ? n.was ? { claimed: true } : {} : { ref: true, ...n.miss ? { miss: n.miss } : {}, ...n.detail ? { detail: n.detail } : {}, ...older ? { older: true } : {} } };
    };
    const here = (n) => sameSession(n.said, sessionId);
    return [...(project.memory ?? []).filter(here).map(n => line(n, false)), ...service.bin.older(project.id).filter(here).map(n => line(n, true))];
}
export function viewOf(t, budget = null) {
    return {
        id: t.id, name: t.name, title: t.title, status: t.status, statusLabel: STATUS_LABEL[t.status],
        ...t.sessionId ? { sessionId: t.sessionId } : {}, ...t.room ? { room: t.room } : {},
        provider: t.provider, model: t.model, reasoningEffort: t.reasoningEffort,
        ...t.package ? { package: t.package } : {},
        ...t.pendingQuestion ? { pendingQuestion: t.pendingQuestion } : {},
        ...t.asked?.length ? { asked: t.asked } : {},
        ...t.edits?.length ? { edits: t.edits } : {},
        ...t.failure ? { failure: t.failure } : {},
        usedTokens: t.usedTokens, budgetTokens: budget, createdAt: t.createdAt, updatedAt: t.updatedAt,
        goal: t.goal,
        ...t.direct ? { direct: true } : {},
        ...t.directPaused ? { directPaused: true } : {},
        ...t.resolvedFrom ? { resolvedFrom: t.resolvedFrom } : {},
        ...t.summary ? { summary: t.summary.changes } : {},
        level: asLevel(t.level), levelLabel: LEVEL_LABEL[asLevel(t.level)],
        ...t.kind ? { kind: t.kind } : {},
        ...t.origin ? { origin: t.origin } : {},
        ...t.stopped ? { stopped: t.stopped, stoppedLabel: STOPPED_LABEL[t.stopped] } : {},
        ...cardsDone(t) ? { cardsDone: true } : {},
        ...t.lastWords ? { lastWords: t.lastWords } : {},
        ...t.report ? { report: true } : {},
        ...t.movedOn ? { movedOn: true } : {},
        ...t.unread ? { unread: true } : {},
        ...t.copyAway?.head ? { copyAway: true } : {},
        ...t.doneNote ? { doneNote: t.doneNote } : {},
        ...(card => card ? { confirming: card.act } : {})(t.confirms?.find(c => c.act !== 'remember')),
    };
}
/** 先回过的几句：登记里的，加上正在说的。 */
export function quickFor(service, sessionId) {
    const holder = service.projectOfCoordinator(sessionId) ?? service.threadOfSession(sessionId);
    const live = service.quick.listFor(holder && 'coordinatorSessionId' in holder ? holder.coordinatorSessionId : holder?.sessionId ?? sessionId);
    return [...(holder?.quick ?? []).filter(q => !live.some(l => l.messageId === q.messageId)).map(q => ({ messageId: q.messageId, text: q.text, done: true })), ...live.map(l => ({ messageId: l.messageId, text: l.text, said: l.said, done: l.done }))];
}
export function stateFor(service, sessionId) {
    let project;
    let role = null;
    let self;
    for (const [, p] of service.projects.entries()) {
        if (sameSession(p.coordinatorSessionId, sessionId)) {
            project = p;
            role = 'coordinator';
            break;
        }
    }
    if (!project) {
        for (const [, t] of service.threads.entries()) {
            if (sameSession(t.sessionId, sessionId)) {
                project = service.projects.get(t.projectId);
                role = project ? 'thread' : null;
                self = t.id;
                break;
            }
        }
    }
    // 以前的中控（用错了模式换掉的）：刚换的那一会儿当成“转走了”，界面自己跳到新的；以后再打开就只写明它是以前的，不跳、也不叫人删
    const past = project ? undefined : [...service.projects.entries()].map(([, p]) => p).find(p => p.pastRooms?.some(r => sameSession(r.session, sessionId) && Date.now() - Date.parse(r.at) > JUST_MOVED_MS));
    if (past)
        return { role: 'duplicate', former: true, threads: [], project: placeOf(past) };
    const movedTo = service.moved.get(sessionId) ?? service.moved.get(sessionId.replace(/^session-/, '')) ?? service.moved.get('session-' + sessionId.replace(/^session-/, ''));
    if (movedTo)
        return { role: 'moved', threads: [], moved: movedTo };
    if (!project) {
        const agent = service.ctx.agents.get(sessionId) ?? service.ctx.agents.get(sessionId.replace(/^session-/, ''));
        const dup = agent ? service.duplicateCoordinatorOf(agent) : undefined;
        if (dup) {
            return {
                role: 'duplicate', threads: [],
                project: placeOf(dup),
            };
        }
        // 讨论串会话但没有项目：这个文件夹不能当项目（或文件太多、建项目失败）
        const setup = agent ? service.setupOf(agent) : undefined;
        if (setup && agent) {
            const registry = service.ctx.workspaceRegistry;
            const workspaceId = registry.list().find(w => w.sessionIds.some(id => sameSession(id, agent.id)))?.id;
            return { role: 'no-project', threads: [], setup: { ...setup, ...workspaceId ? { workspaceId } : {} } };
        }
        // 普通对话开在 DSH 自己的目录里（插件目录 / 数据目录 / 工作仓库根目录，或包含它们的目录）
        const agent2 = service.ctx.agents.get(sessionId) ?? service.ctx.agents.get(sessionId.replace(/^session-/, ''));
        const blocked = agent2 ? service.forbidden.get(agent2.id) : undefined;
        if (blocked)
            return { role: 'forbidden', threads: [], message: blocked };
        return { role: null, threads: [] };
    }
    // 每一轮是谁叫醒的，只给中控的对话：轮次的编号是中控那个对话里的，拿到分支的对话里会对到不相干的轮次上。
    // 新建项目后中控先看的那一轮是插件叫起来的：上面那行“收到消息”不画（那一轮里真有分支来过话的，照旧写分支名）
    const notes = role === 'coordinator' && project.turnNotes?.session === project.coordinatorSessionId ? project.turnNotes : undefined, look = role === 'coordinator' ? lookTurn(project) : undefined;
    return {
        role,
        project: {
            id: project.id, name: project.name, liveFolder: project.liveFolder, workRepo: project.workRepo,
            downloadsDir: project.downloadsDir, maxRunning: project.maxRunning, coordinatorSessionId: project.coordinatorSessionId,
            ...notes || look !== undefined ? { silentTurns: notes?.silent ?? [], turnFrom: { ...notes?.from, ...look !== undefined ? { [look]: [...notes?.from[look] ?? [], FIRST_LOOK_MARK] } : {} }, turnHow: notes?.how } : {},
            ...project.fullPower ? { fullPower: true } : {},
            ...project.goal ? { goal: project.goal } : {},
            // 工作仓库还没备好；对话还空着（谁都没说过话）
            ...project.setup ? { setup: project.setup } : {},
            ...role === 'coordinator' ? (heard => heard.length ? { heard } : service.stillFresh(project) ? { fresh: true } : {})(service.heard.view(project)) : {},
            ...role === 'coordinator' && project.halts ? { halts: project.halts } : {},
            // 换过中控的：以前那个对话在哪
            ...(past => past ? { past: past.session } : {})(role === 'coordinator' ? project.pastRooms?.at(-1) : undefined),
            ...project.paused ? { paused: true } : {},
            ...project.quiet ? { quiet: true } : {},
            ...project.archived ? { archived: true } : {},
            ...project.noQuick ? { noQuick: true } : {},
            ...project.noGuess ? { noGuess: true } : {},
            revision: revisionOf(project),
            // 副本、写回包各占了多少字节（量过才有），「上下文」页最下面那一行用
            ...(used => used ? { disk: used } : {})(service.disk.usage(project.id)),
            // 只读登记：这个接口界面每两秒问一次，不在这里查对话还在不在、也不写
            ...(chats => chats.length ? { attached: chats } : {})(service.attached.list(project)),
            ...role === 'coordinator' && project.asking && !project.asking.answered ? { asking: project.asking } : {},
            ...role === 'coordinator' && project.asked?.length ? { asked: project.asked } : {},
            ...role === 'coordinator' && project.edits?.length ? { edits: project.edits } : {},
            ...role === 'coordinator' ? { memory: (list => (project.memory ?? []).map(({ quote: _, ...n }) => notedBy(n, list)))(service.threadsOf(project.id)), ...project.goalUntold ? { goalUntold: project.goalUntold } : {}, suggestions: project.suggestions ?? [], ...service.memoryTidy.onTheWay(project) ? { tidying: true } : {}, ...project.tidyMore ? { tidied: project.tidyMore } : {}, ...(n => n ? { older: n } : {})(service.bin.older(project.id).length) } : {},
        },
        ...self ? { self } : {},
        ...(kids => kids ? { kids } : {})(self ? service.kidProgress.view(service.threads.get(self)) : undefined),
        quick: quickFor(service, sessionId),
        ...(cards => cards.open.length || cards.done.length ? { confirms: cards } : {})(service.confirms.view(project, self ? service.threads.get(self) : undefined)),
        // 通气、问话在这个对话里留下的那几行（只读登记，这个接口每几秒来一次）
        ...(mine => (lines => lines.length ? { tells: lines } : {})((asked => asked.length ? [...service.tells.shown(project, mine), ...asked].sort((a, b) => a.at.localeCompare(b.at)) : service.tells.shown(project, mine))(service.asks.shown(project, mine))))(self ? service.threads.get(self) : undefined),
        ...(notes => notes.length ? { noted: notes } : {})(notedIn(service, project, sessionId)),
        ...role === 'coordinator' ? (m => m ? { model: m } : {})(service.coordinatorModel(project)) : {},
        ...(outputs => outputs ? { outputs } : {})(service.outputs.view(project)),
        threads: (() => {
            const all = service.threadsOf(project.id);
            const queued = all.filter(t => t.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(t => t.id);
            return all.map(t => {
                const todos = service.todosOf(t);
                const checks = expectedChecks(t, project).map(e => { const c = t.checks?.find(x => x.item === e.item); return { ...e, ...c ? { ok: c.ok, evidence: c.evidence, ...c.unverified ? { unverified: true } : {} } : {} }; });
                // 等的那个停着不动时带上它停在哪（出错了、已停下、等你写回）：只写“在等它”，排在后面的就像是自己卡住了
                const waiting = t.status === 'queued' ? waitingNames(waitingFor(t, all), w => service.liveAgent(w)?.status === 'running', w => w.title || w.name) : [];
                return {
                    ...viewOf(t, service.budgetOf(t)),
                    ...checks.length ? { checks } : {},
                    ...waiting.length ? { waitingFor: waiting } : {},
                    ...(() => { const r = t.reviewedBy ? service.threads.get(t.reviewedBy) : undefined; return r ? { review: { threadId: r.id, done: Boolean(r.report), verdict: reviewVerdict(r, t), ...(why => why.length ? { why } : {})(t.reviewFixes?.by === r.id && r.reviewResult?.handed === 'sent' ? toldWhy(t) : []) } } : {}; })(),
                    ...project.paused && t.confirms?.length ? { confirmHeld: true } : {},
                    running: service.liveAgent(t)?.status === 'running',
                    // 它是被问话、被回答叫起来说话的：右栏那一行照实写，不是又开工了
                    ...(what => what ? { talking: what } : {})(service.asks.busyWith(project, t)),
                    ...service.prep.runningIn(t.id) ? { preparing: true } : {},
                    // 交过的卡片（和提的修改）只给分支自己的对话：大页面也去那一份里拿。中控那份里带上每个分支的，四十张就是几十 KB，界面每两秒问一次
                    ...(list => list.length ? { shown: list } : {})(t.id === self ? service.shown.view(t) : []),
                    ...(now => now.length ? { shownNow: now } : {})(t.id === self ? service.shown.now(t) : []),
                    ...(now => now ? { docGoing: now } : {})(t.id === self ? service.docs.progress(t) : undefined),
                    ...(list => list.length ? { revises: list } : {})(t.id === self ? service.papers.revises(t) : []),
                    ...(rewind => rewind ? { rewind } : {})(t.id === self ? service.rewind.view(t) : undefined),
                    ...todos ? { todos } : {},
                    ...t.status === 'queued' ? { queueAhead: queued.indexOf(t.id) } : {},
                };
            });
        })(),
    };
}
/** assets/writeback.ps1 检查出包里的文件在项目里变了、一个都不写时说的话。脚本每次都换成插件自己这一份，两边对得上。 */
const REFUSED_MARK = '有冲突，整包不写';
/** 插件自己把项目里的新改动合好、出了新的一版时，告诉用户的话。 */
const MERGED_INSTEAD = '项目里有别的改动，插件已经合进这个分支、出了新的一版，这次没有动项目。看过新的改动以后再点一次。';
/** 接在上一句后面：插件请分支照合好的样子核对一轮（landings.ts）。 */
const MERGED_CHECKING = '这个分支正照合好的样子再核对一轮，等它停下再点。';
/** 接在上一句后面：换掉的那一版是用户挑过文件的。 */
const PICK_LOST = '先前去掉的勾没有带过来，这一版里又是全部文件，不想写的要重新去掉。';
/** 插件正替这个分支合着，又有人要写回（另一个窗口点的、让中控写回的）：不是撞车。 */
const MERGING_NOW = '插件正在把项目里的新改动合进这个分支，还没做完，这次什么都没动。等它做完再来一次。';
/** 插件正替这个分支出剩下的那一版（写回剩下的），又有人点了检查、写回。 */
const PACKING_REST = '插件正在替这个分支出剩下的那一版，还没做完，这次什么都没动。等它出好再来。';
/** 压缩包不在了。项目、分支都没动，说清楚就行，不甩解压的报错。 */
const PACKAGE_GONE = '压缩包已经不在了，多半是从下载文件夹里删掉了。分支里的改动还在，项目一点没动。';
/** 插件正占着这个分支：在合，还是在出剩下的那一版。没占着是空的。 */
const occupied = (t) => !Delivery.merging(t) ? '' : Delivery.packingRest(t) ? PACKING_REST : MERGING_NOW;
/** 插件合到一半被人停下（暂停、让它停下、收起来了），副本已经放回去。 */
const MERGE_STOPPED = '插件正把项目里的新改动合进这个分支的时候被停下了，副本已经放回原样，这次什么都没写。要写回就再来一次。';
/**
 * 「写回到项目」按钮：替用户跑交付说明里的那几条命令（解压 + writeback.ps1），由用户在界面上点击触发。
 * 写回成功后自动核对并标成“已写回”；撤销后回到“包已出”。
 * 整包被拒（包里的文件，项目里在出包以后又变了）时，插件先自己合一次：合得上就出新的一版、这次不写（返回里带 merged），合不上才算撞车。
 * 返回里带 again 的：这次什么都没动，也不是没成（插件正替它合着，或者合到一半被人停下、副本放回去了），过一会儿再来一次就行。
 * 再带上 newer 的：排队等锁的这一会儿，手上那一版换了（它又交了，或者别处换了一种挑法），要看过新的改动再来。
 * 带 gone 的：压缩包不在了（多半是他从下载文件夹里删掉了）。只有检查时才这样退回，由他选“重新打包”还是“不写回”；他已经点了写回、撤销的，照原样再打一份接着办，不拿这个问他。
 * signal：让写回的那一轮被停下了（中控的 thread_writeback）。只管插件自己合时跑的检查命令，写回本身不会被它打断。
 * 界面上点的不传：页面关了不算让它停，检查照常跑完，出的新包反正不写进项目；要停用暂停、让它停下。
 * gate：在确认卡片上点了的（confirm.ts）。排着队等锁的这一会儿他还能反悔：signal 断了就不等了、什么都不写；轮到了、真的要写的那一刻叫一次 begin，它不同意（抛出）也什么都不写。
 */
export async function runWriteback(service, threadId, mode, signal, gate) {
    const t = service.threads.get(threadId);
    if (!t?.package)
        throw new Error('这个分支还没有写回包');
    const project = service.projects.get(t.projectId);
    if (!project)
        throw new Error('找不到这个分支的项目');
    // 交过来的信号一进来就是断的：那是宿主的毛病，不是谁让停。还没动手就认出来，当它没有；
    // 不然插件刚合上就得放回去，这个功能就等于没有
    if (signal?.aborted)
        log.warn('写回', `${t.name}：交过来的停止信号一进来就是断的，当它没有；插件自己合的这一次不会跟着它停`);
    const stop = signal?.aborted ? undefined : signal;
    const notNow = (output) => ({ ok: false, output, status: service.threads.get(t.id)?.status, again: true });
    // 插件正替它合着（别的窗口点的、中控让写回的）、正替它出剩下的那一版：不是撞车，什么状态都不动，只说等一下
    const merging = () => { const what = occupied(t); return what ? notNow(what) : undefined; };
    // 手上已经不是进来时的那一版了（它又交了，别处换了一种挑法）：什么都不做，请他看过新的再点
    const outdated = () => Delivery.sameVersion(service.threads.get(t.id)?.package, t.package) ? undefined : { ...notNow(Delivery.NEWER_VERSION), newer: true };
    const wait = mode === 'Undo' ? undefined : merging();
    if (wait)
        return wait;
    // 帮手还占着它：界面和中控进来之前都看过，这里再守一道（分支自己“直接改项目”时正干着活，所以不看它自己）
    if (mode !== 'Check' && service.kidsHold(t))
        return notNow(service.whyInUse(t, mode === 'Undo' ? '再撤销' : '再写回'));
    const unpackTo = dirname(t.package.zipPath);
    const pkgDir = join(unpackTo, t.package.name);
    const policy = { mode: 'danger-full-access', workspaceRoot: project.liveFolder };
    const ps = (command) => runConfined(service.ctx, policy, project.liveFolder, ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; ${command}; exit $LASTEXITCODE`], { allowedExitCodes: [0, 1, 2, 3], timeoutMs: 30 * 60_000 });
    // 1) 解压。已经解开过、清单也对的不用再解一遍；里面的文件对不上时脚本会退出 2，那时再重新解一次
    let fresh = false;
    const unpack = async () => {
        if (!existsSync(t.package.zipPath))
            return PACKAGE_GONE;
        const unpacked = await ps(`Expand-Archive -LiteralPath ${psQuote(t.package.zipPath)} -DestinationPath ${psQuote(unpackTo)} -Force`);
        fresh = true;
        return unpacked.exitCode === 0 ? '' : '解压失败：' + (unpacked.stderr || unpacked.stdout).trim();
    };
    // 2) 包里的清单必须和本包出包时记下的一模一样（防止包被动过手脚），并换上本包自己的写回脚本
    const prepare = async () => {
        const intact = existsSync(join(pkgDir, 'manifest.json')) && !verifyManifest(pkgDir, t.package), zipped = existsSync(t.package.zipPath);
        // 检查时压缩包还在就重新解一遍；压缩包没了、可解开的那一份还在而且清单对得上，就用解开的（里面的文件脚本自己还会逐个对指纹）
        if (!intact || (mode === 'Check' && zipped)) {
            if (!zipped && mode !== 'Check') {
                const no = await new Delivery(service).rebuild(t.id, t.package);
                if (no)
                    return no;
            }
            const failed = await unpack();
            if (failed)
                return failed;
        }
        const problem = verifyManifest(pkgDir, t.package);
        return problem && `包被改过，整包拒绝（什么都没写）：${problem}`;
    };
    // 解压、核对、检查都不占着项目的锁：这期间别处换了一版，旧的包跟着就清掉了，这几步会断在任何地方。
    // 所以哪一步不成，都先看一眼手上还是不是这一版；换了就说换了，不说包被改过，也不甩一段报错
    const unlessNewer = async (work) => {
        try {
            return await work();
        }
        catch (error) {
            const newer = outdated();
            if (newer)
                return newer;
            throw error;
        }
    };
    const failed = await unlessNewer(prepare);
    const goneNow = () => ({ ok: false, output: PACKAGE_GONE, status: service.threads.get(t.id)?.status, gone: true });
    if (failed)
        return typeof failed === 'string' ? outdated() ?? (failed === PACKAGE_GONE ? goneNow() : { ok: false, output: failed }) : failed;
    const run = async (m) => {
        copyFileSync(join(PACKAGE_DIR, 'assets', 'writeback.ps1'), join(pkgDir, 'writeback.ps1'));
        const r = await ps(`& ${psQuote(join(pkgDir, 'writeback.ps1'))} -Project ${psQuote(project.liveFolder)} -Mode ${m}`);
        return r.exitCode === 2 && !fresh && !await unpack() ? run(m) : r;
    };
    const said = (r) => (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim();
    const delivery = new Delivery(service), name = t.package.name;
    // 脚本一个文件都没写就拒绝了：包里的文件，项目里在出包以后又变了。退出码 1 还有“写到一半没放回去”“写完核对不上”，那两种不算，靠这句话分开
    const refused = (r) => r.exitCode === 1 && said(r).includes(REFUSED_MARK);
    // 插件自己合好、出了新的一版：这次不写，等用户看过新的改动再点。带上 merged，界面才不会把它说成“没写成”
    const mergedInstead = async () => { const checking = await service.landings.recheck(t.id, t.package), now = service.threads.get(t.id); return { ok: false, output: MERGED_INSTEAD + (checking ? MERGED_CHECKING : '') + (now?.package?.pickLost ? PICK_LOST : ''), status: now?.status, merged: true }; };
    if (mode === 'Check')
        return unlessNewer(async () => {
            const r = await run(mode);
            // 定成撞车之前，插件自己先合一次：合进副本在项目锁里做（mergeRefused），检查命令不占着锁跑、跑完再拿锁出新的一版（packMerged）
            if (refused(r)) {
                if (await service.withProjectLock(project.id, () => delivery.mergeRefused(t.id, name))) {
                    const done = await delivery.packMerged(t, stop);
                    if (done === 'packed')
                        return mergedInstead();
                    if (done === 'stopped')
                        return notNow(MERGE_STOPPED);
                }
                else {
                    // 没合，是因为别处点的那一次正合着
                    const other = merging();
                    if (other)
                        return other;
                }
            }
            // 解开的那一份也不完整了，压缩包又没了
            if (r.exitCode === 2 && !existsSync(t.package.zipPath))
                return outdated() ?? goneNow();
            return outdated() ?? { ok: r.exitCode === 0, output: said(r), status: service.threads.get(t.id)?.status };
        });
    // 写、核对、换基线是一整套，占着项目的锁做完：别的分支这时开工，不能把写了一半的项目当成最新的样子；这个分支也不会中途换成新的包
    let merged = false;
    gate?.signal.throwIfAborted(); // 解压那一会儿里就反悔了的，不用再排队
    const result = await service.withProjectLock(project.id, async () => {
        const newer = outdated();
        if (newer)
            return newer;
        // 排队等锁的这一会儿，别处点的那一次已经在替它合了：不跑脚本，不动状态
        const other = mode === 'Apply' ? merging() : undefined;
        if (other)
            return other;
        await gate?.begin();
        // 3) 写回（脚本自己会先整包检查一遍，有一处不对就什么都不写）
        const r = await run(mode);
        let output = said(r);
        if (r.exitCode !== 0) {
            if (mode === 'Apply' && r.exitCode === 1) {
                // 还在写回这把锁里，把项目里的新改动合进它的副本。合上了就先不定成撞车：检查命令和出新包在放开锁以后做（下面）
                merged = refused(r) && await delivery.mergeRefused(t.id, name);
                if (!merged)
                    await service.updateThread(t.id, { status: 'conflict', directPaused: undefined });
            }
            return { ok: false, output };
        }
        if (mode === 'Apply') {
            await service.updateThread(t.id, { directPaused: undefined });
            try {
                output += '\n' + (await delivery.confirmLocked(t.id, true)).message;
            }
            catch (error) {
                await service.landings.record(await service.updateThread(t.id, { status: 'written-back' }), '');
                output += '\n（主线核对没做：' + service.describeError(error) + '）';
            }
        }
        else {
            // 撤销了就是不想要：之后先出包给你看，不再自动写进去
            await service.updateThread(t.id, { status: 'packaged', direct: undefined, directRevokedAt: Date.now() });
            // 主线也退回去：不然之后开的分支、出的包，都还带着刚撤销的改动。撤销的改动留在这个分支里，还能接着改、再交
            await delivery.undoneLocked(t.id).catch(error => log.warn('基线', '撤销写回后没能同步主线，下次开工时会再试', error));
        }
        return { ok: true, output, status: service.threads.get(t.id)?.status };
    }, gate?.signal);
    if (merged) {
        const done = await delivery.packMerged(t, stop);
        if (done === 'packed')
            return mergedInstead();
        // 被人停下、副本也放回去了：不算撞车，状态不变，再点还会合
        if (done === 'stopped')
            return notNow(MERGE_STOPPED);
        // 没出成新的一版：照旧算撞车。这期间它交了新的一版、被收起来了、被删掉了的，不动它
        if (service.threads.get(t.id))
            await service.updateThread(t.id, cur => cur.package?.name === name && cur.status === 'packaged' ? { ...cur, status: 'conflict', directPaused: undefined } : cur).catch(error => log.warn('写回', `${t.name}：没能记成撞车`, error));
    }
    if (mode === 'Apply' && result.ok) {
        // 趁它闲着先把副本换到新基线，下次开工不用等
        void delivery.refresh(t.id, AbortSignal.timeout(5 * 60_000), { idle: true }).catch(error => log.warn('基线', `${t.name}：写回后没能先换好基线，下次开工再换`, error));
    }
    return result;
}
/** 删除前要提醒的事：写回包已出但没写回、副本里有没提交的改动。 */
export async function deleteWarnings(service, target) {
    let list = [];
    if (target.threadId) {
        const t = service.threads.get(target.threadId);
        if (t)
            list = [t];
    }
    else if (target.sessionId) {
        const project = service.projectOfCoordinator(target.sessionId)
            ?? [...service.projects.entries()].map(([, p]) => p).find(p => sameSession(p.coordinatorSessionId, target.sessionId));
        if (project)
            list = service.threadsOf(project.id);
        else {
            const t = service.threadOfSession(target.sessionId);
            if (t)
                list = [t];
        }
    }
    const warnings = [];
    for (const t of list) {
        const label = calledName(t);
        if (t.package && (t.status === 'packaged' || t.status === 'conflict'))
            warnings.push(`${label}：写回包已出，还没写回（删掉以后写回包会清掉，不能再点写回）`);
        // 只写回了挑出来的一部分（标成已完成了的也算）：没挑的那几个从来没进过项目
        const left = leftUnwritten(t.status === 'resolved' && t.resolvedFrom ? { ...t, status: t.resolvedFrom } : t);
        if (left)
            warnings.push(`${label}：只写回了一部分，另外 ${left} 个文件没写进项目（删掉以后它们跟着分支一起收走，不能再点写回）`);
        // 副本收走了的（disk.ts）不看：没提交的收走时都存进它的 git 分支了，原处要是还有个文件夹，也是没建完的
        if (t.worktreePath && !service.disk.away(t) && existsSync(t.worktreePath)) {
            const project = service.projects.get(t.projectId);
            if (!project)
                continue;
            try {
                const r = await runConfined(service.ctx, { mode: 'workspace-write', workspaceRoot: project.workRepo }, t.worktreePath, ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'status', '--porcelain'], { timeoutMs: 30_000 });
                const n = r.stdout.split('\n').filter(Boolean).length;
                if (n)
                    warnings.push(`${label}：副本里有 ${n} 处没提交的改动`);
            }
            catch { /* 看不了就不提醒 */ }
        }
    }
    return warnings;
}
/** 解压出来的 manifest.json 和出包时记在登记里的改动清单逐项比对；对不上返回原因。 */
export function verifyManifest(pkgDir, pkg) {
    if (!pkg.changes)
        return ''; // 旧版包没有记清单，只靠写回脚本自己的指纹检查
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(join(pkgDir, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
    }
    catch {
        return '读不出 manifest.json';
    }
    if (manifest.base !== pkg.base || manifest.head !== pkg.head)
        return '包的版本号和出包时不一致';
    const files = manifest.files ?? [];
    if (files.length !== pkg.changes.length)
        return `文件数不一致（包里 ${files.length} 个，出包时 ${pkg.changes.length} 个）`;
    const recorded = new Map(pkg.changes.map(c => [c.path, c]));
    for (const f of files) {
        const c = recorded.get(f.path);
        if (!c)
            return `多出了 ${f.path}`;
        if (c.type !== f.type || (c.oldBlob ?? '') !== (f.oldBlob ?? '') || (c.newBlob ?? '') !== (f.newBlob ?? ''))
            return `${f.path} 和出包时不一致`;
    }
    return '';
}
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');
const bareId = (id) => id.replace(/^session-/, '');
/** 删除时还在内存里的会话：下次启动时再收尾（删残留目录、从工作区摘掉）。 */
const pendingFile = () => join(dshHome(), 'tercet-dsh-deleted.json');
function readPending() {
    try {
        return JSON.parse(readFileSync(pendingFile(), 'utf8'));
    }
    catch {
        return [];
    }
}
function writePending(list) {
    try {
        if (list.length)
            writeFileSync(pendingFile(), JSON.stringify(list, null, 1));
        else
            rmSync(pendingFile(), { force: true });
    }
    catch { /* best effort */ }
}
/** 删掉这些会话在 DSH 数据目录里的聊天记录（只动 sessions/ 和投影缓存，不碰任何项目文件）。 */
function removeSessionLogs(ids) {
    const removed = [], failed = [];
    const root = join(dshHome(), 'sessions');
    if (existsSync(root)) {
        for (const wsDir of readdirSync(root)) {
            const full = join(root, wsDir);
            let entries = [];
            try {
                entries = readdirSync(full);
            }
            catch {
                continue;
            }
            for (const name of entries) {
                if (![...ids].some(id => bareId(name) === bareId(id)))
                    continue;
                const dir = join(full, name);
                try {
                    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
                    removed.push(name);
                }
                catch {
                    // 会话还开着（Windows 下目录删不掉）：先把里面能删的文件删掉，剩下的下次启动再删
                    try {
                        for (const f of readdirSync(dir))
                            rmSync(join(dir, f), { recursive: true, force: true });
                    }
                    catch { /* ignore */ }
                    failed.push(name);
                }
            }
        }
    }
    const cacheDir = join(dshHome(), 'storages', 'session_projcache', 'sessions');
    for (const id of ids)
        for (const n of [`${id}.json`, `${bareId(id)}.json`, `session-${bareId(id)}.json`])
            rmSync(join(cacheDir, n), { force: true });
    return { removed, failed };
}
/**
 * 左栏「删除会话」/ 右栏「删除分支」：清空聊天记录，从列表里消失。
 * 项目文件夹、它在桌面上建的文件都不动；分支的改动留在工作仓库的 git 分支里（被忽略的文件不留），副本和写回包由 disk.ts 在后台收走。
 * 做法：先停下并藏起来（不会出现在左栏，也不会掉进“未分组”），再删聊天记录；
 * 这次运行里还开着的会话，下次启动时收尾（删残留、从工作区摘掉）。
 */
export async function deleteSession(service, sessionId) {
    const ctx = service.ctx;
    const registry = ctx.workspaceRegistry;
    const notes = [];
    const ids = new Set([sessionId]);
    // 讨论串：连同它开出的分支对话一起清掉；项目登记保留（以后在同一个文件夹新建会话会自动接管）
    const project = service.projectOfCoordinator(sessionId), thread = service.threadOfSession(sessionId);
    // 分支派过的帮手，对话也跟着分支一起清掉，不然会一直留在磁盘上。先都停下、走干净
    for (const id of await service.emptyOut(project ? service.threadsOf(project.id) : thread ? [thread] : []))
        ids.add(id);
    if (project) {
        // 猜过的那些句是在这个对话里给的，跟着它走：以后的新对话里他打一样的字，就是他自己的话
        if (project.guesses || project.guessed)
            await service.projects.update(project.id, ({ guesses: _, guessed: __, ...p }) => p);
        // 这个对话里过去了的确认卡片也一样
        if (project.confirmed)
            await service.projects.update(project.id, ({ confirmed: _, ...p }) => p);
        // 中控用过多少只在这个对话的记录里，删之前先加到项目的那一笔里。上次删过、还没收尾的不再加
        const used = deletedSessionIds().includes(sessionId) ? null : await coordinatorRecord(service, project);
        if (used?.total || project.coordinatorAside)
            await service.projects.update(project.id, ({ coordinatorAside: aside, ...p }) => ({ ...p, usageGone: { ...p.usageGone, coordinator: (p.usageGone?.coordinator ?? 0) + (used?.total ?? 0) + sizeOf(aside), split: addSplit(p.usageGone?.split, used?.split, aside), ...aside?.guess ? { guess: (p.usageGone?.guess ?? 0) + aside.guess } : {} } })).catch(error => log.warn('使用情况', '没记下删掉的中控对话用了多少', error));
        for (const t of service.threadsOf(project.id)) {
            if (t.sessionId)
                ids.add(t.sessionId);
            await service.disk.threadGone(t);
            await service.keepUsage(t);
            await service.outputs.branchGone(t);
            await service.roster.drop([t.id]);
            await service.threads.delete(t.id);
            service.rewind.forget(t.id);
            await service.papers.gone(t);
        }
        notes.push(`项目「${project.name}」的文件不动，分支的改动都留在工作仓库的 git 分支里（被忽略的文件，像装的依赖、生成的文件，不留）；在这个文件夹新建会话会自动接管`);
    }
    if (thread)
        await service.forgetThread(thread);
    // 删的是移进过项目的普通对话：从那个项目的名单里拿掉
    await service.attached.gone(ids);
    await service.drafts.gone(ids);
    const workspaceId = registry.list().find(w => w.sessionIds.includes(sessionId))?.id;
    for (const id of ids) {
        try {
            await registry.archiveSession(id, { stopActivity: true });
        }
        catch { /* 分支不在工作区里 */ }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    const { removed, failed } = removeSessionLogs(ids);
    if (failed.length)
        notes.push(`有 ${failed.length} 个会话还开着，聊天记录已清掉，残留目录下次启动时删除`);
    // 收尾（摘出工作区、取消隐藏）统一放到下次启动：这次运行里界面还缓存着它，现在摘出来会掉进“未分组”
    const pending = readPending().filter(p => !p.ids.every(id => ids.has(id)));
    pending.push({ ids: [...ids], at: new Date().toISOString() });
    writePending(pending);
    // 告诉界面这个会话没有了：左栏那一行当场消失（显示着“已归档”时也一样）
    for (const id of ids) {
        try {
            ctx.emit('api-session/removed', id);
        }
        catch (error) {
            log.warn('删除会话', '没能通知界面去掉这一行，刷新页面后会消失', error);
        }
    }
    log.info('删除会话', `删了 ${ids.size} 个会话的聊天记录`, { 会话: [...ids], 已删: removed, 还开着下次启动再删: failed });
    return { ok: true, removed, notes, ...workspaceId ? { workspaceId } : {} };
}
/** 已经删掉、等下次启动收尾的会话：DSH 这次运行里还记着它们，刷新页面后界面要自己藏起来。 */
export const deletedSessionIds = () => [...new Set(readPending().flatMap(p => p.ids))];
/** 启动时收尾：之前删除的会话，删残留目录、从工作区摘掉、取消隐藏标记。 */
export async function sweepDeletedSessions(service) {
    const pending = readPending();
    if (!pending.length)
        return;
    const registry = service.ctx.workspaceRegistry;
    const keep = [];
    for (const entry of pending) {
        if (entry.ids.some(id => service.ctx.agents.get(id) !== undefined)) {
            keep.push(entry);
            continue;
        }
        const ids = new Set(entry.ids);
        const { failed } = removeSessionLogs(ids);
        for (const ws of registry.list())
            for (const id of ids)
                if (ws.sessionIds.includes(id)) {
                    try {
                        await ws.detachSession(id);
                    }
                    catch { /* ignore */ }
                }
        for (const id of ids) {
            try {
                await registry.unarchiveSession(id);
            }
            catch { /* 会话已不存在 */ }
        }
        if (failed.length)
            keep.push(entry);
    }
    writePending(keep);
}
/** 删一个分支：先让它停下，再连聊天记录一起清掉（它还没启动过的，只有登记）。用户在右栏点的、在确认卡片上点的（confirm.ts），都走这里；没有给模型用的工具能直接走到。 */
export async function deleteBranch(service, t) {
    if (service.stopThread(t, 'user', 'gone'))
        await new Promise(resolve => setTimeout(resolve, 1500));
    if (t.sessionId)
        return deleteSession(service, t.sessionId);
    await service.forgetThread(t);
    return { ok: true, removed: [], notes: [] };
}
const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
/** 工作根不能放的地方：盘符根、Windows、Program Files、DSH 自己的目录、插件目录。 */
function forbiddenWorkRoot(dir) {
    const f = dir.replace(/[\\/]+$/, '');
    if (/^[a-zA-Z]:$/.test(f) || !f)
        return `“${dir}”是整个磁盘的根目录，不能放工作仓库`;
    const env = process.env;
    const sys = [env.SystemRoot, env.windir, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData];
    const inside = (parent) => Boolean(parent) && (f.toLowerCase() === parent.toLowerCase() || f.toLowerCase().startsWith(parent.toLowerCase() + '\\'));
    if (sys.some(s => s && inside(s)))
        return `“${dir}”在 Windows 或 Program Files 里，不能放工作仓库`;
    if (inside(PACKAGE_DIR.replace(/[\\/]+$/, '')))
        return `“${dir}”在本插件的安装目录里，不能放工作仓库`;
    return '';
}
/** 项目指令这些改没改过：开着的「上下文」页靠它知道要不要重新读。 */
function revisionOf(p) {
    let h = 0;
    for (const c of [p.instructions, p.checkCommand, p.publishCommand, p.copySetup, ...(p.protectedPaths ?? []), '', ...(p.copyFiles ?? [])].join('\u0000'))
        h = (h * 31 + c.charCodeAt(0)) | 0;
    return String(h);
}
/** 「项目指令」那个弹窗里的几项，给界面的样子：清单一行一个。 */
const settingsOf = (p) => ({
    text: p.instructions ?? '', checkCommand: p.checkCommand ?? '', publishCommand: p.publishCommand ?? '', protectedPaths: (p.protectedPaths ?? []).join('\n'),
    copyFiles: (p.copyFiles ?? []).join('\n'), copySetup: p.copySetup ?? '',
});
/** 各接口管什么：出问题时在界面上说人话。 */
const ROUTE_NAMES = {
    'state': '分支状态', 'events': '提醒', 'instructions': '项目指令', 'projects': '项目列表', 'project-inspect': '新建项目', 'project-create': '新建项目', 'project-job': '新建项目', 'project-cancel': '新建项目',
    'project-ready': '再备一次项目', 'project-open': '打开项目', 'project-rename': '改项目名', 'project-settings': '项目设置', 'usage': '使用情况', 'usage-branch': '分支的用量明细', 'project-reveal': '在文件夹显示', 'project-order': '置顶和调整顺序', 'project-notify': '改项目的通知', 'project-context': '目标、记忆和暂停', 'memory-bin': '最近删掉的', 'project-archive': '归档', 'remove-project': '移除项目', 'suggestions': '建议的分支', 'retry': '再试一次', 'nudge': '接着做', 'rewind': '退回上一版',
    'attach-chat': '移入项目', 'tiers': '模型安排', 'full-power': '全力模式', 'models': '模型清单', 'model': '分支换模型', 'diff': '看改动', 'media': '放视频', 'writeback': '写回', 'redo': '在最新代码上重做', 'mark': '标成已完成', 'direct': '直接改项目', 'answer': '回答分支', 'confirm': '确认卡片', 'confirm-undo': '撤销刚点的确认',
    'rename': '分支改名', 'new-branch': '新建分支', 'delete-session': '删除会话', 'delete-thread': '删除分支', 'delete-preview': '删除前提醒', 'deleted-sessions': '删掉的会话', 'quick': '先回一句', 'init-large': '大文件夹建项目', 'open-folder': '选文件夹', 'setup': '设置和自检', 'logs': '日志', 'client-log': '界面报错',
    'write-picked': '只写挑的文件', 'pack-rest': '写回剩下的', 'change-notes': '对改动提意见', 'drafts': '草稿卡片', 'draft-save': '存改过的稿子', 'draft-pick': '稿子底部的三条', 'shown': '看长文字的全文', 'shown-peek': '卡片的缩略图', 'shown-zip': '压缩包里有什么', 'shot': '网页的小画面', 'shown-remove': '拿掉一张卡片', 'paper': '打开能改的一份', 'paper-save': '存改过的一份', 'doc-section': '动文档里没写的一节', 'doc-remake': '找不到了的文档重新建一份', 'paper-versions': '版本记录', 'paper-restore': '恢复一版', 'paper-revise': '分支提的修改', 'export': '导出', 'export-ways': '能导出成什么', 'export-charts': '导出时的图表', 'doc-focus': '正开着的文档', 'doc-layout': '表格的列宽', 'doc-layout-save': '存表格的列宽', 'doc-charts-save': '存图表的高度', 'doc-pictures': '文档里的图片', 'doc-pictures-save': '存图片的大小', 'doc-picture-from': '把图片插入到文档', 'outputs': '全部产出', 'output': '产出里的一张',
};
/** 送来的内容不抄进日志的：界面报错自己会记；存稿子、存改过的文档一两秒就来一次，里面是用户写的全文；正开着哪份文档，说好了不留。 */
const UNLOGGED = ['client-log', 'draft-save', 'paper-save', 'doc-layout-save', 'doc-charts-save', 'doc-pictures-save', 'doc-focus'];
/**
 * 目标、指令、记忆写了什么不进日志，只记多少个字：用户彻底删掉的，日志里也不能还留着。
 * 列的是这几个接口里能照记的（编号这类），别的字段一律只记长短：以后新加一个带着他的话的字段，不用记得来这里补。
 */
const ID = /^[\w.:-]{1,80}$/, ANY = /^/;
const OPEN = {
    'project-create': { source: ID, path: ANY, folderName: ANY, name: ANY, url: ANY }, instructions: { session: ID },
    'project-context': { projectId: ID, forget: ID, revise: ID, claim: ID, unclaim: ID, layer: ID }, 'memory-bin': { projectId: ID, purge: ID, bring: ID, restore: ID },
};
export function forLog(name, sent) {
    if (!OPEN[name])
        return sent;
    try {
        return JSON.stringify(sizesOnly(JSON.parse(sent), OPEN[name]));
    }
    catch {
        return `（${sent.length} 个字，读不出来）`;
    }
}
/** 这次启动时读进来的是哪一版。 */
const atStart = runningFingerprint(PACKAGE_DIR);
export function registerRoutes(ctx, service, setup) {
    const anyCtx = ctx;
    anyCtx.inject(['connection'], (raw) => {
        /** 一个地址登记不上只少这一个；点按钮的都记一笔，出错的记下请求和返回。 */
        const sub = {
            effect: (fn, label) => { const path = label.replace('tercet-dsh: /api/tercet-dsh/', ''); return log.mount('接口·' + (ROUTE_NAMES[path] ?? path), `登记 ${path}`, () => raw.effect(fn, label)); },
            connection: {
                fetch: {
                    register: (spec) => raw.connection.fetch.register({
                        ...spec,
                        fetch: async (request) => {
                            service.door?.expect();
                            const started = Date.now(), name = spec.path.replace('/api/tercet-dsh/', ''), post = request.method === 'POST', logged = !UNLOGGED.includes(name);
                            const sent = !logged ? '' : post ? forLog(name, await request.clone().text().catch(() => '')) : new URL(request.url).search;
                            try {
                                const response = await spec.fetch(request);
                                const answer = response.status >= 400 ? await response.clone().text().catch(() => '') : '';
                                if (response.status >= 400)
                                    log.warn('界面操作', `${name} 没做成（${response.status}）`, answer.slice(0, 1500), { 请求: sent, 毫秒: Date.now() - started });
                                // 每几秒来一次的（取提醒）不记，不然日志里全是它
                                else if (post && logged && name !== 'events')
                                    log.info('界面操作', `${name}（${Date.now() - started} 毫秒）`, sent);
                                return response;
                            }
                            catch (error) {
                                log.error('界面操作', `${name} 出错`, error, { 请求: sent, 毫秒: Date.now() - started });
                                return json({ ok: false, error: service.describeError(error) }, 500);
                            }
                        },
                    }),
                },
            },
        };
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/state',
            methods: ['GET'],
            requestBody: 'buffered',
            fetch: async (request) => {
                const session = new URL(request.url).searchParams.get('session') ?? '';
                if (!session)
                    return json({ error: 'session is required' }, 400);
                const mine = service.projectOfCoordinator(session);
                if (mine) {
                    service.backfillNotes(mine);
                    void service.steadyCoordinator(service.ctx.agents.get(mine.coordinatorSessionId));
                }
                return json(stateFor(service, session));
            },
        }), 'tercet-dsh: /api/tercet-dsh/state');
        const catalog = async () => {
            return service.modelGroups();
        };
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/instructions',
            methods: ['GET', 'POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    if (request.method === 'GET') {
                        const session = new URL(request.url).searchParams.get('session') ?? '';
                        const project = service.projectOfCoordinator(session) ?? [...service.projects.entries()].map(([, p]) => p).find(p => sameSession(p.coordinatorSessionId, session));
                        if (!project)
                            return json({ error: '这个对话不是项目的讨论串' }, 404);
                        return json({ project: project.name, ...settingsOf(project) });
                    }
                    const body = await request.json();
                    const project = body.session ? (service.projectOfCoordinator(body.session) ?? [...service.projects.entries()].map(([, p]) => p).find(p => sameSession(p.coordinatorSessionId, body.session))) : undefined;
                    if (!project)
                        return json({ error: '这个对话不是项目的讨论串' }, 404);
                    const notes = [];
                    // 新副本要带上的文件、准备命令原来都没设置，这回设置了：已有的副本先记成准备过了（它们不补带、不补跑），再存别的。这一步不成，就什么都不存
                    const copies = typeof body.copyFiles === 'string' ? parseCopyFiles(body.copyFiles, [project.liveFolder, project.workRepo]) : undefined;
                    if (!project.copyFiles?.length && !project.copySetup && (copies?.list.length || (typeof body.copySetup === 'string' && body.copySetup.trim())))
                        await service.prep.keepOld(project.id);
                    const undo = typeof body.text === 'string' ? await service.setInstructions(project.id, body.text) : undefined;
                    let next = service.projects.get(project.id) ?? project;
                    const many = rulesNote(next.instructions);
                    if (many)
                        notes.push(many);
                    // 新副本要带上的文件：先在项目里试找一遍（要等一会儿），好当场说明哪几行现在带不了；存是和下面几条命令一起存
                    if (copies) {
                        const { list, bad, heavy } = copies;
                        if (bad.length)
                            notes.push(`“新副本要带上的文件”里这几行没有生效：${bad.join('、')}。写项目里的相对路径，例如 .env 或 config/local.json，可以用 *（不能用 **，一段名字里最多两个 *）；最多 100 条`);
                        if (heavy.length)
                            notes.push(`这几行是依赖的文件夹，不带：${heavy.join('、')}。依赖用“新副本的准备命令”装`);
                        // 写法没错的行都照存。现在带不了的（是文件夹、范围太大）当场说明，不从清单里拿掉：带不带得了看的是项目里现在有什么，不是这一行写得对不对
                        const scan = await service.prep.preview(project, list), whole = scan.refused.filter(r => r.kind === 'folder' || r.kind === 'wide'), single = scan.refused.filter(r => !whole.includes(r));
                        if (whole.length)
                            notes.push(`这几行存下了，但现在带不了：${whole.map(r => `${r.entry}（${r.why}）`).join('、')}。这里只带本地配置这类单个的小文件，要带文件夹里的就写成 文件夹/*`);
                        if (single.length)
                            notes.push(`这几个文件不会带：${single.slice(0, 20).map(r => `${r.path}（${r.why}）`).join('、')}`);
                        if (scan.missing.length)
                            notes.push(`这几行现在在项目里找不到对应的文件：${scan.missing.join('、')}。写错了就改一下；是以后才有的文件就不用管`);
                    }
                    // 检查命令 / 发布命令 / 新副本的准备命令和要带上的文件只能在这里（你本人点保存）改；讨论串和分支都改不了。
                    // 一次存完：分开存的话，正好这时开工的新副本会只看到其中一样（跑了准备命令，却没带上本地文件）
                    if (typeof body.checkCommand === 'string' || typeof body.publishCommand === 'string' || typeof body.copySetup === 'string' || copies) {
                        next = await service.projects.update(project.id, p => {
                            const out = { ...p };
                            if (typeof body.checkCommand === 'string') {
                                const v = body.checkCommand.trim();
                                if (v)
                                    out.checkCommand = v;
                                else
                                    delete out.checkCommand;
                            }
                            if (typeof body.publishCommand === 'string') {
                                const v = body.publishCommand.trim();
                                if (v)
                                    out.publishCommand = v;
                                else
                                    delete out.publishCommand;
                            }
                            if (typeof body.copySetup === 'string') {
                                const v = body.copySetup.trim();
                                if (v)
                                    out.copySetup = v;
                                else
                                    delete out.copySetup;
                            }
                            if (copies) {
                                if (copies.list.length)
                                    out.copyFiles = copies.list;
                                else
                                    delete out.copyFiles;
                            }
                            return out;
                        });
                        // 准备命令装出来的东西要靠忽略规则挡在包外面：项目里连忽略规则文件都没有，就先说一声
                        if (next.copySetup && next.copySetup !== project.copySetup && !existsSync(join(project.liveFolder, '.gitignore')))
                            notes.push('这个项目里没有忽略规则文件（.gitignore）：准备命令装出来的东西（例如 node_modules）挡不在外面，分支交付时会连它们一起交。先让一个分支把 .gitignore 加上');
                    }
                    if (typeof body.protectedPaths === 'string') {
                        const { list, bad } = parseProtected(body.protectedPaths, [project.liveFolder, project.workRepo]);
                        if (bad.length)
                            notes.push(`这几行没有生效：${bad.join('、')}。写项目里的相对路径，例如 config/app.json；最多 100 条`);
                        const missing = await service.protectedMissing(project, list);
                        if (missing.length)
                            notes.push(`这几条现在在项目里找不到对应的文件：${missing.join('、')}。写错了就改一下；是以后才有的文件就不用管`);
                        next = await service.projects.update(project.id, p => { const out = { ...p }; if (list.length)
                            out.protectedPaths = list;
                        else
                            delete out.protectedPaths; return out; });
                        await service.confirms.settled(project.id);
                    }
                    return json({ ok: true, notes, ...undo ? { undo } : {}, ...settingsOf(next) });
                }
                catch (error) {
                    return json({ error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/instructions');
        // ---------- 左栏「项目」页 ----------
        const creator = new ProjectCreator(service);
        /** 一个地址只能登记一次（DSH 会拒绝重复，连带整组都登记不上）；读写都要的写 'GET+POST'，读的时候 body 是空的。 */
        const route = (path, method, run) => {
            sub.effect(() => sub.connection.fetch.register({
                path: '/api/tercet-dsh/' + path,
                methods: method.split('+'),
                requestBody: 'buffered',
                fetch: async (request) => {
                    try {
                        const body = request.method === 'POST' ? await request.json() : {};
                        return json({ ok: true, ...await run(body, new URL(request.url), request.signal) });
                    }
                    catch (error) {
                        const { remake } = (error ?? {});
                        return json({ ok: false, error: service.describeError(error), ...typeof remake === 'string' ? { remake } : {} }, 400); // remake：这份文档找不到了；对话里还有最初那一版的，是它什么时候写的，界面上给一个他自己点的按钮
                    }
                },
            }), 'tercet-dsh: /api/tercet-dsh/' + path);
        };
        route('projects', 'GET', async () => ({
            projects: listProjects(service), broken: log.modules().filter(m => !m.ok).map(m => ({ name: m.name, error: m.lastError ?? '' })), workRoot: workRoot(), defaultParent: defaultParent(service),
            ...setup ? { essentials: await setup.essentials() } : {},
            notice: updateNotice(PACKAGE_DIR, atStart),
            // 门没在拦、又不是刚装上那种正常情况：写明是哪一类认不出来，或者是他自己关的
            ...service.door && !service.door.state().normal ? { door: service.door.state().say } : {},
        }));
        route('project-inspect', 'POST', (b) => ({ report: inspectFolder(service, String(b.path ?? '')) }));
        route('project-create', 'POST', (b) => ({
            job: creator.start({
                source: b.source === 'clone' || b.source === 'new' ? b.source : 'folder',
                path: String(b.path ?? ''), folderName: String(b.folderName ?? ''), url: String(b.url ?? ''), name: String(b.name ?? ''),
                goal: String(b.goal ?? ''), confirmLarge: b.confirmLarge === true,
            }),
        }));
        route('project-job', 'GET', (_b, url) => {
            const job = creator.job(url.searchParams.get('id') ?? '');
            if (!job)
                throw new Error('这次新建的进度找不到了（DSH 可能重启过）');
            return { job };
        });
        route('project-cancel', 'POST', (b) => ({ cancelled: creator.cancel(String(b.id ?? '')) }));
        // 工作仓库没备成的，用户点了“再试一次”
        route('project-ready', 'POST', async (b) => {
            const id = String(b.projectId ?? ''), project = service.projects.get(id);
            if (!project)
                throw new UserFacingError('找不到这个项目');
            if (project.setup)
                await service.projects.update(id, p => p.setup ? { ...p, setup: { at: new Date().toISOString() } } : p);
            service.ready.begin(id);
            return {};
        });
        route('project-open', 'POST', (b) => openProject(service, String(b.projectId ?? '')));
        route('project-rename', 'POST', async (b) => ({ name: (await renameProject(service, String(b.projectId ?? ''), String(b.name ?? ''))).name }));
        // 系统通知怎么弹：on 是总开关，coordinator、branches 是中控、分支各自什么时候弹；给了哪几项改哪几项
        route('project-notify', 'POST', async (b) => {
            const id = String(b.projectId ?? '');
            if (!service.projects.get(id))
                throw new Error('找不到这个项目');
            return { notify: notifyOf(await service.projects.update(id, p => ({ ...p, notify: changeNotify(notifyOf(p), b) }))) };
        });
        // ---------- 「项目设置」：图标和颜色、中控的思考强度、分支默认模型。名字和项目指令走上面那两个原来的接口 ----------
        route('project-settings', 'GET+POST', async (b, url) => {
            const id = String(b.projectId ?? url.searchParams.get('project') ?? '');
            if (b.projectId !== undefined)
                await saveProjectSettings(service, id, b);
            return projectSettings(service, id);
        });
        // 「项目设置」的“使用情况”页：那一页开着时才来问
        route('usage', 'GET', async (_b, url) => projectUsage(service, url.searchParams.get('project') ?? '', id => deletedSessionIds().some(x => sameSession(x, id))));
        // 那一页上鼠标停在一个分支上：它的输入、缓存命中、输出各多少
        route('usage-branch', 'GET', async (_b, url) => ({ parts: await branchParts(service, url.searchParams.get('thread') ?? '') }));
        // 左栏项目那一行的“在文件夹显示”：打开的是用户自己的项目文件夹，不是工作仓库。地址从登记里取，不听界面的
        route('project-reveal', 'POST', (b) => {
            const project = service.projects.get(String(b.projectId ?? ''));
            if (!project)
                throw new UserFacingError('找不到这个项目');
            if (!existsSync(project.liveFolder))
                throw new UserFacingError('文件夹不见了：' + project.liveFolder);
            // 引号自己加：路径里只有逗号、没有空格时 Node 不加引号，资源管理器会从逗号那里断开
            spawn('explorer.exe', [`"${project.liveFolder}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).on('error', error => log.warn('在文件夹显示', '打不开文件夹', error)).unref();
            return {};
        });
        // 左栏项目那一行的「置顶 / 取消置顶」（带 pinned），和「调整顺序」里挪一下（before：挪到哪个工作区前面，null 是最后）
        route('project-order', 'POST', async (b) => {
            const id = String(b.projectId ?? '');
            if (typeof b.pinned === 'boolean')
                await service.order.setPinned(id, b.pinned);
            else
                await service.order.move(id, typeof b.before === 'string' ? b.before : undefined);
            return {};
        });
        // ---------- 「上下文」页里能改的：暂停、要不要在对话里说、同时开几个；「项目设置」的“记忆”页里能改的：目标、记忆 ----------
        route('project-context', 'POST', async (b) => {
            const id = String(b.projectId ?? '');
            if (!service.projects.get(id))
                throw new Error('找不到这个项目');
            // undo：改掉、删掉的旧内容放进了「最近删掉的」哪一条，页面上当场给一个“撤销”
            let undo = typeof b.goal === 'string' ? await service.setGoal(id, b.goal) : undefined;
            if (typeof b.noQuick === 'boolean')
                await service.projects.update(id, p => ({ ...p, noQuick: b.noQuick || undefined }));
            if (typeof b.quiet === 'boolean')
                await service.projects.update(id, p => ({ ...p, quiet: b.quiet || undefined }));
            if (Number.isInteger(b.maxRunning) && b.maxRunning >= 1 && b.maxRunning <= 8)
                await service.projects.update(id, p => ({ ...p, maxRunning: b.maxRunning }));
            if (typeof b.forget === 'string')
                undo = (await service.forget(id, b.forget, OWNER, b.layer === 'current' || b.layer === 'older' ? { layer: b.layer } : {})).entry;
            // “算我定的”带着他点的时候看到的那一句和详情来：和现在存着的不一样就不算（service.claim）
            if (typeof b.claim === 'string')
                await service.claim(id, b.claim, { text: String(b.text ?? ''), detail: String(b.detail ?? '') });
            if (typeof b.unclaim === 'string')
                await service.unclaim(id, b.unclaim);
            if (typeof b.revise === 'string')
                await service.reviseNote(id, b.revise, { text: String(b.text ?? ''), detail: String(b.detail ?? '') });
            if (b.tidy === true)
                await service.memoryTidy.send(id);
            if (typeof b.remember === 'string') {
                const had = service.projects.get(id).memory?.map(n => n.id), note = await service.remember(id, { text: b.remember, by: BY_HAND }, OWNER), moved = had?.includes(note.id) ? undefined : service.bin.pushedBy(id, note);
                return { note: note.id, ...moved ? { moved } : {} };
            }
            return { ...undo ? { undo } : {}, ...typeof b.paused === 'boolean' ? await service.setPaused(id, b.paused) : {} };
        });
        // 「记忆」页最下面“以前的”和“最近删掉的”：那一页开着时来问；挪回去（bring）、放回去（restore）、彻底删掉（purge）。只有页面走这里，没有给模型用的工具
        route('memory-bin', 'GET+POST', async (b, url) => {
            const id = String(b.projectId ?? url.searchParams.get('project') ?? '');
            if (!service.projects.get(id))
                throw new Error('找不到这个项目');
            if (typeof b.purge === 'string')
                await service.bin.purge(id, b.purge);
            if (typeof b.bring === 'string')
                await service.bin.bring(id, b.bring);
            const back = typeof b.restore === 'string' ? await service.bin.putBack(id, b.restore) : undefined, came = back?.note?.id ?? b.bring, note = came && service.projects.get(id)?.memory?.find(n => n.id === came), moved = note && service.bin.pushedBy(id, note);
            const list = service.threadsOf(id);
            // 原话只在这里给，界面每两秒来一次的那个接口里没有（stateFor）
            return { quotes: Object.fromEntries((service.projects.get(id)?.memory ?? []).flatMap(n => n.quote ? [[n.id, n.quote]] : [])), entries: service.bin.list(id).map(e => e.note ? { ...e, note: notedBy(e.note, list) } : e), older: service.bin.older(id).map(n => notedBy(n, list)).reverse(), ...back ? { back } : {}, ...moved ? { moved } : {} };
        });
        // 点了提议上的“开始” / “全部开始” / “不用了”
        route('suggestions', 'POST', async (b) => {
            const project = service.projects.get(String(b.projectId ?? ''));
            if (!project)
                throw new Error('找不到这个项目');
            const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
            if (!ids.length)
                throw new Error('没有选提议');
            if (b.action === 'dismiss') {
                await service.dismissSuggestions(project.id, ids);
                return {};
            }
            const results = await service.startSuggestions(project, ids, await service.coordinatorAgent(project), AbortSignal.timeout(180_000));
            const failed = results.filter(r => !r.ok);
            if (failed.length)
                throw new Error(failed.map(r => r.message).join('；'));
            return { started: results.length };
        });
        // 启动就失败的分支：按原样再开一次
        route('retry', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? '')), project = t ? service.projects.get(t.projectId) : undefined;
            if (!t || !project)
                throw new Error('找不到这个分支');
            if (t.status !== 'failed' || t.worktreePath)
                throw new Error('这个分支已经有自己的副本，直接在它的对话里说就行');
            await service.requeue(t);
            await service.launchQueued(project, await service.coordinatorAgent(project));
            const next = service.threads.get(t.id);
            if (next?.status === 'failed')
                throw new Error(next.failure ?? '还是没开起来');
            return { status: next?.status };
        });
        // ---------- 把普通对话移进项目、移出：只有用户本人在界面上能做，对话本身不动（见 attach.ts） ----------
        route('attach-chat', 'POST', async (b) => {
            const sessionId = String(b.sessionId ?? '');
            if (!sessionId)
                throw new UserFacingError('缺少会话号');
            // there：界面要打开一个移进来的对话，先问它还在不在
            if (b.there === true)
                return { there: await service.attached.there(sessionId), attach: service.attached.index() };
            if (b.on !== true)
                await service.attached.detach(sessionId);
            // 刚删掉、DSH 这次运行里还记着的对话，不能再挂上
            else if (deletedSessionIds().some(id => sameSession(id, sessionId)))
                throw new UserFacingError('没移进去：这个对话已经删掉了');
            else {
                const no = await service.attached.attach(String(b.projectId ?? ''), sessionId, String(b.title ?? ''));
                if (typeof no === 'string')
                    throw new UserFacingError(no);
            }
            return { attach: service.attached.index() };
        });
        // ---------- 归档 ----------
        route('project-archive', 'POST', async (b) => {
            const id = String(b.projectId ?? '');
            if (!service.projects.get(id))
                throw new Error('找不到这个项目');
            await service.setArchived(id, b.on === true);
            return {};
        });
        // 改发出去的消息：不带 text 是来取现在的文字
        route('edit-message', 'POST', async (b) => {
            const session = String(b.session ?? ''), id = String(b.messageId ?? '');
            if (typeof b.text !== 'string') {
                const text = await service.messageText(session, id);
                if (text === undefined)
                    throw new Error('这条消息改不了：只能改你自己打字发的');
                return { text };
            }
            if (!b.text.trim())
                throw new Error('改成空的了：不想要这条，直接再说一句“刚才那条不算”');
            await service.editMessage(session, id, b.text.trim().slice(0, 20_000));
            return {};
        });
        // ---------- 草稿卡片（drafts.ts）：打开对话、多了一轮、自己存过点过以后才来取，不放进每几秒来一次的接口 ----------
        // 猜他下一句（suggest.ts）：界面看见一轮答完、输入框空着时才来问。带着 turn 的是切走再回来，问那一轮之后给的那句还算不算数
        route('guess', 'POST', async (b) => {
            const id = String(b.session ?? '');
            return Number.isInteger(b.turn) ? { still: await service.guess.still(id, b.turn) } : { guess: await service.guess.next(id).then(g => g ? { text: g.text, turn: g.turn } : null) };
        });
        route('drafts', 'GET+POST', (b, url) => ({ drafts: service.drafts.view(String(b.sessionId ?? url.searchParams.get('sessionId') ?? '')) }));
        route('draft-save', 'POST', b => service.drafts.save(String(b.id ?? ''), b.body, b.seq));
        route('draft-pick', 'POST', b => service.drafts.pick(String(b.id ?? ''), b.index));
        // 分支交给用户看的：大页面要一份长文字的全文；卡片要缩略图用的开头一段、文件还在不在
        const shownAt = (url) => [url.searchParams.get('session') ?? '', url.searchParams.get('id') ?? ''];
        route('shown', 'GET', (_b, url) => service.shown.text(...shownAt(url)));
        route('shown-peek', 'GET', (_b, url) => service.shown.peek(...shownAt(url)));
        route('shown-zip', 'GET', (_b, url) => service.shown.zipList(...shownAt(url)));
        // ---------- 大页面里直接改（papers.ts）。只给卡片编号，不收路径 ----------
        route('paper', 'GET', (_b, url, signal) => service.docs.page(...shownAt(url), url.searchParams.get('seen') ?? '', signal));
        route('paper-save', 'POST', b => service.papers.save(String(b.session ?? ''), String(b.id ?? ''), b.text, b.base, { slip: b.slip, seq: b.seq, spots: b.spots, mine: b.mine }));
        route('doc-remake', 'POST', async (b) => { await service.papers.remake(String(b.session ?? ''), String(b.id ?? '')); return {}; });
        route('doc-section', 'POST', async (b) => { await service.docs.touch(String(b.session ?? ''), String(b.id ?? ''), String(b.section ?? ''), String(b.act ?? '')); return {}; });
        route('paper-versions', 'GET', (_b, url) => url.searchParams.has('v') ? service.papers.version(...shownAt(url), Number(url.searchParams.get('v'))) : service.papers.versions(...shownAt(url)));
        route('paper-restore', 'POST', b => service.papers.restore(String(b.session ?? ''), String(b.id ?? ''), b.v, b.base));
        route('doc-layout', 'GET', async (_b, url) => { const dir = service.papers.folder(...shownAt(url)); return { ...await readTables(dir), charts: await readCharts(dir) }; });
        route('doc-layout-save', 'POST', b => saveTables(service.papers.folder(String(b.session ?? ''), String(b.id ?? '')), b.tables, b.widths));
        route('doc-charts-save', 'POST', b => saveCharts(service.papers.folder(String(b.session ?? ''), String(b.id ?? '')), b.heights));
        route('doc-focus', 'POST', (b) => { service.focus.set(String(b.session ?? ''), b.doc, b.chart); return {}; }); // 他正开着哪一份，只在内存里（doc-focus.ts）
        // ---------- 文档里的图片（doc-images.ts） ----------
        route('doc-pictures', 'GET', (_b, url) => service.docImages.view(...shownAt(url)));
        route('doc-pictures-save', 'POST', b => saveImages(service.papers.folder(String(b.session ?? ''), String(b.id ?? '')), b.widths));
        route('doc-picture-from', 'POST', b => service.docImages.copyIn(String(b.session ?? ''), String(b.id ?? ''), String(b.path ?? '')));
        /** 送来的是图片的字节：?small=路径 是一张大图的小样，没写的是新放进来的一张，原来的文件名在头里。 */
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/doc-picture-add', methods: ['POST'], requestBody: 'buffered', fetch: async (request) => {
                try {
                    const url = new URL(request.url), small = url.searchParams.get('small'), at = shownAt(url), bytes = new Uint8Array(await request.arrayBuffer());
                    return json({ ok: true, ...small ? await service.docImages.small(...at, small, bytes) : await service.docImages.upload(...at, bytes, decodeURIComponent(request.headers.get('x-tercet-dsh-name') ?? '')) });
                }
                catch (error) {
                    if (!(error instanceof UserFacingError))
                        log.warn('文档图片', '没放进去', error);
                    return json({ ok: false, error: service.describeError(error) }, 400);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/doc-picture-add');
        route('paper-revise', 'POST', b => service.papers.decide(String(b.session ?? ''), String(b.id ?? ''), String(b.revise ?? ''), b.yes === true));
        route('shown-remove', 'POST', async (b) => { await service.shown.remove(String(b.session ?? ''), String(b.id ?? '')); return {}; });
        // 右栏的「产出」（outputs.ts）：最前面几张跟着 state 一起给，点了“查看全部”才来取全部
        route('outputs', 'GET', (_b, url) => ({ list: service.outputs.all(url.searchParams.get('session') ?? '') }));
        route('output', 'POST', async (b) => { await service.outputs.act(String(b.session ?? ''), { ...typeof b.key === 'string' ? { key: b.key } : {}, ...typeof b.id === 'string' ? { id: b.id } : {} }, String(b.act ?? '')); return {}; });
        // 停在半路的分支：让它接着做完并交付
        route('nudge', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? '')), project = t ? service.projects.get(t.projectId) : undefined;
            if (!t?.sessionId || !project)
                throw new Error('找不到这个分支');
            if (project.paused)
                throw new Error('项目已暂停，先点“继续”');
            // 用户亲手接过去了：正等着自己再试的不再另发一遍，记的次数从头算
            await service.byUser(t.id);
            if (!await service.carryOn(t, GO_ON_TEXT))
                throw new Error('这个分支现在接不下去：它已经完成了，或者还没有真正启动过');
            return {};
        });
        // 分支里退回上一版：把副本里的文件放回你某条消息之前的样子（只退文件，对话还在）；undo 是撤销刚才那一次。只有你在界面上点才会来这里
        route('rewind', 'POST', (b) => {
            const id = String(b.threadId ?? '');
            return b.undo === true ? service.rewind.undo(id) : service.rewind.back(id, String(b.messageId ?? ''));
        });
        // ---------- 日志和各模块的状态 ----------
        route('logs', 'GET+POST', async (b) => {
            if (b.open === true) {
                mkdirSync(log.dir(), { recursive: true });
                spawn('explorer.exe', [log.dir()], { detached: true, stdio: 'ignore' }).on('error', error => log.warn('日志', '打不开日志文件夹', error)).unref();
                return {};
            }
            return { dir: log.dir(), modules: log.modules(), versions: log.versionLine(), ...b.tail === true ? { tail: await log.tail() } : {} };
        });
        // ---------- 模型安排：三档难度各用什么模型 ----------
        const tierView = async () => ({
            groups: await catalog().catch(() => []),
            levels: await Promise.all(LEVELS.map(async (level) => ({ id: level, label: LEVEL_LABEL[level], chosen: service.tiers[level] ?? null, actual: await service.pickModel(level) }))),
        });
        route('full-power', 'POST', async (b) => {
            if (!service.projects.get(String(b.projectId ?? '')))
                throw new Error('找不到这个项目');
            const next = await service.projects.update(String(b.projectId), p => ({ ...p, fullPower: b.on === true }));
            return { on: next.fullPower === true };
        });
        route('tiers', 'GET+POST', async (b) => {
            if (b.level === undefined)
                return tierView();
            const level = LEVELS.find(l => l === b.level);
            if (!level)
                throw new Error('没有这一档');
            const next = { ...service.tiers };
            if (b.provider && b.model) {
                const entry = (await catalog()).find(g => g.id === b.provider)?.models.find(m => m.id === b.model);
                if (!entry)
                    throw new Error(`模型不可用：${b.provider}/${b.model}`);
                const effort = entry.reasoning?.efforts.some(e => e.id === b.reasoningEffort) ? String(b.reasoningEffort) : undefined;
                next[level] = { provider: String(b.provider), model: String(b.model), ...effort ? { reasoningEffort: effort } : {} };
            }
            else
                delete next[level];
            await service.saveTiers(next);
            return tierView();
        });
        const projectForSession = (session) => service.projectOfCoordinator(session) ?? [...service.projects.entries()].map(([, p]) => p).find(p => sameSession(p.coordinatorSessionId, session));
        // 写回前看某个文件具体改了什么（git diff，只读）
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/diff',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    const pkg = t?.package;
                    // 用户挑出去没写的那几个文件也能看：它们的样子在分支交的那一版里，不在手上这一版里
                    const head = !pkg || !body.path ? '' : pkg.paths.includes(body.path) ? pkg.head : pkg.pickedFrom?.left.some(c => c.path === body.path) ? pkg.pickedFrom.whole : '';
                    if (!t || !pkg || !body.path || !head)
                        return json({ error: '找不到这个文件的改动' }, 404);
                    const project = service.projects.get(t.projectId);
                    if (!project)
                        return json({ error: '找不到项目' }, 404);
                    const r = await service.git(service.policyFor(project), project.workRepo, ['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-color', '--no-ext-diff', '--unified=3', pkg.base, head, '--', body.path]);
                    const text = r.stdout.length > 200_000 ? r.stdout.slice(0, 200_000) + '\n…（太长，后面省略）' : r.stdout;
                    return json({ ok: true, diff: text });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/diff');
        // 大页面里放的视频和声音（只有这两样走这里，别的文件由 DSH 的查看器读）
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/media', methods: ['GET'], requestBody: 'buffered', fetch: (request) => serveMedia(service.ctx, request),
        }), 'tercet-dsh: /api/tercet-dsh/media');
        // 导出成 Word、PDF、Markdown、HTML、纯文本（export.ts）：给的是文件的字节，存到哪由界面交给 DSH 的下载。文件名和要告诉他的话放在头里
        const officeKit = () => service.ctx.get('officeKit');
        route('export-ways', 'GET', async () => ({ pdf: await canPdf(officeKit()) }));
        /** 按卡片编号读出要导出的那一份：现在的全文（papers.ts）、调过的列宽（doc-layout.ts）、图片和它们的大小（doc-images.ts）。pngs 是界面先转好的几张。 */
        const exportDoc = async (session, id, pngs, charts) => {
            const text = await service.papers.whole(session, id), dir = service.papers.folder(session, id);
            return { title: (service.shown.find(session, id)?.item.title ?? '').replace(/\.(?:md|markdown|txt)$/i, ''), markdown: text, tables: dir ? await widthsIn(dir, text) : [], heights: dir ? await readCharts(dir) : {}, charts, ...await service.docImages.forExport(session, id, text, pngs) };
        };
        // 导出 Word、PDF 之前先来取：每张图表、流程图的 SVG（写死浅色）。界面转成 PNG，随导出一起送回来
        route('export-charts', 'GET', async (_b, url) => { const at = shownAt(url), dir = service.papers.folder(...at); return { charts: chartsFor(await service.papers.whole(...at), dir ? await readCharts(dir) : {}) }; });
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/export', methods: ['GET', 'POST'], requestBody: 'buffered', fetch: async (request) => {
                try {
                    const ask = new URL(request.url).searchParams, pngs = new Map(), charts = new Map();
                    // 送来的（POST）是界面转好的几张 PNG。图片的名字就是正文里写的路径（Word 放不了 WebP、SVG 这些）；图表的是“chart:”加 export-charts 给的 key，只拿来对是哪一张
                    if (request.method === 'POST')
                        for (const [src, file] of await request.formData())
                            if (typeof file !== 'string') {
                                const bytes = new Uint8Array(await file.arrayBuffer());
                                if (src.startsWith('chart:'))
                                    charts.set(src.slice(6), bytes);
                                else
                                    pngs.set(src, bytes);
                            }
                    const doc = await exportDoc(ask.get('session') ?? '', ask.get('id') ?? '', pngs, charts);
                    const file = await exportAs(ask.get('as'), doc, officeKit(), request.signal);
                    return new Response(new Uint8Array(file.bytes), { headers: { 'content-type': file.type, 'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'no-store', 'x-tercet-dsh-name': encodeURIComponent(file.name), 'x-tercet-dsh-notes': encodeURIComponent(JSON.stringify(file.notes.slice(0, 20))) } });
                }
                catch (error) {
                    if (!request.signal.aborted)
                        log.warn('导出', '没导出成', error);
                    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/export');
        // 看网页那张卡片上的小画面：分支的工具交回的一张截图
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/shot', methods: ['GET'], requestBody: 'buffered', fetch: async (request) => {
                const ask = new URL(request.url).searchParams, headers = { 'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'" };
                const got = await service.shown.shot(ask.get('session') ?? '', ask.get('id') ?? '', request.signal);
                // 网址里带着是哪一张（v），同一张不会变
                return got ? new Response(Buffer.from(got.data), { headers: { ...headers, 'content-type': got.type, 'cache-control': 'private, max-age=86400' } }) : new Response(null, { status: 404, headers: { ...headers, 'cache-control': 'no-store' } });
            },
        }), 'tercet-dsh: /api/tercet-dsh/shot');
        // ---------- 写回前挑文件、看改动时提意见 ----------
        // 写回前去掉了几个文件：先照挑的出一版（pick），接着写的必须就是刚出的那一版。返回的样子和 writeback 一样。
        // 全都勾着的不走这里，走原来的 writeback，一个字节都不变
        route('write-picked', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? ''));
            const refused = (output) => ({ ok: false, output, ...t ? { status: service.threads.get(t.id)?.status } : {}, ...output === Delivery.NEWER_VERSION ? { again: true, newer: true } : {} });
            if (!t?.package)
                return refused('这个分支还没有写回包。');
            const busy = service.whyInUse(t, '再写回');
            if (busy)
                return refused(busy);
            // 插件正占着它：不是没写成，等一下再来（和 writeback 说的是同一句）
            if (occupied(t))
                return { ...refused(occupied(t)), again: true };
            const picked = await new Delivery(service).pick(t.id, { name: String(b.pkg ?? ''), head: String(b.head ?? '') }, Array.isArray(b.only) ? b.only.filter((x) => typeof x === 'string') : []);
            if ('refused' in picked)
                return refused(picked.refused);
            // 出好到这里的一眨眼里它又换了一版：挑的那些不能拿去写别的包。这一句和下面那一句之间没有等待，runWriteback 一进去认的就是这一版
            if (!Delivery.sameVersion(service.threads.get(t.id)?.package, picked))
                return refused(Delivery.NEWER_VERSION);
            return runWriteback(service, t.id, 'Apply');
        });
        // 只写回了挑出来的一部分以后点“写回剩下的”：把还留在分支里的出成新的一版，不写进项目，等用户看过再点写回
        route('pack-rest', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? '')), project = t ? service.projects.get(t.projectId) : undefined;
            // 暂停是“都停下”：出包要跑检查命令，也是干活
            const no = !t || !project ? '找不到这个分支' : project.paused ? '项目已暂停，先点“继续”' : service.whyInUse(t, '再说');
            if (no || !t)
                return { ok: false, error: no };
            // 检查命令有它自己的时限；这里再兜一个总的，做完（成没成都算）就收掉
            const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 60 * 60_000);
            timer.unref?.();
            try {
                const r = await new Delivery(service).packRest(t.id, stop.signal);
                return r.ok ? { message: r.message, status: service.threads.get(t.id)?.status } : { ok: false, error: r.message };
            }
            finally {
                clearTimeout(timer);
            }
        });
        // 「不写回」（on 是 false 时是撤销它）：只记一笔，包、分支里的文件都不动（unwritten.ts）
        route('decline', 'POST', async (b) => {
            const no = await service.unwritten.decline(String(b.threadId ?? ''), { name: String(b.pkg ?? ''), head: String(b.head ?? '') }, b.on !== false);
            return no ? { ok: false, error: no } : {};
        });
        // 压缩包没了以后点「重新打包」：照原来那一版再打一份，不写进项目
        route('rebuild', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? '')), what = t ? occupied(t) : '';
            const no = what || await new Delivery(service).rebuild(String(b.threadId ?? ''), { name: String(b.pkg ?? ''), head: String(b.head ?? '') });
            return no ? { ok: false, error: no } : {};
        });
        // 看改动时写的意见：当成用户自己在这个分支里打的字送进去
        route('change-notes', 'POST', async (b) => {
            const t = service.threads.get(String(b.threadId ?? ''));
            // 他看到的那一版已经不是手上这一版了：文件、行号都对不上，不发
            if (t?.package && !Delivery.sameVersion(t.package, { name: String(b.pkg ?? ''), head: String(b.head ?? '') }))
                return { ok: false, error: '它手上已经是新的一版了，这些意见没有发，都还留着。看过新的改动再发' };
            await service.sendChangeNotes(String(b.threadId ?? ''), Array.isArray(b.notes) ? b.notes : []);
            return {};
        });
        // 撞车后一键重做：同步主线，让分支在最新代码上合并、处理冲突、再出包
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/redo',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t?.sessionId)
                        return json({ error: '找不到这个分支' }, 404);
                    const project = service.projects.get(t.projectId);
                    if (!project)
                        return json({ error: '找不到项目' }, 404);
                    if (project.paused)
                        return json({ error: '项目已暂停，先点“继续”' }, 409);
                    const busy = service.whyInUse(t, '再重做');
                    if (busy)
                        return json({ error: busy }, 409);
                    await service.syncMain(project);
                    const parent = await service.coordinatorAgent(project);
                    await service.sendToBranch(parent, t.sessionId, [{ type: 'text', text: TASK_PREFIX + '用户点了“在最新代码上重做”：主线已同步成项目文件夹的最新状态。请调用 thread_merge_main 合并最新主线，处理冲突（保留用户在项目里的改动，再把你的改动加上去），然后调用 thread_done 出新的写回包。' }], AbortSignal.timeout(60_000));
                    await service.updateThread(t.id, { status: 'working', failure: undefined, redo: true });
                    return json({ ok: true });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/redo');
        // 需要你的时候提醒你（界面拿去弹系统通知）。读（GET）只给项目清单；管提醒的那个页面每几秒发一次（POST）：说用户这会儿正看着哪个分支，取走还没弹过的
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/events',
            methods: ['GET', 'POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                const body = (request.method === 'POST' ? await request.json().catch(() => ({})) : {});
                // 带上各项目的工作仓库和讨论串：界面据此让“新会话”跳过项目。workspaceId：这个项目在 DSH 左栏是哪个工作区，界面靠它把那一组画成一行；归档了的给 tucked，界面把那一组从左栏收起来（归档时说过“从左栏收起来”，要取回在「项目」页点“恢复”）
                // name、icon、iconColor：那一行的「…」菜单和「项目设置」要用
                const projects = [...service.projects.entries()].map(([, p]) => ({ id: p.id, name: p.name, ...p.icon ? { icon: p.icon } : {}, ...p.iconColor ? { iconColor: p.iconColor } : {}, workRepo: p.workRepo, coordinatorSessionId: p.coordinatorSessionId, alive: service.coordinatorStillExists(p), notify: notifyOf(p), [p.archived ? 'tucked' : 'workspaceId']: service.workspaceIdOf(p.workRepo), ...p.pinned ? { pinned: true } : {} }));
                // attach：哪些普通对话移进了哪个项目（只读登记）。左栏会话菜单靠它决定显示“移入项目”还是“移出项目”
                return json({ ok: true, projects, attach: service.attached.index(), notices: typeof body.client === 'string' && body.client ? await service.takeNotices(body.client, typeof body.looking === 'string' ? body.looking : '') : [] });
            },
        }), 'tercet-dsh: /api/tercet-dsh/events');
        // 移除项目：只删插件登记里的项目和它的分支，项目文件夹不动；工作仓库默认保留，勾选才回收
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/remove-project',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    if (!body.projectId)
                        return json({ ok: false, error: '缺少项目' }, 400);
                    const result = await service.removeProject(body.projectId, body.recycleWorkRepo === true);
                    return json({ ok: true, ...result });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/remove-project');
        // 初始设置：第一次启动时的检查 + 需要你点头的 DSH 设置项（以后也能再打开、一键还原）
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/setup',
            methods: ['GET', 'POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    if (!setup)
                        return json({ error: '这一版没有初始设置' }, 404);
                    if (request.method === 'GET')
                        return json(await setup.status());
                    const body = await request.json();
                    if (body.action === 'revert') {
                        const done = await setup.revert();
                        // 照「项目设置」调高过的 DSH 上限，一起放回去
                        try {
                            if (await service.hostLimit.giveBack())
                                done.restored.push('host-limit');
                        }
                        catch (error) {
                            log.error('同时干活的上限', '把 DSH 的上限放回去', error);
                            done.skipped.push({ id: 'host-limit', reason: service.describeError(error) });
                        }
                        return json({ ok: true, ...done });
                    }
                    if (body.action === 'workroot') {
                        const dir = (body.dir ?? '').trim();
                        if (!dir)
                            return json({ ok: false, error: '没有给路径' }, 400);
                        const refusal = refuseProjectFolder(dir) || forbiddenWorkRoot(dir);
                        if (refusal)
                            return json({ ok: false, error: refusal }, 400);
                        try {
                            mkdirSync(dir, { recursive: true });
                        }
                        catch (error) {
                            return json({ ok: false, error: '建不了这个文件夹：' + service.describeError(error) }, 400);
                        }
                        await setup.deps.setWorkRoot(dir);
                        return json({ ok: true, workRoot: dir });
                    }
                    const ids = Array.isArray(body.ids) ? body.ids : [];
                    return json({ ok: true, ...(await setup.apply(ids)) });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/setup');
        // 界面那一半出错时报上来（操作员用 thread_operator_client_status 查）
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/client-log',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const seen = body;
                    if (seen.recovered && seen.module)
                        log.recovered('界面·' + seen.module);
                    else
                        log.fromClient('界面·' + (seen.module ?? '其他'), seen.doing ?? '出错', Object.assign(new Error(String(seen.text ?? '').split('\n')[0]), { stack: String(seen.text ?? '').slice(0, 8000) }), seen.broken === true, seen.data);
                }
                catch { /* ignore */ }
                return json({ ok: true });
            },
        }), 'tercet-dsh: /api/tercet-dsh/client-log');
        // 删除前提醒：还有没写回的包、副本里有没提交的改动
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/delete-preview',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    return json({ ok: true, warnings: await deleteWarnings(service, body) });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/delete-preview');
        // 文件很多的文件夹：你在弹窗里点了“仍然建成项目”
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/init-large',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const id = body.session ?? '';
                    const agent = service.ctx.agents.get(id) ?? service.ctx.agents.get(id.replace(/^session-/, ''));
                    const status = agent ? service.setupStatus.get(agent.id) : undefined;
                    if (!agent || status?.kind !== 'large')
                        return json({ ok: false, error: '这个会话不需要这样建项目' }, 400);
                    const project = await service.autoInit(agent, status.folder, AbortSignal.timeout(45 * 60_000));
                    if (!project)
                        return json({ ok: false, error: service.setupStatus.get(agent.id)?.message ?? '建项目失败' }, 500);
                    return json({ ok: true, project: project.name });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/init-large');
        // “三栏模式”：你在弹窗里选了一个项目文件夹 → 检查能不能当项目 → 加成工作区（已有就用已有的）
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/open-folder',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const raw = (body.path ?? '').trim();
                    if (!raw || !isAbsolute(raw) || !existsSync(raw))
                        return json({ ok: false, error: '文件夹不存在' }, 400);
                    const refusal = refuseProjectFolder(raw.replace(/[\\/]+$/, ''));
                    if (refusal)
                        return json({ ok: false, error: refusal }, 400);
                    const registry = service.ctx.workspaceRegistry;
                    const workspace = (await registry.resolveByPath(raw).catch(() => undefined)) ?? (await registry.create(raw, basename(raw)));
                    return json({ ok: true, workspaceId: workspace.id });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/open-folder');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/direct',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t)
                        return json({ error: '找不到这个分支' }, 404);
                    const now = new Date().toISOString();
                    const next = await service.updateThread(t.id, cur => ({
                        ...cur, direct: body.on === true, ...body.on === true ? {} : { directRevokedAt: Date.now() },
                        overrides: [...(cur.overrides ?? []), { rule: body.on ? '交付方式改为直接改项目（出包后自动检查并写回）' : '交付方式改回写回包', quote: '（用户在右栏点了交付方式开关）', at: now }].slice(-20),
                    }));
                    return json({ ok: true, direct: next.direct === true });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/direct');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/new-branch',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const project = body.session ? projectForSession(body.session) : undefined;
                    if (!project)
                        return json({ error: '这个对话不是项目的讨论串' }, 404);
                    const parent = await service.coordinatorAgent(project);
                    const r = await service.createThread(project, parent, {}, AbortSignal.timeout(120_000));
                    return json({ ok: r.ok, message: r.message, ...r.thread ? { thread: viewOf(r.thread, service.budgetOf(r.thread)) } : {} }, r.ok ? 200 : 400);
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/new-branch');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/rename',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t)
                        return json({ error: '找不到这个分支' }, 404);
                    const next = await service.renameThread(t.id, body.title ?? '');
                    return json({ ok: true, title: next.title });
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/rename');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/delete-thread',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t)
                        return json({ error: '找不到这个分支' }, 404);
                    return json(await deleteBranch(service, t));
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/delete-thread');
        // 正在先回一句时，界面每 0.2 秒来看一眼说到哪了
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/quick',
            methods: ['GET'],
            requestBody: 'buffered',
            fetch: async (request) => json({ quick: quickFor(service, new URL(request.url).searchParams.get('session') ?? '') }),
        }), 'tercet-dsh: /api/tercet-dsh/quick');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/deleted-sessions',
            methods: ['GET'],
            requestBody: 'buffered',
            fetch: async () => json({ ids: deletedSessionIds() }),
        }), 'tercet-dsh: /api/tercet-dsh/deleted-sessions');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/delete-session',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    if (!body.sessionId)
                        return json({ error: '缺少会话号' }, 400);
                    const moved = service.moved.get(body.sessionId) ?? service.moved.get(body.sessionId.replace(/^session-/, ''));
                    if (body.transient && !moved?.deleteOriginal)
                        return json({ ok: false, error: '这个会话不是过渡用的' }, 400);
                    const registry = service.ctx.workspaceRegistry;
                    const home = registry.list().find(w => w.sessionIds.some(id => sameSession(id, body.sessionId)));
                    const result = await deleteSession(service, body.sessionId);
                    // 过渡会话所在的工作区（用户选的项目文件夹）里没别的会话了：从左栏去掉，免得出现两个同名项目（文件夹不动）
                    if (body.transient && home) {
                        const archived = new Set(registry.archivedSessionIds ?? []);
                        const others = (registry.list().find(w => w.id === home.id)?.sessionIds ?? []).filter(id => !sameSession(id, body.sessionId) && !archived.has(id));
                        if (others.length === 0) {
                            try {
                                await registry.delete(home.id);
                            }
                            catch { /* 留着也无妨 */ }
                        }
                    }
                    return json(result);
                }
                catch (error) {
                    return json({ ok: false, error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/delete-session');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/models',
            methods: ['GET'],
            requestBody: 'buffered',
            fetch: async () => {
                try {
                    return json({ groups: await catalog() });
                }
                catch (error) {
                    return json({ error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/models');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/model',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined, project = body.session ? service.projectOfCoordinator(body.session) : undefined;
                    if ((!t && !project) || !body.provider || !body.model)
                        return json({ error: '缺少分支或模型' }, 400);
                    const group = (await catalog()).find(g => g.id === body.provider);
                    const entry = group?.models.find(m => m.id === body.model);
                    if (!entry)
                        return json({ error: `模型不可用：${body.provider}/${body.model}` }, 400);
                    const efforts = entry.reasoning?.efforts.map(e => e.id) ?? [];
                    const effort = body.reasoningEffort && efforts.includes(body.reasoningEffort)
                        ? body.reasoningEffort
                        : entry.reasoning?.defaultEffort ?? efforts[0] ?? '';
                    if (!t)
                        return json({ ok: true, ...await service.setCoordinatorModel(project, body.provider, body.model) });
                    const next = await service.setThreadModel(t.id, body.provider, body.model, effort);
                    return json({ ok: true, provider: next.provider, model: next.model, reasoningEffort: next.reasoningEffort });
                }
                catch (error) {
                    return json({ error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/model');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/writeback',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const mode = body.mode === 'Undo' ? 'Undo' : body.mode === 'Check' ? 'Check' : 'Apply';
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t?.package)
                        return json({ error: '这个分支还没有写回包' }, 400);
                    // 界面带着它看到的是哪一版：这期间别处（另一个窗口、中控）把手上那一版换了，就什么都不做。
                    // 不然他看着五个文件点确认，写进去的却是别处挑成只有一个文件的那一版。不带这两项的（旧的界面）照原来的办
                    if (body.pkg !== undefined && !Delivery.sameVersion(t.package, { name: String(body.pkg), head: String(body.head ?? '') }))
                        return json({ ok: false, output: Delivery.NEWER_VERSION, status: t.status, again: true, newer: true }, 200);
                    const busy = mode === 'Check' ? '' : service.whyInUse(t, mode === 'Undo' ? '再撤销' : '再写回');
                    if (busy)
                        return json({ ok: false, output: busy }, 200);
                    return json(await runWriteback(service, t.id, mode), 200);
                }
                catch (error) {
                    return json({ ok: false, output: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/writeback');
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/mark',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const t = body.threadId ? service.threads.get(body.threadId) : undefined;
                    if (!t || (body.to !== 'done' && body.to !== 'idle'))
                        return json({ error: '找不到这个分支，或标记不对' }, 400);
                    if (body.to === 'done') {
                        const next = await service.completeThread(t, 'user');
                        return json({ ok: true, status: next.status });
                    }
                    const reopened = await service.reopenThread(t);
                    return json({ ok: reopened.ok, message: reopened.message, status: service.threads.get(t.id)?.status, ...reopened.ok ? {} : { error: reopened.message } }, reopened.ok ? 200 : 500);
                }
                catch (error) {
                    return json({ error: service.describeError(error) }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/mark');
        // 确认卡片（confirm.ts）：“什么算他点了”只有 confirm 这一条路；confirm-undo 是点了以后、还没动手之前撤销
        route('confirm', 'POST', b => service.confirms.click(String(b.id ?? ''), String(b.pick ?? ''), String(b.saw ?? '')));
        route('confirm-undo', 'POST', b => service.confirms.undo(String(b.id ?? '')));
        const answering = new Set(); // 正在送出去的回答：同一个问题只送一次
        sub.effect(() => sub.connection.fetch.register({
            path: '/api/tercet-dsh/answer',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
                try {
                    const body = await request.json();
                    const text = typeof body.text === 'string' ? body.text.trim() : '';
                    const t = body.session ? service.threadOfSession(body.session) ?? [...service.threads.entries()].map(([, r]) => r).find(r => sameSession(r.sessionId, body.session)) : undefined;
                    const project = t ? service.projects.get(t.projectId) : body.session ? service.projectOfCoordinator(body.session) : undefined;
                    if (!project || !text || (t && !t.sessionId))
                        return json({ error: '找不到这个对话，或回答为空' }, 400);
                    if (project.paused)
                        return json({ error: '项目已暂停，先点“继续”' }, 409);
                    if (t?.failure === BUDGET_EXHAUSTED)
                        return json({ error: '它的预算用完了，先在中间对话里说一声给它追加，再回答' }, 409);
                    const asked = t ? t.status === 'waiting-user' ? t.pendingQuestion : undefined : project.asking;
                    if (!asked || asked.answered || (body.at !== undefined && asked.at !== body.at))
                        return json({ error: '这个问题已经答过，或者它已经不问了' }, 409);
                    // 插件自己问的（派不派帮手、有帮手停着等他办事）：点了就算数，所以只认正摆着的那一张、那几个选项，别的什么都不变
                    if (t?.pendingQuestion?.kids && (body.at !== asked.at || (body.typed !== true && !t.pendingQuestion.options.includes(text))))
                        return json({ error: '这张卡片已经换过了，看一眼现在的再点' }, 409);
                    const key = (t?.id ?? project.id) + ':' + String(asked.at), session = t?.sessionId ?? project.coordinatorSessionId;
                    if (answering.has(key))
                        return json({ error: '这个问题正在回答' }, 409);
                    answering.add(key);
                    try {
                        const requestId = randomUUID(), signal = AbortSignal.timeout(30_000), content = [{ type: 'text', text }];
                        const mark = async (answered) => { if (t)
                            await service.updateThread(t.id, cur => cur.pendingQuestion ? { ...cur, pendingQuestion: { ...cur.pendingQuestion, answered } } : cur);
                        else
                            await service.projects.update(project.id, p => p.asking ? { ...p, asking: { ...p.asking, answered } } : p); };
                        service.cardAnswers.set(requestId, asked.at ?? 0);
                        // 选项是分支、中控写的：记下这条消息的编号，不能拿它当用户的命令或授权。全是你自己打的字才和平常说的一样算数
                        const click = (x) => ({ ...x, clicked: [...(x.clicked ?? []), requestId].slice(-500) });
                        if (body.typed !== true) {
                            if (t)
                                await service.updateThread(t.id, click);
                            else
                                await service.projects.update(project.id, click);
                        }
                        await mark(true);
                        const answers = Array.isArray(body.answers) ? body.answers.filter((x) => typeof x === 'string').map(x => x.slice(0, 300)) : [text.slice(0, 300)];
                        try {
                            if (t)
                                await ctx.subagents.prompt({ requestId, childSessionId: session, delivery: 'queue', content }, signal);
                            else
                                await service.promptCoordinator(project, requestId, content, signal);
                        }
                        catch (error) {
                            await mark(false);
                            throw error;
                        }
                        await service.noteAsked(session, asked.at ?? 0, { answers }); // 真发出去了才记
                        return json({ ok: true });
                    }
                    finally {
                        answering.delete(key);
                    }
                }
                catch (error) {
                    return json({ error: service.describeError(error) + '（如果提示协调者不在线：先打开这个项目的协调者对话）' }, 500);
                }
            },
        }), 'tercet-dsh: /api/tercet-dsh/answer');
    });
}
