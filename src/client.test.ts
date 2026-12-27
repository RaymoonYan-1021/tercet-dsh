/**
 * Smoke test for client.js: load it through a stand-in module loader, register its
 * slot entries against a fake ctx, and server-render the 分支 panel and the dock
 * with a seeded state covering every group.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { BY_HAND, LOOKED_BY, MEMORY_DETAIL, MEMORY_LIMIT, MEMORY_NEAR, MEMORY_TEXT } from './orchestrate.js'
import { CUT_OFF_SOON, failureText, RETRY_WAITS_MS } from './pickup.js'
import { ICON_COLORS } from './project-settings.js'
import { DRAFT_MAX } from './drafts.js'

const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const here = fileURLToPath(new URL('.', import.meta.url))

function loadClient(onInject: (name: string) => void = () => undefined, services: Record<string, unknown> = {}, react: unknown = React, parts?: Record<string, unknown>) {
  let registered: any
  ;(globalThis as any).window = globalThis
  ;(globalThis as any).__ModuleLoader__ = { load: (m: any) => { registered = m } }
  // eslint-disable-next-line no-new-func
  new Function(readFileSync(join(here, '..', 'client.js'), 'utf8'))()
  const plugin = registered.factory((name: string) => { if (name === 'react') return react; if (parts && name === '@deepseek-ai/dsh-client-ui-primitives/client') return parts; throw new Error(name) })
  const slots: Record<string, any> = {}
  const tabTypes: any[] = []
  const menus: any[] = []
  const effects: any[] = []
  const ctx = {
    slots: {
      inject: (name: string, fn: () => void) => { onInject(name); return fn() },
      // 同一个位置放第二样东西（shell.overlay 上的选项目弹窗）：记成 位置#编号，先放的那个不被顶掉
      register: (options: any, component: any) => { const key = options.name + (options.key || options.name === 'sidebar.panellist' ? ':' + (options.key || options.id) : ''); slots[key in slots ? key + '#' + options.id : key] = { options, component }; return () => undefined },
    },
    get: (name: string) => name in services ? services[name] : name === 'sidebarRightTabs' ? { register: (d: any) => { tabTypes.push(d); return () => undefined } }
      : name === 'contextMenus' ? { register: (m: any) => { menus.push(m); return () => undefined } } : undefined,
    effect: (fn: () => unknown) => { effects.push(fn()) },
  }
  plugin.apply(ctx)
  return { registered, slots, tabTypes, menus, effects }
}

/** 界面里发写回请求的那两个函数，单独拿出来：post 顶替真的请求。 */
function writeCalls(post: (url: string, body: unknown) => Promise<unknown>): Record<'runWriteback' | 'writePicked', (...args: unknown[]) => Promise<Record<string, unknown>>> {
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), cut = (name: string) => { const at = source.indexOf('function ' + name + '('), from = source.lastIndexOf('\n', at); return source.slice(from, source.indexOf('\n    }', at) + 6) }
  return new Function('postJson', [cut('runWriteback'), cut('writebackResult'), cut('writePicked')].join('\n') + '; return { runWriteback, writePicked }')(post)
}

const now = new Date().toISOString()
const thread = (name: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: name, name, title: '标题 ' + name, status, statusLabel: status, sessionId: 's-' + name, model: 'm', reasoningEffort: 'high',
  writeScopes: ['src'], usedTokens: 0, budgetTokens: 10, createdAt: now, updatedAt: now, goal: '目标 ' + name, ...extra,
})

describe('刚建好的项目', () => {
  const show = (what: 'Dock' | 'Panel', state: object): string => {
    const { slots } = loadClient(), g = globalThis as any
    g.__TERCET_DSH_TEST_STATE__ = state
    try { return renderToStaticMarkup(React.createElement(slots[what === 'Dock' ? 'conversation.input.dock' : 'sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete g.__TERCET_DSH_TEST_STATE__ }
  }
  const project = { id: 'p', name: '从v', maxRunning: 3, coordinatorSessionId: 'c' }, at = new Date(Date.now() - 9000).toISOString()

  it('没备成的：输入框上面说原因，给“再试一次”；备好了的、正在备的没有这一条', () => {
    const failed = show('Dock', { role: 'coordinator', project: { ...project, fresh: true, setup: { at, failed: '有嵌套的 git 仓库' } }, threads: [] })
    expect(failed).toContain('项目还没准备好，开不了分支：有嵌套的 git 仓库'); expect(failed).toContain('再试一次')
    for (const p of [{ ...project, fresh: true }, { ...project, setup: { at } }, project]) expect(show('Dock', { role: 'coordinator', project: p, threads: [] })).not.toContain('再试一次')
  })
  it('右栏还没有分支：正中间三个图标、两行字；有了分支就没了', () => {
    const none = show('Panel', { role: 'coordinator', project, threads: [] }), box = none.slice(none.indexOf('data-tercet-dsh-none'))
    expect(none).toContain('data-tercet-dsh-none'); expect(box).toContain('还没有分支。<br/>跟中控说要做什么，分支会列在这里。')
    expect(box.match(/width:38px/g)).toHaveLength(3)
    expect(show('Panel', { role: 'coordinator', project, threads: [thread('a', 'working')] })).not.toContain('data-tercet-dsh-none')
  })
})

describe('统一排版', () => {
  it('把零散字号和粗细并成几档，不碰字体文件规则；关掉后逐条恢复；用户自己调过的字号优先', async () => {
    const decl = (init: Record<string, string>) => {
      const v: Record<string, [string, string]> = Object.fromEntries(Object.entries(init).map(([k, x]) => [k, [x, k === 'font-weight' ? 'important' : '']]))
      return { getPropertyValue: (p: string) => v[p]?.[0] ?? '', getPropertyPriority: (p: string) => v[p]?.[1] ?? '', setProperty: (p: string, x: string, i = '') => { v[p] = [x, i] }, v }
    }
    const small = decl({ 'font-size': '11px', 'font-weight': '700' }), normal = decl({ 'font-size': '14px' }), badge = decl({ 'font-size': '8px' }), face = decl({ 'font-weight': '700' }), nested = decl({ 'font-size': '12.5px' })
    const g = globalThis as any, attrs = new Set<string>(), body = decl({ '--dsh-content-font-size': '14px' }), store: Record<string, string> = {}
    let onBody = () => undefined as unknown, style: any
    g.MutationObserver = class { constructor(readonly fn: () => void) {} observe(t: unknown) { if (t === g.document.body) onBody = this.fn } disconnect() {} }
    g.localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, x: string) => { store[k] = x } }
    g.document = {
      createElement: () => (style = { remove() {} }), head: { appendChild() {} },
      body: { style: body, toggleAttribute: (n: string, on: boolean) => { if (on) attrs.add(n); else attrs.delete(n) }, removeAttribute: (n: string) => attrs.delete(n) },
      styleSheets: [{ cssRules: [{ selectorText: '.a', style: small }, { selectorText: '.b', style: normal }, { selectorText: '.c', style: badge }, { style: face }, { cssRules: [{ selectorText: '.d', style: nested }] }] }],
    }
    try {
      const { effects } = loadClient()
      expect(small.v).toEqual({ 'font-size': ['12px', ''], 'font-weight': ['600', 'important'] })
      expect([normal.v['font-size'][0], badge.v['font-size'][0], face.v['font-weight'][0], nested.v['font-size'][0]]).toEqual(['14px', '8px', '700', '13px'])
      expect([...attrs]).toContain('data-tercet-dsh-size')
      expect(style.textContent).toMatch(/\nbody \{ --dsh-font-family-text-default:/) // 写在 :root 会被 DSH 后加载的样式盖掉
      body.setProperty('--dsh-content-font-size', '18px'); onBody()
      expect([...attrs]).not.toContain('data-tercet-dsh-size')
      for (const stop of effects) if (typeof stop === 'function') stop()
      expect(small.v).toEqual({ 'font-size': ['11px', ''], 'font-weight': ['700', 'important'] })
      expect(nested.v['font-size'][0]).toBe('12.5px')
      store['tercet-dsh.typography'] = 'off'
      loadClient()
      expect(small.v['font-size'][0]).toBe('11px')
    } finally { delete g.document; delete g.MutationObserver; delete g.localStorage }
  })
})

describe('assets', () => {
  it('writeback.ps1 keeps its UTF-8 BOM (Windows PowerShell 5.1 needs it for Chinese text)', () => {
    const bytes = readFileSync(join(here, '..', 'assets', 'writeback.ps1'))
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  })
})

/** 大页面管事的那一半，单独拿出来跑：窗口多大、分支交过什么，都由考题给。 */
function bigPageCore(win: Record<string, unknown>, feeds: Record<string, unknown[]> = {}): Record<string, any> {
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf("    const BIG_KIND = "), to = source.indexOf('\n    })()\n', source.indexOf('    const bigPage = (() => {'))
  expect(from > 0 && to > from).toBe(true)
  const root = { hasAttribute: (n: string) => n === 'data-windows-titlebar' && Boolean(win.titlebar), style: { getPropertyValue: () => win.titlebar ? win.titlebar + 'px' : '' } }
  return new Function('window', 'document', 'sessionKey', 'stateFeeds', 'report', source.slice(from, to) + '\n    })(); return bigPage')(win, { documentElement: root, querySelector: (q: string) => /sidebar-fill/.test(q) && win.sample ? {} : null, ...win.document as object }, (id: string) => String(id).replace(/^session-/, ''), new Map(Object.entries(feeds).map(([id, threads]) => [id, { value: { threads } }])), () => undefined)
}

/** 猜下一句管事的那一半，单独拿出来跑：输入框、后台、DSH 给的接口都由考题给。 */
describe('猜下一句', () => {
  function rig(handle: Record<string, unknown> | null = {}) {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('    const GUESS_SLOT = '), to = source.indexOf('    function GuessText(', from)
    expect(from > 0 && to > from).toBe(true)
    const put: string[] = [], reports: unknown[][] = [], posts: any[] = [], shown = new Set<string>(), keys: Array<(e: any) => void> = [], server = { guess: { text: '换成深蓝', turn: 3 } as object | null, still: true, before: async () => undefined as unknown }
    const composers = new Map(handle ? [['s', { captureInsertion: () => 'here', insertText: (text: string) => { put.push(text); return true }, ...handle }]] : [])
    const page = { menu: false, composing: false }, card = { querySelector: (q: string) => q.includes('listbox') ? page.menu ? {} : null : shown.size ? { getAttribute: () => 's' } : null }
    const box = { matches: () => true, closest: () => card, hasAttribute: () => page.composing }, doc = { activeElement: box as unknown, addEventListener: (_n: string, fn: any) => { keys.push(fn) }, removeEventListener: () => { keys.length = 0 } }
    const guesses = new Function('document', 'composers', 'sessionKey', 'postJson', 'report', 'GuessText', source.slice(from, to) + '; return guesses')(doc, composers, (id: string) => id, async (_u: string, body: any) => { posts.push(body); await server.before(); return { ok: true, body: body.turn === undefined ? { guess: server.guess } : { still: server.still } } }, (...x: unknown[]) => reports.push(x), null)
    const stop = guesses.start({ slots: { register: (o: any) => { const text = o.select({ sessionId: 's' }).text; expect(o.select({ sessionId: '别的' })).toBeNull(); shown.add(text); return () => { shown.delete(text) } } } })
    const tab = (more: object = {}) => { let took = false; keys[0]?.({ key: 'Tab', target: doc.activeElement, preventDefault: () => { took = true }, ...more }); return took }
    return { guesses, put, reports, posts, shown, server, page, doc, box, tab, stop }
  }
  it('猜回来画成灰字，Tab 填进去；别的键、别的 Tab、选字期间、菜单开着、光标不在输入框里、没有灰字时都不接', async () => {
    const x = rig(); expect(x.tab()).toBe(false); await x.guesses.ask('s'); expect([...x.shown]).toEqual(['换成深蓝'])
    for (const more of [{ key: 'Enter' }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { defaultPrevented: true }, { target: {} }]) expect([JSON.stringify(more), x.tab(more)]).toEqual([JSON.stringify(more), false])
    x.page.menu = true; expect(x.tab()).toBe(false); x.page.menu = false; x.page.composing = true; expect(x.tab()).toBe(false); x.page.composing = false; expect(x.put).toEqual([])
    expect(x.tab()).toBe(true); expect(x.put).toEqual(['换成深蓝']); x.guesses.drop('s'); expect(x.shown.size).toBe(0); expect(x.tab()).toBe(false)
  })
  it('回来时他已经打字了：不要；切走再回来过时了：收走，没过时的留着；停用时都收走', async () => {
    const x = rig(); x.server.before = async () => { x.guesses.drop('s') }; await x.guesses.ask('s'); expect(x.shown.size).toBe(0)
    x.server.before = async () => undefined; await x.guesses.recheck('s'); expect(x.posts).toHaveLength(1); await x.guesses.ask('s'); await x.guesses.recheck('s'); expect(x.posts.at(-1)).toEqual({ session: 's', turn: 3 }); expect(x.shown.size).toBe(1)
    x.server.still = false; await x.guesses.recheck('s'); expect(x.shown.size).toBe(0); await x.guesses.ask('s'); x.stop(); expect(x.shown.size).toBe(0)
  })
  it('DSH 没给填字的接口：不问、不出灰字，只记一次日志，不往外抛', async () => {
    for (const handle of [null, { insertText: undefined }, { captureInsertion: undefined }]) { const x = rig(handle); await x.guesses.ask('s'); await x.guesses.ask('s'); expect([x.posts.length, x.shown.size, x.reports.length]).toEqual([0, 0, 1]) }
  })
})

describe('大页面', () => {
  const small = () => { const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('function ago(iso)'), to = source.indexOf('/** 列表里一行的说明文字', from); expect(from > 0 && to > from).toBe(true); return new Function(source.slice(from, to) + '; return { shownWhen, railLines }')() as { shownWhen(iso: string): string; railLines(levels: number[], room: number): Array<{ i: number; wide: number }> } }
  it('「⋯」最上面、清单里的时间：刚刚、几分钟前、昨天带几点、再早写日子；认不出的不写', () => {
    vi.useFakeTimers()
    try {
      const { shownWhen } = small(), at = (...d: [number, number, number, number, number]) => new Date(...d).toISOString()
      vi.setSystemTime(new Date(2026, 11, 26, 15, 0))
      for (const [d, said] of [[at(2026, 11, 26, 15, 0), '刚刚'], [at(2026, 11, 26, 14, 10), '50 分钟前'], [at(2026, 11, 26, 1, 5), '13 小时前'], [at(2026, 11, 25, 16, 20), '昨天 16:20'], [at(2026, 11, 25, 9, 5), '昨天 9:05'], [at(2026, 11, 20, 9, 0), '12 月 20 日'], [at(2025, 0, 3, 9, 0), '2025 年 1 月 3 日'], ['', ''], ['坏的', '']] as const) expect([d, shownWhen(d)]).toEqual([d, said])
      vi.setSystemTime(new Date(2026, 11, 26, 0, 20)); expect(shownWhen(at(2026, 11, 25, 23, 50))).toBe('30 分钟前')
    } finally { vi.useRealTimers() }
  })
  it('左边的目录：长短照标题级别；不到 3 个标题没有；放不下先收最深的，再放不下就不画', () => {
    const { railLines } = small(), wide = (levels: number[], room = 800) => railLines(levels, room).map(l => l.wide).join(' ')
    expect(wide([1, 2, 2, 2, 3, 2, 3, 3, 2, 3, 2, 3, 2, 2])).toBe('16 8 8 8 4 8 4 4 8 4 8 4 8 8')
    expect(wide([1, 2])).toBe(''); expect(wide([])).toBe(''); expect(wide([2, 2, 3])).toBe('8 8 4'); expect(wide([1, 1, 2])).toBe('8 8 4'); expect(wide([3, 2, 2])).toBe('4 8 8'); expect(wide([1, 3, 4])).toBe('16 8 4')
    const long = [1, ...Array.from({ length: 60 }, (_, i) => i % 6 ? 3 : 2)]
    expect(wide(long)).toHaveLength(121 + 1); expect(railLines(long, 200).map(l => l.i)).toEqual([0, 1, 7, 13, 19, 25, 31, 37, 43, 49, 55])
    expect(railLines(Array(60).fill(2), 300)).toHaveLength(60); expect(railLines(Array(60).fill(2), 200)).toEqual([])
  })
  const at = { owner: 'co', sessionId: 'b1', seat: 'tab2', folded: false, side: 'left', split: 2 / 3, item: { kind: 'file', title: 'a', path: 'C:/p/a.md' } }
  it('尺寸：窗口窄了先让对话不少于 320，再窄只显示一边；收起对话、右栏没有这个对话时内容占满；Windows 的标题栏不盖住', () => {
    const size = (w: number, h: number, more: object = {}, win: object = {}) => bigPageCore({ innerWidth: w, innerHeight: h, ...win }).measure({ ...at, ...more })
    expect(size(1707, 1019)).toMatchObject({ x: 40, y: 44, width: 1627, height: 931, show: 'both', left: 1084, chat: 542 })
    expect(size(820, 800)).toMatchObject({ show: 'both', chat: 320 })
    expect(size(700, 800)).toMatchObject({ narrow: true, show: 'left', left: 668, chat: 0 })
    expect(size(700, 800, { side: 'chat' })).toMatchObject({ show: 'chat', left: 0, chat: 668 })
    for (const more of [{ folded: true }, { seat: null }]) expect(size(1707, 1019, more)).toMatchObject({ show: 'left', left: 1627, chat: 0 })
    // 右上角那三个按钮能跟着压暗的，暗底铺满整个窗口；不能的，整条窗口标题栏都不压，不单单缺一个角
    expect(size(1280, 600, {}, { titlebar: 40, sample: true })).toMatchObject({ y: 46, top: 0 }); expect(size(1280, 600, {}, { titlebar: 40 })).toMatchObject({ y: 46, top: 40 }); expect(size(1280, 600)).toMatchObject({ top: 0 })
  })
  it('窗口右上角那三个按钮：跟着暗底分几步压暗，叠着弹窗更暗；都收掉以后，页首那条样式不能留着（DSH 是看它没了才涂回原来的颜色）；没有那块样本就什么都不放', () => {
    vi.useFakeTimers()
    try {
      const made: { textContent: string; on: boolean; remove(): void }[] = [], document = { createElement: () => { const el = { textContent: '', on: false, remove() { el.on = false } }; made.push(el); return el }, head: { appendChild: (el: { on: boolean }) => { el.on = true } } }
      const load = (sample: boolean) => { const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('    const caption = (() => {'), to = source.indexOf('\n    })()\n', from); return new Function('document', source.slice(from, to) + '\n    })(); return caption')({ ...document, querySelector: () => sample ? {} : null }) as { dim(alpha: number, ms?: number): (ms?: number) => void } }
      const now = () => made.filter(el => el.on).map(el => /#000 ([\d.]+)%/.exec(el.textContent)![1])
      const caption = load(true), off = caption.dim(0.4, 180); expect(now()).toEqual([]); vi.advanceTimersByTime(60); expect(Number(now()[0])).toBeGreaterThan(5); vi.advanceTimersByTime(200); expect(now()).toEqual(['40.0'])
      const box = caption.dim(0.5); expect(now()).toEqual(['70.0']); box(); expect(now()).toEqual(['40.0'])
      off(200); vi.advanceTimersByTime(90); expect(Number(now()[0])).toBeLessThan(20); vi.advanceTimersByTime(200); expect(now()).toEqual([]); off(); expect(now()).toEqual([])
      const none = load(false).dim(0.4); expect(now()).toEqual([]); none()
    } finally { vi.useRealTimers() }
  })
  it('大页面收场：样式等界面把它拿掉的那一次才撤（先撤会整张闪回来一帧）', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), mark = source.indexOf('      // ---- 样式：把右栏那一格、浮动面板摆到大页面里 ----'), paint = source.slice(source.indexOf('      const paint = () => {', mark), source.indexOf('      const update = (patch) =>', mark)), page = source.slice(source.indexOf('      function BigPage() {'), source.indexOf('      function BigFrame(props) {'))
    expect(paint).toContain('if (!at) { if (!frames) swept(); return }'); expect(paint).not.toContain('sheet.remove()') // 收场时这里不撤
    expect(source).toContain('const swept = () => { if (!now && !going && sheet) { sheet.remove(); sheet = null } }'); expect(source).toContain('seated: () => { frames++; return () => { frames--; swept() } },')
    expect(page).toContain('React.useEffect(() => bigPage.seated(), [])'); expect(page).toContain('effect(() => { if (!view) bigPage.swept() })'); expect(page.indexOf('bigPage.swept()')).toBeLessThan(page.indexOf('return view &&')) // hook 在 return 前面
  })
  it('能跑脚本的网页小窗连不到 dsh-app:：写上 sandbox 的那一刻就加上限制；只在桌面版装、最先装；拆得干净', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), a = source.indexOf('    // ---- 小窗的限制：开头 ----'), b = source.indexOf('    // ---- 小窗的限制：结尾 ----')
    expect(a).toBeGreaterThan(0); expect(b).toBeGreaterThan(a)
    const { guardFrames, FRAME_RULE } = new Function(source.slice(a, b) + '; return { guardFrames, testGuard, FRAME_RULE }')() as { guardFrames: (o: object) => { ok: boolean; why?: string; undo: () => void }; FRAME_RULE: string }
    // 限制里一个字都不许放行 dsh-app:，也不许有“什么都行”的写法；小窗里再套的只许 data、blob
    expect(FRAME_RULE).not.toMatch(/dsh-app|\*|'self'/); expect(FRAME_RULE).toMatch(/^default-src http: https: ws: wss: data: blob: 'unsafe-inline' 'unsafe-eval'; frame-src data: blob:$/)
    const rig = (csp = true) => {
      class El { attrs = new Map<string, string>(); setAttribute(n: string, v: string) { this.attrs.set(String(n).toLowerCase(), String(v)) } getAttribute(n: string) { return this.attrs.get(String(n).toLowerCase()) ?? null } }
      class Frame extends El {}
      if (csp) Object.defineProperty(Frame.prototype, 'csp', { get(this: El) { return this.getAttribute('csp') ?? '' }, configurable: true })
      const seen: unknown[] = [], win = { HTMLIFrameElement: Frame, Element: El, MutationObserver: class { observe(x: unknown) { seen.push(x) } disconnect() { seen.length = 0 } }, document: { querySelectorAll: () => [] } }
      return { win, Frame, seen }
    }
    const r = rig(), got = guardFrames({ win: r.win })
    expect(got.ok).toBe(true); expect(r.seen).toHaveLength(1)
    const risky = new r.Frame(); risky.setAttribute('sandbox', 'allow-scripts'); expect(risky.getAttribute('csp')).toBe(FRAME_RULE) // React 就是这样先写属性的
    const more = new r.Frame(); more.setAttribute('sandbox', 'allow-forms ALLOW-SCRIPTS allow-popups'); expect(more.getAttribute('csp')).toBe(FRAME_RULE)
    risky.setAttribute('csp', "default-src *"); expect(risky.getAttribute('csp')).toBe(FRAME_RULE) // 想换一条宽松的，换不掉
    const still = new r.Frame(); still.setAttribute('sandbox', ''); expect(still.getAttribute('csp')).toBeNull() // 不跑脚本的（缩略图、开关关着）不碰
    const same = new r.Frame(); same.setAttribute('sandbox', 'allow-scripts allow-same-origin'); expect(same.getAttribute('csp')).toBeNull()
    const plain = new r.Frame(); plain.setAttribute('src', 'about:blank'); expect(plain.getAttribute('csp')).toBeNull()
    got.undo(); const after = new r.Frame(); after.setAttribute('sandbox', 'allow-scripts'); expect(after.getAttribute('csp')).toBeNull(); expect(r.seen).toHaveLength(0) // 拆掉以后原样
    expect(Object.getOwnPropertyNames(r.Frame.prototype).sort()).toEqual(['constructor', 'csp'])
    const old = rig(false), none = guardFrames({ win: old.win }); expect(none.ok).toBe(false); expect(String(none.why)).toContain('csp') // 浏览器不认这个属性：照实说没装上，页面原样
    const f = new old.Frame(); f.setAttribute('sandbox', 'allow-scripts'); expect(f.getAttribute('csp')).toBeNull()
    // 只在桌面版装（dsh-app: 是桌面窗口的地址）；界面入口里它排第一个；没装上、没拦住的要标成坏了的一块；自检页有它那一行
    const guard = source.slice(source.indexOf('    const frameGuard = (() => {'), source.indexOf("    /**\n     * 地址栏是一个表单"))
    expect(guard).toContain("location.protocol !== 'dsh-app:') return undefined"); expect(guard).toContain("testGuard('dsh-app://app/favicon.svg')")
    expect(guard).toContain("new Error(state.why || '没装上'), true)"); expect(guard).toContain("没拦住：小窗里的网页还连得到 DSH 自己的地址'), true)")
    const entry = source.slice(source.indexOf('      apply(ctx) {'))
    expect(entry.indexOf("part('网页小窗', () => ctx.effect(() => frameGuard.start()))")).toBeGreaterThan(0); expect(entry.indexOf("part('网页小窗'")).toBeLessThan(entry.indexOf('ctx.effect(() => watchErrors())'))
    expect(source).toContain('[...checks, ...frameGuard.check()].map(checkRow)')
  })
  it('大页面开和关：右边那一格挪之前先留一张样子盖在原处，挪完当场不再留新的；留不了的当场挪；等不到也照样挪，只挪一次', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), cut = (a: string, b: string) => { const i = source.indexOf(a); expect(i).toBeGreaterThan(0); return source.slice(i, source.indexOf(b, i)) }
    const carry = cut('      const atOnce = (run)', '      const update = (patch)')
    const rig = (more: { none?: boolean; hidden?: boolean; calm?: boolean; seat?: null } = {}) => {
      const said: string[] = [], sheets: Array<{ textContent: string; remove: () => void }> = [], timers: Array<() => void> = []; let shoot = () => undefined as unknown, end = () => undefined as unknown
      const never = { then: () => undefined, catch: () => undefined }, document = { hidden: Boolean(more.hidden), createElement: () => ({ textContent: '', remove() { sheets.splice(sheets.indexOf(this), 1) } }), head: { appendChild: (e: never) => { sheets.push(e) } }, ...more.none ? {} : { startViewTransition: (fn: () => void) => { shoot = fn; return { ready: never, updateCallbackDone: never, finished: { then: (fn: () => void) => { end = fn } } } } } }
      const go = new Function('window', 'document', 'seatEl', 'section', 'spotOf', 'measure', 'BIG', 'MIDDLE', 'safely', 'later', 'reactDom', 'setTimeout', 'clearTimeout', carry + '; return carry')({ matchMedia: () => ({ matches: Boolean(more.calm) }) }, document, () => ({ getBoundingClientRect: () => ({ x: 0, y: 0 }) }), () => more.seat === null ? null : { getBoundingClientRect: () => ({ x: 0, y: 0 }) }, () => 'SEAT', () => ({ x: 0, y: 0, width: 10, height: 10 }), { open: 180, close: 200 }, 'middle', (_: string, fn: () => void) => fn, () => undefined, { flushSync: (fn: () => void) => { said.push('当场画'); fn() } }, (fn: () => void) => { timers.push(fn); return timers.length }, () => { timers.length = 0 })
      go({ owner: 'co' }, 't1', true, () => { said.push('挪') }); return { said, sheets, timers, shoot: () => shoot(), end: () => end() }
    }
    const r = rig(), named = (x: string) => x.includes('SEAT{view-transition-name:')
    expect(r.said).toEqual([]); expect(named(r.sheets[0].textContent)).toBe(true); expect(r.sheets[0].textContent).toContain(':root{view-transition-name:none!important}') // 先留；整页的不留
    r.shoot(); expect(r.said).toEqual(['当场画', '挪']); expect(named(r.sheets[0].textContent)).toBe(false); expect(r.sheets[0].textContent).toContain('::view-transition-old(tercet-dsh-big-talk)')
    expect(r.sheets[0].textContent).toContain('animation-play-state:paused'); r.timers.at(-1)!(); expect(r.sheets[0].textContent).not.toContain('animation-play-state:paused') // 外框、左边停在头一帧等那张样子，两边同一帧开始淡；等不到也放开
    r.end(); expect(r.sheets).toEqual([])
    for (const more of [{ none: true }, { hidden: true }, { calm: true }, { seat: null }]) { const x = rig(more); expect(x.said).toEqual(['挪']); expect(x.sheets).toEqual([]) }
    const slow = rig(); slow.timers[0](); slow.shoot(); expect(slow.said).toEqual(['当场画', '挪'])
    // 开、关都走它：真的挪（paint 叫右边那一格换地方）只写在交给它的那一段里
    const enter = cut('      const enter = (', '      /** 大页面露出来了：'), close = cut('      const close = (then)', '      /** DSH 原来的打开方式。 */')
    expect(enter).toContain('else carry(now, moves(now), false, show)'); expect(enter.indexOf('fill(known(now, now.item)); paint()')).toBeGreaterThan(enter.indexOf('const show = () => {')); expect(close.indexOf('going = {')).toBeGreaterThan(close.indexOf('carry(now, '))
    expect(cut('      const paint = () => {\n        if (arriving)', '\n        const at')).toContain('if (arriving) return'); expect(source).toContain('view: () => !arriving && (now || going) ?')
  })
  it('从「产出」点开：两边的内容都出来、不再动了，整张才露出来；一直没好的到时候也露；没等到开就关了、换了的不露', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), i = source.indexOf('      const arrived = () => {'), j = source.indexOf('      /** 右栏没开着这个分支', i); expect(i > 0 && j > i).toBe(true)
    const rig = () => {
      const said: string[] = [], timers: Array<() => void> = [], page = { nodes: 0, high: 886, reading: true }; let clock = 0
      const box = { querySelector: () => page.nodes ? {} : null, get scrollHeight() { return page.high }, scrollTop: 0 }, front = { querySelector: (q: string) => q.includes('正在读取') ? page.reading ? {} : null : { scrollHeight: 500 }, querySelectorAll: () => [] }
      const x = new Function('start', 'boxOf', 'document', 'section', 'BIG', 'Date', 'later', 'atOnce', 'paint', 'say', 'reading', 'let now = start;' + source.slice(i, j) + '; return { go: together, set: (x) => { now = x } }')({ lent: 'b', waiting: true }, () => ({ box }), { querySelector: () => front }, () => null, { wait: 500 }, { now: () => clock }, (fn: () => void) => { timers.push(fn) }, (fn: () => void) => { fn() }, () => { said.push('露') }, () => undefined, () => null)
      x.go(() => undefined); return { said, page, set: x.set, tick: (ms = 16) => { clock += ms; for (const fn of timers.splice(0)) fn() }, left: () => timers.length }
    }
    const r = rig(); r.page.reading = false; r.tick(); r.tick(); expect(r.said).toEqual([]) // 左边先好了：等右边
    r.page.nodes = 3; r.tick(); r.page.high = 1200; r.tick(); expect(r.said).toEqual([]); r.tick(); expect([r.said, r.left()]).toEqual([['露'], 0]) // 字刚出来还在排，不动了才露
    const slow = rig(); slow.tick(499); expect(slow.said).toEqual([]); slow.tick(1); expect(slow.said).toEqual(['露'])
    for (const now of [null, { lent: 'c', waiting: true }]) { const x = rig(); x.set(now); x.tick(600); expect([x.said, x.left()]).toEqual([[], 0]) }
  })
  it('边都落在屏幕真的像素上：各种缩放、窗口宽度下，右边的对话正好到外框的右边', () => {
    for (const dpr of [1, 1.25, 1.5, 1.75, 2]) for (const w of [1280, 1536, 1707, 2200]) {
      const m = bigPageCore({ innerWidth: w, innerHeight: 1019, devicePixelRatio: dpr }).measure(at), whole = (v: number) => Math.abs(v * dpr - Math.round(v * dpr)) < 1e-6
      expect([dpr, w, [m.x, m.y, m.x + m.width, m.y + m.height, m.y + m.head, m.x + m.left, m.rule].every(whole)]).toEqual([dpr, w, true]); expect(m.left + m.rule + m.chat).toBeCloseTo(m.width, 9)
    }
  })
  it('右栏里看得到谁，不看 DSH 的 active()：大页面、浮动窗口开着时它是别的页，右栏里的分支照样算看得到；收起的、翻到后面的、别的对话的不算', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('    function tabsInView('), to = source.indexOf('    /** 用户这会儿正看着的分支', from), picked = new Map([['co', 't1']])
    const seat = (id: string, host = 'dock', more: { hidden?: boolean; inert?: boolean; owner?: string } = {}) => ({ inert: Boolean(more.inert), parentElement: { hidden: Boolean(more.hidden), getAttribute: () => host }, closest: () => ({ getAttribute: () => more.owner ?? 'session-co' }), getAttribute: () => id })
    const tabs = [{ id: 'a', kind: 'tercet-dsh' }, { id: 'b', kind: 'subagentchat', contentId: 'dsh-resource://subagentchat/session/session-b2?x' }, { id: 'c', kind: 'file' }]
    const see = (seats: object[], active: string, open = true) => new Function('document', 'selection', 'sessionKey', 'TAB_KIND', source.slice(from, to) + '; return (sr) => tabsInView(sr).map(branchOnTab)')({ querySelectorAll: () => seats }, picked, (id: string) => String(id).replace(/^session-/, ''), 'tercet-dsh')({ mounted: { getSnapshot: () => 'session-co' }, isExpanded: () => open, active: () => tabs.find(t => t.id === active), tabsIn: () => tabs })
    expect(see([seat('a')], 'a')).toEqual(['t1']); expect(see([seat('a'), seat('c', 'float')], 'c')).toEqual(['t1', undefined]) // 大页面开之前、开着时
    expect(see([seat('a'), seat('b')], 'b')).toEqual(['t1', 'session-b2']); expect(see([seat('a', 'dock', { hidden: true, inert: true }), seat('b')], 'b')).toEqual(['session-b2'])
    expect(see([seat('a'), seat('b', 'float')], 'b', false)).toEqual(['session-b2']); expect(see([seat('a', 'dock', { owner: 'session-x' })], '')).toEqual([])
    picked.clear(); expect(see([seat('a')], 'c')).toEqual(['', undefined])
  })
  it('DSH 的右栏少了要用的接口：说清楚、不接管，文件照 DSH 原来的办法打开，网页开到外面', () => {
    const opened: unknown[] = [], big = bigPageCore({ innerWidth: 1, innerHeight: 1, open: (...a: unknown[]) => { opened.push(a) } }), sr = { openResource(address: string, options: unknown) { opened.push([this === sr, address, options]) } }
    const before = sr.openResource
    expect(() => big.start(sr, undefined)).toThrow('少了大页面要用的接口')
    expect(sr.openResource).toBe(before)
    big.open('b1', { kind: 'file', title: 'x', path: 'C:\\我的 项目\\a#1.md', line: 3 }); big.open('b1', { kind: 'url', title: 'x', url: 'https://example.com/' })
    expect(opened).toEqual([[true, 'dsh-resource://file/session/b1/C:/%E6%88%91%E7%9A%84%20%E9%A1%B9%E7%9B%AE/a%231.md', { params: { line: 3 } }], ['https://example.com/', '_blank', 'noopener,noreferrer']])
    expect(big.current()).toBeNull()
  })
  it('正看着的是分支交过的第几项：有编号认编号；从链接点开的，同一个文件、同一个网址就是那一项；没交过的不算。交过的在这个分支自己的那一份状态里，不在中控那一份里', () => {
    const big = bigPageCore({}, { co: [{ sessionId: 'session-b1' }, { sessionId: 'session-b2' }], 'session-b1': [{ sessionId: 'session-b2' }, { sessionId: 'session-b1', shown: [{ id: 'a', kind: 'file', path: 'C:\\p\\A.md' }, { id: 'b', kind: 'text' }, { id: 'c', kind: 'url', url: 'https://x.y/' }] }] })
    const which = (item: object, more: object = {}) => big.place({ ...at, item, ...more }).i
    // 图片单独数，左右只在图片之间走：同一张交过两次算一张，正看着的是哪张卡片就留哪张，不然留后交的
    const pic = (id: string, path: string) => ({ id, kind: 'file', path }), many = bigPageCore({}, { b1: [{ sessionId: 'b1', shown: [pic('1', 'C:\\p\\一.png'), pic('d', 'C:\\p\\a.md'), pic('2', 'C:\\p\\二.JPG'), pic('3', 'C:\\p\\一.png'), pic('v', 'C:\\p\\v.mp4'), pic('4', 'C:\\p\\三.webp')] }] })
    const seen = (item: object) => { const { list, i, unit } = many.place({ ...at, item }); return [list.map((s: { id: string }) => s.id).join(''), i, unit] }
    expect([seen(pic('1', 'C:\\p\\一.png')), seen(pic('3', 'C:\\p\\一.png')), seen({ kind: 'file', path: 'c:/p/一.png' }), seen(pic('4', 'C:\\p\\三.webp')), seen(pic('v', 'C:\\p\\v.mp4'))]).toEqual([['124', 0, '张'], ['324', 0, '张'], ['324', 0, '张'], ['324', 2, '张'], ['dv', 1, '项']])
    // 文件没了的不算；正看着的那张没了还在数里面，翻走以后才不算。和标签一个数：两处用的是同一个 picturesIn
    const g = globalThis as any; g.window = { __TERCET_DSH_TEST_STATE__: { pictures: { 'C:\\p\\二.JPG': { why: 'gone' }, 'C:\\p\\三.webp': { why: 'big' } } } }
    try { const some = bigPageCore(g.window, { b1: [{ sessionId: 'b1', shown: [pic('1', 'C:\\p\\一.png'), pic('2', 'C:\\p\\二.JPG'), pic('4', 'C:\\p\\三.webp')] }] }), ids = (item: object) => { const { list, i } = some.place({ ...at, item }); return [list.map((s: { id: string }) => s.id).join(''), i] }
      expect([ids(pic('1', 'C:\\p\\一.png')), ids(pic('2', 'C:\\p\\二.JPG')), ids({ kind: 'file', path: 'c:/p/二.jpg' }), ids(pic('4', 'C:\\p\\三.webp'))]).toEqual([['14', 0], ['124', 1], ['124', 1], ['14', 1]]) } finally { delete g.window }
    expect([which(at.item), which({ kind: 'text', id: 'b' }), which({ kind: 'url', url: 'https://x.y/' }), which({ kind: 'text' }), which({ kind: 'file', path: 'C:/p/b.md' }), which(at.item, { sessionId: 'b2' })]).toEqual([0, 1, 2, -1, -1, -1])
  })
})

