import type { ThreadsService } from '../service.js'

/**
 * 工具说“已经摆出卡片请用户确认”时，替他点“办”，返回办完以后说给模型听的那句（工具自己多说的几行接在后面）；没摆卡片的原样返回。
 * 给考“办成以后怎么样”的考题用：没人点就办不成这一半，在 confirm-acts.test.ts 里考。
 */
const nodded = new Set<string>()
export async function nod(s: ThreadsService, told: string): Promise<string> {
  if (!told.includes('已经摆出卡片请用户确认')) return told
  const spots = [...[...s.projects.entries()].map(([, project]) => ({ project, t: undefined, x: project })), ...[...s.threads.entries()].map(([, t]) => ({ project: s.projects.get(t.projectId)!, t, x: t }))]
  const { card, spot } = spots.flatMap(spot => (spot.x.confirms ?? []).map(card => ({ card, spot }))).filter(x => !nodded.has(x.card.id)).sort((a, b) => a.card.at.localeCompare(b.card.at)).at(-1)!
  nodded.add(card.id) // 几个工具一起叫的，各点各的
  s.confirms.graceMs = 0
  const shown = [s.confirms.view(spot.project), ...spot.t ? [s.confirms.view(spot.project, spot.t)] : []].flatMap(v => v.open).find(c => c.id === card.id)!
  await s.confirms.click(card.id, shown.options[0].label, shown.look)
  const done = spots.flatMap(({ t, project }) => (t ? s.threads.get(t.id)?.confirmed : s.projects.get(project.id)?.confirmed) ?? []).find(d => d.id === card.id)
  return [done?.note?.replace(/^（插件提示，不是用户说的）/, '').replace(/^用户在卡片上点了“记下”。/, '') ?? '', ...told.split('\n').slice(1)].filter(Boolean).join('\n')
}
