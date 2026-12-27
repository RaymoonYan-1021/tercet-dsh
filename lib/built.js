/** 「改了代码但没编译」：DSH 读的是编译出来的 lib，只改 src 不会生效，还不会报错，所以要自己认出来。 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
/** 参与编译的源码（不含测试）的指纹；换行写法不同不算改动。 */
export function sourceFingerprint(root) {
    const hash = createHash('sha256');
    for (const name of readdirSync(join(root, 'src')).filter(n => n.endsWith('.ts') && !n.endsWith('.test.ts')).sort())
        hash.update(name + '\0' + readFileSync(join(root, 'src', name), 'utf8').replace(/\r\n/g, '\n') + '\0');
    return hash.digest('hex');
}
/** DSH 真正读的那些文件（编译结果、界面、提示词）的指纹：启动时记一份，后来变了就是有新版在等重启。 */
export function runningFingerprint(root) {
    const hash = createHash('sha256');
    const add = (path) => { try {
        hash.update(path + '\0' + readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n') + '\0');
    }
    catch {
        hash.update(path + '\0没有\0');
    } };
    for (const dir of ['lib', 'presets']) {
        let names = [];
        try {
            names = readdirSync(join(root, dir)).filter(n => /\.(js|yml)$/.test(n)).sort();
        }
        catch { /* 正在换文件 */ }
        for (const n of names)
            add(join(dir, n));
    }
    for (const f of ['client.js', 'cordis.patch.yml', 'package.json'])
        add(f);
    return hash.digest('hex');
}
/** 「项目」页顶上要不要提醒：改了没编译，或者新版已经放好、等重启。 */
export function updateNotice(root, atStart) {
    return staleBuild(root) || (runningFingerprint(root) === atStart ? '' : '插件有新版了，完全退出 DSH（右下角托盘图标右键退出）再打开就生效。');
}
/** src 比 lib 新时返回一句给人看的话；没有源码、没有记录、看不了，都当作没事。 */
export function staleBuild(root) {
    try {
        const stamp = join(root, 'lib', 'built-from.json');
        if (!existsSync(stamp) || !existsSync(join(root, 'src')))
            return '';
        return JSON.parse(readFileSync(stamp, 'utf8')).src === sourceFingerprint(root) ? '' : '插件的代码改过但还没编译，现在跑的还是上一版。让改它的人在插件文件夹里运行 pnpm run build，再重启 DSH。';
    }
    catch {
        return '';
    }
}
