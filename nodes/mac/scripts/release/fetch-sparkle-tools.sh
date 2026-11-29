#!/bin/bash
# Puts Sparkle's generate_keys and sign_update, for the Sparkle version
# Package.swift pins, in a vendor directory (default build/vendor/Sparkle)
# and checks each one against its pinned SHA-256 on every run, so a binary
# swapped in place after the download is refetched rather than trusted. The
# release scripts run this right before they use either tool.
set -euo pipefail

DEST="${1:-build/vendor/Sparkle}"
VERSION="2.10.1"
URL="https://github.com/sparkle-project/Sparkle/releases/download/$VERSION/Sparkle-$VERSION.tar.xz"
SHA256="1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27"
TOOLS="c37679f98d9121981cf7b2d18592fdc8b44931bffa604acf10c9e11791b6222e  bin/generate_keys
43c249771bafc3aa581228abae00731a012d324691b8292860896635050be76b  bin/sign_update"

verified() (
    [ -d "$1" ] && [ ! -L "$1" ] && cd "$1" || return 1
    [ -d bin ] && [ ! -L bin ] || return 1
    for tool in bin/generate_keys bin/sign_update; do
        [ -f "$tool" ] && [ ! -L "$tool" ] && [ -x "$tool" ] || return 1
    done
    printf '%s\n' "$TOOLS" | shasum -a 256 -c --status -
)

if verified "$DEST"; then exit 0; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/sparkle.tar.xz" "$URL"
echo "$SHA256  $work/sparkle.tar.xz" | shasum -a 256 -c - >/dev/null
mkdir "$work/x"
tar -xf "$work/sparkle.tar.xz" -C "$work/x" ./bin/generate_keys ./bin/sign_update ./LICENSE
verified "$work/x" || { echo "fetch-sparkle-tools: Sparkle $VERSION's tools don't match their pinned hashes" >&2; exit 1; }
rm -rf "$DEST"
mkdir -p "$DEST"
mv "$work/x/bin" "$work/x/LICENSE" "$DEST/"
verified "$DEST" || { echo "fetch-sparkle-tools: $DEST changed while it was written" >&2; exit 1; }
echo "Sparkle $VERSION tools ready in $DEST"
