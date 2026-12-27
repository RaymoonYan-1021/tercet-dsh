# 「关掉界面的门」「打开界面的门」双击以后说的话。门关没关只看插件文件夹里有没有 door-is-off 这个文件，这里只看、不改。
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$mark = Join-Path (Split-Path $PSScriptRoot -Parent) 'door-is-off'
if (Test-Path -LiteralPath $mark) {
  Write-Host '界面的门关掉了。' -ForegroundColor Green
  Write-Host '现在 DSH 和没装这道门时一样。DSH 要是正打不开、一片空白，完全退出（右下角托盘图标右键退出）再打开就好。'
  Write-Host '关着的时候，分支的命令有可能冒充你去点界面：先别让分支看来路不明的网页和文件。'
  Write-Host '要开回来，双击同一个文件夹里的「打开界面的门.cmd」。'
} else {
  Write-Host '界面的门开回来了。' -ForegroundColor Green
  Write-Host '关着的时候重开过 DSH 的，要再完全退出、打开一次，门才回来；没重开过的不用。'
  Write-Host '门现在是什么情况，看「项目」页右上角的「设置 / 自检」。'
}
