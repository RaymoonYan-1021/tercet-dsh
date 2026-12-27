<#
  tercet-dsh 写回脚本（放在每个写回包的最上层）。
  只碰 manifest.json 里列出的文件；指纹用 git 的 blob 算法直接在脚本里算，不调用 git。
    -Mode Check   检查能不能写（不写任何东西），有冲突退出码 1
    -Mode Apply   先检查，再备份、写回、核对
    -Mode Undo    从备份还原
#>
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [Parameter(Mandatory = $true)][ValidateSet('Check', 'Apply', 'Undo')][string]$Mode
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$PackageDir = $PSScriptRoot
$ManifestPath = Join-Path $PackageDir 'manifest.json'
$FilesDir = Join-Path $PackageDir 'files'
$PackageName = Split-Path $PackageDir -Leaf
$BackupDir = Join-Path (Join-Path (Split-Path $PackageDir -Parent) 'tercet-dsh-backup') $PackageName

function Say([string]$text, [string]$color = '') {
  if ($color) { Write-Host $text -ForegroundColor $color } else { Write-Host $text }
}

function Get-BlobId([string]$path) {
  # SHA-1 of "blob <size>\0" + raw bytes, streamed (same as git hash-object --no-filters)
  $sha = [System.Security.Cryptography.SHA1]::Create()
  try {
    # 别的程序开着它也要读得到（Word 开着文档时只肯和“允许别人写”的一起用）
    $stream = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
    try {
      $header = [System.Text.Encoding]::ASCII.GetBytes("blob $($stream.Length)")
      $null = $sha.TransformBlock($header, 0, $header.Length, $null, 0)
      $zero = [byte[]]@(0)
      $null = $sha.TransformBlock($zero, 0, 1, $null, 0)
      $buffer = New-Object byte[] 262144  # 不用更大的：文件多时每个都要新开一块
      while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $null = $sha.TransformBlock($buffer, 0, $read, $null, 0)
      }
      $null = $sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
    } finally { $stream.Dispose() }
    return [System.BitConverter]::ToString($sha.Hash).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
}

