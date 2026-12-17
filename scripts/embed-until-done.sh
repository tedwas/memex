#!/usr/bin/env bash
# Embed until nothing is left, or until it provably cannot finish.
#
# Each pass re-walks the corpus and embeds whatever still lacks vectors, so the
# backlog shrinks but the passes do not get cheaper. Two things can stop it
# short of zero: chunks that fail with "LLM session expired" (transient, a
# later pass gets them), and documents that yield zero chunks — empty
# metadata-only stubs — which may stay queued forever. The no-progress guard
# distinguishes "still working" from "stuck", so this reports the truth
# instead of looping all night.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
# 0600 like data/backup.log, and for the same reason: a log written once at a
# looser umask keeps that mode forever. This one holds counts and SDK error
# lines rather than document titles, so it is consistency rather than exposure
# -- but the next person to add a `say "$title"` should not have to notice.
umask 077
LOG=embed-until-done.log
# umask only governs a file that does not exist yet, which is exactly the
# case the comment above is NOT about: a log already at 0644 from an older
# version keeps 0644 forever. Re-tighten it, the way install-backup-agent.sh
# and backup.ts both do.
[ -e "$LOG" ] && chmod 600 "$LOG" 2>/dev/null || true
say() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG"; }

# Prints the backlog, or nothing if the count could not be read. The caller
# must treat empty as "unknown" -- a warning line or a stack trace on stdout
# would otherwise reach `[ "$N" -eq 0 ]` as a word and break every numeric
# test below, including the stuck detection that stops a runaway loop.
remaining() {
  local out
  out=$(pnpm --filter workers exec tsx src/remaining.ts 2>/dev/null | tail -1)
  # Trim surrounding whitespace and a CRLF before the digit test, or an
  # indented or CRLF-terminated count reads as unknown.
  out="${out//$'\r'/}"
  out="${out#"${out%%[![:space:]]*}"}"
  out="${out%"${out##*[![:space:]]}"}"
  case "$out" in
    "" | *[!0-9]*) return 0 ;;
    *) printf '%s' "$out" ;;
  esac
}

# Empty is unknown, the same as a count that could not be read. The old
# sentinel was 999999, which trips STUCK on pass 1 for a backlog that large.
PREV=""
STUCK=0
for pass in $(seq 1 12); do
  N=$(remaining)
  if [ -z "$N" ]; then
    # Unreadable, not unchanged. Feeding PREV back in here is what made two
    # unreadable passes in a row exit 1 with "STUCK at 999999 ... 100% is not
    # reachable" -- a diagnosis of the corpus, for a failure to read a number.
    # Run the pass and try the count again next time round.
    say "pass $pass starting — backlog unreadable, running a pass anyway"
  else
    say "pass $pass starting — $N documents need embedding"
    if [ "$N" -eq 0 ]; then
      say "COMPLETE: 100% embedded"
      exit 0
    fi
  fi

  if [ -n "$N" ] && [ -n "$PREV" ] && [ "$N" -ge "$PREV" ]; then
    STUCK=$((STUCK + 1))
    if [ "$STUCK" -ge 2 ]; then
      say "STUCK at $N — two passes with no progress."
      say "These are almost certainly documents that produce zero chunks"
      say "(empty metadata-only stubs). They are indexed and BM25-searchable;"
      say "they simply have no text to embed. 100% is not reachable."
      exit 1
    fi
  elif [ -n "$N" ]; then
    STUCK=0
  fi
  [ -n "$N" ] && PREV=$N

  # tee, not >>. A pass takes tens of minutes and used to write only into the
  # log, leaving whoever started it looking at a blank terminal with no way to
  # tell work from a hang without going and finding the file. This changes
  # nothing about how the script runs — only whether you can watch it.
  # Where this pass's own output starts. The check below used to read the last
  # 200 lines of a log that accumulates across passes, so a short failed pass
  # could be vouched for by the PREVIOUS pass's completion record.
  BEFORE=$(wc -l < "$LOG" 2>/dev/null || echo 0)

  if pnpm sync qmd-update 2>&1 | tee -a "$LOG"; then
    :
  else
    say "pass $pass exited non-zero (continuing)"
  fi

  # A completed embed always prints its result object, so its absence means the
  # pass ended part-way. Worth checking separately from the exit code: a pass
  # killed by the OOM killer or a closed terminal cannot report its own death,
  # and this loop would otherwise count that as a normal pass and carry on.
  #
  # Note this is a guard against something not yet observed. It was added after
  # a pass was WRONGLY believed dead — the check used to look for it was
  # `pgrep -f 'a\|b'`, and macOS pgrep takes an ERE where \| is a literal pipe,
  # so it silently matched nothing and reported a healthy run as finished. The
  # script was fine. If you are here because a pass looks dead, verify with
  # `pgrep -f embed-until-done` before believing it.
  if ! tail -n +"$((BEFORE + 1))" "$LOG" | grep -q '"docsProcessed"'; then
    say "⚠️  pass $pass produced no completion record — it likely ended part-way."
    say "    Embedding is incomplete but NOT stuck: work already done is saved,"
    say "    and re-running this script resumes from what is left."
  fi
done
# Twelve passes and still not finished. Exit non-zero either way: a wrapper
# reading $? must not see twelve fruitless hours as success.
LEFT=$(remaining)
if [ -z "$LEFT" ]; then
  say "stopped after 12 passes — backlog unknown (the count never read cleanly)"
  exit 2
fi
if [ "$LEFT" -eq 0 ]; then
  say "COMPLETE: 100% embedded"
  exit 0
fi
say "stopped after 12 passes — $LEFT documents still pending"
exit 1
