# Multi-Agent Hub 一键启动：后台拉起 18900 面板服务并打开浏览器
$ErrorActionPreference = "SilentlyContinue"
$hubRoot = $PSScriptRoot
$cfgPath = Join-Path $hubRoot "hub.config.json"
# Fresh checkout: read the default port from the same template Node will initialize.
if (-not (Test-Path -LiteralPath $cfgPath)) {
  $cfgPath = Join-Path $hubRoot "hub.config.example.json"
}
$panelPort = 18900
try {
  $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.panelPort) { $panelPort = [int]$cfg.panelPort }
} catch {}
$url = "http://localhost:$panelPort"

# 面板服务（默认 18900）没起就后台启动
$panelUp = Test-NetConnection -ComputerName 127.0.0.1 -Port $panelPort -InformationLevel Quiet
if (-not $panelUp) {
  $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if (-not $nodeExe) { $nodeExe = "node.exe" }
  Start-Process -FilePath $nodeExe `
    -ArgumentList "`"$hubRoot\src\server.mjs`"" `
    -WorkingDirectory $hubRoot `
    -WindowStyle Hidden
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-NetConnection -ComputerName 127.0.0.1 -Port $panelPort -InformationLevel Quiet) { break }
  }
}

Start-Process $url