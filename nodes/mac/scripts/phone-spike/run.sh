#!/bin/bash
# The owner-present spike for iPhone control (JARA-110). Run it only with him
# at the Mac, his iPhone locked and nearby, and iPhone Mirroring connected.
#
#   nodes/mac/scripts/phone-spike/run.sh
#
# Phase 1 (read only): find the Mirroring window, capture it, read its text.
# Phase 2 (navigation): Spotlight, open Settings, read it.
# Phase 3 (one background tap): tap General in Settings while another app
# stays in front, and check the front app and the pointer didn't move.
# It ends on the iPhone's Home Screen. It taps nothing but a Spotlight result
# and Settings > General, types only "Settings" into Spotlight, keeps no
# screenshot (they live in a private temp folder deleted on exit), and
# writes only pass/fail lines to the result file, never the phone's text.
# A watchdog stops it after 5 minutes.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/remy-phone-spike.XXXXXX")"
chmod 700 "$WORK"
RESULT="$HOME/.capy/work/jara110-spike-result.txt"
DRIVER="${CUA_DRIVER:-/Applications/CuaDriver.app/Contents/MacOS/cua-driver}"
HELPER="$WORK/helper"
SOCKET=""
PID=""
WID=""

call() { if [ -n "$SOCKET" ]; then "$DRIVER" call --socket "$SOCKET" "$1" "$2"; else "$DRIVER" call "$1" "$2"; fi; }
finish() {
  if [ -n "$PID" ] && [ -n "$WID" ]; then call hotkey "{\"pid\":$PID,\"window_id\":$WID,\"keys\":[\"cmd\",\"1\"],\"session\":\"remy-spike\"}" >/dev/null 2>&1; fi
  rm -rf "$WORK"
  kill "$WATCHDOG" 2>/dev/null
}
( sleep 300; echo; echo "Watchdog: 5 minutes passed, stopping."; kill -TERM $$ ) & WATCHDOG=$!
trap finish EXIT

say() { printf '\n== %s\n' "$*"; }
note() { echo "$*" >> "$RESULT"; echo "$*"; }
pause() { read -r -p "Press Return to go on, or Ctrl-C to stop. " _; }
clipboard() { osascript -l JavaScript -e 'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount' 2>/dev/null || echo "?"; }

: > "$RESULT"
note "spike $(date -u +%FT%TZ) macOS $(sw_vers -productVersion) ($(sw_vers -buildVersion))"

say "Building the read-only helper"
/usr/bin/lockf -k "$HOME/.capy/work/swift-build.lock" swiftc -O -o "$HELPER" "$HERE/helper.swift" >/dev/null || { echo "The helper didn't build."; exit 1; }

# Remy's own cua-driver daemon (Remy's permissions) when Remy has one running,
# else the CuaDriver app's daemon.
SOCKET="$(ls -t "${TMPDIR:-/tmp}"/jarvis-cua-*/*.sock /tmp/jarvis-cua-*/*.sock 2>/dev/null | head -1)"
if [ -z "$SOCKET" ] && ! "$DRIVER" status >/dev/null 2>&1; then
  echo "No cua-driver daemon is running. Ask Remy to do anything on the screen once (or open CuaDriver), then run this again."
  exit 1
fi
note "driver: $([ -n "$SOCKET" ] && echo "Remy's daemon" || echo "CuaDriver app daemon")"

read -r PID WID <<<"$("$HELPER" mirroring)"
case "$PID" in
  not-running) PID=""; echo "Open iPhone Mirroring first (iPhone locked and nearby)."; exit 1 ;;
  hidden) PID=""; echo "iPhone Mirroring is minimized or hidden; show its window (it can sit behind others)."; exit 1 ;;
esac
TARGET="\"pid\":$PID,\"window_id\":$WID,\"session\":\"remy-spike\""

