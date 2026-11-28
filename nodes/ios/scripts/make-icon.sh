#!/bin/bash
# Renders the app icon from the orb: launches `-preview icon` on a booted
# simulator in light and dark, crops the centred square and writes
# Remy/Assets.xcassets/AppIcon.appiconset/icon{,-dark}.png at 1024 px, opaque.
# Usage: scripts/make-icon.sh <simulator id>, with a Debug build installed.
set -euo pipefail
cd "$(dirname "$0")/.."
SIM=$1
SET=Remy/Assets.xcassets/AppIcon.appiconset
TMP=$(mktemp -d)
for mode in light dark; do
  xcrun simctl ui "$SIM" appearance $mode
  xcrun simctl terminate "$SIM" com.karanvirkang.remy.ios 2>/dev/null || true
  xcrun simctl launch "$SIM" com.karanvirkang.remy.ios -preview icon > /dev/null
  sleep 20
  xcrun simctl io "$SIM" screenshot --type=png "$TMP/raw.png" > /dev/null 2>&1
  width=$(sips -g pixelWidth "$TMP/raw.png" | awk '/pixelWidth/ {print $2}')
  height=$(sips -g pixelHeight "$TMP/raw.png" | awk '/pixelHeight/ {print $2}')
  sips -c "$width" "$width" --cropOffset $(( (height - width) / 2 )) 0 "$TMP/raw.png" --out "$TMP/square.png" > /dev/null
  sips -z 1024 1024 -s format jpeg -s formatOptions 100 "$TMP/square.png" --out "$TMP/square.jpg" > /dev/null
  name=icon; [ $mode = dark ] && name=icon-dark
  sips -s format png "$TMP/square.jpg" --out "$SET/$name.png" > /dev/null
done
xcrun simctl terminate "$SIM" com.karanvirkang.remy.ios 2>/dev/null || true
rm -rf "$TMP"
