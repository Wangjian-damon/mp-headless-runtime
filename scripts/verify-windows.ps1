# Windows x64 5-Minute Turnkey Acceptance & Reviewer Package Generator
# Usage in PowerShell inside the extracted offline bundle (or repo root):
#   powershell -ExecutionPolicy Bypass -File .\verify-windows.ps1
#   powershell -ExecutionPolicy Bypass -File .\verify-windows.ps1 -OpenReport

param(
  [switch]$OpenReport
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$env:LANG = "C.UTF-8"

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (Test-Path (Join-Path $Dir "src\cli.mjs")) {
  $Root = $Dir
} else {
  $Root = Split-Path -Parent $Dir
}
Set-Location $Root

Write-Host "=== [1/2] Running offline install & environment check ==="
if (Test-Path (Join-Path $Root "install-offline.ps1")) {
  & (Join-Path $Root "install-offline.ps1")
}

Write-Host "=== [2/2] Running 6-gate Windows Platform Acceptance & generating Reviewer HTML ==="
$outDir = Join-Path $Root "acceptance-win32-x64"
$acceptJson = node src/cli.mjs accept-platform --root "$Root" --out "$outDir" | Out-String
Write-Host $acceptJson
$res = $acceptJson | ConvertFrom-Json

Write-Host ""
Write-Host "============================================================"
Write-Host "Windows Acceptance Verdict : $($res.verdict)"
Write-Host "Reviewer HTML (send/open)  : $($res.htmlReport)"
Write-Host "Machine Audit JSON         : $($res.summaryJson)"
Write-Host "============================================================"

if ($OpenReport -and (Test-Path $res.htmlReport)) {
  Start-Process $res.htmlReport
}

if (-not $res.overallOk) {
  exit 1
}
