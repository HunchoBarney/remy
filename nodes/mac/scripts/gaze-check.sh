#!/bin/sh
# The owner-present eye-tracking accuracy test, about four minutes.
# Run it only with the owner at the Mac and his go: it turns the camera on.
#
#   scripts/gaze-check.sh [out-dir]        (GAZE_DISTANCE_CM=55 by default)
#
# It builds a debug Remy and wraps it as build/RemyGazeCheck.app under its own
# bundle id (com.karanvirkang.remy.gazecheck), so the camera permission macOS
# asks for belongs to the harness, never to Remy. The owner answers that prompt
# himself. Steps: five-dot calibration, a 3×3 grid (18 trials of 2 s), the grid
# again after leaning back, two side-by-side panels (10 trials), 12 "click
# this" trials on a toolbar of 8 buttons at real macOS size (look at the button
# with the dot, press Space; if numbers appear, press the one you meant), then
# an optional dim-light grid. Space goes on, Esc stops. Results, numbers only,
# go to <out-dir>/gaze-check.json: hit rates for the grid, quadrants and
# halves, by centre/edge/corner, the panels, the unsure rate, median error in
# degrees, the buttons with raw gaze, snapped on the first try and after the
# numbered badges, fps, CPU and the time to the first readable face. It signs
# the harness ad hoc (codesign -s -), never with a Keychain identity.
set -eu
cd "$(dirname "$0")/.."
OUT="${1:-$HOME/remy-gaze-check/$(date +%Y%m%d-%H%M%S)}"
DISTANCE="${GAZE_DISTANCE_CM:-55}"
APP=build/RemyGazeCheck.app

/usr/bin/lockf -k "$HOME/.capy/work/swift-build.lock" swift build
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks" "$OUT"
cp .build/debug/Remy "$APP/Contents/MacOS/RemyGazeCheck"
install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/RemyGazeCheck"
ditto build/vendor/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework "$APP/Contents/Frameworks/LiveKitWebRTC.framework"
ditto .build/debug/Sparkle.framework "$APP/Contents/Frameworks/Sparkle.framework"
PLIST="$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string com.karanvirkang.remy.gazecheck" \
  -c "Add :CFBundleExecutable string RemyGazeCheck" -c "Add :CFBundleName string RemyGazeCheck" \
  -c "Add :CFBundlePackageType string APPL" -c "Add :LSMinimumSystemVersion string 26.0" -c "Add :LSUIElement bool true" \
  -c "Add :NSCameraUsageDescription string The Remy eye-tracking accuracy test reads the camera while it runs. Nothing is saved but the scores." "$PLIST"
codesign --force --deep --sign - "$APP"

echo "Sit as usual, about $DISTANCE cm from the screen. Follow the dots; Space goes on, Esc stops."
open -W -n "$APP" --args --gaze-check "$OUT" --distance-cm "$DISTANCE"
if [ -f "$OUT/gaze-check.json" ]; then
  python3 -I -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["summary"], indent=2, sort_keys=True))' "$OUT/gaze-check.json"
  echo "Full results: $OUT/gaze-check.json"
else
  echo "No results were written (stopped before the end, or the camera wasn't allowed)." >&2
  exit 1
fi
