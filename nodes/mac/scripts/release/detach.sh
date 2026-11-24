# Sourced by the release scripts that mount a DMG. macOS can hold a freshly
# mounted volume busy for a moment (Spotlight, a scan), so a plain
# `hdiutil detach` in an EXIT trap can fail and leave the next `rm -rf`
# walking into the mounted image.
#
#   detach_volume <mountpoint>
#
# Detaches it, retrying, then with -force. Succeeds once nothing is mounted
# there; fails, saying so, if it still is, so a caller removes the folder
# only after a successful detach.
volume_mounted() { [ -d "$1" ] && [ "$(stat -f %d "$1")" != "$(stat -f %d "$1/..")" ]; }
detach_volume() {
    local point="$1" tries=0
    while volume_mounted "$point" && [ "$tries" -lt 5 ]; do
        hdiutil detach "$point" -quiet 2>/dev/null || sleep 2
        tries=$((tries + 1))
    done
    volume_mounted "$point" && hdiutil detach -force "$point" -quiet 2>/dev/null
    if volume_mounted "$point"; then
        echo "$(basename "$0"): $point is still mounted; left it in place" >&2
        return 1
    fi
}
