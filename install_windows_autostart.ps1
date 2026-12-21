# Run this once on your always-on Windows PC
#   Default (password mode):  .\install_windows_autostart.ps1
#   Tailnet identity mode:    .\install_windows_autostart.ps1 -TailscaleMode
#     (loopback-only gateway behind `tailscale serve`; no firewall rule is opened and
#      backend\config.json is created from config.tailscale.example.json -- edit it before starting)
# 1. Opens Windows Firewall for TCP 8090 (local/LAN UI & gateway) -- password mode only
# 2. Creates backend\config.json from config.example.json (or config.tailscale.example.json) if missing
# 3. Registers a Windows Task Scheduler job under YOUR user account
#    (required so the gateway can access your Rex Server Windows named pipe & SSH keys!)
# 4. Prints the Tailscale Funnel command on port 8443

param([switch]$TailscaleMode)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Backend = Join-Path $Root "backend"
$ConfigPath = Join-Path $Backend "config.json"
$ExamplePath = Join-Path $Backend "config.example.json"
if ($TailscaleMode) { $ExamplePath = Join-Path $Backend "config.tailscale.example.json" }

if ($TailscaleMode) {
    Write-Host "==> 1. Tailscale mode: skipping firewall rule (gateway listens on 127.0.0.1 only)" -ForegroundColor Cyan
} else {
    Write-Host "==> 1. Opening Windows Firewall port TCP 8090..." -ForegroundColor Cyan
    try {
        New-NetFirewallRule -DisplayName "Rex Web Gateway" -Direction Inbound -Protocol TCP -LocalPort 8090 -Profile Any -Action Allow -ErrorAction SilentlyContinue | Out-Null
    } catch {
        Write-Host "    (Skipped firewall rule; re-run as Admin if LAN access is needed)" -ForegroundColor Yellow
    }
}

if (-not (Test-Path $ConfigPath)) {
    Write-Host "==> 2. Creating backend\config.json from template..." -ForegroundColor Cyan
    Copy-Item $ExamplePath $ConfigPath
    if ($TailscaleMode) {
        Write-Host "    IMPORTANT: edit backend\config.json (allowed_logins, allowed_hosts) -- the gateway refuses to start until they are set." -ForegroundColor Yellow
    } else {
        Write-Host "    IMPORTANT: Run 'python backend\set_password.py' before enabling Tailscale Funnel!" -ForegroundColor Yellow
    }
} else {
    Write-Host "==> 2. Keeping existing backend\config.json" -ForegroundColor Cyan
}

Write-Host "==> 3. Finding Python 3..." -ForegroundColor Cyan
$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pyCmd -and $pyCmd.Source -notlike "*WindowsApps*") {
    $python = $pyCmd.Source
} else {
    $python = (Get-ChildItem "C:\Program Files\Python*\python.exe","C:\Users\*\AppData\Local\Programs\Python\Python*\python.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1).FullName
}
if (-not $python) { throw "Python 3 not found. Install Python 3 first." }
Write-Host "    Using Python: $python" -ForegroundColor Gray

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
Write-Host "==> 4. Registering Windows startup task 'RexWebGateway' as $currentUser..." -ForegroundColor Cyan
$action = New-ScheduledTaskAction -Execute $python -Argument "`"$Backend\server.py`"" -WorkingDirectory $Backend
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName "RexWebGateway" -Action $action -Trigger $trigger -Settings $settings -User $currentUser -Force | Out-Null
Start-ScheduledTask -TaskName "RexWebGateway"
Write-Host "    RexWebGateway task started." -ForegroundColor Green

if ($TailscaleMode) {
    Write-Host "`n==> 5. Expose to your tailnet only (NOT Funnel):" -ForegroundColor Cyan
    Write-Host "    tailscale serve --bg --https=8443 http://127.0.0.1:8090" -ForegroundColor White
    Write-Host "    tailscale serve status" -ForegroundColor White
} else {
    Write-Host "`n==> 5. Expose over HTTPS/WSS via Tailscale Funnel (port 8443):" -ForegroundColor Cyan
    Write-Host "    tailscale funnel --bg --https=8443 http://127.0.0.1:8090" -ForegroundColor White
    Write-Host "    tailscale funnel status" -ForegroundColor White
}
Write-Host "`nDone! Local gateway: http://localhost:8090" -ForegroundColor Green
