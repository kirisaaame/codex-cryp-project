@echo off
setlocal
cd /d "%~dp0" || goto fail
node -e "if (parseInt(process.versions.node) < 22) process.exit(1)" || goto node_error
if not exist "node_modules\playwright\" (
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 goto fail
)
if not defined OPENSSL_PATH (
  where.exe openssl.exe >nul 2>&1
  if errorlevel 1 (
    if exist "%ProgramFiles%\Git\usr\bin\openssl.exe" set "OPENSSL_PATH=%ProgramFiles%\Git\usr\bin\openssl.exe"
    if exist "%USERPROFILE%\anaconda3\Library\bin\openssl.exe" set "OPENSSL_PATH=%USERPROFILE%\anaconda3\Library\bin\openssl.exe"
  )
)
if not defined PLAYWRIGHT_BROWSERS_PATH set "PLAYWRIGHT_BROWSERS_PATH=%CD%\.browser-cache"
node -e "if (!require('node:fs').existsSync(require('playwright').firefox.executablePath())) process.exit(1)"
if errorlevel 1 (
  node server\lan\browser.mjs --install
  if errorlevel 1 goto fail
)
node server\lan\practice.mjs
if errorlevel 1 goto fail
exit /b 0
:node_error
echo Please install Node.js 22 or newer and npm.
:fail
echo Check Node.js, npm, OpenSSL and the project Firefox installation.
pause
exit /b 1
