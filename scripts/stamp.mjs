// 编译完记下 src 的指纹：以后有人改了 src 却忘了编译，插件启动时一比就知道，会在「项目」页提醒
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sourceFingerprint } from '../lib/built.js'
const root = join(import.meta.dirname, '..')
writeFileSync(join(root, 'lib', 'built-from.json'), JSON.stringify({ src: sourceFingerprint(root) }) + '\n')
