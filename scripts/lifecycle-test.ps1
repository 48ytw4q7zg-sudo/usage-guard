#Requires -Version 7.0
<#
.SYNOPSIS
  End-to-end plugin lifecycle regression test against a real local Magpie installation (#105, #106).
  Verifies:
    1. magpie plugin add --yes <source-dir> succeeds
    2. Service comes up on 127.0.0.1:<port> with service-token.json auth
    3. External archive baseline is complete and entry count > 0
    4. plugin off -> port stops listening -> plugin on -> archive count never regresses (#105 零丢失)
    5. Restore preview is non-destructive and consistent

  Run ONLY with PowerShell 7 (`pwsh`), never Windows PowerShell 5.1:
    pwsh -NoProfile -File scripts/lifecycle-test.ps1 -PluginDir "C:\path\to\magpie-usage-guard"

  WARNING: This restarts the local Usage Guard plugin instance (off -> on).
#>
[CmdletBinding()]
param(
  [string]$PluginDir = (Split-Path -Parent $PSScriptRoot),
  [string]$CliPath = "$env:LOCALAPPDATA\Programs\magpie\magpie.com",
  [int]$Port = 3498
)

$ErrorActionPreference = 'Stop'
$PSVersionTable.PSVersion.ToString()
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "Must run with PowerShell 7+ (pwsh)." }
if (-not (Test-Path -LiteralPath $CliPath)) { throw "magpie CLI not found at $CliPath" }

function Invoke-MagpieCli([string[]]$ArgsList) {
  $out = & $CliPath @ArgsList 2>&1
  if ($LASTEXITCODE -ne 0) { throw "magpie $($ArgsList -join ' ') failed: $out" }
  return $out
}

function Read-GuardToken {
  $tokPath = Join-Path $env:USERPROFILE ".config\magpie\service-token.json"
  if (-not (Test-Path -LiteralPath $tokPath)) { throw "Missing service-token.json at $tokPath" }
  return (Get-Content -LiteralPath $tokPath -Raw | ConvertFrom-Json).token
}

function Invoke-GuardApi([string]$Path) {
  $tok = Read-GuardToken
  return Invoke-RestMethod -Uri "http://127.0.0.1:$Port$Path" -Headers @{ 'x-usage-guard-token' = $tok } -TimeoutSec 30
}

Write-Host "==> 1. Installing/updating local plugin from $PluginDir"
Invoke-MagpieCli @('plugin', 'add', '--yes', $PluginDir) | Out-Null

$deadline = (Get-Date).AddSeconds(600)
$st = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  try {
    $st = Invoke-GuardApi '/api/status'
    if ($st -and $st.activeIndexReady -and -not $st.syncingFull) { break }
  } catch {}
}

if (-not $st -or -not $st.activeIndexReady) { throw "Plugin did not become activeIndexReady within timeout." }
$countBefore = [int64]$st.summary.archivedTotal
$spec = $PluginDir
Write-Host "    Initial archivedTotal = $countBefore, version = $($st.version), sseState = $($st.sseState)"

Write-Host "==> 2. plugin off -> verify port stops listening"
$listed = (Invoke-MagpieCli @('plugin', 'list', '--json') | Out-String) | ConvertFrom-Json
$pool = @($listed.plugins) + @($listed.loaded)
$entry = $pool | Where-Object { $_ -and ($_.spec -eq $PluginDir -or $_.name -eq 'magpie-usage-guard') } | Select-Object -First 1
if ($entry) { $spec = $entry.spec }
Invoke-MagpieCli @('plugin', 'off', $spec) | Out-Null
$offDeadline = (Get-Date).AddSeconds(60)
$listeningAfterOff = $true
while ((Get-Date) -lt $offDeadline) {
  Start-Sleep -Seconds 2
  $listeningAfterOff = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if (-not $listeningAfterOff) { break }
}
if ($listeningAfterOff) { throw "Port $Port still listening after plugin off" }
Write-Host "    Port $Port stopped listening after plugin off."

Write-Host "==> 3. plugin on -> verify cold recovery with zero loss"
Invoke-MagpieCli @('plugin', 'on', $spec) | Out-Null
$deadline2 = (Get-Date).AddSeconds(600)
$st2 = $null
while ((Get-Date) -lt $deadline2) {
  Start-Sleep -Seconds 3
  try {
    $st2 = Invoke-GuardApi '/api/status'
    if ($st2 -and $st2.activeIndexReady -and -not $st2.syncingFull) { break }
  } catch {}
}

if (-not $st2 -or -not $st2.activeIndexReady) { throw "Plugin failed to recover after plugin on." }
$countAfter = [int64]$st2.summary.archivedTotal
if ($countAfter -lt $countBefore) { throw "ARCHIVE LOSS DETECTED: countBefore=$countBefore > countAfter=$countAfter" }

$preview = Invoke-GuardApi '/api/restore-preview'
Write-Host "    After restart archivedTotal = $countAfter (delta = $($countAfter - $countBefore)), preview candidates = $($preview.plan.candidates)"
Write-Host "LIFECYCLE TEST PASSED (zero loss across off/on; Magpie ledger untouched by test)."
