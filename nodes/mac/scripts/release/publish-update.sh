#!/bin/bash
# Publishes one DMG as a Sparkle update. Never from CI.
#
# The EdDSA private key comes from the login Keychain through generate_keys
# (sparkle-keys.sh), exported to a private temporary folder that's deleted on
# exit; it must match Info.plist's SUPublicEDKey. generate_keys and
# sign_update are checked against their pinned hashes right before use
# (fetch-sparkle-tools.sh). r2.sh uploads with the R2 token or the pinned
# wrangler.
#
#   make dmg, annotate and push the release tag, then make publish-update.
#
# 1. Verifies the signed beta DMG against the annotated origin tag and
#    checks the mounted app's version, SUPublicEDKey and SUFeedURL.
# 2. Fetches the live appcast, adds this release with its notes from
#    release-notes/<version>.md, keeps the newest $REMY_UPDATES_KEEP, and
#    signs the whole feed (Info.plist sets SURequireSignedFeed).
# 3. Uploads the DMG to R2, checks the public URL serves all of it, uploads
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
key="$work/key/ed25519"
(umask 077 && mkdir "$work/key")
"$generate_keys" --account "$REMY_SPARKLE_ACCOUNT" -x "$key" >/dev/null
sign_update() { "$root/build/vendor/Sparkle/bin/sign_update" --ed-key-file "$key" "$@"; }
signature="$(sign_update -p "$DMG")"

archive="Remy-$version-$build.dmg"
"$here/live-appcast.sh" "$REMY_UPDATES_FEED_URL" "$key" "$work/live.xml"
python3 -I "$here/appcast.py" add --appcast "$work/live.xml" --out "$work/appcast.xml" \
    --build "$build" --version "$version" --minimum-system "$minimum" \
    --url "$REMY_UPDATES_BASE/$archive" --length "$(stat -f %z "$DMG")" \
    --ed-signature "$signature" --notes "$notes" --keep "$REMY_UPDATES_KEEP" > "$work/pruned.txt"
sign_update "$work/appcast.xml"
sign_update --verify "$work/appcast.xml"
sign_update --verify "$DMG" "$signature"
rm -P "$key"

"$here/r2.sh" put "$DMG" "$archive" application/x-apple-diskimage
served="$(curl -fsSI "$REMY_UPDATES_BASE/$archive" | tr -d '\r' | awk 'tolower($1) == "content-length:" { print $2 }')"
[ "$served" = "$(stat -f %z "$DMG")" ] || {
    echo "publish-update: $REMY_UPDATES_BASE/$archive serves ${served:-nothing}, not the DMG's $(stat -f %z "$DMG") bytes; the appcast wasn't published" >&2; exit 1; }
"$here/r2.sh" put "$work/appcast.xml" appcast.xml "application/rss+xml; charset=utf-8" "public, max-age=300"
while read -r old; do
    [ -n "$old" ] && "$here/r2.sh" delete "$old" || true
done < "$work/pruned.txt"
echo "publish-update: Remy $version ($build) is live at $REMY_UPDATES_FEED_URL"
