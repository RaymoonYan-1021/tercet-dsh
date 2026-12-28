// 跑测试：给一个临时的数据目录，绝不碰这台电脑上 DSH 真正的数据。后面可以跟 vitest 的参数
import { spawn, spawnSync } from 'node:child_process'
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
/**
 * GitHub 上完整的日志要登录才看得到，它自己又只列得出指得到某一行的报错：没过就把最后几十行也挂出来，谁都看得到原因。
 * 挂成“警告”：报错一次最多列 10 条，会被挤掉。一条太长会被它从后面截掉，最要紧的正好在最后：过了的不列，分几条挂。
 * 在自己电脑上照旧直接显示，什么都不多做。
 */
const GITHUB = process.env.GITHUB_ACTIONS === 'true'
let tail = ''
const child = spawn(process.execPath, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...process.argv.slice(2)], { cwd: root, stdio: GITHUB ? ['inherit', 'pipe', 'pipe'] : 'inherit', env: { ...process.env, TEMP, TMP: TEMP, LOCALAPPDATA: join(temp, 'local'), DSH_HOME: join(temp, 'home') } })
for (const out of [child.stdout, child.stderr]) out?.setEncoding('utf8').on('data', (text) => { process.stdout.write(text); tail = (tail + text).slice(-40_000) })
const code = await new Promise((done) => { child.on('error', (error) => { console.error(error); done(1) }); child.on('close', (status, signal) => { if (signal) tail += `\n测试进程被强行结束了：${signal}`; done(status ?? 1) }) })
/**
 * 题一道没挂，没接住的报错又全是测试工具自己那句“等回音超时”：算过。它给每份考题 60 秒回音，改不了；GitHub 的机器慢，
 * 一份考题连着跑 git 就可能超过，而那时每道题的结果都已经交上来了。别的没接住的报错（插件漏接的也在里面）照样算没过。
 */
function onlyImpatient(text) {
  const last = (pattern) => [...text.matchAll(pattern)].at(-1), files = last(/^\s*Test Files {2}.*$/gm)?.[0] ?? '', tests = last(/^\s*Tests {2}.*$/gm)?.[0] ?? ''
  const caught = Number(last(/Vitest caught (\d+) unhandled error/g)?.[1]), own = [...text.matchAll(/^\s*Error: \[vitest-worker\]: Timeout calling "onTaskUpdate"\s*$/gm)].length
  return caught > 0 && caught === own && / passed/.test(files) && / passed/.test(tests) && !/failed/.test(files + tests)
}
const said = tail.replace(/\x1b\[[0-9;]*m/g, ''), passed = !code || GITHUB && onlyImpatient(said)
if (code && passed) console.log('\n::notice title=题全过了::测试工具等回音超时了一次，不算没过')
if (!passed && GITHUB) {
  const lines = said.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('::') && !/^\s*✓/.test(line)).map(line => line.slice(0, 300)), parts = []
  // 从最后一行往前装，一条最多 3000 字节，最多 4 条
  for (let part = [], size = 0; lines.length || part.length;) {
    const line = lines.pop(), bytes = line === undefined ? 0 : Buffer.byteLength(line) + 1
    if (line === undefined || size + bytes > 3000) { parts.unshift(part); part = []; size = 0; if (line === undefined || parts.length === 4) break }
    part.unshift(line); size += bytes
  }
  parts.forEach((part, i) => { console.log(`\n::warning title=没过的原因（${i + 1}/${parts.length}）::${part.join('\n').replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`) })
}
// 用完就清：不清的话每跑一次就在系统临时目录留一个文件夹
remove(temp)
process.exitCode = passed ? 0 : code
