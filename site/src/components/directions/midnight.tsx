import { Link } from "@tanstack/react-router";
import { type CSSProperties, useEffect, useRef, useState } from "react";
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

/* Direction 2, Midnight: voice-first and cinematic. A dark room, Remy front
   and centre listening, the things you'd say cycling under it, then the
   real Home window tipping up into place as you scroll. Demos sit on a
   native scroll-snap rail, agents on a live board, the apps in orbit. */

function Nav() {
  return (
    <header className="mn-nav">
      <div className="mn-nav-in">
        <a href="#top" className="mn-brand" aria-label="Remy home">
          <RemyCharacter size={24} />
          <span>Remy</span>
        </a>
        <nav className="mn-links" aria-label="Sections">
          <a href="#demos">How it works</a>
          <a href="#who">Who it’s for</a>
          <a href="#apps">Apps</a>
          <a href="#faq">FAQ</a>
          <Link to="/download">Download</Link>
        </nav>
        <a href="#join" className="mn-btn mn-btn-sm">
          Request an invite
        </a>
      </div>
    </header>
  );
}

function Hero() {
  const [ref, on] = useOnScreen<HTMLElement>();
  const [line, setLine] = useState(0);
  useEffect(() => {
    if (!on || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = setInterval(() => setLine((l) => (l + 1) % SAID.length), 2600);
    return () => clearInterval(id);
  }, [on]);
  return (
    <section ref={ref} className="mn-hero" id="top" aria-labelledby="mn-title">
      <div className="mn-glow" aria-hidden="true" />
      <div className="mn-buddy">
        <RemyCharacter
          size={112}
          state="listening"
          voice={on}
          label="Remy, listening"
        />
      </div>
      <p className="mn-heard" aria-live="off">
        <span key={line}>
          “Hey Remy,{" "}
          {SAID[line][1].charAt(0).toLowerCase() + SAID[line][1].slice(1)}”
        </span>
      </p>
      <h1 id="mn-title">Say “Hey&nbsp;Remy” and your Mac does the work</h1>
      <p className="mn-sub">
        Remy keeps track of what’s due, what you’re waiting on and what you
        promised. It asks before it sends, pays or deletes.
      </p>
      <div className="mn-ctas">
        <a href="#join" className="mn-btn">
          Request an invite <Arrow className="mn-btn-arrow" />
        </a>
        <a href="#demos" className="mn-ghost">
          Watch it work
        </a>
      </div>
      <figure className="mn-shot">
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

function Demos() {
  const rail = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting)
            setAt(Number((e.target as HTMLElement).dataset.i));
      },
      { root: el, threshold: 0.6 },
    );
    for (const c of el.children) io.observe(c);
    return () => io.disconnect();
  }, []);
  const go = (i: number) => {
    const el = rail.current?.children[i] as HTMLElement | undefined;
    el?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
      inline: "center",
    });
  };
  return (
    <section
      id="demos"
      className="mn-demos mn-reveal"
      aria-labelledby="mn-demos-title"
    >
      <div className="mn-head mn-head-row">
        <div>
          <h2 id="mn-demos-title">Say it. Watch it happen.</h2>
          <p>Six things Remy does today. Swipe, or use the arrows.</p>
        </div>
        <div className="mn-arrows">
          <button
            aria-label="Previous demo"
            onClick={() => go(Math.max(0, at - 1))}
            disabled={at === 0}
          >
            <Arrow className="mn-flip" />
          </button>
          <button
            aria-label="Next demo"
            onClick={() => go(Math.min(DEMOS.length - 1, at + 1))}
            disabled={at === DEMOS.length - 1}
          >
            <Arrow />
          </button>
        </div>
      </div>
      <div ref={rail} className="mn-rail" tabIndex={0} aria-label="Demos">
        {DEMOS.map((d, i) => (
          <article
            key={d.id}
            data-i={i}
            className="mn-card"
            data-on={i === at ? "" : undefined}
            style={{ "--c": d.colour } as CSSProperties}
            aria-labelledby={`mn-${d.id}`}
          >
            <div className="mn-card-top">
              <span className="mn-app">
                <img
                  src={`/logos/${d.logo}.svg`}
                  alt=""
                  width={16}
                  height={16}
                />
                {d.app}
              </span>
              <span className="mn-num">{String(i + 1).padStart(2, "0")}</span>
            </div>
            <p className="mn-said">
              <RemyCharacter
                size={32}
                state={i === at ? "listening" : "idle"}
                voice={i === at}
              />
              <span>“{d.said}”</span>
            </p>
            <div className="mn-win">
              <div className="mn-bar" aria-hidden="true">
                <i />
                <i />
                <i />
              </div>
              <div className="mn-screen">
                <h3 id={`mn-${d.id}`}>{d.title}</h3>
                <p>The real recording of Remy doing this is being made.</p>
              </div>
            </div>
            <ol className="mn-steps">
              {d.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          </article>
        ))}
      </div>
      <div className="mn-dots" aria-hidden="true">
        {DEMOS.map((d, i) => (
          <i key={d.id} data-on={i === at ? "" : undefined} />
        ))}
      </div>
    </section>
  );
}

