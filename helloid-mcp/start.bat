@echo off
rem Starts start.ps1 (build, then the server; shown in this window and added to log\console.log).
rem It needs PowerShell 7 (pwsh). Wherever this file is started from, start.ps1 works from its own folder.
where pwsh >nul 2>&1
if errorlevel 1 (
  echo PowerShell 7 ^(pwsh^) was not found. Install it, then start this again.
  exit /b 1
)
pwsh -NoProfile -File "%~dp0start.ps1"
exit /b %errorlevel%
