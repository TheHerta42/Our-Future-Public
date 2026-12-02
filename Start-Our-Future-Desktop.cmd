@echo off
setlocal
cd /d "%~dp0"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 24 or newer, then run this launcher again.
  goto :failed
)

if not exist "frontend\dist\index.html" (
  if not exist "frontend\node_modules\.bin\vite.cmd" (
    call npm.cmd --prefix frontend ci
    if errorlevel 1 goto :failed
  )
  call npm.cmd --prefix frontend run build
  if errorlevel 1 goto :failed
)

if not exist "desktop\node_modules\electron\dist\electron.exe" (
  call npm.cmd --prefix desktop ci
  if errorlevel 1 goto :failed
)
start "" "desktop\node_modules\electron\dist\electron.exe" "desktop" %*
exit /b 0

:failed
pause
exit /b 1
