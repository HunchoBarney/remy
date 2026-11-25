import { Link } from "@tanstack/react-router";
import { type CSSProperties, useRef, useState } from "react";
import { Marquee } from "@/components/ui/marquee";
import { WaitlistForm } from "@/components/waitlist-form";
import {
  AGENT_COLOURS,
  AGENTS,
  APPS,
  DEMOS,
  FAQ,
  PEOPLE,
  SAID,
} from "./content";
import { RemyCharacter } from "./remy-character";
import {
  AgentCursor,
  Arrow,
  FooterFallback,
  RemyFooter,
  useOnScreen,
  WhenNear,
} from "./shared";

/* Direction 1, Daylight: editorial and product-first. White paper, ink type,
   the real Home window as the one bright moment, and Remy's four arm colours
   as the only accents. Motion is small and explains: the buddy listens, a
   demo plays, agent cursors work while yours stays put, the dock magnifies. */

function Nav() {
  return (
    <header className="dl-nav">
      <div className="dl-nav-in">
        <a href="#top" className="dl-brand" aria-label="Remy home">
          <RemyCharacter size={26} />
          <span>Remy</span>
        </a>
        <nav className="dl-links" aria-label="Sections">
          <a href="#demos">How it works</a>
          <a href="#who">Who it’s for</a>
          <a href="#apps">Apps</a>
          <a href="#faq">FAQ</a>
        </nav>
        <div className="dl-nav-end">
          <Link to="/download" className="dl-quiet">
            Download
          </Link>
          <a href="#join" className="dl-btn dl-btn-sm">
            Request an invite
          </a>
        </div>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="dl-hero" id="top" aria-labelledby="dl-title">
      <div className="dl-hero-top">
        <h1 id="dl-title">Say “Hey&nbsp;Remy” and your Mac does the work</h1>
        <div className="dl-hero-side">
          <p>
            Remy keeps track of what’s due, what you’re waiting on and what you
            promised. It asks before it sends, pays or deletes.
          </p>
          <div className="dl-ctas">
            <a href="#join" className="dl-btn">
              Request an invite <Arrow className="dl-btn-arrow" />
            </a>
            <a href="#demos" className="dl-ghost">
              Watch it work
            </a>
          </div>
        </div>
      </div>
      <figure className="dl-shot">
        <img
          src="/media/home.light.jpg"
          width={1082}
          height={720}
          alt="Remy’s Home window: a reply waiting for your yes, two emails waiting on you, today’s meetings and the weather."
          fetchPriority="high"
        />
      </figure>
    </section>
  );
}

function Said() {
  return (
    <section className="dl-said" aria-label="Things you can say">
      <Marquee
        pauseOnHover
        repeat={2}
        label="Things you can say"
        className="dl-mq [--duration:60s] [--gap:10px]"
      >
        {SAID.map(([logo, line]) => (
          <span key={line} role="listitem" className="dl-chip">
            <img src={`/logos/${logo}.svg`} alt="" width={18} height={18} />
            {line}
          </span>
        ))}
      </Marquee>
    </section>
  );
}

