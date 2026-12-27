// 跑测试：给一个临时的数据目录，绝不碰这台电脑上 DSH 真正的数据。后面可以跟 vitest 的参数
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const PREFIX = 'tercet-dsh-test-', DAY_MS = 24 * 60 * 60 * 1000
/** 系统临时目录有时写成缩写（C:\Users\RUNNER~1\…），git 记的却是全名，两边一比就成了两个地方：一律用全名。 */
const TEMP = realpathSync.native(tmpdir())
/** 清不掉不算测试失败：文件还被占着的，下一次再清。 */
const remove = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* 留给下一次 */ } }
// 上一次被中途关掉的（没走到最后那一步），会把临时目录留下：放了一天以上的顺手清掉。别的测试可能正用着刚建的，所以只动旧的
try {
  for (const name of readdirSync(TEMP)) {
    if (!name.startsWith(PREFIX)) continue
    const dir = join(TEMP, name)
    try { if (Date.now() - statSync(dir).mtimeMs > DAY_MS) remove(dir) } catch { /* 刚被别人清掉了 */ }
  }
} catch { /* 临时目录读不了：不清，照常跑 */ }
// 有几道考题要读真 PowerShell 说的中文：控制台不是 UTF-8 时会读成乱码、白白挂掉。跑之前把这个控制台换成 UTF-8（没有控制台时这一下不起作用，也不碍事）
if (process.platform === 'win32') spawnSync('chcp.com', ['65001'], { stdio: ['inherit', 'ignore', 'ignore'] })
const root = join(import.meta.dirname, '..'), temp = mkdtempSync(join(TEMP, PREFIX))
for (const d of ['local', 'home']) mkdirSync(join(temp, d))
const r = spawnSync(process.execPath, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit', env: { ...process.env, TEMP, TMP: TEMP, LOCALAPPDATA: join(temp, 'local'), DSH_HOME: join(temp, 'home') } })
// 用完就清：不清的话每跑一次就在系统临时目录留一个文件夹
remove(temp)
process.exit(r.status ?? 1)
