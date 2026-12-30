/**
 * Records kept by tercet-dsh, plus the small slice of DeepSeek Harness host
 * services this package calls. The host types are declared locally on purpose:
 * the package has no runtime dependency on any @deepseek-ai package, so it
 * loads from a linked folder exactly like the other local bundles.
 */
import type { HostWorkspace, HostWorkspaces } from './util.js'

export type ThreadStatus =
  | 'queued' | 'starting' | 'working' | 'waiting-user' | 'packaging'
  | 'packaged' | 'conflict' | 'written-back' | 'reported' | 'resolved' | 'failed'

export type ReasoningEffort = 'off' | 'low' | 'high' | 'max'

export interface ThreadProject {
  id: string
  name: string
  workspaceId: string
  coordinatorSessionId: string
  /** 你的项目文件夹：助手和本包从不写，只读它来同步 */
  liveFolder: string
  /** 工作仓库 = dsh 里这个项目的工作区目录 */
  workRepo: string
  downloadsDir: string
  checkCommand?: string
  publishCommand?: string
  gitConfigBaseline: string
  maxRunning: number
  /** 项目指令：所有分支静默读取并严格遵守（只存在登记里） */
  instructions?: string
  /** 不许动的文件 / 文件夹（用户在「上下文」里填）：分支写不进去，交付时也会自动还原 */
  protectedPaths?: string[]
  /** 新副本要带上的文件（用户在「项目指令」里填，相对项目文件夹，可以带 *）：项目的忽略规则挡在副本外面的本地配置，副本建好、建回来时各抄一次 */
  copyFiles?: string[]
  /** 新副本的准备命令（用户在「项目指令」里填）：副本建好、建回来以后，在这个分支自己的沙箱里跑一次。只有用户本人点保存才能改 */
  copySetup?: string
  /** 全力模式：每个分支升一档，难一点的活交付后自动请另一个分支审查 */
  fullPower?: boolean
  /** 项目目标：一句话，中控和每个分支都会看到。goalAt：什么时候定的（以前的版本没有记）。目标、指令、记忆只从 memory-bin.ts 的 change 改 */
  goal?: string
  goalAt?: string
  /** 中控想照用户的话改目标、没通过核对，说完那一轮也没跟他提：什么时候的事。界面在那一轮下面替它留一行字，目标改了就去掉 */
  goalUntold?: string
  /** 项目记忆：用户说过的要求、决定、踩过的坑，以后新开的分支也记得 */
  memory?: import('./orchestrate.js').MemoryNote[]
  memorySeq?: number
  /** 用户点“让中控整理”时发给中控的那条请求（消息编号、发给了哪个对话；of 是发的时候有几条，changed 是那一轮里已经删了、改了几条）；那一轮收场就划掉（见 memory-tidy.ts） */
  memoryTidy?: { id: string; session: string; of?: number; changed?: number }
  /** 上一次整理动了几条就到了一次的上限：界面照它写一句，还能接着点。没到上限的不记 */
  tidyMore?: number
  /** 中控先提议、等用户点“开始”的分支 */
  suggestions?: import('./orchestrate.js').Suggestion[]
  /** 归档之前用户自己就暂停了：恢复时别替他点“继续” */
  pausedBefore?: boolean
  /** 干活时先替你回的那几句（界面显示在你那条消息下面）；只留最近的 */
  quick?: Array<{ messageId: string; text: string; at: string }>
  /** 中控上次选的模型 */
  coordinatorModel?: { provider: string; model: string }
  /** 图标：界面里 PROJECT_ICONS 的编号，没有就是文件夹。这一项和下面五项只有用户在「项目设置」里能改（project-settings.ts） */
  icon?: string
  /** 图标的颜色：project-settings.ts 的 ICON_COLORS 里的一个，没有就是不上色 */
  iconColor?: string
  /** 中控的思考强度。没有、或现在的模型没有这一档，就用最低一档 */
  coordinatorEffort?: string
  /** 分支默认模型：没点名模型的新分支都用它，盖过「模型安排」；没写 reasoningEffort 的照样按难易选强度 */
  branchModel?: { provider: string; model: string; reasoningEffort?: string }
  /** 子 Agent 用的模型（kid-model.ts）。没有就是没选过，和派它的分支一样；没写 reasoningEffort 的用那个模型默认的一档 */
  kidModel?: { provider: string; model: string; reasoningEffort?: string }
  /** 同时最多几个 Agent 在干活（分支和它们派出去的子 Agent 一起算）。没有就是没选过，照 8 个算（capacity.ts 的 capOf）；选了 8 也记着，DSH 那边要照着改 */
  maxAgents?: number
  /** 让分支派子 Agent、又没说几个时最多派几个（kid-permit.ts 的 unsaidOf）。没有就是没选过，照 3 个算；也只有用户在「项目设置」里能改 */
  kidsUnsaid?: number
  /** 分支觉得活值得分开做时，不用他开口也能派子 Agent，最多还是上面那个数（kid-permit.ts）。没有就是关着，只听他的话；只有用户在「项目设置」里能开，没有给模型用的工具能改 */
  kidsFree?: boolean
  /** 关掉“干活时先马上回一句” */
  noQuick?: boolean
  /** 关掉“猜下一句”（suggest.ts）；没有就是开着 */
  noGuess?: boolean
  /** 在中控给他猜过的最近那几句（suggest.ts）。只用来比字，不给模型看 */
  guesses?: import('./suggest.js').Guess[]
  /** 他照灰字原样发出去的那几条（rpcId）：收不回来的、要他亲口定的，不能拿它当准（suggest.ts） */
  guessed?: string[]
  /** 中控对话里每一轮是谁叫醒的，给界面用：silent 是被拦下的空轮次（只有 DSH 自己的通知），不显示；from 是哪些分支的回报，how 是各自为什么来的。换了对话就作废，所以记着是哪个对话的 */
  turnNotes?: { session: string; silent: number[]; from: Record<string, string[]>; how?: Record<string, Record<string, string>> }
  /** 中控正在问用户的问题；答了、或用户说了别的，就清掉 */
  asking?: { at: number; items: AskItem[]; answered?: boolean; stale?: boolean }
  /** 中控问过的，最近几次 */
  asked?: AskRecord[]
  /** 用户点选项回答的那几条（rpcId）：选项是中控写的，不能当成用户的命令 */
  clicked?: string[]
  /** 用户从大页面里选了一段带进中控的那几条消息（rpcId），同分支的 noted：里面 > 开头的行是抄来的 */
  noted?: string[]
  /** 用户在中控里改过的消息 */
  edits?: MessageEdit[]
  /** 左栏里置顶。彼此的先后不记在这里：照 DSH 自己那张工作区清单（见 order.ts） */
  pinned?: boolean
  /** 归档：从「项目」列表收起来，分支都停下；随时能恢复 */
  archived?: boolean
  /** 正等用户点的确认卡片里，说的是整个项目的那几张：改指令和目标、中控要记成他定的（confirm.ts） */
  confirms?: ConfirmAsk[]
  /** 中控对话里过去了的确认卡片，最近几十张 */
  confirmed?: ConfirmDone[]
  /** 哪种卡片上一次了结是什么时候：在那之前说的话，不能再拿来摆一张一样的 */
  confirmedAt?: Partial<Record<ConfirmAct, number>>
  /** 已经当过授权用掉的用户原话（删除分支、改项目设置） */
  usedQuotes?: string[]
  /** 暂停：正在干活的都停下，也不开新的，直到点“继续” */
  paused?: boolean
  /** 分支告一段落时不在中间对话里说，只在右栏显示 */
  quiet?: boolean
  /** 系统通知怎么弹（notify.ts）；没有就是没设过：分支有动静就弹，中控说话不弹 */
  notify?: import('./notify.js').ProjectNotify
  /** 每个分支的预算上限，用户在「项目设置」的“使用情况”页选的；'none' 是他选了“无限制”；没有就用本包设置（budget.ts） */
  budgetTokens?: import('./budget.js').Budget
  /** 已经删掉的分支、删掉的中控对话一共用过多少 token：登记和对话都没了，不记这一笔，“一共用了多少”会越删越少 */
  usageGone?: { branches?: number; coordinator?: number; /** 上面两笔加在一起拆开的样子，写法同分支的 usageSplit */ split?: import('./spent.js').UsageSplit; /** 其中“猜下一句”用的 */ guess?: number }
  /** 中控的对话记录里没有的那几次一共用了多少（aside.ts）；删掉中控对话时并进上面那一笔 */
  coordinatorAside?: import('./spent.js').AsideSplit
  /** 磁盘清理：已经删掉的分支留下、还没清干净的写回包 */
  diskLeft?: DiskPackage[]
  /** 磁盘清理：用户删掉的分支，副本在哪、还没收走的。收它们凭的是这一笔，不是“登记里没有” */
  copiesLeft?: Array<{ path: string; name: string; branch?: string; session?: string }>
  /** 磁盘清理：上一次整个清一遍是什么时候（一天一遍） */
  diskSweptAt?: string
  /** 通气：分支说给中控、中控还没读到的（见 tell.ts） */
  tellWaiting?: TellWaiting[]
  /** 通气在中控对话里留下的那几行 */
  tellLog?: TellLine[]
  /** 分支之间的问话，一次一条，没了结的和最近了结的（asks.ts）。tellSpoke：他上一次在这个项目里亲手说话是什么时候，互相叫起的次数从那里数（没叫起过谁的不记） */
  tellAsks?: TellAsk[]
  tellSpoke?: string
  /** 用户移进这个项目的普通对话（只是挂在项目名下，对话本身不动，见 attach.ts）；seq 是发过的最大编号，拿掉的不重用 */
  attachedChats?: { seq: number; items: AttachedChat[] }
  /** 新建的项目，工作仓库还没备好（ready.ts）：at 是什么时候建的，failed 是上一次为什么没备成。备好了就拿掉 */
  setup?: { at: string; failed?: string }
  /** 还没备好时用户对中控说的话、换中控时要转过去的，原样一条条记着，进了对话记录就划掉（heard.ts） */
  heard?: import('./heard.js').Said[]
  /** 他每次叫停时的最后一句（消息编号）：界面在它下面写“已停止” */
  halts?: string[]
  /** 以前的中控对话（用错了模式、改不回来，换掉的），旧的在前：记录都在，那边再来的话转给现在的中控 */
  pastRooms?: Array<{ session: string; at: string }>
  /** 中控的对话开过张了，是哪个对话（service.openRoom）：以后打开不用再看 */
  opened?: string
  /** 新建项目后中控自己先看的那一遍（firstlook.ts）。只有从「项目」页新建的项目才有；有了就不会再看第二遍 */
  firstLook?: import('./firstlook.js').FirstLookRecord
  /** 各个分支往项目里写回的，一次一笔，旧的在前，只留最近的（landings.ts）：正在干的别的分支照它知道谁写回了什么 */
  landings?: Landing[]
  createdAt: string
}

