import { useEffect, useRef } from "react";
import { CuaCursor } from "@/components/remy/cua-cursor";

/* Remy's agents keep the visitor company: the Cua driver's cursor in each of
   the eight session colours, with its task tag. They never click or change
   anything. Each one wanders in its own way on a WAAPI keyframe loop, which
   the compositor runs. One rAF loop moves a whole cursor only while the page
   scrolls or a cursor is stepping out of the way of the headline, a button or
   the form, and it sleeps once everyone has settled. Under Reduce Motion they
   stand still in the side margins on wide screens and are hidden on phones. */

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const EASE_IN_OUT = "cubic-bezier(0.45, 0, 0.55, 1)";
const TAU = Math.PI * 2;

type Point = [number, number];
type Step = [Point, number, string?];

const at = ([x, y]: Point, k: number) =>
  `translate3d(${(x * k).toFixed(1)}px, ${(y * k).toFixed(1)}px, 0)`;

/** A smooth closed curve sampled densely, played linearly. */
const curve = (f: (t: number) => Point) => (k: number) =>
  Array.from({ length: 49 }, (_, i) => ({ transform: at(f(i / 48), k) }));

/** Moves between points, each step taking its own time and easing; a step to
 * the same point is a pause. */
const path = (start: Point, steps: Step[]) => (k: number) => {
  const total = steps.reduce((s, [, ms]) => s + ms, 0);
  let t = 0;
  const frames: Keyframe[] = [
    { transform: at(start, k), offset: 0, easing: steps[0][2] ?? "linear" },
  ];
  steps.forEach(([p, ms], i) => {
    t += ms;
    frames.push({
      transform: at(p, k),
      offset: t / total,
      easing: steps[i + 1]?.[2] ?? "linear",
    });
  });
  return frames;
};

const span = (steps: Step[]) => steps.reduce((s, [, ms]) => s + ms, 0);

const DART: Step[] = [
  [[42, -16], 420, EASE_OUT],
  [[42, -16], 1700],
  [[-8, 22], 380, EASE_OUT],
  [[-8, 22], 2300],
  [[34, 28], 440, EASE_OUT],
  [[34, 28], 1400],
  [[-28, -4], 400, EASE_OUT],
  [[-28, -4], 2000],
  [[0, 0], 420, EASE_OUT],
  [[0, 0], 1600],
];
const READ: Step[] = [
  [[46, -12], 2600, EASE_IN_OUT],
  [[-44, 4], 380, EASE_OUT],
  [[46, 4], 2600, EASE_IN_OUT],
  [[-44, 20], 380, EASE_OUT],
  [[46, 20], 2600, EASE_IN_OUT],
  [[-44, -12], 700, EASE_IN_OUT],
  [[-44, -12], 900],
];
const SCRIBBLE: Step[] = [
  [[34, 12], 2800, EASE_IN_OUT],
  [[42, 7], 110],
  [[30, 15], 110],
  [[43, 10], 110],
  [[31, 17], 110],
  [[38, 12], 110],
  [[38, 12], 1100],
  [[0, 0], 3000, EASE_IN_OUT],
  [[0, 0], 800],
];
const SCAN: Step[] = [
  [[44, -30], 850, EASE_IN_OUT],
  [[-44, -18], 850, EASE_IN_OUT],
  [[44, -6], 850, EASE_IN_OUT],
  [[-44, 6], 850, EASE_IN_OUT],
  [[44, 18], 850, EASE_IN_OUT],
  [[-44, -30], 1600, EASE_IN_OUT],
  [[-44, -30], 500],
];

/* The eight slot colours in order, each with its task and its way of moving.
   lag is how far a cursor trails the scroll, so the crew moves with some depth. */
