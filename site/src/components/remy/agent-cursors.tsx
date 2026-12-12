import { home as homeShot } from "../../../product-shots.json";
import { useEffect, useRef } from "react";
import type { Cue } from "@/components/home/scroll-demos";
import { CuaCursor } from "@/components/remy/cua-cursor";
import { useMotionPause } from "@/components/remy/motion-pause";

/* Four of Remy's agents walk the visitor down the page to the invite: the
   Cua driver's cursor in the logo's colours, each with its task tag. In the
   hero they work the Home window at their own pace, reading cards and
   pressing its buttons. They pick spoken commands off the moving rows; in
   each demo the one agent whose task it is works the scene while the rest
   step aside; they hop through the apps, then converge once at the invite.
   Every move is a spring that keeps the cursor's velocity on retarget.
   One rAF loop writes transforms; reading the invite rect is shared by all four. */

const AGENTS = [
  { tag: "Reply", color: "#507EEC", k: 190, z: 0.76 },
  { tag: "Remind", color: "#B8DC36", k: 235, z: 0.72 },
  { tag: "Schedule", color: "#F784AA", k: 170, z: 0.8 },
  { tag: "Message", color: "#E85262", k: 210, z: 0.74 },
];
/* How long each agent lingers on a thing in the Home window, so the four
   keep their own pace. */
const PACE = [950, 1350, 1150, 1550];
/* Regions in the pinned Home gallery render: left, top, right, bottom and radius. */
const HOME: { r: [number, number, number, number, number]; press?: boolean }[] =
  [
    { r: [1947, 31, 2117, 76, 24] },
    { r: [453, 278, 981, 326, 14] },
    { r: [1053, 116, 2115, 201, 41] },
    { r: [1050, 291, 2120, 414, 24] },
    { r: [1048, 429, 2121, 546, 24] },
    { r: [1048, 558, 2121, 643, 24] },
    { r: [1049, 717, 2121, 907, 24] },
    { r: [1049, 922, 1577, 1194, 21] },
    { r: [1591, 923, 2122, 1196, 21] },
    { r: [451, 1076, 973, 1363, 14] },
    { r: [1050, 1204, 2121, 1255, 16] },
    { r: [15, 244, 408, 296, 13], press: true },
    { r: [15, 299, 408, 351, 13], press: true },
    { r: [15, 521, 408, 572, 13], press: true },
  ];
