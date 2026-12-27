/** “是不是原样再记”只认一字不差：哪些差别不算、哪些算。 */
import { describe, expect, it } from 'vitest'
import { sameWords } from './memory-bin.js'

describe('是不是同一句（sameWords）', () => {
  it('全角半角、大小写、连着的空格、头尾的句读和引号不算', () => {
    for (const [a, b] of [['端口是 3000。', '端口是  3000'], ['“导出要带表头”', '导出要带表头！'], ['用 TypeScript', '用 typescript'], ['金额保留２位小数', '金额保留2位小数'], ['（先备份再删除）', '先备份再删除']]) expect(sameWords(a, b), `${a} / ${b}`).toBe(true)
  })
  it('字不一样就不是：数字、多一个不、换了先后、少一个空格、结尾的 # 和 %', () => {
    for (const [a, b] of [['端口是 3000', '端口是 8080'], ['要带 BOM 头', '不要带 BOM 头'], ['白底黑字', '黑底白字'], ['端口是3000', '端口是 3000'], ['后端用 C', '后端用 C#'], ['折扣是 50', '折扣是 50%'], ['', ''], ['。', '！']]) expect(sameWords(a, b), `${a} / ${b}`).toBe(false)
  })
})
