# Remy website

The public site for Remy: the landing page, features, FAQ, download, invite requests, support and the draft legal pages (privacy, terms, acceptable use). It's TanStack Start on Cloudflare Workers (free tier), adapted from [every-app/modern-website-template](https://github.com/every-app/modern-website-template) (MIT, see TEMPLATE-LICENSE). It moved here from the old Jarvis repository (website/ on jara-62-site at 1e7256aa).

Live: https://heyremy.net once this deploys (the Worker also answers at https://remy-website.gokayakusa.workers.dev).

## Commands

Run from this folder with Node 22+ and pnpm through Corepack (`corepack pnpm …`).

| Command                                                | Does                                                                                                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                             | Dev server on http://localhost:3000 with Turnstile's test key. Run `pnpm wrangler d1 migrations apply remy-waitlist --local` once first. |
| `pnpm check`                                           | Content types, Worker binding types, `tsc`, Prettier.                                                                                    |
| `pnpm build`                                           | Prerenders every page to `dist/client` and writes the sitemap.                                                                           |
| `pnpm format`                                          | Prettier, write mode.                                                                                                                    |
| `pnpm run deploy`                                      | Build, then `wrangler deploy` as the `remy-website` Worker.                                                                              |
| `pnpm wrangler versions upload --preview-alias <name>` | A preview at `<name>-remy-website.gokayakusa.workers.dev` without touching the live site.                                                |

## Where things live

- **Identity**: `src/site.config.ts` holds `DOMAIN` (support@ and the legal pages follow it), `COMPANY` (the legal party, `[Company]` until one exists), the served URL, nav, the Turnstile site key and the download link. The domain is heyremy.net: `routes` in `wrangler.jsonc` attach it on deploy, the Turnstile widget must list it, and support@ needs Cloudflare Email Routing with a verified destination.
- **Download**: `siteConfig.download`. The URL always redirects to the newest DMG in the Sparkle appcast (the release pipeline owns it). Set `ready: true` once it serves a real DMG.
- **Copy**: pages in `src/routes/`, the demo list on the landing page in `src/routes/index.tsx`, the examples and FAQ in `src/lib/content.ts`, and the legal pages in `content/legal/*.mdx`, which use `<Company />`, `<SupportEmail />` and `<Domain />` so the placeholders stay in one file. The legal pages are drafts that need a lawyer's review: each page says so, and each file opens with an MDX comment listing what to confirm.
- **Media**: `public/media/`. Product imagery must be real renders or recordings of Remy. A demo's `clip` takes a real recording made with test accounts; until it has one, its window says the recording is in progress.
- **Invite requests**: `src/routes/api/waitlist.ts` writes to the D1 database `remy-waitlist` (schema in `migrations/`), behind a same-origin JSON check, a 5-per-minute per-IP limit and Turnstile. It stores the email, time, source page and consent version, never the IP.
- **Security headers**: `src/lib/security-headers.ts` holds HSTS, Referrer-Policy, nosniff, Permissions-Policy and the CSP (same-origin scripts, each page's inline hydration hash, and Turnstile). Prerendered pages get them from `dist/client/_headers`, which `scripts/write-headers.mjs` writes after `vite build`; Worker responses get them from `src/server.ts`. A new third-party script or frame needs its origin added to the CSP.

## Secrets and data

- `TURNSTILE_SECRET_KEY` is a Worker secret (`pnpm wrangler secret put TURNSTILE_SECRET_KEY`). Without it the Worker refuses invite requests. Never commit it.
- Read the list: `pnpm wrangler d1 execute remy-waitlist --remote --command "SELECT email, created_at FROM waitlist ORDER BY created_at"`. Remove someone: `… --command "DELETE FROM waitlist WHERE email = 'x@example.com'"`.

## Private billing preview (KAR-334)

The billing page is not part of the public waitlist or pricing flow. Both
`/billing` and `/api/staging-billing` return 404 with the default config.
Do not enable billing on `remy-website`, use its preview aliases, or attach a
custom domain or zone route. This code does not provision or deploy a preview.

Before enabling it, confirm a separate Worker name, its exact preview origin,
and the Cloudflare Access tester policy with the Captain. Configure
[Worker-level Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)
for **all traffic** on that separate Worker and allow only named testers. If
the Worker needs to exist before the Access policy can be attached, provision
it with both `workers_dev` and `preview_urls` off. Verify that signed-out
requests cannot reach the page or API on any URL before sharing the preview.

Use a standalone, untracked config at the site root and pass its path as
`CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH` for an isolated build. Do not inherit
`wrangler.jsonc`. Copy only its compatibility settings, entry point and asset
configuration. Use the assigned name, no custom routes, `workers_dev: false`
and `preview_urls: true` only after Access is in place. Set
`assets.run_worker_first` to `["/billing", "/api/staging-billing"]` and
`observability.enabled` to `false`. Do not add waitlist D1, rate limit,
Turnstile secrets, any production bindings, or remote local-dev bindings.
Add only these billing settings:

```json
{
  "vars": { "STAGING_BILLING": "stripe-test" },
  "services": [
    {
      "binding": "BILLING_BRAIN",
      "service": "remy-brain-staging",
      "entrypoint": "BillingSite"
    }
  ]
}
```

Build in a dedicated checkout: the Vite plugin uses the selected config to
generate the artifact config. Inspect that artifact before any separately
authorized upload to make sure it names the isolated Worker and has no routes
or production resources. The default public build and config must stay
unchanged by preview setup.

Testers should sign into Access on the bare preview origin first, without a
handoff. Then open a fresh `/billing#<base64url-token>` from authenticated Remy
Home on the same preview origin. The handoff uses an unpadded base64url code
(22–128 characters); expiry and atomic single use belong to the staging
brain. The browser removes the fragment before router hydration and drops the
in-memory code when it starts one request. Do not paste or record a live link,
log billing request bodies, or use the URL query for any billing data.

The same-origin API sends only the code and requested action/offer to
`https://billing.internal/session` over the binding. It accepts a valid hosted
Stripe URL on 200, translates 410 to expired/used, and allows only
`already_subscribed` from a Checkout 409. That conflict asks the tester to
open a fresh Home link and choose Manage or cancel plan. Other upstream
failure details stay private. Do not add analytics, tag managers, or other
third-party scripts to the billing page or preview. Test with the fake binding using
`node --experimental-strip-types --test tests/staging-billing.test.mjs`. No
live charge or Stripe credentials are needed for these tests.

## Rules

- Mac-only wording, and Remy everywhere.
- Free tier only. Ask before any paid plan or service.
- No external fonts or scripts on load (Turnstile loads on the first focus of the email field), every image sized, and video only after the first interaction and never under Reduce Motion.
