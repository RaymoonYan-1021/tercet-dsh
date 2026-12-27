/** 几个帮手共用一份副本、改到同一个文件：读到时知道别人改过；改完把别人改好的弄没了当场知道；都做完时分支知道该重点看哪几个。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changedLines } from './kid-files.js'
import { ThreadsService } from './service.js'
import { fakeHost } from './testing/fake-host.js'
import type { ThreadsConfig } from './types.js'

const config: ThreadsConfig = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'high', budgetTokens: 1000, maxRunning: 3, downloadsDir: '', isolation: false }
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tercet-dsh-kid-files-')); mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src', 'a.txt'), 'color = red\r\nsize = small\r\nfont = plain\r\n') })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const textOf = (m: any): string => (m?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('')

async function rig() {
  const h = fakeHost(root), agents = new Map<string, any>(), at = (name = 'a.txt') => join(root, 'src', name)
  const agent = (id: string, header: object) => { const a = { id, ctx: {}, status: 'running', session: { id, header } }; agents.set(id, a); return a }
  const branch = agent('sb', { origin: 'subagent', parentSession: 'coord' })
  const s = new ThreadsService({ ...h.ctx, agents: { get: (id: string) => agents.get(id), list: () => agents.values() }, subagents: { ...h.ctx.subagents, namesOf: (a: any) => ({ self: 'branch-1/' + a.id }) } } as never, config, h.projects, h.threads)
  await h.projects.put('p', { id: 'p', name: 'n', liveFolder: root + '-live', workRepo: root, coordinatorSessionId: 'coord', maxRunning: 3 })
  await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '样式', sessionId: 'sb', status: 'working', goal: 'g', writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0, worktreePath: root })
  for (const id of ['one', 'two']) agent(id, { origin: 'subagent', parentSession: 'sb' })
  const after = (who: string, name: string, args: object, result: object = {}) => textOf(s.kidFiles.after({ name, arguments: args, agent: agents.get(who) }, result))
  /** 真的把文件改掉，再报给插件，和 DSH 的先后一样 */
  const edit = (who: string, old_string: string, new_string: string, name = 'a.txt') => { writeFileSync(at(name), readFileSync(at(name), 'utf8').replace(old_string, new_string)); return after(who, 'edit', { file_path: at(name), old_string, new_string }) }
  const gone = (...ids: string[]) => { for (const id of ids) agents.delete(id) }
  return { s, h, after, edit, gone, at, branch, t: () => h.threads.get('t'), read: (who: string, name = 'a.txt') => after(who, 'read', { file_path: at(name) }) }
}

