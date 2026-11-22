# Remy credential service

A Cloudflare Worker that holds the owner's OpenAI and TypeSafe keys so people
using Remy never see or paste one. Each install registers for an anonymous
token, kept in the Mac's Keychain. With it the app:

- mints a short-lived OpenAI Realtime client secret (`ek_…`, 60 s to start a
  session) and opens the voice socket to OpenAI with that;
- opens a GPT-Live WebRTC session: the app sends its SDP offer, the Worker
  creates the session with the owner's key and returns OpenAI's SDP answer;
- sends Terra requests to OpenAI's Responses API through the Worker;
- sends Jev requests to TypeSafe through the Worker.

Limits per install: requests per minute per route, and an estimated dollar
spend per UTC day. Across all installs there's a daily spend cap, a daily cap
on new installs (also per network), and a kill switch.

With `LIVE_METERING=1`, GPT-Live time is metered per install against a
monthly tier (the UTC calendar month). Each created session gets a
`LiveMeter` Durable Object, one per session id, that attaches to OpenAI's
sideband (`/v1/live/sessions/{id}/attach`) and reads the cumulative
`session.usage.updated` and `session.closed` usage. It keeps the largest
snapshot, so replays and out-of-order events never double-count, and charges
real cents to the global daily spend as usage arrives instead of the flat
`LIVE_SESSION_CENTS` (not to the install's daily cap, which the monthly
minutes replace for Live). Both the cap and the cost use OpenAI's billed
`seconds`, in which a Standby second already counts 0.4, priced at
`LIVE_ACTIVE_CENTS_PER_MINUTE`. Usage reported across midnight UTC at a month's end is split
between the two months in proportion to the time on each side. Once an
install is capped, or the day's global spend reaches `GLOBAL_DAILY_CENTS`,
the current turn finishes: the meter sends
`session.close` at the next `session.paused` (at once if Live is already in
Standby), or after `CAP_GRACE_SECONDS` more session or clock time. New
sessions then get 429 `live_limit` and the app falls back to basic voice
until the month ends. The meter reports session totals, and the ledger
counts only each session's increase, so a report replayed after a restart
counts once. A dropped sideband is reattached with backoff (1 s doubling to
30 s) until OpenAI says the session is gone, or a day has passed; then the
time from the last snapshot to the drop is billed at the active rate. A
session whose sideband never attached can't be told apart from one that
never connected, so it costs `LIVE_SESSION_CENTS` and no minutes. With
metering off, Live behaves as before.

