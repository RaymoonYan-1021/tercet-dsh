/**
 * 要用户点了卡片才办的八件事（删分支、直接改项目、加预算、写回、撤销写回、放宽规矩、改项目指令和目标、记成他定的），每件各自的样子：
 * 卡片上写什么、点了办什么、情况怎么变就作废、说给模型听的话。怎么摆、什么算他点了、什么时候收走，在 confirm.ts。
 *
 * 卡片上写的和点了以后办的，用的是登记里同一份 does（types.ts 的 ConfirmDoes）：没写在卡片上的就不在里面，也就办不成。
 * 会变的（上限、动哪几个文件、手上那一版）一律当场现算，不存一份在卡片上念：question、lines、options 每次画、每次点都重新来一遍，
 * 他看到的和点下去那一刻的对不上，confirm.ts 就不办。办完说给他、说给中控的，也从登记里现读，不念卡片上的字。
 * 真打穿过一次：分支登记“直接改项目”时多带了两条规矩，卡片只字不提，他点了以后两条都算他放宽的。
 * 除了那份 does 里的字（规矩、指令、要记的那一句，原样写出来给他看），卡片上没有一个字是模型写的。
 */
import { BUDGET_CHOICES, spentOut, tokensText } from './budget.js'
import { COORDINATOR } from './memory-bin.js'
import { byUser, leftUnwritten } from './orchestrate.js'
import { wrote } from './rewind.js'
import { deleteBranch, runWriteback } from './routes.js'
import { BUDGET_EXHAUSTED, UserFacingError, type ThreadsService } from './service.js'
import { savedText, whoIs } from './tools-memory.js'
import type { ConfirmAct, ConfirmAsk, ConfirmLine, ThreadProject, ThreadRecord } from './types.js'
import { plainWords } from './util.js'

/** 一张卡片和它说的那个分支、那个项目。name 是分支给用户看的叫法，full 是给模型看的（带内部名字）。 */
export interface About { service: ThreadsService; project: ThreadProject; card: ConfirmAsk; t?: ThreadRecord; name: string; full: string }
type OnBranch = About & { t: ThreadRecord }
/** 办成了什么：line 是对话里的一行灰字，note 说给模型听，patch 是要和“收走卡片”同一次存的改动；quiet：结果别处已经写着了，对话里不再留这张卡片。 */
export interface Result { line?: string; note: string; patch?: (t: ThreadRecord) => ThreadRecord; quiet?: true }

/** 点了“办”到真的动手之间的那道门：signal 断了就是他反悔了、情况变了；真要动手的那一刻叫一次 begin，它再核对一遍，不行就抛出，过了它就收不回来了。 */
export interface Gate { signal: AbortSignal; begin(): Promise<void> }

export interface ActSpec {
  /** 摆在那个分支自己的对话里；没有的摆在中控的对话里。 */
  own?: true
  /** 分支要停下来等这张卡片。 */
  stops?: true
  /** 点了以后先等几秒才动手，这几秒里能撤销。 */
  waits?: true
  /** 动手时要占着项目的锁。own：办的时候自己会上锁（锁不能重入），轮到了由它自己叫 begin。 */
  locks?: true | 'own'
  /** 叫它的工具，和这件事在一句话里怎么叫。 */
  tool: string
  matter(a: About): string
  /** 日志里怎么写：matter 里带着他的话、记忆正文的才要（记忆写了什么，一个字都不进日志）。 */
  inLog?: string
  question(a: About): string
  /** 接在问题后面的一句：只是顺带一提，变了不用他重新看（它正在干活）。 */
  passing?(a: About): string
  lines?(a: About): ConfirmLine[]
  /** 第一个是办，第二个是不办。 */
  options(a: About): readonly [string, string]
  /** 正在办的时候写的一行。 */
  doing(a: About): string
  /** 没让他点就作废了的一行灰字，后面接为什么。 */
  dropped(a: About): string
  /** 摆着的时候情况变了没有：变了给出原因，没变是空的。 */
  changed(a: About): string
  /** 真的去办。办不成的抛出给他看的原因，卡片还在。gate 只有 locks 是 own 的要用。 */
  apply(a: About, gate: Gate): Promise<Result>
}

