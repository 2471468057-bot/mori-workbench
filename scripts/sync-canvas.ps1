# sync-canvas.ps1 — 把 canvas-store/active 的画布同步到三份副本，并重建 release
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\sync-canvas.ps1
#
# 流程：
#   1. canvas-store/active/ai-canvas  →  official/ai-canvas
#   2. canvas-store/active/ai-canvas  →  public/official/ai-canvas
#   3. vite build（会再复制到 dist/official/ai-canvas）
#   4. cargo build --release
#   5. 复制 exe 到 release\MORI 工作台.exe
#
# 说明：canvas-store/active 是唯一运行来源（vite 代理把 /official/ai-canvas/* 指向它），
# 所以改画布请直接改 active，或改完 _ref/ai-canvas-tauri 后把产物拷进 active。

$ErrorActionPreference = 'Stop'
$proj = 'G:\_ref-mori-legacy\hypergryph-launcher'
$active = Join-Path $proj 'canvas-store\active\ai-canvas'

if (-not (Test-Path $active)) {
    Write-Error "找不到画布来源目录: $active"
}

Write-Host '[1/5] 同步画布到 official 与 public ...' -ForegroundColor Cyan
foreach ($target in @(
    (Join-Path $proj 'official\ai-canvas'),
    (Join-Path $proj 'public\official\ai-canvas')
)) {
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
    Copy-Item $active $target -Recurse -Force
    $n = (Get-ChildItem $target -Recurse -File).Count
    Write-Host "      $target  ($n 个文件)"
}

Write-Host '[2/5] 校验三份副本一致性 ...' -ForegroundColor Cyan
function Get-Manifest($root) {
    Get-ChildItem $root -Recurse -File | ForEach-Object {
        [pscustomobject]@{
            rel  = $_.FullName.Substring($root.Length).TrimStart('\')
            hash = (Get-FileHash $_.FullName -Algorithm MD5).Hash
        }
    }
}
$src = Get-Manifest $active
foreach ($target in @(
    (Join-Path $proj 'official\ai-canvas'),
    (Join-Path $proj 'public\official\ai-canvas')
)) {
    $cmp = Get-Manifest $target
    $m = @{}
    $cmp | ForEach-Object { $m[$_.rel] = $_.hash }
    $diff = $src | Where-Object { -not $m.ContainsKey($_.rel) -or $m[$_.rel] -ne $_.hash }
    if ($diff.Count -gt 0) {
        Write-Error "$target 与 active 不一致（$($diff.Count) 个文件）"
    }
    Write-Host "      OK  $target"
}

Write-Host '[3/5] 构建前端 ...' -ForegroundColor Cyan
Push-Location $proj
& node node_modules\vite\bin\vite.js build
if ($LASTEXITCODE -ne 0) { Pop-Location; Write-Error 'vite build 失败' }
Pop-Location

Write-Host '[4/5] 构建 release ...' -ForegroundColor Cyan
$env:CARGO_TARGET_DIR = 'G:\cargo-target'
Push-Location (Join-Path $proj 'src-tauri')
& cargo build --release --message-format short
if ($LASTEXITCODE -ne 0) { Pop-Location; Write-Error 'cargo build 失败' }
Pop-Location

Write-Host '[5/5] 更新交付 exe ...' -ForegroundColor Cyan
$dest = Join-Path $proj 'release'
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item 'G:\cargo-target\release\hypergryph-launcher.exe' (Join-Path $dest 'MORI 工作台.exe') -Force
Get-Item (Join-Path $dest 'MORI 工作台.exe') | ForEach-Object {
    Write-Host ("      {0}  {1:N1} MB  {2}" -f $_.FullName, ($_.Length / 1MB), $_.LastWriteTime) -ForegroundColor Green
}

Write-Host '完成。桌面快捷方式「MORI 工作台」指向的就是这个 exe。' -ForegroundColor Green
