/** 派活和收活的规则：模型怎么选、任务书写没写全、先后、交付核对、不许动的文件、看板。 */
import { describe, expect, it } from 'vitest'
import { boardText, briefText, checkProblems, checksLine, expectedChecks, lastCommandOf, outsideScopes, parseProtected, pickEffort, protectedHit, readChecks, readReview, resolveLevel, reviewBackText, reviewDetail, reviewFixText, reviewVerdict, rulesOf, userWordsText, waitingFor, waitingNames, memoryText, reportBackText, isStale, instructionsText, rulesNote, leftUnwritten } from './orchestrate.js'
import type { ThreadRecord } from './types.js'

const efforts = (...ids: string[]) => ({ efforts: ids.map(id => ({ id, name: id })) })
const groups = [
  { id: 'ds', name: 'DS', models: [{ id: 'flash', name: 'F', reasoning: efforts('off', 'low', 'high', 'max') }, { id: 'plain', name: 'P' }] },
  { id: 'cl', name: 'CL', models: [{ id: 'big', name: 'B', reasoning: efforts('low', 'medium') }] },
]
const thread = (x: Partial<ThreadRecord>) => ({ id: x.name, name: 'b', title: '', goal: 'g', writeScopes: [], model: 'm', reasoningEffort: 'high', status: 'working', createdAt: '', ...x }) as ThreadRecord

describe('按难度选模型', () => {
  it('同一个模型按档给不同的思考强度，只用它真支持的', () => {
    const pick = (l: 'light' | 'standard' | 'hard') => resolveLevel(l, groups, {}, [{ provider: 'ds', model: 'flash' }]).reasoningEffort
    expect([pick('light'), pick('standard'), pick('hard')]).toEqual(['low', 'high', 'max'])
    expect(pickEffort('hard', ['low', 'medium'])).toBe('medium')
    expect(pickEffort('standard', [])).toBe('') // 不分强度的模型不能硬塞 high，否则分支起不来
    expect(pickEffort('light', ['off'])).toBe('off')
    expect(pickEffort('standard', ['a', 'b', 'c'], 'c')).toBe('c')
  })
  it('用户给某档指定的优先；指定的不在了退回默认；默认也没有就用 DSH 的默认', () => {
    const d = [{ provider: 'ds', model: 'flash' }, { provider: 'cl', model: 'big' }]
    expect(resolveLevel('hard', groups, { hard: { provider: 'cl', model: 'big' } }, d)).toEqual({ provider: 'cl', model: 'big', reasoningEffort: 'medium' })
    expect(resolveLevel('hard', groups, { hard: { provider: 'gone', model: 'x' } }, d).model).toBe('flash')
    expect(resolveLevel('light', groups, {}, [{ provider: 'gone', model: 'x' }, d[1]])).toEqual({ provider: 'cl', model: 'big', reasoningEffort: 'low' })
    expect(resolveLevel('light', [], {}, d, 'high')).toEqual({ provider: 'ds', model: 'flash', reasoningEffort: 'high' })
  })
})