const AGENTS = [
  {
    tag: "Inbox",
    color: "#507EEC",
    lag: 2.2,
    ms: 16000,
    moves: curve((t) => [
      56 * Math.sin(TAU * t),
      18 * Math.cos(TAU * t) + 10 * Math.sin(TAU * 2 * t),
    ]),
  },
  {
    tag: "Groceries",
    color: "#B8DC36",
    lag: 3.4,
    ms: span(DART),
    moves: path([-28, -4], DART),
  },
  {
    tag: "Calendar",
    color: "#F784AA",
    lag: 2.8,
    ms: 10000,
    moves: curve((t) => {
      const r = 30 + 8 * Math.sin(TAU * 3 * t);
      return [r * Math.cos(TAU * t), 0.8 * r * Math.sin(TAU * t)];
    }),
  },
  {
    tag: "Invoice",
    color: "#E85262",
    lag: 1.8,
    ms: span(READ),
    moves: path([-44, -12], READ),
  },
  {
    tag: "Playlist",
    color: "#F4B242",
    lag: 3.0,
    ms: 8000,
    moves: curve((t) => [22 * Math.sin(TAU * t), 8 * Math.sin(TAU * 4 * t)]),
  },
  {
    tag: "Flights",
    color: "#60DAAE",
    lag: 2.0,
    ms: 13000,
    moves: curve((t) => [56 * Math.sin(TAU * t), 22 * Math.sin(TAU * 2 * t)]),
  },
  {
    tag: "Notes",
    color: "#B284FF",
    lag: 2.6,
    ms: span(SCRIBBLE),
    moves: path([0, 0], SCRIBBLE),
  },
  {
    tag: "Research",
    color: "#4CCCE0",
    lag: 3.8,
    ms: span(SCAN),
    moves: path([-44, -30], SCAN),
  },
];
/* Phones keep four, smaller and closer to home. */
const PHONE = [0, 2, 5, 7];
/* What a cursor steps out of the way of. Wide screens have margins, so only
   the headings, buttons, form and demos count; on phones text fills the width,
   so a cursor keeps to the gaps between blocks and fades out when there is none. */
const AVOID =
  "main h1, main h2, .h-ctas a, .h-final-form input, .h-final-form button, .h-faq-icon, .h-presence, .h-said, .sd-said, .sd-copy h3, .sd-steps, footer a";
const AVOID_PHONE =
  "main h1, main h2, main h3, main p, .h-ctas, .h-final-form, .h-said, .h-presence, .h-cards li, .h-logos li, .h-faq-q, .sd-steps li";

/** Where each cursor lives in the viewport: down the two side margins,
 * alternating, so they never start on top of each other. */
function home(i: number, vw: number, vh: number, phone: boolean): Point {
  if (phone) {
    const slot = PHONE.indexOf(i);
    return [slot % 2 ? vw - 80 : 40, vh * [0.3, 0.5, 0.72, 0.9][slot]];
  }
  const left = i % 2 === 0;
  const x = left ? Math.max(110, vw * 0.06) : vw - Math.max(130, vw * 0.07);
  return [
    x,
    vh * (left ? [0.22, 0.48, 0.7, 0.9] : [0.16, 0.4, 0.62, 0.84])[i >> 1],
  ];
}

