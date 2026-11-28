#!/bin/bash
# Packaging checks (KAR-249). Offline, on fixtures in a temporary folder, and
# signed ad hoc only: never with a Keychain identity.
#   RL-01  make dmg always signs with the hardened runtime, and each
#          executable gets only the entitlement exceptions it needs.
#   RL-03  the Vosk and WebRTC caches are re-hashed, never trusted from their
#          stamps, and the staged copies are re-verified right before signing.
#   RL-05  the staged cua-driver is re-verified before signing, signed as
#          "cua-driver", and the bundle carries no driver hash to trust.
# The Sparkle checks use the framework from .build (swift build first) or
# SPARKLE_FRAMEWORK, and are skipped without one.
#   scripts/test-packaging.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPARKLE_FRAMEWORK="${SPARKLE_FRAMEWORK:-$ROOT/.build/artifacts/sparkle/Sparkle/Sparkle.xcframework/macos-arm64_x86_64/Sparkle.framework}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failed=0
check() { # name command...
    local name="$1"; shift
    if "$@"; then echo "ok   $name"; else echo "FAIL $name"; failed=1; fi
}

mkdir "$work/stub"
for tool in curl corepack; do
    printf '#!/bin/sh\necho "%s must not run" >&2\nexit 7\n' "$tool" > "$work/stub/$tool"
    chmod +x "$work/stub/$tool"
done
offline() { PATH="$work/stub:$PATH" https_proxy=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 "$@"; }

# A Remy.app laid out like make app's: a host that dlopens its argument (as
# Remy does Vosk), a Vosk dylib, a tool that links a bundled dylib, a
# cua-driver that links only system libraries and arrives under upstream's
# identifier, and Sparkle when available.
fixture() { # name
    local app="$work/$1/Remy.app" c="$work/$1/Remy.app/Contents"
    mkdir -p "$c/MacOS" "$c/Frameworks" "$c/Resources/Vosk" "$c/Resources/Tool/lib"
    printf '%s\n' '#include <dlfcn.h>' '#include <stdio.h>' \
        'int main(int c, char **v) { if (c > 1 && !dlopen(v[1], RTLD_NOW)) { fprintf(stderr, "%s\n", dlerror()); return 1; } return 0; }' \
        > "$work/host.c"
    printf 'int remy_fixture(void) { return 7; }\n' > "$work/lib.c"
    printf 'int remy_fixture(void); int main(void) { return remy_fixture() - 7; }\n' > "$work/tool.c"
    xcrun clang -o "$c/MacOS/Remy" "$work/host.c"
    xcrun clang -dynamiclib -o "$c/Resources/Vosk/libvosk.dylib" "$work/lib.c"
    xcrun clang -dynamiclib -install_name @rpath/libfixture.dylib -o "$c/Resources/Tool/lib/libfixture.dylib" "$work/lib.c"
    xcrun clang -o "$c/Resources/Tool/tool" "$work/tool.c" -L"$c/Resources/Tool/lib" -lfixture -Wl,-rpath,@executable_path/lib
    printf 'int main(void) { return 0; }\n' > "$work/driver.c"
    xcrun clang -o "$c/Resources/cua-driver" "$work/driver.c"
    codesign --force --sign - --identifier com.trycua.driver "$c/Resources/cua-driver" 2>/dev/null
    if [ -d "$SPARKLE_FRAMEWORK" ]; then
        ditto "$SPARKLE_FRAMEWORK" "$c/Frameworks/Sparkle.framework"
        rm -rf "$c/Frameworks/Sparkle.framework/XPCServices" "$c/Frameworks/Sparkle.framework/Versions/B/XPCServices"
    fi
    plutil -create xml1 "$c/Info.plist"
    plutil -insert CFBundleExecutable -string Remy "$c/Info.plist"
    plutil -insert CFBundleIdentifier -string test.remy.packaging "$c/Info.plist"
    plutil -insert CFBundlePackageType -string APPL "$c/Info.plist"
    echo "$app"
}

sign() { # app hardened
    SIGN_IDENTITY=- REMY_TEAM_ID= HARDENED_RUNTIME="$2" bash "$ROOT/scripts/sign-app.sh" "$1" >"$work/sign.log" 2>&1 \
        || { cat "$work/sign.log" >&2; return 1; }
}
flags() { codesign -dv "$1" 2>&1 | sed -n 's/^CodeDirectory .*flags=\([^ ]*\).*/\1/p'; }
exceptions() { codesign -d --entitlements - --xml "$1" 2>/dev/null | grep -o 'com\.apple\.security\.cs\.[a-z-]*' | sort | xargs; }
has_entitlement() { codesign -d --entitlements - --xml "$1" 2>/dev/null | grep -q "<key>$2</key>"; }

# --- RL-01: the release path is hardened, with per-executable exceptions -----

