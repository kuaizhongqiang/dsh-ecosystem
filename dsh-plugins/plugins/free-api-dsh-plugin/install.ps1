# dsh-free-api —— freeApiPlugin v0.1（免费模型逐 session 切换）。
#
# 域不变量：会话的模型选择可以随免费模型的可得性而变，且永远能回到用户本来的选择。
# 只有一个服务：free-api（5 个工具 free_api_list/switch/status/probe/off）。
# 方案：dsh-plugins/docs/FREE-API-PLUGIN.md；规范：dsh-plugins/docs/PLUGIN-SPEC.md。
#
# 凭证：OPENROUTER_API_KEY（走 credentials seam 或环境变量；本安装器只提示，不落盘）。
# 前置：目标 profile 的 llm-pi-ai 里已有 openrouter provider 路由（否则插件降级为只读建议）。
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileName desktop
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Only free-api
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#
# 幂等：载荷覆盖复制；patch 条目按 tool-free-api 判重跳过；卸载按节头精确剥离。
param(
  [string]$Only = '',
  [string]$ProfileName = '',
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$pkg = 'dsh-free-api'
$AllServices = @(
  @{ id = 'free-api'; files = @('index.js', 'package.json') }
)

# validate-patch.mjs（repo scripts/ 下）也复制进 profile，便于脱离 checkout 复检。
$repoScripts = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'scripts'
$validatorSource = Join-Path $repoScripts 'validate-patch.mjs'

# --- 解析 -Only ---------------------------------------------------------------
$selected = if ($Only) {
  $Only.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
} else {
  $AllServices | ForEach-Object { $_.id }
}
if (-not $selected -or $selected.Count -eq 0) {
  Write-Host 'ERROR: -Only 为空。可用服务:' ($AllServices.id -join ', ') -ForegroundColor Red
  exit 1
}
$unknown = $selected | Where-Object { $AllServices.id -notcontains $_ }
if ($unknown) {
  Write-Host ('ERROR: 未知服务: ' + ($unknown -join ', ') + '。可用: ' + ($AllServices.id -join ', ')) -ForegroundColor Red
  exit 1
}

# --- 0. 前置 ------------------------------------------------------------------
# 目标 profile 解析（PLUGIN-SPEC §4.9）：本机可能同时有 web / desktop 多个 profile，
# 硬编码 profiles\web 会「装完了但工具不存在」。解析顺序：
#   1) -ProfileName <name>
#   2) $env:DSH_PROFILE / $env:DSH_PROFILE_DIR
#   3) 进程祖先链命令行里的 profiles\<name>
#   4) $dshHome\profiles 下唯一一个带 cordis.patch.yml 的 profile
#   5) 兜底 web + 警告
function Resolve-ProfileName([string]$explicit, [string]$dshHomePath) {
  $profilesRoot = Join-Path $dshHomePath 'profiles'
  # 每个候选都要验证目录存在——陈旧的 DSH_PROFILE 不能顶上来。
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($explicit) { [void]$candidates.Add($explicit) }
  if ($env:DSH_PROFILE) { [void]$candidates.Add($env:DSH_PROFILE) }
  if ($env:DSH_PROFILE_DIR -and $env:DSH_PROFILE_DIR -match 'profiles[\\/]([^\\/]+?)[\\/]?$') { [void]$candidates.Add($Matches[1]) }
  try {
    $cur = $PID
    for ($i = 0; $i -lt 8; $i++) {
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
      if (-not $proc) { break }
      if ($proc.CommandLine -and $proc.CommandLine -match 'profiles[\\/]([A-Za-z0-9._-]+)') { [void]$candidates.Add($Matches[1]); break }
      $cur = $proc.ParentProcessId
      if (-not $cur) { break }
    }
  } catch { }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path (Join-Path (Join-Path $profilesRoot $candidate) 'cordis.patch.yml'))) { return $candidate }
  }
  $dirs = @(Get-ChildItem $profilesRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName 'cordis.patch.yml') })
  if ($dirs.Count -eq 1) { return $dirs[0].Name }
  # 显式指定但目录不存在：返回它，让后面的报错直说「profile X not found」。
  if ($explicit) { return $explicit }
  return ''
}

$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.dsh' } else { Join-Path $HOME '.dsh' }
$profileName = Resolve-ProfileName $ProfileName $dshHome

