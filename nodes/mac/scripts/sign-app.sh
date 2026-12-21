#!/bin/bash
# Sign a staged Remy.app in place — extracted from the Makefile so
# both `app` (in-checkout sign) and `local` (sign the ~/remy-local copy)
# share one implementation. The synced Documents checkout stamps
# com.apple.provenance on every file; codesign counts it as detritus, so
# staging outside Documents (`make local`) is the reliable path.
set -euo pipefail

APP="$1"
HARDENED_RUNTIME="${HARDENED_RUNTIME:-0}"
REMY_STRICT_LIBRARY_VALIDATION="${REMY_STRICT_LIBRARY_VALIDATION:-0}"
case "$HARDENED_RUNTIME:$REMY_STRICT_LIBRARY_VALIDATION" in
    0:0|1:0|1:1) ;;
    *) echo "sign-app: expected 0 or 1; strict library validation requires HARDENED_RUNTIME=1" >&2; exit 1 ;;
esac
CUA_FETCH="$(cd "$(dirname "$0")/../ThirdParty/Cua" && pwd)/fetch.sh"
CUA_DRIVER="$APP/Contents/Resources/cua-driver"
CODE_SERVER="$APP/Contents/Resources/CodeServer/remy-code-server"
CODEX="$APP/Contents/Resources/CodeServer/codex/bin"
if [ "${REMY_CUA_PEER_CHECK:-0}" = 1 ] && [ "$HARDENED_RUNTIME" != 1 ]; then
    echo "sign-app: the Cua peer-check build requires the hardened runtime" >&2
    exit 1
fi
"$CUA_FETCH" --verify-executable "$CUA_DRIVER"
IDENTITY_NAME="Jarvis Local Dev"
# The identity's name before the product rename. A Mac that already has it
# keeps signing with it: a new certificate changes the designated
# requirement, and macOS would drop every TCC grant just as it does for
# an ad-hoc signature.
LEGACY_IDENTITY_NAME="Jev Voice Local Dev"

xattr -dr com.apple.FinderInfo "$APP" 2>/dev/null || true
xattr -cr "$APP" 2>/dev/null || true

# A stable self-signed identity keeps macOS TCC grants (Accessibility,
# Screen Recording, Microphone, Camera) across rebuilds — adhoc signatures
# key on cdhash, so every rebuild invalidates permissions and re-prompts.
# We never fall back to `-`: the fix for a missing identity is minting it
# once, not silently signing into a TCC-reset trap.
find_identity() {
    local identities name
    identities=$(security find-identity -v -p codesigning)
    for name in "$IDENTITY_NAME" "$LEGACY_IDENTITY_NAME"; do
        if grep -qF "\"$name\"" <<<"$identities"; then
            echo "$name"
            return
        fi
    done
}

# Mint the identity once: an openssl-generated self-signed cert carrying
# the codeSigning EKU, imported into the login keychain with codesign on
# the item's ACL so builds don't trip a keychain-access prompt. The p12
# and its throwaway password live only inside this function's temp dir.
# The body runs in a subshell so the temp-dir cleanup is a plain EXIT trap
# that can't leak into the rest of the script.
mint_identity() (
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    cat > "$work/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $IDENTITY_NAME
[ext]
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
basicConstraints = critical, CA:false
EOF
    openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
        -keyout "$work/key.pem" -out "$work/cert.pem" \
        -config "$work/openssl.cnf" >/dev/null 2>&1 || return 1
    local pass
    pass=$(openssl rand -hex 16)
    openssl pkcs12 -export -out "$work/id.p12" \
        -inkey "$work/key.pem" -in "$work/cert.pem" \
        -name "$IDENTITY_NAME" -passout "pass:$pass" >/dev/null 2>&1 || return 1
    security import "$work/id.p12" \
        -k "$HOME/Library/Keychains/login.keychain-db" -P "$pass" \
        -T /usr/bin/codesign -T /usr/bin/security >/dev/null || return 1
    [ -n "$(find_identity)" ]
)

# With REMY_TEAM_ID set in scripts/release/config.sh, Remy is signed with that
# team's Developer ID Application certificate, and a Mac without it stops
# here rather than shipping a self-signed build by mistake.
source "$(cd "$(dirname "$0")" && pwd)/release/config.sh"
developer_id_identity() {
    security find-identity -v -p codesigning \
        | sed -n "s/.*\"\(Developer ID Application: .* ($REMY_TEAM_ID)\)\"$/\1/p" | head -1
}
if [ -z "${SIGN_IDENTITY:-}" ] && [ -n "$REMY_TEAM_ID" ]; then
    SIGN_IDENTITY="$(developer_id_identity)"
    [ -n "$SIGN_IDENTITY" ] || {
        echo "sign-app: no \"Developer ID Application: … ($REMY_TEAM_ID)\" identity in the login Keychain (RELEASE.md, owner steps)" >&2
        exit 1
    }
