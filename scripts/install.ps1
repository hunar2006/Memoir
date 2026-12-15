# Installs Memoir and connects it to every supported app on this computer.
# Usage: irm https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.ps1 | iex
$ErrorActionPreference = "Stop"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Memoir needs Node 22.13 or newer. Install it from https://nodejs.org, then run this again." }
$version = [version](((node --version).TrimStart("v")) -replace "-.*$", "")
if ($version -lt [version]"22.13.0") { throw "Memoir needs Node 22.13 or newer; you have $version." }

# Call the .cmd shims: under the default execution policy, PowerShell refuses
# to run npm.ps1 and memoir.ps1 ("running scripts is disabled on this system").
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { throw "npm was not found. Reinstall Node from https://nodejs.org with npm included, then run this again." }
& $npm.Source install -g https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz
if ($LASTEXITCODE -ne 0) { throw "npm install failed." }

$memoir = Join-Path (& $npm.Source prefix -g).Trim() "memoir.cmd"
if (-not (Test-Path -LiteralPath $memoir)) { throw "Memoir installed, but $memoir is missing. Open a new terminal and run: memoir setup --hooks" }
# --hooks keeps setup from stopping to ask; it is the same as answering yes.
& $memoir setup --hooks
