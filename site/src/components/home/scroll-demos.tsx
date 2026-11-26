import { useMotionValueEvent, useScroll } from "motion/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { type Act, SCENES } from "@/components/home/demo-scenes";
import { useMotionPause } from "@/components/remy/motion-pause";
import {
  type CharacterState,
  RemyCharacter,
} from "@/components/remy/remy-character";

/** A real screen recording of Remy, or nothing yet. */
export type Clip = { src: string; poster: string };

/** What the demo's agent cursor should touch next, left on the window for
 * it to find. `fire` makes the change; the cursor calls it as its click
 * lands, and the scene calls it itself if no cursor comes. */
export type Cue = {
  el: Element;
  click: boolean;
  at?: [number, number];
  fire: () => void;
};

export type Demo = {
  id: string;
  said: string;
  title: string;
  steps: string[];
  app: string;
  clip?: Clip;
  note?: string;
  /** Which of the four agents works this demo. */
  agent: number;
};

/** Play a scene's script for the current step: everything before it is
 * already done, and this step's actions run one by one, each waiting for its
 * click. Off screen or under Reduce Motion the step simply shows done. */
function useScene(
  script: Act[][] | undefined,
  step: number,
  live: boolean,
  host: RefObject<HTMLDivElement | null>,
) {
  const { reduce } = useMotionPause();
  const [fx, setFx] = useState<Set<string>>(() => new Set());
  const [at, setAt] = useState({ step, i: 0 });
  const i = at.step === step ? at.i : 0;
  const play = live && !reduce;
  useEffect(() => {
    if (!script) return;
    const done = script.slice(0, play ? step : step + 1).flat();
    setFx(new Set(done.map((a) => a.fx)));
  }, [script, step, play]);
  useEffect(() => {
    const win = host.current as (HTMLDivElement & { cue?: Cue | null }) | null;
    const act = script?.[step]?.[i];
    if (!win || !act || !play) return;
    const timers: number[] = [];
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      setFx((f) => new Set(f).add(act.fx));
      timers.push(window.setTimeout(() => setAt({ step, i: i + 1 }), 520));
    };
    const el = act.hit ? win.querySelector(`[data-hit="${act.hit}"]`) : null;
    if (!el) {
      timers.push(window.setTimeout(fire, 380));
      return () => timers.forEach((t) => clearTimeout(t));
    }
    const cue: Cue = { el, click: !!act.click, at: act.at, fire };
    win.cue = cue;
    timers.push(window.setTimeout(fire, 2600));
    return () => {
      timers.forEach((t) => clearTimeout(t));
      if (win.cue === cue) win.cue = null;
    };
  }, [script, step, i, play, host]);
  return fx;
}

/** A Mac window around a real recording. Until one lands, a still scene of
 * the app stands in, worked step by step by the demo's agent. */
export function Window({
  app,
  clip,
  active,
  scene,
  step = 0,
  agent,
}: {
  app: string;
  clip?: Clip;
  active: boolean;
  scene?: string;
  step?: number;
  agent?: number;
}) {
  const { paused, reduce } = useMotionPause();
  const film = useRef<HTMLVideoElement>(null);
  const win = useRef<HTMLDivElement>(null);
  const sc = clip || !scene ? undefined : SCENES[scene];
  const fx = useScene(sc?.script, step, active, win);
  useEffect(() => {
    const v = film.current;
    if (!v) return;
    if (active && !paused && !reduce) void v.play().catch(() => {});
    else v.pause();
  }, [active, paused, reduce]);
  return (
    <div className="sd-win" ref={win} data-agent={agent}>
      <div className="sd-bar" aria-hidden="true">
        <i />
        <i />
        <i />
        <span>{app}</span>
      </div>
      <div className="sd-screen">
        {clip ? (
          <video
            ref={film}
            src={clip.src}
            poster={clip.poster}
            muted
            loop
            playsInline
            preload="none"
            controls={reduce}
            aria-hidden={!reduce}
          />
        ) : sc ? (
          <sc.View fx={fx} />
        ) : (
          <div className="sd-slot">
            <b>Recording in progress</b>
          </div>
        )}
      </div>
    </div>
  );
}

