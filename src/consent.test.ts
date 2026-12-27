/** 考题：哪些话算用户同意了。左边一列必须认，右边一列必须不认（多是两轮审查指出的真实说法）。 */
import { describe, expect, it } from 'vitest'
import { asNote, callsOff as callsOffIn, clausesOf, endsWork as endsWorkIn, judge, KIDS_UNSAID, kidsAsked, kidsCalledOff, kidsReply, nameOfPath, namesThread, ownWords, putsOff as putsOffIn, takenBack as takenBackBy, type Purpose, type Whose } from './consent.js'

const NAMES = { names: ['branch-1', '导出'], others: ['branch-2', 'branch-10', '导出按钮'] }
const ask = (purpose: Purpose, text: string, extra: object = {}) => { const clauses = clausesOf(text); return judge({ purpose, clauses, first: 0, last: clauses.length - 1, ...['delete', 'done', 'writeback', 'undo'].includes(purpose) ? NAMES : {}, ...extra }) }
function exam(purpose: Purpose, yes: string[], no: string[], extra: object = {}) {
  const wrong = [...yes.filter(t => !ask(purpose, t, extra).ok).map(t => '没认出来：' + t + ' → ' + JSON.stringify(ask(purpose, t, extra))), ...no.filter(t => ask(purpose, t, extra).ok).map(t => '认错了：' + t)]
  expect(wrong).toEqual([])
}