function Test-SafeRelative([string]$rel) {
  if ([string]::IsNullOrEmpty($rel)) { return $false }
  if ($rel.Contains(':') -or $rel.Contains('\') -or $rel.StartsWith('/')) { return $false }
  $parts = $rel.Split('/')
  foreach ($p in $parts) { if ($p -eq '..' -or $p -eq '.' -or $p -eq '') { return $false } }
  if (@('.git', '.tercet-dsh', '.agents') -contains $parts[0].ToLowerInvariant()) { return $false }
  return $true
}

# 正被别的程序开着、写不进去的文件
function Test-Busy([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
  try { [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None).Dispose(); return $false }
  catch [System.UnauthorizedAccessException] { return $false }  # 只读文件，写的时候再说
  catch { return $true }
}

# 这个包真的写过哪些文件（写回前就已经一样的不算），撤销时只动这些
$AppliedList = Join-Path $BackupDir '.tercet-dsh-applied.txt'
function Save-Applied($paths) { [System.IO.File]::WriteAllLines($AppliedList, [string[]]@($paths | Select-Object -Unique)) }
function Read-Applied { if (Test-Path -LiteralPath $AppliedList) { Get-Content -LiteralPath $AppliedList -Encoding UTF8 | Where-Object { $_ } } }

# 连读都不让读的文件：指纹都算不了
function Test-Held([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
  try { [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete').Dispose(); return $false }
  catch [System.UnauthorizedAccessException] { return $false }
  catch { return $true }
}

function Fail([string]$message, [int]$code = 1) {
  Say "FAIL：$message" 'Red'
  exit $code
}

# ---------- 读 manifest、核对包本身 ----------
if (-not (Test-Path -LiteralPath $ManifestPath)) { Fail '包里没有 manifest.json' 2 }
if (-not (Test-Path -LiteralPath $Project -PathType Container)) { Fail "项目文件夹不存在：$Project" 2 }
$Project = (Resolve-Path -LiteralPath $Project).ProviderPath
$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$entries = @($manifest.files)
foreach ($e in $entries) {
  if (-not (Test-SafeRelative ([string]$e.path))) { Fail "整包拒绝：manifest 里有不安全的路径：$($e.path)" 2 }
  if (@('A', 'M', 'D') -notcontains [string]$e.type) { Fail "整包拒绝：未知的改动类型 $($e.type)" 2 }
}
$am = @($entries | Where-Object { $_.type -ne 'D' })

# files\ 下的文件必须正好是 A 和 M，指纹等于新指纹
$expected = @{}
foreach ($e in $am) { $expected[([string]$e.path).ToLowerInvariant()] = $e }
$present = @()
if (Test-Path -LiteralPath $FilesDir) {
  $root = (Resolve-Path -LiteralPath $FilesDir).ProviderPath
  $present = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force | ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') })
}
if ($present.Count -ne $am.Count) { Fail "整包拒绝：files 里有 $($present.Count) 个文件，manifest 要求 $($am.Count) 个（包坏了或被改过）" 2 }
foreach ($rel in $present) {
  $e = $expected[$rel.ToLowerInvariant()]
  if ($null -eq $e) { Fail "整包拒绝：files 里多了 $rel" 2 }
  $id = Get-BlobId (Join-Path $FilesDir ($rel.Replace('/', '\')))
  if ($id -ne [string]$e.newBlob) { Fail "整包拒绝：files 里的 $rel 指纹不对（包坏了或被改过）" 2 }
}

# 只改了大小写的名字，在 Windows 上是同一个文件：一删一加合成一条，当成改名
$OldName = @{}; $adds = @{}; $merged = @{}
foreach ($e in $entries) { if ($e.type -eq 'A') { $adds[([string]$e.path).ToLowerInvariant()] = $e } }
foreach ($d in @($entries | Where-Object { $_.type -eq 'D' })) {
  $key = ([string]$d.path).ToLowerInvariant(); $n = $adds[$key]
  if ($n) { $n.type = 'M'; $n | Add-Member -NotePropertyName oldBlob -NotePropertyValue ([string]$d.oldBlob) -Force; $OldName[[string]$n.path] = Split-Path ([string]$d.path) -Leaf; $merged[$key] = $true }
}
$entries = @($entries | Where-Object { -not ($_.type -eq 'D' -and $merged.ContainsKey(([string]$_.path).ToLowerInvariant())) })

function Target([object]$e) { return Join-Path $Project (([string]$e.path).Replace('/', '\')) }
function Source([object]$e) { return Join-Path $FilesDir (([string]$e.path).Replace('/', '\')) }
function Backup([object]$e) { return Join-Path $BackupDir (([string]$e.path).Replace('/', '\')) }

# 磁盘上这个名字的大小写是不是和 $path 一模一样
function Test-Name([string]$path) { return @(Get-ChildItem -LiteralPath (Split-Path $path -Parent) -Force | Where-Object { $_.Name -ceq (Split-Path $path -Leaf) }).Count -gt 0 }
function Set-Name([string]$path, [string]$leaf) {
  if (Test-Name (Join-Path (Split-Path $path -Parent) $leaf)) { return }
  $middle = "$leaf.tercet-dsh-tmp"
  Rename-Item -LiteralPath $path -NewName $middle
  Rename-Item -LiteralPath (Join-Path (Split-Path $path -Parent) $middle) -NewName $leaf
}

# 这个文件夹里的每个文件，都是这个包要删、而且没被人改过的（本来就空着的是你自己的，不动）
function Test-Emptied([string]$folder) {
  $root = $Project.TrimEnd('\').Length + 1
  $inside = @(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
  if ($inside.Count -eq 0) { return $false }
  foreach ($f in $inside) {
    $rel = $f.FullName.Substring($root).Replace('\', '/')
    $d = $entries | Where-Object { $_.type -eq 'D' -and [string]$_.path -ieq $rel } | Select-Object -First 1
    if (-not $d -or (Get-BlobId $f.FullName) -ne [string]$d.oldBlob) { return $false }
  }
  return $true
}

# 每个文件现在的状态：old / new / absent / other
function State([object]$e) {
  $t = Target $e
  if (Test-Path -LiteralPath $t -PathType Container) {  # 那里是个同名的文件夹
    if ($e.type -eq 'D') { return 'absent' }
    if ($e.type -eq 'A' -and (Test-Emptied $t)) { return 'absent' }  # 里面的文件这个包都要删掉，删完就空了
    return 'other'
  }
  if (-not (Test-Path -LiteralPath $t -PathType Leaf)) { return 'absent' }
  $id = Get-BlobId $t
  if ($OldName.ContainsKey([string]$e.path)) {
    $named = Test-Name $t
    if ($named -and $id -eq [string]$e.newBlob) { return 'new' }
    if ($id -eq [string]$e.oldBlob) { return 'old' }  # 名字早就是新的、内容还是旧的，也照样能写
    return 'other'
  }
  if ($e.type -ne 'D' -and $id -eq [string]$e.newBlob) { return 'new' }
  if ($e.type -ne 'A' -and $id -eq [string]$e.oldBlob) { return 'old' }
  return 'other'
}

# 这一条已经是写回后的样子了
function Test-Done([object]$e, [string]$s = (State $e)) { return ($e.type -eq 'D' -and $s -eq 'absent') -or ($e.type -ne 'D' -and $s -eq 'new') }

# 先写成旁边的临时文件再换过去：写到一半断电，也不会留下半个文件
function Put-File([string]$from, [string]$to) {
  $half = "$to.tercet-dsh-half"
  try { Copy-Item -LiteralPath $from -Destination $half -Force; Move-Item -LiteralPath $half -Destination $to -Force }
  finally { if (Test-Path -LiteralPath $half) { Remove-Item -LiteralPath $half -Force } }
}

# 把一条放回写回前的样子
function Restore-One([object]$e) {
  $t = Target $e
  if ($e.type -eq 'A') { if (Test-Path -LiteralPath $t -PathType Leaf) { Remove-Item -LiteralPath $t -Force }; return }
  # 原来是文件、写回后成了文件夹：里面已经没有文件了才拿掉
  if ((Test-Path -LiteralPath $t -PathType Container) -and @(Get-ChildItem -LiteralPath $t -Recurse -File -Force).Count -eq 0) { Remove-Item -LiteralPath $t -Recurse -Force }
  if (Test-Path -LiteralPath $t -PathType Container) { throw "$($e.path) 现在是文件夹，里面还有别的文件" }
  $null = New-Item -ItemType Directory -Force -Path (Split-Path $t -Parent)
  Put-File (Backup $e) $t
  if ($OldName.ContainsKey([string]$e.path)) { Set-Name $t $OldName[[string]$e.path] }
}

function Run-Check {
  Stop-IfBusy @($entries | Where-Object { Test-Held (Target $_) } | ForEach-Object { [string]$_.path })
  $conflicts = @(); $done = 0; $todo = @()
  foreach ($e in $entries) {
    $s = State $e
    if (-not (Test-Done $e $s)) { $todo += $e }
    switch ([string]$e.type) {
      'A' { if ($s -eq 'new') { $done++ } elseif ($s -ne 'absent') { $conflicts += "$($e.path)（要新增，但已经有这个文件且内容不同）" } }
      'M' { if ($s -eq 'new') { $done++ } elseif ($s -ne 'old') { $conflicts += "$($e.path)（要修改，但现在的内容和分支开工时不一样$(if ($s -eq 'absent') { '：文件不在' })）" } }
      'D' { if ($s -eq 'absent') { $done++ } elseif ($s -ne 'old') { $conflicts += "$($e.path)（要删除，但内容已经被改过）" } }
    }
  }
  $a = @($entries | Where-Object { $_.type -eq 'A' }).Count
  $m = @($entries | Where-Object { $_.type -eq 'M' }).Count
  $d = @($entries | Where-Object { $_.type -eq 'D' })
  Say "包：$PackageName（分支 $($manifest.thread)）"
  Say "统计：新增 $a 个，修改 $m 个，删除 $($d.Count) 个；其中已经写过 $done 个"
  if ($d.Count -gt 0) {
    Say '要删除的文件：'
    foreach ($e in $d) { Say "  - $($e.path)" }
  }
  $busy = @($todo | Where-Object { Test-Busy (Target $_) } | ForEach-Object { [string]$_.path })
  return [pscustomobject]@{ Conflicts = $conflicts; Done = $done; Busy = $busy; Todo = $todo }
}

function Stop-IfBusy($busy) {
  if ($busy.Count -eq 0) { return }
  Say '这些文件正被别的程序开着（例如 Word），什么都没写。关掉它们再试一次：' 'Yellow'
  foreach ($b in $busy) { Say "  - $b" 'Yellow' }
  exit 3
}

if ($Mode -eq 'Check') {
  $r = Run-Check
  if ($r.Conflicts.Count -gt 0) {
    Say '有冲突，整包不写：' 'Yellow'
    foreach ($c in $r.Conflicts) { Say "  - $c" 'Yellow' }
    exit 1
  }
  Stop-IfBusy $r.Busy
  Say 'CHECK OK：可以写回（运行同一条命令，把 -Mode Check 换成 -Mode Apply）' 'Green'
  exit 0
}

if ($Mode -eq 'Apply') {
  $r = Run-Check
  if ($r.Conflicts.Count -gt 0) {
    Say '有冲突，整包不写：' 'Yellow'
    foreach ($c in $r.Conflicts) { Say "  - $c" 'Yellow' }
    exit 1
  }
  Stop-IfBusy $r.Busy
  if ($r.Done -eq $entries.Count) {
    # 本来就是这个样子，不是这次写的：记一份空的，撤销时才不会把你自己的文件删掉
    if (-not (Test-Path -LiteralPath $BackupDir)) { $null = New-Item -ItemType Directory -Force -Path $BackupDir; Save-Applied @() }
    Say 'PASS：全部已经写过，什么都没动' 'Green'; exit 0
  }
  $plan = @($r.Todo)
  $hadList = Test-Path -LiteralPath $AppliedList
  $before = @(Read-Applied)
  $touched = @()
  try {
    foreach ($e in $plan) {
      $t = Target $e; $b = Backup $e
      if ($e.type -ne 'A' -and (Test-Path -LiteralPath $t -PathType Leaf) -and -not (Test-Path -LiteralPath $b)) {
        $null = New-Item -ItemType Directory -Force -Path (Split-Path $b -Parent)
        Copy-Item -LiteralPath $t -Destination $b
      }
    }
    # 动手之前就记下要写哪些：写到一半断电、被关掉，以后照样能整个撤销
    $null = New-Item -ItemType Directory -Force -Path $BackupDir
    Save-Applied (@($before) + @($plan | ForEach-Object { [string]$_.path }))
    # 先删后写：同一个名字从文件变成文件夹时才写得进去
    foreach ($e in @($plan | Where-Object { $_.type -eq 'D' })) { $touched += $e; Remove-Item -LiteralPath (Target $e) -Force }
    foreach ($e in @($plan | Where-Object { $_.type -ne 'D' })) {
      $t = Target $e
      $null = New-Item -ItemType Directory -Force -Path (Split-Path $t -Parent)
      $touched += $e
      if ((Test-Path -LiteralPath $t -PathType Container) -and @(Get-ChildItem -LiteralPath $t -Recurse -File -Force).Count -eq 0) { Remove-Item -LiteralPath $t -Recurse -Force }
      Put-File (Source $e) $t
      if ($OldName.ContainsKey([string]$e.path)) { Set-Name $t (Split-Path $t -Leaf) }
    }
  } catch {
    Say "FAIL：写到一半出错：$($_.Exception.Message)" 'Red'
    # 不留半套：这一次动过的全部放回去，后动的先放
    $stuck = @()
    [array]::Reverse($touched)
    foreach ($e in $touched) { try { Restore-One $e } catch { $stuck += [string]$e.path } }
    if ($stuck.Count -eq 0) {
      if ($hadList) { Save-Applied $before } elseif (Test-Path -LiteralPath $AppliedList) { Remove-Item -LiteralPath $AppliedList -Force }
      Say '这次动过的文件已经全部放回原样，项目没有变。解决上面的问题后再试一次。' 'Yellow'; exit 3
    }
    Say "这些文件没能放回去，原来的内容在备份里（$BackupDir）：" 'Red'
    foreach ($s in $stuck) { Say "  - $s" 'Red' }
    exit 1
  }
  $bad = @($entries | Where-Object { -not (Test-Done $_) })
  if ($bad.Count -gt 0) { Say 'FAIL：写回后核对不一致：' 'Red'; foreach ($e in $bad) { Say "  - $($e.path)" 'Red' }; exit 1 }
  Say "WRITEBACK OK / PASS：写回完成并核对通过（改了 $($plan.Count) 处，原文件备份在 $BackupDir）" 'Green'
  exit 0
}

if ($Mode -eq 'Undo') {
  # 旧版脚本写回的没有这份记录：照旧，整包都算写过
  if (Test-Path -LiteralPath $AppliedList) { $applied = @(Read-Applied); $entries = @($entries | Where-Object { $applied -ccontains [string]$_.path }) }
  Stop-IfBusy @($entries | Where-Object { Test-Busy (Target $_) } | ForEach-Object { [string]$_.path })
  foreach ($e in $entries) {
    $s = State $e
    $atOld = ($e.type -eq 'A' -and $s -eq 'absent') -or ($e.type -ne 'A' -and $s -eq 'old')
    if ($s -ne 'new' -and -not ($e.type -eq 'D' -and $s -eq 'absent') -and -not $atOld) {
      Fail "整包拒绝撤销：$($e.path) 被改过（既不是写回后的样子，也不是原来的样子），什么都没动"
    }
    $t = Target $e
    if ($e.type -eq 'D' -and (Test-Path -LiteralPath $t -PathType Container)) {
      $mine = @(Get-ChildItem -LiteralPath $t -Recurse -File -Force | Where-Object { $rel = $_.FullName.Substring($Project.TrimEnd('\').Length + 1).Replace('\', '/'); @($entries | Where-Object { $_.type -eq 'A' -and [string]$_.path -ieq $rel }).Count -eq 0 })
      if ($mine.Count -gt 0) { Fail "整包拒绝撤销：$($e.path) 现在是文件夹，里面有这个包以外的文件（$($mine[0].Name)），什么都没动" }
    }
    if ($e.type -ne 'A' -and $s -ne 'old' -and -not (Test-Path -LiteralPath (Backup $e))) {
      Fail "整包拒绝撤销：找不到 $($e.path) 的备份（$BackupDir），什么都没动"
    }
  }
  foreach ($e in @($entries | Where-Object { $_.type -eq 'A' }) + @($entries | Where-Object { $_.type -ne 'A' })) { if ((State $e) -ne 'old') { Restore-One $e } }
  $bad = @($entries | Where-Object { ($_.type -eq 'A' -and (State $_) -ne 'absent') -or ($_.type -ne 'A' -and (State $_) -ne 'old') })
  if ($bad.Count -gt 0) { Say 'FAIL：撤销后核对不一致：' 'Red'; foreach ($e in $bad) { Say "  - $($e.path)" 'Red' }; exit 1 }
  # 留一份空的：之后你自己放了一样的文件，再写回、再撤销，也不会动它
  $null = New-Item -ItemType Directory -Force -Path $BackupDir
  Save-Applied @()
  Say 'PASS：已撤销，全部回到写回前的样子' 'Green'
  exit 0
}