/**
 * 一个分支的一版写进了项目（landings.ts）。seq 是先后的编号，一直往上加；by 是哪个分支（id），name、title 是当时叫什么（分支后来可能删掉）；
 * pkg、base、head 是哪一版；main 是写回后的主线在哪个提交（没同步成的是空的）；paths 只记前面的一些，total 是一共几个；shared 是它交付时写的“别的分支可能用到的”；
 * undone：又撤销了，是什么时候（同一套编号）。
 */
export interface Landing { seq: number; by: string; name: string; title: string; pkg: string; base: string; head: string; main: string; paths: string[]; total: number; shared?: string; undone?: number }
/** 一版改动删改了另一个分支先前写回的多少行：who 是那个分支的标题，带引号（收拾过，说给用户听的也用它），files 是头几个文件，total 是一共几个。 */
export interface Undid { by: string; who: string; lines: number; files: string[]; total: number }

/** 前面一个分支的样子：结论、交付说明的指纹（没有就是没交过），各份文档改到第几次；busy：已经说过它又没做完了。 */
export interface AheadMark { report?: string; summary?: string; docs: Record<string, number>; busy?: true }
/**
 * 通气（分支之间、分支和中控互相说自己的情况）里等着一个对话去读的一条。from 是说话的分支，没有就是中控说的；text 是说的话（收拾过，一行）。
 * overlap：不是谁说的，是插件告诉它“from 刚改了你也改过的文件”（branch-files.ts），这时 text 空着，scopes 是头几个文件、total 是一共几个。
 * offered：已经跟着哪一步交给它了（那条消息的编号、什么时候、交过几次），在它的对话记录里看到了才划掉。missed：那一步过去了，对话记录里没有，确定没读到；没有这一项的还说不准。
 * ask：本来是问它的，那时叫不起来，只留了这一句（asks.ts）：后来真去问它了，这一句就收回。
 */
