# 从视频里取几张画面：用 Windows 自带的解码器，不装东西、不写文件，画面从标准输出交回给插件（src/frames.ts）。
# 用法：video-frames.ps1 <路径的 UTF-8 base64> <几张> <长边最多几个点> <从第几毫秒> <到第几毫秒，比总长大就到结尾>
# 输出一行一样，空格隔开：info 宽 高 帧率分子 帧率分母 总毫秒；frame 第几毫秒 宽 高 图（JPEG 的 base64）；fail 做到哪一步 错误号
# 只用加载好的 .NET，不碰需要另外加载模块的命令：从 PowerShell 7 里启动的 DSH，会让 5.1 找错模块。
param([string]$Path64, [int]$Count, [int]$Edge, [double]$From, [double]$To)
$ErrorActionPreference = 'Stop'
$stage = 'start'
try {
  [void][Reflection.Assembly]::Load('System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089')
  [void][Reflection.Assembly]::Load('System.Drawing, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  [void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  [void][Windows.Media.Editing.MediaClip, Windows.Media.Editing, ContentType = WindowsRuntime]
  [void][Windows.Media.Editing.MediaComposition, Windows.Media.Editing, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.ImageStream, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $asTask = $null
  foreach ($m in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
    if ($m.Name -eq 'AsTask' -and $m.GetParameters().Length -eq 1 -and $m.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1') { $asTask = $m }
  }
  function Receive-Result($operation, [Type]$type) { $asTask.MakeGenericMethod($type).Invoke($null, @($operation)).GetAwaiter().GetResult() }

  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Path64))
  $stage = 'open'
  $file = Receive-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stage = 'decode'
  $clip = Receive-Result ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) ([Windows.Media.Editing.MediaClip])
  $video = $clip.GetVideoEncodingProperties()
  $total = $clip.OriginalDuration.TotalMilliseconds
  $rate = $video.FrameRate
  $culture = [Globalization.CultureInfo]::InvariantCulture
  [Console]::Out.WriteLine([string]::Format($culture, 'info {0} {1} {2} {3} {4:0.###}', $video.Width, $video.Height, $rate.Numerator, $rate.Denominator, $total))

  $composition = New-Object Windows.Media.Editing.MediaComposition
  [void][Collections.Generic.ICollection[Windows.Media.Editing.MediaClip]].GetMethod('Add').Invoke($composition.Clips, @($clip))
  # 最后一张取在结尾往前一帧：正好落在结尾上的那一刻，已经没有画面了
  $step = 50.0
  if ($rate.Numerator -gt 0 -and $rate.Denominator -gt 0) { $step = 1000.0 * $rate.Denominator / $rate.Numerator }
    $last = [Math]::Max($From, [Math]::Min($total - $step, $To))
  $jpeg = $null
  foreach ($codec in [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()) { if ($codec.MimeType -eq 'image/jpeg') { $jpeg = $codec } }
  $quality = New-Object Drawing.Imaging.EncoderParameters 1
  $quality.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]85)
  for ($i = 0; $From -lt $total -and $i -lt $Count; $i++) {
    $at = $From
    if ($Count -gt 1) { $at = $From + ($last - $From) * $i / ($Count - 1) }
    $stage = 'frame'
    $thumb = Receive-Result ($composition.GetThumbnailAsync([TimeSpan]::FromTicks([long]($at * 10000)), 0, 0, [Windows.Media.Editing.VideoFramePrecision]::NearestFrame)) ([Windows.Graphics.Imaging.ImageStream])
    $picture = [Drawing.Image]::FromStream([IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($thumb))
    $scale = [Math]::Min(1.0, $Edge / [Math]::Max($picture.Width, $picture.Height))
    $small = New-Object Drawing.Bitmap ([int][Math]::Max(1, [Math]::Round($picture.Width * $scale))), ([int][Math]::Max(1, [Math]::Round($picture.Height * $scale)))
    $pen = [Drawing.Graphics]::FromImage($small)
    $pen.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $pen.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $pen.DrawImage($picture, 0, 0, $small.Width, $small.Height)
    $memory = New-Object IO.MemoryStream
    $small.Save($memory, $jpeg, $quality)
    [Console]::Out.WriteLine([string]::Format($culture, 'frame {0:0.###} {1} {2} {3}', $at, $small.Width, $small.Height, [Convert]::ToBase64String($memory.ToArray())))
    foreach ($used in @($pen, $small, $memory, $picture, $thumb)) { $used.Dispose() }
    if ($last -le $From) { break }
  }
} catch {
  $inner = $_.Exception
  while ($inner.InnerException) { $inner = $inner.InnerException }
  [Console]::Out.WriteLine(('fail {0} {1:X8}' -f $stage, $inner.HResult))
  exit 1
}
