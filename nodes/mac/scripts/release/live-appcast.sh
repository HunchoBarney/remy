#!/bin/bash
# Fetches the live appcast into OUT for publish-update.sh to add a release
# to, and refuses one whose embedded EdDSA signature doesn't verify with the
# signing key, so whoever can write the bucket or the Pages project but
# doesn't hold the key can't slip items into the next signed feed. No feed
# yet (404, the first release) leaves OUT absent.
#
#   scripts/release/live-appcast.sh FEED_URL KEY_FILE OUT
set -euo pipefail

URL="$1" KEY="$2" OUT="$3"
here="$(cd "$(dirname "$0")" && pwd)"
tools="${SPARKLE_TOOLS:-$here/../../build/vendor/Sparkle}"
sign_update="$tools/bin/sign_update"

rm -f "$OUT"
status="$(curl -sSL -o "$OUT" -w '%{http_code}' "$URL")" || status=000
case "$status" in
    200) ;;
    404) rm -f "$OUT"; exit 0 ;;
    *) echo "live-appcast: $URL answered $status" >&2; rm -f "$OUT"; exit 1 ;;
esac
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
"$sign_update" --ed-key-file "$KEY" --verify "$OUT" >/dev/null 2>&1 || {
    echo "live-appcast: the live appcast's signature doesn't verify with this key; refusing to build on it" >&2
    rm -f "$OUT"; exit 1; }