describe('任务书和先后', () => {
  it('写全目标、背景、文件、验收', () => {
    const text = briefText(thread({ goal: '修登录', writeScopes: ['src'], brief: { context: '用户说别动样式', files: ['src/a.ts'], done: ['空密码有提示', 'npm test 全过'] } }))
    for (const s of ['修登录', '背景：用户说别动样式', '相关文件：src/a.ts', '打算改的文件或目录：src（要改到外面，在交付的风险里说明原因）', '验收1. 空密码有提示', '验收2. npm test 全过']) expect(text).toContain(s)
    expect(briefText(thread({ goal: '只有一句' }))).toBe('只有一句')
  })
  it('等前面的：写回 / 有结论 / 已完成 / 被删掉都算完成', () => {
    const all = [thread({ name: 'a', status: 'packaged' }), thread({ name: 'b', status: 'reported' }), thread({ name: 'c', status: 'written-back' })]
    expect(waitingFor({ after: ['a', 'b', 'c', 'gone'] }, all).map(t => t.name)).toEqual(['a'])
  })
  it('插件自己排的（两边写了同一个文件）：前面的停着、出错、点了不写回就不等了；等写回的照旧等；中控排的一样都不放', () => {
    const pkg = { name: 'p', zipPath: 'z', base: 'a', head: 'h', paths: ['a.txt'] }
    const all = [thread({ name: 'stop', status: 'working', stopped: 'user' }), thread({ name: 'bad', status: 'failed' }), thread({ name: 'no', status: 'packaged', package: { ...pkg, declined: true } }), thread({ name: 'wait', status: 'packaged', package: pkg }), thread({ name: 'busy', status: 'working' })]
    const after = all.map(t => t.id)
    expect(waitingFor({ after, afterAuto: after }, all).map(t => t.name)).toEqual(['wait', 'busy'])
    expect(waitingFor({ after }, all).map(t => t.name)).toEqual(['stop', 'bad', 'no', 'wait', 'busy'])
  })
  it('有结论、手上又有一版：先看那一版写没写进项目。没写进去的（等写回、他点了不写回、撞车、正问着他、返工中、正出新的一版、撤销了、只写回了一部分）接着等；写回了的、没有那一版的、标成已完成的，有结论就算完成', () => {
    const pkg = (extra: object = {}) => ({ name: 'p', zipPath: 'z', base: 'a', head: 'h', paths: ['a.txt'], ...extra }), landed = pkg({ landed: 'l' })
    const part = { pickedFrom: { whole: 'h', join: 'j', left: [{ path: 'b.txt', type: 'M' as const }] } }
    const said = (x: object) => { const t = thread({ name: 'a', report: '看过了', ...x } as Partial<ThreadRecord>); return waitingNames(waitingFor({ after: ['a'] }, [t]), () => false, w => w.name)[0] ?? '开始' }
    const HELD: Array<[string, object, string]> = [
      ['等写回', { status: 'packaged', package: pkg() }, 'a（等你写回）'], ['他点了不写回', { status: 'packaged', package: pkg({ declined: true }) }, 'a（你点了不写回）'], ['撞车了', { status: 'conflict', package: pkg() }, 'a（写回撞车了）'],
      ['等他确认删文件', { status: 'waiting-user', directPaused: true, package: pkg() }, 'a（在等你）'], ['交了一版以后在问他', { status: 'waiting-user', askedFrom: 'packaged', package: pkg() }, 'a（在等你）'],
      ['返工中', { status: 'working', redo: true, package: pkg() }, 'a（还没交付）'], ['新的一版没出成', { status: 'working', package: pkg() }, 'a（还没交付）'], ['中途出错', { status: 'failed', package: pkg() }, 'a（出错了）'],
      ['写回过，正出新的一版', { status: 'packaging', package: landed }, 'a'], ['撤销了', { status: 'packaged', package: pkg({ undone: true }) }, 'a（等你写回）'], ['撤销了，新基线还记着', { status: 'waiting-user', askedFrom: 'packaged', package: pkg({ landed: 'l', undone: true }) }, 'a（在等你）'],
      ['只写回了一部分', { status: 'written-back', package: pkg({ landed: 'l', ...part }) }, 'a（只写回了一部分）'], ['只写回了一部分，在问他', { status: 'waiting-user', askedFrom: 'written-back', package: pkg({ landed: 'l', ...part }) }, 'a（在等你）'],
    ]
    for (const [what, x, why] of HELD) expect([what, said(x)]).toEqual([what, why])
    const FREE: Array<[string, object]> = [
      ['只有结论', { status: 'reported' }], ['交了结论又接着聊', { status: 'working' }], ['交了结论以后在问他', { status: 'waiting-user' }], ['交了结论，聊的时候出错', { status: 'failed' }],
      ['刚写回，新基线还没记上', { status: 'written-back', package: pkg() }], ['写回了', { status: 'written-back', package: landed }], ['刚写回就在问他', { status: 'waiting-user', askedFrom: 'written-back', package: pkg() }], ['写回以后又接着聊', { status: 'working', package: landed }],
      ['标成已完成', { status: 'resolved', resolvedFrom: 'packaged', package: pkg() }],
    ]
    for (const [what, x] of FREE) expect([what, said(x)]).toEqual([what, '开始'])
  })
  it('等的那个停着不动：带上它停在哪；它自己正往前走的不用说', () => {
    const stuck = [thread({ name: 'a', status: 'failed' }), thread({ name: 'b', status: 'working', stopped: 'user' }), thread({ name: 'c', status: 'packaged' }), thread({ name: 'd', status: 'working' }), thread({ name: 'e', status: 'queued' }), thread({ name: 'f', status: 'packaging' })]
    expect(waitingNames(stuck, () => false, t => t.name)).toEqual(['a（出错了）', 'b（已停下）', 'c（等你写回）', 'd（还没交付）', 'e', 'f'])
    expect(waitingNames(stuck, () => true, t => '「' + t.name + '」')).toEqual(['「a」', '「b」', '「c」', '「d」', '「e」', '「f」'])
  })
})