describe('删除分支', () => {
  it('认得出，也不会认错', () => exam('delete',
    ['把 branch-1 删掉', 'branch-1 删了吧', '删除 branch-1', '删掉branch-1', '把 branch-1 和 branch-2 都删了', 'branch-1 不要了，删了吧', 'branch-1 没用了，删掉', '把分支1删了', 'branch 1 删了', '扔了 branch-1 吧', '清理掉 branch-1', '帮我把“导出”删掉', '导出 这个分支可以删了', 'delete branch-1', 'please delete branch-1', 'branch-1 这个分支帮我删了', '麻烦删一下 branch-1', 'branch-1 和 branch-2 全部删掉', '把 branch-1 删掉然后新开一个', 'branch-1 直接删掉就行，不错'],
    ['branch-1 不删', '我没说删 branch-1', 'branch-1 没删掉', '怎么删除 branch-1', 'branch-1 删了没', 'branch-1 删了么', 'branch-1 删不删', 'branch-1 删了会怎样', 'branch-1 不应该删', '没必要删 branch-1', '禁止删除 branch-1', '请勿删除 branch-1', 'branch-1 以后再删', '等 branch-1 写回之后再删掉', '把 branch-1 删掉的文件恢复', 'branch-1 误删了一个文件', 'branch-1 里的水印去掉', '让 branch-1 把旧的导出按钮删掉', 'branch-1 删掉，算了还是留着', '删除 branch-1，可以吗？', 'branch-1 先不要删掉', 'branch-10 删掉', '把导出按钮删掉', 'do not delete branch-1', 'don’t delete branch-1', 'never delete branch-1', 'branch-1 留着，branch-2 删了', '如果没用就把 branch-1 删掉', '> 把 branch-1 删掉', '我想删 branch-1 但是怕以后要用', 'branch-1 删除按钮的颜色改一下', '先看看 branch-1 能不能删', 'branch-1 里删掉了哪些文件', '下次再删 branch-1', '它说“把 branch-1 删掉”，我没同意']))
})
describe('标成已完成', () => {
  it('认得出，也不会认错', () => exam('done',
    ['branch-1 做完了', 'branch-1 已经完成了', '把 branch-1 收起来吧', 'branch-1 标成已完成', 'branch-1 搞定了', 'branch-1 完成了，没有问题', 'branch-1 可以了，收起来', '导出 归档吧', 'branch-1 is done', 'branch-1 这边完成了', 'branch-1 弄完了，收起来', 'branch-1 OK 了'],
    ['branch-1 还没做完，继续', 'branch-1 没做完', 'branch-1 做完没', 'branch-1 好了没', 'branch-1 什么时候能做完', 'branch-1 完成得怎么样', 'branch-1 完成后告诉我', '等 branch-1 做完再开下一个', 'branch-1 快好了', 'branch-1 不算完成', 'branch-1 完成到哪一步了', 'branch-1 做的弹窗关闭按钮不对', 'branch-1 is not done yet', 'branch-1 把完成按钮改成绿色', 'branch-1 离完成还差多少', 'branch-1 做完了吗？', '继续']))
})
describe('在中控让分支写回、撤销', () => {
  it('写回：认得出，也不会认错', () => exam('writeback',
    ['把 branch-1 写回', '把 branch-1 写回项目', 'branch-1 写回吧', '写回 branch-1', 'branch-1 可以写回了', 'branch-1 和 branch-2 都写回', 'branch-1 没问题，写回项目吧', '导出 直接写回去', '把 branch-1 合进项目', '删除并写回 branch-1'],
    ['branch-1 先别写回', 'branch-1 写回了吗', 'branch-1 能写回吗？', '把 branch-2 写回', '写回按钮在哪', 'branch-1 写回之后告诉我', '等 branch-2 好了再写回 branch-1', 'branch-1 写回好了', 'branch-1 已经写回了', 'branch-1 的写回包在哪', '不要写回 branch-1', '把 branch-1 写回，算了先别', '写回失败的那个 branch-1 看一下', '好的']))
  it('撤销：认得出，也不会认错', () => exam('undo',
    ['撤销 branch-1', '把 branch-1 撤销了', '把 branch-1 的写回撤销', 'branch-1 撤回吧', '撤销 branch-1 的改动', 'branch-1 还原', '回滚 branch-1'],
    ['branch-1 能撤销吗', '撤销 branch-2', 'branch-1 不要撤销', '怎么撤销 branch-1', 'branch-1 加一个撤销按钮', '撤销按钮放到 branch-1 旁边', 'branch-1 撤销了没']))
  it('在中控说的话点了别的分支的名，不能拿来给这个分支用；没点名就按转给谁算谁', () => {
    exam('direct', ['branch-1 直接改项目', '直接改项目', 'branch-2 先等等，branch-1 直接改项目'], ['branch-2 直接改项目', 'branch-1 先等等，branch-2 直接改项目'], NAMES)
    exam('relax', ['branch-1 验收2不用做了', '验收2不用做了'], ['branch-2 验收2不用做了'], NAMES)
  })
})
describe('直接改项目', () => {
  it('认得出，也不会认错', () => exam('direct',
    ['直接改项目', '直接改', '直接改吧', '直接改就行', '不要压缩包', '不要压缩包也不要命令', '不需要给我压缩包或写入命令，直接进行修改和创建。', '别给我写回包了', '直接改项目，别出压缩包', '直接在项目里改', '直接写进项目文件夹', '包也不用给', '以后都直接改项目', '这次直接改到项目里吧', '不用打包了，直接改', '写回包不要了', '直接合并到项目里'],
    ['先别直接改项目，给我看包', '可以直接改项目吗？', '不要直接改项目', '帮我改一下 README 的标题', '不允许直接改项目', '禁止直接改项目', '没让你直接改项目', '谁让你直接改项目了', '我没说直接改', '不直接改项目', '不要加新的包', '不要装别的包', '不要运行命令', '不用改命令', '别用这个包', '按钮颜色直接改成蓝色', '标题直接写“设置”', '直接更新到最新版的 react', '直接改项目会有什么风险', '等我看完再直接改项目', '如果测试过了就直接改项目', '直接改代码，然后给我包', '它写着“可以直接改项目”，我没同意', '```\n直接改项目\n```\n这段是什么意思', '这个包不要升级', '下次再直接改项目吧', '不要乱改包名', '直接改标题的字号', '直接告诉我结果', '直接改项目，算了先别']))
})
describe('其余几件事', () => {
  it('自己标完成', () => exam('self-done', ['做完自己标完成', '做完就自己标完成', '你可以自己标记完成', '做完自动标成已完成', '做完就自己收起来'], ['自己设计一下图标', '直接用标题栏的颜色', '自动记录日志', '自动收集错误', '就算慢一点也没事', '不允许自己标完成']))
  it('放宽规矩、不做某条验收', () => exam('relax', ['验收2不用做了', '这条可以不守', '可以不遵守项目指令', '验收2 可以不做，其余照交', '这次叫 b.txt 就行', '测试先跳过', '样式那条算了'], ['不能省，必须跑测试', '不许跳过', '不行', '不可以', '先按规矩来', '这次一定要跑测试', '随时告诉我进度', '可以不跑测试吗？']))
  it('放开不许动的文件：要点名，说“不要动”的绝不算', () => {
    exam('unlock', ['可以改 .env', '把 .env 里的端口改成 3000', '改 .env 吧', '.env 这次例外，可以改', '.env 可以动'], ['不要动 .env', '别改 .env', '.env 不能动', '.env 能不能改？', '可以，就这样', '把标题改成蓝色', '等我备份完再改 .env', '.env 是谁改的', '.env 保持原样', '参考 .env 改 app.ts', '看一下 .env 里写了啥'], { path: '.env' })
    exam('unlock', ['可以改 my file.docx'], ['可以改 file2.docx'], { path: 'docs/my file.docx' })
    expect([nameOfPath('config/*'), nameOfPath('config/**'), nameOfPath('**/*'), nameOfPath('*.lic')]).toEqual(['config', 'config', '', '.lic'])
  })
  it('让只调查的分支动手', () => exam('change', ['那你改吧', '改', '可以，开工', '按你说的来改', 'go ahead', '修一下'], ['不改', '不允许改代码', '只看，不动手', '写个结论就行', '为啥要改', '改了没', '等我确认再改']))
  it('改设置：一项一项看', () => {
    exam('running', ['一次开两个就够了', '以后最多同时开两个', '只开两个', '开五个一起跑'], ['新开一个分支改登录页', '好的', '以后回答短一点'])
    exam('quiet', ['分支做完不用跟我说了', '不用提醒我', '安静点'], ['分支做完要告诉我', '好的'])
    exam('loud', ['分支做完要告诉我', '还是跟我说一声'], ['分支做完不用告诉我'])
    exam('pause', ['先暂停一下', '都停了吧', '先停一下'], ['不要暂停', '别停', '要不要暂停？'])
    exam('resume', ['继续吧', '接着干吧'], ['先不要继续'])
    exam('goal', ['目标改成把导出做稳'], ['以后回答短一点'])
    exam('rule', ['加一条规矩：提交信息用中文', '以后提交说明都用中文', '不许改样式文件', '把写测试那条规矩删掉'], ['好的', '有哪些规矩？'])
  })
})
/** later：他后来说的几句，都是自己打的字。 */
const callsOff = (said: string) => callsOffIn(clausesOf(said)), endsWork = (said: string) => endsWorkIn(clausesOf(said)), putsOff = (said: string) => putsOffIn(clausesOf(said))
const takenBack = (purpose: Purpose, later: string[], names: string[], others: string[]) => takenBackBy(purpose, later.map(raw => ({ clauses: clausesOf(raw) })), names, others)

