<#
VR Fleet Rooms on a Windows PC: day-to-day control. Run in PowerShell (as administrator for
start, stop, restart, update and uninstall), as the Windows user that installed it:

  vrfleet.ps1 status                    what's running
  vrfleet.ps1 check                     check everything (settings, services, server, ADB, firewall)
  vrfleet.ps1 start | stop | restart [part]     parts: livekit, server, capture, rearm (default: all)
  vrfleet.ps1 logs [part] [-Follow]     recent output (all parts, or one; -Follow keeps reading)
  vrfleet.ps1 headsets [--apk <file>] [setup_headsets.py options]
                                        set up headsets plugged in by USB, one at a time
  vrfleet.ps1 users <list|add|password|reset-totp|disable|enable> ...   manage sign-ins
  vrfleet.ps1 backup                    copy the database to data\backups (stops the server briefly)
  vrfleet.ps1 update                    git pull, then install.ps1 again
  vrfleet.ps1 uninstall                 remove the startup tasks and firewall rules (keeps .env and data)
#>
param(
  [Parameter(Position = 0)][string]$Command = "status",
  [Parameter(Position = 1)][string]$Part,
  [switch]$Follow,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

# PowerShell puts the first extra argument in $Part, whatever it is: rebuild the list.
$extra = @()
if ($Part) { $extra += $Part }
if ($Rest) { $extra += $Rest }

function Select-Parts {
  if (-not $Part) { return $Parts }
  if ($Part -notin $Parts) { Write-Host "unknown part '$Part' (parts: $($Parts -join ', '))" -ForegroundColor Red; exit 1 }
  return @($Part)
}
function Need-Admin {
  if (-not (Test-Admin)) { Write-Host "Run this in PowerShell as administrator." -ForegroundColor Red; exit 1 }
}
function Get-TaskUser {
  $t = Get-PartTask "server"
  if ($t) { return $t.Principal.UserId }
  return $null
}
function Assert-SameUser {
  # ADB keys are per Windows user: headsets trust the one the services run as.
  $u = Get-TaskUser
  if ($u -and ($u -split '\\')[-1] -ne $env:USERNAME) {
    Write-Host "VR Fleet runs as $u, but this is $env:USERNAME. Run this as ${u}: ADB keys are per user." -ForegroundColor Red
    exit 1
  }
}

function Show-Status {
  $settings = Read-EnvFile $EnvFile
  "{0,-8} {1,-9} {2,-8} {3,-17} {4}" -f "Part", "Task", "Process", "Since", "Last output"
  foreach ($p in $Parts) {
    $task = Get-PartTask $p
    $state = "none"; if ($task) { $state = "$($task.State)" }
    $child = Get-ChildProcess $p
    $proc = "-"; $since = ""
    if ($child) { $proc = "$($child.Id)"; $since = $child.StartTime.ToString("dd MMM HH:mm:ss") }
    $last = ""
    $log = Join-Path $LogDir "$p.log"
    if (Test-Path $log) { $last = (Get-Content $log -Tail 1) -replace '\s+', ' ' }
    if ($last.Length -gt 70) { $last = $last.Substring(0, 70) + "..." }
    "{0,-8} {1,-9} {2,-8} {3,-17} {4}" -f $p, $state, $proc, $since, $last
  }
  $lan = Get-Setting $settings "LAN_IP"
  if ($lan) { ""; "Dashboard: http://${lan}:8080" }
}

function Invoke-Check {
  $script:fails = 0
  function ok([string]$m) { Write-Host "  ok    $m" }
  function warn([string]$m) { Write-Host "  warn  $m" -ForegroundColor Yellow }
  function bad([string]$m) { Write-Host "  FAIL  $m" -ForegroundColor Red; $script:fails++ }

  Write-Host "== settings ($EnvFile)"
  if (-not (Test-Path $EnvFile)) { bad "missing: run install.ps1"; return 1 }
  $s = Read-EnvFile $EnvFile
  foreach ($k in "LAN_IP", "SERVICE_TOKEN", "ENROLMENT_SECRET", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET") {
    if (Get-Setting $s $k) { ok "$k set" } else { bad "$k is empty" }
  }
  $lan = Get-Setting $s "LAN_IP"
  if ($lan) {
    if ($lan -in (Get-LocalIPv4)) { ok "LAN_IP $lan is this PC's" }
    else { bad "LAN_IP $lan isn't an address of this PC (it has $((Get-LocalIPv4) -join ', '))" }
  }
  if (Get-Setting $s "INITIAL_ADMIN_PASSWORD") { warn "INITIAL_ADMIN_PASSWORD is still in .env: delete it once the first admin can sign in" }
  if ((Get-Setting $s "AUTH") -eq "off") { warn "AUTH=off: anyone who can reach this PC has full admin control" }

  Write-Host "== files"
  foreach ($t in "node", "python", "adb") { if (Resolve-Tool $t) { ok "$t $(Resolve-Tool $t)" } else { bad "$t not found: run install.ps1" } }
  foreach ($f in "tools\livekit\livekit-server.exe", "tools\publisher.exe", "tools\scrcpy\scrcpy-server-v4.1", "dashboard\dist\index.html") {
    if (Test-Path "$Repo\$f") { ok $f } else { bad "$f missing: run install.ps1" }
  }

  Write-Host "== services"
  $user = Get-TaskUser
  if ($user) { ok "run as $user" }
  foreach ($p in $Parts) {
    $task = Get-PartTask $p
    if (-not $task) { bad "$p has no startup task: run install.ps1"; continue }
    if ($p -eq "rearm" -and (Get-Setting $s "REARM" "on") -eq "off") { ok "rearm off (REARM=off)"; continue }
    if (Get-ChildProcess $p) { ok "$p running" }
    elseif ($task.State -eq "Running") { bad "$p keeps stopping: vrfleet.ps1 logs $p" }
    else { bad "$p not running ($($task.State)): vrfleet.ps1 start" }
  }

  Write-Host "== control server"
  try {
    Invoke-WebRequest "http://127.0.0.1:8080/health" -UseBasicParsing -TimeoutSec 5 | Out-Null
    ok "answers on port 8080"
    try {
      Invoke-WebRequest "http://127.0.0.1:8080/api/v1/devices" -UseBasicParsing -TimeoutSec 5 `
        -Headers @{ authorization = "Bearer $(Get-Setting $s 'SERVICE_TOKEN')" } | Out-Null
      ok "accepts SERVICE_TOKEN from .env"
    } catch {
      $code = 0; if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
      bad "devices list: HTTP $code (the server runs with other settings? vrfleet.ps1 restart)"
    }
  } catch { bad "no answer on http://127.0.0.1:8080/health: vrfleet.ps1 logs server" }
  try { Invoke-WebRequest "http://127.0.0.1:7880" -UseBasicParsing -TimeoutSec 5 | Out-Null; ok "LiveKit answers on port 7880" }
  catch { bad "LiveKit: no answer on port 7880: vrfleet.ps1 logs livekit" }

  Write-Host "== ADB"
  $key = Join-Path $env:USERPROFILE ".android\adbkey"
  if (Test-Path $key) { ok "ADB key $key" }
  else { warn "no ADB key at $key yet: adb makes one, and every headset must accept it once over USB" }
  if (Test-Admin) {
    foreach ($a in @(Get-Process adb -IncludeUserName -ErrorAction SilentlyContinue)) {
      if ($a.UserName -and $user -and (($a.UserName -split '\\')[-1] -ne ($user -split '\\')[-1])) {
        bad "an adb server runs as $($a.UserName), not $user, with another key: headsets show 'unauthorized'. Stop-Process -Id $($a.Id)"
      }
    }
  }
  $adb = Resolve-Tool "adb"
  if ($adb) {
    $lines = Invoke-Quiet $adb @("devices")
    $up = @($lines | Where-Object { $_ -match "\tdevice$" }).Count
    $unauth = @($lines | Where-Object { $_ -match "\tunauthorized$" }).Count
    ok "$up headset link(s) up"
    if ($unauth -gt 0) { warn "$unauth headset(s) unauthorized: put each on and accept 'Allow USB debugging' (tick 'Always allow')" }
  }

  Write-Host "== firewall"
  $rules = @(Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue)
  if ($rules.Count -ge 4) { ok "$($rules.Count) rules in group '$FirewallGroup'" } else { bad "rules missing: run install.ps1" }
  $blocks = Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction SilentlyContinue |
    Where-Object { ($_ | Get-NetFirewallApplicationFilter).Program -match '\\(node|livekit-server)\.exe$' }
  foreach ($b in $blocks) { bad "block rule '$($b.DisplayName)' stops $(($b | Get-NetFirewallApplicationFilter).Program): Remove-NetFirewallRule -Name '$($b.Name)'" }

  Write-Host ""
  if ($script:fails -eq 0) { Write-Host "all good" -ForegroundColor Green } else { Write-Host "$($script:fails) problem(s)" -ForegroundColor Red }
  return [int]($script:fails -gt 0)
}

function Invoke-Headsets {
  Assert-SameUser
  $s = Read-EnvFile $EnvFile
  $apkDest = Join-Path $Data "agent.apk"
  $pass = @()
  $hasUrl = $false
  for ($i = 0; $i -lt $extra.Count; $i++) {
    $a = $extra[$i]
    if ($a -eq "--apk") {
      $src = $extra[$i + 1]; $i++
      if (-not $src -or -not (Test-Path $src)) { Write-Host "no APK at $src" -ForegroundColor Red; exit 1 }
      Copy-Item $src $apkDest -Force
      Write-Host "APK copied to $apkDest (kept for next time)"
      continue
    }
    if ($a -like "--server-url*") { $hasUrl = $true }
    $pass += $a
  }
  if (-not $hasUrl) { $pass = @("--server-url", "ws://$(Get-Setting $s 'LAN_IP'):8080/ws/device") + $pass }
  Set-ToolPath
  $python = Resolve-Tool "python"
  & $python "$Repo\setup_headsets.py" --secrets $EnvFile --apk $apkDest --state "$Data\armed.json" `
    --results "$Data\headset-setup.json" @pass
}

function Invoke-Users {
  $s = Read-EnvFile $EnvFile
  $embedded = -not (Get-Setting $s "DATABASE_URL")
  $wasRunning = $null -ne (Get-ChildProcess "server")
  # The embedded database takes one process at a time.
  if ($embedded -and $wasRunning) { Need-Admin; Write-Host "stopping the server for a moment"; Stop-Part "server" }
  try {
    $spec = Set-PartEnvironment "server" $s
    Push-Location $spec.Dir
    & (Resolve-Tool "node") --import tsx src/cli/users.ts @extra
  } finally {
    Pop-Location
    if ($embedded -and $wasRunning) { Start-Part "server" }
  }
}

function Invoke-Backup {
  $s = Read-EnvFile $EnvFile
  if (Get-Setting $s "DATABASE_URL") { Write-Host "DATABASE_URL is set: back that database up with pg_dump."; return }
  Need-Admin
  $dir = Join-Path $Data "backups"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $zip = Join-Path $dir ("pglite-" + (Get-Date -Format "yyyyMMdd-HHmm") + ".zip")
  Write-Host "stopping the server"
  Stop-Part "server"
  try { Compress-Archive -Path (Join-Path $Data "pglite\*") -DestinationPath $zip -Force; Write-Host "database copied to $zip" }
  finally { Write-Host "starting the server"; Start-Part "server" }
}

switch ($Command) {
  "status" { Show-Status }
  "check" { exit (Invoke-Check) }
  "start" { Need-Admin; foreach ($p in Select-Parts) { Start-Part $p; Write-Host "started $p" } }
  "stop" { Need-Admin; foreach ($p in Select-Parts) { Stop-Part $p; Write-Host "stopped $p" } }
  "restart" {
    Need-Admin
    foreach ($p in Select-Parts) { Stop-Part $p; Start-Part $p; Write-Host "restarted $p" }
  }
  "logs" {
    if ($Part) {
      $null = Select-Parts
      $log = Join-Path $LogDir "$Part.log"
      if (-not (Test-Path $log)) { Write-Host "no log yet at $log"; exit 0 }
      if ($Follow) { Get-Content $log -Tail 40 -Wait } else { Get-Content $log -Tail 40 }
    } else {
      foreach ($p in $Parts) {
        $log = Join-Path $LogDir "$p.log"
        Write-Host "== $p" -ForegroundColor Cyan
        if (Test-Path $log) { Get-Content $log -Tail 10 } else { "(no log yet)" }
      }
    }
  }
  "headsets" { Invoke-Headsets }
  "users" { Invoke-Users }
  "backup" { Invoke-Backup }
  "update" {
    Need-Admin
    $git = Get-Command git -ErrorAction SilentlyContinue
    if (-not $git) { Write-Host "git not found (winget install -e --id Git.Git)" -ForegroundColor Red; exit 1 }
    & git -C $Repo pull --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Host "git pull failed: nothing changed" -ForegroundColor Red; exit 1 }
    & (Join-Path $Here "install.ps1")
  }
  "uninstall" {
    Need-Admin
    foreach ($p in $Parts) {
      Stop-Part $p
      $t = Get-PartTask $p
      if ($t) { Unregister-ScheduledTask -InputObject $t -Confirm:$false }
    }
    Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Write-Host "Startup tasks and firewall rules removed. Settings and data are still in $Here (.env, data)."
  }
  default { Write-Host "unknown command '$Command'. Commands: status, check, start, stop, restart, logs, headsets, users, backup, update, uninstall" -ForegroundColor Red; exit 1 }
}
