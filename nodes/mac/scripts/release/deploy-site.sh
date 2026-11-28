#!/bin/bash
# Deploys site/ to the Pages project remy-updates with the pinned wrangler
# (wrangler.sh) and the Cloudflare login already on this Mac: the download page, and the function
# that serves the appcast and DMGs from the R2 bucket. Only needed when site/
# changes; publish-update.sh puts new releases in the bucket.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
source "$root/scripts/release/config.sh"
cd "$root/site"
"$root/scripts/release/wrangler.sh" pages deploy --project-name "$REMY_UPDATES_PAGES_PROJECT" --branch main --commit-dirty=true
