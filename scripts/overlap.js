// 界面检查：找出叠在一起的字和图标、被切掉的字、跑出窗口的东西。整个文件贴进 DSH 页面的控制台（Ctrl+Shift+I）跑，返回空数组就是没有。
// 不同状态都要各跑一次：鼠标悬停、菜单打开、右栏拖宽拖窄、深色、窄窗口。正在滚动、正在动画时会误报。
(() => {
  const css = document.createElement('style'); css.textContent = '*{pointer-events:auto !important}'; document.head.append(css)
  const seen = new Map()
  const opacity = (e) => { let o = 1; for (let n = e; n && n.nodeType === 1; n = n.parentElement) { o *= Number(getComputedStyle(n).opacity); if (o < 0.08) return 0 } return o }
  const clipOf = (e) => {
    if (seen.has(e)) return seen.get(e)
    const p = e.parentElement, up = p ? clipOf(p) : { l: 0, t: 0, r: innerWidth, b: innerHeight }, c = getComputedStyle(e), b = e.getBoundingClientRect()
    let box = c.position === 'fixed' ? { l: 0, t: 0, r: innerWidth, b: innerHeight } : { ...up }
    if (c.overflowX !== 'visible' || c.overflowY !== 'visible') box = { l: Math.max(box.l, b.left), t: Math.max(box.t, b.top), r: Math.min(box.r, b.right), b: Math.min(box.b, b.bottom) }
    seen.set(e, box); return box
  }
  const items = []
  const cut = []
  // 省略号、限了行数的，和太宽时本来就自己横向滚的（代码、表格外面那一层、总览最上面的「产出」），不算切字
  const sideways = (el) => { for (let n = el; n && n !== document.body; n = n.parentElement) { const c = getComputedStyle(n); if (c.textOverflow === 'ellipsis' && c.overflowX !== 'visible') return true; if (c.webkitLineClamp !== 'none') return true; if (['auto', 'scroll'].includes(c.overflowX) && n.scrollWidth > n.clientWidth + 1 && (/^(PRE|CODE|TABLE|TEXTAREA|INPUT)$/.test(n.tagName) || n.querySelector(':scope > table, :scope > [data-table-row]') || n.hasAttribute('data-out-row'))) return true } return false }
  const add = (el, r, text, kind) => {
    const c = clipOf(el)
    if (kind === 'text' && r.left < c.r && r.right > c.r + 3 && r.bottom > c.t && r.top < c.b && !sideways(el)) cut.push('被外层切掉 @' + Math.round(r.left) + ',' + Math.round(r.top) + '：「' + text + '」 切了 ' + Math.round(r.right - c.r))
    const x = { l: Math.max(r.left, c.l), t: Math.max(r.top, c.t), r: Math.min(r.right, c.r), b: Math.min(r.bottom, c.b) }
    if (x.r - x.l < 3 || x.b - x.t < 3) return
    items.push({ el, text, kind, ...x })
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = n.nodeValue.trim(), el = n.parentElement
    if (!text || !el || ['STYLE', 'SCRIPT', 'NOSCRIPT'].includes(el.tagName) || !el.checkVisibility({ visibilityProperty: true }) || !opacity(el)) continue
    const range = document.createRange(); range.selectNodeContents(n)
    // 字的上下各有空白，只算中间真正有笔画的那一段
    for (const r of range.getClientRects()) if (r.width > 2) { const pad = r.height * 0.18; add(el, { left: r.left, right: r.right, top: r.top + pad, bottom: r.bottom - pad }, text.slice(0, 40), 'text') }
  }
  for (const s of document.querySelectorAll('svg')) if (s.checkVisibility({ visibilityProperty: true }) && opacity(s)) { const r = s.getBoundingClientRect(); if (r.width < 60) add(s, { left: r.left + 2, right: r.right - 2, top: r.top + 2, bottom: r.bottom - 2 }, '图标', 'icon') }
  const alphaOf = (c) => { const m = /^(rgba?|color)\(([^)]+)\)/.exec(c); if (!m) return 0; const p = m[2].replace(/^[a-z][\w-]*\s/, '').split(/[ ,/]+/).filter(Boolean).map(Number); return p.length < 4 ? 1 : p[3] }
  const solid = (e) => { const c = getComputedStyle(e); return alphaOf(c.backgroundColor) > 0.9 && opacity(e) > 0.9 }
  const out = [...cut]
  items.sort((a, b) => a.t - b.t)
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length && items[j].t < items[i].b; j++) {
    const a = items[i], b = items[j]
    if (a.el === b.el || (a.kind === 'icon' && b.kind === 'icon' && (a.el.contains(b.el) || b.el.contains(a.el)))) continue
    const w = Math.min(a.r, b.r) - Math.max(a.l, b.l), h = Math.min(a.b, b.b) - Math.max(a.t, b.t)
    if (w < 3 || h < 3) continue
    const x = (Math.max(a.l, b.l) + Math.min(a.r, b.r)) / 2, y = (Math.max(a.t, b.t) + Math.min(a.b, b.b)) / 2
    const stack = document.elementsFromPoint(x, y), ia = stack.indexOf(a.el), ib = stack.indexOf(b.el)
    if (ia < 0 || ib < 0) { if (ia < 0 && ib < 0) continue }
    // 上面那个和下面那个之间有不透明的底色，下面的就看不见
    const top = ia < 0 ? ib : ib < 0 ? ia : Math.min(ia, ib), low = ia < 0 || ib < 0 ? stack.length : Math.max(ia, ib), lowEl = top === ia ? b.el : a.el
    let hidden = false
    for (let k = 0; k < low; k++) { const e = stack[k]; if (e === lowEl || e.contains(lowEl)) continue; if (solid(e)) { hidden = true; break } }
    if (hidden) continue
    out.push(`重叠 ${Math.round(w)}x${Math.round(h)} @${Math.round(x)},${Math.round(y)}：「${a.text}」 和 「${b.text}」`)
  }
  // 被切掉的字：不换行、超出、又没有省略号
  for (const e of document.querySelectorAll('button, span, div, a, label, p')) {
    if (!e.checkVisibility({ visibilityProperty: true }) || !opacity(e) || ![...e.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) continue
    const c = getComputedStyle(e), b = e.getBoundingClientRect()
    if (b.width < 2 || b.bottom < 0 || b.top > innerHeight || b.right < 0 || b.left > innerWidth) continue
    if (e.scrollWidth > e.clientWidth + 1 && ['hidden', 'clip'].includes(c.overflowX) && c.textOverflow !== 'ellipsis' && e.clientWidth > 0) out.push(`切掉 @${Math.round(b.left)},${Math.round(b.top)}：「${e.textContent.trim().slice(0, 40)}」`)
    if (b.right > innerWidth + 1 && c.position !== 'absolute') { const clip = clipOf(e); if (clip.r >= innerWidth - 1 && b.left < innerWidth) out.push(`出界 @${Math.round(b.left)},${Math.round(b.top)}：「${e.textContent.trim().slice(0, 40)}」`) }
  }
  // 省略得只剩几个字：等于没显示
  for (const e of document.querySelectorAll('span, div, button')) { if (!e.checkVisibility({ visibilityProperty: true }) || !opacity(e)) continue; const c = getComputedStyle(e), b = e.getBoundingClientRect(); if (c.textOverflow === 'ellipsis' && c.overflowX !== 'visible' && e.scrollWidth > e.clientWidth + 1 && e.clientWidth < 56 && b.top >= 0 && b.bottom <= innerHeight && b.left < innerWidth && b.right > 0) out.push('只剩几个字 @' + Math.round(b.left) + ',' + Math.round(b.top) + '：「' + e.textContent.trim().slice(0, 40) + '」 宽 ' + e.clientWidth) }
  css.remove()
  return [...new Set(out)]
})()