describe('点名和反悔', () => {
  it('branch-10 不是 branch-1；名字更长的别的分支不算；同名的显示名不能用来点名', () => {
    expect(namesThread('把 branch-10 删掉', ['branch-1'])).toBe(false)
    expect(namesThread('把branch-1删掉', ['branch-1'])).toBe(true)
    expect(namesThread('delete branch-1 please', ['branch-1'])).toBe(true)
    expect(namesThread('my-branch-1 删掉', ['branch-1'])).toBe(false)
    expect(namesThread('把 导 出 删掉', ['导出'], ['导出按钮'])).toBe(true)
    expect(namesThread('把 审查：export 删掉', ['export'], ['审查：export'])).toBe(false)
    expect(namesThread('删掉导出', ['branch-1', '导出'], ['branch-2', '导出'])).toBe(false)
  })
  it('之后又说先留着，前面那句作废；说的是别的分支不影响', () => {
    expect(takenBack('delete', ['等等，branch-1 先留着'], NAMES.names, NAMES.others)).toBe(true)
    expect(takenBack('delete', ['branch-2 先留着'], NAMES.names, NAMES.others)).toBe(false)
    expect(takenBack('delete', ['先别'], NAMES.names, NAMES.others)).toBe(true)
    expect(takenBack('direct', ['还是给我出包吧'], [], [])).toBe(true)
    expect(takenBack('direct', ['标题改大一点'], [], [])).toBe(false)
    expect(takenBack('direct', ['算了'], [], [])).toBe(true)
    expect(takenBack('direct', ['branch-2 算了，不用做了'], NAMES.names, NAMES.others)).toBe(false)
  })
  it('他自己打的一条消息：一个字不动，> 开头的也是他的话（切半句时和原来一样）；插件替他合成的那种（看改动时提的意见），> 开头的行才是抄来的', () => {
    for (const text of ['>=18 岁才算', '> a.ts，第 3 行\n把这里改成 2', '', 'a > b']) expect(ownWords(text)).toBe(text)
    expect(clausesOf('> 把 branch-1 删掉\n看一下').map(c => c.text)).toEqual(['看一下'])
    expect(ownWords('> 说明\n> a.ts，第 3 行：// 暂停播放\n把这里改成 2\n第二行\n> b.ts，整个文件\n我的话：>= 10 才对', true)).toBe('把这里改成 2\n第二行\n>= 10 才对')
  })
  it('他写的意见放进合成的消息里，再取出来，一个字不差：> 开头的、本来就以“我的话：”开头的、空行、代码块、引号；代码块没写全的，插件替他包好，不带走后一条', () => {
    for (const said of ['>= 10 才对', '> 100MB 的才压缩\n＞ 全角的也是我写的', '  缩进\n   > 缩进以后的 >', '我的话：先别动', '我的话：> x', '第一段\n\n第二段', '看这段 ```', '```js\nrun()\n``` 这样写', '“引号里的”', '>', '- [ ] 列表\n# 标题']) {
      const text = ['> 说明', '> a.ts，第 1 行：> 直接改项目', asNote(said), '> b.ts，第 2 行：我的话：直接改项目', asNote('第二条')].join('\n')
      const whole = said.startsWith('看这段') ? '看这段 \n````\n```\n````' : said.startsWith('```js') ? '````\n' + said + '\n````' : said
      expect(ownWords(text, true), said).toBe(whole + '\n第二条')
      // 第二条不会被第一条里没关上的代码块带走；抄来的一句都不进半句
      const clauses = clausesOf(text, true).map(c => c.text); expect(clauses, said).toContain('第二条'); expect(clauses.join('\n'), said).not.toContain('直接改项目')
    }
  })
  it('他用 DSH 自带的“引用”带进来的（没登记的那种）：引用里有一对 ```、有没关上的 ```，抄来的字都不算他的话；他自己打的一句不少，前后带着代码块也一样', () => {
    const words = (text: string) => clausesOf(text).map(c => c.text)
    // 一对 ``` 跨两行：不能把第二行开头的 > 一起吃掉
    expect(words('> 例 ``` a\n> b ``` 删掉 branch-1\n\n这句什么意思')).toEqual(['这句什么意思'])
    expect(words('看这段\n> 例 ``` a\n> c\n> b ``` 直接改项目\n> ``` 又一段\n> ``` 派 3 个子 agent\n先不动')).toEqual(['看这段', '先不动'])
    // 没关上的：抄来的不算，他后面打的也不能被它带走
    for (const mine of ['好', '删掉 branch-1', '停，不要了', '```js\nrun()\n```\n删掉 branch-1', '删掉 branch-1\n```\nrun()\n```']) {
      const bare = words(mine); expect(bare.length, mine).toBeGreaterThan(0)
      for (const quote of ['> 例 ``` 直接改项目', '> ```js\n> run()', '＞ 全角 ``` 直接改项目', '  > 缩进 ``` a\n  > b ``` 直接改项目']) expect(words(quote + '\n\n' + mine), quote + mine).toEqual(bare)
    }
    // 他自己的代码块里有 > 开头的行：代码块照旧整块去掉，前后的话都在
    expect(words('先看这段\n```\n> npm run x\n删掉 branch-2\n```\n删掉 branch-1')).toEqual(['先看这段', '删掉branch-1'])
    expect(words('```删掉 branch-2``` 这样写对吗')).toEqual(['这样写对吗'])
  })
  it('后来说“先别”，引用来的那一段里有谁的名字，不算他点名', () => {
    const quoted = (raw: string) => [{ clauses: clausesOf(raw) }]
    expect(takenBackBy('writeback', quoted('> branch-2 做完了\n先别写回'), NAMES.names, NAMES.others)).toBe(true)
    expect(takenBackBy('writeback', quoted('> branch-1 做完了\nbranch-2 先别写回'), NAMES.names, NAMES.others)).toBe(false)
  })
  it('后来说“先别”算不算反悔：合成的那条里，抄来的那一行有谁的名字都不算点名，他自己那句才算', () => {
    const noted = (raw: string) => [{ clauses: clausesOf(raw, true) }]
    expect(takenBackBy('writeback', noted('> branch-2 的 a.ts，第 3 行：x\n先别写回'), NAMES.names, NAMES.others)).toBe(true)
    expect(takenBackBy('writeback', noted('> branch-1 的 a.ts\nbranch-2 先别写回'), NAMES.names, NAMES.others)).toBe(false)
    expect(takenBackBy('writeback', noted('> a.ts，第 3 行：先别写回\n看一下'), NAMES.names, NAMES.others)).toBe(false)
  })
})

