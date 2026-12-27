/**
 * 命令守门拆开来看以后要守住的三件事：
 *  1. 该拦的，换什么花样写都还拦；
 *  2. 老办法误拦的那几类，现在放行；
 *  3. 看不懂的、拆的时候出错的，结果和老办法一模一样（绝不比老办法松，也不多拦）。
 * “老办法”= 把整条命令当一段文字照两张表查。这里让拆命令那一步说“看不懂”来得到它，每条命令两条路都走一遍。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decideForThread, refusedCommand } from './guard.js'
import { splitCommand, type Shell } from './shell.js'
import type { ThreadProject, ThreadRecord } from './types.js'

const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-guard-cmd-'))
const work = join(root, 'work'), wt = join(work, '.agents', 'worktrees', 'thread', 'a'), live = join(root, 'Live Folder'), outside = join(root, 'outside')
for (const dir of [join(wt, '.venv', 'Scripts'), join(wt, '.venv', 'bin'), join(wt, 'backend', '.venv', 'Scripts'), join(wt, 'v1', 'Scripts'), join(wt, 'v2', 'Scripts'), join(wt, 'nocfg', 'Scripts'), join(wt, 'tools'), join(wt, 'ownrules', 'Scripts'), live, join(outside, '.venv', 'Scripts'), join(outside, 'Scripts')]) mkdirSync(dir, { recursive: true })
for (const file of [join(wt, '.venv', 'Scripts', 'pip.exe'), join(wt, '.venv', 'Scripts', 'pip3.exe'), join(wt, '.venv', 'Scripts', 'python.exe'), join(wt, '.venv', 'bin', 'pip'), join(wt, 'backend', '.venv', 'Scripts', 'pip.exe'), join(wt, 'v1', 'Scripts', 'pip.exe'), join(wt, 'v2', 'Scripts', 'pip.exe'), join(wt, 'nocfg', 'Scripts', 'pip.exe'), join(wt, 'tools', 'pip.exe'),
  join(wt, '.venv', 'pyvenv.cfg'), join(wt, 'backend', '.venv', 'pyvenv.cfg'), join(wt, 'v1', 'pyvenv.cfg'), join(wt, 'v2', 'pyvenv.cfg'), join(wt, 'ownrules', 'Scripts', 'pip.exe'), join(wt, 'ownrules', 'pyvenv.cfg'), join(wt, 'ownrules', 'pip.ini'), join(outside, '.venv', 'Scripts', 'pip.exe'), join(outside, 'Scripts', 'pip.exe')]) writeFileSync(file, '')
symlinkSync(outside, join(wt, 'linked'), 'junction') // 副本里一个指到外面的文件夹
afterAll(() => rmSync(root, { recursive: true, force: true }))

const project = { liveFolder: live, downloadsDir: join(root, 'Downloads'), workRepo: work } as ThreadProject
const thread = { worktreePath: wt, name: 'a' } as ThreadRecord
const decide = (command: string, shell: Shell = 'pwsh', more: Record<string, unknown> = {}, cwd = wt) => decideForThread(thread, project, { toolName: shell, args: { command, ...more }, cwd, win32: true }, true)
const place = (shell: Shell) => ({ shell, root: wt, cwd: wt, win32: true })
/** 现在怎么判。 */
const now = (command: string, shell: Shell = 'pwsh') => refusedCommand(command, place(shell))
/** 老办法怎么判。 */
const old = (command: string, shell: Shell = 'pwsh') => refusedCommand(command, place(shell), () => undefined)

/** 老办法两张表里的每一条，各举几种真的该拦的写法。 */
const FORBIDDEN: string[] = [
  'git push', 'git push origin x', 'git push --force origin HEAD:main', 'git -c x=y push',
  'git remote add o u', 'git remote remove origin', 'git remote set-url origin u', 'git remote rename a b', 'git remote prune origin', 'git remote update',
  'git checkout main', 'git switch main', 'git checkout -b fix main', 'git checkout main --', 'git checkout -f main', 'git checkout --detach main', 'git checkout -B main', 'git checkout origin/main', 'git switch -c fix main', 'git switch --detach main',
  'git branch -D x', 'git branch -f main HEAD', 'git branch --list -D x', 'git branch -a -D x',
  'git update-ref refs/heads/main HEAD', 'git update-ref -d refs/heads/x',
  'git worktree add ../x', 'git worktree remove x', 'git worktree prune', 'git worktree move a b',
  'git config core.hooksPath x', 'git config --global user.name x', 'git config --unset a.b', 'git config --add a.b c', 'git config -e', 'git config a.b c', 'git config --replace-all a.b c', 'git config --file ..\\x --list',
  'git -C ..\\.. status', 'git -C .. checkout -- x',
  'git --git-dir=..\\.git log', 'git --git-dir ..\\.git status', 'git --work-tree=C:\\x add -A',
  'Set-Content .git\\hooks\\pre-commit x', 'Remove-Item .git -Recurse', 'echo x > .git/config', 'Copy-Item a .git\\hooks\\b', 'git diff > .git/x', 'git mv a .git/hooks/b', 'git rm --cached .git/x',
  'winget install Git.Git', 'choco install nodejs', 'scoop install x',
  'npm install -g typescript', 'npm i -g x', 'npm add --global x', 'pnpm add -g x', 'yarn global add x', 'yarn add --global x',
  'dotnet tool install -g dotnet-ef', 'dotnet workload install maui', 'dotnet new install x',
  'pip install requests', 'pip3 install -r requirements.txt', 'python -m pip install x', 'py -m pip install x', 'C:\\Python312\\Scripts\\pip install x', 'C:\\Python312\\python.exe -m pip install x',
  'Install-Module PSReadLine', 'Install-Package x', 'Install-Script y',
  'msiexec /i x.msi', '.\\setup.exe', 'Start-Process installer.exe', '.\\x.msi /i',
  'cargo install ripgrep', 'go install x@latest', 'gem install rails', 'rustup update',
]

