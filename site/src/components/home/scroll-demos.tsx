import { useMotionValueEvent, useScroll } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useMotionPause } from "@/components/remy/motion-pause";
import {
  type CharacterState,
  RemyCharacter,
} from "@/components/remy/remy-character";

/** A real screen recording of Remy, or nothing yet. */
export type Clip = { src: string; poster: string };

export type Demo = {
  id: string;
  said: string;
  title: string;
  steps: string[];
  app: string;
  clip?: Clip;
  note?: string;
};

/** A Mac window around a real recording. Without one, a plain slot says the
 * recording is still being made, so nothing drawn stands in for the product. */
export function Window({
  app,
  clip,
  active,
}: {
  app: string;
  clip?: Clip;
  active: boolean;
}) {
  const { paused, reduce } = useMotionPause();
  const film = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = film.current;
    if (!v) return;
    if (active && !paused && !reduce) void v.play().catch(() => {});
    else v.pause();
  }, [active, paused, reduce]);
  return (
    <div className="sd-win">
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
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start start", "end end"],
  });
  useMotionValueEvent(scrollYProgress, "change", (p) =>
    setStep(Math.min(demo.steps.length - 1, Math.floor(p * demo.steps.length))),
  );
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
          <Window app={demo.app} clip={demo.clip} active={inView} />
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
