# Runs one part of VR Fleet Rooms and restarts it if it stops. The scheduled tasks that
# install.ps1 registers start this at Windows startup; use vrfleet.ps1 to start and stop them.
# Output goes to deploy\windows\data\logs\<part>.log.
#   powershell -ExecutionPolicy Bypass -File run.ps1 -Part server     (in the foreground, for testing)
param([Parameter(Mandatory = $true)][ValidateSet("livekit", "server", "capture", "rearm")][string]$Part)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

New-Item -ItemType Directory -Force $LogDir, $RunDir | Out-Null
$log = Join-Path $LogDir "$Part.log"
$stopMarker = Join-Path $RunDir "$Part.stop"
Remove-Item $stopMarker -ErrorAction SilentlyContinue

$settings = Read-EnvFile $EnvFile
if ($settings.Count -eq 0) { Write-Log $log "== no settings at ${EnvFile}: run install.ps1"; exit 1 }
if ($Part -eq "rearm" -and (Get-Setting $settings "REARM" "on") -eq "off") { Write-Log $log "== REARM=off: not running"; exit 0 }
$spec = Set-PartEnvironment $Part $settings
$exe = Resolve-Tool $spec.Tool
if (-not $exe) { Write-Log $log "== $($spec.Tool) not found: run install.ps1"; exit 1 }

[IO.File]::WriteAllText((Join-Path $RunDir "$Part.supervisor.pid"), "$PID", $Utf8)
$delay = 5
while ($true) {
  Stop-ChildProcess $Part   # left over from an earlier run
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 20MB) { Move-Item $log "$log.1" -Force }
  Write-Log $log "== starting $Part as ${env:USERDOMAIN}\${env:USERNAME}: $exe $($spec.Args)"
  $started = Get-Date
  # cmd.exe appends the output to the log as plain bytes (PowerShell 5.1 would rewrite it as UTF-16).
  $cmdline = "/d /s /c `"`"$exe`" $($spec.Args) >> `"$log`" 2>&1`""
  $p = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList $cmdline `
    -WorkingDirectory $spec.Dir -WindowStyle Hidden -PassThru
  $null = $p.Handle   # keeps the exit code readable
  [IO.File]::WriteAllText((Join-Path $RunDir "$Part.pid"), "$($p.Id)", $Utf8)
  $p.WaitForExit()
  Remove-Item (Join-Path $RunDir "$Part.pid") -ErrorAction SilentlyContinue
  Write-Log $log "== $Part exited (code $($p.ExitCode))"
  if (Test-Path $stopMarker) {
    Remove-Item $stopMarker -ErrorAction SilentlyContinue
    Write-Log $log "== stopped"
    break
  }
  # Back off when it keeps failing straight away; reset after a good run.
  if (((Get-Date) - $started).TotalSeconds -lt 30) { $delay = [Math]::Min($delay * 2, 60) } else { $delay = 5 }
  Write-Log $log "== restarting in $delay s"
  for ($i = 0; $i -lt $delay; $i++) {
    if (Test-Path $stopMarker) { break }
    Start-Sleep -Seconds 1
  }
  if (Test-Path $stopMarker) { Remove-Item $stopMarker -ErrorAction SilentlyContinue; Write-Log $log "== stopped"; break }
}
Remove-Item (Join-Path $RunDir "$Part.supervisor.pid") -ErrorAction SilentlyContinue