if (-not (Test-Path (Join-Path $dshHome 'profiles'))) {
  Write-Host "ERROR: no dsh profiles found under $dshHome. Is dsh installed?" -ForegroundColor Red
  Write-Host 'Install dsh first:  npm install -g @deepseek-ai/dsh   (or run via npx @deepseek-ai/dsh)'
  exit 1
}
if (-not $profileName) {
  $available = (@(Get-ChildItem (Join-Path $dshHome 'profiles') -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName 'cordis.patch.yml') }).Name) -join ', '
  Write-Host "WARN 无法确定正在运行的 profile（候选: $available），回退到 web。" -ForegroundColor Yellow
  Write-Host '     多 profile 机器请显式指定：-ProfileName <name>（会话内安装时通常能自动识别）' -ForegroundColor Yellow
  $profileName = 'web'
}
$profileDir = Join-Path (Join-Path $dshHome 'profiles') $profileName
$patchFile = Join-Path $profileDir 'cordis.patch.yml'
Write-Host "profile: $profileName -> $profileDir" -ForegroundColor Cyan

if (-not (Test-Path $profileDir)) {
  Write-Host "ERROR: profile '$profileName' not found at $profileDir" -ForegroundColor Red
  Write-Host 'Boot it once with:  dsh web   (or  npx @deepseek-ai/dsh web)' -ForegroundColor Red
  exit 1
}
if (-not (Test-Path $patchFile)) {
  Write-Host "ERROR: $patchFile not found (profile was never started?)" -ForegroundColor Red
  exit 1
}

