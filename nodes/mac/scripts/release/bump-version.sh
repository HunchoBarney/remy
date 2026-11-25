#!/bin/bash
# Bumps Remy's version and writes the release notes Sparkle shows.
#
#   scripts/release/bump-version.sh patch|minor|major|X.Y.Z [--notes FILE | --message TEXT]
#
# CFBundleShortVersionString becomes the new version and CFBundleVersion,
# the number Sparkle compares, goes up by one. The notes land in
# release-notes/<version>.md (Markdown; Sparkle 2.9+ renders it), from
# --notes or --message, or as a template to fill in. publish-update.sh
# embeds them in the signed appcast and refuses a template left unfilled.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
plist="${REMY_INFO_PLIST:-$root/Info.plist}"
notes_dir="${REMY_NOTES_DIR:-$root/release-notes}"
bump="${1:?usage: bump-version.sh patch|minor|major|X.Y.Z [--notes FILE | --message TEXT]}"
shift
notes_file=""
message=""
while [ $# -gt 0 ]; do
    case "$1" in
        --notes) notes_file="$2"; shift ;;
        --message) message="$2"; shift ;;
        *) echo "bump-version: unknown option $1" >&2; exit 2 ;;
    esac
    shift
done

read_key() { /usr/libexec/PlistBuddy -c "Print :$1" "$plist"; }
current="$(read_key CFBundleShortVersionString)"
build="$(read_key CFBundleVersion)"
[[ "$current" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || { echo "bump-version: version '$current' isn't X.Y.Z" >&2; exit 1; }
major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"; patch="${BASH_REMATCH[3]}"
[[ "$build" =~ ^[0-9]+$ ]] || { echo "bump-version: build '$build' isn't a whole number" >&2; exit 1; }

case "$bump" in
    patch) next="$major.$minor.$((patch + 1))" ;;
    minor) next="$major.$((minor + 1)).0" ;;
    major) next="$((major + 1)).0.0" ;;
    *)
        [[ "$bump" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bump-version: '$bump' isn't patch, minor, major or X.Y.Z" >&2; exit 2; }
        newest="$(printf '%s\n%s\n' "$current" "$bump" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)"
        if [ "$bump" = "$current" ] || [ "$newest" != "$bump" ]; then
            echo "bump-version: $bump isn't newer than $current" >&2; exit 1
        fi
        next="$bump" ;;
esac
next_build=$((build + 1))

mkdir -p "$notes_dir"
notes="$notes_dir/$next.md"
if [ -n "$notes_file" ]; then
    cp "$notes_file" "$notes"
elif [ -n "$message" ]; then
    printf '%s\n' "$message" > "$notes"
elif [ ! -f "$notes" ]; then
    printf '%s\n' "## What's new in Remy $next" "" "- TODO: one line per change people will notice." > "$notes"
fi

# PlistBuddy would rewrite the whole file and drop its comments.
NEXT="$next" NEXT_BUILD="$next_build" perl -0pi -e '
    s#(<key>CFBundleShortVersionString</key>\s*<string>)[^<]*(</string>)#$1$ENV{NEXT}$2#;
    s#(<key>CFBundleVersion</key>\s*<string>)[^<]*(</string>)#$1$ENV{NEXT_BUILD}$2#' "$plist"
[ "$(read_key CFBundleShortVersionString)" = "$next" ] && [ "$(read_key CFBundleVersion)" = "$next_build" ] || {
    echo "bump-version: couldn't write the version into $plist" >&2; exit 1; }
echo "Remy $current ($build) -> $next ($next_build); release notes in $notes"