fi

# SIGN_IDENTITY=- signs ad-hoc for CI packaging checks, which never run the
# app and so never touch TCC.
IDENTITY="${SIGN_IDENTITY:-$(find_identity)}"
if [ -z "$IDENTITY" ]; then
    echo "sign-app: '$IDENTITY_NAME' not in the login keychain — minting it"
    mint_identity && IDENTITY=$(find_identity) || true
fi

if [ -z "$IDENTITY" ]; then
    cat >&2 <<EOF
sign-app: no "$IDENTITY_NAME" codesigning identity, and the scripted mint failed.
Refusing to adhoc-sign — an adhoc signature changes the cdhash every build,
so macOS would revoke every TCC grant (Accessibility, Microphone, Camera,
Screen Recording) on the next relaunch.

Create the identity once in Keychain Access:
  Keychain Access → Certificate Assistant → Create a Certificate…
    Name: $IDENTITY_NAME
    Identity Type: Self-Signed Root
    Certificate Type: Code Signing
then re-run this script.
EOF
    exit 1
fi
SIGN="$IDENTITY"
echo "sign-app: signing with '$SIGN'"

# Hardened runtime, which notarization requires, is on for `make dmg` and off
# for `make app` until the owner's retest on a hardened build (RELEASE.md).
# HARDENED_RUNTIME=1 turns it on: every Mach-O
# gets --options runtime and the entitlements in scripts/release/entitlements
# (a secure timestamp too under a Developer ID), nested bundles are signed
# innermost first, and the app is sealed without --deep.
ENTITLEMENTS="$(cd "$(dirname "$0")" && pwd)/release/entitlements"
EXECUTABLE="$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$APP/Contents/Info.plist")"
developer_id=0
case "$SIGN" in "Developer ID Application:"*) developer_id=1 ;; esac
runtime=()
if [ "$HARDENED_RUNTIME" = 1 ]; then
    runtime=(--options runtime)
    if [ "$developer_id" = 1 ]; then runtime+=(--timestamp); fi
    echo "sign-app: hardened runtime on"
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Without a Team ID, only executables that load non-system libraries need
# the library-validation exception. The host loads Vosk via dlopen as well
# as its frameworks; the strict opt-in tests it without the exception.
entitlements_for() {
    local file="$1" base="" out linked dlv=0
    [ "$HARDENED_RUNTIME" = 1 ] || return 0
    case "$(file -b "$file")" in *executable*) ;; *) return 0 ;; esac
    case "$file" in
        "$EXECUTABLE") base="$ENTITLEMENTS/remy.entitlements" ;;
        */Resources/cua-driver) base="$ENTITLEMENTS/cua-driver.entitlements" ;;
        "$CODE_SERVER") base="$ENTITLEMENTS/code-server.entitlements" ;;
        "$CODEX/codex"|"$CODEX/codex-code-mode-host") base="$ENTITLEMENTS/codex.entitlements" ;;
    esac
    out="$work/$(printf '%s' "$file" | shasum | cut -c1-16).entitlements"
    if [ "$developer_id" != 1 ]; then
        if [ "$file" = "$EXECUTABLE" ]; then
            if [ "$REMY_STRICT_LIBRARY_VALIDATION" = 0 ]; then dlv=1; fi
        elif [ "$file" = "$CODE_SERVER" ]; then
            # Code's helper loads its signed node-pty and fff-node addons with dlopen.
            dlv=1
        else
            linked="$(otool -L "$file")" || return 1
            if awk '/^[[:space:]]/ && NF && $1 !~ /^\/(System\/|usr\/lib\/)/ { found=1 } END { exit !found }' <<<"$linked"; then
                dlv=1
            fi
        fi
    fi
    if [ -n "$base" ]; then
        cp "$base" "$out"
    elif [ "$dlv" = 1 ]; then
        printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict/></plist>' > "$out"
    else
        return 0
    fi
    if [ "$dlv" = 1 ]; then
        entitle "$out" com.apple.security.cs.disable-library-validation
    fi
    echo "$out"
}

entitle() {
    /usr/libexec/PlistBuddy -c "Delete :$2" "$1" >/dev/null 2>&1 || true
    /usr/libexec/PlistBuddy -c "Add :$2 bool true" "$1" >/dev/null
}

