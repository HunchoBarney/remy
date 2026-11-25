#!/bin/bash
# Deploys site/ to the Pages project remy-updates with the Cloudflare login
# already on this Mac (`wrangler login`): the download page, and the function
# that serves the appcast and DMGs from the R2 bucket. Only needed when site/
# changes; publish-update.sh puts new releases in the bucket.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
source "$root/scripts/release/config.sh"
cd "$root/site"
npx --yes "wrangler@$WRANGLER_VERSION" pages deploy --project-name "$REMY_UPDATES_PAGES_PROJECT" --branch main --commit-dirty=true
