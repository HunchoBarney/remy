# Remy Admin

The owner's dashboard. It shows analytics, people and their Macs, invites, the feedback inbox and an audit log of every change. It is a Cloudflare Worker that serves a React page and a small `/api`. Brain data and actions come from the brain's `/admin` routes, over a service binding.

## Who gets in

- **Cloudflare Access** sits in front of the Worker. Google is its only login method (no email one-time PIN), with instant auth on and a session of an hour or less, and its policy allows only the owner's email and requires Login Methods = Google.
- **The Worker checks the Access token too.** It verifies `Cf-Access-Jwt-Assertion` against the team's signing keys, the issuer and the application's audience tag, and the email must equal `OWNER_EMAIL`. If any of that configuration is missing, nobody gets in. So a request that reaches `workers.dev` around Access gets a 403.
- **Every action is checked against CSRF.** It must be a JSON POST from this origin: Origin must match, and Sec-Fetch-Site must be `same-origin`. A request missing either header is refused. It must also carry `x-csrf-token`, which is an HMAC of the Access session under `CSRF_SECRET`.
- **Every change needs Touch ID.** Issuing or re-issuing a code, revoking, signing out a Mac and Add a Mac all need a WebAuthn assertion with user verification, and so do extra allowance and plan changes. Each assertion is checked for origin, RP ID and sign counter, and grants one use of that action on that target, for that Access session, within five minutes. Read-only pages, marking feedback read and marking crashes seen don't need it. Remy drives the owner's browser, which is already signed in to Access, so CSRF protection can't stop a Remy that has been prompt-injected. It can't produce Touch ID. The approval card says what is approved, with the person, the Mac and the amount, and the grant is bound to a hash of the action's body, so a body swapped after Touch ID is refused. Registering a passkey needs the one-time setup code `PASSKEY_ENROLL` and replaces any passkey there was; without that secret nobody can register one. After that, only the registered passkey signs. Implemented with SimpleWebAuthn, in `worker/passkey.ts`.
- **Every action is audited.** Each one goes into the `AuditLog` Durable Object, whether it succeeded or was refused or failed, with who did it, what it was, the account, and the outcome. Invite codes are never stored or logged. A new code is shown once in the page.
- **No secrets reach the page.** The page never sees a token, an install hash (only the first 12 hex characters, and the Worker resolves those when it revokes an install) or any content apart from feedback text. React escapes the feedback text, and the CSP allows scripts only from this origin.

## Preview (sample data)

`npm run deploy:preview` deploys `remy-admin-preview`, which serves made-up data from `worker/demo.ts`. It has no live data bindings and no secrets. The Worker refuses preview requests if given either `BRAIN` or `RESERVATIONS_DB`.

## Launch reservations

After the site's reservation migration creates `launch_waitlist`, copy the database name and ID from the site's `RESERVATIONS_DB` binding (`remy-reservations`), not its beta-invite `WAITLIST_DB` binding (`remy-waitlist`). Add the following at the top level of the real admin Worker's Wrangler configuration, not under `env.preview`. No new Access policy, secret or Worker route is needed.

```jsonc
"d1_databases": [
  { "binding": "RESERVATIONS_DB", "database_name": "remy-reservations", "database_id": "<site RESERVATIONS_DB database ID>" }
]
```

Without the binding, the card stays hidden and the reservation APIs refuse the request. With it, Overview shows UTC signup days for the last 30 days. Pay-intent and reservation shares are percentages of that day's signups, and fair price is the median of prices supplied. The summary only returns aggregates, never row details.

The owner's CSV download uses the dashboard's same-origin JSON POST and session CSRF check. It reads all signup rows using an explicit field list that excludes the reservation token hash. The attachment is not cached; neither read is added to the dashboard's action audit or logs reservation data. CSV fields are escaped for direct spreadsheet import; import as text if sharing or re-saving the data in a spreadsheet.

## Real deploy (after the owner's OK and the security review)

1. In Zero Trust, go to Access → Applications and add a self-hosted application for the Worker's hostname, with an Allow policy for the owner's email and a Require rule of Login Methods = Google. Make Google the application's only identity provider, turn on instant auth, and set the session duration to 1 hour or less. Copy its audience (AUD) tag and the team domain.
2. The brain must be deployed with its `BrainAdmin` entrypoint first (KAR-269). The binding in `wrangler.jsonc` is the dashboard's only way to `/admin`, so there's no admin token.
3. `openssl rand -base64 32 | wrangler secret put CSRF_SECRET`
4. Add a custom domain for the Worker (a `routes` entry with `custom_domain: true`, set at deploy). `workers_dev` is off, so there is no workers.dev URL. Every reply carries HSTS; also turn on HSTS for the zone.
5. Set `OWNER_EMAIL`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (as vars at deploy, or as secrets), then run `npm run deploy`.
6. `CODE=$(openssl rand -hex 12); echo "$CODE" | wrangler secret put PASSKEY_ENROLL; echo "$CODE"; unset CODE`, then open the dashboard straight away and set up Touch ID on the first change, entering that setup code when asked. A code registers once; after that it's refused. Check that the Audit tab shows exactly one Touch ID registration, run `wrangler secret delete PASSKEY_ENROLL`, and clear the terminal (⌘K).
7. Lost the passkey? Put a new `PASSKEY_ENROLL` the same way, choose "Lost your passkey? Use a setup code" on the Touch ID card (it replaces the old passkey), and delete the secret again.

## Checks

`npm run build` (TypeScript and Vite) and `npm test` (Access, CSRF, audit and the brain client).
