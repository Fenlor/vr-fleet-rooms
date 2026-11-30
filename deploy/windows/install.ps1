<#
VR Fleet Rooms on a Windows PC: installs (or updates) everything and sets it to start with Windows.
Run it in PowerShell as administrator:
  powershell -ExecutionPolicy Bypass -File C:\VRFleetRooms\deploy\windows\install.ps1

Options:
  -InstallTools          first install missing Node.js, Python, adb and Go with winget
  -LanIp 10.0.0.5        this PC's address on the headsets' network (default: the one with the default route)
  -StaffSubnet 10.1.0.0/16   also let this range reach the dashboard (default: this PC's own subnet only)
  -AdminEmail x@y        the first admin's sign-in (default admin@localhost)
  -AtLogon               start when this Windows user signs in, rather than at startup
  -NoStart               set everything up but don't start it

Safe to run again (vrfleet.ps1 update does): it keeps deploy\windows\.env and the data, and
refreshes everything else. Everything runs as the Windows user who runs this, so the headsets'
ADB key is that user's (%USERPROFILE%\.android\adbkey).
#>
param(
  [switch]$InstallTools,
  [string]$LanIp,
  [string]$StaffSubnet,
  [string]$AdminEmail = "admin@localhost",
  [switch]$AtLogon,
  [switch]$NoStart
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is very slow with the progress bar in 5.1
. (Join-Path $PSScriptRoot "common.ps1")

$LiveKitVersion = "1.13.7"
$LiveKitSha256 = "e539e7d2f75807b9c9202cd2a0bf2cb3d52fc4c52978a6953e0f47bc339fe77f"   # livekit_1.13.7_windows_amd64.zip
$ScrcpyVersion = "4.1"
$ScrcpySha256 = "deacb991ed2509715160ffdc7907e47b4160eb30d1566217e9047fd5b8850cae"    # scrcpy-server-v4.1

function Step([string]$m) { Write-Host ""; Write-Host "== $m" -ForegroundColor Cyan }
function Say([string]$m) { Write-Host "  $m" }
function Warn([string]$m) { Write-Host "  $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "  $m" -ForegroundColor Red; exit 1 }
function New-Secret([int]$Bytes = 24) {
  $b = New-Object byte[] $Bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return (($b | ForEach-Object { $_.ToString("x2") }) -join "")
}

if (-not (Test-Admin)) { Fail "Run this in PowerShell as administrator: it sets firewall rules and startup tasks." }
Write-Host "VR Fleet Rooms: installing from $Repo, to run as $env:USERDOMAIN\$env:USERNAME"

# ---- tools -------------------------------------------------------------------------------
Step "Tools"
function Find-Python {
  foreach ($name in "python", "py") {
    $c = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c -or $c.Source -like "*\WindowsApps\*") { continue }   # skip the Microsoft Store stand-in
    $a = @("-c", "import sys; print(sys.executable)")
    if ($name -eq "py") { $a = @("-3") + $a }
    $out = Invoke-Quiet $c.Source $a
    if ($LASTEXITCODE -eq 0 -and $out.Count -gt 0) { return $out[-1].Trim() }
  }
  return $null
}
$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$python = Find-Python
$adb = (Get-Command adb -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$go = (Get-Command go -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$git = (Get-Command git -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$needGo = -not (Test-Path "$Repo\tools\publisher.exe")

$missing = @()
if (-not $node) { $missing += "OpenJS.NodeJS.LTS" }
elseif ([int]((Invoke-Quiet $node @("--version"))[0] -replace '^v(\d+).*', '$1') -lt 22) { $missing += "OpenJS.NodeJS.LTS" }
if (-not $python) { $missing += "Python.Python.3.13" }
if (-not $adb) { $missing += "Google.PlatformTools" }
if ($needGo -and -not $go) { $missing += "GoLang.Go" }
if ($missing.Count -gt 0) {
  if (-not $InstallTools) {
    Warn "Missing or too old: $($missing -join ', ')."
    Warn "Run again with -InstallTools to install them with winget, or install them yourself:"
    Warn "  winget install -e --id $($missing -join ' ; winget install -e --id ')"
    exit 1
  }
  foreach ($id in $missing) {
    Say "winget install $id"
    & winget install -e --id $id --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) { Fail "winget couldn't install $id" }
  }
  Warn "Tools installed. Open a NEW PowerShell window as administrator (so it sees them) and run install.ps1 again."
  exit 0
}
Say "node    $node ($((Invoke-Quiet $node @('--version'))[0]))"
Say "python  $python"
Say "adb     $adb"
if (-not $git) { Warn "git not found: fine for now, but vrfleet.ps1 update needs it (winget install -e --id Git.Git)" }
New-Item -ItemType Directory -Force $Data, $LogDir, $RunDir | Out-Null
[IO.File]::WriteAllText((Join-Path $Data "tools.json"), (@{ node = $node; python = $python; adb = $adb } | ConvertTo-Json), $Utf8)

# ---- stop what's running (files in use can't be replaced) ---------------------------------
$wasInstalled = $null -ne (Get-PartTask "server")
if ($wasInstalled) {
  Step "Stopping the running services"
  foreach ($part in $Parts) { Stop-Part $part }
}
foreach ($port in 8080, 7880, 8090) {
  $owner = Get-PortOwner $port
  if ($owner) {
    Fail ("Port $port is in use by $($owner.ProcessName) (pid $($owner.Id)). If it's an earlier VR Fleet started by " +
      "hand (the development quick start, each part in its own window), close those windows, then run this again.")
  }
}

# ---- downloads and build -----------------------------------------------------------------
Step "Downloads"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
function Get-Checked([string]$Url, [string]$Dest, [string]$Sha256) {
  New-Item -ItemType Directory -Force (Split-Path $Dest) | Out-Null
  $tmp = "$Dest.download"
  Say "downloading $Url"
  Invoke-WebRequest -Uri $Url -OutFile $tmp -UseBasicParsing
  if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ne $Sha256.ToUpper()) {
    Remove-Item $tmp -Force
    Fail "checksum mismatch for ${Url}: not used"
  }
  Move-Item $tmp $Dest -Force
}
$lk = "$Repo\tools\livekit\livekit-server.exe"
if (Test-Path $lk) { Say "LiveKit server: already there" }
else {
  Get-Checked "https://github.com/livekit/livekit/releases/download/v$LiveKitVersion/livekit_${LiveKitVersion}_windows_amd64.zip" `
    "$Repo\tools\livekit\livekit.zip" $LiveKitSha256
  Expand-Archive "$Repo\tools\livekit\livekit.zip" "$Repo\tools\livekit" -Force
}
$scrcpy = "$Repo\tools\scrcpy\scrcpy-server-v$ScrcpyVersion"
if (Test-Path $scrcpy) { Say "scrcpy server: already there" }
else { Get-Checked "https://github.com/Genymobile/scrcpy/releases/download/v$ScrcpyVersion/scrcpy-server-v$ScrcpyVersion" $scrcpy $ScrcpySha256 }

Step "Build"
if ($needGo) {
  Say "building the publisher (Go)"
  Push-Location "$Repo\capture\publisher"
  $env:CGO_ENABLED = "0"
  & $go build -trimpath -ldflags "-s -w" -o "$Repo\tools\publisher.exe" .
  $code = $LASTEXITCODE
  Pop-Location
  if ($code -ne 0) { Fail "go build failed" }
} else { Say "publisher: already there (delete tools\publisher.exe to rebuild)" }
$npm = Join-Path (Split-Path $node) "npm.cmd"
foreach ($dir in "server", "capture", "dashboard") {
  Say "npm ci in $dir"
  Push-Location "$Repo\$dir"
  & $npm ci --no-audit --no-fund --loglevel=error
  $code = $LASTEXITCODE
  Pop-Location
  if ($code -ne 0) { Fail "npm ci failed in $dir" }
}
Say "building the dashboard"
Push-Location "$Repo\dashboard"
& $npm run build --silent
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { Fail "dashboard build failed" }

# ---- settings ----------------------------------------------------------------------------
Step "Settings ($EnvFile)"
if (-not $LanIp) { $LanIp = Get-DefaultLanIp }
if (Test-Path $EnvFile) {
  Say "kept as it is"
  $settings = Read-EnvFile $EnvFile
  $lan = Get-Setting $settings "LAN_IP"
  if ($lan -notin (Get-LocalIPv4)) { Warn "LAN_IP=$lan isn't an address of this PC (this PC has: $((Get-LocalIPv4) -join ', ')). Fix it in .env." }
} else {
  if (-not $LanIp) { Fail "Can't tell this PC's address: join the headsets' network, or pass -LanIp." }
  $enrol = New-Secret
  $dev = "$Repo\server\data\dev-secrets.json"
  if (Test-Path $dev) {
    $old = (Get-Content $dev -Raw | ConvertFrom-Json).enrolmentSecret
    if ($old) { $enrol = $old; Say "enrolment secret kept from server\data\dev-secrets.json: headsets this PC set up before hold it" }
  }
  $text = [IO.File]::ReadAllText((Join-Path $Here "env.example"))
  $values = [ordered]@{
    LAN_IP = $LanIp; SERVICE_TOKEN = (New-Secret); ENROLMENT_SECRET = $enrol; LIVEKIT_API_SECRET = (New-Secret)
    INITIAL_ADMIN_EMAIL = $AdminEmail; INITIAL_ADMIN_PASSWORD = (New-Secret 10)
  }
  foreach ($k in $values.Keys) { $text = [regex]::Replace($text, "(?m)^$k=[^\r\n]*","$k=$($values[$k])") }
  [IO.File]::WriteAllText($EnvFile, $text, $Utf8)
  # Only this user, administrators and SYSTEM may read it.
  & icacls.exe $EnvFile /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:F" "*S-1-5-32-544:F" "*S-1-5-18:F" | Out-Null
  Say "created, with LAN_IP=$LanIp and new secrets"
  $lan = $LanIp
}

# ---- firewall ----------------------------------------------------------------------------
Step "Firewall"
$from = @("LocalSubnet")
if ($StaffSubnet) { $from += $StaffSubnet }
Get-NetFirewallRule -Group $FirewallGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
foreach ($r in @(
    @{ Name = "control server and dashboard"; Protocol = "TCP"; Port = "8080" },
    @{ Name = "LiveKit signalling"; Protocol = "TCP"; Port = "7880" },
    @{ Name = "LiveKit media (TCP)"; Protocol = "TCP"; Port = "7881" },
    @{ Name = "LiveKit media (UDP)"; Protocol = "UDP"; Port = "7882" })) {
  New-NetFirewallRule -DisplayName "VR Fleet $($r.Name)" -Group $FirewallGroup -Direction Inbound -Action Allow `
    -Protocol $r.Protocol -LocalPort $r.Port -RemoteAddress $from -Profile Any | Out-Null
  Say "allowed $($r.Protocol) $($r.Port) from $($from -join ', ')"
}
$blocks = Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True -ErrorAction SilentlyContinue |
  Where-Object { ($_ | Get-NetFirewallApplicationFilter).Program -match '\\(node|livekit-server)\.exe$' }
foreach ($b in $blocks) {
  Warn "Block rule '$($b.DisplayName)' stops $(($b | Get-NetFirewallApplicationFilter).Program) (probably a Cancel on an earlier"
  Warn "  Windows Firewall prompt). Block rules win over allow rules. Remove it with:"
  Warn "  Remove-NetFirewallRule -Name '$($b.Name)'"
}

# ---- startup tasks -----------------------------------------------------------------------
Step "Startup tasks (Task Scheduler, folder '$TaskPath')"
$user = "$env:USERDOMAIN\$env:USERNAME"
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
if ($AtLogon) {
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
} else {
  # S4U: runs at startup whether or not anyone is signed in, as this user, with no password stored.
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
}
foreach ($part in $Parts) {
  $action = New-ScheduledTaskAction -Execute $ps -WorkingDirectory $Repo `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Here\run.ps1`" -Part $part"
  try {
    Register-ScheduledTask -TaskPath $TaskPath -TaskName "VR Fleet $part" -Action $action -Trigger $trigger `
      -Principal $principal -Settings $taskSettings -Description "VR Fleet Rooms: $part (deploy\windows\run.ps1)" -Force | Out-Null
  } catch {
    Fail "Couldn't register the $part task as $user ($($_.Exception.Message)). Try again with -AtLogon."
  }
  Say "VR Fleet $part"
}

# ---- power -------------------------------------------------------------------------------
$sleep = Invoke-Quiet "powercfg.exe" @("/query", "SCHEME_CURRENT", "SUB_SLEEP", "STANDBYIDLE")
$ac = $sleep | Where-Object { $_ -match "AC Power Setting Index: 0x([0-9a-f]+)" } | Select-Object -First 1
if ($ac -and [Convert]::ToInt32(($ac -replace '.*0x', ''), 16) -ne 0) {
  Warn "This PC goes to sleep when idle on mains power, which stops VR Fleet. To turn that off: powercfg /change standby-timeout-ac 0"
}

# ---- start -------------------------------------------------------------------------------
if ($NoStart) { Step "Done (not started: vrfleet.ps1 start)"; exit 0 }
Step "Starting"
foreach ($part in $Parts) { Start-Part $part; Start-Sleep -Seconds 2 }
Say "waiting for the control server..."
for ($i = 0; $i -lt 60; $i++) {
  try { Invoke-WebRequest "http://127.0.0.1:8080/health" -UseBasicParsing -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep -Seconds 1 }
}
& (Join-Path $Here "vrfleet.ps1") check

Write-Host ""
Write-Host "Dashboard: http://${lan}:8080" -ForegroundColor Green
if (-not $wasInstalled) {
  $s = Read-EnvFile $EnvFile
  if ((Get-Setting $s "AUTH") -ne "off") {
    Write-Host "First admin: $(Get-Setting $s 'INITIAL_ADMIN_EMAIL'), password in $EnvFile (INITIAL_ADMIN_PASSWORD)."
    Write-Host "Sign in, set up two-step sign-in, change the password, then delete the two INITIAL_ADMIN lines."
  }
  Write-Host "Headsets: $Here\vrfleet.ps1 headsets --apk <agent APK>, then plug them in one at a time."
}
