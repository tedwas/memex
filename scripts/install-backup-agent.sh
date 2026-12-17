#!/bin/bash
# Install (or reinstall) the daily backup launchd agent.
#
#   ./scripts/install-backup-agent.sh            install / reload
#   ./scripts/install-backup-agent.sh --uninstall
#
# Runs as a user agent, so it only fires while you are logged in — which is
# correct here: the Keychain item holding the refresh token is not readable
# from a system daemon context anyway.
set -euo pipefail

LABEL="com.memex.backup"
PLIST_DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
SRC="$(cd "$(dirname "$0")" && pwd)/$LABEL.plist"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST_DEST"
  echo "uninstalled $LABEL"
  exit 0
fi

chmod +x "$(dirname "$0")/backup.sh"
mkdir -p "$HOME/Library/LaunchAgents"
# Bake in this clone's real path. The agent used to assume ~/memex, so a clone
# anywhere else installed cleanly and then failed silently every day, with
# the log going to a path that did not exist either.
REPO="$(cd "$(dirname "$0")/.." && pwd)"

# A path containing & or | would break the sed, and < & > would produce invalid
# XML. This script exists precisely to cope with a clone at an arbitrary path,
# so refuse loudly rather than install an agent that fails once a day.
case "$REPO" in
  *[\&\|\<\>\"]*)
    echo "ERROR: the repo path contains a character this installer cannot" >&2
    echo "safely put into a plist: $REPO" >&2
    echo "Move or rename the clone, or write ~/Library/LaunchAgents/$LABEL.plist by hand." >&2
    exit 1
    ;;
esac

# Set before the plist is written, not after it. It used to come later, so the
# plist landed at whatever umask the caller happened to have.
umask 077

# Escape backslashes for sed's replacement text; the characters that would
# actually break it are refused above. An apostrophe is NOT refused: it is a
# perfectly legal path character (/Users/o'brien/...), it needs no XML
# escaping, and refusing it locked those users out of the installer entirely.
REPO_ESCAPED=${REPO//\\/\\\\}
# Write to a temp file and move it into place. `sed ... > "$PLIST_DEST"`
# truncates the destination BEFORE sed runs, so any sed failure leaves a
# zero-byte plist behind -- and `set -e` then stops before the bootout and
# bootstrap below, so the agent fails to load at next login and the daily
# backup stops with nothing to show for it. mv within the same directory is
# atomic.
PLIST_TMP="$(mktemp "$PLIST_DEST.XXXXXX")"
trap 'rm -f "$PLIST_TMP"' EXIT
sed "s|__REPO__|$REPO_ESCAPED|g" "$SRC" > "$PLIST_TMP"
mv "$PLIST_TMP" "$PLIST_DEST"

# launchd opens StandardOutPath/StandardErrorPath at ITS umask, not ours, and
# it appends to an existing file without changing the mode. The log carries
# sync output -- document titles, sender names, counts -- so create it 0600
# first and launchd keeps that. backup.ts re-tightens it on every run, which
# covers the case where somebody deletes the log and launchd recreates it.
mkdir -p "$REPO/data"
: >> "$REPO/data/backup.log"
chmod 600 "$REPO/data/backup.log"

# bootout before bootstrap so reinstalling picks up an edited plist. Ignore the
# failure on first install, when there is nothing loaded to remove.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST"

echo "installed $LABEL — runs daily at 12:00, against $REPO"
echo
echo "  run it now:  launchctl kickstart -p gui/$(id -u)/$LABEL"
echo "  check it:    launchctl print gui/$(id -u)/$LABEL | head -20"
echo "  read logs:   tail -f $REPO/data/backup.log"
