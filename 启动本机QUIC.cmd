@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "PLAYWRIGHT_BROWSERS_PATH=%CD%\.browser-cache"
if not defined SGL_DESKTOP_PYTHON if exist "%USERPROFILE%\anaconda3\python.exe" set "SGL_DESKTOP_PYTHON=%USERPROFILE%\anaconda3\python.exe"
for %%p in (314 313 312 311 310) do if not defined SGL_DESKTOP_PYTHON if exist "%LOCALAPPDATA%\Programs\Python\Python%%p\python.exe" set "SGL_DESKTOP_PYTHON=%LOCALAPPDATA%\Programs\Python\Python%%p\python.exe"
if not defined OPENSSL_PATH if exist "%USERPROFILE%\anaconda3\Library\bin\openssl.exe" set "OPENSSL_PATH=%USERPROFILE%\anaconda3\Library\bin\openssl.exe"
if not defined OPENSSL_PATH if exist "%ProgramFiles%\Git\usr\bin\openssl.exe" set "OPENSSL_PATH=%ProgramFiles%\Git\usr\bin\openssl.exe"
if /i "%~1"=="--check" (
  node tests\a-acceptance\desktop.mjs
  exit /b
)
node server\desktop\start.mjs --pair
if errorlevel 1 (
  pause
  exit /b 1
)
