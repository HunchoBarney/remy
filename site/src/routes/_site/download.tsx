import { createFileRoute, Link } from "@tanstack/react-router";
import { FocusBeam } from "@/components/focus-beam";
import { WaitlistForm } from "@/components/waitlist-form";
import { buildPageSeo } from "@/lib/seo";
import { siteConfig } from "@/site.config";

export const Route = createFileRoute("/_site/download")({
  head: () =>
    buildPageSeo({
      title: "Download",
      description:
        "Install Remy for the free Mac and Windows invite beta. Find the Mac Open Anyway steps and Windows 0.1.2 checksum.",
      path: "/download",
    }),
  component: Download,
});

const needs = [
  `An Apple silicon Mac running ${siteConfig.macOS} or later`,
  "A microphone (the built-in one is fine)",
  "An internet connection",
  "Microphone, Accessibility and Screen Recording permission, which Remy asks for on first run",
];

function Download() {
  const { url, ready } = siteConfig.download;
  const windows = siteConfig.windowsDownload;
  return (
    <div className="mx-auto max-w-3xl px-5 md:px-6">
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          Download Remy
        </h1>
        <p className="mt-5 text-lg text-fg-muted md:text-xl">
          The Mac and Windows beta is free and invite-only. Use the Mac download
          from your invite or get the verified Windows 0.1.2 installer here.
        </p>
        <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-3">
          {ready ? (
            <a
              href={url}
              className="pressable inline-flex h-12 items-center rounded-full bg-accent px-6 text-[15px] font-medium text-accent-fg hover:opacity-85"
            >
              Download for Mac
            </a>
          ) : (
            <button
              type="button"
              disabled
              className="inline-flex h-12 cursor-not-allowed items-center rounded-full bg-bg-raised px-6 font-medium text-fg-muted opacity-65"
            >
              Mac download unavailable
            </button>
          )}
          {windows.ready ? (
            <a
              href={windows.url}
              className="pressable inline-flex h-12 items-center rounded-full border border-border px-6 text-[15px] font-medium hover:bg-bg-raised"
            >
              Download for Windows (beta)
            </a>
          ) : (
            <span
              aria-disabled="true"
              className="inline-flex h-12 items-center rounded-full border border-border px-6 font-medium text-fg-muted"
            >
              Download for Windows (beta)
            </span>
          )}
          <span className="text-fg-muted">
            {ready
              ? `${siteConfig.macOS} or later`
              : "Invited Mac testers get an email when the build is ready."}
          </span>
        </div>
        <section
          id="mac-install"
          aria-labelledby="mac-install-title"
          className="mt-8 scroll-mt-24 rounded-2xl border border-border bg-bg-raised p-5 text-sm text-fg-muted md:p-7"
        >
          <p className="font-medium">Mac · Invite beta</p>
          <h2
            id="mac-install-title"
            className="mt-2 text-xl font-semibold text-fg"
          >
            Install Remy on Mac
          </h2>
          <p className="mt-3">
            Use the download from your Remy invite. Open the disk image, drag
            Remy to Applications, then open it from there.
          </p>
          <h3 className="mt-4 font-semibold text-fg">
            If macOS says it can&rsquo;t verify Remy
          </h3>
          <ol className="mt-2 list-decimal space-y-2 pl-5">
            <li>
              When macOS blocks Remy, click <strong>Done</strong>.
            </li>
            <li>
              Open <strong>System Settings › Privacy &amp; Security</strong>.
              Scroll down and click <strong>Open Anyway</strong> next to Remy.
            </li>
            <li>
              Enter your Mac password if asked, then click <strong>Open</strong>{" "}
              in the final warning.
            </li>
          </ol>
          <p className="mt-3">
            Only do this for the copy from your Remy invite. If macOS says Remy
            is damaged or could harm your Mac, stop and reply to your invite.
            Read{" "}
            <a
              href="https://support.apple.com/en-us/102445"
              className="underline underline-offset-4"
            >
              Apple&rsquo;s guide to safely opening apps
            </a>
            .
          </p>
          <p className="mt-3">
            Once Remy opens, you&rsquo;ll find it in the menu bar. Allow
            Microphone, Accessibility and Screen Recording when Remy asks.
          </p>
        </section>
        {windows.ready && (
          <section
            id="windows-install"
            aria-labelledby="windows-install-title"
            className="mt-8 scroll-mt-24 rounded-2xl border border-border bg-bg-raised p-5 text-sm text-fg-muted md:p-7"
          >
            <p className="font-medium">Windows PC · Invite beta · 0.1.2</p>
            <h2
              id="windows-install-title"
              className="mt-2 text-xl font-semibold text-fg"
            >
              Before you install on Windows
            </h2>
            <p className="mt-3">
              Use a 64-bit Windows 10 PC (version 2004 or newer) or Windows 11
              with TPM 2.0 and internet access.
            </p>
            <a
              href={windows.url}
              className="mt-3 inline-block font-medium text-fg underline underline-offset-4"
            >
              Download the verified Windows installer
            </a>
            <p className="mt-2">
              The Windows beta is for invited testers only. Before opening the
              installer, run this in PowerShell from your Downloads folder:
            </p>
            <code className="mt-2 block rounded-md bg-bg-raised px-3 py-2">
              {`Get-FileHash .\\${windows.filename} -Algorithm SHA256`}
            </code>
            <p className="mt-2">The SHA-256 must match:</p>
            <code className="mt-2 block break-all rounded-md bg-bg-raised px-3 py-2">
              {windows.sha256}
            </code>
            <p className="mt-2">
              If the hash doesn&rsquo;t match, don&rsquo;t run the installer. It
              isn&rsquo;t signed yet, so Windows may show &ldquo;Windows
              protected your PC.&rdquo; If the hash matches and that&rsquo;s the
              only warning, choose More info, then Run anyway. Stop if you see
              any other warning. On first launch, enter the invite code we sent
              you.
            </p>
          </section>
        )}
        <p className="mt-4 text-sm">
          <Link to="/devices" className="underline underline-offset-4">
            See all device requirements and availability
          </Link>
        </p>
      </header>

      <section id="invite" className="scroll-mt-24">
        <h2 className="text-2xl font-semibold tracking-tight">
          Not invited yet?
        </h2>
        <p className="mt-3 text-fg-muted">
          We&rsquo;re letting people in a few at a time. Leave your email and
          we&rsquo;ll send an invite when there&rsquo;s a spot.
        </p>
        <FocusBeam className="mt-6 bg-bg-raised p-6 md:p-10">
          <WaitlistForm source="download" />
        </FocusBeam>
      </section>

      <section className="mt-16">
        <h2 className="text-2xl font-semibold tracking-tight">
          What you&rsquo;ll need on Mac
        </h2>
        <ul className="mt-5 space-y-3 text-fg-muted">
          {needs.map((need) => (
            <li key={need} className="flex gap-3">
              <span
                aria-hidden="true"
                className="mt-2.5 size-1.5 shrink-0 rounded-full bg-siri-violet"
              />
              {need}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
