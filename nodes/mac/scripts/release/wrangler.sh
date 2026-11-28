#!/bin/bash
# Runs the wrangler pinned with its whole dependency tree in
# scripts/release/wrangler/pnpm-lock.yaml (install scripts off), installed
# fresh into a temporary folder each run so nothing planted in an earlier
# node_modules is reused, with the Cloudflare login on this Mac or
# CLOUDFLARE_API_TOKEN in the workflow. Release scripts never use npx or dlx.
set -euo pipefail

pinned="$(cd "$(dirname "$0")" && pwd)/wrangler"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
cp "$pinned/package.json" "$pinned/pnpm-lock.yaml" "$dir/"
(cd "$dir" && corepack pnpm install --frozen-lockfile --silent)
"$dir/node_modules/.bin/wrangler" "$@"