# Signing a bundle re-signs its main executable, so a bundle gets that
# executable's entitlements.
sign() {
    local path="$1" target="$1" entitlements
    local identifier=()
    case "$path" in
        *.app|*.xpc) target="$path/Contents/MacOS/$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$path/Contents/Info.plist" 2>/dev/null || true)" ;;
    esac
    entitlements="$(entitlements_for "$target")"
    if [ "$path" = "$CUA_DRIVER" ]; then
        "$CUA_FETCH" --verify-executable "$path"
        identifier=(--identifier cua-driver)
    fi
    codesign --force --sign "$SIGN" ${runtime[@]+"${runtime[@]}"} ${identifier[@]+"${identifier[@]}"} ${entitlements:+--entitlements "$entitlements"} "$path" || {
        echo "sign-app: could not sign $path" >&2
        return 1
    }
}

# Embedded runtimes carry foreign signatures (cua-driver's is bound to the
# CuaDriver.app Info.plist, which kills it on exec), and `codesign --deep`
# does not reach loose binaries under Resources — sign each nested Mach-O
# explicitly before sealing the app. codesign rewrites the file, which
# splits hard links, so each inode is signed once and its other names are
# re-linked to the signed copy.
prev_inode=""
prev_file=""
find "$APP/Contents/Resources" -type f -exec stat -f '%i %N' {} + | sort -n | while read -r inode file; do
    case "$(file -b "$file")" in Mach-O*) ;; *) continue ;; esac
    if [ "$inode" = "$prev_inode" ]; then
        ln -f "$prev_file" "$file"
    else
        sign "$file"
        prev_inode="$inode"
        prev_file="$file"
    fi
done

# Sparkle ships its helpers ad-hoc signed. Re-sign them innermost first, as
# its docs say, never with --deep. Its XPC services are only for sandboxed
# apps, so the Makefile leaves them out.
sparkle="$APP/Contents/Frameworks/Sparkle.framework"
if [ -d "$sparkle" ]; then
    sign "$sparkle/Versions/B/Autoupdate"
    sign "$sparkle/Versions/B/Updater.app"
    sign "$sparkle"
fi

nested=()
for dir in "$APP/Contents/Frameworks" "$APP/Contents/Resources"; do
    if [ -d "$dir" ]; then nested+=("$dir"); fi
done
if [ "$HARDENED_RUNTIME" = 1 ] && [ ${#nested[@]} -gt 0 ]; then
    find "${nested[@]}" -type d \( -name '*.app' -o -name '*.framework' -o -name '*.xpc' \) \
        | awk -F/ '{ print NF "\t" $0 }' | sort -rn | cut -f2- | while read -r bundle; do
        # node_modules can hold folders that merely end in .app; only real
        # bundles are signed.
        [ -f "$bundle/Contents/Info.plist" ] || [ -f "$bundle/Resources/Info.plist" ] \
            || [ -f "$bundle/Versions/Current/Resources/Info.plist" ] || continue
        sign "$bundle"
    done
fi

/usr/libexec/PlistBuddy -c "Delete :RemyCuaDriverSHA256" "$APP/Contents/Info.plist" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :RemyCuaDriverSHA256 string $(shasum -a 256 "$APP/Contents/Resources/cua-driver" | cut -d' ' -f1)" "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Delete :RemyCuaPeerCheck" "$APP/Contents/Info.plist" 2>/dev/null || true
if [ "${REMY_CUA_PEER_CHECK:-0}" = 1 ]; then
    /usr/libexec/PlistBuddy -c "Add :RemyCuaPeerCheck bool true" "$APP/Contents/Info.plist"
fi
if [ "$HARDENED_RUNTIME" = 1 ]; then
    sign "$APP"
else
    codesign --force --deep --sign "$SIGN" "$APP"
fi

# Verify what we produced. `codesign --verify --deep --strict` can fail
# spuriously inside a synced Documents checkout on com.apple.provenance
# detritus (AGENTS.md). Fail closed here too; use make local to stage and
# verify outside Documents instead of treating a failed seal as success.
if ! codesign --verify --deep --strict "$APP"; then
    cat >&2 <<EOF
sign-app: ERROR — codesign --verify --deep --strict failed for $APP.
Known caveat: inside a synced Documents checkout this trips on
com.apple.provenance detritus — verify on a copy outside Documents.
If the app already sits outside Documents, treat this as a real
signature failure and re-run scripts/sign-app.sh on a fresh stage.
EOF
    exit 1
fi
