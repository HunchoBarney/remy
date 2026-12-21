#!/bin/bash
# Removes Remy and its settings from this Mac, but keeps local notes:
#   - Open at Login (SMAppService) and Remy's Keychain items, through the
#     app's own `--remove-remy` mode (it created them, so no prompt), which
#     also moves the app to the Trash;
#   - its preferences (`defaults delete`, so cfprefsd forgets them too);
#   - its logs and diagnostics, the cua-driver consent state, caches, web
#     storage and saved window state.
#
# Remy's "Remove Remy…" menu item runs this after it quits, with --yes,
# --bundle-id <id> and --after-quit <pid>, having already done the in-app
# part itself. Run by
# hand, it asks first:
#
#   scripts/remove-remy.sh [--app /Applications/Remy.app] [--reset-permissions]
#
# --reset-permissions also clears the macOS privacy grants (microphone,
# Accessibility, ...) with tccutil. Remy's memory and history live in its
# brain, not on this Mac, and "forget everything" there is separate.
set -euo pipefail

BUNDLE_ID="com.karanvirkang.remy"
# The security-tool items (Keychain.swift); the app deletes its SecItem ones.
KEYCHAIN_SERVICE="com.karanvirkang.remy.node"

home="$HOME"
app=""
bundle_id=""
assume_yes=0
after_quit=""
reset_permissions=0

while [ $# -gt 0 ]; do
    case "$1" in
        --yes) assume_yes=1 ;;
        --app)
            if [ -z "${2:-}" ]; then
                echo "remove-remy: --app requires a path" >&2
                exit 2
            fi
            app="$2"
            shift
            ;;
        --bundle-id) bundle_id="$2"; shift ;;
        --after-quit) after_quit="$2"; shift ;;
        --reset-permissions) reset_permissions=1 ;;
        -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
        *) echo "remove-remy: unknown option $1" >&2; exit 2 ;;
    esac
    shift
done

if [ -z "$after_quit" ] && [ -z "$app" ]; then
    for candidate in "/Applications/Remy.app" "$home/Applications/Remy.app" "$home/remy-local/Remy.app"; do
        if [ -x "$candidate/Contents/MacOS/Remy" ]; then app="$candidate"; break; fi
    done
fi
if [ -n "$bundle_id" ] && [ "$bundle_id" != "$BUNDLE_ID" ]; then
    echo "remove-remy: refusing to remove another app's data ($bundle_id)" >&2
    exit 2
fi
if [ -n "$app" ]; then
    if [ ! -f "$app/Contents/MacOS/Remy" ] || [ ! -x "$app/Contents/MacOS/Remy" ] ||
        ! app_bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist" 2>/dev/null)" ||
        [ "$app_bundle_id" != "$BUNDLE_ID" ]; then
        echo "remove-remy: $app is not the Remy app ($BUNDLE_ID)" >&2
        exit 2
    fi
fi

library="$home/Library"
data_paths=(
    "$library/Logs/Remy"
    "$library/Application Support/Remy"
    "$library/Caches/$BUNDLE_ID"
    "$library/HTTPStorages/$BUNDLE_ID"
    "$library/HTTPStorages/$BUNDLE_ID.binarycookies"
    "$library/WebKit/$BUNDLE_ID"
    "$library/Saved Application State/$BUNDLE_ID.savedState"
    "$library/Preferences/$BUNDLE_ID.plist"
)

if [ "$assume_yes" != 1 ]; then
    echo "This removes Remy from this Mac: its settings, saved sign-in tokens, logs"
    echo "and Open at Login.${app:+ The app ($app) moves to the Trash.}"
    echo "It can't be undone."
    echo "Your notes, including trashed notes and saved versions, stay on this Mac."
    read -r -p "Remove Remy? [y/N] " answer
    case "$answer" in y|Y|yes|YES) ;; *) echo "Nothing removed."; exit 1 ;; esac
fi

pid_alive() { kill -0 "$1" 2>/dev/null; }
cancel_removal() {
    echo "remove-remy: Remy hasn't quit; removal canceled. Save your notes and quit Remy first." >&2
    exit 1
}

if [ -n "$after_quit" ]; then
    # The app asked for this and is quitting; its teardown may still write
    # preferences, so wait for the process to be gone.
    for _ in $(seq 120); do pid_alive "$after_quit" || break; sleep 0.5; done
    if pid_alive "$after_quit"; then cancel_removal; fi
else
    running=$(lsappinfo info -only pid -app "$BUNDLE_ID" 2>/dev/null | sed -n 's/.*"pid"=\([0-9]*\).*/\1/p')
    if [ -n "$running" ]; then
        echo "Quitting Remy…"
        osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || cancel_removal
        for _ in $(seq 60); do pid_alive "$running" || break; sleep 0.5; done
        if pid_alive "$running"; then cancel_removal; fi
    fi
    if [ -n "$app" ]; then
        # Login item, Keychain items and the move to the Trash.
        "$app/Contents/MacOS/Remy" --remove-remy || exit 1
    else
        echo "Remy's app wasn't found, so Open at Login can't be switched off from here."
        echo "If it's still listed, remove it in System Settings → General → Login Items."
        while security delete-generic-password -s "$KEYCHAIN_SERVICE" >/dev/null 2>&1; do :; done
    fi
fi

defaults delete "$BUNDLE_ID" >/dev/null 2>&1 || true
for path in "${data_paths[@]}"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
        rm -rf "$path"
        echo "removed $path"
    fi
done
if [ "$reset_permissions" = 1 ]; then
    tccutil reset All "$BUNDLE_ID" || true
fi
echo "Remy is removed."
# The app runs a temporary copy of this script; it goes too.
if [ -n "$after_quit" ]; then rm -f "$0"; fi
