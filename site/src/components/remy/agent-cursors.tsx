import { useEffect, useRef } from "react";
import { CuaCursor } from "@/components/remy/cua-cursor";

/* Four of Remy's agents walk the visitor down the page to the invite: the
   Cua driver's cursor in the logo's colours, each with its task tag. They
   arrive as a crew and click the Home window's suggestions, pick spoken
   commands off the moving rows, click into a demo, hop through the apps,
   all click Request an invite, and finally rest round Remy in the footer.
   Between those moments they wait in the side margins. Every move is a
   spring, so a new target keeps the speed a cursor already has; once a
   cursor lands it is pinned to its target's own motion rather than chasing
   it. Nothing real is clicked: a click presses the cursor, rings the spot
   and presses the thing under it. One rAF loop writes transforms; layout is
   read when a cursor picks a target, plus one rect a frame for a demo window
   that moves with the scroll. Under Reduce Motion they stand still in the
   side margins on wide screens and are hidden on phones. */

const AGENTS = [
  { tag: "Inbox", color: "#507EEC", k: 190, z: 0.76 },
  { tag: "Groceries", color: "#B8DC36", k: 235, z: 0.72 },
  { tag: "Calendar", color: "#F784AA", k: 170, z: 0.8 },
  { tag: "Invoice", color: "#E85262", k: 210, z: 0.74 },
];
/* The suggestion chips in the Home window screenshot (1082 x 720), as
   fractions of the image: Brief me on today, Draft replies, Tidy my
   windows, Play my Focus playlist. */
const HOME_CHIPS = [
  [0.268, 0.322],
  [0.418, 0.322],
  [0.57, 0.322],
  [0.695, 0.322],
];
/* Logos on the spoken commands that have no tile in the app grid. */
const NAMED: Record<string, string> = { apple: "macOS" };
const REST_CLEAR =
  "main h1, main h2, main h3, main p, .h-ctas, .h-final-form, .h-said, .sd-said, .sd-steps, .sd-win, .h-presence, .h-cards, .h-logos, footer a, .rf__copy";
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/* App-grid clicks land on a shared beat, each agent a little behind the last. */
const BEAT = 1700;

