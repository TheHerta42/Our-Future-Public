@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call "%~dp0Start-Our-Future.cmd" --chat
exit /b %errorlevel%