/** Remy, the footer's own character, hearing the line as it is said: it
 * listens while the demo comes into view, gives the footer's little hop, and
 * settles. */
function Listener({ on }: { on: boolean }) {
  const { paused, reduce } = useMotionPause();
  const [state, setState] = useState<CharacterState>("idle");
  useEffect(() => {
    if (!on || paused || reduce) {
      setState("idle");
      return;
    }
    setState("listening");
    const heard = setTimeout(() => setState("done"), 1900);
    const rest = setTimeout(() => setState("idle"), 2900);
    return () => {
      clearTimeout(heard);
      clearTimeout(rest);
    };
  }, [on, paused, reduce]);
  return (
    <span className="sd-mark" aria-hidden="true">
      <RemyCharacter size={30} state={state} voice={state === "listening"} />
    </span>
  );
}

/* One demo per screen, after heyclicky: the spoken request in a bubble, the
   real recording in a window, and the steps beside it changing as you scroll.
   The section pins (CSS sticky) and Motion's useScroll (MIT) maps the scroll
   through it to a step. The window rises in on a CSS view timeline, so the
   entrance runs on the compositor. Under Reduce Motion and on narrow screens it lays out
   still, every step shown. */
function ScrollDemo({ demo }: { demo: Demo }) {
  const ref = useRef<HTMLElement>(null);
  const [step, setStep] = useState(0);
  const [inView, setInView] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const { reduce } = useMotionPause();
  const last = demo.steps.length - 1;
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start start", "end end"],
  });
  useMotionValueEvent(scrollYProgress, "change", (p) => {
    if (!narrow) setStep(Math.min(last, Math.floor(p * demo.steps.length)));
  });
  /* Narrow screens don't pin, so the steps play on a clock once in view. */
  useEffect(() => {
    const q = window.matchMedia("(max-width: 860px)");
    const sync = () => setNarrow(q.matches);
    sync();
    q.addEventListener("change", sync);
    return () => q.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (!narrow || !inView) return;
    if (reduce) {
      setStep(last);
      return;
    }
    setStep(0);
    const t = window.setInterval(
      () => setStep((s) => Math.min(last, s + 1)),
      3400,
    );
    return () => window.clearInterval(t);
  }, [narrow, inView, reduce, last]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seen = new IntersectionObserver(
      ([e]) => setInView(e.isIntersecting),
      {
        threshold: 0.25,
      },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return (
    <section
      ref={ref}
      className="sd"
      style={{ "--n": demo.steps.length } as React.CSSProperties}
      aria-labelledby={`sd-${demo.id}`}
    >
      <div className="sd-pin">
        <div className="sd-copy">
          <h3 id={`sd-${demo.id}`}>{demo.title}</h3>
          <p className="sd-said">
            <Listener on={inView} />
            <span>“{demo.said}”</span>
          </p>
          <ol className="sd-steps">
            {demo.steps.map((s, i) => (
              <li
                key={s}
                className={
                  i === step ? "is-on" : i < step ? "is-done" : undefined
                }
              >
                {s}
              </li>
            ))}
          </ol>
          {demo.note && <p className="sd-note">{demo.note}</p>}
        </div>
        <div className="sd-stage">
          <Window
            app={demo.app}
            clip={demo.clip}
            active={inView}
            scene={demo.id}
            step={step}
            agent={demo.agent}
          />
        </div>
      </div>
    </section>
  );
}

export function ScrollDemos({ demos }: { demos: Demo[] }) {
  return (
    <div className="sd-list">
      {demos.map((d) => (
        <ScrollDemo key={d.id} demo={d} />
      ))}
    </div>
  );
}
