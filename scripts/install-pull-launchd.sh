#!/bin/sh
# Render and optionally install the periodic Away position pull.
#
# Safe default: validate and print the destination. Nothing is installed unless --install is
# explicit. Secrets are never copied into the plist; pull-positions.sh reads .env.local at run time.
set -eu

LABEL="com.iantodd.paperlibrary-away.pull"
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(dirname -- "$SCRIPT_DIR")
TEMPLATE="$REPO_ROOT/launchd/$LABEL.plist.template"
DESTINATION="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs"
MODE=${1:-"--dry-run"}

if [ "$MODE" != "--dry-run" ] && [ "$MODE" != "--install" ]; then
  echo "usage: $0 [--dry-run|--install]" >&2
  exit 2
fi

NODE_BINARY=$(command -v node || true)
if [ -z "$NODE_BINARY" ] || [ ! -x "$NODE_BINARY" ]; then
  echo "Away pull installer: Node.js is not available in this shell." >&2
  exit 1
fi
if [ ! -r "$REPO_ROOT/.env.local" ]; then
  echo "Away pull installer: $REPO_ROOT/.env.local is missing; run 'vercel env pull .env.local' first." >&2
  exit 1
fi

TEMPORARY=$(mktemp "${TMPDIR:-/tmp}/away-pull-plist.XXXXXX")
trap 'rm -f "$TEMPORARY"' EXIT HUP INT TERM
cp "$TEMPLATE" "$TEMPORARY"
# PlistBuddy replaces array members in place. `plutil -replace ProgramArguments.0` inserts a new
# member on current macOS, silently shifting the template placeholders and producing a job that
# cannot find Node.
/usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $REPO_ROOT/scripts/pull-positions.sh" "$TEMPORARY"
/usr/libexec/PlistBuddy -c "Set :ProgramArguments:2 $NODE_BINARY" "$TEMPORARY"
plutil -replace WorkingDirectory -string "$REPO_ROOT" "$TEMPORARY"
plutil -replace StandardOutPath -string "$LOG_DIR/paperlibrary-away-pull.log" "$TEMPORARY"
plutil -replace StandardErrorPath -string "$LOG_DIR/paperlibrary-away-pull.error.log" "$TEMPORARY"
plutil -lint "$TEMPORARY" >/dev/null
if grep -Eq '__[A-Z_]+__' "$TEMPORARY"; then
  echo "Away pull installer: unresolved plist placeholder." >&2
  exit 1
fi

if [ "$MODE" = "--dry-run" ]; then
  echo "Validated launchd job; --install would write $DESTINATION"
  exit 0
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
if [ -e "$DESTINATION" ]; then
  cp -p "$DESTINATION" "$DESTINATION.backup"
fi
chmod 600 "$TEMPORARY"
mv "$TEMPORARY" "$DESTINATION"
trap - EXIT HUP INT TERM
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DESTINATION"
echo "Installed $LABEL; positions will pull at login and every 30 seconds."
