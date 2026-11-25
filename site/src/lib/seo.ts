import { siteConfig } from "@/site.config";

const SOCIAL_IMAGE_PATH = "/og-image.png";

export const SITE_URL = siteConfig.url.replace(/\/+$/, "");

function toCanonicalPath(path: string): string {
  if (!path || path === "/") return "/";

  const normalized = path.startsWith("/") ? path : `/${path}`;
  return normalized.replace(/\/+$/, "");
}

export function toCanonicalUrl(path: string): string {
  return new URL(toCanonicalPath(path), `${SITE_URL}/`).href;
}

export function buildFaqJsonLd(
  faqs: ReadonlyArray<{ question: string; answer: string }>,
) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: { "@type": "Answer", text: faq.answer },
    })),
  };
}

/**
 * Structured data for a route's `head()`. TanStack Router renders the `scripts`
 * array into <head> during SSR, so the JSON-LD ships inside the HTML itself and
 * costs the page no client JavaScript.
 */
export function jsonLdScripts(...blocks: Array<object>) {
  return blocks.map((block) => ({
    type: "application/ld+json",
    // A "<" inside the data would otherwise let content close this script tag.
    children: JSON.stringify(block).replace(/</g, "\\u003c"),
  }));
}

type BuildSeoParams = {
  title: string;
  path: string;
  description?: string;
  /** Appended as "Title - Suffix". Defaults to the site name; pass null for none. */
  titleSuffix?: string | null;
  ogType?: "website" | "article";
  imageAlt?: string;
};

export function buildPageSeo({
  title,
  path,
  description,
  titleSuffix = siteConfig.name,
  ogType = "website",
  imageAlt = `${siteConfig.name} preview`,
}: BuildSeoParams) {
  const fullTitle = titleSuffix ? `${title} - ${titleSuffix}` : title;
  const canonicalUrl = toCanonicalUrl(path);
  const socialImageUrl = toCanonicalUrl(SOCIAL_IMAGE_PATH);

  return {
    meta: [
      { title: fullTitle },
      ...(description ? [{ name: "description", content: description }] : []),
      { property: "og:site_name", content: siteConfig.name },
      { property: "og:type", content: ogType },
      { property: "og:title", content: fullTitle },
      ...(description
        ? [{ property: "og:description", content: description }]
        : []),
      { property: "og:url", content: canonicalUrl },
      { property: "og:image", content: socialImageUrl },
      { property: "og:image:alt", content: imageAlt },
      { property: "og:image:type", content: "image/png" },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: fullTitle },
      ...(description
        ? [{ name: "twitter:description", content: description }]
        : []),
      { name: "twitter:image", content: socialImageUrl },
      { name: "twitter:image:alt", content: imageAlt },
    ],
    links: [{ rel: "canonical", href: canonicalUrl }],
  };
}
