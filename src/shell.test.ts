/**
 * 拆命令：只在确实看得懂的时候才给词。这里考四样：看得懂的拆得对不对；拿不准的那一段不给词；
 * 引号都可能看错的整条不拆；拆得出词的，拿真的 PowerShell / bash 跑一遍，传给程序的参数必须一模一样。
 * 守门拿这个结果去放行，所以“拆多了”比“拆少了”危险得多。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { splitCommand, type Shell } from './shell.js'

/** 每一段的词；看不准的那段是 null；整条不拆是 undefined。 */
const words = (text: string, shell: Shell = 'pwsh') => splitCommand(text, shell)?.map(p => p.words ?? null)
const texts = (text: string, shell: Shell = 'pwsh') => splitCommand(text, shell)?.map(p => text.slice(p.start, p.end))

describe('拆命令', () => {
  it('按 ; | || && & 和换行拆成几段，位置对得上原文', () => {
    const text = 'git status; git diff | Select-String x || echo a && echo b\r\ngit log & git show'
    for (const shell of ['pwsh', 'bash'] as const) {
      expect(texts(text, shell)).toEqual(['git status', 'git diff', 'Select-String x', 'echo a', 'echo b', 'git log', 'git show'])
      // PowerShell 里单个 & 结尾是后台任务，输出之后谁来取说不准：那一段不给词
      expect(words(text, shell)).toEqual([['git', 'status'], ['git', 'diff'], ['Select-String', 'x'], ['echo', 'a'], ['echo', 'b'], shell === 'pwsh' ? null : ['git', 'log'], ['git', 'show']])
    }
    expect(words('  git   status  \n\n\n ;; \t git\tlog ')).toEqual([['git', 'status'], ['git', 'log']])
    expect(words('')).toEqual([])
  })
  it('记下哪一段的输出用 | 接给了下一段：写在行尾、写在下一行开头都算，|| 不算', () => {
    const piped = (text: string, shell: Shell = 'pwsh') => splitCommand(text, shell)?.map(p => Boolean(p.piped))
    expect(piped('git log | head; git status || git diff | wc')).toEqual([true, false, false, true, false])
    expect(piped('git log |\n  head\ngit status')).toEqual([true, false, false])
    expect(piped('git log\n  | head\n  | wc -l')).toEqual([true, true, false])
    expect(piped('git log # 说明\n| head')).toEqual([true, false])
    expect(piped('git log |')).toEqual([true])
  })
  it('引号里的分隔符不拆，引号去掉', () => {
    for (const shell of ['pwsh', 'bash'] as const) {
      expect(words(`git commit -m "a; b | c && d" -- 'x y'`, shell)).toEqual([['git', 'commit', '-m', 'a; b | c && d', '--', 'x y']])
      expect(words(`git log --grep="two words" --pretty=format:'%h %s'`, shell)).toEqual([['git', 'log', '--grep=two words', '--pretty=format:%h %s']])
      expect(words(`git commit -m "line one\nline two"`, shell)).toEqual([['git', 'commit', '-m', 'line one\nline two']])
      expect(words('git show HEAD:src/a.ts --format=%H issue#12 a=b HEAD~1 -- 文档/说明.md', shell)).toEqual([['git', 'show', 'HEAD:src/a.ts', '--format=%H', 'issue#12', 'a=b', 'HEAD~1', '--', '文档/说明.md']])
    }
    expect(words(`git log 'it''s' C:\\x\\y.txt`)).toEqual([['git', 'log', "it's", 'C:\\x\\y.txt']]) // PowerShell：两个单引号是一个
    // bash 里引号可以随便接着写；PowerShell 里这样写会被拆成几个参数，不认（见下面“拿不准”）
    expect(words(`git log 'it''s' src/'my file'.ts "a"b "it's" 'say "hi"'`, 'bash')).toEqual([['git', 'log', 'its', 'src/my file.ts', 'ab', "it's", 'say "hi"']])
  })
  it('PowerShell 的 & "程序"；带引号的第一个词没有 & 就不是程序名', () => {
    expect(words('& git status')).toEqual([['git', 'status']])
    expect(words('& "C:\\Program Files\\Git\\cmd\\git.exe" status; & \'git\' log')).toEqual([['C:\\Program Files\\Git\\cmd\\git.exe', 'status'], ['git', 'log']])
    expect(texts('echo a; & git status')).toEqual(['echo a', '& git status'])
    expect(words('"git" status')).toEqual([null])
    expect(words('g"i"t status')).toEqual([null])
    expect(words('"git" status', 'bash')).toEqual([['git', 'status']])
    expect(words('git status & git log', 'bash')).toEqual([['git', 'status'], ['git', 'log']])
  })
  it('不写文件的重定向不算参数；紧贴的数字是哪一路输出，也不算参数', () => {
    for (const tail of ['2>&1', '>$null', '2>$null', '2> $null', '*>&1', '*>$null', '1>&2', '>> $NULL']) {
      expect(words(`git checkout main -- x ${tail}`), tail).toEqual([['git', 'checkout', 'main', '--', 'x']])
      expect(words(`git checkout ${tail} main -- x; git log`), tail).toEqual([['git', 'checkout', 'main', '--', 'x'], ['git', 'log']])
    }
    for (const tail of ['2>&1', '>/dev/null', '2>/dev/null', '> /dev/null', '&>/dev/null', '&>> /dev/null', '>&2', '1>&2']) {
      expect(words(`git checkout main -- x ${tail}`, 'bash'), tail).toEqual([['git', 'checkout', 'main', '--', 'x']])
    }
    expect(texts('git status 2>&1; git log')).toEqual(['git status 2>&1', 'git log'])
    // 3>&1 的 3 是“第 3 路输出”，不是 -- 后面的文件。这种路数不认识，整条不拆
    expect(words('git checkout main -- 3>&1')).toBeUndefined()
    expect(words('git checkout main -- 2>&1')).toEqual([['git', 'checkout', 'main', '--']])
    expect(words('git checkout main -- 3 >$null')).toEqual([['git', 'checkout', 'main', '--', '3']])
  })
  it('贴在词后面的 > 和 < 不当重定向：PowerShell 5.1 里它们是这个词的一部分', () => {
    // 真的 PowerShell 5.1：git checkout main -->$null x 传出去的是 main、-->、x；git config --get>$null user.name 传的是 --get>、user.name
    for (const text of ['git checkout main -->$null x', 'git config --get>$null user.name', 'git log a>$null b', 'git log a.b>$null c', 'git log -a>$null b', 'git log a*>$null b', "git log 'a'>$null b", 'git log a<x b', 'git log a>>$null']) {
      for (const shell of ['pwsh', 'bash'] as const) expect(words(`git status; ${text.replace('$null', shell === 'pwsh' ? '$null' : '/dev/null')}; git log`, shell), `${shell}: ${text}`).toEqual([['git', 'status'], null, ['git', 'log']])
    }
    expect(words('git checkout main -- x2>&1', 'bash')).toEqual([null])
  })
  it('一行没说完、下一行接着的：整条不拆（PowerShell 里行尾的逗号、等号会把下一行接进来）', () => {
    for (const text of ['git log a,\ngit config --get x', 'git log a ,\n\ngit config --get x', 'git log a, # 说明\ngit config --get x', '$x =\ngit log -1 --format=%s\niex $x', '$x +=\r\ngit log', '$env:A = # 说明\ngit log', 'git log a,\rgit status']) {
      expect(splitCommand(text, 'pwsh'), text).toBeUndefined()
    }
    // 行尾是加号这类的：下一行得是个算式，接一条命令 PowerShell 根本不认（试过，整条都不跑），不用管
    expect(words('$x = 1 +\ngit log')).toEqual([null, ['git', 'log']])
    // 行尾是个完整的词、括号、引号的，不算没说完
    expect(words('$env:LANG = "C"\ngit status\n$x = 1\ngit log -3\nWrite-Host "a $b"\ngit diff')).toEqual([null, ['git', 'status'], null, ['git', 'log', '-3'], null, ['git', 'diff']])
    expect(words('git log a =\ngit status\ngit log -\ngit log --\ngit log a.\ngit diff')).toEqual([['git', 'log', 'a', '='], ['git', 'status'], ['git', 'log', '-'], ['git', 'log', '--'], ['git', 'log', 'a.'], ['git', 'diff']])
    expect(words('git log a,\ngit status', 'bash')).toEqual([['git', 'log', 'a,'], ['git', 'status']]) // bash 里逗号只是个字
  })
  it('括号、花括号里面的命令不给词：它的输出归外面那一层', () => {
    for (const shell of ['pwsh', 'bash'] as const) {
      expect(words('iex (\ngit log -1\n)\ngit status', shell)).toEqual([null, null, null, ['git', 'status']])
      expect(words('(git status; git log; git diff) | cat; git show', shell)).toEqual([null, null, null, ['cat'], ['git', 'show']])
      expect(words('x {\ngit log\ngit diff }; git show', shell)).toEqual([null, null, null, ['git', 'show']])
      expect(words('a ( b { c\ngit log\n} d\ngit diff\n) e; git show', shell)).toEqual([null, null, null, null, null, ['git', 'show']])
    }
    expect(words('& { git status; git log; git diff } | iex')).toEqual([null, null, null, ['iex']])
    expect(words('if ($a) {\ngit status\n}\ngit log')).toEqual([null, null, null, ['git', 'log']])
    expect(words('$x = @(\ngit config --get a.b\n)')).toEqual([null, null, null])
  })
  it('bash：成块的写法（if、for、while、case、exec……）整条不拆；单独的回车整条不拆', () => {
    for (const text of ['if true; then git log; fi | sh', 'while read x; do\ngit log\ndone | sh', 'for f in a b; do git log; done', 'until false; do git log; done', 'case x in a) git log;; esac', 'git status; exec > x.sh; git log', 'time git log', 'select x in a; do git log; done', 'function f { git log; }; f', 'coproc git log', 'git status\nthen git log', 'git status; do git log']) {
      expect(splitCommand(text, 'bash'), text).toBeUndefined()
    }
    // Git 带的 bash 会把单独的回车丢掉（试过）：user.name\r evil 是 user.name evil 两个参数
    for (const text of ['git config user.name\r evil', 'git remote\r add o u', 'git branch\r -D x', 'git log a\rb', 'git status\r']) expect(splitCommand(text, 'bash'), JSON.stringify(text)).toBeUndefined()
    expect(words('git log "a\rb"', 'bash')).toEqual([null])
    expect(words('git log "a\r\nb" c', 'bash')).toEqual([null])
    expect(words('git status\r\ngit log\r\n', 'bash')).toEqual([['git', 'status'], ['git', 'log']])
    // PowerShell 5.1 里单独的回车就是换行（试过）
    expect(words('git status\rgit log -3\r')).toEqual([['git', 'status'], ['git', 'log', '-3']])
    expect(words('if true; then git log; fi')).toEqual([['if', 'true'], ['then', 'git', 'log'], ['fi']]) // PowerShell 里这些不是关键字，照普通的词拆
  })
  it('拿不准的那一段不给词，别的段照常', () => {
    const unsure: Array<[string, Shell[]]> = [
      ['git checkout $branch', ['pwsh', 'bash']], ['git log "$x"', ['pwsh', 'bash']], ['$g push', ['pwsh', 'bash']], ['& $g push', ['pwsh']], ['git diff > out.txt', ['pwsh', 'bash']],
      ['git diff >> out.txt', ['pwsh', 'bash']], ['git diff 2> err.txt', ['pwsh', 'bash']], ['git apply < a.patch', ['pwsh', 'bash']], ['(git status)', ['pwsh', 'bash']],
      ['if ($true) { git status }', ['pwsh']], ['{ git status }', ['bash']], ['git log @{u}', ['pwsh', 'bash']], ['git log HEAD^', ['pwsh', 'bash']], ['! git status', ['pwsh', 'bash']],
      ['git checkout main -- ""', ['pwsh', 'bash']], ["git checkout main -- ''", ['pwsh', 'bash']], ['git diff a,b', ['pwsh']], ['git add *.ts', ['bash']], ['git add [ab].ts', ['bash']], ['git add a?.ts', ['bash']],
      ['git checkout main \u2013- x', ['pwsh', 'bash']], ['git checkout\u00a0main -- x', ['pwsh', 'bash']], ['git log @args', ['pwsh']], ['git diff 3> x.txt', ['pwsh', 'bash']],
      ['git log ~/x', ['pwsh', 'bash']], ['git log ~', ['pwsh', 'bash']],
      // 下面这些，真的 PowerShell 5.1 传给程序时会把一个词拆成几个，或者把引号吃掉（都试过）
      ['git diff -x:--output=y', ['pwsh']], ['git log -n1.5', ['pwsh']], ['git diff -C.', ['pwsh']], ['git log -x[y', ['pwsh']], ['git log ]x', ['pwsh']], ['git config "user.name"evil', ['pwsh']],
      ['git log ."a"', ['pwsh']], ['git log a"b c"d', ['pwsh']], ['git log "a"\'b\'', ['pwsh']], ['git log src/\'my file\'.ts', ['pwsh']], ['git log -m"x y"', ['pwsh']], ['git log \'a" "--output=x\'', ['pwsh']],
      ['git log "a""b"', ['pwsh']], ['git diff "src dir\\" --stat', ['pwsh']], ['git diff \'C:\\x\\\'', ['pwsh']],
    ]
    for (const [text, shells] of unsure) for (const shell of shells) expect(words(`git status; ${text}; git log`, shell), `${shell}: ${text}`).toEqual([['git', 'status'], null, ['git', 'log']])
    // PowerShell 不替外部程序展开通配，原样传过去
    expect(words('git add *.ts src/[ab]?.ts')).toEqual([['git', 'add', '*.ts', 'src/[ab]?.ts']])
    expect(words('git log --pretty=format:"%h %s" a,b -n1.5', 'bash')).toEqual([['git', 'log', '--pretty=format:%h %s', 'a,b', '-n1.5']])
  })
  it('引号在哪开在哪关都可能看错的，整条不拆', () => {
    const lost: Array<[string, Shell[]]> = [
      ['git status; echo `"; git push', ['pwsh', 'bash']], ['git log `\n-3', ['pwsh']], ['echo $(git push)', ['pwsh', 'bash']], ['echo "a $(echo ")"; git push; echo "(") b"', ['pwsh', 'bash']],
      ['echo ${x}', ['pwsh', 'bash']], ['echo "${x:-"a"}"', ['bash']], ["echo $'a\\'b'", ['bash']], ['echo "unclosed', ['pwsh', 'bash']], ["echo 'unclosed", ['pwsh', 'bash']],
      ["git commit -m @'\nit's\n'@", ['pwsh']], ['git commit -m @"\nx\n"@', ['pwsh']], ['cat <<EOF\nit\'s\nEOF', ['bash', 'pwsh']], ['git log \u201cx\u201d', ['pwsh', 'bash']],
      ['git log \'a\u2019; git push #\'', ['pwsh']], ['git log "a\u201d; git push #"', ['pwsh']], ['git log a\\ b', ['bash']], ['git log "a\\" b"', ['bash']], ['git log \\\n-3', ['bash']],
      ['git status |& cat', ['pwsh', 'bash']], ['git --% status; x', ['pwsh']], ['echo a;#b', ['pwsh', 'bash']], ['echo "a"#b', ['pwsh', 'bash']], ['echo <# c #> b', ['pwsh']],
      ['echo a >& b', ['pwsh', 'bash']], ['echo a >| b', ['bash', 'pwsh']], ['echo a &> b', ['pwsh', 'bash']], ['echo a 2>&3', ['pwsh', 'bash']], ['git diff 3>&1', ['pwsh', 'bash']], ['echo $', ['pwsh', 'bash']], ['echo $$', ['pwsh', 'bash']],
    ]
    for (const [text, shells] of lost) for (const shell of shells) expect(splitCommand(text, shell), `${shell}: ${text}`).toBeUndefined()
  })
  it('注释到行尾都不算命令，里面的引号不影响后面', () => {
    for (const shell of ['pwsh', 'bash'] as const) {
      expect(texts("git status # it's ok; git push\ngit log", shell)).toEqual(['git status', 'git log'])
      expect(words("# don't\ngit log", shell)).toEqual([['git', 'log']])
      expect(words('git log issue#12 #12', shell)).toEqual([['git', 'log', 'issue#12']])
    }
  })
  it('再怪的输入也不出错、不卡住，段落按顺序、不重叠', () => {
    const bits = ['git', ' ', ' ', ';', '|', '&', '\n', '"', '\'', '`', '$', '(', ')', '{', '}', '<', '>', '#', '\\', '@', '-', '--', '%', ',', '2', '*', '\u201c', '\u2019', '中', 'a b', '$null', '/dev/null', '&1', '\r\n', '\t']
    let seed = 20260101
    const pick = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return bits[seed % bits.length] }
    for (let n = 0; n < 4000; n++) {
      const text = Array.from({ length: 1 + (n % 24) }, pick).join('')
      for (const shell of ['pwsh', 'bash'] as const) {
        const parts = splitCommand(text, shell)
        let at = 0
        for (const p of parts ?? []) { expect(p.start, text).toBeGreaterThanOrEqual(at); expect(p.end, text).toBeGreaterThan(p.start); expect(p.end, text).toBeLessThanOrEqual(text.length); at = p.end }
      }
    }
    const started = Date.now()
    for (const unit of ['>', '> ', '<', '#', ' #', '&', '& ', '|', '"a" ', "'a' ", '$a ', '2>&1 ', '>$null ', 'git checkout -- main.ts; ', '-a:b ', '\u00a0', '--a="b" ']) {
      for (const shell of ['pwsh', 'bash'] as const) splitCommand(unit.repeat(Math.ceil(400_000 / unit.length)), shell)
    }
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

/**
 * 拿真的 shell 核对。每条命令里的 git 换成一个只把收到的参数原样打出来的小程序，再和拆出来的词比。
 * 这台电脑上有哪个就核对哪个：Windows 自带的 PowerShell 5.1 一定有；PowerShell 7、Git 带的 bash 有才核对。
 */
describe('拆出来的词和真的 shell 传给程序的一模一样', () => {
  // 文件夹到真要跑的时候才建：这一组被跳过时不留东西
  const dir = join(tmpdir(), `tercet-dsh-shell-${process.pid}-${Date.now()}`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  // 小程序把参数记到 ARGV_FILE 指的文件里，不走标准输出：命令自己可能把输出重定向掉
  const dump = join(dir, 'argv.cjs')
  beforeAll(() => { mkdirSync(dir); writeFileSync(dump, "require('node:fs').appendFileSync(process.env.ARGV_FILE, JSON.stringify(process.argv.slice(2)).replace(/[\\u0080-\\uffff]/g, c => '\\\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\\n')\n") })
  const recorded = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []
  const ascii = (v: unknown) => JSON.stringify(v).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

  /** 手挑的：守门会放行的那些写法，加上各种引号、路径、重定向。每一段都以 git 开头，都得拆得出词。 */
  const PICKED: Record<Shell, string[]> = {
    pwsh: [
      'git checkout main -- src/app.ts README.md', 'git checkout HEAD~1 -- "docs/main page.md"', `git commit -m "a; b | c && d" -- 'x y'`, `git log --grep="two words" --pretty=format:"%h %s" --format='%H %s'`,
      `git log 'it''s' "it's" -n 5 --oneline`, 'git show HEAD:src/a.ts C:\\x\\y.txt --format=%H issue#12 a=b', 'git checkout -- 文档/说明.md "中 文.md"', 'git add *.ts src/[ab]?.ts',
      'git diff -- a.b --a.b ..\\x .\\y\\ a+b %H 1e3 0x10 007 -1 --since=2.weeks', 'git status 2>&1; git log -3 2>&1', 'git checkout main -- 2>&1', 'git checkout main -- x 2>&1 # 注释; git push',
      'git log\ngit status\r\ngit diff', `git log "a b" 'c d' "e;f" '|' "&" '>' "<" "(" ')' '{' "}" '#' "@" '!' '^' ',' '*' "?"`, `git log "  spaced  " ' x'`,
      'git branch --list "*config*" --sort=-committerdate', `git config --get-regexp 'remote\\..*'`, 'git checkout main "--" x', 'git config --get user.name', 'git config user.name',
      'git remote get-url --push origin', 'git diff --stat HEAD~1 -- update-ref.md', 'git checkout -- -b --force main', 'git log --format="%an <%ae>" -- "src/a b/c.ts"',
      'git checkout main -- x >$null', 'git checkout main >$null -- x', 'git status 2>$null; git log *>$null -3', 'git log > $null 2>&1', 'git checkout >> $NULL main -- x 2>&1', 'git log 2>&1 >$null a', 'git status *>&1',
      'git log\rgit status\r', 'git log a =\ngit status\ngit log -\ngit diff a.', 'git log a |\n git status',
    ],
    bash: [
      'git checkout main -- src/app.ts README.md', 'git checkout HEAD~1 -- "docs/main page.md"', `git commit -m "a; b | c && d" -- 'x y'`, `git log --grep="two words" --pretty=format:"%h %s" --format='%H %s'`,
      `git log 'it''s' "it's" src/'my file'.ts "a"b a"b c"d -n1.5`, 'git show HEAD:src/a.ts --format=%H issue#12 a=b a,b', 'git checkout -- 文档/说明.md "中 文.md"',
      'git status 2>&1; git log -3 2>&1', 'git checkout main -- 2>&1', 'git checkout main -- x 2>&1 # 注释; git push', 'git log\ngit status',
      `git log "a b" 'c d' "e;f" '|' "&" '>' "<" "(" ')' '{' "}" '#' "@" '^' ',' '*' "?" '!'`, 'git checkout main "--" x', 'git status && git log ; git diff', '"git" status',
      'git checkout main -- x >/dev/null', 'git checkout main >/dev/null -- x 2>&1', 'git status 2>/dev/null; git log &>/dev/null -3', 'git log >&2 a', 'git log a,\ngit status',
    ],
  }
  /**
   * 试出来过会被 PowerShell 拆开、吃掉的写法。现在都算“拿不准”，不参加核对；
   * 哪天有人放宽了规矩让它们拆得出词，就会被拿去和真的 shell 比，对不上就在这里报出来。
   */
  const TRICKY: Record<Shell, string[]> = {
    pwsh: [
      'git -Ca.b', 'git "c d"--', 'git log -n1.5', 'git log ]x', 'git config "user.name"evil', 'git log ."a"', 'git log a"b c"d', `git log "a"'b'`, 'git log -x[y', `git log 'a" "--output=x'`,
      'git log "a""b"', 'git diff "src dir\\" --stat', `git log '' x`, 'git log -a:"b c"', `git log src/'my file'.ts`, 'git log "" x', 'git checkout "main"-- x',
      // 贴在词后面的 > 不是重定向；行尾的逗号把下一行接进来
      'git checkout main -->$null x', 'git config --get>$null user.name', 'git log a>$null b', 'git log a.b>$null c', 'git log -a>$null b', 'git log a*>$null b', 'git log a,\ngit config --get x', 'git log a, # c\n\ngit status',
    ],
    // Git 带的 bash 把单独的回车丢掉
    bash: ['git config user.name\r evil', 'git remote\r add o u', 'git branch\r -D x', 'git log a\rb', 'git log "a\rb"', 'git checkout main -- x2>&1'],
  }
  /** 随机造的：把能直接写的字、各种带引号的写法随便拼，只留拆得出词的。 */
  function random(shell: Shell, count: number): string[] {
    const plain = ['a', 'B', 'x1', '-', '--', '-x', '--y', '.', '/', ':', '=', '+', '%', '~', '#', '_', '1', '2.5', '中', '-n', '-C', 'HEAD', 'main', '0x1', '.5', '-1', 'a.b', '--a.b', '%H', '~1', '..', 'src/a.ts', '=x', 'a=b', '-a.b', '-a:b', ']', 'a,b', '*', '?', '[x]', '\\', 'C:\\x', '--o=', '--o=f:']
    const inner = ['a b', ';', '|', '&', '<', '>', '(', ')', '{', '}', '#', '@', '!', '^', ',', '*', '--', '-a.b', '中 文', '\t', '=', '~', 'x y z', '&&', '2>&1', '[x]', '?', '..', 'it', ' ', 'a\\b', '%PATH%']
    let seed = shell === 'pwsh' ? 11 : 13
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n) }
    const one = <T>(list: T[]) => list[rnd(list.length)]
    const token = () => {
      const kind = rnd(10), single = `'${one(inner)}'`, double = `"${one(inner)}"`
      return kind < 4 ? one(plain) : kind < 6 ? single : kind < 8 ? double : kind < 9 ? one(plain) + single : single + one(plain) + double
    }
    const lines = new Set<string>()
    for (let tries = 0; lines.size < count && tries < count * 400; tries++) {
      const statement = () => 'git ' + Array.from({ length: 1 + rnd(5) }, token).join(rnd(4) ? ' ' : '') + one(['', '', ' 2>&1', '\t'])
      const text = rnd(4) ? statement() : statement() + one([' ; ', '\n']) + statement()
      if (splitCommand(text, shell)?.every(p => p.words?.[0] === 'git')) lines.add(text)
    }
    return [...lines]
  }
  /** 把每一段开头的 git 换成 call，其余原样。 */
  const withDump = (line: string, shell: Shell, call: string) => {
    let text = '', at = 0
    for (const p of splitCommand(line, shell) ?? []) { if (!line.startsWith('git', p.start)) continue; text += line.slice(at, p.start) + call + line.slice(p.start + 3, p.end); at = p.end }
    return text + line.slice(at)
  }
  /** 拆得出词的那几段各该收到什么参数。 */
  const expected = (line: string, shell: Shell) => (splitCommand(line, shell) ?? []).flatMap(p => p.words ? [ascii(p.words.slice(1))] : [])
  /** 这一行有没有哪一段拆出了词：有，就值得拿去和真的 shell 比。 */
  const worth = (shell: Shell) => (line: string) => Boolean(splitCommand(line, shell)?.some(p => p.words?.[0] === 'git'))
  /**
   * 每一段都拆出了词的：真的 shell 收到的要一模一样、一条不多。只有几段拆出了词的（TRICKY 里哪条被放宽了就会这样）：
   * 这几段各自的参数，真的 shell 都得原样收到过；它要是把这一段并进了上一条命令，这里就对不上。
   */
  const same = (got: string[], line: string, shell: Shell, label: string) => {
    // 用 | 接起来的几条是同时跑的，谁先记下说不准：只比是不是那几条
    const order = (list: string[]): string[] => /(?<!\|)\|(?!\|)/.test(line) ? [...list].sort() : list
    if (splitCommand(line, shell)?.every(p => p.words)) expect(order(got), label).toEqual(order(expected(line, shell)))
    else for (const want of expected(line, shell)) expect(got, label).toContain(want)
  }
  const powershells = ['powershell.exe', 'pwsh.exe'].filter(exe => spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status === 0)
  it('PowerShell', () => {
    expect(powershells).toContain('powershell.exe')
    const lines = [...PICKED.pwsh, ...TRICKY.pwsh.filter(worth('pwsh')), ...random('pwsh', 60)]
    for (const line of PICKED.pwsh) expect(splitCommand(line, 'pwsh')?.every(p => p.words?.[0] === 'git'), line).toBe(true)
    expect(lines.length).toBeGreaterThan(70)
    // 一条命令一个文件：哪条写法 PowerShell 根本不认，只坏那一条
    const scripts = join(dir, 'ps')
    mkdirSync(scripts)
    lines.forEach((line, i) => writeFileSync(join(scripts, String(i).padStart(4, '0') + '.ps1'), '\ufeff' + withDump(line, 'pwsh', `& '${process.execPath}' '${dump}'`) + '\n'))
    for (const exe of powershells) {
      const driver = `Get-ChildItem -LiteralPath '${scripts}' -Filter *.ps1 | Sort-Object Name | ForEach-Object { $env:ARGV_FILE = $_.FullName + '.${exe}.out'; try { & $_.FullName *> $null } catch { } }`
      spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', driver], { encoding: 'utf8', maxBuffer: 1 << 26 })
      lines.forEach((line, i) => same(recorded(join(scripts, String(i).padStart(4, '0') + `.ps1.${exe}.out`)), line, 'pwsh', `${exe}: ${JSON.stringify(line)}`))
    }
  }, 400_000)
  const gitBash = [join(dirname(dirname(String(spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout).split(/\r?\n/)[0] || 'x')), 'bin', 'bash.exe'), 'C:\\Program Files\\Git\\bin\\bash.exe'].find(p => existsSync(p))
  it.skipIf(!gitBash)('bash（Git 带的）', () => {
    const lines = [...PICKED.bash, ...TRICKY.bash.filter(worth('bash')), ...random('bash', 25)]
    for (const line of PICKED.bash) expect(splitCommand(line, 'bash')?.every(p => p.words?.[0] === 'git'), line).toBe(true)
    const slash = (p: string) => p.replace(/\\/g, '/')
    // "git" 带着引号的那条：换的时候连引号一起换掉
    const out = (i: number) => join(dir, `bash-${i}.out`)
    const script = `d() { '${slash(process.execPath)}' '${slash(dump)}' "$@"; }\n` + lines.map((line, i) => `export ARGV_FILE='${slash(out(i))}'\n${withDump(line.replace(/^"git"/, 'git'), 'bash', 'd')}\n`).join('')
    const file = join(dir, 'all.sh')
    writeFileSync(file, script)
    spawnSync(gitBash!, [slash(file)], { encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } })
    lines.forEach((line, i) => same(recorded(out(i)), line, 'bash', JSON.stringify(line)))
  })
})
