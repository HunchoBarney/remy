import { createFileRoute, Link } from "@tanstack/react-router";
import { faqs } from "@/lib/content";
import { buildFaqJsonLd, buildPageSeo, jsonLdScripts } from "@/lib/seo";

export const Route = createFileRoute("/_site/faq")({
  head: () => ({
    ...buildPageSeo({
      title: "FAQ",
      description:
        "Get answers about the Mac and Windows beta, the upcoming iPhone companion and Fire TV pairing, voice privacy, and how to get an invite.",
      path: "/faq",
    }),
    scripts: jsonLdScripts(buildFaqJsonLd(faqs)),
  }),
  component: Faq,
});

function Faq() {
  return (
    <div className="mx-auto max-w-3xl px-5 pb-16 md:px-6 md:pb-24">
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          Questions
        </h1>
        <p className="mt-5 text-lg text-fg-muted md:text-xl">
          Something missing?{" "}
          <Link to="/support" className="text-fg underline underline-offset-4">
            Ask us
          </Link>
          .
        </p>
      </header>
      <div className="divide-y divide-border border-y border-border">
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
    </div>
  );
}