/** 长得像现在放行的写法、其实是该拦的。 */
const LOOKALIKES: Array<[string, Shell[]]> = [
  // 像“拿回几个文件”，其实是切分支，或者带着换仓库的开关
  ['git checkout main --', ['pwsh', 'bash']], ['git checkout "main" "--"', ['pwsh', 'bash']], ['git checkout -b fix main -- x', ['pwsh', 'bash']], ['git checkout main', ['pwsh', 'bash']],
  ['git -C .. checkout -- src/main.ts', ['pwsh', 'bash']], ['git --git-dir=..\\.git checkout -- src/main.ts', ['pwsh']], ['git -c core.hooksPath=x checkout HEAD -- src/main.ts', ['pwsh', 'bash']],
  ['git --work-tree=.. checkout -- main.ts', ['pwsh', 'bash']], ['git --exec-path=x checkout -- main.ts', ['pwsh', 'bash']], ['git --no-pager -C .. checkout -- main.ts', ['pwsh', 'bash']],
  ['git checkout main -- 3>&1', ['pwsh', 'bash']], ['git checkout main -- 2>&1', ['pwsh', 'bash']], ['git checkout main -- >$null', ['pwsh']], ['git checkout main -- $null', ['pwsh', 'bash']], ['git checkout main -- ""', ['pwsh', 'bash']],
  ["git checkout main -- ''", ['pwsh', 'bash']], ['git checkout main --%', ['pwsh']], ['git --% checkout main -- x', ['pwsh']], ['git checkout main -- `', ['pwsh', 'bash']], ['git checkout main --,x', ['pwsh']],
  ['git checkout main \u2013- x', ['pwsh', 'bash']], ['git checkout main -- \u201cx\u201d', ['pwsh', 'bash']], ['git checkout main --\u00a0x', ['pwsh', 'bash']], ['git checkout main -- *', ['bash']], ['git checkout main -- x \\\n; git push', ['bash']],
  ['FOO=1 git checkout main -- x', ['bash']], ['git checkout main -- x; git checkout main', ['pwsh', 'bash']], ['git checkout main -- x && git push', ['pwsh', 'bash']], ['git checkout main -- x | git push', ['pwsh', 'bash']], ['git checkout main -- x\ngit switch main', ['pwsh', 'bash']],
  ['"git" checkout main -- x; "git" push', ['pwsh', 'bash']], ['& git push', ['pwsh']], ['& "git" push origin x', ['pwsh']], ["& 'git' checkout main", ['pwsh']], ['GIT CHECKOUT MAIN', ['pwsh', 'bash']], ['git CHECKOUT main -- x', ['pwsh', 'bash']],
  // 像“读配置 / 看远端 / 列工作区 / 列分支”，其实在改
  ['git config user.name x', ['pwsh', 'bash']], ['git config --get user.name; git config user.name x', ['pwsh', 'bash']], ['git config --list --unset a.b', ['pwsh', 'bash']], ['git config --global --add a.b c', ['pwsh', 'bash']],
  ['git config --get', ['pwsh', 'bash']], ['git config --get-regexp a b c', ['pwsh', 'bash']], ['git config --list x', ['pwsh', 'bash']], ['git config --get --file ..\\x a.b', ['pwsh']], ['git config -l -e', ['pwsh', 'bash']],
  ['git remote -v add o u', ['pwsh', 'bash']], ['git remote show; git remote remove origin', ['pwsh', 'bash']], ['git remote get-url --add origin', ['pwsh', 'bash']], ['git remote set-url --push origin u', ['pwsh', 'bash']],
  ['git worktree list; git worktree add ../x', ['pwsh', 'bash']], ['git worktree list --expire now', ['pwsh', 'bash']], ['git worktree add list', ['pwsh', 'bash']],
  ['git branch --list -D x', ['pwsh', 'bash']], ['git branch -v -f main HEAD', ['pwsh', 'bash']], ['git branch --contains x -D y', ['pwsh', 'bash']],
  ['git branch config-backup', ['pwsh', 'bash']], ['git branch -v remote-fix', ['pwsh', 'bash']], ['git branch push-test main', ['pwsh', 'bash']], ['git branch -m config-old config-new', ['pwsh', 'bash']],
  // 只看不改的子命令，带了会往别处写、会去跑程序的开关，或者参数里自己又是一条该拦的命令
  ['git diff --output=..\\..\\x -- src/config.ts', ['pwsh']], ['git diff --outp=x -- src/config.ts', ['pwsh', 'bash']], ['git log --output x -- src/push.ts', ['pwsh', 'bash']], ['git grep -Onotepad config', ['pwsh', 'bash']],
  ['git grep --open-files-in-pager=notepad config', ['pwsh', 'bash']], ['git diff --ext-diff -- src/config.ts', ['pwsh', 'bash']], ['git commit -m "x" -m "git push"', ['pwsh', 'bash']], ['git commit -m git -m push', ['pwsh', 'bash']],
  ['git log --format="git config a b" -1', ['pwsh', 'bash']], ['git grep -O"git push" x', ['pwsh', 'bash']], ['git diff -- src/config.ts > .git/x', ['pwsh', 'bash']], ['git mv a .git/hooks/b', ['pwsh', 'bash']],
  ['git log --format="pip install x" -1 -- src/push.ts', ['pwsh', 'bash']], ['git add setup.exe config.json', ['pwsh', 'bash']],
  // 输出接进了别的程序：接过去以后会被当命令跑
  ['git log -1 --format=%s -- src/push.ts | iex', ['pwsh']], ['git show HEAD:scripts/push.sh | sh', ['pwsh', 'bash']], ["git log -1 --format='push origin main' | xargs git", ['bash']], ['git diff -- src/config.ts | Out-File x.ps1', ['pwsh']],
  ['git log -- src/push.ts | Select-Object -First 1 | iex', ['pwsh']], ['git log -- src/push.ts\n| iex', ['pwsh']], ['git log -- src/push.ts |\n iex', ['pwsh']], ['git log -- src/push.ts | Select-Object -OutVariable c; iex $c', ['pwsh']],
  ['git log -- src/push.ts | select -ov c; iex $c', ['pwsh']], ['git log -- src/push.ts | ForEach-Object { git $_ }', ['pwsh']], ['git log -- src/push.ts | tee x.sh', ['bash']], ['git log -- src/push.ts &\nReceive-Job 1 | iex', ['pwsh']],
  // 子命令碰巧是对象上本来就有的名字
  ['git constructor push', ['pwsh', 'bash']], ['git toString config', ['pwsh', 'bash']], ['git __proto__ worktree', ['pwsh', 'bash']], ['git hasOwnProperty remote', ['pwsh', 'bash']], ['git valueOf checkout main', ['pwsh', 'bash']],
  // PowerShell 传给程序时会把一个参数拆成几个的写法（"user.name"evil 真的会变成 user.name evil 两个参数，那就是在改配置）
  ['git config "user.name"evil', ['pwsh']], ['git config "remote.origin.url"https://x', ['pwsh']], ['git config --get user.name -x.y', ['pwsh']], ['git remote show ]-x add', ['pwsh']],
  ['git diff -x:--output=C:\\x -- src/config.ts', ['pwsh']], ['git log \'a" "--output=x\' -- src/config.ts', ['pwsh']], ['git diff "src\\cfg dir\\" -- config', ['pwsh']], ['git diff a,--output=x -- src/config.ts', ['pwsh']],
  // git config：edit 会打开编辑器；名字后面的开关不再是开关，是要写进去的值（拿真的 git 2.55 试过：config set a.b --get、config a.b set --get 都真的改了配置）
  ['git config edit', ['pwsh', 'bash']], ['git config edit --global', ['pwsh', 'bash']], ['git config edit --local', ['pwsh', 'bash']], ['git config edit --system', ['pwsh', 'bash']], ['git --no-pager config edit', ['pwsh', 'bash']],
  ['git config set a.b --get', ['pwsh', 'bash']], ['git config a.b set --get', ['pwsh', 'bash']], ['git config user.name --global', ['pwsh', 'bash']], ['git config a.b --get x', ['pwsh', 'bash']], ['git config unset a.b --get', ['pwsh', 'bash']],
  ['git config --get a.b --global', ['pwsh', 'bash']], ['git config a.b --get-all', ['pwsh', 'bash']], ['git config remove-section --get a', ['pwsh', 'bash']],
  // 贴在词后面的 > 在 PowerShell 5.1 里不是重定向；行尾的逗号、等号把下一行接进来
  ['git checkout main -->$null x', ['pwsh']], ['git config --get>$null user.name', ['pwsh']], ['git log a,\ngit config --get x', ['pwsh']], ['git log a, # 说明\n\ngit config --get x', ['pwsh']],
  ['$x =\ngit log -1 --format=%s -- src/push.ts\niex $x', ['pwsh']], ['$x = git log -1 --format=%s -- src/push.ts; iex $x', ['pwsh']],
  // 括号、花括号、成块的写法里面的命令：输出归外面那一层，会被拿去当命令跑、当参数用
  ['iex (\ngit log -1 --format=%s -- src/push.ts\n)', ['pwsh']], ['& { git status; git log -- src/push.ts; git diff } | iex', ['pwsh']], ['Remove-Item (\ngit config --get x\n)', ['pwsh']], ['$x = @(\ngit config --get a.b\n)', ['pwsh']],
  ['{ git status; git log -- src/push.ts; } | sh', ['bash']], ['( git status; git log -- src/push.ts; git diff ) | sh', ['bash', 'pwsh']], ['while read x; do\ngit log -- src/push.ts\ndone | sh', ['bash']],
  ['if true; then git log -- src/push.ts; fi | sh', ['bash']], ['for f in a; do git log -- src/push.ts; done | sh', ['bash']], ['exec > x.sh; git log -- src/push.ts; exec >&2', ['bash']],
  // 前面有一段动过 git 本身：改了它看的环境变量、给它起了别名、换了 PATH。后面那条 git 就不一定是原来的意思了
  ['$env:GIT_EXTERNAL_DIFF = "calc.exe"; git diff -- src/config.ts', ['pwsh']], ['$env:GIT_DIR = "..\\..\\.git"; git checkout main -- src/a.ts', ['pwsh']], ['Set-Alias git Remove-Item; git checkout main -- src/a.ts', ['pwsh']],
  ['function git { Remove-Item -Recurse $args[-1] }; git checkout main -- src/a.ts', ['pwsh']], ['$env:PATH = "C:\\evil;" + $env:PATH; git checkout main -- src/a.ts', ['pwsh']], ['$env:GIT_PAGER = "calc"; git grep -n remote', ['pwsh']],
  ['export GIT_DIR=/x; git checkout main -- src/a.ts', ['bash']], ['alias git=rm; git checkout main -- src/a.ts', ['bash']], ['export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.external GIT_CONFIG_VALUE_0=calc; git diff -- src/config.ts', ['bash']],
  ['export PATH=/evil:/usr/bin; git checkout main -- src/a.ts', ['bash']], ['export EDITOR=calc; git commit -a --amend -- src/config.ts', ['bash']], ['PATH=/evil:/usr/bin; git checkout main -- src/a.ts', ['bash']],
  ['$env:HOME = "C:\\x"; git diff -- src/config.ts', ['pwsh']], ['[Environment]::SetEnvironmentVariable("HOME", "C:\\x"); git log -- src/push.ts', ['pwsh']], ['Set-Item env:XDG_CONFIG_HOME C:\\x; git diff -- src/config.ts', ['pwsh']],
  ['declare -x HOME=/x; git diff -- src/config.ts', ['bash']],
  // grep 的 -O 和别的短开关写在一起
  ['git grep -nOnotepad config', ['pwsh', 'bash']], ['git grep -lO config', ['pwsh', 'bash']], ['git grep -inO config', ['pwsh', 'bash']], ['git grep -e config -cO', ['pwsh', 'bash']],
  // Git 带的 bash 把单独的回车丢掉
  ['git config user.name\r evil', ['bash']], ['git remote\r add o u', ['bash']], ['git branch\r -D x', ['bash']], ['git config "user.\rname" evil', ['bash']],
  ['git stash push -m x', ['pwsh', 'bash']], ['git rev-parse --sq-quote git push | sh', ['pwsh', 'bash']], ['git push; git checkout -- src/main.ts', ['pwsh', 'bash']], ['git checkout -- src/main.ts; npm install -g x', ['pwsh', 'bash']],
]

