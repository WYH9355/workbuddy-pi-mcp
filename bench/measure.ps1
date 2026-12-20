#Requires -Version 5.1
<#
.SYNOPSIS
  WorkBuddy vs Pi token report.
  Reads WorkBuddy session log (SseMonitor usage lines) and aggregates per-turn token usage;
  optionally prints Pi-side usage for a given Pi session id from ~/.pi/agent/sessions/*.jsonl.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\measure.ps1 -Last 8
  powershell -ExecutionPolicy Bypass -File .\measure.ps1 -FetchSession 01a2918e-27bd-7575-836f-cd5c4c71c4de
#>
param(
  [int]$Last = 10,
  [string]$FetchSession = '',
  [string]$LogPath = '',
  [string]$Date = (Get-Date -Format 'yyyy-MM-dd')
)
$ErrorActionPreference = 'Stop'

function Get-WbTurnUsage {
  param([string]$Path, [int]$Take)
  $rows = [ordered]@{}
  Get-Content $Path | ForEach-Object {
    $j = $_
    if ($j -notmatch '"input_tokens":\d+' -or $j -notmatch '"conversation_request_id"') { return }
    $ts  = if ($j -match '^\[([\d/]+ ([\d:.]+))\]') { $Matches[2] } else { '?' }
    $rid = [regex]::Match($j, '"conversation_request_id":"([^"]+)"').Groups[1].Value
    $in  = [int][regex]::Match($j, '"input_tokens":(\d+)').Groups[1].Value
    $out = [int][regex]::Match($j, '"output_tokens":(\d+)').Groups[1].Value
    $cr  = [int][regex]::Match($j, '"cached_read_tokens":(\d+)').Groups[1].Value
    if (-not $rid) { return }
    if (-not $rows.Contains($rid)) {
      $rows[$rid] = [pscustomobject]@{ first = $ts; last = $ts; steps = 0; input = 0; output = 0; cached = 0 }
    }
    $r = $rows[$rid]
    $r.last = $ts; $r.steps++; $r.input += $in; $r.output += $out; $r.cached += $cr
  }
  $rows.Values | Sort-Object last | Select-Object -Last $Take
}

if (-not $LogPath) {
  $dir = Join-Path $env:USERPROFILE ('.workbuddy\logs\' + $Date)
  if (-not (Test-Path $dir)) { throw "log dir not found: $dir" }
  $f = Get-ChildItem $dir -Filter '*__*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $f) { throw "no session log under $dir" }
  $LogPath = $f.FullName
}
"# WorkBuddy log: $LogPath"
$turns = Get-WbTurnUsage -Path $LogPath -Take $Last
$turns | ForEach-Object {
  $uncached = $_.input - $_.cached
  '{0} -> {1} | steps={2,2} | in={3,9} (cached={4,9}, uncached={5,7}) out={6,6} | total={7,9}' -f `
    $_.first, $_.last, $_.steps, $_.input, $_.cached, $uncached, $_.output, ($_.input + $_.output)
}

if ($FetchSession) {
  $root = Join-Path $env:USERPROFILE '.pi\agent\sessions'
  $file = Get-ChildItem $root -Recurse -File -Filter ("*" + $FetchSession + "*") -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $file) { "Pi session ${FetchSession}: file not found under $root"; return }
  $agg = [pscustomobject]@{ steps = 0; input = 0; output = 0; cacheRead = 0; reasoning = 0; total = 0 }
  Get-Content $file.FullName | ForEach-Object {
    try { $e = $_ | ConvertFrom-Json } catch { return }
    if ($e.type -eq 'message' -and $e.message.role -eq 'assistant' -and $e.message.usage) {
      $u = $e.message.usage
      $agg.steps++; $agg.input += [int]$u.input; $agg.output += [int]$u.output
      $agg.cacheRead += [int]$u.cacheRead; $agg.reasoning += [int]$u.reasoning; $agg.total += [int]$u.totalTokens
    }
  }
  "Pi session $FetchSession | steps=$($agg.steps) | input=$($agg.input) (cacheRead=$($agg.cacheRead)) out=$($agg.output) reasoning=$($agg.reasoning) | total=$($agg.total)"
}
