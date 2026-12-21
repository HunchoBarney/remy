#!/bin/bash
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/remove-remy.sh"

for mode in refused unresolved after-quit; do
    args=(--yes)
    if [[ "$mode" == after-quit ]]; then args+=(--after-quit 123); fi
    if output=$(
        export HOME=/nonexistent/remy-test
        lsappinfo() { echo '"pid"=123'; }
        osascript() { [[ "$mode" != refused ]]; }
        sleep() { :; }
        kill() { [[ "$1" == -0 ]] || { echo force-quit; return 1; }; }
        security() { echo cleanup >&3; return 1; }
        defaults() { echo cleanup >&3; }
        rm() { echo cleanup >&3; }
        source "$script" "${args[@]}" 3>&1 2>&1
    ); then
        echo "$mode unexpectedly succeeded: $output" >&2
        exit 1
    fi
    [[ "$output" == *"removal canceled"* && "$output" != *"cleanup"* && "$output" != *"force-quit"* ]] || {
        echo "$mode did not stop safely: $output" >&2
        exit 1
    }
done
