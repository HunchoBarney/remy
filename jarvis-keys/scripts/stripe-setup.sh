#!/usr/bin/env bash
# Sets up Remy's Stripe account with the Stripe CLI: the sandbox by default,
# live mode with --live. It is safe to run again: it finds what an earlier
# run in the same mode made and reuses it.
#
#   - Products "Remy" (id `remy`) and "Remy Pro" (id `remy_pro`), tax code
#     txcd_10105003, falling back to txcd_10103100 if Managed Payments refuses
#     it. Two products, because the Customer Portal only switches between
#     prices with different intervals on one product
#   - Monthly prices of $30 and $100, lookup keys remy_monthly and remy_pro_monthly
#   - A Customer Portal configuration: cancel at period end, switch between the two
#   - The webhook endpoint on the Worker. Its signing secret goes straight
#     into `wrangler secret put STRIPE_WEBHOOK_SECRET` and is never printed
#   - STRIPE_MODE, STRIPE_PRICE_JARVIS, STRIPE_PRICE_PRO and STRIPE_PORTAL_CONFIGURATION in wrangler.toml
#
# It never deploys the Worker and prints only non-secret ids. Needs a
# logged-in wrangler and jq. Test mode uses `stripe login`. Live mode needs a
# live restricted key (rk_live_) with write access to Products, Prices,
# Checkout Sessions, Customer portal and Webhook Endpoints, and read access to
# Balance: from STRIPE_API_KEY, else a hidden prompt. The Stripe CLI accepts
# only restricted keys in live mode.
#
#   CredentialService/scripts/stripe-setup.sh [--live] [worker-url]
set -euo pipefail
cd "$(dirname "$0")/.."

MODE=test
if [ "${1:-}" = --live ]; then
  MODE=live
  shift
  if [ -z "${STRIPE_API_KEY:-}" ]; then
    read -rsp "Live restricted key (rk_live_...): " STRIPE_API_KEY </dev/tty
    echo >&2
  fi
  [[ $STRIPE_API_KEY == rk_live_* ]] || { echo "Live mode needs a restricted live key (rk_live_...); stopping." >&2; exit 1; }
  export STRIPE_API_KEY
fi

