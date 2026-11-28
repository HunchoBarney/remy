#!/bin/bash
# The one-command live check for Fire TV control (KAR-158). Run it with the TV
# on and ADB debugging on. The first run makes the TV ask "Allow USB
# debugging?": he ticks "Always allow from this computer" and picks OK on the
# TV's remote within 2 minutes; if he doesn't, the check stops there. Later runs, and Remy itself, connect without it.
# The address he gives is his yes to switching the check to it, or to a new TV there.
#
#   nodes/mac/scripts/tv-check.sh <tv-ip> [--play] [--power]
#
# It builds a debug Remy, copies it beside its frameworks as remy-tv-check (its
# own name, no bundle id, so it shares no permissions with his Remy), and runs
# the TV tools through the harness: connect, what's on, Home, YouTube search,
# a screenshot, volume up then down, Netflix, Home, a screenshot. --play also
# selects the first YouTube result and pauses it; --power also sleeps the TV
# and wakes it again. Nothing is bought, installed or changed in Settings.
# Remy's adb key is kept in the login Keychain (item tv.adbkey under Remy's own
# service), the one his Remy reads, so he accepts the TV's prompt once. A
# watchdog stops it after 8 minutes. Results: ~/.capy/work/tv-check/.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TV="${1:-}"
PLAY=no; POWER=no
for arg in "${@:2}"; do case "$arg" in --play) PLAY=yes ;; --power) POWER=yes ;; esac; done
if [ -z "$TV" ]; then echo "usage: $0 <tv-ip> [--play] [--power]   (the IP is on the TV in Settings > My Fire TV > About > Network)"; exit 2; fi
OUT="$HOME/.capy/work/tv-check"
rm -rf "$OUT"; mkdir -p "$OUT"; chmod 700 "$OUT"
( sleep 480; echo; echo "Watchdog: 8 minutes passed, stopping."; pkill -f "$HERE/.build/debug/remy-tv-check"; kill -TERM $$ ) & WATCHDOG=$!
trap 'kill $WATCHDOG 2>/dev/null' EXIT

if ! ping -c 1 -t 3 "$TV" >/dev/null 2>&1; then echo "FAIL: nothing answers at $TV. Is the TV on and on this Wi-Fi?"; exit 1; fi
if ! nc -z -G 3 "$TV" 5555 >/dev/null 2>&1; then
  echo "FAIL: $TV answers but adb (port 5555) is closed, so ADB debugging is off. On the TV:"
  echo "  1. Settings > My Fire TV > About: select the TV's name 7 times until it says you're a developer."
  echo "  2. Back once, then Developer options > ADB debugging: On."
  exit 1
fi

echo "== Building a debug Remy"
( cd "$HERE" && /usr/bin/lockf -k "$HOME/.capy/work/swift-build.lock" swift build --product Remy >"$OUT/build.log" 2>&1 ) || { echo "FAIL: the build failed, see $OUT/build.log"; exit 1; }
CHECK="$HERE/.build/debug/remy-tv-check"
cp "$HERE/.build/debug/Remy" "$CHECK"

echo "== Connecting (if the TV asks \"Allow USB debugging?\", tick Always allow and pick OK within 2 minutes)"
echo "[{\"tool\":\"tv_setup\",\"args\":{\"host\":\"$TV\",\"wait\":120},\"approve\":true,\"approve_if\":\"$TV\"}]" > "$OUT/setup.json"
"$CHECK" --tool "$OUT/setup.json" --out "$OUT/setup.jsonl" -tv.enabled YES >/dev/null 2>&1
if ! grep -q '"ok":true' "$OUT/setup.jsonl" 2>/dev/null; then
  echo "FAIL: $(python3 -I -c 'import json,sys; print(json.loads(open(sys.argv[1]).readline()).get("error", "no answer"))' "$OUT/setup.jsonl" 2>/dev/null || echo "the harness didn't run")"
  exit 1
fi
echo "PASS: $(python3 -I -c 'import json,sys; print(json.loads(open(sys.argv[1]).readline())["text"])' "$OUT/setup.jsonl")"

STEPS=( '{"tool":"tv_status"}'
        '{"tool":"tv_key","args":{"keys":["home"]}}'
        '{"tool":"tv_open","args":{"app":"YouTube","query":"lofi hip hop radio"}}'
        '{"tool":"tv_status"}'
        '{"tool":"tv_look"}' )
[ "$PLAY" = yes ] && STEPS+=( '{"tool":"tv_key","args":{"keys":["down"]}}' '{"tool":"tv_key","args":{"keys":["select"]}}' '{"tool":"tv_status"}' '{"tool":"tv_key","args":{"keys":["play_pause"]}}' )
STEPS+=( '{"tool":"tv_volume","args":{"action":"up","steps":1}}'
         '{"tool":"tv_volume","args":{"action":"down","steps":1}}'
         '{"tool":"tv_open","args":{"app":"Netflix"}}'
         '{"tool":"tv_status"}'
         '{"tool":"tv_key","args":{"keys":["home"]}}'
         '{"tool":"tv_look"}' )
[ "$POWER" = yes ] && STEPS+=( '{"tool":"tv_power","args":{"action":"off"}}' '{"tool":"tv_status"}' '{"tool":"tv_power","args":{"action":"on"}}' '{"tool":"tv_status"}' )
( IFS=,; echo "[${STEPS[*]}]" ) > "$OUT/steps.json"

echo "== Running the TV tools"
"$CHECK" --tool "$OUT/steps.json" --out "$OUT/result.jsonl" --shots "$OUT" -tv.enabled YES >/dev/null 2>&1

python3 -I - "$OUT/result.jsonl" <<'PY'
import json, sys
lines = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
failed = 0
for n, r in enumerate(lines, 1):
    ok = r.get("ok")
    failed += 0 if ok else 1
    said = r.get("text") or r.get("error") or r.get("consent") or ""
    print("%-4s %2d %-10s %5dms  %s%s" % ("PASS" if ok else "FAIL", n, r["tool"], r.get("ms", 0), said, ("  [" + r["image"] + "]") if r.get("image") else ""))
print("\n%d of %d steps passed." % (len(lines) - failed, len(lines)))
sys.exit(1 if failed or not lines else 0)
PY