function Demos() {
  const [active, setActive] = useState(0);
  const [held, setHeld] = useState(false);
  const [ref, on] = useOnScreen<HTMLDivElement>();
  const demo = DEMOS[active];
  return (
    <section
      id="demos"
      className="dl-demos dl-reveal"
      aria-labelledby="dl-demos-title"
    >
      <div className="dl-head">
        <h2 id="dl-demos-title">Say it. Watch it happen.</h2>
        <p>Six things Remy does today, each started with one sentence.</p>
      </div>
      <div
        ref={ref}
        className="dl-player"
        data-run={on && !held ? "" : undefined}
        onPointerEnter={() => setHeld(true)}
        onPointerLeave={() => setHeld(false)}
        onFocus={() => setHeld(true)}
        onBlur={() => setHeld(false)}
      >
        <div
          className="dl-tabs"
          role="tablist"
          aria-label="Demos"
          aria-orientation="vertical"
        >
          {DEMOS.map((d, i) => (
            <button
              key={d.id}
              role="tab"
              id={`dl-tab-${d.id}`}
              aria-selected={i === active}
              aria-controls="dl-panel"
              className="dl-tab"
              style={{ "--c": d.colour } as CSSProperties}
              onClick={() => setActive(i)}
            >
              <RemyCharacter
                size={24}
                state={i === active ? "listening" : "idle"}
                voice={i === active && on}
              />
              <span className="dl-tab-said">“{d.said}”</span>
              {i === active && (
                <span
                  className="dl-tab-time"
                  aria-hidden="true"
                  onAnimationEnd={() => setActive((active + 1) % DEMOS.length)}
                />
              )}
            </button>
          ))}
        </div>
        <div
          id="dl-panel"
          role="tabpanel"
          aria-labelledby={`dl-tab-${demo.id}`}
          className="dl-stage"
          style={{ "--c": demo.colour } as CSSProperties}
        >
          <div className="dl-win" key={demo.id}>
            <div className="dl-bar" aria-hidden="true">
              <i />
              <i />
              <i />
              <span>
                <img
                  src={`/logos/${demo.logo}.svg`}
                  alt=""
                  width={14}
                  height={14}
                />
                {demo.app}
              </span>
            </div>
            <div className="dl-screen">
              <p className="dl-screen-title">{demo.title}</p>
              <p className="dl-screen-note">
                The real recording of Remy doing this is being made.
              </p>
            </div>
          </div>
          <ol className="dl-steps" key={demo.id + "-steps"}>
            {demo.steps.map((s, i) => (
              <li key={s}>
                <span className="dl-step-n">{i + 1}</span>
                {s}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

/* Several agents at once: cursors in the arm colours work across three
   windows while yours stays exactly where you left it. CSS keyframes on
   transform only, paused off screen. */
function Agents() {
  const [ref, on] = useOnScreen<HTMLDivElement>("100px");
  return (
    <section className="dl-agents dl-reveal" aria-labelledby="dl-agents-title">
      <div className="dl-agents-copy">
        <h2 id="dl-agents-title">Several things at once</h2>
        <p>
          Remy splits a job between agents, each with its own coloured cursor.
          Yours never moves.
        </p>
        <ul className="dl-legend">
          {AGENTS.slice(0, 4).map((a, i) => (
            <li key={a.name}>
              <i style={{ background: AGENT_COLOURS[i] }} />
              <b>{a.name}</b>
              <span>{a.task}</span>
            </li>
          ))}
        </ul>
      </div>
      <div
        ref={ref}
        className="dl-desk"
        data-run={on ? "" : undefined}
        aria-hidden="true"
      >
        <div className="dl-mini dl-mini-a">
          <span className="dl-mini-bar">Mail</span>
          <span className="dl-line w80" />
          <span className="dl-line w60" />
          <span className="dl-line w70" />
          <span className="dl-pill">Send</span>
        </div>
        <div className="dl-mini dl-mini-b">
          <span className="dl-mini-bar">Calendar</span>
          <div className="dl-cal">
            {Array.from({ length: 15 }, (_, i) => (
              <i key={i} className={i === 7 ? "on" : undefined} />
            ))}
          </div>
        </div>
        <div className="dl-mini dl-mini-c">
          <span className="dl-mini-bar">Files</span>
          <div className="dl-files">
            <i />
            <i />
            <i />
            <i />
          </div>
        </div>
        {AGENTS.slice(0, 4).map((a, i) => (
          <span key={a.name} className={`dl-cur dl-cur-${i}`}>
            <AgentCursor colour={AGENT_COLOURS[i]} />
            <em style={{ background: AGENT_COLOURS[i] }}>{a.name}</em>
          </span>
        ))}
        <span className="dl-cur dl-you">
          <AgentCursor colour="#141414" />
          <em>You</em>
        </span>
      </div>
    </section>
  );
}

function Who() {
  return (
    <section
      id="who"
      className="dl-who dl-reveal"
      aria-labelledby="dl-who-title"
    >
      <div className="dl-head">
        <h2 id="dl-who-title">For people who run their week from a Mac</h2>
      </div>
      <ul className="dl-people">
        {PEOPLE.map((p) => (
          <li key={p.id} style={{ "--c": p.colour } as CSSProperties}>
            <h3>{p.who}</h3>
            <p className="dl-slips">{p.slips}</p>
            <p>{p.remy}</p>
            <p className="dl-say">
              <RemyCharacter size={20} />“{p.said}”
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* The app list as a Mac dock: icons magnify toward the pointer. Transform
   only, written straight to each icon's style in one rAF, so nothing
   re-lays out. Touch and Reduce Motion get the still dock. */
function Dock() {
  const ref = useRef<HTMLUListElement>(null);
  const frame = useRef(0);
  const [label, setLabel] = useState<string | null>(null);
  const place = (x: number | null) => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const list = ref.current;
      if (!list) return;
      const icons = [...list.children] as HTMLElement[];
      const left = list.getBoundingClientRect().left;
      const scales = icons.map((el) => {
        if (x === null) return 1;
        const d = Math.abs(x - (left + el.offsetLeft + el.offsetWidth / 2));
        return 1 + 0.55 * Math.max(0, 1 - d / 150) ** 2;
      });
      const w = icons[0]?.offsetWidth ?? 48;
      const extra = scales.map((s) => (s - 1) * w);
      const total = extra.reduce((a, b) => a + b, 0);
      let run = 0;
      icons.forEach((el, i) => {
        const dx = run + extra[i] / 2 - total / 2;
        run += extra[i];
        el.style.transform = `translateX(${dx}px) scale(${scales[i]})`;
      });
    });
  };
  return (
    <section
      id="apps"
      className="dl-apps dl-reveal"
      aria-labelledby="dl-apps-title"
    >
      <div className="dl-head">
        <h2 id="dl-apps-title">Works in the apps you already use</h2>
        <p>{label ?? "Remy uses your apps the way you do, on your own Mac."}</p>
      </div>
      <div className="dl-dock-wrap">
        <ul
          ref={ref}
          className="dl-dock"
          onPointerMove={(e) => e.pointerType === "mouse" && place(e.clientX)}
          onPointerLeave={() => {
            place(null);
            setLabel(null);
          }}
        >
          {APPS.map(([slug, name]) => (
            <li key={slug} onPointerEnter={() => setLabel(name)}>
              <img
                src={`/logos/${slug}.svg`}
                alt={name}
                width={30}
                height={30}
                loading="lazy"
              />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Join() {
  const [listening, setListening] = useState(false);
  return (
    <section
      id="join"
      className="dl-join dl-reveal"
      aria-labelledby="dl-join-title"
    >
      <div
        className="dl-join-card"
        onFocus={() => setListening(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null))
            setListening(false);
        }}
      >
        <RemyCharacter
          size={56}
          state={listening ? "listening" : "idle"}
          voice={listening}
        />
        <h2 id="dl-join-title">Request an invite</h2>
        <p>
          A free private beta for a small group of Mac users on macOS 26 or
          later. We’ll email you when there’s a spot.
        </p>
        <div className="dl-form">
          <WaitlistForm source="home" />
        </div>
        <p className="dl-small">
          Already invited? <Link to="/download">Download Remy</Link>
        </p>
      </div>
    </section>
  );
}

function Faq() {
  return (
    <section
      id="faq"
      className="dl-faq dl-reveal"
      aria-labelledby="dl-faq-title"
    >
      <div>
        <h2 id="dl-faq-title">Questions</h2>
        <p>
          More in the <Link to="/faq">full FAQ</Link>.
        </p>
      </div>
      <div className="dl-qs">
        {FAQ.map((f) => (
          <details key={f.question}>
            <summary>
              {f.question}
              <span className="dl-plus" aria-hidden="true" />
            </summary>
            <p>{f.answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function Daylight() {
  return (
    <div className="dl">
      <Nav />
      <main>
        <Hero />
        <Said />
        <Demos />
        <Agents />
        <Who />
        <Dock />
        <Join />
        <Faq />
      </main>
      <WhenNear fallback={<FooterFallback />}>
        <RemyFooter live />
      </WhenNear>
    </div>
  );
}
