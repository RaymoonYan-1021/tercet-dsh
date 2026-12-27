/** 文档的布局（doc-layout.ts）：列宽存在哪、怎么合、上限、和文档一起留一起删（papers.ts）。 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHARTS_KEPT, COLS_MAX, GONE_MAX, KEYS_MAX, readCharts, readTables, saveCharts, saveTables, TABLES_MAX } from './doc-layout.js'
import { log } from './log.js'
import { Outputs } from './outputs.js'
import { LAYOUT_FILE, Papers } from './papers.js'
import { dshHome } from './service.js'
import { MemoryTable } from './testing/fake-host.js'

let dir = ''
beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'tercet-dsh-layout-')), 'f-1') })
afterEach(() => { rmSync(join(dir, '..'), { recursive: true, force: true }); vi.restoreAllMocks() })
const table = (id: string, more: object = {}) => ({ id, cols: 2, keys: ['a1', 'b2'], under: 'h', ...more }), disk = () => JSON.parse(readFileSync(join(dir, LAYOUT_FILE), 'utf8'))

describe('图表的高度', () => {
  it('照编号存，和列宽各存各的；只换点了名的；回到默认就不记，什么都没有就不留文件；不对的不收', async () => {
    expect(await readCharts(dir)).toEqual({}); await saveCharts(dir, { c1: 420 }); await saveTables(dir, [table('t1')], { t1: [100, 200] }); await saveCharts(dir, { c2: 260, c3: 9000, '../x': 300, c4: 'x' }); expect(await readCharts(dir)).toEqual({ c1: 420, c2: 260 }); expect((await readTables(dir)).tables[0]!.widths).toEqual([100, 200])
    await saveTables(dir, [table('t1')], { t1: null }); expect(disk()).toEqual({ v: 1, charts: { c1: 420, c2: 260 } }); await saveCharts(dir, { c1: null, c2: null }); expect(existsSync(join(dir, LAYOUT_FILE))).toBe(false)
    await saveCharts(dir, Object.fromEntries(Array.from({ length: CHARTS_KEPT + 9 }, (_, i) => ['c' + i, 300]))); expect(Object.keys(await readCharts(dir))).toHaveLength(CHARTS_KEPT)
  })
})

describe('存和读', () => {
  it('一张都没调过宽的不留文件；调过的存下来，读回来一样；写完旁边不留半截的', async () => {
    expect(await saveTables(dir, [table('t1')], {})).toEqual({ tables: [] }); expect(existsSync(join(dir, LAYOUT_FILE))).toBe(false); expect(await readTables(dir)).toEqual({ tables: [] })
    await saveTables(dir, [table('t1'), table('t2')], { t1: [100, 200] }); expect(disk()).toEqual({ v: 1, tables: [{ ...table('t1'), widths: [100, 200] }, table('t2')] }); expect((await readTables(dir)).tables[0].widths).toEqual([100, 200]); expect(readdirSync(dir)).toEqual([LAYOUT_FILE])
    await saveTables(dir, [table('t1'), table('t2')], { t1: null }); expect(existsSync(join(dir, LAYOUT_FILE))).toBe(false)
  })
  it('只换点了名的：另一处开着的同一份，后存的盖不掉前面调的宽；列数变了的不带旧宽度；同时来的一个一个存', async () => {
    await saveTables(dir, [table('t1'), table('t2')], { t1: [100, 200] }); await Promise.all([saveTables(dir, [table('t1'), table('t2')], { t2: [70, 80] }), saveTables(dir, [table('t1', { keys: ['c3'] }), table('t2')], {})])
    expect(disk().tables.map((t: any) => [t.id, t.keys, t.widths])).toEqual([['t1', ['c3'], [100, 200]], ['t2', ['a1', 'b2'], [70, 80]]]); await saveTables(dir, [table('t1', { cols: 3 }), table('t2')], {}); expect(disk().tables[0].widths).toBeUndefined()
  })
  it('正文里没了的先留着（gone），没调过宽的不留；最多留 ' + GONE_MAX + ' 张；认回来了就不再是 gone', async () => {
    await saveTables(dir, [table('t1'), table('t2')], { t1: [100, 200] }); await saveTables(dir, [table('t3')], { t3: [60, 60] }); expect(disk().tables).toEqual([{ ...table('t3'), widths: [60, 60] }, { ...table('t1'), widths: [100, 200], gone: true }])
    await saveTables(dir, [table('t1')], {}); expect(disk().tables[0]).toEqual({ ...table('t1'), widths: [100, 200] })
    for (let i = 0; i < GONE_MAX + 5; i++) await saveTables(dir, [table('n' + i)], { ['n' + i]: [60, 60] }); expect(disk().tables.filter((t: any) => t.gone)).toHaveLength(GONE_MAX)
  })
  it('送来的不对的不收：编号、列数、指纹、宽度；超出上限的截掉；别的键原样留着；坏了的文件当没有，记一次日志', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    const { tables } = await saveTables(dir, [table('../x'), table('t1'), table('t1'), null, { id: 't4' }, table('t5', { cols: COLS_MAX + 1 }), table('t6', { keys: ['<b>', 'ok', 7, ...Array(KEYS_MAX + 9).fill('k')] })], { t1: [100, 200], t6: [100, 5000] }); expect(tables.map(t => [t.id, t.keys.length, t.widths])).toEqual([['t1', 2, [100, 200]], ['t6', KEYS_MAX, undefined]])
    for (const bad of [[100], [100, 'x'], [100, 1.5], [5, 100], 'x', { 0: 1 }]) { await saveTables(dir, [table('t1')], { t1: bad }); expect((await readTables(dir)).tables.find(t => t.id === 't1')?.widths, JSON.stringify(bad)).toBeUndefined(); await saveTables(dir, [table('t1')], { t1: [100, 200] }) }
    expect((await saveTables(dir, Array.from({ length: TABLES_MAX + 9 }, (_, i) => table('m' + i)), { m0: [60, 60] })).tables.filter(t => !t.gone)).toHaveLength(TABLES_MAX); expect(JSON.stringify(disk()).length).toBeLessThan(40_000)
    writeFileSync(join(dir, LAYOUT_FILE), JSON.stringify({ v: 1, tables: [{ ...table('t1'), widths: [100, 200] }], images: [{ src: 'a.png', width: 300 }] })); await saveTables(dir, [table('t1')], { t1: null }); expect(disk()).toEqual({ v: 1, images: [{ src: 'a.png', width: 300 }] })
    expect(warn).not.toHaveBeenCalled(); writeFileSync(join(dir, LAYOUT_FILE), '{坏'); expect(await readTables(dir)).toEqual({ tables: [] }); expect(warn).toHaveBeenCalledTimes(1); await expect(readTables(undefined)).rejects.toThrow('找不到这一项')
  })
})

describe('和文档放在一起', () => {
  const setup = () => {
    const root = join(dshHome(), 'tercet-dsh-papers'); rmSync(root, { recursive: true, force: true })
    const t: any = { id: 't', projectId: 'p', name: 'b', sessionId: 'sb', status: 'reported', worktreePath: undefined, shown: [{ id: 'c1', kind: 'text', title: '方案', at: '2026-12-26T00:00:00Z', text: '# 方案' }, { id: 'c2', kind: 'url', title: '网页', at: '2026-12-26T00:00:00Z' }] }
    const service: any = { threads: { get: () => t, entries: () => [['t', t]] }, shown: { find: (_s: string, id: string) => { const record = t.shown.find((x: any) => x.id === id); return record && { t, record } }, text: async () => ({ markdown: '# 方案' }), filed: () => false, made: async () => false, file: async () => undefined }, whyInUse: () => '', projectLocked: () => false, prep: { owes: () => false }, threadsOf: () => [t] }
    service.outputs = new Outputs(service); service.outputs.open(new MemoryTable()) // 存正文、收文件夹都要问「产出」（outputs.ts），用真的那一份
    return { root, t, papers: new Papers(service), again: () => new Papers(service) }
  }
  it('放在这一份自己的文件夹里；没有的、不能改的没有文件夹；改字、清旧版都不会把它删掉', async () => {
    const x = setup(), at = x.papers.folder('sb', 'c1')!; expect(at).toBe(join(x.root, 'c1')); expect(x.papers.folder('sb', 'c2')).toBeUndefined(); expect(x.papers.folder('sb', '没有')).toBeUndefined()
    await saveTables(at, [table('t1')], { t1: [100, 200] }); const { base } = await x.papers.view('sb', 'c1'); expect(await x.papers.save('sb', 'c1', '# 改过', base)).toMatchObject({ ok: true }); const more = await x.papers.view('sb', 'c1'); await x.papers.save('sb', 'c1', '# 又改过', more.base)
    expect(readdirSync(at)).toEqual(expect.arrayContaining([LAYOUT_FILE, 'paper.json'])); expect((await readTables(at)).tables[0].widths).toEqual([100, 200])
  })
  it('只调过列宽、没改过字的：重开时不当成坏的账去报；卡片拿掉跟着删；登记里没人认领的，每天的清理不删', async () => {
    const x = setup(), at = x.papers.folder('sb', 'c1')!, warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined); await saveTables(at, [table('t1')], { t1: [100, 200] })
    expect((await x.again().view('sb', 'c1')).text).toBe('# 方案'); expect(warn).not.toHaveBeenCalled(); await x.papers.gone(x.t, 'c1'); expect(existsSync(at)).toBe(false)
    await saveTables(at, [table('t1')], { t1: [100, 200] }); x.t.shown = []; await x.again().sweep(); expect(existsSync(at)).toBe(true); expect(warn).not.toHaveBeenCalled()
  })
})
