# Starts the Rex web gateway unless something already listens on 127.0.0.1:8090.
# Run by the RexWebGatewayWatchdog scheduled task at logon and every 5 minutes.
if (Get-NetTCPConnection -LocalPort 8090 -State Listen -ErrorAction SilentlyContinue) { exit 0 }

$Backend = Join-Path $PSScriptRoot "backend"
$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pyCmd -and $pyCmd.Source -notlike "*WindowsApps*") {
    $python = $pyCmd.Source
} else {
    $python = (Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python*\python.exe", "C:\Program Files\Python*\python.exe", "C:\Program Files (x86)\Python*\python.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1).FullName
}
if (-not $python) {
    Write-Error "Python 3 not found."
    exit 1
}

Set-Location $Backend
& $python server.py
exit $LASTEXITCODE