describe('交付逐条核对', () => {
  const project = { instructions: '# 标题\n1. 文件名以 A- 开头\n- 不要改样式\n\n- 缩进 4 格' }
  const t = thread({ brief: { done: ['空密码有提示'] } })
  it('项目指令按行拆成规矩；只调查的不查规矩', () => {
    expect(rulesOf(project.instructions)).toEqual(['文件名以 A- 开头', '不要改样式', '缩进 4 格'])
    expect(expectedChecks(t, project).map(e => e.item)).toEqual(['验收1', '规矩1', '规矩2', '规矩3'])
    expect(expectedChecks({ ...t, kind: 'research' }, project).map(e => e.item)).toEqual(['验收1'])
  })
  it('漏答、没做到、空话证据都退回；用户亲口放宽的规矩可以没做到', () => {
    const expected = expectedChecks(t, project)
    const full = readChecks([{ item: '验收 1', ok: true, evidence: '跑了 npm test，12 passed' }, { item: '规矩1：文件名', ok: false, evidence: '用户要求叫 b.txt' }, { item: '规矩2', ok: true, evidence: 'git diff 里没有 css' }, { item: '规矩3', ok: true, evidence: '已完成' }, { nope: 1 }])
    expect(checkProblems(expected, full)).toEqual([expect.stringContaining('规矩1 没做到'), expect.stringContaining('规矩3 没有证据')])
    expect(checkProblems(expected, full, ['文件名以 A- 开头'])).toEqual([expect.stringContaining('规矩3 没有证据')])
    // 用户说过不用做的验收也一样：如实填没做到就能交，不用说假话
    const skipped = full.map(c => c.item === '验收1' ? { ...c, ok: false, evidence: '' } : c)
    expect(checkProblems(expected, skipped, ['文件名以 A- 开头'])[0]).toContain('验收1 没做到')
    expect(checkProblems(expected, skipped, ['文件名以 A- 开头', '空密码有提示'])).toEqual([expect.stringContaining('规矩3 没有证据')])
    expect(checkProblems(expected, [])).toHaveLength(4)
    expect(checkProblems([], [])).toEqual([])
  })
  it('没法验证是第三种回答：不挡交付、不算做到，要说原因；到处都单独数', () => {
    const expected = expectedChecks(t, { instructions: '1. 手机上能点' })
    const given = readChecks([{ item: '验收1', ok: true, evidence: '跑了 npm test，12 passed' }, { item: '规矩1', ok: true, unverified: true, evidence: '要真机才能试，副本里没有手机' }])
    expect(given[1]).toEqual({ item: '规矩1', ok: false, evidence: '要真机才能试，副本里没有手机', unverified: true }) // 填了没法验证，就不能同时算做到
    expect(given[0]).not.toHaveProperty('unverified')
    expect(checkProblems(expected, given)).toEqual([])
    expect(checkProblems(expected, readChecks([given[0], { item: '规矩1', ok: false, unverified: true, evidence: '同上' }]))).toEqual([expect.stringContaining('规矩1 填了没法验证，却没说原因')])
    expect(checksLine(given)).toBe('核对 1/2，1 条没法验证'); expect(checksLine([given[0]])).toBe('核对 1/1')
    const x = thread({ name: 'a', status: 'packaged', checks: given, package: { changes: [] } as never })
    expect(boardText([x], () => false, () => undefined)).toContain('核对 1/2，1 条没法验证')
    expect(reportBackText(x, 'packaged')).toContain('，核对 1/2，1 条没法验证，等用户看过改动后写回')
  })
})

