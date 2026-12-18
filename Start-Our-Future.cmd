@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node desktop\prepare.cjs
if errorlevel 1 goto failed
set "mode=--home"
if /i "%~1"=="--chat" set "mode=--chat"
if /i "%~1"=="--console" goto console
if not exist "desktop\tray-runtime\OurFutureTray.exe" goto console
if not exist "desktop\tray-runtime\OurFutureTray.dll" goto console
start "" "desktop\tray-runtime\OurFutureTray.exe" %mode%
if not errorlevel 1 exit /b 0
:console
node --no-warnings "desktop\rolesWeb.cjs" %mode%
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
