#!/bin/bash
# Checks Code's helper on Linux or macOS: builds it the way `make app` does, drives the built helper, then runs the
# adapter's own tests against the same T3 server. `scripts/check code-server` runs it.
set -euo pipefail
cd "$(dirname "$0")/../.."
NODE_VERSION="$(sed -n 's/^NODE_VERSION=//p' nodes/mac/scripts/build-code-server.sh)"
built="$PWD/nodes/mac/build/vendor/code-server"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Ubuntu's AppArmor stops the staged Codex's bubblewrap from making its namespaces. Only GitHub's own runner is changed.
if [ "$(uname -s)" = Linux ] && [ "${GITHUB_ACTIONS:-}" = true ]; then sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0; fi

make -C nodes/mac code-server
# The build fetched the exact Node T3 needs, checked against its hash. Everything below runs on it.
PATH="$(echo "$PWD/nodes/mac/build/vendor/node-v$NODE_VERSION-"*/bin):$PATH"
export PATH
test "$(node --version)" = "v$NODE_VERSION"

test "$("$built/remy-code-server" --remy-t3 --version)" != ""
node -e 'const s = require(process.argv[2]); if (s.node !== process.argv[1]) process.exit(1)' "$NODE_VERSION" "$built/helper-size.json"
make -C nodes/mac code-server > "$work/again.txt"
grep -q 'is current' "$work/again.txt"
cp -R "$built" "$work/helper"

echo "Swift's arguments run the adapter; T3 runs only behind --remy-t3"
helper="$work/helper/remy-code-server"
adapter="$work/helper/remy-code-server-adapter.mjs"
mv "$adapter" "$adapter.real"
printf 'console.log(["adapter-loaded", ...process.argv.slice(2)].join(" "));\n' > "$adapter"
out="$("$helper" --base-dir probe)"
explicit="$("$helper" --remy-adapter probe)"
hidden="$("$helper" __remy-probe 2>&1 || true)"
if "$helper" --remy-t3 --help > "$work/t3-help.txt" 2>&1; then t3=ok; else t3=failed; fi
printf 'console.log(process.version, process.execArgv.join(" "));\n' > "$adapter"
runtime="$("$helper" --base-dir probe)"
rm "$adapter"
if "$helper" --base-dir probe > /dev/null 2>&1; then missing=ran; else missing=refused; fi
mv "$adapter.real" "$adapter"
printf '%s\n' "$out" "$explicit" "$t3" "$missing" "$runtime"
# Read back from inside the built helper: the pinned Node, and patch 0016's young generation.
test "$runtime" = "v$NODE_VERSION --require-module --max-semi-space-size=1"
test "$out" = "adapter-loaded --remy-adapter --base-dir probe"
test "$explicit" = "adapter-loaded --remy-adapter probe"
if grep -q adapter-loaded <<<"$hidden"; then exit 1; fi
grep -q 'Unknown command "__remy-probe"' <<<"$hidden"
test "$t3" = ok
if grep -q adapter-loaded "$work/t3-help.txt"; then exit 1; fi
test "$missing" = refused

echo "Through the app's Contents/MacOS symlink, the helper finds its adapter"
app="$work/Probe.app/Contents"
mkdir -p "$app/MacOS" "$app/Resources"
cp -R "$work/helper" "$app/Resources/CodeServer"
ln -s ../Resources/CodeServer/remy-code-server "$app/MacOS/remy-code-server"
node nodes/mac/CodeServer/test/smoke-helper.mjs "$app/MacOS/remy-code-server" --codex

echo "The helper exits with the parent that holds its stdin"
node vendor/scripts/smoke-parent-exit.mjs "$work/helper/remy-code-server"

# Half a minute of this is idle, so it runs beside the work before the adapter's tests, but never beside the tests:
# T3 gives Codex 5 s to answer, and a busy machine misses that.
echo "Smoke test /ws and measure idle use"
SMOKE_IDLE_SECONDS=30 SMOKE_REPORT="$work/idle.json" node vendor/scripts/smoke-ws.mjs "$work/helper/remy-code-server" > "$work/smoke.log" 2>&1 & smoke=$!
(cd vendor/t3code/apps/server && PATH="$PWD/node_modules/.bin:$PATH" vp pack > "$work/pack.log" 2>&1) || { cat "$work/pack.log"; exit 1; }
cd nodes/mac/CodeServer
npm run typecheck
npm run build
if wait "$smoke"; then cat "$work/smoke.log"; else cat "$work/smoke.log"; exit 1; fi
{
  echo "### Code server helper on $(uname -sm) (Node $NODE_VERSION)"
  echo '```json'
  cat "$work/helper/helper-size.json" "$work/idle.json"
  echo '```'
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"

echo "Unit and end-to-end tests against the real T3 server and replayed Codex"
npm test