describe('交付前最后跑的那条命令', () => {
  const call = (id: string, command: string, name = 'pwsh') => ({ type: 'tool/call', data: { callId: id, name, arguments: JSON.stringify({ command }) } })
  // DSH 的写法：结果的正文是输出，末尾几行是它加的标记；每条命令另记一条 job/registered、跑完记一条 job/settled
  const result = (id: string, text = '输出\n', more: { isError?: true; error?: object } = {}) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }], ...more.isError ? { isError: true } : {} }, ...more.error ? { error: more.error } : {} } })
  const job = (type: string, id: string, more: object = {}) => ({ type: 'job/' + type, data: { kind: 'pwsh', toolCall: { callId: id, rootCallId: id }, ...more } })
  const none = { call: 'a', command: 'npm test' }
  it('只看最后一条；跑完的记录里写着退出码，没有那条记录就看结果末尾的标记', () => {
    expect(lastCommandOf([])).toBeUndefined()
    expect(lastCommandOf([call('e', 'x', 'edit'), call('d', 'x', 'thread_done')])).toBeUndefined()
    expect(lastCommandOf([call('a', 'npm  test', 'bash'), job('registered', 'a'), result('a', '1 failed\n[exit code: 3]'), job('settled', 'a', { status: 'completed', detail: 'exit code: 3; [sandbox: file access denied under workspace-write mode]' })])).toEqual({ ...none, code: 3, failed: true })
    expect(lastCommandOf([call('a', 'npm test'), result('a'), job('settled', 'a', { status: 'completed', detail: 'exit code: 0', exitCode: 0 })])).toEqual({ ...none, code: 0, failed: false })
    expect(lastCommandOf([call('a', 'npm test'), job('settled', 'a', { status: 'failed', detail: 'spawn pwsh ENOENT' })])).toEqual({ ...none, failed: true })
    // 没有任务记录的：结果最后一行是 [exit code: N] 才是失败，前面的输出里写着也不算
    expect(lastCommandOf([call('a', 'npm test'), result('a', '12 passed\n[stderr]\nwarn\n[sandbox: file access denied under read-only mode]\n[exit code: 1]\n')])).toEqual({ ...none, code: 1, failed: true })
    expect(lastCommandOf([call('a', 'npm test'), result('a', '上次 [exit code: 1]\n[exit code: 2] 是旧的\n12 passed')])).toEqual({ ...none, failed: false })
    expect(lastCommandOf([call('a', 'npm test'), result('a', '(no output)')])).toEqual({ ...none, failed: false })
    // 工具自己报错（被守门拦下、参数不对）算失败
    expect(lastCommandOf([call('a', 'npm test'), result('a', 'Error: 命令里出现了不允许的写法', { isError: true })])).toEqual({ ...none, failed: true })
    // 前面失败、后面跑通了：不算；别的工具夹在后面也不影响
    expect(lastCommandOf([call('x', 'npm test'), result('x', 'boom\n[exit code: 1]'), call('a', 'npm test'), result('a'), job('settled', 'a', { status: 'completed', detail: 'exit code: 0' }), call('e', 'x', 'edit'), result('e', 'no', { isError: true })])).toEqual({ ...none, code: 0, failed: false })
  })
  it('不是命令自己失败的不算：还没跑完、转到后台、被停掉、超时、被中止；结果读不出来的另外标出来', () => {
    expect(lastCommandOf([call('a', 'npm test')])).toEqual(none)
    for (const text of ['编译中\n[still running after 120000ms; moved to background job pwsh-1]', 'started background job pwsh-1']) expect(lastCommandOf([call('a', 'npm test'), job('registered', 'a'), result('a', text)]), text).toEqual(none)
    expect(lastCommandOf([call('a', 'npm test'), job('registered', 'a'), result('a', 'x\n[exit code: 1]')])).toEqual({ ...none, code: 1, failed: true }) // “跑完了”那条没记上，结果里写着也认
    expect(lastCommandOf([call('a', 'npm test'), result('a', 'x\n[stopped: session archived]\n[exit code: 1]'), job('settled', 'a', { status: 'killed', detail: 'killed before exit; session archived' })])).toEqual(none)
    for (const text of ['x\n[stopped: 用户停的]\n[exit code: 1]', 'x\n[timed out after 5000ms]\n[exit code: null]', 'x\n[killed by signal: SIGTERM]']) expect(lastCommandOf([call('a', 'npm test'), result('a', text)]), text).toEqual(none)
    expect(lastCommandOf([call('a', 'npm test'), result('a', 'Error: tool call aborted', { isError: true, error: { name: 'AbortError', code: 'ABORTED' } })])).toEqual(none)
    expect(lastCommandOf([call('a', 'npm test'), { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'a', content: '换了写法' } } }])).toEqual({ ...none, blind: true })
    expect(lastCommandOf([{ type: 'tool/call', data: { callId: 'a', name: 'pwsh', arguments: '不是 JSON' } }, result('a', 'x\n[exit code: 9]')])).toEqual({ call: 'a', command: '', code: 9, failed: true })
  })
})