export interface TellWaiting { id: string; at: string; text: string; from?: string; ask?: true; overlap?: true; scopes?: string[]; total?: number; offered?: { note: string; at: string; n: number; missed?: true } }
/**
 * 通气在一个对话里留下的一行（界面画成一行灰字）：text 是整句。out：这边说出去的；没有 out 的是这边真读到的，
 * key 记着说的是哪一句：他再说一模一样的，就认得出已经读过。who 是对方当时的名字，peer 是对方（分支 id，中控是空的）。
 * 说出去的那一行另记着 id（对方那边等着的那一条的编号）；没读到就没了的才记 fate：作废了，还是被自己更新的一句换掉了。读到了的、说不准的都不记。
 */
export interface TellLine { at: string; who: string; text: string; out?: true; peer?: string; key?: string; id?: string; fate?: TellFate }
/**
 * 一个分支问另一个分支的一句话（asks.ts）。from 问 to（分支 id），names 是当时右栏的标题；word 是照他哪句话问的（rpcId，或“中控 消息编号”），同一句话同一个分支只问一次。
 * step：sent 问出去了；read 它读到了、还没答；answered 有回答了（answer；bad 是没答成，answer 是原因）、还没送到；told 送到了；failed 作罢了。
 * asked、told：交给被问的、交回来问的那一边，各自最近的那一次。wakes：为它叫起过谁、什么时候。
 * said：用户那句原话，摆给被问的那边看，它照着才能接着传；before：他在那以前对问话那边说过的几句，只为看懂 said 指的是什么（“再试试”）；by：不是 from 自己问的，是这个分支照同一句话替它往下传的，回答照样送回 from。
 * again：正答着被用户插的话打断过一次，等它停稳了再请它答，只再请这一次；calm：先放着，回答来了也不叫问的那一边（他在那边按了停、叫不起来），等它下次开工一起给。
 */
export interface TellAsk { id: string; at: string; from: string; to: string; names: { from: string; to: string; by?: string }; text: string; word: string; said?: string; before?: string[]; by?: string; step: 'sent' | 'read' | 'answered' | 'told' | 'failed'; answer?: string; bad?: true; asked?: TellHand; told?: TellHand; wakes?: Array<{ at: string; who: 'to' | 'from' }>; again?: true; calm?: true }
/** 交出去的一次：是哪条提示（消息编号）、什么时候、第几次。alone：那一轮就是为它叫起来的，是第几轮。 */
export interface TellHand { note: string; at: string; n: number; alone?: true; turn?: number }
/** 说出去的一句没读到就没了：lapsed 作废了，replaced 被说话的人自己更新的一句换掉了。 */
export type TellFate = 'lapsed' | 'replaced'

/** 挂在项目下的一个普通对话。key 是给中控点名用的编号（对话-N），title 是挂上时它的名字，at 是什么时候挂上的。 */
export interface AttachedChat { key: string; sessionId: string; title: string; at: string }

/** 一个写回包留在磁盘上的东西：zip、解开的文件夹、写回时的备份，都从名字和 zip 的位置定出来。undoable：写回过、没撤销，它的备份还用得上 */
export interface DiskPackage { name: string; zipPath: string; undoable?: boolean }

export interface ThreadSummary {
  changes: string; reason: string; verify: string; risks: string
  /** 写给不看代码的人的一句话：写回以后项目里会有什么不同。加这一项之前交的没有 */
  plain?: string
  /** 改了哪些别的分支可能用到的：名字、参数、返回值、文件位置、约定。没有就没填 */
  shared?: string
}

export interface PackageChange { path: string; type: 'A' | 'M' | 'D'; oldBlob?: string; newBlob?: string; added?: number; removed?: number; binary?: boolean }

export interface ThreadPackage {
  name: string; zipPath: string; base: string; head: string; paths: string[]
  /** 出包时由本包从 git 算出的完整改动清单（写回前用它核对包有没有被改过、给用户看改了什么） */
  changes?: PackageChange[]
  /** 改到了任务书说好的目录外面的文件 */
  outOfScope?: string[]
  /** 出这个包时交的那句“写回以后会有什么不同”：写回前给用户看 */
  plain?: string
  /** 这一版不是分支交的：写回时项目里有别的改动，插件自己合进来以后重新出的，分支没有再验证过 */
  mergedIn?: true
  /** 合好的这一版请分支照着核对过没有（landings.ts 的 recheck），一版只请一次：asked 请了；done 它核对完了，没有再改 */
  mergeCheck?: 'asked' | 'done'
  /** 出这个包时交的“别的分支可能用到的” */
  shared?: string
  /** 这一版删改了别的分支先前写回的（landings.ts 的 undid）；没有就没有这一项 */
  undid?: Undid[]
  /** 写回被拒以后，插件已经替这个包自己合过一次（成没成都算）：一个包只试一次 */
  mergeTried?: true
  /** 写回以后记下的新基线（工作仓库里的一个提交）：这个包的改动从此算项目的一部分 */
  landed?: string
  /** 写回又撤销了，还没把这些改动重新算成“没写回的” */
  undone?: boolean
  /**
   * 这一版只是用户从分支交的那一版里挑出来的一部分（写回前在界面上去掉了几个文件）。
   * 这时 head 不在分支上：它是“起点 + 挑出来的那些改动”造出来的一个提交，所以这一版就是那个提交的整包，检查、写回、核对、撤销都照平常的走。
   * whole 是分支交的那一版停在哪；left 是没挑的那些，还留在分支里；join 是“副本认得 head”的那个提交（内容和 whole 一样），写回以后先合它，没挑的才算出包以后又做的活。
   */
  pickedFrom?: { whole: string; join: string; left: PackageChange[] }
  /**
   * 这一版是插件替它出的“剩下的那一版”：只写回了用户挑的一部分以后，把当时没挑的出成的（Delivery.packRest）。
   * 它一出来，先写进去的那一部分就不能在界面上撤销了（和“写回以后又交了新的一版”是同一条规矩）：写回前的确认里说一次。
   */
  rest?: true
  /**
   * 这一版是插件合出来的（mergedIn），它顶掉的那一版是用户挑过、还没写的：他去掉的勾没有带过来，这一版里又是全部文件。
   * 跟着“插件合好了”那句话说一次；他重新挑过就不再记。
   */
  pickLost?: true
  /** 他点了“不写回”：这一版不摆着等他了，文件还在分支里（unwritten.ts）。换了一版、写回或撤销以后就不算了 */
  declined?: true
}

