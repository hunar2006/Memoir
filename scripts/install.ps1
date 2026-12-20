# Installs Memoir and asks which apps to connect.
# Usage: irm https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.ps1 | iex
# Unattended from a downloaded copy: .\install.ps1 -Yes
param([switch]$Yes)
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
if (-not (Test-Path -LiteralPath $memoir)) { throw "Memoir installed, but $memoir is missing. Open a new terminal and run: memoir setup" }
if ($Yes) {
    & $memoir setup --yes
} elseif (-not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
    & $memoir setup
} else {
    Write-Output 'Memoir installed. Run memoir setup in a terminal to connect apps, or memoir setup --yes for unattended setup.'
    return
}
if ($LASTEXITCODE -ne 0) { throw 'Memoir setup did not complete. Run memoir setup to try again.' }
