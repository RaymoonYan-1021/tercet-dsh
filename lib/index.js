/**
 * tercet-dsh public layer (mounted once by cordis.patch.yml): opens the registry,
 * provides ctx.tercet, builds each thread's worktree before its first step,
 * enforces the write guard and the per-thread budget, starts queued threads, and
 * serves the browser routes. Thread tools live in the two preset-scoped plugins
 * (coordinator-tools / worker-tools) so a thread can never create threads.
 */
import { BUDGET_DEFAULT } from './budget.js';
import { Door } from './door.js';
import { decideForCoordinator, decideForThread, forKid } from './guard.js';
import { hooksFor } from './hooks.js';
import { KeysGate, KEYS_MODULE, TRIAL } from './keys-gate.js';
import { WAIT_TOOL } from './kid-blocked.js';
import { KidModel } from './kid-model.js';
import { NEEDED } from './needed.js';
import { log } from './log.js';
import { PICK_UP_AFTER_MS, PICK_UP_EVERY_MS } from './pickup.js';
import { registerRoutes, sweepDeletedSessions } from './routes.js';
import { KID_TOOL, PACKAGE_DIR, setCurrentService, setWorkRoot, ThreadsService, workRoot } from './service.js';
import { Setup } from './setup.js';
import { argsForLog } from './tooling.js';
import { countKid, countLostKids } from './usage.js';
import { HANDS_OFF, KID_PRESET } from './util.js';
export const name = 'tercet-dsh';
export const inject = NEEDED;
const EFFORTS = ['off', 'low', 'high', 'max'];
function readConfig(raw) {
    const c = raw ?? {};
    const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d);
    const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
    const effort = str(c.defaultReasoningEffort, 'high');
    return {
        defaultProvider: str(c.defaultProvider, 'deepseek-account'),
        defaultModel: str(c.defaultModel, 'deepseek-flash'),
        defaultReasoningEffort: EFFORTS.includes(effort) ? effort : 'high',
        budgetTokens: num(c.budgetTokens, BUDGET_DEFAULT),
        maxRunning: Math.min(Math.floor(num(c.maxRunning, 3)), 8),
        downloadsDir: str(c.downloadsDir, ''),
        isolation: c.isolation === true,
        checkTimeoutMinutes: typeof c.checkTimeoutMinutes === 'number' && c.checkTimeoutMinutes > 0 ? c.checkTimeoutMinutes : 15,
        ...typeof c.workRoot === 'string' && c.workRoot.trim() ? { workRoot: c.workRoot.trim() } : {},
    };
}
/** 本插件自己的“元数据”登记（版本号、工作根位置、初始设置改过什么）。 */
const CURRENT_SCHEMA = 2;
const metaRecord = { parse: (v) => {
        if (!v || typeof v !== 'object')
            throw new Error('invalid tercet-dsh meta');
        return v;
    } };
/** 老版本登记升级：只加字段、不改语义；版本号写在记录里，以后好判断。 */
function migrateMeta(raw) {
    const next = { ...raw };
    const from = typeof next.schemaVersion === 'number' ? next.schemaVersion : 1;
    if (from < 2) {
        // v1 没有 schemaVersion、没有 setupDone/applied 字段：补上默认值
        next.setupDone = next.setupDone === true;
        next.applied = typeof next.applied === 'object' && next.applied ? next.applied : {};
    }
    next.schemaVersion = CURRENT_SCHEMA;
    return next;
}
const record = { parse: (v) => {
        if (!v || typeof v !== 'object' || typeof v.id !== 'string')
            throw new Error('invalid tercet-dsh record');
        return v;
    } };
