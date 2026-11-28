#!/bin/bash
# Builds the eval's node: a debug Remy, bundled as "Remy Eval.app" with its own bundle id
# (com.karanvirkang.remy.eval) and an ad-hoc signature, so it shares no permissions, Keychain item or log with the
# installed Remy. Allow its permissions once (evals/run.sh --grant); a rebuild changes the ad-hoc signature, so macOS
# asks again after every rebuild. Set SWIFT_BUILD_LOCK to a file to serialise Swift builds with other checkouts.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${REMY_EVAL_HOME:-$HOME/remy-eval}"
APP="$OUT/Remy Eval.app"
cd "$HERE"
[ -d build/vendor/WebRTC/LiveKitWebRTC.xcframework ] || python3 -I ThirdParty/WebRTC/fetch.py build/vendor/WebRTC
[ -x build/vendor/cua-driver ] || ThirdParty/Cua/fetch.sh build/vendor
if [ -n "${SWIFT_BUILD_LOCK:-}" ]; then /usr/bin/lockf -k "$SWIFT_BUILD_LOCK" swift build --product Remy; else swift build --product Remy; fi
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks" "$APP/Contents/Resources"
cp .build/debug/Remy "$APP/Contents/MacOS/Remy"
install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/Remy"
cp Info.plist "$APP/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string com.karanvirkang.remy.eval "$APP/Contents/Info.plist"
plutil -replace CFBundleName -string "Remy Eval" "$APP/Contents/Info.plist"
plutil -remove SUFeedURL "$APP/Contents/Info.plist" 2>/dev/null || true
ditto build/vendor/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework "$APP/Contents/Frameworks/LiveKitWebRTC.framework"
ditto .build/debug/Sparkle.framework "$APP/Contents/Frameworks/Sparkle.framework"
cp build/vendor/cua-driver "$APP/Contents/Resources/cua-driver"
xattr -cr "$APP"
codesign --force --deep --sign - "$APP"
echo "$APP"
