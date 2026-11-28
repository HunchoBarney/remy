#!/bin/bash
# Builds cua-driver from the pinned upstream commit plus peer-requirement.patch
# (N-04: the daemon admits only Remy and Remy's own driver proxies on its
# socket, by code signature, instead of any process of the same user).
#
#   build-driver.sh                    build and print the binary's SHA-256
#   build-driver.sh --test             also run the patch's peer admission tests
#
# Nothing embeds the patched build yet: make app still stages the upstream
# release that pin.json's sha256 names. Shipping the patched driver means
# hosting this binary, pinning its hash in pin.json and reproducing it in CI,
# which is a packaging decision still to be made.
#
# The build always happens in /tmp/remy-cua-driver: cargo hashes the absolute
# path of every workspace path dependency into its symbol names, so two
# checkouts at different paths give different binaries even with
# --remap-path-prefix. Needs git, rustup (the toolchain comes from upstream's
# rust-toolchain.toml) and Xcode's command line tools. A build takes about
# 2 GB; delete /tmp/remy-cua-driver afterwards.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK=/tmp/remy-cua-driver
pin() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$HERE/pin.json" "$1"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

COMMIT="$(pin upstream_commit)"
PATCH="$HERE/$(pin patch)"
[ "$(sha "$PATCH")" = "$(pin patch_sha256)" ] || { echo "build-driver: $PATCH differs from its pin" >&2; exit 1; }

mkdir -p "$WORK"
SRC="$WORK/cua"
if [ ! -d "$SRC/.git" ]; then
  git clone --quiet --filter=blob:none --no-checkout https://github.com/trycua/cua.git "$SRC"
fi
git -C "$SRC" sparse-checkout set libs/cua-driver/rust libs/cua/crates libs/images
git -C "$SRC" fetch --quiet origin "$COMMIT" 2>/dev/null || true
git -C "$SRC" checkout --quiet --force --detach "$COMMIT"
git -C "$SRC" clean --quiet -fdx -- libs
[ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ]
git -C "$SRC" apply "$PATCH"

export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
export CARGO_TARGET_DIR="$WORK/target"
export ZERO_AR_DATE=1
export RUSTFLAGS="--remap-path-prefix=$SRC=/cua --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
cd "$SRC/libs/cua-driver/rust"
cargo --version
cargo build --locked -p cua-driver --release --target aarch64-apple-darwin
cp "$CARGO_TARGET_DIR/aarch64-apple-darwin/release/cua-driver" "$WORK/cua-driver"
echo "build-driver: built $(sha "$WORK/cua-driver")  $WORK/cua-driver"

if [ "${1:-}" = --test ]; then
  cargo test --locked -p platform-macos --release --target aarch64-apple-darwin --test peer_code
fi
