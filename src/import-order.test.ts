/**
 * 先装哪个文件都行：工具那几个文件可以最先被读进来。
 * attach.ts 要是在一读进来的时候就去拉 service.ts（拉的是值，不只是类型），先读 tools-coordinator 就会绕一圈，
 * 撞上 routes.ts 里还没准备好的 PACKAGE_DIR（编译出来的 lib 里会报 Cannot access 'PACKAGE_DIR' before initialization）。
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const here = fileURLToPath(new URL('.', import.meta.url))

describe('先读哪个文件都行', () => {
  it('编译出来的每个文件，都能由 node 第一个读进来，DSH 真正读的那几个（package.json 的 exports）也在里面：互相引用的文件里，谁也不能在一读进来的时候就用别人还没准备好的东西', async () => {
    // 别的考题读的都是 src，装的先后和 DSH 不一样，那里读得进来不算数。lib 可能是旧的，所以照现在的 src 当场编一份
    const root = mkdtempSync(join(tmpdir(), 'tercet-dsh-load-'))
    try {
      mkdirSync(join(root, 'lib')); writeFileSync(join(root, 'package.json'), readFileSync(join(here, '..', 'package.json')))
      const files = readdirSync(here).filter(n => n.endsWith('.ts') && !n.endsWith('.test.ts')).map(n => n.replace(/\.ts$/, ''))
      for (const n of files) writeFileSync(join(root, 'lib', n + '.js'), ts.transpileModule(readFileSync(join(here, n + '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)
      const entries = Object.values((JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports).flatMap(x => /^\.\/lib\/([\w-]+)\.js$/.exec(String(x))?.[1] ?? [])
      expect(entries).toContain('index'); for (const e of entries) expect(files).toContain(e)
      /** 起一个 node，第一个就读它；读不进来的给出那句报错。 */
      const load = (n: string) => new Promise<string>((done) => {
        execFile(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(root, 'lib', n + '.js')).href)})`], { windowsHide: true }, (error, _out, said) => done(error ? n + '：' + (/^\w*Error: .*$/m.exec(said)?.[0] ?? (said.slice(0, 300) || error.message)) : ''))
      })
      const todo = [...files], failed: string[] = []
      await Promise.all(Array.from({ length: 4 }, async () => { for (let n = todo.shift(); n; n = todo.shift()) { const why = await load(n); if (why) failed.push(why) } }))
      expect(failed).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 240_000)

  it('attach.ts 从 service.ts 只拿类型；它一路拉进来的文件也都不拉 service.ts', () => {
    const imports = (file: string) => [...readFileSync(join(here, file), 'utf8').matchAll(/^import (type )?((?:(?! from )[\s\S])*?) from '\.\/([\w-]+)\.js'/gm)].map(m => ({ typeOnly: Boolean(m[1]), from: m[3] + '.ts' }))
    const seen = new Set<string>(), todo = ['attach.ts']
    while (todo.length) {
      const file = todo.pop()!
      if (seen.has(file)) continue
      seen.add(file)
      for (const i of imports(file)) if (!i.typeOnly) todo.push(i.from)
    }
    expect(imports('attach.ts').length).toBeGreaterThan(2) // 确实读到了它的 import
    expect([...seen].sort()).not.toContain('service.ts')
    expect([...seen].sort()).not.toContain('routes.ts')
  })
})
