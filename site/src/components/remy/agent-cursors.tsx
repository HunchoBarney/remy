import { useEffect, useRef } from "react";
import { CuaCursor } from "@/components/remy/cua-cursor";

/* Four of Remy's agents keep the visitor company: the Cua driver's cursor in
   the logo's colours, each with its task tag. They move on springs, so a new
   target keeps the speed they already have, and a small director gives them
   work. They fly in over the Home window, click their way along the spoken
   commands and across the app grid (each tag turning into the app it is on),
   trace a demo, visit their cards and settle round Remy in the footer, where
   they stay put. Nothing real is clicked: a click presses the cursor and the
   thing under it. One rAF loop writes transforms; layout is read only when a
   cursor picks a target, or every eighth frame while it follows a block that
   moves. Under Reduce Motion they stand still in the side margins on wide
   screens and are hidden on phones. */

const AGENTS = [
  { tag: "Inbox", color: "#507EEC", k: 190, z: 0.76 },
  { tag: "Groceries", color: "#B8DC36", k: 235, z: 0.7 },
  { tag: "Calendar", color: "#F784AA", k: 165, z: 0.8 },
  { tag: "Invoice", color: "#E85262", k: 210, z: 0.74 },
];
/* Each agent's namesake among the Presence cards' own cursors. */
const PRESENCE: Record<number, string> = { 0: "Mail", 2: "Calendar" };
/* Who it's for: inbox, the business, classes. */
const WHO = [0, 3, 2];
/* Logos on the spoken commands that have no tile in the app grid. */
const NAMED: Record<string, string> = { apple: "macOS" };
const KEEP_CLEAR = "main h1, .h-ctas, .h-final-form";
const REST_CLEAR = `${KEEP_CLEAR}, main h2, main h3, .h-lede, .h-said, .sd-said, .sd-steps, .h-presence, .h-logos, footer a, .rf__copy`;
const INSPECT = ".h-cards li, .h-home, .sd-win, .h-faq-q";
const TEXT_PHONE =
  "main h1, main h2, main h3, main p, .h-ctas, .h-final-form, .h-said, .h-cards li, .h-logos li, .h-faq-q, .sd-steps li";
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/* App-grid clicks land on a shared beat, each agent a little behind the last. */
const BEAT = 1700;

type V = { x: number; y: number };
/** A marquee row's own animation, so a cursor can ride a pill without
 * measuring it every frame. */
type Ride = {
  anim: Animation;
  travel: number;
  base: number;
  last: number;
  turns: number;
};
/** A path along a block that may move, measured every eighth frame. */
type Track = {
  el: Element;
  at: (t: number, r: DOMRect) => V;
  ms: number;
  t0: number;
  r: DOMRect | null;
  ry: number;
  sweep?: boolean;
};
type Aim = { doc: boolean; p: V; ride?: Ride; track?: Track };
type GoStep = {
  go: (s: GoStep) => Aim | null;
  click?: string;
  lift?: Element | null;
  hold?: number;
  sync?: boolean;
  press?: Element | null;
};
type Step = { wait: number } | GoStep;
type Mode = "free" | "moment" | "said" | "apps" | "invite" | "park";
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
  nextIdle: number;
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const smooth = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

