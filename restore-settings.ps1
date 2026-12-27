# 卸载后手动还原 tercet-dsh 改过的 DSH 设置。
# 用法：右键“使用 PowerShell 运行”，或在 PowerShell 里： powershell -ExecutionPolicy Bypass -File .\restore-settings.ps1
$ErrorActionPreference = 'Continue'
Write-Host 'tercet-dsh：卸载后把设置改回去' -ForegroundColor Cyan
Write-Host ''
Write-Host '最稳妥的做法：打开 DSH -> 左栏“项目” -> 右上角齿轮 -> 点“一键还原”。'
Write-Host '插件已经卸载、界面进不去时，手动改这四项：'
Write-Host '  1) 设置 -> 预设：新会话默认预设 改回 standard（只有用过 0.1 版才需要）'
Write-Host '  2) 设置 -> 通用：对方干活时按 Enter 改回“排队”'
Write-Host '  3) 插件：把 Change requests & worktrees 关掉（如果你原本没开）'
Write-Host '  4) 插件 -> 子智能体：“子智能体并行数量上限”点重置（如果你自己没改过它）'
Write-Host ''
Write-Host '你的项目文件不会被删；工作仓库默认在 %LOCALAPPDATA%\tercet-dsh-work，可以手动删。'