describe('改到同一个文件', () => {
  it('读到别人刚改过的：说是谁、改了几次，说一次；它又改了才再说。自己改的、没人改过的、读错的不说', async () => {
    const x = await rig(); expect(x.read('two')).toBe('')
    expect(x.edit('one', 'color = red', 'color = navy')).toBe(''); expect(x.read('one')).toBe('')
    const said = x.read('two'); for (const w of ['不是用户说的', '「src/a.txt」', 'branch-1/one 改了 1 次', '别去掉', '由派你的分支来定']) expect(said).toContain(w)
    expect(x.read('two')).toBe(''); x.edit('one', 'size = small', 'size = large'); expect(x.read('two')).toContain('改了 2 次')
    expect(x.after('two', 'read', { file_path: x.at() }, { isError: true })).toBe(''); expect(x.read('sb')).toContain('等它们做完再改')
  })

  it('改完把别人改好的弄没了：当场说是谁的哪一行；各改各的、只挪缩进、改自己先前那一行的都不说', async () => {
    const x = await rig(); x.edit('one', 'color = red', 'color = navy')
    expect(x.edit('two', 'size = small', 'size = large')).toBe(''); expect(x.edit('two', 'color = navy', '  color = navy')).toBe(''); expect(x.edit('two', 'size = large', 'size = huge')).toBe('')
    const said = x.edit('two', 'color = navy', 'color = red'); expect(said).toContain('branch-1/one 改的「color = navy」'); expect(said).toContain('加回去'); expect(said).not.toContain('size')
    // 一段里带着旁边没动的行：旁边那行后来被别人改了，不算弄没了它改的
    x.edit('one', 'font = plain\r\n', 'font = plain\r\nweight = bold\r\n'); expect(x.edit('two', 'font = plain', 'font = serif')).toBe('')
  })

  it('都做完了：告诉分支哪几个文件被不止一个人改过、谁的哪一行没了；补回来的不算；还有在做的先不说；说过就清', async () => {
    const x = await rig(); writeFileSync(x.at('b.txt'), 'alpha one\nbeta two\n'); writeFileSync(x.at('c.txt'), 'only mine\n')
    x.edit('one', 'color = red', 'color = navy'); x.edit('two', 'color = navy', 'color = pink'); x.edit('one', 'alpha one', 'alpha first', 'b.txt'); x.edit('two', 'beta two', 'beta second', 'b.txt'); x.edit('one', 'only mine', 'still mine', 'c.txt')
    expect(x.s.kidFiles.wrap(x.t())).toBe(''); x.gone('one', 'two'); const said = x.s.kidFiles.wrap(x.t())
    expect(said).toContain('有 2 个文件'); expect(said).toMatch(/「src\/a\.txt」：branch-1\/one、branch-1\/two 改过；现在不在了的：branch-1\/one 改的「color = navy」/); expect(said).toMatch(/「src\/b\.txt」：branch-1\/one、branch-1\/two 改过$/m); expect(said).not.toContain('c.txt')
    expect(x.s.kidFiles.wrap(x.t())).toBe('')
  })

  it('被命令改没的，没人报，收尾时一样看得出来；补回来的不提', async () => {
    const x = await rig(); x.edit('one', 'color = red', 'color = navy'); x.edit('one', 'size = small', 'size = large')
    writeFileSync(x.at(), readFileSync(x.at(), 'utf8').replace('color = navy', 'color = red')); x.gone('one', 'two')
    const said = x.s.kidFiles.wrap(x.t()); expect(said).toContain('「color = navy」'); expect(said).not.toContain('size = large')
    const y = await rig(); y.edit('one', 'font = plain', 'font = serif'); y.edit('two', 'font = serif', 'font = mono'); y.edit('two', 'font = mono', 'font = serif'); y.gone('one', 'two'); expect(y.s.kidFiles.wrap(y.t())).not.toContain('不在了的')
  })

  it('不归它管的：没派帮手时分支自己改、副本外的、程序里套着叫的、普通对话；分支闲下来就清', async () => {
    const x = await rig(); expect(x.after('one', 'edit', { file_path: join(root, '..', 'x.txt'), old_string: 'a', new_string: 'b' })).toBe('')
    expect(textOf(x.s.kidFiles.after({ name: 'edit', arguments: { file_path: x.at() }, agent: { id: 'chat', session: { id: 'chat', header: {} } } as never }, {}))).toBe('')
    x.edit('one', 'color = red', 'color = navy'); x.s.kidFiles.settle(x.branch as never); expect(x.read('two')).toBe('')
    x.gone('one', 'two'); x.edit('sb', 'size = small', 'size = large'); expect(x.s.kidFiles.wrap(x.t())).toBe('')
  })

  it('真正改成了的是哪几行：只换几个字的补成整行，带着的旁边几行、括号标点不算', () => {
    expect(changedLines('const a = 1\nconst b = 3\n}', 'b = 2', 'b = 3')).toEqual(['const b = 3']); expect(changedLines('one line\ntwo NEW\n});', 'one line\ntwo\n', 'one line\ntwo NEW\n')).toEqual(['two NEW']); expect(changedLines('gone', 'x', '')).toEqual([])
  })
})