/** 用户改过的一条消息。DSH 的对话记录只能往后加，改后的是另外送进去的一条；界面把原来那条画成改后的样子。 */
export interface MessageEdit {
  /** 原来那条在对话里的编号 */
  id: string
  /** 现在的样子 */
  text: string
  /** 以前各版的样子，从最早那版排起 */
  before: string[]
  /** 每改一次送进去的那条（和 before 一样多）：最后一条算数，前面的和原来那条都作废 */
  sent: Array<{ rpc: string; id?: string }>
}
/** 问过用户的一次：答了的记着答案，和那条回答在对话里的编号（界面把它画成“问题 + 你选的”）。kids：是插件问的（和 pendingQuestion 的 kids 是同一个意思）。 */
export interface AskRecord { at: number; items: AskItem[]; answers?: string[]; messageId?: string; kids?: true }
/**
 * 插件替分支问用户“派不派帮手”的一张卡片（kid-permit.ts）。点选项点出来的字平时不算他的命令，只有记在这里的这一张例外，而且只管派几个帮手。
 * at 和 asked 里那一次是同一个；word 是问的他哪句话（消息编号，改过的是原来那条的），want 是那句话要几个（unsaid：他没说几个，是当时项目里定的那个数）；over：要的比放得下的多才问的。
 * picks 是每个选项点了派几个，没有 count 的是“上限调高了”，再看一次放不放得下。
 * answer 是他答的那条（rpcId），how 是点的还是打字答的，count 是让派几个（0 是不派）；还没答的都没有。
 */
export interface KidCard { at: number; word: string; want: number; unsaid?: true; over?: true; picks: Array<{ label: string; count?: number }>; answer?: string; how?: 'click' | 'typed'; count?: number }
/** 要用户点了卡片才办的事（confirm-acts.ts）。 */
export type ConfirmAct = 'delete' | 'direct' | 'budget' | 'writeback' | 'undo' | 'relax' | 'settings' | 'remember'
/** 看板、清单上怎么说这张卡片。 */
export const CONFIRM_LABEL: Record<ConfirmAct, string> = { delete: '删不删它', direct: '它要不要直接改项目', budget: '要不要改它的预算', writeback: '要不要把它写回项目', undo: '要不要撤销它的写回', relax: '能不能给它放宽一条规矩', settings: '要不要改项目指令和目标', remember: '有一句话要不要记成他定的' }
/**
 * 点了“办”以后照着办的内容，也是卡片上写出来的内容：写的和办的只有这一份，模型另外带的不在里面，就办不成。
 * budget：own 是单独定成多少（没有就是改回跟着项目），before 是摆出来时的上限（null 是没有上限），add 是加多少；办以后是多少不存：跟着项目的，项目那边会变，画的时候、办的时候都现算；rules、path 是不用守的那几条、放开的那个文件；
 * settings：加一条、去掉一条项目指令，或者换一个目标（goal，was 是换之前的），一张卡片只写一样；note：记进记忆的那一句和它的详情；rest 是只记了一截时他那一整句，也写在卡片上；quote 是跟着存下来、只给他自己看的原话；wrote 是模型自己写的那一句，不记，只拿来比和旧的哪一条像。
 */
export interface ConfirmDoes {
  budget?: { own?: number; add?: number; before: number | null }
  rules?: string[]
  path?: string
  settings?: { add?: string; remove?: string; goal?: string; was?: string }
  note?: { text: string; detail?: string; rest?: string; quote?: string; wrote?: string }
}
/**
 * 一张还摆着的确认卡片（confirm.ts）。说的是哪个分支的事，就记在那个分支上；项目的事（改指令和目标、中控记的记忆）记在项目上。id 是这张卡片的编号，点的是哪张只认它。
 * title、version、resolved 是摆出来时分支的样子，对不上了就作废（只是改了名的，换一张重摆）；proof 是凭的那句原话（核对给的编号；没有凭原话、插件替分支问的是空的）；
 * said 是他最近对这个分支说的一句，卡片上写着好认，relayed 是在中控说、转给它的。
 */
export interface ConfirmAsk { id: string; act: ConfirmAct; at: string; title?: string; version?: string; resolved?: true; proof: string; quote: string; does?: ConfirmDoes; said?: { text: string; at?: string; relayed?: true } }
/** 卡片上写的一条：label 是它是什么（去掉、加上、文件……）。 */
export interface ConfirmLine { label?: string; text: string }
/** 过去了的一张，界面在摆出它的那一轮下面画：问了什么、他点了哪个（作废的没有这几项），line 是一行灰字的结果；note 是还没告诉模型的那句。 */
export interface ConfirmDone { id: string; at: string; question?: string; lines?: ConfirmLine[]; answer?: string; line?: string; note?: string }
/** 问用户的一个问题。 */
export interface AskItem { question: string; header?: string; options: Array<{ label: string; description?: string }>; multi?: boolean }

/**
 * 一个副本准备到哪了，见 prepare.ts。dir 是那个副本的文件夹的编号：和现在的文件夹对不上，说明副本是新建的、建回来的，这一笔说的是以前那个，要从头准备。
 */
export interface CopyPrepRecord {
  dir: string
  /**
   * files：本地文件还没带完；setup：准备命令起了、结果还没记下（只在真要起进程的那一下才记，停在这里说明 DSH 中途被关掉了）；done：准备完了
   */
  step: 'files' | 'setup' | 'done'
  /** files：正要往副本里写的那几个（写到一半 DSH 被关掉，下次先把半个的清掉） */
  writing?: string[]
  /** 准备命令在这个文件夹里起过几次：被打断的再起一次，一共最多两次 */
  starts?: number
  /** setup：命令起之前，副本里 git 就不认识的那些（不是它留下的） */
  seen?: string[]
  /** setup：命令是什么时候起的（毫秒）。那以后分支的对话里有没有走过的步子，照它对 */
  at?: number
  /** setup：命令已经停下了，这是到时候要告诉分支的话（可以是空的）；只差把它改过的文件改回去。没有这一项的 setup 是被打断的 */
  said?: string
  /** 准备命令被打断以后没核对过的 git 管的文件（那以后分支已经干过活，分不清是谁改的）：包里还改着它们就不出；和主线一样了就划掉 */
  unsure?: string[]
  /** 准备命令留下、忽略规则没挡着的东西（git 报的样子，文件夹以 / 结尾）：进不了写回包 */
  left?: string[]
  /** 留下的多到记不下：包里一有新增的文件就不出 */
  leftMany?: boolean
  /** done：还没让分支看到的话。它的对话里有了这个编号的消息才划掉 */
  note?: { id: string; text: string }
}

