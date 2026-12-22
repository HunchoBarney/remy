#!/bin/bash
# Runs every journey in e2e/ except code.test.mjs, which first builds the Code engine, three at a time, largest first, each with its own Remy, and prints each one's output in one piece.
set -euo pipefail
cd "$(dirname "$0")/../../e2e"
# scripts/check has installed these, so the rig needn't install them again under another check's feet.
cp ../brain/pnpm-lock.yaml ../brain/node_modules/.rig-lock
cp ../jarvis-keys/pnpm-lock.yaml ../jarvis-keys/node_modules/.rig-lock
cp ../nodes/mac/Home/package-lock.json ../nodes/mac/Home/node_modules/.rig-lock
node -e 'import("./rig.mjs").then((rig) => { rig.buildHome() })' build
# Each journey starts from the Home just built, never one left from an earlier run.
rm -rf .cache/journeys
export REMY_RIG_NO_BUILD=1
ls -S journeys/*.test.mjs | grep -vxF journeys/code.test.mjs | xargs -P 3 -I{} bash -c '
  name=$(basename "$1" .test.mjs)
  export REMY_RIG_CACHE_LOCAL="$PWD/.cache/journeys/$name"
  mkdir -p "$REMY_RIG_CACHE_LOCAL"
  cp -R .cache/home "$REMY_RIG_CACHE_LOCAL/home"
  code=0; node --test --test-timeout=240000 "$1" > "$REMY_RIG_CACHE_LOCAL/output.log" 2>&1 || code=$?
  echo "== $1"; cat "$REMY_RIG_CACHE_LOCAL/output.log"
  exit $code' _ {}
