#!/bin/bash
# Publishes one Remy for Windows installer (RELEASE.md, "Remy for Windows").
# Uploads it to R2 as windows/RemySetup-<version>.exe, checks the public URL
# serves exactly those bytes, signs them with the Windows Ed25519 key, and
# publishes windows/latest.json, the record Remy for Windows checks for a new
# version: "signature" covers the installer bytes, and "manifest_signature"
# covers "remy-windows-update\n<version>\n<url>\n<sha256>\n<size>" (no
# trailing newline), which the app checks before it shows any notice. The key is its own, never the Mac's Sparkle key: the login Keychain,
# Sparkle account remy-windows, exported by generate_keys to a private
# temporary folder only for the signature and erased on exit.
#
#   scripts/release/publish-windows.sh RemySetup-0.1.0.exe SHA256 MINIMUM_WINDOWS "One line of notes"
set -euo pipefail

EXE="$1" SHA256="$2" MINIMUM="$3" NOTES="$4"
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
source "$here/config.sh"
account="${REMY_WINDOWS_KEY_ACCOUNT:-remy-windows}"
public_key="${REMY_WINDOWS_PUBLIC_KEY:-Q4nVcnwbWovw9SzDaHpy9WaQV2U1AdzIT0YMdStcayc=}"
download_base="${REMY_WINDOWS_DOWNLOAD_BASE:-https://updates.heyremy.net}"
fail() { echo "publish-windows: $1" >&2; exit 1; }

name="$(basename "$EXE")"
[[ "$name" =~ ^RemySetup-([0-9]+\.[0-9]+\.[0-9]+)\.exe$ ]] || fail "$name isn't RemySetup-<X.Y.Z>.exe"
version="${BASH_REMATCH[1]}"
[ -f "$EXE" ] || fail "no installer at $EXE"
[[ "$SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "'$SHA256' isn't a SHA-256"
echo "$SHA256  $EXE" | shasum -a 256 -c --status - || fail "$EXE doesn't have SHA-256 $SHA256"
[ -n "$MINIMUM" ] && [ -n "$NOTES" ] || fail "give the minimum Windows version and one line of notes"

work="$(mktemp -d)"
trap 'rm -P "$work/key/ed25519" 2>/dev/null || true; rm -rf "$work"' EXIT
status="$(curl -sSL -o "$work/live.json" -w '%{http_code}' "$REMY_UPDATES_BASE/windows/latest.json")" || status=000
case "$status" in
    200) python3 -I -c 'import json, sys
live = json.load(open(sys.argv[1]))["version"]
key = lambda v: tuple(int(part) for part in v.split("."))
sys.exit(0 if key(sys.argv[2]) > key(live) else "publish-windows: %s is not newer than the published %s" % (sys.argv[2], live))' "$work/live.json" "$version" ;;
    404) ;;
    *) fail "$REMY_UPDATES_BASE/windows/latest.json answered $status" ;;
esac

"$here/r2.sh" put "$EXE" "windows/$name" application/vnd.microsoft.portable-executable
curl -fsSL "$REMY_UPDATES_BASE/windows/$name" -o "$work/served.exe"
echo "$SHA256  $work/served.exe" | shasum -a 256 -c --status - || fail "$REMY_UPDATES_BASE/windows/$name doesn't serve the installer's bytes"

tools="$root/build/vendor/Sparkle"
"$here/fetch-sparkle-tools.sh" "$tools" >/dev/null
[ "$("$tools/bin/generate_keys" --account "$account" -p | tr -d '[:space:]')" = "$public_key" ] || fail "the $account key in the Keychain isn't the one Remy for Windows embeds ($public_key)"
(umask 077 && mkdir "$work/key")
"$tools/bin/generate_keys" --account "$account" -x "$work/key/ed25519" >/dev/null
signature="$("$tools/bin/sign_update" --ed-key-file "$work/key/ed25519" -p "$EXE")"
"$tools/bin/sign_update" --ed-key-file "$work/key/ed25519" --verify "$EXE" "$signature"
url="$download_base/windows/$name"
size="$(stat -f %z "$EXE")"
printf 'remy-windows-update\n%s\n%s\n%s\n%s' "$version" "$url" "$SHA256" "$size" > "$work/manifest"
manifest_signature="$("$tools/bin/sign_update" --ed-key-file "$work/key/ed25519" -p "$work/manifest")"
"$tools/bin/sign_update" --ed-key-file "$work/key/ed25519" --verify "$work/manifest" "$manifest_signature"
rm -P "$work/key/ed25519"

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
