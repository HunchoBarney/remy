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
sign in, read `/v1/usage` and `/v1/account`, and send crash reports.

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
| `GET /v1/live/phone` | install token with hosted AI access | WebSocket upgrade for a phone call's audio, off (404) unless `PHONE_LIVE` is `on`; see [Phone calls](#phone-calls) |
| `POST /v1/responses` | install token with hosted AI access | Responses API, allowed models only, `store: false`, no streaming. The Worker sets `safety_identifier` to the install's hashed id, as Live does, and drops `user`, whatever the app sends. `tools` may hold only `function` and `computer` tools (the Mac runs both) and OpenAI's `web_search`, at most 32; other hosted tools such as file search, code interpreter, MCP, shell or image generation are `field_not_allowed`. `tool_choice` is `auto`, `none`, `required` or a function, computer or web_search tool, `parallel_tool_calls` a boolean, and `include` may hold only `reasoning.encrypted_content` and `web_search_call.action.sources`. `max_tool_calls`, if set, must be an integer from 1 to 3 and is forwarded unchanged. If omitted on a request with `web_search`, the Worker sets it to 3. The Worker checks hosted AI access before reading the body, and the body (at most `MAX_RESPONSES_BYTES`) is read and parsed once |
| `POST /v1/jev` | install token with hosted AI access | TypeSafe System One, allowed models only |
| `GET /v1/usage` | install token | Not charged, and open to anonymous installs: `{ metering, tier, period: "YYYY-MM", periodEnds, liveSeconds, liveSecondsLimit, warnAt, capped, tasksLimit }`. `liveSeconds` is OpenAI's billed seconds, in which a Standby second counts 0.4; `liveSecondsLimit` and `tasksLimit` are null when uncapped; `warnAt` is the fraction of the limit to warn at. With metering off, `liveSeconds` is 0, the limit null and `capped` false |
| `GET /v1/auth/google/start?code_challenge&state` | none | Redirects to Google with the app's PKCE S256 challenge, scope `openid email`; until sign-in is set up, back to `remy-auth://google?error=sign_in_unavailable` |
| `GET /v1/auth/google/callback` | none | Hands Google's `code`, `state` or `error` to the app at `remy-auth://google` |
| `POST /v1/auth/google` | install token | `{ code, codeVerifier }`: exchanges the code with the client secret, checks the ID token's issuer, audience, expiry and verified email, and links this install to the Google account → `{ account }` |
| `GET /v1/account` | install token | `{ account: { id, email, plan: { kind, liveMinutes, liveMinutesUsed, endsAt, trialAvailable } } }`, or `{ account: null }` when signed out. A signed-in install uses its account's tier and shares its monthly Live usage with the account's other Macs |
| `POST /v1/account/sign-out` | install token | Unlinks this install; its usage and tier are its own again |
| `POST /v1/stripe/webhook` | Stripe signature, staging only | Reconciles test subscriptions, even while hosted AI is paused. See [Staged billing](#staged-billing-kar-338) |
| `POST /v1/crash-reports` | install token | One opt-in crash report (KAR-110): JSON `{ schema: 1, kind, install (UUID), app: { bundle, version, build }, os, arch, sentAt, payload }`, at most 512 KB, about 20 per install per UTC day. Stored as sent in R2 at `crash/<version>/<yyyy-mm-dd>/<install>-<uuid>.json` and deleted after 90 days by the bucket's lifecycle rule; no IP or header is kept and bodies are never logged. 202 delivered; 400, 413, 415 and 422 mean drop it; 429 (with `Retry-After`) and 5xx mean retry. 503 `crash_reports_unavailable` until the `CRASH_REPORTS` bucket is bound |
| `GET /admin/usage` | admin token | Today's spend, the anonymous pool's share of it (`anonymousCents`), installs, top spenders, and what the owner's home spent in each of the last six UTC months, metered Live included (`ownerMonths`) |
| `POST /admin/alerts/test` | admin token | Emails one test alert to `ALERT_EMAIL` → `{ delivered: true }`, or 503 `alert_not_delivered` with the reason (`not_configured`, or Cloudflare's code such as `E_RECIPIENT_PLAN_RESTRICTED` for an unverified address) |
| `POST /admin/pause`, `/admin/resume` | admin token | Kill switch for every install |
| `POST /admin/installs/:id/revoke`, `/restore` | admin token | Turn one install off or on |
| `POST /admin/accounts/tier` | admin token | `{ email, tier }`: put a legacy Google account on a tier, such as the owner's uncapped `developer`. This does not change a Stripe billing grant |
| `POST /admin/installs/:id/tier` | admin token | `{ tier }`: put one install on a tier from `TIERS`; 409 `linked_to_account` for an install the brain put on an account |
| `GET /health` | none | `{ ok: true }` |

For Responses, `prompt_cache_options` accepts only `ttl` (`30m` or `12h`),
`mode` (`implicit` or `explicit`) and `comparison_response_id`. A malformed
ID gets 400 `field_not_allowed`. A valid ID must be one of the last 64 the
Worker returned to that install within an hour, or it gets 400
`comparison_not_owned` before any provider call or charge. The Worker
stores response IDs only as hashes and forwards OpenAI's
`prompt_cache_diagnostics` unchanged. A change to the install's linked
account or a revoke clears its comparison history.

Errors are `{ "error": { "code", "message" } }`, with `Retry-After` on 429
and 503. Codes: `not_configured`, `paused`, `unknown_install`, `revoked`,
`rate_limited`, `daily_limit`, `monthly_limit`, `service_daily_limit`, `registration_limited`,
`live_limit`, `speaks_first_limit`, `live_sessions_limited`, `service_busy`, `unknown_tier`, `sign_in_required`, `not_admitted`, `trial_ended`, `linked_to_account`, `sign_in_unavailable`, `sign_in_rejected`, `bad_request`,
`crash_reports_unavailable`, `alert_not_delivered`, `unsupported_media_type`, `invalid_report`, `crash_report_limit`,
`billing_unavailable`, `already_subscribed`, `no_subscription`, `bad_signature`, `model_not_allowed`, `field_not_allowed`, `comparison_not_owned`, `too_large`, `upstream_busy`,
`upstream_error`.

## Phone calls

`GET /v1/live/phone` relays one phone call between the brain and a primary
GPT-Live WebSocket. It passes the same gate as `POST /v1/live/sessions`
(access, caps, session slots, kill switch) before anything reaches OpenAI,
and needs `LIVE_METERING=1` (503 `not_configured` without it). Refusals
before the upgrade are ordinary HTTP errors.

After the 101, a `PhoneLive` Durable Object, one per call, holds both
sockets ([src/phone.ts](src/phone.ts)). It starts OpenAI's handshake at
once, and the client has 15 s to send its first frame:

```json
{ "type": "phone.start", "instructions": "…", "input": [], "voice": "marin", "speech_eagerness": "medium", "max_seconds": 1800 }
```

`instructions` and `max_seconds` (60 to 3600) are required. The object
fixes the model, client delegation, `store: false`, 8 kHz PCMU audio and the
hashed safety identifier. `max_seconds` counts from `session.started`, and
the session is closed at once when it's up.

- **From OpenAI:** once the session starts, every event is passed on
  unchanged. Wait for `session.started` before sending anything; audio and
  context sent before it are dropped.
- **From the client:** `session.input_audio.append` and the events in
  `LIVE_CLIENT_EVENTS`. Anything else is dropped, and each dropped type is
  logged once per call. Send audio as exactly
  `{"type":"session.input_audio.append","audio":"…"}`: that form is passed
  on without being parsed. Audio, transcripts and instructions are never
  logged or stored.

| Close code | Before it | Meaning |
| --- | --- | --- |
| 1000 | `session.closed`, unless OpenAI never confirmed the close within 15 s | The session ended: the client closed it, or it hit `max_seconds` or a cap, or OpenAI ended it (`reason` says which) |
| 4400 | `phone.error` `field_not_allowed`, `bad_request` or `too_large` | The first frame was refused |
| 4500 | `phone.error` `start_timeout`, `upstream_busy`, `upstream_error` or `upstream_timeout` | The session never started; nothing is charged |
| 4502 | `phone.error` `live_lost` | OpenAI's side was lost mid-call; the client can open a new call here |

The call uses the same meter, ledger and slots as other Live sessions. A
primary WebSocket has no sideband, so usage is read from the call's own
socket. That socket can't be reattached: if it drops, or sends nothing for
45 s, the session is over and is billed to OpenAI's last frame. When the
client drops, the object closes the session and waits for its final usage.
OpenAI sends `session.paused` only on WebRTC, so on a capped call 3 s
without a word in either transcript ends the turn instead, still within
`CAP_GRACE_SECONDS`. A restarted object loses both sockets; its alarm frees
the slot within about 30 s and bills to the last usage report it saved.
Watch for `phone_live_lost`, and for `phone_start_failed`: that session was
requested but never confirmed, so nothing was charged here for it.

`wrangler.toml` leaves out the `PHONE_CALLS` binding and the migration that
creates `PhoneLive`, so an ordinary deploy can still be rolled back and the
route is a 404. `brain/scripts/phone-setup.mjs` adds both when the phone is
switched on. Once that is deployed, Cloudflare won't roll back to a version
from before it: turn `PHONE_LIVE` off or deploy forward instead. The
`billing-test` environment never gets the binding.

## Brain admin interface (KAR-213)

The Remy brain assigns install tiers and revokes installs through
`InstallAdmin`, a named entrypoint ([src/worker.ts](src/worker.ts)). Only
a Worker on this Cloudflare account with a service binding to it can call
its RPC methods or its billing `fetch`. In the brain's wrangler.toml:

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
  | { ok: false; error: "unknown_install" | "unknown_tier" | "unknown_plan" | "bad_request" }
  | { ok: false; status: 409; error: "billing_managed" | "linked_to_account" }
  | { ok: false; status: 503; error: "billing_unavailable" };
type TopupState =
  | (InstallState & { ok: true; topups: number /* this month's */; liveSecondsLimit: number | null /* as /v1/usage reports it */ })
  | { ok: false; error: "unknown_install" | "not_member" | "bad_request" | "wrong_month" | "topup_limit" };

env.KEYS_ADMIN.getInstall(install: InstallRef): Promise<InstallState>;
env.KEYS_ADMIN.linkInstall(install: InstallRef, options: { account: string }): Promise<InstallState>;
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
- **Per account, without billing.** `options.account` is the brain's account id (1 to 200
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
- **Trial without billing (KAR-295).** `setTier(install, "member", "trial", { account })`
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

## Staged billing (KAR-338)

Point staging callers' `KEYS_ADMIN` binding at `jarvis-keys-billing-test`
with `entrypoint = "InstallAdmin"`. Derive the account from the caller's
authenticated session; never forward a browser-supplied account id. The
public Worker doesn't serve these routes:

| Method and path | Request | Response |
| --- | --- | --- |
| `POST /v1/accounts/:account/billing/checkout` | `Idempotency-Key` and `{ plan, interval }` | `{ url }` of the newest open Checkout session |
| `POST /v1/accounts/:account/billing/portal` | `Idempotency-Key` | `{ url }` of the Stripe Customer Portal for that account |
| `GET /v1/accounts/:account/billing` | No body | Version 1 snapshot; new accounts are `free` with `grant: "none"` and `revision: 0` |

The snapshot contains `version`, `account`, `plan`, `interval`, `state`,
`trial_end`, `paid_through`, `cancel_at_period_end`, `grant`,
`grant_source`, `as_of`, and `revision`. The grant is `member` for an
active trial, paid period or the three-day `past_due` grace (`grant_source:
"billing"`). A scheduled cancellation keeps the grant through its paid
period. Timestamps are ISO-8601 or null.
Grace preserves the last paid plan; an unpaid first charge never grants
paid limits. A paid plan, interval and period advance together only on a
settled Stripe invoice with a matching paid recurring line. The grace clock
uses Stripe's first failure for the renewal invoice, not whichever webhook
arrived first. If Stripe's history can't establish that failure, the Worker
keeps only the verified paid period and grants no extra time.
When a Stripe grant ends, the Worker falls back only to an eligible beta
tier captured on the account's first verified Stripe event. A fallback
has `state: "free"`, `grant_source: "beta"`, and `grant: "member"` or
`"developer"`. Otherwise the account is local-only (`grant: "none"`,
`grant_source: "none"`). A fallback member gets the ordinary $3/day and
$40/month caps. The cutoff is `BETA_FALLBACK_UNTIL`; once it passes,
a snapshot has a newer revision even without a webhook.
Use `revision` to order snapshots, even when Stripe event times (`as_of`)
tie or a grant expires without a webhook. Retry 502 and 503 at most three
times with jittered backoff, reusing the same key for the same POST;
don't retry 4xx. A superseded Checkout key cannot expire a newer session.
Checkout sessions expire after 32 minutes. After an ambiguous failure the
Worker checks Stripe for the original session. If it can't find one, it
won't accept a new key until the original session could no longer be paid.

`linkInstall` associates an install with the account without writing its
tier or trial. It is idempotent, returns 409 `linked_to_account` for a
different existing link, and doesn't restore revoked installs. Stripe
Checkout collects a card and offers a seven-day trial only if the account
has never had one. The one-time record starts only when the Stripe
subscription matches a completed Remy Checkout that offered the trial;
another install inherits the existing record and its caps.
`setTier` returns 409 `billing_managed` for member, paid and trial grants
while billing is configured. After the first verified Stripe event, no
`setTier` call can change the managed account or its prior grant, even
if Stripe is later unconfigured. The existing beta path stays available
for accounts that have not been managed and where billing isn't enabled;
top-ups remain binding-only.

The named Wrangler environment is `billing-test`; its DO namespaces are
separate from production. Stripe is disabled unless the environment has
the `BILLING_ACCOUNTS` binding and all of the following:

- **Worker secrets:** `STRIPE_SECRET_KEY` (restricted test key preferred)
  and `STRIPE_WEBHOOK_SECRET` (the staged endpoint's signing secret).
  Keep both in Worker secrets; never include them in vars or command output.
  A restricted key must be able to write Customers, Checkout Sessions and
  Customer Portal sessions, and read Customers, Checkout Sessions,
  Subscriptions, Invoices and Events.
- **Staging vars:** `STRIPE_MODE=test` (in the config), the four distinct
  recurring Prices `STRIPE_PRICE_REMY_MONTH`, `STRIPE_PRICE_REMY_YEAR`,
  `STRIPE_PRICE_PRO_MONTH`, `STRIPE_PRICE_MAX_MONTH`, the
  `STRIPE_PORTAL_CONFIGURATION` id, and the fixed HTTPS return URLs
  `STRIPE_CHECKOUT_SUCCESS_URL`, `STRIPE_CHECKOUT_CANCEL_URL` and
  `STRIPE_PORTAL_RETURN_URL`. Use at-period-end cancellation, enable
  payment-method updates and leave plan switching off in this Portal
  configuration. Managed Payments must be enabled for the sandbox.
- **Optional staging cutoff:** `BETA_FALLBACK_UNTIL`, an ISO date
  (midnight UTC) or UTC timestamp. Unset means no fallback.
- **Optional for billing; required for hosted AI tests:** separate staging
  `ADMIN_TOKEN`, `OPENAI_API_KEY` and `TYPESAFE_API_KEY` secrets. Do not
  reuse production credentials or set up Google billing in staging.

To verify a real beta fallback, stage the Worker without the Stripe
secrets first. The operator uses the existing `KEYS_ADMIN.setTier` to
admit one staged account as a beta member. Only then does the owner add
the Stripe secrets and cutoff. Run checkout and cancel, and verify the
same account returns to its beta caps.

The Stripe test webhook is `POST /v1/stripe/webhook` on the named staging
Worker's HTTPS hostname, with Stripe API version `2025-03-31.basil`. Subscribe
to `customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `customer.subscription.paused`,
`customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`,
`checkout.session.completed`, and `checkout.session.async_payment_succeeded`.
It verifies the signed raw body within 300 seconds, rejects live events,
checks the customer's `remy_account` metadata against the stored mapping,
and re-fetches current subscription state. Stripe can retry 5xx; the ledger
records an event ID atomically with its effect.

Production billing remains unconfigured: the named routes and webhook
return `billing_unavailable` without a staged billing binding. The old
Google checkout and portal routes always return `billing_unavailable`.
A live switch requires a separate reviewed change.

## Configuration

Secrets, set with `wrangler secret put NAME` or in the dashboard. Until all
three are set the public install and hosted AI routes answer 503 `not_configured`.

- `OPENAI_API_KEY`, `TYPESAFE_API_KEY`
- `ADMIN_TOKEN`: a long random string for the admin endpoints
- `GOOGLE_CLIENT_SECRET`: optional. With the `GOOGLE_CLIENT_ID` variable it turns on Google sign-in; without both, the sign-in routes answer 503 `sign_in_unavailable`

Variables (defaults in [src/config.ts](src/config.ts)):

| Name | Default | Meaning |
| --- | --- | --- |
| `PAUSED` | `0` | `1` refuses every `/v1` request |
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
| `RESPONSES_RESERVE_CENTS` | 5 | The minimum Responses hold before applying the service-tier multiplier. The estimate includes input at cache-write rates, capped output tokens and, if offered, web search fees and follow-up passes up to the forwarded `max_tool_calls`. It then settles to reported `usage`. See [Responses reserve](#responses-reserve) |
| `RESPONSES_IN_FLIGHT_PER_INSTALL` / `RESPONSES_IN_FLIGHT_GLOBAL` | 4 / 64 | Responses calls running at once per install (`too_many_in_flight`) and across the service (`service_busy`). A running call renews its slot every 15 seconds. One that was cut off, so its settlement never arrives, frees its slot 75 seconds after the last renewal and keeps its reserve charged. Every `/v1/responses` answer names the install's limits in `X-Remy-Places` and `X-Remy-Per-Minute`, so the Brain keeps calls waiting instead of sending more than fit |
| `OWNER_RESPONSES_IN_FLIGHT` / `OWNER_RESPONSES_PER_MINUTE` | `RESPONSES_IN_FLIGHT_PER_INSTALL` / `RESPONSES_PER_MINUTE` | The same two limits for each of the owner's installs only: those on `developer` that the brain put on no account. Unset, he has everyone's. Once `OWNER_RESPONSES_PER_MINUTE` is set, his installs on one Google account no longer share a minute's calls. His answers name his own in `X-Remy-Places` and `X-Remy-Per-Minute`. The service's in-flight and daily limits still hold for him |
| `OWNER_MONTHLY_CENTS` | none | What the owner's home may spend in a UTC month, metered Live included, before new work is refused with 429 `owner_monthly_limit` until the 1st. It is one total for the home: a removed install's spending stays in it, and spending from before the cap was set, or while a version without it ran, counts too, except on a device someone else has now, or a signed-out one whose past owner jarvis-keys can no longer tell. So if this version is deployed mid-month, or comes back after a rollback to one without it, set the cap from the 1st of the next month, or compare `ownerMonths` first. A day he shared a device with another account counts as his. Work that began under the cap finishes, so a month can end above it: a Live call stays on, and a Responses call whose `X-Remy-Work` (the Brain's name for the question or task) began under the cap runs for up to a day after it began. His Responses answers and refusals say how much is used in `X-Remy-Month-Percent`, of `X-Remy-Month-Limit` cents, holds included; his Mac shows a notice from 80% on, and `ALERT_EMAIL` gets one email at `LIVE_WARN_FRACTION` and one at the cap. Without either owner monthly setting, only `GLOBAL_DAILY_CENTS` limits his spend; `0` refuses all new work. `ownerMonths` in `GET /admin/usage` shows what his months cost |
| `OWNER_MONTHLY_ADMISSION_CENTS` | none | [Check each new owner attempt](#optional-owner-admission-limit) against a separate UTC-month limit in cents |
| `WEB_SEARCH_CALL_CENTS` | 1 | Charged per `web_search_call` in a Responses reply, on top of its tokens (OpenAI's $10 per 1,000 searches) |
| `RESPONSES_CENTS_PER_MTOK` | `{"gpt-6.1-terra":{"input":100,"cachedInput":5,"output":500},"gpt-6.2-sol":{"input":200,"cachedInput":10,"output":1000},"gpt-6-luna":{"input":10,"cachedInput":1,"output":50}}` | Cents per million tokens per model, charged from each response's `usage`: uncached input, `input_tokens_details.cached_tokens` at `cachedInput`, cache writes at 1.25× `input` for 30 minutes and 2.5× for 12 hours (`cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`; `cache_write_tokens` OpenAI doesn't split takes the lifetime the request asked for), and output. A model named here replaces its default and the others keep theirs; every model in `RESPONSES_MODELS` needs a price |
| `JEV_CALL_CENTS` | 0.5 | Charged per Jev call |
| `LIVE_MODEL` | `gpt-live-1.1` | The only GPT-Live model a session uses |
| `PHONE_LIVE` | unset | `on`, set as a secret by `brain/scripts/phone-setup.mjs`, serves phone calls at `GET /v1/live/phone`; anything else answers 404 |
| `MAX_LIVE_BYTES` | 262144 | Largest Live session request (offer, instructions and history), and largest `phone.start` |
| `RESPONSES_MODELS` / `JEV_MODELS` | `gpt-6.1-terra,gpt-6.2-sol,gpt-6-luna` / `jev-latest,jev-1.14.0` | Allowed models, comma-separated |
| `MAX_OUTPUT_TOKENS` | 4000 | Cap on Responses output |
| `LIVE_METERING` | `0` (`1` in wrangler.toml) | `1` meters Live sessions and enforces the monthly tier cap |
| `TIERS` | `{"jarvis":{"liveMinutes":200,"tasks":60,"priceUSD":30},"pro":{"liveMinutes":700,"tasks":300,"priceUSD":100},"trial":{"liveMinutes":60,"tasks":20,"priceUSD":0},"member":{"liveMinutes":200,"tasks":60,"priceUSD":0},"none":{"liveMinutes":0,"tasks":0,"priceUSD":0},"developer":{"liveMinutes":null,"tasks":null,"priceUSD":0}}` | Tiers as JSON; `tasks` is a whole number; `liveMinutes` or `tasks` null is uncapped |
| `DEFAULT_TIER` | `none` | Tier for a signed-in account, or an install, with none set. With `none`, Live minutes come only from the trial, a paid plan, an admin-set tier or a `member`/`developer` tier from the brain |
| `CRASH_BUNDLES` | `com.karanvirkang.jarvis` | App bundle ids crash reports may name, comma-separated |
| `CRASH_REPORTS_PER_DAY` | 20 | Crash reports per install per UTC day |
| `LIVE_WARN_FRACTION` | 0.8 | Reported as `warnAt`, and when the alerts for the day's spend and the owner's month go out |
| `LIVE_ACTIVE_CENTS_PER_MINUTE` | 5 | Price of a billed Live second, per minute (OpenAI's $0.05), charged to the daily spend |
| `CAP_GRACE_SECONDS` | 60 | Longest a capped session runs on without a pause |
| `LIVE_REPORT_GAP_SECONDS` | 60 | Longest expected wait for a session's first usage report; with `CAP_GRACE_SECONDS` it sizes the reserve each metered session holds until then |
| `LIVE_SESSIONS_PER_INSTALL` / `LIVE_SESSIONS_GLOBAL` | 2 / 50 | Metered Live sessions open at once per install, and across all installs |
| `LIVE_SPEAKS_FIRST_PER_DAY` / `LIVE_SPEAKS_FIRST_MAX_SECONDS` | 30 / 120 | `speaks_first` sessions per Mac per UTC day, and how long one runs before its meter closes it |
| `ALERT_FROM` | none (`remy-alerts@gokayakusa.com` in wrangler.toml) | Sender of operator alerts; its domain needs Email Routing |
| `ALERT_EMAIL` (secret) | none | Where alerts go. It must be a verified Email Routing destination address; until it is set and verified, alerts are only logged |

### Optional owner admission limit

`OWNER_MONTHLY_ADMISSION_CENTS` is a separate Worker setting, off when
absent. It takes non-negative whole cents; zero stops every new owner
attempt. It applies only to developers without a Brain account, across
their installs. Each attempt, even a retry or follow-up with the same work
ID, must pass this check **and** the existing limits. It doesn't change
the legacy percentage headers, alerts, Brain pause, payer or plan.

- Only Jev has a fixed Ledger charge. This rule requires an explicit
  positive `JEV_CALL_CENTS` in half-cent increments, not the default or a
  client quote. The Worker holds that price and settles at it or refunds
  the hold. An exact fit passes; excess returns 429 `owner_admission_limit`.
- A missing bound returns 403 `owner_cost_unbounded`. Responses (including
  search and compute) and new Live sessions (including phone) are refused
  even with room left. Their estimates don't establish a maximum.
- UTC-month spend includes holds once and the whole device-day the new
  charge would mark as the owner's. An expired concurrency slot doesn't
  release a debit. Pending Responses block admission until the Ledger
  knows their cost; a recorded excess above the hold counts immediately.
  Ordinary settlements adjust the admission month, not the month of reply.
  Open or unresolved owner Live sessions block admission even across a
  month boundary. For non-owner Live on a shared device, check every
  owner device-day this month from opening (or the unresolved observation)
  through today: a delayed final report can still charge a previous day.
  Existing sessions keep reporting and can still add cost.

This is an admission rule, **not an invoice cap**. It uses the same
historical attribution as `ownerMonths`, with the same gaps after older
versions or rollbacks. It cannot reconstruct missing settlements or
attribution after expiry. It doesn't cover carrier charges, direct
subscriptions, other services or a provider charging a different rate.
It needs a consistent Worker version and configuration; the
[production backport gate](#production-backport-gate-kar-380) still applies.

### Responses reserve

Declare tools in the top-level `tools` list so the gateway can validate
them and estimate search costs before admission. The gateway rejects
inline declarations, tool-search outputs, stored item references, and
[compaction items that can replay tool declarations](https://developers.openai.com/api/docs/guides/compaction#developer-added-tools).
Clients can still replay encrypted reasoning and declare function tools
at the top level.

The hold estimates initial input from request bytes and framing, counts
images by patches and treats files as taking up the entire input window.
For hosted web search it reserves one initial pass plus one follow-up per
allowed call (up to the forwarded `max_tool_calls`, three when omitted).
Each follow-up adds the accumulated search allowance and up to the capped
output budget for earlier generated tokens. Each pass is capped at the
[model's 922,000-token input limit](https://developers.openai.com/api/docs/models/gpt-6.2-sol).
Input is reserved at the applicable cache-write rate (1.25× or 2.5×), with
one shared output budget and the flat fee per allowed search.

Ordinary search keeps the existing 30,000-token allowance per search. A
[single published GPT-5 low-context example](https://community.openai.com/t/chatgpt-5-api-with-all-options-set-to-low-very-high-token-count/1347529/3)
reported about 25,000 total input tokens with the call limited to one
search. That's a sizing reference from an older model, not a measurement of
Sol's search content or a limit. For `search_context_size: "high"` or
`return_token_budget: "unlimited"`, the estimate instead uses 128,000
tokens per search, based on [OpenAI's documented search context window](https://developers.openai.com/api/docs/guides/tools-web-search#limitations).
That window is not a documented cap on returned tokens per call.

For `gpt-6.1-terra`, `gpt-6.2-sol`, and `gpt-6-luna`,
`RESPONSES_CENTS_PER_MTOK` gives the short-context Standard rates.
Above 272,000 input tokens, [OpenAI's long-context
pricing](https://developers.openai.com/api/docs/pricing?context-length=long)
doubles input and cache rates and multiplies output by 1.5 for the entire
request. The hold uses the long-context input rate only for estimated passes
above 272,000 and reserves output at the highest estimated pass rate.
Settlement continues to price the full reported input and output at the
rate determined by OpenAI's reported total input and served tier. The hold
is not an upper bound even if each search stays within its allowance: the
reported total can cross 272,000 even when every individual pass is below
it. If the charge exceeds the hold, the gateway logs
`responses_reserve_overshoot` and books the full amount. After settlement,
new calls are refused if their holds no longer fit the remaining budget.
Calls already admitted can still settle above their holds, so excess can
accumulate across them. Available hold budget and the in-flight limits
(default four per install and 64 globally) constrain how many can be open
at once. KAR-393 tracks a proven reserve bound; KAR-392 tracks concurrent
overshoot exposure.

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

404 means no account has that email yet: sign in first. The owner's Mac
then shows no monthly limit in Settings → Usage.

**3. Sign-in required and `DEFAULT_TIER = "none"` (KAR-213).** Both take
effect at the next approved deployment, so deploy only after step 2 succeeds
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
2. Follow the owner's deploy runbook from the approved billing-free source tree.
3. Confirm the deployed value: `corepack pnpm dlx wrangler@4.165.0 versions view <new version> --json` shows `DEFAULT_TIER` = `none`.
4. `scripts/admin.sh probe-default` → `tier: "none"`, `liveSecondsLimit: 0`, `capped: true`. It registers one throwaway install with a fixed probe device id, so only its first run a day counts against the network, and revokes it.
5. On the owner's Mac, Settings → Usage still shows no limit and a Live conversation still connects. An install without either grant gets `sign_in_required` on hosted calls.
6. Confirm the brain's beta trial still gives 90 Live minutes without Stripe.
7. `scripts/admin.sh usage` looks normal, and `wrangler tail` shows no run of 5xx errors.

Rollback: `corepack pnpm dlx wrangler@4.165.0 rollback <previous version>`.
Sign-in is required in code, not by a variable, so undoing it for good needs a
code change; a rollback alone lasts until the next deployment.

**4. Stripe test mode (KAR-334).** Verify the [staged Worker](#staged-billing-kar-338)
end to end without touching production. A live cutover isn't part of v1.

**Daily caps for the computer-use brain (JARA-79, config D): the owner's call.**
A D task (Terra over the accessibility tree, escalating to Sol with
screenshots) costs about $0.01–0.05, so `INSTALL_DAILY_CENTS = 100` allows
roughly 20–100 tasks per Mac a day and `GLOBAL_DAILY_CENTS = 500` roughly
100–500 across all installs. Both stay as they are until the owner raises them
in wrangler.toml.

## Production backport gate (KAR-380)

Do not deploy from Remy `main`. Backport to the approved billing-free
tree and get the owner's approval. Before an approved cutover, prove
that the old Worker has no in-flight work whose budget attribution
can't be recovered:

1. Freeze admissions using the existing admin pause. Separately freeze
   entitlement writes at their callers: HTTP admin tier/revoke/restore
   and account changes, and the brain's install admin writes, including
   queued jobs and retries. Pause alone does not block all of those writes.
2. While both gates stay closed, use an approved **read-only inspection
   of the old deployment** to verify zero rows in its ledger's
   `live_open` and `in_flight` tables, zero active legacy Live meter
   sessions or alarms, and zero active legacy proxy invocations, including
   Jev and flat-priced Live, which have no entry in `in_flight`. The old
   rows can expire before an invocation or meter ends. Neither a quiet
   traffic log nor `/admin/usage` proves the drain.
3. If any count is nonzero, unknown, or unavailable with approved
   tooling, stop the cutover. Keep the gates closed while draining or
   reconciling from trustworthy records; don't delete accounting rows or
   credit a guessed account. If inspection is unavailable, review and
   validate a read-only inspection path against the legacy tree separately
   before scheduling the rollout. Recheck before switching versions and
   reopen only after the approved verification steps pass.

During a provider outage, the meter retries closure within a bounded
window. With no final provider snapshot, it accounts for usage through
the last observed contact or drop, or uses the existing unattached price
if it never connected. The meter keeps that timestamp when retrying a
ledger call, even across midnight. Retry exhaustion isn't confirmation:
the ledger retains an `unresolved_live` reconciliation record and releases
the finite user hold without charging for the unobserved outage. The
same record preserves a bound session if its slot ages out before the
ledger sees its end. Monitor `live_close_unresolved` and
`live_meter_enrollment_unresolved`; reconcile these records against
verified provider data before treating the liability as cleared.

[OpenAI's GPT-Live guide](https://developers.openai.com/api/docs/guides/live-conversations)
treats a lost transport before `session.closed` as incomplete
finalization. The documented
[HTTP hangup](https://developers.openai.com/api/reference/resources/live/subresources/sessions/methods/hangup/index.md)
is for SIP, not this WebRTC path. No verified WebRTC lifetime or
out-of-band termination guarantee is assumed; include an approved
reconciliation procedure for unknown provider spend in the backport
review.

Monitor `reservation_settlement_unresolved` for ordinary proxy calls. The
ledger keeps any recorded reconciliation and its reservation past normal
expiry. If ledger storage was unavailable even for the reconciliation
write, use the logged reservation ID and known charge before the
reservation ages out. Don't treat an unresolved warning as a second debit.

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
