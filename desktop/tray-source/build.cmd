@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node build-icon.cjs || exit /b 1
dotnet publish OurFutureTray.csproj --configuration Release --no-self-contained --configfile NuGet.Config --output "..\tray-runtime"
exit /b %errorlevel%