function Agents() {
  const [ref, on] = useOnScreen<HTMLDivElement>("100px");
  return (
    <section className="mn-agents mn-reveal" aria-labelledby="mn-agents-title">
      <div className="mn-agents-copy">
        <h2 id="mn-agents-title">Many hands, one Mac</h2>
        <p>
          Remy splits a job between agents, each with its own coloured cursor.
          They work side by side while your own cursor never moves.
        </p>
      </div>
      <div ref={ref} className="mn-board" data-run={on ? "" : undefined}>
        {AGENTS.map((a, i) => (
          <div
            key={a.name}
            className="mn-row"
            style={
              {
                "--c":
                  AGENT_COLOURS[i] === "#141414" ? "#F4F4F6" : AGENT_COLOURS[i],
                "--d": `${5 + ((i * 7) % 5)}s`,
                "--o": `${-i * 0.9}s`,
              } as CSSProperties
            }
          >
            <AgentCursor
              colour={
                AGENT_COLOURS[i] === "#141414" ? "#F4F4F6" : AGENT_COLOURS[i]
              }
            />
            <b>{a.name}</b>
            <span>{a.task}</span>
            <i className="mn-track" aria-hidden="true">
              <i />
            </i>
          </div>
        ))}
      </div>
    </section>
  );
}

function Who() {
  return (
    <section
      id="who"
      className="mn-who mn-reveal"
      aria-labelledby="mn-who-title"
    >
      <div className="mn-head">
        <h2 id="mn-who-title">One day, three people, one Remy</h2>
        <p>
          Made first for everyday Mac users who keep a lot of plates spinning.
        </p>
      </div>
      <ol className="mn-day">
        {PEOPLE.map((p) => (
          <li key={p.id} style={{ "--c": p.colour } as CSSProperties}>
            <time>{p.time}</time>
            <h3>{p.who}</h3>
            <p className="mn-day-said">“{p.said}”</p>
            <p className="mn-day-slips">{p.slips}</p>
            <p className="mn-day-remy">{p.remy}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* The apps in orbit around Remy: three rings turning at their own pace,
   each icon counter-turning so it stays upright. Transform only, CSS
   driven, paused off screen and still under Reduce Motion. */
function Orbit() {
  const [ref, on] = useOnScreen<HTMLDivElement>("100px");
  const rings = [APPS.slice(0, 6), APPS.slice(6, 14), APPS.slice(14, 24)];
  return (
    <section
      id="apps"
      className="mn-apps mn-reveal"
      aria-labelledby="mn-apps-title"
    >
      <div className="mn-head mn-center">
        <h2 id="mn-apps-title">Works in the apps you already use</h2>
        <p>Remy uses your apps the way you do, on your own Mac.</p>
      </div>
      <div ref={ref} className="mn-orbit" data-run={on ? "" : undefined}>
        <div className="mn-core">
          <RemyCharacter size={88} />
        </div>
        {rings.map((ring, r) => (
          <ul
            key={r}
            className={`mn-ring mn-ring-${r}`}
            aria-label={r === 0 ? "Apps" : undefined}
          >
            {ring.map(([slug, name], i) => (
              <li
                key={slug}
                style={
                  {
                    "--a": `${(360 / ring.length) * i + r * 20}deg`,
                  } as CSSProperties
                }
              >
                <span>
                  <img
                    src={`/logos/${slug}.svg`}
                    alt={name}
                    title={name}
                    width={28}
                    height={28}
                    loading="lazy"
                  />
                </span>
              </li>
            ))}
          </ul>
        ))}
      </div>
    </section>
  );
}

function Join() {
  const [listening, setListening] = useState(false);
  return (
    <section
      id="join"
      className="mn-join mn-reveal"
      aria-labelledby="mn-join-title"
    >
      <div
        className="mn-join-card"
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
        <h2 id="mn-join-title">Request an invite</h2>
        <p>
          A free private beta for a small group of Mac users on macOS 26 or
          later. We’ll email you when there’s a spot.
        </p>
        <div className="mn-form">
          <WaitlistForm source="home" />
        </div>
        <p className="mn-small">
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
      className="mn-faq mn-reveal"
      aria-labelledby="mn-faq-title"
    >
      <div className="mn-head mn-center">
        <h2 id="mn-faq-title">Questions</h2>
        <p>
          More in the <Link to="/faq">full FAQ</Link>.
        </p>
      </div>
      <div className="mn-qs">
        {FAQ.map((f) => (
          <details key={f.question}>
            <summary>
              {f.question}
              <span className="mn-plus" aria-hidden="true" />
            </summary>
            <p>{f.answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function Midnight() {
  return (
    <div className="mn">
      <Nav />
      <main>
        <Hero />
        <Demos />
        <Agents />
        <Who />
        <Orbit />
        <Join />
        <Faq />
      </main>
      <WhenNear fallback={<FooterFallback />}>
        <RemyFooter live />
      </WhenNear>
    </div>
  );
}
