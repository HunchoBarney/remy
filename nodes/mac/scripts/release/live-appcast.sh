#!/bin/bash
# Fetches the live appcast into OUT for sign-update.sh to add a release to,
# and refuses one whose embedded EdDSA signature doesn't verify with the
# signing key (SPARKLE_ED_PRIVATE_KEY, passed to sign_update on stdin), so
# whoever can write the bucket or the Pages project but doesn't hold the key
# can't slip items into the next signed feed. A missing feed (404) is
# refused too, unless REMY_FIRST_RELEASE=1 says there's none yet.
#
#   scripts/release/live-appcast.sh FEED_URL OUT
set -euo pipefail

URL="$1" OUT="$2"
here="$(cd "$(dirname "$0")" && pwd)"
tools="${SPARKLE_TOOLS:-$here/../../build/vendor/Sparkle}"
[ -n "${SPARKLE_ED_PRIVATE_KEY:-}" ] || { echo "live-appcast: SPARKLE_ED_PRIVATE_KEY isn't set" >&2; exit 1; }

rm -f "$OUT"
status="$(curl -sSL -o "$OUT" -w '%{http_code}' "$URL")" || status=000
case "$status" in
    200) ;;
    404)
        rm -f "$OUT"
        [ "${REMY_FIRST_RELEASE:-0}" = 1 ] && exit 0
        echo "live-appcast: $URL is missing; set REMY_FIRST_RELEASE=1 only if no release was ever published" >&2
        exit 1 ;;
    *) echo "live-appcast: $URL answered $status" >&2; rm -f "$OUT"; exit 1 ;;
esac
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
printf '%s' "$SPARKLE_ED_PRIVATE_KEY" | "$tools/bin/sign_update" --ed-key-file - --verify "$OUT" >/dev/null 2>&1 || {
    echo "live-appcast: the live appcast's signature doesn't verify with this key; refusing to build on it" >&2
    rm -f "$OUT"; exit 1; }
