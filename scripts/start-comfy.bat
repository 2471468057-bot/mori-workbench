@echo off
setlocal EnableExtensions EnableDelayedExpansion

rem ============================================================
rem  MORI canvas backend launcher
rem    1) ComfyUI          127.0.0.1:8188
rem    2) comfyui-gateway  127.0.0.1:8190  (OpenAI compatible)
rem
rem  Design notes:
rem   - NO "pause" anywhere: launched headless by the Tauri app.
rem   - All output is ASCII only: avoids codepage 936/65001 decode issues.
rem     DO NOT put non-ASCII characters in this file.
rem   - Launch ComfyUI with "start /B": background, NO new window.
rem ============================================================

set "PROJ=%~dp0.."
for %%I in ("%PROJ%") do set "PROJ=%%~fI"
set "ROOT=%PROJ%\.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"

echo [INFO] project: %PROJ%
echo [INFO] resource root: %ROOT%

rem ---------- 1) locate ComfyUI ----------
set "COMFY="
for /d %%D in ("%ROOT%\ComfyUI*") do (
    if exist "%%~fD\run_nvidia_gpu.bat" set "COMFY=%%~fD"
)
if not defined COMFY (
    for /d %%D in ("%ROOT%\*") do (
        if exist "%%~fD\ComfyUI\main.py" if exist "%%~fD\run_nvidia_gpu.bat" set "COMFY=%%~fD"
    )
)
if not defined COMFY (
    echo [ERROR] ComfyUI folder not found ^(need run_nvidia_gpu.bat^) under: %ROOT%
    exit /b 1
)
echo [INFO] ComfyUI: %COMFY%

rem ---------- 2) locate gateway ----------
set "GATEWAY="
if exist "%ROOT%\comfyui-gateway\src\server.js" set "GATEWAY=%ROOT%\comfyui-gateway"
if not defined GATEWAY if exist "%PROJ%\comfyui-gateway\src\server.js" set "GATEWAY=%PROJ%\comfyui-gateway"
if not defined GATEWAY (
    echo [ERROR] comfyui-gateway not found ^(need src\server.js^)
    exit /b 1
)
echo [INFO] gateway: %GATEWAY%

rem ---------- 3) locate node ----------
set "NODE="
for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE set "NODE=%%N"
if not defined NODE if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE (
    echo [ERROR] node.exe not found
    exit /b 1
)
echo [INFO] node: %NODE%

rem ---------- 4) start ComfyUI only if 8188 is not already listening ----------
set "COMFY_UP="
for /f %%P in ('powershell -NoProfile -Command "try{(New-Object Net.Sockets.TcpClient).Connect(\"127.0.0.1\",8188);Write-Output 1}catch{Write-Output 0}"') do set "COMFY_UP=%%P"

  if "!COMFY_UP!"=="1" (
      echo [1/2] ComfyUI already listening on 8188, skip launch
  ) else (
      echo [1/2] starting ComfyUI headless via pythonw, no window ...
      rem Launch pythonw directly from the bat (inherited CREATE_NO_WINDOW from Rust):
      rem no cmd /c, no start, no visible console, no pause on error.
      set "PYTHONW=%COMFY%\python_embeded\pythonw.exe"
      if not exist "!PYTHONW!" set "PYTHONW=%COMFY%\..\python_embeded\pythonw.exe"
      if exist "!PYTHONW!" (
          pushd "%COMFY%"
          "!PYTHONW!" -s "ComfyUI\main.py" --windows-standalone-build --disable-auto-launch > "%TEMP%\mori-comfyui.log" 2>&1
          popd
      ) else (
          echo [WARN] pythonw.exe not found, falling back to run_nvidia_gpu.bat
          call "%COMFY%\run_nvidia_gpu.bat" --disable-auto-launch
      )
      echo      waiting for ComfyUI on 8188 ^(max 240s^) ...
    powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 240;$i++){ try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',8188); $c.Close(); $ok=$true; break } catch { Start-Sleep -Seconds 1 } }; if($ok){Write-Host '      ComfyUI ready'}else{Write-Host '      ComfyUI NOT ready within 240s'}"
)

rem ---------- 5) start gateway only if 8190 is not already SERVING ----------
rem NOTE: TCP-connect alone is NOT enough. A stuck node process may hold 8190
rem (TCP connects, HTTP does not answer). Then this step wrongly says "already
rem listening" and skips launch, so the gateway never starts.
rem So send a REAL HTTP request: only 2xx/3xx counts as ready.
set "GW_UP="
for /f %%P in ('powershell -NoProfile -Command "try{$r=Invoke-WebRequest -Uri http://127.0.0.1:8190/v1/models -TimeoutSec 3 -UseBasicParsing; if($r.StatusCode -ge 200 -and $r.StatusCode -lt 400){Write-Output 1}else{Write-Output 0}}catch{Write-Output 0}"') do set "GW_UP=%%P"

if "!GW_UP!"=="1" (
    echo [2/2] gateway already serving on 8190, skip launch
    echo DONE
    exit /b 0
)

rem 8190 held by a process but HTTP does not answer -> stuck old gateway, kill it first
for /f %%P in ('powershell -NoProfile -Command "try{(New-Object Net.Sockets.TcpClient).Connect(\"127.0.0.1\",8190);Write-Output 1}catch{Write-Output 0}"') do set "GW_STUCK=%%P"
if "!GW_STUCK!"=="1" (
    echo [2/2] port 8190 held by a stuck process, killing it ...
    powershell -NoProfile -Command "$c=Get-NetTCPConnection -LocalPort 8190 -State Listen -ErrorAction SilentlyContinue; if($c){$c | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { try{ Stop-Process -Id $_ -Force -ErrorAction Stop; Write-Host ('      killed pid '+$_) }catch{} } }"
    powershell -NoProfile -Command "Start-Sleep -Milliseconds 800"
)

echo [2/2] starting comfyui-gateway ...
set "CORS_ORIGINS=http://localhost:1420,http://127.0.0.1:1420,http://tauri.localhost,https://tauri.localhost,http://localhost:3000,http://127.0.0.1:3000"
set "COMFY_URL=http://127.0.0.1:8188"
if exist "%COMFY%\ComfyUI\user\default\workflows" set "COMFY_WORKFLOWS_DIR=%COMFY%\ComfyUI\user\default\workflows"

cd /d "%GATEWAY%"
"%NODE%" src/server.js

endlocal
