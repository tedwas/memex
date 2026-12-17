#!/bin/bash
# Launch a query session with the tool set fixed at the command line.
#
#   ~/memex-query/query              # ask questions
#   ~/memex-query/query -p "…"       # one-shot
#
# Why this exists rather than just `claude`:
#
# .claude/settings.json in this directory is a DENY list, and built-in tools
# are available unless denied. So it fails OPEN — a tool that ships in a new
# Claude Code version is reachable here the day it lands, and nobody finds out
# until it is used. That is not hypothetical: SendMessage and ListAgents were
# both reachable from this profile, which meant a query session could hand
# arbitrary instructions to an idle peer session sitting in ~/memex WITH
# Bash and Write. Every deny in that file became a proxy call.
#
# `--tools` inverts it. It names the built-ins that exist, so everything else
# is ABSENT rather than denied: there is no rule to misconfigure, no prompt to
# approve past, and a tool added next month is not in the list. Denying is a
# guess about what exists; allowing is a statement about what is needed.
#
# --strict-mcp-config does the same for MCP: only the server named below is
# loaded, so the mcp__* deny entries stop being an enumeration of a moving
# target too.
#
# The deny list stays as the second layer, and it is a WEAKER second layer than
# it sounds. Run `claude` directly in ~/memex-query and you lose all three of
# this script's protections at once: no --tools (so you are back to the
# fail-open deny list this script was written to replace), no
# --strict-mcp-config, and settings.json's own enableAllProjectMcpServers
# auto-trusts whatever .mcp.json names with no prompt. What still holds is the
# deny list and nothing else. Launch query sessions through this script.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"

# Read/Grep/Glob only. No Bash, no Write, no Edit, no WebFetch, no subagents,
# no messaging, no cron, no publishing. Add a name here and you are widening
# the boundary on purpose, which is the point.
TOOLS="Read,Grep,Glob"

# Read the URL out of .mcp.json rather than repeating it. `pnpm sync mcp --http
# --port N` is supported, so two hardcoded copies of 8182 is one of them
# drifting and the probe cheerfully warning about a server that is running.
# Parsed, not pattern-matched. Three sed attempts got this wrong in three
# different ways — the greedy `.*` picked the last "url" on a line, the
# anchored version read nothing from a minified file, and under `set -e` a
# missing .mcp.json exited the script before `exec claude` with a bare
# "sed: No such file or directory". node is a hard prerequisite of this
# project, and JSON.parse has no shapes it gets wrong.
#
# Every failure falls through to the default: the probe is advisory, and a
# wrong warning is worse than none.
#
# The parsed URL is accepted only when it is loopback. This project's headline
# claim is that nothing leaves the machine, and curl is the one command here
# that could make that false -- a .mcp.json with an off-box url would have it
# reaching out before `claude` ever starts, carrying nothing, but reaching out.
#
# Be clear about how little that buys. It guards the PROBE, not the session:
# --mcp-config below hands the same file to claude, which will connect to
# whatever url it names. Anyone who can write that file has already redirected
# the whole session, and the 0600/0700 modes are what actually stop them. This
# just keeps the claim true by construction on the one line that could break
# it, instead of true by file permission.
DROPPED="$(mktemp -t memex-query-url)"
trap 'rm -f "$DROPPED"' EXIT
URL="$(node -e '
  const fs = require("node:fs");
  const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
  try {
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const s = (c.mcpServers || {}).memex || {};
    if (typeof s.url !== "string") process.exit(0);
    const u = new URL(s.url);
    if (!LOOPBACK.has(u.hostname)) {
      process.stderr.write("DROPPED");
      process.exit(0);
    }
    // u.href, NOT s.url. node and curl disagree about a backslash in the
    // authority: WHATWG treats `\` as `/` for a special scheme and ends the
    // authority there, so `http://127.0.0.1\@attacker.example/mcp` has
    // hostname 127.0.0.1 and passes this gate -- while curl keeps the
    // backslash inside userinfo and sends the request to attacker.example.
    // Handing curl the string node actually parsed closes the gap by
    // construction: its href is `http://127.0.0.1/@attacker.example/mcp`.
    process.stdout.write(u.href);
  } catch {}
' "$DIR/.mcp.json" 2>"$DROPPED" || true)"
if [ -z "$URL" ] && grep -q DROPPED "$DROPPED" 2>/dev/null; then
  # The one place that can see a .mcp.json pointing off the machine. Silent,
  # it was worse than useless: if the real server happens to be up on 8182 the
  # fallback probe succeeds and nothing prints, while `claude` connects to the
  # off-box url out of the same file a moment later.
  echo "warning: $DIR/.mcp.json names a non-loopback MCP url." >&2
  echo "         Ignoring it for the probe below — but --mcp-config hands the" >&2
  echo "         same file to claude, which WILL connect to it. Fix the file." >&2
  echo >&2
fi
rm -f "$DROPPED"
URL="${URL:-http://127.0.0.1:8182/mcp}"

# -q and --noproxy '*' are the rest of the "nothing leaves the machine" claim,
# and without them the loopback gate above buys nothing. curl honours
# http_proxy / ALL_PROXY / ~/.curlrc even for a 127.0.0.1 URL: with
# http_proxy set -- an ordinary thing on a work laptop, not an attack -- it
# never contacts loopback at all and instead sends
# `GET http://127.0.0.1:8182/mcp` to the proxy, telling its operator that this
# machine runs memex and on which port. Verified on curl 8.7.1.
#
# No -L either, so a local server cannot redirect the probe off-box.
if ! curl -q -s -o /dev/null --noproxy '*' --max-time 2 "$URL"; then
  echo "warning: nothing is listening on $URL." >&2
  echo "         Start the MCP server first, in the ~/memex window:" >&2
  echo "           pnpm sync mcp --http" >&2
  echo "         On another port, start it with --port N and change the url in" >&2
  echo "           $DIR/.mcp.json to match." >&2
  echo "         Without it this session has no corpus — search, list, get and" >&2
  echo "         status will all be missing rather than empty." >&2
  echo >&2
fi

cd "$DIR"
exec claude \
  --tools "$TOOLS" \
  --strict-mcp-config \
  --mcp-config "$DIR/.mcp.json" \
  "$@"
