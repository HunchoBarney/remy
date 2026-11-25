# Where Remy's updates live, on Cloudflare's free tier, the Apple team that
# signs Remy, and the pinned tools that publish it. Sourced by the scripts
# beside it; each value can be overridden from the environment.

# The Developer ID switch-over (RELEASE.md). Empty: Remy is signed with the
# self-signed "Jev Voice Local Dev" identity and notarize.sh is a no-op. Set
# to the 10-character Team ID: sign-app.sh signs with that team's
# "Developer ID Application" certificate from the login Keychain and
# notarize.sh submits the DMG with the notarytool profile below.
REMY_TEAM_ID="${REMY_TEAM_ID:-}"
REMY_NOTARY_PROFILE="${REMY_NOTARY_PROFILE:-remy-notary}"

# The appcast and the DMGs both live in the R2 bucket remy-updates, served by
# the Pages project remy-updates (site/, its functions read the bucket). The
# feed URL is baked into every build, so it stays on pages.dev for good: a
# domain is added to the Pages project as a custom domain, and the download
# page links it, but REMY_UPDATES_BASE and SUFeedURL never move.
REMY_UPDATES_BASE="${REMY_UPDATES_BASE:-https://remy-updates.pages.dev}"
REMY_UPDATES_FEED_URL="${REMY_UPDATES_FEED_URL:-$REMY_UPDATES_BASE/appcast.xml}"
REMY_UPDATES_BUCKET="${REMY_UPDATES_BUCKET:-remy-updates}"
REMY_UPDATES_PAGES_PROJECT="${REMY_UPDATES_PAGES_PROJECT:-remy-updates}"
# r2.sh uploads through R2's S3 API when an R2 API token (Object Read & Write
# on this bucket) is in the login Keychain under this service, account =
# access key ID, password = secret access key, with REMY_R2_ACCOUNT_ID set.
# Without one it uploads with wrangler's own login, which stops at 300 MiB.
REMY_R2_ACCOUNT_ID="${REMY_R2_ACCOUNT_ID:-}"
REMY_R2_KEYCHAIN_SERVICE="${REMY_R2_KEYCHAIN_SERVICE:-remy-r2-upload}"
# How many releases the appcast lists. Older archives are deleted from R2.
REMY_UPDATES_KEEP="${REMY_UPDATES_KEEP:-5}"
# The Keychain account generate_keys and sign_update use for Remy's EdDSA key.
REMY_SPARKLE_ACCOUNT="${REMY_SPARKLE_ACCOUNT:-remy}"
WRANGLER_VERSION="4.165.0"
