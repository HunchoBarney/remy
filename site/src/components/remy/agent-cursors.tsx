import { useEffect, useRef } from "react";
import { CuaCursor } from "@/components/remy/cua-cursor";

/* Remy's agents keep the visitor company: the Cua driver's cursor in each of
   the eight session colours, with its task tag. A small director gives each
   one something to do. They cross the page on arcs and quick darts, play a
   moment when a section scrolls in (fly in and check the Home window, ride
   the pills, trace a demo window, visit their own card, hop between app
   tiles, gather round the footer Remy), pass the lead between them and, now
   and then, notice the visitor's pointer. They never click or change
   anything: the only things they touch are the hover lifts the page already
   has. One rAF loop moves them with transform and opacity, reading layout
   only when a step starts or a cursor follows something that moves. Under
   Reduce Motion they stand still in the side margins on wide screens and are
   hidden on phones. */

const AGENTS = [
  { tag: "Inbox", color: "#507EEC", apps: ["Gmail", "Messenger"], speed: 1 },
  {
    tag: "Groceries",
    color: "#B8DC36",
    apps: ["WhatsApp", "Todoist"],
    speed: 1.25,
  },
  {
    tag: "Calendar",
    color: "#F784AA",
    apps: ["Google Calendar", "Zoom"],
    speed: 0.9,
  },
  {
    tag: "Invoice",
    color: "#E85262",
    apps: ["Google Sheets", "Dropbox"],
    speed: 0.85,
  },
  {
    tag: "Playlist",
    color: "#F4B242",
    apps: ["Spotify", "Apple Music", "YouTube"],
    speed: 1.1,
  },
  {
    tag: "Flights",
    color: "#60DAAE",
    apps: ["Google Maps", "Safari"],
    speed: 1.15,
  },
  {
    tag: "Notes",
    color: "#B284FF",
    apps: ["Notion", "Google Drive"],
    speed: 0.95,
  },
  {
    tag: "Research",
    color: "#4CCCE0",
    apps: ["ChatGPT", "Claude", "Chrome"],
    speed: 1.2,
  },
];
/* Phones keep four, smaller, and only the simpler moments. */
const PHONE = [0, 2, 5, 7];
/* Each agent's namesake among the Presence cards' own cursors. */
const PRESENCE: Record<number, string> = {
  0: "Mail",
  2: "Calendar",
  6: "Notes",
  7: "Files",
};
/* Who it's for: inbox, the business, classes. */
const WHO = [0, 3, 2];
const KEEP_CLEAR = "main h1, .h-ctas, .h-final-form";
const INSPECT = ".h-chip, .h-logos li, .h-cards li, .h-home, .sd-win, .h-faq-q";
/* Where a resting cursor must not settle. */
const REST_CLEAR = `${KEEP_CLEAR}, main h2, main h3, .h-lede, .h-said, .sd-said, .sd-steps, .h-presence, footer a`;
const TEXT_PHONE =
  "main h1, main h2, main h3, main p, .h-ctas, .h-final-form, .h-said, .h-cards li, .h-logos li, .h-faq-q, .sd-steps li";

type V = { x: number; y: number };
type Frame = "doc" | "view";
type Target = { f: Frame; p: V };
type Ease = (t: number) => number;
type Go = {
  go: () => Target | null;
  ms?: number;
  arc?: number;
  ease?: Ease;
  lift?: Element | null;
  hold?: number;
};
type Follow = {
  follow: (t: number) => V | null;
  ms: number;
  lift?: Element | null;
  tight?: boolean;
  sweep?: () => DOMRect | null;
};
type Step = Go | Follow | { wait: number };
type Run = {
  f: Frame;
  p0: V;
  c1: V;
  c2: V;
  p1: V;
  t0: number;
  ms: number;
  ease: Ease;
  lift?: Element | null;
  hold: number;
};
type Agent = {
  i: number;
  el: HTMLElement;
  f: Frame;
  p: V;
  view: V;
  v: V;
  run: Run | null;
  follow: (Follow & { t0: number }) | null;
  queue: Step[];
  until: number;
  lit: Element | null;
  moment: boolean;
  trail: { t: number; p: V }[];
};

