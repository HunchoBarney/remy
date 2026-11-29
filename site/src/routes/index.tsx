import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AccordionContent,
  AccordionHeader,
  AccordionItem,
  AccordionTrigger,
  Root as Accordion,
} from "@animate-ui/react/primitives/radix-ui/accordion";
import { ArrowRightIcon, PlusIcon } from "@phosphor-icons/react/dist/ssr";
import { domAnimation, LazyMotion } from "motion/react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  HomeProductShot,
  landingShotPreloads,
  landingShotSizes,
} from "@/components/home-product-shot";
import { type Demo, ScrollDemos } from "@/components/home/scroll-demos";
import { FocusBeam } from "@/components/focus-beam";
import { LaunchWaitlist } from "@/components/launch-waitlist";
import { Navbar } from "@/components/library/navbar";
import { Logo } from "@/components/logo";
import {
  MotionPauseProvider,
  useMotionPause,
} from "@/components/remy/motion-pause";
import { Marquee } from "@/components/ui/marquee";
import { WaitlistForm } from "@/components/waitlist-form";
import { faqs } from "@/lib/content";
import { devices } from "@/lib/devices";
import {
  buildPageSeo,
  buildSoftwareApplicationJsonLd,
  jsonLdScripts,
} from "@/lib/seo";
import { siteConfig } from "@/site.config";
import homeCss from "@/styles/home.css?url";
const launchHeadline = "Three screens. Zero hands.";
const launchSubhead =
  "We’re building one assistant for Mac, Windows PC and Fire TV, with an iPhone companion on the way. Mac and Windows are in invite beta.";

export const Route = createFileRoute("/")({
  head: () => {
    const seo = buildPageSeo({
      title: launchHeadline,
      description: launchSubhead,
      path: "/",
    });
    return {
      ...seo,
      meta: [...seo.meta, { name: "theme-color", content: "#ffffff" }],
      links: [
        ...seo.links,
        { rel: "stylesheet", href: homeCss },
        ...landingShotPreloads,
      ],
      scripts: jsonLdScripts(buildSoftwareApplicationJsonLd()),
    };
  },
  component: () => (
    <MotionPauseProvider>
      <LazyMotion features={domAnimation}>
        <Home />
      </LazyMotion>
    </MotionPauseProvider>
  ),
});

/* The owner's components, as given: React Bits Dither, Pin UI's Presence
   Cards and the footer (adapted from Pin UI's CareMetric Footer). Each loads on its own. */
const Dither = lazy(() => import("@/components/Dither"));
const PresenceCards = lazy(() => import("@/components/pinui/PresenceCards"));
const RemyFooter = lazy(() => import("@/components/blocx/RemyFooter"));
const AgentCursors = lazy(() => import("@/components/remy/agent-cursors"));

/** True once the page has loaded and the browser is idle, so decoration never
 * competes with the first paint. */
function useIdleAfterLoad(enabled = true) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const idle =
      window.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 200));
    const start = () => idle(() => setReady(true), { timeout: 1500 });
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    return () => window.removeEventListener("load", start);
  }, [enabled]);
  return ready;
}

/** Mounts its children once they come near the screen, so the given blocks
 * play their entrances in view. The fallback carries the same words for the
 * prerendered page. */
function WhenNear({
  children,
  fallback,
  className,
}: {
  children: ReactNode;
  fallback: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seen = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) return;
        seen.disconnect();
        setNear(true);
      },
      { rootMargin: "0px 0px -15% 0px" },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return (
    <div ref={ref} className={className}>
      {near ? <Suspense fallback={fallback}>{children}</Suspense> : fallback}
    </div>
  );
}

/** The first paint is a still of the Dither's first frame, so the hero looks
 * finished at once. Once the page is idle the live Dither mounts under it and
 * the still fades away. Under Reduce Motion the still stays. */
function HeroDither() {
  const { reduce, paused } = useMotionPause();
  const on = useIdleAfterLoad(!reduce);
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!on) return;
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => setLive(true));
    });
    return () => cancelAnimationFrame(id);
  }, [on]);
  return (
    <div className="h-dither" data-live={live || undefined} aria-hidden="true">
      {on && (
        <Suspense fallback={null}>
          <Dither
            palette={["#ffffff", "#F784AA", "#E85262", "#507EEC", "#B8DC36"]}
            backgroundColor="#ffffff"
            waveColor="#507EEC"
            colorNum={5}
            pixelSize={3}
            waveSpeed={0.03}
            waveFrequency={2.4}
            waveAmplitude={0.32}
            brightness={0.18}
            mouseRadius={0.6}
            disableAnimation={reduce || paused}
            intro={false}
          />
        </Suspense>
      )}
      <div className="h-dither-still" />
    </div>
  );
}

