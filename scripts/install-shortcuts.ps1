[CmdletBinding()]
param(
    [string] $Destination = [Environment]::GetFolderPath('DesktopDirectory')
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows.' }
if (-not (Test-Path -LiteralPath $Destination -PathType Container)) {
    throw "请选择已存在的文件夹：$Destination"
}
$folder = (Get-Item -LiteralPath $Destination -Force).FullName
$project = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$version = (& $node --version).TrimStart('v').Split('-')[0]
if ([version]$version -lt [version]'20.6.0') {
    throw '请安装支持 --env-file 的 Node.js（推荐 22 或更高版本）。'
}

if (-not ('GpuSentinel.WindowsShortcut' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'WindowsShortcut.cs')
}
$launchers = @(
    @{ Name = '启动 GPU 哨兵'; Script = 'start-local.mjs'; Icon = $node; Index = 0; Description = '启动本机 GPU 哨兵并打开监控面板（8787）' }
    @{ Name = '停止 GPU 哨兵'; Script = 'stop-local.mjs'; Icon = "$env:SystemRoot\System32\shell32.dll"; Index = 131; Description = '停止本机 GPU 哨兵（8787），不关闭 AutoDL 实例' }
)

# Check both destinations before writing either shortcut. Never replace a user's link.
$pending = foreach ($item in $launchers) {
    $scriptFile = Get-Item -LiteralPath (Join-Path $PSScriptRoot $item.Script)
    $launcherArgs = '"' + $scriptFile.FullName + '"'
    $path = Join-Path $folder ($item.Name + '.lnk')
    if (Test-Path -LiteralPath $path) {
        if (-not [GpuSentinel.WindowsShortcut]::Matches($path, $node, $launcherArgs, $project)) {
            throw "同名快捷方式指向其他位置，未覆盖。请先检查：$path"
        }
        Write-Host "已存在：$path"
        continue
    }
    @{ Path = $path; Arguments = $launcherArgs; Launcher = $item }
}
foreach ($link in $pending) {
    $item = $link.Launcher
    [GpuSentinel.WindowsShortcut]::Create($link.Path, $node, $link.Arguments, $project, $item.Description, $item.Icon, $item.Index)
    Write-Host "已创建：$($link.Path)"
}
if (-not (Test-Path -LiteralPath (Join-Path $project '.env.local') -PathType Leaf)) {
    Write-Warning '尚未创建 .env.local。首次启动前请按 docs/windows.md 完成本机配置。'
}