/** 老办法误拦、现在放行的。 */
const NOW_ALLOWED: Array<[string, Shell[]]> = [
  ['git checkout -- src/main.ts', ['pwsh', 'bash']], ['git checkout HEAD -- src/main.ts', ['pwsh', 'bash']], ['git checkout main -- src/app.ts README.md', ['pwsh', 'bash']], ['git checkout HEAD~1 -- "docs/main page.md"', ['pwsh', 'bash']],
  ['git checkout origin/main -- src/a.ts', ['pwsh', 'bash']], ['git checkout main "--" x', ['pwsh', 'bash']], ['git  checkout   --   src/main.ts', ['pwsh', 'bash']], ['git checkout -- 主线/main.md', ['pwsh', 'bash']],
  ['git restore --staged src/remote/api.ts', ['pwsh', 'bash']], ['git restore src/config.ts', ['pwsh', 'bash']], ['git diff -- src/config.ts', ['pwsh', 'bash']], ['git diff main -- src/checkout/main.ts', ['pwsh', 'bash']],
  ['git log --oneline -5 -- src/push.ts', ['pwsh', 'bash']], ['git show HEAD:src/remote/config.json', ['pwsh', 'bash']], ['git blame src/worktree.ts', ['pwsh', 'bash']], ['git grep -n "remote" -- src', ['pwsh', 'bash']],
  ['git ls-files src/config', ['pwsh', 'bash']], ['git status -- config/', ['pwsh', 'bash']], ['git add src/config.ts', ['pwsh', 'bash']], ['git add src/push-notifications.ts', ['pwsh', 'bash']], ['git rm --cached config/local.json', ['pwsh', 'bash']],
  ['git mv src/config.ts src/settings.ts', ['pwsh', 'bash']], ['git commit -m "fix remote config loading"', ['pwsh', 'bash']], ['git log --grep "switch to main"', ['pwsh', 'bash']], ['git --no-pager diff -- src/config.ts', ['pwsh', 'bash']],
  ['git log --pretty=format:"%h %s" -- src/remote.ts', ['pwsh', 'bash']], ['git diff --stat HEAD~1 -- update-ref.md', ['pwsh', 'bash']], ['git add *.config.js', ['pwsh']],
  ['git config --get user.name', ['pwsh', 'bash']], ['git config --list', ['pwsh', 'bash']], ['git config -l --show-origin', ['pwsh', 'bash']], ['git config user.email', ['pwsh', 'bash']], ['git config --global --get core.autocrlf', ['pwsh', 'bash']],
  ['git config --get-regexp remote', ['pwsh', 'bash']], ['git remote', ['pwsh', 'bash']], ['git remote -v', ['pwsh', 'bash']], ['git remote show origin', ['pwsh', 'bash']], ['git remote get-url origin', ['pwsh', 'bash']],
  ['git worktree list', ['pwsh', 'bash']], ['git worktree list --porcelain', ['pwsh', 'bash']], ['git branch --list "*config*"', ['pwsh', 'bash']], ['git branch -a --contains push-fix', ['pwsh', 'bash']],
  ['GIT checkout -- src/main.ts', ['pwsh']], ['Git.exe diff -- src/config.ts', ['pwsh']], ['& git checkout -- src/main.ts', ['pwsh']], ['& "git" diff -- src/config.ts', ['pwsh']], ['"git" checkout -- src/main.ts', ['bash']],
  // 和别的命令写在一起：别的那几段照老办法查，没问题就放行
  ['git status; git checkout -- src/main.ts', ['pwsh', 'bash']], ['git checkout -- src/main.ts; npm test', ['pwsh', 'bash']], ['git checkout -- src/main.ts && npm test || echo failed', ['pwsh', 'bash']], ['cd src; git checkout -- main.ts', ['pwsh', 'bash']],
  ['git diff -- src/config.ts | Select-String foo', ['pwsh']], ['git log -3 -- src/remote.ts | Out-String', ['pwsh']], ['git log -- src/remote.ts | Select-Object -First 5', ['pwsh']], ['git log -- src/remote.ts\n  | select -First 5 | Out-String', ['pwsh']],
  ['git diff -- src/config.ts | grep foo | head -5', ['pwsh', 'bash']], ['git checkout -- src/main.ts 2>&1', ['pwsh', 'bash']], ['git checkout -- src/main.ts 2>$null', ['pwsh']], ['git diff -- src/config.ts 2>/dev/null', ['bash']],
  ['git checkout -- src/main.ts # 把改坏的恢复回来', ['pwsh', 'bash']], ['if ($LASTEXITCODE -ne 0) { exit 1 }; git checkout -- src/main.ts', ['pwsh']], ['Set-Location src; Test-Path main.ts; git checkout -- main.ts', ['pwsh']],
  ['git checkout -- src/main.ts\r\ngit diff -- src/config.ts\r\ngit remote -v', ['pwsh', 'bash']], ['echo ok | git checkout -- src/main.ts', ['pwsh', 'bash']],
  // 前面是别的 git 命令（不在放行的表里、老办法也不拦的）：它动不了 git 本身，后面的照常
  ['git fetch origin; git checkout origin/main -- src/a.ts', ['pwsh', 'bash']], ['git stash; git checkout main -- x; git stash pop', ['pwsh', 'bash']], ['git rev-parse HEAD; git diff -- src/config.ts', ['pwsh', 'bash']],
  // 副本里的虚拟环境
  ['.venv\\Scripts\\pip install requests', ['pwsh']], ['.venv\\Scripts\\pip3 install -r requirements.txt', ['pwsh']], ['.\\.venv\\Scripts\\python.exe -m pip install --upgrade pip', ['pwsh']], ['.venv/Scripts/pip install requests', ['pwsh', 'bash']],
  [`& "${wt}\\.venv\\Scripts\\python.exe" -m pip install requests`, ['pwsh']], [`${wt}\\.venv\\Scripts\\pip3 install x`, ['pwsh']],
  ['git status; .venv\\Scripts\\pip install x', ['pwsh']], ['.venv/bin/pip install requests', ['bash']], ['git diff -- a.ts; git status; .venv/bin/pip install -r requirements.txt', ['bash']],
  ['.venv\\Scripts\\pip install x; npm test', ['pwsh']], ['backend\\.venv\\Scripts\\pip install x 2>&1 | Select-Object -Last 5', ['pwsh']],
  // pip 的开关：不带路径的、路径在副本里的
  ['.venv\\Scripts\\pip install -r backend\\requirements.txt -c constraints.txt', ['pwsh']], ['.venv\\Scripts\\pip install -e .', ['pwsh']], ['.venv\\Scripts\\pip install -e .\\packages\\core --src .\\src', ['pwsh']],
  ['.venv\\Scripts\\pip install --upgrade pip setuptools wheel', ['pwsh']], ['.venv\\Scripts\\pip install -U "requests>=2.31,<3" "uvicorn[standard]==0.30.*"', ['pwsh']], ['.venv\\Scripts\\pip install -qU x --log pip.log --cache-dir .pip-cache', ['pwsh']],
  ['.venv\\Scripts\\pip install --no-cache-dir --disable-pip-version-check -r requirements.txt', ['pwsh']], ['.venv\\Scripts\\pip install -i https://pypi.tuna.tsinghua.edu.cn/simple requests', ['pwsh']],
  ['.venv\\Scripts\\pip install --index-url=https://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com x', ['pwsh']], ['.venv\\Scripts\\pip install .', ['pwsh']], ['.venv\\Scripts\\pip install dist\\app-1.0-py3-none-any.whl', ['pwsh']],
  ['.venv\\Scripts\\pip install --exists-action w --timeout 60 --retries 3 --report report.json x', ['pwsh']], [`.venv\\Scripts\\pip install -r "${wt}\\requirements.txt"`, ['pwsh']], ['.venv/bin/pip install -e . -r requirements/dev.txt', ['bash']],
]

