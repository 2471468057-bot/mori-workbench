# scripts\backup.ps1 — 修改文件前的备份（内容去重，最多保留 N 份不同内容）
#
# 用法：
#   powershell -File scripts\backup.ps1 src\shell.css
#   powershell -File scripts\backup.ps1 src\shell.ts -Keep 2
#
# 规则（用户指定）：
#   1. 每次改动文件前先备份一份到 .backup\
#   2. 若已有内容完全相同的备份，跳过（不重复存）
#   3. 同一文件的备份超过 Keep 份（默认 2），删除最旧的

param(
  [Parameter(Mandatory = $true)][string]$File,
  [int]$Keep = 2
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$target = if ([System.IO.Path]::IsPathRooted($File)) { $File } else { Join-Path $root $File }
if (-not (Test-Path $target)) { throw "文件不存在: $target" }

$backupDir = Join-Path $root ".backup"
if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir | Out-Null }

function Get-Sha([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) }
  finally { $sha.Dispose() }
}

$bytes = [System.IO.File]::ReadAllBytes($target)
$hash = Get-Sha $bytes
$name = Split-Path -Leaf $target
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

# 内容相同的备份已存在 -> 跳过
$existing = Get-ChildItem $backupDir -File | Where-Object { $_.Name -like "$name.*.bak" }
foreach ($e in $existing) {
  if ((Get-Sha ([System.IO.File]::ReadAllBytes($e.FullName))) -eq $hash) {
    Write-Output "SKIP 内容相同: $($e.Name)"
    exit 0
  }
}

$dest = Join-Path $backupDir "$name.$stamp.$($hash.Substring(0, 8)).bak"
[System.IO.File]::WriteAllBytes($dest, $bytes)
Write-Output "BACKUP: $dest"

# 超过 Keep 份 -> 删除最旧
$list = Get-ChildItem $backupDir -File | Where-Object { $_.Name -like "$name.*.bak" } | Sort-Object LastWriteTime -Descending
$all = @($list)
if ($all.Length -gt $Keep) {
  $all | Select-Object -Skip $Keep | ForEach-Object {
    Remove-Item $_.FullName -Force
    Write-Output "PRUNE: $($_.Name)"
  }
}