/* The pain-point demos (JARA-105). Each clip is a real recording of Remy on
   a Mac with test accounts; until a clip lands, a still scene of the app
   stands in and the demo's agent works it. */
const DEMOS: Demo[] = [
  {
    id: "nudge",
    agent: 0,
    said: "Hey Remy, reply to Dana.",
    title: "The email you forgot to answer",
    app: "Gmail",
    steps: [
      "Dana’s email has waited four days, and it’s due Monday.",
      "Remy writes the reply and shows it to you.",
      "Say “send it”, and it’s sent.",
    ],
  },
  {
    id: "promise",
    agent: 1,
    said: "Hey Remy, find the deck and draft a reply to Priya.",
    title: "Follow up on something you promised",
    app: "Gmail",
    steps: [
      "You told Priya you’d send the deck on Friday.",
      "Ask Remy to find the deck and draft the reply.",
      "Review the recipient and attachment before sending.",
    ],
  },
  {
    id: "deadline",
    agent: 2,
    said: "Hey Remy, put what’s due in that email on my calendar.",
    title: "A deadline buried in an email",
    app: "Calendar",
    steps: [
      "The form’s due date is in the sixth paragraph.",
      "Remy finds it and adds it to your calendar.",
      "The link to the form comes with it.",
    ],
  },
  {
    id: "meeting",
    agent: 2,
    said: "Hey Remy, join it and pull up the prep doc.",
    title: "A meeting in nine minutes",
    app: "Zoom",
    steps: [
      "You’re in the middle of something else.",
      "Remy joins the call for you.",
      "The doc you need opens beside it.",
    ],
  },
  {
    id: "text",
    agent: 3,
    said: "Hey Remy, text Eknoor I’m running late.",
    title: "A text with your hands full",
    app: "Messages",
    steps: [
      "Remy prepares a message from your request.",
      "Check the recipient and the text.",
      "Approve it only if it’s right.",
    ],
  },
  {
    id: "across-apps",
    agent: 1,
    said: "Hey Remy, save the Acme invoice to Taxes and remind me to pay it Friday.",
    title: "Several apps, one sentence",
    app: "Finder",
    steps: [
      "Remy finds the invoice in your mail.",
      "It saves it to your Taxes folder.",
      "It adds the reminder while your hands stay where they are.",
    ],
  },
];

/* Spoken examples with the real logo of the app each one lands in
   (Logoforge, CC0 files). */
const SAID: [string, string][][] = [
  [
    ["google-gmail", "Reply to Alex that Thursday works"],
    ["google-calendar", "Move my 3 o’clock to Friday"],
    ["google-gmail", "Nudge Dana about the lease"],
    ["spotify", "Play my focus playlist"],
    ["slack", "Tell the team I’m running late"],
    ["notion", "Add milk to my grocery list"],
  ],
  [
    ["whatsapp", "Read me my new messages"],
    ["youtube", "Pause the video"],
    ["google-drive", "Find the deck Sam sent"],
    ["zoom", "Join my next meeting"],
    ["apple", "Make the text bigger"],
    ["chrome", "What’s on this page?"],
  ],
];

const APPS: [string, string][] = [
  ["safari", "Safari"],
  ["chrome", "Chrome"],
  ["google-gmail", "Gmail"],
  ["google-calendar", "Google Calendar"],
  ["slack", "Slack"],
  ["notion", "Notion"],
  ["whatsapp", "WhatsApp"],
  ["spotify", "Spotify"],
  ["applemusic", "Apple Music"],
  ["youtube", "YouTube"],
  ["google-drive", "Google Drive"],
  ["googlesheets", "Google Sheets"],
  ["zoom", "Zoom"],
  ["microsoft-teams", "Microsoft Teams"],
  ["figma", "Figma"],
  ["messenger", "Messenger"],
  ["telegram", "Telegram"],
  ["dropbox", "Dropbox"],
  ["todoist", "Todoist"],
  ["netflix", "Netflix"],
  ["googlemaps", "Google Maps"],
  ["openai", "ChatGPT"],
  ["claude", "Claude"],
  ["duolingo", "Duolingo"],
];

