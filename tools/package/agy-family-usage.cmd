@echo off
rem agy-family-usage launcher for Windows.
rem Runs agy-family-usage.mjs with Node.js from PATH, or with the Node.js that ships with
rem Antigravity Desktop (agy-node). Exits 9009 if neither is available.
setlocal
set "SCRIPT=%~dp0agy-family-usage.mjs"
where node >nul 2>nul && goto :node
if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" goto :agynode
if exist "%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" goto :electron
>&2 echo agy-family-usage: Node.js not found (install Node.js 22.5+ or Antigravity Desktop)
exit /b 9009

:node
node "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:agynode
call "%APPDATA%\Antigravity\bin\agy-node.cmd" "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:electron
set ELECTRON_RUN_AS_NODE=1
"%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" "%SCRIPT%" %*
exit /b %ERRORLEVEL%
