/** 分支没在干活时到的结果太长，补给它的留头留尾：子 Agent 把没做成的、没验证的写在最后，截掉结尾最先丢的就是它。没超过的一个字不动。 */
import { describe, expect, it } from 'vitest'
import { KidResults, unfinishedText } from './kid-results.js'

const MAX = 4000, END = '没做成的：第 3 个页面没查，要登录。要你接着办的：把 app.txt 第 2 行改回去。'
/** DSH 0.4.0 里抓到的样子：第一块说它收场了，第二块是固定的一句，后面整块都是子 Agent 最后的回答，再后面没有别的。 */
const LEAD = (id: string) => `Background subagent branch-1/${id} finished and will do no further work unless you send it more.\nIts closing message:\n`
const notice = (id: string, said: string): any => ({ id: 'n-' + id, role: 'user', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: id, stopReason: 'completed' }, content: [...LEAD(id).trimEnd().split('\n'), said].map(text => ({ type: 'text', text })) })
/** 补给它的那一份正好这么多字（连 DSH 那两行一起算），结尾是没做成的。 */
const said = (total: number, fill = '查到的内容，都在这里。\n'): string => { const n = total - LEAD('a').length - END.length; return fill.repeat(Math.ceil(n / fill.length)).slice(0, n) + END }
const half = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

function rig(kidsOut: any[] = []) {
  let t: any = { id: 't', name: 'branch-1', sessionId: 's1', kidsOut }
  const branch: any = { id: 's1', status: 'idle', session: { snapshotEvents: () => events } }, events: any[] = []
  const results = new KidResults({ threadOfSession: () => t, threads: { get: () => t, update: async (_: string, change: (x: any) => any) => { t = change(t) } }, kids: { out: () => [], told: () => false } } as never)
  const late = async (id: string, text: string): Promise<string> => { results.missed(branch, notice(id, text)); await results.write('t', list => [...list]); return t.kidsOut.find((k: any) => k.id === id).result }
  /** 分支下次开工：给它看的那一段。看过了，这一轮说完就划掉 */
  const opens = async (): Promise<string> => { const got = await results.owed(branch, []); if (!got) return ''; events.push({ type: 'user/message', data: got.note }); const text = (got.note as any).content[0].text; await results.settle(branch); return text }
  return { late, opens, kept: () => t.kidsOut }
}

describe('补给分支的结果', () => {
  it('没超过的（刚好到上限也算）和子 Agent 写的一个字不差', async () => {
    const x = rig()
    for (const total of [300, MAX - 1, MAX]) { const text = said(total); expect(LEAD('a').length + text.length).toBe(total); expect(await x.late('a', text)).toBe(LEAD('a') + text) }
  })
  it('超一点、超很多：开头、结尾都是原样，结尾那句没做成的还在，写明的字数正好是省掉的', async () => {
    for (const total of [MAX + 1, MAX + 60, 9000, 200_000]) {
      const text = LEAD('a') + said(total), kept = await rig().late('a', said(total)), [, head, n, tail] = /^(.*) ……（中间省略 (\d+) 字）…… (.*)$/s.exec(kept)!
      expect(text.startsWith(head!)).toBe(true); expect(text.endsWith(tail!)).toBe(true); expect(tail!.endsWith(END)).toBe(true); expect(kept.startsWith(LEAD('a'))).toBe(true)
      expect(head!.length + Number(n) + tail!.length).toBe(total); expect(kept.length).toBeLessThan(MAX + 40)
    }
  })
  it('切在表情符号、换行、代码块中间：没有半个字符，前后照样是原样', async () => {
    for (const fill of ['😀', '查到\r\n', '```js\nconst a = "😀"\n```\n']) for (let i = 0; i < 4; i++) {
      const text = 'x'.repeat(i) + said(9000 - i, fill).replace(half, 'x'), kept = await rig().late('a', text), [head, tail] = kept.split(/ ……（中间省略 \d+ 字）…… /)
      expect(half.test(text)).toBe(false); expect(half.test(kept)).toBe(false); expect((LEAD('a') + text).startsWith(head!)).toBe(true); expect(text.endsWith(tail!)).toBe(true); expect(tail!.endsWith(END)).toBe(true)
    }
  })
  it('几个一起补：每一份的结尾都在，短的一个字不少；同一条来两次只存一份，看过以后不再补', async () => {
    const x = rig(), ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    for (const id of ids) await x.late(id, id === 'c' ? '查完了，都对。' : said(9000))
    await x.late('b', said(9000)); expect(x.kept()).toHaveLength(ids.length)
    const told = await x.opens()
    expect(told.split(END)).toHaveLength(ids.length); expect(told).toContain(LEAD('c') + '查完了，都对。\n\n'); expect(told.length).toBeLessThan(ids.length * (MAX + 40) + 200)
    expect(x.kept()).toBeUndefined(); expect(await x.opens()).toBe('')
  })
  it('以前版本存下的（截掉了结尾、带着旧的那句）照旧读得出来，原样补给它，和新的一起也行', async () => {
    const old = { id: 'old', name: 'branch-1/old', result: LEAD('old') + '查'.repeat(MAX - LEAD('old').length) + '\n…（后面还有，太长没有带上）' }, x = rig([old])
    await x.late('a', said(9000)); const told = await x.opens()
    expect(told).toContain('有 2 个做完了的'); expect(told).toContain(old.result + '\n\n' + LEAD('a')); expect(told.endsWith(END)).toBe(true); expect(x.kept()).toBeUndefined()
    expect(unfinishedText([old])).toContain(old.result)
  })
})
