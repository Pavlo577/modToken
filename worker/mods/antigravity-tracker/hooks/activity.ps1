# Token Tracker activity hook for Antigravity CLI on Windows (PowerShell): SessionStart, PreInvocation, Stop.
# Stop also sends the token counts of each model call to POST /v1/logs (headless `agy -p` never runs statusLine). From each
# transcript line only step_index, created_at, model, input_tokens, cache_read_tokens and output_tokens are kept.
# Reads only conversationId, workspacePaths (locally, for git origin remote only) and transcriptPath from stdin; never lastUserInput.
param([string]$EventName = '')
$ErrorActionPreference = 'Stop'

$cliDir = if ($env:ANTIGRAVITY_CLI_DIR) { $env:ANTIGRAVITY_CLI_DIR } else { Join-Path $HOME '.gemini\antigravity-cli' }
$data = if ($env:ANTIGRAVITY_TRACKER_DIR) { $env:ANTIGRAVITY_TRACKER_DIR } else { Join-Path $cliDir 'token-tracker' }
$actDir = Join-Path $data 'activity'
$stateDir = Join-Path $data 'state'

function Load-Json($p) {
  if (-not (Test-Path $p)) { return @{} }
  try {
    $o = Get-Content -Raw -Encoding UTF8 $p | ConvertFrom-Json
    if ($null -eq $o) { return @{} }
    return $o
  } catch { return @{} }
}

function Save-Json($p, $obj) {
  New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null
  $tmp = "$p.tmp.$PID"
  [System.IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Depth 8 -Compress), (New-Object System.Text.UTF8Encoding $false))
  Move-Item -Force $tmp $p
}

function Call-Api($site, $tok, $path, $body) {
  $headers = @{ 'x-device-token' = $tok; 'user-agent' = 'modToken-antigravity/1.0' }
  if ($env:COMPUTERNAME) { $headers['x-device-host'] = $env:COMPUTERNAME }
  if ($null -eq $body) { return Invoke-RestMethod -Uri ($site + $path) -Method Get -Headers $headers -TimeoutSec 5 }
  $json = $body | ConvertTo-Json -Depth 8 -Compress
  return Invoke-RestMethod -Uri ($site + $path) -Method Post -ContentType 'application/json' -Headers $headers -Body $json -TimeoutSec 5
}

function Get-Project($paths, $mode) {
  if ($mode -ne 'name' -and $mode -ne 'hash') { return @($null, $(if ($mode -eq 'off') { 'off' } else { 'config_failed' })) }
  $cwd = if ($paths -and @($paths).Count -gt 0) { [string]@($paths)[0] } else { '' }
  if (-not $cwd) { return @($null, 'no_repo') }
  $d = [System.IO.Path]::GetFullPath($cwd)
  $gd = $null; $root = $null
  while ($d) {
    $g = Join-Path $d '.git'
    if (Test-Path -PathType Container $g) { $gd = $g; $root = $d; break }
    if (Test-Path -PathType Leaf $g) {
      $line = (Get-Content -Raw $g).Trim()
      if ($line -match '^gitdir:\s*(.+)$') {
        $gd = [System.IO.Path]::GetFullPath((Join-Path $d $Matches[1].Trim()))
        $common = Join-Path $gd 'commondir'
        if (Test-Path -PathType Leaf $common) { $gd = [System.IO.Path]::GetFullPath((Join-Path $gd (Get-Content -Raw $common).Trim())) }
        $root = $d; break
      }
    }
    $up = Split-Path $d
    if ($up -eq $d) { break }
    $d = $up
  }
  if (-not $gd) { return @($null, 'no_repo') }
  $remote = $null
  $cfgFile = Join-Path $gd 'config'
  if (Test-Path $cfgFile) {
    $cur = $null; $remotes = @{}
    foreach ($l in (Get-Content $cfgFile)) {
      $t = $l.Trim()
      if ($t -match '^\[remote\s+"([^"]+)"\]$') { $cur = $Matches[1] }
      elseif ($t.StartsWith('[')) { $cur = $null }
      elseif ($cur -and $t -match '^url\s*=\s*(.+)$' -and -not $remotes.ContainsKey($cur)) { $remotes[$cur] = $Matches[1].Trim() }
    }
    if ($remotes.ContainsKey('origin')) { $remote = $remotes['origin'] } elseif ($remotes.Count -gt 0) { $remote = ($remotes.Values | Select-Object -First 1) }
  }
  if ($mode -eq 'name' -and $remote -and $remote -match '[:/]([\w.-]+)/([\w.-]+?)(?:\.git)?/?$') { return @("$($Matches[1])/$($Matches[2])", $null) }
  $src = if ($remote) { $remote } else { $root }
  $bytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($src))
  $hex = ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant().Substring(0, 12)
  return @("h:$hex", $null)
}

