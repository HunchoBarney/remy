#!/bin/bash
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