/** 卡片还摆着，他自己动手办了同一件事（在右栏删了它、在菜单里打开了“直接改项目”）。 */
export const SELF = '你已经自己办了'
/** 登记成直接改项目以后说给分支听的。 */
export const DIRECT_ON = '已登记：这个分支改为“直接改项目”。你仍然只在自己的副本里改，再调用 thread_done；它出包后会自动检查、备份并写回项目，不给用户命令。'
export const DIRECT_RULE = '交付方式：直接改项目'

/** 摆出来那一刻分支是什么样：手上哪一版、写没写进项目、是不是已完成。对不上了就是情况变了。 */
export const stateOf = (t: ThreadRecord): Pick<ConfirmAsk, 'version' | 'resolved'> => ({ version: t.package ? `${t.package.name}|${t.package.head}|${wrote(t)}` : '', ...t.status === 'resolved' ? { resolved: true as const } : {} })
const turned = ({ card, t }: OnBranch): string => Boolean(card.resolved) === (t.status === 'resolved') ? '' : t.status === 'resolved' ? '它已经标成已完成了' : '它又重新启用了'
function moved(a: OnBranch): string {
  const { card, t } = a, now = stateOf(t), done = turned(a)
  return done ? done : card.version === now.version ? '' : '它手上的改动变了（刚交付、写回或撤销过）'
}

/** 标成已完成了的、停下来等他的，看之前是什么样。 */
const wasIn = (t: ThreadRecord): ThreadRecord['status'] => (t.status === 'resolved' ? t.resolvedFrom : t.status === 'waiting-user' ? t.askedFrom : undefined) ?? t.status
/** 手上有一版还没（全）写回项目。 */
const unwritten = (t: ThreadRecord): boolean => Boolean(t.package) && (['packaged', 'conflict'].includes(wasIn(t)) || leftUnwritten({ ...t, status: wasIn(t) }) > 0)
/** 写回过、现在还能撤销。 */
const undoable = (t: ThreadRecord): boolean => Boolean(t.package) && wasIn(t) === 'written-back'
/** 动哪几个文件。要从项目里删掉的排在最前面：折起来的时候也看得到。 */
const filesOf = (t: ThreadRecord): ConfirmLine[] => t.package?.changes ? [...t.package.changes].sort((a, b) => Number(b.type === 'D') - Number(a.type === 'D')).map(c => ({ label: ({ A: '新增', D: '删掉' } as Record<string, string>)[c.type] ?? '改动', text: c.path })) : (t.package?.paths ?? []).map(text => ({ text }))
const goneOf = (t: ThreadRecord): number => (t.package?.changes ?? []).filter(c => c.type === 'D').length

/** 办了以后上限是多少：单独定的就是那个数，改回跟着项目的看项目现在是多少（他随时能在「项目设置」里改）。 */
const limitOf = ({ service, project, card }: About): number | null => { const own = card.does!.budget!.own, cap = service.budgetCap(project); return own ?? (cap === 'none' ? null : cap) }
const limitText = (n: number | null): string => n === null ? '没有上限' : tokensText(n)
const TOP = BUDGET_CHOICES.at(-1)!
/** 多得不像是他要的：比能选的最高一档还多，或者一下翻了十倍以上。多写一句，免得是哪里多写了零。 */
const tooMuch = (before: number | null, limit: number | null): string => limit === null ? '' : limit > TOP ? `这比「项目设置」里能选的最高一档（${tokensText(TOP)}）还多，看清楚是不是多写了零。` : before !== null && limit >= before * 10 ? `这是现在的 ${Math.floor(limit / before)} 倍，看清楚是不是多写了零。` : ''

/** 预算改了，对话里留的那一行：是谁、从多少改到多少。 */
export const budgetLine = (name: string, before: number | null, limit: number | null): string => `${name ? `分支${name}的预算` : '预算'}从 ${limitText(before)} 改成 ${limitText(limit)}（中控照你的话改的）`