try {
  if ($EventName -notin @('SessionStart', 'PreInvocation', 'Stop')) { Write-Output '{}'; exit 0 }
  $raw = [Console]::In.ReadToEnd()
  $hook = if ($raw.Trim()) { $raw | ConvertFrom-Json } else { @{} }
  $sid = if ($hook.conversationId) { [string]$hook.conversationId } elseif ($hook.sessionId) { [string]$hook.sessionId } else { '' }
  if (-not ($sid -match '^[\w-]{1,80}$')) { Write-Output '{}'; exit 0 }
  $cfg = Load-Json (Join-Path $data 'config.json')
  $site = if ($cfg.site) { ([string]$cfg.site).TrimEnd('/') } else { '' }
  $tok = if ($cfg.token) { [string]$cfg.token } else { '' }
  if (-not ($site -match '^https?://') -or -not $tok) { Write-Output '{}'; exit 0 }

  $stPath = Join-Path $actDir "$sid.json"
  $st = Load-Json $stPath
  $at = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  $started = if ($st.started_at) { [string]$st.started_at } else { $at }

  if ($EventName -eq 'SessionStart') {
    $proj = $st.project; $note = $st.project_note
    if ($null -eq $proj -and $null -eq $note) {
      $mode = try { [string](Call-Api $site $tok '/v1/config' $null).project } catch { 'config_failed' }
      $proj, $note = Get-Project $hook.workspacePaths $mode
    }
    $stateOut = @{ started_at = $started; project = $proj; project_note = $note; sent = $true; turn_seq = if ($st.turn_seq) { [int]$st.turn_seq } else { 0 }; last_end = $st.last_end; usage_step = $st.usage_step }
    Save-Json $stPath $stateOut
    Call-Api $site $tok '/v1/activity' @{ provider = 'antigravity'; session = @{ id = $sid; started_at = $started; project = $proj; project_note = $note } } | Out-Null
  } elseif ($EventName -eq 'PreInvocation') {
    if (-not $st.turn) {
      $seq = $(if ($st.turn_seq) { [int]$st.turn_seq } else { 0 }) + 1
      $think = if ($st.last_end) { [Math]::Max(0, [int64]([DateTimeOffset]::Parse($at) - [DateTimeOffset]::Parse([string]$st.last_end)).TotalMilliseconds) } else { $null }
      $turn = @{ id = "$($sid.Substring(0, [Math]::Min(36, $sid.Length)))-t$seq-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"; start = $at; think_ms = $think }
      Save-Json $stPath @{ started_at = $started; project = $st.project; project_note = $st.project_note; sent = [bool]$st.sent; turn_seq = $seq; turn = $turn; last_end = $st.last_end; usage_step = $st.usage_step }
    }
  } elseif ($EventName -eq 'Stop') {
    $usageStep = if ($null -ne $st.usage_step) { [int]$st.usage_step } else { -1 }
    $path = [string]$hook.transcriptPath
    if (-not $path -or -not (Test-Path -PathType Leaf $path)) { $path = Join-Path $cliDir "brain\$sid\.system_generated\logs\transcript.jsonl" }
    $usage = @()
    if (Test-Path -PathType Leaf $path) {
      foreach ($line in (Get-Content -Encoding UTF8 $path)) {
        if (-not $line.Contains('_tokens"')) { continue }
        try { $r = $line | ConvertFrom-Json } catch { continue }
        if ($null -eq $r.step_index) { continue }
        $inp = [Math]::Max(0, [int64]$r.input_tokens); $read = [Math]::Max(0, [int64]$r.cache_read_tokens); $outp = [Math]::Max(0, [int64]$r.output_tokens)
        if (-not ($inp -or $read -or $outp)) { continue }
        $model = if ([string]$r.model -cmatch '^[a-z0-9._-]{1,100}$') { [string]$r.model } else { 'unknown' }
        $usage += @{ step = [int]$r.step_index; at = $r.created_at; model = $model; input = $inp; read = $read; output = $outp }
      }
    }
    $sl = Load-Json (Join-Path $stateDir "$sid.json")
    # statusline.ps1 sends the tokens of a conversation it has a seq for.
    $new = if (-not $sl.seq) { @($usage | Where-Object { $_.step -gt $usageStep }) } else { @() }
    if ($new.Count -gt 0) {
      try {
        $promptId = if ($st.turn -and $st.turn.id) { [string]$st.turn.id } else { "$($sid.Substring(0, [Math]::Min(36, $sid.Length)))-t0" }
        $records = @(foreach ($u in $new) {
          $when = try { [DateTimeOffset]([datetime]$u.at).ToUniversalTime() } catch { [DateTimeOffset]::UtcNow }
          $attrs = @()
          foreach ($p in @(@('event.name', 'antigravity.api_request'), @('session.id', $sid), @('prompt.id', $promptId), @('request_id', "${sid}:t:$($u.step)"), @('model', $u.model), @('query_source', 'repl_main_thread'))) { $attrs += @{ key = $p[0]; value = @{ stringValue = $p[1] } } }
          foreach ($p in @(@('input_tokens', $u.input), @('output_tokens', $u.output), @('cache_read_tokens', $u.read), @('cache_creation_tokens', 0))) { $attrs += @{ key = $p[0]; value = @{ intValue = [string]$p[1] } } }
          @{ timeUnixNano = [string]($when.ToUnixTimeMilliseconds() * 1000000); attributes = $attrs }
        })
        $logs = @{ resourceLogs = @(@{ resource = @{ attributes = @(@{ key = 'service.name'; value = @{ stringValue = 'antigravity-cli' } }) }; scopeLogs = @(@{ logRecords = $records }) }) }
        $json = $logs | ConvertTo-Json -Depth 12 -Compress
        Invoke-RestMethod -Uri ($site + '/v1/logs') -Method Post -ContentType 'application/json' -Headers @{ 'x-device-token' = $tok; 'user-agent' = 'modToken-antigravity/1.0' } -Body $json -TimeoutSec 5 | Out-Null
        $usageStep = $new[-1].step
      } catch {}
    }
    $keep = @{ started_at = $started; project = $st.project; project_note = $st.project_note; sent = [bool]$st.sent; turn_seq = if ($st.turn_seq) { [int]$st.turn_seq } else { 0 }; last_end = $st.last_end; turn = $st.turn; usage_step = $usageStep }
    Save-Json $stPath $keep
    if ($st.turn -and $st.turn.start) {
      $ctx = $sl.last_context
      $ctxTokens = if ($ctx -and $null -ne $ctx.tokens) { $ctx.tokens } elseif ($usage.Count -gt 0) { $usage[-1].input + $usage[-1].read } else { $null }
      $wall = [Math]::Max(0, [int64]([DateTimeOffset]::Parse($at) - [DateTimeOffset]::Parse([string]$st.turn.start)).TotalMilliseconds)
      $row = @{ id = [string]$st.turn.id; session = $sid; ts = [string]$st.turn.start; wall_ms = $wall; think_ms = $st.turn.think_ms; outcome = 'answer'; context_tokens = $ctxTokens; context_window = if ($ctx) { $ctx.window } else { $null }; context_pct = if ($ctx) { $ctx.pct } else { $null } }
      $body = @{ provider = 'antigravity'; turns = @($row) }
      if (-not $st.sent) { $body.session = @{ id = $sid; started_at = $started; project = $st.project; project_note = $st.project_note } }
      Save-Json $stPath @{ started_at = $started; project = $st.project; project_note = $st.project_note; sent = $true; turn_seq = if ($st.turn_seq) { [int]$st.turn_seq } else { 0 }; last_end = $at; usage_step = $usageStep }
      Call-Api $site $tok '/v1/activity' $body | Out-Null
      $q = Load-Json (Join-Path $data 'queue.json')
      if (($q.records -and @($q.records).Count -gt 0) -or $q.limits) {
        $sl = Join-Path $PSScriptRoot 'statusline.ps1'
        if (Test-Path $sl) { Start-Process -WindowStyle Hidden -FilePath 'powershell' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $sl, '-Flush') | Out-Null }
      }
    }
  }
} catch {}
Write-Output '{}'
exit 0
