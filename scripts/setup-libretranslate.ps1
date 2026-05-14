$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$Venv = Join-Path $Root ".venv-libretranslate"
$Python = Join-Path $Venv "Scripts\python.exe"

if (-not (Test-Path $Python)) {
  python -m venv $Venv
}

& $Python -m pip install --upgrade pip
& $Python -m pip install libretranslate

Write-Host ""
Write-Host "LibreTranslate setup complete."
Write-Host "Run: .\scripts\start-libretranslate.ps1"