/**
 * 派出去的一个帮手：id 是它的对话编号，name 是分支认得的名字。result：它做完了，分支却没读到的那份结果；told：已经告诉过分支的那条消息的编号，在分支的对话里看到了才划掉。
 * wait：它被只有用户能办的事拦住，停在那里等他（kid-blocked.ts），叫回来了就没有这一项；waits：这件活里已经这样等过几次。
 * left：没做完就停了的，做到哪了。
 * 断了又叫回来的（kid-back.ts）：backs 是这件活里叫回来过几次，since 是最近一次什么时候叫的（那以前送到的结果是上一次的），auto：那次是插件自己叫的；over：用户叫停了它，或者那件活到此为止了，不再叫回来。
 */
export interface KidOut { id: string; name: string; result?: string; told?: string; wait?: KidWaiting; waits?: number; left?: KidLeft; backs?: number; since?: number; auto?: true; over?: true }
/**
 * 一个没做完就停了的帮手做到哪了（kid-status.ts 的 leftOf 照它的对话记录看的）：why 是为什么停的，固定几种里的一种；effort 是干了多久、走了几步，没有这一项就是它的记录没读到；
 * files 是用写文件的工具写过的，more 是没列出来的还有几个；last 是最后在做什么。
 * back：断得不怪它，能叫回来接着做（kid-back.ts）：now 是临时的毛病（DSH 关了、断网、限流、对方出错），插件自己就能叫；ask 是别的（预算用完了），由分支定。没有这一项就是不叫。
 */
export interface KidLeft { why: 'stopped' | 'spun' | 'error' | 'full' | 'refused' | 'waited' | 'quit' | 'done' | 'odd'; effort?: string; files?: string[]; more?: number; last?: string; back?: 'now' | 'ask' }
/** 收场时最后跑的那条命令是失败的、还没了结的一个帮手（kid-results.ts）：call 是那次调用的编号，at 是它什么时候收场的；back：为它退回过一次交付。 */
export interface KidFailed { id: string; name: string; call: string; command: string; code?: number; at: number; back?: true }
/**
 * 一个帮手在等用户办什么：reason 是固定那几种里的一种；note 是它自己写的一两句；about 是分支派它时写的那几个字；
 * card 是问他的那张卡片（asked 里那一次的 at）；failed：他点过了，它那会儿却没能接着做，卡片要再摆一次（full 是项目里同时干活的满了）；
 * missed：上一次叫它，DSH 说它的对话读不到。紧接着再叫一次还是这样，才当它真的回不来了。
 */
export interface KidWaiting { reason: string; note: string; about: string; card?: number; failed?: 'full' | 'other'; missed?: true }
/**
 * 用户中途改了要求，分支带给一个帮手的一句（kid-tell.ts）。call 是分支哪一次带的；said 是出自他哪条消息，quote 是核对过的原话，whole 是那条消息的全文（quote 就是全文时没有），about 是分支补的；
 * offered 是跟着哪条插件提示交给它的，read：在它的对话记录里看到了；missed 是哪条提示告诉过分支它没看到。
 */
export interface KidWord { call: string; kid: string; name: string; at: number; said: string; quote: string; whole?: string; about?: string; offered?: string; read?: true; missed?: string }

/**
 * 分支交给用户看的一样东西（shown.ts）。kind：file 是一个文件（path 是绝对路径），text 是一份文档（docs.ts；0.2.38 以前是没有文件的长文字，照样当文档打开），url 是分支这一轮最后看的那个网页（插件自己记的，title 只是域名）。
 * url 只给界面：不进给模型看的东西，不进日志。shot 是它看网页时工具交回的最后一张截图（DSH 存的附件的引用，图不另存），卡片上的小画面用；换到别的网站、还没有新截图时是 null：位置留着，不放上一个网站的画面。
 * messageId 是交出它的那条消息。text 的正文不在这里，在它自己的文件夹里（papers.ts）：call 是写它的那一次工具调用的编号，文件夹还没有、或者没了，去对话记录里它的参数里找；head 只有以前的文字卡片才有：开头一小段，画缩略图用。
 */
export interface ShownRecord { id: string; kind: 'file' | 'text' | 'url'; title: string; at: string; path?: string; url?: string; shot?: ImageBlock['attachment'] | null; messageId?: string; call?: string; head?: string; raw?: true; filed?: true; /** 交的文件另存的那一份在哪（shown.ts 的 givenRoot 里）；太大、放满了的没有 */ kept?: string }

