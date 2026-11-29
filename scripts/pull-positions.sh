#!/bin/sh
# Secret-bearing wrapper for launchd and one-shot pulls.
#
# The plist contains only this path and an absolute Node path. The Blob token stays in the
# owner-readable .env.local file and is exported only to the short-lived Node process.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(dirname -- "$SCRIPT_DIR")
NODE_BINARY=""

if [ "${1:-}" = "--node" ]; then
  NODE_BINARY=${2:-}
  shift 2
fi

if [ -z "$NODE_BINARY" ]; then
  NODE_BINARY=$(command -v node || true)
fi
if [ -z "$NODE_BINARY" ] || [ ! -x "$NODE_BINARY" ]; then
  echo "Away pull: Node.js was not found; rerun the launchd installer from a shell where node works." >&2
  exit 1
fi

ENV_FILE=${PAPERLIBRARY_AWAY_ENV_FILE:-"$REPO_ROOT/.env.local"}
if [ ! -r "$ENV_FILE" ]; then
  echo "Away pull: $ENV_FILE is missing or unreadable; run 'vercel env pull .env.local' first." >&2
  exit 1
fi
# Vercel may create the file with the shell's default mode. Keep the long-lived token owner-only
# before putting any of its values into this short-lived process environment.
chmod 600 "$ENV_FILE"

set -a
# .env.local is created by Vercel for this private repo and is the sole credential boundary.
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

"$NODE_BINARY" "$REPO_ROOT/scripts/pull-positions.mjs" "$@"

# Reading history rides on the same schedule rather than a second job: it comes from the same
# store, behind the same credential, and a second timer would double the wakeups for no gain.
# Best-effort on purpose -- history is not needed to resume a book, so a sessions failure must not
# turn a successful position pull into a failed launchd run.
"$NODE_BINARY" "$REPO_ROOT/scripts/pull-sessions.mjs" \
  || echo "Away pull: sessions unavailable this run; positions were pulled." >&2
