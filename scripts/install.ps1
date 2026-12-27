# 一键安装：让 DSH 直接读这个文件夹。双击「一键安装.cmd」就是跑它。
# 只用装一次。以后不管谁改了这个文件夹里的插件，完全退出 DSH 再打开就是新版。
# 文件夹移动、改名以后，再跑一次就会接上新位置。
param([string]$Cli = '', [string]$DshHome = '')
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$plugin = [IO.Path]::GetFullPath((Split-Path $PSScriptRoot -Parent)).TrimEnd('\')

function Read-Json([string]$path) { [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json }
function Stop-Here([string]$why, [string]$todo) {
  Write-Host ''
  Write-Host "没有装上：$why" -ForegroundColor Red
  if ($todo) { Write-Host "怎么办：$todo" }
  exit 1
}
function Get-LinkPath([string]$file, [string]$link) {
  if ($link -match '^(link|file):(.+)$') {
    $path = $Matches[2]
    if (-not [IO.Path]::IsPathRooted($path)) { $path = Join-Path (Split-Path $file -Parent) $path }
    return [IO.Path]::GetFullPath($path).TrimEnd('\')
  }
  return ''
}
function Get-Linked([string]$file) { Get-LinkPath $file (Read-Json $file).dependencies.'tercet-dsh' }
# 同一个插件、包名不一样的那几份（改过名）：两份一起装着会打架，要先去掉。
# 认法：它指着的文件夹里，package.json 的 keywords 有 three-column；文件夹已经不在了的，看它原来是不是和这一份放在一起
function Get-Renamed([string]$file) {
  $all = (Read-Json $file).dependencies
  if (-not $all) { return }
  foreach ($one in $all.PSObject.Properties) {
    if ($one.Name -eq 'tercet-dsh') { continue }
    $path = Get-LinkPath $file ([string]$one.Value)
    if (-not $path) { continue }
    $card = [IO.Path]::Combine($path, 'package.json') # 不用 Join-Path：别的插件在一个现在不在的盘上时它会报错
    $ours = if ([IO.File]::Exists($card)) { try { @((Read-Json $card).keywords) -contains 'three-column' } catch { $false } } else { [IO.Path]::GetDirectoryName($path) -eq [IO.Path]::GetDirectoryName($plugin) }
    if ($ours) { [pscustomobject]@{ Name = $one.Name; Path = $path } }
  }
}

Write-Host '三栏插件 一键安装'
Write-Host "插件位置：$plugin"

# 1. 这个文件夹里的插件是完整的
foreach ($need in 'package.json', 'client.js', 'cordis.patch.yml', 'lib\index.js', 'presets\coordinator.patch.yml', 'presets\worker.patch.yml', 'presets\kid.patch.yml') {
  if (-not (Test-Path -LiteralPath (Join-Path $plugin $need))) { Stop-Here "插件文件夹不完整，少了 $need" '把整个「三栏插件」文件夹重新拷一份过来。' }
}
$version = (Read-Json (Join-Path $plugin 'package.json')).version

# 2. 找到 DSH
if (-not $Cli) {
  $places = @()
  foreach ($key in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*') {
    $places += Get-ItemProperty $key -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } | ForEach-Object { $_.InstallLocation }
  }
  $places += Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
  $Cli = $places | ForEach-Object { Join-Path $_ 'resources\runtime\cli\bin\dsh.cmd' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $Cli -or -not (Test-Path -LiteralPath $Cli)) { Stop-Here '这台电脑上没找到 DeepSeek Harness 桌面版' '先装好 DSH，打开一次，完全退出，再双击一次「一键安装」。' }
$app = [IO.Path]::GetFullPath((Join-Path (Split-Path $Cli -Parent) '..\..\..\..')).TrimEnd('\')

# 3. DSH 要先退干净：它开着的时候改它的插件清单，可能被它写回去
if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($app + '\', [StringComparison]::OrdinalIgnoreCase) }) {
  Stop-Here 'DSH 还开着' '在屏幕右下角的托盘里右键 DSH 图标，选退出（只关窗口不算），再双击一次「一键安装」。'
}

# 4. DSH 的数据目录
if (-not $DshHome) { $DshHome = $env:DSH_HOME }
if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$env:DSH_HOME = $DshHome
foreach ($p in 'npm_config', 'pnpm_config') { [Environment]::SetEnvironmentVariable("${p}_update_notifier", 'false') }
$file = Join-Path $DshHome 'profiles\desktop\package.json'
if (-not (Test-Path -LiteralPath $file)) { Stop-Here 'DSH 还没有打开过，它的配置还没建好' '打开一次 DSH，等界面出来，完全退出，再双击一次「一键安装」。' }

# DSH 自带的安装工具要求缓存位置和上次一致，不一致就拒绝装：沿用上次的
$modules = Join-Path $DshHome 'profiles\desktop\node_modules\.modules.yaml'
if ((Test-Path -LiteralPath $modules) -and [IO.File]::ReadAllText($modules, [Text.Encoding]::UTF8) -match '"?storeDir"?\s*:\s*"?([^"\r\n,]+)') {
  $store = $Matches[1].Trim().Replace('\\', '\') -replace '[\\/]v\d+$', ''
  foreach ($p in 'npm_config', 'pnpm_config') { [Environment]::SetEnvironmentVariable("${p}_store_dir", $store) }
}

# 5. 登记：用 DSH 自己的安装命令，不复制任何文件
$renamed = @(Get-Renamed $file)
$before = Get-Linked $file
if (-not $before -and $renamed.Count) { $before = $renamed[0].Path }
if ($before -ne $plugin -or $renamed.Count) {
  $drop = @($renamed | ForEach-Object { $_.Name })
  if ((Read-Json $file).dependencies.'tercet-dsh') { $drop += 'tercet-dsh' }
  if ($drop.Count) {
    Write-Host "换掉原来装的那份（$before）……"
    foreach ($name in $drop) {
      & $Cli plugin --profile desktop remove $name | Out-Host
      if ($LASTEXITCODE -ne 0) { Stop-Here 'DSH 没能去掉原来那份' '把上面的提示发给帮你改插件的人。' }
    }
  }
  & $Cli plugin --profile desktop add $plugin | Out-Host
  if ($LASTEXITCODE -ne 0 -or (Get-Linked $file) -ne $plugin) {
    if ($before -and (Test-Path -LiteralPath $before)) { & $Cli plugin --profile desktop add $before | Out-Host; Write-Host '已经换回原来那份，DSH 照常能用。' }
    Stop-Here 'DSH 没能装上这个文件夹里的插件' '把上面的提示发给帮你改插件的人。'
  }
}
if (@((Read-Json $file).dsh.profile.bundles) -notcontains 'tercet-dsh') { Stop-Here '插件登记了，但没有启用' '打开 DSH 的「插件」页，把「Tercet」的开关打开。' }

# 6. 提醒：git 是分支要用的
$git = ''
try { $git = [string](& git --version) } catch { }
$enough = $git -match '(\d+)\.(\d+)' -and ([int]$Matches[1] -gt 2 -or ([int]$Matches[1] -eq 2 -and [int]$Matches[2] -ge 43))

Write-Host ''
if ($before -eq $plugin) { Write-Host "早就装好了，DSH 读的就是这个文件夹（版本 $version）。" -ForegroundColor Green }
else { Write-Host "装好了（版本 $version）。打开 DSH，左栏「插件」下面会多一个「项目」。" -ForegroundColor Green }
Write-Host '以后这个文件夹里的插件有改动，完全退出 DSH 再打开就是新版，不用再装。'
Write-Host '这个文件夹不要删；移动或改名以后，再双击一次「一键安装」。'
if (-not $enough) { Write-Host '还差一样：git 2.43 或更新（分支要用）。到 https://git-scm.com/download/win 下载，一路下一步，装完再打开 DSH。' -ForegroundColor Yellow }
if ($before -and $before -ne $plugin -and (Test-Path -LiteralPath $before)) { Write-Host "原来那份（$before）已经用不到了，想清理的话可以自己删。" }
exit 0