const PEOPLE = [
  {
    who: "If your inbox runs your day",
    body: "The reply you owe, the meeting that moved, the invoice due Friday. Remy keeps the list and drafts the reply.",
    tint: "#FCE3E6",
  },
  {
    who: "If you run the business yourself",
    body: "Quotes, invoices and follow-ups between jobs. Say it once, and Remy does the Mac part.",
    tint: "#EFF7CF",
  },
  {
    who: "If you’re juggling classes",
    body: "Deadlines buried in emails and syllabi. Remy finds them and puts them on your calendar.",
    tint: "#E6EDFD",
  },
] as const;

const FAQ = [
  ...[
    "What is Remy?",
    "Will Remy do things without asking?",
    "Is Remy always listening?",
    "What leaves my Mac?",
    "Is my data used to train AI models?",
  ].map((q) => faqs.find((f) => f.question === q)!),
  {
    question: "Can I stop Remy partway through?",
    answer:
      "Yes. Say “stop”, “cancel” or “wait” at any time and everything Remy is doing stops.",
  },
  {
    question: "Can I set Remy up without using my hands?",
    answer:
      "Mostly. Apple’s free Voice Control can press every button in setup. The Mac’s own permission prompts and Google sign-in need a hand once; after that, Remy runs on your voice.",
  },
];