describe('client.js', () => {
  it('没有用到没定义的名字：这种错要走到那一行才出来，平时看不见', () => {
    const ts = require('typescript') as typeof import('typescript'), file = join(here, '..', 'client.js'), program = ts.createProgram([file], { allowJs: true, checkJs: true, noEmit: true, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [] })
    expect(program.getSemanticDiagnostics(program.getSourceFile(file)).filter(d => [2304, 2552, 18004].includes(d.code)).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '))).toEqual([])
  }, 30_000)
  it('registers the dock, the panel tab type, its body and title', () => {
    const { registered, slots, tabTypes, menus } = loadClient()
    expect(registered.id).toBe('tercet-dsh')
    expect(tabTypes).toEqual([expect.objectContaining({ id: 'tercet-dsh/panel', kind: 'tercet-dsh' }), expect.objectContaining({ id: 'tercet-dsh-context', kind: 'tercet-dsh-context' }), expect.objectContaining({ id: 'tercet-dsh-big', kind: 'tercet-dsh-big' })])
    const guide = tabTypes[0].guide
    expect(guide).toHaveLength(1)
    expect(guide[0].title()).toBe('讨论串')
    expect(renderToStaticMarkup(React.createElement(guide[0].icon, { size: 20 }))).toContain('<svg')
    expect(Object.keys(slots).sort()).toEqual(['conversation.chat.turnTail', 'conversation.input.dock', 'conversation.input.right', 'conversation.session.header.actions', 'conversation.session.header.utilities', 'tercet-dsh.branch.conversation', 'main:tercet-dsh-projects', 'shell.overlay', 'shell.overlay#tercet-dsh-attach', 'shell.overlay#tercet-dsh-big', 'shell.overlay#tercet-dsh-export', 'shell.overlay#tercet-dsh-project', 'sidebar.panellist:tercet-dsh-projects', 'sidebar.right.pane.tab.title:tercet-dsh-context', 'sidebar.right.pane.tab.title:tercet-dsh/panel', 'sidebar.right.pane.tab:tercet-dsh-big', 'sidebar.right.pane.tab:tercet-dsh-context', 'sidebar.right.pane.tab:tercet-dsh/panel', ...['chart_insert', 'chart_update', 'finish', 'image', 'insert', 'new', 'outline', 'read', 'replace', 'section'].map(n => 'tool.call.toolview:thread_doc_' + n), 'tool.call.toolview:thread_draft', 'tool.call.toolview:thread_read_earlier', 'tool.call.toolview:thread_revise', 'tool.call.toolview:thread_show'].sort())
    expect(slots['shell.overlay'].options.id).toBe('tercet-dsh-setup')
    expect(slots['sidebar.right.pane.tab:tercet-dsh/panel'].options.children).toEqual({ 'tercet-dsh.branch.conversation': { kind: 'single', scope: 'session' } })
    expect(menus.map(m => m.id)).toEqual(['session.tercet-dsh-delete', 'session.tercet-dsh-attach'])
    const [action] = menus[0].resolve({ sessionId: 's', displayTitle: 't' })
    expect(action).toMatchObject({ label: '删除会话', danger: true, afterContent: true })
    expect(menus[0].order).toBeGreaterThan(600)
    // 后台还没说哪些对话移进了哪个项目：会话菜单里只有「删除会话」，和以前一样
    expect(menus[1].resolve({ sessionId: 's', displayTitle: 't' })).toEqual([])
  })

  it('项目图标：id 不重复，每一笔都画在 24 格里', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('const PROJECT_ICONS = ['), end = '\n      ]'
    const icons = new Function('h', source.slice(at, source.indexOf(end, at) + end.length) + '; return PROJECT_ICONS')((type: string, props: any) => ({ type, props })) as { id: string; label: string; words?: string; draw: () => { type: string; props: any }[] }[]
    /** 一条路径经过的点（控制点也算），相对坐标换成绝对的。 */
    const points = (d: string) => {
      const seen: number[] = [], size: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, a: 7, z: 0 }
      let x = 0, y = 0
      for (const [, op, rest] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
        const kind = op.toLowerCase(), n = size[kind], all = (rest.match(/-?\d*\.?\d+/g) ?? []).map(Number)
        expect([d, op, n ? all.length % n : all.length]).toEqual([d, op, 0])
        for (let i = 0; i < all.length; i += n) {
          const step = kind === 'a' ? all.slice(i + 5, i + 7) : all.slice(i, i + n), [ox, oy] = op === kind ? [x, y] : [0, 0]
          if (kind === 'h') x = ox + step[0]
          else if (kind === 'v') y = oy + step[0]
          else for (let j = 0; j < step.length; j += 2) { x = ox + step[j]; y = oy + step[j + 1]; seen.push(x, y) }
          seen.push(x, y)
        }
      }
      return seen
    }
    expect(icons.length).toBeGreaterThanOrEqual(10)
    expect(new Set(icons.map(i => i.id)).size).toBe(icons.length)
    for (const { id, label, words, draw } of icons) {
      expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/); expect(label).toBeTruthy(); expect([id, typeof words]).toEqual([id, 'string'])
      for (const { type, props } of draw()) {
        expect([id, ['path', 'circle'].includes(type)]).toEqual([id, true])
        const at = type === 'path' ? points(props.d) : [props.cx - props.r, props.cx + props.r, props.cy - props.r, props.cy + props.r]
        expect([id, at.length > 0, at.every(n => n >= 0 && n <= 24)]).toEqual([id, true, true])
      }
    }
  })

  it('图标的颜色：和后台认的九个一样；浅色、深色底上，连选中那格的灰底，都看得见', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('const ICON_COLORS = ['), end = '\n      ]'
    const colors = new Function(source.slice(at, source.indexOf(end, at) + end.length) + '; return ICON_COLORS')() as { id: string; label: string; light: string; dark: string }[]
    expect(colors.map(c => c.id)).toEqual(ICON_COLORS); expect(new Set(colors.map(c => c.label)).size).toBe(9)
    const light = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
    const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
    // 浅底上的下限放得低：用户两次要颜色更鲜（“颜色有点浅，不显眼”“再更加鲜艳 24%”），鲜的黄、橙、绿、青在白底上到不了 3:1。再低就是看不见了，这一条守着
    for (const c of colors) for (const [color, under, least] of [[c.light, '#ffffff', 1.6], [c.light, '#e8e8e8', 1.6], [c.dark, '#151517', 3], [c.dark, '#4a4a4b', 3]] as const) expect([c.id, under, contrast(color, under) >= least]).toEqual([c.id, under, true])
  })

  it('你说的话的底色跟着图标的颜色：每种颜色都配了一块，和原来的浅蓝一样亮、一样淡，字看得一样清；没选颜色的就是原来的浅蓝', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('const BUBBLES = {'), to = source.indexOf('const ROOM_CSS = ')
    const { BUBBLES, BUBBLE_CSS } = new Function(source.slice(from, to) + '; return { BUBBLES, BUBBLE_CSS }')() as { BUBBLES: Record<string, string[]>; BUBBLE_CSS: string }
    expect(Object.keys(BUBBLES)).toEqual(['none', ...ICON_COLORS]); expect(BUBBLES.none).toEqual(['220, 234, 250', '38, 56, 82'])
    const linear = (text: string) => text.split(', ').map((c) => { const v = Number(c) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 })
    /** OKLab 的亮度和浓淡 */
    const look = (text: string) => { const [r, g, b] = linear(text), l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b); return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s)] }
    const contrast = (a: string, b: string) => { const [x, y] = [a, b].map((c) => { const [r, g, bl] = linear(c); return 0.2126 * r + 0.7152 * g + 0.0722 * bl }).sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
    for (const [id, pair] of Object.entries(BUBBLES)) pair.forEach((c, i) => {
      const [light, strong] = look(c), [L, S] = look(BUBBLES.none[i]), ink = ['24, 23, 21', '236, 236, 234'][i]
      expect(Math.abs(light - L), id).toBeLessThan(0.006); expect(id === 'gray' ? strong : Math.abs(strong - S), id).toBeLessThan(0.006)
      expect(contrast(c, ink) / contrast(BUBBLES.none[i], ink), id).toBeGreaterThan(0.97)
    })
    // 只管项目里的对话；没选颜色的那条不带颜色的编号，别的都比它更具体，盖得过它
    for (const line of BUBBLE_CSS.split('\n')) expect(line).toMatch(/^body\[data-tercet-dsh-look\](\[data-ds-dark-theme\])? \[data-tercet-dsh-room\](\[data-tercet-dsh-tint="[a-z]+"\])? \{ --dsw-specific-bubble: rgb\([\d, ]+\); \}$/)
    // 画气泡的底色只有这一个来源
    expect(source.match(/220, 234, 250|38, 56, 82/g)!.length).toBe(3)
  })

  it('找图标：名字、id、words 都认，不分大小写；几个词要都对得上；没有就是没有', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('function findIcons(')
    const find = new Function(source.slice(at, source.indexOf('\n      }', at) + 8) + '; return findIcons')() as (all: object[], query: string) => { id: string }[]
    const all = [{ id: '', label: '文件夹', words: 'folder' }, { id: 'paper-boat', label: '纸船', words: '小船 sail' }, { id: 'kite', label: '风筝' }], ids = (query: string) => find(all, query).map(x => x.id)
    expect(ids('')).toEqual(['', 'paper-boat', 'kite']); expect(ids('  ')).toHaveLength(3)
    for (const query of ['纸', 'BOAT', 'sail', 'paper boat', '小船 paper']) expect([query, ids(query)]).toEqual([query, ['paper-boat']])
    expect(ids('Folder')).toEqual(['']); expect(ids('风 船')).toEqual([]); expect(ids('undefined')).toEqual([])
  })

  it('左栏项目那一行的图标：颜色写死，不跟 DSH 给“正开着”的那种蓝走；没选颜色就是平时那一档灰', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('const rowOf = (id)')
    const css = new Function(source.slice(at, source.indexOf('/** projects：后台说的各个项目', at)) + '; return projectRowCss')() as (id: string, icon: string, color: string) => string
    const first = (icon: string, color: string) => css('w', icon, color).split('\n').filter(line => /^\S+ \S+ > span:nth-child\(1\):has\(> svg\) \{/.test(line))
    for (const icon of ['', '<svg/>']) {
      expect(first(icon, '')).toEqual([expect.stringContaining('color: var(--dsw-alias-label-tertiary, #9ca3af) !important')])
      expect(first(icon, 'light-dark(#111, #eee)')).toEqual([expect.stringContaining('color: light-dark(#111, #eee) !important')])
    }
    expect(css('w', '<svg/>', '')).toContain('background: currentColor; mask: url(')
  })

  it('把普通对话移进项目：左栏会话菜单里「移入项目…」「移出项目」，选项目的弹窗，右栏分支后面的一组', async () => {
    const g = globalThis as any, before = g.fetch, posted: any[] = [], quietly = console.error
    const attach = { on: true, no: ['session-first-coord'], projects: [{ id: 'p', name: '演示', chats: ['session-in-p'] }, { id: 'q', name: '另一个', chats: [] }, { id: 'old', name: '归档的', archived: true, chats: ['in-old'] }] }
    g.fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST' && url === '/api/tercet-dsh/attach-chat') posted.push(JSON.parse(init.body!))
      const body = url === '/api/tercet-dsh/events' ? { ok: true, projects: [{ id: 'p', workRepo: 'D:\\work\\p', coordinatorSessionId: 'c', alive: true }], attach, notices: [] }
        : url === '/api/tercet-dsh/attach-chat' ? { ok: true, there: JSON.parse(init!.body!).sessionId !== 'gone', attach: { on: true, projects: [{ id: 'p', name: '演示', chats: [] }] } } : { ok: true }
      return { ok: true, status: 200, json: async () => body }
    }
    const rows: Record<string, object> = { sub: { origin: 'subagent' }, side: { origin: 'side' }, 'in-repo': { cwd: 'd:/work/p/' }, plain: { cwd: 'D:\\别处', projectionValues: { agentPreset: 'default' } }, 'dup-coord': { cwd: 'D:\\项目文件夹', projectionValues: { agentPreset: 'thread-coordinator' } } }
    const sessions = { list: { getSnapshot: () => ({ byId: rows }) } }
    let effects: unknown[] = []
    console.error = () => undefined
    try {
      const { slots, menus, effects: started } = loadClient(undefined, { sessions })
      effects = started
      await new Promise(resolve => setTimeout(resolve, 30))
      const labels = (sessionId: string) => menus[1].resolve({ sessionId, displayTitle: '导出为什么慢' }).map((i: { label: string }) => i.label)
      // 普通对话：移入；移进了的：移出，还有别的项目就能换；归档的项目不在可选的里面，但移进它的照样能移出
      expect(labels('plain')).toEqual(['移入项目…']); expect(labels('unknown-to-the-list')).toEqual(['移入项目…'])
      expect(labels('in-p')).toEqual(['移到别的项目…', '移出项目']); expect(labels('in-old')).toEqual(['移到别的项目…', '移出项目'])
      // 项目自己的对话（讨论串、开在工作仓库里的）、子对话，还有以前的、重复的讨论串（DSH 清单里带着模式的，和后台查出来的）：没有这两项
      for (const id of ['c', 'session-c', 'sub', 'side', 'in-repo', 'dup-coord', 'first-coord']) expect([id, labels(id)]).toEqual([id, []])
      // 菜单项不带图标、不是红的；每一项都有失败时的说法
      for (const item of menus[1].resolve({ sessionId: 'in-p', displayTitle: 't' })) expect(item).toEqual({ id: expect.any(String), label: expect.any(String), failureLabel: expect.any(String), run: expect.any(Function) })
      expect(menus[1].order).toBeLessThan(menus[0].order)
      // 点「移入项目…」：弹出选项目的窗口，列的是能移进去的项目
      const Picker = slots['shell.overlay#tercet-dsh-attach'].component
      expect(renderToStaticMarkup(React.createElement(Picker, {}))).toBe('') // 平时什么都不画
      g.__TERCET_DSH_TEST_ATTACH__ = { sessionId: 'plain', title: '导出为什么慢', projects: attach.projects.filter(p => !p.archived) }
      const dialog = renderToStaticMarkup(React.createElement(Picker, {})).replace(/<!-- -->/g, '')
      for (const text of ['role="dialog"', '把「导出为什么慢」移进哪个项目？', '它还是原来那个对话', '里面的话不算给项目下的命令', '>演示<', '>另一个<', '>取消<']) expect(dialog).toContain(text)
      expect(dialog).not.toContain('归档的')
      // 点「移出项目」：告诉后台，名单跟着换
      await menus[1].resolve({ sessionId: 'in-p', displayTitle: 't' })[1].run()
      expect(posted).toEqual([{ sessionId: 'in-p', on: false }])
      expect(labels('in-p')).toEqual(['移入项目…'])
      // 读会话清单出错：当没有这两项，不连累 DSH 自己的菜单
      sessions.list.getSnapshot = () => { throw new Error('清单变了') }
      expect(labels('plain')).toEqual([])
      // 右栏：排在分支各组后面的一组，一行一个，和空闲的分支那一行同一个样子；没有移进来的就没有这一组
      const Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
      const panel = (attached?: object[]) => {
        g.__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', ...attached ? { attached } : {} }, threads: [thread('idle', 'working')] }
        try { return renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete g.__TERCET_DSH_TEST_STATE__ }
      }
      const without = panel(), withTwo = panel([{ key: '对话-1', sessionId: 'plain', title: '导出为什么慢', at: now }, { key: '对话-2', sessionId: 'x', title: '登录页', at: now }])
      expect(without).not.toContain('移进来的对话')
      expect(withTwo.startsWith(without.slice(0, without.lastIndexOf('</div>')))).toBe(true) // 分支那几组一个字都没变，新的一组接在最后
      expect(withTwo).toContain('>移进来的对话 · 2<'); expect(withTwo.indexOf('>空闲 · 1<')).toBeLessThan(withTwo.indexOf('>移进来的对话 · 2<'))
      const rowOf = (html: string, title: string) => new RegExp('<div role="button" tabindex="0" title="[^"]*' + title + '[^"]*" style="([^"]*)">').exec(html)![1]
      expect(rowOf(withTwo, '导出为什么慢')).toBe(rowOf(withTwo, 'idle')); expect(rowOf(withTwo, '登录页')).toContain('padding:9px 12px')
      expect(withTwo).not.toMatch(/移出项目|打开对话/) // 平时用不着的不露：鼠标移上去点“⋯”才有
    } finally {
      for (const stop of effects) if (typeof stop === 'function') stop()
      g.fetch = before; console.error = quietly; delete g.__TERCET_DSH_TEST_ATTACH__; delete g.__TERCET_DSH_TEST_STATE__
    }
  })

  it('模型按钮只在项目对话里出现，中控的不带强度', () => {
    const { slots } = loadClient(), g = globalThis as any
    const render = (s: object) => { g.__TERCET_DSH_TEST_STATE__ = s; try { return renderToStaticMarkup(React.createElement(slots['conversation.input.right'].component, { tercetDshSessionId: 'c', sessionId: 'c' })) } finally { delete g.__TERCET_DSH_TEST_STATE__ } }
    const picker = render({ role: 'coordinator', project: { id: 'p', name: '演示', coordinatorSessionId: 'c', maxRunning: 3 }, model: { provider: 'p', model: '中控用的' }, threads: [] })
    expect(picker).toContain('中控用的'); expect(picker).not.toContain('思考强度')
    expect(render({ role: 'none' })).toBe('')
  })

  it('左栏「项目」排在插件(0)和自动化任务(10)之间，点开是整页', () => {
    const { slots } = loadClient()
    const entry = slots['sidebar.panellist:tercet-dsh-projects']
    expect(entry.options).toMatchObject({ order: 5, label: '项目' })
    expect(renderToStaticMarkup(React.createElement(entry.component, { size: 16 }))).toContain('width="16"')
    const Page = slots['main:tercet-dsh-projects'].component
    const render = (data: unknown) => { (globalThis as any).__TERCET_DSH_TEST_PROJECTS__ = data; try { return renderToStaticMarkup(React.createElement(Page, {})).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_PROJECTS__ } }
    const empty = render({ projects: [], essentials: { git: true, worktrees: false } })
    for (const text of ['已有文件夹', '克隆仓库', '空文件夹', '新建项目', 'Change requests &amp; worktrees']) expect(empty).toContain(text)
    const html = render({ essentials: { git: true, worktrees: true }, projects: [{
      id: 'p', name: '演示', liveFolder: 'D:\\demo', workRepo: 'W', exists: true, git: { branch: 'main', remote: 'https://github.com/a/b.git' }, createdAt: now, updatedAt: now,
      threads: [{ status: 'packaged', running: false }, { status: 'working', running: true }, { status: 'resolved', running: false }],
    }] })
    for (const text of ['演示', 'D:\\demo', 'main · github.com/a/b', '1 个在等你', '正在做 1 · 已完成 1', '搜索项目']) expect(html).toContain(text)
    expect(html).not.toContain('Change requests')
  })

  it('renders the overview: search row, 待你审阅 / 等你确认 cards, then collapsible groups', () => {
    const { slots } = loadClient()
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = {
      role: 'coordinator',
      project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' },
      threads: [
        thread('ask', 'waiting-user', { pendingQuestion: { question: '用哪种颜色？', options: ['红', '蓝'] } }),
        thread('pkg', 'packaged', { package: { name: 'demo-pkg', zipPath: 'C:\\dl\\demo-pkg.zip', base: 'a', head: 'b', paths: [] } }),
        thread('run', 'working', { running: true }),
        thread('idle', 'working', { running: false, summary: '改完了' }),
        thread('back', 'written-back'),
        thread('fin', 'resolved'),
      ],
    }
    const Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const html = renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' }))
    const text = html.replace(/<!-- -->/g, '')
    expect(text).toContain('>等你确认 · 1<')
    expect(text).toContain('>待你审阅 · 1<')
    expect(text).toContain('>正在做 · 1<')
    expect(text).toContain('>空闲 · 2<') // 写回后只是空闲，不算完成
    expect(text).toContain('>已完成 · 1<')
    expect(text).toContain('placeholder="搜索分支"')
    expect(text).toContain('“用哪种颜色？”')
    expect(text).toContain('去回答')
    expect(text).toContain('写回包已出好，改了 0 个文件。')
    expect(text).toContain('>写回到项目<')
    expect(text).toContain('先看改动')
    expect(text).toContain('已写回')
    expect(text).not.toContain('标题 fin') // 已完成默认收起
    expect(text).toContain('title="新建分支"')
    const Dock = slots['conversation.input.dock'].component
    const dock = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 'c' }))
    expect(dock).toContain('2 个分支在等你')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('remembers a collapsed group per project (coming back from a branch keeps it collapsed)', () => {
    const { slots } = loadClient()
    const store: Record<string, string> = {}
    ;(globalThis as any).localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } }
    store['tercet-dsh.collapsed-groups'] = JSON.stringify({ 'p:idle': true, 'p:done': false })
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = {
      role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' },
      threads: [thread('fin', 'resolved'), thread('idle', 'working', { running: false })],
    }
    const Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const html = renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '')
    expect(html).toContain('>空闲 · 1<') // 组标题还在
    expect(html).not.toContain('标题 idle') // 但保持收起
    expect(html).toContain('标题 fin') // 你展开过的“已完成”也记得
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
    delete (globalThis as any).localStorage
  })

  it('hides empty groups; only an explicitly completed branch is 已完成', () => {
    const { slots } = loadClient()
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = {
      role: 'coordinator',
      project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' },
      threads: [thread('only', 'resolved', { running: true })],
    }
    const Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const html = renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' }))
    const text = html.replace(/<!-- -->/g, '')
    for (const label of ['等你确认<', '待你审阅 ·', '正在做 ·', '空闲 ·']) expect(text).not.toContain('>' + label)
    expect(text).toContain('>已完成 · 1<')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('新副本的准备命令跑着的时候，右栏那一行写“正在准备副本”：和建副本时是同一句、同一个位置；跑完就没了', () => {
    const { slots } = loadClient(), Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const render = (threads: object[]) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads }
      try { return renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    // 从这一行写出来的标题（前面还有一次在悬停提示里）到下一行的标题之间，就是这一行的说明
    const row = (html: string, name: string) => html.slice(html.lastIndexOf('标题 ' + name)).split('标题 ')[1]
    const preparing = render([thread('prep', 'working', { running: true, preparing: true }), thread('busy', 'working', { running: true }), thread('new', 'starting')])
    expect(row(preparing, 'prep')).toContain('正在准备副本'); expect(row(preparing, 'new')).toContain('正在准备副本'); expect(row(preparing, 'busy')).not.toContain('正在准备副本')
    // 和建副本时那一句是同一种样子：没有另做一块
    const looks = [...preparing.matchAll(/<span style="([^"]*)">正在准备副本<\/span>/g)].map(m => m[1])
    expect(looks).toHaveLength(2); expect(new Set(looks).size).toBe(1)
    expect(render([thread('prep', 'working', { running: true })])).not.toContain('正在准备副本')
    // 闲着的分支被中控叫去重新出包、正在准备副本：也写这一句
    expect(row(render([thread('idle', 'working', { running: false, preparing: true })]), 'idle')).toContain('正在准备副本')
  })

  it('a completed branch shows only the 重新启用 banner; a working branch shows its checklist', () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'fin', project, threads: [thread('fin', 'resolved')] }
    const done = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's' }))
    expect(done).toContain('>已完成<')
    expect(done).toContain('重新启用')
    expect(done).not.toContain('写回到项目')
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'run', project, threads: [thread('run', 'working', { running: true })] }
    const todos = [
      { content: '读需求', status: 'completed' },
      { content: '改代码', status: 'in_progress' },
      { content: '跑测试', status: 'pending' },
    ]
    const working = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's', useProjection: () => todos }))
    // 计划卡片：做完的、正在做的、没做的都看得见
    for (const w of ['计划 1 / 3', '>读需求<', '>改代码<', '>跑测试<', 'aria-label="做完了"', 'aria-label="正在做"', 'aria-label="还没做"']) expect(working).toContain(w)
    expect(working).not.toContain('正在干活') // 没有要你处理的，不占地方
    expect(working).toContain('[data-conversation-session="s"] [data-testid="todo-panel"]{display:none}')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('已完成、副本收走了的分支：“已完成”后面多一行灰字，说清重新启用时会建回来、装的依赖和生成的文件不留；没收走的、没完成的都没有这一行', () => {
    const { slots } = loadClient(), Dock = slots['conversation.input.dock'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    const render = (self: string, t: object) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self, project, threads: [t] }
      try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's' })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const LINE = '副本已收走，重新启用时自动建回来（装的依赖、生成的文件不留）'
    const away = render('fin', thread('fin', 'resolved', { copyAway: true }))
    expect(away).toContain('>已完成<'); expect(away).toContain('重新启用'); expect(away.split('>' + LINE + '<').length - 1, '只说一遍').toBe(1)
    // 就是“已完成”那一行原有的说明位置：一段灰字，带着悬停时能看全的提示，没有另做一块
    expect(away).toMatch(new RegExp(`<span role="status" title="${LINE}" style="[^"]*color:[^"]*">${LINE}</span>`))
    expect(render('fin', thread('fin', 'resolved'))).not.toContain('副本已收走')
    // 撤销以后不再是“已完成”、副本还没建回来的：不占地方，用到它时自己建
    expect(render('pk', thread('pk', 'packaged', { copyAway: true, package: { name: 'x', zipPath: 'x.zip', base: 'a', head: 'b', paths: ['a.txt'] } }))).not.toContain('副本已收走')
  })
  it('a second 讨论串 in the same project shows the lock notice instead of working', () => {
    const { slots } = loadClient()
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'duplicate', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [] }
    const Dock = slots['conversation.input.dock'].component
    const html = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 'x' }))
    expect(html).toContain('每个项目只能有一个')
    expect(html).toContain('打开原来的讨论串')
    const Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const panel = renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'x' }))
    expect(panel).toContain('每个项目只能有一个')
    expect(panel).not.toContain('title="新建分支"')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('a conflicted branch offers 在最新代码上重做; a packaged one offers the two-step 写回到项目…', () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    const pkg = { name: 'demo-pkg', zipPath: 'C:\\dl\\demo-pkg.zip', base: 'a', head: 'b', paths: ['x.txt'], changes: [{ path: 'x.txt', type: 'M', added: 1, removed: 0 }] }
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'c1', project, threads: [thread('c1', 'conflict', { package: pkg })] }
    expect(renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's' }))).toContain('在最新代码上重做')
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'p1', project, threads: [thread('p1', 'packaged', { package: pkg })] }
    const html = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's' }))
    expect(html).toContain('>写回到项目<')
    expect(html).toContain('先看改动')
    expect(html).toContain('新增 0，修改 1，删除 0')
    expect(html).not.toContain('确认写回') // 第二步要先检查才出现
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('直接改项目要删文件时先停下等确认', async () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    try {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = {
        role: 'thread', self: 'd', project,
        threads: [thread('d', 'waiting-user', { direct: true, directPaused: true, package: { name: 'pkg', zipPath: 'C:\\dl\\pkg.zip', base: 'a', head: 'b', paths: ['gone.txt'], changes: [{ path: 'gone.txt', type: 'D', oldBlob: 'x' }] } })],
      }
      const paused = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's' }))
      expect(paused).toContain('要删除 1 个文件，等你确认')
      expect(paused).toContain('会从项目里删掉：gone.txt')
      expect(paused).toContain('确认写回')
    } finally {
      delete (globalThis as any).__TERCET_DSH_TEST_STATE__
    }
  })
  it('shows the 项目指令 button only in the coordinator header', () => {
    const { slots } = loadClient()
    const Button = slots['conversation.session.header.utilities'].component
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [] }
    expect(renderToStaticMarkup(React.createElement(Button, { tercetDshSessionId: 'c' }))).toContain('项目指令')
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'x', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [] }
    expect(renderToStaticMarkup(React.createElement(Button, { tercetDshSessionId: 's' }))).toBe('')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })

  it('这一轮开的分支和提议显示在那一轮对话下面；别的轮次、别的会话不显示', () => {
    const { slots } = loadClient()
    const at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString(), turn = (a: number, b?: number) => ({ start: { time: Date.parse(at(a)) }, ...b === undefined ? {} : { end: { time: Date.parse(at(b)) } } })
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', suggestions: [{ id: 's1', title: '补测试', goal: '补两种情况', done: ['过'], level: 'light', at: at(5) }, { id: 's2', title: '查原因', goal: '慢在哪', done: ['说清'], level: 'hard', at: at(5) }] }
    const threads = [thread('one', 'packaged', { createdAt: at(6), package: { name: 'x', zipPath: 'x.zip', base: 'a', head: 'b', paths: [] } }), thread('later', 'working', { createdAt: at(50) }), thread('picked', 'working', { createdAt: at(60), origin: at(5), running: true })]
    const Tail = slots['conversation.chat.turnTail'].component
    const show = (role: string, t: unknown) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project, threads }; try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: t })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const html = show('coordinator', turn(0, 10))
    for (const text of ['标题 one', '做完了，等你看改动', '标题 picked', '补测试', '查原因', '全部开始']) expect(html).toContain(text)
    expect(html).not.toContain('标题 later')
    expect(show('coordinator', turn(40, 55))).toContain('标题 later')
    expect(show('coordinator', turn(100, 110))).toBe('')
    expect(show('thread', turn(0, 10))).toBe('')
  })

  it('分支问你的问题，中控的对话里不画卡片：以前记过的轮次也只剩分支名；中控自己问的照旧有卡片，“个分支在等你”那一行还在', () => {
    const { slots } = loadClient(), items = [{ question: '手机上要不要也能排？', options: [{ label: '要' }, { label: '不用' }] }]
    const waiting = thread('ask', 'waiting-user', { pendingQuestion: { question: items[0].question, options: ['要', '不用'], at: 5, items }, asked: [{ at: 5, items }] }), done = thread('done', 'working', { asked: [{ at: 6, items, answers: ['要，手机和电脑都能用'] }] })
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', turnFrom: { 1: ['ask', 'done'] }, turnHow: { 1: { ask: 'question', done: 'question' } }, turnCards: { 1: [{ id: 'ask', at: 5 }, { id: 'done', at: 6 }] } }
    const show = (slot: string, extra: object = {}) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { ...project, ...extra }, threads: [waiting, done] }; try { return renderToStaticMarkup(React.createElement(slots[slot].component, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: 1 }, end: { time: 2 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    // 这一轮下面什么都不剩（分支名在这一轮的开头，见 WokenBy）；要是有别的东西要列，也不带问题和回答
    const tail = show('conversation.chat.turnTail'); for (const w of ['手机上要不要也能排', '手机和电脑都能用', '去回答', '<button']) expect(tail).not.toContain(w)
    const dock = show('conversation.input.dock'); expect(dock).toContain('1 个分支在等你'); expect(dock).not.toContain('手机上要不要也能排')
    const own = show('conversation.input.dock', { asking: { at: 9, items: [{ question: '先做哪一个？', options: [{ label: '排班' }] }] } }); for (const w of ['data-tercet-dsh-ask', '先做哪一个？', '>排班<', '1 个分支在等你']) expect(own).toContain(w)
  })

  it('确认卡片：删分支的几张都摆在中控里、不请他打字回答，暂停了不摆；过去了的在那一轮下面留着问题、他点的和一行灰字；右栏归“等你确认”，中控里不再提醒一遍', () => {
    const { slots } = loadClient(), at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString(), card = (id: string, name: string) => ({ id, at: at(5), question: `要删掉分支「${name}」吗？`, options: [{ label: '删掉' }, { label: '不删' }] })
    const done = [{ id: 'd1', at: at(5), question: '要删掉分支「旧的」吗？', answer: '删掉', line: '已删掉分支「旧的」' }, { id: 'd2', at: at(6), line: '没删分支「首页」：你说了先不要' }, { id: 'd3', at: at(60), line: '别的轮次的' }], threads = [thread('one', 'packaged', { createdAt: at(1), confirming: 'delete' }), thread('two', 'waiting-user', { createdAt: at(1), confirming: 'direct' })]
    const show = (slot: string, project: object = {}, more: object = {}) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', ...project }, threads, confirms: { open: [card('a', '导出'), card('b', '登录')], done }, ...more }; try { return renderToStaticMarkup(React.createElement(slots[slot].component, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: Date.parse(at(0)) }, end: { time: Date.parse(at(10)) } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const dock = show('conversation.input.dock'); for (const w of ['要删掉分支「导出」吗？', '要删掉分支「登录」吗？', '>删掉<', '>不删<', '打字回复不算。', 'data-confirm-seal', '插件请你确认，点了才办', '1 个分支在等你']) expect(dock).toContain(w)
    expect(dock.match(/data-tercet-dsh-ask=/g)).toHaveLength(2); expect(dock).not.toContain('在对话中回复'); expect(show('conversation.input.dock', { paused: true })).not.toContain('data-tercet-dsh-ask=')
    const tail = show('conversation.chat.turnTail'); for (const w of ['要删掉分支「旧的」吗？', '>删掉<', '已删掉分支「旧的」', '没删分支「首页」：你说了先不要', '要不要删掉它，等你点中间的卡片', '要不要直接改项目，等你点卡片']) expect(tail).toContain(w)
    expect(tail).not.toContain('别的轮次的'); expect(tail).not.toContain('做完了，等你看改动'); expect(tail.match(/data-tercet-dsh-answered=/g)).toHaveLength(1)
  })

  it('确认卡片：原样写出来的几条、原来叫什么、什么时候开的都在；太多的折起来写明还有几条；一次最多露 3 张；点过的写着正在办、能撤销；答过的留着写过的那几条', () => {
    const { slots } = loadClient(), at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString(), lines = [...'甲乙丙丁戊己庚辛'].map(x => ({ label: '改动', text: x + '.txt' })), base = (id: string, n: number) => ({ id, at: at(n), question: '第' + id + '张', options: [{ label: '写回' }, { label: '不写' }] })
    const show = (slot: string, confirms: object) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [], confirms: { open: [], done: [], ...confirms } }; try { return renderToStaticMarkup(React.createElement(slots[slot].component, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: Date.parse(at(0)) }, end: { time: Date.parse(at(90)) } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const html = show('conversation.input.dock', { open: [{ ...base('一', 1), lines, was: '它原来叫「旧的」', about: '今天 9:00 开的' }, { ...base('二', 2), clicked: true, undo: true, doing: '正在写回分支「首页」…' }, base('三', 3), base('四', 4), base('五', 5)] })
    for (const w of ['第一张', '甲.txt', '己.txt', '还有 2 条，全部展开', '它原来叫「旧的」。', '今天 9:00 开的', '正在写回分支「首页」…', '>撤销<', '第三张', '还有 2 件等你定']) expect(html).toContain(w)
    for (const w of ['庚.txt', '第四张', '第五张']) expect(html).not.toContain(w); expect(html.match(/disabled=""/g)).toHaveLength(2) // 点过的那张两个按钮都不能再点
    const long = show('conversation.input.dock', { open: [{ ...base('一', 1), lines: [{ text: '长'.repeat(500) }] }] }); expect(long).toContain('没写全，展开看'); expect(long).not.toContain('长'.repeat(401))
    expect(show('conversation.chat.turnTail', { done: [{ id: 'd', at: at(5), question: '要把这句记成你定的吗？', lines: [{ text: '以后按钮都用绿色' }], answer: '记下' }] })).toContain('以后按钮都用绿色')
  })

  it('确认卡片：点的得是他自己移过去的那个按钮。挪到鼠标底下的，在原地点多少下、隔多久都不算；鼠标自己挪开过再点才算；按住时挪了、键盘乱敲都不算', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('      const FAR = 24, CALM = 800'), to = source.indexOf('      const NOT_SURE = {', from); expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from)
    let now = 10_000, top = 100, covered = false, front = true; const on: Record<string, (e: any) => void> = {}, ticks: Array<() => void> = []
    const button = { dataset: {} as Record<string, string>, getBoundingClientRect: () => ({ left: 0, top, width: 200, height: 40 }), contains: (x: unknown) => x === button }, doc = { addEventListener: (type: string, fn: any) => { on[type] = fn }, removeEventListener: () => undefined, hasFocus: () => front, elementFromPoint: () => covered ? {} : button }
    const { followHand, useSure } = new Function('React', 'document', 'window', 'performance', 'setInterval', 'clearInterval', source.slice(from, to) + '; return { followHand, useSure }')({ useRef: (v: unknown) => ({ current: v }), useEffect: (fn: () => void) => fn() }, doc, { addEventListener: () => undefined, removeEventListener: () => undefined }, { now: () => now }, (fn: () => void) => { ticks.push(fn); return 1 }, () => undefined) as { followHand(): () => void; useSure(box: object): { press(e: any): void; focus(e: any): void; sure(e: any): string } }
    followHand(); on.pointermove({ clientX: 50, clientY: 120 }); const s = useSure({ current: { querySelectorAll: () => [button] } })
    const wait = (ms: number) => { for (const end = now + ms; now < end;) { now += 100; ticks.forEach(f => f()) } }, move = (x: number, y: number) => on.pointermove({ clientX: x, clientY: y }), tap = (during = () => undefined as void) => { s.press({ currentTarget: button, pointerType: 'mouse', clientX: 50, clientY: 120 }); during(); return s.sure({ detail: 1, currentTarget: button }) }
    // 卡片刚摆到鼠标底下：马上点、隔很久点、手抖几个像素再点，都不算
    expect(tap()).toBe('moved'); wait(1000); expect(tap()).toBe('still'); wait(60_000); expect(tap()).toBe('still'); move(55, 124); move(48, 118); expect(tap()).toBe('still')
    // 他自己把鼠标挪开、再移过来：算
    move(300, 300); move(50, 120); expect(tap()).toBe('')
    // 按钮被挤开又挤回来、被盖住又露出来、窗口切走又回来：都从头算
    for (const change of [() => { top = 160; wait(200); top = 100 }, () => { covered = true; wait(200); covered = false }, () => { front = false; wait(200); front = true }, () => { now += 5000 }]) { change(); wait(100); expect(tap()).toBe('moved'); wait(1000); expect(tap()).toBe('still'); move(300, 300); move(50, 120); expect(tap()).toBe('') }
    expect(tap(() => { top = 109 })).toBe('moved'); wait(1000); move(300, 300); move(50, 120); expect(tap()).toBe('')
    // 鼠标从页面外面回来的那一点，不能当成他移过来的
    on.pointerout({ relatedTarget: null }); top = 300; wait(1000); move(50, 320); expect(tap()).toBe('still'); move(90, 320); expect(tap()).toBe('')
    // 键盘：没用 Tab 走过去的不算，走过去停够了才算
    const key = () => s.sure({ detail: 0, currentTarget: button }); expect(key()).toBe('key'); s.focus({ currentTarget: button }); wait(1000); expect(key()).toBe('key'); on.keydown({ key: 'Tab' }); s.focus({ currentTarget: button }); expect(key()).toBe('key'); wait(1000); expect(key()).toBe('')
    // 手指没有“移过来”：刚挪过的一小会儿不算，稳住了就算，没算过的那几下不碍事；按住时挪了的照样不算；手指点来点去，不影响鼠标那边怎么算
    const touch = (x: number, y: number) => { s.press({ currentTarget: button, pointerType: 'touch', clientX: x, clientY: y }); return s.sure({ detail: 1, currentTarget: button }) }; wait(1000); expect(touch(50, 320)).toBe('')
    top = 100; wait(200); expect(touch(50, 120)).toBe('early'); wait(1400); expect(touch(50, 120)).toBe(''); expect(touch(50, 120)).toBe('')
    s.press({ currentTarget: button, pointerType: 'touch' }); top = 130; expect(s.sure({ detail: 1, currentTarget: button })).toBe('early'); wait(1000); on.pointermove({ clientX: 900, clientY: 900, pointerType: 'touch' }); on.pointerout({ relatedTarget: null, pointerType: 'touch' }); expect(tap()).toBe('still'); move(300, 300); move(50, 150); expect(tap()).toBe('')
  })

  it('通气：这一轮里说出去的、读到的各一行灰字，中控和分支的对话里都有；别的轮次没有；没有这种话时和以前一模一样', () => {
    const { slots } = loadClient()
    const at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString(), turn = (a: number, b?: number) => ({ turn: 1, start: { time: Date.parse(at(a)) }, ...b === undefined ? {} : { end: { time: Date.parse(at(b)) } } })
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads = [thread('one', 'working', { createdAt: at(6) })]
    const tells = [{ at: at(3), who: '导出', text: '我要改 src/export/csv.ts <b>', out: true }, { at: at(4), who: '登录', text: '表头我已经改成中文了' }, { at: at(5), who: '导出', text: '甲', out: true, state: 'waiting' }, { at: at(5), who: '导出', text: '乙', out: true, state: 'lapsed' }, { at: at(5), who: '导出', text: '丙', out: true, state: 'replaced' }, { at: at(30), who: '中控', text: '后来的一句' }]
    const Tail = slots['conversation.chat.turnTail'].component
    const show = (role: string, t: unknown, more: Record<string, unknown> = { tells }) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project, threads, ...role === 'thread' ? { self: 'one' } : {}, ...more }; try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: t })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    for (const role of ['thread', 'coordinator']) {
      const html = show(role, turn(0, 10)), words = html.replace(/<\/div>/g, '\n').replace(/<[^>]*>/g, '').split('\n')
      expect(html).toContain('data-tercet-dsh-told'); expect(words).toContain('告诉 导出：我要改 src/export/csv.ts &lt;b&gt;'); expect(words).toContain('登录 说：表头我已经改成中文了'); expect(html).not.toContain('后来的一句')
      // 一行灰字：只有一档灰、13 号字，不加底色、边框和图标，名字和正文写不下收成省略号，正文总留着开头
      const line = /<div style="([^"]*)"><span style="([^"]*)">登录 说<\/span><span style="([^"]*)">/.exec(html)!
      expect(line[1]).toBe('font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary, #6b7280);display:flex')
      for (const part of line.slice(2)) expect(part).toContain('overflow:hidden;text-overflow:ellipsis;white-space:nowrap')
      expect(line[3]).toContain('min-width:5em'); expect(html).toMatch(/white-space:nowrap;flex-shrink:0">：甲<\/span>/) // 短的整句留着，缩名字
      // 对方确定没看到的，这一行最后说一声，从不缩；写得下的点不了；整句只说一遍，不再另放悬停提示
      for (const [t, w] of [['甲', '还没看到'], ['乙', '没看就作废'], ['丙', '被新的换掉']]) { expect(words).toContain('告诉 导出：' + t + w); expect(html).toContain('<span style="flex:none;margin-left:8px;white-space:nowrap">' + w + '</span>') }
      if (role === 'thread') expect(html).not.toMatch(/background|border|<svg|<button|title=|role=|tabindex/)
      expect(show(role, turn(20)).replace(/<[^>]*>/g, '')).toContain('中控 说：后来的一句') // 还没结束的这一轮
      expect(show(role, turn(11, 20))).toBe(role === 'thread' ? '' : show(role, turn(11, 20), {}))
    }
    expect(show('thread', turn(0, 10), {})).toBe(''); expect(show('coordinator', turn(0, 10))).toContain('标题 one')
  })

  it('记成“你说的”的，那一轮下面留一行灰字，后面有“撤掉”；记满了挪走的那条接着写；目标没改成、中控又没提的，说一句、指给他去哪里改', () => {
    const { slots } = loadClient(), at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString(), Tail = slots['conversation.chat.turnTail'].component
    const show = (role: string, a: number, b: number, more: Record<string, unknown> = {}) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', ...role === 'coordinator' ? { goalUntold: at(35) } : {} }, threads: [], noted: [{ id: 'm1', at: at(5), text: '提交说明都用中文写 <b>' }, { id: 'm2', at: at(25), text: '不要动首页', moved: '接口走 v2' }], ...more }
      try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: Date.parse(at(a)) }, end: { time: Date.parse(at(b)) } } })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    for (const role of ['thread', 'coordinator']) {
      const html = show(role, 0, 10); expect(html).toContain('记住了：提交说明都用中文写 &lt;b&gt;'); expect(html).toMatch(/>撤掉<\/button>/); expect(html).not.toContain('不要动首页'); expect(html).not.toMatch(/border:1px|<svg/)
      const full = show(role, 20, 30); expect(full).toContain('记住了：不要动首页'); expect(full).toContain('记满了，挪走了最旧的一条：接口走 v2'); expect(full).not.toContain('项目目标')
      expect(show(role, 40, 50)).toBe('')
    }
    const stays = show('coordinator', 31, 39); expect(stays).toContain('项目目标没有跟着改，要你自己改'); expect(stays).toMatch(/>去改<\/button>/); expect(show('thread', 31, 39)).toBe('')
  })

  it('只记成了参考的、只记了一截的、点过“算我定的”的，那一行各怎么写：要他点的那一句整句写出来，不收成省略号', () => {
    const { slots } = loadClient(), at = new Date(1_800_000_005_000).toISOString(), Tail = slots['conversation.chat.turnTail'].component
    const show = (line: Record<string, unknown>) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [], noted: [{ id: 'm1', at, ...line }] }
      try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: 1_800_000_000_000 }, end: { time: 1_800_000_010_000 } } })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const ref = show({ text: '导出统一用 UTF-8', ref: true, miss: 'elsewhere' }); expect(ref).toContain('只记成了参考：导出统一用 UTF-8'); expect(ref).toMatch(/>算我定的<\/button>/); expect(ref).toContain('这句不是你的原话，中控和分支只当资料。点“算我定的”，它们才照着做'); expect(ref).not.toContain('撤掉'); expect(ref).not.toContain('ellipsis'); expect(ref).not.toContain('详情')
    expect(show({ text: '甲', ref: true, miss: 'long' })).toContain('你那一整句太长，没法整句记成你定的'); expect(show({ text: '甲', ref: true, miss: 'clicked' })).toContain('这是你点的选项，不是你自己打的字')
    const full = show({ text: '甲', ref: true, older: true, detail: '细' }); expect(full).toContain('项目记忆又满了，放在“以前的”里'); expect(full).toContain('看详情')
    expect(show({ text: '甲', ref: true, miss: 'split' })).toContain('你那几句话中间隔着引用或代码，没法连成一句'); expect(show({ text: '甲：', ref: true, miss: 'head' })).toContain('这只是一行标题，下面的几行没带上')
    const part = show({ text: '删旧接口', rest: '删旧接口，等客户确认了再说' }); expect(part).toContain('记住了：删旧接口'); expect(part).toContain('只记了你那句话的前面一截。整句是：删旧接口，等客户确认了再说'); expect(part).toMatch(/>撤掉<\/button>/)
    // “看原话”里哪几处是记下的：标题和那一行中间隔着别的行也认得出，跳过的那几行是灰的
    const parts = new Function(/const quoteParts = [^\n]+/.exec(readFileSync(join(here, '..', 'client.js'), 'utf8'))![0] + '; return quoteParts')() as (quote: string, text: string) => string[]
    expect(parts('好。以下都不要做：\n- 用红色按钮\n- 自动写回\n- 改首页', '以下都不要做： - 自动写回')).toEqual(['好。', '以下都不要做：', '\n- 用红色按钮\n', '- 自动写回', '\n- 改首页']); expect(parts('导出用中文，不用英文', '导出用中文')).toEqual(['', '导出用中文', '，不用英文']); expect(parts('不要：\n甲（1*2）\n乙', '不要： 甲（1*2）')).toEqual(['', '不要：', '\n', '甲（1*2）', '\n乙']); expect(parts('甲', '乙')).toEqual(['甲'])
    const mine = show({ text: '导出统一用 UTF-8', claimed: true }); expect(mine).toContain('算你定的了：导出统一用 UTF-8'); expect(mine).toMatch(/>撤销<\/button>/)
  })

  it('上下文页：目标、指令、记忆、怎么跑、交付的文件、用量都在；暂停时两边输入框上方都有“继续”', () => {
    const { slots } = loadClient()
    const project = { id: 'p', name: '演示', liveFolder: 'D:\\demo', workRepo: 'W', maxRunning: 2, coordinatorSessionId: 'c', goal: '把导出做稳', paused: true, memory: [{ id: 'm1', text: '先提议再开', by: '中控记的', at: now }] }
    const threads = [thread('a', 'written-back', { usedTokens: 1500, package: { name: 'x', zipPath: 'x.zip', base: 'a', head: 'b', paths: [] } })]
    const render = (key: string, role: string, extra = {}) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project, threads, ...extra }; try { return renderToStaticMarkup(React.createElement(slots[key].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const html = render('sidebar.right.pane.tab:tercet-dsh-context', 'coordinator')
    for (const text of ['把导出做稳', '项目指令', '先提议再开', '中控记的', '同时干活的分支', '项目已暂停', '分支的产出', '已写回', '1 个分支一共用了 0.2万 token', '查看', '不许动的文件']) expect(html).toContain(text)
    // 占了多少磁盘：量过才多这一行字
    expect(html).not.toContain('占用')
    Object.assign(project, { disk: { copies: 1610612736, packages: 36700160 } })
    expect(render('sidebar.right.pane.tab:tercet-dsh-context', 'coordinator')).toContain('副本 1.5 GB，写回包和备份 35 MB')
    expect(render('conversation.input.dock', 'coordinator')).toContain('项目已暂停')
    expect(render('conversation.input.dock', 'thread', { self: 'a' })).toContain('项目已暂停')
  })

  it('上下文页里的记忆：照交给中控和分支的那份分组，你定的和它们记的分开；只给看，改在「项目设置」的“记忆”页；界面上的上限和后台是同一套数', () => {
    const { slots } = loadClient(), at = '2020-03-09T04:00:00.000Z'
    const memory = [{ id: 'm1', text: '新建时看的', by: LOOKED_BY, at }, { id: 'm2', text: '中控的经验', by: '中控记的', at }, { id: 'm3', text: '他说的', by: '用户说的', at }, { id: 'm4', text: '他写的', by: BY_HAND, at, detail: '细节' }]
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', liveFolder: 'D', workRepo: 'W', maxRunning: 2, coordinatorSessionId: 'c', goal: '把导出做稳', memory }, threads: [] }
    let html = ''; try { html = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh-context'].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    const order = ['项目目标', '把导出做稳', '项目记忆', '你定的，中控和每个分支都照着做', '他写的', '你写的 · 2020 年 3 月 9 日', '他说的', '你说的', '中控和分支记的，只当资料', '中控的经验', '项目概况，当时看到的样子', '新建时看的', '不许动的文件'].map(x => html.indexOf(x))
    expect(order).not.toContain(-1); expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(html).not.toContain('<input'); expect(html).not.toContain('删掉这条')
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
    expect(source).toContain(`const MEMORY = { limit: ${MEMORY_LIMIT}, near: ${MEMORY_NEAR}, text: ${MEMORY_TEXT}, detail: ${MEMORY_DETAIL}, goal: 300 }`)
  })

  it('新副本带上的文件、准备命令：项目指令的弹窗里各多一栏，和原有的清单、命令是同一种写法；上下文页“检查和发布”里多两行', () => {
    // 弹窗要点了按钮才开：把“开没开”这类开关都当成开着的来画
    const opened = { ...React, useState: (initial: unknown) => initial === false ? [true, () => undefined] : React.useState(initial) }
    const { slots } = loadClient(undefined, {}, opened)
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', liveFolder: 'D:\\demo', workRepo: 'W', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [] }
    try {
      const dialog = renderToStaticMarkup(React.createElement(slots['conversation.session.header.utilities'].component, { tercetDshSessionId: 'c' }))
      const fields = [...dialog.matchAll(/<label[^>]*><span[^>]*>([^<]*)<\/span><(textarea|input)[^>]*placeholder="([^"]*)"/g)].map(m => [m[1], m[2], m[3]])
      expect(fields.map(f => f[0] + ':' + f[1])).toEqual(['不许动的文件:textarea', '新副本要带上的文件:textarea', '出包前检查命令:input', '发布命令:input', '新副本的准备命令:input'])
      // 说明里写明：只管以后新建的副本
      expect(fields[1][2]).toMatch(/新建副本时[\s\S]*已有的副本不变/); expect(fields[4][2]).toMatch(/每个新副本建好后[\s\S]*已有的副本不补跑/)
      // 同一种栏，样式一字不差
      const styles = (tag: string) => [...dialog.matchAll(new RegExp('<label[^>]*><span[^>]*>[^<]*</span><' + tag + '[^>]*style="([^"]*)"', 'g'))].map(m => m[1])
      expect(new Set(styles('textarea')).size).toBe(1); expect(new Set(styles('input')).size).toBe(1)
      expect(new Set([...dialog.matchAll(/<label style="([^"]*)"><span style="([^"]*)">/g)].map(m => m[1] + '|' + m[2])).size).toBe(1)
      const page = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh-context'].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '')
      expect(page).toMatch(/检查和发布[\s\S]*检查命令[\s\S]*发布命令[\s\S]*带上文件[\s\S]*准备命令[\s\S]*位置/)
    } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
  })

  it('要你处理的都有能点的按钮：停在半路的能“接着做”，启动失败和建副本失败的能“再试一次”，要删文件的写明白', () => {
    const { slots } = loadClient()
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    const threads = [
      thread('half', 'working', { stopped: 'early', stoppedLabel: '停下了，还没交付', lastWords: '接口文档对不上' }), thread('halt', 'working', { stopped: 'user', stoppedLabel: '已停下' }),
      thread('nostart', 'failed', { failure: '启动失败：x' }), thread('nocopy', 'failed', { failure: '建副本失败：y' }),
      thread('del', 'waiting-user', { directPaused: true, package: { name: 'x', zipPath: 'x.zip', base: 'a', head: 'b', paths: ['g'], changes: [{ path: 'g', type: 'D' }] } }),
    ]
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project, threads }
    try {
      const html = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '')
      expect(html).toContain('>等你确认 · 4<')
      for (const text of ['接口文档对不上', '>接着做<', '要从项目里删除 1 个文件', '>去确认<', '>空闲 · 1<', '已停下']) expect(html).toContain(text)
      expect(html.match(/>再试一次</g)).toHaveLength(2)
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: 'half', project, threads }
      expect(renderToStaticMarkup(React.createElement(slots['conversation.input.dock'].component, { tercetDshSessionId: 's' }))).toContain('>接着做<')
    } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
  })

  it('卡住了被插件停下的分支：排在“等你确认”，写的是卡在哪，不说成“在等你回答”', () => {
    const { slots } = loadClient()
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, why = '一直在试「命令 npm test」，每次都是同样的失败。最后的报错：boom（退出码 1）'
    const threads = [thread('stuck', 'waiting-user', { failure: '卡住了：' + why })]
    const render = (key: string, state: object, id: string) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = state; try { return renderToStaticMarkup(React.createElement(slots[key].component, { tercetDshSessionId: id })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const panel = render('sidebar.right.pane.tab:tercet-dsh/panel', { role: 'coordinator', project, threads }, 'c')
    for (const w of ['>等你确认 · 1<', '卡住了：' + why, '>去看看<']) expect(panel).toContain(w)
    for (const w of ['在等你回答', '去回答']) expect(panel).not.toContain(w)
    const dock = render('conversation.input.dock', { role: 'thread', self: 'stuck', project, threads }, 's-stuck')
    for (const w of ['>卡住了，已停下<', why, '在下面告诉它怎么办']) expect(dock).toContain(w)
    expect(dock).not.toContain('在等你回答')
  })

  it('分支底部只有一行字：不加框；交付后能看核对、看改动、写回；提问时问题和选项都看得全', () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component
    const todos = [{ content: '第一步', status: 'completed' }, { content: '第二步', status: 'in_progress' }]
    const show = (t: any, list?: unknown) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: t.id, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [t] }
      try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's-' + t.id, useProjection: () => list })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const pkg = { name: 'demo-pkg', zipPath: 'x', base: 'a', head: 'b', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'A' }] }
    const packaged = show(thread('pkg', 'packaged', { package: pkg, checks: [{ item: '验收1', text: '有 a.txt', ok: true, evidence: '看过' }] }), todos.map(x => ({ ...x, status: 'completed' })))
    for (const w of ['>改了 1 个文件<', '先看改动', '>写回到项目<']) expect(packaged).toContain(w)
    for (const w of ['清单', '计划 ', '核对']) expect(packaged).not.toContain(w) // 都做到了、做完了，不用再说
    expect(show(thread('miss', 'packaged', { package: pkg, checks: [{ item: '验收1', text: '有 a.txt', ok: true }, { item: '验收2', text: '有 b.txt', ok: false }] }))).not.toContain('没做到') // 你同意过不做的，不再提
    expect(packaged).not.toMatch(/border:1px solid (?!transparent)/)
    const back = show(thread('back', 'written-back', { package: pkg }))
    for (const w of ['>已写回 1 个文件<', '看改动', '撤销写回']) expect(back).toContain(w)
    const running = show(thread('run', 'working', { running: true }), todos)
    for (const w of ['计划 1 / 2', '第一步', '第二步']) expect(running).toContain(w)
    expect(show(thread('idle', 'working', { running: false })).replace(/<style>[^]*?<\/style>|<span hidden=""><\/span>/g, '')).toBe('') // 没有要你处理的就不占地方
    const ask = show(thread('ask', 'waiting-user', { pendingQuestion: { question: '用哪种颜色？', options: ['红', '蓝'] } }))
    for (const w of ['用哪种颜色？', '>红<', '>蓝<', '>A<', '>B<', '>在对话中回复<']) expect(ask).toContain(w)
    // 几个问题：一次一个，能翻页；推荐单独写；答过了、项目暂停了就不再问
    const items = [{ header: '说明文件', question: '写给谁？', options: [{ label: '自己（推荐）', description: '短一些' }, { label: '别人' }] }, { question: '放什么？', multi: true, options: [{ label: '安装' }] }]
    const several = show(thread('ask', 'waiting-user', { pendingQuestion: { question: 'x', options: [], at: 1, items } }))
    for (const w of ['说明文件', '写给谁？', '第 1 项，共 2 项', '自己', '>推荐<', '短一些', '下一步']) expect(several).toContain(w)
    expect(several).not.toContain('放什么？'); expect(several).not.toContain('（推荐）')
    expect(show(thread('ask', 'waiting-user', { pendingQuestion: { question: 'x', options: [], at: 1, items, answered: true } }))).not.toContain('写给谁？')
    expect(show(thread('fail', 'failed', { failure: '磁盘满了' }))).toContain('磁盘满了')
    // 只放要点的：结论、它最后说的话、做完的计划，对话里都有，不在输入框上面再钉一份
    const bare = (html: string) => html.replace(/<style>[^]*?<\/style>|<span hidden=""><\/span>/g, ''), done = todos.map(x => ({ ...x, status: 'completed' })), long = '项目文件夹目前只有两个文件。'.repeat(30)
    expect(bare(show(thread('rep', 'reported', { report: long }), done))).toBe('')
    expect(bare(show(thread('idle', 'working', { running: false }), done))).toBe('')
    // 交了以后，清单只剩最后一步没打勾（那一步就是交付自己）：计划收走，不留一张“1 / 2”；没交的、剩的不是最后一步的照旧留着
    for (const status of ['reported', 'packaged', 'written-back']) expect(show(thread('last', status, status === 'reported' ? { report: long } : { package: pkg }), todos)).not.toContain('计划 ')
    expect(show(thread('last', 'reported', { report: long, running: true }), todos)).toContain('计划 1 / 2')
    expect(show(thread('more', 'reported', { report: long }), [...todos].reverse())).toContain('计划 1 / 2'); expect(show(thread('not', 'working', { running: false }), todos)).toContain('计划 1 / 2')
    const asked = show(thread('kept', 'written-back', { package: pkg, report: long, checks: [{ item: '验收1', text: 'x', ok: true }] }), done)
    for (const w of ['>已写回 1 个文件<', '>撤销写回<']) expect(asked).toContain(w)
    for (const w of ['项目文件夹目前', '计划 ', '核对 ']) expect(asked).not.toContain(w)
    expect(show(thread('fin', 'resolved', { report: long }))).not.toContain('项目文件夹目前')
    expect(bare(show(thread('moved', 'written-back', { package: pkg, movedOn: true })))).toBe('') // 写回以后接着聊别的了，那行收走
    const half = show(thread('half', 'working', { running: false, stopped: 'early', lastWords: '我觉得差不多了' }), todos)
    for (const w of ['>停下了，还没交付<', '>接着做<', '计划 1 / 2']) expect(half).toContain(w)
    expect(half).not.toContain('我觉得差不多了')
    expect(show(thread('cut', 'working', { running: false, stopped: 'early', lastWords: '（上次关闭 DSH 时它还没做完）' }))).toContain('上次关闭 DSH 时')
    // 会自己接着做、自己再试的：这半句是插件加的说明，要看得到；“接着做”照旧能点
    expect(show(thread('soon', 'working', { running: false, stopped: 'early', lastWords: CUT_OFF_SOON }))).toContain('轮到它就自己接着做')
    const again = show(thread('again', 'failed', { failure: failureText('对方服务器忙', 0, RETRY_WAITS_MS[0]) }))
    for (const w of ['>出错了<', '1 分钟后自己再试（第 1 次，共 3 次）', '>接着做<']) expect(again).toContain(w)
    const warn = show(thread('warn', 'packaged', { package: { ...pkg, outOfScope: ['b.txt', 'c.txt'] }, review: { done: true, verdict: '改完再写回' } }))
    expect(warn).toContain('有 2 个文件在说好的目录外面；审查：改完再写回'); expect(warn).not.toContain('b.txt')
    const told = show(thread('told', 'packaged', { package: pkg, review: { done: true, verdict: '查出的 2 处改了 1 处，1 处它认为不成立', why: ['“空列表会白屏”核对过，它认为不成立：前面已经判断过'] } }))
    expect(told).toMatch(/title="[^"]*前面已经判断过"/); expect(told).toContain('>审查：查出的 2 处改了 1 处，1 处它认为不成立<'); expect(told.replace(/title="[^"]*"/g, '')).not.toContain('前面已经判断过')
    expect(show(thread('late', 'packaged', { package: pkg, review: { done: false, verdict: '看的是早先一版，这一版有 1 个文件没看过' } }))).toContain('>另一个分支正在审查，看的是早先一版，这一版有 1 个文件没看过<')
    // 没法验证的验收：写回之前照实说有几条，不当成都做到了；写回以后就不提了
    const unsure = [{ item: '验收1', text: '手机上会震动', ok: false, unverified: true, evidence: '要真机' }, { item: '验收2', text: '有按钮', ok: true, evidence: '看过' }]
    expect(show(thread('unsure', 'packaged', { package: pkg, checks: unsure }))).toContain('>有 1 条没法验证<')
    expect(show(thread('unsure', 'written-back', { package: pkg, checks: unsure }))).not.toContain('没法验证')
    // 这一版是插件合出来的：点过写回、其实没写。这行灰字一直在，说清还没写、为什么、接着点哪里；排在最前面，另起一行写全，不截断，不是红字
    const merged = show(thread('merged', 'packaged', { package: { ...pkg, mergedIn: true, outOfScope: ['b.txt'] } }))
    expect(merged).toContain('>还没写进项目：项目里有别的改动，插件已经合进这一版，分支没有再验证过。看过改动，再点“写回到项目”；有 1 个文件在说好的目录外面<')
    const said = /<span role="status" style="([^"]*)">还没写进项目/.exec(merged)![1], plainLine = /<span role="status"[^>]*style="([^"]*)">有 1 条没法验证/.exec(show(thread('unsure', 'packaged', { package: pkg, checks: unsure })))![1]
    expect(said).toContain('word-break:break-word'); expect(said).not.toMatch(/text-overflow|nowrap/); expect(plainLine).toMatch(/text-overflow:ellipsis/)
    expect(/color:([^;"]*)/.exec(said)![1]).toBe(/color:([^;"]*)/.exec(plainLine)![1])
    for (const w of ['>先看改动<', '>写回到项目<']) expect(merged).toContain(w)
    expect(merged).not.toContain('没写成'); expect(merged).not.toContain('检查没通过')
    expect(show(thread('merged', 'written-back', { package: { ...pkg, mergedIn: true } }))).not.toContain('合进这一版')
    const del = show(thread('del', 'waiting-user', { directPaused: true, package: { ...pkg, changes: ['一', '二', '三', '四'].map(path => ({ path, type: 'D' })) } }))
    for (const w of ['要删除 4 个文件，等你确认', '一、二、三 等 4 个', '>确认写回<']) expect(del).toContain(w)
    expect(show(thread('fin', 'resolved'))).toContain('重新启用')
  })

  /** 项目对话的样式，去掉注释。 */
  const roomCss = (): string => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
    return (new Function(source.slice(source.indexOf('    const ROOM = '), source.indexOf('    // ROOM_CSS end')) + '; return ROOM_CSS')() as string).replace(/\/\*[\s\S]*?\*\//g, '')
  }
  it('鼠标移上去才出现的那一行自己占一行：高度和留的地方一样，下一轮不管怎么开头都压不到；离下一轮、离底部还是原来的距离', () => {
    const rules = [...roomCss().matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ on: m[1].trim(), css: m[2] })), of = (end: string) => rules.filter(r => r.on.endsWith(end)), px = (css: string, name: string) => Number(new RegExp('(?:^|[;\\s])' + name + ':\\s*(-?\\d+)px').exec(css)?.[1])
    const row = of('[data-turn-tail] > [data-clock="end"]')[0].css, tail = of(':is([data-chat-flow-kind="turn-tail"]):not([hidden])')[0].css
    // 那一行贴着这一轮的最下面，正好放进留着的地方：不挂到外面去，也不折成两行
    expect(px(row, 'height')).toBe(28); expect(px(tail, 'padding-bottom')).toBe(28); expect(row).toMatch(/bottom: 0/); expect(row).not.toMatch(/top:|z-index/); expect(row).toMatch(/white-space: nowrap/)
    expect(rules.filter(r => /data-turn-tail\]$/.test(r.on)).every(r => /position: static/.test(r.css))).toBe(true) // 贴的是整轮的底边，不是中间哪一层的
    // 平时隔 32 的那几种开头，跟在一轮后面都改成 4：28 + 4 还是 32
    const near = rules.find(r => r.on.includes(') + :is(') && px(r.css, 'margin-top') === 4)!
    for (const r of rules.filter(x => px(x.css, 'margin-top') === 32)) expect(near.on).toContain(/data-chat-flow-kind="[^"]+"/.exec(r.on)![0])
    // 最后一轮把多留的收回来：下面本来就空着的地方不能比那一行矮
    expect(rules.filter(r => px(r.css, 'margin-bottom') === -28)).toHaveLength(1)
    expect(px(of('[data-chat-flow]')[0].css, 'padding-bottom')).toBeGreaterThanOrEqual(28)
    expect(Number(/function AtEnd\([\s\S]*?marginTop: (\d+)/.exec(readFileSync(join(here, '..', 'client.js'), 'utf8'))![1])).toBeGreaterThanOrEqual(28)
  })
  it('那一行放不下时一步一步收，放得下就停：先挨紧，再把用量收成图标，最后不画用量；鼠标每次移上来都重新量', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('    function fitTail('), fit = new Function(source.slice(at, source.indexOf('\n    }', at) + 6) + '; return fitTail')() as (row: unknown) => void
    const long = [300, 250, 200, 180], run = (room: number) => { let step: string | null = '3'; fit({ clientWidth: room, get scrollWidth() { return Math.max(room, long[Number(step ?? 0)]) }, setAttribute: (_: string, v: string) => { step = v }, removeAttribute: () => { step = null } }); return step }
    expect([300, 299, 250, 249, 200, 199, 100].map(run)).toEqual([null, '1', '1', '2', '2', '3', '3'])
    // 每一步在样式里都有；时间在哪一步都不藏。关掉“统一排版”也管，但只管项目里的对话
    const from = source.indexOf("    const TAIL_ROW = "), css = new Function(source.slice(from, source.indexOf('\n`\n', from) + 3) + '; return TAIL_CSS')() as string
    for (const one of css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]+)\{/g)) expect(one[1].trim()).toMatch(/^\[data-tercet-dsh-room\] \[data-turn-tail\]/)
     for (const step of ['[data-tercet-dsh-tight] { gap: 0; }', '[data-tercet-dsh-tight="3"]) button[aria-haspopup] > span { display: none; }', '[data-tercet-dsh-tight="3"] > span:last-child > :has(> button) { display: none; }']) expect(css).toContain(step)
    expect(css).not.toMatch(/span:last-child > :last-child \{[^}]*display: none/)
  })
  it('Esc 一下只关一层：按下时 DSH 有一层开着（用量、模型这些），这一下归它，分支不退、大页面不关；它关了再按才轮到插件的。别处已经用掉的、选字时的也不算', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('    const escTaken = '), on: Record<string, (e: object) => void> = {}; let open: object[] = []
    const { watchEsc, escFree } = new Function('window', 'document', source.slice(at, source.indexOf('\n\n', at)) + '; return { watchEsc, escFree }')({ addEventListener: (n: string, f: (e: object) => void, first: boolean) => { expect(first).toBe(true); on[n] = f }, removeEventListener: (n: string) => { delete on[n] } }, { querySelectorAll: () => open }) as { watchEsc: () => () => void; escFree: (e: object) => boolean }
    const off = watchEsc(), press = (more: object = {}) => { const e = { key: 'Escape', defaultPrevented: false, ...more }; on.keydown(e); return e }
    open = [{ checkVisibility: () => true }]; const first = press(); open = []; expect(escFree(first)).toBe(false); expect(escFree({ key: 'Escape', nativeEvent: first })).toBe(false) // 关了以后再问也还是它的；React 包过的也认得
    expect(escFree(press())).toBe(true); open = [{ checkVisibility: () => false }]; expect(escFree(press())).toBe(true)
    open = []; expect(escFree(press({ defaultPrevented: true }))).toBe(false); expect(escFree(press({ isComposing: true }))).toBe(false); expect(escFree(press({ key: 'a' }))).toBe(false)
    off(); expect(on.keydown).toBeUndefined()
    // 按 Esc 关掉、退回的几处都问它，不自己判断
    expect(source.match(/'Escape' && !e\.defaultPrevented|'Escape' \|\| e\.defaultPrevented/g)).toHaveLength(1) // 只有 escFree 自己那一句
  })
  it('右栏固定的两个标签：关掉“统一排版”也写全、没有 ×、不淡掉；让位的是“分栏”，只照宽度藏，不照它按不按得动藏（会来回闪）', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('      const FIXED = '), css = new Function(source.slice(at, source.indexOf('      function FixedTab(', at)) + '; return FIXED_CSS')() as string
    expect(css).toContain('mask-image:none!important'); expect(css).toContain('[data-dockkit-tab-close]{display:none}'); expect(css).toContain('@container tercet-dsh-strip (width < 400px){[data-dockkit-split-control]{display:none}}'); expect(css).not.toContain('split-blocked')
    expect(source).toMatch(/BASE_CSS = TAIL_CSS \+ FIXED_CSS/)
  })
  it('按窗口摆的菜单：平时不出窗口；给了 room 的，左右不越过那一块', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('      function menuSpot('), spot = new Function('window', source.slice(at, source.indexOf('\n      }', at) + 8) + '; return menuSpot')({ innerWidth: 820, innerHeight: 900 }) as (at: object, b: object) => { left: number; top: number }
    const button = { left: 245, right: 312, top: 48, bottom: 75, end: true }, list = { width: 420, height: 320 }, room = { left: 19, right: 480 }
    expect(spot(button, list)).toEqual({ left: 8, top: 79 }); expect(spot({ ...button, room }, list)).toEqual({ left: 27, top: 79 })
    expect(spot({ ...button, room }, { width: 240, height: 320 }).left).toBe(72); expect(spot({ ...button, end: false, left: 300, room }, { width: 240, height: 320 }).left).toBe(232)
  })
  it('交过的文件现在怎么样了，几处看同一份：一起来问只问一次，谁问到的大家都重画；后问的先答，先问的作废；从别的窗口切回来再问一遍', async () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('    function answerBook('), on: Record<string, () => void> = {}, win = { addEventListener: (n: string, f: () => void) => { on[n] = f }, removeEventListener: (n: string) => { delete on[n] } }
    const book = (new Function('window', 'keepRecent', source.slice(at, source.indexOf('\n    }', at) + 6) + '; return answerBook')(win, (m: Map<string, unknown>, k: string, v: unknown, max: number) => { m.delete(k); m.set(k, v); if (m.size > max) m.delete(m.keys().next().value!) }))
    const asks: Array<{ key: string; was: unknown; answer: (v: unknown) => void; fail: () => void }> = [], b = book('x', (key: string, _s: string, was: unknown) => new Promise((answer, fail) => { asks.push({ key, was, answer, fail: () => fail(new Error('连不上')) }) })), tick = () => new Promise(r => setTimeout(r))
    let card = 0, chip = 0; const off = [b.watch(['a'], 's', () => card++), b.watch(['a', 'b'], 's', () => chip++)]
    b.ask('a', 's', '1'); b.ask('a', 's', '1'); expect(asks).toHaveLength(1)
    asks[0].answer({ v: 1 }); await tick(); expect([b.get('a'), card, chip]).toEqual([{ v: 1 }, 1, 1])
    b.ask('a', 's', '2'); b.ask('a', 's', '3'); expect(asks[2].was).toEqual({ v: 1 }); asks[2].answer({ gone: true }); await tick(); asks[1].answer({ v: 2 }); await tick(); expect(b.get('a')).toEqual({ gone: true })
    b.ask('a', 's', '4'); asks[3].fail(); await tick(); expect(b.get('a')).toEqual({ gone: true }) // 问不到，照旧用上次的
    const before = asks.length; on.focus(); expect(asks.slice(before).map(x => x.key)).toEqual(['a', 'b']); on.focus(); expect(asks.length).toBe(before + 2) // 连着来的不重复问
    for (const stop of off) stop(); expect(on.focus).toBeUndefined()
  })
  it('干净的样式只作用在项目的对话里，跟着「统一排版」开关走，不碰别的对话', () => {
    const css = roomCss()
    const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].map(m => m[1].trim()).filter(x => !x.startsWith('@'))
    expect(selectors.length).toBeGreaterThan(50)
    const top = (sel: string) => { const out: string[] = []; let depth = 0, at = ''; for (const c of sel) { if (c === '(' || c === '[') depth++; if (c === ')' || c === ']') depth--; if (c === ',' && !depth) { out.push(at.trim()); at = '' } else at += c } return [...out, at.trim()] }
    for (const one of selectors.flatMap(top)) { expect(one, one).toMatch(/^body\[data-tercet-dsh-look\]/); expect(one, one).toMatch(/data-tercet-dsh-(room|pane|dock)/) }
    expect((css.match(/\{/g) ?? []).length).toBe((css.match(/\}/g) ?? []).length)
    expect(css).not.toContain('undefined')
  })

  it('写回后说的是写回的结果，不是写回前那次检查的；失败、撤销、重复写回各说各的', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('function summarizeWriteback(')
    const say = new Function(source.slice(at, source.indexOf('\n      }', at) + 8) + '; return summarizeWriteback')() as (r: { ok: boolean; output: string }) => string
    const check = '包：演示（分支 branch-1）\n统计：新增 1 个，修改 0 个，删除 0 个；其中已经写过 0 个\nCHECK OK：可以写回（运行同一条命令，把 -Mode Check 换成 -Mode Apply）\n', stat = '包：演示（分支 branch-1）\r\n'
    expect(say({ ok: true, output: check + stat + 'WRITEBACK OK / PASS：写回完成并核对通过（改了 1 处，原文件备份在 C:\\Users\\a (b)\\Downloads\\备份（旧）\\x）\r\n核对通过：branch-1 的 1 个文件已经和项目文件夹一致' })).toBe('写回完成并核对通过（改了 1 处）')
    expect(say({ ok: true, output: check + 'PASS：全部已经写过，什么都没动' })).toBe('全部已经写过，什么都没动')
    expect(say({ ok: true, output: 'PASS：已撤销，全部回到写回前的样子' })).toBe('已撤销，全部回到写回前的样子')
    expect(say({ ok: true, output: check })).toBe('可以写回')
    expect(say({ ok: true, output: check + 'WRITEBACK OK / PASS：写回完成并核对通过（改了 1 处，原文件备份在 x）\n核对没通过：项目文件夹里这些文件和分支交的不一样' })).toContain('核对没通过')
    expect(say({ ok: false, output: check + 'FAIL：写到一半出错：磁盘满了' })).toBe('写到一半出错：磁盘满了')
    expect(say({ ok: false, output: 'FAIL：整包拒绝撤销：a.txt 被改过' })).toBe('整包拒绝撤销：a.txt 被改过')
  })

  it('点了写回、插件合好出了新的一版（没写）：界面认得出这不是失败，不留“没写成”“检查没通过”，换成新包后由那行灰字说', async () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), posted: unknown[] = []
    const run = (body: object, mode = 'Apply') => writeCalls(async (url, sent) => { posted.push([url, sent]); return { ok: false, status: 200, body } }).runWriteback({ id: 't', package: { name: 'demo', head: 'b' } }, mode)
    expect(await run({ ok: false, output: '项目里有别的改动……再点一次。', merged: true })).toEqual({ ok: false, output: '项目里有别的改动……再点一次。', merged: true, again: false, newer: false })
    expect(await run({ ok: false, output: '有冲突，整包不写：' })).toMatchObject({ ok: false, merged: false, again: false })
    expect(await run({ ok: false, output: '插件正在……再来一次。', again: true })).toEqual({ ok: false, output: '插件正在……再来一次。', merged: false, again: true, newer: false })
    // 全都勾着、检查、撤销：一样带着界面上看到的是哪一版，别处换了一版就什么都不做
    posted.length = 0
    for (const mode of ['Check', 'Apply', 'Undo']) expect(await run({ ok: false, output: '它手上已经是新的一版了……', again: true, newer: true }, mode)).toMatchObject({ again: true, newer: true })
    expect(posted).toEqual(['Check', 'Apply', 'Undo'].map(mode => ['/api/tercet-dsh/writeback', { threadId: 't', mode, pkg: 'demo', head: 'b' }]))
    // 两处用它的地方：确认写回、先做的那次检查。合好的那种都不摆成结果，摆了就是“没写成：没有写回”“✕ 检查没通过”；
    // 插件正合着、合到一半被停下的那种（again），检查那张确认也收起来，那句话交给状态那一行
    // 写回前去掉了几个文件时走另一个接口（writePicked），结果照同样的办法摆
    expect(source).toContain('const r = await (only ? writePicked(me, me.package, only) : runWriteback(me, mode)); if (r.newer)'); expect(source).toContain('setResult(r.merged ? null : { ...r, mode })')
    expect(source).toContain("const r = await runWriteback(me, 'Check'); setPreview(r.merged || r.again ? null : r); if (r.newer)"); expect(source).toContain("if (r.merged || r.newer) refreshState(); if (r.again) setResult({ ...r, mode: 'Check' })")
    expect(source.match(/runWriteback\(me, /g)).toHaveLength(2); expect(source.match(/writePicked\(me, /g)).toHaveLength(1)
  })

  it('「不写回」：等着写回的、撞车的、没挑完的都有这个按钮；点过以后那一行整个收走，右栏归到空闲、写明留在分支里；正干活时没有', () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component, Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, pkg = { name: 'demo', zipPath: 'x', base: 'a', head: 'b', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'A' }] }
    const part = { ...pkg, landed: 'l', pickedFrom: { whole: 'b', join: 'j', left: [{ path: 'b.txt', type: 'A' }] } }
    const show = (state: object, view: any, props: object): string => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { project, ...state }; try { return renderToStaticMarkup(React.createElement(view, props)).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const dock = (t: any) => show({ role: 'thread', self: t.id, threads: [t] }, Dock, { tercetDshSessionId: 's-' + t.id, useProjection: () => undefined })
    for (const [status, p] of [['packaged', pkg], ['conflict', pkg], ['written-back', part]] as const) {
      expect(dock(thread('x', status, { package: p }))).toContain('>不写回<'); expect(dock(thread('x', status, { package: p, running: true }))).not.toContain('>不写回<')
      const after = dock(thread('x', status, { package: { ...p, declined: true } })); for (const w of ['不写回', '写回', '看改动', '改了', '个文件']) expect(after).not.toContain(w)
    }
    expect(dock(thread('x', 'written-back', { package: { ...pkg, landed: 'l' } }))).not.toContain('>不写回<')
    const panel = show({ role: 'coordinator', threads: [thread('x', 'packaged', { package: { ...pkg, declined: true } })] }, Panel, { tercetDshSessionId: 'c' })
    expect(panel).toContain('没写回，留在分支里'); expect(panel).toContain('空闲'); expect(panel).not.toContain('待你审阅')
  })

  it('插件正替它合着、或者合到一半被停下了（again）：不算没写成。那句话原样写在状态那一行，写全、不标红、没有“详情”', () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component
    const pkg = { name: 'demo-pkg', zipPath: 'x', base: 'a', head: 'b', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'A' }] }
    const t = thread('pkg', 'packaged', { package: pkg, checks: [{ item: '验收1', text: '有 a.txt', ok: true, unverified: true }] })
    // 画的时候，把第 at 个一开始是空的状态换成 value：其中一个就是“写回的结果”
    const show = (at: number, value: unknown): string => {
      const real = React.useState
      let n = 0
      React.useState = (init: unknown) => real(init === null && n++ === at ? value : init)
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: t.id, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [t] }
      try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's-' + t.id, useProjection: () => undefined })).replace(/<!-- -->/g, '') } catch { return '' } finally { React.useState = real; delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const wait = '插件正在把项目里的新改动合进这个分支，还没做完，这次什么都没动。等它做完再来一次。'
    const slot = [0, 1, 2, 3, 4, 5].find(at => show(at, { ok: false, output: 'FAIL：有冲突，整包不写：a.txt', mode: 'Apply' }).includes('没写成：有冲突，整包不写：a.txt'))!
    expect(slot).toBeGreaterThanOrEqual(0)
    // 真没写成的：红字，有“详情”
    const failed = show(slot, { ok: false, output: 'FAIL：有冲突，整包不写：a.txt', mode: 'Apply' }), plain = show(-1, null)
    expect(failed).toContain('>详情<')
    const colour = (html: string, text: string) => /color:([^;"]*)/.exec(new RegExp('<span role="status"[^>]*style="([^"]*)">' + text).exec(html)![1])![1]
    expect(colour(failed, '没写成')).not.toBe(colour(plain, '有 1 条没法验证'))
    // again：同一个位置，那句话原样、写全，和平时那行灰字一个颜色
    const html = show(slot, { ok: false, output: wait, again: true, mode: 'Check' })
    expect(html).toContain('>' + wait + '<')
    for (const w of ['没写成', '没有写回', '检查没通过', '>详情<']) expect(html).not.toContain(w)
    const style = new RegExp('<span role="status"[^>]*style="([^"]*)">' + wait).exec(html)![1]
    expect(style).toContain('word-break:break-word'); expect(style).not.toMatch(/text-overflow|nowrap/)
    expect(colour(html, wait)).toBe(colour(plain, '有 1 条没法验证'))
    for (const w of ['>先看改动<', '>写回到项目<']) expect(html).toContain(w)
  })

  it('写回前的确认：分支交的那一句“写回以后会有什么不同”摆在改动清单上面，就是一行字；以前的包没有这一句，什么都不多', () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('      function WritebackPreview(props) {')
    const grey = new Proxy({}, { get: () => '#888' })
    const Preview = new Function('React', 'h', 'C', 'FS', 'RowAction', 'postJson', 'smallButton', 'summarizeWriteback', source.slice(at, source.indexOf('\n      }', at) + 8) + '; return WritebackPreview')(React, React.createElement, grey, { body: 13 }, () => null, async () => ({}), () => ({}), () => '')
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['src/a.ts'], changes: [{ path: 'src/a.ts', type: 'M', added: 2, removed: 1 }] }
    const show = (p: object, viewOnly = false) => renderToStaticMarkup(React.createElement(Preview, { pkg: p, preview: viewOnly ? { viewOnly: true } : { ok: true, output: '' }, busy: false, viewOnly })).replace(/<!-- -->/g, '')
    const html = show({ ...pkg, plain: '导出的表格第一行多了表头' })
    expect(html).toContain('>导出的表格第一行多了表头</div>')
    expect(html.indexOf('写回前确认')).toBeLessThan(html.indexOf('导出的表格第一行多了表头')); expect(html.indexOf('导出的表格第一行多了表头')).toBeLessThan(html.indexOf('src/a.ts'))
    const line = /<div style="([^"]*)">导出的表格第一行多了表头<\/div>/.exec(html)![1]
    expect(line).not.toMatch(/background|border|padding/) // 不加框、不加底色
    expect(show({ ...pkg, plain: '导出的表格第一行多了表头' }, true)).toContain('导出的表格第一行多了表头') // “先看改动”里也有
    expect(show(pkg)).toBe(html.replace(/<div style="[^"]*">导出的表格第一行多了表头<\/div>/, ''))
  })

  /**
   * 把输入框上面那张状态卡（ThreadDock）单独拿出来，用一套最小的状态画它，连“画完以后做什么”（useEffect）也照跑：看点了按钮、换了一版以后那一行还写着什么。
   * post 顶替真的请求。它用到的别的组件不画，只看给了它们什么。
   */
  function threadDock(post: (url: string, body: unknown) => Promise<unknown>) {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('      function ThreadDock(props) {'), cells: any[] = []
    let n = 0, later: Array<() => void> = [], refreshes = 0
    const cell = (init: () => unknown) => { const i = n++; if (!(i in cells)) cells[i] = init(); return i }
    const hooks = {
      ...React,
      useState: (init: unknown) => { const i = cell(() => init); return [cells[i], (next: unknown) => { cells[i] = typeof next === 'function' ? (next as (was: unknown) => unknown)(cells[i]) : next }] },
      useRef: (init: unknown) => cells[cell(() => ({ current: init }))],
      useEffect: (run: () => void, deps?: unknown[]) => { const i = cell(() => ({})), was = cells[i].deps; if (!deps || !was || deps.some((d, k) => d !== was[k])) later.push(run); cells[i].deps = deps },
    }
    const StatusLine = () => null, stub = () => null, calls = writeCalls(post)
    const known: Record<string, unknown> = {
      React: hooks, h: React.createElement, StatusLine, ...calls, refreshState: () => { refreshes++ }, pendingAction: new Map(), noteDrafts: new Map(), askDrafts: new Map(), DOCK: {}, C: new Proxy({}, { get: () => '#888' }),
      headline: () => ({ title: '包已出', sub: '' }), groupOf: () => '', leftUnwritten: () => 0, summarizeWriteback: () => '', errorText: String, startFailed: () => false, lastSaid: () => '',
    }
    // 没给的名字：先认真的全局变量，再当成一个不画东西的组件
    const scope = new Proxy(known, { has: (_t, k) => typeof k === 'string', get: (t, k) => k === Symbol.unscopables ? undefined : (k as string) in t ? t[k as string] : (k as string) in globalThis ? (globalThis as any)[k] : stub })
    const Dock = new Function('scope', 'with (scope) { ' + source.slice(at, source.indexOf('\n      }', at) + 8) + '; return ThreadDock }')(scope)
    const all = (node: any, out: any[] = []): any[] => { if (Array.isArray(node)) node.forEach(x => all(x, out)); else if (node && typeof node === 'object' && node.props) { out.push(node); all(node.props.children, out) } return out }
    /** 画到不再变为止（画完以后做的事会改状态，改了再画一遍）；给出最后一遍画出来的每个元素。 */
    const draw = (t: any): any[] => { let shown: any; for (let i = 0; i < 6; i++) { n = 0; later = []; shown = Dock({ sessionId: 's-' + t.id, state: { self: t.id, project: { id: 'p' }, threads: [t] } }); for (const run of later) run() } return all(shown) }
    const press = async (t: any, label: string) => { draw(t).find(e => e.props.onClick && [e.props.children].flat().join('') === label)!.props.onClick(); await new Promise(done => setTimeout(done, 0)) }
    return { draw, press, StatusLine, refreshed: () => refreshes }
  }

  /**
   * 把写回前的那张确认单独拿出来，用一套最小的状态画它：能点勾、点开改动、写意见，再看它画成了什么、发出去了什么。
   * posts 是它发出去的请求；diff 是点开文件时后台给的改动；extra.refuse 是后台不肯发意见时说的话。
   */
  function preview(pkg: Record<string, any>, extra: Record<string, unknown> = {}, diff = '') {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('      function WritebackPreview(props) {')
    const cells: unknown[] = [], posts: Array<{ url: string; body: any }> = [], confirmed: unknown[] = []
    let n = 0
    const hooks = { ...React, useState: (init: unknown) => { const i = n++; if (!(i in cells)) cells[i] = typeof init === 'function' ? (init as () => unknown)() : init; return [cells[i], (next: unknown) => { cells[i] = typeof next === 'function' ? (next as (was: unknown) => unknown)(cells[i]) : next }] } }
    const RowAction = (p: { children?: unknown }) => React.createElement('button', null, p.children as never), grey = new Proxy({}, { get: () => '#888' })
    const post = async (url: string, body: unknown) => { posts.push({ url, body }); return url.endsWith('/diff') ? { ok: true, status: 200, body: { diff } } : extra.refuse ? { ok: false, status: 200, body: { error: extra.refuse } } : { ok: true, status: 200, body: {} } }
    const Preview = new Function('React', 'h', 'C', 'FS', 'RowAction', 'postJson', 'smallButton', 'summarizeWriteback', source.slice(at, source.indexOf('\n      }', at) + 8) + '; return WritebackPreview')(hooks, React.createElement, grey, { body: 13 }, RowAction, post, () => ({}), () => '')
    const props = { pkg, threadId: 't1', preview: { ok: true, output: '' }, busy: false, onConfirm: (only: unknown) => confirmed.push(only), onCancel: () => undefined, ...extra }
    const draw = (): any => { n = 0; return Preview(props) }
    /** 画出来的每个元素（一层层往下找）。 */
    const all = (node: any, out: any[] = []): any[] => { if (Array.isArray(node)) node.forEach(x => all(x, out)); else if (node && typeof node === 'object' && node.props) { out.push(node); all(node.props.children, out) } return out }
    const textOf = (node: any): string => typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : node && node.props ? textOf(node.props.children) : ''
    const find = (test: (e: any) => boolean) => all(draw()).filter(test)
    const says = () => textOf(draw())
    const click = { stopPropagation: () => undefined, preventDefault: () => undefined }
    /** 等点了以后去后台取的东西回来。 */
    const settle = () => new Promise(done => setTimeout(done, 0))
    return { posts, confirmed, find, says, textOf, click, settle, tick: (path: string) => find(e => e.props.role === 'checkbox' && e.props['aria-label'] === '写回 ' + path)[0], button: (label: string) => find(e => (e.type === 'button' || e.type === RowAction) && textOf(e) === label)[0] }
  }

  it('写回前挑文件：每个文件前面一个勾，全勾着时确认的和原来一样；去掉几个就只写剩下的，并且只在这时说一句“这一部分没单独验证过”', () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts', 'b.ts', 'c.ts'], changes: [{ path: 'a.ts', type: 'M' }, { path: 'b.ts', type: 'A' }, { path: 'c.ts', type: 'D' }] }
    const p = preview(pkg)
    expect(p.find(e => e.props.role === 'checkbox').map(e => e.props['aria-checked'])).toEqual([true, true, true])
    expect(p.says()).not.toContain('只写打勾的')
    p.button('确认写回').props.onClick(); expect(p.confirmed).toEqual([undefined]) // 不带挑的清单：走原来的整包写回
    p.tick('b.ts').props.onClick(p.click)
    expect(p.tick('b.ts').props['aria-checked']).toBe(false)
    expect(p.says()).toContain('只写打勾的 2 个，另外 1 个不写，留在分支里'); expect(p.says()).toContain('只写这一部分没有单独验证过')
    p.button('确认写回').props.onClick(); expect(p.confirmed[1]).toEqual(['a.ts', 'c.ts'])
    // 勾回来：又是整包，那句话也收走
    p.tick('b.ts').props.onKeyDown({ ...p.click, key: ' ' })
    expect(p.says()).not.toContain('只写打勾的'); p.button('确认写回').props.onClick(); expect(p.confirmed[2]).toBeUndefined()
    // 一个都不勾：不能确认
    for (const path of pkg.paths) p.tick(path).props.onClick(p.click)
    expect(p.says()).toContain('一个都没勾'); expect(p.button('确认写回').props.disabled).toBe(true)
    // 只是看看改动的时候没有勾
    expect(preview(pkg, { viewOnly: true, preview: { viewOnly: true } }).find(e => e.props.role === 'checkbox')).toEqual([])
    // 旧版的包没记清单：不给挑
    expect(preview({ name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts'] }).find(e => e.props.role === 'checkbox')).toEqual([])
  })

  it('写回前挑文件：只改了大小写的两条、文件变成文件夹的两条一起勾一起去；上次没挑的照样列着、不带勾，勾回来就一起写', () => {
    const tied = preview({ name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['NAME.txt', 'dir', 'dir/in.txt', 'name.txt', 'z.txt'], changes: [{ path: 'NAME.txt', type: 'A' }, { path: 'dir', type: 'D' }, { path: 'dir/in.txt', type: 'A' }, { path: 'name.txt', type: 'D' }, { path: 'z.txt', type: 'M' }] })
    tied.tick('name.txt').props.onClick(tied.click)
    expect([tied.tick('NAME.txt'), tied.tick('name.txt'), tied.tick('dir'), tied.tick('z.txt')].map(e => e.props['aria-checked'])).toEqual([false, false, true, true])
    tied.tick('dir/in.txt').props.onClick(tied.click)
    expect([tied.tick('dir'), tied.tick('dir/in.txt')].map(e => e.props['aria-checked'])).toEqual([false, false])
    tied.button('确认写回').props.onClick(); expect(tied.confirmed).toEqual([['z.txt']])
    // 手上这一版是上次挑出来的一部分（没写成，或者撤销了）：没挑的那个也列着
    const picked = { name: 'p2', zipPath: 'x', base: 'a', head: 'w', paths: ['a.ts'], changes: [{ path: 'a.ts', type: 'M' }], pickedFrom: { whole: 'b', join: 'j', left: [{ path: 'b.ts', type: 'A' }] } }
    const again = preview(picked)
    expect([again.tick('a.ts'), again.tick('b.ts')].map(e => e.props['aria-checked'])).toEqual([true, false]); expect(again.says()).toContain('只写打勾的 1 个，另外 1 个不写')
    again.button('确认写回').props.onClick(); expect(again.confirmed).toEqual([undefined]) // 挑的没变：直接写手上这一版
    again.tick('b.ts').props.onClick(again.click); again.button('确认写回').props.onClick(); expect(again.confirmed[1]).toEqual(['a.ts', 'b.ts'])
    // 只是看看的时候：没挑的另列在后面，写明还留在分支里
    expect(preview(picked, { viewOnly: true, preview: { viewOnly: true } }).says()).toContain('你没挑、还留在分支里的 1 个：')
  })

  it('看改动时提意见：鼠标移到一行上才有“提意见”，回车记下，攒着不发；点“发给分支”才发，带着文件、行号和那一行的原文', async () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['src/a.ts'], changes: [{ path: 'src/a.ts', type: 'M', added: 2, removed: 1 }] }
    const diff = ['diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -10,3 +10,4 @@ function f() {', ' const a = 0', '-const x = 1', '+const x = 2', '+const y = 3', ' return a', ''].join('\n')
    const drafts = new Map<string, unknown[]>(), sent: number[] = []
    const p = preview(pkg, { canNote: true, drafts, onNotesSent: () => sent.push(1) }, diff)
    // 平时不露：那条样式把没被鼠标指着的行上的“提意见”藏起来
    expect(p.find(e => e.type === 'style')[0].props.children).toContain('[data-tercet-dsh-line]:not(:hover):not(:focus-within)>[data-tercet-dsh-note-add]')
    p.find(e => e.props.role === 'button' && e.props.title?.startsWith('src/a.ts'))[0].props.onClick(); await p.settle()
    const lines = () => p.find(e => e.props['data-tercet-dsh-line'] === '' && e.type === 'div' && !e.props.role)
    // 能提意见的是改动里真的那五行；@@ 那一行、文件头不算
    expect(lines().map(e => p.textOf(e).replace('提意见', ''))).toEqual([' const a = 0', '-const x = 1', '+const x = 2', '+const y = 3', ' return a'])
    const add = (at: number) => p.find(e => e.props['data-tercet-dsh-note-add'] === '' && e.type === 'button' && e.props.title === '对这一行写意见')[at].props.onClick(p.click)
    const write = (said: string) => { const box = () => p.find(e => e.type === 'textarea')[0]; box().props.onChange({ target: { value: said } }); box().props.onKeyDown({ ...p.click, key: 'Enter' }) }
    add(3); expect(p.find(e => e.type === 'textarea')).toHaveLength(1); write('这里要 4')
    add(1); write('这一行不该删')
    // 整个文件的意见
    p.find(e => e.props['data-tercet-dsh-note-add'] === '' && e.props.title === '对这个文件写意见')[0].props.onClick(p.click); write('  这个文件别动格式  ')
    expect(p.says()).toContain('写了 3 条意见，还没发'); expect(p.posts.filter(x => x.url.endsWith('change-notes'))).toEqual([])
    expect([...drafts.keys()]).toEqual(['t1']) // 记在这个分支名下：收起改动再打开还在
    expect(preview(pkg, { canNote: true, drafts }, diff).says()).toContain('写了 3 条意见，还没发')
    expect(preview(pkg, { canNote: true, drafts, threadId: 't2' }, diff).says()).not.toContain('条意见')
    p.button('发给分支').props.onClick(); await p.settle()
    expect(p.posts.at(-1)).toEqual({ url: '/api/tercet-dsh/change-notes', body: { threadId: 't1', pkg: 'p', head: 'b', notes: [
      { path: 'src/a.ts', line: 12, text: 'const y = 3', comment: '这里要 4' },
      { path: 'src/a.ts', line: 11, old: true, text: 'const x = 1', comment: '这一行不该删' },
      { path: 'src/a.ts', comment: '这个文件别动格式' },
    ] } })
    expect(sent).toEqual([1]); expect(p.says()).not.toContain('条意见'); expect(drafts.size).toBe(0)
    // 不能打字的地方（已完成、项目暂停）：没有“提意见”
    const locked = preview(pkg, { viewOnly: true, preview: { viewOnly: true } }, diff)
    locked.find(e => e.props.role === 'button' && e.props.title?.startsWith('src/a.ts'))[0].props.onClick(); await locked.settle()
    expect(locked.find(e => e.props['data-tercet-dsh-note-add'] === '')).toEqual([]); expect(locked.says()).toContain('+const y = 3')
  })

  it('写了意见还没发，这一版就换了：一条都不丢。去掉几个勾重出的，还在原来那一行；插件合出来的、它又交的，行号对不上了，另列着，能改能删，发的时候写明是早先一版的、带着当时看到的那一行', async () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts', 'b.ts'], changes: [{ path: 'a.ts', type: 'M' }, { path: 'b.ts', type: 'M' }] }
    const diff = ['@@ -1,2 +1,2 @@', ' const a = 0', '-old()', '+run()'].join('\n'), drafts = new Map<string, any[]>()
    const open = async (p: ReturnType<typeof preview>, path: string) => { p.find(e => e.props.role === 'button' && e.props.title?.startsWith(path))[0].props.onClick(); await p.settle() }
    const add = (p: ReturnType<typeof preview>, title: string, at: number) => p.find(e => e.props['data-tercet-dsh-note-add'] === '' && e.type === 'button' && e.props.title === title)[at].props.onClick(p.click)
    const write = (p: ReturnType<typeof preview>, said: string) => { const box = () => p.find(e => e.type === 'textarea')[0]; box().props.onChange({ target: { value: said } }); box().props.onKeyDown({ ...p.click, key: 'Enter' }) }
    const p = preview(pkg, { canNote: true, drafts }, diff)
    await open(p, 'a.ts'); add(p, '对这一行写意见', 2); write(p, '换个名字'); add(p, '对这个文件写意见', 1); write(p, 'b 先别动')
    // 他自己去掉 b.ts 再确认：照挑的重出了一版，说的还是同一份改动
    const picked = preview({ ...pkg, name: 'p-2', head: 'c', paths: ['a.ts'], changes: [pkg.changes[0]], pickedFrom: { whole: 'b', join: 'j', left: [pkg.changes[1]] } }, { canNote: true, drafts, viewOnly: true, preview: { viewOnly: true } }, diff)
    expect(picked.says()).toContain('写了 2 条意见，还没发'); expect(picked.says()).not.toContain('早先一版'); expect(picked.says()).toContain('b 先别动')
    await open(picked, 'a.ts'); expect(picked.says()).toContain('+run()提意见你的意见换个名字')
    // 插件合出来的（起点、停在哪都变了，b.ts 也不在里面了）：那一行、那个文件都另列着，新的一版上同一个行号不会贴错
    const next = preview({ ...pkg, name: 'p-3', base: 'a2', head: 'd', paths: ['a.ts'], changes: [pkg.changes[0]] }, { canNote: true, drafts }, diff)
    await open(next, 'a.ts'); const text = next.says()
    expect(text).toContain('早先一版上写的 2 条意见：a.ts，第 2 行：run()你的意见换个名字'); expect(text).toContain('b.ts你的意见b 先别动'); expect(text).not.toContain('+run()提意见你的意见')
    // 在新的一版上再写一条；改早先的那条，它还是早先那条
    add(next, '对这一行写意见', 2); write(next, '新的一条')
    const edit = next.find(e => typeof e.type === 'function' && next.textOf(e) === '改'); edit.find(e => e.props.onClick)!.props.onClick()
    expect(drafts.get('t1')).toHaveLength(3)
    next.find(e => e.type === 'textarea')[0].props.onKeyDown({ ...next.click, key: 'Escape' })
    next.button('发给分支').props.onClick()
    // 发的这一会儿又写了一条：不跟着划掉
    add(next, '对这一行写意见', 0); write(next, '发的时候写的'); await next.settle()
    expect(next.posts.at(-1)).toEqual({ url: '/api/tercet-dsh/change-notes', body: { threadId: 't1', pkg: 'p-3', head: 'd', notes: [
      { path: 'a.ts', line: 2, text: 'run()', comment: '换个名字', prior: true }, { path: 'b.ts', comment: 'b 先别动', prior: true }, { path: 'a.ts', line: 2, text: 'run()', comment: '新的一条' },
    ] } })
    expect(drafts.get('t1')!.map(n => n.comment)).toEqual(['发的时候写的']); expect(next.says()).toContain('写了 1 条意见，还没发')
    // 他自己删掉：没了，不留空壳
    next.find(e => typeof e.type === 'function' && next.textOf(e) === '删掉')[0].props.onClick(); expect(drafts.size).toBe(0)
  })

  it('正写到一半、还没点“记下”，这张清单就收起来了（他点了确认写回、换了一版）：打的字还在，当成写好的一条；取消、按 Esc 就回到写之前的样子', async () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts'], changes: [{ path: 'a.ts', type: 'M' }] }, drafts = new Map<string, any[]>(), open = () => preview(pkg, { canNote: true, drafts })
    const begin = (p: ReturnType<typeof preview>) => p.find(e => e.props['data-tercet-dsh-note-add'] === '' && e.type === 'button')[0].props.onClick(p.click), box = (p: ReturnType<typeof preview>) => p.find(e => e.type === 'textarea')[0]
    const type = (p: ReturnType<typeof preview>, value: string) => box(p).props.onChange({ target: { value } }), key = (p: ReturnType<typeof preview>, name: string) => box(p).props.onKeyDown({ ...p.click, key: name })
    const first = open(); begin(first); type(first, '写到一'); type(first, '写到一半')
    // 没点“记下”，这张清单没了，再打开
    const again = open(); expect(again.says()).toContain('你的意见写到一半'); expect(drafts.get('t1')).toEqual([{ on: 'a\nb', path: 'a.ts', comment: '写到一半' }])
    // 改它，改到一半反悔：回到写之前的样子。清空了又没点“记下”的，也不算他删了
    begin(again); type(again, '改坏了'); key(again, 'Escape'); expect(drafts.get('t1')!.map(n => n.comment)).toEqual(['写到一半'])
    begin(again); type(again, ' '); expect(drafts.get('t1')!.map(n => n.comment)).toEqual(['写到一半']); key(again, 'Enter'); expect(drafts.size).toBe(0)
    // 新写的一条取消了：什么都不留
    begin(again); type(again, '算了'); expect(drafts.size).toBe(1); key(again, 'Escape'); expect(drafts.size).toBe(0); expect(box(again)).toBeUndefined()
    // 输入框还开着就点“发给分支”：一起发，发出去以后框收起来，不会再发第二遍
    begin(again); type(again, '一起发'); again.button('发给分支').props.onClick(); await again.settle()
    expect(again.posts.at(-1)!.body.notes).toEqual([{ path: 'a.ts', comment: '一起发' }]); expect(drafts.size).toBe(0); expect(box(again)).toBeUndefined()
    // 发的这一会儿接着往下打：没发出去的留着，框不收
    begin(again); type(again, '先发'); again.button('发给分支').props.onClick(); type(again, '先发，再加一句'); await again.settle()
    expect(drafts.get('t1')!.map(n => n.comment)).toEqual(['先发，再加一句']); expect(box(again).props.value).toBe('先发，再加一句')
  })

  it('没发成的意见（换了一版、断网）：一条都不划掉；删掉分支以后，它没发的意见也不留着', async () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts'], changes: [{ path: 'a.ts', type: 'M' }] }, drafts = new Map<string, any[]>([['t1', [{ on: 'a\nb', path: 'a.ts', comment: '改' }]]])
    const p = preview(pkg, { canNote: true, drafts, refuse: '它手上已经是新的一版了，这些意见没有发，都还留着。看过新的改动再发' })
    p.button('发给分支').props.onClick(); await p.settle()
    expect(p.says()).toContain('这些意见没有发，都还留着'); expect(drafts.get('t1')).toHaveLength(1)
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), at = source.indexOf('    async function deleteBranch(thread) {'), kept = new Map([['t1', [1]], ['t2', [2]]])
    const run = (ok: boolean) => new Function('deleteWarningText', 'window', 'postJson', 'noteDrafts', source.slice(at, source.indexOf('\n    }', at) + 6) + '; return deleteBranch')(async () => '', { confirm: () => true, alert: () => undefined }, async () => ({ ok, status: 200, body: {} }), kept)({ id: 't1' })
    await run(false); expect([...kept.keys()]).toEqual(['t1', 't2']); await run(true); expect([...kept.keys()]).toEqual(['t2'])
  })

  it('写回前的确认：剩下的那一版说一句“先写回的那一部分已经不能再撤销了”，别的版本、只是看看的时候都不说；插件合出来、把他去掉的勾弄没了的，那行灰字里带上半句', () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts'], changes: [{ path: 'a.ts', type: 'M' }] }, gone = '先写回的那一部分已经不能再撤销了'
    expect(preview({ ...pkg, rest: true }).says().split(gone)).toHaveLength(2)
    expect(preview(pkg).says()).not.toContain(gone); expect(preview({ ...pkg, rest: true }, { viewOnly: true, preview: { viewOnly: true } }).says()).not.toContain(gone)
    const { slots } = loadClient(), Dock = slots['conversation.input.dock'].component
    const show = (p: object) => {
      const t = thread('m', 'packaged', { package: { ...pkg, ...p } })
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: t.id, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [t] }
      try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's-m', useProjection: () => undefined })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    expect(show({ mergedIn: true, pickLost: true })).toContain('>还没写进项目：项目里有别的改动，插件已经合进这一版，分支没有再验证过，你先前去掉的勾也没有带过来。看过改动，再点“写回到项目”<')
    expect(show({ mergedIn: true })).not.toContain('去掉的勾')
  })

  it('点的时候手上那一版已经换了：什么都没写，那句话等新的一版摆出来以后还在，不会一闪就没；再有新动静才收走。平时换包照旧把上一次的结果收走', async () => {
    const pkg = { name: 'p', zipPath: 'x', base: 'a', head: 'b', paths: ['a.ts'], changes: [{ path: 'a.ts', type: 'M' }] }, said = '它手上已经是新的一版了，这次什么都没动。看过新的改动以后再点一次。'
    const dock = threadDock(async (url) => ({ ok: false, status: 200, body: url.endsWith('/writeback') ? { ok: false, output: said, again: true, newer: true, status: 'packaged' } : {} }))
    const line = (t: object) => dock.draw(t).find(e => e.type === dock.StatusLine)!.props
    const one = thread('t', 'packaged', { package: pkg }), two = thread('t', 'packaged', { package: { ...pkg, name: 'p-2', head: 'c' } })
    line(one); await dock.press(one, '写回到项目')
    expect(line(one)).toMatchObject({ sub: said, bad: false }); expect(dock.refreshed()).toBeGreaterThan(0)
    // 新的一版到了：那句话还在；状态变了才收走
    expect(line(two)).toMatchObject({ sub: said, bad: false }); expect(line(two).sub).toBe(said)
    expect(line(thread('t', 'written-back', { package: { ...pkg, name: 'p-2', head: 'c' } })).sub).not.toContain('新的一版')
    // 别的结果：换了包就收走
    const plain = threadDock(async () => ({ ok: false, status: 200, body: { ok: false, output: '插件正在合……', again: true } })), sub = (t: object) => plain.draw(t).find(e => e.type === plain.StatusLine)!.props.sub
    sub(one); await plain.press(one, '写回到项目'); expect(sub(one)).toContain('插件正在合'); expect(sub(two)).not.toContain('插件正在合')
  })

  it('只写回了一部分的分支：底下那一行一直在，写明还有几个没写，能撤销、能写回剩下的；右栏那一行也不说“已写回”', async () => {
    const { slots } = loadClient()
    const Dock = slots['conversation.input.dock'].component, Panel = slots['sidebar.right.pane.tab:tercet-dsh/panel'].component
    const project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    const show = (t: any) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', self: t.id, project, threads: [t] }
      try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's-' + t.id, useProjection: () => undefined })).replace(/<!-- -->/g, '') } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const whole = { name: 'demo', zipPath: 'x', base: 'a', head: 'b', paths: ['a.txt'], changes: [{ path: 'a.txt', type: 'A' }], landed: 'l' }
    const part = { ...whole, head: 'w', pickedFrom: { whole: 'b', join: 'j', left: [{ path: 'b.txt', type: 'A' }, { path: 'c.txt', type: 'D' }] } }
    const partial = show(thread('part', 'written-back', { package: part }))
    for (const w of ['>已写回 1 个文件<', '另外 2 个文件你没挑，没有写进项目，还留在分支里', '>看改动<', '>撤销写回<', '>写回剩下的<']) expect(partial).toContain(w)
    // 写回以后又聊了别的：整包写回的那一行收走，只写了一部分的不收
    expect(show(thread('part', 'written-back', { package: part, movedOn: true }))).toContain('>写回剩下的<')
    // 新基线还没记上（landed）的那一下也一样：写没写全只看挑了什么
    for (const w of ['另外 2 个文件你没挑', '>撤销写回<', '>写回剩下的<']) expect(show(thread('part', 'written-back', { package: { ...part, landed: undefined } }))).toContain(w)
    for (const w of ['已写回', '撤销写回', '看改动']) expect(show(thread('all', 'written-back', { package: whole, movedOn: true }))).not.toContain(w)
    const full = show(thread('all', 'written-back', { package: whole }))
    expect(full).toContain('>撤销写回<'); for (const w of ['写回剩下的', '没挑']) expect(full).not.toContain(w)
    // 撤销了、还没写：都不算“还有没写的”
    expect(show(thread('undone', 'packaged', { package: { ...part, landed: undefined } }))).toContain('这一版只带你挑的文件，另外 2 个不在里面，留在分支里')
    expect(show(thread('undone', 'packaged', { package: { ...part, landed: undefined } }))).not.toContain('写回剩下的')
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project, threads: [thread('part', 'written-back', { package: part }), thread('all', 'written-back', { package: whole })] }
    try {
      const panel = renderToStaticMarkup(React.createElement(Panel, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '')
      expect(panel).toContain('只写回了一部分，还有 2 个文件没写'); expect(panel).toContain('已写回')
    } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    // 只写挑出来的：发给另一个接口，带着界面上看到的是哪一版；结果的样子和整包写回一样
    const posted: unknown[] = [], { writePicked } = writeCalls(async (url, body) => { posted.push([url, body]); return { ok: false, status: 200, body: { ok: false, output: '项目里有别的改动……', merged: true } } })
    expect(await writePicked({ id: 't' }, { name: 'demo', head: 'b' }, ['a.txt'])).toEqual({ ok: false, output: '项目里有别的改动……', merged: true, again: false, newer: false })
    expect(posted).toEqual([['/api/tercet-dsh/write-picked', { threadId: 't', pkg: 'demo', head: 'b', only: ['a.txt'] }]])
  })

  it('中控被 DSH 通知叫醒又没话说的那一轮不显示；别的轮次、别的原因被拦下的照常', () => {
    const { slots } = loadClient()
    const Turn = slots['conversation.chat.turnTail'].component
    const show = (turn: number, kind: string, silentTurns?: number[]) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', silentTurns }, threads: [] }
      try { return renderToStaticMarkup(React.createElement(Turn, { tercetDshSessionId: 'c', turn: { turn, start: { time: 1 }, end: { time: 2, data: { reason: { kind } } } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    expect(show(4, 'blocked', [4])).toContain('data-tercet-dsh-silent')
    for (const html of [show(4, 'blocked'), show(4, 'blocked', [3]), show(4, 'completed', [4])]) expect(html).toBe('')
  })

  it('“这一轮不显示”只认中控自己的对话：分支的对话里一轮都不藏（轮次的编号是中控那边的）；除了被拦下的空轮次，别的轮次怎么断的都照常画', () => {
    const { slots } = loadClient()
    const Turn = slots['conversation.chat.turnTail'].component
    const show = (role: string, turn: number, kind: string, project: object) => {
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', ...project }, threads: [] }
      try { return renderToStaticMarkup(React.createElement(Turn, { tercetDshSessionId: role === 'thread' ? 'sb' : 'c', turn: { turn, start: { time: 1 }, end: { time: 2, data: { reason: { kind } } } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    expect(show('coordinator', 4, 'blocked', { silentTurns: [4] })).toContain('data-tercet-dsh-silent')
    // 分支的第 4 轮和中控的第 4 轮没有关系
    for (const kind of ['blocked', 'error', 'completed']) expect(show('thread', 4, kind, { silentTurns: [4], hiddenTurns: [4] }), kind).toBe('')
    // 没有“断了的那一轮藏起来”这回事：出错、被停下的轮次，DSH 怎么画就怎么画
    for (const kind of ['error', 'interrupted', 'aborted', 'blocked']) expect(show('coordinator', 1, kind, { silentTurns: [], hiddenTurns: [1] }), kind).toBe('')
  })

  it('组件里先 return 再用 hook 会让整块崩掉：整个文件都没有这种写法', () => {
    const lines = readFileSync(join(here, '..', 'client.js'), 'utf8').split('\n'), wrong: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const head = /^( *)(?:async )?function ([A-Z]\w*)\(/.exec(lines[i]); if (!head) continue
      const pad = head[1] + '  '; let returned = 0
      for (let j = i + 1; j < lines.length && lines[j] !== head[1] + '}'; j++) {
        if (!lines[j].startsWith(pad) || /^\s/.test(lines[j].slice(pad.length))) continue
        const line = lines[j].slice(pad.length)
        if (returned && (/React\.use[A-Z]/.test(line) || /(?:=|^)\s*use[A-Z]\w*\(/.test(line))) wrong.push(head[2] + ' 第 ' + (j + 1) + ' 行，前面第 ' + returned + ' 行已经 return 了')
        if (/^(?:if \(.*\) )?return\b/.test(line) || /^if \(.*\) return\b/.test(line)) returned ||= j + 1
      }
    }
    expect(wrong).toEqual([])
  })

  it('一块界面装不上或画不出来：只少那一块，别的照常，并且报给后台写日志', async () => {
    const sent: any[] = [], before = globalThis.fetch, quietly = console.error
    ;(globalThis as any).fetch = async (url: string, init: any) => { if (url.endsWith('/client-log')) sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) } }
    console.error = () => undefined
    try {
      const { slots } = loadClient((name) => { if (name === 'conversation.chat.turnTail') throw new TypeError('slots changed') })
      expect(slots['conversation.chat.turnTail']).toBeUndefined()
      expect(slots['main:tercet-dsh-projects']).toBeTruthy(); expect(slots['conversation.input.dock']).toBeTruthy()
      expect(sent).toEqual([expect.objectContaining({ module: '对话里的分支卡片', broken: true, text: expect.stringContaining('slots changed') })])
      // 画到一半出错：这一块换成一句说明
      const Guard = slots['main:tercet-dsh-projects'].component
      const g = new Guard({}); g.state = Guard.getDerivedStateFromError(new Error('boom'))
      expect(renderToStaticMarkup(g.render())).toContain('「项目页」这一块出错了，已经单独停用')
      g.componentDidCatch(new Error('boom'), { componentStack: 'at X' })
      expect(sent.at(-1)).toMatchObject({ module: '项目页', broken: true })
      const quiet = new slots['conversation.session.header.utilities'].component({}); quiet.state = { error: new Error('x') }
      expect(quiet.render()).toBeNull()
    } finally { globalThis.fetch = before; console.error = quietly }
  })

  it('中控顶栏写项目的图标和名字，带项目菜单；别的对话不碰；归档了的没有菜单', async () => {
    const before = globalThis.fetch, quietly = console.error, project = { id: 'p', name: '测试专用', icon: 'flag', iconColor: 'green', workRepo: 'D:\\work\\p', coordinatorSessionId: 'session-c', alive: true }
    const draw = async (more: object, session: string) => {
      ;(globalThis as any).fetch = async (url: string) => ({ ok: true, json: async () => url === '/api/tercet-dsh/events' ? { ok: true, projects: [{ ...project, ...more }], notices: [] } : {} })
      const { slots, effects } = loadClient(), entry = slots['conversation.session.header.actions']
      await new Promise(resolve => setTimeout(resolve, 20))
      for (const stop of effects) if (typeof stop === 'function') stop()
      expect(entry.options.order).toBeLessThan(0) // 紧跟着 DSH 的标题，排在它自己那些前面
      return renderToStaticMarkup(React.createElement(entry.component, { tercetDshSessionId: session }))
    }
    console.error = () => undefined // 这里没有页面，左栏那一行画不了
    try {
      const html = await draw({ workspaceId: 'w' }, 'c')
      expect(html).toContain('>测试专用</span>'); expect(html).toContain('light-dark(#03b549'); expect(html).toContain('aria-label="更多"')
      expect(await draw({ workspaceId: 'w' }, 's-other')).toBe('')
      expect(await draw({ tucked: 'w' }, 'c')).not.toContain('aria-label="更多"')
    } finally { globalThis.fetch = before; console.error = quietly }
  })

  it('在等你、你还没看的分支：那一行左边有一个小圆点（DSH 未读圆点的大小和颜色），看过的没有；项目卡片上也有', () => {
    const { slots } = loadClient(), g = globalThis as any
    const pkg = { name: 'demo-pkg', zipPath: 'C:\\dl\\demo-pkg.zip', base: 'a', head: 'b', paths: [] }
    const dotsOf = (html: string) => html.match(/<span[^>]*data-tercet-dsh-unread[^>]*>/g) ?? []
    g.__TERCET_DSH_TEST_STATE__ = {
      role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' },
      threads: [
        thread('ask', 'waiting-user', { unread: true, pendingQuestion: { question: '用哪种颜色？', options: [] } }),
        thread('pkg', 'packaged', { package: pkg }),
        thread('busy', 'packaged', { unread: true, running: true, package: pkg }),
        thread('idle', 'working'),
      ],
    }
    try {
      const html = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c' }))
      const dots = dotsOf(html)
      expect(dots).toHaveLength(2)
      for (const dot of dots) for (const css of ['position:absolute', 'left:3px', 'width:6px;height:6px', 'border-radius:50%', 'background:var(--dsw-alias-state-success-primary', 'pointer-events:none']) expect(dot).toContain(css)
      // 卡片上对着标题那一行，单行的在正中；圆点里没有字
      expect(dots.map(d => /top:([^;]+)/.exec(d)![1])).toEqual(['19px', 'calc(50% - 3px)'])
      expect(html).toMatch(/data-tercet-dsh-unread[^>]*><\/span>/)
      // 标题的位置不变：有没有圆点，其余的一模一样
      for (const t of g.__TERCET_DSH_TEST_STATE__.threads) delete t.unread
      const plain = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c' }))
      expect(html.replace(/<span[^>]*data-tercet-dsh-unread[^>]*><\/span>/g, '')).toBe(plain)
    } finally { delete g.__TERCET_DSH_TEST_STATE__ }
    const page = (unread: boolean) => {
      g.__TERCET_DSH_TEST_PROJECTS__ = { essentials: { git: true, worktrees: true }, projects: [{ id: 'p', name: '演示', liveFolder: 'D:\\demo', workRepo: 'W', exists: true, createdAt: now, updatedAt: now, threads: [{ status: 'packaged', running: false, ...unread ? { unread: true } : {} }, { status: 'working', running: false }] }] }
      try { return dotsOf(renderToStaticMarkup(React.createElement(slots['main:tercet-dsh-projects'].component, {}))) } finally { delete g.__TERCET_DSH_TEST_PROJECTS__ }
    }
    expect(page(false)).toEqual([])
    expect(page(true)).toHaveLength(1)
    expect(page(true)[0]).toContain('left:5px;top:27px')
  })

  it('系统通知：页面一打开就把还没弹过的弹出来，不丢第一次；点通知打开那个项目，右栏点开那个分支', async () => {
    const g = globalThis as any, before = g.fetch
    const asked: string[] = [], shown: any[] = [], opened: string[] = [], tabs: string[] = []
    const settle = () => new Promise(resolve => setTimeout(resolve, 40))
    g.fetch = async (url: string, init?: { method?: string }) => {
      asked.push((init?.method ?? 'GET') + ' ' + url)
      const polls = asked.filter(a => a === 'POST /api/tercet-dsh/events').length
      const body = url === '/api/tercet-dsh/events' && init?.method === 'POST' ? { ok: true, projects: [], notices: polls === 1 ? [{ at: now, threadId: 'pkg', sessionId: 's-pkg', projectId: 'p', projectName: '演示', kind: 'packaged', title: '标题 pkg', body: '做完了，写回包已出好' }, { at: now, sessionId: 'c', projectId: 'p', projectName: '演示', kind: 'reply', title: '中控', body: '都弄好了' }] : [] }
        : url === '/api/tercet-dsh/project-open' ? { ok: true, projectId: 'p', sessionId: 'c' }
        : url.startsWith('/api/tercet-dsh/state') ? { role: 'coordinator', threads: [thread('pkg', 'packaged')] }
        : { ok: true }
      return { ok: true, status: 200, json: async () => body }
    }
    g.Notification = class { static permission = 'granted'; onclick?: () => void; constructor(readonly title: string, readonly options: { body: string }) { shown.push(this) } close() { /* 测试里没有真的通知可关 */ } }
    try {
      const { slots, effects } = loadClient(undefined, {
        uiWorkspace: { openSession: (id: string) => { opened.push(id) } },
        sidebarRight: { mounted: { getSnapshot: () => 'c' }, openTab: (kind: string) => { tabs.push(kind) }, isExpanded: () => false, active: () => undefined, closeIn: () => undefined, tabsIn: () => [] },
      })
      await settle()
      expect(shown.map(n => [n.title, n.options.body])).toEqual([['演示 · 标题 pkg', '做完了，写回包已出好'], ['演示 · 中控', '都弄好了']])
      shown[0].onclick()
      await settle()
      expect(asked).toContain('POST /api/tercet-dsh/project-open')
      expect(opened).toEqual(['c'])
      expect(tabs).toEqual(['tercet-dsh'])
      // 右栏的讨论串页里，点开的就是那个分支
      g.__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('pkg', 'packaged')] }
      const html = renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c', useResource: () => undefined, SessionProvider: () => null, renderSlot: () => null }))
      expect(html).toContain('返回讨论串'); expect(html).toContain('标题 pkg')
      // 中控的（没有 threadId）：点了只打开项目，不去动右栏
      shown[1].onclick()
      await settle()
      expect([opened, tabs]).toEqual([['c', 'c'], ['tercet-dsh']])
      for (const stop of effects) if (typeof stop === 'function') stop()
    } finally { g.fetch = before; delete g.Notification; delete g.__TERCET_DSH_TEST_STATE__ }
  })

  it('「…」菜单里的「通知」：每一档都不一样，没设过的显示“仅分支”，选“无”只关总开关；页面里才有的搭配写“自定义”', async () => {
    const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), from = source.indexOf('const NOTIFY_LEVELS'), to = source.indexOf('/** 系统让不让这个窗口弹通知')
    const posted: any[] = [], calls: string[] = []
    const { notifyMenu } = new Function('postJson', 'report', source.slice(from, to) + '; return { notifyMenu }')(async (_url: string, body: unknown) => { posted.push(body); return { ok: true, body: { notify: {} } } }, () => undefined)
    const tools = { close: () => { calls.push('close') }, refresh: () => { calls.push('refresh') }, openSettings: (page: string) => { calls.push(page) } }
    const menu = (notify?: object) => notifyMenu({ id: 'p', ...notify ? { notify } : {} }, tools)[0]
    const ticked = (notify?: object) => { const m = menu(notify); return [m.hint, m.children.filter((c: any) => c.checked).map((c: any) => c.label)] }
    expect(ticked()).toEqual(['仅分支', ['仅分支']])
    for (const c of menu().children.filter((c: any) => /^notify-(?!more)/.test(c.key))) c.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(posted).toEqual([
      { projectId: 'p', on: true, coordinator: 'all', branches: 'all' }, { projectId: 'p', on: true, coordinator: 'all', branches: 'none' }, { projectId: 'p', on: true, coordinator: 'none', branches: 'all' },
      { projectId: 'p', on: true, coordinator: 'needs', branches: 'needs' }, { projectId: 'p', on: false },
    ])
    expect(posted.map(({ on, coordinator, branches }) => ticked({ ...on ? {} : { off: true }, coordinator: coordinator ?? 'all', branches: branches ?? 'all' })[1])).toEqual([['中控和分支'], ['仅中控'], ['仅分支'], ['需要你时'], ['无']])
    expect(ticked({ coordinator: 'none', branches: 'needs' })).toEqual(['自定义', []])
    calls.length = 0; menu().children.at(-1).onClick()
    expect(calls).toEqual(['close', 'notify'])
  })

  it('分支等子 Agent 时的几行进度：只有一档灰、没有框和能点的东西，还在做的一个一行收成省略号；只在分支的对话里；没有时一点不留', () => {
    const { slots } = loadClient(), project = { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }
    const show = (kids: unknown, role = 'thread') => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project, threads: [thread('one', 'working')], ...role === 'thread' ? { self: 'one' } : {}, ...kids ? { kids } : {} }; try { return renderToStaticMarkup(React.createElement(slots['conversation.input.dock'].component, { tercetDshSessionId: 's-one' })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const block = (html: string) => /<div data-tercet-dsh-kids="".*?(?=<\/div><\/div><\/div><\/div>)/.exec(html)?.[0] ?? '', words = (html: string) => block(html).replace(/<\/div>/g, '|').replace(/<[^>]*>/g, '')
    const kids = (n: object, ...lines: string[]) => ({ total: 0, done: 0, doing: 0, waiting: 0, cut: 0, ...n, lines: lines.map(l => ({ who: l, what: '2 分钟、9 步' })) })
    const four = show(kids({ total: 4, done: 3, doing: 1 }, '查价格'))
    expect(words(four)).toBe('子 Agent：4 个里 3 个做完了，1 个还在做|查价格：2 分钟、9 步'); expect(block(four)).toContain('text-overflow:ellipsis;white-space:nowrap'); expect(block(four)).not.toMatch(/background|border|shadow|<svg|<button|role=|tabindex/); expect(block(four).match(/color:/g)).toHaveLength(1)
    expect(words(show(kids({ total: 1, doing: 1 }, 'a')))).toBe('子 Agent：1 个在做|a：2 分钟、9 步'); expect(words(show(kids({ total: 2, doing: 2 }, 'a', 'b')))).toBe('子 Agent：2 个都在做|a：2 分钟、9 步|b：2 分钟、9 步'); expect(words(show(kids({ total: 1, waiting: 1 })))).toBe('子 Agent：1 个停下等你')
    expect(words(show(kids({ total: 9, done: 1, doing: 6, waiting: 1, cut: 1 }, 'a', 'b', 'c', 'd')))).toBe('子 Agent：9 个里 1 个做完了，6 个还在做，1 个停下等你，1 个没做完就停了|' + ['a', 'b', 'c', 'd'].map(l => l + '：2 分钟、9 步').join('|') + '|还有 2 个')
    expect(show(undefined)).not.toContain('data-tercet-dsh-kids=""'); expect(show(kids({ total: 1, doing: 1 }, 'a'), 'coordinator')).not.toContain('data-tercet-dsh-kids=""')
  })
  it('shows the answer card inside a waiting thread', () => {
    const { slots } = loadClient()
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = {
      role: 'thread', self: 'ask',
      project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' },
      threads: [thread('ask', 'waiting-user', { pendingQuestion: { question: '用哪种颜色？', options: ['红', '蓝'] } })],
    }
    const Dock = slots['conversation.input.dock'].component
    const html = renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 's-ask' }))
    expect(html).toContain('用哪种颜色？')
    expect(html).toContain('>红<')
    delete (globalThis as any).__TERCET_DSH_TEST_STATE__
  })
})

describe('DSH 自带浏览器的地址栏', () => {
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), cut = (from: string, to: string) => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
  const words = cut('// ADDRESS_TEXT begin', '// ADDRESS_TEXT end'), hands = cut('function createAddressSearch', '// ---------- 草稿卡片：稿子的字')
  const { looksLikeAddress, searchInstead } = new Function(words + '; return { looksLikeAddress, searchInstead }')() as { looksLikeAddress(t: string): boolean; searchInstead(t: string): string }

  it('是网址的原样交给 DSH', () => {
    for (const t of [
      'www.google.com', 'example.com', 'EXAMPLE.com', 'example.com.', 'example.com/a?b=c#d', 'example.com?q=1', '百度.com', 'www。baidu。com', 'b23.tv', 'youtu.be', 'xn--fsqu00a.xn--fiqs8s', 'my_host.example.com',
      'example.dev', 'a.b.xyz/c', 'gov.uk', '例子.中国', '例子.公司/a', '例子.台灣', 'printer.local', 'a.localhost', 'package.json:8080', '例子.中国:8080', // 结尾在小表里的；带端口的不看表
      'localhost', 'LOCALHOST', 'localhost/a', 'localhost:3000', 'localhost:3000/a?b', 'foo:3000', 'nas/', '127.0.0.1', '1.2.3.4:80/x', '192.168.1.1/24', '[::1]', '[::1]:3000/a',
      // 有协议头的：DSH 不认的由它拒绝
      'https://example.com/', 'http://nas', 'https://哔哩哔哩', 'https://a b', 'HTTPS://a b', 'https://package.json', 'file:///c:/x', 'javascript:alert(1)', 'about:blank', 'mailto:a@b.com', 'https://u:p@b.com',
    ]) expect([t, looksLikeAddress(t), searchInstead(t)]).toEqual([t, true, ''])
  })
  it('像本机的路径、带着密码、带着登录记号的：不送去搜索，交给 DSH（它不认的会报错）', () => {
    const hidden = '\u202a', sent = [
      'C:\\a.txt', 'C:\\Program Files\\a.txt', 'c:/My Docs/a.txt', 'file:///C:/My Docs/a.txt', '\\\\nas\\共享 文件夹\\a.txt',
      // 资源管理器“复制为路径”带引号，属性窗口里复制的前面有看不见的字符
      '"C:\\Users\\someone\\合同 报价.pdf"', '“C:\\Users\\a.pdf”', "'C:\\a.txt'", '"C:/My Docs/a.txt"', '"\\\\nas\\共享\\工资.xlsx"', '"file:///C:/My Docs/a.txt"', hidden + 'C:\\Users\\a.pdf', '\u200bC:/My Docs/a.pdf', hidden + '"C:/My Docs/a.pdf"', hidden + '/Users/x/a.txt',
      '%USERPROFILE%\\Documents\\工资.xlsx', '%APPDATA%', '%ProgramFiles(x86)%/a b', '~/.ssh/id_rsa', '"~/我的 文件/a.txt"', '打开 ~/.ssh/id_rsa', '~\\Desktop\\a.txt', '\\Users\\someone\\a.txt', '..\\a\\b.txt', 'Users\\someone\\a.pdf', '(C:\\a.pdf)', '打开 C:\\Users\\a.pdf', '打开 C:/Users/a.pdf', 'C：\\Users\\a', 'file :///C:/a',
      '/etc/hosts', '/Users/x/secret.txt', '//nas/share', '//nas/共享 文件夹/工资.xlsx', '"//nas/共享 文件夹/工资.xlsx"', 'home/me/keys', '合同/报价.pdf', '$HOME/.ssh/id_rsa',
      // 账号:密码@主机：账号、密码里什么字都可能有
      'user:pw@b.com', '张三:pw@b.com', 'user:pw@b.com 登不上', '张三:pw@b.com 登不上', '看看 https://u:p@b.com', 'user:p#ss@host.com', 'user_1:p#ss@host.com', 'user_1:p/ss@host.com', '张三:p?ss@host.com', '1admin:p?ss@host.com', 'admin:pa ss@host.com', '"https://user:pa ss@h.com"', 'ht tps://u:p#x@h.com', 'https：//user:p#ss@h.com', '看看 https://u:p#x@h.com', 'me@mail.com:hunter2', 'me@mail.com:p@ss@imap.host.com', '张三：pw@b.com',
      // 网址里带着登录记号；不在小表里的主机名后面跟着一串
      'gitlab.internal/reset?token=abc', 'nas?token=abc', 'router/login?token=abc', 'git.intra/?private_token=glpat-x', 'nas#access_token=abc', 'nas?a&token=abc', 'gitlab.internal/reset?token=abc 打不开', 'gitlab.internal/reset/abc123', 'accounts.example.bank/reset', 'foo.bar/baz',
      // 一句话里夹着完整的网址
      '打开 https://gitlab.internal/reset/abc', '看看https://a.com/x 是什么', 'https：//a.com/b c', 'ssh://git@host/x 连不上',
      // 整段误贴进来的
      '字'.repeat(2001), '今天 天气 '.repeat(500),
    ]
    expect(sent.filter(t => searchInstead(t) !== '')).toEqual([])
  })
  it('误贴很长的字也不卡：到上限为止的、超过上限的，都是一眨眼', () => {
    for (const bit of ['a:b ', 'a:', ':', '@', 'a@', 'a@b ', '?', '?a', '&a', '#a&', '/', '.', './', '"', ' "', '%a', '%', '~/', 'a ', '\u200b', '好', 'x.', 'a-', '1.', 'https:', 'a:b@']) for (const long of [bit.repeat(2000).slice(0, 2000), bit.repeat(2000).slice(0, 1999) + '!', bit.repeat(100_000)]) {
      const at = performance.now(); searchInstead(long); expect(performance.now() - at, JSON.stringify(bit) + long.length).toBeLessThan(50)
    }
  })
  it('不是网址的去搜索', () => {
    for (const t of [
      '哔哩哔哩', '百度', 'bilibili', 'www', '今天天气怎么样', '今天 天气', '哔哩　哔哩', 'example.com 怎么样', 'how to use github.com', 'example.com/a b',
      'foo/bar', '和/或', 'TCP/IP', 'km/h', '24/7', '1/2', '2026/12/26', '3.5/5', '是/否？', 'and/or 怎么用', 'how to edit /etc/hosts', '100%纯棉50%涤纶', 'C#中==和equals', '为什么?', 'a==b', '10:30 开会', '"哔哩哔哩"', '(笑)', 'a.b', 'e.g.', 'node.js', 'v1.2.3', '3.14', '1.1.1', '12345', '16:9', '比例3:2', '1.2.3.999', '::1', 'c++', 'C#', '#话题', 'what?', '真的吗？', '你好。世界', '你好！', 'a,b.com', '-a.com', '50%', 'a@b.com',
      'package.json', 'console.log', 'index.html', 'Array.map', '第一章.简介', '你好。中国', // 结尾不在小表里；中文句号不是域名里的点
      'site:zhihu.com 猫', 'error: xxx', 'C: 盘满了', 'mailto: 怎么用', 'error: a@b.com 发不出去', // 像协议头，其实是一句话
    ]) expect([t, looksLikeAddress(t), searchInstead(t) !== '']).toEqual([t, false, true])
  })
  it('空着的不管；字原样进搜索网址，符号不会把网址弄坏，再判一次就是网址', () => {
    expect(searchInstead('')).toBe(''); expect(searchInstead('  \n')).toBe('')
    expect(searchInstead(' 哔哩哔哩 ')).toBe('https://www.google.com/search?q=%E5%93%94%E5%93%A9%E5%93%94%E5%93%A9')
    for (const t of ['a & b = c # d ? e % f + g', '他说："好" <b>', 'C++ 教程']) expect(new URL(searchInstead(t)).searchParams.get('q')).toBe(t)
    expect(() => searchInstead('坏字 \ud83d')).not.toThrow(); expect(searchInstead(searchInstead('哔哩哔哩'))).toBe('')
  })

  /** 照 DSH 的样子搭一格：data-sidebar-right-tab 里一个表单、一个输入框；提交时把当时收下的字当成要去的地方。 */
  function stage(over: { kind?: string; inputs?: number; deaf?: boolean } = {}) {
    let onSubmit: (e: any) => void = () => {}; const went: string[] = [], warned: string[] = [], later: Array<() => void> = []; let kept = ''
    class Box { shown = ''; get value() { return this.shown } set value(v: string) { this.shown = v } dispatchEvent(e: any) { if (over.deaf) this.shown = kept; else if (e.type === 'input') kept = this.shown; return true } }
    const box = new Box(), room = { getAttribute: () => 's1' }, body = { closest: () => room, getAttribute: () => 't1', querySelectorAll: () => [form] }
    const form: any = { isConnected: true, closest: () => body, querySelectorAll: () => Array.from({ length: over.inputs ?? 1 }, () => box), requestSubmit() { submit() } }
    const submit = (target: any = form) => { let held = false; onSubmit({ target, preventDefault() { held = true }, stopPropagation() {} }); if (!held) went.push(kept); return held }
    const tab = { id: 't1', kind: over.kind ?? 'browser' }, sr = { mounted: { getSnapshot: () => 's1' }, tabsIn: () => [tab], isExpanded: () => true, active: () => tab, openTabs: { subscribe: () => () => {} } }
    const doc = { addEventListener: (_: string, fn: any) => { onSubmit = fn }, removeEventListener: () => { onSubmit = () => {} }, querySelectorAll: () => [body] }
    const make = new Function('document', 'HTMLInputElement', 'Event', 'setTimeout', 'clearTimeout', words + ';' + hands + '; return createAddressSearch')(doc, Box, class { constructor(public type: string) {} }, (fn: () => void) => later.push(fn), () => {})
    const off = make(sr, (e: Error) => warned.push(e.message)) as () => void
    return { went, warned, off, submit, run: () => { for (const fn of later.splice(0)) fn() }, type: (t: string) => { box.shown = t; kept = t } }
  }
  it('要搜索的只去一次，去的是搜索网址；是网址的一下都不碰', () => {
    const s = stage(); s.run()
    s.type('哔哩哔哩'); expect(s.submit()).toBe(true); expect(s.went).toEqual([]); s.run(); expect(s.went).toEqual([searchInstead('哔哩哔哩')])
    s.type('www.google.com'); expect(s.submit()).toBe(false); s.type(''); expect(s.submit()).toBe(false); s.run()
    expect(s.went.slice(1)).toEqual(['www.google.com', '']); expect(s.warned).toEqual([])
    s.off(); s.type('哔哩哔哩'); expect(s.submit()).toBe(false)
  })
  it('别的表单、别的标签不管；DSH 改了接不上就照它原来的走，只记一次，不抛错', () => {
    const files = stage({ kind: 'files' }); files.type('哔哩哔哩'); expect(files.submit()).toBe(false)
    const other = stage(); other.type('x'); expect(other.submit({ closest: () => null })).toBe(false); expect(other.submit({})).toBe(false); expect(other.warned).toEqual([])
    const deaf = stage({ deaf: true }); deaf.run(); for (let i = 0; i < 2; i++) { deaf.type('哔哩哔哩'); deaf.submit(); deaf.run() }; expect(deaf.went).toEqual(['哔哩哔哩', '哔哩哔哩']); expect(deaf.warned).toHaveLength(1)
    const two = stage({ inputs: 2 }); two.run(); two.type('哔哩哔哩'); expect(two.submit()).toBe(false); expect(two.warned).toHaveLength(1)
    const broken = stage(); expect(() => broken.submit({ closest() { throw new Error('坏了') } })).not.toThrow(); expect(broken.warned).toHaveLength(1)
  })
})

describe('草稿卡片', () => {
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8'), between = (from: string, to: string) => { const a = source.indexOf(from), z = source.indexOf(to, a); expect([from, a > 0, z > a]).toEqual([from, true, true]); return source.slice(a, z) }
  const names = (code: string) => [...code.matchAll(/^    (?:const|let|(?:async )?function) (\w+)/gm)].map(m => m[1])
  const textCode = between('// DRAFT_TEXT begin', '// DRAFT_TEXT end'), D = new Function(textCode + '; return {' + names(textCode).join(',') + '}')() as Record<string, any>
  type Run = { t: string; b: boolean }; type Block = { kind: string; text: Run[]; level?: number; start?: number }; type Spot = { i: number; o: number }
  const { readDraft, writeDraft, draftHtml, draftMarkup, putDraft, splitDraft, breakDraft, joinBack, joinNext, boldDraft, tidyDraft, sliceDraft, pasteDraft, draftOfNodes, wordsOf, sizeOf, filledPart, blockOf, DRAFT_LIMIT } = D
  const p = (t: string, b = false): Block => blockOf('p', [{ t, b }])
  const show = (blocks: Block[]) => blocks.map(b => b.kind + ':' + b.text.map(r => r.b ? '[' + r.t + ']' : r.t).join('').replace(/\n/g, '⏎'))

  it('存下来的字和画出来的段来回不走样：存了再打开是同一篇；写法不一样的，存一次以后就不再变', () => {
    for (const t of ['', '一句话', '# 标题\n\n正文第一行\n第二行\n\n- 甲\n- 乙\n\n**核心目标：**\n\n1. 一\n2. 二', '## 小标题\n\n**粗**接着普通 **又粗**', '- \n- 乙', '3. 从三开始\n4. 四', '甲\n\n\n\n乙', '- 甲\n\n1. 一', 'a - b', '1.5 倍', '2026.12.26 开会', '#话题 不是标题', '*斜*', '****', '** 空格 **', '<b>不是格式</b> & "引号"']) expect(writeDraft(readDraft(t)), t).toBe(t)
    for (const [t, settled] of [['* 甲\n• 乙', '- 甲\n- 乙'], ['标题\n- 甲\n- 乙', '标题\n\n- 甲\n- 乙'], ['1. 一\n\n1. 二', '1. 一\n2. 二'], ['### 三级', '## 三级'], ['  - 缩进', '- 缩进'], ['\n\n甲\n \n', '甲'], ['甲\r\n乙', '甲\n乙'], ['甲\n\n\n乙', '甲\n\n乙']]) { expect(writeDraft(readDraft(t))).toBe(settled); expect(writeDraft(readDraft(settled))).toBe(settled) }
    expect(show(readDraft('# 标题\n\n一\n二\n\n- **甲**后面\n- \n\n3. 丙\n4. 丁'))).toEqual(['h:标题', 'p:一⏎二', 'ul:[甲]后面', 'ul:', 'ol:丙', 'ol:丁'])
    expect(D.numbersOf(readDraft('1. a\n2. b\n\nx\n\n3. c\n4. d'))).toEqual([1, 2, 0, 3, 4])
    // 界面上的字数上限和后台是同一个数，数法也一样（一个表情算一个）
    expect(DRAFT_LIMIT).toBe(DRAFT_MAX); expect(D.countOf('好😀')).toBe(2)
  })

  it('随便怎么改（打字、回车、退格、加粗、粘贴、选中替换），存下来再打开，字和样子都和改完时一样', () => {
    let seed = 20261226; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n }, pick = <T>(a: T[]): T => a[rnd(a.length)]
    const starts = ['', '一句话', '# 标题\n\n正文\n第二行\n\n- 甲\n- 乙\n\n**核心：**\n\n1. 一\n2. 二', '- \n- 乙\n\n\n\n尾'], pastes = ['粘一段', '甲\n乙', '# 题\n\n- 一\n- 二', '1. 一\n2. 二\n\n尾巴']
    for (const [letters, words] of [[['字', 'a', ' ', '。', '- ', '1. ', '# ', '\n'], true], [['字', '*', '**', ' ', '- '], false]] as const) for (let k = 0; k < 1200; k++) {
      let blocks: Block[] = readDraft(pick(starts))
      for (let n = 0; n < 12; n++) {
        const spot = (): Spot => { const i = rnd(blocks.length); return { i, o: rnd(sizeOf(blocks[i]) + 1) } }, x = spot(), y = spot(), [from, to] = x.i < y.i || (x.i === y.i && x.o <= y.o) ? [x, y] : [y, x], op = rnd(8)
        const next = op < 2 ? putDraft(blocks, from, rnd(4) ? from : to, [p(pick([...letters]) + pick([...letters]), rnd(5) === 0)]) : op === 2 ? splitDraft(blocks, from) : op === 3 ? breakDraft(blocks, from) : op === 4 ? joinBack(blocks, from.i) : op === 5 ? rnd(2) ? joinNext(blocks, from.i) : putDraft(blocks, from, to, []) : op === 6 ? { blocks: boldDraft(blocks, from, to), at: to } : pasteDraft(blocks, from, rnd(2) ? from : to, readDraft(pick(pastes)))
        if (!next) continue
        const done = tidyDraft(next.blocks, next.at); blocks = done.blocks
        const text = writeDraft(blocks), again: Block[] = readDraft(text), [a, z] = filledPart(blocks)
        expect(done.at.i < blocks.length && done.at.o <= sizeOf(blocks[done.at.i])).toBe(true); expect(blocks.every(b => b.kind === 'p' || !wordsOf(b.text).includes('\n'))).toBe(true)
        expect(writeDraft(again)).toBe(text)
        if (words) { expect(writeDraft(again, true)).toBe(writeDraft(blocks, true)); if (text && !/\n\s*\n|^\s|\s$/.test(blocks.map(b => wordsOf(b.text)).join('|').replace(/\|/g, ''))) expect(again.length).toBeGreaterThanOrEqual(z - a) }
      }
    }
  })

  it('打出格式的记号，当场变成格式，光标跟着字走；普通的星号、减号不动', () => {
    const typed = (t: string, o: number) => { const r = tidyDraft([p(t)], { i: 0, o }); return [show(r.blocks), [r.at.i, r.at.o]] }
    expect(typed('- ', 2)).toEqual([['ul:'], [0, 0]]); expect(typed('1. ', 3)).toEqual([['ol:'], [0, 0]]); expect(typed('# 标', 2)).toEqual([['h:标'], [0, 0]])
    expect(typed('甲\n- 乙\n丙', 7)).toEqual([['p:甲', 'ul:乙', 'p:丙'], [2, 1]]); expect(typed('说**重点**', 7)).toEqual([['p:说[重点]'], [0, 3]])
    for (const t of ['2 ** 3 ** 4', '-5 度', '1.5 倍', '#话题']) expect(typed(t, 3)).toEqual([['p:' + t], [0, 3]])
  })

  it('回车、退格照着列表和标题的规矩来：列表多出一条，空的一条上再按就不列了；标题后面是普通段落；全选了再打，样子也重来', () => {
    const list: Block[] = readDraft('# 题\n\n- 甲乙\n- 丙\n\n1. 一\n2. 二')
    const enter = (i: number, o: number, blocks = list) => { const r = splitDraft(blocks, { i, o }); return [show(r.blocks), [r.at.i, r.at.o]] }
    expect(enter(1, 1)).toEqual([['h:题', 'ul:甲', 'ul:乙', 'ul:丙', 'ol:一', 'ol:二'], [2, 0]]); expect(enter(0, 1)).toEqual([['h:题', 'p:', 'ul:甲乙', 'ul:丙', 'ol:一', 'ol:二'], [1, 0]])
    const empty = splitDraft(list, { i: 2, o: 1 }); expect(show(empty.blocks)[3]).toBe('ul:'); expect(enter(3, 0, empty.blocks)).toEqual([['h:题', 'ul:甲乙', 'ul:丙', 'p:', 'ol:一', 'ol:二'], [3, 0]])
    expect(show(joinBack(list, 1).blocks)[1]).toBe('p:甲乙'); expect(show(joinBack(readDraft('上\n\n下'), 1).blocks)).toEqual(['p:上下']); expect(joinBack(readDraft('上'), 0)).toBeNull(); expect(show(joinNext(list, 1).blocks)[1]).toBe('ul:甲乙丙')
    // 删掉第一条，后面的数字往前补
    expect(writeDraft(tidyDraft(putDraft(list, { i: 3, o: 0 }, { i: 4, o: 0 }, []).blocks, { i: 3, o: 0 }).blocks)).toBe('# 题\n\n- 甲乙\n- 丙\n\n1. 二')
    expect(show(putDraft(list, { i: 0, o: 0 }, { i: 4, o: 1 }, [p('新')]).blocks)).toEqual(['p:新']); expect(show(putDraft(list, { i: 0, o: 0 }, { i: 1, o: 1 }, []).blocks)[0]).toBe('ul:乙')
    expect(show(boldDraft(list, { i: 1, o: 1 }, { i: 2, o: 1 })).slice(1, 3)).toEqual(['ul:甲[乙]', 'ul:[丙]'])
  })

  it('复制：纯文字留着“1.”“-”，不带“#”“**”；带格式的那份里，稿子写的网页代码只是字。选一段里的几个字，就只是那几个字', () => {
    const blocks: Block[] = readDraft('# 标\n\n**甲** <img src=x onerror=alert(1)>\n乙 & "丙"\n\n- 一\n- **二**\n\n3. 三')
    expect(writeDraft(blocks, true)).toBe('标\n\n甲 <img src=x onerror=alert(1)>\n乙 & "丙"\n\n- 一\n- 二\n\n3. 三')
    expect(draftHtml(blocks)).toBe('<h1>标</h1><p><strong>甲</strong> &lt;img src=x onerror=alert(1)&gt;<br>乙 &amp; &quot;丙&quot;</p><ul><li>一</li><li><strong>二</strong></li></ul><ol start="3"><li>三</li></ol>')
    expect(draftMarkup(blocks)).not.toMatch(/<(?!\/?(?:div|strong|br)[ >])/); expect(draftMarkup(blocks)).not.toMatch(/\*\*|# 标/)
    expect(show(sliceDraft(blocks, { i: 2, o: 0 }, { i: 2, o: 1 }))).toEqual(['p:一']); expect(writeDraft(sliceDraft(blocks, { i: 1, o: 1 }, { i: 3, o: 1 }), true)).toBe('<img src=x onerror=alert(1)>\n乙 & "丙"\n\n- 一\n- 二'.replace(/^/, ' '))
  })

  /** 剪贴板里那棵树的样子：标签、属性、里面的东西。 */
  const el = (tag: string, attrs: Record<string, string>, ...kids: unknown[]): any => ({ nodeType: 1, nodeName: tag.toUpperCase(), getAttribute: (n: string) => attrs[n] ?? null, childNodes: kids.map(k => typeof k === 'string' ? { nodeType: 3, nodeValue: k } : k), get textContent() { return this.childNodes.map((k: any) => k.nodeType === 3 ? k.nodeValue : k.textContent).join('') } })
  it('贴进来的只留标题、加粗、列表、分段、换行：网页、Word、聊天软件里来的都一样；图片、脚本、颜色、链接都不要', () => {
    const page = el('body', {}, '\n', el('style', {}, 'p{}'), el('h2', { style: 'color:blue' }, '网页标题'), el('p', { style: 'font-size:30px' }, '正文', el('a', { href: 'https://x.y' }, '链接'), ' ', el('i', {}, '斜'), el('span', { style: 'font-weight:700' }, '粗'), el('img', { onerror: 'x' }), el('script', {}, 'alert(1)')),
      el('ul', {}, el('li', {}, el('p', {}, '点一'), el('ul', {}, el('li', {}, '里层'))), el('li', {}, '点二')), el('ol', {}, el('li', {}, '一')), el('div', {}, '行一'), el('div', {}, '行二'), el('div', {}, el('br', {})), el('div', {}, '另起'))
    expect(show(draftOfNodes(page))).toEqual(['h:网页标题', 'p:正文链接 斜[粗]', 'ul:点一', 'ul:里层', 'ul:点二', 'ol:一', 'p:行一⏎行二', 'p:另起'])
    const word = el('body', {}, el('p', { class: 'MsoNormal' }, el('b', {}, '粗体'), '普通'), el('p', { style: 'mso-list:l0 level1 lfo1' }, el('span', { style: 'mso-list:Ignore' }, '·\u00a0\u00a0'), '项一'), el('p', { style: 'mso-list:l1 level1 lfo2' }, el('span', { style: 'mso-list:Ignore' }, '1.\u00a0'), '第一'))
    expect(show(draftOfNodes(word))).toEqual(['p:[粗体]普通', 'ul:项一', 'ol:第一'])
    // Google 文档整篇套着一个不粗的 <b>；代码编辑器一行一个 <div>，里面的空格要留
    expect(show(draftOfNodes(el('body', {}, el('b', { style: 'font-weight:normal' }, el('p', {}, '普通')))))).toEqual(['p:普通']); expect(show(draftOfNodes(el('body', {}, el('div', { style: 'white-space: pre' }, el('div', {}, '  a'), el('div', {}, 'b')))))).toEqual(['p:  a⏎b'])
    // 贴在列表里：一行一条接着列；放不下的从后面去掉，并且说一声
    const items = pasteDraft(readDraft('- 甲\n- '), { i: 1, o: 0 }, { i: 1, o: 0 }, readDraft('乙\n丙')); expect(show(items.blocks)).toEqual(['ul:甲', 'ul:乙', 'ul:丙']); expect(items.cut).toBe(false)
    const long = pasteDraft([p('字'.repeat(DRAFT_LIMIT - 3))], { i: 0, o: 0 }, { i: 0, o: 0 }, [p('一二三四五')]); expect([writeDraft(long.blocks).length, long.blocks[0].text[0].t.slice(0, 4), long.cut]).toEqual([DRAFT_LIMIT, '一二三字', true])
  })

  it('存：停手 0.7 秒才存一次，带着越来越大的号；没改过、改回原样的不存；输入法选着字时不存；没存上字还在，说清原因', async () => {
    vi.useFakeTimers()
    try {
      const sent: any[] = []; let answer: any = { ok: true, status: 200, body: {} }, gate: Promise<unknown> = Promise.resolve()
      const code = between("    const DRAFT_FULL = ", '    const draftFeeds = new Map()'), post = async (url: string, body: unknown) => { sent.push([url.split('/').at(-1), body]); await gate; return answer }
      const E = new Function('postJson', 'draftFeeds', 'tellFeed', textCode + code + '; return { makeDraft, draftOf, draftDocs }')(post, new Map(), () => undefined) as any
      const doc = E.draftOf({ id: 'd', sessionId: 's', body: '* 原文' }), write = (t: string, kind = 'type') => doc.change(readDraft(t), { kind, was: null }), body = () => sent.map(x => x[1].body)
      await vi.advanceTimersByTimeAsync(5000); await doc.flush(); expect(sent).toEqual([]) // 没改过：写法不规矩也不替他改
      write('- 原文一'); await vi.advanceTimersByTimeAsync(600); write('- 原文一二'); await vi.advanceTimersByTimeAsync(600); expect(sent).toEqual([]); await vi.advanceTimersByTimeAsync(200); expect(body()).toEqual(['- 原文一二']); expect(sent[0][0]).toBe('draft-save')
      doc.step(true, null); expect(doc.text).toBe('* 原文'); expect(doc.step(true, null)).toBeNull(); await doc.flush(); expect(body().at(-1)).toBe('* 原文'); const n = sent.length; await doc.flush(); expect(sent).toHaveLength(n); expect(sent[1][1].seq).toBeGreaterThan(sent[0][1].seq)
      write('选字中', ''); doc.composing = true; await vi.advanceTimersByTimeAsync(9000); expect(sent).toHaveLength(n); doc.composing = false; await vi.advanceTimersByTimeAsync(800); expect(body().at(-1)).toBe('选字中')
      // 正存着又改了：等它回来接着存最新的，不会并排发两次
      let open = () => undefined as unknown; gate = new Promise(r => { open = () => r(0) }); write('第一版', ''); void doc.flush(); write('第二版', ''); const both = doc.flush(); await vi.advanceTimersByTimeAsync(100); expect(body().at(-1)).toBe('第一版'); open(); gate = Promise.resolve(); expect(await both).toBe(true); expect(body().slice(-2)).toEqual(['第一版', '第二版'])
      // 后台不肯：原话说给他听，字还在，不自己一直试；连不上：过几秒自己再存
      answer = { ok: false, status: 200, body: { message: '这份稿子已经不在了' } }; write('第三版', ''); expect(await doc.flush()).toBe(false); expect([doc.failed, doc.text]).toEqual(['这份稿子已经不在了', '第三版']); const m = sent.length; await vi.advanceTimersByTimeAsync(20000); expect(sent).toHaveLength(m)
      answer = { ok: false, status: 0, body: {} }; await doc.flush(); expect(doc.failed).toContain('连不上 DSH'); answer = { ok: true, status: 200, body: {} }; await vi.advanceTimersByTimeAsync(4500); expect([doc.failed, doc.saved]).toEqual(['', '第三版'])
      // 别的窗口改过的：这边没有没存的才换过来；路上的旧内容（问的时候还没存上）不算
      E.draftOf({ id: 'd', body: '第二版' }, doc.touched - 1); expect(doc.text).toBe('第三版'); write('第四版', ''); E.draftOf({ id: 'd', body: '别处改的' }, Infinity); expect(doc.text).toBe('第四版'); await doc.flush(); E.draftOf({ id: 'd', body: '别处改的' }, Infinity); expect(doc.text).toBe('别处改的')
      // 写满了：装不下的不收
      expect(write('字'.repeat(DRAFT_LIMIT + 1), '')).toBe(false); expect([doc.text, doc.hint]).toEqual(['别处改的', '最多 8,000 字，写满了'])
    } finally { vi.useRealTimers() }
  })

  it('卡片画在放它的那一轮下面，中控和分支都有，照先后排；只有最新的一张带三条；已完成的分支不带；太早的只是一段字；别的轮次、别的对话没有', () => {
    const { slots } = loadClient(), Tail = slots['conversation.chat.turnTail'].component, at = 1_800_000_000_000
    const draft = (id: string, s: number, more: object = {}) => ({ id, sessionId: 'c', at: at + s * 1000, order: 0, body: '# 大标题\n\n**重点**和<i>别的</i>', edited: false, suggestions: ['补充验收标准', '写明期限', '加上附件'], open: false, readOnly: false, ...more })
    const drafts = [draft('old', 1, { plain: true, suggestions: [] }), draft('one', 5, { title: '催款邮件' }), draft('two', 5, { order: 1, open: true }), draft('later', 60, { title: '后来的' })]
    const show = (role: string, turn: object, thread_: object = {}) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', ...thread_ })], self: 'b', drafts }; try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const turn = (a: number, z: number) => ({ turn: 1, start: { time: at + a * 1000 }, end: { time: at + z * 1000 } }), cards = (html: string) => html.split('data-draft-card').length - 1
    for (const role of ['coordinator', 'thread']) {
      const html = show(role, turn(3, 10)); expect(cards(html)).toBe(2); expect(html.indexOf('催款邮件')).toBeLessThan(html.indexOf('>写作<')); expect(html).not.toContain('后来的')
      expect(html.split('data-draft-asks').length - 1).toBe(1); for (const words of ['补充验收标准', '写明期限', '加上附件']) expect(html.split(words).length - 1).toBe(1)
      expect(html).toContain('contentEditable="true"'); expect(html).toContain('<strong>重点</strong>和&lt;i&gt;别的&lt;/i&gt;'); expect(html).not.toMatch(/# 大标题|\*\*/); expect(html.match(/aria-label="复制"/g)).toHaveLength(2)
      expect(cards(show(role, turn(20, 30)))).toBe(0); expect(cards(show(role, turn(55, 70)))).toBe(1)
      // 太早的：没有框、没有图标，字还在，也不露记号
      const plain = show(role, turn(0, 2)); expect(cards(plain)).toBe(0); expect(plain).toContain('大标题'); expect(plain).not.toMatch(/<button|<svg|contentEditable|\*\*/)
      // 只取回来半截的一轮：从翻得到的第一步算起
      expect(cards(show(role, { turn: 1, end: { time: at + 10_000 }, steps: [{ start: undefined }, { start: { time: at + 4000 } }] }))).toBe(2); expect(cards(show(role, { turn: 1, end: { time: at + 10_000 }, steps: [{ start: { time: at + 6000 } }] }))).toBe(0)
    }
    const done = show('thread', turn(3, 10), { status: 'resolved' }); expect(cards(done)).toBe(2); expect(done).not.toMatch(/data-draft-asks|contentEditable/); expect(done.match(/aria-label="复制"/g)).toHaveLength(2)
    expect(show('duplicate', turn(3, 10))).toBe('')
  })

  it('样子照他 12 月 26 日的截图：圆角 24、灰栏圆角 20、两边缩进 12；深色有自己的一套；只管这张卡片，别处的规矩不动', () => {
    const at = source.indexOf('      const DRAFT_ICONS = {'), icons = source.slice(at, source.indexOf('      }\n', at) + 8), from = source.indexOf('const DRAFT_CSS = `'), css = new Function('C', icons + source.slice(from, source.indexOf('`\n', from + 20) + 1) + '; return DRAFT_CSS')({ primary: 'P', base: 'B', danger: 'D' }) as string
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ on: m[1].replace(/^\s*@media[^{]*/, '').trim(), css: m[2] })), of = (on: string) => rules.find(r => r.on === on)!.css
    expect(css).not.toContain('undefined'); expect((css.match(/\{/g) ?? []).length).toBe((css.match(/\}/g) ?? []).length)
    expect(of('[data-draft-card]')).toMatch(/border: 1px solid var\(--draft-line\); border-radius: 24px; corner-shape: round; background: B/); expect(of('[data-draft-asks]')).toMatch(/margin: -24px 12px 0;.*border-radius: 0 0 20px 20px; corner-shape: round/)
    // 浅色、深色是同一套名字，一个不少
    const vars = (on: string) => [...of(on).matchAll(/(--draft-\w+): ([^;]+);/g)].map(m => m[1]).sort(), light = vars('[data-tercet-dsh-draft]'); expect(light.length).toBeGreaterThanOrEqual(5); expect(vars('body[data-ds-dark-theme] [data-tercet-dsh-draft]')).toEqual(light)
    for (const r of rules) for (const one of r.on.split(/,(?![^(]*\))/)) expect(one).toMatch(/data-draft-|data-tercet-dsh-(?:draft|picked|early)/)
    // “统一排版”会把散落的字号、粗细并成几档：这里用的都不在它要并的那些里，开不开都一样大
    const merged = [...between('const TYPE_SIZES = {', '}').matchAll(/'([\d.]+px)':/g)].map(m => m[1]); expect(merged.length).toBeGreaterThan(5); for (const m of css.matchAll(/font-size: ([\d.]+px)/g)) expect(merged).not.toContain(m[1])
    // 每一笔都画在 24 格里
    const drawn = new Function(icons + '; return DRAFT_ICONS')() as Record<string, string[]>; expect(Object.keys(drawn).sort()).toEqual(['ask', 'big', 'copied', 'copy', 'small', 'undo'])
  })

  it('交给用户看的卡片：画在交它的那一轮下面，只有分支的对话有；图片一起、视频一起、文档一起；文件不在了照样是那么大一张，点不动、说清楚', () => {
    const { slots } = loadClient(), Tail = slots['conversation.chat.turnTail'].component, at = 1_800_000_000_000, on = (s: number) => new Date(at + s * 1000).toISOString()
    const shown = [{ id: 'old', kind: 'file', title: '早先的', path: 'C:\\p\\old.md', at: on(1) }, { id: 'pic1', kind: 'file', title: '首页', path: 'C:\\p\\图 1.png', at: on(4) }, { id: 'paper', kind: 'text', title: '竞品<b>报告', at: on(5) }, { id: 'doc', kind: 'file', title: '说明', path: 'C:\\p\\说明.md', at: on(5) }, { id: 'vid', kind: 'file', title: '演示', path: 'C:\\p\\演示.mp4', at: on(6) }, { id: 'pic2', kind: 'file', title: '第二张', path: 'C:\\p\\b.jpg', at: on(7) }, { id: 'web', kind: 'file', title: '网页', path: 'C:\\p\\c.html', at: on(8) }, { id: 'pdf', kind: 'file', title: '合同', path: 'C:\\p\\d.pdf', at: on(9) }]
    const show = (role: string, peeks: object = {}, first: object = { src: '/api/file?path=1&v=2', w: 640, h: 640, thumb: 'data:image/webp;base64,yy', clear: true }) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', shown })], self: 'b', drafts: [], peeks, pictures: { 'C:\\p\\图 1.png': first, 'C:\\p\\b.jpg': { why: 'big' } } }; try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at + 3000 }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    expect(show('coordinator')).not.toContain('data-shown-card')
    const html = show('thread', { doc: { text: '---\na: 1\n---\n# 大**标**题\n\n| 甲 | 乙 |\n|---|---|\n- [一条](http://x) <i>斜</i>' }, web: { html: '<h1>"你好"</h1><script>x</script>' } })
    expect(html.split('data-shown-card').length - 1).toBe(7); expect(html).not.toContain('早先的'); expect([...html.matchAll(/data-shown-row="(\w+)"/g)].map(m => m[1])).toEqual(['image', 'text', 'doc'])
    // 有小样的画小样；透明的垫棋盘格、整张摆进去；读不了的写文件名和原因
    expect(html).toMatch(/<img src="data:image\/webp;base64,yy"[^>]*data-shown-clear=""[^>]*data-shown-whole=""/); expect(html).toMatch(/>b\.jpg<\/span>预览不了</); expect(html).toContain('>MP4<'); expect(html).toContain('>演示.mp4<'); expect(html).toContain('>PDF<'); expect(html).toContain('竞品&lt;b&gt;报告')
    // 缩略图里不露 Markdown 的记号，表格的分隔行、开头的属性不画
    for (const words of ['大标题', '甲    乙', '• 一条 斜']) expect(html).toContain('>' + words + '<'); expect(html).not.toMatch(/\*\*|\|---|a: 1/)
    // 网页放在什么都不许的框里：没有脚本、不联网。解析不了的（这里没有 DOMParser）不画，退成图标加格式名
    expect(html).not.toContain('<iframe'); expect(html).toContain('>HTML<')
    // 拿掉那几样再写回字，再读一遍还冒出来的接着拿；怎么都干净不了的不画
    let left = 2; (globalThis as any).DOMParser = class { parseFromString() { const bad = left-- > 0 ? [{ remove() {} }] : []; return { querySelectorAll: () => bad, documentElement: { outerHTML: '<html><body><h1>"你好"</h1></body></html>' } } } }
    let drawn = '', never = ''; try { drawn = show('thread', { web: { html: '<h1>一</h1>' } }); left = 99; never = show('thread', { web: { html: '<h1>二</h1>' } }) } finally { delete (globalThis as any).DOMParser }
    expect(never).not.toContain('<iframe')
    const frame = /<iframe[^>]*>/.exec(drawn)![0]; expect(frame).toContain('x-dns-prefetch-control'); expect(frame).toMatch(/sandbox=""/); expect(frame).toMatch(/default-src &#x27;none&#x27;/); expect(frame).not.toMatch(/allow-/)
    const lost = show('thread', { doc: { gone: true }, vid: { gone: true } }, { why: 'gone' }); expect(lost.split('data-shown-card').length - 1).toBe(7); expect(lost.match(/aria-disabled="true"/g)).toHaveLength(3); expect(lost).not.toContain('base64,yy'); for (const words of ['>图 1.png</span>找不到图片<', '文件已经<br/>不在了', '视频已经不在了']) expect(lost).toContain(words)
  })

  it('文档的卡片是一行：图标、标题、一行小字；写到第几节、停在第几节（出错的写原因）、写完写什么时候更新的；写着的时候不放快捷标签', () => {
    const { slots } = loadClient(), at = 1_800_000_000_000, on = new Date(at + 5000).toISOString()
    const show = (slot: string, item: object) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', suggestions: [] }, threads: [thread('b', 'working', { sessionId: 'c', shown: [{ id: 'd', kind: 'text', title: '', at: on, ...item }] })], self: 'b', drafts: [] }; try { return renderToStaticMarkup(React.createElement(slots[slot].component, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const tail = 'conversation.chat.turnTail', dock = 'conversation.input.dock', words = (item: object) => { const html = show(tail, item); expect(html).toMatch(/data-shown-kind="text"/); expect(html).not.toContain('data-shown-paper'); return /data-shown-lines="">(.*?)<\/span><\/button>/.exec(html)![1].replace(/<[^>]*>/g, '|').replace(/\|+/g, '|') }
    expect(words({ writing: 'outline' })).toBe('|新文档|正在列大纲|'); expect(words({ writing: 'text', title: '方案' })).toBe('|方案|正在写|')
    const going = (more: object) => ({ title: '方案', edits: true, rev: 3, going: { state: 'writing', at: 2, of: 7, ...more } }); expect(words(going({}))).toBe('|方案|正在写 · 第 2 节，共 7 节|'); expect(words(going({ state: 'stopped', why: 'user', at: 3 }))).toBe('|方案|已停止 · 写到第 3 节|'); expect(words(going({ state: 'stopped', why: 'error', reason: '余额不足', at: 3 }))).toBe('|方案|已停止 · 写到第 3 节 · 余额不足|')
    expect(words({ title: '方案', edits: true, rev: 1, edited: new Date().toISOString() })).toBe('|方案|文档 · 刚刚更新|'); for (const item of [{ writing: 'text', title: '方案' }, going({})]) expect(show(dock, item)).not.toContain('data-shown-chip'); for (const item of [going({ state: 'stopped' }), { title: '方案', edits: true, rev: 1 }]) expect(show(dock, item)).toContain('data-shown-chip')
  })

  it('文档页的样子：字号、行高、间距、栏宽、表格；能改的字和照原样画的块写在同一条里；标题的字体是一串候选、最后落到系统自带的宋体；没有写死的颜色', () => {
    const from = source.indexOf("      const PAPER_FONT = "), to = source.indexOf('`\n', source.indexOf('const PAPER_CSS = `', from) + 20) + 1, css = new Function('C', 'FS', source.slice(from, to) + '; return PAPER_CSS')({ primary: 'P', secondary: 'S', base: 'B', border: 'L', hover: 'H', danger: 'D', pop: 'O' }, { title: 14, body: 13, sub: 12 }) as string
    const rule = (start: string) => css.split('\n').find(l => l.startsWith(start) || l.startsWith('[data-paper-page]'.repeat(3) + ' ' + start))!
    expect(css).not.toContain('undefined'); expect((css.match(/\{/g) ?? []).length).toBe((css.match(/\}/g) ?? []).length)
    for (const [start, want] of [[':where(h1, [data-k="h"][aria-level="1"])', 'margin: 34px 0 12px; font: 400 32px/42px "Noto Serif SC"'], [':where(h2, [data-k="h"][aria-level="2"])', 'margin: 34px 0 12px; font: 400 22px/29px "Noto Serif SC"'], [':where(h3, [data-k="h"][aria-level="3"])', 'margin: 24px 0 11px; font: 400 18px/24px "Noto Serif SC"'], [':where([data-k], p, ul, ol,', 'margin: 8px 0'], ['[data-paper-page] {', 'max-width: 720px; margin: 0 auto; padding: 60px 24px 120px'], ['[data-paper-page] {', 'font: 400 16px/24px'], [':where(th, td) {', 'padding: 6px 10px'], [':where(th, td) {', 'font: 400 15px/22px'], ['div:has(> table)', 'max-width: calc(50cqw + 50% - 24px); margin: 24px 0; padding: 0; overflow: auto hidden; border: 1px solid var(--paper-line); border-radius: 4px'], ['th {', 'background: var(--paper-head); color: S'], ['[data-big-text]', 'overflow: hidden auto; scrollbar-gutter: stable; overflow-anchor: none; container-type: inline-size'], ['a {', 'text-decoration: underline']] as const) expect([start, rule(start)]).toEqual([start, expect.stringContaining(want)])
    for (const start of [':where(h1,', ':where(h2,', ':where(h3,', ':where(h4,']) expect(rule(start)).toMatch(/font: 400 [^;]*"思源宋体".*"SimSun", "宋体", serif;/)
    // 表格的两档灰：浅色主题下（字 #181715、底 #fff）算出来正好是 #F2F2F2、#EAEAEA
    const mixed = (name: string) => { const share = Number(new RegExp(name + ': color-mix\\(in srgb, P ([\\d.]+)%, B\\)').exec(css)![1]) / 100; return [24, 23, 21].map(c => Math.round(c * share + 255 * (1 - share))) }; for (const [name, want] of [['--paper-head', 0xF2], ['--paper-line', 0xEA]] as const) for (const c of mixed(name)) expect(Math.abs(c - want)).toBeLessThanOrEqual(1)
    const own = css.slice(css.indexOf('[data-paper-page] {'), css.indexOf('[data-paper-revise]')); expect(own.replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '')).not.toMatch(/#[0-9a-f]{3,6}\b|rgba?\(/i)
  })

  it('视频：和图片同一排、同样大；取到封面的画封面、播放的记号、文件名和时长；没取到、解不了的是文件名标签；mkv、avi 这里放不了，也是一个标签', () => {
    const { slots } = loadClient(), Tail = slots['conversation.chat.turnTail'].component, at = 1_800_000_000_000, on = (s: number) => new Date(at + s * 1000).toISOString(), file = (id: string, path: string, s: number) => ({ id, kind: 'file', title: id, path: 'C:\\p\\' + path, at: on(s) })
    const shown = [file('p', '图.png', 4), file('a', '地牢探险.mp4', 5), file('b', '解不了.mov', 6), file('c', '老片.mkv', 7)]
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', shown })], self: 'b', drafts: [], covers: { a: { src: 'data:image/jpeg;base64,xx', time: '0:06' }, b: {} } }
    let html = ''; try { html = renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at + 3000 }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    expect([...html.matchAll(/data-shown-row="(\w+)"/g)].map(m => m[1])).toEqual(['image', 'file']); expect([...html.matchAll(/data-shown-kind="(\w+)"/g)].map(m => m[1])).toEqual(['image', 'clip', 'clip', 'file'])
    const cards = html.split('data-shown-card').slice(1); expect(cards[1]).toMatch(/src="data:image\/jpeg.*data-shown-play.*>地牢探险\.mp4<.*>0:06</); expect(cards[1]).not.toContain('>MP4<')
    expect(cards[2]).toContain('>MOV<'); expect(cards[2]).toContain('>解不了.mov<'); expect(cards[2]).not.toMatch(/<img|data-shown-play/); expect(cards[3]).toContain('>MKV<')
  })
  it('声音、代码、Office、看不了的：一个标签，前面是语言或格式，后面是时长或大小；网页、Markdown、PDF 还是带缩略图的一页；认不出语言的写后缀', () => {
    const languages: Record<string, string> = { ts: 'typescript', py: 'python', html: 'html', md: 'markdown', yaml: 'yaml' }, parts = { languageForPath: (p: string) => languages[p.split('.').pop()!] }
    const at = 1_800_000_000_000, names = ['排序.ts', '清洗.py', '策略.pine', 'Dockerfile', '提示音.wav', '合同.docx', '明细.xlsx', '素材.zip', '数据.xyz', '页.html', '稿.md', '说明.pdf', '没了.mp3']
    const shown = names.map((n, i) => ({ id: 'f' + i, kind: 'file', title: '标题' + i, path: 'C:\\p\\' + n, at: new Date(at + 4000).toISOString(), ...n === '数据.xyz' ? { raw: true } : {} }))
    const draw = (known: Record<string, unknown> | undefined) => {
      const { slots } = loadClient(undefined, {}, React, known), Tail = slots['conversation.chat.turnTail'].component
      ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', shown })], self: 'b', drafts: [], covers: { f4: { time: '0:12' } }, peeks: { f7: { size: 8096 }, f8: { size: 1_350_012 }, f12: { gone: true } } }
      try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at + 3000 }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    }
    const said = (html: string) => Object.fromEntries(html.split('data-shown-card').slice(1).map(c => [/title="(标题\d+)/.exec(c)![1], [/data-shown-kind="(\w+)"/.exec(c)![1], ...[...c.matchAll(/data-shown-(?:badge|name|note)=""[^>]*>([^<]*)</g)].map(m => m[1])].join(' ')]))
    expect(said(draw(parts))).toEqual({ 标题0: 'file TypeScript 排序.ts', 标题1: 'file Python 清洗.py', 标题2: 'file PINE 策略.pine', 标题3: 'file 文本 Dockerfile', 标题4: 'file WAV 提示音.wav 0:12', 标题5: 'file DOCX 合同.docx', 标题6: 'file XLSX 明细.xlsx', 标题7: 'file ZIP 素材.zip 8 KB', 标题8: 'file XYZ 数据.xyz 1.3 MB', 标题9: 'doc', 标题10: 'doc', 标题11: 'doc', 标题12: 'file MP3 没了.mp3 不在了' })
    // 这个版本的 DSH 没有那张语言表：代码退回带缩略图的一页，别的照旧
    const plain = said(draw(undefined)); expect([plain.标题0, plain.标题2, plain.标题4, plain.标题7]).toEqual(['doc', 'doc', 'file WAV 提示音.wav 0:12', 'file ZIP 素材.zip 8 KB'])
  })
  it('时长的写法；封面最近 40 张，一个取完再取下一个', async () => {
    const cut = source.indexOf('      function clipTime('), time = new Function(source.slice(cut, source.indexOf('\n      }', cut) + 8) + '; return clipTime')() as (s: number) => string
    expect([0.2, 6.02, 59.6, 754, 3723].map(time)).toEqual(['0:01', '0:06', '1:00', '12:34', '1:02:03'])
    expect(source).toMatch(/CLIP_KEEP = 40/); expect(source).toMatch(/clipTurn = clipTurn\.then\(/)
  })

  it('网页带小画面：工具截过图的才高一些；图还没有、换了网站的位置照样留着', () => {
    const { slots } = loadClient(), Tail = slots['conversation.chat.turnTail'].component, at = 1_800_000_000_000
    const show = (more: object) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', shown: [{ id: 'w', kind: 'url', title: 'a.com', url: 'https://a.com/x?secret=1', at: new Date(at + 4000).toISOString(), ...more }] })], self: 'b', drafts: [] }; try { return renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at + 3000 }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    expect(show({})).not.toMatch(/data-shown-tall|data-shown-shot/)
    const tall = show({ shot: 'sha256:ab' }); expect(tall).toContain('data-shown-tall'); expect(tall).toContain('/api/tercet-dsh/shot?session=c&amp;id=w&amp;v=sha256%3Aab'); expect(tall).not.toMatch(/secret|实时/); expect(tall).toContain('>打开浏览器<')
    const empty = show({ shot: '' }); expect(empty).toContain('data-shown-tall'); expect(empty).not.toContain('<img')
  })
  it('分支看网页：一轮一行，只露域名，只有“打开浏览器”能点；排在别的卡片下面', () => {
    const { slots } = loadClient(), Tail = slots['conversation.chat.turnTail'].component, at = 1_800_000_000_000, on = (s: number) => new Date(at + s * 1000).toISOString()
    const shown = [{ id: 'w', kind: 'url', title: 'www.google.com', url: 'https://www.google.com/search?q=secret', at: on(4) }, { id: 'd', kind: 'text', title: '报告', at: on(5) }]
    ;(globalThis as any).__TERCET_DSH_TEST_STATE__ = { role: 'thread', project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c' }, threads: [thread('b', 'working', { sessionId: 'c', shown })], self: 'b', drafts: [] }
    let html = ''; try { html = renderToStaticMarkup(React.createElement(Tail, { tercetDshSessionId: 'c', turn: { turn: 1, start: { time: at + 3000 }, end: { time: at + 10_000 } } })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ }
    expect(html.split('data-shown-web').length - 1).toBe(1); expect(html).toContain('>www.google.com</bdi>'); expect(html).toContain('>打开浏览器</button>'); expect(html).not.toMatch(/secret|search|https:/); expect(html.indexOf('报告')).toBeLessThan(html.indexOf('data-shown-web'))
  })

  it('输入框上方的快捷标签：最近交的那份文档、几张图片（同一张算一次）；没交过、只看过网页的没有；文件不在了的不算、都不在了才不放；中控没有', () => {
    const { slots } = loadClient(), Dock = slots['conversation.input.dock'].component
    const item = (id: string, kind: string, title: string, path?: string) => ({ id, kind, title, at: now, ...path ? { path } : {} })
    const show = (role: string, shown: unknown[], peeks: object = {}, more: object = {}) => { (globalThis as any).__TERCET_DSH_TEST_STATE__ = { role, project: { id: 'p', name: '演示', maxRunning: 3, coordinatorSessionId: 'c', suggestions: [] }, threads: [thread('b', 'working', { sessionId: 'c', running: true, shown })], self: 'b', drafts: [], peeks, ...more }; try { return renderToStaticMarkup(React.createElement(Dock, { tercetDshSessionId: 'c' })) } finally { delete (globalThis as any).__TERCET_DSH_TEST_STATE__ } }
    const all = [item('a', 'text', '旧报告'), item('b', 'file', '图', 'C:\\1.png'), item('c', 'file', '新报告', 'C:\\r.md'), item('d', 'file', '图', 'C:\\2.png'), item('e', 'file', '图', 'C:\\1.png'), item('f', 'file', '片子', 'C:\\v.mp4'), item('g', 'url', 'a.com')]
    const html = show('thread', all); expect(html.split('data-shown-chip=').length - 1).toBe(2); expect(html).toContain('>新报告<'); expect(html).not.toContain('旧报告'); expect(html).toContain('>2 张图片<'); expect(html).toContain('data-tercet-dsh-bar')
    for (const none of [show('thread', []), show('thread', [all[5], all[6]]), show('coordinator', all)]) expect(none).not.toContain('data-shown-chip')
    // 不在了的跳过去：文档换成还在的里面最近的，图片数还看得到的；都不在了才不放
    const lost = (...paths: string[]) => ({ pictures: Object.fromEntries(paths.map(p => [p, { why: 'gone' }])) }), one = show('thread', all, { c: { gone: true } }, lost('C:\\1.png'))
    expect(one).not.toContain('新报告'); expect(one).toContain('>旧报告<'); expect(one).toContain('>1 张图片<')
    expect(show('thread', all, {}, lost('C:\\1.png', 'C:\\2.png'))).not.toContain('张图片'); expect(show('thread', all, { a: { gone: true }, c: { gone: true } }, lost('C:\\1.png', 'C:\\2.png'))).not.toContain('data-shown-chip')
  })
})

describe('产出', () => {
  const project = { id: 'p', name: '从v', maxRunning: 3, coordinatorSessionId: 'c' }, at = new Date(Date.now() - 65 * 60_000).toISOString()
  const card = (n: number, more: object = {}) => ({ key: 'k' + n, session: 's-a', threadId: 'a', id: 'i' + n, kind: 'text', title: '第 ' + n + ' 份', at, changed: at, edits: true, ...more })
  const panel = (outputs: object | undefined, threads: object[] = [thread('a', 'working')], more: object = {}): string => {
    const { slots } = loadClient(), g = globalThis as any
    g.__TERCET_DSH_TEST_STATE__ = { role: 'coordinator', project, threads, ...outputs ? { outputs } : {}, ...more }
    try { return renderToStaticMarkup(React.createElement(slots['sidebar.right.pane.tab:tercet-dsh/panel'].component, { tercetDshSessionId: 'c' })).replace(/<!-- -->/g, '') } finally { delete g.__TERCET_DSH_TEST_STATE__ }
  }
  it('排在分支各组前面；一样都没有就整栏不画', () => {
    const html = panel({ list: [card(1)], top: 1, total: 1 })
    expect(html.indexOf('data-tercet-dsh-outputs')).toBeGreaterThan(0); expect(html.indexOf('data-tercet-dsh-outputs')).toBeLessThan(html.indexOf('空闲 · 1'))
    expect(html).toContain('>产出<'); expect(html).toContain('>1小时<'); expect(html).not.toContain('查看全部'); expect(html).not.toContain('新内容')
    expect(panel(undefined)).not.toContain('data-tercet-dsh-outputs')
  })
  it('没看过的写“新内容”；正在写的是占位线条、没有「⋯」；缩略图到了画首页；文件没了照实说、点不开', () => {
    const list = [card(1, { fresh: true }), card(2, { writing: true }), card(3), card(4, { kind: 'file', path: 'C:\\x\\a.pdf', edits: undefined })]
    const html = panel({ list, top: 4, total: 4 }, undefined, { peeks: { i3: { text: '# 大标题\n\n正文' }, i4: { gone: true } } }), cards = html.split('data-out-card').slice(1)
    expect(cards.map(c => c.includes('>新内容<'))).toEqual([true, false, false, false]); expect(cards.map(c => c.includes('data-out-lines'))).toEqual([true, true, false, false]); expect(cards.map(c => c.includes('data-out-more'))).toEqual([true, false, true, true])
    expect(cards[2]).toContain('data-shown-head="1">大标题'); expect(cards[3]).toContain('不在了'); expect(cards.map(c => c.includes('aria-disabled'))).toEqual([false, false, false, true])
  })
  it('最前面 10 张，再多的末尾有“查看全部”；几张图片合成的一张写几张', () => {
    const list = Array.from({ length: 12 }, (_, i) => card(i)); list[0] = card(0, { kind: 'file', title: '3 张图片', path: 'C:\\x\\a.png', edits: undefined, pictures: [1, 2, 3].map(i => ({ id: 'p' + i, title: '图 ' + i, path: 'C:\\x\\' + i + '.png' })) })
    const html = panel({ list, top: 10, total: 23 }); expect(html.match(/data-out-card/g)).toHaveLength(10); expect(html).toMatch(/查看全部<\/span><span>23 份/); expect(html).toContain('>3 张图片<')
  })
  it('正在做的分支下面有它自己的小图，别的分支的、没在做的不放', () => {
    const list = [card(1), card(2, { threadId: 'b', session: 's-b' })], html = panel({ list, top: 2, total: 2 }, [thread('a', 'working', { running: true }), thread('b', 'working')])
    expect(html.match(/data-out-under/g)).toHaveLength(1); expect(html.slice(html.indexOf('data-out-under')).match(/data-out-tile/g)).toHaveLength(1); expect(html.slice(html.indexOf('data-out-under'))).toContain('第 1 份')
  })
})
