#!/bin/bash
# Prints one SHA-256 for a directory tree: every file's path and content
# hash and every symlink's path and target, in byte order. Vendor fetchers
# pin it so a cached or staged tree is re-hashed instead of trusted.
#   usage: scripts/tree-sha256.sh <dir>
set -euo pipefail
cd "$1"
find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r path; do
    if [ -L "$path" ]; then
        printf 'L %s %s\n' "${path#./}" "$(readlink "$path")"
    elif [ -f "$path" ]; then
        printf 'F %s %s\n' "${path#./}" "$(shasum -a 256 "$path" | cut -d' ' -f1)"
    elif [ ! -d "$path" ]; then
        printf 'O %s\n' "${path#./}"
    fi
done | shasum -a 256 | cut -d' ' -f1