probe() { # make arguments...
    printf 'dmg: hr-probe\n.PHONY: hr-probe\nhr-probe:\n\t@echo HR=$(HARDENED_RUNTIME)\n' > "$work/probe.mk"
    make -n -s -C "$ROOT" -f Makefile -f "$work/probe.mk" "$@" 2>/dev/null | sed -n 's/^echo HR=//p' | tail -1
}
check "make dmg signs hardened even when the command line says HARDENED_RUNTIME=0" \
    test "$(probe dmg HARDENED_RUNTIME=0)" = 1
check "make app and make install stay unhardened by default" test "$(probe hr-probe)" = 0

app="$(fixture hardened)"
contents="$app/Contents"
autoupdate="$contents/Frameworks/Sparkle.framework/Versions/B/Autoupdate"
updater="$contents/Frameworks/Sparkle.framework/Versions/B/Updater.app/Contents/MacOS/Updater"
executables=("$contents/MacOS/Remy" "$contents/Resources/cua-driver" "$contents/Resources/Tool/tool")
[ -d "$SPARKLE_FRAMEWORK" ] && executables+=("$autoupdate" "$updater") || echo "skip Sparkle's helpers: no $SPARKLE_FRAMEWORK"
if sign "$app" 1; then
    every_executable_is_hardened() {
        local path
        for path in "$app" "${executables[@]}"; do
            case "$(flags "$path")" in *runtime*) ;; *) echo "  no runtime flag: $path" >&2; return 1 ;; esac
        done
        codesign --verify --deep --strict "$app"
    }
    check "every executable carries the hardened runtime and the app verifies strictly" every_executable_is_hardened

    only_needed_exceptions() {
        local dlv=com.apple.security.cs.disable-library-validation ok=0 path want got
        for path in "${executables[@]}"; do
            case "$path" in */MacOS/Remy|*/Tool/tool) want="$dlv" ;; *) want="" ;; esac
            got="$(exceptions "$path")"
            [ "$got" = "$want" ] || { echo "  $path: got '$got', want '$want'" >&2; ok=1; }
        done
        has_entitlement "$contents/MacOS/Remy" com.apple.security.device.audio-input || ok=1
        has_entitlement "$contents/Resources/cua-driver" com.apple.security.automation.apple-events || ok=1
        return $ok
    }
    check "only the host and executables that link a bundled library disable library validation" only_needed_exceptions

    no_forbidden_entitlements() {
        local path key
        for path in "${executables[@]}"; do
            for key in com.apple.security.cs.allow-dyld-environment-variables com.apple.security.get-task-allow \
                       com.apple.security.cs.allow-unsigned-executable-memory com.apple.security.cs.disable-executable-page-protection; do
                if has_entitlement "$path" "$key"; then echo "  $path has $key" >&2; return 1; fi
            done
        done
    }
    check "no executable may use DYLD variables, be debugged or map unsigned memory" no_forbidden_entitlements

    check "the hardened host still loads its Vosk, the tool its library, and the driver runs" \
        bash -c '"$1/MacOS/Remy" "$1/Resources/Vosk/libvosk.dylib" && "$1/Resources/Tool/tool" && "$1/Resources/cua-driver"' _ "$contents"

    # --- RL-05: the driver Remy will require, and no hash to trust ----------
    check "the embedded driver is signed as cua-driver" \
        bash -c 'codesign -dv "$1" 2>&1 | grep -qx "Identifier=cua-driver"' _ "$contents/Resources/cua-driver"
    check "the bundle carries no driver hash for Remy to trust" \
        bash -c '! /usr/libexec/PlistBuddy -c "Print :RemyCuaDriverSHA256" "$1" >/dev/null 2>&1' _ "$contents/Info.plist"
else
    check "hardened signing of the fixture app" false
fi

plain="$(fixture plain)"
if sign "$plain" 0; then
    check "unhardened signing (make app's default) leaves the runtime off" \
        bash -c 'case "$(codesign -dv "$1" 2>&1)" in *"flags="*runtime*) exit 1 ;; esac' _ "$plain"
    check "unhardened signing (make install) also signs the driver as cua-driver" \
        bash -c 'codesign -dv "$1" 2>&1 | grep -qx "Identifier=cua-driver"' _ "$plain/Contents/Resources/cua-driver"
    refuses_unhardened() {
        offline bash "$ROOT/scripts/release/make-dmg.sh" "$plain" "$work/out.dmg" >/dev/null 2>"$work/dmg.err" && return 1
        grep -q "hardened runtime" "$work/dmg.err"
    }
    check "make-dmg refuses an app without the hardened runtime" refuses_unhardened
else
    check "unhardened signing of the fixture app" false
fi

# --- RL-03 / RL-05: caches re-hashed, staged copies re-verified --------------

VOSK="$ROOT/ThirdParty/Vosk/fetch.sh"
WEBRTC="$ROOT/ThirdParty/WebRTC/fetch.py"
FRAMEWORK="LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework"
pin() { sed -n "s/^$2 *= *\"\([0-9a-f]\{64\}\)\"$/\1/p" "$1"; }

