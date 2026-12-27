/** PowerShell 把这些弯引号也当引号用。 */
const CURLY = /[\u2018-\u201f]/;
/** 引号外面可以直接当字用的。PowerShell 不替外部程序展开 * ? [ ]，bash 会；反斜杠在 bash 里是转义，逗号在 PowerShell 里会把一个参数拆成几个。 */
const PLAIN = { pwsh: /[\p{L}\p{N}_\-./\\:=+%~*?[\]]/u, bash: /[\p{L}\p{N}_\-./:=+%~,]/u };
/** 不写文件的重定向：并到另一路输出，或者丢掉。 */
const NOWHERE = { pwsh: />>?[ \t]*(?:&[12]|\$null)(?=[\s;|&]|$)/iy, bash: />>?[ \t]*(?:&[12]|\/dev\/null)(?=[\s;|&]|$)/y };
const BOTH_NOWHERE = /&>>?[ \t]*\/dev\/null(?=[\s;|&]|$)/y;
/** bash 里成块的写法（里面的命令输出归整块）和 exec（把后面所有输出改道）：碰到就整条不拆。 */
const BLOCK = /^(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|select|function|time|coproc|exec)$/;
/** PowerShell 里引号前面能带的字：只认 --名字=（后面可再跟 format: 这样的字）。别的写法它拆词的规矩太多，试出来过 ."a"、"a"b 都会拆成两个。 */
const OPTION = /^--[\p{L}\p{N}][\p{L}\p{N}-]*=[\p{L}\p{N}:%_-]*$/u;
/** 拆不了（整条都看不准）返回 undefined。 */
export function splitCommand(text, shell) {
    const pwsh = shell === 'pwsh', plain = PLAIN[shell], parts = [];
    let words = [], sure = true, start = -1, end = -1, called = false;
    /** 现在在几层括号 / 花括号里面；nested = 这一段是在里面开始的 */
    let depth = 0, nested = false;
    /** 正在拼的词。quoteAt = 第一个引号前面有几个字：-1 没有引号，0 引号开头 */
    let word, quoteAt = -1;
    const touch = (i) => { if (start < 0) {
        start = i;
        nested = depth > 0;
    } end = i + 1; };
    /** 一个词拼完了。返回 false = 整条都看不准。 */
    const closeWord = () => {
        if (word === undefined)
            return true;
        if (pwsh && word === '--%')
            return false; // 后面整行都不再按 PowerShell 的规矩解析
        // 空字符串会被丢掉；~ 开头的会被换成用户目录。下面几条是拿真的 PowerShell 5.1 试出来的：-a.b 会被拆成 -a 和 .b（-a[b、-a:b 同理），] 开头的会把 ] 单拆出来；
        // 带引号又以反斜杠结尾的，传给程序时会把后面的引号吃掉；引号前面带的字只认 OPTION 那一种
        if (word === '' || (quoteAt !== 0 && word.startsWith('~')) || (pwsh && ((quoteAt !== 0 && /^(?:-[^-].*[.:[]|\])/s.test(word)) || (quoteAt >= 0 && word.endsWith('\\')) || (quoteAt > 0 && !OPTION.test(word.slice(0, quoteAt))))))
            sure = false;
        // PowerShell 里带引号的第一个词是一句字符串，不是程序名，除非前面有 &
        if (pwsh && !words.length && quoteAt >= 0 && !called)
            sure = false;
        words.push(word);
        word = undefined;
        quoteAt = -1;
        return true;
    };
    /** 一段完了。返回 false = 整条都看不准。 */
    const closePart = () => {
        if (start >= 0 && !pwsh && BLOCK.test(words[0] ?? ''))
            return false;
        if (start >= 0)
            parts.push({ start, end, ...sure && !nested && words.length ? { words } : {} });
        words = [];
        sure = true;
        start = -1;
        called = false;
        return true;
    };
    for (let i = 0; i < text.length; i++) {
        const c = text[i], next = text[i + 1];
        if (c === ' ' || c === '\t') {
            if (!closeWord())
                return undefined;
            continue;
        }
        if (c === '\r' && !pwsh) { // Git 带的 bash 把回车丢掉（试过）：后面跟着换行的不碍事，单独一个就说不准词在哪断
            if (next !== '\n')
                return undefined;
            continue;
        }
        if (c === '\n' || c === '\r' || c === ';') {
            if (!closeWord())
                return undefined;
            // PowerShell：这一行以逗号、等号收尾，下一行是接着它的（数组的下一项、赋给变量的那条命令），不是另一条
            if (c !== ';' && pwsh && start >= 0 && !sure && (text[end - 1] === ',' || text[end - 1] === '='))
                return undefined;
            if (!closePart())
                return undefined;
            continue;
        }
        if (c === '|') {
            if (next === '&' || !closeWord() || !closePart())
                return undefined;
            // PowerShell 7 允许把 | 写在下一行开头，所以不管中间隔了什么，都算上一段接给了下一段
            if (next === '|')
                i++;
            else if (parts.length)
                parts[parts.length - 1].piped = true;
            continue;
        }
        if (c === '&') {
            // PowerShell 的 & "程序" 参数：后面那个词就是程序名
            if (pwsh && start < 0 && (next === ' ' || next === '\t' || next === '"' || next === '\'')) {
                touch(i);
                called = true;
                continue;
            }
            if (!closeWord())
                return undefined;
            if (next === '>') { // bash 的 &>：两路输出一起
                BOTH_NOWHERE.lastIndex = i;
                if (pwsh || !BOTH_NOWHERE.test(text))
                    return undefined;
                touch(i);
                i = BOTH_NOWHERE.lastIndex - 1;
                touch(i);
                continue;
            }
            if (next === '&')
                i++;
            else if (pwsh)
                sure = false; // PowerShell 7 的后台任务：输出留在任务里，之后谁来取说不准
            if (!closePart())
                return undefined;
            continue;
        }
        if (c === '#') {
            const before = i ? text[i - 1] : '\n';
            if (/[ \t\r\n]/.test(before)) { // 注释：到行尾都不是命令。原文不动，照老办法查
                while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r')
                    i++;
                continue;
            }
            if (word === undefined || !plain.test(before))
                return undefined; // 说不准是不是注释
            word += c;
            touch(i); // 词中间的 # 只是个字
            continue;
        }
        if (c === '\'' || c === '"') {
            if (word === undefined)
                word = '';
            if (quoteAt < 0)
                quoteAt = word.length;
            else if (pwsh)
                sure = false; // 一个词里只认一段引号
            touch(i);
            let j = i + 1;
            for (;; j++) {
                const q = text[j];
                if (q === undefined || (pwsh && CURLY.test(q)))
                    return undefined; // 引号没关；弯引号也能关引号
                if (c === '\'') {
                    if (q === '\'') {
                        if (pwsh && text[j + 1] === '\'') {
                            word += q;
                            j++;
                            continue;
                        }
                        break;
                    }
                    if (pwsh && q === '"')
                        sure = false; // 老版本传给程序时不替里面的双引号转义，一个参数可能变成几个
                }
                else {
                    if (q === '"') {
                        if (pwsh && text[j + 1] === '"') {
                            sure = false;
                            word += q;
                            j++;
                            continue;
                        }
                        break;
                    }
                    if (q === '`' || (!pwsh && q === '\\'))
                        return undefined; // 转义：可能把引号本身转掉
                    if (q === '$') {
                        if (text[j + 1] === '(' || text[j + 1] === '{')
                            return undefined;
                        sure = false;
                    }
                }
                if (!pwsh && q === '\r')
                    sure = false; // 引号里的回车，Git 带的 bash 也会丢掉
                word += q;
            }
            i = j;
            touch(i);
            continue;
        }
        if (c === '>') {
            // 紧贴在前面的数字是“哪一路输出”，不是参数
            const stream = word !== undefined && quoteAt < 0 && /^(?:\d+|\*)$/.test(word) ? word : undefined;
            if (stream !== undefined)
                word = undefined;
            else {
                if (word !== undefined)
                    sure = false; // 贴在词后面的 >：PowerShell 5.1 里它是这个词的一部分（--get>$null 传出去是 --get>），不是重定向
                if (!closeWord())
                    return undefined;
            }
            const nowhere = NOWHERE[shell];
            nowhere.lastIndex = i;
            if ((stream === undefined || stream === '1' || stream === '2' || (pwsh && stream === '*')) && nowhere.test(text)) {
                touch(i);
                i = nowhere.lastIndex - 1;
                touch(i);
                continue;
            }
            if (next === '>')
                i++;
            let k = i + 1;
            while (text[k] === ' ' || text[k] === '\t')
                k++;
            if (text[k] === '&' || text[k] === '|')
                return undefined;
            sure = false;
            touch(i); // 写到文件里去了
            continue;
        }
        if (c === '<') {
            if (next === '<' || !closeWord())
                return undefined; // heredoc / here-string：里面什么都可能有
            sure = false;
            touch(i);
            continue;
        }
        if (c === '`' || (!pwsh && c === '\\') || CURLY.test(c))
            return undefined;
        if (c === '$') {
            if (!next || !/[\p{L}\p{N}_?]/u.test(next))
                return undefined; // $( )、${ }、$'…'：里面可以再套引号
            sure = false;
        }
        else if (!plain.test(c)) {
            if (c === '@' && (next === '\'' || next === '"'))
                return undefined; // here-string
            if (c === '(' || c === '{')
                depth++;
            else if ((c === ')' || c === '}') && depth > 0)
                depth--;
            sure = false;
        }
        if (word === undefined)
            word = '';
        else if (pwsh && quoteAt >= 0)
            sure = false; // "a"b 会被拆成 a 和 b：引号关了，这个词就得完
        word += c;
        touch(i);
    }
    if (!closeWord() || !closePart())
        return undefined;
    return parts;
}