/** 项目指令加一条、去掉一条以后是什么样；要去掉的那条找不到是 undefined。 */
export function nextInstructions(text: string, add: string, remove: string): string | undefined {
  const lines = text.split(/\r?\n/), kept = remove ? lines.filter(l => l.trim() !== remove && l.replace(/^\s*(?:[-*•]|\d+[.、)）])\s*/, '').trim() !== remove) : lines
  return remove && kept.length === lines.length ? undefined : [...kept, ...add ? ['- ' + add] : []].join('\n').trim()
}

/** 写回没写成的原因，说给用户听的一句。 */
function notWritten(r: Awaited<ReturnType<typeof runWriteback>>, t: ThreadRecord | undefined): string {
  if (r.merged) return '项目里这些文件在这期间又变过，插件合好了、另出了新的一版，这次没有写。看过新的改动，再说一次写回'
  if (t?.status === 'conflict') return '和项目里新的改动撞在一起了。在右栏打开它，点“在最新代码上重做”'
  return r.output.split(/\r?\n/).map(l => l.replace(/^\s*(?:FAIL|PASS)\s*[:：]\s*/, '').trim()).find(Boolean)?.slice(0, 160) || '没查出原因，日志里有详细的'
}

async function writeback(a: OnBranch, mode: 'Apply' | 'Undo', gate: Gate): Promise<Result> {
  const { service, t, name } = a, busy = service.whyInUse(t, mode === 'Apply' ? '再写回' : '再撤销')
  if (busy) throw new UserFacingError(busy)
  const r = await runWriteback(service, t.id, mode, undefined, gate), now = service.threads.get(t.id), count = filesOf(now ?? t).length, left = mode === 'Undo' || !r.ok || !now ? 0 : leftUnwritten(now)
  if (!r.ok) return { line: `${mode === 'Apply' ? '没写回' : '没撤销'}分支${name}：${notWritten(r, now)}`, note: `用户在卡片上点了${mode === 'Apply' ? '“写回”' : '“撤销写回”'}，插件去办，没成：${name}，${r.output.slice(0, 1500)}` }
  if (mode === 'Undo') return { line: `已撤销分支${name}的写回，项目回到写回之前`, note: `用户在卡片上点了“撤销写回”：${name}的写回已撤销，项目回到写回之前。不用再提。` }
  // 手上这一版只是用户先前在界面上挑出来的一部分：照实说，不能让他以为全写进去了
  const part = left ? `他先前只挑了这几个，另外 ${left} 个没写进去，还留在分支里` : ''
  return { line: `已把分支${name}的改动写回项目：${count} 个文件，先备份过，能撤销${part ? '。' + part : ''}`, note: `用户在卡片上点了“写回”：${name}已写回项目，改了 ${count} 个文件，原文件有备份，能撤销。${part ? part + '。' : ''}不用再提。` }
}