type V = { x: number; y: number };
/** A marquee row's own animation, so a cursor rides a pill exactly. */
type Ride = {
  anim: Animation;
  travel: number;
  base: number;
  last: number;
  turns: number;
};
/** A block that moves on its own (a pinned demo window), read once a frame. */
type Live = { el: Element; fx: number; fy: number };
type Aim = { doc: boolean; p: V; ride?: Ride; live?: Live; hide?: boolean };
type GoStep = {
  go: (s: GoStep) => Aim | null;
  /** Click on arrival; a string also becomes the tag. */
  click?: string | null;
  press?: Element | null;
  lift?: Element | null;
  hold?: number;
  sync?: boolean;
};
type Step = { wait: number } | GoStep;
type Mode = "free" | "hero" | "said" | "demo" | "apps" | "invite" | "park";
const RANK: Record<Mode, number> = {
  free: 0,
  hero: 1,
  said: 2,
  demo: 2,
  apps: 2,
  invite: 4,
  park: 5,
};
type Agent = {
  i: number;
  el: HTMLElement;
  arrow: Element;
  tag: HTMLElement;
  ripple: HTMLElement;
  p: V;
  v: V;
  drawn: V;
  aim: Aim | null;
  prev: V | null;
  locked: boolean;
  way: V | null;
  wayDoc: boolean;
  wayD: number;
  step: GoStep | null;
  t0: number;
  plan: Step[];
  until: number;
  mode: Mode;
  label: string;
  lit: Element | null;
  goal: Element | null;
  last: Element[];
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const slugOf = (el: Element) =>
  el
    .querySelector("img")
    ?.getAttribute("src")
    ?.split("/")
    .pop()
    ?.replace(".svg", "") ?? "";

export default function AgentCursors() {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let vw = window.innerWidth;
    let vh = window.innerHeight;
    let sy = window.scrollY;
    const phone = vw < 761;
    const VMAX = phone ? 1700 : 2300;
    const AMAX = phone ? 16000 : 24000;
    const timers: number[] = [];
    const starts: V[] = [
      { x: -150, y: 0.3 * vh },
      { x: vw + 80, y: 0.25 * vh },
      { x: -150, y: 0.8 * vh },
      { x: vw + 80, y: 0.85 * vh },
    ];
    const crew: Agent[] = [...root.querySelectorAll<HTMLElement>(".ac")].map(
      (el, i) => ({
        i,
        el,
        arrow: el.querySelector(".ac-arrow")!,
        tag: el.querySelector<HTMLElement>(".ac-tag")!,
        ripple: el.querySelector<HTMLElement>(".ac-ripple")!,
        p: { ...starts[i] },
        v: { x: 0, y: 0 },
        drawn: { x: 0, y: 0 },
        aim: null,
        prev: null,
        locked: false,
        way: null,
        wayDoc: false,
        wayD: 0,
        step: null,
        t0: 0,
        plan: [],
        until: 0,
        mode: "free",
        label: AGENTS[i].tag,
        lit: null,
        goal: null,
        last: [],
      }),
    );

    const rect = (el: Element | null | undefined) =>
      el ? el.getBoundingClientRect() : null;
    const clear = (p: V, rs: DOMRect[]) =>
      rs.every(
        (r) =>
          p.x + 112 < r.left - 8 ||
          p.x - 16 > r.right + 8 ||
          p.y + 52 < r.top - 8 ||
          p.y - 14 > r.bottom + 8,
      );

    /* ---------- Where a cursor is headed ---------- */
    let liveRects = new Map<Element, DOMRect>();
    const where = (aim: Aim): V => {
      if (aim.live) {
        const { el, fx, fy } = aim.live;
        let r = liveRects.get(el);
        if (!r) {
          r = el.getBoundingClientRect();
          liveRects.set(el, r);
        }
        return { x: r.left + r.width * fx, y: r.top + r.height * fy };
      }
      let x = aim.p.x;
      const ride = aim.ride;
      if (ride) {
        const pr = ride.anim.effect?.getComputedTiming().progress;
        if (typeof pr === "number") {
          if (pr - ride.last > 0.5) ride.turns -= 1;
          else if (pr - ride.last < -0.5) ride.turns += 1;
          ride.last = pr;
        }
        x -= (ride.last + ride.turns - ride.base) * ride.travel;
      }
      return { x, y: aim.doc ? aim.p.y - sy : aim.p.y };
    };
    const rideOf = (chip: Element): Ride | undefined => {
      const copy = chip.closest(".marquee-copy");
      const anim = copy?.getAnimations()[0];
      const pr = anim?.effect?.getComputedTiming().progress;
      if (!copy || !anim || typeof pr !== "number") return undefined;
      const gap =
        parseFloat(getComputedStyle(copy.parentElement!).columnGap) || 12;
      return {
        anim,
        travel: copy.getBoundingClientRect().width + gap,
        base: pr,
        last: pr,
        turns: 0,
      };
    };

    /** A resting place in a side margin, clear of text and of the others. */
    const margin = (a: Agent): Aim => {
      const rs = [...document.querySelectorAll(REST_CLEAR)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.bottom > 0 && r.top < vh);
      const side = a.p.x < vw / 2 ? -1 : 1;
      let p: V = { x: 0, y: 0 };
      let found = false;
      for (let k = 0; k < 16; k++) {
        const left = (k < 8 ? side : -side) < 0;
        p = phone
          ? {
              x: left ? rand(40, 52) : vw - rand(62, 76),
              y: rand(0.2, 0.86) * vh,
            }
          : {
              x: left
                ? rand(64, Math.max(80, vw * 0.1))
                : vw - rand(130, Math.max(140, vw * 0.12)),
              y: rand(0.18, 0.84) * vh,
            };
        if (
          clear(p, rs) &&
          crew.every(
            (b) =>
              b === a ||
              Math.abs(b.p.x - p.x) > 110 ||
              Math.abs(b.p.y - p.y) > 64,
          )
        ) {
          found = true;
          break;
        }
      }
      /* On a phone the text runs edge to edge; with no clear spot the cursor
         waits out of sight. */
      return { doc: false, p, hide: phone && !found };
    };
    const rest = (a: Agent): GoStep => ({ go: () => margin(a) });

    /* ---------- Touches: lifts, clicks and tags ---------- */
    const unlift = (a: Agent) => {
      const el = a.lit;
      a.lit = null;
      if (el && !crew.some((b) => b.lit === el))
        el.removeAttribute("data-agent-on");
    };
    const lift = (a: Agent, el: Element) => {
      unlift(a);
      el.setAttribute("data-agent-on", "");
      a.lit = el;
    };
    /** Morph the tag to new text: the pill eases to its new width while the
     * old word lifts away and the new one rises in, all within 180 ms. */
    const label = (a: Agent, text: string) => {
      if (a.label === text) return;
      a.label = text;
      const tag = a.tag;
      tag.querySelectorAll(".ac-txt-out").forEach((el) => el.remove());
      const old = tag.querySelector<HTMLElement>(".ac-txt")!;
      const w0 = tag.offsetWidth;
      const next = document.createElement("span");
      next.className = "ac-txt";
      next.textContent = text;
      old.className = "ac-txt-out";
      tag.appendChild(next);
      const w1 = tag.offsetWidth || 1;
      try {
        tag.animate(
          [
            { transform: `scaleX(${(w0 / w1).toFixed(3)})` },
            { transform: "scaleX(1)" },
          ],
          {
            duration: 180,
            easing: EASE_OUT,
            pseudoElement: "::before",
          },
        );
      } catch {
        /* Older engines: the width simply changes. */
      }
      old
        .animate(
          [
            { opacity: 1, transform: "translateY(0)" },
            { opacity: 0, transform: "translateY(-4px)" },
          ],
          { duration: 110, easing: EASE_OUT, fill: "forwards" },
        )
        .finished.then(() => old.remove())
        .catch(() => {});
      next.animate(
        [
          { opacity: 0, transform: "translateY(4px)" },
          { opacity: 1, transform: "translateY(0)" },
        ],
        { duration: 180, easing: EASE_OUT },
      );
    };
    /** A visual click after a short settle: the arrow lifts a hair, presses,
     * rings the spot, and the thing underneath presses in with it. */
    const click = (
      a: Agent,
      el: Element | null | undefined,
      text: string | null | undefined,
      delay: number,
    ) => {
      if (text) timers.push(window.setTimeout(() => label(a, text), delay));
      a.arrow.animate(
        [
          { transform: "translate(0, 0) scale(1)" },
          { transform: "translate(-1px, -2px) scale(1.05)", offset: 0.25 },
          { transform: "translate(0.5px, 0.5px) scale(0.86)", offset: 0.5 },
          { transform: "translate(0, 0) scale(1.02)", offset: 0.78 },
          { transform: "translate(0, 0) scale(1)" },
        ],
        { duration: 300, delay, easing: "ease-in-out" },
      );
      const hit = delay + 150;
      a.ripple.animate(
        [
          { transform: "scale(0.3)", opacity: 0.75 },
          { transform: "scale(1.7)", opacity: 0 },
        ],
        { duration: 480, delay: hit, easing: EASE_OUT },
      );
      const up = el?.hasAttribute("data-agent-on") ? "translateY(-2px) " : "";
      el?.animate(
        [
          { transform: `${up}scale(1)` },
          { transform: `${up}scale(0.97)`, offset: 0.3 },
          { transform: `${up}scale(1)` },
        ],
        { duration: 340, delay: hit, easing: EASE_OUT },
      );
    };

    /* ---------- Steps ---------- */
    const start = (a: Agent, step: Step, now: number) => {
      if ("wait" in step) {
        a.until = now + step.wait;
        return;
      }
      const aim = step.go(step);
      if (!aim) return;
      const t = where(aim);
      if (t.y < -260 || t.y > vh + 260) return;
      a.el.removeAttribute("data-away");
      if (a.lit !== step.lift) unlift(a);
      a.aim = aim;
      a.step = step;
      a.t0 = now;
      a.locked = false;
      a.way = null;
      const dx = t.x - a.p.x;
      const dy = t.y - a.p.y;
      const d = Math.hypot(dx, dy);
      if (d > 220 && !aim.ride && !aim.live) {
        const bend = d * rand(0.1, 0.18) * (a.i % 2 ? 1 : -1);
        a.way = {
          x: a.p.x + dx * 0.5 - (dy / d) * bend,
          y: a.p.y + dy * 0.5 + (dx / d) * bend + (aim.doc ? sy : 0),
        };
        a.wayDoc = aim.doc;
        a.wayD = d;
      }
    };
    const arrive = (a: Agent, now: number) => {
      const s = a.step!;
      a.step = null;
      a.locked = !!a.aim && (a.aim.doc || !!a.aim.live);
      let busy = 0;
      if (s.lift) lift(a, s.lift);
      if (s.click !== undefined) {
        const delay = rand(70, 130);
        click(a, s.press ?? s.lift, s.click, delay);
        busy = delay + 300;
      }
      a.el.toggleAttribute("data-away", !!a.aim?.hide);
      a.until = now + busy + (s.hold ?? 0);
      if (s.sync)
        a.until =
          Math.ceil((now + busy + 650) / BEAT) * BEAT + a.i * 150 + rand(0, 80);
    };
    const assign = (a: Agent, mode: Mode, plan: Step[]) => {
      if (
        a.mode !== mode &&
        (a.mode === "said" ||
          a.mode === "apps" ||
          a.mode === "demo" ||
          a.mode === "invite")
      )
        label(a, AGENTS[a.i].tag);
      unlift(a);
      a.mode = mode;
      a.plan = plan;
      a.step = null;
      a.until = 0;
      a.goal = null;
      a.last = [];
    };

    /* ---------- The story, section by section ---------- */
    const hero = (a: Agent, k: number): Step[] => [
      { wait: 120 + k * 150 + rand(0, 80) },
      {
        click: null,
        go: () => {
          const r = rect(document.querySelector(".h-home"));
          if (!r) return null;
          const [fx, fy] = HOME_CHIPS[a.i];
          return {
            doc: true,
            p: { x: r.left + r.width * fx, y: r.top + r.height * fy + sy },
          };
        },
      },
    ];

    let appNames = new Map<string, string>();
    const nameOf = (chip: Element) => {
      if (!appNames.size)
        document
          .querySelectorAll(".h-logos li")
          .forEach((li) =>
            appNames.set(slugOf(li), li.textContent?.trim() ?? ""),
          );
      const slug = slugOf(chip);
      return appNames.get(slug) ?? NAMED[slug] ?? AGENTS[0].tag;
    };
    const saidStep = (a: Agent): GoStep => ({
      hold: rand(1400, 2300),
      go: (s) => {
        const rows = [...document.querySelectorAll(".h-said .mq")];
        const own = rows[a.i % rows.length];
        if (!own) return null;
        const ahead = a.i % 2 === 0 ? 1 : -1;
        const others = crew
          .filter((b) => b !== a && b.mode === "said")
          .map((b) => (b.aim ? where(b.aim) : b.p));
        let best: {
          chip: Element;
          x: number;
          y: number;
          score: number;
        } | null = null;
        for (const chip of document.querySelectorAll(".h-said .h-chip")) {
          const r = chip.getBoundingClientRect();
          if (r.top < 50 || r.bottom > vh - 30) continue;
          const row = chip.closest(".mq");
          for (const f of phone ? [0.3, 0.72] : [0.58]) {
            const x = r.left + r.width * f;
            const y = r.top + r.height * 0.62;
            if (x < vw * 0.1 + 20 || x > vw * 0.9 - 90) continue;
            if (
              others.some(
                (o) =>
                  Math.abs(o.x - x) < (phone ? 80 : 120) &&
                  Math.abs(o.y - y) < 40,
              )
            )
              continue;
            const lead = (row === rows[0]) === ahead > 0 ? x / vw : 1 - x / vw;
            const score =
              lead +
              Number(row === own) -
              Number(a.last.includes(chip)) +
              rand(0, 0.5) -
              Math.abs(x - a.p.x) / (vw * 3);
            if (!best || score > best.score) best = { chip, x, y, score };
          }
        }
        if (!best) {
          const r = rows[rows.length - 1].getBoundingClientRect();
          s.hold = 700;
          s.click = undefined;
          return {
            doc: true,
            p: { x: clamp(a.p.x, 60, vw - 120), y: r.bottom + 30 + sy },
          };
        }
        a.last = [...a.last.slice(-1), best.chip];
        s.lift = best.chip;
        s.click = nameOf(best.chip);
        return {
          doc: true,
          p: { x: best.x, y: best.y + sy },
          ride: rideOf(best.chip),
        };
      },
    });

    const appsStep = (a: Agent): GoStep => ({
      sync: true,
      go: (s) => {
        const tiles = [...document.querySelectorAll(".h-logos li")]
          .map((el) => [el, el.getBoundingClientRect()] as const)
          .filter(([, r]) => r.top > 70 && r.bottom < vh - 40);
        if (!tiles.length) return null;
        const L = Math.min(...tiles.map(([, r]) => r.left));
        const R = Math.max(...tiles.map(([, r]) => r.right));
        const Tp = Math.min(...tiles.map(([, r]) => r.top));
        const Bt = Math.max(...tiles.map(([, r]) => r.bottom));
        const taken = crew.filter((b) => b !== a).map((b) => b.goal);
        const pick = tiles
          .filter(([el]) => !taken.includes(el) && !a.last.includes(el))
          .map(([el, r]) => {
            const cx = (r.left + r.width / 2 - L) / (R - L || 1);
            const cy = (r.top + r.height / 2 - Tp) / (Bt - Tp || 1);
            const home =
              Number(cx < 0.5 === (a.i % 2 === 0)) +
              Number(cy < 0.5 === (a.i >> 1 === 0));
            return {
              el,
              r,
              score:
                home -
                Math.hypot(r.left - a.p.x, r.top - a.p.y) / 500 +
                rand(0, 0.8),
            };
          })
          .sort((p, q) => q.score - p.score)[0];
        if (!pick) return null;
        a.goal = pick.el;
        a.last = [...a.last.slice(-2), pick.el];
        s.lift = pick.el;
        s.click = pick.el.querySelector("span")?.textContent?.trim() ?? "";
        return {
          doc: true,
          p: {
            x: pick.r.left + rand(22, 34),
            y: pick.r.top + pick.r.height * 0.55 + sy,
          },
        };
      },
    });

    const demo = (a: Agent, win: Element): Step[] => [
      { wait: rand(0, 120) },
      {
        click: win.querySelector(".sd-bar span")?.textContent?.trim() || null,
        go: (s) => {
          s.press = win;
          return {
            doc: false,
            p: { x: 0, y: 0 },
            live: { el: win, fx: rand(0.36, 0.5), fy: rand(0.66, 0.74) },
          };
        },
      },
    ];

    const invite = (a: Agent, k: number): Step[] => [
      { wait: k * 150 + rand(0, 70) },
      {
        go: (s) => {
          const button = document.querySelector(
            ".h-final-form button[type=submit]",
          );
          const r = rect(button);
          if (!button || !r) return null;
          s.press = button;
          s.click = "Request an invite";
          const text = document.createRange();
          text.selectNodeContents(button);
          const t = text.getBoundingClientRect();
          const size = phone ? 30 : 40;
          const tw = phone ? 118 : 130;
          /* A full-width button: two inside its ends, either side of the
             label, and two under its bottom edge. A short one beside the
             email field: the crew clusters round its right end instead. */
          const spots =
            r.width > tw * 2.4
              ? [
                  {
                    x: Math.min(r.left + tw / 2 + 2, t.left - tw / 2 - 4),
                    y: r.top + 4,
                  },
                  {
                    x: Math.max(r.right - tw / 2 - 2, t.right + tw / 2 + 4),
                    y: r.top + 4,
                  },
                  { x: r.left + r.width * 0.3, y: r.bottom - 2 },
                  { x: r.right - r.width * 0.3, y: r.bottom - 2 },
                ]
              : [
                  { x: r.right, y: r.top + 6 },
                  { x: r.right + tw + 12, y: r.top + 10 },
                  { x: r.left + 34, y: r.bottom + 2 },
                  { x: r.right + 56, y: r.bottom + 14 },
                ];
          const c = spots[k];
          return {
            doc: true,
            p: {
              x: clamp(c.x, tw / 2 + 4, vw - tw / 2 - 4) - size * 0.25,
              y: c.y + sy,
            },
          };
        },
      },
    ];

    const park =
      (mark: Element) =>
      (a: Agent, k: number): Step[] => [
        { wait: k * 110 },
        {
          go: () => {
            const box = rect(mark);
            if (!box) return null;
            /* Remy sits at x 60, y 20, size 330 in the mark's 1440-wide viewBox. */
            const u = box.width / 1440;
            const R = 165 * u + (phone ? 24 : 44);
            const cx = box.left + 225 * u;
            const cy = box.top + 185 * u;
            if (phone) {
              const copy = rect(document.querySelector(".rf__copy"));
              return {
                doc: true,
                p: {
                  x: clamp(cx + R * 0.9 + 12 + (k % 2) * 88, 56, vw - 90),
                  y: (copy ? copy.bottom : cy - R) + 22 + (k >> 1) * 44 + sy,
                },
              };
            }
            const th = Math.PI * (1.1 + (0.8 * k) / 3);
            return {
              doc: true,
              p: {
                x: clamp(cx + R * 1.15 * Math.cos(th) - 10, 56, vw - 90),
                y: cy + R * Math.sin(th) + sy,
              },
            };
          },
        },
      ];

    /* ---------- Sections take the crew in turn ---------- */
    type Section = {
      mode: Mode;
      el: Element;
      plan: (a: Agent, k: number) => Step[];
    };
    const active = new Map<Element, Section>();
    const engage = (sec: Section) => {
      if (sec.mode === "demo") {
        const a =
          crew.find((b) => b.mode === "free") ??
          crew.find((b) => b.mode === "hero");
        if (a) {
          assign(a, "demo", sec.plan(a, 0));
          a.goal = sec.el;
        }
        return;
      }
      let k = 0;
      for (const a of crew)
        if (a.mode !== sec.mode && RANK[a.mode] <= RANK[sec.mode])
          assign(a, sec.mode, sec.plan(a, k++));
    };
    const release = (sec: Section) => {
      for (const a of crew)
        if (a.mode === sec.mode && (sec.mode !== "demo" || a.goal === sec.el))
          assign(a, "free", [{ wait: a.i * 90 }, rest(a)]);
      for (const other of [...active.values()].sort(
        (p, q) => RANK[q.mode] - RANK[p.mode],
      ))
        engage(other);
    };
    const plans: Record<string, (el: Element) => Section["plan"]> = {
      hero: () => hero,
      said: () => (a, k) => [{ wait: k * 130 + rand(0, 90) }],
      demo: (el) => (a) => demo(a, el),
      apps: () => (a, k) => [{ wait: k * 130 + rand(0, 90) }],
      invite: () => invite,
      park: (el) => park(el),
    };
    const kinds = new Map<Element, Mode>();
    const watch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const mode = kinds.get(e.target)!;
          const seen = e.intersectionRect.height;
          const h = e.boundingClientRect.height || 1;
          const ratio = e.intersectionRatio;
          const tall = mode === "said" || mode === "apps";
          const on =
            mode === "invite"
              ? seen >= h * 0.8
              : mode === "park"
                ? ratio >= 0.3
                : tall
                  ? seen >= Math.min(h * 0.6, vh * 0.5)
                  : ratio >= 0.5;
          const off =
            mode === "invite"
              ? seen < h * 0.3
              : mode === "park"
                ? !e.isIntersecting
                : tall
                  ? seen < Math.min(h * 0.2, vh * 0.15)
                  : ratio < 0.2;
          const sec = active.get(e.target);
          if (!sec && on) {
            const next = { mode, el: e.target, plan: plans[mode](e.target) };
            active.set(e.target, next);
            engage(next);
          } else if (sec && off) {
            active.delete(e.target);
            release(sec);
          }
        }
      },
      { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    const observe = () => {
      const list: [string, Mode][] = [
        [".h-home", "hero"],
        [".h-said", "said"],
        [".sd-win", "demo"],
        [".h-logos", "apps"],
        [".h-final-form", "invite"],
        [".rf__mark--live", "park"],
      ];
      for (const [sel, mode] of list)
        document.querySelectorAll(sel).forEach((el) => {
          if (kinds.has(el)) return;
          if (mode === "park" && el.getBoundingClientRect().width < 100) return;
          kinds.set(el, mode);
          watch.observe(el);
        });
    };

    const refill = (a: Agent) => {
      if (a.mode === "said") a.plan.push(saidStep(a));
      else if (a.mode === "apps") a.plan.push(appsStep(a));
      else if (
        a.mode === "free" &&
        !a.step &&
        (!a.aim || a.p.y < -70 || a.p.y > vh + 70)
      )
        a.plan.push(rest(a));
    };

    /* ---------- The loop ---------- */
    let raf = 0;
    let last = 0;
    let tick = 0;
    let lastSy = sy;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = last ? Math.min(50, now - last) / 1000 : 1 / 60;
      last = now;
      sy = window.scrollY;
      const dsy = sy - lastSy;
      lastSy = sy;
      liveRects = new Map();
      tick++;
      for (const a of crew) {
        if (!a.step && now >= a.until) {
          if (a.plan.length) start(a, a.plan.shift()!, now);
          else refill(a);
        }
        const t = a.aim ? where(a.aim) : a.p;
        const tv = a.prev
          ? { x: (t.x - a.prev.x) / dt, y: (t.y - a.prev.y) / dt }
          : { x: 0, y: 0 };
        a.prev = t;
        if (a.locked) {
          a.p = { ...t };
          a.v = tv;
        } else {
          if (a.mode === "free" && a.aim && !a.aim.doc && Math.abs(dsy) < 400)
            a.p.y -= dsy * 0.22;
          let goal = t;
          if (a.way) {
            const w = { x: a.way.x, y: a.wayDoc ? a.way.y - sy : a.way.y };
            if (
              Math.hypot(w.x - a.p.x, w.y - a.p.y) < a.wayD * 0.32 ||
              now - a.t0 > 900
            )
              a.way = null;
            else goal = w;
          }
          const k = AGENTS[a.i].k * (phone ? 0.9 : 1);
          const c = 2 * AGENTS[a.i].z * Math.sqrt(k);
          const n = Math.ceil(dt * 120);
          const h = dt / n;
          for (let j = 0; j < n; j++) {
            let ax = k * (goal.x - a.p.x) - c * (a.v.x - tv.x);
            let ay = k * (goal.y - a.p.y) - c * (a.v.y - tv.y);
            const am = Math.hypot(ax, ay);
            if (am > AMAX && ax * a.v.x + ay * a.v.y > 0) {
              ax *= AMAX / am;
              ay *= AMAX / am;
            }
            a.v.x += ax * h;
            a.v.y += ay * h;
            const sp = Math.hypot(a.v.x, a.v.y);
            if (sp > VMAX) {
              a.v.x *= VMAX / sp;
              a.v.y *= VMAX / sp;
            }
            a.p.x += a.v.x * h;
            a.p.y += a.v.y * h;
          }
          if (
            a.step &&
            !a.way &&
            ((Math.hypot(t.x - a.p.x, t.y - a.p.y) < 4 &&
              Math.hypot(a.v.x - tv.x, a.v.y - tv.y) < 80) ||
              now - a.t0 > 2200)
          )
            arrive(a, now);
        }
        if (Math.abs(a.p.x - a.drawn.x) + Math.abs(a.p.y - a.drawn.y) > 0.05) {
          a.drawn = { ...a.p };
          a.el.style.transform = `translate3d(${a.p.x.toFixed(1)}px, ${a.p.y.toFixed(1)}px, 0)`;
        }
      }
      if (tick % 120 === 0) observe();
    };

    if (reduce) {
      if (!phone)
        crew.forEach((a, k) => {
          const left = k % 2 === 0;
          const x = left
            ? Math.max(110, vw * 0.06)
            : vw - Math.max(130, vw * 0.07);
          const y = vh * (left ? [0.3, 0.72] : [0.22, 0.62])[k >> 1];
          a.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        });
      return;
    }

    observe();
    const onResize = () => {
      vw = window.innerWidth;
      vh = window.innerHeight;
    };
    const visibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        raf = 0;
      } else if (!raf) {
        last = 0;
        raf = requestAnimationFrame(frame);
      }
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", visibility);
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach((t) => clearTimeout(t));
      watch.disconnect();
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", visibility);
      for (const a of crew) unlift(a);
    };
  }, []);

  return (
    <div ref={layer} className="ac-layer" aria-hidden="true">
      {AGENTS.map((a) => (
        <div
          key={a.tag}
          className="ac"
          style={
            {
              "--c": a.color,
              transform: "translate3d(-200px, -200px, 0)",
            } as React.CSSProperties
          }
        >
          <div className="ac-face">
            <i className="ac-ripple" />
            <CuaCursor color={a.color} className="ac-arrow" />
            <span className="ac-tag">
              <span className="ac-txt">{a.tag}</span>
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}
