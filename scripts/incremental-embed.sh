#!/usr/bin/env bash
# Embed while the Drive walk is still running.
#
# The sync chain embeds everything at the end, which on a ~200k corpus is
# hours of CPU time that only starts once the network-bound walk has finished.
# The two do not contend for the same resource, so overlapping them converts
# a serial (walk THEN embed) into roughly max(walk, embed).
#
# Stops as soon as the sync exits, so it never races the chain's own final
# qmd-update. Lock contention on the QMD index is tolerated: better-sqlite3
# throws SQLITE_BUSY rather than corrupting, and the next pass picks up
# whatever the failed one missed.
#
# Run it in a second terminal alongside the sync, not on its own.
set -uo pipefail
# This log captures `pnpm sync qmd-update` output, which carries `[redact]
# <id>:` and `[sanitize] <id>:` lines -- and a document id encodes a Gmail
# thread id, a Chat space name or a Drive file id. At the stock macOS 022 the
# file would be world-readable, and a log is created once and keeps its mode
# forever. embed-until-done.sh and install-backup-agent.sh both do this.
umask 077
cd "$(dirname "$0")/.." || exit 1
LOG="$PWD/incremental-embed.log"
# As in embed-until-done.sh: umask governs creation only, so a log already
# at 0644 keeps that mode. Re-tighten an existing one.
[ -e "$LOG" ] && chmod 600 "$LOG" 2>/dev/null || true

# `pnpm sync:all` runs every agent inside ONE process, whose argv ends
# "src/index.ts all" — so a pattern naming google-drive matched nothing there
# and the loop exited immediately, silently doing no work. macOS pgrep takes
# an ERE, so the alternation below is a real alternation, not a literal pipe.
SYNC_RUNNING='src/index\.ts (all|google-drive)'

if ! pgrep -f "$SYNC_RUNNING" >/dev/null; then
  echo "No sync is running — start \`pnpm sync:all\` (or \`pnpm sync google-drive\`)" >&2
  echo "in another terminal first, then run this alongside it." >&2
  exit 1
fi

echo "[$(date '+%H:%M:%S')] incremental embedder started" >> "$LOG"
while pgrep -f "$SYNC_RUNNING" >/dev/null; do
  sleep 1800
  pgrep -f "$SYNC_RUNNING" >/dev/null || break
  echo "[$(date '+%H:%M:%S')] embedding pass..." >> "$LOG"
  if pnpm sync qmd-update >> "$LOG" 2>&1; then
    echo "[$(date '+%H:%M:%S')] pass ok" >> "$LOG"
  else
    echo "[$(date '+%H:%M:%S')] pass failed (likely index lock) — retrying next cycle" >> "$LOG"
  fi
done
echo "[$(date '+%H:%M:%S')] sync finished; handing back to the chain" >> "$LOG"
