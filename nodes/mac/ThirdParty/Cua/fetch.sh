#!/bin/bash
# Stages the pinned cua-driver (pin.json, the same 0.38.0 build the old app
# embedded and its CuaDependency checks) at <dest>/cua-driver. The installed
# CuaDriver.app copy satisfies the pin offline; otherwise the release tarball
# is fetched and verified. Any hash mismatch fails the build.
#   fetch.sh [dest]              stage into dest (build/vendor)
#   fetch.sh --verify-app <app>  check the copy make app staged, right before signing
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
pin() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$HERE/pin.json" "$1"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
WANT="$(pin sha256)"
# sign-app.sh signs whatever is staged and Remy then trusts the driver by that
# signature, so the staged copy is checked against the pin just before.
if [ "${1:-}" = --verify-app ]; then
  STAGED="$2/Contents/Resources/cua-driver"
  [ -f "$STAGED" ] && [ "$(sha "$STAGED")" = "$WANT" ] || { echo "the staged cua-driver differs from the pinned build; refusing to embed it" >&2; exit 1; }
  exit 0
fi
DEST="$(mkdir -p "${1:-build/vendor}" && cd "${1:-build/vendor}" && pwd)"
OUT="$DEST/cua-driver"
if [ -f "$OUT" ] && [ "$(sha "$OUT")" = "$WANT" ]; then exit 0; fi
INSTALLED="$(pin installed)"
if [ -f "$INSTALLED" ] && [ "$(sha "$INSTALLED")" = "$WANT" ]; then
  cp "$INSTALLED" "$OUT"
else
  work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
  curl -fL --retry 3 -o "$work/driver.tgz" "$(pin url)"
  [ "$(sha "$work/driver.tgz")" = "$(pin tarball_sha256)" ] || { echo "cua-driver tarball differs from the pin" >&2; exit 1; }
  tar -xzf "$work/driver.tgz" -C "$work" "$(pin member)"
  cp "$work/$(pin member)" "$OUT"
fi
[ "$(sha "$OUT")" = "$WANT" ] || { echo "cua-driver differs from the pinned build; refusing to embed it" >&2; exit 1; }
chmod +x "$OUT"
