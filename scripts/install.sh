#!/bin/sh
# Installs Memoir and connects it to every supported app on this computer.
# Usage: curl -fsSL https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.sh | sh
set -eu

command -v node >/dev/null 2>&1 || { echo "Memoir needs Node 22.13 or newer: https://nodejs.org" >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Memoir needs Node 22.13 or newer; you have $(node --version)." >&2; exit 1; }

command -v npm >/dev/null 2>&1 || { echo "npm was not found. Install Node with npm from https://nodejs.org, then run this again." >&2; exit 1; }

npm install -g https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz
memoir setup --hooks