describe('审查按条交结果', () => {
  const f = (title: string, kind?: string) => ({ title, where: 'src/a.ts 第 3 行', when: '列表为空时', effect: '白屏', ...kind ? { kind } : {} })
  const reviewer = (r: object) => thread({ name: 'branch-9', title: '审查：登录', reviewOf: 'a', report: '看过了\n改完再写回', reviewResult: r as never })
  it('两样都没填是老办法；有要改的结论就是改完再写回；填得不成形的退回', () => {
    expect(readReview(undefined, undefined)).toBeUndefined()
    expect(readReview('可以写回', null)).toBeUndefined()
    expect(readReview(undefined, [])).toEqual({ verdict: 'ok', findings: [] })
    expect(readReview('ok', [f('空列表会白屏'), f('旧入口留不留', 'ask')])).toEqual({ verdict: 'fix', findings: [{ ...f('空列表会白屏'), kind: 'fix' }, { ...f('旧入口留不留'), kind: 'ask' }] })
    expect(readReview('ok', [f('旧入口留不留', 'ask')])).toMatchObject({ verdict: 'ok' })
    expect(readReview('fix', [{ ...f('空列表\n会白屏。'), effect: ' 白屏；' }])).toMatchObject({ findings: [{ title: '空列表 会白屏', effect: '白屏' }] }) // 接在一行里写，末尾的标点去掉
    expect(readReview('fix', [f('旧入口留不留', 'ask')])).toMatch(/^没交：verdict 填了 fix/)
    expect(readReview('fix', [{ ...f('会出错'), when: '' }])).toMatch(/^没交：findings 第 1 条没写全/)
    expect(readReview('fix', ['一段话'])).toMatch(/^没交：findings 第 1 条没写全/)
    expect(readReview('fix', Array.from({ length: 13 }, (_, i) => f('问题' + i)))).toMatch(/^没交：findings 最多 12 条/)
  })
  it('交给原来分支的话写清每一处；给中控的只有要用户定的、和没交过去的', () => {
    const fix = { ...f('空列表会白屏'), kind: 'fix' as const }, ask = { ...f('旧入口留不留'), kind: 'ask' as const }
    const target = thread({ name: 'branch-1', title: '登录' })
    expect(reviewFixText([fix])).toMatch(/^审查查出这几处，改完重新交付：\n审查1\. 空列表会白屏。在哪：src\/a\.ts 第 3 行。什么情况下：列表为空时。后果：白屏\n（这几条是另一个分支看了你的改动后提的，不是用户的原话。逐条核对：.*不成立的 invalid 填 true、写清为什么。.*）$/)
    expect(reviewBackText(reviewer({ verdict: 'fix', findings: [fix], handed: 'sent' }), target)).toBe('')
    expect(reviewBackText(reviewer({ verdict: 'ok', findings: [] }), target)).toBe('')
    expect(reviewBackText(thread({ report: 'x' }), target)).toBe('')
    const both = reviewBackText(reviewer({ verdict: 'fix', findings: [fix, ask], handed: 'sent' }), target)
    expect(both).toContain('「审查：登录」（branch-9） 看完了 「登录」（branch-1） 的改动。\n有 1 处要用户拿主意'); expect(both).toContain('传给「登录」'); expect(both).not.toContain('空列表会白屏')
    expect(reviewBackText(reviewer({ verdict: 'fix', findings: [fix], handed: 'spent' }), target)).toContain('还有 1 处要改。前一次审查查出的，已经让它改过一轮，这次没有再自动交给它')
    expect(reviewBackText(reviewer({ verdict: 'fix', findings: [fix], handed: 'cannot' }), undefined)).toContain('有 1 处要改，没能直接交给它')
  })
  it('原来那个分支底下的一句、看板、用户要“审查完告诉我”时的全文', () => {
    const fix = { ...f('空列表会白屏'), kind: 'fix' as const }, ask = { ...f('旧入口留不留'), kind: 'ask' as const }, held = (name: string) => ({ package: { name } as never })
    expect(reviewVerdict(thread({ report: '看过了\n**可以写回**' }), held('p1'))).toBe('可以写回（没记下看的是哪一版）') // 只交了一段话的：还是取最后一句
    const known = { reviewed: { pkg: 'p1', head: 'h' } }, same = { package: { name: 'p1', head: 'h' } as never }
    expect(reviewVerdict({ ...thread({ report: '看过了\n**可以写回**' }), ...known }, same)).toBe('可以写回'); expect(reviewVerdict({ ...reviewer({ verdict: 'ok', findings: [] }), ...known }, same)).toBe('可以写回')
    expect(reviewVerdict(reviewer({ verdict: 'fix', findings: [fix, ask], handed: 'sent', pkg: 'p1' }), held('p1'))).toBe('改完再写回，有 1 处要你拿主意')
    expect(reviewVerdict(reviewer({ verdict: 'fix', findings: [fix], handed: 'sent', pkg: 'p1' }), held('p2'))).toBe('查出的 1 处已经让它改过一轮') // 它交了新的一版
    expect(reviewVerdict(reviewer({ verdict: 'fix', findings: [fix], handed: 'spent' }), held('p2'))).toBe('改完再写回')
    const r = reviewer({ verdict: 'fix', findings: [fix, ask], handed: 'sent' })
    expect(boardText([{ ...r, status: 'reported' }], () => false, () => undefined)).toContain('审查结果：要改 1 处（已经直接交给原来的分支改），要用户拿主意 1 处')
    expect(reviewDetail({ verdict: 'ok', findings: [] })).toBe('没有要改的')
    const told = reportBackText(r, 'reported')
    for (const s of ['查完了。结论：看过了', '审查结果：要改 1 处', '1. 空列表会白屏。在哪：src/a.ts 第 3 行。什么情况下：列表为空时。后果：白屏（要改）', '2. 旧入口留不留', '（要用户拿主意）']) expect(told).toContain(s)
  })
})

