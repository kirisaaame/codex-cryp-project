@echo off
setlocal
cd /d "%~dp0" || goto fail
node -e "if (parseInt(process.versions.node) < 22) process.exit(1)" || goto node_error
if not exist "node_modules\" (
  echo Installing locked project dependencies...
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 goto fail
)
node server\lan\windows.mjs
if errorlevel 1 goto fail
exit /b 0

:node_error
echo Please install Node.js 22 or newer and npm.
:fail
pause
exit /b 1
