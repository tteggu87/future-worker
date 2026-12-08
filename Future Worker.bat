@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || goto folder_error
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>&1 || goto node_error
where npm.cmd >nul 2>&1 || goto node_error
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" || goto node_error

node -e "const f=require('node:fs'); const installed=f.statSync('node_modules/.package-lock.json',{throwIfNoEntry:false}); process.exit(installed && f.existsSync('node_modules/typescript/bin/tsc') && installed.mtimeMs >= f.statSync('package-lock.json').mtimeMs ? 0 : 1)"
if errorlevel 1 (
  call npm.cmd ci --no-audit --no-fund
  if errorlevel 1 goto install_error
)
call npm.cmd run build || goto build_error
node bin\future-worker.mjs setup
set "result=%ERRORLEVEL%"
popd
if not "%result%"=="0" pause
exit /b %result%

:node_error
echo Future Worker: Install Node.js 24 or newer from nodejs.org, then reopen this launcher.
goto fail

:install_error
echo Future Worker: Dependency installation failed.
goto fail

:build_error
echo Future Worker: The build failed.

:fail
popd
pause
exit /b 1

:folder_error
echo Future Worker: Could not open the Future Worker folder.
pause
exit /b 1
