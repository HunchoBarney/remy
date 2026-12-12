import { siteConfig } from "@/site.config";

const homeImage = {
  path: "/og-image.png",
  alt: "Remy for Mac, with its Home window showing a calendar, to-dos and active jobs.",
};

export const pricingImage = {
  path: "/og-pricing.png",
  alt: "The Remy, Remy Pro and Remy Max plans on the Remy pricing page.",
};

export const SITE_URL = siteConfig.url.replace(/\/+$/, "");

function toCanonicalPath(path: string): string {
  if (!path || path === "/") return "/";

  const normalized = path.startsWith("/") ? path : `/${path}`;
  return normalized.replace(/\/+$/, "");
}

export function toCanonicalUrl(path: string): string {
  return new URL(toCanonicalPath(path), `${SITE_URL}/`).href;
}

export function buildSoftwareApplicationJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": `${toCanonicalUrl("/")}#app`,
    name: siteConfig.name,
    url: toCanonicalUrl("/"),
    description: siteConfig.description,
    image: toCanonicalUrl(homeImage.path),
    applicationCategory: "UtilitiesApplication",
    operatingSystem: [
      `${siteConfig.macOS} or later`,
      "Windows 10 (2004 or later) or Windows 11",
    ],
  };
}

export function buildPricingJsonLd(
  plans: ReadonlyArray<{
    name: string;
    price: { monthly: number };
    yearly?: { total: number };
  }>,
) {
  const url = toCanonicalUrl("/pricing");
  function offer(name: string, price: number, period: "month" | "year") {
    const priceCurrency = "USD";
    return {
      "@type": "Offer",
      name: `${name} (${period === "month" ? "monthly" : "yearly"})`,
      url,
      price,
      priceCurrency,
      priceSpecification: {
        "@type": "UnitPriceSpecification",
        price,
        priceCurrency,
        unitCode: period === "month" ? "MON" : "ANN",
        unitText: period,
      },
    };
  }

  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: `${siteConfig.name} subscription`,
    url,
    image: toCanonicalUrl(pricingImage.path),
    offers: plans.flatMap(({ name, price, yearly }) => [
      offer(name, price.monthly, "month"),
      ...(yearly ? [offer(name, yearly.total, "year")] : []),
    ]),
  };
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
  description: string;
  /** Appended as "Title - Suffix". Defaults to the site name; pass null for none. */
  titleSuffix?: string | null;
  ogType?: "website" | "article";
  image?: { path: string; alt: string };
};

export function buildPageSeo({
  title,
  path,
  description,
  titleSuffix = siteConfig.name,
  ogType = "website",
  image = homeImage,
}: BuildSeoParams) {
  const fullTitle = titleSuffix ? `${title} - ${titleSuffix}` : title;
  const canonicalUrl = toCanonicalUrl(path);
  const socialImageUrl = toCanonicalUrl(image.path);

  return {
    meta: [
      { title: fullTitle },
      { name: "description", content: description },
      { property: "og:site_name", content: siteConfig.name },
      { property: "og:type", content: ogType },
      { property: "og:title", content: fullTitle },
      { property: "og:description", content: description },
      { property: "og:url", content: canonicalUrl },
      { property: "og:image", content: socialImageUrl },
      { property: "og:image:alt", content: image.alt },
      { property: "og:image:type", content: "image/png" },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: fullTitle },
      { name: "twitter:description", content: description },
      { name: "twitter:image", content: socialImageUrl },
      { name: "twitter:image:alt", content: image.alt },
    ],
    links: [{ rel: "canonical", href: canonicalUrl }],
  };
}