export interface ThreadRecord {
  id: string
  projectId: string
  sessionId?: string
  /** 换过中控以后，老分支在 DSH 那边还算哪个中控对话派出去的（service.roomOf）；就是现在的中控就没有 */
  room?: string
  name: string
  title: string
  goal: string
  writeScopes: string[]
  /** 难度：决定用哪个模型、多大思考强度 */
  level?: import('./orchestrate.js').Level
  /** change = 改代码并交付；research = 只调查、交结论 */
  kind?: 'change' | 'research'
  /** 任务书的其余部分：背景、相关文件、验收 */
  brief?: import('./orchestrate.js').Brief
  /** 要等哪几个分支先完成（分支 id） */
  after?: string[]
  /** after 里哪几个是插件自己排的（两边写了同一个文件），不是中控照用户的话排的：前面那个停着、出错、点了不写回时，这几个不再等（orchestrate.ts 的 waitingFor） */
  afterAuto?: string[]
  /** 模型是用户亲自选的：不再自动升档 */
  modelByUser?: boolean
  /** 没交付就停下了：early = 自己停的，user = 用户让停的；再开口就清掉 */
  stopped?: 'early' | 'user'
  /**
   * 这一轮停下时，做出来的东西只是交给用户看的卡片（cards-only.ts）：算做完，不算停在半路。new 是这一轮刚交的，same 是早先就交过的；no 是看过了、不是。
   * 再开一轮就清掉，停下时重新看。
   */
  cardsOnly?: 'new' | 'same' | 'no'
  /** 交过的那一版，改动后来全撤了，已经作废（unwritten.ts）：不欠交付，停下来不算停在半路。又交了、又有结论了就划掉 */
  withdrawn?: true
  /** 停下时最后说的话 */
  lastWords?: string
  /** 没交付就要停下时，插件自己让它接着做过几次（只催一次）。用户或中控又对它说话、它交付了，就清零 */
  stopCarryOns?: number
  /** 自己接着做记的账：出错后过一会儿自己再试；DSH 重启后把做到一半的接上 */
  pickUp?: import('./pickup.js').PickUp
  /** 派出去、它还没读到结果的帮手（kid-results.ts）。它停下、DSH 退出时帮手跟着没了：下次开工照这个告诉它 */
  kidsOut?: KidOut[]
  /** 它的帮手里，最后跑的那条命令失败了、还没了结的，一个帮手一条（kid-results.ts）：分支自己跑成了、说清楚了，交付时划掉 */
  kidsFailed?: KidFailed[]
  /** 正派着的这一批帮手（对话编号）各自做完没有，只给对话下面那几行进度用（kid-progress.ts）；这一批完了就没有这一项 */
  kidsNow?: Record<string, boolean>
  /** 用户中途改了要求，它带给帮手的那几句（kid-tell.ts）：帮手收了场、说清楚了就划掉 */
  kidWords?: KidWord[]
  /** 用户在中控说的、插件核对过的原话：这个分支的命令都是从这些话来的 */
  orders?: Array<{ quote: string; messageId: string; at: string; /** 那条消息里他自己的话，整条（service.ts 的 UserOrder） */ whole?: string; /** 转来的时候，这已经不是他最近说的那条了 */ old?: true }>
  /** 用户随任务给的图片和文件（DSH 附件的引用，原样带给分支） */
  attachments?: Array<Record<string, unknown>>
  /** 审查哪个分支（只看不改，不能转成改代码） */
  reviewOf?: string
  /** 插件最后一次给它设的模型：和现在用的不一样，说明是用户在输入框里换的 */
  modelApplied?: string
  /** 用户点选项回答的那几条消息（rpcId）：选项是分支写的，不能当“直接改”之类的授权 */
  clicked?: string[]
  /** 用户看改动时提的意见（插件替他合成一条消息送进来）、从大页面里选了一段带进来的那几条（rpcId）：里面 > 开头的行是抄来的，不是他的话（consent.ts 的 clausesOf） */
  noted?: string[]
  /** 在这个分支里给他猜过的、照原样发的，同项目的 guesses、guessed */
  guesses?: import('./suggest.js').Guess[]
  guessed?: string[]
  /** 用户点过“撤销写回”、关掉“直接改项目”，或“要不要直接改项目”的卡片没办成的时间：在那之前说的“直接改”不再算数 */
  directRevokedAt?: number
  /** 说它的哪种卡片上一次了结是什么时候（confirm.ts）：在那之前说的话，不能再拿来摆一张一样的 */
  confirmedAt?: Partial<Record<ConfirmAct, number>>
  /** 以前叫过的名字，和换掉它的时间，最近几个：卡片上写着，好认是哪一个 */
  called?: Array<{ title: string; at: string }>
  /** 他让这个分支派帮手的话，到这个时间为止（交付了、标成已完成了、他叫停了）：在那之前说的不再算数，要派得他再说（kid-permit.ts） */
  kidsEndedAt?: number
  /** 插件替它问过的“派不派帮手”，最近几张 */
  kidCards?: KidCard[]
  /** 正等用户点的确认卡片里，说的是它的那几张（confirm.ts） */
  confirms?: ConfirmAsk[]
  /** 它自己的对话里过去了的确认卡片 */
  confirmed?: ConfirmDone[]
  /** 正在最新代码上重做：旧包还在，但要等新的交付 */
  redo?: boolean
  /** 由提议变来的：提议列出来的时间（界面据此把它显示在提议的那一轮对话下面） */
  origin?: string
  /** 检查命令连续没通过几次 */
  checkFailures?: number
  /** 交付时逐条核对的结果 */
  checks?: import('./orchestrate.js').CheckItem[]
  /** 审查它的那个分支（分支 id） */
  reviewedBy?: string
  /** 审查按条交上来的结果（记在审查的那个分支上） */
  reviewResult?: import('./orchestrate.js').ReviewResult
  /** 审查查出要改的，插件自动交给它改过几轮：只有一轮，之后的审查再查出问题也不自动交；写回以后又交了新的一版，再请人审查时重新算 */
  reviewFixRounds?: number
  /** 审过的那一版已经写回，手上是之后新交的：全力模式还要再审一次，那一轮也重新给（reviewed.ts 的 nextRound）。请人审查时划掉 */
  reviewAgain?: true
  /** 审查看的是哪一版，开审查那一刻记下的（记在审查的那个分支上，reviewed.ts） */
  reviewed?: import('./reviewed.js').ReviewedVersion
  /** 审查查出、交给它改的那几处，和它交付时的交代（reviewed.ts） */
  reviewFixes?: import('./reviewed.js').ReviewFixes
  /** 交付前最后跑的那条命令是失败的：call 是那次调用的编号，退回过一次；explained = 后来在风险里说明过，放行了 */
  lastCommandFailed?: { call: string; explained?: true }
  /** 只调查的分支交上来的结论 */
  report?: string
  worktreePath?: string
  branch?: string
  baseCommit?: string
  /** 副本里已经合进来的最新主线：和现在的主线一样，说明基线是最新的 */
  basedOn?: string
  /** 写回、撤销之后等着换过去的新基线（下次开工或交付前先合进副本）；main 是它包含的主线 */
  toMerge?: Array<{ commit: string; main: string }>
  /** 上面那种提交，插件替它造过的最近几十个：里面只有它交过的和项目里的内容。副本停到了它们上面，不算分支又做了什么（Delivery.beyondDelivered） */
  madeBases?: string[]
  /** 正在把副本换到新基线：换之前在哪个提交上。还在，说明没换完 */
  moving?: string
  /**
   * 写回被拒以后，插件自己把项目里的新改动合进了副本，还没照这个样子出成包：pkg 是被拒的那一版，before 是合之前副本在哪，head 是合出来的提交；
   * basedOn、unseen 是合之前登记里记的，放回去时一起改回。出了新包（谁出的都算）就划掉；还在的时候，不是分支自己交付的包都要标 mergedIn。
   * handed：合进来以后它自己用过副本了（开过工、交付过、合过主线），或者放不回去了。从此这个记号只用来标包：不能再接着上次做，更不能把副本放回去
   */
  mergedAhead?: { pkg: string; before: string; head: string; basedOn?: string; unseen?: Array<{ type: string; path: string }>; handed?: true }
  /** 不是它开工的时候（点写回时、写回后在后台换基线时）把副本放回原样，放之前存下的那一份提交：还没告诉它，下次开工时和平时一样告诉它去哪里取 */
  savedAside?: string
  /** 用户事先交代的“做完以后”：做完时带着它叫醒中控。没有就不叫，用户在右栏自己看 */
  followUp?: string
  /** 交代了 followUp 以后，它做完了什么（packaged / reported / written-back；几个分支交代同一句的，全做完才叫中控） */
  followUpDone?: string
  /** 提问之前手上那一版的状态：答完放回去，“写回到项目”“撤销写回”才不会没了 */
  askedFrom?: ThreadStatus
  /** 名字是照用户第一句话自动起的，没人改过 */
  titleAuto?: boolean
  /** 用户在这个分支里改过的消息 */
  edits?: MessageEdit[]
  /** 退回：能退回去的几个点，一个点是用户某条消息之前副本的样子（最多 20 个；副本换基线、写回或撤销写回以后就都不算了） */
  rewindPoints?: import('./rewind.js').RewindPoint[]
  /** 退回：存样子的格子轮着用，这是到现在一共用过几格 */
  rewindSeq?: number
  /** 退回：正在把副本里的文件换成 to 的样子，换之前的样子存在 from。还在，说明没换完，要照 from 放回去 */
  rewinding?: { from: string; to: string }
  /** 退回：最近一次退回 */
  rewound?: import('./rewind.js').Rewound
  /** 退回：等着写回的那一版最近一次被收回的时间。在那之前开的审查审的是收回的那一版，交上来的结果作废 */
  rewindVoided?: string
  /** 写回以后，用户已经接着聊别的了：底部那行收走 */
  movedOn?: boolean
  /** 问过用户的问题和回答，它自己的对话里用卡片显示 */
  asked?: AskRecord[]
  /** 交给用户看的东西，在它的对话里是一张张卡片（shown.ts）：旧的在前，最多 40 条 */
  shown?: ShownRecord[]
  /** 副本换到新基线时，项目里变了、还没告诉分支的文件 */
  unseen?: Array<{ type: string; path: string }>
  /** 轮到用户的事发生时，用户没在看这个分支：哪一种事、什么时候；told 是已经弹过系统通知。用户打开这个分支、或这件事过去了，就清掉 */
  unread?: { kind: string; at: string; told?: boolean }
  /** 通气：别的分支、中控说给它、它还没读到的（见 tell.ts）。存这三项都不经过 updateThread：不算它有了新动静，右栏的顺序不变 */
  tellWaiting?: TellWaiting[]
  /** 通气在这个分支对话里留下的那几行 */
  tellLog?: TellLine[]
  /**
   * 排在它前面的各个分支（分支 id）是什么样子（ahead.ts）：start 是它开工时，told 是上次告诉它时；note 是最近说的那一条提示，marks 是说的时候的样子，第几次说，read 是在它的对话里看到了。
   * 存它不经过 updateThread
   */
  ahead?: { start: Record<string, AheadMark>; told: Record<string, AheadMark>; note?: { id: string; marks: Record<string, AheadMark>; n: number; read?: true } }
  /**
   * 别的分支写回的，告诉过它没有（landings.ts，编号见 Landing）：start 是它开工时到了哪一号，told 是说到了哪一号；note 是最近说的那一条提示，第几次说，看到了就划掉。
   * 存它不经过 updateThread
   */
  landings?: { start: number; told: number; note?: { id: string; upTo: number; n: number } }
  /** 交付前因为别的分支写回的退回过它（landings.ts 的 hold）：ids 是为哪几次写回退的，一次写回只为它退一回；step 是退回的时候走到第几步；open：退了还没交成，再交就放行 */
  heldBack?: { ids: number[]; step: number; open?: true }
  /** 这个分支（和它的子 Agent）用工具改过、还没写进项目的文件，相对副本、用 / 分隔，最多 200 个（branch-files.ts）。写回以后划掉；记它不经过 updateThread */
  touched?: string[]
  /** 和哪个分支为哪个文件互相说过了，一项是“分支 id 空格 小写的路径”；两边都记着才算说过。写回以后划掉，再撞上就再说 */
  tellPeers?: string[]
  repositoryRoot?: string
  provider: string
  model: string
  /** off / low / high / max，或模型自己的思考强度编号 */
  reasoningEffort: string
  /** 用户在右栏给这个分支换过模型：分支下一步开始时套用 */
  modelChanged?: boolean
  /** 用户本人授权：做完直接改项目文件夹，不出写回包、不给命令 */
  direct?: boolean
  /** direct mode paused because the package deletes files: the user must confirm before it writes */
  directPaused?: boolean
  /** message ids of the user's own words already spent as an authorization (one use each) */
  quick?: Array<{ messageId: string; text: string; at: string }>
  usedQuotes?: string[]
  /** status before it was marked resolved (e.g. written-back) */
  resolvedFrom?: ThreadStatus
  /** 用户本人在这个分支对话框里授权的例外（只对这个分支有效） */
  /** whole：在卡片上点过的，只管和 rule 一字不差的那一条；没有它的是以前登记的，写了半句也算 */
  overrides?: Array<{ rule: string; quote: string; at: string; messageId?: string; path?: string; whole?: true }>
  status: ThreadStatus
  summary?: ThreadSummary
  package?: ThreadPackage
  /** 磁盘清理：以前出过、可能还在磁盘上的包（手上这一版在 package 里，不在这里） */
  diskPackages?: DiskPackage[]
  /** 这个分支的副本准备到哪了（带上本地文件、跑准备命令）。没有这一笔：项目没设置这两项，或者副本是设置之前就有的 */
  copyPrep?: CopyPrepRecord
  /** 插件带进副本的本地文件（项目里本来就有、被忽略规则挡着的）和带进来时的内容指纹：不该进写回包，换了名字、换了地方也认得出 */
  copyBrought?: Array<{ path: string; blob?: string }>
  /**
   * 磁盘清理（disk.ts）：这个分支的副本现在不能用。已完成的分支副本被收走了（改动都在它的 git 分支里），或者正在建回来、还没核对过。
   * 有这一笔的时候，原来的位置上就算有个文件夹也不作数（可能不完整）：要用先建回来，核对过和 git 分支一个样，这一笔才划掉。
   * head：记这一笔时它的 git 分支停在哪个提交；建回来时分支不在这里了，记一行日志。空的：没收走，只是不经过“重新启用”就不再是已完成的了，
   * 副本歇着的时候可能已经不完整，还没看过；看过是完整的就划掉，没提交的改动照旧在里面。没有这一笔：副本一直在原处，和以前一模一样
   */
  copyAway?: { head: string }
  /** 用户把它标成已完成时，没交付的改动存没存下：写给用户看的一句，界面上“已完成”那一行的灰字（service.keepAtDone）。再标一次重算，重新启用时划掉。 */
  doneNote?: string
  pendingQuestion?: { question: string; options: string[]; at?: number; items?: AskItem[]; answered?: boolean; /** 问完以后用户改了前面的话：它再问，就换成新的 */ stale?: boolean; /** 是插件问的（派不派帮手、有帮手停着等他办事），不是分支问的 */ kids?: true }
  /** 0.2.27 以前记的预算。现在不写了；一个分支的上限是多少只问 budget.ts 的 budgetOf */
  budgetTokens?: number
  /** 用户给这一个分支单独定的上限，比项目的多、少都行：改项目的上限不动它 */
  budgetOwn?: number
  /** 标成已完成时的上限：以后改项目的上限，不动已完成的 */
  budgetSettled?: import('./budget.js').Budget
  /** 一共用了多少：自己的对话，加上它派出去的帮手（怎么加只在 spent.ts） */
  usedTokens: number
  /** 上面这个数里，帮手用掉的那一份 */
  kidTokens?: number
  /** 还没走的帮手（对话编号）各自已经算进去多少；走一个划一个，都走了就没有这一项 */
  kidsCounted?: Record<string, number>
  /** 总数拆开的样子：多少是重读前文、多少是新的、哪天用了多少。own 是它自己的对话，kids 是帮手；aside、kidsAside 是它们各自不在对话记录里的那几次（aside.ts）。和总数写在同一次保存里（只在 spent.ts） */
  usageSplit?: import('./spent.js').WholeSplit
  /** 预算用到八成时已经提醒过它收尾：记着是哪一份预算，追加以后到了新的八成再提醒 */
  budgetNearNoted?: number
  failure?: string
  createdAt: string
  updatedAt: string
}

