#!/bin/bash
# Uploads one DMG for the Publish update workflow to sign. The EdDSA key isn't
# on this Mac: only the workflow in release-repo/publish-update.yml signs, run
# by hand from main in HunchoBarney/remy-release (sign-update.sh).
#
#   make dmg && make publish-update
#
# 1. Checks the DMG holds the version Info.plist names, with the same
#    SUPublicEDKey and SUFeedURL, and that its release notes are written.
# 2. Uploads it to R2 as Remy-<version>-<build>.dmg and checks the public URL
#    serves every byte. Nothing lists it until the workflow publishes the
#    signed appcast.
# 3. Prints the SHA-256 to give the workflow.
set -euo pipefail

DMG="$1"
root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/scripts/release"
source "$here/config.sh"

[ -f "$DMG" ] || { echo "publish-update: no DMG at $DMG" >&2; exit 1; }
"$here/check-dmg.sh" "$DMG" "$root/Info.plist" "$root/release-notes" >/dev/null
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$root/Info.plist"; }
archive="Remy-$(plist CFBundleShortVersionString)-$(plist CFBundleVersion).dmg"

"$here/r2.sh" put "$DMG" "$archive" application/x-apple-diskimage
served="$(curl -fsSI "$REMY_UPDATES_BASE/$archive" | tr -d '\r' | awk 'tolower($1) == "content-length:" { print $2 }')"
[ "$served" = "$(stat -f %z "$DMG")" ] || {
    echo "publish-update: $REMY_UPDATES_BASE/$archive serves ${served:-nothing}, not the DMG's $(stat -f %z "$DMG") bytes" >&2; exit 1; }
cat <<EOF
publish-update: $archive is uploaded. To sign and publish it, run the workflow
from main: GitHub → HunchoBarney/remy-release → Actions → Publish update → Run
workflow, with sha256 = $(shasum -a 256 "$DMG" | cut -d' ' -f1)
EOF
