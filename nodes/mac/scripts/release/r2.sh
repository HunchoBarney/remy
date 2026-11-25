#!/bin/bash
# Puts or deletes one object in Remy's R2 bucket.
#
# With an R2 API token in the login Keychain (config.sh), it goes through
# R2's S3 API with the curl that ships with macOS: a single SigV4-signed PUT
# takes up to 5 GiB, and the token's key ID and secret reach curl on stdin,
# never on its command line. Without one it uses wrangler and the Cloudflare
# login already on this Mac (`wrangler login`), which stops at 300 MiB.
#
#   scripts/release/r2.sh put build/Remy-0.1.1.dmg Remy-0.1.1-2.dmg application/x-apple-diskimage
#   scripts/release/r2.sh put appcast.xml appcast.xml application/rss+xml "public, max-age=300"
#   scripts/release/r2.sh delete Remy-0.1.0-1.dmg
set -euo pipefail

source "$(cd "$(dirname "$0")" && pwd)/config.sh"
key_id="$(security find-generic-password -s "$REMY_R2_KEYCHAIN_SERVICE" 2>/dev/null | sed -n 's/^ *"acct"<blob>="\(.*\)"$/\1/p' || true)"

if [ -z "$key_id" ]; then
    wrangler() { npx --yes "wrangler@$WRANGLER_VERSION" "$@"; }
    case "${1:-}" in
        put)
            FILE="$2" KEY="$3" TYPE="${4:-application/octet-stream}" CACHE="${5:-}"
            [ -f "$FILE" ] || { echo "r2: no file at $FILE" >&2; exit 1; }
            [ "$(stat -f %z "$FILE")" -le $((300 * 1024 * 1024)) ] || {
                echo "r2: $FILE is over wrangler's 300 MiB limit; add the R2 API token (RELEASE.md)" >&2; exit 1; }
            wrangler r2 object put "$REMY_UPDATES_BUCKET/$KEY" --remote --file "$FILE" \
                --content-type "$TYPE" ${CACHE:+--cache-control "$CACHE"} ;;
        delete)
            wrangler r2 object delete "$REMY_UPDATES_BUCKET/$2" --remote ;;
        *) echo "usage: r2.sh put FILE KEY [TYPE [CACHE-CONTROL]] | r2.sh delete KEY" >&2; exit 2 ;;
    esac
    exit 0
fi

[ -n "$REMY_R2_ACCOUNT_ID" ] || { echo "r2: set REMY_R2_ACCOUNT_ID to the Cloudflare account that holds $REMY_UPDATES_BUCKET (see RELEASE.md)" >&2; exit 1; }
secret="$(security find-generic-password -s "$REMY_R2_KEYCHAIN_SERVICE" -w)"
endpoint="https://$REMY_R2_ACCOUNT_ID.r2.cloudflarestorage.com/$REMY_UPDATES_BUCKET"
s3() { printf 'user = "%s:%s"\n' "$key_id" "$secret" | curl --config - --silent --show-error --fail-with-body --aws-sigv4 "aws:amz:auto:s3" "$@"; }

case "${1:-}" in
    put)
        FILE="$2" KEY="$3" TYPE="${4:-application/octet-stream}" CACHE="${5:-}"
        [ -f "$FILE" ] || { echo "r2: no file at $FILE" >&2; exit 1; }
        s3 -H "x-amz-content-sha256: $(shasum -a 256 "$FILE" | cut -d' ' -f1)" -H "Content-Type: $TYPE" \
            ${CACHE:+-H "Cache-Control: $CACHE"} --upload-file "$FILE" "$endpoint/$KEY" ;;
    delete)
        s3 -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" -X DELETE "$endpoint/$2" ;;
    *) echo "usage: r2.sh put FILE KEY [TYPE [CACHE-CONTROL]] | r2.sh delete KEY" >&2; exit 2 ;;
esac
