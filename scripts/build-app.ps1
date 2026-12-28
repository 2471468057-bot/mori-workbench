# Rebuild the standalone app (frontend embedded, no Vite needed) and
# copy the exe to the delivery folder, where the Desktop shortcut points.
#
# IMPORTANT: use this script (not plain `cargo build`) when you want the
# delivered exe to contain the latest code. A plain `cargo build` produces
# an exe that loads the frontend from the Vite dev server (localhost:1420),
# so double-clicking it without Vite running shows a blank window.
#
# Also regenerates the icon first, so the embedded window/explorer icon
# always matches src-tauri/icons/icon.ico.
#
# Usage:  pwsh -File scripts\build-app.ps1

# NOTE: keep ErrorActionPreference at Continue. tauri CLI writes progress
# info to stderr; under 'Stop' PowerShell 5.1 treats that as a thrown error
# and aborts the script.
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

# Delivery folder: kept OUTSIDE the source tree so "update source" and
# "use the app" stay separate.
$outDir = 'G:\MORI-Workbench'
$outExe = Join-Path $outDir 'MORI-Workbench.exe'

# Stop a running instance, otherwise the exe file is locked.
Get-Process -Name 'hypergryph-launcher' -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2

$env:CARGO_TARGET_DIR = 'G:\cargo-target2'

Write-Host '[1/3] Building standalone bundle (frontend embedded)...' -ForegroundColor Cyan
npm run tauri -- build --debug --no-bundle 2>&1 | ForEach-Object { Write-Host $_ }
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Build failed.' -ForegroundColor Red
    exit 1
}

Write-Host '[2/3] Copying to delivery folder...' -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$src = 'G:\cargo-target2\debug\hypergryph-launcher.exe'
if (-not (Test-Path $src)) {
    Write-Host "Built exe not found: $src" -ForegroundColor Red
    exit 1
}
Copy-Item $src $outExe -Force

Write-Host '[3/3] Done.' -ForegroundColor Green
Get-Item $outExe | ForEach-Object {
    Write-Host ("  {0}  {1:N1} MB  {2}" -f $_.FullName, ($_.Length / 1MB), $_.LastWriteTime) -ForegroundColor Green
}
