#!/usr/bin/env bash
# Operator commands for the deployed credential service. It changes only what
# each command names, never deploys and never changes a secret.
#
#   scripts/admin.sh account-tier <email> [tier]   Put a signed-in account on a tier (default: developer)
#   scripts/admin.sh probe-default                 Register a throwaway install, print the tier and Live
#                                                  limit a new install gets, then revoke it (a fixed
#                                                  probe device id, so it counts against the network once)
#   scripts/admin.sh alert-test                    Email a test alert to ALERT_EMAIL
#   scripts/admin.sh usage                         Today's spend, installs and top spenders
#   scripts/admin.sh pause | resume                Kill switch for every install
#
# WORKER_URL defaults to the deployed Worker. The admin token comes from the
# file named by ADMIN_TOKEN_FILE, else a hidden prompt, and reaches curl on
# stdin, so it never shows in the process list or the shell history.
# Needs curl and jq.
set -euo pipefail

WORKER_URL=${WORKER_URL:-https://jarvis-keys.gokayakusa.workers.dev}
WORKER_URL=${WORKER_URL%/}

usage() { sed -n '5,16p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
[ $# -ge 1 ] || usage

TOKEN=""
admin_token() {
  if [ -n "${ADMIN_TOKEN_FILE:-}" ]; then
    TOKEN=$(tr -d '\r\n' <"$ADMIN_TOKEN_FILE")
  else
    read -rsp "ADMIN_TOKEN: " TOKEN </dev/tty
    echo >&2
  fi
  [ -n "$TOKEN" ] || { echo "No admin token." >&2; exit 1; }
}

# One request: call METHOD PATH [JSON], with the bearer token from stdin.
# Prints the body and fails on a status other than 2xx.
call() {
  local args=(-sS -X "$1" -H @- -w '\n%{http_code}') out status
  [ $# -lt 3 ] || args+=(-H 'content-type: application/json' --data-raw "$3")
  out=$(curl "${args[@]}" "$WORKER_URL$2")
  status=${out##*$'\n'}
  out=${out%$'\n'*}
  [ -z "$out" ] || echo "$out"
  [[ $status == 2* ]] || { echo "HTTP $status from $1 $2" >&2; return 1; }
}
admin() {
  [ -n "$TOKEN" ] || admin_token
  printf 'Authorization: Bearer %s\n' "$TOKEN" | call "$@"
}

case $1 in
  account-tier)
    [ $# -ge 2 ] || usage
    admin POST /admin/accounts/tier "$(jq -cn --arg email "$2" --arg tier "${3:-developer}" '{email: $email, tier: $tier}')"
    ;;
  probe-default)
    admin_token
    registered=$(: | call POST /v1/installs '{"device":"0000000000000000000000000000a0be"}')
    install=$(jq -r .installID <<<"$registered")
    probe=$(printf 'Authorization: Bearer %s\n' "$(jq -r .token <<<"$registered")" | call GET /v1/usage || true)
    unset registered
    admin POST "/admin/installs/$install/revoke" >/dev/null
    echo "Probe install $install revoked." >&2
    jq '{tier, metering, liveSecondsLimit, tasksLimit, capped}' <<<"$probe"
    ;;
  alert-test) admin POST /admin/alerts/test ;;
  usage) admin GET /admin/usage ;;
  pause | resume) admin POST "/admin/$1" ;;
  *) usage ;;
esac
