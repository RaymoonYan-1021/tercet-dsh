/** 「一键安装」和「改了没编译 / 有新版等重启」的提醒。安装命令用一个假的 dsh.cmd 顶着，只看脚本自己的判断。 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runningFingerprint, sourceFingerprint, staleBuild, updateNotice } from './built.js'

const temp = mkdtempSync(join(tmpdir(), '安装 测试-')), root = join(import.meta.dirname, '..')
afterAll(() => rmSync(temp, { recursive: true, force: true }))
const plugin = (dir: string) => {
  for (const d of ['lib', 'src', 'presets', 'scripts']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tercet-dsh', version: '9.9.9', description: '中文' }))
  for (const f of ['lib/index.js', 'client.js', 'cordis.patch.yml', 'presets/coordinator.patch.yml', 'presets/worker.patch.yml', 'presets/kid.patch.yml', 'src/index.ts']) writeFileSync(join(dir, f), 'v1\n')
  copyFileSync(join(root, 'scripts', 'install.ps1'), join(dir, 'scripts', 'install.ps1'))
  return dir
}
/** 假的 DSH：plugin --profile desktop add|remove 会照样改配置档；FAIL_ADD 里的路径装不上。 */
const fakeDsh = (name: string) => {
  const bin = join(temp, name, 'resources', 'runtime', 'cli', 'bin'); mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'fake.cjs'), `const fs=require('fs'),path=require('path');const [, , , , , op, what]=process.argv;const f=path.join(process.env.DSH_HOME,'profiles','desktop','package.json');const j=JSON.parse(fs.readFileSync(f,'utf8'));fs.appendFileSync(path.join(process.env.DSH_HOME,'calls.txt'),op+' '+what+'\\n');fs.writeFileSync(path.join(process.env.DSH_HOME,'store.txt'),process.env.pnpm_config_store_dir||'');
if(op==='remove'){delete j.dependencies[what];j.dsh.profile.bundles=j.dsh.profile.bundles.filter(b=>b!==what)}
if(op==='add'){if(process.env.FAIL_ADD&&what.includes(process.env.FAIL_ADD)){console.error('ERR');process.exit(1)}j.dependencies['tercet-dsh']='link:'+what.split(path.sep).join('/');j.dsh.profile.bundles.push('tercet-dsh')}
fs.writeFileSync(f,JSON.stringify(j))`)
  writeFileSync(join(bin, 'dsh.cmd'), `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`)
  return join(bin, 'dsh.cmd')
}
const home = (name: string, link?: string) => {
  const h = join(temp, name), d = join(h, 'profiles', 'desktop'); mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@local/别的', ...link ? ['tercet-dsh'] : []] } }, dependencies: { '@local/别的': 'link:X:/y', ...link ? { 'tercet-dsh': 'link:' + link.replace(/\\/g, '/') } : {} } }))
  return h
}
const install = (dir: string, cli: string, h: string, env: Record<string, string> = {}) => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '${join(dir, 'scripts', 'install.ps1')}' -Cli '${cli}' -DshHome '${h}'; exit $LASTEXITCODE`], { encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: r.status, out: r.stdout + r.stderr }
}
const profile = (h: string) => JSON.parse(readFileSync(join(h, 'profiles', 'desktop', 'package.json'), 'utf8'))
const calls = (h: string) => { try { return readFileSync(join(h, 'calls.txt'), 'utf8').trim().split('\n').map(l => l.split(' ')[0]) } catch { return [] } }

// 这一组要连起 PowerShell、cmd、node 三层真进程；别的测试并排跑、机器很忙时偶尔有一层起不来，所以只这一组允许再试一次
describe.skipIf(process.platform !== 'win32')('一键安装', { retry: 1 }, () => {
  it('新电脑：登记成直接读这个文件夹；再跑一次什么都不做；别的插件不受影响', () => {
    const dir = plugin(join(temp, '三栏 插件', 'tercet-dsh')), cli = fakeDsh('dsh1'), h = home('h1')
    const first = install(dir, cli, h)
    expect(first.out).toContain('装好了（版本 9.9.9）'); expect(first.code).toBe(0)
    expect(profile(h).dependencies).toEqual({ '@local/别的': 'link:X:/y', 'tercet-dsh': 'link:' + dir.replace(/\\/g, '/') })
    const again = install(dir, cli, h)
    expect(again.out).toContain('早就装好了'); expect(again.code).toBe(0); expect(calls(h)).toEqual(['add'])
  }, 60_000)
  it('原来装在别处、或文件夹搬了家：换成这里；装不上就换回原来那份', () => {
    const old = plugin(join(temp, 'old')), dir = plugin(join(temp, 'new')), cli = fakeDsh('dsh2')
    const h = home('h2', old), modules = join(h, 'profiles', 'desktop', 'node_modules'); mkdirSync(modules)
    writeFileSync(join(modules, '.modules.yaml'), JSON.stringify({ layoutVersion: 5, storeDir: 'E:\\.pnpm-store\\v11', virtualStoreDir: '.pnpm' }, null, 2))
    const moved = install(dir, cli, h)
    expect(readFileSync(join(h, 'store.txt'), 'utf8')).toBe('E:\\.pnpm-store') // 缓存位置沿用上次的，不然 DSH 的安装工具会拒绝
    expect(moved.code).toBe(0); expect(moved.out).toContain('已经用不到了'); expect(calls(h)).toEqual(['remove', 'add'])
    expect(profile(h).dsh.profile.bundles).toEqual(['@local/别的', 'tercet-dsh'])
    const h3 = home('h3', old), failed = install(dir, cli, h3, { FAIL_ADD: join(temp, 'new') })
    expect(failed.code).toBe(1); expect(failed.out).toContain('已经换回原来那份'); expect(profile(h3).dependencies['tercet-dsh']).toBe('link:' + old.replace(/\\/g, '/'))
  }, 60_000)
  it('同一个插件换过名字：认得出改名之前那份（文件夹还在、已经删了都算），先卸掉再装；别的插件不动', () => {
    for (const gone of [false, true]) {
      const box = join(temp, 'renamed' + gone), dir = plugin(join(box, 'tercet-dsh')), old = plugin(join(box, 'before')), other = plugin(join(temp, 'other' + gone, 'x')), cli = fakeDsh('dsh6' + gone), h = home('h6' + gone), f = join(h, 'profiles', 'desktop', 'package.json')
      writeFileSync(join(old, 'package.json'), JSON.stringify({ name: 'before', keywords: ['three-column'] })); writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', keywords: ['x'] }))
      const link = (p: string) => 'link:' + p.replace(/\\/g, '/'), j = profile(h); j.dependencies.before = link(old); j.dependencies.other = link(other); j.dsh.profile.bundles.push('before', 'other'); writeFileSync(f, JSON.stringify(j)); if (gone) rmSync(old, { recursive: true })
      expect(install(dir, cli, h).code).toBe(0); expect(calls(h)).toEqual(['remove', 'add'])
      expect(profile(h).dependencies).toEqual({ '@local/别的': 'link:X:/y', other: link(other), 'tercet-dsh': link(dir) }); expect(profile(h).dsh.profile.bundles).toEqual(['@local/别的', 'other', 'tercet-dsh'])
    }
  }, 60_000)
  it('没装 DSH、没打开过 DSH、文件夹不完整：都说清楚怎么办，什么都不改', () => {
    const dir = plugin(join(temp, 'p4')), cli = fakeDsh('dsh4')
    expect(install(dir, join(temp, 'nowhere', 'dsh.cmd'), home('h4'))).toMatchObject({ code: 1, out: expect.stringContaining('没找到 DeepSeek Harness') })
    expect(install(dir, cli, join(temp, 'empty'))).toMatchObject({ code: 1, out: expect.stringContaining('还没有打开过') })
    rmSync(join(dir, 'client.js')); const h = home('h5')
    expect(install(dir, cli, h)).toMatchObject({ code: 1, out: expect.stringContaining('少了 client.js') }); expect(calls(h)).toEqual([])
  }, 60_000)
})

describe('有没有生效', () => {
  it('改了 src 没编译、新版放好了还没重启，都会提醒；换行写法不同不算', () => {
    const dir = plugin(join(temp, 'built')), stamp = () => writeFileSync(join(dir, 'lib', 'built-from.json'), JSON.stringify({ src: sourceFingerprint(dir) }))
    expect(staleBuild(dir)).toBe('') // 没有记录：不乱报
    stamp(); const started = runningFingerprint(dir)
    expect(updateNotice(dir, started)).toBe('')
    writeFileSync(join(dir, 'src', 'index.ts'), 'v1\r\n'); expect(updateNotice(dir, started)).toBe('')
    writeFileSync(join(dir, 'src', 'index.test.ts'), 'x'); expect(updateNotice(dir, started)).toBe('')
    writeFileSync(join(dir, 'src', 'index.ts'), 'v2\n'); expect(updateNotice(dir, started)).toContain('还没编译')
    stamp(); writeFileSync(join(dir, 'lib', 'index.js'), 'v2\n'); expect(updateNotice(dir, started)).toContain('有新版了')
    expect(updateNotice(dir, runningFingerprint(dir))).toBe('')
  })
  it('仓库里的 lib 就是用现在的 src 编译的', () => { expect(staleBuild(root)).toBe('') })
})