export default function AgentCursors() {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const cursors = [...root.children] as HTMLElement[];
    let vw = 0;
    let vh = 0;
    let phone = false;
    const near = new Set<Element>();
    const watch = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          e.isIntersecting ? near.add(e.target) : near.delete(e.target);
        wake();
      },
      { rootMargin: "120px 0px" },
    );
    const measure = () => {
      vw = window.innerWidth;
      vh = window.innerHeight;
      phone = vw < 761;
      watch.disconnect();
      near.clear();
      if (!reduce)
        document
          .querySelectorAll(phone ? AVOID_PHONE : AVOID)
          .forEach((el) => watch.observe(el));
    };
    measure();

    const shown = AGENTS.map((_, i) => !phone || PHONE.includes(i));
    const wander = reduce
      ? []
      : AGENTS.flatMap((a, i) => {
          if (!shown[i]) return [];
          const anim = cursors[i].firstElementChild!.animate(
            a.moves(phone ? 0.35 : 1),
            {
              duration: a.ms,
              iterations: Infinity,
            },
          );
          anim.currentTime = ((i * 0.37) % 1) * a.ms;
          return [anim];
        });

    const pos = AGENTS.map(() => ({ x: 0, y: 0, vx: 0, vy: 0 }));
    let lastY = window.scrollY;
    let vel = 0;
    let raf = 0;
    let last = 0;
    let first = true;

    const frame = (now: number) => {
      raf = 0;
      const dt = last ? Math.min(1 / 30, (now - last) / 1000) : 1 / 60;
      last = now;
      const sy = window.scrollY;
      vel += (sy - lastY - vel) * 0.25;
      lastY = sy;
      const e = phone
        ? { l: 48, r: 64, t: 16, b: 44 }
        : { l: 110, r: 120, t: 40, b: 76 };
      const avoid = [...near].flatMap((el) => {
        const r = el.getBoundingClientRect();
        return r.width
          ? [
              {
                l: r.left - 12,
                r: r.right + 12,
                t: r.top - 12,
                b: r.bottom + 12,
              },
            ]
          : [];
      });
      const hits = (x: number, y: number) =>
        avoid.some(
          (r) =>
            x + e.r > r.l && x - e.l < r.r && y + e.b > r.t && y - e.t < r.b,
        );
      const boxes: { i: number; x: number; y: number }[] = [];
      AGENTS.forEach((a, i) => {
        if (!shown[i]) return;
        const [hx, hy] = home(i, vw, vh, phone);
        let x = hx;
        let y = hy - (reduce ? 0 : Math.max(-70, Math.min(70, vel * a.lag)));
        for (let pass = 0; pass < 2; pass++)
          for (const r of avoid) {
            const l = x - e.l,
              rr = x + e.r,
              t = y - e.t,
              b = y + e.b;
            if (rr < r.l || l > r.r || b < r.t || t > r.b) continue;
            const ways: Point[] = [
              [r.l - rr, 0],
              [r.r - l, 0],
              [0, r.t - b],
              [0, r.b - t],
            ];
            const fits = ways.filter(
              ([dx, dy]) =>
                l + dx >= 0 && rr + dx <= vw && t + dy >= 0 && b + dy <= vh,
            );
            if (!fits.length) continue;
            fits.sort(
              (p, q) =>
                Math.abs(p[0]) +
                Math.abs(p[1]) -
                Math.abs(q[0]) -
                Math.abs(q[1]),
            );
            x += fits[0][0];
            y += fits[0][1];
          }
        boxes.push({ i, x, y });
      });
      for (let m = 0; m < boxes.length; m++)
        for (let n = m + 1; n < boxes.length; n++) {
          const p = boxes[m],
            q = boxes[n];
          const ox = e.l + e.r - Math.abs(p.x - q.x);
          const oy = e.t + e.b - Math.abs(p.y - q.y);
          if (ox <= 0 || oy <= 0) continue;
          const s = q.y >= p.y ? 1 : -1;
          p.y -= (s * oy) / 2;
          q.y += (s * oy) / 2;
        }
      let busy = Math.abs(vel) > 0.05;
      const k = 160;
      const c = 2 * Math.sqrt(k);
      for (const { i, x, y } of boxes) {
        const p = pos[i];
        if (first || reduce) {
          p.x = x;
          p.y = y;
        } else {
          p.vx += (k * (x - p.x) - c * p.vx) * dt;
          p.vy += (k * (y - p.y) - c * p.vy) * dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          if (
            Math.abs(x - p.x) + Math.abs(y - p.y) > 0.3 ||
            Math.abs(p.vx) + Math.abs(p.vy) > 0.3
          )
            busy = true;
        }
        cursors[i].style.transform =
          `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0)`;
        const away = hits(x, y);
        if (away !== cursors[i].hasAttribute("data-away"))
          cursors[i].toggleAttribute("data-away", away);
      }
      first = false;
      if (busy && !document.hidden) raf = requestAnimationFrame(frame);
      else last = 0;
    };
    const wake = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const remeasure = () => {
      measure();
      wake();
    };
    const visibility = () => {
      for (const anim of wander) document.hidden ? anim.pause() : anim.play();
      if (!document.hidden) wake();
    };
    const grown = new ResizeObserver(remeasure);
    grown.observe(document.body);
    if (!reduce) window.addEventListener("scroll", wake, { passive: true });
    window.addEventListener("resize", remeasure);
    document.addEventListener("visibilitychange", visibility);
    wake();
    return () => {
      cancelAnimationFrame(raf);
      grown.disconnect();
      watch.disconnect();
      window.removeEventListener("scroll", wake);
      window.removeEventListener("resize", remeasure);
      document.removeEventListener("visibilitychange", visibility);
      for (const anim of wander) anim.cancel();
    };
  }, []);

  return (
    <div ref={layer} className="ac-layer" aria-hidden="true">
      {AGENTS.map((a, i) => (
        <div
          key={a.tag}
          className="ac"
          data-phone={PHONE.includes(i) || undefined}
          style={
            {
              "--c": a.color,
              "--d": `${[0, 90, 150, 260, 310, 420, 470, 560][i]}ms`,
            } as React.CSSProperties
          }
        >
          <div className="ac-wander">
            <div className="ac-face">
              <CuaCursor color={a.color} className="ac-arrow" />
              <span className="ac-tag">{a.tag}</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
