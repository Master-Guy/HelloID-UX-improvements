#requires -Version 7
<#
Builds and starts the HelloID MCP server. Everything it prints (the build, and the server's console
on stderr) is shown in this window AND added to log\console.log in this folder, wherever the script is
started from. The log is added to, not overwritten: every start and stop is marked with a line.
#>

$ErrorActionPreference = 'Stop'

# Work from the folder of this file (not the folder it was started from)
Set-Location -LiteralPath $PSScriptRoot
$logDir = Join-Path $PSScriptRoot 'log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'console.log'

function Write-Mark([string] $Text) {
    "===== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'): $Text =====" | Tee-Object -FilePath $log -Append
}

Add-Content -LiteralPath $log -Value ''
Write-Mark 'build and start'

npm run build 2>&1 | Tee-Object -FilePath $log -Append
if ($LASTEXITCODE -ne 0) {
    Write-Mark "build failed (exit code $LASTEXITCODE)"
    exit 1
}

try {
    npm run start 2>&1 | Tee-Object -FilePath $log -Append
}
finally {
    # (also after Ctrl+C)
    Write-Mark 'server stopped'
}
exit $LASTEXITCODE
