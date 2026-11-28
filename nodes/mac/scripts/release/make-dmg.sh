#!/bin/bash
# Packs a signed Remy.app into the drag-to-Applications DMG people download:
# the app on the left, an Applications link on the right, over create-dmg's
# arrow background. create-dmg (sindresorhus, MIT, pinned with its lockfile
# in scripts/release/dmg) lays it out through appdmg, which writes the
# Finder window settings itself, so nothing drives Finder or asks for
# Automation permission and it runs headless in CI.
#
# The DMG is signed with the identity that signed the app (ad-hoc for an
# ad-hoc app), with a secure timestamp when that's a Developer ID, then
# checked: the image verifies, the signature verifies, and the mounted
# volume holds exactly the app and the Applications link.
#
#   scripts/release/make-dmg.sh build/Remy.app build/Remy-0.1.0.dmg
set -euo pipefail

APP="$1"
OUT="$2"
TITLE="${DMG_TITLE:-Remy}"
here="$(cd "$(dirname "$0")" && pwd)"

[ -d "$APP" ] || { echo "make-dmg: no app at $APP" >&2; exit 1; }
codesign --verify --strict "$APP"
codesign -dv "$APP" 2>&1 | grep -q '^CodeDirectory .*flags=.*runtime' \
    || { echo "make-dmg: $APP isn't signed with the hardened runtime; build it with make dmg" >&2; exit 1; }

(cd "$here/dmg" && corepack pnpm install --frozen-lockfile --silent)

source "$here/detach.sh"
work="$(mktemp -d)"
mount="$work/mount"
trap 'detach_volume "$mount" && rm -rf "$work"' EXIT

"$here/dmg/node_modules/.bin/create-dmg" --overwrite --no-code-sign --no-version-in-filename \
    --dmg-title="$TITLE" "$APP" "$work"
built=("$work"/*.dmg)
[ -f "${built[0]}" ] || { echo "make-dmg: create-dmg produced no DMG" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
mv "${built[0]}" "$OUT"

identity="$(codesign -dvv "$APP" 2>&1 | sed -n 's/^Authority=//p' | head -1)"
case "$identity" in
    "Developer ID Application:"*) codesign --force --timestamp --sign "$identity" "$OUT" ;;
    "") codesign --force --sign - "$OUT" ;;
    *) codesign --force --sign "$identity" "$OUT" ;;
esac

hdiutil verify -quiet "$OUT"
codesign --verify --strict "$OUT"
hdiutil attach -nobrowse -readonly -noautoopen -quiet -mountpoint "$mount" "$OUT"
app_name="$(basename "$APP")"
[ -d "$mount/$app_name" ] || { echo "make-dmg: $app_name missing from the volume" >&2; exit 1; }
[ "$(readlink "$mount/Applications")" = "/Applications" ] || { echo "make-dmg: no Applications link" >&2; exit 1; }
codesign --verify --deep --strict "$mount/$app_name"
echo "make-dmg: $OUT ($(du -h "$OUT" | cut -f1), signed by ${identity:-ad-hoc})"
