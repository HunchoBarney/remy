import { createFileRoute, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Clip } from "@/components/clip";
import { ProductFrame } from "@/components/product-frame";
import { Still } from "@/components/still";
import { buildPageSeo } from "@/lib/seo";

function Feature({
  title,
  children,
  media,
}: {
  title: string;
  children: ReactNode;
  media?: ReactNode;
}) {
  return (
    <section className="grid items-center gap-8 border-t border-border py-14 md:grid-cols-2 md:gap-14 md:py-20">
      <div>
        <h2 className="text-2xl font-semibold tracking-[-0.02em] md:text-4xl">
          {title}
        </h2>
        <div className="mt-4 space-y-4 text-lg text-fg-muted">{children}</div>
      </div>
      {media && <div>{media}</div>}
    </section>
  );
}

function Frame({ children, ratio }: { children: ReactNode; ratio: string }) {
  return (
    <div
      className={`overflow-hidden rounded-3xl border border-border bg-island ${ratio}`}
    >
      {children}
    </div>
  );
}

export const Route = createFileRoute("/_site/features")({
  head: () =>
    buildPageSeo({
      title: "Features",
      description:
        "Voice with a wake word on your Mac, actions in the apps you use that you can see as they happen, consent before Remy sends, pays or deletes, and memory that stays on your Mac.",
      path: "/features",
    }),
  component: Features,
});

function Features() {
  return (
    <div className="mx-auto max-w-6xl px-5 md:px-6">
      <header className="py-16 md:py-24">
        <h1 className="max-w-3xl text-5xl leading-[1.05] font-semibold tracking-[-0.035em] text-balance md:text-7xl">
          Everything Remy does, out loud.
        </h1>
        <p className="mt-5 max-w-2xl text-lg text-fg-muted md:text-xl">
          Remy is built around one idea: you should be able to ask your Mac for
          something and see exactly what it does about it.
        </p>
      </header>

      <Feature
        title="By voice, from the wake word"
        media={
          <Frame ratio="aspect-[4/3]">
            <Still
              name="island-listening"
              width={800}
              height={600}
              alt="Remy's island listening under the notch."
              className="object-cover object-top"
            />
          </Frame>
        }
      >
        <p>
          Say “Hey Remy”. The wake word is recognised on your Mac, so
          there&rsquo;s no key to hold and nothing leaves your Mac until you say
          it.
        </p>
        <p>Then say what you need. Remy answers out loud or on screen.</p>
      </Feature>

      <Feature
        title="Works in the apps you already use"
        media={
          <Frame ratio="aspect-[4/3]">
            <Still
              name="island-working"
              width={800}
              height={600}
              alt="Remy's island showing that it is working in Mail."
              className="object-cover object-top"
            />
          </Frame>
        }
      >
        <p>
          Remy opens apps, switches desktops, snaps windows, presses the button
          you name, fills in text and rewrites a paragraph the way you describe
          it. Longer requests become multi-step tasks that Remy works through
          across your apps.
        </p>
        <p>The island under the notch shows what Remy is working on.</p>
      </Feature>

      <Feature
        title="You see every press before it lands"
        media={
          <Frame ratio="aspect-[960/450]">
            <Still
              name="send-confirm"
              width={960}
              height={450}
              alt="Siri's blue, pink and orange light around Mail's Send button, captioned Pressing Send."
              className="object-cover"
            />
          </Frame>
        }
      >
        <p>
          When you say “click Send”, Siri&rsquo;s light rings that exact button
          and a caption says what Remy is about to do. You never have to guess
          which control it meant.
        </p>
      </Feature>

      <Feature
        title="It asks before it sends, pays or deletes"
        media={
          <Frame ratio="aspect-[1512/560]">
            <Still
              name="island-asking"
              width={1512}
              height={560}
              alt="Remy's island asking Send this to Alex? with Send and Edit first."
              className="object-cover object-top"
            />
          </Frame>
        }
      >
        <p>
          Sending, posting, deleting and paying wait for your yes. Remy shows
          you exactly what it&rsquo;s about to do first.
        </p>
      </Feature>

      <Feature title="Memory you control">
        <p>
          Ask Remy to remember a name, a preference or a note, and it learns
          from your conversations too. Open the Memory page to delete any of it,
          or just say “forget that”.
        </p>
      </Feature>

      <Feature
        title="A quiet light in your menu bar"
        media={
          <ProductFrame className="aspect-[520/110]">
            <Clip
              video="menubar-flow"
              sizes="(max-width: 768px) 100vw, 540px"
              fit="object-cover"
              label="Remy's waveform in the menu bar, rimmed with Siri's light while Remy is live."
              still={{
                dark: "/media/menubar.dark.jpg",
                light: "/media/menubar.light.jpg",
                width: 780,
                height: 165,
              }}
            />
          </ProductFrame>
        }
      >
        <p>
          Remy lives in the menu bar as a small waveform. Siri&rsquo;s light
          rims it only while Remy is live, so a glance tells you whether
          it&rsquo;s listening.
        </p>
      </Feature>

      <Feature title="Quiet by default, comfortable to use">
        <p>
          No chimes. Remy shows you what&rsquo;s happening and speaks only when
          words are needed. Labels can grow to twice their size, and when Reduce
          Motion is on, Remy&rsquo;s light holds still.
        </p>
      </Feature>

      <div className="border-t border-border pt-14 text-center md:pt-20">
        <Link
          to="/download"
          className="pressable inline-block rounded-full bg-accent px-6 py-3 text-[15px] font-medium text-accent-fg hover:opacity-85"
        >
          Request an invite
        </Link>
      </div>
    </div>
  );
}