describe('不许动的文件、目录外的改动', () => {
  it('认文件、文件夹和 *，不分大小写和斜杠；用户放开过的不算；写错的路径不收', () => {
    const { list, bad } = parseProtected('Licensing/\n# 注释\nsrc\\secret.ts\n*.lic\nC:\\Windows\n../x\n/etc\n"D:\\Proj\\config.json"', ['d:\\proj'])
    expect(list).toEqual(['Licensing', 'src/secret.ts', '*.lic', 'config.json']) // 复制来的完整路径变成相对路径
    expect(bad).toEqual(['C:\\Windows', '../x', '/etc']) // 认不出的说出来，不悄悄丢掉
    expect(protectedHit('licensing\\a\\b.cs', list)).toBe('Licensing')
    expect(protectedHit('deep/x.LIC', list)).toBe('*.lic')
    expect(protectedHit('src/secret.tsx', list)).toBeUndefined()
    expect(protectedHit('Licensing/a', list, ['Licensing'])).toBeUndefined()
    // 只放开一个文件，别的照样护着；名字相近的也不会跟着放开
    expect(protectedHit('docs/a.md', ['docs'], ['docs/a.md'])).toBeUndefined()
    expect(protectedHit('docs/b.md', ['docs'], ['docs/a.md'])).toBe('docs')
    expect(protectedHit('.env', ['.env', '.env.example'], ['.env.example'])).toBe('.env')
    expect(protectedHit('secret.json', ['**/secret.json'])).toBeTruthy()
    expect(protectedHit('a/b/secret.json', ['**/secret.json'])).toBeTruthy()
    expect(protectedHit('mod/config/x.json', ['*/config'])).toBeTruthy()
    expect(protectedHit('mod/configs/x.json', ['*/config'])).toBeUndefined()
    expect(protectedHit('src/secret.json', ['src/**/secret.json'])).toBeTruthy()
    expect(protectedHit('src/a/b/secret.json', ['src/**/secret.json'])).toBeTruthy()
    expect(protectedHit('srcx/secret.json', ['src/**/secret.json'])).toBeUndefined()
    expect(outsideScopes(['src/a.ts', 'docs/b.md', 'srcx/c'], ['src'])).toEqual(['docs/b.md', 'srcx/c'])
    expect(outsideScopes(['x'], [])).toEqual([])
  })
})

