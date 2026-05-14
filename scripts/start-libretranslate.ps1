$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$LibreTranslate = Join-Path $Root ".venv-libretranslate\Scripts\libretranslate.exe"

if (-not (Test-Path $LibreTranslate)) {
  Write-Error "LibreTranslate virtual environment was not found. Run .\scripts\setup-libretranslate.ps1 first."
}

& $LibreTranslate --host 127.0.0.1 --port 5000 --load-only en,ja,zh-Hans,de,fr,ko
