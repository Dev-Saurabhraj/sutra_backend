# Public HTTPS address for the API, so a phone reaches it on any network and the PC's IP never matters.
#   npm run tunnel          (from backend/, with the API already running on PORT, default 4000)
# One-time setup: free ngrok account, then `ngrok config add-authtoken <token>`.
# The address is your account's fixed dev domain; set NGROK_DOMAIN in .env to pin a different one.

$ErrorActionPreference = "Stop"
$envFile = Join-Path $PSScriptRoot "..\.env"
$vars = @{}
if (Test-Path $envFile) {
  foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$') { $vars[$Matches[1]] = $Matches[2].Trim('"') }
  }
}
$port = if ($vars["PORT"]) { $vars["PORT"] } else { "4000" }

# winget adds ngrok to PATH only for new shells, so fall back to where it installs.
$ngrok = (Get-Command ngrok -ErrorAction SilentlyContinue).Source
if (-not $ngrok) {
  $ngrok = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Ngrok.Ngrok*\ngrok.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ngrok) { throw "ngrok not found. Install it: winget install Ngrok.Ngrok" }

$ngArgs = @("http", $port)
if ($vars["NGROK_DOMAIN"]) { $ngArgs += @("--url", "https://$($vars["NGROK_DOMAIN"])") }
Write-Host "Tunnel -> http://localhost:$port"
& $ngrok @ngArgs