const glide: Ease = (t) =>
  t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const dart: Ease = (t) => 1 - (1 - t) ** 5;
const drift: Ease = (t) => -(Math.cos(Math.PI * t) - 1) / 2;
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const bez = (r: Run, t: number): V => {
  const u = 1 - t;
  const a = u * u * u,
    b = 3 * u * u * t,
    c = 3 * u * t * t,
    d = t * t * t;
  return {
    x: a * r.p0.x + b * r.c1.x + c * r.c2.x + d * r.p1.x,
    y: a * r.p0.y + b * r.c1.y + c * r.c2.y + d * r.p1.y,
  };
};

export default function AgentCursors() {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const fine = window.matchMedia("(pointer: fine)").matches;
    const els = [...root.querySelectorAll<HTMLElement>(".ac")];
    const bar = root.querySelector<HTMLElement>(".ac-sweep")!;
    let vw = window.innerWidth;
    let vh = window.innerHeight;
    let sy = window.scrollY;
    const phone = vw < 761;
    const shown = AGENTS.map((_, i) => !phone || PHONE.includes(i));
    const crew: Agent[] = AGENTS.flatMap((_, i) =>
      shown[i]
        ? [
            {
              i,
              el: els[i],
              f: "view" as Frame,
              p: { x: -200, y: -200 },
              view: { x: -200, y: -200 },
              v: { x: 0, y: 0 },
              run: null,
              follow: null,
              queue: [],
              until: 0,
              lit: null,
              moment: false,
              trail: [],
            },
          ]
        : [],
    );

    const rect = (el: Element | null) =>
      el ? el.getBoundingClientRect() : null;
    const visible = (r: DOMRect) =>
      r.width > 0 && r.bottom > 40 && r.top < vh - 40;
    const keepClear = (sel = KEEP_CLEAR) =>
      [...document.querySelectorAll(sel)]
        .map((el) => el.getBoundingClientRect())
        .filter(visible);
    const clear = (p: V, blocks: DOMRect[]) =>
      blocks.every(
        (r) =>
          p.x + 112 < r.left - 8 ||
          p.x - 16 > r.right + 8 ||
          p.y + 52 < r.top - 8 ||
          p.y - 14 > r.bottom + 8,
      );

    /** A resting place in a side margin that keeps clear of the headline,
     * the buttons and the form, in viewport space so it stays with you. */
    const margin = (side: number): Target => {
      const blocks = keepClear(REST_CLEAR);
      let p: V = { x: 0, y: 0 };
      for (let k = 0; k < 16; k++) {
        const s = k < 8 ? side : -side;
        p = phone
          ? {
              x: s < 0 ? rand(40, 52) : vw - rand(62, 76),
              y: rand(0.2, 0.88) * vh,
            }
          : {
              x:
                s < 0
                  ? rand(64, Math.max(80, vw * 0.11))
                  : vw - rand(130, Math.max(140, vw * 0.13)),
              y: rand(0.14, 0.86) * vh,
            };
        if (
          clear(p, blocks) &&
          crew.every(
            (b) =>
              Math.abs(b.view.x - p.x) > 110 || Math.abs(b.view.y - p.y) > 50,
          )
        )
          break;
      }
      return { f: "view", p };
    };
    const side = (a: Agent) => (a.view.x < vw / 2 ? -1 : 1);
    const toDoc = (r: DOMRect, dx: number, dy: number): Target => ({
      f: "doc",
      p: { x: r.left + dx, y: r.top + dy + sy },
    });

    const unlift = (a: Agent) => {
      const el = a.lit;
      a.lit = null;
      if (el && !crew.some((b) => b.lit === el))
        el.removeAttribute("data-agent-on");
    };
    const lift = (a: Agent, el: Element | null | undefined) => {
      unlift(a);
      if (!el) return;
      el.setAttribute("data-agent-on", "");
      a.lit = el;
    };
    const assign = (a: Agent, steps: Step[], moment = true) => {
      a.run = null;
      a.follow = null;
      unlift(a);
      a.until = 0;
      a.queue = steps;
      a.moment = moment;
    };

    const start = (a: Agent, step: Step, now: number) => {
      if ("wait" in step) {
        a.until = now + step.wait;
        return;
      }
      a.el.removeAttribute("data-away");
      if ("follow" in step) {
        a.follow = { ...step, t0: now };
        if (step.lift) lift(a, step.lift);
        return;
      }
      const t = step.go();
      if (!t) return;
      if (t.f === "doc" && (t.p.y - sy < -200 || t.p.y - sy > vh + 200)) {
        a.queue = [];
        return;
      }
      const from = {
        x: clamp(a.view.x, -140, vw + 60),
        y: clamp(a.view.y, -90, vh + 60),
      };
      const p0 = t.f === "doc" ? { x: from.x, y: from.y + sy } : from;
      const p1 = t.p;
      const dx = p1.x - p0.x,
        dy = p1.y - p0.y;
      const d = Math.hypot(dx, dy) || 1;
      const ms =
        step.ms ?? clamp((380 + d * 0.65) / AGENTS[a.i].speed, 380, 2200);
      const bend = d * (step.arc ?? rand(-0.32, 0.32));
      const n = { x: -dy / d, y: dx / d };
      const sp = Math.hypot(a.v.x, a.v.y);
      const reach = Math.min(sp * (ms / 3), d * 0.6);
      const c1 =
        sp > 0.05
          ? { x: p0.x + (a.v.x / sp) * reach, y: p0.y + (a.v.y / sp) * reach }
          : { x: p0.x + dx / 3 + n.x * bend, y: p0.y + dy / 3 + n.y * bend };
      const c2 = {
        x: p1.x - dx / 3 + n.x * bend,
        y: p1.y - dy / 3 + n.y * bend,
      };
      unlift(a);
      a.f = t.f;
      a.p = p0;
      a.run = {
        f: t.f,
        p0,
        c1,
        c2,
        p1,
        t0: now,
        ms,
        ease: step.ease ?? glide,
        lift: step.lift,
        hold: step.hold ?? 0,
      };
    };

    /* ---------- Moments ---------- */
    const pick = (n: number, near?: V, only?: number[]) =>
      crew
        .filter((a) => !only || only.includes(a.i))
        .sort(
          (a, b) =>
            Number(a.moment) - Number(b.moment) ||
            (near
              ? Math.hypot(a.view.x - near.x, a.view.y - near.y) -
                Math.hypot(b.view.x - near.x, b.view.y - near.y)
              : 0),
        )
        .slice(0, n);
    const away = (a: Agent): Go => ({
      go: () => margin(side(a)),
      hold: rand(500, 1400),
    });

    const hero = () => {
      const home = document.querySelector(".h-home");
      crew.forEach((a, k) => {
        const left = k % 2 === 0;
        a.view = { x: left ? -140 : vw + 60, y: rand(0.15, 0.75) * vh };
        a.p = { ...a.view };
        a.f = "view";
        const spot = () => {
          const r = rect(home);
          if (!r) return margin(left ? -1 : 1);
          const x =
            r.left +
            30 +
            (k / Math.max(1, crew.length - 1)) * Math.max(0, r.width - 170);
          return {
            f: "doc" as Frame,
            p: { x, y: Math.min(r.top - 6 + (k % 3) * 16, vh - 90) + sy },
          };
        };
        let at: Target | null = null;
        assign(a, [
          { wait: 250 + k * 110 },
          {
            go: () => (at = spot()),
            arc: (left ? -1 : 1) * rand(0.18, 0.34),
            ms: rand(1100, 1500),
          },
          { wait: rand(350, 600) },
          {
            go: () =>
              at
                ? {
                    f: at.f,
                    p: { x: at.p.x + rand(-50, 50), y: at.p.y + rand(30, 110) },
                  }
                : null,
            ease: dart,
            ms: 420,
            hold: rand(450, 800),
          },
          { go: () => margin(left ? -1 : 1), arc: rand(-0.3, 0.3) },
        ]);
      });
    };

    const chipAt = (chip: Element) => () => {
      const r = rect(chip);
      return r
        ? { x: r.left + r.width * 0.72, y: r.top + r.height * 0.58 }
        : null;
    };
    const said = () => {
      const chips = [...document.querySelectorAll(".h-chip")].filter((c) => {
        const r = c.getBoundingClientRect();
        return visible(r) && r.left > 160 && r.right < vw - 220;
      });
      const rows = [
        chips.filter((c) => c.closest(".mq") === chips[0]?.closest(".mq")),
        chips.filter((c) => c.closest(".mq") !== chips[0]?.closest(".mq")),
      ];
      const riders = [
        rows[0][1] ?? rows[0][0],
        rows[1][1] ?? rows[1][0],
      ].filter(Boolean) as Element[];
      riders.forEach((chip) => {
        const at = chipAt(chip);
        const [a] = pick(1, at() ?? undefined);
        if (!a) return;
        assign(a, [
          {
            go: () => {
              const q = at();
              return q ? { f: "view", p: q } : null;
            },
            ease: dart,
          },
          { follow: () => at(), ms: rand(2600, 3400) },
          away(a),
        ]);
      });
      const pointed = rows[0][2] ?? rows[1][2];
      if (pointed) {
        const at = chipAt(pointed);
        const [a] = pick(1, at() ?? undefined);
        if (a)
          assign(a, [
            {
              go: () => {
                const q = at();
                return q ? { f: "view", p: q } : null;
              },
              ease: dart,
            },
            { follow: () => at(), ms: 1500, lift: pointed },
            away(a),
          ]);
      }
    };

    let demos = 0;
    const demo = (win: Element) => {
      const sd = win.closest(".sd");
      const r0 = rect(win);
      if (!r0) return;
      if (demos++ % 2 === 0) {
        const [a] = pick(1, { x: r0.left, y: r0.top });
        if (!a) return;
        const edge = (t: number): V | null => {
          const r = rect(win);
          if (!r) return null;
          const w = r.width,
            h = r.height,
            per = 2 * (w + h);
          let s = glide(t) * per;
          if (s < w) return { x: r.left + s, y: r.top };
          s -= w;
          if (s < h) return { x: r.right, y: r.top + s };
          s -= h;
          if (s < w) return { x: r.right - s, y: r.bottom };
          return { x: r.left, y: r.bottom - (s - w) };
        };
        assign(a, [
          { go: () => ({ f: "view", p: edge(0)! }), ease: dart },
          { follow: edge, ms: 2600, tight: true },
          away(a),
        ]);
      } else {
        const line = () =>
          sd?.querySelector(".sd-steps li.is-on") ??
          sd?.querySelector("h3") ??
          null;
        const r = rect(line());
        if (!r) return;
        const [a] = pick(1, { x: r.left, y: r.bottom });
        if (!a) return;
        const under = (t: number): V | null => {
          const q = rect(line());
          return q
            ? { x: q.left + Math.min(q.width, 420) * glide(t), y: q.bottom + 2 }
            : null;
        };
        bar.style.setProperty("--c", AGENTS[a.i].color);
        assign(a, [
          { go: () => ({ f: "view", p: under(0)! }), ease: dart },
          { follow: under, ms: 900, tight: true, sweep: () => rect(line()) },
          { wait: 350 },
          away(a),
        ]);
      }
    };

    const agents = () => {
      const box = document.querySelector(".h-presence");
      if (!box) return;
      for (const [i, label] of Object.entries(PRESENCE)) {
        const a = crew.find((c) => c.i === +i);
        if (!a) continue;
        const at = () => {
          const mark = [...box.querySelectorAll(".ppres__name")].find(
            (el) => el.textContent?.trim() === label,
          );
          const r = rect(mark ?? null);
          return r ? { x: r.right + 8, y: r.bottom + 6 } : null;
        };
        if (!at()) continue;
        assign(a, [
          {
            go: () => {
              const q = at();
              return q ? { f: "view", p: q } : null;
            },
            ms: rand(900, 1300),
          },
          { follow: () => at(), ms: 1700 },
          away(a),
        ]);
      }
    };

    const who = () => {
      const cards = [...document.querySelectorAll(".h-cards li")];
      WHO.forEach((i, k) => {
        const a = crew.find((c) => c.i === i);
        const card = cards[k];
        if (!a || !card) return;
        assign(a, [
          {
            go: () => {
              const r = rect(card);
              return r ? toDoc(r, r.width - 96, 16) : null;
            },
            ms: rand(800, 1200),
            lift: card,
            hold: 1600,
          },
          away(a),
        ]);
      });
    };

    const apps = () => {
      const tiles = new Map(
        [...document.querySelectorAll(".h-logos li")].map((li) => [
          li.textContent?.trim() ?? "",
          li,
        ]),
      );
      crew.slice(0, phone ? 2 : 8).forEach((a, k) => {
        const hops: Step[] = AGENTS[a.i].apps
          .slice(0, phone ? 2 : 3)
          .flatMap((name, h) => {
            const tile = tiles.get(name);
            return tile
              ? [
                  {
                    go: () => {
                      const r = rect(tile);
                      return r ? toDoc(r, 26, r.height * 0.62) : null;
                    },
                    ease: dart,
                    ms: h === 0 ? 700 + k * 90 : rand(420, 560),
                    lift: tile,
                    hold: rand(650, 1000),
                  } as Go,
                ]
              : [];
          });
        if (hops.length) assign(a, [...hops, away(a)]);
      });
    };

    const footer = (mark: Element) => {
      crew.forEach((a, k) => {
        const n = crew.length;
        /* A crowd round the top of Remy's head, swaying a little. */
        const ring = (t: number): V | null => {
          const box = rect(mark);
          if (!box) return null;
          /* Remy sits at x 60, y 20, size 330 in the mark's 1440-wide viewBox. */
          const u = box.width / 1440;
          const R = 165 * u + (phone ? 24 : 40);
          const cx = box.left + 225 * u;
          const cy = Math.min(box.top + 185 * u, vh - 90);
          const sway = Math.sin(t * Math.PI * 2 + k);
          /* On phones the copyright line sits just above Remy, so the crew
             stands in two rows beside him, below that line. */
          if (phone) {
            const copy = rect(document.querySelector(".rf__copy"));
            return {
              x: clamp(
                cx + R * 0.9 + 12 + (k % 2) * 88 + sway * 3,
                56,
                vw - 90,
              ),
              y: clamp(
                (copy ? copy.bottom : cy - R) + 26 + (k >> 1) * 50,
                30,
                vh - 46,
              ),
            };
          }
          const th =
            Math.PI * (1.08 + (0.84 * k) / Math.max(1, n - 1)) + sway * 0.06;
          return {
            x: clamp(cx + R * 1.15 * Math.cos(th) - 10, 56, vw - 90),
            y: clamp(cy + R * Math.sin(th), 30, vh - 60),
          };
        };
        assign(a, [
          { go: () => ({ f: "view", p: ring(0)! }), ms: 900 + k * 80 },
          { follow: ring, ms: 6000 },
          { wait: rand(400, 900) },
        ]);
      });
    };

    /* ---------- Idle life ---------- */
    let nextPlay = performance.now() + 7000;
    let nextNotice = performance.now() + 6000;
    const pointer = { x: 0, y: 0, t: -1e9 };
    const free = (a: Agent, now: number) =>
      !a.run && !a.follow && !a.queue.length && now >= a.until;
    const offscreen = (a: Agent) =>
      a.view.y < -70 ||
      a.view.y > vh + 70 ||
      a.view.x < -120 ||
      a.view.x > vw + 60;

    const inspect = (a: Agent) => {
      const seen = [...document.querySelectorAll(INSPECT)]
        .map((el) => [el, el.getBoundingClientRect()] as const)
        .filter(([, r]) => r.top > 70 && r.bottom < vh - 40 && r.width > 40);
      const blocks = keepClear();
      const choice = seen[Math.floor(Math.random() * seen.length)];
      if (!choice)
        return assign(
          a,
          [{ go: () => margin(-side(a)), hold: rand(600, 1600) }],
          false,
        );
      const [, r] = choice;
      const x0 = r.left + rand(0, Math.max(0, Math.min(r.width - 140, 220)));
      const first = toDoc(r, x0 - r.left, r.height - 10);
      if (!clear({ x: first.p.x, y: first.p.y - sy }, blocks))
        return assign(
          a,
          [{ go: () => margin(-side(a)), hold: rand(600, 1600) }],
          false,
        );
      assign(
        a,
        [
          { go: () => first, hold: 300 },
          {
            go: () => ({
              f: "doc",
              p: { x: first.p.x + rand(30, 70), y: first.p.y + rand(-4, 14) },
            }),
            ease: dart,
            ms: 320,
            hold: 320,
          },
          {
            go: () => ({
              f: "doc",
              p: { x: first.p.x + rand(80, 130), y: first.p.y + rand(-4, 18) },
            }),
            ease: dart,
            ms: 320,
            hold: rand(500, 900),
          },
        ],
        false,
      );
    };

    const idle = (now: number) => {
      const ready = crew.filter((a) => free(a, now));
      if (!ready.length) return;
      for (const a of ready)
        if (offscreen(a))
          assign(
            a,
            [
              {
                go: () => margin(side(a)),
                arc: rand(-0.3, 0.3),
                hold: rand(400, 1200),
              },
            ],
            false,
          );
      const left = ready.filter((a) => free(a, now));
      if (!left.length) return;
      if (!phone && now > nextPlay && left.length >= 2) {
        nextPlay = now + rand(6000, 9000);
        const [lead, next] = left.sort(() => Math.random() - 0.5);
        if (Math.random() < 0.55) {
          assign(
            lead,
            [
              {
                go: () => margin(-side(lead)),
                arc: rand(0.28, 0.4) * (Math.random() < 0.5 ? -1 : 1),
                ms: 1900,
                hold: 900,
              },
            ],
            false,
          );
          assign(
            next,
            [
              {
                follow: () => {
                  const ago = performance.now() - 320;
                  const past =
                    lead.trail.find((s) => s.t >= ago) ??
                    lead.trail[lead.trail.length - 1];
                  return past ? { x: past.p.x - 28, y: past.p.y + 34 } : null;
                },
                ms: 2500,
              },
              { wait: rand(500, 900) },
            ],
            false,
          );
        } else {
          const pa = { ...lead.view },
            pb = { ...next.view };
          assign(
            lead,
            [
              {
                go: () => ({ f: "view", p: pb }),
                arc: 0.38,
                hold: rand(500, 1000),
              },
            ],
            false,
          );
          assign(
            next,
            [
              {
                go: () => ({ f: "view", p: pa }),
                arc: 0.38,
                hold: rand(500, 1000),
              },
            ],
            false,
          );
        }
        return;
      }
      if (fine && now > nextNotice && now - pointer.t < 2500) {
        nextNotice = now + rand(8000, 12000);
        const a = left.sort(
          (p, q) =>
            Math.hypot(p.view.x - pointer.x, p.view.y - pointer.y) -
            Math.hypot(q.view.x - pointer.x, q.view.y - pointer.y),
        )[0];
        const d = Math.hypot(a.view.x - pointer.x, a.view.y - pointer.y);
        if (d < 420) {
          const ux = (pointer.x - a.view.x) / (d || 1),
            uy = (pointer.y - a.view.y) / (d || 1);
          const to =
            d < 100
              ? { x: a.view.x - ux * 70, y: a.view.y - uy * 70 }
              : { x: pointer.x - ux * 110, y: pointer.y - uy * 110 };
          assign(
            a,
            [
              {
                go: () => ({ f: "view", p: to }),
                ease: drift,
                ms: 1300,
                hold: rand(900, 1400),
              },
            ],
            false,
          );
          return;
        }
      }
      const a = left[Math.floor(Math.random() * left.length)];
      const roll = Math.random();
      if (phone || roll < 0.5)
        assign(
          a,
          [{ go: () => margin(-side(a)), hold: rand(700, 2200) }],
          false,
        );
      else if (roll < 0.82) inspect(a);
      else {
        const group = left.filter((b) => b !== a).slice(0, 2);
        const spot = margin(side(a));
        [a, ...group].forEach((b, k) =>
          assign(
            b,
            [
              {
                go: () => ({
                  f: "view",
                  p: {
                    x: clamp(spot.p.x + (k - 1) * 46, 10, vw - 90),
                    y: clamp(spot.p.y + (k % 2) * 40 - 20, 40, vh - 60),
                  },
                }),
                hold: 1300,
              },
              { go: () => margin(-side(b)), hold: rand(400, 1200) },
            ],
            false,
          ),
        );
      }
    };

    /* ---------- The loop ---------- */
    const awayPhone = (a: Agent) => {
      const blocks = [...document.querySelectorAll(TEXT_PHONE)]
        .map((el) => el.getBoundingClientRect())
        .filter(visible);
      a.el.toggleAttribute("data-away", !clear(a.view, blocks));
    };
    let raf = 0;
    let last = 0;
    let tick = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = last ? Math.min(50, now - last) : 16.7;
      last = now;
      sy = window.scrollY;
      for (const a of crew) {
        if (a.run) {
          const r = a.run;
          const t = Math.min(1, (now - r.t0) / r.ms);
          a.p = bez(r, r.ease(t));
          if (t >= 1) {
            a.run = null;
            if (r.lift) lift(a, r.lift);
            a.until = now + r.hold;
            if (phone && !a.queue.length) awayPhone(a);
          }
        } else if (a.follow) {
          const fw = a.follow;
          const t = Math.min(1, (now - fw.t0) / fw.ms);
          const q = fw.follow(t);
          if (a.f === "doc") a.p = { x: a.p.x, y: a.p.y - sy };
          a.f = "view";
          if (q) {
            const k = fw.tight ? 0.45 : 0.2;
            a.p = {
              x: a.p.x + (q.x - a.p.x) * k,
              y: a.p.y + (q.y - a.p.y) * k,
            };
          }
          if (fw.sweep) {
            const r = fw.sweep();
            if (r) {
              bar.style.transform = `translate3d(${r.left.toFixed(1)}px, ${(r.bottom + 6).toFixed(1)}px, 0) scaleX(${(Math.max(0, a.p.x - r.left) / 100).toFixed(3)})`;
              bar.removeAttribute("data-fade");
            }
          }
          if (t >= 1 || !q) {
            a.follow = null;
            unlift(a);
            if (fw.sweep) bar.setAttribute("data-fade", "");
          }
        } else if (now >= a.until && a.queue.length)
          start(a, a.queue.shift()!, now);
        else if (!a.queue.length && now >= a.until) a.moment = false;

        const base = a.f === "doc" ? { x: a.p.x, y: a.p.y - sy } : a.p;
        const rest = !a.run && !a.follow;
        const view = rest
          ? {
              x: base.x + Math.sin(now / 1300 + a.i) * 2.5,
              y: base.y + Math.cos(now / 1700 + a.i * 2) * 2,
            }
          : base;
        a.v = {
          x: a.v.x * 0.5 + ((view.x - a.view.x) / dt) * 0.5,
          y: a.v.y * 0.5 + ((view.y - a.view.y) / dt) * 0.5,
        };
        a.view = view;
        a.trail.push({ t: now, p: view });
        if (a.trail.length > 40) a.trail.shift();
        a.el.style.transform = `translate3d(${view.x.toFixed(1)}px, ${view.y.toFixed(1)}px, 0)`;
      }
      for (let m = 0; m < crew.length; m++)
        for (let n = m + 1; n < crew.length; n++) {
          const a = crew[m],
            b = crew[n];
          const dx = b.view.x - a.view.x,
            dy = b.view.y - a.view.y;
          if (Math.abs(dx) > 104 || Math.abs(dy) > 46) continue;
          const sx = (dx < 0 ? -1 : 1) * 0.7,
            sy2 = (dy < 0 ? -1 : 1) * 0.35;
          const lo = phone ? 40 : 56,
            hi = vw - (phone ? 62 : 100);
          if (!a.run && !a.follow && a.view.x - sx > lo && a.view.x - sx < hi)
            a.p = { x: a.p.x - sx, y: a.p.y - sy2 };
          if (!b.run && !b.follow && b.view.x + sx > lo && b.view.x + sx < hi)
            b.p = { x: b.p.x + sx, y: b.p.y + sy2 };
        }
      if (++tick % 12 === 0) idle(now);
      if (tick % 120 === 0) observe();
    };

    /* ---------- Wiring ---------- */
    const fired = new Map<Element, number>();
    const kinds = new Map<Element, string>();
    const watch = new IntersectionObserver(
      (entries) => {
        const now = performance.now();
        for (const e of entries) {
          if (!e.isIntersecting || now - (fired.get(e.target) ?? -1e9) < 15000)
            continue;
          fired.set(e.target, now);
          const kind = kinds.get(e.target);
          if (kind === "said") said();
          else if (kind === "demo") demo(e.target);
          else if (kind === "agents") agents();
          else if (kind === "who") who();
          else if (kind === "apps") apps();
          else if (kind === "footer") footer(e.target);
        }
      },
      { threshold: 0.35 },
    );
    const observe = () => {
      const list: [string, string][] = phone
        ? [
            [".h-logos", "apps"],
            [".rf__mark--live", "footer"],
          ]
        : [
            [".h-said", "said"],
            [".sd-win", "demo"],
            [".h-presence", "agents"],
            [".h-cards", "who"],
            [".h-logos", "apps"],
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
          const y =
            vh *
            (left ? [0.22, 0.48, 0.7, 0.9] : [0.16, 0.4, 0.62, 0.84])[k >> 1];
          a.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        });
      return;
    }

    if (sy < vh * 0.6) hero();
    else
      crew.forEach((a, k) => {
        a.view = { x: k % 2 ? vw + 60 : -140, y: rand(0.2, 0.8) * vh };
        a.p = { ...a.view };
        assign(
          a,
          [{ wait: k * 90 }, { go: () => margin(k % 2 ? 1 : -1) }],
          false,
        );
      });
    observe();
    const grown = new ResizeObserver(observe);
    grown.observe(document.body);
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
      watch.disconnect();
      grown.disconnect();
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", visibility);
      for (const a of crew) unlift(a);
    };
  }, []);

  return (
    <div ref={layer} className="ac-layer" aria-hidden="true">
      <i className="ac-sweep" data-fade="" />
      {AGENTS.map((a, i) => (
        <div
          key={a.tag}
          className="ac"
          data-phone={PHONE.includes(i) || undefined}
          style={{ "--c": a.color } as React.CSSProperties}
        >
          <div className="ac-face">
            <CuaCursor color={a.color} className="ac-arrow" />
            <span className="ac-tag">{a.tag}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
