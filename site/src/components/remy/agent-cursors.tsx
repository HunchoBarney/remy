import { home as homeShot } from "../../../product-shots.json";
import { useEffect, useRef } from "react";
import type { Cue } from "@/components/home/scroll-demos";
import { CuaCursor } from "@/components/remy/cua-cursor";

/* Four of Remy's agents walk the visitor down the page to the invite: the
   Cua driver's cursor in the logo's colours, each with its task tag. In the
   hero they work the Home window at their own pace, reading cards and
   pressing its buttons. They pick spoken commands off the moving rows; in
   each demo the one agent whose task it is works the scene while the rest
   step aside; they hop through the apps, all press Request a beta invite, and
   finally rest round Remy in the footer. Every move is a spring, so a new
   target keeps the speed a cursor already has, and a cursor in flight is
   pushed clear of the others so two never stack. Once a cursor lands it is
   pinned to its target's own motion rather than chasing it. Nothing real is
   clicked: a click presses the cursor, rings the spot and presses the thing
   under it. One rAF loop writes transforms; layout is read when a cursor
   picks a target, plus one rect a frame for a target inside a pinned demo.
   Under Reduce Motion they stand still in the side margins on wide screens
   and are hidden on phones. */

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
const INVITE = "Request a beta invite";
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
  /** The invite: where the tag fans out to once the name changes. */
  fan?: { x: number; y: number } | null;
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
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let vw = window.innerWidth;
    let vh = window.innerHeight;
    let sy = window.scrollY;
    /* Read from scroll events, not each frame: reading window.scrollY in the
     * loop forces a style and layout pass on every frame. */
    let scrollY = sy;
    const onScroll = () => {
      scrollY = window.scrollY;
    };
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
    const click = (
      a: Agent,
      el: Element | null | undefined,
      text: string | null | undefined,
      delay: number,
    ) => {
      if (text) timers.push(window.setTimeout(() => label(a, text), delay));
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
    /** A press on the invite button spreads from the exact point it landed. */
    const wave = (a: Agent, el: Element, at: number) => {
      const r = el.getBoundingClientRect();
      const w = document.createElement("i");
      w.className = "ac-wave";
      w.style.setProperty("--c", AGENTS[a.i].color);
      w.style.left = `${a.p.x - r.left}px`;
      w.style.top = `${a.p.y - r.top}px`;
      el.appendChild(w);
      w.animate(
        [
          { transform: "translate(-50%, -50%) scale(0.2)", opacity: 0.55 },
          { transform: "translate(-50%, -50%) scale(1)", opacity: 0 },
        ],
        { duration: 560, delay: at, easing: EASE_OUT, fill: "backwards" },
      )
        .finished.then(() => w.remove())
        .catch(() => w.remove());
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
      if (a.mode === "hero") a.tag.removeAttribute("data-hide");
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
        const hit = click(a, el, s.click, delay);
        if (s.fan !== undefined) {
          const fan = s.fan;
          if (el) wave(a, el, hit);
          timers.push(window.setTimeout(() => fanTag(a, fan), delay));
        }
        if (s.cue) timers.push(window.setTimeout(s.cue.fire, hit));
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
      if (a.mode === "invite" && mode !== "invite") fanTag(a, undefined);
      if (a.mode === "hero" && mode !== "hero")
        a.tag.removeAttribute("data-hide");
      a.spot = -1;
      a.cue = null;
      a.mode = mode;
      a.plan = plan;
      a.step = null;
      a.until = 0;
      a.goal = null;
      a.last = [];
    };

    /* ---------- The story, section by section ---------- */
    /** Room a cursor and its tag take up, so two never stack. */
    const footH = phone ? 46 : 58;
    const crowds = (a: Agent, p: V, b: Agent, q: V) =>
      Math.abs(p.x - q.x) < (a.tagW + b.tagW) / 2 + 18 &&
      Math.abs(p.y - q.y) < footH + 8;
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

    type Box = { l: number; t: number; r: number; b: number };
    const grow = (r: DOMRect, m: number): Box => ({
      l: r.left - m,
      t: r.top - m,
      r: r.right + m,
      b: r.bottom + m,
    });
    const meets = (p: Box, q: Box) =>
      p.l < q.r && p.r > q.l && p.t < q.b && p.b > q.t;
    const textOf = (el: Element | null | undefined, m = 4) => {
      if (!el) return [];
      const g = document.createRange();
      g.selectNodeContents(el);
      return [...g.getClientRects()]
        .filter((r) => r.width > 0)
        .map((r) => grow(r, m));
    };
    /** Where the four land on the invite button and where each tag fits.
     * The tips sit inside the button's rounded ends and along its lower edge;
     * each tag fans outward into the room the real layout leaves, clear of
     * the label, the email field, the copy and the other tags. On a phone,
     * if all four can't fit, only the last to click keeps its tag. */
    const inviteLayout = () => {
      const button = document.querySelector(
        ".h-final-form button[type=submit]",
      );
      const r = rect(button);
      if (!button || !r) return null;
      const s = phone ? 30 : 40;
      const range = document.createRange();
      range.selectNodeContents(button);
      const lab = range.getBoundingClientRect();
      const rad = Math.min(
        r.height / 2,
        parseFloat(getComputedStyle(button).borderTopLeftRadius) || 0,
      );
      const arc = (x: number) => {
        const e = Math.min(x - r.left, r.right - x);
        return e >= rad ? 0 : rad - Math.sqrt(rad * rad - (rad - e) ** 2);
      };
      /* The arrow runs half its size right of the tip and two thirds of it
         down, so the top tips sit in the rounded ends beside the label and
         the bottom ones just under it, where the arrow hangs off the edge. */
      const lx = Math.max(
        r.left + 2,
        Math.min(lab.left - s * 0.55, r.left + rad * 1.2),
      );
      const rx = Math.min(
        r.right - s * 0.5,
        Math.max(lab.right + 2, r.right - rad * 1.2 - s * 0.5),
      );
      const tips: V[] = [
        { x: lx, y: r.top + arc(lx) + 5 },
        { x: rx, y: r.top + arc(rx) + 5 },
        {
          x: r.left + r.width * 0.3,
          y: Math.max(lab.bottom + 1, r.bottom - 13),
        },
        {
          x: r.left + r.width * 0.7,
          y: Math.max(lab.bottom + 1, r.bottom - 13),
        },
      ];
      const cs = getComputedStyle(crew[0].tag);
      const pen = document.createElement("canvas").getContext("2d");
      let tw = INVITE.length * 7.4 + 24;
      if (pen) {
        pen.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        tw =
          pen.measureText(INVITE).width +
          INVITE.length * (parseFloat(cs.letterSpacing) || 0) +
          parseFloat(cs.paddingLeft) * 2 +
          4;
      }
      const th = phone ? 20 : 24;
      const form = button.closest(".h-final-form");
      /* Every field on show: the email and, once it opens, the question. */
      const fields = [...(form?.querySelectorAll("input") ?? [])].filter(
        (f) => !f.closest(".wl-more:not([data-open])"),
      );
      const walls: Box[] = [
        grow(r, 3),
        ...fields.map((f) => grow(f.getBoundingClientRect(), 4)),
        ...[...(form?.querySelectorAll("label:not(.sr-only)") ?? [])].flatMap(
          (l) => textOf(l),
        ),
        ...[...(form?.querySelectorAll("p") ?? [])].flatMap((p) => textOf(p)),
        ...textOf(form?.previousElementSibling, 2),
        ...textOf(form?.parentElement?.querySelector("h2")),
        ...tips.map((p) => ({
          l: p.x - 3,
          t: p.y - 3,
          r: p.x + s * 0.5 + 3,
          b: p.y + s * 0.62 + 3,
        })),
      ];
      /* Tags frame the button: the top two above it, out to the left and
         right, the bottom two below it, dropped under anything in the way
         (on a wide screen, the privacy line), level with each other. */
      const clear = (b: Box) =>
        b.l >= 4 &&
        b.r <= vw - 4 &&
        b.t >= 64 &&
        b.b <= vh - 4 &&
        !walls.some((w) => meets(b, w));
      const at = (k: number, top: number): Box => {
        const p = tips[k];
        const l = k % 2 === 0 ? p.x + 26 - tw : p.x - 6;
        return { l, t: top, r: l + tw, b: top + th };
      };
      const lower = (k: number) => {
        let b = at(k, r.bottom + 8);
        for (let n = 0; n < 4 && !phone; n++) {
          const w = walls.find((q) => meets(b, q));
          if (!w) break;
          b = at(k, w.b + 6);
        }
        return b;
      };
      /* The top row sits in the middle of the gap above the button. */
      const lede = textOf(form?.previousElementSibling, 0);
      const roof = lede.length ? Math.max(...lede.map((q) => q.b)) : r.top - 40;
      const up = Math.min(r.top - 6 - th, (roof + r.top - th) / 2);
      const down = Math.max(lower(2).t, lower(3).t);
      const placed: (Box | null)[] = [
        at(0, up),
        at(1, up),
        at(2, down),
        at(3, down),
      ].map((b) => (clear(b) ? b : null));
      for (let k = 0; k < 4; k++)
        for (let j = 0; j < k; j++) {
          const p = placed[k];
          const q = placed[j];
          if (
            p &&
            q &&
            meets(p, { l: q.l - 8, t: q.t - 8, r: q.r + 8, b: q.b + 8 })
          )
            placed[k] = null;
        }
      const fans = placed.map((b, k) =>
        phone && placed.some((q) => !q) && k !== 3 ? null : b,
      );
      return { tips, fans, s };
    };
    /** Slide the tag to its spot beside the button as its name changes, or
     * home under the arrow; a tag with no room fades out. */
    const fanTag = (
      a: Agent,
      fan: { x: number; y: number } | null | undefined,
    ) => {
      a.tag.toggleAttribute("data-hide", fan === null);
      a.tag.style.translate = fan
        ? `${fan.x.toFixed(1)}px ${fan.y.toFixed(1)}px`
        : "";
    };
    const fanFor = (
      lay: NonNullable<ReturnType<typeof inviteLayout>>,
      k: number,
    ) => {
      const b = lay.fans[k];
      const p = lay.tips[k];
      if (!b) return null;
      /* The tag's own box sits a quarter of the arrow right of the tip and
         two thirds of it down; move it from there to the spot. */
      return {
        x: b.l - (p.x + lay.s * 0.25),
        y: b.t - (p.y + lay.s * 0.66),
      };
    };
    const invite = (a: Agent, k: number): Step[] => [
      { wait: k * 150 + rand(0, 70) },
      {
        go: (s) => {
          const lay = inviteLayout();
          const button = document.querySelector(
            ".h-final-form button[type=submit]",
          );
          if (!lay || !button) return null;
          s.press = button;
          s.click = INVITE;
          s.fan = fanFor(lay, k);
          a.spot = k;
          const p = lay.tips[k];
          return { doc: true, p: { x: p.x, y: p.y + sy } };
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
      demo: () => () => [{ wait: rand(0, 120) }],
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
          /* The hero window starts below the fold, so a third of it is enough. */
          const tall = mode === "said" || mode === "apps";
          const part = mode === "hero" ? 0.35 : 1;
          const on =
            mode === "invite"
              ? seen >= h * 0.8
              : mode === "park"
                ? ratio >= 0.3
                : tall
                  ? seen >= Math.min(h * 0.6, vh * 0.5)
                  : ratio >= 0.5 * part;
          const off =
            mode === "invite"
              ? seen < h * 0.3
              : mode === "park"
                ? !e.isIntersecting
                : tall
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
      if (a.mode === "hero") {
        if (!(phone && a.i > 1)) a.plan.push(heroStep(a));
      } else if (a.mode === "demo") {
        const s = demoStep(a);
        if (s) a.plan.push(s);
      } else if (a.mode === "said") a.plan.push(saidStep(a));
      else if (a.mode === "apps") a.plan.push(appsStep(a));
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
    let tick = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = last ? Math.min(50, now - last) / 1000 : 1 / 60;
      last = now;
      sy = scrollY;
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
            a.mode !== "park" &&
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

    for (const a of crew) a.tagW = a.tag.offsetWidth;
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
    /* A resize moves the button: the four follow it and their tags refit. */
    const onResize = () => {
      vw = window.innerWidth;
      vh = window.innerHeight;
      const at = crew.filter((a) => a.mode === "invite" && a.spot >= 0);
      const lay = at.length ? inviteLayout() : null;
      if (!lay) return;
      sy = window.scrollY;
      for (const a of at) {
        const p = lay.tips[a.spot];
        a.aim = { doc: true, p: { x: p.x, y: p.y + sy } };
        if (a.label === INVITE) fanTag(a, fanFor(lay, a.spot));
      }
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
    window.addEventListener("scroll", onScroll, { passive: true });
    /* The form grows when its question opens; the four refit around it. */
    const grew = new ResizeObserver(() => onResize());
    const signup = document.querySelector(".h-final-form");
    if (signup) grew.observe(signup);
    document.addEventListener("visibilitychange", visibility);
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach((t) => clearTimeout(t));
      watch.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll);
      grew.disconnect();
      document.removeEventListener("visibilitychange", visibility);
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