export const STATUS_LABEL: Record<ThreadStatus, string> = {
  queued: '排队中',
  starting: '启动中',
  working: '干活中',
  'waiting-user': '在等你',
  packaging: '出包中',
  packaged: '包已出（等你写回）',
  conflict: '有冲突',
  'written-back': '已写回',
  reported: '有结论了',
  resolved: '已完成',
  failed: '失败',
}

/** Statuses that no longer hold a claim on directories (overlap check). */
export const SETTLED_STATUSES: readonly ThreadStatus[] = ['written-back', 'reported', 'resolved', 'failed']

export interface ThreadsConfig {
  defaultProvider: string
  defaultModel: string
  defaultReasoningEffort: ReasoningEffort
  budgetTokens: number
  maxRunning: number
  downloadsDir: string
  /** 阶段 3 起为 true：每个分支在自己的 worktree 副本里干活 */
  isolation: boolean
  /** 出包前检查命令的超时（分钟），默认 15 */
  checkTimeoutMinutes?: number
  /** 工作仓库根目录；留空 = %LOCALAPPDATA%\tercet-dsh-work（第一次启动时可在初始设置里改） */
  workRoot?: string
}

// ---- Host service slices (only what this package uses) ----

export interface HostSession {
  id: string
  /** parentSession、origin：DSH 记在对话开头、以后不变的“上级是哪个对话、它是什么”；普通对话没有 */
  header: { cwd?: string; parentSession?: string; origin?: string }
}

