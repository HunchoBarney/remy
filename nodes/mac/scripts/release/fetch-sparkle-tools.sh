#!/bin/bash
# Fetches Sparkle's command-line tools (generate_keys, sign_update) for the
# Sparkle version Package.swift pins, verifies the archive's SHA-256 and
# unpacks bin/ into a vendor directory (default build/vendor/Sparkle).
set -euo pipefail

DEST="${1:-build/vendor/Sparkle}"
VERSION="2.10.1"
URL="https://github.com/sparkle-project/Sparkle/releases/download/$VERSION/Sparkle-$VERSION.tar.xz"
SHA256="1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27"

if [[ -f "$DEST/.pinned" && "$(cat "$DEST/.pinned")" == "$SHA256" ]]; then exit 0; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/sparkle.tar.xz" "$URL"
echo "$SHA256  $work/sparkle.tar.xz" | shasum -a 256 -c - >/dev/null
mkdir "$work/x"
tar -xf "$work/sparkle.tar.xz" -C "$work/x" ./bin ./LICENSE
rm -rf "$DEST"
mkdir -p "$DEST"
mv "$work/x/bin" "$work/x/LICENSE" "$DEST/"
echo "$SHA256" > "$DEST/.pinned"
echo "Sparkle $VERSION tools ready in $DEST"
