# Remy credential service

A Cloudflare Worker that holds the owner's OpenAI and TypeSafe keys so people
using Remy never see or paste one. Each install registers for an anonymous
token, kept in the Mac's Keychain. An install needs either a Google account
with a plan or admin tier, or a `member` or `developer` grant from the Remy
brain (KAR-213). With that access, the app:

- opens a GPT-Live WebRTC session: the app sends its SDP offer, the Worker
  creates the session with the owner's key and returns OpenAI's SDP answer;
- sends Terra and Sol requests to OpenAI's Responses API through the Worker;
- sends Jev requests to TypeSafe through the Worker.

An install without sign-in or a brain grant gets 401 `sign_in_required`.
A signed-in account with no plan or tier gets 403 `not_admitted`, and a
brain install whose trial has ended gets 403 `trial_ended` until the brain
puts it on a plan. All three hosted routes refuse these requests before
the ledger counts a call or charges for it, and before calling upstream.
The separate per-network limit still applies. These installs can still
sign in, read `/v1/usage` and `/v1/account`, use billing once signed in,
and send crash reports.

Limits per install: requests per minute per route, and an estimated dollar
spend per Mac per UTC day. Across all installs there's a daily spend cap, a
daily cap on new installs and a kill switch.

Registration limits (finding 10 of the owner's real-session audit). The app
sends a random device id, made once per Mac and kept in Application Support,
so a rebuilt, re-signed or reinstalled app registers again without counting
against its network, and its new install shares that Mac's daily spend and
anonymous Live usage. A new Mac counts against its network:
`REGISTRATIONS_PER_IP_PER_DAY` a day, plus one for each account signed in
on an install from that network, up to `REGISTRATIONS_PER_NETWORK_MAX`. A Mac
whose network is out signs in with Google instead and gets an install
already linked to the account, limited per account. A re-registered
install is never signed in: the account link stays with the old install.

With `LIVE_METERING=1`, GPT-Live time is metered per install against a
monthly tier (the UTC calendar month). Each created session gets a
`LiveMeter` Durable Object, one per session id, that attaches to OpenAI's
sideband (`/v1/live/sessions/{id}/attach`) and reads the cumulative
`session.usage.updated` and `session.closed` usage. It keeps the largest
snapshot, so replays and out-of-order events never double-count, and charges
real cents to the global daily spend as usage arrives instead of the flat
`LIVE_SESSION_CENTS` (not to the install's daily cap, which the monthly
minutes replace for Live). Until its first usage report, a session holds
`LIVE_REPORT_GAP_SECONDS` plus `CAP_GRACE_SECONDS` at the active rate (10¢
by default) against the global spend, refunded on the day it was booked, so
open sessions can't run past `GLOBAL_DAILY_CENTS` unseen. At most
`LIVE_SESSIONS_PER_INSTALL` sessions per install (429
`live_sessions_limited`) and `LIVE_SESSIONS_GLOBAL` in all (503
`service_busy`) are open at once; a slot frees when its meter finishes, or
a day after it opened. Both the cap and the cost use OpenAI's billed
`seconds`, in which a Standby second already counts 0.4, priced at
`LIVE_ACTIVE_CENTS_PER_MINUTE`. Usage reported across midnight UTC at a month's end is split
between the two months in proportion to the time on each side. Once an
install is capped, or the day's global spend reaches `GLOBAL_DAILY_CENTS`
(or, for an anonymous install, the anonymous pool reaches `ANONYMOUS_DAILY_CENTS`),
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
| `POST /v1/installs` | none | `{ device? }` → `{ installID, token }`. `device` is the app's 32-hex-character device id; apps before it send no body |
| `POST /v1/live/sessions` | install token with hosted AI access | GPT-Live WebRTC session: `{ sdp, instructions?, input?, voice?, idle_timeout_s?, vad_threshold?, speaks_first? }` → OpenAI's 201 `{ session: { id }, transport: { type, sdp } }` unchanged. The Worker fixes the model, client delegation with no tools, `store: false`, the speech wake policy (`idle_timeout_s` defaults to 8), a hashed safety identifier and the data-channel client events (`LIVE_CLIENT_EVENTS`); any other field is `field_not_allowed`. A provider 400 passes through. `speaks_first: true` starts inference at once, with no wake policy, so Remy can say a line before anyone speaks. GPT-Live's standby exists only under the speech wake policy, so such a session stays active until it closes: it needs Live metering, takes no `idle_timeout_s` or `vad_threshold`, counts against `LIVE_SPEAKS_FIRST_PER_DAY` per Mac (`speaks_first_limit` past it), and its meter closes it after `LIVE_SPEAKS_FIRST_MAX_SECONDS` |
| `POST /v1/responses` | install token with hosted AI access | Responses API, allowed models only, `store: false`, no streaming. The Worker sets `safety_identifier` to the install's hashed id, as Live does, and drops `user`, whatever the app sends. `tools` may hold only `function` and `computer` tools (the Mac runs both) and OpenAI's `web_search`, at most 32; other hosted tools such as file search, code interpreter, MCP, shell or image generation are `field_not_allowed`. `tool_choice` is `auto`, `none`, `required` or a function, computer or web_search tool, `parallel_tool_calls` a boolean, and `include` may hold only `reasoning.encrypted_content`, and `prompt_cache_options` only `ttl` (`30m` or `12h`) and `mode` (`implicit` or `explicit`). A request with `web_search` gets `max_tool_calls: 3`. The worker checks hosted AI access before reading the body, and the body (at most `MAX_RESPONSES_BYTES`) is read and parsed once |
| `POST /v1/jev` | install token with hosted AI access | TypeSafe System One, allowed models only |
| `GET /v1/usage` | install token | Not charged, and open to anonymous installs: `{ metering, tier, period: "YYYY-MM", periodEnds, liveSeconds, liveSecondsLimit, warnAt, capped, tasksLimit }`. `liveSeconds` is OpenAI's billed seconds, in which a Standby second counts 0.4; `liveSecondsLimit` and `tasksLimit` are null when uncapped; `warnAt` is the fraction of the limit to warn at. With metering off, `liveSeconds` is 0, the limit null and `capped` false |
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
| `GET /admin/usage` | admin token | Today's spend, the anonymous pool's share of it (`anonymousCents`), installs, top spenders |
| `POST /admin/alerts/test` | admin token | Emails one test alert to `ALERT_EMAIL` → `{ delivered: true }`, or 503 `alert_not_delivered` with the reason (`not_configured`, or Cloudflare's code such as `E_RECIPIENT_PLAN_RESTRICTED` for an unverified address) |
| `POST /admin/pause`, `/admin/resume` | admin token | Kill switch for every install |
| `POST /admin/installs/:id/revoke`, `/restore` | admin token | Turn one install off or on |
| `POST /admin/accounts/tier` | admin token | `{ email, tier }`: put a signed-in account on a tier, such as the owner's uncapped `developer`, until a Stripe event changes it |
| `POST /admin/installs/:id/tier` | admin token | `{ tier }`: put one install on a tier from `TIERS`; 409 `linked_to_account` for an install the brain put on an account |
| `GET /health` | none | `{ ok: true }` |

Errors are `{ "error": { "code", "message" } }`, with `Retry-After` on 429
and 503. Codes: `not_configured`, `paused`, `unknown_install`, `revoked`,
`rate_limited`, `daily_limit`, `monthly_limit`, `service_daily_limit`, `registration_limited`,
`live_limit`, `speaks_first_limit`, `live_sessions_limited`, `service_busy`, `unknown_tier`, `sign_in_required`, `not_admitted`, `trial_ended`, `linked_to_account`, `sign_in_unavailable`, `sign_in_rejected`, `bad_request`,
`crash_reports_unavailable`, `alert_not_delivered`, `unsupported_media_type`, `invalid_report`, `crash_report_limit`,
`billing_unavailable`, `signed_out`, `already_subscribed`, `trial_used`, `no_subscription`, `bad_signature`, `model_not_allowed`, `field_not_allowed`, `too_large`, `upstream_busy`,
`upstream_error`.

## Brain admin interface (KAR-213)

The Remy brain assigns install tiers and revokes installs through
`InstallAdmin`, a named RPC entrypoint ([src/admin.ts](src/admin.ts)). It has
no HTTP route and no `fetch`, so only a Worker on this Cloudflare account
with a service binding to it can call it. In the brain's wrangler.toml:

```toml
[[services]]
binding = "KEYS_ADMIN"
service = "jarvis-keys"
entrypoint = "InstallAdmin"
```

```ts
type InstallTier = "developer" | "member" | "none";
type InstallRef = string /* raw jv1_ token */ | { tokenHash: string /* sha256Hex(token), 64 lowercase hex */ };
type MemberPlan = "standard" | "pro" | "max" | "trial";
type InstallState =
  | { ok: true; installID: string; tier: string | null; plan: MemberPlan | null; revoked: boolean;
      account?: string /* the brain's account, when linked */; trialEndsAt?: number /* epoch ms, on trial only */ }
  | { ok: false; error: "unknown_install" | "unknown_tier" | "unknown_plan" | "bad_request" };
type TopupState =
  | (InstallState & { ok: true; topups: number /* this month's */; liveSecondsLimit: number | null /* as /v1/usage reports it */ })
  | { ok: false; error: "unknown_install" | "not_member" | "bad_request" | "wrong_month" | "topup_limit" };

env.KEYS_ADMIN.getInstall(install: InstallRef): Promise<InstallState>;
env.KEYS_ADMIN.setTier(install: InstallRef, tier: InstallTier, plan?: MemberPlan, options?: { account?: string; trialEndsAt?: number }): Promise<InstallState>;
env.KEYS_ADMIN.addTopup(install: InstallRef, purchaseId: string, month: string /* "YYYY-MM", UTC */): Promise<TopupState>;
env.KEYS_ADMIN.revoke(install: InstallRef): Promise<InstallState>;
```

- A token is hashed on arrival and found by its stored hash. Log lines
  (`install_admin`) name only the install id.
- `developer` is the owner: no monthly Live limit. `member` is an invited
  person: Live minutes a month by plan from `MEMBER_PLAN_LIVE_MINUTES`
  (`standard` 200, `pro` 700, `max` 1,200; a member on no plan gets
  standard's, and a plan with another tier is `unknown_plan`), under its
  plan's `MEMBER_PLAN_CAPS` or, on no plan, under
  `MEMBER_DAILY_CENTS` and `MEMBER_MONTHLY_CENTS`. Both draw on the member
  pool, so `ANONYMOUS_DAILY_CENTS` never refuses them, and both stay under
  `GLOBAL_DAILY_CENTS`. `none` takes the grant away, and the
  install is back in the anonymous pool on no Live minutes. `tier: null`
  means no tier was ever set.
- **Per account.** `options.account` is the brain's account id (1 to 200
  visible ASCII characters, no spaces). With it, `setTier` sets the tier and
  plan for that account and links the install, and every linked install
  shares the account's plan, Live minutes (`/v1/usage` shows the account's),
  spend caps, trial and top-ups. The account's caps sum all its installs'
  spend, and each install also keeps its plan's daily cap on its own as a
  backstop. A call without `account` takes the install off its account, so
  it counts on its own again (the owner's `developer` installs, and a Mac the
  brain sets to `none`). A call naming another account moves it. The brain
  account comes before a Google sign-in, and `POST /admin/installs/:id/tier`
  answers an install on an account with 409 `linked_to_account`, since its
  tier is the account's.
  Log lines don't name the account.
- **Trial (KAR-295).** `setTier(install, "member", "trial", { account })`
  needs an account (else `bad_request`), and its first call starts the
  account's one trial ever: a second device or a fresh install linked later
  shares it, and nothing restarts it, so moving to a plan and back keeps the
  old end. It ends at `options.trialEndsAt` (epoch ms) or `TRIAL_DAYS`
  later. A later `trialEndsAt` moves the end of a running trial, to at most
  31 days after it started; a further end, or a move once the trial has
  ended, is `bad_request`. The trial gets `MEMBER_PLAN_LIVE_MINUTES.trial`
  (90) Live minutes for the whole trial, not counting Live the Mac used
  before it, and `MEMBER_PLAN_CAPS.trial`: `dailyCents` a day and
  `monthlyCents` over the whole trial (300 / 800: the $3 AI budget plus 90
  Live minutes at 5¢). Once `trialEndsAt` passes the install reads as tier
  `none`, with no Live minutes, until the brain puts it on a plan.
- **Top-ups (KAR-296).** `addTopup` applies one "Add more this month" to a
  `member` install that isn't revoked or past its trial (else `not_member`), for the current
  UTC `month` only (another month is `wrong_month`): it adds
  `TOPUP_LIVE_MINUTES` (30) to the install's Live minutes and
  `TOPUP_BACKSTOP_CENTS` (700) to its monthly cap. It's idempotent per
  `purchaseId` (1 to 200 characters). On a linked install it applies to the
  account, once per `purchaseId` whichever of its installs gets the call. An
  account, or an install on none, gets at most `TOPUP_MAX_PER_MONTH` (10) a
  month, then `topup_limit`. The next month starts without them.
- Unknown installs, malformed hashes and other tiers return `{ ok: false }`.
  A thrown error is a transport failure, so retry it.
- Every method is idempotent. `revoke` turns the install away on every route
  with 403 `revoked`. `setTier` never restores a revoked install; only
  `POST /admin/installs/:id/restore` does.

Order of operations: deploy this entrypoint first, with `DEFAULT_TIER`
still `jarvis`. Then the brain deploys with `KEYS_ADMIN` and backfills:
`developer` for the owner's installs, `member` for every admitted install,
each checked with `getInstall`. Only after that does the change that flips
`DEFAULT_TIER` to `none` merge and deploy (launch switch 3).

## Configuration

Secrets, set with `wrangler secret put NAME` or in the dashboard. Until all
three are set every request answers 503 `not_configured`.

- `OPENAI_API_KEY`, `TYPESAFE_API_KEY`
- `ADMIN_TOKEN`: a long random string for the admin endpoints
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`: optional. [scripts/stripe-setup.sh](scripts/stripe-setup.sh) makes the sandbox product, prices, portal configuration and webhook endpoint, puts the endpoint's signing secret into `STRIPE_WEBHOOK_SECRET` without printing it, and writes the mode, price and portal ids into wrangler.toml; `--live` does the same in live mode. It never deploys. With the two price variables they turn on subscriptions. The key's mode must match `STRIPE_MODE`: `sk_test_`/`rk_test_` by default, `sk_live_`/`rk_live_` with `STRIPE_MODE=live`; otherwise the billing routes answer 503 `billing_unavailable`
- `GOOGLE_CLIENT_SECRET`: optional. With the `GOOGLE_CLIENT_ID` variable it turns on Google sign-in; without both, the sign-in routes answer 503 `sign_in_unavailable`

Variables (defaults in [src/config.ts](src/config.ts)):

| Name | Default | Meaning |
| --- | --- | --- |
| `PAUSED` | `0` | `1` refuses every `/v1` request |
| `STRIPE_MODE` | `test` | `live` takes only a live Stripe key; anything else takes only a test key |
| `STRIPE_PRICE_JARVIS` / `STRIPE_PRICE_PRO` | none | The $30 and $100 monthly prices on the Remy product, whose tax code must be eligible for Managed Payments |
| `STRIPE_PORTAL_CONFIGURATION` | none | The Customer Portal configuration (cancel at period end, switch between the two prices); none uses the account's default |
| `GOOGLE_CLIENT_ID` | none | The Web application OAuth client whose redirect URI is this Worker's `/v1/auth/google/callback` |
| `INSTALL_DAILY_CENTS` | 100 | Estimated spend per install per UTC day ($1), except `member` and `developer` installs. Metered Live isn't counted: the tier's monthly minutes bound it |
| `MEMBER_DAILY_CENTS` / `MEMBER_MONTHLY_CENTS` | 300 / 4000 | A `member` install on no plan: its spend per UTC day ($3, metered Live not counted) and per UTC month ($40, metered Live included): 429 `daily_limit` / `monthly_limit`. A `developer` install has no per-install cap |
| `MEMBER_PLAN_CAPS` | trial 300 / 800 (wrangler.toml: standard 1000 / 2800, pro 2500 / 10000, max 5000 / 20000, trial 300 / 800) | A JSON object of `{ dailyCents, monthlyCents }` per plan, replacing the no-plan caps above for a `member` on that plan; `trial`'s `monthlyCents` covers the whole trial. A plan it leaves out keeps the no-plan caps, except `trial`, which keeps 300 / 800 |
| `MEMBER_PLAN_LIVE_MINUTES` | `{"standard":200,"pro":700,"max":1200,"trial":90}` | Live minutes a month for each plan a `member` install is on, and `trial`'s for the whole trial; no plan is `standard`. A `member` install's limit comes from here, not from `TIERS` |
| `TOPUP_LIVE_MINUTES` / `TOPUP_BACKSTOP_CENTS` | 30 / 700 | What one top-up (`addTopup`) adds for its UTC month: Live minutes, and cents on the install's monthly cap |
| `TOPUP_MAX_PER_MONTH` | 10 | Top-ups an install can have in a UTC month |
| `TRIAL_DAYS` | 7 | A trial's length when the brain doesn't pass `trialEndsAt`, at most 31 |
| `GLOBAL_DAILY_CENTS` | 500 (3500 in wrangler.toml) | Estimated spend across all installs per day ($5 default, $35 deployed), metered Live included. At the cap new paid calls are refused and Live calls hang up like a capped month |
| `ANONYMOUS_DAILY_CENTS` | `GLOBAL_DAILY_CENTS` | The part of the global cap that anonymous installs share per day, metered Live included: those whose tier wasn't assigned by Stripe or the admin, or is `none`, signed-in accounts with no plan among them. Past it they get 503 `service_daily_limit` while paid and developer accounts keep at least `GLOBAL_DAILY_CENTS` minus this. Must be at most `GLOBAL_DAILY_CENTS`; wrangler.toml sets 0, so past the sign-in gate only `member`, `developer` and paid accounts spend |
| `LIVE_PER_MINUTE` / `RESPONSES_PER_MINUTE` / `JEV_PER_MINUTE` | 6 / 20 / 120 | Requests per install per minute, and per signed-in account across its Macs. The `IP_LIMITER` binding also allows 300 `/v1` requests per network per minute |
| `REGISTRATIONS_PER_IP_PER_DAY` / `REGISTRATIONS_PER_NETWORK_MAX` | 20 / 200 | New Macs per network (an IPv4 address or IPv6 /64) per UTC day, plus one per account signed in on an install from that network, up to the maximum. A Mac seen before doesn't count |
| `REGISTRATIONS_PER_DEVICE_PER_DAY` / `NEW_DEVICES_PER_ACCOUNT_PER_DAY` / `REGISTRATIONS_PER_DAY` | 10 / 5 / 500 | Registrations per Mac, new Macs signed in at registration per account, and registrations in all |
| `LIVE_SESSION_CENTS` | 8 | Charged per GPT-Live session (an estimate: a 0.8-minute conversation plus the 90 s Standby tail, until metering replaces it) |
| `RESPONSES_RESERVE_CENTS` | 5 | The least a Responses call holds against the budgets while it runs. Each call holds its worst case at its `service_tier`: every input token its body can be billed for (text by its bytes, a PNG by its size in patches, any other image at OpenAI's 30,000-patch limit, a file as the whole 922,000-token context) as a prompt-cache write, at 2.5× the input price when the request can write a 12-hour entry (`prompt_cache_options.ttl` or any `prompt_cache_breakpoint.ttl` of `12h`) and 1.25× otherwise, the capped `max_output_tokens` and, with `web_search`, three searches' fees, content and passes (`RESPONSES_BOUNDS` in `src/config.ts`). It then settles to its `usage` |
| `RESPONSES_IN_FLIGHT_PER_INSTALL` / `RESPONSES_IN_FLIGHT_GLOBAL` | 4 / 64 | Responses calls running at once per install (`too_many_in_flight`) and across the service (`service_busy`). A call whose settlement never arrives frees its slot after 10 minutes and keeps its reserve charged |
| `WEB_SEARCH_CALL_CENTS` | 1 | Charged per `web_search_call` in a Responses reply, on top of its tokens (OpenAI's $10 per 1,000 searches) |
| `RESPONSES_CENTS_PER_MTOK` | `{"gpt-6.1-terra":{"input":100,"cachedInput":5,"output":500},"gpt-6.2-sol":{"input":200,"cachedInput":10,"output":1000},"gpt-6-luna":{"input":10,"cachedInput":1,"output":50}}` | Cents per million tokens per model, charged from each response's `usage`: uncached input, `input_tokens_details.cached_tokens` at `cachedInput`, cache writes at 1.25× `input` for 30 minutes and 2.5× for 12 hours (`cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`; `cache_write_tokens` OpenAI doesn't split takes the lifetime the request asked for), and output. A model named here replaces its default and the others keep theirs; every model in `RESPONSES_MODELS` needs a price |
| `JEV_CALL_CENTS` | 0.5 | Charged per Jev call |
| `LIVE_MODEL` | `gpt-live-1.1` | The only GPT-Live model a session uses |
| `MAX_LIVE_BYTES` | 262144 | Largest Live session request (offer, instructions and history) |
| `RESPONSES_MODELS` / `JEV_MODELS` | `gpt-6.1-terra,gpt-6.2-sol,gpt-6-luna` / `jev-latest,jev-1.14.0` | Allowed models, comma-separated |
| `MAX_OUTPUT_TOKENS` | 4000 | Cap on Responses output |
| `LIVE_METERING` | `0` (`1` in wrangler.toml) | `1` meters Live sessions and enforces the monthly tier cap |
| `TIERS` | `{"jarvis":{"liveMinutes":200,"tasks":60,"priceUSD":30},"pro":{"liveMinutes":700,"tasks":300,"priceUSD":100},"trial":{"liveMinutes":60,"tasks":20,"priceUSD":0},"member":{"liveMinutes":200,"tasks":60,"priceUSD":0},"none":{"liveMinutes":0,"tasks":0,"priceUSD":0},"developer":{"liveMinutes":null,"tasks":null,"priceUSD":0}}` | Tiers as JSON; `tasks` is a whole number; `liveMinutes` or `tasks` null is uncapped |
| `DEFAULT_TIER` | `none` | Tier for a signed-in account, or an install, with none set. With `none`, Live minutes come only from the trial, a paid plan, an admin-set tier or a `member`/`developer` tier from the brain |
| `CRASH_BUNDLES` | `com.karanvirkang.jarvis` | App bundle ids crash reports may name, comma-separated |
| `CRASH_REPORTS_PER_DAY` | 20 | Crash reports per install per UTC day |
| `LIVE_WARN_FRACTION` | 0.8 | Reported as `warnAt` |
| `LIVE_ACTIVE_CENTS_PER_MINUTE` | 5 | Price of a billed Live second, per minute (OpenAI's $0.05), charged to the daily spend |
| `CAP_GRACE_SECONDS` | 60 | Longest a capped session runs on without a pause |
| `LIVE_REPORT_GAP_SECONDS` | 60 | Longest expected wait for a session's first usage report; with `CAP_GRACE_SECONDS` it sizes the reserve each metered session holds until then |
| `LIVE_SESSIONS_PER_INSTALL` / `LIVE_SESSIONS_GLOBAL` | 2 / 50 | Metered Live sessions open at once per install, and across all installs |
| `LIVE_SPEAKS_FIRST_PER_DAY` / `LIVE_SPEAKS_FIRST_MAX_SECONDS` | 30 / 120 | `speaks_first` sessions per Mac per UTC day, and how long one runs before its meter closes it |
| `ALERT_FROM` | none (`remy-alerts@gokayakusa.com` in wrangler.toml) | Sender of operator alerts; its domain needs Email Routing |
| `ALERT_EMAIL` (secret) | none | Where alerts go. It must be a verified Email Routing destination address; until it is set and verified, alerts are only logged |

## Launch switches

Each one is a deliberate step on launch day, run in this order; the owner's
click-by-click list is `handoffs/launch-day.md` in the Captain's drive.
[scripts/admin.sh](scripts/admin.sh) runs the admin calls. It reads the admin
token from `ADMIN_TOKEN_FILE` or a hidden prompt, and `WORKER_URL` when the
Worker isn't at its workers.dev address.

**1. Alerts.** Enable Email Routing on the zone of `ALERT_FROM` and verify the
destination address there, then `wrangler secret put ALERT_EMAIL`. The secret
deploys a new version at once and each alert reads it when it fires, so
nothing else needs deploying. Check it with `scripts/admin.sh alert-test`:
`{"delivered":true}` and an email in the inbox. `not_configured` means the
secret or `ALERT_FROM` is empty; `E_RECIPIENT_PLAN_RESTRICTED` means the
address isn't verified yet.

**2. The owner on `developer`.** The owner signs in with Google in Remy
(Settings → Account) on the Mac he uses, then:

```sh
scripts/admin.sh account-tier <his Google email>        # → {"accountID":"google:…","tier":"developer"}
```

404 means no account has that email yet: sign in first. The tier holds until
a Stripe event for that account changes it, so the owner doesn't buy a plan
on that account. His Mac's Settings → Usage then shows no monthly limit.

**3. Sign-in required and `DEFAULT_TIER = "none"` (KAR-213).** Both take
effect at the next deploy from main, so deploy only after step 2 succeeds
and the brain has backfilled its installs' tiers ("Brain admin interface").
From then on an install needs a signed-in account or a `member` or
`developer` tier from the brain; any other install gets 401
`sign_in_required` on Live, Responses and Jev. A signed-in account with no
tier of its own (never subscribed, cancelled, or on `none`) gets 403
`not_admitted` ("Your Remy access is pending.") on the same routes until it
starts the trial or a plan, and `ANONYMOUS_DAILY_CENTS` is 0 behind that.
Keep it in wrangler.toml, not `wrangler deploy --var`: a `--var` lasts only
until the next deploy from the file.

1. Note the current version for rollback: `corepack pnpm dlx wrangler@4.165.0 deployments list`.
2. Deploy from main with `corepack pnpm run deploy`.
3. Confirm the deployed value: `corepack pnpm dlx wrangler@4.165.0 versions view <new version> --json` shows `DEFAULT_TIER` = `none`.
4. `scripts/admin.sh probe-default` → `tier: "none"`, `liveSecondsLimit: 0`, `capped: true`. It registers one throwaway install with a fixed probe device id, so only its first run a day counts against the network, and revokes it.
5. On the owner's Mac, Settings → Usage still shows no limit and a Live conversation still connects. An install without either grant gets `sign_in_required` on hosted calls.
6. A fresh Google account can still start the 3-day trial: Checkout opens, and after it `/v1/account` shows `kind: "trial"` with 60 Live minutes.
7. `scripts/admin.sh usage` looks normal, and `wrangler tail` shows no run of 5xx errors.

Rollback: `corepack pnpm dlx wrangler@4.165.0 rollback <previous version>`.
Sign-in is required in code, not by a variable, so undoing it for good needs a
code change; a rollback alone lasts until the next deploy from main.

**4. Stripe live mode.** `scripts/stripe-setup.sh --live <worker-url>` makes
the live products, prices, portal configuration and webhook endpoint, stores
the live endpoint's signing secret, and writes `STRIPE_MODE = "live"` and the
live ids into wrangler.toml. Then `wrangler secret put STRIPE_SECRET_KEY` with
the live key, merge the wrangler.toml change and deploy. Between the script and
the deploy, test-mode webhooks fail their signature check (400), and test-mode
checkouts still work but are no longer recorded. Disable the test-mode
webhook endpoint in the Stripe Dashboard afterwards.

**Daily caps for the computer-use brain (JARA-79, config D): the owner's call.**
A D task (Terra over the accessibility tree, escalating to Sol with
screenshots) costs about $0.01–0.05, so `INSTALL_DAILY_CENTS = 100` allows
roughly 20–100 tasks per Mac a day and `GLOBAL_DAILY_CENTS = 500` roughly
100–500 across all installs. Both stay as they are until the owner raises them
in wrangler.toml.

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
