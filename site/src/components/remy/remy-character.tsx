import { useEffect, useId, useRef } from "react";
import { useMotionPause } from "@/components/remy/motion-pause";
import {
  animate,
  motion,
  useAnimationFrame,
  useMotionValue,
  useReducedMotionConfig,
  useTransform,
  type MotionValue,
} from "motion/react";

/**
 * Copied from nodes/mac/Home/src/components/remy-character.tsx for the
 * website. Changed here: explicit face and eye colours in place of the Home
 * app's Tailwind tokens, an optional synthetic voice level for marketing
 * scenes, and no per-frame work while the arms are at rest.
 *
 * The desktop buddy's character on the web: the Pillow D-pad with Drops
 * eyes, ported from nodes/mac/Sources/RemyBuddy (RemyMark.swift,
 * BuddyModel.swift, MarkMotion). Same 100-unit grid, colours, eye poses,
 * timings and per-state motion: arms reach with the voice while listening,
 * a wave runs round them while thinking, one arm presses while working, a
 * hop on done and a shake on error. Reduce Motion keeps only the pose cross-fades.
 */
export type CharacterState =
  | "idle"
  | "listening"
  | "speaking"
  | "thinking"
  | "acting"
  | "confirm"
  | "done"
  | "error";

type Pose = { dx: number; cy: number; rx: number; top: number; bottom: number };
const rest: Pose = { dx: 0, cy: 48.4, rx: 4.3, top: 5.6, bottom: 5.6 };
const poses: Record<CharacterState, Pose> = {
  idle: rest,
  listening: { dx: 0, cy: 47.55, rx: 4.57, top: 6.545, bottom: 6.545 },
  speaking: { dx: 0, cy: 47.55, rx: 4.57, top: 6.545, bottom: 6.545 },
  thinking: { dx: -2.2, cy: 46.4, rx: 4.1, top: 5.2, bottom: 5.2 },
  acting: { dx: 3.6, cy: 48.4, rx: 4.3, top: 5.15, bottom: 5.15 },
  confirm: { dx: 2.4, cy: 48.4, rx: 4.3, top: 5.6, bottom: 5.6 },
  done: { dx: 0, cy: 49.24, rx: 4.3, top: 4.2, bottom: -2.39 },
  error: { dx: 0, cy: 49.8, rx: 4.3, top: 2.6, bottom: 4.4 },
};

const glance = { duration: 0.24, ease: [0.77, 0, 0.175, 1] as const };
const settle = { duration: 0.2, ease: [0.23, 1, 0.32, 1] as const };
const listen = { type: "spring" as const, visualDuration: 0.4, bounce: 0.3 };
const gentle = { duration: 0.2, ease: "easeInOut" as const };

const arms = [
  { color: "#E85262", dir: [0, -1], wedge: "M0,0L100,0L50,50Z" },
  { color: "#B8DC36", dir: [1, 0], wedge: "M100,0L100,100L50,50Z" },
  { color: "#507EEC", dir: [0, 1], wedge: "M100,100L0,100L50,50Z" },
  { color: "#F784AA", dir: [-1, 0], wedge: "M0,100L0,0L50,50Z" },
] as const;

/** The Pillow outline with one arm pulled in by press, its corners rounded as in MarkGeometry.outline. */
function outline(arm: number, press: number) {
  const [t, r, b, l] = [0, 1, 2, 3].map((i) => (i === arm ? press : 0));
  const c: [number, number, number][] = [
    [30, 4 + t, 10],
    [70, 4 + t, 10],
    [70, 30, 9],
    [96 - r, 30, 10],
    [96 - r, 70, 10],
    [70, 70, 9],
    [70, 96 - b, 10],
    [30, 96 - b, 10],
    [30, 70, 9],
    [4 + l, 70, 10],
    [4 + l, 30, 10],
    [30, 30, 9],
  ];
  const n = c.length;
  const last = c[n - 1];
  let d = "M" + (last[0] + c[0][0]) / 2 + "," + (last[1] + c[0][1]) / 2;
  for (let i = 0; i < n; i++) {
    const [px, py, rad] = c[i];
    const [ax, ay] = c[(i - 1 + n) % n];
    const [bx, by] = c[(i + 1) % n];
    const la = Math.hypot(ax - px, ay - py),
      lb = Math.hypot(bx - px, by - py);
    const sx = px + ((ax - px) / la) * rad,
      sy = py + ((ay - py) / la) * rad;
    const ex = px + ((bx - px) / lb) * rad,
      ey = py + ((by - py) / lb) * rad;
    const sweep = (px - ax) * (by - py) - (py - ay) * (bx - px) > 0 ? 1 : 0;
    d +=
      "L" +
      sx +
      "," +
      sy +
      "A" +
      rad +
      "," +
      rad +
      " 0 0 " +
      sweep +
      " " +
      ex +
      "," +
      ey;
  }
  return d + "Z";
}

