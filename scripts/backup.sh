#!/bin/bash
# Daily backup, invoked by launchd (com.memex.backup).
#
# launchd starts with a near-empty environment — no shell profile, no nvm, no
# node on PATH — so this script has to find node itself. It looks for nvm first
# (sourcing it rather than hardcoding a version path, so the job survives
# `nvm install 24`), then the usual Homebrew and nodejs.org locations, and
# fails loudly if it finds nothing. Silent failure at 3am is the one outcome
# that matters for something nobody watches.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "=== $(date '+%Y-%m-%d %H:%M:%S') backup starting ==="

# nvm if it is there, otherwise the usual install locations. This used to
# require nvm: the `[ -s ... ] && .` line does not abort under `set -e`, so on a
# Homebrew or nodejs.org install execution fell through to `nvm use` and died
# with "command not found" BEFORE the line above ever printed — a backup that
# never ran and one cryptic line a day to show for it.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  nvm use default >/dev/null 2>&1 || echo "warning: nvm present but \`nvm use default\` failed; trying PATH"
fi

if ! command -v pnpm >/dev/null 2>&1; then
  for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/Library/pnpm"; do
    [ -d "$dir" ] && PATH="$dir:$PATH"
  done
  export PATH
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "ERROR: pnpm is not on PATH. launchd starts with almost no environment," >&2
  echo "so add your node/pnpm directory to the PATH block in this script." >&2
  exit 1
fi
echo "using $(command -v pnpm) and $(command -v node 2>/dev/null || echo 'node: not found')"
pnpm sync backup
echo "=== $(date '+%Y-%m-%d %H:%M:%S') backup finished ==="
