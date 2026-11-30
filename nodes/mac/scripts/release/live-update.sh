fetch_live_appcast() {
    local url="$1" out="$2" status
    rm -f "$out" || return 1
    status="$(curl -sSL -o "$out" -w '%{http_code}' "$url")" || status=000
    case "$status" in
        200) ;;
        404) rm -f "$out"; return ;;
        *) echo "live-appcast: $url answered $status" >&2; rm -f "$out"; return 1 ;;
    esac
    sign_update --verify "$out" >/dev/null 2>&1 || {
        echo "live-appcast: the live appcast's signature doesn't verify with this key; refusing to build on it" >&2
        rm -f "$out"; return 1; }
}

verify_served_dmg() {
    local url="$1" expected="$2" out="$3" served
    curl -fsSL --max-time 300 -o "$out" "$url" || {
        echo "publish-update: could not download the uploaded DMG; the appcast wasn't published" >&2
        return 1; }
    served="$(shasum -a 256 "$out")" || return 1
    if [ "${served%% *}" != "$expected" ]; then
        echo "publish-update: the served DMG SHA-256 differs; the appcast wasn't published" >&2
        return 1
    fi
}