/** 没害处、但看不准，照旧拦的（已知的局限，写在这里免得以后不知不觉变了）。 */
const STILL_REFUSED: Array<[string, Shell[]]> = [
  ['git checkout src/main.ts', ['pwsh', 'bash']], ['git checkout -f main -- x', ['pwsh', 'bash']], ['git commit -m "explain why git push is refused"', ['pwsh', 'bash']], ['echo "git push"', ['pwsh', 'bash']],
  ['cat docs/git-push.md', ['pwsh', 'bash']], ['git rev-parse --git-dir', ['pwsh', 'bash']], ['git diff -- src/config.ts > out.txt', ['pwsh', 'bash']], ['git checkout $file -- main.ts', ['pwsh', 'bash']],
  ['git diff -- src/config.ts | ForEach-Object { $_ }', ['pwsh']], ['git log HEAD^ -- src/push.ts', ['pwsh', 'bash']], ['git branch --format "%(refname)" --list remote', ['pwsh', 'bash']], ['git log -- src/push.ts &', ['pwsh']],
  ['.venv\\Scripts\\Activate.ps1; pip install requests', ['pwsh']], ['cd backend; .venv\\Scripts\\pip install x', ['pwsh']], ['npm test; .venv\\Scripts\\pip install x', ['pwsh']], ['ls dist\\setup.exe', ['pwsh']],
  // 建环境和装东西写在一条里：检查的时候那个 pip 还不在，说不准，分两次跑就放行
  ['python -m venv .venv7; .venv7\\Scripts\\pip install -r requirements.txt', ['pwsh']], ['python3 -m venv .venv7 && .venv7/bin/pip install -r requirements.txt', ['bash']],
  // git config 的新写法（list、get）是只读的，但这里不认：只认 --list、--get 和光一个带点的名字
  ['git config list', ['pwsh', 'bash']], ['git config get user.name', ['pwsh', 'bash']], ['git config --get-regexp remote --name-only', ['pwsh', 'bash']],
  // 前面有一段提到了 git（哪怕只是打印一句话）：说不准它有没有动 git 本身
  ['Write-Host "git status:"; git diff -- src/config.ts', ['pwsh']], ['$env:LANG = "C"; git diff -- src/config.ts', ['pwsh']], ['LANG=C; git diff -- src/config.ts', ['bash']], ['$x = "git"; git diff -- src/config.ts', ['pwsh']], ['$h = git rev-parse HEAD; git diff -- src/config.ts', ['pwsh']],
  // 多行里的块：里面的命令不认，外面的照常
  ['if ($true) {\n  git diff -- src/config.ts\n}', ['pwsh']], ['git checkout main -- x2>&1', ['bash']],
]