/* Logos on the spoken commands that have no tile in the app grid. */
const NAMED: Record<string, string> = { apple: "macOS" };
const REST_CLEAR =
  "main h1, main h2, main h3, main p, .h-ctas, .h-final-form, .h-said, .sd-said, .sd-steps, .sd-win, .h-logos, footer a, .rf__copy";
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
type Live = { el: Element; fx: number; fy: number; last?: V };
type Aim = { doc: boolean; p: V; ride?: Ride; live?: Live; hide?: boolean };
type GoStep = {
  go: (s: GoStep) => Aim | null;
  /** Click on arrival; a string also becomes the tag. */
  click?: string | null;
  press?: Element | null;
  lift?: Element | null;
  hold?: number;
  sync?: boolean;
  /** A Home window spot to ring on arrival. */
  spot?: number;
  /** A demo scene's cue, fired as the click lands. */
  cue?: Cue;
};
type Step = { wait: number } | GoStep;
type Mode = "free" | "hero" | "said" | "demo" | "apps" | "invite";
const RANK: Record<Mode, number> = {
  free: 0,
  hero: 1,
  said: 2,
  demo: 2,
  apps: 2,
  invite: 4,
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
  tagW: number;
  spot: number;
  seen: number[];
  cue: Cue | null;
  hit: HTMLElement | null;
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
  const { paused, reduce } = useMotionPause();
  const quiet = useRef(paused || reduce);
  const sync = useRef<(() => void) | null>(null);
  useEffect(() => {
    quiet.current = paused || reduce;
    sync.current?.();
  }, [paused, reduce]);
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    let vw = window.innerWidth;
    let vh = window.innerHeight;
    let sy = window.scrollY;
    /* Read from scroll events, not each frame: reading window.scrollY in the
     * loop forces a style and layout pass on every frame. */
    let scrollY = sy;
    let down = false;
    let jumped = false;
    const onScroll = () => {
      const next = window.scrollY;
      jumped ||= Math.abs(next - scrollY) > vh * 0.7;
      if (next !== scrollY) down = next > scrollY;
      scrollY = next;
      wake();
    };
    let phone = vw < 761;
    let resized = false;
    const timers = new Set<number>();
    const after = (ms: number, run: () => void) => {
      const id = window.setTimeout(() => {
        timers.delete(id);
        if (!quiet.current && !document.hidden) run();
      }, ms);
      timers.add(id);
    };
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
        tagW: 0,
        spot: -1,
        seen: [],
        cue: null,
        hit: null,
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
        if (!el.isConnected && aim.live.last) return aim.live.last;
        let r = liveRects.get(el);
        if (!r) {
          r = el.getBoundingClientRect();
          liveRects.set(el, r);
        }
        aim.live.last = { x: r.left + r.width * fx, y: r.top + r.height * fy };
        return aim.live.last;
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

    /** With no clear room the cursor steps off the nearest side and waits. */
    const away = (a: Agent): Aim => ({
      doc: false,
      p: { x: a.p.x < vw / 2 ? -90 : vw + 50, y: clamp(a.p.y, 90, vh - 90) },
      hide: true,
    });
    /** A resting place in a side margin, clear of text and of the others. */
    const margin = (a: Agent): Aim => {
      if (phone) return away(a);
      /* Inside the demos only the working agent is on screen. */
      const demos = rect(document.querySelector(".sd-list"));
      if (demos && demos.top < vh && demos.bottom > 0) return away(a);
      const rs = [...document.querySelectorAll(REST_CLEAR)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.bottom > 0 && r.top < vh);
      const side = a.p.x < vw / 2 ? -1 : 1;
      let p: V = { x: 0, y: 0 };
      let found = false;
      for (let k = 0; k < 16; k++) {
        const left = (k < 8 ? side : -side) < 0;
        p = {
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
              b.el.hasAttribute("data-away") ||
              (!crowds(a, p, b, b.p) &&
                !(b.aim && crowds(a, p, b, where(b.aim)))),
          )
        ) {
          found = true;
          break;
        }
      }
      return found ? { doc: false, p } : away(a);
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
      a.tagW = w1;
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
    const click = (a: Agent, el: Element | null | undefined, delay: number) => {
      a.arrow.animate(
        [
          { transform: "scale(1)", easing: EASE_OUT },
          {
            transform: "translate(0.5px, 0.5px) scale(0.86)",
            offset: 0.4,
            easing: EASE_OUT,
          },
          { transform: "scale(1)" },
        ],
        { duration: 260, delay },
      );
      const hit = delay + 100;
      a.ripple.animate(
        [
          { transform: "scale(0.3)", opacity: 0.75 },
          { transform: "scale(1.6)", opacity: 0 },
        ],
        { duration: 420, delay: hit, easing: EASE_OUT },
      );
      const up = el?.hasAttribute("data-agent-on") ? "translateY(-2px) " : "";
      el?.animate(
        [
          { transform: `${up}scale(1)`, easing: EASE_OUT },
          { transform: `${up}scale(0.97)`, offset: 0.35, easing: EASE_OUT },
          { transform: `${up}scale(1)` },
        ],
        { duration: 300, delay: hit },
      );
      return hit;
    };
    /** The ring an agent puts round what it is working on in the Home window. */
    const ringOn = (a: Agent, n: number) => {
      const film = document.querySelector(".h-film");
      const img = document.querySelector(".h-home");
      if (!film || !img) return;
      if (!a.hit) {
        a.hit = document.createElement("i");
        a.hit.className = "ac-hit";
        a.hit.style.setProperty("--c", AGENTS[a.i].color);
      }
      if (a.hit.parentElement !== film) film.appendChild(a.hit);
      const [l, t, r, b, rad] = HOME[n].r;
      Object.assign(a.hit.style, {
        left: `${(l / homeShot.width) * 100}%`,
        top: `${(t / homeShot.height) * 100}%`,
        width: `${((r - l) / homeShot.width) * 100}%`,
        height: `${((b - t) / homeShot.height) * 100}%`,
        borderRadius: `${(rad * img.clientWidth) / homeShot.width}px`,
      });
      a.hit.setAttribute("data-on", "");
    };
    const ringOff = (a: Agent) => a.hit?.removeAttribute("data-on");

    /* ---------- Steps ---------- */
    const start = (a: Agent, step: Step, now: number) => {
      if ("wait" in step) {
        a.until = now + step.wait;
        return;
      }
      const aim = step.go(step);
      if (!aim) {
        a.until = now + 250;
        return;
      }
      const t = where(aim);
      if (t.y < -260 || t.y > vh + 260) return;
      ringOff(a);
      /* A cursor left pinned to something far off screen starts its next move
         from the nearest edge instead of flying the whole way back. */
      if (a.p.y < -120 || a.p.y > vh + 120) {
        a.p = { x: a.p.x, y: clamp(a.p.y, -120, vh + 120) };
        a.v = { x: a.v.x * 0.3, y: 0 };
      }
      a.el.toggleAttribute("data-away", !!aim.hide);
      if (phone && a.mode === "hero" && (a.p.x < 0 || a.p.x > vw)) {
        a.p.y = t.y;
        a.v.y = 0;
      }
      if (
        a.mode === "apps" ||
        a.mode === "said" ||
        (phone && a.mode === "hero")
      ) {
        a.tag.setAttribute("data-hide", "");
      } else if (a.mode !== "invite") a.tag.removeAttribute("data-hide");
      if (a.lit !== step.lift) unlift(a);
      a.aim = aim;
      a.prev = null;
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
      if (a.mode === "apps" || a.mode === "said") {
        const name =
          s.click || s.lift?.querySelector("span")?.textContent?.trim();
        if (name) {
          label(a, name);
          a.tag.removeAttribute("data-hide");
        }
      }
      if (s.spot !== undefined) {
        /* In the Home window the tag fades while the cursor works, so it
           never rests over the window's text. */
        if (a.mode === "hero") a.tag.setAttribute("data-hide", "");
        ringOn(a, s.spot);
        if (s.click !== undefined) s.press = a.hit;
      }
      if (s.click !== undefined) {
        const delay = rand(70, 130);
        const el = s.press ?? s.lift;
        const hit = click(a, el, delay);
        const cue = s.cue;
        if (cue)
          after(hit, () => {
            if (a.cue === cue) cue.fire();
          });
        busy = delay + 300;
      } else s.cue?.fire();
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
      ringOff(a);
      if (a.mode === "invite" && mode !== "invite")
        a.tag.removeAttribute("data-hide");
      if (a.mode === "hero" && mode !== "hero")
        a.tag.removeAttribute("data-hide");
      a.spot = -1;
      a.cue = null;
      a.mode = mode;
      a.aim = null;
      a.prev = null;
      a.way = null;
      a.locked = false;
      a.plan = plan;
      a.step = null;
      a.until = 0;
      a.goal = null;
      a.last = [];
    };

    /* ---------- The story, section by section ---------- */
    /** Room a cursor and its tag take up, so two never stack. */
    const crowds = (a: Agent, p: V, b: Agent, q: V) =>
      Math.abs(p.x - q.x) < (a.tagW + b.tagW) / 2 + 18 &&
      Math.abs(p.y - q.y) < (phone ? 54 : 66);
    const hero = (a: Agent, k: number): Step[] =>
      phone && a.i > 1
        ? [{ go: () => away(a) }]
        : [{ wait: 120 + k * 170 + rand(0, 90) }];
    /** The next thing in the Home window: one nobody else is on, a hand's
     * reach away, clear of the others and of where they are headed. */
    const heroStep = (a: Agent): GoStep => ({
      hold: PACE[a.i] * rand(0.8, 1.25),
      go: (s) => {
        const r = rect(document.querySelector(".h-home"));
        if (!r) return null;
        const u = r.width / homeShot.width;
        const others = crew.filter(
          (b) => b !== a && !b.el.hasAttribute("data-away"),
        );
        let best = -1;
        let bestP: V = a.p;
        let bestScore = -Infinity;
        for (let n = 0; n < HOME.length; n++) {
          const {
            r: [l, t, rr, bb],
            press,
          } = HOME[n];
          if (others.some((b) => b.mode === "hero" && b.spot === n)) continue;
          const w = rr - l;
          const h = bb - t;
          const p = {
            x:
              r.left +
              u *
                (press ? l + Math.min(w * 0.42, 70) : l + w * rand(0.18, 0.45)),
            y: r.top + u * (press ? t + h * 0.62 : t + Math.min(h * 0.45, 70)),
          };
          if (p.y < 80 || p.y > vh - 70 || p.x < 16 || p.x > vw - 110) continue;
          if (
            others.some(
              (b) =>
                crowds(a, p, b, b.p) ||
                (b.aim ? crowds(a, p, b, where(b.aim)) : false),
            )
          )
            continue;
          const d = Math.hypot(p.x - a.p.x, p.y - a.p.y);
          const score =
            rand(0, 1) -
            Math.abs(d - 280) / 420 -
            (a.seen.includes(n) ? 1.6 : 0) -
            0.6 *
              others.filter((b) => b.aim && Math.abs(where(b.aim).y - p.y) < 40)
                .length;
          if (score > bestScore) {
            best = n;
            bestP = p;
            bestScore = score;
          }
        }
        if (best < 0) return null;
        a.spot = best;
        a.seen = [...a.seen.slice(-3), best];
        s.spot = best;
        s.click = HOME[best].press ? null : undefined;
        return { doc: true, p: { x: bestP.x, y: bestP.y + sy } };
      },
    });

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

    /** The demo's scene says what to touch next; its agent goes and does it. */
    const demoStep = (a: Agent): GoStep | null => {
      const win = a.goal as (Element & { cue?: Cue | null }) | null;
      const cue = win?.cue;
      if (!cue || cue === a.cue || !cue.el.isConnected) return null;
      a.cue = cue;
      return {
        cue,
        click: cue.click ? null : undefined,
        press: cue.click ? cue.el : null,
        go: () => ({
          doc: false,
          p: { x: 0, y: 0 },
          live: { el: cue.el, fx: cue.at?.[0] ?? 0.4, fy: cue.at?.[1] ?? 0.6 },
        }),
      };
    };

    /* ---------- Sections take the crew in turn ---------- */
    type Section = {
      mode: Mode;
      el: Element;
      plan: (a: Agent, k: number) => Step[];
    };
    const active = new Map<Element, Section>();
    const appGrid = document.querySelector(".h-logos");
    const lastTiles = [...(appGrid?.children ?? [])].slice(-4);
    const form = document.querySelector(".preview-invite");
    const button = form?.querySelector<HTMLButtonElement>(
      "button[type=submit]",
    );
    const invite = document.querySelector("#waitlist");
    const inviteTarget = button ?? invite;
    let inviteTop = inviteTarget
      ? inviteTarget.getBoundingClientRect().top + sy
      : Infinity;
    let nearing = false;
    let trailingApps = false;
    let played = false;
    let skipping = false;
    let inviteRunning = false;
    let gatheredAt = 0;
    let departingAt = 0;

    const endInvite = (immediate: boolean) => {
      inviteRunning = false;
      departingAt = performance.now();
      if (played) root.dataset.invitePhase = "cleared";
      else skipping = true;
      if (immediate) root.setAttribute("data-invite-quiet", "");
      for (const a of crew) {
        if (a.mode !== "invite") assign(a, "invite", []);
        a.plan = [];
        a.step = null;
        a.aim = null;
        a.v = { x: 0, y: 0 };
        a.el.setAttribute("data-away", "");
      }
    };

    const visibleAppActors = () =>
      crew.every(
        (a) =>
          a.mode === "apps" &&
          !a.el.hasAttribute("data-away") &&
          a.drawn.x > 8 &&
          a.drawn.x < vw - 22 &&
          a.drawn.y > 72 &&
          a.drawn.y < vh - 30,
      );

    const startInvite = () => {
      if (!button) return;
      played = inviteRunning = true;
      root.dataset.invitePhase = "approach";
      const width = button.getBoundingClientRect().width;
      const aim = (fx: number, fy: number): GoStep => ({
        go: () => ({
          doc: false,
          p: { x: 0, y: 0 },
          live: { el: button, fx, fy },
        }),
      });
      for (const a of crew) {
        for (const el of [a.arrow, a.ripple])
          el.getAnimations().forEach((animation) => animation.cancel());
        const lane =
          a.i % 2 === 0
            ? -(a.i === 0 ? 18 : 13) / width
            : 1 + (a.i === 1 ? 9 : 5) / width;
        assign(a, "invite", [
          { wait: [0, 135, 45, 95][a.i] },
          ...(phone ? [aim(lane, -1.56), aim(lane, -0.19)] : []),
          aim([0.21, 0.86, 0.43, 0.65][a.i], phone ? -0.19 : -0.24),
        ]);
        a.aim = { doc: true, p: { x: a.p.x, y: a.p.y + sy } };
        a.prev = null;
        a.locked = false;
        a.tag.setAttribute("data-hide", "");
        a.el.setAttribute("data-invite-actor", "");
      }
    };

    const engage = (sec: Section) => {
      if (sec.mode === "demo") {
        /* The agent whose task it is takes the scene; the rest step aside. */
        const own = crew[Number(sec.el.getAttribute("data-agent"))];
        const a =
          own && RANK[own.mode] <= RANK.demo
            ? own
            : crew.find((b) => b.mode === "free");
        if (!a) return;
        assign(a, "demo", sec.plan(a, 0));
        a.goal = sec.el;
        for (const b of crew)
          if (b !== a && RANK[b.mode] <= RANK.demo && b.mode !== "demo")
            assign(b, "free", [{ go: () => away(b) }]);
        return;
      }
      let k = 0;
      for (const a of crew)
        if (a.mode !== sec.mode && RANK[a.mode] <= RANK[sec.mode])
          assign(a, sec.mode, sec.plan(a, k++));
    };
    const release = (sec: Section) => {
      if (sec.mode === "apps") trailingApps = false;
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
      said: () => (a, k) =>
        phone && a.i > 1
          ? [{ go: () => away(a) }]
          : [{ wait: k * 130 + rand(0, 90) }],
      demo: () => () => [{ wait: rand(0, 120) }],
      apps: () => (a, k) => [{ wait: k * 130 + rand(0, 90) }],
    };
    const kinds = new Map<Element, Mode>();
    const watch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const mode = kinds.get(e.target)!;
          const seen = e.intersectionRect.height;
          const h = e.boundingClientRect.height || 1;
          const ratio = e.intersectionRatio;
          /* The hero window starts below the fold, so a third of it is enough. */
          const tall = mode === "said" || mode === "apps";
          const part = mode === "hero" ? 0.35 : 1;
          const on = tall
            ? seen >= Math.min(h * 0.6, vh * 0.5)
            : ratio >= 0.5 * part;
          const off = tall
            ? seen < Math.min(h * 0.2, vh * 0.15)
            : ratio < 0.2 * part;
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
        wake();
      },
      { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    const observe = () => {
      const list: [string, Mode][] = [
        [".h-home", "hero"],
        [".h-said", "said"],
        [".sd-win", "demo"],
        [".h-logos", "apps"],
      ];
      for (const [sel, mode] of list)
        document.querySelectorAll(sel).forEach((el) => {
          if (kinds.has(el)) return;
          kinds.set(el, mode);
          watch.observe(el);
        });
    };

    const refill = (a: Agent) => {
      if (a.mode === "hero") {
        if (!(phone && a.i > 1)) a.plan.push(heroStep(a));
      } else if (a.mode === "demo") {
        const s = demoStep(a);
        if (s) a.plan.push(s);
      } else if (a.mode === "said") {
        if (!phone || a.i < 2) a.plan.push(saidStep(a));
      } else if (a.mode === "apps") a.plan.push(appsStep(a));
      else if (
        a.mode === "free" &&
        !a.step &&
        (!a.aim || (!a.aim.hide && (a.p.y < -70 || a.p.y > vh + 70)))
      )
        a.plan.push(rest(a));
    };

    /* ---------- The loop ---------- */
    let raf = 0;
    let last = 0;
    const frame = (now: number) => {
      raf = 0;
      if (document.hidden || quiet.current) return;
      if (form?.contains(document.activeElement)) {
        root.setAttribute("data-invite-quiet", "");
        last = 0;
        return;
      }
      if (
        last &&
        now - last < 1000 / 60 - 1 &&
        !resized &&
        !jumped &&
        scrollY === sy
      ) {
        wake();
        return;
      }
      const jump = jumped;
      jumped = false;
      const delta = scrollY - sy;
      sy = scrollY;
      liveRects.clear();
      for (const a of crew) {
        if (a.aim?.doc || a.aim?.live) {
          a.p.y -= delta;
          if (a.prev) a.prev.y -= delta;
        }
      }
      if (resized || jump) {
        resized = false;
        trailingApps = false;
        if (!inviteRunning) {
          for (const a of crew) {
            if (a.mode === "invite") continue;
            a.tagW = a.tag.offsetWidth;
            a.v = { x: 0, y: 0 };
            if (jump) a.el.setAttribute("data-away", "");
            assign(a, "free", [rest(a)]);
          }
          for (const section of active.values()) engage(section);
        }
      }
      if (
        trailingApps &&
        !inviteRunning &&
        appGrid &&
        appGrid.getBoundingClientRect().bottom > vh + 32
      ) {
        trailingApps = false;
        for (const a of crew)
          if (a.mode === "apps") assign(a, "apps", [appsStep(a)]);
      }
      if (
        phone &&
        !trailingApps &&
        !played &&
        down &&
        !jump &&
        lastTiles.length === crew.length &&
        [...active.values()].some((sec) => sec.mode === "apps")
      ) {
        const edge = appGrid!.getBoundingClientRect().bottom;
        if (edge <= vh && edge > vh * 0.37) {
          trailingApps = true;
          for (const a of crew) {
            const tile = lastTiles[a.i];
            assign(a, "apps", [
              {
                hold: Infinity,
                lift: tile,
                go: () => ({
                  doc: false,
                  p: a.p,
                  live: { el: tile, fx: 0.17, fy: 0.55 },
                }),
              },
            ]);
            a.prev = null;
          }
        }
      }
      const inviteRect =
        inviteTarget?.isConnected &&
        (jump || nearing || inviteRunning || sy >= inviteTop - vh)
          ? inviteTarget.getBoundingClientRect()
          : null;
      if (inviteRect) inviteTop = inviteRect.top + sy;
      if (!played && !skipping && sy > inviteTop - (button ? 66 : vh - 30))
        endInvite(true);
      if (
        form &&
        button &&
        inviteRect &&
        !skipping &&
        (nearing || inviteRunning)
      ) {
        const r = inviteRect;
        const canUse =
          button.isConnected &&
          !button.disabled &&
          !form.contains(document.activeElement);
        if (
          inviteRunning &&
          (!canUse || jump || r.top < 66 || r.bottom > vh + 10)
        ) {
          endInvite(true);
        } else if (!played && r.bottom < vh - 14 && r.bottom > 66) {
          if (canUse && down && !jump && visibleAppActors()) startInvite();
          else if (r.top < vh * 0.78 || !canUse) {
            endInvite(true);
          }
        }
      }
      if (
        inviteRunning &&
        crew.every((a) => a.mode === "invite" && a.locked && !a.plan.length)
      ) {
        if (!gatheredAt) {
          gatheredAt = now;
          root.dataset.invitePhase = "settled";
        } else if (now - gatheredAt > 220) endInvite(false);
      }
      if (
        !inviteRunning &&
        (played || skipping) &&
        scrollY >= inviteTop - vh + 30
      ) {
        if (
          now < departingAt + 220 &&
          !root.hasAttribute("data-invite-quiet")
        ) {
          wake();
        } else {
          root.setAttribute("data-invite-quiet", "");
          last = 0;
        }
        return;
      }
      if (
        !inviteRunning &&
        (played || skipping) &&
        crew.some((a) => a.mode === "invite")
      ) {
        skipping = false;
        for (const a of crew) {
          a.el.removeAttribute("data-invite-actor");
          assign(a, "free", [{ wait: a.i * 45 }, rest(a)]);
        }
        for (const section of active.values()) engage(section);
      }
      root.removeAttribute("data-invite-quiet");
      const dt = last ? clamp(now - last, 1, 50) / 1000 : 1 / 60;
      last = now;
      const footH = phone ? 46 : 58;
      const AMAX = phone ? 12000 : 24000;
      const VMAX = phone ? 1250 : 2300;
      for (const a of crew) {
        if (
          a.mode === "apps" &&
          a.until !== Infinity &&
          a.aim?.doc &&
          a.locked &&
          (a.aim.p.y - sy < 96 || a.aim.p.y - sy > vh - 25)
        ) {
          a.plan = [appsStep(a)];
          a.until = now;
        }
        if (!a.step && now >= a.until) {
          if (a.plan.length) {
            if (a.mode === "invite") a.prev = null;
            start(a, a.plan.shift()!, now);
          } else refill(a);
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
          /* A cursor in flight is pushed clear of any other it would cover. */
          let px = 0;
          let py = 0;
          if (
            a.mode !== "invite" &&
            !(a.mode === "apps" && trailingApps) &&
            !a.el.hasAttribute("data-away")
          )
            for (const b of crew) {
              if (b === a || b.el.hasAttribute("data-away")) continue;
              const dx = a.p.x - b.p.x;
              const dy = a.p.y - b.p.y;
              const ox = (a.tagW + b.tagW) / 2 + 12 - Math.abs(dx);
              const oy = footH - Math.abs(dy);
              if (ox <= 0 || oy <= 0) continue;
              const side = a.i < b.i ? -1 : 1;
              if (ox < oy) px += (Math.sign(dx) || side) * ox;
              else py += (Math.sign(dy) || side) * oy;
            }
          const k = AGENTS[a.i].k * (phone ? 0.9 : 1);
          const c = 2 * AGENTS[a.i].z * Math.sqrt(k);
          const n = Math.ceil(dt * 120);
          const h = dt / n;
          for (let j = 0; j < n; j++) {
            let ax = k * (goal.x - a.p.x) - c * (a.v.x - tv.x) + 260 * px;
            let ay = k * (goal.y - a.p.y) - c * (a.v.y - tv.y) + 260 * py;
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
            Math.hypot(t.x - a.p.x, t.y - a.p.y) < 4 &&
            Math.hypot(a.v.x - tv.x, a.v.y - tv.y) < 80
          )
            arrive(a, now);
          else if (a.step && now - a.t0 > 2200) {
            a.step = null;
            a.aim = null;
            a.v = { x: 0, y: 0 };
            if (inviteRunning) endInvite(true);
          }
        }
      }
      for (const a of crew) {
        if (
          delta ||
          Math.abs(a.p.x - a.drawn.x) + Math.abs(a.p.y - a.drawn.y) > 0.05
        ) {
          a.drawn = { ...a.p };
          a.el.style.transform = `translate3d(${a.p.x.toFixed(1)}px, ${(a.p.y + sy).toFixed(1)}px, 0)`;
        }
      }
      if (
        active.size ||
        inviteRunning ||
        crew.some((a) => a.step || a.plan.length)
      )
        wake();
      else last = 0;
    };

    const wake = () => {
      if (!raf && !document.hidden && !quiet.current) {
        raf = requestAnimationFrame(frame);
      }
    };
    for (const a of crew) a.tagW = a.tag.offsetWidth;
    observe();
    const onResize = () => {
      resized ||= vw !== window.innerWidth;
      vw = window.innerWidth;
      vh = window.innerHeight;
      phone = vw < 761;
      scrollY = window.scrollY;
      if (inviteTarget?.isConnected)
        inviteTop = inviteTarget.getBoundingClientRect().top + window.scrollY;
      wake();
    };
    const visibility = () => {
      if (document.hidden || quiet.current) {
        if (inviteRunning) endInvite(true);
        cancelAnimationFrame(raf);
        raf = 0;
        last = 0;
      } else {
        resized = true;
        wake();
      }
    };
    const quietInvite = () => {
      if (!inviteRunning && !nearing) return;
      played = true;
      endInvite(true);
    };
    const inviteObserver = new IntersectionObserver(
      ([entry]) => {
        nearing = entry.isIntersecting;
        if (inviteRunning && !nearing) endInvite(true);
        wake();
      },
      { rootMargin: "0px 0px 70px" },
    );
    if (invite) inviteObserver.observe(invite);
    form?.addEventListener("focusin", quietInvite);
    form?.addEventListener("focusout", wake);
    form?.addEventListener("pointerdown", quietInvite);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    sync.current = visibility;
    visibility();
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach((t) => clearTimeout(t));
      watch.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll);
      inviteObserver.disconnect();
      form?.removeEventListener("focusin", quietInvite);
      form?.removeEventListener("focusout", wake);
      form?.removeEventListener("pointerdown", quietInvite);
      document.removeEventListener("visibilitychange", visibility);
      sync.current = null;
      for (const a of crew) {
        unlift(a);
        a.hit?.remove();
      }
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
