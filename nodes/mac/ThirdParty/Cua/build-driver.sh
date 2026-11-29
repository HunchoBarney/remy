#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$1"
TEST="${2:-}"
pin() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["peer_check"][sys.argv[2]])' "$HERE/pin.json" "$1"; }
if [ "$OUT" = --check-source ]; then
  TEST=--test
else
  WANT="$(pin sha256)"
  [[ "$WANT" =~ ^[a-f0-9]{64}$ ]] || { echo "cua-driver peer-check release pin is not approved" >&2; exit 1; }
fi
WORK=/tmp/remy-cua-driver
mkdir "$WORK"
trap 'rm -rf "$WORK"' EXIT

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
COMMIT="$(pin upstream_commit)"
PATCH="$HERE/peer-requirement.patch"
[ "$(sha "$PATCH")" = "$(pin patch_sha256)" ] || { echo "cua-driver source patch differs from its pin" >&2; exit 1; }

SRC="$WORK/cua"
git clone --quiet --filter=blob:none --no-checkout https://github.com/trycua/cua.git "$SRC"
git -C "$SRC" sparse-checkout set libs/cua-driver/rust libs/cua/crates libs/images
git -C "$SRC" checkout --quiet --detach "$COMMIT"
[ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ]
git -C "$SRC" apply "$PATCH"

export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
export CARGO_TARGET_DIR="$WORK/target"
export ZERO_AR_DATE=1
export MACOSX_DEPLOYMENT_TARGET=11.0
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
export RUSTFLAGS="--remap-path-prefix=$SRC=/cua --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
cd "$SRC/libs/cua-driver/rust"
cargo build --locked -p cua-driver --release --target aarch64-apple-darwin
BUILT="$CARGO_TARGET_DIR/aarch64-apple-darwin/release/cua-driver"
ACTUAL="$(sha "$BUILT")"
if [ "$OUT" != --check-source ] && [ "$ACTUAL" != "$WANT" ]; then
  echo "cua-driver: rebuilt $ACTUAL, expected $WANT; refusing to stage" >&2
  exit 1
fi
if [ "$TEST" = --test ]; then
  cargo test --locked -p platform-macos --release --target aarch64-apple-darwin --test peer_code
fi
if [ "$OUT" = --check-source ]; then
  echo "cua-driver: unapproved source-build SHA-256: $ACTUAL"
  sw_vers
  xcodebuild -version
  rustc --version
  xcrun vtool -show-build "$BUILT"
  exit 0
fi
cp "$BUILT" "$OUT"
