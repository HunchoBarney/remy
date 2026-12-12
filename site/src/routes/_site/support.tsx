import { createFileRoute, Link } from "@tanstack/react-router";
import { SupportContact } from "@/components/pending";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/support")({
  head: () =>
    buildPageSeo({
      title: "Support",
      description:
        "Contact Remy support for help with the beta, your waitlist entry, or questions about installing Remy.",
      path: "/support",
    }),
  component: Support,
});

function Support() {
  return (
    <div
      data-short-page
      className="mx-auto max-w-3xl px-5 pb-16 md:px-6 md:pb-24"
    >
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          Support
        </h1>
        <p className="mt-5 text-lg text-fg-muted md:text-xl">
          Write to a person who works on Remy.
        </p>
      </header>

      <div className="block rounded-[28px] border border-border bg-bg-raised p-7 md:p-9">
        <span className="text-sm text-fg-muted">Email</span>
        <span className="mt-1 block text-2xl font-semibold tracking-tight md:text-3xl">
          <SupportContact />
        </span>
      </div>

      <div className="mt-12 grid gap-8 sm:grid-cols-2">
        <section>
          <h2 className="font-semibold">Something isn&rsquo;t working</h2>
          <p className="mt-2 text-fg-muted">
            If you&rsquo;re in the beta, you can reply to your invite. Tell us
            the device, what you said, what Remy did and roughly when.
          </p>
        </section>
        <section>
          <h2 className="font-semibold">Your data</h2>
          <p className="mt-2 text-fg-muted">
            To leave the waitlist, open the private leave link you got when you
            joined. To see or delete anything else we hold about you, email us.
            The{" "}
            <Link to="/privacy" className="underline underline-offset-3">
              privacy policy
            </Link>{" "}
            explains what that is.
          </p>
        </section>
        <section>
          <h2 className="font-semibold">Abuse or a security problem</h2>
          <p className="mt-2 text-fg-muted">
            Tell us privately what you saw or found, and how to reproduce it.
            We&rsquo;ll handle your report privately. The{" "}
            <Link to="/acceptable-use" className="underline underline-offset-3">
              acceptable use policy
            </Link>{" "}
            says what Remy may not be used for.
          </p>
        </section>
        <section>
          <h2 className="font-semibold">Quick answers</h2>
          <p className="mt-2 text-fg-muted">
            Check{" "}
            <Link to="/devices" className="underline underline-offset-3">
              device availability
            </Link>{" "}
            and{" "}
            <Link to="/download" className="underline underline-offset-3">
              install steps
            </Link>
            . Questions about listening and privacy are in the{" "}
            <Link to="/faq" className="underline underline-offset-3">
              FAQ
            </Link>
            .
          </p>
        </section>
      </div>
    </div>
  );
}
