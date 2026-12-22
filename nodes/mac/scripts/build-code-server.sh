#!/bin/bash
# Builds the Code server helper Remy.app bundles (nodes/mac/CodeServer/README.md)
# into OUT: the vendored T3 Code server as one Node single executable
# (remy-code-server), Remy's adapter beside it (remy-code-server-adapter.mjs),
# the runtime node_modules it loads and the pinned Codex release (codex/), which
# T3 finds on PATH so nothing is downloaded at run time. T3's build-exe needs exactly Node
# 26.14.0, so the pinned official build is fetched into VENDOR and checked
# against its SHA-256 first. The result is cached on a hash of every input,
# so a rebuild with unchanged sources does nothing.
#   scripts/build-code-server.sh <out> [<vendor dir for node>]
set -euo pipefail

MAC="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$MAC/../.." && pwd)"
# Absolute, so the pinned Node stays first on PATH after the cds below.
absolute() { mkdir -p "$1" && (cd "$1" && pwd); }
OUT="$(absolute "$(dirname "${1:?usage: build-code-server.sh <out> [<vendor dir>]}")")/$(basename "$1")"
VENDOR="$(absolute "${2:-$MAC/build/vendor}")"
NODE_VERSION=26.14.0
PNPM_VERSION=12.26.0
# The Codex release T3 pins (CodexInstallation.ts), checked against the same SHA-256.
CODEX_VERSION=0.166.0

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 sha=1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe
        codex_target=aarch64-apple-darwin codex_sha=55a440cb579f970abe7c79ab181e54b0ea4c419be99f333bbd868eebac9c21f0 ;;
    Darwin-x86_64) platform=darwin-x64 sha=beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8
        codex_target=x86_64-apple-darwin codex_sha=1cb65690230be5982c654ba2655e3a3b594dce9c55b780e78bfdfeff829d7ad9 ;;
    Linux-x86_64) platform=linux-x64 sha=a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c
        codex_target=x86_64-unknown-linux-musl codex_sha=1d44b28bc4ac9937d7d3532264baa68a507ce364956a0d4ebb856f331cdee254 ;;
    *) echo "build-code-server: no pinned Node for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$@"; else sha256sum "$@"; fi; }
grep -q "rust-v$CODEX_VERSION/codex-package-$codex_target.tar.gz" "$ROOT/vendor/t3code/apps/server/src/provider/CodexInstallation.ts" &&
    grep -q "$codex_sha" "$ROOT/vendor/t3code/apps/server/src/provider/CodexInstallation.ts" ||
    { echo "build-code-server: T3 no longer pins Codex $CODEX_VERSION for $codex_target; move this pin with it" >&2; exit 1; }

INPUTS=(vendor/t3code vendor/scripts/stage-code-server.mjs vendor/scripts/check-helper-bundle.mjs nodes/mac/CodeServer runner/src nodes/mac/scripts/build-code-server.sh)
# Each git call runs on its own, so set -e stops the build when one fails.
tracked="$(git -C "$ROOT" ls-files -s -- "${INPUTS[@]}")"
changed="$(git -C "$ROOT" diff --no-ext-diff HEAD -- "${INPUTS[@]}")"
untracked="$(git -C "$ROOT" ls-files --others --exclude-standard -- "${INPUTS[@]}")"
[ -n "$tracked" ] || { echo "build-code-server: no tracked inputs under $ROOT" >&2; exit 1; }
untracked_sums=""
while IFS= read -r f; do
    [ -n "$f" ] || continue
    untracked_sums+="$(sha256 "$ROOT/$f")"$'\n'
done <<<"$untracked"
stamp="$(printf 'node %s %s %s pnpm %s codex %s %s\n%s\n%s\n%s' "$NODE_VERSION" "$platform" "$sha" "$PNPM_VERSION" "$CODEX_VERSION" "$codex_sha" \
    "$tracked" "$changed" "$untracked_sums" | sha256 | cut -d' ' -f1)"
if [ -f "$OUT/.inputs" ] && [ "$(cat "$OUT/.inputs")" = "$stamp" ] && [ -x "$OUT/remy-code-server" ] && [ -x "$OUT/codex/bin/codex" ]; then
    echo "build-code-server: $OUT is current"
    exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
node_dir="$VENDOR/node-v$NODE_VERSION-$platform"
if [ ! -x "$node_dir/bin/node" ] || [ "$(cat "$node_dir/.pinned" 2>/dev/null)" != "$sha" ]; then
    curl -fsSL --retry 3 -o "$work/node.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$platform.tar.gz"
    echo "$sha  $work/node.tar.gz" | sha256 -c - >/dev/null
    rm -rf "$node_dir"
    mkdir -p "$VENDOR"
    tar -xzf "$work/node.tar.gz" -C "$VENDOR"
    echo "$sha" > "$node_dir/.pinned"