const own = (a: About): OnBranch => a as OnBranch
export const ACTS: Record<ConfirmAct, ActSpec> = {
  delete: {
    waits: true, locks: true, tool: 'thread_delete', matter: a => `删掉分支${a.full}`,
    question: ({ t, name }) => `要删掉分支${name}吗？它的聊天记录会清空，改动留在工作仓库里。${unwritten(t!) ? '它手上有还没写回项目的改动，删了就不能再点写回。' : ''}${undoable(t!) ? '它写回过的改动还在项目里，删了就不能再撤销写回。' : ''}`,
    passing: ({ service, t }) => service.moving(t!) ? '它正在干活，会先停下。' : '',
    options: () => ['删掉', '不删'], doing: a => `正在删分支${a.name}`, dropped: a => `没删分支${a.name}`,
    changed: a => moved(own(a)),
    apply: async ({ service, t, name, full }) => { await deleteBranch(service, t!); if (service.threads.get(t!.id)) throw new UserFacingError('没删干净，它还在。再点一次'); return { line: `已删掉分支${name}`, note: `删掉分支${full}：用户在卡片上点了“删掉”，插件已经删了，不用再提。` } },
  },
  direct: {
    own: true, stops: true, waits: true, locks: true, tool: 'thread_user_override', matter: () => '“直接改项目”',
    question: a => `要让分支${a.name}直接改你的项目文件夹吗？它改的东西不再出包给你看，做完就直接写进去（先备份，能撤销）。`,
    options: () => ['直接改', '不，先出包给我看'], doing: a => `正在把分支${a.name}改成直接改项目`, dropped: a => `分支${a.name}没有改成直接改项目`,
    changed: a => a.t!.direct ? SELF : moved(own(a)),
    apply: async ({ card, name }) => ({
      line: `分支${name}改成直接改项目了`, note: `用户在卡片上点了“直接改”。${DIRECT_ON}接着做手上的事。`,
      // 登记的只有卡片上写的这一件，规矩写插件固定的这一句：模型在 rule 里还写了什么，一概不带
      patch: cur => ({ ...cur, direct: true, overrides: [...cur.overrides ?? [], { rule: DIRECT_RULE, quote: card.quote, at: new Date().toISOString(), messageId: card.proof, whole: true as const }].slice(-40) }),
    }),
  },
  budget: {
    tool: 'thread_budget', matter: a => `给${a.full}改预算`,
    question: (a) => { const { name, card } = a, { add, own, before } = card.does!.budget!, limit = limitOf(a), turns = `上限从 ${limitText(before)} 变成 ${limitText(limit)}。${own === undefined ? '' : tooMuch(before, limit)}${spentOut(a.service.spentNow(a.t!), limit) ? '它已经用掉的比这个多，改了它下一步就停下来。' : ''}`; return add !== undefined ? `要给分支${name}加 ${tokensText(add)} 预算吗？${turns}` : own !== undefined ? `要改分支${name}的预算吗？${turns}` : `要让分支${name}的预算改回跟着项目吗？${turns}` },
    options: (a) => { const adds = a.card.does!.budget!.add !== undefined; return [`${adds ? '加到' : '改成'} ${limitText(limitOf(a))}`, adds ? '不加' : '不改'] },
    doing: a => `正在改分支${a.name}的预算`, dropped: a => `没改分支${a.name}的预算`,
    changed: (a) => { const { service, t, card } = own(a), now = service.budgetOf(t, true); return turned(own(a)) || (now !== card.does!.budget!.before ? '它的上限刚变过' : now === limitOf(a) ? '它的上限已经是这个数了' : '') },
    apply: async ({ service, t, card, name }) => {
      const stuck = t!.failure === BUDGET_EXHAUSTED
      await service.setBudgetOwn(t!.id, card.does!.budget!.own)
      if (stuck) await service.budgetBack(t!.id)
      await service.confirms.mark(t!, budgetLine('', card.does!.budget!.before, service.budgetOf(service.threads.get(t!.id)!, true)))
      const next = service.threads.get(t!.id)!, limit = service.budgetOf(next, true), enough = !spentOut(next.usedTokens, limit)
      return { line: `分支${name}的预算上限现在是 ${limitText(limit)}`, note: `用户在卡片上点了：${name}的预算上限现在是 ${limitText(limit)}（已用 ${tokensText(next.usedTokens)}）。${!enough ? '它已经用的比这个多，下一步开始前会停下来问用户，不要替用户再加。' : stuck ? '它原来是因为预算用完停着的，插件会让它自己接着做，不用你催。' : '不用再提。'}` }
    },
  },
  writeback: {
    waits: true, locks: 'own', tool: 'thread_writeback', matter: a => `把${a.full}写回项目`,
    question: ({ t, name }) => `要把分支${name}的改动写进你的项目吗？一共 ${filesOf(t!).length} 个文件，写之前先备份，能撤销。${goneOf(t!) ? `其中会从项目里删掉 ${goneOf(t!)} 个文件。` : ''}${t!.package?.pickedFrom?.left.length ? `这是你先前挑出来的几个，另外 ${t!.package.pickedFrom.left.length} 个不写。` : ''}`,
    lines: a => filesOf(a.t!), options: () => ['写回', '不写'], doing: a => `正在把分支${a.name}写回项目`, dropped: a => `没写回分支${a.name}`,
    changed: a => moved(own(a)), apply: (a, gate) => writeback(own(a), 'Apply', gate),
  },
  undo: {
    waits: true, locks: 'own', tool: 'thread_writeback', matter: a => `撤销${a.full}的写回`,
    question: ({ t, name }) => `要撤销分支${name}的写回吗？项目里这 ${filesOf(t!).length} 个文件会回到写回之前的样子。`,
    lines: a => filesOf(a.t!), options: () => ['撤销写回', '不撤销'], doing: a => `正在撤销分支${a.name}的写回`, dropped: a => `没撤销分支${a.name}的写回`,
    changed: a => moved(own(a)), apply: (a, gate) => writeback(own(a), 'Undo', gate),
  },
  relax: {
    own: true, stops: true, tool: 'thread_user_override', matter: () => '放宽规矩',
    question: ({ service, project, name, card }) => card.does!.path && service.wide(project, card.does!.path) ? `要让分支${name}改下面这一处吗？它在“不许动的文件”里，不止一个文件：里面的、对得上的都一起放开。` : card.does!.path ? `要让分支${name}改这个文件吗？它在“不许动的文件”里。` : `要让分支${name}不守下面${card.does!.rules!.length > 1 ? `这 ${card.does!.rules!.length} 条` : '这一条'}吗？只对这个分支。`,
    lines: ({ card }) => card.does!.path ? [{ text: card.does!.path }] : card.does!.rules!.map(text => ({ text })),
    options: ({ card }) => card.does!.path ? ['可以改', '不许改'] : ['可以不守', '照旧要守'],
    doing: a => a.card.does!.path ? '正在放开这个文件' : '正在登记', dropped: a => a.card.does!.path ? `没让分支${a.name}改那个文件` : `没给分支${a.name}放宽规矩`,
    changed: (a) => {
      const { service, project, t } = own(a), { rules = [], path } = a.card.does!, done = turned(own(a))
      if (done) return done
      if (path) return service.guarded(project, path) ? '' : '“不许动的文件”里已经没有它了'
      const now = service.knownRules(t, project)
      return rules.every(r => now.includes(r)) ? '' : `${rules.length > 1 ? '那几条规矩里有一条' : '那条规矩'}刚改过，或者已经不在了`
    },
    apply: async ({ card, name }) => {
      const { rules = [], path } = card.does!, list = path ? [path] : rules, quote = card.quote || '（他在卡片上点的）'
      return {
        line: path ? `分支${name}现在可以改 ${path}` : `分支${name}不用守${list.length > 1 ? `这 ${list.length} 条` : '这一条'}了`,
        note: `用户在卡片上点了“${path ? '可以改' : '可以不守'}”。${path ? `已登记：现在可以改 ${path} 了。` : `已登记：在这个分支里可以不遵守“${list.join('”“')}”。`}只有这${list.length > 1 ? '几' : '一'}条，别的规矩照旧。接着做手上的事。`,
        patch: cur => ({ ...cur, overrides: [...cur.overrides ?? [], ...list.map(rule => ({ rule, quote, at: new Date().toISOString(), ...card.proof ? { messageId: card.proof } : {}, ...path ? { path } : { whole: true as const } }))].slice(-40) }),
      }
    },
  },
  settings: {
    tool: 'project_settings', matter: () => '改项目指令和目标',
    question: ({ card }) => card.does!.settings!.goal ? '要改项目目标吗？' : '要改项目指令吗？每个分支都会照着做。',
    lines: ({ card }) => { const { add, remove, goal, was } = card.does!.settings!; return [...remove ? [{ label: '去掉', text: remove }] : [], ...add ? [{ label: '加上', text: add }] : [], ...goal ? [{ label: '目标现在是', text: was || '（没有定）' }, { label: '改成', text: goal }] : []] },
    options: () => ['改', '不改'], doing: () => '正在改', dropped: ({ card }) => card.does!.settings!.goal ? '项目目标没有改' : '项目指令没有改',
    // 只看这一条还成不成立：他一句话里要加两条，点了头一张，第二张不能跟着作废
    changed: ({ project, card }) => { const { add = '', remove = '', goal, was } = card.does!.settings!, text = project.instructions ?? ''; return goal ? (project.goal ?? '') === (was ?? '') ? '' : '项目目标刚改过' : nextInstructions(text, '', remove) === undefined ? '要去掉的那一条已经不在了' : add && text.split(/\r?\n/).some(l => plainWords(l) === plainWords(add)) ? '已经有这一条了' : '' },
    apply: async ({ service, project, card }) => {
      const { add = '', remove = '', goal } = card.does!.settings!, done: string[] = []
      if (add || remove) { await service.setInstructions(project.id, nextInstructions(project.instructions ?? '', add, remove)!, COORDINATOR); if (remove) done.push(`删掉了项目指令「${remove}」`); if (add) done.push(`加了一条项目指令「${add}」`) }
      if (goal) { await service.setGoal(project.id, goal, COORDINATOR); done.push(`项目目标改成「${service.projects.get(project.id)?.goal ?? ''}」`) }
      return { line: done.join('；'), note: `用户在卡片上点了“改”，改好了：${done.join('；')}。不用再提。` }
    },
  },
  remember: {
    tool: 'project_remember', matter: a => `记下「${a.card.does!.note!.text}」`, inLog: '记成他定的一句',
    question: ({ card }) => `要把这句记成你定的吗？以后这个项目的中控和每个分支都会照着做。${card.does!.note!.rest ? '它只是你那句话打头的一截，整句写在下面。' : ''}`,
    lines: ({ card }) => { const { text, detail, rest } = card.does!.note!; return [{ text }, ...rest ? [{ label: '整句', text: rest }] : [], ...detail ? [{ label: '补充', text: detail }] : []] },
    options: () => ['记下', '不记'], doing: () => '正在记', dropped: () => '没记下那一句',
    changed: ({ project, card }) => project.memory?.some(n => n.text === card.does!.note!.text && byUser(n)) ? '已经有一样的一条是你定的了' : '',
    apply: async ({ service, project, t, card }) => {
      const { text, detail, rest, quote, wrote } = card.does!.note!, had = new Set(project.memory?.map(n => n.id)), note = await service.remember(project.id, { text, ...detail ? { detail } : {}, by: '用户说的', said: t?.sessionId ?? project.coordinatorSessionId, saidAt: card.at, ...rest ? { rest } : {}, ...quote ? { quote } : {} }, whoIs(t))
      // 记成了的，那一轮下面有一行“记住了”，带着“撤掉”：不再把卡片也留一遍
      return { quiet: true, note: `用户在卡片上点了“记下”。${had.has(note.id) ? `早就有一样的一条了（${note.id}），没有另记。` : savedText(note, service.projects.get(project.id) ?? project, Boolean(t), true, undefined, wrote)}` }
    },
  },
}
/** 摆在哪个对话里：分支自己的，还是中控的。分支要记的，也摆在它自己那边。 */
export const inOwn = (act: ConfirmAct, t: ThreadRecord | undefined): boolean => Boolean(ACTS[act].own) || (act === 'remember' && Boolean(t))
/** 分支正为哪一张停着等他。 */
export const haltsOn = (t: Pick<ThreadRecord, 'confirms'> | undefined): ConfirmAsk | undefined => t?.confirms?.find(c => ACTS[c.act].stops)
/** 正摆着的、说它的这一种。 */
export const pendingOf = (t: Pick<ThreadRecord, 'confirms'> | undefined, act: ConfirmAct): ConfirmAsk | undefined => t?.confirms?.find(c => c.act === act)
