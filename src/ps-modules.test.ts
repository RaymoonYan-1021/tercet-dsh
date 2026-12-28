/** DSH 从 PowerShell 7 里启动时，系统自带的 powershell.exe 不能拿到 7 的模块：拿到了，写回的包解不开。 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { psEnv, psQuote, runConfined } from './git.js'
import { fakeHost } from './testing/fake-host.js'

let root = '', was: string | undefined
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tercet-dsh-ps-')); was = process.env.PSModulePath
  // 照 7 的写法：解压时给三个参数，5.1 用的 .NET 里没有这一种
  const mod = join(root, 'mods', 'Microsoft.PowerShell.Archive'); mkdirSync(mod, { recursive: true })
  writeFileSync(join(mod, 'Microsoft.PowerShell.Archive.psm1'), "function Expand-Archive { param([string]$LiteralPath,[string]$DestinationPath,[switch]$Force) Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead($LiteralPath); try { [System.IO.Compression.ZipFileExtensions]::ExtractToDirectory($z,$DestinationPath,$true) } finally { $z.Dispose() } }\nExport-ModuleMember -Function Expand-Archive\n")
  writeFileSync(join(mod, 'Microsoft.PowerShell.Archive.psd1'), "@{ RootModule='Microsoft.PowerShell.Archive.psm1'; ModuleVersion='9.9.9'; GUID='11111111-2222-3333-4444-555555555555'; FunctionsToExport=@('Expand-Archive'); CmdletsToExport=@(); AliasesToExport=@() }\n")
  writeFileSync(join(root, 'a.txt'), 'hello'); execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -LiteralPath ${psQuote(join(root, 'a.txt'))} -DestinationPath ${psQuote(join(root, 'a.zip'))}`], { env: psEnv() })
  process.env.PSModulePath = join(root, 'mods') + ';' + join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
})
afterEach(() => { if (was === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = was; rmSync(root, { recursive: true, force: true }) })

describe('从 PowerShell 7 里启动的 DSH', () => {
  const argv = (): [string, ...string[]] => ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ${psQuote(join(root, 'a.zip'))} -DestinationPath ${psQuote(join(root, 'out'))} -Force; (Get-FileHash ${psQuote(join(root, 'out', 'a.txt'))}).Hash`]
  it('照原样传下去会解不开；插件起的两种都解得开，算得出指纹', async () => {
    const [program, ...args] = argv(), bad = spawnSync(program, args, { encoding: 'utf8' }); expect(bad.stderr).toContain('ExtractToDirectory'); expect(existsSync(join(root, 'out', 'a.txt'))).toBe(false)
    const h = fakeHost(root), r = await runConfined(h.ctx, { mode: 'danger-full-access', workspaceRoot: root }, root, argv()); expect(r.stdout.trim()).toMatch(/^[0-9A-F]{64}$/); expect(readFileSync(join(root, 'out', 'a.txt'), 'utf8')).toBe('hello')
    rmSync(join(root, 'out'), { recursive: true }); expect(spawnSync(program, args, { env: psEnv(), encoding: 'utf8' }).stdout.trim()).toBe(r.stdout.trim())
  }, 60_000)
  it('自己起 powershell.exe、不经过 runConfined 的地方，都用了这一份环境；新加一处要在这里归类', () => {
    const src = join(process.cwd(), 'src'), own = readdirSync(src).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).filter((f) => { const s = readFileSync(join(src, f), 'utf8'); return s.includes("'node:child_process'") && /'powershell\.exe'/.test(s) })
    // routes.ts 起 PowerShell 都走 runConfined，自己起的是别的程序
    expect(own).toEqual(['frames.ts', 'routes.ts', 'service.ts', 'setup.ts']); expect(own.filter(f => !readFileSync(join(src, f), 'utf8').includes('env: psEnv()'))).toEqual(['routes.ts'])
  })
})
