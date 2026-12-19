#!/bin/sh
# Installs Memoir and asks which apps to connect.
# Usage: curl -fsSL https://github.com/hunar2006/Memoir/releases/download/vX.Y.Z/install.sh | sh
# The copy attached to a release installs exactly that release; this copy in the repo
# installs the latest one. Either way the package must match the release's SHA256SUMS.
set -eu
MEMOIR_VERSION="__MEMOIR_VERSION__" # filled in by the release workflow
case "$MEMOIR_VERSION" in
  [0-9]*.[0-9]*.[0-9]*) base="https://github.com/hunar2006/Memoir/releases/download/v$MEMOIR_VERSION" ;;
  *) base="https://github.com/hunar2006/Memoir/releases/latest/download" ;;
esac

case "$#:${1-}" in
  0:|1:--yes) ;;
  *) echo "Usage: install.sh [--yes]" >&2; exit 1 ;;
esac

command -v node >/dev/null 2>&1 || { echo "Memoir needs Node 22.13 or newer: https://nodejs.org" >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Memoir needs Node 22.13 or newer; you have $(node --version)." >&2; exit 1; }

command -v npm >/dev/null 2>&1 || { echo "npm was not found. Install Node with npm from https://nodejs.org, then run this again." >&2; exit 1; }

command -v curl >/dev/null 2>&1 || { echo "curl was not found. Install curl, then run this again." >&2; exit 1; }

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
curl -fsSL -o "$dir/SHA256SUMS" "$base/SHA256SUMS"
curl -fsSL -o "$dir/memoir.tgz" "$base/memoir.tgz"
# Fail closed: install nothing unless memoir.tgz matches its one line in SHA256SUMS.
# Node does the hashing, so this works the same on macOS and Linux.
node -e '
const fs = require("fs"), crypto = require("crypto");
const [sums, tgz] = process.argv.slice(1);
const hits = fs.readFileSync(sums, "utf8").split(/\r?\n/)
  .map((l) => /^([0-9a-f]{64}) [ *](.+)$/.exec(l.trim())).filter((m) => m && m[2] === "memoir.tgz");
if (hits.length !== 1) { console.error("The release SHA256SUMS has no single entry for memoir.tgz. Nothing was installed."); process.exit(1); }
if (crypto.createHash("sha256").update(fs.readFileSync(tgz)).digest("hex") !== hits[0][1]) {
  console.error("The downloaded memoir.tgz does not match the release checksum. Nothing was installed."); process.exit(1);
}' "$dir/SHA256SUMS" "$dir/memoir.tgz"

npm install -g "$dir/memoir.tgz" || {
  echo "npm could not install Memoir. If it said EACCES, npm's global folder belongs to root." >&2
  echo "Fix it without sudo: npm config set prefix ~/.npm-global, add ~/.npm-global/bin to PATH, then run this again." >&2
  exit 1
}
memoir="$(npm prefix -g)/bin/memoir"
if ! command -v memoir >/dev/null 2>&1; then
  echo "Add $(dirname "$memoir") to your PATH to run memoir from any terminal." >&2
fi

if [ "${1-}" = --yes ]; then
  "$memoir" setup --yes
elif [ -t 0 ] && [ -t 1 ]; then
  "$memoir" setup
elif [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then
  # When piped to sh, read consent from the terminal instead of the script pipe.
  "$memoir" setup </dev/tty
else
  echo 'Memoir installed. Run memoir setup in a terminal to connect apps, or memoir setup --yes for unattended setup.'
fi