STRIPE=${STRIPE:-$(command -v stripe || echo "$HOME/.local/bin/stripe")}
WORKER_URL=${1:-https://jarvis-keys.gokayakusa.workers.dev}
VERSION=2025-03-31.basil
WRANGLER=(corepack pnpm dlx wrangler@4.165.0)
EVENTS=(checkout.session.completed customer.subscription.created customer.subscription.updated
  customer.subscription.deleted invoice.paid invoice.payment_failed charge.refunded charge.dispute.closed)

# The mode follows the key: `stripe login`'s test key, or the live key in
# STRIPE_API_KEY. The balance check below stops on a mismatch.
# Errors come back as JSON for `ok` to read, whatever the CLI's exit code.
api() { "$STRIPE" "$@" --stripe-version "$VERSION" --color off || true; }
# Stops unless the reply is a Stripe object, printing only the error message.
ok() {
  if ! jq -e 'type == "object" and (has("error") | not)' >/dev/null 2>&1 <<<"$1"; then
    echo "Stripe refused: $(jq -r '.error.message // empty' 2>/dev/null <<<"$1" || head -c 300 <<<"$1")" >&2
    exit 1
  fi
}

balance=$(api get /v1/balance); ok "$balance"
[ "$(jq -r .livemode <<<"$balance")" = "$([ $MODE = live ] && echo true || echo false)" ] \
  || { echo "The Stripe key isn't a $MODE-mode key; stopping." >&2; exit 1; }

ensure_product() {
  local found
  found=$(api get "/v1/products/$1")
  if [ "$(jq -r '.id // empty' <<<"$found")" != "$1" ]; then
    found=$(api post /v1/products -d "id=$1" -d "name=$2" -d tax_code=txcd_10105003 -d "description=$3"); ok "$found"
  fi
  echo "$found"
}
product=$(ensure_product remy Remy "Remy, the voice assistant that runs your Mac: 200 Live minutes a month")
ensure_product remy_pro "Remy Pro" "Remy, the voice assistant that runs your Mac: 700 Live minutes a month" >/dev/null

# The price with this lookup key on this product. One left on another product
# by an earlier layout is archived and its lookup key moves to the new price.
price() {
  local found id
  found=$(api get /v1/prices -d "lookup_keys[]=$1" -d active=true); ok "$found"
  id=$(jq -r --arg product "$2" '[.data[] | select(.product == $product) | .id][0] // empty' <<<"$found")
  if [ -z "$id" ]; then
    local stale
    stale=$(jq -r '.data[0].id // empty' <<<"$found")
    found=$(api post /v1/prices -d "product=$2" -d currency=usd -d "unit_amount=$3" -d "recurring[interval]=month" \
      -d "lookup_key=$1" -d transfer_lookup_key=true -d "nickname=$4"); ok "$found"
    id=$(jq -r .id <<<"$found")
    if [ -n "$stale" ]; then ok "$(api post "/v1/prices/$stale" -d active=false)"; fi
  fi
  echo "$id"
}
jarvis=$(price remy_monthly remy 3000 "Remy monthly")
pro=$(price remy_pro_monthly remy_pro 10000 "Remy Pro monthly")

# Managed Payments only shows up when a Checkout Session asks for it, so open
# one and expire it at once: that proves the toggle and the tax code.
probe() {
  local session
  session=$(api post /v1/checkout/sessions -d mode=subscription -d "line_items[0][price]=$jarvis" \
    -d "line_items[0][quantity]=1" -d "managed_payments[enabled]=true" -d "success_url=$WORKER_URL/v1/billing/done")
  if jq -e 'has("error")' >/dev/null <<<"$session"; then
    jq -r '.error.message' <<<"$session"
    return 1
  fi
  api post "/v1/checkout/sessions/$(jq -r .id <<<"$session")/expire" >/dev/null
}
managed="on"
if ! refusal=$(probe); then
  if grep -qi "tax" <<<"$refusal" && [ "$(jq -r .tax_code <<<"$product")" = txcd_10105003 ]; then
    product=$(api post /v1/products/remy -d tax_code=txcd_10103100); ok "$product"
    ok "$(api post /v1/products/remy_pro -d tax_code=txcd_10103100)"
    refusal=$(probe) || managed="refused: $refusal"
  else
    managed="refused: $refusal"
  fi
fi

portal_args=(
  -d "features[subscription_cancel][enabled]=true" -d "features[subscription_cancel][mode]=at_period_end"
  -d "features[subscription_update][enabled]=true" -d "features[subscription_update][default_allowed_updates][]=price"
  -d "features[subscription_update][proration_behavior]=create_prorations"
  -d "features[subscription_update][products][0][product]=remy"
  -d "features[subscription_update][products][0][prices][]=$jarvis"
  -d "features[subscription_update][products][1][product]=remy_pro"
  -d "features[subscription_update][products][1][prices][]=$pro"
  -d "features[payment_method_update][enabled]=true" -d "features[invoice_history][enabled]=true"
  -d "metadata[remy]=portal"
)
configs=$(api get /v1/billing_portal/configurations -d limit=100); ok "$configs"
portal=$(jq -r '[.data[] | select(.metadata.remy == "portal") | .id][0] // empty' <<<"$configs")
made=$(api post "/v1/billing_portal/configurations${portal:+/$portal}" "${portal_args[@]}"); ok "$made"
portal=$(jq -r .id <<<"$made")

url="$WORKER_URL/v1/stripe/webhook"
event_args=(); for event in "${EVENTS[@]}"; do event_args+=(-d "enabled_events[]=$event"); done
endpoints=$(api get /v1/webhook_endpoints -d limit=100); ok "$endpoints"
endpoint=$(jq -r --arg url "$url" '[.data[] | select(.url == $url) | .id][0] // empty' <<<"$endpoints")
# A failed listing stops here: read as "no secret", it would replace a working endpoint.
secrets=$("${WRANGLER[@]}" secret list --format json 2>/dev/null) \
  || { echo "wrangler couldn't list the Worker's secrets; run wrangler login and try again." >&2; exit 1; }
secret_set=$(grep -q '"name": *"STRIPE_WEBHOOK_SECRET"' <<<"$secrets" && echo true || echo false)
# The stored secret belongs to the mode wrangler.toml was last set up for;
# switching modes needs the new mode's endpoint secret, so it's recreated.
stored_mode=$(sed -n 's/^STRIPE_MODE = "\(.*\)"/\1/p' wrangler.toml)
if [ -n "$endpoint" ] && [ "$secret_set" = true ] && [ "${stored_mode:-test}" = "$MODE" ]; then
  updated=$(api post "/v1/webhook_endpoints/$endpoint" "${event_args[@]}"); ok "$updated"
else
  # Stripe shows a signing secret only when it creates the endpoint. The old
  # endpoint goes only once the new secret is stored, so a failed put leaves
  # the old endpoint and its stored secret matching.
  created=$(api post /v1/webhook_endpoints -d "url=$url" -d "api_version=$VERSION" \
    -d "description=Remy Worker" "${event_args[@]}"); ok "$created"
  if ! jq -r .secret <<<"$created" | "${WRANGLER[@]}" secret put STRIPE_WEBHOOK_SECRET >/dev/null; then
    api delete "/v1/webhook_endpoints/$(jq -r .id <<<"$created")" --confirm >/dev/null
    echo "wrangler couldn't store STRIPE_WEBHOOK_SECRET; the webhook endpoint is unchanged." >&2
    exit 1
  fi
  [ -z "$endpoint" ] || api delete "/v1/webhook_endpoints/$endpoint" --confirm >/dev/null
  endpoint=$(jq -r .id <<<"$created")
  unset created
fi

set_var() { perl -pi -e "s/^$1 = \".*\"/$1 = \"$2\"/" wrangler.toml; }
set_var STRIPE_MODE "$MODE"
set_var STRIPE_PRICE_JARVIS "$jarvis"
set_var STRIPE_PRICE_PRO "$pro"
set_var STRIPE_PORTAL_CONFIGURATION "$portal"

cat <<EOF
mode                    $MODE
products                remy, remy_pro (tax code $(jq -r .tax_code <<<"$product"))
STRIPE_PRICE_JARVIS     $jarvis
STRIPE_PRICE_PRO        $pro
portal configuration    $portal
webhook endpoint        $endpoint -> $url
STRIPE_WEBHOOK_SECRET   $([ "$secret_set" = true ] && echo "already set, kept" || echo "set from the new endpoint")
Managed Payments        $managed
EOF
