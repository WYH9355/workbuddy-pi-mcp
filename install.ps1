#Requires -Version 5.1
<#
.SYNOPSIS
  Install workbuddy-pi-mcp: Pi CLI (1.x) + pi-codebuddy-oauth + WorkBuddy mcp.json entry.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -ApiKey "ck_xxx"
#>
[CmdletBinding()]
param(
  [string]$ApiKey = $env:CODEBUDDY_API_KEY,
  [switch]$SkipPiInstall,
  [string]$ServerJs = (Join-Path $PSScriptRoot 'server.js')
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $ServerJs)) { throw "server.js not found: $ServerJs" }

function Find-NodeExe {
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $wb = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
  if (Test-Path $wb) {
    $n = Get-ChildItem $wb -Directory | Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($n) { return $n }
  }
  throw 'Node.js 20+ not found. Install Node.js first (or run inside WorkBuddy where its bundled node exists).'
}

$node = Find-NodeExe
$nodeDir = Split-Path $node
$npm = Join-Path $nodeDir 'npm.cmd'
$pi = Join-Path $nodeDir 'pi.cmd'
if (-not (Test-Path $npm)) { throw "npm.cmd not found next to node: $nodeDir" }
"node: $node"

if (-not $SkipPiInstall) {
  $needPi = $true
  if (Test-Path $pi) {
    $ver = (& $pi --version 2>$null | Select-Object -Last 1)
    if ($ver -match '^(\d+)\.' -and [int]$Matches[1] -ge 1) {
      "pi $ver already installed"
      $needPi = $false
    }
  }
  if ($needPi) {
    'Removing legacy @mariozechner/pi-coding-agent (0.x breaks tools with oauth 1.x)...'
    & $npm uninstall -g @mariozechner/pi-coding-agent 2>$null | Out-Null
    'Installing @earendil-works/pi-coding-agent ...'
    & $npm install -g @earendil-works/pi-coding-agent
  }
  'Installing Pi extension pi-codebuddy-oauth ...'
  & $pi install 'npm:@tychenjiajun/pi-codebuddy-oauth'
}

if ($ApiKey) {
  setx CODEBUDDY_API_KEY $ApiKey | Out-Null
  'CODEBUDDY_API_KEY written to user environment (new terminals / restarted WorkBuddy will see it).'
} else {
  'No API key given. Set it with:  setx CODEBUDDY_API_KEY "ck_..."'
}

# Merge pi-agent into ~/.workbuddy/mcp.json (keeps other servers untouched).
$cfgPath = Join-Path $env:USERPROFILE '.workbuddy\mcp.json'
$cfgDir = Split-Path $cfgPath
if (-not (Test-Path $cfgDir)) { New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null }
$cfg = $null
if (Test-Path $cfgPath) {
  try { $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $cfg = $null }
}
if (-not $cfg) { $cfg = [pscustomobject]@{} }
if (-not ($cfg.PSObject.Properties.Name -contains 'mcpServers') -or -not $cfg.mcpServers) {
  $cfg | Add-Member -NotePropertyName 'mcpServers' -NotePropertyValue ([pscustomobject]@{}) -Force
}
$entry = [pscustomobject]@{
  command = $node
  args    = @($ServerJs)
}
$cfg.mcpServers | Add-Member -NotePropertyName 'pi-agent' -NotePropertyValue $entry -Force
$json = $cfg | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText($cfgPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
"Updated $cfgPath  ->  mcpServers.pi-agent"

''
'Done. Next:'
'  1. Open the MCP connector page in your client and trust/enable "pi-agent" (toggle off/on to reload after changes).'
'  2. If WorkBuddy was already running, restart it (or toggle the connector) so it spawns the new server.'
'  3. Ask the assistant: 用 pi_run 跑一句 echo pi-tool-works'
