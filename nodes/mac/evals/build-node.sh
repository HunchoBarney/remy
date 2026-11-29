#!/bin/bash
# Builds the eval's node: a debug Remy, bundled as "Remy Eval.app" with its own bundle id
# (com.karanvirkang.remy.eval) and an ad-hoc signature, so it shares no permissions, Keychain item or log with the
# installed Remy. Allow its permissions once (evals/run.sh --grant); a rebuild changes the ad-hoc signature, so macOS
# asks again after every rebuild. Set SWIFT_BUILD_LOCK to a file to serialise Swift builds with other checkouts;
# --bundle-only re-bundles the last debug build without building.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${REMY_EVAL_HOME:-$HOME/remy-eval}"
NAME="Remy Eval"
BUNDLE_ID=com.karanvirkang.remy.eval
if [ "${REMY_EVAL_VARIANT:-}" = cua68 ]; then
  NAME="Remy Eval 0.68"
  BUNDLE_ID=com.karanvirkang.remy.eval.cua68
fi
APP="$OUT/$NAME.app"
cd "$HERE"
[ -d build/vendor/WebRTC/LiveKitWebRTC.xcframework ] || python3 -I ThirdParty/WebRTC/fetch.py build/vendor/WebRTC
ThirdParty/Cua/fetch.sh build/vendor
if [ "${1:-}" = --bundle-only ]; then :
elif [ -n "${SWIFT_BUILD_LOCK:-}" ]; then /usr/bin/lockf -k "$SWIFT_BUILD_LOCK" swift build --product Remy; else swift build --product Remy; fi
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks" "$APP/Contents/Resources"
cp .build/debug/Remy "$APP/Contents/MacOS/Remy"
install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/Remy"
cp Info.plist "$APP/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "$BUNDLE_ID" "$APP/Contents/Info.plist"
plutil -replace CFBundleName -string "$NAME" "$APP/Contents/Info.plist"
plutil -remove SUFeedURL "$APP/Contents/Info.plist" 2>/dev/null || true
ditto build/vendor/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework "$APP/Contents/Frameworks/LiveKitWebRTC.framework"
ditto .build/debug/Sparkle.framework "$APP/Contents/Frameworks/Sparkle.framework"
cp build/vendor/cua-driver "$APP/Contents/Resources/cua-driver"
# The app's own signing, ad-hoc: it signs the embedded cua-driver and records its digest, which the node checks.
SIGN_IDENTITY=- HARDENED_RUNTIME=0 scripts/sign-app.sh "$APP"
echo "$APP"
