#!/bin/bash
# Fetches the pinned Vosk library and small English model into a vendor
# directory (default build/vendor/Vosk) and verifies their SHA-256.
#   <dest>/libvosk.dylib   from the official vosk 0.3.44 macOS wheel (universal2)
#   <dest>/model/          vosk-model-small-en-us-0.15
# A copy that is already there is re-hashed on every run, never trusted from
# its stamp, and one that no longer matches the pins fails the build.
#   fetch.sh [dest]          fetch, or re-verify what dest already holds
#   fetch.sh --verify <dir>  check a staged copy (libvosk.dylib and model/) offline
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WHEEL_URL="https://files.pythonhosted.org/packages/44/19/5e8299237bc2005c3d155d3b48adba6fd6484465ad5c970302fc1d37947d/vosk-0.3.44-py3-none-macosx_10_6_universal2.whl"
WHEEL_SHA256="029d0b3d6a5cff874c575b8a5814a4cccfb37608cff52e846c02a8c67a882801"
MODEL_URL="https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip"
MODEL_SHA256="30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"
LIBVOSK_SHA256="82fdfba0dde392a7dbba70f9c1a17f6e3da27a50444a9f53939508525a1e6fdf"
MODEL_TREE_SHA256="b0dde862fc075066d6da957044547c058b9bae886edb900edfe779c8f44dde4d"
STAMP="$WHEEL_SHA256 $MODEL_SHA256"

verified() { # dir
    [ -f "$1/libvosk.dylib" ] && [ -d "$1/model" ] \
        && [ "$(shasum -a 256 "$1/libvosk.dylib" | cut -d' ' -f1)" = "$LIBVOSK_SHA256" ] \
        && [ "$("$ROOT/scripts/tree-sha256.sh" "$1/model")" = "$MODEL_TREE_SHA256" ]
}

if [[ "${1:-}" == --verify ]]; then
    verified "$2" || { echo "Vosk in $2 differs from the pinned build. Refusing to use it." >&2; exit 1; }
    exit 0
fi

DEST="${1:-build/vendor/Vosk}"
if [[ -f "$DEST/.pinned" && "$(cat "$DEST/.pinned")" == "$STAMP" ]]; then
    verified "$DEST" && exit 0
    echo "Vosk in $DEST changed after it was fetched and no longer matches the pins. Inspect it, delete it and rerun." >&2
    exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/vosk.whl" "$WHEEL_URL"
echo "$WHEEL_SHA256  $work/vosk.whl" | shasum -a 256 -c - >/dev/null
curl -fsSL --retry 3 -o "$work/model.zip" "$MODEL_URL"
echo "$MODEL_SHA256  $work/model.zip" | shasum -a 256 -c - >/dev/null

unzip -q "$work/vosk.whl" vosk/libvosk.dyld -d "$work/wheel"
unzip -q "$work/model.zip" -d "$work/model"
mkdir "$work/out"
cp "$work/wheel/vosk/libvosk.dyld" "$work/out/libvosk.dylib"
mv "$work/model/vosk-model-small-en-us-0.15" "$work/out/model"
verified "$work/out" || { echo "the fetched Vosk does not match the pinned library and model hashes" >&2; exit 1; }
rm -rf "$DEST"
mkdir -p "$(dirname "$DEST")"
mv "$work/out" "$DEST"
echo "$STAMP" > "$DEST/.pinned"
echo "Vosk ready in $DEST"
