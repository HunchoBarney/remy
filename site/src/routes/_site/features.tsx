import { createFileRoute, Link } from "@tanstack/react-router";
import { HomeProductShot } from "@/components/home-product-shot";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/features")({
  head: () =>
    buildPageSeo({
      title: "Features",
      description:
        "Explore Remy Home and the Needs you inbox on Mac. Use voice on Windows in the invite beta. The iPhone companion and Fire TV pairing are coming soon.",
      path: "/features",
    }),
  component: Features,
});

function Features() {
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-6 md:pb-24">
      <header className="py-16 md:py-24">
        <h1 className="max-w-3xl text-5xl leading-[1.05] font-semibold tracking-[-0.035em] text-balance md:text-7xl">
          Voice, Home and your devices.
        </h1>
        <p className="mt-5 max-w-2xl text-lg text-fg-muted md:text-xl">
          Start a request with your voice. Open Home to see what&rsquo;s
          happening and what needs you. Mac and Windows are in the invite beta;
          iPhone and Fire TV are coming soon.
        </p>
      </header>

      <section className="grid items-center gap-8 border-t border-border py-8 md:grid-cols-[1fr_1.6fr] md:gap-12 md:py-12">
        <div>
          <p className="text-sm font-medium text-fg-muted">Mac invite beta</p>
          <h2 className="mt-2 text-3xl font-semibold tracking-tight">Home</h2>
          <p className="mt-3 text-lg text-fg-muted">
            See your calendar, to-dos and jobs in progress. The Needs you inbox
            puts drafts, questions and approvals in one place.
          </p>
          <p className="mt-3 text-lg text-fg-muted">
            Open Devices to see the devices in your Remy home. Pairing and
            remote control differ by device.
          </p>
        </div>
        <HomeProductShot
          sizes="(max-width: 767px) calc(100vw - 40px), (max-width: 1152px) 60vw, 650px"
          className="block h-auto w-full rounded-2xl border border-border"
        />
      </section>
      <section className="grid gap-8 border-t border-border py-8 md:grid-cols-2 md:py-12">
        <div>
          <p className="text-sm font-medium text-fg-muted">Mac invite beta</p>
          <h2 className="mt-2 text-3xl font-semibold tracking-tight">
            Talk from across the room
          </h2>
          <p className="mt-3 text-lg text-fg-muted">
            Say “Hey Remy” without holding a key. The Mac recognises that phrase
            on device; during a conversation your voice goes to OpenAI. Remy can
            work in the background while you use your own pointer.
          </p>
        </div>
        <div>
          <p className="text-sm font-medium text-fg-muted">Mac invite beta</p>
          <h2 className="mt-2 text-3xl font-semibold tracking-tight">
            See what needs your yes
          </h2>
          <p className="mt-3 text-lg text-fg-muted">
            For supported actions such as sending a draft, Remy shows what it
            wants to do and waits for your approval. Read the prompt before you
            approve.
          </p>
        </div>
      </section>
      <section className="border-t border-border pt-8 md:pt-12">
        <h2 className="text-3xl font-semibold tracking-tight">
          Away from your Mac
        </h2>
        <p className="mt-3 max-w-2xl text-lg text-fg-muted">
          Invited Windows testers can talk to Remy on the PC itself. The iPhone
          companion is coming soon, so you could talk to Remy and see what needs
          approval away from your desk. Fire TV pairing is also coming soon.
        </p>
        <Link
          to="/devices"
          className="mt-5 inline-block font-medium underline underline-offset-4"
        >
          See device availability
        </Link>
      </section>
    </div>
  );
}
