#!/bin/bash
# Stages the pinned cua-driver (pin.json, matching CuaDependency) at
# <dest>/cua-driver. The installed CuaDriver.app copy satisfies the pin
# offline; otherwise the release tarball is fetched and verified. Any hash
# mismatch fails the build.
#
# Set REMY_CUA_AUTO_UPDATE=1 for local dev builds to refresh pin.json to the
# latest verified non-nightly cua-driver-rs release before staging. Default
# builds (REMY_CUA_AUTO_UPDATE=0) remain strictly deterministic and pinned.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
pin() {
  python3 -I -c 'import functools,json,sys; print(functools.reduce(dict.__getitem__, sys.argv[2:], json.load(open(sys.argv[1]))))' "$HERE/pin.json" "$@"
}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
case "${REMY_CUA_AUTO_UPDATE:-0}" in
  0|1) ;;
  *) echo "REMY_CUA_AUTO_UPDATE must be 0 or 1" >&2; exit 1 ;;
esac
case "${REMY_CUA_PEER_CHECK:-0}" in
  0|1) ;;
  *) echo "REMY_CUA_PEER_CHECK must be 0 or 1" >&2; exit 1 ;;
esac
if [ "${1:-}" != --verify-executable ] && [ "${REMY_CUA_AUTO_UPDATE:-0}" = 1 ]; then
  if [ "${REMY_CUA_PEER_CHECK:-0}" = 1 ]; then
    echo "cua-driver auto-update is incompatible with REMY_CUA_PEER_CHECK=1" >&2
    exit 1
  fi
  node "$HERE/update-pin.mjs" --apply --pin "$HERE/pin.json"
fi
case "${REMY_CUA_PEER_CHECK:-0}" in
  0) WANT="$(pin sha256)" ;;
  1)
    WANT="$(pin peer_check sha256)"
    [[ "$WANT" =~ ^[a-f0-9]{64}$ ]] || { echo "cua-driver peer-check release pin is not approved" >&2; exit 1; }
    ;;
esac
verify() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(sha "$1")" = "$WANT" ] || {
    echo "cua-driver differs from the pinned build; refusing to embed it" >&2; return 1
  }
}
if [ "${1:-}" = --verify-executable ]; then
  verify "$2"
  exit
fi
DEST="$(mkdir -p "${1:-build/vendor}" && cd "${1:-build/vendor}" && pwd)"
OUT="$DEST/cua-driver"
if [ -f "$OUT" ] && [ ! -L "$OUT" ] && [ "$(sha "$OUT")" = "$WANT" ]; then exit 0; fi
work="$(mktemp -d "$DEST/.cua.XXXXXX")"; trap 'rm -rf "$work"' EXIT
INSTALLED="$(pin installed)"
if [ "${REMY_CUA_PEER_CHECK:-0}" = 1 ]; then
  /bin/bash "$HERE/build-driver.sh" "$work/cua-driver"
elif [ -f "$INSTALLED" ] && [ "$(sha "$INSTALLED")" = "$WANT" ]; then
  cp "$INSTALLED" "$work/cua-driver"
else
  curl -fL --retry 3 -o "$work/driver.tgz" "$(pin url)"
  [ "$(sha "$work/driver.tgz")" = "$(pin tarball_sha256)" ] || { echo "cua-driver tarball differs from the pin" >&2; exit 1; }
  tar -xzf "$work/driver.tgz" -C "$work" "$(pin member)"
  cp "$work/$(pin member)" "$work/cua-driver"
fi
verify "$work/cua-driver"
chmod +x "$work/cua-driver"
python3 -I -c 'import os,sys; os.replace(*sys.argv[1:])' "$work/cua-driver" "$OUT"
