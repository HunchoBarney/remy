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
    tagline: "For everyday life on your computer.",
    price: { monthly: remyPrices.remy.monthly, yearly: remyYearlyPrice },
    yearly: {
      total: remyYearlyPrice,
      billed: "Billed yearly",
      badge: "2 months free",
    },
    popular: true,
    features: [
      "At least 60 big jobs a month",
      "Up to 4 things at once",
      "Say \u201cHey Remy\u201d and talk, hands\u2011free",
    ],
  },
  {
    id: "pro",
    name: "Remy Pro",
    tagline: "For people who hand Remy most of their day.",
    price: { monthly: remyPrices.pro.monthly, yearly: remyPrices.pro.monthly },
    features: [
      "At least 300 big jobs a month",
      "Up to 6 things at once",
      "About 4\u00d7 Remy",
      "More room for faster replies while you wait",
    ],
  },
  {
    id: "max",
    name: "Remy Max",
    tagline: "For running Remy all day.",
    price: { monthly: remyPrices.max.monthly, yearly: remyPrices.max.monthly },
    features: [
      "At least 600 big jobs a month",
      "Up to 8 things at once",
      "About 8\u00d7 Remy",
      "The most room for faster replies while you wait",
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
      "A task Remy carries out from start to finish, often across several apps, like sorting your inbox or booking a meeting. The numbers on the cards describe expected usage, not a fixed task cap. Quick questions and short commands use less of your allowance.",
  },
  {
    question: "How do I leave the waitlist?",
    answer: `Open the private leave link you got when you joined. It deletes your entry and any reservation. You can also email ${siteConfig.supportEmail ?? "our support inbox (address pending)"}. If we\u2019ve sent you a launch update, you can use its unsubscribe link to stop those emails. Unsubscribing from email does not by itself delete your waitlist data.`,
  },
  {
    question: "Does my plan change what Remy sees?",
    answer:
      "No. Every plan handles your voice, your screen and your connected apps the same way, as the privacy policy describes.",
  },
  {
    question: "Which devices are in the beta?",
    answer: `Macs with Apple silicon running ${siteConfig.macOS} or later, and supported Windows PCs. iPhone and Fire TV are coming soon.`,
  },
];

export const Route = createFileRoute("/_site/pricing")({
  head: () => ({
    ...buildPageSeo({
      title: "Remy pricing: voice assistant plans",
      titleSuffix: null,
      description:
        "See the upcoming Remy, Remy Pro and Remy Max plans. Requesting a beta invite does not reserve a plan.",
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
        title={["Plans", "and", "pricing"]}
        subtitle="Paid plans aren’t open yet."
        plans={plans}
        cta={{ label: "Request a beta invite", href: "/#waitlist" }}
      />

      <div className="mx-auto max-w-3xl px-5 pb-16 md:px-6 md:pb-24">
        <section className="border-t border-border pt-10">
          <h2 className="text-2xl font-semibold tracking-tight">Every plan</h2>
          <p className="mt-3 text-fg-muted">
            Prices describe the upcoming paid plans. The current beta is free
            for invited Mac and Windows testers. Check{" "}
            <Link to="/devices" className="underline underline-offset-4">
              device availability
            </Link>
            .
          </p>
        </section>

        <section className="mt-12">
          <h2 className="text-2xl font-semibold tracking-tight">
            When paid plans open
          </h2>
          <p className="mt-3 text-fg-muted">
            Paid plans aren&rsquo;t available yet. Any trial or subscription
            will require a separate signup. We&rsquo;ll show you the price,
            trial and cancellation terms before you decide. Joining the waitlist
            or reserving a spot does not take a card, start a trial or charge
            you.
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
