import { createFileRoute } from "@tanstack/react-router";
import { createMiddleware } from "@tanstack/react-start";
import { env } from "cloudflare:workers";
import { useEffect, useState } from "react";
import { Logo } from "@/components/logo";
import { hasBillingHandoff, takeBillingHandoff } from "@/lib/billing-handoff";
import { remyPrices } from "@/lib/pricing";
import {
  billingHeaders,
  getBillingBrain,
  getStripeUrl,
  type BillingChoice,
  type StagingBillingEnv,
} from "@/lib/staging-billing";

const requireStagingBilling = createMiddleware().server(
  async ({ request, next }) => {
    if (
      new URL(request.url).pathname !== "/billing" ||
      !getBillingBrain(env as Env & StagingBillingEnv)
    ) {
      return new Response(null, { status: 404, headers: billingHeaders });
    }
    const result = await next();
    for (const [name, value] of Object.entries(billingHeaders)) {
      result.response.headers.set(name, value);
    }
    return result;
  },
);

export const Route = createFileRoute("/billing")({
  server: { middleware: [requireStagingBilling] },
  head: () => ({
    meta: [
      { title: "Remy billing preview" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: Billing,
});

const options = [
  {
    choice: { action: "checkout", plan: "remy", interval: "month" },
    name: "Remy monthly",
    price: remyPrices.remy.monthly,
  },
  {
    choice: { action: "checkout", plan: "pro", interval: "month" },
    name: "Remy Pro",
    price: remyPrices.pro.monthly,
  },
  {
    choice: { action: "checkout", plan: "max", interval: "month" },
    name: "Remy Max",
    price: remyPrices.max.monthly,
  },
  {
    choice: { action: "checkout", plan: "remy", interval: "year" },
    name: "Remy annual",
    price: remyPrices.remy.annual,
  },
] as const;

const messages = {
  missing: "Open Billing in Remy Home to get a new link.",
  expired:
    "This billing link has expired or was already used. Open Billing in Remy Home for a new link.",
  subscribed:
    "You already have a subscription. Open Billing in Remy Home for a fresh link, then choose Manage or cancel plan.",
  failed:
    "Stripe didn’t open. Open Billing in Remy Home for a new link and try again.",
};

function Billing() {
  const [selection, setSelection] = useState(0);
  const [state, setState] = useState<
    "loading" | "ready" | "opening" | keyof typeof messages
  >("loading");

  useEffect(() => {
    setState(hasBillingHandoff() ? "ready" : "missing");
  }, []);

  async function openStripe(choice: BillingChoice) {
    const code = takeBillingHandoff();
    if (!code) return;
    setState("opening");
    try {
      const response = await fetch("/api/staging-billing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, ...choice }),
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 410) {
        setState("expired");
        return;
      }
      if (choice.action === "checkout" && response.status === 409) {
        const body: { error?: unknown } = await response.json();
        if (body?.error === "already_subscribed") {
          setState("subscribed");
          return;
        }
      }
      if (response.status === 200) {
        const body: { url?: unknown } = await response.json();
        const url = getStripeUrl(choice.action, body?.url);
        if (url) {
          window.location.assign(url);
          return;
        }
      }
    } catch {}
    setState("failed");
  }

  return (
    <main className="mx-auto w-full max-w-2xl px-5 py-10 md:px-6 md:py-16">
      <header>
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-2 text-lg font-semibold">
            <Logo />
            Remy
          </span>
          <span className="rounded-full border border-border px-3 py-1 text-sm text-fg-muted">
            Stripe test mode
          </span>
        </div>
        <h1 className="mt-8 text-4xl font-semibold tracking-tight md:text-5xl">
          Billing
        </h1>
        <p className="mt-3 max-w-lg text-fg-muted">
          Review your plan and confirm it in Stripe Checkout. This preview
          doesn’t charge real money.
        </p>
      </header>

      <fieldset disabled={state !== "ready"} className="mt-8 min-w-0">
        <legend className="mb-3 text-lg font-semibold">Choose a plan</legend>
        <div className="grid gap-2">
          {options.map(({ choice: { plan, interval }, name, price }, index) => (
            <label
              key={`${plan}-${interval}`}
              className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-bg-raised px-4 py-3 has-checked:border-accent"
            >
              <input
                type="radio"
                name="plan"
                className="size-4 accent-accent"
                checked={selection === index}
                onChange={() => setSelection(index)}
              />
              <span className="flex-1 font-medium">{name}</span>
              <span className="text-sm text-fg-muted">
                ${price}
                {interval === "year" ? " billed yearly" : " / month"}
              </span>
            </label>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <button
            type="button"
            className="pressable inline-flex min-h-12 items-center rounded-full bg-accent px-5 font-medium text-accent-fg enabled:hover:opacity-85 disabled:opacity-50"
            onClick={() => void openStripe(options[selection].choice)}
          >
            Continue to Stripe Checkout
          </button>
          <span className="text-sm whitespace-nowrap text-fg-muted">
            Prices in USD
          </span>
        </div>
      </fieldset>

      <p role="status" className="mt-4 min-h-6 text-sm text-fg-muted">
        {state === "opening"
          ? "Opening Stripe…"
          : state === "loading" || state === "ready"
            ? null
            : messages[state]}
      </p>

      <section className="mt-5 border-t border-border pt-6">
        <h2 className="text-lg font-semibold">Already have a plan?</h2>
        <p className="mt-1 text-sm text-fg-muted">
          Open the Stripe customer portal to manage or cancel your subscription.
        </p>
        <button
          type="button"
          disabled={state !== "ready"}
          className="pressable mt-4 inline-flex min-h-12 items-center rounded-full border border-border px-5 font-medium enabled:hover:bg-bg-raised disabled:opacity-50"
          onClick={() => void openStripe({ action: "portal" })}
        >
          Manage or cancel plan
        </button>
      </section>
    </main>
  );
}
