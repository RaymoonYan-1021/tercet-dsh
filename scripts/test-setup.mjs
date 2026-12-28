// 测试文件是并排跑的（见 vitest.config.ts）：每个文件各用各的临时数据目录，互相碰不着。
// scripts/test.mjs 给了整轮测试一个临时目录，这里在它下面按进程再分一层；一个进程只分一次。
// 直接敲 vitest 的没有那个目录，环境变量指着的是这台电脑上真的 DSH 数据：绝不能用，自己另建一个临时的，用完删掉。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// 临时目录写成缩写的（RUNNER~1），换成全名：原因见 scripts/test.mjs
process.env.TEMP = process.env.TMP = realpathSync.native(tmpdir())
// 从 PowerShell 7 里起的测试（GitHub 的机器就是）带着它的模块路径，考题自己起的 powershell.exe 会拿错模块。插件自己的那份在 src/git.ts 里管，ps-modules.test.ts 专门考
for (const key of Object.keys(process.env)) if (key.toUpperCase() === 'PSMODULEPATH') delete process.env[key]
if (!process.env.TERCET_DSH_TEST_OWN) {
  process.env.TERCET_DSH_TEST_OWN = String(process.pid)
  let own
  for (const key of ['LOCALAPPDATA', 'DSH_HOME']) {
    const given = process.env[key], safe = given && given.toLowerCase().startsWith(join(tmpdir(), 'tercet-dsh-test-').toLowerCase())
    const mine = safe ? join(given, 'p' + process.pid) : join(own ??= mkdtempSync(join(tmpdir(), 'tercet-dsh-test-')), key)
    mkdirSync(mine, { recursive: true })
    process.env[key] = mine
  }
  if (own) process.on('exit', () => { try { rmSync(own, { recursive: true, force: true }) } catch { /* 清不掉的，scripts/test.mjs 过一天会清 */ } })
}
