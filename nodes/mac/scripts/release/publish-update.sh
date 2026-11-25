#!/bin/bash
# Publishes one DMG as a Sparkle update, on the Mac that holds Remy's EdDSA
# key in its login Keychain (sparkle-keys.sh). Never from CI.
#
# Only generate_keys, which created the Keychain item and so is on its access
# list, reads the private key: it exports it to a file in a private temporary
# folder for sign_update and the folder is deleted on exit, so nothing asks
# to use the Keychain. r2.sh uploads with the R2 token or wrangler's login.
#
#   make dmg && make publish-update
#
# 1. Checks the DMG holds the version Info.plist names, with the same
#    SUPublicEDKey and SUFeedURL, then signs the DMG (EdDSA).
# 2. Fetches the live appcast, adds this release with its notes from
#    release-notes/<version>.md, keeps the newest $REMY_UPDATES_KEEP, and
#    signs the whole feed (Info.plist sets SURequireSignedFeed).
# 3. Uploads the DMG to R2, checks the public URL serves all of it, uploads
#    the appcast, then deletes archives the appcast no longer lists.
set -euo pipefail

DMG="$1"
root="$(cd "$(dirname "$0")/../.." && pwd)"
here="$root/scripts/release"
source "$here/config.sh"

[ -f "$DMG" ] || { echo "publish-update: no DMG at $DMG" >&2; exit 1; }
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
mount="$(mktemp -d)"
work="$(mktemp -d)"
trap 'rm -rf "$work"; detach_volume "$mount" && rm -rf "$mount"' EXIT
hdiutil attach -nobrowse -readonly -noautoopen -quiet -mountpoint "$mount" "$DMG"
app="$(find "$mount" -maxdepth 1 -name '*.app' -print -quit)"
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
if curl -fsSL "$REMY_UPDATES_FEED_URL" -o "$work/live.xml"; then :; else rm -f "$work/live.xml"; fi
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