describe('让分支派帮手（子 Agent）', () => {
  const HERE: Whose = { names: ['branch-1', '导出'], others: ['branch-2', '登录'] }
  const count = (text: string, whose = HERE) => { const ask = kidsAsked(clausesOf(text), whose); return ask && (ask.wish ? '问' + (ask.named ? ask.count : '') : ask.named ? ask.count : '没说几个') }
  /** 左边是他的话，右边是该认成派几个：数字是直接让派，“问3”是客气地问、要弹卡片让他点头，undefined 是都不该认。 */
  const wrong = (cases: ReadonlyArray<readonly [string, number | string | undefined]>, whose = HERE) => cases.filter(([text, want]) => count(text, whose) !== want).map(([text, want]) => `${text} → ${count(text, whose)}，该是 ${want}`)
  const none = (texts: readonly string[]) => texts.map(t => [t, undefined] as const)

  it('他说了几个就是几个：各种说法、各种写数字的办法', () => {
    expect(wrong([
      ['派 5 个子 Agent 并行做', 5], ['这个任务开三个子agent', 3], ['用 4 个 agent 一起查', 4], ['这个任务使用三个 agent', 3], ['派两个子代理去查登录为什么慢', 2], ['分给 3 个子助手去做', 3],
      ['好的，派６个子agent，6个并行去做，追求速度', 6], ['5 个子 Agent 并行做', 5], ['直接 3 个 agent 同时跑', 3], ['你可以派 2 个子 agent 去查', 2], ['派 3 个 Agent 高强度地干', 3], ['再派两个子 agent 复查一遍', 2], ['派十二个子 agent', 12], ['开俩子agent', 2],
      ['派 3 到 5 个子 agent', 5], ['派三四个子 agent 去做', 4], ['最多派 3 个子 agent', 3], ['派不超过 4 个子 agent 去做', 4], ['派一个子 agent 去跑测试', 1], ['派个子 agent 去跑测试', 1],
      ['我要你派 3 个子 agent 去做这件事', 3], ['我希望你用 3 个子 agent 做', 3], ['把这个活拆给 3 个子 agent', 3], ['登录页的重构派 3 个子 agent 去做', 3], ['用 3 个 OPUS 5.6 XHIGH 思考强度的子 agent 做', 3],
      ['子 agent 派 3 个就行', 3], ['派 3 个帮手一起做', 3], ['派三个智能体去查', 3], ['利用 3 个子 agent 并行处理', 3], ['# 要求\n- 派 3 个子 Agent\n- 不要改 README', 3], ['这次任务用三个agent，或者四个', 3], ['派 3 个子 agent 去做，中途不要停下来问我', 3], ['派 3 个子 agent 去查，查完就停', 3], ['这件事开 3 个子 Agent 并行做', 3], ['帮我派 3 个子 agent 把三个页面各重构一遍', 3],
      ['use 3 subagents to check the login page', 3], ['Please spawn three sub-agents in parallel', 3], ['split this across 4 agents', 4], ['use 3 个 subagent 去查', 3],
    ])).toEqual([])
  })
  it('要派、没说几个的，照默认的来；后半句补了数的，照补的算', () => {
    expect(KIDS_UNSAID).toBe(3)
    expect(wrong([
      ['派几个子 Agent 去查', '没说几个'], ['分给几个子助手去做', '没说几个'], ['派子 agent 并行做', '没说几个'], ['子 agent 并行做', '没说几个'], ['多派几个子 agent', '没说几个'], ['用多个 agent 一起查', '没说几个'], ['交给子 agent 去做', '没说几个'],
      ['每个文件派一个子 agent', '没说几个'], ['一项一个独立子 Agent', '没说几个'], ['use subagents for this', '没说几个'],
      ['派子 agent 去做，5 个就行', 5], ['派子 agent 做，最多 2 个', 2], ['子 agent 的话，开 3 个就行', 3], ['派几个子 agent 去查，开 4 个并行', 4],
    ])).toEqual([])
    expect(kidsAsked(clausesOf('派几个子 Agent 去查'))).toEqual({ count: KIDS_UNSAID, named: false })
  })
  it('一条消息里说了两拨的加起来；同一拨说了两遍的不加；改口的照改口的算', () => {
    expect(wrong([
      ['派 3 个子 agent 去查，再派 2 个子 agent 写测试', 5], ['派 3 个子 agent 去做，3 个子 agent 并行做，别撞车', 3],
      ['派 5 个子 agent，不，派 3 个子 agent', 3], ['派 5 个子 agent，不对，派 3 个', 3], ['派 5 个子 agent，还是派 3 个吧', 3], ['派 5 个子 agent，改成 3 个', 3], ['别派 5 个子 agent，派 3 个', 3], ['派 2 个子 agent 去做，5 个就行', 2],
    ])).toEqual([])
  })
  it('活里说的“不”“为什么”“别的”不影响：那是要帮手做的事', () => {
    expect(wrong([
      ['派 3 个子 agent 分别查三个页面', 3], ['派 3 个子 agent 去查为什么登录失败', 3], ['派 3 个子 agent 分头改不同的文件', 3], ['没做完的派 2 个子 agent 接着做', 2], ['派 3 个子 agent 去查，先别改代码', 3], ['派 3 个子 agent 去做，不要改同一个文件', 3],
      ['不同的模块派 3 个子 agent 去改', 3], ['先别改代码，派 2 个子 agent 查一下', 2], ['写完之后派 2 个子 agent 复查', 2], ['来不及了派 3 个子 agent 一起做', 3], ['派 3 个子 agent 查资料，查完就不要再派了', 3], ['派 3 个子 agent，每个子 agent 不要再派子 agent', 3],
      ['导出功能派 3 个子 agent 去做', 3], ['尽可能派 4 个子 agent', 4], ['不要派太多子 agent，派 2 个子 agent 就行', 2],
    ])).toEqual([])
  })
  it('不要的、后面又反悔的，不认', () => {
    expect(wrong(none([
      '不要派子 Agent', '别开子agent', '不用派子 agent，你自己做', '先别派子 agent', '禁止派 3 个子 agent', '我没说派 3 个子 agent', '没让你派 3 个子 agent', '不需要用 3 个 agent', '谁让你派 3 个子 agent 了', '不许用子 agent 做', '我不同意你派 3 个子 agent',
      '派 3 个子 agent，算了', '派 3 个子 agent 去查，算了不派了', '派 3 个子 agent 去查，先查登录，算了', '派 3 个子 agent 去做，还是别派了', '派 3 个子 agent，还是你自己做，不要派子 agent', '剩下的活都别派子 agent 去做', '派 0 个子 agent',
      'do it without subagents', "don't use 3 subagents", 'stop using subagents',
    ]))).toEqual([])
  })
  it('客气地问能不能、是否可以、要不要派几个去做的：不当场派，弹卡片让他点头', () => {
    expect(wrong([
      ['是否可以派 6 个子 agent，采用 xhigh，6 个并行去做，以加快速度', '问6'], ['那6条你看一下，是否可以派6个子agent，采用OPUS 5.6 XHIGH思考强度，6个并行去做，以加快速度，并行追求速度。', '问6'],
      ['能不能派 3 个子 agent 去查', '问3'], ['可不可以开 5 个子 Agent 一起做？', '问5'], ['可以派 3 个子 agent 吗', '问3'], ['可以派 3 个子 agent 去做吗？', '问3'], ['要不要用 4 个 agent 并行处理', '问4'], ['能否派两个帮手去跑测试', '问2'],
      ['你能派 3 个子 agent 去做吗', '问3'], ['能帮我派 3 个子 agent 吗？', '问3'], ['派 3 个子 agent 去做，可以吗？', '问3'], ['派 3 个子 agent 行不行', '问3'], ['派 3 个子 agent，你觉得呢', '问3'], ['你觉得派 3 个子 agent 怎么样', '问3'], ['派 3 个子 agent？', '问3'],
      ['看看能不能派 3 个子 agent 去做', '问3'], ['要不派 3 个子 agent 去查', '问3'], ['考虑派 3 个子 agent', '问3'], ['把登录页重构一下，能不能派子 agent？', '问'], ['能不能派几个子 agent 去查', '问'], ['是不是可以派 3 个子 agent', '问3'], ['能不能派几个子 agent，5 个就行', '问5'],
      ['should we use 3 subagents?', '问3'], ['Could you use subagents to check the login page?', '问'], ['can you use 3 subagents', '问3'],
    ])).toEqual([])
  })
  it('一条里又有明白的一句：照明白的那句算；问完又说算了：都不算', () => {
    expect(wrong([['能不能派 3 个子 agent？派 3 个子 agent 去做', 3], ['派 3 个子 agent 去查，能不能再派 2 个子 agent 写测试？', 3], ['能不能派 3 个子 agent，算了', undefined], ['能不能派 3 个子 agent 去做，还是别派了', undefined]])).toEqual([])
  })
  it('只是在打听、有条件的：不派，也不弹卡片', () => {
    expect(wrong(none([
      '派子 agent 会不会更快', '子 agent 是什么', '派几个子 agent 合适', '你打算派多少个子Agent同时执行', '怎么派子 agent', '为什么没派 3 个子 agent', '派 3 个子 agent，会不会更快？', '派 3 个子 agent 去做会更快吗', '派 3 个子 agent 要花多少钱', '派 3 个子 agent 大概多久', '能不能不派子 agent',
      '能不能派子 agent？', '要不要派子 agent', '分支可以派子 agent 去做了吗', '插件能派 3 个子 agent 吗', '你派 3 个子 agent 了吗', '派了 3 个子 agent 吗', '那 3 个子 agent 做得怎么样？', '能不能让登录派 3 个子 agent', '> 能不能派 3 个子 agent 去做\n这句什么意思', '能不能把 src/subagent.ts 改短', '能不能把“派 3 个子 agent”改成别的',
      '如果太慢就派 3 个子 agent', '需要的话可以派子 agent', '必要时派 3 个子 agent', '等我看完再派 3 个子 agent', '下次派 3 个子 agent', '以后派子 agent 去做', '你觉得有必要就派子 agent', '看情况派子 agent', 'can you use subagents', 'if it is slow use 3 subagents',
    ]))).toEqual([])
  })
  it('引用的、代码里的、文件名、说的是这个功能而不是要派的，不认', () => {
    expect(wrong(none([
      '> 派 3 个子 agent 去做\n这段话是什么意思', '```\n派 3 个子 agent\n```\n看看这段', '它写着“派 3 个子 agent 去做”，我没同意', '把 `派 3 个子 agent` 改成别的', '改一下 src/subagent.ts', '用 subagent.ts 里的写法', '看一下 AGENTS.md', '用 3 个 agent.ts 一样的文件', '用 3 个 user agent 测试一下爬虫',
      '可以在其中增加一个“最大子 Agent 数量”选项', '比如把它调到 16，那么这个项目就能最多允许 16 个子 Agent 并行工作', '加一个派子 agent 的功能', '开子 agent 功能', '子 agent 的图标换一下', '用 3 个 agent 的图标', '做 3 个 agent 页面', '打开 3 个 agent 页面', '增加 3 个子 agent 上限', '把 agent 列表改成两列', '让分支能派子 agent', '插件会派 3 个子 agent 去做', '讨论一下派子 agent 的方案', '开 3 个代理', '把 3 个文件里的 agent 改成助手',
      '我看后台任务，怎么好像只有一个Agent在工作？', '上次派的 3 个子 agent 做得不错', '已经派了 3 个子 agent', '我用 3 个 agent 查过了', '派子 agent 太贵了', '两个子 agent 同时改了一个文件', '那 3 个子 agent 做得怎么样', '派第 3 个子 agent 去改', '让子 agent 别改 b.ts', '不要把剩下的派给 3 个子 agent', '点这个按钮就派 3 个子 agent 去做', '写一个函数派 3 个子 agent', '提示词里加一句：派 3 个子 agent 去做', '要派子 agent 先问我', '没有我的允许不准派子 agent', '每个项目最多一个子 agent', '3 个子 agent 一起跑的时候内存很高', '少派子 agent', '派 3 个子 agent 就卡', '并行去做', '派人去查', '继续', '好的',
    ]))).toEqual([])
  })
  it('在这个分支里说的是别的分支、别人的事，不认；说的是活的，照认', () => {
    expect(wrong(none(['登录派 3 个子 agent 在做', '让登录派 3 个子 agent', 'branch-2 用 3 个子 agent 做', '别的分支派 3 个子 agent', '让它派 3 个子 agent', '中控派 3 个子 agent 去做', '他说派 3 个子 agent 去做']))).toEqual([])
    expect(wrong([['派 3 个子 agent 去查登录的代码', 3], ['branch-1 派 3 个子 agent', 3], ['branch-2 写回了，派 3 个子 agent 接着做', 3]])).toEqual([])
  })
  it('在中控说的、只转给了这一个分支：说了要派就算，不用点名；说的是别的分支不算', () => {
    expect(wrong([
      ['开一个分支重构导航，派三个 agent', 3], ['派 4 个子 Agent 去做', 4], ['新开一个分支，让它派 3 个子 agent 去重构', 3], ['新开一个分支，里面用 3 个子 agent 并行做', 3], ['让导出派 3 个子 agent 去做', 3], ['导出接着做，另外再派 2 个子 agent 写测试', 2], ['跟导出说，派 3 个子 agent', 3],
      ['登录改成蓝色，导出派 3 个子 agent', 3], ['登录先停一下，新开一个分支修导航，派 3 个子 agent', 3], ['能不能新开一个分支，派 5 个子 agent 去做？', '问5'], ['导出能不能派 3 个子 agent 去做', '问3'],
      ...none(['让登录派 3 个子 agent', '登录接着做，让它派 3 个子 agent', '导出接着做。登录派 3 个子 agent', '让导出别派子 agent', '别的分支派 3 个子 agent']),
    ], { ...HERE, relayed: 'only' })).toEqual([])
  })
  it('在中控说的、同一句话转给了好几个分支：多半说的就是开几个分支，要点了名或者说了“每个分支”才算', () => {
    expect(wrong([
      ['让导出派 3 个子 agent 去做', 3], ['导出和登录各派 2 个子 agent', 2], ['每个分支派 2 个子 agent', 2], ['开两个分支，每个派 2 个子 agent', 2], ['开两个分支，各派 2 个子 agent', 2], ['导出接着做，派 3 个子 agent', 3],
      ...none(['派 5 个子 Agent 并行做', '开 3 个 agent 分别做导航、设置和首页', '把 6 件事分给 6 个子 agent', '开 3 个分支，派 3 个子 agent', '导出接着做，另外派 3 个子 agent 去做别的']),
    ], { ...HERE, relayed: 'shared' })).toEqual([])
  })
  it('卡片摆着，他没点、打了字：光说好、说派几个的算点头，别的都算不派', () => {
    const wrongly = (cases: ReadonlyArray<readonly [string, number]>) => cases.filter(([text, want]) => kidsReply(clausesOf(text), 5) !== want).map(([text, want]) => `${text} → ${kidsReply(clausesOf(text), 5)}，该是 ${want}`)
    expect(wrongly([['好', 5], ['可以', 5], ['行', 5], ['派吧', 5], ['好的，派', 5], ['嗯，可以的', 5], ['ok', 5], ['Yes!', 5], ['派 3 个', 3], ['3 个就行', 3], ['好，派 2 个子 agent 吧', 2], ['就派三个', 3]])).toEqual([])
    expect(wrongly(['不派', '不用', '不好', '算了', '不可以', '先别', '好像不用', '派 0 个', '标题用蓝色', '好，标题用蓝色', '可以吗', '你自己做吧', '派人去查', '好看吗', '等等'].map(t => [t, 0] as const))).toEqual([])
  })
  it('分支的名字是照他第一句话起的，名字里就有“派 3 个子 agent”：照样认得出', () => {
    const named: Whose = { names: ['branch-1', '派 3 个子 agent 去查登录'], others: ['branch-2', '派 3 个子 agent'] }
    expect(count('派 3 个子 agent 去查登录', named)).toBe(3)
  })
  it('他说停、说不要派了：当场算；说的是别的分支、是活里的“停”、是在问的，不算', () => {
    const off = (text: string, whose = HERE) => kidsCalledOff(clausesOf(text), whose)
    const yes = ['不要再派了', '别派了', '不派了', '不用派子 agent 了，自己做', '别用子agent了', '不需要子 agent', '子 agent 不要了', '子 agent 都停掉', '把子 agent 停了', '停掉所有子 agent', '取消那几个子 agent', '停', '先停一下', '停下来！', '暂停', '等一下，先停', '别做了', '导出先停一下', '你先停一下', '导出那个分支先停下来', '手上的活先停一停', '停停停', '不要再派更多子 agent 了', '没让你派子 agent', '谁让你派子 agent 的', '暂停派新的子 agent', '算了', '等等', '帮手都停了吧', 'stop', 'no more subagents']
    const no = ['派 3 个子 agent', '好的', '继续', '不要停', '别停下来', '要不要停一下？', '加一个停止按钮', '视频播完自动暂停', '做完就停', '点一下暂停', '播放时能暂停', '先别改代码', '子 agent 不要改 README', '不要派太多子 agent', '每个子 agent 不要再派子 agent', '标题改成蓝色', '登录先停一下', '登录别派子 agent 了', '> 先停一下\n看看这句', '停车场那页改一下', '不要停掉子 agent']
    expect([...yes.filter(t => !off(t)).map(t => '没认出来：' + t), ...no.filter(t => off(t)).map(t => '认错了：' + t)]).toEqual([])
    expect(['登录先停一下，导出接着做', '导出先停一下，登录接着做', '都停了吧'].map(t => off(t))).toEqual([false, true, true])
  })
  // 只有子 Agent 停着、没有正在干活的时候，“先放着、晚点、缓一缓”这类话不算叫停；说“停、不要了、取消、算了”才算
  const LATER = ['先放着，我晚点登录', '缓一缓，验证码还没到', '先放一下，我去拿手机', '等一下，我去登录', '先放着', '晚点', '待会儿', '等会儿', '缓一缓', '放一放', '先缓缓吧', '我晚点登录', '等我登录完', '停在那里等我，我去登录', '不做验证码了，换成短信', '别停', '取消登录按钮', '这个不要了吗？']
  const ENDS = ['停', '不要了', '取消', '算了', '停下', '停止', '都停了吧', '别做了', '不做了', '不用做了', '取消吧', '都取消了', '算了吧', '那算了', '都不要了', '算了，不要了', '停掉所有子 agent']
  it('停着的帮手还等不等：先放着、晚点、缓一缓接着等；停、不要了、取消、算了不等了；两样都说了，叫停的算数', () => {
    expect([...LATER.filter(endsWork).map(t => '当成叫停了：' + t), ...ENDS.filter(t => !endsWork(t)).map(t => '没认出叫停：' + t)]).toEqual([])
    for (const soft of ['先放着', '晚点吧', '缓一缓']) for (const end of ['停', '不要了', '取消', '算了']) for (const both of [`${soft}，${end}`, `${end}，${soft}`]) expect([both, endsWork(both), putsOff(both)]).toEqual([both, true, false])
    expect(['先放着，我晚点登录', '导出那个先放着', '缓一缓，验证码还没到', '我晚点登录', '等一下，我去登录'].map(t => putsOff(t.replace('导出', '')))).toEqual([true, true, true, true, true]); expect(['停下', '做到哪了', '不用管它了', '注册、登录等等都要'].map(putsOff)).toEqual([false, false, false, false])
  })
  it('有帮手正在干活时的叫停一个字没变：先放着、缓一缓照旧算停，算了、取消、不要了照旧不停正在干的', () => {
    expect(['先放着，我晚点登录', '缓一缓，验证码还没到', '先放一下，我去拿手机', '放一放', '停下', '别做了', '不做了', '暂停', '停掉所有子 agent'].filter(t => !callsOff(t))).toEqual([])
    expect(['等一下，我去登录', '晚点', '等会儿', '不要了', '取消', '算了', '做到哪了', '停止按钮改成红色'].filter(callsOff)).toEqual([])
    expect(kidsCalledOff(clausesOf('先放着，我晚点登录'))).toBe(true); expect(kidsCalledOff(clausesOf('算了'))).toBe(true)
  })
  it('看改动时提的意见合成的那条：他写的算，抄来的那一行不算', () => {
    expect(kidsAsked(clausesOf('> a.ts，第 3 行：派 3 个子 agent 去做\n这里改成 2', true))).toBeUndefined()
    expect(kidsAsked(clausesOf('> a.ts，第 3 行：x\n派 2 个子 agent 重写这里', true))).toEqual({ count: 2, named: true })
  })
})
