import { createFileRoute, Link } from "@tanstack/react-router";
import { devices } from "@/lib/devices";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/devices")({
  head: () =>
    buildPageSeo({
      title: "Devices",
      description:
        "Remy is in invite-only beta on Mac and Windows. The iPhone companion and Fire TV pairing are coming soon.",
      path: "/devices",
    }),
  component: Devices,
});

function Devices() {
  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 md:px-6 md:pb-24">
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          One Remy, more screens.
        </h1>
        <p className="mt-5 max-w-2xl text-lg text-fg-muted md:text-xl">
          Mac and Windows are in the free, invite-only beta. iPhone and Fire TV
          are part of the plan, but aren&rsquo;t ready for testers.
        </p>
      </header>
      <div className="grid gap-5 md:grid-cols-2">
        {devices.map((device) => (
          <section
            key={device.id}
            id={device.id}
            aria-labelledby={`${device.id}-title`}
            className="scroll-mt-24 rounded-[28px] border border-border bg-bg-raised p-6 md:p-8"
          >
            <p className="text-sm font-medium text-fg-muted">{device.status}</p>
            <h2
              id={`${device.id}-title`}
              className="mt-2 text-2xl font-semibold tracking-tight"
            >
              {device.name}
            </h2>
            <p className="mt-3">{device.summary}</p>
            <p className="mt-3 text-fg-muted">{device.details}</p>
            {device.id === "mac" || device.id === "windows" ? (
              <Link
                to="/download"
                hash={`${device.id}-install`}
                className="mt-5 inline-block text-sm font-medium underline underline-offset-4"
              >
                {device.id === "mac"
                  ? "Mac setup instructions"
                  : "Download for Windows"}
              </Link>
            ) : null}
          </section>
        ))}
      </div>
      <p className="mt-10 text-fg-muted">
        No invite yet?{" "}
        <Link
          to="/"
          hash="waitlist"
          className="text-fg underline underline-offset-4"
        >
          Join the waitlist
        </Link>{" "}
        and tell us which devices you use.
      </p>
    </div>
  );
}