mkdir -p "$work/Vosk/model/am"
printf planted > "$work/Vosk/libvosk.dylib"
printf model > "$work/Vosk/model/am/final.mdl"
echo "$(pin "$VOSK" WHEEL_SHA256) $(pin "$VOSK" MODEL_SHA256)" > "$work/Vosk/.pinned"
planted_vosk_refused() {
    offline bash "$VOSK" "$work/Vosk" >/dev/null 2>"$work/vosk.err" && return 1
    grep -q "no longer matches the pins" "$work/vosk.err"
}
check "a planted Vosk library is refused despite its stamp, without the network" planted_vosk_refused
check "a staged Vosk that differs from the pins is refused" bash -c '! "$@" >/dev/null 2>&1' _ offline bash "$VOSK" --verify "$work/Vosk"

mkdir -p "$work/WebRTC/$FRAMEWORK/Versions/A"
printf planted > "$work/WebRTC/$FRAMEWORK/Versions/A/LiveKitWebRTC"
pin "$WEBRTC" TREE_SHA256 > "$work/WebRTC/.pinned"
planted_webrtc_refused() {
    offline python3 -I "$WEBRTC" "$work/WebRTC" >/dev/null 2>"$work/webrtc.err" && return 1
    grep -q "changed after it was fetched" "$work/webrtc.err"
}
check "a planted WebRTC framework is refused despite its stamp, without the network" planted_webrtc_refused
staged_webrtc_refused() {
    offline python3 -I "$WEBRTC" --verify-framework "$work/WebRTC/$FRAMEWORK" >/dev/null 2>"$work/webrtc.err" && return 1
    grep -q "differs from the pinned build" "$work/webrtc.err"
}
check "a staged WebRTC framework that differs from the pin is refused" staged_webrtc_refused
outside_refused() {
    offline python3 -I "$WEBRTC" --verify-framework /System/Library/Frameworks/Foundation.framework >/dev/null 2>"$work/webrtc.err" && return 1
    grep -q "is outside" "$work/webrtc.err" || return 1
    offline python3 -I "$WEBRTC" "$HOME" >/dev/null 2>"$work/webrtc.err" && return 1
    grep -q "is outside" "$work/webrtc.err"
}
check "the WebRTC fetcher refuses paths outside build/ and the temporary folder" outside_refused

mkdir -p "$work/staged/Contents/Resources"
printf swapped > "$work/staged/Contents/Resources/cua-driver"
swapped_driver_refused() {
    (cd "$work" && offline bash "$ROOT/ThirdParty/Cua/fetch.sh" --verify-app "$work/staged" >/dev/null 2>"$work/cua.err") && return 1
    grep -q "refusing to embed it" "$work/cua.err" && [ ! -e "$work/--verify-app" ]
}
check "a swapped staged cua-driver is refused before signing" swapped_driver_refused

verified_caches_reused() {
    local vosk="$ROOT/build/vendor/Vosk" webrtc="$ROOT/build/vendor/WebRTC"
    offline bash "$VOSK" "$vosk" && offline bash "$VOSK" --verify "$vosk" \
        && offline python3 -I "$WEBRTC" "$webrtc" && offline python3 -I "$WEBRTC" --verify-framework "$webrtc/$FRAMEWORK"
}
if [ -f "$ROOT/build/vendor/Vosk/.pinned" ] && [ -f "$ROOT/build/vendor/WebRTC/.pinned" ]; then
    check "verified Vosk and WebRTC caches are reused offline" verified_caches_reused
else
    echo "skip verified caches: make vendor fetches build/vendor/Vosk and build/vendor/WebRTC"
fi

re_verified_before_signing() {
    local lines at
    lines="$(make -n -C "$ROOT" app SIGN_IDENTITY=- 2>/dev/null)"
    at() { grep -nF -- "$1" <<<"$lines" | head -1 | cut -d: -f1; }
    local sign vosk webrtc cua
    sign="$(at scripts/sign-app.sh)"; vosk="$(at "Vosk/fetch.sh --verify")"
    webrtc="$(at "fetch.py --verify-framework")"; cua="$(at "Cua/fetch.sh --verify-app")"
    [ -n "$sign" ] && [ -n "$vosk" ] && [ -n "$webrtc" ] && [ -n "$cua" ] || return 1
    [ "$(at 'Resources/Vosk/libvosk.dylib')" -lt "$vosk" ] && [ "$(at 'ditto "build/vendor/WebRTC/')" -lt "$webrtc" ] \
        && [ "$(at 'cp "build/vendor/cua-driver"')" -lt "$cua" ] \
        && [ "$vosk" -lt "$sign" ] && [ "$webrtc" -lt "$sign" ] && [ "$cua" -lt "$sign" ]
}
check "make app re-verifies the staged Vosk, WebRTC and cua-driver right before signing" re_verified_before_signing

exit $failed
