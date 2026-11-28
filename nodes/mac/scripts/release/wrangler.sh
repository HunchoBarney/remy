#!/bin/bash
# Runs the wrangler pinned with its whole dependency tree in
# scripts/release/wrangler/pnpm-lock.yaml (install scripts off), with the
# Cloudflare login already on this Mac. Release scripts never use npx or dlx.
set -euo pipefail

dir="$(cd "$(dirname "$0")" && pwd)/wrangler"
(cd "$dir" && corepack pnpm install --frozen-lockfile --silent)
exec "$dir/node_modules/.bin/wrangler" "$@"
