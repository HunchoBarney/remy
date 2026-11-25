import { m, useMotionValueEvent, useScroll, useTransform } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useMotionPause } from "@/components/remy/motion-pause";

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
            <span>A real recording of Remy doing this on a Mac goes here.</span>
          </div>
        )}
      </div>
    </div>
  );
}

function Waveform() {
  return (
    <span className="sd-wave" aria-hidden="true">
      {Array.from({ length: 9 }, (_, i) => (
        <i key={i} style={{ animationDelay: `${-i * 0.11}s` }} />
      ))}
    </span>
  );
}

/* One demo per screen, after heyclicky: the spoken request in a bubble, the
   real recording in a window, and the steps beside it changing as you scroll.
   The section pins (CSS sticky) and Motion's useScroll (MIT) maps the scroll
   through it to a step. Under Reduce Motion and on narrow screens it lays out
   still, every step shown. */
function ScrollDemo({ demo, index }: { demo: Demo; index: number }) {
  const ref = useRef<HTMLElement>(null);
  const [step, setStep] = useState(0);
  const [inView, setInView] = useState(false);
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start start", "end end"],
  });
  const { scrollYProgress: enter } = useScroll({
    target: ref,
    offset: ["start end", "start start"],
  });
  const scale = useTransform(enter, [0, 1], [0.86, 1]);
  const y = useTransform(enter, [0, 1], [96, 0]);
  const opacity = useTransform(enter, [0, 0.6], [0.3, 1]);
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
          <p className="sd-said">
            <Waveform />
            <span>“{demo.said}”</span>
          </p>
          <h3 id={`sd-${demo.id}`}>
            <span className="sd-num">{String(index + 1).padStart(2, "0")}</span>
            {demo.title}
          </h3>
          <ol className="sd-steps">
            {demo.steps.map((s, i) => (
              <li key={s} className={i === step ? "is-on" : undefined}>
                {s}
              </li>
            ))}
          </ol>
          {demo.note && <p className="sd-note">{demo.note}</p>}
        </div>
        <m.div className="sd-stage" style={{ scale, y, opacity }}>
          <Window app={demo.app} clip={demo.clip} active={inView} />
        </m.div>
      </div>
    </section>
  );
}

export function ScrollDemos({ demos }: { demos: Demo[] }) {
  return (
    <div className="sd-list">
      {demos.map((d, i) => (
        <ScrollDemo key={d.id} demo={d} index={i} />
      ))}
    </div>
  );
}
