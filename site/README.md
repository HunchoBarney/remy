# Remy website

The public site for Remy: the landing page, features, FAQ, download, invite requests, support and the draft legal pages (privacy, terms, acceptable use). It's TanStack Start on Cloudflare Workers (free tier), adapted from [every-app/modern-website-template](https://github.com/every-app/modern-website-template) (MIT, see TEMPLATE-LICENSE). It moved here from the old Jarvis repository (website/ on jara-62-site at 1e7256aa).

Live: https://heyremy.net once this deploys (the Worker also answers at https://remy-website.gokayakusa.workers.dev).

## Commands

Run from this folder with Node 22+ and pnpm through Corepack (`corepack pnpm …`).

| Command                                  | Does                                                                                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                               | Dev server on http://localhost:3000 with Turnstile's test key. Run `pnpm wrangler d1 migrations apply remy-waitlist --local` once first.                                                                 |
| `pnpm check`                             | Content types, Worker binding types, `tsc`, Prettier.                                                                                                                                                    |
| `pnpm build`                             | Prerenders every page to `dist/client` and writes the sitemap.                                                                                                                                           |
| `pnpm format`                            | Prettier, write mode.                                                                                                                                                                                    |
| `pnpm run deploy`                        | Build, then `wrangler deploy` as the `remy-website` Worker.                                                                                                                                              |
| `node scripts/upload-preview.mjs <name>` | After `pnpm build`, a preview at `<name>-remy-website.gokayakusa.workers.dev` without touching the live site. Its forms write to the test databases remy-waitlist-preview and remy-reservations-preview. |

## Where things live