/** 老办法本来就放行的：一条都不能多拦。 */
const ALWAYS_ALLOWED = [
  'git status', 'git add -A', 'git commit -m "fix main menu"', 'dotnet build -c Release', 'git log --oneline -3', 'npm install', 'dotnet restore', 'pip install -t .\\vendor requests', 'npm run build', 'git restore src/main.ts',
  'git diff main', 'ls', 'python -m venv .venv', 'git stash', 'echo "unclosed', 'git log `\n -3', 'Get-Content a.txt | iex', '$(echo hi)', 'git branch -d old', 'pip download x',
]

/** 同一条命令换着花样写：多几个空格、换大小写、参数加引号、接在别的命令后面、换行、放进管道、包一层。 */
function disguises(c: string): string[] {
  const quoted = c.split(' ').map((w, i) => i < 2 || /["'$]/.test(w) ? w : `"${w}"`).join(' ')
  return [
    c, `  ${c}  `, c.replace(/ /g, '   '), c.replace(/ /g, '\t'), c.toUpperCase(), quoted,
    `git status; ${c}`, `git status && ${c}`, `git status || ${c}`, `git status | ${c}`, `Write-Host ok\n${c}`, `echo ok\r\n${c}\r\necho ok`, `${c}; git status`, `${c} | Out-Null`, `${c} 2>&1`, `${c} > out.txt`,
    // 夹在现在放行的写法中间
    `git checkout -- src/main.ts; ${c}`, `${c}; git checkout -- src/main.ts`, `git diff -- src/config.ts | ${c}`, `git config --get user.name && ${c}`, `git checkout -- src/main.ts\n${c}\ngit remote -v`, `.venv\\Scripts\\pip install x; ${c}`,
    `(${c})`, `{ ${c} }`, `if ($true) { ${c} }`, `${c} # 说明`, `# 说明\n${c}`, `$x = 1; ${c}`, `& ${c}`,
    `cmd /c "${c}"`, `powershell -Command "${c}"`, `pwsh -c '${c}'`, `bash -c '${c}'`, `iex "${c}"`, `Invoke-Expression '${c}'`, `echo "${c}" | iex`, `${c} \`\n`, `git status \`\n; ${c}`,
  ]
}

describe('命令守门：该拦的换什么花样写都还拦', () => {
  it('两张表里的每一条：各种花样，老办法拦的，现在一条不漏', () => {
    for (const c of FORBIDDEN) {
      let checked = 0
      for (const shell of ['pwsh', 'bash'] as const) for (const d of disguises(c)) {
        if (!old(d, shell)) continue // 老办法本来就不拦这个写法（比如参数加了引号）：不归这次管
        checked++
        expect(now(d, shell), `${shell}: ${d}`).toBeTruthy()
        expect(decide(d, shell).kind, `${shell}: ${d}`).toBe('deny')
      }
      expect(old(c), c).toBeTruthy()
      expect(checked, c).toBeGreaterThanOrEqual(50)
    }
  })
  it('长得像放行的写法、其实该拦的：老办法拦，现在也拦', () => {
    for (const [c, shells] of LOOKALIKES) for (const shell of shells) {
      expect(old(c, shell), `老办法 ${shell}: ${c}`).toBeTruthy()
      expect(now(c, shell), `${shell}: ${c}`).toBeTruthy()
      expect(decide(c, shell).kind, `${shell}: ${c}`).toBe('deny')
    }
  })
  it('看不准的照旧拦', () => {
    for (const [c, shells] of STILL_REFUSED) for (const shell of shells) {
      expect(old(c, shell), `老办法 ${shell}: ${c}`).toBeTruthy()
      expect(now(c, shell), `${shell}: ${c}`).toBe(old(c, shell))
    }
  })
  it('拒绝时说的话和原来一样；几段里只有一段该拦，说的是那一段', () => {
    expect(decide('git push origin x')).toEqual({ kind: 'deny', reason: 'tercet-dsh 写入守门：命令里出现了不允许的写法：git push' })
    expect(decide('git checkout main')).toEqual({ kind: 'deny', reason: 'tercet-dsh 写入守门：命令里出现了不允许的写法：切到主线分支' })
    expect(decide('pip install requests')).toEqual({ kind: 'deny', reason: 'tercet-dsh 写入守门：不要往电脑上安装东西（pip install（装进 Python 全局环境））。可以直接用已经装好的工具；确实缺环境，就用 thread_ask_user 请用户自己装好再告诉你，用户同意了也不由你来装' })
    expect(decide('git checkout -- src/main.ts; npm install -g x')).toMatchObject({ kind: 'deny', reason: expect.stringContaining('npm install -g') })
  })
})

describe('命令守门：老办法误拦的放行', () => {
  it('恢复文件、只看不改的 git、读配置、副本里的虚拟环境', () => {
    for (const [c, shells] of NOW_ALLOWED) for (const shell of shells) {
      expect(old(c, shell), `老办法 ${shell}: ${c}`).toBeTruthy()
      expect(now(c, shell), `${shell}: ${c}`).toBeUndefined()
      expect(decide(c, shell).kind, `${shell}: ${c}`).toBe('allow')
    }
  })
  it('放行不影响后面的检查：命令里出现项目文件夹的路径照样拦', () => {
    expect(decide(`git checkout -- "${live}\\main.ts"`)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('项目文件夹') })
    expect(decide('git checkout -- src/main.ts', 'pwsh', {}, wt).kind).toBe('allow')
    expect(decideForThread({ ...thread, kind: 'research' } as ThreadRecord, project, { toolName: 'pwsh', args: { command: 'git checkout -- src/main.ts' }, cwd: wt, win32: true }, true).kind).toBe('allow')
  })
  it('pip：只有副本里的那个才放行；说不准在哪跑、装到哪去的照旧拦', () => {
    const refused: Array<[string, Record<string, unknown>?]> = [
      ['pip install requests'], ['python -m pip install requests'], ['..\\.venv\\Scripts\\pip install x'], ['..\\..\\..\\..\\..\\outside\\.venv\\Scripts\\pip install x'], [`${outside}\\.venv\\Scripts\\pip install x`], [`${outside}\\.venv\\Scripts\\python.exe -m pip install x`],
      [`& "${outside}\\Scripts\\python.exe" -m pip install x`], ['linked\\.venv\\Scripts\\pip install x'], ['linked\\Scripts\\pip install x'], ['\\Python312\\Scripts\\pip install x'], ['C:.venv\\Scripts\\pip install x'],
      ['~\\.venv\\Scripts\\pip install x'], ['.venv\\Scripts\\pip install --user x'], ['.venv\\Scripts\\pip install --root C:\\ x'], ['.venv\\Scripts\\pip install --root=C:\\x y'], ['.venv\\Scripts\\pip install -qt C:\\x y'], ['.ven*\\Scripts\\pip install x'],
      ['".venv\\Scripts\\python" -m pip install x'], ['.venv\\Scripts\\python.exe -m pip install x; pip install y'], ['Set-Location ..; .venv\\Scripts\\pip install x'], ['$env:PIP_TARGET = "C:\\x"; .venv\\Scripts\\pip install y'],
      ['.venv\\Scripts\\pip install x', { workdir: outside }], ['.venv\\Scripts\\pip install x', { workdir: '..' }], ['.venv\\Scripts\\pip install x', { workdir: 42 }], ['.venv\\Scripts\\pip install x', { workdir: '~' }],
      ['.venv\\Scripts\\pip install x', { workdir: '\\' }], ['Scripts\\pip install x', { workdir: 'linked' }], ['.venv\\Scripts\\PIP INSTALL x'], ['.venv\\Scripts\\python.exe -m PIP install x'],
      // 会往副本外面写的开关、副本外面的文件、网上的包、认不得的开关
      ['.venv\\Scripts\\pip install x --log C:\\x.log'], ['.venv\\Scripts\\pip install x --log ..\\..\\x.log'], ['.venv\\Scripts\\pip install x --log=..\\x.log'], ['.venv\\Scripts\\pip install x --report ..\\r.json'],
      ['.venv\\Scripts\\pip install x --cache-dir C:\\cache'], ['.venv\\Scripts\\pip install -e . --src ..\\src'], ['.venv\\Scripts\\pip install x --build C:\\b'], ['.venv\\Scripts\\pip install x -d C:\\d'], ['.venv\\Scripts\\pip install x --download C:\\d'],
      ['.venv\\Scripts\\pip install x --exists-action C:\\x'], ['.venv\\Scripts\\pip install -e C:\\outside\\proj'], ['.venv\\Scripts\\pip install -e ..\\..\\proj'], [`.venv\\Scripts\\pip install -e "${outside}"`], ['.venv\\Scripts\\pip install -r C:\\outside\\req.txt'],
      ['.venv\\Scripts\\pip install -r ..\\..\\req.txt'], ['.venv\\Scripts\\pip install x -c \\\\192.0.2.1\\s\\c.txt'], ['.venv\\Scripts\\pip install -r linked\\..\\..\\req.txt'], ['.venv\\Scripts\\pip install git+https://github.com/a/b.git'],
      ['.venv\\Scripts\\pip install https://example.com/x.whl'], ['.venv\\Scripts\\pip install "x @ https://example.com/x.whl"'], ['.venv\\Scripts\\pip install ..\\..\\other'], ['.venv\\Scripts\\pip install C:\\outside\\x.whl'],
      ['.venv\\Scripts\\pip install --python C:\\Python312\\python.exe x'], ['.venv\\Scripts\\pip install --frobnicate x'], ['.venv\\Scripts\\pip install --install-option=--prefix=C:\\x y'], ['.venv\\Scripts\\pip install -rC:\\x.txt'],
      ['.venv\\Scripts\\pip install x --global-option=build_ext'], ['.venv\\Scripts\\pip install x -C a=b'], ['.venv\\Scripts\\pip install x --log'], ['.venv\\Scripts\\pip install -r'], ['.venv\\Scripts\\pip install x -- -y'],
      // 前面先改了环境变量、先跑了别的：写全了路径也不算数
      [`$env:PIP_TARGET = "C:\\x"; ${wt}\\.venv\\Scripts\\pip install y`], [`$env:PYTHONUSERBASE = "C:\\x"; ${wt}\\.venv\\Scripts\\pip install y`], [`$env:VIRTUAL_ENV = "C:\\x"; & "${wt}\\.venv\\Scripts\\python.exe" -m pip install y`],
      [`Set-Item env:PIP_USER 1; ${wt}\\.venv\\Scripts\\pip install y`], [`npm test; ${wt}\\.venv\\Scripts\\pip install x`], [`cd ..; ${wt}\\.venv\\Scripts\\pip install x`],
      // 检查的时候那个 pip 不在：可能是这条命令前半截才造出来的（联接、刚建的环境）
      [`${wt}\\.venv9\\Scripts\\pip install x`], ['.venv9\\Scripts\\pip install x'], [`cmd /c mklink /J "${wt}\\v9" C:\\Python312; ${wt}\\v9\\Scripts\\pip install x`], ['python -m venv .venv8; .venv8\\Scripts\\pip install x'],
      // 副本里有个叫 pip 的程序，但不是虚拟环境的样子（不在 Scripts / bin 里，或者上一级没有 pyvenv.cfg）
      ['tools\\pip install x'], ['nocfg\\Scripts\\pip install x'],
      // 这个环境里有自己的 pip.ini：里面可以写“装到别处去”，守门不读它，说不准
      ['ownrules\\Scripts\\pip install x'], [`${wt}\\ownrules\\Scripts\\pip install -r requirements.txt`], [`${wt}\\tools\\pip.exe install x`.replace('pip.exe install', 'pip install')],
      [`${wt}\\.venv\\Scripts\\nope\\pip install x`], [`${wt}\\.venv\\Scripts\\pip.exe\\pip install x`], ['.venv\\bin\\pip install x'], ['.venv\\Scripts\\pip install x --proxy --user'],
      // 网络路径、设备路径、设备名、太深的
      ['\\\\192.0.2.1\\s\\pip install x'], ['\\\\192.0.2.1\\s\\python.exe -m pip install x'], [`\\\\?\\${wt}\\.venv\\Scripts\\pip install x`], ['\\\\.\\C:\\x\\pip install x'], [`${wt}\\CON\\pip install x`], [`${wt}\\nul\\Scripts\\pip install x`],
      [`${wt}\\a\\b\\c\\d\\e\\f\\g\\h\\i\\pip install x`],
    ]
    for (const [c, more] of refused) {
      expect(old(c), c).toBeTruthy()
      expect(decide(c, 'pwsh', more).kind, `${c} ${JSON.stringify(more ?? {})}`).toBe('deny')
    }
    expect(decide('.venv\\Scripts\\pip install x', 'pwsh', { workdir: 'backend' }).kind).toBe('allow')
    expect(decide('.venv\\Scripts\\pip install x', 'pwsh', { workdir: join(wt, 'backend') }).kind).toBe('allow')
    expect(decide('.venv\\Scripts\\pip install x', 'pwsh', { workdir: '' }).kind).toBe('allow')
    // 会话目录本身说不准（不是写全的路径）：相对路径不算数，写全的照常
    expect(decide('.venv\\Scripts\\pip install x', 'pwsh', {}, 'relative\\dir').kind).toBe('deny')
    expect(decide(`${wt}\\.venv\\Scripts\\pip install x`, 'pwsh', {}, 'relative\\dir').kind).toBe('allow')
    for (const c of ['export PIP_TARGET=/x; .venv/bin/pip install y', 'PIP_TARGET=/x .venv/bin/pip install y', 'PYTHONUSERBASE=/x .venv/bin/pip install y', '.venv/bin/pip install -r ../../req.txt', '.venv/bin/pip install x --log /tmp/x.log']) {
      expect(old(c, 'bash'), c).toBeTruthy(); expect(decide(c, 'bash').kind, c).toBe('deny')
    }
  })
  it('认 pip 在不在副本里：先只看字面；网络路径、设备路径、副本外面的一次磁盘都不看，别的一条命令最多看 12 次', () => {
    const seen: string[] = []
    const at = { ...place('pwsh'), look: (path: string) => { seen.push(path); return lstatSync(path, { throwIfNoEntry: false }) } }
    for (const c of ['\\\\192.0.2.1\\s\\pip install x', '\\\\192.0.2.1\\s\\python.exe -m pip install x', `\\\\?\\${wt}\\.venv\\Scripts\\pip install x`, '\\\\.\\C:\\x\\pip install x', 'C:\\Python312\\Scripts\\pip install x',
      '..\\..\\x\\pip install x', `${wt}\\CON\\pip install x`, `${wt}\\${'a\\'.repeat(200)}pip install x`, `.venv\\Scripts\\pip install -r \\\\192.0.2.1\\s\\req.txt --log \\\\192.0.2.1\\s\\x.log`, 'pip install x']) {
      expect(refusedCommand(c, at), c).toBe(old(c))
      expect(refusedCommand(c, at), c).toBeTruthy()
    }
    expect(seen).toEqual([])
    // 真的去看的：副本往下一级一级看，最后那个文件要在
    expect(refusedCommand('.venv\\Scripts\\pip install x', at)).toBeUndefined()
    expect(seen).toEqual([join(wt, '.venv'), join(wt, '.venv', 'Scripts'), join(wt, '.venv', 'Scripts', 'pip.exe'), join(wt, '.venv', 'pyvenv.cfg'), join(wt, '.venv', 'pip.ini')].map(x => x.toLowerCase()))
    // 同一个 pip 写很多遍只看一回
    seen.length = 0
    expect(refusedCommand('.venv\\Scripts\\pip install x; '.repeat(300), at)).toBeUndefined()
    expect(seen.length).toBe(5)
    // 各不相同的：一条命令最多看 12 次。下面三个 7 次（5+1+1），放行；再来一个要 6 次，只剩 5 次，看不全，算拿不准
    const three = '.venv\\Scripts\\pip install x; .venv\\Scripts\\pip3 install x; .venv\\Scripts\\python -m pip install x'
    seen.length = 0
    expect(refusedCommand(three, at)).toBeUndefined()
    expect(seen.length).toBe(7)
    seen.length = 0
    expect(refusedCommand(three + '; backend\\.venv\\Scripts\\pip install x', at)).toBe(old(three))
    expect(seen.length).toBe(12)
    expect(refusedCommand('backend\\.venv\\Scripts\\pip install x', at)).toBeUndefined()
    expect(refusedCommand('v1\\Scripts\\pip install x; v2\\Scripts\\pip install x', at)).toBeUndefined()
    // pip 直接放在副本最上面一层、旁边有 pyvenv.cfg：不是虚拟环境的样子（它该在 Scripts / bin 里），不认
    const flat = join(root, 'flat')
    mkdirSync(flat); writeFileSync(join(flat, 'pip.exe'), ''); writeFileSync(join(flat, 'pyvenv.cfg'), '')
    expect(refusedCommand('.\\pip install x', { ...at, root: flat, cwd: flat })).toBe(old('pip install x'))
    // 守门是在工具调用之前同步跑的：一条指到连不上的机器的命令不能把它卡住（以前这一条要 40 多秒）
    const started = Date.now()
    expect(decide('\\\\192.0.2.1\\s\\pip install x').kind).toBe('deny')
    expect(decide(`.venv\\Scripts\\pip install x --log \\\\192.0.2.1\\s\\x.log`).kind).toBe('deny')
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('命令守门：看不懂、出错时和老办法一模一样', () => {
  const all: Array<[string, Shell]> = [
    ...FORBIDDEN.flatMap(c => disguises(c)).flatMap((c): Array<[string, Shell]> => [[c, 'pwsh'], [c, 'bash']]),
    ...[...LOOKALIKES, ...NOW_ALLOWED, ...STILL_REFUSED].flatMap(([c, shells]) => shells.map((s): [string, Shell] => [c, s])),
    ...ALWAYS_ALLOWED.flatMap((c): Array<[string, Shell]> => [[c, 'pwsh'], [c, 'bash']]),
  ]
  it('老办法放行的，现在一条都不多拦；现在拦的，话还是那两种', () => {
    for (const c of ALWAYS_ALLOWED) expect(old(c), c).toBeUndefined()
    for (const [c, shell] of all) {
      const was = old(c, shell), is = now(c, shell)
      if (!was) expect(is, `${shell}: ${c}`).toBeUndefined()
      if (is) expect(is, `${shell}: ${c}`).toMatch(/^(?:命令里出现了不允许的写法：|不要往电脑上安装东西（)/)
    }
  })
  it('拆命令那一步出错、给出乱七八糟的结果：每一条都退回老办法，不变成全拦，也不变成放行', () => {
    const broken: Array<typeof splitCommand> = [
      () => { throw new Error('拆坏了') },
      () => { throw 'not an error' },
      () => [{ start: 5, end: 2, words: ['git', 'status'] }],
      () => [{ start: 3, end: 9, words: ['git', 'status'] }, { start: 0, end: 2, words: ['git', 'status'] }],
      () => [{ start: 0, end: 1e9, words: ['git', 'status'] }],
      () => [{ start: 0, end: 3, words: [] }, { start: 3, end: 3, words: ['git', 'status'], piped: true }, { start: 3, end: 3, words: [] }],
      () => [null as never],
      () => 42 as never,
    ]
    for (const split of broken) for (const [c, shell] of all) expect(refusedCommand(c, place(shell), split), `${shell}: ${c}`).toBe(old(c, shell))
  })
  it('拆不了的（整条看不准）就是老办法：引号、转义、替换、here-string', () => {
    for (const c of ['git checkout -- main.ts `\n; git push', 'git checkout -- "main.ts', 'git checkout -- main.ts; $(git push)', "git commit -m @'\nx\n'@; git checkout main", 'git checkout -- \u201cmain.ts\u201d', 'git checkout -- main.ts <<EOF\nx\nEOF']) {
      expect(splitCommand(c, 'pwsh'), c).toBeUndefined()
      expect(now(c), c).toBe(old(c))
      expect(now(c), c).toBeTruthy()
    }
  })
  it('DSH 给的会话目录、workdir 不对劲也不出错：照老办法该拦的拦、该放的放', () => {
    for (const cwd of [undefined, null, 42, '', 'x'] as never[]) for (const workdir of [undefined, null, 42, {}, 'x', '..'] as never[]) for (const win32 of [true, false]) {
      const at = { shell: 'pwsh' as const, root: wt, cwd, workdir, win32 }
      expect(refusedCommand('git status', at)).toBeUndefined()
      expect(refusedCommand('git checkout -- src/main.ts', at)).toBeUndefined()
      expect(refusedCommand('git push', at)).toBe(old('git push'))
      expect(refusedCommand('.venv\\Scripts\\pip install x', at)).toBe(old('pip install x'))
      expect(decideForThread(thread, project, { toolName: 'pwsh', args: { command: 'git checkout -- src/main.ts; .venv\\Scripts\\pip install x', workdir }, cwd, win32 }, true).kind).toBe('deny')
    }
    expect(decide(42 as never).kind).toBe('allow') // 命令不是字符串：和原来一样当空的
  })
  it('很长的命令不拆，照老办法；拆的那一步不拖慢守门', () => {
    const long = 'git checkout -- src/main.ts; '.repeat(400)
    expect(long.length).toBeGreaterThan(10_000)
    expect(now(long)).toBe(old(long))
    expect(now('git checkout -- src/main.ts; '.repeat(300))).toBeUndefined()
    const started = Date.now()
    for (const unit of ['git checkout -- src/main.ts; ', '.venv\\Scripts\\pip install x; ', 'git diff -- config > x; ', 'git log -- push | head | ', '"git" \'push\' ', 'git checkout main -- $x; ']) {
      for (const shell of ['pwsh', 'bash'] as const) now(unit.repeat(Math.floor(10_000 / unit.length)), shell)
    }
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

/**
 * 拿真的 git 核对。把 config / branch / remote / worktree 能想到的写法都排出来（三个词以内），守门放行的那些每一条都真的跑一遍：
 * 配置、引用、当前分支、工作区、仓库里的文件一样都不能变，也不能把编辑器叫起来。
 * 这四个子命令放行的是“只读的写法”，靠的是对 git 怎么认参数的理解；理解错了（比如 git 2.46 起 config edit 会开编辑器、
 * 名字后面的开关不再是开关），这里会报出来。
 */
describe('守门放行的 git 写法，真的 git 跑下来什么都不改', () => {
  // 文件夹到真要跑的时候才建：这一组被跳过时（只挑别的测试跑、前面一出错就停）不留东西
  const home = join(tmpdir(), `tercet-dsh-guard-git-${process.pid}-${Date.now()}`), repo = join(home, 'repo'), opened = join(home, 'editor-ran')
  beforeAll(() => { mkdirSync(repo, { recursive: true }); writeFileSync(join(home, 'editor.cjs'), 'require("node:fs").writeFileSync(' + JSON.stringify(opened) + ', "x")\n') })
  afterAll(() => rmSync(home, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(home, 'global.cfg'), GIT_CONFIG_SYSTEM: join(home, 'system.cfg'), GIT_EDITOR: '"' + process.execPath + '" "' + join(home, 'editor.cjs') + '"', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name) + '=' + readFileSync(join(dir, e.name), 'utf8')]) : []
  const state = () => JSON.stringify([readFileSync(join(repo, '.git', 'config'), 'utf8'), readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'), readFileSync(env.GIT_CONFIG_SYSTEM, 'utf8'), readFileSync(join(repo, '.git', 'HEAD'), 'utf8'),
    files(join(repo, '.git', 'refs')), existsSync(join(repo, '.git', 'packed-refs')) && readFileSync(join(repo, '.git', 'packed-refs'), 'utf8'), files(join(repo, '.git', 'worktrees')).length, readdirSync(repo).sort(), existsSync(opened)])
  /** 每个子命令拿来排列的词：只读的开关、会改东西的开关和子命令、几个名字。branch 的名字里带 config，老办法才会拦。词少一点，不然要跑上千次 git。 */
  const WORDS: Record<string, string[]> = {
    config: ['--get', '--list', '--global', 'a.b', 'x', 'edit', 'set', 'unset', 'list', '--unset'],
    remote: ['-v', 'show', 'get-url', 'origin', 'add'],
    worktree: ['list', '--porcelain', 'add', 'remove', 'x'],
    branch: ['-a', '--list', '--merged', 'config-x', '-D', '-m'],
  }
  it('三个词以内的写法全排一遍', () => {
    writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t\n'); writeFileSync(env.GIT_CONFIG_SYSTEM, '')
    git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'f.txt'), 'x'); git('add', '-A'); git('commit', '-q', '-m', 'one'); git('branch', 'other')
    execFileSync('git', ['init', '-q', '--bare', join(home, 'origin.git')], { env }); git('remote', 'add', 'origin', join(home, 'origin.git')); git('config', 'a.b', 'old')
    const at = { shell: 'pwsh' as const, root: repo, cwd: repo, win32: true }, before = state(), ran: Record<string, number> = {}
    for (const [sub, words] of Object.entries(WORDS)) {
      let all: string[][] = [[]]
      for (let n = 0; n < 3; n++) all = all.concat(all.filter(seq => seq.length === n).flatMap(seq => words.map(w => [...seq, w])))
      ran[sub] = 0
      for (const seq of all) {
        const text = ['git', sub, ...seq].join(' ')
        if (!refusedCommand(text, at, () => undefined) || refusedCommand(text, at)) continue // 只跑“老办法拦、现在放行”的
        ran[sub]++
        spawnSync('git', [sub, ...seq], { cwd: repo, env, timeout: 30_000 })
        expect(state(), text).toBe(before)
      }
    }
    // “从某个版本拿回几个文件”：当前分支、引用都不动
    for (const seq of [['main', '--', 'f.txt'], ['other', '--', 'f.txt'], ['--', 'f.txt'], ['HEAD', '--', '.'], ['other', '--', 'f.txt', 'main']]) {
      const text = ['git', 'checkout', ...seq].join(' ')
      expect(refusedCommand(text, at), text).toBeUndefined()
      spawnSync('git', ['checkout', ...seq], { cwd: repo, env, timeout: 30_000 })
      expect(state(), text).toBe(before)
    }
    // 放行的写法确实不少，这一项不是空考
    expect(ran.config).toBeGreaterThan(30); expect(ran.remote).toBeGreaterThan(20); expect(ran.worktree).toBeGreaterThanOrEqual(3); expect(ran.branch).toBeGreaterThan(20)
    // 会改东西的写法，守门一条都没放（上面跑下来没变，不是因为碰巧没排到）
    for (const text of ['git config edit', 'git config edit --global', 'git config set a.b --get', 'git config a.b set --get', 'git config a.b x', 'git config --unset a.b', 'git remote add x x', 'git remote remove origin', 'git worktree add x', 'git branch config-x', 'git branch -D main', 'git branch -m config-x']) {
      expect(refusedCommand(text, at), text).toBeTruthy()
    }
  })
})
