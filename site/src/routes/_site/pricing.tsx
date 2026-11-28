import { createFileRoute, Link } from "@tanstack/react-router";
import { OdometerPricing, type Plan } from "@/components/blocx/OdometerPricing";
import { remyPrices } from "@/lib/pricing";
import {
  buildFaqJsonLd,
  buildPageSeo,
  buildPricingJsonLd,
  jsonLdScripts,
  pricingImage,
} from "@/lib/seo";
import { siteConfig } from "@/site.config";

const remyYearlyPrice = remyPrices.remy.annual;
const plans: Array<Plan & { yearly?: { total: number } }> = [
  {
    id: "remy",
    name: "Remy",
    tagline: "For everyday life on your Mac.",
    price: { monthly: remyPrices.remy.monthly, yearly: remyYearlyPrice / 12 },
    yearly: {
      total: remyYearlyPrice,
      billed: `Billed $${remyYearlyPrice} yearly`,
      badge: "2 months free",
    },
    popular: true,
    features: [
      "Say \u201cHey Remy\u201d and talk, hands\u2011free",
      "Real work on your Mac: at least 60 big jobs a month",
      "Up to 4 things at once",
    ],
  },
  {
    id: "pro",
    name: "Remy Pro",
    tagline: "For people who hand Remy most of their day.",
    price: { monthly: remyPrices.pro.monthly, yearly: remyPrices.pro.monthly },
    features: [
      "About 4\u00d7 Remy",
      "At least 300 big jobs a month",
      "Up to 6 at once",
      "Faster replies when you\u2019re waiting",
    ],
  },
  {
    id: "max",
    name: "Remy Max",
    tagline: "For running Remy all day.",
    price: { monthly: remyPrices.max.monthly, yearly: remyPrices.max.monthly },
    features: [
      "About 8\u00d7 Remy",
      "At least 600 big jobs a month",
      "Up to 8 at once",
      "The fastest replies",
    ],
  },
];

const faqs = [
  {
    question: "What if I use Remy a lot?",
    answer:
      "You won\u2019t have to think about it. If you get close to your plan\u2019s monthly allowance, Remy tells you once. If you reach it, Remy keeps answering and handling quick things, and you can add more for the month or move up a plan. We never charge you extra without asking.",
  },
  {
    question: "What\u2019s a big job?",
    answer:
      "A task Remy carries out on your Mac from start to finish, often across several apps, like sorting your inbox or booking a meeting. Every month, each plan covers at least the number of big jobs it lists. Quick questions and short commands take far less.",
  },
  {
    question: "How do I cancel?",
    answer:
      "In Remy\u2019s Settings, in two clicks, at any time. Cancel during your 7-day trial and you\u2019re never charged.",
  },
  {
    question: "Does my plan change what Remy sees?",
    answer:
      "No. Every plan handles your voice, your screen and your connected apps the same way, as the privacy policy describes.",
  },
  {
    question: "Which Macs does Remy work on?",
    answer: `Macs running ${siteConfig.macOS} or later.`,
  },
];

export const Route = createFileRoute("/_site/pricing")({
  head: () => ({
    ...buildPageSeo({
      title: "Pricing",
      description:
        "Remy is $30 a month, or $300 a year. Remy Pro is about 4\u00d7 Remy for $100 a month, and Remy Max about 8\u00d7 for $200. Try it free for 7 days.",
      path: "/pricing",
      image: pricingImage,
    }),
    scripts: jsonLdScripts(buildPricingJsonLd(plans), buildFaqJsonLd(faqs)),
  }),
  component: Pricing,
});

function Pricing() {
  return (
    <>
      <OdometerPricing
        title={["Say", "it.", "Remy", "does", "it."]}
        subtitle="Try Remy free for 7 days."
        plans={plans}
        cta={{ label: "Start free trial", href: "/download" }}
      />

      <div className="mx-auto max-w-3xl px-5 pb-16 md:px-6 md:pb-24">
        <section className="border-t border-border pt-10">
          <h2 className="text-2xl font-semibold tracking-tight">Every plan</h2>
          <p className="mt-3 text-fg-muted">
            Asks before it sends, deletes or buys anything. Works on Macs with{" "}
            {siteConfig.macOS}.
          </p>
        </section>

        <section className="mt-12">
          <h2 className="text-2xl font-semibold tracking-tight">
            Free for 7 days
          </h2>
          <p className="mt-3 text-fg-muted">
            We ask for a card so nothing stops if you stay. We&rsquo;ll email
            you 2 days before your trial ends, and you can cancel in Settings in
            two clicks. The trial works the same on every plan; the plan you
            pick starts on day 8.
          </p>
        </section>

        <section className="mt-12">
          <h2 className="text-2xl font-semibold tracking-tight">Questions</h2>
          <div className="mt-4 divide-y divide-border border-y border-border">
            {faqs.map((faq) => (
              <details key={faq.question} className="group py-1">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-6 py-5 text-lg font-medium [&::-webkit-details-marker]:hidden">
                  {faq.question}
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 14 14"
                    aria-hidden="true"
                    className="shrink-0 text-fg-muted transition-transform duration-200 ease-out group-open:rotate-45 motion-reduce:transition-none"
                  >
                    <path
                      d="M7 1.5v11M1.5 7h11"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                </summary>
                <p className="pb-6 text-fg-muted">{faq.answer}</p>
              </details>
            ))}
          </div>
        </section>

        <p className="mt-10 text-sm text-fg-muted">
          Prices in US dollars. Tax may apply.{" "}
          <Link
            to="/whats-included"
            className="text-fg underline underline-offset-4"
          >
            What&rsquo;s included in each plan
          </Link>
        </p>
      </div>
    </>
  );
}
