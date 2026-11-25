#!/bin/bash
# OWNER STEP, once, on the Mac that will publish updates. Never run it from
# an automated job: generate_keys writes to the login Keychain and macOS asks
# to allow that.
#
# Creates Remy's EdDSA (ed25519) update-signing key in the login Keychain
# under the account "remy" (reusing it if it already exists), and writes the
# public half into Info.plist's SUPublicEDKey. Commit that Info.plist change:
# from the next build on, Remy starts Sparkle and accepts only updates (and
# appcasts) signed with this key.
#
# Back the private key up somewhere offline right after:
#   build/vendor/Sparkle/bin/generate_keys --account remy -x ~/Desktop/remy-sparkle-key
# then move that file to a password manager or an encrypted drive and delete
# it. If the key is lost, installed copies can't verify another update and
# people have to download Remy again.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
source "$root/scripts/release/config.sh"
"$root/scripts/release/fetch-sparkle-tools.sh" "$root/build/vendor/Sparkle"
bin="$root/build/vendor/Sparkle/bin"

if public=$("$bin/generate_keys" --account "$REMY_SPARKLE_ACCOUNT" -p 2>/dev/null); then
    echo "Using the existing Remy key in the login Keychain."
else
    "$bin/generate_keys" --account "$REMY_SPARKLE_ACCOUNT" >/dev/null
    public=$("$bin/generate_keys" --account "$REMY_SPARKLE_ACCOUNT" -p)
fi
public="$(echo "$public" | tr -d '[:space:]')"
if [ "$(printf '%s' "$public" | base64 -d 2>/dev/null | wc -c | tr -d ' ')" != 32 ]; then
    echo "sparkle-keys: generate_keys printed something that isn't a public key: $public" >&2
    exit 1
fi
# PlistBuddy would rewrite the whole file and drop its comments.
PUBLIC_KEY="$public" perl -0pi -e 's#(<key>SUPublicEDKey</key>\s*<string>)[^<]*(</string>)#$1$ENV{PUBLIC_KEY}$2#' "$root/Info.plist"
[ "$(/usr/libexec/PlistBuddy -c "Print :SUPublicEDKey" "$root/Info.plist")" = "$public" ] || {
    echo "sparkle-keys: couldn't write SUPublicEDKey into Info.plist" >&2; exit 1; }
echo "SUPublicEDKey is now $public in Info.plist. Commit it, then back up the private key:"
echo "  $bin/generate_keys --account $REMY_SPARKLE_ACCOUNT -x ~/Desktop/remy-sparkle-key"
