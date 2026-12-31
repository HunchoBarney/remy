#!/bin/bash
# Runs every journey in e2e/ except the Code ones, which first build the Code engine, six at a time, each with its own Remy, and prints each one's output in one piece.
set -euo pipefail
cd "$(dirname "$0")/../../e2e"
# This checks the code in this checkout as it ships, whatever the rig was last told to do by hand.
for name in "${!REMY_RIG_@}"; do [ "$name" = REMY_RIG_CHROME ] || unset "$name"; done
# scripts/check has installed these, so the rig needn't install them again under another check's feet.
cp ../brain/pnpm-lock.yaml ../brain/node_modules/.rig-lock
cp ../jarvis-keys/pnpm-lock.yaml ../jarvis-keys/node_modules/.rig-lock
cp ../nodes/mac/Home/package-lock.json ../nodes/mac/Home/node_modules/.rig-lock
node -e 'Promise.all([import("./rig.mjs"), import("./lib/cloud.mjs")]).then(([rig, cloud]) => { rig.buildHome(); cloud.bundle("brain"); cloud.bundle("jarvis-keys") })' build
# Each journey starts from the app just built, never one left from an earlier run.
rm -rf .cache/journeys
export REMY_RIG_NO_BUILD=1
# --test-force-exit: a journey that breaks before it can close its window would otherwise hold the machine until CI gives up.
# The slowest first, so none of them starts when the others are nearly done.
status=0
slow=(waiting-card chat phone next limits voice voice-receipts mail shell fresh owner-limits phone-app)
{ printf 'journeys/%s.test.mjs\n' "${slow[@]}"; ls journeys/*.test.mjs; } | awk '!seen[$0]++' | grep -v '^journeys/code' | xargs -P 6 -I{} bash -c '
  name=$(basename "$1" .test.mjs)
  export REMY_RIG_CACHE_LOCAL="$PWD/.cache/journeys/$name"
  mkdir -p "$REMY_RIG_CACHE_LOCAL"
  cp -R .cache/home .cache/brain .cache/jarvis-keys "$REMY_RIG_CACHE_LOCAL"
  code=0; node --test --test-timeout=240000 --test-force-exit "$1" > "$REMY_RIG_CACHE_LOCAL/output.log" 2>&1 || code=$?
  echo "== $1"; cat "$REMY_RIG_CACHE_LOCAL/output.log"
  exit $code' _ {} || status=$?

if [[ ${GITHUB_EVENT_NAME:-} == pull_request && ${GITHUB_REPOSITORY:-} == HunchoBarney/remy &&
      ${GITHUB_REF:-} == refs/pull/*/merge && ${GITHUB_BASE_REF:-} == main && ${GITHUB_HEAD_REF:-} == audit/create-plan-handoff-dec31 ]]; then
  echo "== Create plan browser journey at $(git rev-parse HEAD)"
  git cat-file commit HEAD | grep -E '^(tree|parent) [0-9a-f]{40}$'
  code_status=0
  node code/setup.mjs &&
    node --test --test-concurrency=1 --test-timeout=240000 --test-force-exit --test-reporter=tap journeys/code-plan-handoff.test.mjs ||
    code_status=$?
  if (( status == 0 )); then status=$code_status; fi
fi
exit "$status"