/** Both eyes: ellipses whose lower half can flip upward, so the open eye morphs into the done arc. */
function eyes(dx: number, cy: number, rx: number, top: number, bottom: number) {
  const k = 0.5523;
  return [42 + dx, 58 + dx]
    .map(
      (cx) =>
        "M" +
        (cx - rx) +
        "," +
        cy +
        "C" +
        (cx - rx) +
        "," +
        (cy - k * top) +
        " " +
        (cx - k * rx) +
        "," +
        (cy - top) +
        " " +
        cx +
        "," +
        (cy - top) +
        "C" +
        (cx + k * rx) +
        "," +
        (cy - top) +
        " " +
        (cx + rx) +
        "," +
        (cy - k * top) +
        " " +
        (cx + rx) +
        "," +
        cy +
        "C" +
        (cx + rx) +
        "," +
        (cy + k * bottom) +
        " " +
        (cx + k * rx) +
        "," +
        (cy + bottom) +
        " " +
        cx +
        "," +
        (cy + bottom) +
        "C" +
        (cx - k * rx) +
        "," +
        (cy + bottom) +
        " " +
        (cx - rx) +
        "," +
        (cy + k * bottom) +
        " " +
        (cx - rx) +
        "," +
        cy +
        "Z",
    )
    .join("");
}

function Arm({
  index,
  press,
  x,
  y,
  id,
}: {
  index: number;
  press: MotionValue<number>;
  x: MotionValue<number>;
  y: MotionValue<number>;
  id: string;
}) {
  const d = useTransform(press, (p) => outline(index, p));
  return (
    <motion.g style={{ x, y }}>
      <motion.path
        d={d}
        fill={arms[index].color}
        clipPath={"url(#w" + index + id + ")"}
        mask={"url(#g" + id + ")"}
      />
    </motion.g>
  );
}

