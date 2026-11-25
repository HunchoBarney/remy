#!/bin/bash
# Notarizes and staples a Developer ID-signed DMG. A no-op until the owner
# has a Developer ID: until REMY_TEAM_ID is set it says so and exits 0. Both
# come from config.sh and can be overridden from the environment.
#   REMY_TEAM_ID          the 10-character Apple team id
#   REMY_NOTARY_PROFILE   a notarytool Keychain profile (default remy-notary), made once (owner step):
#       xcrun notarytool store-credentials remy-notary --apple-id <id> --team-id <team>
#
# It refuses a DMG (or the app inside) that isn't signed by that team with a
# hardened runtime, since Apple would reject it after a long wait, then
# submits, waits, prints Apple's log on rejection, staples the ticket and
# checks the result with Gatekeeper.
#
#   scripts/release/notarize.sh build/Remy-0.1.0.dmg
set -euo pipefail

DMG="$1"
source "$(cd "$(dirname "$0")" && pwd)/config.sh"
if [ -z "$REMY_TEAM_ID" ]; then
    echo "notarize: skipped (set REMY_TEAM_ID in scripts/release/config.sh once Remy has a Developer ID)"
    exit 0
fi

team_of() { codesign -dvv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }
[ "$(team_of "$DMG")" = "$REMY_TEAM_ID" ] || { echo "notarize: $DMG isn't signed by team $REMY_TEAM_ID" >&2; exit 1; }

source "$(cd "$(dirname "$0")" && pwd)/detach.sh"
mount="$(mktemp -d)"
trap 'detach_volume "$mount" && rm -rf "$mount"' EXIT
hdiutil attach -nobrowse -readonly -noautoopen -quiet -mountpoint "$mount" "$DMG"
app="$(find "$mount" -maxdepth 1 -name '*.app' -print -quit)"
[ -n "$app" ] || { echo "notarize: no app inside $DMG" >&2; exit 1; }
[ "$(team_of "$app")" = "$REMY_TEAM_ID" ] || { echo "notarize: $(basename "$app") isn't signed by team $REMY_TEAM_ID" >&2; exit 1; }
codesign -dv "$app" 2>&1 | grep -q 'flags=.*runtime' || {
    echo "notarize: $(basename "$app") has no hardened runtime; build with HARDENED_RUNTIME=1" >&2; exit 1; }
detach_volume "$mount"

result="$(xcrun notarytool submit "$DMG" --keychain-profile "$REMY_NOTARY_PROFILE" --wait --output-format json)"
status="$(printf '%s' "$result" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("status",""))')"
if [ "$status" != "Accepted" ]; then
    id="$(printf '%s' "$result" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')"
    echo "notarize: Apple answered '$status' for $DMG" >&2
    [ -n "$id" ] && xcrun notarytool log "$id" --keychain-profile "$REMY_NOTARY_PROFILE" >&2 || true
    exit 1
fi
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
spctl --assess --type open --context context:primary-signature --verbose "$DMG"
echo "notarize: $DMG is notarized and stapled"
