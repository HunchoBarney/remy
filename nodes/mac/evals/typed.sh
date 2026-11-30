#!/bin/bash
# Runs the typed-path coverage eval (typed.ts) holding the desktop lock, the same lock run.sh takes, so no other desktop
# test or live check drives the Mac at the same time.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LOCKS="${JARVIS_DESKTOP_LOCK_DIRECTORY:-$HOME/Library/Caches/JarvisDevelopment}"
mkdir -p "$LOCKS"
echo "Waiting for the desktop lock…"
exec /usr/bin/lockf -k "$LOCKS/desktop.lock" /usr/bin/env REMY_EVAL_LOCKED=1 node "$HERE/typed.ts" "$@"