fi
NODE="$node_dir/bin/node"
export PATH="$node_dir/bin:$PATH"
# npm's own cache stays here, so a ~/.npm left unwritable (say, by an old sudo npm) can't fail the build.
export npm_config_cache="$VENDOR/npm-cache"
[ "$("$NODE" --version)" = "v$NODE_VERSION" ] || { echo "build-code-server: expected Node $NODE_VERSION" >&2; exit 1; }

codex_dir="$VENDOR/codex-$CODEX_VERSION-$codex_target"
# Only what T3 and a read-only turn run (README "Bundled Codex"); codex-exec-server and
# codex-resources (voice) stay out, and test/codex-turn.mjs fails if a turn needs them.
codex_keep=(codex-package.json bin/codex bin/codex-code-mode-host codex-path/rg)
# Linux (CI) has no Seatbelt: Codex's sandbox there is the package's bubblewrap.
case "$codex_target" in *-linux-*) codex_keep+=(codex-resources/bwrap) ;; esac
if [ ! -x "$codex_dir/bin/codex" ] || [ "$(cat "$codex_dir/.pinned" 2>/dev/null)" != "$codex_sha ${codex_keep[*]}" ]; then
    curl -fsSL --retry 3 -o "$work/codex.tar.gz" \
        "https://github.com/openai/codex/releases/download/rust-v$CODEX_VERSION/codex-package-$codex_target.tar.gz"
    echo "$codex_sha  $work/codex.tar.gz" | sha256 -c - >/dev/null
    rm -rf "$codex_dir"
    mkdir -p "$codex_dir"
    tar -xzf "$work/codex.tar.gz" -C "$codex_dir"
    rm -f "$work/codex.tar.gz"
    "$NODE" -e 'const m = require(process.argv[1]); if (m.version !== process.argv[2] || m.target !== process.argv[3] || m.entrypoint !== "bin/codex") { console.error("build-code-server: unexpected Codex package"); process.exit(1); }' \
        "$codex_dir/codex-package.json" "$CODEX_VERSION" "$codex_target"
    # Hashed straight from the checked archive, so the staged copy is checked against it.
    (cd "$codex_dir" && sha256 "${codex_keep[@]}") > "$codex_dir/.kept.sha256"
    echo "$codex_sha ${codex_keep[*]}" > "$codex_dir/.pinned"
fi

(cd "$ROOT/vendor/t3code" && "$node_dir/bin/npx" --yes "pnpm@$PNPM_VERSION" install --frozen-lockfile --ignore-scripts \
    --filter 't3...' --filter '@t3tools/scripts')
(cd "$MAC/CodeServer" && "$node_dir/bin/npm" ci --no-audit --no-fund && "$node_dir/bin/npm" run build)

next="$OUT.next"
rm -rf "$next"
"$NODE" "$ROOT/vendor/scripts/stage-code-server.mjs" --vendor "$ROOT/vendor/t3code" --out "$next" \
    --adapter "$MAC/CodeServer/dist/remy-code-server-adapter.mjs"
"$NODE" -e 'const v = require(process.argv[1]).node; if (v !== process.argv[2]) { console.error(`build-code-server: the helper embeds Node ${v}`); process.exit(1); }' \
    "$next/helper-size.json" "$NODE_VERSION"
"$NODE" "$ROOT/vendor/scripts/check-helper-bundle.mjs" "$next"
mkdir -p "$next/licenses"
cp "$ROOT/vendor/t3code/LICENSE" "$next/licenses/T3CODE-LICENSE"
cp "$node_dir/LICENSE" "$next/licenses/NODE-LICENSE"
# OpenAI's files as published, after the bundle check: Codex keeps its own login, which T3's patches drop.
for f in "${codex_keep[@]}"; do
    mkdir -p "$(dirname "$next/codex/$f")"
    cp -p "$codex_dir/$f" "$next/codex/$f"
done
(cd "$next/codex" && sha256 -c "$codex_dir/.kept.sha256" >/dev/null) || { echo "build-code-server: the staged Codex does not match its package" >&2; exit 1; }
# A scratch home, so the build never reads or writes the build machine's ~/.codex.
mkdir -p "$work/codex-home"
[ "$(HOME="$work/codex-home" CODEX_HOME="$work/codex-home" "$next/codex/bin/codex" --version)" = "codex-cli $CODEX_VERSION" ] || { echo "build-code-server: the staged Codex is not $CODEX_VERSION" >&2; exit 1; }
# The helper as Swift spawns it: hello finds the staged Codex (signed out, not unavailable), then shutdown, exit 0.
"$NODE" "$MAC/CodeServer/test/smoke-helper.mjs" "$next/remy-code-server" --codex
# A read-only turn on the staged Codex against a local stand-in model, with no account or network.
"$NODE" "$MAC/CodeServer/test/codex-turn.mjs" "$next/codex"
echo "$stamp" > "$next/.inputs"
rm -rf "$OUT"
mv "$next" "$OUT"
