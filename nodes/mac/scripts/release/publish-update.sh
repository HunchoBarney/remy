#!/bin/bash
# Publishes one DMG as a Sparkle update. Never from CI.
#
# sign_update reads the EdDSA private key directly from the login Keychain.
# Its public key must match Info.plist's SUPublicEDKey. generate_keys and
# sign_update are checked against their pinned hashes before use
# (fetch-sparkle-tools.sh). r2.sh uploads with the R2 token or pinned wrangler.
#
#   make dmg, annotate and push the release tag, then make publish-update.
#
# 1. Verifies the signed beta DMG against the annotated origin tag and
#    checks the mounted app's version, SUPublicEDKey and SUFeedURL.
# 2. Fetches the live appcast, adds this release with its notes from
#    release-notes/<version>.md, keeps the newest $REMY_UPDATES_KEEP, and
#    signs the whole feed (Info.plist sets SURequireSignedFeed).
# 3. Uploads the DMG to R2, checks the served DMG's SHA-256, uploads
#    the appcast, then deletes archives the appcast no longer lists.
set -euo pipefail

source_dmg="$1"
root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/scripts/release"
source "$here/config.sh"

[ -f "$source_dmg" ] || { echo "publish-update: no DMG at $source_dmg" >&2; exit 1; }
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$root/Info.plist"; }
version="$(plist CFBundleShortVersionString)"
build="$(plist CFBundleVersion)"
public_key="$(plist SUPublicEDKey 2>/dev/null || true)"
[ -n "$public_key" ] || { echo "publish-update: Info.plist has no SUPublicEDKey; run scripts/release/sparkle-keys.sh first" >&2; exit 1; }
[ "$(plist SUFeedURL)" = "$REMY_UPDATES_FEED_URL" ] || {
    echo "publish-update: Info.plist's SUFeedURL ($(plist SUFeedURL)) isn't $REMY_UPDATES_FEED_URL from config.sh" >&2; exit 1; }
notes="$root/release-notes/$version.md"
[ -f "$notes" ] || { echo "publish-update: write $notes first (scripts/release/bump-version.sh makes it)" >&2; exit 1; }
if grep -q 'TODO' "$notes"; then echo "publish-update: $notes still has a TODO" >&2; exit 1; fi

source "$here/detach.sh"
source "$here/live-update.sh"
umask 077
work="$(mktemp -d)"
mount="$work/mount"
trap 'detach_volume "$mount" && rm -rf "$work"' EXIT
mkdir "$mount"
DMG="$work/update.dmg"
cp -- "$source_dmg" "$DMG"

codesign --verify --strict "$DMG"
dmg_signature="$(codesign -dvv "$DMG" 2>&1)"
grep -E '^Authority=.+' <<<"$dmg_signature" >/dev/null || {
    echo "publish-update: the DMG needs a certificate signature" >&2; exit 1; }
hdiutil attach -nobrowse -readonly -noautoopen -quiet -mountpoint "$mount" "$DMG"
app="$mount/Remy.app"
[ -d "$app" ] && [ ! -L "$app" ] || {
    echo "publish-update: the DMG must contain Remy.app" >&2; exit 1; }
codesign --verify --deep --strict -R='identifier "com.karanvirkang.remy"' "$app"
app_signature="$(codesign -dvv "$app" 2>&1)"
grep -E '^Authority=.+' <<<"$app_signature" >/dev/null || {
    echo "publish-update: Remy.app needs a certificate signature" >&2; exit 1; }
grep -E '^CodeDirectory .*flags=[^[:space:]]*\(([^)]*,)?runtime[,)]' <<<"$app_signature" >/dev/null || {
    echo "publish-update: Remy.app needs the hardened runtime" >&2; exit 1; }
python3 -I -B "$root/../../scripts/ci/check-release-version.py" publish mac "$app/Contents/Info.plist" "$DMG"
inside() { /usr/libexec/PlistBuddy -c "Print :$1" "$app/Contents/Info.plist"; }
[ "$(inside CFBundleVersion)" = "$build" ] && [ "$(inside CFBundleShortVersionString)" = "$version" ] || {
    echo "publish-update: the DMG holds $(inside CFBundleShortVersionString) ($(inside CFBundleVersion)), Info.plist says $version ($build)" >&2; exit 1; }
[ "$(inside SUPublicEDKey)" = "$public_key" ] || { echo "publish-update: the DMG's app has a different SUPublicEDKey; rebuild it" >&2; exit 1; }
[ "$(inside SUFeedURL)" = "$REMY_UPDATES_FEED_URL" ] || { echo "publish-update: the DMG's app asks a different SUFeedURL; rebuild it" >&2; exit 1; }
minimum="$(inside LSMinimumSystemVersion)"
detach_volume "$mount"

"$here/fetch-sparkle-tools.sh" "$root/build/vendor/Sparkle"
generate_keys="$root/build/vendor/Sparkle/bin/generate_keys"
[ "$("$generate_keys" --account "$REMY_SPARKLE_ACCOUNT" -p | tr -d '[:space:]')" = "$public_key" ] || {
    echo "publish-update: the Keychain key doesn't match Info.plist's SUPublicEDKey" >&2; exit 1; }
sign_update() { "$root/build/vendor/Sparkle/bin/sign_update" --account "$REMY_SPARKLE_ACCOUNT" "$@"; }
signature="$(sign_update -p "$DMG")"

archive="Remy-$version-$build.dmg"
fetch_live_appcast "$REMY_UPDATES_FEED_URL" "$work/live.xml"
python3 -I "$here/appcast.py" add --appcast "$work/live.xml" --out "$work/appcast.xml" \
    --build "$build" --version "$version" --minimum-system "$minimum" \
    --url "$REMY_UPDATES_BASE/$archive" --length "$(stat -f %z "$DMG")" \
    --ed-signature "$signature" --notes "$notes" --keep "$REMY_UPDATES_KEEP" > "$work/pruned.txt"
sign_update "$work/appcast.xml"
sign_update --verify "$work/appcast.xml"
sign_update --verify "$DMG" "$signature"
snapshot_sha="$(shasum -a 256 "$DMG")"

"$here/r2.sh" put "$DMG" "$archive" application/x-apple-diskimage
verify_served_dmg "$REMY_UPDATES_BASE/$archive" "${snapshot_sha%% *}" "$work/served.dmg"
"$here/r2.sh" put "$work/appcast.xml" appcast.xml "application/rss+xml; charset=utf-8" "public, max-age=300"
while read -r old; do
    [ -n "$old" ] && "$here/r2.sh" delete "$old" || true
done < "$work/pruned.txt"
echo "publish-update: Remy $version ($build) is live at $REMY_UPDATES_FEED_URL"
