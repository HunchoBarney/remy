# Where Remy's updates live, on Cloudflare's free tier, and the pinned tools
# that publish them. Sourced by the scripts beside it; each value can be
# overridden from the environment.
#
# The appcast and the DMGs both live in the R2 bucket remy-updates, served
# from one public base URL. Until Remy has its own domain that's the bucket's
# r2.dev URL, which Cloudflare rate-limits: fine for the owner and a few
# testers, not for a public launch. Connect updates.<domain> to the bucket
# (R2 → remy-updates → Settings → Custom Domains) and change
# REMY_UPDATES_BASE here and SUFeedURL in Info.plist in the same release,
# before the first build goes to anyone who isn't the owner: SUFeedURL is
# baked into every build, so a build on the old URL keeps asking it.
REMY_UPDATES_BASE="${REMY_UPDATES_BASE:-https://pub-f3291f67033a4895833606d6026eb368.r2.dev}"
REMY_UPDATES_FEED_URL="${REMY_UPDATES_FEED_URL:-$REMY_UPDATES_BASE/appcast.xml}"
REMY_UPDATES_BUCKET="${REMY_UPDATES_BUCKET:-remy-updates}"
# r2-put.sh uploads through R2's S3 API, because wrangler's own upload stops
# at 300 MiB. It needs the Cloudflare account ID that holds the bucket and an
# R2 API token (Object Read & Write on this bucket) kept in the login
# Keychain: account = access key ID, password = secret access key.
REMY_R2_ACCOUNT_ID="${REMY_R2_ACCOUNT_ID:-}"
REMY_R2_KEYCHAIN_SERVICE="${REMY_R2_KEYCHAIN_SERVICE:-remy-r2-upload}"
# How many releases the appcast lists. Older archives are deleted from R2.
REMY_UPDATES_KEEP="${REMY_UPDATES_KEEP:-5}"
# The Keychain account generate_keys and sign_update use for Remy's EdDSA key.
REMY_SPARKLE_ACCOUNT="${REMY_SPARKLE_ACCOUNT:-remy}"
WRANGLER_VERSION="4.165.0"
