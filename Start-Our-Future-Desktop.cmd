@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node desktop\prepare.cjs --electron
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "desktop\node_modules\electron\dist\electron.exe" "desktop" %*
exit /b %errorlevel%
