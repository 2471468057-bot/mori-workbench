<#
.SYNOPSIS
    独立启动本地推理服务：Bonsai 2.5 · 27B · MTP3 · 64K 上下文

.DESCRIPTION
    模型 Bonsai2.5-T5-MTP-Q4.ninfer 的张量格式是 t5_g128_fp16。
    stock ninfer-all 只认 t2_g128_fp16，会报 unknown tensor format；
    这个文件由 KVMem 的 ninfer 后端产出，必须用 KVMem 自带的
    ninfer-kvmem-server.exe 来跑。

    对外暴露 OpenAI Responses / Chat Completions 与 Anthropic Messages 接口。

    参数按官方 configs/bonsai2.5-27b-mtp.ini，针对本机（RTX 2060 12GB）收窄：
      max-context / kv-capacity  65536（官方 262144 是 24GB 卡）
      kv-dtype                   rk4v4（比 rk8v4 省约 31%% 显存）
      spec mtp + draft-tokens 3  即 MTP3
      max-concurrency 1          12GB 下先跑单路

.EXAMPLE
    powershell -NoProfile -File scripts\run-ninfer.ps1
    powershell -NoProfile -File scripts\run-ninfer.ps1 -Port 8080
    powershell -NoProfile -File scripts\run-ninfer.ps1 -Context 32768 -NoMtp
#>
param(
  [string]$Model = "$env:USERPROFILE\Downloads\Bonsai2.5-T5-MTP-Q4.ninfer",
  [int]$Port = 8080,
  [string]$Bind = "127.0.0.1",
  [int]$Context = 131072,
  [int]$DraftTokens = 3,
  [int]$Concurrency = 1,
  [string]$KvDtype = "rk2v4-e8",
  [string]$ModelId = "bonsai2.5-t5-mtp-q4",
  [switch]$NoMtp,
  [switch]$DraftHead,
  [switch]$NoKvmem
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$kvmemRoot = Join-Path $root 'src-tauri\kvmem'
$ninferRoot = Join-Path $root 'src-tauri\ninfer'

# 优先 KVMem 引擎（认 t5_g128_fp16）；找不到再退回 stock ninfer-all
$serve = $null
$flavor = ''

$km = Get-ChildItem $kvmemRoot -Recurse -Filter 'ninfer-kvmem-server.exe' -ErrorAction SilentlyContinue |
  Select-Object -First 1
if ($km) {
  $serve = $km
  $flavor = 'KVMem ninfer (t5 支持)'
} else {
  $nk = Get-ChildItem $ninferRoot -Recurse -Filter 'ninfer-serve.exe' -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($nk) { $serve = $nk; $flavor = 'stock ninfer-all (只认 t2)' }
}

if (-not $serve) {
  Write-Host '未找到任何 NInfer 引擎：' -ForegroundColor Red
  Write-Host "  $kvmemRoot\workers\ninfer\ninfer-kvmem-server.exe"
  Write-Host "  $ninferRoot\...\ninfer-serve.exe"
  exit 1
}

if (-not (Test-Path $Model)) {
  Write-Host "模型文件不存在: $Model" -ForegroundColor Red
  exit 1
}

# DLL 与 exe 同目录
$env:PATH = (Split-Path -Parent $serve.FullName) + ';' + $env:PATH

$cli = @(
  $Model,
  '--host', $Bind,
  '--port', "$Port",
  '--model-id', $ModelId,
  '--max-context', "$Context",
  '--kv-capacity', "$Context",
  '--max-concurrency', "$Concurrency",
  '--kv-dtype', $KvDtype,
  '--gdn-state-fp16',
  '--prefill-chunk', '2048'
)

# 本模型带 mtp 组件，但没有 proposal head：
# 传 --lm-head-draft 会 FATAL（selected proposal head is absent from artifact），
# 所以默认不带，需要时用 -DraftHead 显式开启。
if (-not $NoMtp) {
  $cli += @('--spec', 'mtp', '--draft-tokens', "$DraftTokens")
  if ($DraftHead) { $cli += '--lm-head-draft' }
}

Write-Host ''
Write-Host 'NInfer 启动中' -ForegroundColor Cyan
Write-Host ('  引擎      ' + $flavor)
Write-Host ('  可执行    ' + $serve.FullName)
Write-Host ('  模型      ' + $Model)
Write-Host ('  大小      {0} GB' -f [math]::Round((Get-Item $Model).Length / 1GB, 2))
Write-Host ('  地址      http://{0}:{1}' -f $Bind, $Port)
Write-Host ('  model-id  ' + $ModelId)
Write-Host ('  上下文    ' + $Context)
Write-Host ('  KV        ' + $KvDtype)
if (-not $NoMtp) { Write-Host ('  投机解码  MTP{0} + proposal head' -f $DraftTokens) }
Write-Host ''
Write-Host '首次加载要几十秒。就绪后：' -ForegroundColor DarkGray
Write-Host ('  curl http://{0}:{1}/health' -f $Bind, $Port)
Write-Host ('  curl http://{0}:{1}/v1/models' -f $Bind, $Port)
Write-Host ''
Write-Host 'Ctrl+C 停止。' -ForegroundColor DarkGray
Write-Host ''

& $serve.FullName @cli