Built on [Hono](https://hono.dev) 4.13 (MIT) and a SQLite-backed Durable
Object (`LedgerObject`), which keeps every limit check and charge strongly
consistent. KV is eventually consistent, so it can't enforce a limit.

## Endpoints

| Method and path | Auth | What it does |
| --- | --- | --- |
| `POST /v1/installs` | none | Registers an install: `{ installID, token }` |
| `POST /v1/realtime/client_secret` | install token | `{ value, expiresAt, model }` |
| `POST /v1/live/sessions` | install token | GPT-Live WebRTC session: `{ sdp, instructions?, input?, voice?, idle_timeout_s?, vad_threshold? }` → OpenAI's 201 `{ session: { id }, transport: { type, sdp } }` unchanged. The Worker fixes the model, client delegation with no tools, `store: false`, the speech wake policy (`idle_timeout_s` defaults to 8), a hashed safety identifier and the data-channel client events (`LIVE_CLIENT_EVENTS`); any other field is `field_not_allowed`. A provider 400 passes through |
| `POST /v1/responses` | install token | Responses API, allowed models only, `store: false`, no tools or streaming |
| `POST /v1/jev` | install token | TypeSafe System One, allowed models only |
| `GET /v1/usage` | install token | Not charged: `{ metering, tier, period: "YYYY-MM", periodEnds, liveSeconds, liveSecondsLimit, warnAt, capped, tasksLimit }`. `liveSeconds` is OpenAI's billed seconds, in which a Standby second counts 0.4; `liveSecondsLimit` and `tasksLimit` are null when uncapped; `warnAt` is the fraction of the limit to warn at. With metering off, `liveSeconds` is 0, the limit null and `capped` false |
| `GET /v1/auth/google/start?code_challenge&state` | none | Redirects to Google with the app's PKCE S256 challenge, scope `openid email`; until sign-in is set up, back to `remy-auth://google?error=sign_in_unavailable` |
| `GET /v1/auth/google/callback` | none | Hands Google's `code`, `state` or `error` to the app at `remy-auth://google` |
| `POST /v1/auth/google` | install token | `{ code, codeVerifier }`: exchanges the code with the client secret, checks the ID token's issuer, audience, expiry and verified email, and links this install to the Google account → `{ account }` |
| `GET /v1/account` | install token | `{ account: { id, email, plan: { kind, liveMinutes, liveMinutesUsed, endsAt, trialAvailable } } }`, or `{ account: null }` when signed out. A signed-in install uses its account's tier and shares its monthly Live usage with the account's other Macs |
| `POST /v1/account/sign-out` | install token | Unlinks this install; its usage and tier are its own again |
| `POST /v1/billing/checkout` | install token, signed in | `{ plan: "trial" \| "jarvis" \| "pro" }` → `{ url }` of a Stripe Checkout page (Managed Payments, so Stripe is merchant of record and handles tax). `trial` is the `jarvis` price with `trial_period_days=3` and the card taken up front, once per account. One Stripe customer per account, and opening a page expires the account's older open ones, so only one can start a subscription. `signed_out`, `already_subscribed`, `trial_used` |
| `POST /v1/billing/portal` | install token, signed in | `{ url }` of the Stripe Customer Portal: cancel, switch plans, change the card. `no_subscription` before the first checkout |
| `GET /v1/billing/done` | none | The page Checkout and the Portal return to |
| `POST /v1/stripe/webhook` | Stripe signature | Verifies `Stripe-Signature` (HMAC-SHA256, 5-minute tolerance) and sets the account's tier: `trialing` → `trial`, `active` → the price's tier, `past_due`/`unpaid`/`canceled`, `invoice.payment_failed`, a full `charge.refunded` and a lost `charge.dispute.closed` → `none` (basic voice), `invoice.paid` → back to the subscription's tier. Events older than the last one applied are ignored. An account keeps one live subscription: a second one is cancelled at once and its charges refunded in full, keeping the older, and its events leave the kept plan alone. Answers while `PAUSED` |
| `POST /v1/crash-reports` | install token | One opt-in crash report (KAR-110): JSON `{ schema: 1, kind, install (UUID), app: { bundle, version, build }, os, arch, sentAt, payload }`, at most 512 KB, about 20 per install per UTC day. Stored as sent in R2 at `crash/<version>/<yyyy-mm-dd>/<install>-<uuid>.json` and deleted after 90 days by the bucket's lifecycle rule; no IP or header is kept and bodies are never logged. 202 delivered; 400, 413, 415 and 422 mean drop it; 429 (with `Retry-After`) and 5xx mean retry. 503 `crash_reports_unavailable` until the `CRASH_REPORTS` bucket is bound |
| `GET /admin/usage` | admin token | Today's spend, installs, top spenders |
| `POST /admin/pause`, `/admin/resume` | admin token | Kill switch for every install |
| `POST /admin/installs/:id/revoke`, `/restore` | admin token | Turn one install off or on |
| `POST /admin/accounts/tier` | admin token | `{ email, tier }`: put a signed-in account on a tier, such as the owner's uncapped `developer`, until a Stripe event changes it |
| `POST /admin/installs/:id/tier` | admin token | `{ tier }`: put one install on a tier from `TIERS` |
| `GET /health` | none | `{ ok: true }` |

Errors are `{ "error": { "code", "message" } }`, with `Retry-After` on 429
and 503. Codes: `not_configured`, `paused`, `unknown_install`, `revoked`,
`rate_limited`, `daily_limit`, `service_daily_limit`, `registration_limited`,
`live_limit`, `unknown_tier`, `sign_in_unavailable`, `sign_in_rejected`, `bad_request`,
`crash_reports_unavailable`, `unsupported_media_type`, `invalid_report`, `crash_report_limit`,
`billing_unavailable`, `signed_out`, `already_subscribed`, `trial_used`, `no_subscription`, `bad_signature`, `model_not_allowed`, `field_not_allowed`, `too_large`, `upstream_busy`,
`upstream_error`.

## Configuration

Secrets, set with `wrangler secret put NAME` or in the dashboard. Until all
three are set every request answers 503 `not_configured`.

- `OPENAI_API_KEY`, `TYPESAFE_API_KEY`
- `ADMIN_TOKEN`: a long random string for the admin endpoints
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`: optional. [scripts/stripe-setup.sh](scripts/stripe-setup.sh) makes the sandbox product, prices, portal configuration and webhook endpoint, puts the endpoint's signing secret into `STRIPE_WEBHOOK_SECRET` without printing it, and writes the price and portal ids into wrangler.toml. It never deploys. With the two price variables they turn on subscriptions. Only a test-mode key (`sk_test_` or `rk_test_`) is accepted; otherwise the billing routes answer 503 `billing_unavailable`
- `GOOGLE_CLIENT_SECRET`: optional. With the `GOOGLE_CLIENT_ID` variable it turns on Google sign-in; without both, the sign-in routes answer 503 `sign_in_unavailable`

Variables (defaults in [src/config.ts](src/config.ts)):

| Name | Default | Meaning |
| --- | --- | --- |
| `PAUSED` | `0` | `1` refuses every `/v1` request |
| `STRIPE_PRICE_JARVIS` / `STRIPE_PRICE_PRO` | none | The $30 and $100 monthly prices on the Remy product, whose tax code must be eligible for Managed Payments |
| `STRIPE_PORTAL_CONFIGURATION` | none | The Customer Portal configuration (cancel at period end, switch between the two prices); none uses the account's default |
| `GOOGLE_CLIENT_ID` | none | The Web application OAuth client whose redirect URI is this Worker's `/v1/auth/google/callback` |
| `INSTALL_DAILY_CENTS` | 100 | Estimated spend per install per UTC day ($1). Metered Live isn't counted: the tier's monthly minutes bound it |
| `GLOBAL_DAILY_CENTS` | 500 | Estimated spend across all installs per day ($5), metered Live included. At the cap new paid calls are refused and Live calls hang up like a capped month |
| `REALTIME_PER_MINUTE` / `LIVE_PER_MINUTE` / `RESPONSES_PER_MINUTE` / `JEV_PER_MINUTE` | 6 / 6 / 20 / 120 | Requests per install per minute, and per signed-in account across its Macs. The `IP_LIMITER` binding also allows 300 `/v1` requests per network per minute |
| `REGISTRATIONS_PER_IP_PER_DAY` / `REGISTRATIONS_PER_DAY` | 5 / 500 | New installs |
| `REALTIME_SESSION_CENTS` | 5 | Charged per Realtime secret (the socket goes straight to OpenAI, so this is an estimate) |
| `LIVE_SESSION_CENTS` | 8 | Charged per GPT-Live session (an estimate: a 0.8-minute conversation plus the 90 s Standby tail, until metering replaces it) |
| `RESPONSES_RESERVE_CENTS` | 5 | Held against the budgets while a Responses call runs, then settled to its `usage` |
| `RESPONSES_INPUT_CENTS_PER_MTOK` / `RESPONSES_OUTPUT_CENTS_PER_MTOK` | 200 / 800 | Charged from each response's `usage` |
| `JEV_CALL_CENTS` | 0.5 | Charged per Jev call |
| `REALTIME_MODEL` | `gpt-realtime-2.1` | The only Realtime model a secret allows |
| `LIVE_MODEL` | `gpt-live-1.1` | The only GPT-Live model a session uses |
| `MAX_LIVE_BYTES` | 262144 | Largest Live session request (offer, instructions and history) |
| `RESPONSES_MODELS` / `JEV_MODELS` | `gpt-6.1-terra` / `jev-latest,jev-1.14.0` | Allowed models, comma-separated |
| `REALTIME_SECRET_SECONDS` | 60 | Secret lifetime, 10–600 |
| `MAX_OUTPUT_TOKENS` | 4000 | Cap on Responses output |
| `LIVE_METERING` | `0` (`1` in wrangler.toml) | `1` meters Live sessions and enforces the monthly tier cap |
| `TIERS` | `{"jarvis":{"liveMinutes":200,"tasks":60,"priceUSD":30},"pro":{"liveMinutes":700,"tasks":300,"priceUSD":100},"trial":{"liveMinutes":60,"tasks":20,"priceUSD":0},"none":{"liveMinutes":0,"tasks":0,"priceUSD":0},"developer":{"liveMinutes":null,"tasks":null,"priceUSD":0}}` | Tiers as JSON; `tasks` is a whole number; `liveMinutes` or `tasks` null is uncapped |
| `DEFAULT_TIER` | `jarvis` | Tier for an install, or a signed-in account, with none set. Flip it to `none` before public launch, once the owner's account is on `developer`: then Live minutes come only from the trial or a paid plan |
| `CRASH_BUNDLES` | `com.karanvirkang.jarvis` | App bundle ids crash reports may name, comma-separated |
| `CRASH_REPORTS_PER_DAY` | 20 | Crash reports per install per UTC day |
| `LIVE_WARN_FRACTION` | 0.8 | Reported as `warnAt` |
| `LIVE_ACTIVE_CENTS_PER_MINUTE` | 5 | Price of a billed Live second, per minute (OpenAI's $0.05), charged to the daily spend |
| `CAP_GRACE_SECONDS` | 60 | Longest a capped session runs on without a pause |
| `ALERT_FROM` | none (`remy-alerts@gokayakusa.com` in wrangler.toml) | Sender of operator alerts; its domain needs Email Routing |
| `ALERT_EMAIL` (secret) | none | Where alerts go. It must be a verified Email Routing destination address; until it is set and verified, alerts are only logged |

## Develop

```sh
corepack pnpm install
corepack pnpm test        # Vitest against Node's SQLite and a fake upstream
corepack pnpm typecheck
corepack pnpm smoke       # wrangler dev + Durable Object + fake upstream, no network
corepack pnpm dev         # wrangler dev; put fake keys in .dev.vars (git-ignored)
```

Deploying: see the owner's deploy guide (`handoffs/KAR-38-deploy.md` in the
Captain's drive). Deploying is a separate go from the Captain; merging this
code doesn't deploy it, and metering stays off until `LIVE_METERING=1`.
