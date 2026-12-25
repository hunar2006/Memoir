# Installs Memoir and asks which apps to connect.
# Usage: irm https://github.com/hunar2006/Memoir/releases/download/vX.Y.Z/install.ps1 | iex
# Unattended from a downloaded copy: .\install.ps1 -Yes
param([switch]$Yes)
$ErrorActionPreference = "Stop"
$MemoirVersion = "__MEMOIR_VERSION__" # filled in by the release workflow
$base = if ($MemoirVersion -eq "__MEMOIR_VERSION__") { "https://github.com/hunar2006/Memoir/releases/latest/download" } else { "https://github.com/hunar2006/Memoir/releases/download/v$MemoirVersion" }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Memoir needs Node 22.13 or newer. Install it from https://nodejs.org, then run this again." }
$version = [version](((node --version).TrimStart("v")) -replace "-.*$", "")
if ($version -lt [version]"22.13.0") { throw "Memoir needs Node 22.13 or newer; you have $version." }

# Call the .cmd shims: under the default execution policy, PowerShell refuses
# to run npm.ps1 and memoir.ps1 ("running scripts is disabled on this system").
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { throw "npm was not found. Reinstall Node from https://nodejs.org with npm included, then run this again." }
$dir = Join-Path ([IO.Path]::GetTempPath()) ("memoir-install-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
$progress = $ProgressPreference
$ProgressPreference = "SilentlyContinue" # PowerShell 5.1 downloads crawl while drawing progress
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $tgz = Join-Path $dir "memoir.tgz"
  $sums = Join-Path $dir "SHA256SUMS"
  Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
  Invoke-WebRequest -UseBasicParsing -Uri "$base/memoir.tgz" -OutFile $tgz
  # Fail closed: install nothing unless memoir.tgz matches its one line in SHA256SUMS.
  $expected = @(Get-Content -LiteralPath $sums | ForEach-Object { if ($_.Trim() -cmatch '^([0-9a-f]{64}) [ *]memoir\.tgz$') { $Matches[1] } })
  if ($expected.Count -ne 1) { throw "The release SHA256SUMS has no single entry for memoir.tgz. Nothing was installed." }
  # Use .NET directly: Get-FileHash is not available in every PowerShell host.
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::OpenRead($tgz)
    try {
      $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "").ToLowerInvariant()
    } finally {
      $stream.Dispose()
    }
  } finally {
    $sha.Dispose()
  }
  if ($actual -cne $expected[0]) { throw "The downloaded memoir.tgz does not match the release checksum. Nothing was installed." }
  & $npm.Source install -g $tgz
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
} finally {
  $ProgressPreference = $progress
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}

$memoir = Join-Path (& $npm.Source prefix -g).Trim() "memoir.cmd"
if (-not (Test-Path -LiteralPath $memoir)) { throw "Memoir installed, but $memoir is missing. Open a new terminal and run: memoir setup" }
# npm also writes memoir.ps1, which the default policy refuses to run. Without it, plain memoir runs memoir.cmd.
Remove-Item -LiteralPath (Join-Path (Split-Path $memoir) "memoir.ps1") -Force -ErrorAction SilentlyContinue
if ($Yes) {
    & $memoir setup --yes
} elseif (-not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
    & $memoir setup
} else {
    Write-Output 'Memoir installed. Run memoir setup in a terminal to connect apps, or memoir setup --yes for unattended setup.'
    return
}
if ($LASTEXITCODE -ne 0) { throw 'Memoir setup did not complete. Run memoir setup to try again.' }