export async function apply(ctx, rawConfig) {
    try {
        await start(ctx, rawConfig);
    }
    catch (error) {
        log.error('总体', '启动失败，整个插件没有加载起来', error);
        throw error;
    }
}
async function start(ctx, rawConfig) {
    const config = readConfig(rawConfig);
    const domain = await ctx.storageDomain.open({
        name: 'tercet_dsh',
        version: 1,
        tables: { projects: { valueSchema: record }, threads: { valueSchema: record } },
    });
    ctx.effect(() => () => domain.close());
    const metaDomain = await ctx.storageDomain.open({ name: 'tercet_dsh_meta', version: 1, tables: { meta: { valueSchema: metaRecord } } });
    ctx.effect(() => () => metaDomain.close());
    const meta = metaDomain.table('meta');
    const stored = meta.get('state');
    // 当前值留在内存里：DSH 的存储写完盘才更新读到的值，连着改两次时从存储里读会拿到旧的，后一次就把前一次盖掉了
    let state = migrateMeta(stored);
    const patchMeta = async (patch) => { state = { ...state, ...patch }; await meta.put('state', state); };
    if (state.schemaVersion !== stored?.schemaVersion)
        await patchMeta({});
    // 工作根：配置里写死的优先，其次第一次启动时用户选的，最后用默认位置
    if (config.workRoot)
        setWorkRoot(config.workRoot);
    else if (typeof state.workRoot === 'string')
        setWorkRoot(state.workRoot);
    const service = new ThreadsService(ctx, config, domain.table('projects'), domain.table('threads'));
    // 门早就由 entry-door 站好了（它自己记着上次看到的）；那一块没装上，就在这里补上
    service.door = ctx.get('tercetDoor') ?? log.mount('认清是谁在操作', '在 DSH 的网页服务前面站好', () => { const door = new Door(ctx); door.attach(); return door; });
    const setup = new Setup(ctx, {
        door: () => service.door,
        keys: () => gate,
        wake: async () => {
            if ([...ctx.agents.list?.() ?? []].some(x => service.projectOfCoordinator(x.id)))
                return;
            const p = [...service.projects.entries()].map(([, x]) => x).find(x => !x.archived && !x.setup);
            if (p)
                await service.coordinatorAgent(p).catch(error => log.warn(KEYS_MODULE, '自检时叫不醒中控，工具那一头没试', error));
        },
        workRoot,
        loadApplied: () => state.applied ?? {},
        saveApplied: (applied) => patchMeta({ applied }),
        setWorkRoot: (dir) => { setWorkRoot(dir); return patchMeta({ workRoot: dir }); },
        isDone: () => state.setupDone === true,
        markDone: () => patchMeta({ setupDone: true }),
    });
    service.tiers = state.tiers ?? {};
    service.saveTiers = async (tiers) => { service.tiers = tiers; await patchMeta({ tiers }); };
    service.hostLimit.memo = state.hostLimit;
    service.hostLimit.save = (hostLimit) => patchMeta({ hostLimit });
    service.roster.memo = state.roster;
    service.roster.save = (roster) => patchMeta({ roster });
    // 草稿卡片的稿子单独一张表。打不开只停这一块：工具照实说放不了，正文照旧写在回复里。写坏的一条不能连累整张表，读得懂读不懂由 drafts.ts 自己看
    try {
        const draftDomain = await ctx.storageDomain.open({ name: 'tercet_dsh_drafts', version: 1, tables: { drafts: { valueSchema: { parse: (v) => v } } } });
        ctx.effect(() => async () => { await service.drafts.close(); await draftDomain.close(); });
        service.drafts.open(draftDomain.table('drafts'));
    }
    catch (error) {
        log.fail('草稿卡片', '打开存稿子的地方（打不开，这一块先停用，其他照常）', error);
    }
    // 「最近删掉的」单独一张表。打不开不影响别的：这次运行里照样能撤销，只是 DSH 重开就没了
    try {
        const bins = await ctx.storageDomain.open({ name: 'tercet_dsh_bin', version: 1, tables: { bins: { valueSchema: record } } });
        ctx.effect(() => () => bins.close());
        service.bin.table = bins.table('bins');
    }
    catch (error) {
        log.warn('最近删掉的', '存储打不开，这次运行里删掉的只记在内存里', error);
    }
    // 「产出」单独一张表。打不开只是记在内存里：这次运行里照样列，DSH 重开时照各分支的卡片重新起一份（已经删掉的分支的列不出来，文档还在盘上，不清理）
    try {
        const outputs = await ctx.storageDomain.open({ name: 'tercet_dsh_outputs', version: 1, tables: { outputs: { valueSchema: { parse: (v) => v } } } });
        ctx.effect(() => async () => { await service.outputs.close(); await outputs.close(); });
        service.outputs.open(outputs.table('outputs'));
    }
    catch (error) {
        log.warn('产出', '存储打不开，这次运行里只记在内存里', error);
    }
    ctx.provide('tercet', service);
    setCurrentService(service);
    ctx.effect(() => () => setCurrentService(undefined));
    // 插件卸下时，后台正存着的退回点都停下
    ctx.effect(() => () => service.rewind.close());
    void setup.dshVersion().catch(() => undefined).then((v) => {
        if (v)
            log.versions.dsh = v;
        log.info('总体', `启动：${log.versionLine()}`, { 项目: [...service.projects.entries()].length, 分支: [...service.threads.entries()].length, 工作仓库: workRoot(), 插件目录: PACKAGE_DIR });
        return log.prune();
    }).catch(() => undefined);
    log.mount('界面接口', '登记界面用的接口', () => registerRoutes(ctx, service, setup));
    const reconciled = log.run('分支', '收拾上次退出时停在半路的分支', () => service.reconcile());
    // 自己接着做：上次退出时做到一半的、出错后到点该再试的，按名额一个一个叫起来。等上面收拾完才开始看；
    // DSH 刚启动的头一会儿先不叫，等它自己的东西都起来
    // 问话（asks.ts）也从那时候起定时看一遍：上次没回的、回了没送到的接着办，等空位的有空位了就叫
    let pickUpTimer, askTimer;
    const pickUpSoon = setTimeout(() => { pickUpTimer = setInterval(() => { void reconciled.then(() => log.run('自己接着做', '叫起该接着做的分支', () => service.pickUpDue())); }, PICK_UP_EVERY_MS); askTimer = setInterval(() => { void reconciled.then(() => log.run('问话', '接着办没了结的问话', () => service.asks.due())); }, PICK_UP_EVERY_MS); }, PICK_UP_AFTER_MS);
    ctx.effect(() => () => { clearTimeout(pickUpSoon); clearInterval(pickUpTimer); clearInterval(askTimer); });
    // 新建项目后中控先看的那一遍，上次退出时没看完的：作罢，不重新看。插件卸掉时把它到点的定时收走
    void log.run('先看一遍项目', '收拾上次没看完的那一遍', () => service.firstLook.reconcile());
    ctx.effect(() => () => service.firstLook.dispose());
    // 左栏里置顶的项目一直在最上面：启动后看一眼，之后 DSH 的工作区清单一变（新建了工作区、在左栏直接拖过）再看一眼；本来就在的，不写。
    // DSH 是先发通知、再换上新的清单：等一下再看，不然看到的还是变之前的
    let pinSoon;
    const keepPinned = () => { clearTimeout(pinSoon); pinSoon = setTimeout(() => { void log.run('置顶', '把置顶的项目放回左栏最上面', () => service.order.settle()); }, 30); };
    ctx.on('domain/changed', (change) => { if (change?.domain === 'workspace' && change.table === '')
        keepPinned(); });
    keepPinned();
    ctx.effect(() => () => clearTimeout(pinSoon));
    // DSH 自己“最多几个一起干活”的上限：平时改了项目设置当场就跟着改，它也自己存着；这里只防插件没开着的时候有人动过。等 DSH 把别的都装好再看
    const limitSoon = setTimeout(() => { void service.hostLimit.follow(); }, 8000);
    ctx.effect(() => () => clearTimeout(limitSoon));
    // 每一步调模型前：协调者醒来时启动排队的分支；分支第一步前建副本；回到“干活中”；查预算。
    // 这里出错时：分支和讨论串停在这一步（不能在没核对过的情况下继续），普通对话照常，不受本插件影响。
    const { preStep, ours, oursByPreset } = hooksFor(ctx, service);
    // DSH 存登录和钥匙的那几份文件：项目里的中控、分支、帮手都不给读（keys.ts）。排在守门前面，哪样工具都先过它
    const gate = log.mount(KEYS_MODULE, '接上 DSH 的工具调用', () => {
        const it = new KeysGate(ctx, {
            who: (agent) => {
                try {
                    if (service.projectOfCoordinator(agent.id))
                        return { kind: '中控', name: '中控' };
                    const own = service.threadOfSession(agent.id), of = own ?? service.kids.branchOf(agent);
                    if (of)
                        return own ? { kind: '分支', name: of.name } : { kind: '帮手', name: of.name + ' 的帮手' };
                }
                catch { /* 登记读不出来：照它用的模式认 */ }
                const preset = oursByPreset(agent);
                return preset === KID_PRESET ? { kind: '帮手', name: agent.id } : preset === 'thread-worker' ? { kind: '分支', name: agent.id } : preset.startsWith('thread-') ? { kind: '中控', name: agent.id } : undefined;
            },
            cwd: agent => ctx.get('workingDirectory')?.get(agent.session) ?? service.threadOfSession(agent.id)?.worktreePath ?? process.cwd(),
        });
        it.attach();
        return it;
    });
    ctx.on('agent/pre-step', preStep);
    // 正在干活时你发来消息：先马上回一句，长命令转到后台让路；正写着文档的，写完手上这一节就看
    ctx.on('agent/inbox/inserted', (payload) => {
        if (payload?.agent && payload.message) {
            try {
                if (!service.docs.hurry(payload.agent, payload.message))
                    service.onInbox(payload.agent, payload.message);
            }
            catch (error) {
                log.warn('先回一句', '没能处理刚到的消息', error);
            }
        }
    });
    // 答话、转述的那一轮一收场就结账、把回答送走：他排着的话在后面时，DSH 接着就开下一轮，中间不会“闲下来”（asks.ts）
    ctx.on('session/event', (session, event) => {
        if (event?.type !== 'turn/end')
            return;
        try {
            const agent = session?.id ? ctx.agents.get(session.id) : undefined, branch = agent && service.threadOfSession(agent.id);
            if (branch)
                service.asks.turnEnded(agent, service.orderedStop(branch.id));
        }
        catch (error) {
            log.warn('问话', '一轮收场时没能结账，等它闲下来再结', error);
        }
    }, { global: true });
    ctx.on('agent/inbox/claimed', (payload) => { try {
        service.heard.claimed(payload?.agent, payload?.message);
    }
    catch (error) {
        log.warn('建项目', '没能记下 DSH 领走了哪一句', error);
    } });
    ctx.on('agent/inbox/discarded', (payload) => { try {
        service.heard.dropped(payload?.agent, payload?.message);
    }
    catch (error) {
        log.warn('建项目', '没能看他从队列里删了哪一句', error);
    } });
    // 分支收场时 DSH 自己给中控送的那条通知，在送进去之前就不收：中控不为它开一轮
    service.kids.otherStarted = parentId => service.kidResults.quietLead(parentId);
    log.mount('帮手', '接上 DSH 的子 Agent 开始和结束', () => service.kids.attach());
    log.mount('派帮手', '占着的名额什么时候还', () => service.dispatch.attach());
    // 用户给子 Agent 单独选了模型的：建好、还没开工时换上
    log.mount('子 Agent 的模型', '接上 DSH 的“对话建好了”', () => new KidModel(service, oursByPreset).attach());
    // 帮手的结果只交给正在干活的分支；没做完的，分支下次开工时告诉它
    ctx.effect(() => service.kids.onNews(news => service.kidResults.news(news)));
    ctx.effect(() => service.kids.onNews(news => service.kidProgress.news(news)));
    ctx.effect(() => service.kids.onNews(news => service.kidTell.news(news)));
    // 帮手用的 token 算在它分支的头上；上次退出时还没走的，启动后补上
    ctx.effect(() => service.kids.onNews(news => countKid(service, news)));
    log.mount('使用情况', '接上 DSH 的模型请求（起标题、没压成的压缩用了多少）', () => service.aside.attach());
    log.mount('文档', '接上 DSH 的模型请求（正写着的文档，字一点点出来）', () => service.docs.attach());
    const lostKids = setTimeout(() => { void log.run('使用情况', '补上上次退出时没算完的帮手', () => countLostKids(service)); }, 8000);
    ctx.effect(() => () => clearTimeout(lostKids));
    log.mount('长命令转后台', '接上 DSH 的后台任务', () => ctx.effect(() => service.nudge.attach(ctx.get('jobs'), id => service.isOurs(id))));
    log.mount('看动图', '接上 DSH 存图的那一下', () => ctx.effect(() => service.keptGifs.attach(ctx.get('attachments'))));
    // 中控的思考强度：照「项目设置」里选的，没选就是最低一档
    // 中控刚醒过来时 DSH 等这里做完才让它开工，所以要等对完再放行；这里抛错会让它醒不过来，不能抛
    ctx.on('agent/created', (payload) => {
        const agent = payload?.agent;
        gate?.onAgent(agent);
        // 没开过张的给它开张；没备好时他说的话，上次没来得及办的重新送进来。不让 DSH 等，等它放行以后再做
        setTimeout(() => { void log.run('打开项目', '给中控的对话开张', () => service.openRoom(agent)).then(() => log.run('建项目', '把没备好时他说的话重新送给中控', () => service.heard.resume(agent))); void log.run('打开项目', '叫醒以前的中控对话', () => service.wakeRooms(agent)); }, 0);
        return service.steadyBeforeWork(agent).catch(error => log.warn('中控的思考强度', '中控醒来时没对上', error));
    });
    // 新建的项目，工作仓库备到一半 DSH 就关了的：接着备。等 DSH 自己的东西都起来；先打开了那个项目的，当场就备（projects.ts）
    const readySoon = setTimeout(() => {
        void log.run('建项目', '接着备上次没备完的工作仓库', async () => {
            for (const [, p] of service.projects.entries()) {
                if (p.archived)
                    continue;
                if (p.setup && !p.setup.failed)
                    service.ready.begin(p.id);
                // 备好了、他的话却还没进对话就关了的：打开中控的对话，上面那个监听会重新送
                else if (p.heard?.length)
                    await service.coordinatorAgent(p).catch(error => log.warn('建项目', `「${p.name}」的中控没打开，没备好时他说的话等打开项目再送`, error));
            }
        });
    }, 8000);
    ctx.effect(() => () => { clearTimeout(readySoon); service.ready.dispose(); });
    let oddTool = false;
    // 分支一轮快结束、还没交付：插件自己让它接着做一次。DSH 等这里跑完才关这一轮，所以什么都不能抛出去，也不能返回东西；没有这个通知的 DSH 走下面的老路
    log.mount('没交付接着做', '接上 DSH“一轮快结束”的通知', () => ctx.on('agent/turn-stopping', async (payload) => {
        await log.run('没交付接着做', '分支没交付就要停下，让它接着做一次', () => service.onTurnStopping(payload?.agent, payload?.signal));
        // 帮手要收场了：用户中途改的要求它还没看到的，看完再收（不是帮手的什么都不做）
        await log.run('带话给帮手', '帮手要收场了，看有没有用户的话它还没看到', () => service.kidTell.stopping(payload?.agent, payload?.signal));
    }));
    // 分支一轮结束：出错的标成出错，没交付就停的说清楚
    ctx.on('agent/status', (payload) => {
        const agent = payload.agent;
        // 中控开始说一轮、说完一轮：要不要弹系统通知（不是中控的什么都不做）
        if (agent)
            service.coordinatorTurn(agent, payload.status === 'running');
        if (payload.status !== 'idle' || !agent)
            return;
        // 通气：这一轮里交给它的话，看它真读到了没有（中控和分支都看；不是项目里的对话什么都不做）
        void log.run('通气', '看交给它的话读到了没有', () => service.tells.settle(agent));
        // 没备好时他说的话，已经进了对话的划掉（平时什么都不做）
        void log.run('建项目', '划掉已经进了对话的话', () => service.heard.settle(agent));
        // 中控闲下来：新建项目后先看的那一遍收场了没有，记下来（平时什么都不做）
        service.firstLook.turnOver(agent);
        // 用户点的“让中控整理”办完了没有（平时什么都不做）
        service.memoryTidy.turnOver(agent);
        void log.run('项目目标', '目标没改成的，看中控跟用户说了没有', () => service.tellGoal(agent));
        const branch = service.threadOfSession(agent.id);
        if (!branch)
            return;
        // 问话：刚说完的这一轮是不是被问话、被回答叫起来的。是的话只结问话的账：它没开工，交没交付、停没停在半路都不用看
        let quiet;
        try {
            quiet = service.asks.quietIn(agent);
        }
        catch (error) {
            log.warn('问话', '看不出这一轮是不是被问话叫起来的，照平常的一轮办', error);
        }
        const ordered = service.orderedStop(branch.id), answered = log.run('问话', '这一轮说完了，结问话的账', () => service.asks.turnOver(agent, quiet, ordered));
        // 分支停下了，它的帮手一个都不留：不管是用户按的停止、中控停的、预算用完、暂停、归档、标成已完成、出错，还是这一轮说完了，都到这里。
        // DSH 停分支时不管它的帮手，“停止”按钮也不经过插件，所以只在这一处停
        service.kids.stopAll(branch);
        // 这一轮没用上的插件提示、没读到的帮手结果当场拿掉，不留到下一轮
        service.dropParkedNotes(agent);
        // 写到一半就停下的文档：写到哪存到哪
        void log.run('文档', '存下没写完的那一份', () => service.docs.turnOver(agent));
        if (!quiet)
            void log.run('产出', '看它交过的文件这一轮改过没有', () => service.outputs.turnOver(agent));
        void log.run('帮手', '划掉分支已经读到结果的帮手', () => service.kidResults.settle(agent));
        void log.run('帮手', '收掉对话下面那几行进度', () => service.kidProgress.settle(agent));
        void log.run('帮手', '清掉几个帮手各改了哪些文件的账', () => service.kidFiles.settle(agent));
        void log.run('分支改同一个文件', '这一轮提醒过几个，下一轮重新数', () => service.branchFiles.settle(agent));
        void log.run('使用情况', '记下这一轮最后一步用了多少', () => service.countUsage(agent));
        // 先结“自己接着做”的账；是 DSH 退出把这一轮掐断的，就不用再看它是交付了还是停在半路
        if (quiet)
            service.quietOver(branch.id);
        else
            void service.turnOver(agent).then(cut => cut ? undefined : log.run('一轮结束检查', '看分支是交付了还是停在半路', () => service.afterTurn(agent)));
        void answered.then(() => log.run('问话', '有分支停下了，看有没有问话、回答要送过去', () => service.asks.move(branch.projectId)));
    });
    // 排队：定时按登记先后启动排队的分支。
    const queueTimer = setInterval(() => {
        // 每个项目各跑各的：一个项目出错不挡别的；读登记本身出错也不能抛到定时器外面（DSH 会整个退出）
        try {
            for (const [, project] of service.projects.entries()) {
                if (!service.threadsOf(project.id).some(t => t.status === 'queued'))
                    continue;
                const coordinator = ctx.agents.get(project.coordinatorSessionId);
                if (coordinator)
                    void log.run('排队', `启动「${project.name}」里排队的分支`, () => service.launchQueued(project, coordinator));
            }
        }
        catch (error) {
            log.error('排队', '看有没有排队的分支', error);
        }
    }, 3000);
    ctx.effect(() => () => clearInterval(queueTimer));
    // 一周没动静的分支自动收进“已完成”：启动后看一次，之后每小时看一次。
    // 收完顺手清一遍通气里不会有人读的旧话（搭这一个定时器，不另开）：各算各的一块，前一样出错不挡后一样
    const stale = () => { void log.run('自动收起', '收起一周没动静的分支', () => service.resolveStale()).then(() => log.run('通气', '清掉不会有人读的旧话', () => service.tells.sweep())).then(() => log.run('只交了卡片', '以前标成没交付的，重新看一遍是不是只交了卡片', () => service.cardsOnly.recheck())).then(() => log.run('写回', '交过的改动已经全撤了的，不再摆着等写回', () => service.unwritten.recheck())); };
    const staleSoon = setTimeout(stale, 20_000), staleTimer = setInterval(stale, 3600_000);
    ctx.effect(() => () => { clearTimeout(staleSoon); clearInterval(staleTimer); });
    // 磁盘：启动两分钟后清一遍，之后每十分钟看一眼哪个项目到期了（每个项目一天一遍）
    const tidy = () => { void log.run('磁盘清理', '收走用不着的副本、写回包和备份', () => service.disk.sweep()); };
    const tidySoon = setTimeout(tidy, 120_000), tidyTimer = setInterval(tidy, 600_000);
    ctx.effect(() => () => { clearTimeout(tidySoon); clearInterval(tidyTimer); });
    // 之前删除、当时还开着的会话：启动后收尾
    const sweepTimer = setTimeout(() => { void log.run('删除会话', '收尾上次没删完的会话', () => sweepDeletedSessions(service)); }, 8000);
    ctx.effect(() => () => clearTimeout(sweepTimer));
    // 分支卡住了没有：看它每次工具调用的结果。只在结果后面加一句提醒，不改结果；这里出错绝不能连累工具本身（抛出去的话 DSH 会把这次调用算成失败）
    log.mount('卡住了', '接上 DSH 的工具调用结果', () => ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        if (String(exec?.callId ?? '').startsWith(TRIAL))
            return decision; // 自检自己叫的，不算分支的
        let note;
        // 排在后面的把结果拦下了：照失败算
        try {
            note = service.afterTool(exec, decision?.kind === 'block' ? { isError: true, content: decision.feedback } : result);
        }
        catch (error) {
            log.warn('卡住了', '没能记下这次工具调用的结果', error);
        }
        return note ? { ...decision ?? { kind: 'accept' }, additionalContexts: [...Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [], note] } : decision;
    }));
    // 几个帮手改到同一个文件（kid-files.ts）：跟着结果说一声。平时什么都不做；出错不能连累工具本身
    log.mount('帮手改同一个文件', '接上 DSH 的工具调用结果', () => ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        if (decision?.kind === 'block' || String(exec?.callId ?? '').startsWith(TRIAL))
            return decision;
        let note;
        try {
            note = service.kidFiles.after(exec, result);
        }
        catch (error) {
            log.warn('帮手', '没能看几个帮手是不是改到同一个文件', error);
        }
        return note ? { ...decision ?? { kind: 'accept' }, additionalContexts: [...Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [], note] } : decision;
    }));
    // 几个分支改到同一个文件（branch-files.ts）：记下它改了哪个，撞上了跟着结果说一声。平时不写盘；出错不能连累工具本身
    log.mount('分支改同一个文件', '接上 DSH 的工具调用结果', () => ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        if (decision?.kind === 'block' || String(exec?.callId ?? '').startsWith(TRIAL))
            return decision;
        let note;
        try {
            note = await service.branchFiles.after(exec, result);
        }
        catch (error) {
            log.warn('分支改同一个文件', '没能看别的分支是不是也改了这个文件', error);
        }
        return note ? { ...decision ?? { kind: 'accept' }, additionalContexts: [...Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [], note] } : decision;
    }));
    // 分支自己看了网页：记一张卡片。没做成的、被拦下的不算。出错不能连累工具本身
    log.mount('给用户看的卡片', '接上 DSH 的工具调用结果（分支在看哪个网页）', () => ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next();
        try {
            if (exec && !result?.isError && decision?.kind !== 'block')
                service.shown.browsed(exec, result);
        }
        catch (error) {
            log.warn('给用户看的卡片', '没能认出这次工具调用是不是在看网页', error);
        }
        return decision;
    }));
    // 写入守门：拒绝时返回 { kind: 'deny', reason }。
    ctx.on('tools/pre-execute', async (exec, next) => {
        const agent = exec.agent;
        if (!agent || typeof exec.name !== 'string') {
            if (!oddTool && (agent === undefined ? typeof exec.name !== 'string' : true)) {
                oddTool = true;
                log.error('写入守门', 'DSH 传来的内容变了，认不出是哪个工具', new Error('tools/pre-execute 里只有：' + Object.keys(exec ?? {}).join('、')));
            }
            if (agent && ours(agent))
                return { kind: 'deny', reason: 'tercet-dsh 写入守门：认不出这是哪个工具，先不放行' };
            return next();
        }
        let t;
        let isWorker = false, kid = false;
        try {
            const branch = service.kids.branchOf(agent);
            kid = branch !== undefined;
            t = service.threadOfSession(agent.id) ?? branch;
            let preset = null;
            try {
                const presets = ctx.get('agentPresets');
                preset = presets?.presetForSession(agent.session) ?? null;
            }
            catch { /* unknown preset */ }
            isWorker = t !== undefined || preset === 'thread-worker' || preset === KID_PRESET;
        }
        catch (error) {
            log.error('写入守门', '查这个会话是不是分支时出错', error, { 会话: agent.id });
            // 登记读不出来：是分支的就不放行，普通对话不受影响
            return ['thread-worker', KID_PRESET].includes(oursByPreset(agent)) ? { kind: 'deny', reason: 'tercet-dsh 写入守门：登记读不出来，先不放行' } : next();
        }
        try {
            if (isWorker) {
                const wd = ctx.get('workingDirectory');
                const cwd = wd?.get(agent.session) ?? t?.worktreePath ?? process.cwd();
                // 帮手刚停下来等用户：和那一次并排叫的、跟在后面的都不做了。同一步里再说一件要他办的，照记
                // 被问话、被回答叫起来的那一轮只许说话（asks.ts）
                const talk = kid ? '' : service.asks.refuses(agent, exec.name, exec.arguments ?? {});
                if (talk) {
                    log.info('问话', `拦下 ${t?.name ?? agent.id} 的 ${exec.name}：这一轮只许说话`);
                    return { kind: 'deny', reason: talk };
                }
                if (kid && exec.name !== WAIT_TOOL && service.justAsked.has(agent.id))
                    return { kind: 'deny', reason: '没做：你已经停下来等用户了，这一轮到此为止。' };
                // 帮手原地打转、提醒过还那样：工具收走了，只许写最后的回答（kid-stuck.ts）；要等用户的照样能等
                const taken = kid && exec.name !== WAIT_TOOL ? service.kidStuck.refuses(agent) : '';
                if (taken)
                    return { kind: 'deny', reason: taken };
                // 刚问了用户、刚标成已完成：这一轮马上就结束，这时派出去的帮手没有人等（先派再问的，由 thread_ask_user 自己拒绝）
                if (!kid && t && exec.name === 'subagent' && (service.justAsked.has(agent.id) || t.status === 'resolved'))
                    return { kind: 'deny', reason: '没派：你这一轮已经收尾了（刚问了用户，或刚标成已完成）。现在直接结束这一轮，他回了话再派。' };
                // 没点名要 Word 这类文件，却去开 Office、写脚本做文件：排在守门前面，不然装 python-docx 会先被说成“请用户自己装好”
                const office = service.office.refuses(t, { name: exec.name, args: exec.arguments ?? {}, cwd });
                if (office) {
                    const stop = { kind: 'deny', reason: office };
                    return kid ? forKid(stop) : stop;
                }
                const ruled = decideForThread(t, t ? service.projects.get(t.projectId) : undefined, {
                    toolName: exec.name, args: exec.arguments ?? {}, cwd,
                }, config.isolation);
                const decision = kid ? forKid(ruled) : ruled;
                if (decision.kind === 'deny') {
                    log.info('写入守门', `拦下 ${t?.name ?? agent.id} 的 ${exec.name}：${decision.reason}`, { 参数: argsForLog(exec.name, exec.arguments) });
                    return decision;
                }
            }
            else if (service.projectOfCoordinator(agent.id)) {
                const decision = decideForCoordinator({ toolName: exec.name, args: exec.arguments ?? {}, cwd: '' }, service.projectOfCoordinator(agent.id));
                if (decision.kind === 'deny')
                    return decision;
                // 新建项目后先看的那一轮：只许在项目里面查找、记一条，开分支、传话、改设置都退回
                const looking = service.firstLook.refuses(agent, exec.name, exec.arguments);
                if (looking)
                    return { kind: 'deny', reason: looking };
            }
        }
        catch (error) {
            log.error('写入守门', `核对 ${exec.name} 能不能用时出错，按不能用处理`, error, { 会话: agent.id });
            if (isWorker)
                return { kind: 'deny', reason: `tercet-dsh 写入守门：查登记出错，一律拒绝（${service.describeError(error)}）` };
        }
        // 上次把文件退回去没做完、还没放回原样：副本这会儿是半套，什么都不让它动（开工时已经试着放回过，没放成）
        if (t?.rewinding) {
            log.info('写入守门', `拦下 ${t.name} 的 ${exec.name}：上次退回没做完，副本还没放回原样`);
            return { kind: 'deny', reason: '这个分支副本里的文件上次退到一半，还没放回原样（多半有文件正被别的程序开着），现在什么都不能动。告诉用户：关掉开着这个副本里文件的程序，再对你说一句；这一轮不要再试。' };
        }
        // 这一轮开工前的样子还在后台存着（退回用）：等它存完再让工具动文件；写文档、只看的碰不到副本，不等（等不及放行的那个钟照走）。它自己不会抛错，等不及会放行
        const saved = t ? service.rewind.settled(t.id) : undefined;
        if (!HANDS_OFF.has(exec.name))
            await saved;
        // 派帮手放在最后问：放行就当场占上名额，后面不能再有别的理由拦下它（dispatch.ts）
        const noKid = isWorker && !kid && exec.name === KID_TOOL ? service.dispatch.ask(agent, String(exec.callId ?? '')) : '';
        return noKid ? { kind: 'deny', reason: noKid } : next();
    });
}
