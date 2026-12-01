#!/bin/bash
# Checks for the release supply chain (KAR-250). Uses only throwaway keys
# and temporary folders; never touches the Keychain, R2 or Pages.
#
#   scripts/release/test-release-scripts.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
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
scripts=("$here/../../Makefile")
for script in "$here"/*.sh; do [ "$script" = "$here/test-release-scripts.sh" ] || scripts+=("$script"); done
if grep -nE '^[^#]*\b(npx|dlx)\b' "${scripts[@]}"; then fail "npx or dlx in a release script"; fi
pass "no npx or dlx in release scripts"

source "$here/live-update.sh"

# The live appcast is built on only when its signature verifies.
key="$(openssl rand -base64 32)"
other="$(openssl rand -base64 32)"
mkdir "$work/www"
printf '%s\n' '<?xml version="1.0" encoding="utf-8"?>' \
    '<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><title>Remy</title>' \
    '<item><title>Remy 0.1.0</title><sparkle:version>1</sparkle:version></item></channel></rss>' > "$work/www/appcast.xml"
sign_update() { printf '%s' "$fixture_key" | "$tools/bin/sign_update" --ed-key-file - "$@"; }
fixture_key="$key" sign_update "$work/www/appcast.xml" >/dev/null
port="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$work/www" >/dev/null 2>&1 &
server=$!
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done
feed="http://127.0.0.1:$port/appcast.xml"
live() { fixture_key="$2" fetch_live_appcast "$1" "$work/live.xml" 2>/dev/null; }
live "$feed" "$key" && [ -s "$work/live.xml" ] || fail "a correctly signed feed was refused"
pass "a correctly signed live appcast is used"
live "$feed" "$other" && fail "a feed signed with another key was accepted"
pass "a feed signed with another key is refused"
sed -i '' 's#</channel>#<item><enclosure url="https://evil.example/x.dmg"/></item></channel>#' "$work/www/appcast.xml"
live "$feed" "$key" && fail "a tampered feed was accepted"
[ ! -e "$work/live.xml" ] || fail "a refused feed was left behind"
pass "a tampered live appcast is refused"
live "http://127.0.0.1:$port/missing.xml" "$key" && [ ! -e "$work/live.xml" ] || fail "no feed yet wasn't treated as the first release"
pass "no live appcast yet is the first release"

printf 'original bytes' > "$work/www/update.dmg"
digest="$(shasum -a 256 "$work/www/update.dmg" | awk '{print $1}')"
url="http://127.0.0.1:$port/update.dmg"
verify_served_dmg "$url" "$digest" "$work/served.dmg" || fail "matching DMG refused"
pass "the exact served DMG bytes verify"
printf 'different data' > "$work/www/update.dmg"
verify_served_dmg "$url" "$digest" "$work/served.dmg" 2>/dev/null && fail "same-length wrong DMG accepted"
pass "a same-length different DMG is refused"
