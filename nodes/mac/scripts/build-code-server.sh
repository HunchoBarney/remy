#!/bin/bash
# Builds the Code server helper Remy.app bundles (nodes/mac/CodeServer/README.md)
# into OUT: the vendored T3 Code server as one Node single executable
# (remy-code-server), Remy's adapter beside it (remy-code-server-adapter.mjs)
# and the runtime node_modules it loads. T3's build-exe needs exactly Node
# 26.14.0, so the pinned official build is fetched into VENDOR and checked
# against its SHA-256 first. The result is cached on a hash of every input,
# so a rebuild with unchanged sources does nothing.
#   scripts/build-code-server.sh <out> [<vendor dir for node>]
set -euo pipefail

OUT="${1:?usage: build-code-server.sh <out> [<vendor dir>]}"
MAC="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$MAC/../.." && pwd)"
VENDOR="${2:-$MAC/build/vendor}"
NODE_VERSION=26.14.0
PNPM_VERSION=12.26.0

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 sha=1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe ;;
    Darwin-x86_64) platform=darwin-x64 sha=beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8 ;;
    Linux-x86_64) platform=linux-x64 sha=a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c ;;
    *) echo "build-code-server: no pinned Node for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$@"; else sha256sum "$@"; fi; }

INPUTS=(vendor/t3code vendor/scripts/stage-code-server.mjs vendor/scripts/check-helper-bundle.mjs nodes/mac/CodeServer nodes/mac/scripts/build-code-server.sh)
stamp="$(cd "$ROOT" && {
    echo "node $NODE_VERSION $platform $sha pnpm $PNPM_VERSION"
    git ls-files -s -- "${INPUTS[@]}"
    git diff --no-ext-diff HEAD -- "${INPUTS[@]}"
    git ls-files --others --exclude-standard -- "${INPUTS[@]}" | while read -r f; do sha256 "$f"; done
} | sha256 | cut -d' ' -f1)"
if [ -f "$OUT/.inputs" ] && [ "$(cat "$OUT/.inputs")" = "$stamp" ] && [ -x "$OUT/remy-code-server" ]; then
    echo "build-code-server: $OUT is current"
    exit 0
fi

node_dir="$VENDOR/node-v$NODE_VERSION-$platform"
if [ ! -x "$node_dir/bin/node" ] || [ "$(cat "$node_dir/.pinned" 2>/dev/null)" != "$sha" ]; then
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    curl -fsSL --retry 3 -o "$work/node.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$platform.tar.gz"
    echo "$sha  $work/node.tar.gz" | sha256 -c - >/dev/null
    rm -rf "$node_dir"
    mkdir -p "$VENDOR"
    tar -xzf "$work/node.tar.gz" -C "$VENDOR"
    echo "$sha" > "$node_dir/.pinned"
fi
export PATH="$node_dir/bin:$PATH"
[ "$(node --version)" = "v$NODE_VERSION" ] || { echo "build-code-server: expected Node $NODE_VERSION" >&2; exit 1; }

(cd "$ROOT/vendor/t3code" && npx --yes "pnpm@$PNPM_VERSION" install --frozen-lockfile --ignore-scripts \
    --filter 't3...' --filter '@t3tools/scripts')
(cd "$MAC/CodeServer" && npm ci --no-audit --no-fund && npm run build)

next="$OUT.next"
rm -rf "$next"
node "$ROOT/vendor/scripts/stage-code-server.mjs" --vendor "$ROOT/vendor/t3code" --out "$next" \
    --adapter "$MAC/CodeServer/dist/remy-code-server-adapter.mjs"
node "$ROOT/vendor/scripts/check-helper-bundle.mjs" "$next"
mkdir -p "$next/licenses"
cp "$ROOT/vendor/t3code/LICENSE" "$next/licenses/T3CODE-LICENSE"
cp "$node_dir/LICENSE" "$next/licenses/NODE-LICENSE"
# The helper as Swift spawns it: hello, then shutdown, exit 0.
node "$MAC/CodeServer/test/smoke-helper.mjs" "$next/remy-code-server"
echo "$stamp" > "$next/.inputs"
rm -rf "$OUT"
mv "$next" "$OUT"
