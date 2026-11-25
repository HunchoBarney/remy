/**
 * The one file to edit for identity. Everything below feeds the header,
 * footer, sitemap, page metadata, legal pages and the support address.
 */

/**
 * The domain Remy will live on. Not registered yet: the candidates are
 * remyvoice.com and remyformac.com. Change it here and every email address
 * and legal page follows. The site itself is served from `servedAt` until the
 * domain is attached in wrangler.jsonc.
 */
export const DOMAIN = "remyvoice.com";

/** The legal party named in the privacy policy and terms. Not chosen yet;
 * the placeholder is deliberate. The brand everywhere else is Remy. */
export const COMPANY = "[Company]";

/** Where the site is reachable today. Switch to `https://${DOMAIN}` once the
 * domain is attached, and update public/robots.txt to match. */
const servedAt = "https://remy-website.gokayakusa.workers.dev";

export const siteConfig = {
  name: "Remy",
  tagline: "Say it. Remy does it.",
  description:
    "Say “Hey Remy” and your Mac does the work, and Remy keeps track of what’s due, what you’re waiting on and what you promised, so nothing slips.",
  /** No trailing slash. Used for canonical URLs, the sitemap and social tags. */
  url: servedAt,
  domain: DOMAIN,
  company: COMPANY,
  supportEmail: `support@${DOMAIN}`,
  privacyEmail: `privacy@${DOMAIN}`,
  /** Public Turnstile site key for the waitlist (the secret is a Worker
   * secret). VITE_TURNSTILE_SITE_KEY overrides it. */
  turnstileSiteKey: "0x4AAAAAAGMNt_rJpQ_5t-5Y",
  /** The minimum macOS version, from Info.plist LSMinimumSystemVersion. */
  macOS: "macOS 26 Tahoe",
  /** The beta build. The URL always redirects to the newest DMG in the
   * Sparkle appcast (JARA-102). Set `ready` once it serves a real DMG. */
  download: {
    url: "https://remy-updates.pages.dev/Remy.dmg",
    ready: false,
  },
  nav: [
    { label: "Features", href: "/features" },
    { label: "FAQ", href: "/faq" },
    { label: "Support", href: "/support" },
  ],
  footer: [
    {
      title: "Remy",
      links: [
        { label: "Features", href: "/features" },
        { label: "Download", href: "/download" },
      ],
    },
    {
      title: "Help",
      links: [
        { label: "FAQ", href: "/faq" },
        { label: "Support", href: "/support" },
      ],
    },
    {
      title: "Legal",
      links: [
        { label: "Privacy", href: "/privacy" },
        { label: "Terms", href: "/terms" },
        { label: "Acceptable use", href: "/acceptable-use" },
      ],
    },
  ],
} as const;
