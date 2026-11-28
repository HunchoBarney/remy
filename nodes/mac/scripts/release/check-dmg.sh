#!/bin/bash
# Checks a Remy DMG against the Info.plist it was built from: same version
# and build, SUPublicEDKey and SUFeedURL, release notes written. Prints the
# app's LSMinimumSystemVersion.
#
#   scripts/release/check-dmg.sh DMG INFO_PLIST NOTES_DIR
set -euo pipefail

DMG="$1" PLIST="$2" NOTES="$3"
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/config.sh"
source "$here/detach.sh"

plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST"; }
version="$(plist CFBundleShortVersionString)"
build="$(plist CFBundleVersion)"
public_key="$(plist SUPublicEDKey 2>/dev/null || true)"
[ -n "$public_key" ] || { echo "check-dmg: $PLIST has no SUPublicEDKey" >&2; exit 1; }
[ "$(plist SUFeedURL)" = "$REMY_UPDATES_FEED_URL" ] || {
    echo "check-dmg: SUFeedURL ($(plist SUFeedURL)) isn't $REMY_UPDATES_FEED_URL from config.sh" >&2; exit 1; }
notes="$NOTES/$version.md"
[ -f "$notes" ] || { echo "check-dmg: write $notes first (scripts/release/bump-version.sh makes it)" >&2; exit 1; }
if grep -q 'TODO' "$notes"; then echo "check-dmg: $notes still has a TODO" >&2; exit 1; fi

mount="$(mktemp -d)"
trap 'detach_volume "$mount" && rm -rf "$mount"' EXIT
hdiutil attach -nobrowse -readonly -noautoopen -quiet -mountpoint "$mount" "$DMG"
app="$(find "$mount" -maxdepth 1 -name '*.app' -print -quit)"
[ -n "$app" ] || { echo "check-dmg: no app inside $DMG" >&2; exit 1; }
inside() { /usr/libexec/PlistBuddy -c "Print :$1" "$app/Contents/Info.plist"; }
[ "$(inside CFBundleVersion)" = "$build" ] && [ "$(inside CFBundleShortVersionString)" = "$version" ] || {
    echo "check-dmg: the DMG holds $(inside CFBundleShortVersionString) ($(inside CFBundleVersion)), $PLIST says $version ($build)" >&2; exit 1; }
[ "$(inside SUPublicEDKey)" = "$public_key" ] || { echo "check-dmg: the DMG's app has a different SUPublicEDKey" >&2; exit 1; }
[ "$(inside SUFeedURL)" = "$REMY_UPDATES_FEED_URL" ] || { echo "check-dmg: the DMG's app asks a different SUFeedURL" >&2; exit 1; }
inside LSMinimumSystemVersion
