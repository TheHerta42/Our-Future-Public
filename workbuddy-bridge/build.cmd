@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not defined DOTNET_CLI_HOME set "DOTNET_CLI_HOME=%~dp0obj\cli-home"
set "DOTNET_CLI_TELEMETRY_OPTOUT=1"
set "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH=0"
set "DOTNET_GENERATE_ASPNET_CERTIFICATE=false"
set "MSBuildEnableWorkloadResolver=false"
set "DOTNET_NOLOGO=1"
dotnet restore "%~dp0WorkBuddyBridge.csproj" --configfile "%~dp0NuGet.Config"
if errorlevel 1 exit /b 1
dotnet build "%~dp0WorkBuddyBridge.csproj" --no-restore --configuration Release
if errorlevel 1 exit /b 1
dotnet publish "%~dp0WorkBuddyBridge.csproj" -c Release --no-restore --no-self-contained -p:DebugType=None -p:DebugSymbols=false --output "..\desktop\workbuddy-runtime"
if errorlevel 1 exit /b 1
node "..\desktop\bridgeRuntime.cjs" --pin-local-build
exit /b %errorlevel%