- **Identity**: `src/site.config.ts` holds `DOMAIN` (support@ and the legal pages follow it), `COMPANY` (the legal party, `[Company]` until one exists), the served URL, nav, the Turnstile site key and the download link. The domain is heyremy.net: `routes` in `wrangler.jsonc` attach it on deploy, the Turnstile widget must list it, and support@ needs Cloudflare Email Routing with a verified destination.
- **Download**: `siteConfig.download`. The URL always redirects to the newest DMG in the Sparkle appcast (the release pipeline owns it). Set `ready: true` once it serves a real DMG.
- **Copy**: pages in `src/routes/`, the demo list on the landing page in `src/routes/index.tsx`, the examples and FAQ in `src/lib/content.ts`, and the legal pages in `content/legal/*.mdx`, which use `<Company />`, `<SupportEmail />` and `<Domain />` so the placeholders stay in one file. The legal pages are drafts that need a lawyer's review: each page says so, and each file opens with an MDX comment listing what to confirm.
- **Media**: `public/media/`. Product imagery must be real renders or recordings of Remy. A demo's `clip` takes a real recording made with test accounts; until it has one, its window says the recording is in progress.
- **Invite requests**: `src/routes/api/waitlist.ts` uses the beta D1 database `remy-waitlist` (`migrations/`), same-origin JSON, a per-IP limiter and Turnstile. Only the email, time, source page, consent version and a hash for private withdrawal are stored. No pricing answer, campaign fields, launch enrollment or message. A normal build needs the beta binding, rate limiter, Turnstile configuration and `0003_beta_leave.sql` before release. The migration adds a nullable hash; it does not enroll or modify old signups. `VITE_DOCS_PREVIEW=1` keeps the Home form simulated.
- **Beta withdrawal**: `/leave#beta.…` asks for explicit confirmation before posting to `/api/beta-leave`. Neither signup nor withdrawal discloses whether someone previously requested an invite. Only a new row stores the returned link’s hash. A duplicate never replaces an earlier link or grants control of an existing row. Use the original link or support for those entries; old rows without a link require support. Unprefixed `/leave` links still use the separate reservation service.
- **Local checks**: `node --test tests/*.test.mjs` uses disposable in-memory databases. Against `pnpm build` and `pnpm preview --host 127.0.0.1 --port 4446`, run `node tests/beta-invite.mjs http://127.0.0.1:4446 /absolute/path/to/node_modules/playwright` (Chrome and WebKit). Turnstile and all writes are intercepted. `tests/site-motion.mjs` takes the same arguments.
- **Security headers**: `src/lib/security-headers.ts` holds HSTS, Referrer-Policy, nosniff, Permissions-Policy and the CSP (same-origin scripts, each page's inline hydration hash, and Turnstile). Prerendered pages get them from `dist/client/_headers`, which `scripts/write-headers.mjs` writes after `vite build`; Worker responses get them from `src/server.ts`. A new third-party script or frame needs its origin added to the CSP.

## Gallery product shots

The Mac gallery export is the source of the homepage and default social card. Use the actual `nodes/mac/Home` bundle with its fixture bridge, never a redrawn window or owner data. `product-shots.json` pins the full app revision, source PNGs and generated files. The site build checks the published files against that manifest. The hero swaps between light and dark Home to match the visitor’s system; it doesn't change the page's light palette.

1. Get the gallery owner's `home-light.png`, `home-dark.png` and capture recipe for the merged app revision. The first export is JARA-195's `renders/JARA-195/home-main-433dd2a/` in the Captain drive: build `nodes/mac/Home` at the pinned revision, load its mock bridge in standalone Chrome, and capture the window (1200×900 viewport, 2× scale, using the Home theme control). Reuse the pinned PNGs for a byte-identical input rather than recapturing the date-sensitive fixtures.
2. If advancing the pin, update the revision, input hashes and dimensions. Check the Home cursor regions in `src/components/remy/agent-cursors.tsx` against the new layout.
3. From `site/`, run `python -m pip install Pillow==12.2.0`, install `puppeteer-core@24.43.1` in a scratch directory (`npm install --prefix <scratch> puppeteer-core@24.43.1`), then run `python scripts/sync-product-shots.py <gallery-export> --chrome <chrome-executable> --puppeteer-core <scratch>/node_modules/puppeteer-core`. This verifies the source files, generates both responsive WebP sets and replaces the Home share card, and records their hashes. Remove the superseded versioned WebPs and run `pnpm build`. Pass along light/dark proof from the held preview.

### Pending captures

- **Settings (KAR-351 slice 4):** Once merged, capture the real Home bundle’s Settings → General (light/dark) and use the fixture Plan and usage state if a plan screenshot is needed. Use the merged SHA and input hashes. There is no Settings image on the site today; place an approved Settings image with the relevant feature or help copy, not in the Home hero. Do not reuse the design-only prototype.
- **Menu bar (KAR-349):** After the AppKit menu merges, have the gallery and menu owners capture native light/dark menu states and a real state-change recording, with fixture accounts. Add the stills and recordings to the `/features` menu section together, including the Reduce Motion stills/variants. Keep static-first and verify the copy matches the new menu; the web stand-in is not source evidence.

## Secrets and data

- `TURNSTILE_SECRET_KEY` is a Worker secret (`pnpm wrangler secret put TURNSTILE_SECRET_KEY`). Without it the Worker refuses invite requests. Never commit it.
- Read the list: `pnpm wrangler d1 execute remy-waitlist --remote --command "SELECT email, created_at FROM waitlist ORDER BY created_at"`. Remove someone: `… --command "DELETE FROM waitlist WHERE email = 'x@example.com'"`.

## Unlisted billing preview (KAR-334)

The billing page is not part of the public waitlist or pricing flow. With the
default config, `/billing` temporarily redirects to `/pricing` (HTTP 307) and
`/api/staging-billing` still returns 404.
Do not enable billing on `remy-website`, use its preview aliases, or attach a
custom domain or zone route. This code does not provision or deploy a preview.

Use a versioned workers.dev preview on a separate Worker. No public page
links to it. The preview is unlisted and marked noindex, not an access
boundary. The staging brain allows only the owner's staging test account
and the demo account to start a Stripe session. Knowing the URL is not
enough; a session requires a fresh handoff from one of those accounts.

Use a standalone, untracked config at the site root and pass its path as
`CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH` for an isolated build. Do not inherit
`wrangler.jsonc`. Copy only its compatibility settings, entry point and asset
configuration. Use the isolated name, no custom routes, `workers_dev: false`
and `preview_urls: true`. Set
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

Build in a dedicated checkout. The Vite plugin uses the selected config to
generate the artifact config, and `STAGING_BILLING: "stripe-test"` marks
static and dynamic responses `X-Robots-Tag: noindex, nofollow`. Inspect the artifact before
`wrangler versions upload --preview-alias gate4` to make sure it names the
isolated Worker and has no routes or production resources. Do not activate
the version. Use the exact preview URL Wrangler returns for the staging
brain's `BILLING_SITE_URL`, with `/billing` appended.

Testers open a fresh `/billing#<base64url-token>` from authenticated Remy Home
on the preview origin. The handoff uses an unpadded base64url code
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
`node --experimental-strip-types --test tests/*.test.mjs`. No
live charge or Stripe credentials are needed for these tests.

## Rules

- Mac-only wording, and Remy everywhere.
- Free tier only. Ask before any paid plan or service.
- No external fonts or scripts on load (Turnstile loads on the first focus of the email field), every image sized, and video only after the first interaction and never under Reduce Motion.