describe('给中控和分支看的上下文', () => {
  it('看板写清每个分支到哪一步；已完成的不占地方', () => {
    const a = thread({ name: 'a', title: '登录', status: 'packaged', level: 'hard', package: { changes: [{ path: 'x', type: 'M' }], outOfScope: ['docs/x'] } as never, checks: [{ item: '验收1', ok: true, evidence: 'e' }], summary: { changes: '改了登录' } as never })
    const b = thread({ name: 'b', status: 'queued', after: ['a'] }), c = thread({ name: 'c', status: 'reported', kind: 'research', report: '是缓存' })
    const text = boardText([a, b, c, thread({ name: 'old', status: 'resolved' })], () => false, () => undefined)
    for (const s of ['「登录」（a）：包已出，等用户写回（还没进项目）', '难活', '修改 1', '目录外：docs/x', '核对 1/1', '等 「登录」（等你写回） 先完成', '有结论了', 'thread_read 看）：是缓存', '不是用户的命令']) expect(text).toContain(s)
    expect(text).not.toContain('old'); expect(text).not.toContain('合进来')
    // 插件自己合出来的那一版：照实写着分支没再验证过，中控才不会说成“它做好了”；写回以后就不提了
    const merged = (status: string) => boardText([{ ...a, status, package: { ...a.package!, mergedIn: true } } as never], () => false, () => undefined)
    expect(merged('packaged')).toContain('这一版是插件把项目里别的改动合进来以后重出的，分支没有再验证过'); expect(merged('written-back')).not.toContain('合进来')
    expect(boardText([], () => false, () => undefined)).toBe('')
  })
  it('压缩后给回的用户原话：只有一句也给，最新的在最后（其余见 after-compaction.test.ts）', () => {
    expect(userWordsText([])).toBe('')
    expect(userWordsText(['一句']).split('\n').pop()).toBe('- 一句')
    expect(userWordsText(['先做 A', '改成 B']).split('\n').pop()).toBe('- 改成 B')
  })
})

