#!/bin/bash
# Checks for the release supply chain (KAR-250) and the signing workflow.
# Uses only throwaway keys, a throwaway DMG and temporary folders; never
# touches the Keychain, R2 or Pages.
#
#   scripts/release/test-release-scripts.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
work="$(mktemp -d)"
server=""
trap '[ -n "$server" ] && kill "$server" 2>/dev/null; rm -rf "$work"' EXIT
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1" >&2; exit 1; }

# A sign_update swapped in place, stamp and all, is refetched, never used.
tools="$work/Sparkle"
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
printf '#!/bin/sh\necho planted\n' > "$tools/bin/sign_update"
echo 1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27 > "$tools/.pinned"
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
[ "$("$tools/bin/sign_update" --help 2>&1 | head -1)" != planted ] || fail "planted sign_update survived"
pass "a planted sign_update is refetched"

# Release scripts never fetch and run packages on the fly.
scripts=("$here/../../Makefile" "$repo/.github/workflows/publish-update.yml")
for script in "$here"/*.sh; do [ "$script" = "$here/test-release-scripts.sh" ] || scripts+=("$script"); done
if grep -nE '^[^#]*\b(npx|pnpx|bunx|dlx)\b' "${scripts[@]}"; then fail "npx, pnpx, bunx or dlx in a release script"; fi
pass "no npx, pnpx, bunx or dlx in release scripts"

# Only a hand-run workflow on main reads the signing key.
workflow="$repo/.github/workflows/publish-update.yml"
[ "$(sed -n '/^on:/,/^[a-z]/p' "$workflow" | grep -E '^  [a-z_]+:' | tr -d ' ')" = "workflow_dispatch:" ] ||
    fail "publish-update.yml runs on something other than workflow_dispatch"
grep -q "if: github.ref == 'refs/heads/main'" "$workflow" || fail "publish-update.yml doesn't require main"
readers="$(grep -rl 'SPARKLE_ED_PRIVATE_KEY' "$repo/.github")"
[ "$readers" = "$workflow" ] || fail "something other than publish-update.yml names the signing key: $readers"
pass "only the hand-run publish workflow on main reads the key"

# A throwaway key, and a feed signed with it served on localhost.
openssl rand -base64 32 > "$work/key"
openssl rand -base64 32 > "$work/other"
mkdir "$work/www"
printf '%s\n' '<?xml version="1.0" encoding="utf-8"?>' \
    '<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><title>Remy</title>' \
    '<item><title>Remy 0.1.0</title><sparkle:version>1</sparkle:version></item></channel></rss>' > "$work/www/appcast.xml"
"$tools/bin/sign_update" --ed-key-file "$work/key" "$work/www/appcast.xml" >/dev/null
cp "$work/www/appcast.xml" "$work/signed.xml"
port="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$work/www" >/dev/null 2>&1 &
server=$!
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done
base="http://127.0.0.1:$port"

# The live appcast is built on only when its signature verifies.
live() { SPARKLE_TOOLS="$tools" SPARKLE_ED_PRIVATE_KEY="$(cat "$2")" "$here/live-appcast.sh" "$1" "$work/live.xml" 2>"$work/err"; }
live "$base/appcast.xml" "$work/key" && [ -s "$work/live.xml" ] || fail "a correctly signed feed was refused: $(cat "$work/err")"
pass "a correctly signed live appcast is used"
live "$base/appcast.xml" "$work/other" && fail "a feed signed with another key was accepted"
grep -q "doesn't verify" "$work/err" || fail "a feed signed with another key failed for another reason: $(cat "$work/err")"
pass "a feed signed with another key is refused"
sed -i '' 's#</channel>#<item><enclosure url="https://evil.example/x.dmg"/></item></channel>#' "$work/www/appcast.xml"
live "$base/appcast.xml" "$work/key" && fail "a tampered feed was accepted"
grep -q "doesn't verify" "$work/err" || fail "a tampered feed failed for another reason: $(cat "$work/err")"
[ ! -e "$work/live.xml" ] || fail "a refused feed was left behind"
pass "a tampered live appcast is refused"
cp "$work/signed.xml" "$work/www/appcast.xml"
live "$base/missing.xml" "$work/key" && fail "a missing feed was treated as the first release"
pass "a missing live appcast is refused"
REMY_FIRST_RELEASE=1 live "$base/missing.xml" "$work/key" && [ ! -e "$work/live.xml" ] || fail "REMY_FIRST_RELEASE=1 didn't allow a missing feed"
pass "REMY_FIRST_RELEASE=1 allows a missing live appcast"

# sign-update.sh signs a served DMG and builds a signed appcast on the live one.
public="$(xcrun swift "$here/ed25519-public.swift" < "$work/key")"
mkdir -p "$work/dmg/Remy.app/Contents" "$work/notes"
cat > "$work/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleShortVersionString</key><string>0.1.1</string>
<key>CFBundleVersion</key><string>2</string>
<key>LSMinimumSystemVersion</key><string>26.0</string>
<key>SUPublicEDKey</key><string>$public</string>
<key>SUFeedURL</key><string>$base/appcast.xml</string>
</dict></plist>
EOF
cp "$work/Info.plist" "$work/dmg/Remy.app/Contents/Info.plist"
echo "- A test release." > "$work/notes/0.1.1.md"
hdiutil create -quiet -fs HFS+ -volname Remy -srcfolder "$work/dmg" "$work/www/Remy-0.1.1-2.dmg"
sha="$(shasum -a 256 "$work/www/Remy-0.1.1-2.dmg" | cut -d' ' -f1)"
sign() {
    REMY_UPDATES_BASE="$base" REMY_INFO_PLIST="$work/Info.plist" REMY_NOTES_DIR="$work/notes" \
        SPARKLE_ED_PRIVATE_KEY="$(cat "$1")" "$here/sign-update.sh" "$2" "$work/out" >/dev/null 2>"$work/err"
}
sign "$work/other" "$sha" && fail "sign-update signed with a key that isn't SUPublicEDKey"
grep -q "doesn't match SUPublicEDKey" "$work/err" || fail "the wrong key failed for another reason: $(cat "$work/err")"
pass "sign-update refuses a key that isn't SUPublicEDKey"
sign "$work/key" "$(printf '0%.0s' $(seq 64))" && fail "sign-update signed a DMG with the wrong SHA-256"
grep -q "doesn't have SHA-256" "$work/err" || fail "the wrong SHA-256 failed for another reason: $(cat "$work/err")"
pass "sign-update refuses a DMG that isn't the one named"
sign "$work/key" "$sha" || fail "sign-update failed: $(cat "$work/err")"
"$tools/bin/sign_update" --ed-key-file "$work/key" --verify "$work/out/appcast.xml" || fail "the new appcast doesn't verify"
grep -q "$base/Remy-0.1.1-2.dmg" "$work/out/appcast.xml" && grep -q '<sparkle:version>1</sparkle:version>' "$work/out/appcast.xml" ||
    fail "the new appcast doesn't list both releases"
pass "sign-update signs the DMG and an appcast listing it on top of the live one"
