# Shared by install.ps1, run.ps1 and vrfleet.ps1 (dot-sourced). Windows PowerShell 5.1.

$Here = $PSScriptRoot
$Repo = (Resolve-Path (Join-Path $Here "..\..")).Path
$Data = Join-Path $Here "data"
$RunDir = Join-Path $Data "run"
$LogDir = Join-Path $Data "logs"
$EnvFile = Join-Path $Here ".env"
$Parts = @("livekit", "server", "capture", "rearm")
$TaskPath = "\VR Fleet Rooms\"
$FirewallGroup = "VR Fleet Rooms"
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Read-EnvFile([string]$Path) {
  # KEY=value lines; comments, blank lines skipped; surrounding quotes removed.
  $values = @{}
  if (-not (Test-Path $Path)) { return $values }
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    $t = $line.Trim()
    if ($t -eq "" -or $t.StartsWith("#") -or -not $t.Contains("=")) { continue }
    $i = $t.IndexOf("=")
    $k = $t.Substring(0, $i).Trim()
    $v = $t.Substring($i + 1).Trim()
    if ($v.Length -ge 2 -and ($v[0] -eq '"' -or $v[0] -eq "'") -and $v[$v.Length - 1] -eq $v[0]) {
      $v = $v.Substring(1, $v.Length - 2)
    }
    $values[$k] = $v
  }
  return $values
}

function Get-Setting($Settings, [string]$Key, [string]$Default = "") {
  if ($Settings.ContainsKey($Key) -and $Settings[$Key] -ne "") { return $Settings[$Key] }
  return $Default
}

function Get-Tools {
  # Full paths of node, python and adb, recorded by install.ps1 (scheduled tasks may not get the
  # same PATH as an interactive window).
  $f = Join-Path $Data "tools.json"
  if (Test-Path $f) { return (Get-Content $f -Raw | ConvertFrom-Json) }
  return $null
}

function Resolve-Tool([string]$Name) {
  $t = Get-Tools
  if ($t -and $t.$Name -and (Test-Path $t.$Name)) { return $t.$Name }
  $c = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { return $c.Source }
  return $null
}

function Set-ToolPath {
  # Put node, python and adb first on PATH, so child processes (the capture host runs "adb") find them.
  foreach ($name in "adb", "python", "node") {
    $p = Resolve-Tool $name
    if ($p) { $env:PATH = (Split-Path $p) + ";" + $env:PATH }
  }
}

function Get-PartSpec([string]$Part, $Settings) {
  $lan = Get-Setting $Settings "LAN_IP"
  $common = @{ NODE_ENV = "production"; LIVEKIT_URL = "ws://127.0.0.1:7880" }
  switch ($Part) {
    "livekit" {
      return @{ Dir = "$Repo\capture"; Tool = "node"; Args = "scripts/livekit.mjs"
        Env = @{ LIVEKIT_BIND = "0.0.0.0"; LIVEKIT_NODE_IP = $lan } }
    }
    "server" {
      return @{ Dir = "$Repo\server"; Tool = "node"; Args = "--import tsx src/main.ts"
        Env = $common + @{
          HOST = "0.0.0.0"; PORT = "8080"
          PGLITE_DIR = "$Data\pglite"; STOP_FILE = "$RunDir\stop-server"
          CAPTURE_URL = "http://127.0.0.1:8090"
          LIVEKIT_PUBLIC_URL = (Get-Setting $Settings "LIVEKIT_PUBLIC_URL" "ws://${lan}:7880")
        } }
    }
    "capture" {
      return @{ Dir = "$Repo\capture"; Tool = "node"; Args = "--import tsx src/main.ts"
        Env = $common + @{ SERVER_URL = "http://127.0.0.1:8080" } }
    }
    "rearm" {
      return @{ Dir = $Repo; Tool = "python"; Args = "dock_rearm.py --state `"$Data\armed.json`""; Env = @{} }
    }
  }
  throw "unknown part $Part"
}

function Set-PartEnvironment([string]$Part, $Settings) {
  # Every setting from .env, then what this part needs on top.
  foreach ($k in $Settings.Keys) { Set-Item "env:$k" $Settings[$k] }
  $spec = Get-PartSpec $Part $Settings
  foreach ($k in $spec.Env.Keys) { Set-Item "env:$k" $spec.Env[$k] }
  Set-ToolPath
  return $spec
}

function Write-Log([string]$Path, [string]$Message) {
  [IO.File]::AppendAllText($Path, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message`r`n", $Utf8)
}

function Get-ChildProcess([string]$Part) {
  # The cmd.exe that run.ps1 started for this part (node or python runs under it), or $null.
  $f = Join-Path $RunDir "$Part.pid"
  if (-not (Test-Path $f)) { return $null }
  $id = [int](Get-Content $f -Raw).Trim()
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq "cmd") { return $p }
  return $null
}

function Stop-ChildProcess([string]$Part, [int]$GraceSeconds = 0) {
  $p = Get-ChildProcess $Part
  if (-not $p) { return }
  if ($Part -eq "server" -and $GraceSeconds -gt 0) {
    # Ask the server to close its database cleanly (STOP_FILE), then wait.
    [IO.File]::WriteAllText((Join-Path $RunDir "stop-server"), "stop", $Utf8)
    if ($p.WaitForExit($GraceSeconds * 1000)) { return }
  }
  & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null
}

function Get-PartTask([string]$Part) {
  return Get-ScheduledTask -TaskPath $TaskPath -TaskName "VR Fleet $Part" -ErrorAction SilentlyContinue
}

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-LocalIPv4 {
  return @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress })
}

function Get-DefaultLanIp {
  # The address on the interface with the default route (the network the headsets are on).
  $route = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1
  if ($null -eq $route) { return $null }
  return (Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 | Select-Object -First 1).IPAddress
}

function Stop-Part([string]$Part) {
  # Tell the supervisor (run.ps1) not to restart, stop the process (the server cleanly), then the task.
  New-Item -ItemType Directory -Force $RunDir | Out-Null
  $marker = Join-Path $RunDir "$Part.stop"
  [IO.File]::WriteAllText($marker, "stop", $Utf8)
  Stop-ChildProcess $Part 20
  $sp = Join-Path $RunDir "$Part.supervisor.pid"
  if (Test-Path $sp) {
    $s = Get-Process -Id ([int](Get-Content $sp -Raw).Trim()) -ErrorAction SilentlyContinue
    if ($s -and $s.ProcessName -eq "powershell" -and -not $s.WaitForExit(5000)) { Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue }
  }
  $task = Get-PartTask $Part
  if ($task -and $task.State -eq "Running") { Stop-ScheduledTask -InputObject $task }
  Stop-ChildProcess $Part
  Remove-Item $marker, $sp -ErrorAction SilentlyContinue
}

function Start-Part([string]$Part) {
  $task = Get-PartTask $Part
  if (-not $task) { Write-Host "  no startup task for ${Part}: run install.ps1" -ForegroundColor Yellow; return }
  Remove-Item (Join-Path $RunDir "$Part.stop") -ErrorAction SilentlyContinue
  if ($task.State -ne "Running") { Start-ScheduledTask -InputObject $task }
}

function Get-PortOwner([int]$Port) {
  # The process listening on a local TCP port, or $null.
  $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { return $null }
  return Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
}

function Invoke-Quiet([string]$Exe, [string[]]$ArgList) {
  # Runs a program and returns its output lines, without PowerShell 5.1 turning stderr into errors.
  $old = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { $out = & $Exe @ArgList 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
  return @($out)
}