# --- 节工具函数 ---------------------------------------------------------------
# 所有 Get-Content 必须带 -Encoding UTF8（PS 5.1 默认 ANSI，读写会把中文注释写坏）。
function Test-ProfilePatch {
  $validator = Join-Path $profileDir 'validate-patch.mjs'
  if (-not (Test-Path $validator)) { $validator = $validatorSource }
  if (-not (Test-Path $validator)) {
    Write-Host "SKIP patch validator not found (looked in profile and $validatorSource)" -ForegroundColor Yellow
    return
  }
  try {
    node $validator $patchFile
    if ($LASTEXITCODE -ne 0) { Write-Host 'WARN patch validation found a problem; fix the file before restarting' -ForegroundColor Yellow }
  } catch {
    Write-Host "WARN could not validate the patch (node unavailable): $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

function Test-ProfileHasOpenrouter {
  $cordis = Join-Path $profileDir 'cordis.yml'
  $files = @($patchFile, $cordis) | Where-Object { Test-Path $_ }
  foreach ($file in $files) {
    $text = Get-Content $file -Raw -Encoding UTF8
    if ($text -match '(?m)^\s*openrouter\s*:') { return $true }
  }
  return $false
}

function Remove-PatchSection([string]$text, [string]$header) {
  $lines = $text -split "`r?`n"
  $out = New-Object System.Collections.Generic.List[string]
  $skipping = $false
  $blockIndent = -1
  foreach ($l in $lines) {
    if (-not $skipping) {
      if ($l -match '^\s*#\s*---\s*' -and $l -like "*$header*") { $skipping = $true; continue }
      [void]$out.Add($l)
      continue
    }
    if ($l -match '^\s*#\s*---\s*') { $skipping = $false; $blockIndent = -1; [void]$out.Add($l); continue }
    if ($l -match '^\s*#') { continue }
    if ($l.Trim() -eq '') { continue }
    if ($l -match '^\s*- insert:\s*$') { $blockIndent = ($l.Length - $l.TrimStart().Length); continue }
    if ($blockIndent -ge 0 -and ($l.Length - $l.TrimStart().Length) -gt $blockIndent) { continue }
    $skipping = $false
    $blockIndent = -1
    [void]$out.Add($l)
  }
  return (($out -join "`n").TrimEnd())
}

# 设置页写的覆盖项（- id: tool-free-api + config）与插入节是两条独立 YAML 项；
# 卸载时也要剥掉，否则会留下指向已删除载荷的孤儿 override。
function Remove-PatchOverride([string]$text, [string]$toolId) {
  $lines = $text -split "`r?`n"
  $out = New-Object System.Collections.Generic.List[string]
  $i = 0
  while ($i -lt $lines.Count) {
    $line = $lines[$i]
    if ($line -match ('^\s*-\s*id:\s*' + [regex]::Escape($toolId) + '\s*$')) {
      $indent = ($line.Length - $line.TrimStart().Length)
      # 顺带删掉紧挨着、指向本插件的节头注释。
      while ($out.Count -gt 0 -and $out[$out.Count - 1] -match '^\s*#\s*---\s*.*dsh-free-api') { $out.RemoveAt($out.Count - 1) }
      $i++
      while ($i -lt $lines.Count) {
        $next = $lines[$i]
        if ($next.Trim() -eq '') { $i++; continue }
        $nextIndent = ($next.Length - $next.TrimStart().Length)
        if ($nextIndent -gt $indent) { $i++; continue }
        break
      }
      continue
    }
    [void]$out.Add($line)
    $i++
  }
  return (($out -join "`n").TrimEnd())
}

function Add-PatchEntry([string]$svcId, [string]$toolId) {
  $current = if (Test-Path $patchFile) { Get-Content $patchFile -Raw -Encoding UTF8 } else { '' }
  if ($current -match [regex]::Escape($toolId)) {
    Write-Host "SKIP $toolId already present in $patchFile" -ForegroundColor Yellow
    return
  }
  $entryText = @"

# --- ${pkg}: $svcId (native dsh) ---
# freeApiPlugin: switch one live session to the current best free model, roll back on off.
# Tools: free_api_list / free_api_switch / free_api_status / free_api_probe / free_api_off
# Default off; turn it on in Settings -> Plugins (free tiers are rate limited).
# Payload: ./plugins/$svcId/index.js
- insert:
    - id: $toolId
      name: './plugins/$svcId/index.js'
      config:
        enabled: false
"@
  # dsh 初始化的 cordis.patch.yml 是裸 "[]"；直接追加会产生非法 YAML，先剥离空数组行。
  $lines = ($current -split "`r?`n") | Where-Object { $_ -notmatch '^\s*\[\]\s*$' }
  $base = ($lines -join "`n").TrimEnd()
  $combined = if ($base) { $base + "`n" + $entryText.TrimStart() } else { $entryText.TrimStart() }
  [System.IO.File]::WriteAllText($patchFile, $combined, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "OK  profile patch entry added ($toolId) -> $patchFile" -ForegroundColor Green
  Test-ProfilePatch
}

# --- Uninstall ---------------------------------------------------------------
if ($Uninstall) {
  foreach ($id in $selected) {
    $dir = Join-Path (Join-Path $profileDir 'plugins') $id
    if (Test-Path $dir) { Remove-Item $dir -Recurse -Force; Write-Host "OK  removed $dir" -ForegroundColor Green }
    if (Test-Path $patchFile) {
      $raw = Get-Content $patchFile -Raw -Encoding UTF8
      $cleaned = Remove-PatchSection $raw "${pkg}: $id"
      $cleaned = Remove-PatchOverride $cleaned "tool-$id"
      if ($cleaned -ne $raw) {
        [System.IO.File]::WriteAllText($patchFile, ($cleaned.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "OK  patch section/override removed (${pkg}: $id)" -ForegroundColor Green
      }
    }
  }
  Write-Host ''
  Test-ProfilePatch
  Write-Host 'dsh-free-api uninstall done. Restart the web instance to take effect.' -ForegroundColor Cyan
  exit 0
}

# --- 1. 复制载荷 + 写 patch 条目 ----------------------------------------------
if (Test-Path $validatorSource) {
  Copy-Item -Path $validatorSource -Destination $profileDir -Force
  Write-Host 'OK  validate-patch.mjs copied to profile' -ForegroundColor Green
} else {
  Write-Host "SKIP patch validator not found at $validatorSource" -ForegroundColor Yellow
}
foreach ($svc in $AllServices) {
  $id = $svc.id
  if ($selected -notcontains $id) { continue }
  $pluginDir = Join-Path (Join-Path $profileDir 'plugins') $id
  New-Item -ItemType Directory -Path $pluginDir -Force | Out-Null
  foreach ($f in $svc.files) {
    $source = Join-Path (Join-Path (Join-Path $PSScriptRoot 'plugins') $id) $f
    if (-not (Test-Path $source)) {
      Write-Host "ERROR: payload file missing: $source" -ForegroundColor Red
      exit 1
    }
    Copy-Item -Path $source -Destination $pluginDir -Force
  }
  Write-Host "OK  plugin copied -> $pluginDir" -ForegroundColor Green
  Add-PatchEntry $id "tool-$id"
}

# --- 2. 收尾提示 --------------------------------------------------------------
Write-Host ''
Write-Host 'Next steps:' -ForegroundColor Cyan
Write-Host '  1. Make sure the profile has an openrouter route under llm-pi-ai, and OPENROUTER_API_KEY is set.'
Write-Host '  2. Restart the web instance (launcher_restart, or stop it and run  dsh web).'
Write-Host '  3. Settings -> Plugins -> free-api: turn on "enabled" (default off).'
Write-Host '  4. In a live session ask the model to call free_api_list / free_api_switch.'
Write-Host ('  Installed services: ' + ($selected -join ', '))
if (-not (Test-ProfileHasOpenrouter)) {
  Write-Host 'WARN profile 里没找到 openrouter provider 路由；插件会降级为只读建议，切换会报错。' -ForegroundColor Yellow
  Write-Host '     在 llm-pi-ai 的 providers 下加 openrouter（apiKeyEnv: OPENROUTER_API_KEY）。' -ForegroundColor Yellow
}
