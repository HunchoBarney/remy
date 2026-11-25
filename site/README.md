# Remy website

The public site for Remy: the landing page, features, FAQ, download, invite requests, support and the draft legal pages (privacy, terms, acceptable use). It's TanStack Start on Cloudflare Workers (free tier), adapted from [every-app/modern-website-template](https://github.com/every-app/modern-website-template) (MIT, see TEMPLATE-LICENSE). It moved here from the old Jarvis repository (website/ on jara-62-site at 1e7256aa).

Live: https://remy-website.gokayakusa.workers.dev until the domain is bought.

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

- **Identity**: `src/site.config.ts` holds `DOMAIN` (support@ and the legal pages follow it), `COMPANY` (the legal party, `[Company]` until one exists), the served URL, nav, the Turnstile site key and the download link. When the domain is bought: set `servedAt` to it, update `public/robots.txt`, add the domain in Cloudflare, uncomment `routes` in `wrangler.jsonc`, add it to the Turnstile widget's hostnames, and route support@ with Cloudflare Email Routing.
- **Download**: `siteConfig.download`. The URL always redirects to the newest DMG in the Sparkle appcast (the release pipeline owns it). Set `ready: true` once it serves a real DMG.
- **Copy**: pages in `src/routes/`, the demo list on the landing page in `src/routes/index.tsx`, the examples and FAQ in `src/lib/content.ts`, and the legal pages in `content/legal/*.mdx`, which use `<Company />`, `<SupportEmail />` and `<Domain />` so the placeholders stay in one file. The legal pages are drafts that need a lawyer's review: each page says so, and each file opens with an MDX comment listing what to confirm.
- **Media**: `public/media/`. Product imagery must be real renders or recordings of Remy. A demo's `clip` takes a real recording made with test accounts; until it has one, its window says the recording is in progress.
- **Invite requests**: `src/routes/api/waitlist.ts` writes to the D1 database `remy-waitlist` (schema in `migrations/`), behind a same-origin JSON check, a 5-per-minute per-IP limit and Turnstile. It stores the email, time, source page and consent version, never the IP.
- **Security headers**: `src/lib/security-headers.ts` holds HSTS, Referrer-Policy, nosniff, Permissions-Policy and the CSP (same-origin scripts, each page's inline hydration hash, and Turnstile). Prerendered pages get them from `dist/client/_headers`, which `scripts/write-headers.mjs` writes after `vite build`; Worker responses get them from `src/server.ts`. A new third-party script or frame needs its origin added to the CSP.

## Secrets and data

- `TURNSTILE_SECRET_KEY` is a Worker secret (`pnpm wrangler secret put TURNSTILE_SECRET_KEY`). Without it the Worker refuses invite requests. Never commit it.
- Read the list: `pnpm wrangler d1 execute remy-waitlist --remote --command "SELECT email, created_at FROM waitlist ORDER BY created_at"`. Remove someone: `… --command "DELETE FROM waitlist WHERE email = 'x@example.com'"`.

## Rules

- Mac-only wording, and Remy everywhere.
- Free tier only. Ask before any paid plan or service.
- No external fonts or scripts on load (Turnstile loads on the first focus of the email field), every image sized, and video only after the first interaction and never under Reduce Motion.
