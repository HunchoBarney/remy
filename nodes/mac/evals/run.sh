#!/bin/bash
# Runs the real-Mac eval (run.ts) holding the desktop lock, the same lock file scripts/with-desktop-lock.py takes in
# macos_gaze_voice_cua_v1, so no other desktop test or live check drives the Mac at the same time.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LOCKS="${JARVIS_DESKTOP_LOCK_DIRECTORY:-$HOME/Library/Caches/JarvisDevelopment}"
mkdir -p "$LOCKS"
echo "Waiting for the desktop lock…"
exec /usr/bin/lockf -k "$LOCKS/desktop.lock" /usr/bin/env REMY_EVAL_LOCKED=1 node "$HERE/run.ts" "$@"
