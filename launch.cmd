@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem Electron ships its own Node runtime, so this launcher does not need Node/pnpm.
rem Clear this variable in case the launcher was started from a tool that sets it.
set "ELECTRON_RUN_AS_NODE="

set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" (
  if /i "%~1"=="--quiet" exit /b 2
  echo.
  echo [SSH AI运维平台] Electron runtime not found:
  echo   %ELECTRON%
  echo.
  echo Open a terminal in this folder and run: pnpm install
  echo.
  pause
  exit /b 2
)

if not exist "%~dp0server\dist\index.js" (
  if /i "%~1"=="--quiet" exit /b 3
  echo.
  echo [SSH AI运维平台] Server build not found: server\dist\index.js
  echo Run: pnpm build
  echo.
  pause
  exit /b 3
)

if not exist "%~dp0web\dist\index.html" (
  if /i "%~1"=="--quiet" exit /b 3
  echo.
  echo [SSH AI运维平台] Web build not found: web\dist\index.html
  echo Run: pnpm build
  echo.
  pause
  exit /b 3
)

rem Keep app data next to the program. This also avoids restricted AppData folders.
if "%SSH_AI_USER_DATA_DIR%"=="" (
  set "UD=%~dp0userdata"
) else (
  set "UD=%SSH_AI_USER_DATA_DIR%"
)
if not exist "%UD%" mkdir "%UD%"
if not exist "%UD%\logs" mkdir "%UD%\logs"

rem Chromium's sandbox is unavailable on some Windows setups and makes Electron exit
rem silently before any window appears. Disable it by default; set
rem SSH_AI_USE_SANDBOX=1 to turn it back on.
set "SANDBOX_FLAG=--no-sandbox"
if /i "%SSH_AI_USE_SANDBOX%"=="1" set "SANDBOX_FLAG="

set "GPU_FLAG="
if /i "%SSH_AI_DISABLE_GPU%"=="1" set "GPU_FLAG=--disable-gpu"

>>"%UD%\logs\launcher.log" echo [%date% %time%] launching: "%ELECTRON%" %SANDBOX_FLAG% %GPU_FLAG% --user-data-dir="%UD%" "%~dp0."

start "" "%ELECTRON%" %SANDBOX_FLAG% %GPU_FLAG% "--enable-logging" "--log-file=%UD%\logs\electron.log" "--user-data-dir=%UD%" "%~dp0."

>>"%UD%\logs\launcher.log" echo [%date% %time%] start returned %errorlevel%
exit /b 0