export interface HostAgent {
  id: string
  session: HostSession
  status?: string
  ctx: unknown
}

export type ContentBlock = { type: 'text'; text: string }
/** 交给模型的一张图：图存在 DSH 那里（attachments），这里只有它给的凭据，原样带回去 */
export interface ImageBlock { type: 'image'; attachment: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string } & Record<string, unknown> }

export interface ToolExec {
  agent?: HostAgent
  signal: AbortSignal
  callId: string
  name: string
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render: (args: any, value: any) => Array<ContentBlock | ImageBlock> }
  timeoutMs?: number
  execute: (args: any, exec: ToolExec) => Promise<unknown>
}

export interface SandboxExecutionPolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId?: string
}

export interface SubprocessOutputReader { readFrom(fromByte: number): { text: string; lossy: boolean } }

export interface SubprocessHandle {
  collected: { stdout?: SubprocessOutputReader; stderr?: SubprocessOutputReader }
  done: Promise<{ exitCode: number | null; signal: string | null }>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export interface KvTable<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  update(key: string, fn: (current: V) => V): Promise<V>
}

export interface HostContext {
  provide(name: string, value: unknown): () => void
  effect(fn: () => () => unknown): void
  on(event: string, listener: (...args: any[]) => unknown, options?: unknown): () => void
  get(name: string): any
  tools: { register(definition: ToolDefinition, options?: { when?: () => boolean }): () => void }
  storageDomain: { open(spec: unknown): Promise<{ table(name: string): KvTable<any>; close(): Promise<void> }> }
  subprocess: {
    resolveExecutable(command: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string>
    spawn(spec: unknown): SubprocessHandle
  }
  sandbox: { confine(argv: readonly string[], policy: SandboxExecutionPolicy, signal?: AbortSignal): Promise<{ argv: string[] }> }
  sandboxPolicy: { resolve(request: { session?: HostSession }): SandboxExecutionPolicy }
  agents: { get(id: string): HostAgent | undefined; list?(): Iterable<HostAgent> }
  sessions: { get(id: string): HostSession | undefined }
  /** 工作区的文件夹用 util.ts 的 foldersOf 读，不要直接读 path（DSH 0.4 起没有了） */
  workspaceRegistry: HostWorkspaces & {
    list(): HostWorkspace[]
    resolveByPath(path: string): Promise<{ id: string; title?: string } | undefined>
  }
  subagents: {
    startActivation(spec: Record<string, unknown>): Promise<{ childId: string; name: string; result: Promise<unknown>; dispose(): Promise<void> }>
    sendMessage(sender: HostAgent, targetId: string, content: ContentBlock[], options: { signal: AbortSignal }): Promise<string>
    prompt(request: { requestId: string; childSessionId: string; delivery: 'queue' | 'steer'; content: ContentBlock[] }, signal: AbortSignal): Promise<unknown>
    interrupt?(targetSessionId: string, authority: unknown): void
    capacityOf?(caller: HostAgent): { running: number; limit: number }
    namesOf?(agent: HostAgent): { self: string }
    readonly maxActiveSubagents?: number
    /** 这个 Agent 在它那棵树里叫什么（branch-1、branch-1/agent-1） */
    namesOf?(agent: HostAgent): { self: string }
  }
  threads: import('./service.js').ThreadsService
}
