#!/bin/bash
# The app icon is Remy's mark, the Mac app's (nodes/mac/Home/public/remy.svg),
# on a white tile and a black one for dark mode. Writes
# Remy/Assets.xcassets/AppIcon.appiconset/icon{,-dark}.png at 1024 px, opaque.
set -euo pipefail
cd "$(dirname "$0")/.."
MARK=../mac/Home/public/remy.svg
SET=Remy/Assets.xcassets/AppIcon.appiconset
TMP=$(mktemp -d)
body=$(sed -E 's|^<svg[^>]*>||; s|</svg>$||; s|<style>.*</style>||' "$MARK")
for mode in light dark; do
  if [ $mode = light ]; then tile=#FFFFFF eye=#1B1E26 name=icon; else tile=#000000 eye=#F5F5F7 name=icon-dark; fi
  printf '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-14 -14 128 128"><style>.fc{fill:%s}.ey{fill:%s}</style><rect x="-14" y="-14" width="128" height="128" fill="%s"/>%s</svg>' \
    "$tile" "$eye" "$tile" "$body" > "$TMP/$name.svg"
  qlmanage -t -s 1024 -o "$TMP" "$TMP/$name.svg" > /dev/null 2>&1
  sips -s format jpeg -s formatOptions 100 "$TMP/$name.svg.png" --out "$TMP/$name.jpg" > /dev/null
  sips -z 1024 1024 -s format png "$TMP/$name.jpg" --out "$SET/$name.png" > /dev/null
done
rm -rf "$TMP"
