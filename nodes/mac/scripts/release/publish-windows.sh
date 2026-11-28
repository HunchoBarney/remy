#!/bin/bash
# Publishes one Remy for Windows installer (RELEASE.md, "Remy for Windows").
# The owner runs --sign to produce the two public signatures directly from
# the Windows Keychain account. The publish path uses only the public key.
#
#   scripts/release/publish-windows.sh --sign EXE SHA256 > signatures.txt
#   scripts/release/publish-windows.sh EXE SHA256 MINIMUM_WINDOWS NOTES signatures.txt
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
source "$here/config.sh"
public_key="Q4nVcnwbWovw9SzDaHpy9WaQV2U1AdzIT0YMdStcayc="
download_base="${REMY_WINDOWS_DOWNLOAD_BASE:-https://updates.heyremy.net}"
fail() { echo "publish-windows: $1" >&2; exit 1; }

if [ "${1:-}" = --sign ]; then
    shift
    [ "$#" = 2 ] || fail "usage: publish-windows.sh --sign EXE SHA256"
    sign_only=1
else
    [ "$#" = 5 ] || fail "usage: publish-windows.sh EXE SHA256 MINIMUM_WINDOWS NOTES signatures.txt"
    sign_only=0
fi
EXE="$1" SHA256="$2"

name="$(basename "$EXE")"
[[ "$name" =~ ^RemySetup-([0-9]+\.[0-9]+\.[0-9]+)\.exe$ ]] || fail "$name isn't RemySetup-<X.Y.Z>.exe"
version="${BASH_REMATCH[1]}"
[ -f "$EXE" ] || fail "no installer at $EXE"
[[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "'$SHA256' isn't a SHA-256"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
installer="$work/$name"
cp -- "$EXE" "$installer"
echo "$SHA256  $installer" | shasum -a 256 -c --status - || fail "$EXE doesn't have SHA-256 $SHA256"
url="$download_base/windows/$name"
size="$(stat -f %z "$installer")"
printf 'remy-windows-update\n%s\n%s\n%s\n%s' "$version" "$url" "$SHA256" "$size" > "$work/manifest"

if [ "$sign_only" = 1 ]; then
    tools="$work/Sparkle"
    "$here/fetch-sparkle-tools.sh" "$tools" >&2
    "$tools/bin/sign_update" --account remy-windows -p "$installer"
    "$tools/bin/sign_update" --account remy-windows -p "$work/manifest"
    exit 0
fi

MINIMUM="$3" NOTES="$4" SIGNATURES="$5"
[ -n "$MINIMUM" ] && [ -n "$NOTES" ] || fail "give the minimum Windows version and one line of notes"
node - "$public_key" "$SIGNATURES" "$installer" "$work/manifest" > "$work/verified" <<'JS' || fail "installer or manifest signature does not verify against the Windows update key"
const { createPublicKey, verify } = require("node:crypto");
const { readFileSync } = require("node:fs");
const [publicKey, signaturesPath, installer, manifest] = process.argv.slice(2);
const signatures = readFileSync(signaturesPath, "utf8").trim().split(/\r?\n/);
if (signatures.length !== 2 || !signatures.every(signature => /^[A-Za-z0-9+/]{86}==$/.test(signature))) {
    process.exit(1);
}
const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "base64")]),
    format: "der", type: "spki"
});
if (![installer, manifest].every((path, i) => verify(null, readFileSync(path), key, Buffer.from(signatures[i], "base64")))) {
    process.exit(1);
}
process.stdout.write(signatures.join("\n") + "\n");
JS
{ IFS= read -r signature; IFS= read -r manifest_signature; } < "$work/verified"

status="$(curl -sSL -o "$work/live.json" -w '%{http_code}' "$REMY_UPDATES_BASE/windows/latest.json")" || status=000
case "$status" in
    200) python3 -I -c 'import json, sys
live = json.load(open(sys.argv[1]))["version"]
key = lambda v: tuple(int(part) for part in v.split("."))
sys.exit(0 if key(sys.argv[2]) > key(live) else "publish-windows: %s is not newer than the published %s" % (sys.argv[2], live))' "$work/live.json" "$version" ;;
    404) ;;
    *) fail "$REMY_UPDATES_BASE/windows/latest.json answered $status" ;;
esac

"$here/r2.sh" put "$installer" "windows/$name" application/vnd.microsoft.portable-executable
curl -fsSL "$url" -o "$work/served.exe"
echo "$SHA256  $work/served.exe" | shasum -a 256 -c --status - || fail "$url doesn't serve the installer's bytes"

python3 -I -c 'import datetime, json, sys
version, url, sha256, size, minimum, notes, signature, manifest_signature = sys.argv[1:9]
published = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(json.dumps({"version": version, "url": url, "sha256": sha256, "size": int(size), "minimum_windows": minimum,
                  "notes": notes, "published": published, "signature": signature,
                  "manifest_signature": manifest_signature}, indent=2))' \
    "$version" "$url" "$SHA256" "$size" "$MINIMUM" "$NOTES" "$signature" "$manifest_signature" > "$work/latest.json"
"$here/r2.sh" put "$work/latest.json" windows/latest.json "application/json; charset=utf-8" "public, max-age=300"
curl -fsS "$REMY_UPDATES_BASE/windows/latest.json" | cmp -s - "$work/latest.json" || fail "the served latest.json isn't the one just written"
echo "publish-windows: Remy for Windows $version is live at $download_base/RemySetup.exe"
