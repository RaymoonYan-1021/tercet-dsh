/** 插件主体必须有的 DSH 服务，和少了会停掉哪块功能的服务。单独一个文件：看门的只引它，主体的文件坏了也不受牵连。 */
export const NEEDED = [
  'storageDomain', 'subprocess', 'sandbox', 'sandboxPolicy', 'agents', 'sessions', 'workspaceRegistry', 'tools', 'subagents',
]
export const OPTIONAL: Record<string, string> = {
  connection: '全部界面（项目页、右栏、按钮都连不上后台）', agentPresets: '讨论串和分支的开工', sessionController: '新开讨论串、恢复对话、改标题', systemPrompt: '项目指令、记忆和分支看板',
}
