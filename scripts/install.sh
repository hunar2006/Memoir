#!/bin/sh
# Installs Memoir and asks which apps to connect.
# Usage: curl -fsSL https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.sh | sh
set -eu

case "$#:${1-}" in
  0:|1:--yes) ;;
  *) echo "Usage: install.sh [--yes]" >&2; exit 1 ;;
esac

command -v node >/dev/null 2>&1 || { echo "Memoir needs Node 22.13 or newer: https://nodejs.org" >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Memoir needs Node 22.13 or newer; you have $(node --version)." >&2; exit 1; }

command -v npm >/dev/null 2>&1 || { echo "npm was not found. Install Node with npm from https://nodejs.org, then run this again." >&2; exit 1; }

npm install -g https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz || {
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