export function RemyCharacter({
  state = "idle",
  level = 0,
  voice = false,
  size = 28,
  className,
  label,
  face = "#FFFFFF",
  ink = "#1B1E26",
  x,
  y,
}: {
  x?: number;
  y?: number;
  state?: CharacterState;
  level?: number;
  voice?: boolean;
  size?: number;
  className?: string;
  label?: string;
  face?: string;
  ink?: string;
}) {
  const id = useId().replace(/:/g, "");
  const { paused } = useMotionPause();
  const reduce = Boolean(useReducedMotionConfig()) || paused;
  const pose = {
    dx: useMotionValue(rest.dx),
    cy: useMotionValue(rest.cy),
    rx: useMotionValue(rest.rx),
    top: useMotionValue(rest.top),
    bottom: useMotionValue(rest.bottom),
  };
  const open = useMotionValue(1);
  const presses = [
    useMotionValue(0),
    useMotionValue(0),
    useMotionValue(0),
    useMotionValue(0),
  ];
  const offsets = arms.map(() => ({
    x: useMotionValue(0),
    y: useMotionValue(0),
  }));
  const listening = useMotionValue(0);
  const waving = useMotionValue(0);
  const signal = useMotionValue(0);
  const lift = useMotionValue(0);
  const stretch = useMotionValue(1);
  const shake = useMotionValue(0);
  const shown = useRef(0);
  const target = useRef(0);
  /* Blinks and glances wait while the character is off screen: each one
     rewrites the SVG and costs the page a layout. */
  const root = useRef<SVGSVGElement>(null);
  const seen = useRef(true);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const watch = new IntersectionObserver(([e]) => {
      seen.current = e.isIntersecting;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  target.current = level;
  const d = useTransform(
    [
      pose.dx,
      pose.cy,
      pose.rx,
      pose.top,
      pose.bottom,
      open,
    ] as MotionValue<number>[],
    (v: number[]) => eyes(v[0], v[1], v[2], v[3] * v[5], v[4] * v[5]),
  );
  const squash = useTransform(stretch, (s) => 2 - s);

  const to = (p: Pose, transition: object) => {
    const t = reduce ? gentle : transition;
    for (const key of Object.keys(p) as (keyof Pose)[])
      animate(pose[key], p[key], t);
  };

  useEffect(() => {
    const live = state === "listening" || state === "speaking";
    animate(signal, state === "listening" ? 1 : 0, {
      duration: live ? 0.12 : 0.3,
      ease: "easeOut",
    });
    animate(listening, live ? 1 : 0, {
      duration: live ? 0.12 : 0.3,
      ease: "easeOut",
    });
    animate(waving, state === "thinking" && !reduce ? 1 : 0, {
      duration: 0.3,
      ease: "easeOut",
    });
    if (state !== "error")
      presses.forEach((p) =>
        animate(p, 0, { type: "spring", duration: 0.4, bounce: 0 }),
      );
    to(
      poses[state],
      state === "listening" || state === "speaking"
        ? listen
        : state === "done" || state === "error"
          ? settle
          : glance,
    );
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (ms: number, fn: () => void) =>
      timers.push(setTimeout(fn, ms));
    if (state === "idle" && !reduce) {
      const look = () =>
        later(9000 + Math.random() * 7000, () => {
          if (!seen.current) return look();
          to({ ...rest, dx: Math.random() < 0.5 ? -2.6 : 2.6 }, glance);
          later(600 + Math.random() * 500, () => {
            to(rest, glance);
            look();
          });
        });
      look();
    }
    if (state === "acting" && !reduce) {
      const press = () => {
        animate(presses[1], 3, { duration: 0.12, ease: "easeOut" });
        later(120, () =>
          animate(presses[1], 0, { duration: 0.16, ease: "easeOut" }),
        );
        later(1600, press);
      };
      later(60, press);
    }
    if (state === "done" && !reduce) {
      animate(lift, [0, 4, 0, 0], {
        duration: 0.62,
        times: [0, 0.27, 0.52, 1],
        ease: "easeInOut",
      });
      animate(stretch, [1, 1.04, 1, 0.9], {
        duration: 0.32,
        times: [0, 0.31, 0.84, 1],
        ease: "easeInOut",
      }).then(() =>
        animate(stretch, 1, { type: "spring", duration: 0.3, bounce: 0.35 }),
      );
    }
    if (state === "error" && !reduce) {
      animate(shake, [0, -3, 3, -2, 2, 0], {
        duration: 0.44,
        times: [0, 0.14, 0.32, 0.5, 0.66, 1],
      });
      presses.forEach((p) =>
        animate(p, 1.4, { duration: 0.25, ease: "easeOut" }),
      );
    }
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, reduce]);

  useEffect(() => {
    if (state === "done" || state === "error" || reduce) {
      open.jump(1);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const blink = () => {
      timer = setTimeout(
        () => {
          if (!seen.current || document.hidden) return blink();
          animate(
            open,
            0.1,
            reduce
              ? { duration: 0.1 }
              : { duration: 0.07, ease: [0.77, 0, 0.175, 1] },
          );
          timer = setTimeout(
            () => {
              animate(
                open,
                1,
                reduce
                  ? { duration: 0.1 }
                  : { duration: 0.13, ease: [0.23, 1, 0.32, 1] },
              );
              blink();
            },
            reduce ? 100 : 70,
          );
        },
        3500 + Math.random() * 3500,
      );
    };
    blink();
    return () => clearTimeout(timer);
  }, [state, reduce, open]);

  useAnimationFrame((ms) => {
    if (
      listening.get() === 0 &&
      waving.get() === 0 &&
      shown.current < 0.01 &&
      offsets[0].x.get() === 0 &&
      offsets[0].y.get() === 0
    )
      return;
    const t = ms / 1000;
    if (voice)
      target.current =
        0.35 +
        0.3 * Math.sin(t * 7.1) * Math.sin(t * 2.3) +
        0.25 * Math.max(0, Math.sin(t * 11.7));
    const goal = target.current;
    shown.current +=
      (goal - shown.current) * (goal > shown.current ? 0.55 : 0.12);
    const weights = [1, 0.8, 0.6, 0.8];
    arms.forEach((arm, i) => {
      const reach = reduce
        ? 0
        : shown.current * listening.get() * 5.5 * weights[i] +
          waving.get() *
            2.6 *
            Math.sin(2 * Math.PI * 0.85 * t - (i * Math.PI) / 2);
      offsets[i].x.set(arm.dir[0] * reach);
      offsets[i].y.set(arm.dir[1] * reach);
    });
  });

  return (
    <svg
      ref={root}
      x={x}
      y={y}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      className={className}
      style={{ overflow: "visible" }}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        {arms.map((arm, i) => (
          <clipPath key={i} id={"w" + i + id}>
            <path d={arm.wedge} />
          </clipPath>
        ))}
        <mask
          id={"g" + id}
          maskUnits="userSpaceOnUse"
          x="-20"
          y="-20"
          width="140"
          height="140"
        >
          <rect x="-20" y="-20" width="140" height="140" fill="#fff" />
          <path d="M0,0L100,100M100,0L0,100" stroke="#000" strokeWidth="2.4" />
          <circle cx="50" cy="50" r="21" fill="#000" />
        </mask>
      </defs>
      <motion.g
        style={{
          x: shake,
          y: useTransform(lift, (v) => -v),
          scaleY: stretch,
          scaleX: squash,
          originX: 0.5,
          originY: 1,
        }}
      >
        {arms.map((_, i) => (
          <Arm
            key={i}
            index={i}
            press={presses[i]}
            x={offsets[i].x}
            y={offsets[i].y}
            id={id}
          />
        ))}
        <circle cx="50" cy="50" r="19" fill={face} />
        <motion.path d={d} fill={ink} />
        <motion.path
          d="M77.96,8.55A50,50 0 0 1 91.45,22.04"
          fill="none"
          strokeWidth="4"
          strokeLinecap="round"
          stroke={ink}
          style={{ opacity: signal }}
        />
      </motion.g>
    </svg>
  );
}
