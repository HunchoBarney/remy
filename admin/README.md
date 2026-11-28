# Remy Admin

The owner's dashboard. It shows analytics, people and their Macs, invites, the feedback inbox and an audit log of every action. It is a Cloudflare Worker that serves a React page and a small `/api`. Its data and actions come from the brain's `/admin` routes, over a service binding.

## Who gets in

- **Cloudflare Access** sits in front of the Worker. Its policy requires the Google identity provider, not the email one-time PIN, and allows only the owner's email.
- **The Worker checks the Access token too.** It verifies `Cf-Access-Jwt-Assertion` against the team's signing keys, the issuer and the application's audience tag, and the email must equal `OWNER_EMAIL`. If any of that configuration is missing, nobody gets in. So a request that reaches `workers.dev` around Access gets a 403.
- **Every action is checked against CSRF.** It must be a JSON POST from this origin: Origin must match, and Sec-Fetch-Site must be `same-origin`. A request missing either header is refused. It must also carry `x-csrf-token`, which is an HMAC of the Access session under `CSRF_SECRET`.
- **Every change needs Touch ID.** Issuing or re-issuing a code, revoking, signing out a Mac and Add a Mac all need a WebAuthn assertion with user verification from the last two minutes. Read-only pages don't. Remy drives the owner's browser, which is already signed in to Access, so CSRF protection can't stop a Remy that has been prompt-injected. It can't produce Touch ID. The first passkey can be registered only while none is stored. After that, only that passkey signs. Register it right after the first deploy. Implemented with SimpleWebAuthn, in `worker/passkey.ts`.
- **Every action is audited.** Each one goes into the `AuditLog` Durable Object, whether it succeeded or was refused or failed, with who did it, what it was, the account, and the outcome. Invite codes are never stored or logged. A new code is shown once in the page.
- **No secrets reach the page.** The page never sees a token, an install hash (only the first 12 hex characters, and the Worker resolves those when it revokes an install) or any content apart from feedback text. React escapes the feedback text, and the CSP allows scripts only from this origin.

## Preview (sample data)

`npm run deploy:preview` deploys `remy-admin-preview`, which serves made-up data from `worker/demo.ts`. It has no brain binding and no secrets. The Worker refuses to start if it's given a brain binding or an admin token while in preview mode.

## Real deploy (after the owner's OK and the security review)

1. In Zero Trust, go to Access → Applications and add a self-hosted application for the Worker's hostname, with an Allow policy for the owner's email that requires the Google login method. Copy its audience (AUD) tag and the team domain.
2. `wrangler secret put ADMIN_TOKEN`: the brain's admin token, piped from the Keychain (`security find-generic-password -s remy-admin-token -w`). Never paste it.
3. `openssl rand -base64 32 | wrangler secret put CSRF_SECRET`
4. Set `OWNER_EMAIL`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (as vars at deploy, or as secrets), then run `npm run deploy`.
5. Open the dashboard straight away and set up Touch ID on the first change. Check that the Audit tab shows exactly one Touch ID registration.

## Checks

`npm run build` (TypeScript and Vite) and `npm test` (Access, CSRF, audit and the brain client).