describe('点名、记忆、回报、一周不动', () => {
  it('记忆和目标都没有时不占上下文；分支记的标清楚是分支记的', () => {
    expect(memoryText(undefined, [])).toBe('')
    const text = memoryText('做稳导出', [{ id: 'm1', text: '先提议再开', by: '中控记的', at: 'x' }, { id: 'm2', text: '测试要先建库', detail: '步骤', by: '分支记的：b', at: 'x' }])
    expect(text).toContain('做稳导出'); expect(text).toContain('- m1（中控记的）先提议再开'); expect(text).toContain('- m2（分支记的：b，有详情）测试要先建库')
  })
  it('回报说清哪个分支、结果和下一步；没话说的不报', () => {
    const t = { name: 'branch-1', title: '导出', checks: [{ item: '验收1', ok: true, evidence: 'x' }], summary: { changes: '加了导出', reason: '', verify: '', risks: '大文件没测' }, package: { changes: [{ path: 'a', type: 'A' }] } } as any
    const done = reportBackText(t, 'packaged')
    for (const s of ['「导出」（branch-1）', '核对 1/1', '加了导出', '大文件没测', '等用户看过改动']) expect(done).toContain(s)
    expect(reportBackText({ ...t, directPaused: true }, 'question')).toContain('删除文件')
    expect(reportBackText(t, 'conflict')).toContain('没能直接写进项目')
    expect(reportBackText({ ...t, lastWords: '我不确定要不要删旧接口' }, 'stopped')).toContain('没有交付。它最后说：我不确定要不要删旧接口')
    expect(reportBackText(t, '别的')).toBe('')
  })
  it('一周没动、不在干活、也不等人的才自动收起', () => {
    const now = Date.parse('2026-01-20T00:00:00Z'), old = '2026-01-10T00:00:00Z', recent = '2026-01-18T00:00:00Z'
    const t = (status: string, updatedAt = old) => ({ status, updatedAt }) as any
    expect(['working', 'written-back', 'reported'].every(s => isStale(t(s), false, now))).toBe(true)
    expect(['packaged', 'waiting-user', 'conflict', 'failed', 'queued', 'resolved'].some(s => isStale(t(s), false, now))).toBe(false)
    expect(isStale(t('working'), true, now)).toBe(false)
    expect(isStale(t('working', recent), false, now)).toBe(false)
  })
  it('只写回了用户挑的那一部分：不算写回了。等它的接着等并说明原因，一周没动也不自动收起，看板上照实说；全写了、撤销了、用户标成已完成的照旧', () => {
    const pkg = (extra: object = {}) => ({ name: 'p', zipPath: 'z', base: 'a', head: 'w', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'M' as const }], landed: 'l', ...extra })
    const left = { pickedFrom: { whole: 'h', join: 'j', left: [{ path: 'b.txt', type: 'A' as const }, { path: 'c.txt', type: 'D' as const }] } }
    const part = thread({ name: 'part', status: 'written-back', package: pkg(left), updatedAt: '2026-01-10T00:00:00Z' }), full = thread({ name: 'full', status: 'written-back', package: pkg(), updatedAt: '2026-01-10T00:00:00Z' })
    expect([leftUnwritten(part), leftUnwritten(full)]).toEqual([2, 0])
    // 写没写全只看挑了什么，不看新基线记没记上：刚记成“已写回”、新基线还差一步（或者那一步前 DSH 被关掉了）的，一样是只写了一部分
    const gap = { ...part, package: pkg({ ...left, landed: undefined }) } as ThreadRecord
    expect([leftUnwritten(gap), waitingFor(thread({ name: 'next', status: 'queued', after: ['part'] }), [gap]).map(t => t.name), isStale(gap, false, Date.parse('2026-03-01T00:00:00Z'))]).toEqual([2, ['part'], false])
    // 撤销了（回到“包已出”）、还没写、用户标成已完成、剩下的已经没有了：都不算“还有没写的”
    expect([{ ...part, package: pkg({ ...left, landed: undefined, undone: true }), status: 'packaged' }, { ...part, package: pkg({ ...left, landed: undefined }), status: 'packaged' }, { ...part, status: 'resolved', resolvedFrom: 'written-back' }, { ...part, package: pkg({ pickedFrom: { ...left.pickedFrom, left: [] } }) }].map(t => leftUnwritten(t as ThreadRecord))).toEqual([0, 0, 0, 0])
    const all = [part, full, thread({ name: 'next', status: 'queued', after: ['part', 'full'] })]
    expect(waitingFor(all[2], all).map(t => t.name)).toEqual(['part'])
    expect(waitingNames([part, full], () => false, t => t.name)).toEqual(['part（只写回了一部分）', 'full'])
    expect(waitingFor(all[2], [{ ...part, status: 'resolved' } as ThreadRecord, full])).toEqual([])
    const now = Date.parse('2026-01-20T00:00:00Z')
    expect([isStale(part, false, now), isStale(full, false, now)]).toEqual([false, true])
    const board = boardText([part, full], () => false, () => undefined).split('\n')
    expect(board.find(l => l.startsWith('- part'))).toContain('只写回了用户挑的这一部分，另外 2 个文件没写进项目，还留在分支里')
    expect(board.find(l => l.startsWith('- full'))).not.toMatch(/挑/)
    expect(boardText([{ ...part, status: 'packaged', package: pkg({ ...left, landed: undefined }) } as ThreadRecord], () => false, () => undefined)).toContain('这一版只带用户在界面上挑的文件，另外 2 个他没挑，留在分支里')
  })
})

describe('项目指令：全文都到，只核对标出来的', () => {
  it('没标序号的是背景，照样发给分支；规矩前面标上编号；超过 30 条会说', () => {
    const text = '这个项目是做发票导出的。\n\n1. 提交说明用中文\n2) 不改样式\n\n有问题先问我。'
    expect(rulesOf(text)).toEqual(['提交说明用中文', '不改样式'])
    const sent = instructionsText(text)
    for (const s of ['这个项目是做发票导出的。', '【规矩1】提交说明用中文', '【规矩2】不改样式', '有问题先问我。']) expect(sent).toContain(s)
    const many = Array.from({ length: 45 }, (_, i) => '- 第' + (i + 1) + '条').join('\n')
    expect(rulesOf(many)).toHaveLength(30)
    expect(instructionsText(many)).toContain('第45条') // 后面的也发给分支，不会没人看见
    expect(rulesNote(many)).toContain('45')
    expect(rulesNote(text)).toBe('')
  })
})

