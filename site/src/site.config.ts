/**
 * The one file to edit for identity. Everything below feeds the header,
 * footer, sitemap, page metadata, legal pages and the support address.
 */

/** The domain Remy lives on (Cloudflare zone heyremy.net, bought 2026-11-25).
 * Every email address and legal page follows it. */
export const DOMAIN = "heyremy.net";

/** The legal party named in the privacy policy and terms. There is no
 * company yet, so Remy is operated by its owner in person. */
export const COMPANY = "Karanvir Kang";

/** Canonical URLs, the sitemap and social tags use the domain. */
const servedAt = `https://${DOMAIN}`;
const windowsInstaller = "RemySetup-0.1.2.exe";

export const siteConfig = {
  name: "Remy",
  tagline: "Remy runs your computers for you.",
  description:
    "Remy is a voice assistant available in an invite-only beta on Mac and Windows PCs. The iPhone companion and Fire TV pairing are coming soon.",
  /** No trailing slash. Used for canonical URLs, the sitemap and social tags. */
  url: servedAt,
  domain: DOMAIN,
  company: COMPANY,
  /** The public support inbox (Cloudflare Email Routing forwards it), shown
   * and linked on every page that offers email help. Set it to null and those
   * pages show "Pending: public support inbox" instead. */
  supportEmail: `support@${DOMAIN}` as string | null,
  privacyEmail: `privacy@${DOMAIN}`,
  /** Public Turnstile site key for the waitlist (the secret is a Worker
   * secret). VITE_TURNSTILE_SITE_KEY overrides it. */
  turnstileSiteKey: "0x4AAAAAAGMNt_rJpQ_5t-5Y",
  /** The minimum macOS version, from Info.plist LSMinimumSystemVersion. */
  macOS: "macOS 26 Tahoe",
  /** The beta build. The URL always redirects to the newest DMG in the
   * Sparkle appcast (JARA-102). Set `ready` once it serves a real DMG. */
  download: {
    url: "https://updates.heyremy.net/Remy.dmg",
    ready: false,
  },
  /** The Windows beta installer (REMA-1, path confirmed by JARA-102), from
   * the same bucket as the DMG. Set `ready` once it serves a real build. */
  windowsDownload: {
    url: `https://updates.heyremy.net/windows/${windowsInstaller}`,
    filename: windowsInstaller,
    sha256: "0f50e7c62577bfe49ca0ba0fd09cf4404cf939e333890400a11dea071507f66b",
    // An isolated docs review build offers no downloads.
    ready: import.meta.env?.VITE_DOCS_PREVIEW !== "1",
  },
  /** The site's one call to action, in the header, the hero and the
   * download page. Invites go out from the waitlist. */
  cta: { label: "Join the waitlist", href: "/#waitlist" },
  nav: [
    { label: "Features", href: "/features" },
    { label: "Devices", href: "/devices" },
    { label: "Pricing", href: "/pricing" },
    { label: "FAQ", href: "/faq" },
    { label: "Docs", href: "/docs" },
    { label: "Download", href: "/download" },
  ],
  footer: [
    {
      title: "Product",
      links: [
        { label: "Features", href: "/features" },
        { label: "Devices", href: "/devices" },
        { label: "Pricing", href: "/pricing" },
        { label: "Download", href: "/download" },
        { label: "Join the waitlist", href: "/#waitlist" },
      ],
    },
    {
      title: "Help",
      links: [
        { label: "FAQ", href: "/faq" },
        { label: "Docs", href: "/docs" },
        { label: "What's included", href: "/whats-included" },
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
