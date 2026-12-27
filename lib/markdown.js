const ITEM = /^( {0,3})([-*+]|\d{1,3}[.)])([ \t]+|$)/, START = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|[-*+][ \t]|\d{1,3}[.)][ \t]|>|`{3}|~{3}|\$\$)/, RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/, UNDER = /^ {0,3}(=+|-+)[ \t]*$/;
const DIVIDER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/** 段落下面不空行、直接跟“2. ”的，还是同一段。 */
const LATER = /^ {0,3}(?!1[.)])\d{1,3}[.)][ \t]/;
/** 套着的引用、列表最多拆到第几层，再深的当普通的字。 */
const DEEP = 8;
/** 表格的一行 → 一格一格。“\|”是格子里的竖线。 */
function cellsOf(row) {
    const all = row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/);
    return all.map(c => c.replace(/\\\|/g, '|').trim());
}
const tableAt = (rows, i) => i + 1 < rows.length && rows[i].includes('|') && rows[i + 1].includes('-') && DIVIDER.test(rows[i + 1]) && cellsOf(rows[i]).length === cellsOf(rows[i + 1]).length;
/** 去掉行首最多这么宽的空白。 */
function outdent(row, width) {
    let i = 0, col = 0;
    while (i < row.length && col < width && (row[i] === ' ' || row[i] === '\t')) {
        col += row[i] === '\t' ? 4 - col % 4 : 1;
        i++;
    }
    return ' '.repeat(Math.max(0, col - width)) + row.slice(i);
}
export function readMarkdown(text) { return blocksOf(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n'), 0); }
function blocksOf(rows, depth) {
    const out = [], blank = (k) => !rows[k].trim();
    for (let i = 0; i < rows.length;) {
        const row = rows[i];
        if (blank(i)) {
            i++;
            continue;
        }
        let j = i + 1;
        const fence = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s{,]*)/.exec(row);
        if (fence) {
            const end = new RegExp('^ {0,3}' + fence[2][0] + '{' + fence[2].length + ',}[ \\t]*$');
            while (j < rows.length && !end.test(rows[j]))
                j++;
            out.push({ kind: 'code', text: rows.slice(i + 1, j).map(r => outdent(r, fence[1].length)).join('\n'), lang: fence[3].slice(0, 30) });
            i = j + 1;
            continue;
        }
        if (/^ {0,3}\$\$/.test(row)) { // 公式：照原文放
            if (!/\$\$.*\$\$/.test(row)) {
                while (j < rows.length && !rows[j].includes('$$'))
                    j++;
                j++;
            }
            out.push({ kind: 'code', text: rows.slice(i, j).join('\n'), lang: '' });
            i = j;
            continue;
        }
        if (RULE.test(row)) {
            out.push({ kind: 'rule' });
            i = j;
            continue;
        }
        const head = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(row);
        if (head) {
            out.push({ kind: 'h', level: head[1].length, text: inlineOf((head[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim()) });
            i = j;
            continue;
        }
        if (/^ {0,3}>/.test(row) && depth < DEEP) {
            while (j < rows.length && !blank(j) && (/^ {0,3}>/.test(rows[j]) || !START.test(rows[j])))
                j++;
            out.push({ kind: 'quote', blocks: blocksOf(rows.slice(i, j).map(r => r.replace(/^ {0,3}> ?/, '')), depth + 1) });
            i = j;
            continue;
        }
        if (ITEM.test(row) && depth < DEEP) {
            const ordered = /\d/.test(ITEM.exec(row)[2]), items = [];
            while (i < rows.length) {
                const m = ITEM.exec(rows[i]);
                if (!m || /\d/.test(m[2]) !== ordered || RULE.test(rows[i]))
                    break;
                const width = m[1].length + m[2].length + (m[3].length > 4 || !m[3] ? 1 : m[3].length);
                for (j = i + 1; j < rows.length && (blank(j) ? j + 1 < rows.length && /^(?: {2,}|\t)\S/.test(rows[j + 1]) : /^\s/.test(rows[j]) || !START.test(rows[j])); j++)
                    ;
                const mine = [rows[i].slice(m[1].length + m[2].length).replace(/^[ \t]/, '').replace(/^\[([ xX])\][ \t]+/, (_, x) => (x === ' ' ? '☐ ' : '☑ ')), ...rows.slice(i + 1, j).map(r => outdent(r, width))];
                items.push(blocksOf(mine, depth + 1));
                i = j;
                while (j < rows.length && blank(j))
                    j++;
                if (j < rows.length && ITEM.test(rows[j]))
                    i = j;
            }
            out.push({ kind: 'list', ordered, start: ordered ? Number.parseInt(row.trim(), 10) : 1, items });
            continue;
        }
        if (tableAt(rows, i)) {
            const names = cellsOf(row), align = cellsOf(rows[i + 1]).map((c) => c.endsWith(':') ? c.startsWith(':') ? 'center' : 'right' : 'left');
            for (j = i + 2; j < rows.length && !blank(j) && !START.test(rows[j]); j++)
                ;
            out.push({ kind: 'table', align, names, rows: [names, ...rows.slice(i + 2, j).map(cellsOf)].map(cells => names.map((_, k) => inlineOf(cells[k] ?? ''))) });
            i = j;
            continue;
        }
        if (/^(?: {4}|\t)/.test(row)) { // 缩进四格的代码
            while (j < rows.length && (blank(j) || /^(?: {4}|\t)/.test(rows[j])))
                j++;
            out.push({ kind: 'code', text: rows.slice(i, j).map(r => outdent(r, 4)).join('\n').trimEnd(), lang: '' });
            i = j;
            continue;
        }
        while (j < rows.length && !blank(j) && !UNDER.test(rows[j]) && !RULE.test(rows[j]) && !tableAt(rows, j) && (!START.test(rows[j]) || LATER.test(rows[j])))
            j++;
        const words = rows.slice(i, j).map(r => r.trimStart()).join('\n').trimEnd(), under = j < rows.length ? UNDER.exec(rows[j]) : null;
        if (under) {
            out.push({ kind: 'h', level: under[1][0] === '=' ? 1 : 2, text: inlineOf(words) });
            i = j + 1;
            continue;
        }
        out.push(...paragraphs(inlineOf(words)));
        i = j;
    }
    return out;
}
/** 单独占一行的图片拿出来自己成一块（下面好放说明），别的还是一段。 */
function paragraphs(text) {
    const out = [], lines = [[]];
    for (const r of text)
        if (r.br)
            lines.push([]);
        else
            lines[lines.length - 1].push(r);
    let now = [];
    const flush = () => { if (now.length)
        out.push({ kind: 'p', text: now }); now = []; };
    for (const line of lines) {
        const pictures = line.flatMap(r => r.image ? [r.image] : []);
        if (pictures.length && line.every(r => r.image || !r.t.trim())) {
            flush();
            for (const p of pictures)
                out.push({ kind: 'figure', ...p });
        }
        else if (line.length)
            now.push(...now.length ? [{ t: '', br: true }] : [], ...line);
    }
    flush();
    return out;
}
const targetAs = (name) => String.raw `\(\s*(?<${name}><[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)`;
const INLINE = new RegExp([
    String.raw `\\(?<raw>[!-/:-@[-\x60{-~])`,
    String.raw `(?<tick>\x60+)(?<code>[\s\S]+?)(?<!\x60)\k<tick>(?!\x60)`,
    String.raw `!\[(?<alt>(?:\\.|[^\]\\\n])*)\]` + targetAs('src'),
    String.raw `\[(?<label>(?:[^[\]\\\n]|\\.|\[[^[\]\n]*\]){1,2000})\]` + targetAs('href'),
    String.raw `<(?<auto>https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>`,
    String.raw `(?<url>https?:\/\/[^\s<>"'\x60*|\\，。；：！？、（）【】《》“”‘’「」『』]+)`,
    String.raw `\*\*\*(?!\s)(?<both>(?:(?!\*\*\*)[^\n])+?)(?<!\s)\*\*\*`,
    String.raw `\*\*(?!\s)(?<bold>(?:(?!\*\*)[^\n])+?)(?<!\s)\*\*`,
    String.raw `(?<![\w_])__(?![\s_])(?<bold2>(?:(?!__)[^\n])+?)(?<!\s)__(?!\w)`,
    String.raw `(?<![*\w])\*(?![\s*])(?<slant>[^*\n]+?)(?<![\s*])\*(?![*\w])`,
    String.raw `(?<![\w_])_(?![\s_])(?<slant2>[^_\n]+?)(?<![\s_])_(?![\w_])`,
    String.raw `~~(?!\s)(?<gone>(?:(?!~~)[^\n])+?)(?<!\s)~~`,
    String.raw `&(?<entity>#\d{1,7}|#x[\da-f]{1,6}|amp|lt|gt|quot|apos|nbsp|copy|reg|trade|hellip|mdash|ndash|times|middot|rarr|larr);`,
    String.raw `(?<br>[ \t]*(?:\\?\n|<br\s*\/?>)[ \t]*)`,
    String.raw `<img\s(?<img>[^<>]*)>`,
    // 网页标签去掉、字留着。只认这几个：“List<String>”这种不是标签
    String.raw `(?<tag><!--[\s\S]*?-->|<\/?(?:p|div|span|b|strong|i|em|u|s|del|ins|sub|sup|center|font|mark|small|kbd|details|summary|a|figure|figcaption)(?:\s[^<>]*)?>)`,
].join('|'), 'gi');
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', times: '×', middot: '·', rarr: '→', larr: '←' };
const bareUrl = (url) => url.replace(/^<|>$/g, '');
/** 一段里的字 → 一截一截。 */
export function inlineOf(text, style = {}) {
    const out = [];
    const put = (t, more = {}) => {
        const last = out[out.length - 1], r = { ...style, ...more, t };
        if (!t)
            return;
        if (last && !last.br && !last.image && last.b === r.b && last.i === r.i && last.s === r.s && last.code === r.code && last.link === r.link)
            last.t += t;
        else
            out.push(r);
    };
    let at = 0;
    for (const m of text.matchAll(INLINE)) {
        const g = m.groups, whole = m[0];
        put(text.slice(at, m.index));
        at = m.index + whole.length;
        if (g.raw)
            put(g.raw);
        else if (g.code)
            put(g.code.replace(/\n/g, ' ').replace(/^ (.*[^ ].*) $/, '$1'), { code: true });
        else if (g.src)
            out.push({ ...style, t: '', image: { src: bareUrl(g.src), alt: plainOf(inlineOf(g.alt)) } });
        else if (g.href)
            out.push(...inlineOf(g.label, { ...style, link: bareUrl(g.href) }));
        else if (g.auto)
            put(g.auto.replace(/^mailto:/i, ''), { link: g.auto });
        else if (g.url) {
            const url = g.url.replace(/[.,;:!?)\]]+$/, tail => (tail.startsWith(')') && g.url.includes('(') ? ')' : ''));
            put(url, style.link ? {} : { link: url });
            put(g.url.slice(url.length));
        }
        else if (g.both)
            out.push(...inlineOf(g.both, { ...style, b: true, i: true }));
        else if (g.bold || g.bold2)
            out.push(...inlineOf(g.bold || g.bold2, { ...style, b: true }));
        else if (g.slant || g.slant2)
            out.push(...inlineOf(g.slant || g.slant2, { ...style, i: true }));
        else if (g.gone)
            out.push(...inlineOf(g.gone, { ...style, s: true }));
        else if (g.entity) {
            const n = g.entity.startsWith('#') ? Number(/^#x/i.test(g.entity) ? '0x' + g.entity.slice(2) : g.entity.slice(1)) : 0;
            put(NAMED[g.entity.toLowerCase()] ?? (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole));
        }
        else if (g.br)
            out.push({ t: '', br: true });
        else if (g.img) {
            const src = /\bsrc\s*=\s*["']([^"']+)/i.exec(g.img), alt = /\balt\s*=\s*["']([^"']*)/i.exec(g.img);
            if (src)
                out.push({ ...style, t: '', image: { src: src[1], alt: alt?.[1] ?? '' } });
        }
        else if (!g.tag)
            put(whole);
    }
    put(text.slice(at));
    return out;
}
/** 挨着的、连到同一个地方的几截算一个链接（“[**甲**乙](网址)”拆出来是两截）。 */
export function byLink(text) {
    const out = [];
    for (const r of text) {
        const last = out[out.length - 1];
        if (last && last.link === r.link)
            last.runs.push(r);
        else
            out.push({ link: r.link, runs: [r] });
    }
    return out;
}
/** 点得开的只有网址和邮箱：正文是模型写的，javascript: 这种一律不当链接。认不出的给 undefined，只留字。 */
export function linkOf(url) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(url))
        return undefined;
    try {
        const { href } = new URL(url);
        return href.length <= 2000 ? href : undefined;
    }
    catch {
        return undefined;
    }
}
/** 文件里不许有的字：控制字符、半个表情。Word 碰到一个就整份打不开。 */
export const safe = (text) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Surrogate}/gu, '');
/** 图片叫什么，说给人听的：“%E5%9B%BE.png”这种写法换回“图.png”。 */
export function pictureName(src) {
    if (src.startsWith('data:'))
        return '写在正文里的图片';
    try {
        return decodeURIComponent(src).slice(-80);
    }
    catch {
        return src.slice(-80);
    }
}
/** 只要文件名那一截。 */
export const pictureFile = (src) => pictureName(src).split(/[\\/]/).pop();
/** 是网上的（http:、data: 这些），不是文档自己的。 */
export const isWeb = (src) => /^[a-z][a-z\d+.-]+:/i.test(src);
/** 只要字。 */
export const plainOf = (text) => text.map(r => r.image ? r.image.alt : r.br ? '\n' : r.t).join('');
/**
 * 全文里的围栏代码换成别的几行：swap 返回空的就不动，一处都没换的整份一个字节不变。缩在列表、引用里的，换上去的每一行前面补上一样的空格和“>”。
 * 换上去的是表格，前后没空行会和上下连成一段，所以紧挨着字的补一行空的。
 */
export function swapFences(text, swap) {
    const rows = text.split('\n'), out = [];
    for (let i = 0; i < rows.length;) {
        const head = /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})[ \t]*([^\s{,`]*)[^`]*$/.exec(rows[i]);
        if (!head) {
            out.push(rows[i++]);
            continue;
        }
        const [, pad, mark, lang] = head, bare = (r) => { const t = r.replace(/\r$/, ''); return t.startsWith(pad) ? t.slice(pad.length) : t.trimStart(); }, end = new RegExp('^ {0,3}' + mark[0] + '{' + mark.length + ',}[ \\t]*$');
        let j = i + 1;
        while (j < rows.length && !end.test(bare(rows[j])))
            j++;
        const put = swap(lang, rows.slice(i + 1, j).map(bare).join('\n')), cr = rows[i].endsWith('\r') ? '\r' : '', blank = (r) => r === undefined || !r.replace(/[>\s]/g, '');
        if (!put)
            out.push(...rows.slice(i, j + 1));
        else
            out.push(...[...blank(out[out.length - 1]) ? [] : [''], ...put, ...blank(rows[j + 1]) ? [] : ['']].map(r => (pad + r).trimEnd() + cr));
        i = j + 1;
    }
    return out.join('\n');
}
/** 从头到尾每一块，套着的也算。 */
export function* everyBlock(blocks) {
    for (const b of blocks) {
        yield b;
        if (b.kind === 'quote')
            yield* everyBlock(b.blocks);
        else if (b.kind === 'list')
            for (const item of b.items)
                yield* everyBlock(item);
    }
}
/** 用到了哪些图片，照先后，一张写两次就有两个。 */
export function picturesOf(blocks) {
    const inside = (text) => text.flatMap(r => r.image ? [r.image.src] : []);
    return [...everyBlock(blocks)].flatMap(b => b.kind === 'figure' ? [b.src] : b.kind === 'p' || b.kind === 'h' ? inside(b.text) : b.kind === 'table' ? b.rows.flat().flatMap(inside) : []);
}