function Home() {
  const { paused } = useMotionPause();
  const crew = useIdleAfterLoad();
  return (
    <div className={`home${paused ? " is-paused" : ""}`}>
      <a href="#main" className="h-skip">
        Skip to content
      </a>
      <Navbar
        logo={{ label: "Remy", href: "/", icon: <Logo size={24} /> }}
        links={[
          { label: "How it works", href: "#demos" },
          { label: "Devices", href: "/devices" },
          { label: "Apps", href: "#apps" },
          { label: "FAQ", href: "#faq" },
          { label: "Download", href: "/download" },
        ]}
        loginLabel="Join the waitlist"
        loginHref="#waitlist"
        expandedWidth="min(64rem, calc(100vw - 2rem))"
        collapsedWidth="min(19rem, calc(100vw - 2rem))"
        shrinkAfter={160}
      />
      <main id="main">
        <section className="h-hero" aria-labelledby="h-title">
          <HeroDither />
          <div className="h-hero-copy">
            <p className="mb-2 text-sm font-semibold text-fg-muted">
              The launch vision
            </p>
            <h1 id="h-title">{launchHeadline}</h1>
            <p className="h-sub">
              <strong>Remy runs your computers for you.</strong>
            </p>
            <p className="h-sub">{launchSubhead}</p>
            <div className="h-ctas">
              <a href="#waitlist" className="h-btn">
                Join the waitlist
                <ArrowRightIcon aria-hidden="true" weight="bold" />
              </a>
              <a href="#join" className="h-link">
                Request a beta invite
              </a>
            </div>
          </div>
          <figure className="h-film">
            <HomeProductShot
              className="h-home"
              sizes={landingShotSizes}
              priority
            />
          </figure>
        </section>

        <section
          id="devices"
          aria-labelledby="h-devices-title"
          className="mx-auto max-w-6xl px-5 py-16 md:px-6 md:py-24"
        >
          <h2 id="h-devices-title">One Remy, more screens.</h2>
          <p className="h-lede">
            Talk hands-free from across the room on your Mac today. Talking to
            Remy away from your desk with the iPhone companion is coming soon.
          </p>
          <ul className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {devices.map(({ id, name, status, summary }) => (
              <li key={id} className="min-w-0">
                <Link
                  to="/devices"
                  hash={id}
                  className="block h-full rounded-2xl border border-border bg-bg-raised p-5 no-underline hover:border-fg-muted"
                >
                  <span className="block text-xs font-semibold text-fg-muted">
                    {status}
                  </span>
                  <span className="mt-1 block text-xl font-semibold">
                    {name}
                  </span>
                  <span className="mt-2 block text-sm text-fg-muted">
                    {summary}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-8 text-center text-fg-muted">
            Home puts your to-dos, the Needs you inbox and the Devices tab in
            one place.{" "}
            <Link to="/features" className="underline underline-offset-4">
              Explore Home and voice
            </Link>
          </p>
        </section>

        <section className="h-said" aria-label="Things you can say">
          {SAID.map((row, r) => (
            <Marquee
              key={r}
              reverse={r === 1}
              pauseOnHover
              repeat={2}
              label={r === 0 ? "Things you can say" : "More things you can say"}
              className={`mq ${r === 0 ? "[--duration:42s]" : "[--duration:50s]"} [--gap:12px]`}
            >
              {row.map(([logo, line]) => (
                <span key={line} role="listitem" className="h-chip">
                  <img
                    src={`/logos/${logo}.svg`}
                    alt=""
                    width={24}
                    height={24}
                  />
                  “{line}”
                </span>
              ))}
            </Marquee>
          ))}
        </section>

        <section id="demos" className="h-demos" aria-labelledby="h-demos-title">
          <h2 id="h-demos-title">Things you could ask Remy to do</h2>
          <p className="h-lede">Illustrative examples from the Mac beta.</p>
          <ScrollDemos demos={DEMOS} />
        </section>

        <section className="h-agents" aria-labelledby="h-agents-title">
          <h2 id="h-agents-title">Keep using your Mac while Remy works</h2>
          <p className="h-lede">
            Remy can work in the background with its own cursor without moving
            yours.
          </p>
          <WhenNear
            className="h-presence"
            fallback={<div className="h-presence-wait" />}
          >
            <PresenceCards fill autoplay={!paused} />
          </WhenNear>
        </section>

        <section className="h-who" aria-labelledby="h-who-title">
          <h2 id="h-who-title">Made for a busy day</h2>
          <ul className="h-cards">
            {PEOPLE.map((p) => (
              <li key={p.who} style={{ background: p.tint }}>
                <h3>{p.who}</h3>
                <p>{p.body}</p>
              </li>
            ))}
          </ul>
        </section>

        <section id="apps" className="h-works" aria-labelledby="h-works-title">
          <h2 id="h-works-title">Ask Remy to work in apps you already use</h2>
          <p className="h-lede">
            What Remy can do depends on the app and how it’s connected.
          </p>
          <ul className="h-logos">
            {APPS.map(([slug, name]) => (
              <li key={slug}>
                <img
                  className="h-logo-glow"
                  src={`/logos/${slug}.svg`}
                  alt=""
                  width={40}
                  height={40}
                />
                <img src={`/logos/${slug}.svg`} alt="" width={40} height={40} />
                <span>{name}</span>
              </li>
            ))}
          </ul>
        </section>

        <section
          id="waitlist"
          className="h-final"
          aria-labelledby="waitlist-title"
        >
          <h2 id="waitlist-title">Join the waitlist</h2>
          <FocusBeam className="mx-auto mt-7 max-w-lg bg-bg-raised p-5 text-left sm:p-8">
            <LaunchWaitlist />
          </FocusBeam>
        </section>

        <section id="join" className="h-final" aria-labelledby="h-final-title">
          <h2 id="h-final-title">Request a beta invite</h2>
          <p className="h-lede">
            Request a free beta invite for Mac or Windows. We’ll email you when
            there’s a spot.
          </p>
          <div className="h-final-form">
            <WaitlistForm source="home" />
          </div>
        </section>

        <section id="faq" className="h-faq" aria-labelledby="h-faq-title">
          <div>
            <h2 id="h-faq-title">Questions</h2>
            <p className="h-lede">
              More in the <Link to="/faq">full FAQ</Link>.
            </p>
          </div>
          <Accordion type="single" collapsible className="h-faq-list">
            {FAQ.map((f) => (
              <AccordionItem key={f.question} value={f.question}>
                <AccordionHeader asChild>
                  <h3>
                    <AccordionTrigger className="h-faq-q">
                      {f.question}
                      <PlusIcon aria-hidden="true" className="h-faq-icon" />
                    </AccordionTrigger>
                  </h3>
                </AccordionHeader>
                <AccordionContent className="h-faq-a">
                  <p>{f.answer}</p>
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </section>
      </main>

      {crew && (
        <Suspense fallback={null}>
          <AgentCursors />
        </Suspense>
      )}

      <WhenNear
        fallback={
          <footer className="h-footer-wait">
            <nav aria-label="Footer">
              <Link to="/features">Features</Link>
              <Link to="/devices">Devices</Link>
              <Link to="/faq">FAQ</Link>
              <Link to="/support">Support</Link>
              <Link to="/privacy">Privacy</Link>
              <Link to="/terms">Terms</Link>
              <Link to="/acceptable-use">Acceptable use</Link>
            </nav>
          </footer>
        }
      >
        <RemyFooter live />
      </WhenNear>
    </div>
  );
}
