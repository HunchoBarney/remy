#!/bin/bash
# Signs one uploaded DMG and the appcast that lists it. Runs only in the sign
# job of the Publish update workflow (release-repo/publish-update.yml, run in
# HunchoBarney/remy-release), which checks this script and
# every repo file it runs against SHA-256s kept in the workflow before it
# starts. The EdDSA private key arrives in SPARKLE_ED_PRIVATE_KEY (a
# repository secret); it's unexported at once, so no child process inherits
# it, and reaches sign_update and ed25519-public.swift on stdin only.
#
#   scripts/release/sign-update.sh SHA256 OUTDIR
#
# Downloads Remy-<version>-<build>.dmg (version and build from Info.plist on
# main) from REMY_UPDATES_BASE and checks it has SHA256, then check-dmg.sh.
# Checks the key matches SUPublicEDKey, signs the DMG, builds on the live
# appcast only if its signature verifies (live-appcast.sh) and its newest
# build is the one before this (REMY_PREVIOUS_BUILD overrides that), and
# writes the signed OUTDIR/appcast.xml plus OUTDIR/pruned.txt, the archives
# it no longer lists. sign_update runs from a copy checked against its pinned
# hash.
set -euo pipefail

key="${SPARKLE_ED_PRIVATE_KEY:-}"
unset SPARKLE_ED_PRIVATE_KEY
[ -n "$key" ] || { echo "sign-update: SPARKLE_ED_PRIVATE_KEY isn't set" >&2; exit 1; }

SHA256="$1" OUT="$2"
root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/scripts/release"
source "$here/config.sh"
plist_file="${REMY_INFO_PLIST:-$root/Info.plist}"
notes_dir="${REMY_NOTES_DIR:-$root/release-notes}"
[[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "sign-update: '$SHA256' isn't a SHA-256" >&2; exit 1; }

plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$plist_file"; }
version="$(plist CFBundleShortVersionString)"
build="$(plist CFBundleVersion)"
public_key="$(plist SUPublicEDKey)"
archive="Remy-$version-$build.dmg"
[[ "$build" =~ ^[0-9]+$ ]] || { echo "sign-update: build '$build' isn't a whole number" >&2; exit 1; }
previous="${REMY_PREVIOUS_BUILD:-$((build - 1))}"
[[ "$previous" =~ ^[0-9]+$ ]] || { echo "sign-update: previous build '$previous' isn't a whole number" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL "$REMY_UPDATES_BASE/$archive" -o "$work/$archive"
echo "$SHA256  $work/$archive" | shasum -a 256 -c --status - || {
    echo "sign-update: $REMY_UPDATES_BASE/$archive doesn't have SHA-256 $SHA256" >&2; exit 1; }
minimum="$("$here/check-dmg.sh" "$work/$archive" "$plist_file" "$notes_dir")"

[ "$(printf '%s' "$key" | xcrun swift "$here/ed25519-public.swift")" = "$public_key" ] || {
    echo "sign-update: the signing key doesn't match SUPublicEDKey" >&2; exit 1; }

tools="$work/Sparkle"
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
sign_update() { printf '%s' "$key" | "$tools/bin/sign_update" --ed-key-file - "$@"; }
signature="$(sign_update -p "$work/$archive")"

SPARKLE_TOOLS="$tools" SPARKLE_ED_PRIVATE_KEY="$key" "$here/live-appcast.sh" "$REMY_UPDATES_FEED_URL" "$work/live.xml"
mkdir -p "$OUT"
python3 -I "$here/appcast.py" add --appcast "$work/live.xml" --out "$OUT/appcast.xml" --previous-build "$previous" \
    --build "$build" --version "$version" --minimum-system "$minimum" \
    --url "$REMY_UPDATES_BASE/$archive" --length "$(stat -f %z "$work/$archive")" \
    --ed-signature "$signature" --notes "$notes_dir/$version.md" --keep "$REMY_UPDATES_KEEP" > "$OUT/pruned.txt"
sign_update "$OUT/appcast.xml"
sign_update --verify "$OUT/appcast.xml"
sign_update --verify "$work/$archive" "$signature"
echo "sign-update: signed Remy $version ($build) and the appcast"