export default function AgentCursors() {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const fine = window.matchMedia("(pointer: fine)").matches;
    const bar = root.querySelector<HTMLElement>(".ac-sweep")!;
    let vw = window.innerWidth;
    let vh = window.innerHeight;
    let sy = window.scrollY;
    const phone = vw < 761;
    const VMAX = phone ? 1700 : 2300;
    const AMAX = phone ? 16000 : 24000;
    const timers: number[] = [];
    const crew: Agent[] = [...root.querySelectorAll<HTMLElement>(".ac")].map(
      (el, i) => ({
        i,
        el,
        arrow: el.querySelector(".ac-arrow")!,
        tag: el.querySelector<HTMLElement>(".ac-tag")!,
        ripple: el.querySelector<HTMLElement>(".ac-ripple")!,
        p: { x: -200, y: -200 },
        v: { x: 0, y: 0 },
        drawn: { x: 0, y: 0 },
        aim: null,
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
        nextIdle: 0,
      }),
    );

    const rect = (el: Element | null | undefined) =>
      el ? el.getBoundingClientRect() : null;
    const visible = (r: DOMRect) =>
      r.width > 0 && r.bottom > 40 && r.top < vh - 40;
    const blocks = (sel: string) =>
      [...document.querySelectorAll(sel)]
        .map((el) => el.getBoundingClientRect())
        .filter(visible);
    const clear = (p: V, rs: DOMRect[]) =>
      rs.every(
        (r) =>
          p.x + 112 < r.left - 8 ||
          p.x - 16 > r.right + 8 ||
          p.y + 52 < r.top - 8 ||
          p.y - 14 > r.bottom + 8,
      );
    const side = (a: Agent) => (a.p.x < vw / 2 ? -1 : 1);

    /* ---------- Where a cursor is headed ---------- */
    const where = (aim: Aim): V => {
      const tr = aim.track;
      if (tr?.r) {
        const q = tr.at(Math.min(1, (performance.now() - tr.t0) / tr.ms), tr.r);
        return { x: q.x, y: q.y - (sy - tr.ry) };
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

    /** A resting place in a side margin, clear of text and of the others,
     * in viewport space so it stays with you. */
    const margin = (s: number): Aim => {
      const rs = blocks(REST_CLEAR);
      let p: V = { x: 0, y: 0 };
      for (let k = 0; k < 16; k++) {
        const left = (k < 8 ? s : -s) < 0;
        p = phone
          ? {
              x: left ? rand(40, 52) : vw - rand(62, 76),
              y: rand(0.2, 0.88) * vh,
            }
          : {
              x: left
                ? rand(64, Math.max(80, vw * 0.11))
                : vw - rand(130, Math.max(140, vw * 0.13)),
              y: rand(0.14, 0.86) * vh,
            };
        if (
          clear(p, rs) &&
          crew.every(
            (b) => Math.abs(b.p.x - p.x) > 110 || Math.abs(b.p.y - p.y) > 54,
          )
        )
          break;
      }
      return { doc: false, p };
    };
    const away = (a: Agent): GoStep => ({
      go: () => margin(side(a)),
      hold: rand(400, 1200),
    });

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
     * old word lifts away and the new one rises in. */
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
          { duration: 180, easing: EASE_OUT, pseudoElement: "::before" },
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
    /** A visual click: a small lift of anticipation, the press, a ring, and
     * the thing underneath pressing in with it. */
    const click = (
      a: Agent,
      el: Element | null | undefined,
      text: string | undefined,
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
      if (aim.track) {
        aim.track.t0 = now;
        aim.track.r = aim.track.el.getBoundingClientRect();
        aim.track.ry = sy;
      }
      const T = where(aim);
      if (T.y < -260 || T.y > vh + 260) {
        if (a.mode === "moment") a.plan = [];
        return;
      }
      a.el.removeAttribute("data-away");
      if (a.lit !== step.lift) unlift(a);
      a.aim = aim;
      a.step = step;
      a.t0 = now;
      a.way = null;
      const dx = T.x - a.p.x;
      const dy = T.y - a.p.y;
      const d = Math.hypot(dx, dy);
      if (d > 260 && !aim.track && !aim.ride) {
        const bend = d * rand(0.1, 0.2) * (a.i % 2 ? 1 : -1);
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
      let busy = 0;
      if (s.lift) lift(a, s.lift);
      if (s.click !== undefined) {
        const delay = rand(30, 90);
        click(a, s.press ?? s.lift, s.click, delay);
        busy = delay + 300;
      }
      a.until = now + busy + (s.hold ?? 0);
      if (s.sync)
        a.until =
          Math.ceil((now + busy + 650) / BEAT) * BEAT + a.i * 150 + rand(0, 80);
      if (phone && a.mode === "free") {
        const rs = blocks(TEXT_PHONE);
        a.el.toggleAttribute("data-away", !clear(a.p, rs));
      }
    };
    const assign = (a: Agent, mode: Mode, plan: Step[]) => {
      a.mode = mode;
      a.plan = plan;
      a.step = null;
      a.until = 0;
      a.goal = null;
    };

    /* ---------- Moments ---------- */
    const free = (only?: number[]) =>
      crew.filter((a) => a.mode === "free" && (!only || only.includes(a.i)));

    const hero = () => {
      const home = document.querySelector(".h-home");
      crew.forEach((a, k) => {
        const left = k % 2 === 0;
        a.p = { x: left ? -150 : vw + 70, y: rand(0.2, 0.7) * vh };
        let first: V | null = null;
        assign(a, "moment", [
          { wait: 220 + k * 150 },
          {
            go: () => {
              const r = rect(home);
              if (!r) return null;
              first = {
                x:
                  r.left +
                  70 +
                  (k / 3) * Math.max(0, r.width - 300) +
                  rand(-24, 24),
                y: Math.min(r.top + 64 + (k % 2) * 46, vh - 120) + sy,
              };
              return { doc: true, p: first };
            },
            hold: rand(260, 520),
          },
          {
            go: () =>
              first
                ? {
                    doc: true,
                    p: {
                      x: first.x + rand(40, 110),
                      y: first.y + rand(30, 90),
                    },
                  }
                : null,
            hold: rand(500, 900),
          },
          { go: () => margin(left ? -1 : 1), hold: 300 },
        ]);
      });
    };

    let demos = 0;
    const demo = (win: Element) => {
      const [a] = free();
      if (!a) return;
      const sd = win.closest(".sd");
      if (demos++ % 2 === 0) {
        const edge = (t: number, r: DOMRect): V => {
          const w = r.width;
          const h = r.height;
          let s = smooth(t) * 2 * (w + h);
          if (s < w) return { x: r.left + s, y: r.top };
          s -= w;
          if (s < h) return { x: r.right, y: r.top + s };
          s -= h;
          if (s < w) return { x: r.right - s, y: r.bottom };
          return { x: r.left, y: r.bottom - (s - w) };
        };
        assign(a, "moment", [
          {
            go: () => ({
              doc: false,
              p: { x: 0, y: 0 },
              track: {
                el: win,
                at: (_, r) => edge(0, r),
                ms: 1,
                t0: 0,
                r: null,
                ry: 0,
              },
            }),
          },
          {
            go: () => ({
              doc: false,
              p: { x: 0, y: 0 },
              track: { el: win, at: edge, ms: 2600, t0: 0, r: null, ry: 0 },
            }),
          },
          away(a),
        ]);
        return;
      }
      const line =
        sd?.querySelector(".sd-steps li.is-on") ?? sd?.querySelector("h3");
      if (!line) return;
      const under = (t: number, r: DOMRect): V => ({
        x: r.left + Math.min(r.width, 420) * smooth(t),
        y: r.bottom + 2,
      });
      bar.style.setProperty("--c", AGENTS[a.i].color);
      assign(a, "moment", [
        {
          go: () => ({
            doc: false,
            p: { x: 0, y: 0 },
            track: {
              el: line,
              at: (_, r) => under(0, r),
              ms: 1,
              t0: 0,
              r: null,
              ry: 0,
            },
          }),
        },
        {
          go: () => ({
            doc: false,
            p: { x: 0, y: 0 },
            track: {
              el: line,
              at: under,
              ms: 1000,
              t0: 0,
              r: null,
              ry: 0,
              sweep: true,
            },
          }),
          hold: 400,
        },
        away(a),
      ]);
    };

    const agents = () => {
      for (const [i, name] of Object.entries(PRESENCE)) {
        const [a] = free([+i]);
        const mark = [
          ...document.querySelectorAll(".h-presence .ppres__name"),
        ].find((el) => el.textContent?.trim() === name);
        if (!a || !mark) continue;
        assign(a, "moment", [
          {
            go: () => ({
              doc: false,
              p: { x: 0, y: 0 },
              track: {
                el: mark,
                at: (_, r) => ({ x: r.right + 8, y: r.bottom + 6 }),
                ms: 2200,
                t0: 0,
                r: null,
                ry: 0,
              },
            }),
          },
          away(a),
        ]);
      }
    };

    const who = () => {
      const cards = [...document.querySelectorAll(".h-cards li")];
      WHO.forEach((i, k) => {
        const [a] = free([i]);
        const card = cards[k];
        if (!a || !card) return;
        assign(a, "moment", [
          { wait: k * 160 },
          {
            go: () => {
              const r = rect(card);
              return r
                ? { doc: true, p: { x: r.right - 96, y: r.top + 18 + sy } }
                : null;
            },
            lift: card,
            hold: 1500,
          },
          away(a),
        ]);
      });
    };

    /* ---------- The spoken commands: ride a pill, click it, move on ---------- */
    const names = () => {
      const m = new Map<string, string>();
      document.querySelectorAll(".h-logos li").forEach((li) => {
        const slug = li
          .querySelector("img")
          ?.getAttribute("src")
          ?.split("/")
          .pop()
          ?.replace(".svg", "");
        if (slug) m.set(slug, li.textContent?.trim() ?? slug);
      });
      return m;
    };
    let appNames = new Map<string, string>();
    const nameOf = (chip: Element) => {
      const slug =
        chip
          .querySelector("img")
          ?.getAttribute("src")
          ?.split("/")
          .pop()
          ?.replace(".svg", "") ?? "";
      return appNames.get(slug) ?? NAMED[slug] ?? AGENTS[0].tag;
    };
    const saidStep = (a: Agent): GoStep => ({
      hold: rand(1500, 2400),
      go: (s) => {
        const rows = [...document.querySelectorAll(".h-said .mq")];
        const own = rows[a.i % rows.length];
        if (!own) return null;
        const ahead = a.i % 2 === 0 ? 1 : -1;
        const others = crew
          .filter((b) => b !== a && b.mode === "said")
          .map((b) => (b.aim ? where(b.aim) : b.p));
        const slots: {
          chip: Element;
          r: DOMRect;
          f: number;
          x: number;
          y: number;
          score: number;
        }[] = [];
        for (const chip of document.querySelectorAll(".h-said .h-chip")) {
          const r = chip.getBoundingClientRect();
          const home = chip.closest(".mq") === own;
          if (r.top < 50 || r.bottom > vh - 30) continue;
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
            const lead =
              (chip.closest(".mq") === rows[0]) === ahead > 0
                ? x / vw
                : 1 - x / vw;
            slots.push({
              chip,
              r,
              f,
              x,
              y,
              score:
                lead +
                Number(home) -
                Number(a.last.includes(chip)) +
                rand(0, 0.5) -
                Math.abs(x - a.p.x) / (vw * 3),
            });
          }
        }
        const pick = slots.sort((p, q) => q.score - p.score)[0];
        if (!pick) {
          const r = rows[rows.length - 1].getBoundingClientRect();
          s.hold = 700;
          return {
            doc: true,
            p: { x: clamp(a.p.x, 60, vw - 120), y: r.bottom + 30 + sy },
          };
        }
        a.last = [...a.last.slice(-1), pick.chip];
        s.lift = pick.chip;
        s.click = nameOf(pick.chip);
        return {
          doc: true,
          p: { x: pick.x, y: pick.y + sy },
          ride: rideOf(pick.chip),
        };
      },
    });

    /* ---------- The app grid: hop tile to tile on a shared beat ---------- */
    const appsStep = (a: Agent): GoStep => ({
      sync: true,
      go: (s) => {
        const tiles = [...document.querySelectorAll(".h-logos li")]
          .map((el) => [el, el.getBoundingClientRect()] as const)
          .filter(([, r]) => r.top > 70 && r.bottom < vh - 40);
        if (!tiles.length) return null;
        const L = Math.min(...tiles.map(([, r]) => r.left));
        const R = Math.max(...tiles.map(([, r]) => r.right));
        const T = Math.min(...tiles.map(([, r]) => r.top));
        const Bt = Math.max(...tiles.map(([, r]) => r.bottom));
        const qx = a.i % 2;
        const qy = a.i >> 1;
        const taken = crew.filter((b) => b !== a).map((b) => b.goal);
        const pick = tiles
          .filter(([el]) => !taken.includes(el) && !a.last.includes(el))
          .map(([el, r]) => {
            const cx = (r.left + r.width / 2 - L) / (R - L || 1);
            const cy = (r.top + r.height / 2 - T) / (Bt - T || 1);
            const home =
              Number(cx < 0.5 === (qx === 0)) + Number(cy < 0.5 === (qy === 0));
            const near = Math.hypot(r.left - a.p.x, r.top - a.p.y) / 500;
            return { el, r, score: home - near + rand(0, 0.8) };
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
            y: pick.r.top + pick.r.height * 0.6 + sy,
          },
        };
      },
    });

    /* ---------- The invite: everyone gathers round the button ---------- */
    const invite = () => {
      crew.forEach((a, k) => {
        unlift(a);
        assign(a, "invite", [
          { wait: k * 140 + rand(0, 60) },
          {
            go: (s) => {
              const button = document.querySelector(
                ".h-final-form button[type=submit]",
              );
              const r = rect(button);
              if (!r) return null;
              s.press = button;
              s.click = "Request an invite";
              /* Two at each end, one on the edge and one under it, so the
                 label and the email field stay clear. */
              /* Two sit inside the ends, either side of the label, and two
                 hang just under the bottom edge; the email field above is
                 never touched. */
              const text = document.createRange();
              text.selectNodeContents(button!);
              const t = text.getBoundingClientRect();
              const size = phone ? 30 : 40;
              const tw = phone ? 118 : 130;
              const wide = r.width > tw * 2.4;
              /* A full-width button: two inside its ends, either side of the
                 label, and two under its bottom edge. A short one beside the
                 email field: the crew clusters round its right end instead. */
              const spots = wide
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
              const centre = spots[k];
              const p = {
                x: clamp(centre.x, tw / 2 + 4, vw - tw / 2 - 4) - size * 0.25,
                y: centre.y,
              };
              return {
                doc: true,
                p: {
                  x: p.x,
                  y: p.y + sy,
                },
              };
            },
          },
        ]);
      });
    };

    /* ---------- The footer: settle round Remy and stay ---------- */
    const park = (mark: Element) => {
      crew.forEach((a, k) => {
        unlift(a);
        label(a, AGENTS[a.i].tag);
        assign(a, "park", [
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
        ]);
      });
    };

    /* ---------- Idle life ---------- */
    const pointer = { x: 0, y: 0, t: -1e9 };
    const offscreen = (a: Agent) =>
      a.p.y < -70 || a.p.y > vh + 70 || a.p.x < -120 || a.p.x > vw + 60;
    const idle = (a: Agent, now: number) => {
      a.nextIdle = now + rand(2600, 5200);
      if (offscreen(a)) return assign(a, "free", [away(a)]);
      const roll = Math.random();
      const mates = free().filter(
        (b) => b !== a && !b.step && now >= b.until && !b.plan.length,
      );
      if (fine && now - pointer.t < 2500 && roll < 0.15) {
        const d = Math.hypot(a.p.x - pointer.x, a.p.y - pointer.y);
        if (d < 420 && d > 1) {
          const ux = (pointer.x - a.p.x) / d;
          const uy = (pointer.y - a.p.y) / d;
          const to =
            d < 110
              ? { x: a.p.x - ux * 70, y: a.p.y - uy * 70 }
              : { x: pointer.x - ux * 120, y: pointer.y - uy * 120 };
          return assign(a, "free", [
            { go: () => ({ doc: false, p: to }), hold: rand(900, 1400) },
          ]);
        }
      }
      if (!phone && mates.length && roll < 0.3) {
        const b = mates[0];
        const pa = { ...a.p };
        const pb = { ...b.p };
        b.nextIdle = now + rand(2600, 5200);
        assign(a, "free", [
          { go: () => ({ doc: false, p: pb }), hold: rand(400, 900) },
        ]);
        assign(b, "free", [
          { wait: 120 },
          { go: () => ({ doc: false, p: pa }), hold: rand(400, 900) },
        ]);
        return;
      }
      if (!phone && roll < 0.55) {
        const seen = [...document.querySelectorAll(INSPECT)]
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.top > 70 && r.bottom < vh - 40 && r.width > 40);
        const r = seen[Math.floor(Math.random() * seen.length)];
        const x0 = r
          ? r.left + rand(0, Math.max(0, Math.min(r.width - 160, 240)))
          : 0;
        if (r && clear({ x: x0, y: r.bottom - 10 }, blocks(KEEP_CLEAR)))
          return assign(a, "free", [
            {
              go: () => ({ doc: true, p: { x: x0, y: r.bottom - 10 + sy } }),
              hold: 420,
            },
            {
              go: () => ({
                doc: true,
                p: {
                  x: x0 + rand(60, 140),
                  y: r.bottom - 10 + rand(-6, 10) + sy,
                },
              }),
              hold: rand(500, 900),
            },
          ]);
      }
      assign(a, "free", [
        {
          go: () => margin(roll < 0.8 ? -side(a) : side(a)),
          hold: rand(500, 1500),
        },
      ]);
    };
    const refill = (a: Agent, now: number) => {
      if (a.mode === "said") a.plan.push(saidStep(a));
      else if (a.mode === "apps") a.plan.push(appsStep(a));
      else if (a.mode === "moment") {
        a.mode = "free";
        a.nextIdle = now + rand(600, 1800);
      } else if (a.mode === "free" && now >= a.nextIdle) idle(a, now);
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
      tick++;
      for (const a of crew) {
        const tr = a.aim?.track;
        if (tr && (tick + a.i * 2) % 8 === 0 && now - tr.t0 < tr.ms + 200) {
          tr.r = tr.el.getBoundingClientRect();
          tr.ry = sy;
        }
        if (a.step) {
          const T = where(a.aim!);
          const done = tr
            ? now - tr.t0 >= tr.ms
            : (Math.hypot(T.x - a.p.x, T.y - a.p.y) < 5 &&
                Math.hypot(a.v.x, a.v.y) < 90) ||
              now - a.t0 > 2200;
          if (tr?.sweep && tr.r) {
            const r = tr.r;
            bar.style.transform = `translate3d(${r.left.toFixed(1)}px, ${(r.bottom + 6 - (sy - tr.ry)).toFixed(1)}px, 0) scaleX(${(Math.max(0, a.p.x - r.left) / 100).toFixed(3)})`;
            bar.removeAttribute("data-fade");
            if (done)
              timers.push(
                window.setTimeout(() => bar.setAttribute("data-fade", ""), 350),
              );
          }
          if (done) arrive(a, now);
        } else if (now >= a.until) {
          if (a.plan.length) start(a, a.plan.shift()!, now);
          else refill(a, now);
        }

        if (
          a.mode === "free" &&
          a.aim &&
          !a.aim.doc &&
          !a.aim.track &&
          Math.abs(dsy) < 400
        )
          a.p.y -= dsy * 0.22;
        let T = a.aim ? where(a.aim) : a.p;
        if (a.way) {
          const W = { x: a.way.x, y: a.wayDoc ? a.way.y - sy : a.way.y };
          if (
            Math.hypot(W.x - a.p.x, W.y - a.p.y) < a.wayD * 0.32 ||
            now - a.t0 > 900
          )
            a.way = null;
          else T = W;
        }
        const k = AGENTS[a.i].k * (phone ? 0.9 : 1);
        const c = 2 * AGENTS[a.i].z * Math.sqrt(k);
        const n = Math.ceil(dt * 120);
        const h = dt / n;
        for (let j = 0; j < n; j++) {
          let ax = k * (T.x - a.p.x) - c * a.v.x;
          let ay = k * (T.y - a.p.y) - c * a.v.y;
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
        if (Math.abs(a.p.x - a.drawn.x) + Math.abs(a.p.y - a.drawn.y) > 0.05) {
          a.drawn = { ...a.p };
          a.el.style.transform = `translate3d(${a.p.x.toFixed(1)}px, ${a.p.y.toFixed(1)}px, 0)`;
        }
      }
      if (tick % 120 === 0) observe();
    };

    /* ---------- Wiring ---------- */
    const fired = new Map<Element, number>();
    const kinds = new Map<Element, string>();
    let parked = false;
    const engage = (mode: "said" | "apps") => {
      if (parked) return;
      if (mode === "apps") appNames = names();
      crew.forEach((a, k) => {
        if (a.mode === mode) return;
        unlift(a);
        a.last = [];
        assign(a, mode, [{ wait: k * 130 + rand(0, 90) }]);
      });
    };
    const disengage = (mode: Mode) => {
      for (const a of crew)
        if (a.mode === mode) {
          unlift(a);
          label(a, AGENTS[a.i].tag);
          assign(a, "free", [away(a)]);
          a.nextIdle = performance.now() + rand(1500, 3000);
        }
    };
    const watch = new IntersectionObserver(
      (entries) => {
        const now = performance.now();
        for (const e of entries) {
          const kind = kinds.get(e.target);
          const seen = e.intersectionRect.height;
          const h = e.boundingClientRect.height;
          if (kind === "invite") {
            const on = crew.some((a) => a.mode === "invite");
            if (!on && !parked && seen >= h * 0.8) invite();
            else if (on && seen < h * 0.3) disengage("invite");
            continue;
          }
          if (kind === "said" || kind === "apps") {
            const on = crew.some((a) => a.mode === kind);
            if (!on && seen >= Math.min(h * 0.6, vh * 0.5)) {
              if (kind === "said" && !appNames.size) appNames = names();
              engage(kind);
            } else if (on && seen < Math.min(h * 0.2, vh * 0.15))
              disengage(kind);
            continue;
          }
          if (kind === "footer") {
            if (!parked && e.intersectionRatio >= 0.3) {
              parked = true;
              park(e.target);
            } else if (parked && !e.isIntersecting) {
              parked = false;
              disengage("park");
            }
            continue;
          }
          if (
            e.intersectionRatio < 0.35 ||
            parked ||
            now - (fired.get(e.target) ?? -1e9) < 15000
          )
            continue;
          fired.set(e.target, now);
          if (kind === "demo") demo(e.target);
          else if (kind === "agents") agents();
          else if (kind === "who") who();
        }
      },
      { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    const observe = () => {
      const list: [string, string][] = phone
        ? [
            [".h-said", "said"],
            [".h-logos", "apps"],
            [".h-final-form", "invite"],
            [".rf__mark--live", "footer"],
          ]
        : [
            [".h-said", "said"],
            [".sd-win", "demo"],
            [".h-presence", "agents"],
            [".h-cards", "who"],
            [".h-logos", "apps"],
            [".h-final-form", "invite"],
            [".rf__mark--live", "footer"],
          ];
      for (const [sel, kind] of list)
        document.querySelectorAll(sel).forEach((el) => {
          if (kinds.has(el)) return;
          if (kind === "footer" && el.getBoundingClientRect().width < 100)
            return;
          kinds.set(el, kind);
          watch.observe(el);
        });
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

    if (sy < vh * 0.6) hero();
    else
      crew.forEach((a, k) => {
        a.p = { x: k % 2 ? vw + 70 : -150, y: rand(0.2, 0.8) * vh };
        assign(a, "free", [
          { wait: k * 110 },
          { go: () => margin(k % 2 ? 1 : -1), hold: 600 },
        ]);
      });
    observe();
    const onPointer = (e: PointerEvent) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.t = performance.now();
    };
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
    if (fine)
      window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", visibility);
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach((t) => clearTimeout(t));
      watch.disconnect();
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", visibility);
      for (const a of crew) unlift(a);
    };
  }, []);

  return (
    <div ref={layer} className="ac-layer" aria-hidden="true">
      <i className="ac-sweep" data-fade="" />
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
