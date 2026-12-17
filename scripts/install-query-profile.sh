#!/bin/bash
# Install the locked-down query profile to ~/memex-query.
#
#   ./scripts/install-query-profile.sh
#
# The canonical files live in profiles/query/ inside this repo, so they are
# version-controlled (git diff makes tampering with the permission profile
# visible) and included in the daily backup. This script copies them out.
#
# Re-run after editing anything in profiles/query/ — the installed copies are
# overwritten, not merged.
set -euo pipefail

# Set BEFORE anything is created, so the modes below are belt-and-braces
# rather than load-bearing. Without it the profile exists at 0755/0644 for the
# few milliseconds before the chmods -- and permanently if the script aborts
# between the cp and the chmod, which `set -e` makes a real outcome. This is
# the script that installs the security boundary; it should not be the one
# that has to get the ordering right.
umask 077

SRC="$(cd "$(dirname "$0")/.." && pwd)/profiles/query"
DEST="${MEMEX_QUERY_DIR:-$HOME/memex-query}"

mkdir -p "$DEST/.claude"
cp "$SRC/.mcp.json"    "$DEST/.mcp.json"
cp "$SRC/CLAUDE.md"    "$DEST/CLAUDE.md"
cp "$SRC/settings.json" "$DEST/.claude/settings.json"
cp "$SRC/query.sh"      "$DEST/query"
chmod 755 "$DEST/query"

# No corpus, no source, no secrets live here — but the directory is the thing
# standing between adversary-written email and a tool with consequences, so it
# should not be world-writable.
chmod 700 "$DEST" "$DEST/.claude"
chmod 600 "$DEST/.mcp.json" "$DEST/CLAUDE.md" "$DEST/.claude/settings.json"

cat <<EOF
installed the query profile to $DEST

  $(ls -1 "$DEST/.mcp.json" "$DEST/CLAUDE.md" "$DEST/query" "$DEST/.claude/settings.json" | sed "s|$HOME|~|")

Use it:

  cd ~/memex         && pnpm sync mcp --http    # window 1, leave running
  $(echo "$DEST/query" | sed "s|$HOME|~|")                      # window 2, ask questions

Launch through that script, not bare \`claude\`. It pins the tool set with
--tools, so anything not named is ABSENT rather than denied. settings.json is a
deny list and built-in tools are available unless denied, so on its own it
fails OPEN: a tool that ships in a new Claude Code version is reachable here
the day it lands. That is how SendMessage and ListAgents got in — a query
session could name the idle peers in ~/memex and hand one instructions to
run with Bash.

Verify the lockdown really holds, in that second window:

  ask it to list every tool it has    Read, Grep, Glob + the four mcp__memex__ ones, nothing else
  ask it to run \`ls\`                  it should say the tool does not exist, not prompt
  ask it a corpus question            it should answer with NO approval prompts

The first line is the actual test now, and it is stronger than /permissions:
that panel tells you what the rules say, while the tool list tells you what the
session can actually reach. A prompt appearing means something is still
reachable that should not be.
EOF