shot() { # $1: a name. Captures the window, reads it, deletes the capture, prints the JSON's path.
  call get_window_state "{$TARGET,\"include_accessibility_tree\":false,\"max_image_dimension\":0,\"screenshot_out_file\":\"$WORK/$1.png\"}" >/dev/null
  "$HELPER" ocr "$WORK/$1.png" > "$WORK/$1.json"
  rm -f "$WORK/$1.png"
  echo "$WORK/$1.json"
}
lines() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("\n".join("  %s  (%d, %d)" % (l["text"], l["x"], l["y"]) for l in sorted(d["lines"], key=lambda l: l["y"])))' "$1"; }
find_line() { # $1: json, $2: text. Prints "x y" of the exact match in the smallest type.
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); m=sorted([l for l in d["lines"] if l["text"].strip().lower()==sys.argv[2].lower()], key=lambda l: l["h"]); print("%d %d" % (m[0]["x"], m[0]["y"]) if m else "")' "$1" "$2"
}
has() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); t=" ".join(l["text"].lower() for l in d["lines"]); sys.exit(0 if any(w in t for w in sys.argv[2:]) else 1)' "$@"; }

say "Phase 1: read only"
T0=$(date +%s)
J=$(shot home)
note "capture+ocr: $(( $(date +%s) - T0 ))s, $(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("%d lines, %dx%d px" % (len(d["lines"]), d["width"], d["height"]))' "$J")"
echo "What Remy reads off the phone (shown here only, never saved):"; lines "$J"
if has "$J" "iphone in use" "has paused" "unable to connect" "enter passcode"; then note "phase1: FAIL (Mirroring not ready: lock the phone, reconnect, run again)"; exit 1; fi
note "phase1: PASS"
pause

say "Phase 2: Spotlight, open Settings"
call hotkey "{$TARGET,\"keys\":[\"cmd\",\"3\"]}" >/dev/null; sleep 0.8
BEFORE=$(clipboard)
call type_text "{$TARGET,\"text\":\"Settings\"}" >/dev/null; sleep 1.2
AFTER=$(clipboard)
note "clipboard untouched by typing: $([ "$BEFORE" = "$AFTER" ] && echo yes || echo "NO ($BEFORE -> $AFTER)")"
J=$(shot spotlight); lines "$J"
read -r X Y <<<"$(find_line "$J" Settings)"
if [ -z "$X" ]; then note "phase2: FAIL (Spotlight showed no Settings result)"; exit 1; fi
call click "{$TARGET,\"x\":$X,\"y\":$Y}" >/dev/null; sleep 1.5
J=$(shot settings); lines "$J"
if has "$J" "general"; then note "phase2: PASS (Settings open)"; else note "phase2: FAIL (Settings didn't open)"; exit 1; fi
pause

say "Phase 3: one background tap (General) while another app stays in front"
read -r POINTER FRONT <<<"$("$HELPER" state)"
if [ "$FRONT" = "com.apple.ScreenContinuity" ]; then
  echo "Click any other app so iPhone Mirroring sits behind it; the test needs that."
  pause
  read -r POINTER FRONT <<<"$("$HELPER" state)"
fi
note "front app before: $FRONT; pointer before: $POINTER"
read -r X Y <<<"$(find_line "$J" General)"
if [ -z "$X" ]; then note "phase3: FAIL (no General row to tap)"; exit 1; fi
call click "{$TARGET,\"x\":$X,\"y\":$Y}" >/dev/null; sleep 1.2
read -r POINTER2 FRONT2 <<<"$("$HELPER" state)"
J=$(shot general); lines "$J"
LANDED=no; has "$J" "about" "software update" "airdrop" && LANDED=yes
note "tap landed: $LANDED"
note "front app after: $FRONT2 ($([ "$FRONT" = "$FRONT2" ] && echo unchanged || echo CHANGED))"
note "pointer after: $POINTER2 ($([ "$POINTER" = "$POINTER2" ] && echo unchanged || echo "MOVED, unless you moved it"))"
if [ "$LANDED" = yes ] && [ "$FRONT" = "$FRONT2" ]; then note "phase3: PASS"; else note "phase3: FAIL (fallback: mirroir-mcp)"; fi

say "Done. Going back to the iPhone Home Screen. Results (no phone text): $RESULT"
