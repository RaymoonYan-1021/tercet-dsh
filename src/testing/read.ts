import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 读一个文件的内容；没有这个文件就是 undefined。
 * 真的 git、PowerShell、准备命令正写着它的那一下，Windows 会说“被占用”（EBUSY / EPERM）：那不是内容不对，等一下再读，最多等一秒。
 */
export function text(dir: string, name: string): string | undefined {
  for (let attempt = 0; ; attempt++) {
    try { return readFileSync(join(dir, name), 'utf8') } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ENOENT') return undefined
      if ((code !== 'EBUSY' && code !== 'EPERM') || attempt >= 40) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}
