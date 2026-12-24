import { useEffect, useRef, useState } from "react";

type Still = {
  /** Paths under public/, one per colour scheme. */
  dark: string;
  light: string;
  width: number;
  height: number;
  /** Optional narrower copies for phones: [path, width] per scheme. */
  small?: { dark: string; light: string; width: number };
};

type ClipProps = {
  /** Base name under /media: plays /media/<video>.<scheme>[-rm].mp4. */
  video: string;
  still: Still;
  /** What the clip shows, for people who can't see it. */
  label: string;
  /** The LCP image: load it first instead of lazily. */
  priority?: boolean;
  sizes?: string;
  /** Applied to both the still and the video, so they crop the same way. */
  fit?: string;
};

type Playback = "still" | "playing" | "paused";

const scheme = () =>
  window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Resolves on the visitor's first scroll, pointer move, touch or key. Clips
 * wait for it, so a page that is only loaded (or measured) never downloads
 * video, and the still carries the first impression. */
let engaged: Promise<void> | undefined;
const whenEngaged = () =>
  (engaged ??= new Promise((resolve) => {
    const events = [
      "scroll",
      "wheel",
      "pointermove",
      "pointerdown",
      "touchstart",
      "keydown",
    ];
    const done = () => {
      for (const e of events) window.removeEventListener(e, done, true);
      resolve();
    };
    for (const e of events)
      window.addEventListener(e, done, { capture: true, passive: true });
  }));

/**
 * A real product clip over its still. The still is the page's image (it is
 * what search, no-JS and Reduce Motion visitors see); the video fades in over
 * it once it is actually playing. Clips autoplay muted only while on screen,
 * never under Reduce Motion, and always have a pause control.
 */
export function Clip({
  video,
  still,
  label,
  priority = false,
  sizes = "100vw",
  fit = "object-cover object-top",
}: ClipProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playback, setPlayback] = useState<Playback>("still");
  const [visible, setVisible] = useState(false);
  const userPaused = useRef(false);
  const inView = useRef(false);

  const source = (motion: boolean) =>
    `/media/${video}.${scheme()}${motion ? "" : "-rm"}.mp4`;

  const play = (motion: boolean) => {
    const el = ref.current;
    if (!el) return;
    const next = source(motion);
    if (!el.src.endsWith(next)) el.src = next;
    el.play().catch(() => setPlayback("still"));
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView.current = entry.isIntersecting;
        if (entry.isIntersecting) {
          if (userPaused.current || reducedMotion()) return;
          void whenEngaged().then(() => {
            if (inView.current && !userPaused.current && !reducedMotion())
              play(true);
          });
        } else if (!el.paused) {
          el.pause();
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(el);
    // A scheme change mid-clip swaps to the matching render at the same time.
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => {
      if (!el.src) return;
      const at = el.currentTime;
      const wasPlaying = !el.paused;
      el.src = source(!el.src.includes("-rm"));
      el.currentTime = at;
      if (wasPlaying) el.play().catch(() => {});
    };
    media.addEventListener("change", onScheme);
    // Turning on Reduce Motion stops a clip that started on its own.
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotion = () => {
      if (motion.matches && !el.paused && !el.src.includes("-rm")) el.pause();
    };
    motion.addEventListener("change", onMotion);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", onScheme);
      motion.removeEventListener("change", onMotion);
    };
  }, []);

  const toggle = () => {
    const el = ref.current;
    if (!el) return;
    if (playback === "playing") {
      userPaused.current = true;
      el.pause();
    } else {
      userPaused.current = false;
      play(!reducedMotion());
    }
  };

  return (
    <div className="relative h-full w-full overflow-hidden">
      <picture>
        {still.small && (
          <source
            media="(prefers-color-scheme: dark) and (max-width: 640px)"
            srcSet={still.small.dark}
          />
        )}
        <source media="(prefers-color-scheme: dark)" srcSet={still.dark} />
        {still.small && (
          <source media="(max-width: 640px)" srcSet={still.small.light} />
        )}
        <img
          src={still.light}
          width={still.width}
          height={still.height}
          alt={label}
          sizes={sizes}
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : "auto"}
          decoding={priority ? "sync" : "async"}
          className={`block h-full w-full ${fit}`}
        />
      </picture>
      <video
        ref={ref}
        muted
        loop
        playsInline
        preload="none"
        aria-hidden="true"
        tabIndex={-1}
        onPlaying={() => {
          setVisible(true);
          setPlayback("playing");
        }}
        onPause={() => setPlayback("paused")}
        className={`absolute inset-0 h-full w-full ${fit} transition-opacity duration-300 ease-out motion-reduce:transition-none ${
          visible ? "opacity-100" : "opacity-0"
        }`}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={
          playback === "playing" ? `Pause: ${label}` : `Play: ${label}`
        }
        className="pressable absolute right-3 bottom-3 flex size-11 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-md hover:bg-black/70"
      >
        {playback === "playing" ? (
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect
              x="2.5"
              y="2"
              width="3"
              height="10"
              rx="1"
              fill="currentColor"
            />
            <rect
              x="8.5"
              y="2"
              width="3"
              height="10"
              rx="1"
              fill="currentColor"
            />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path
              d="M4 2.2v9.6c0 .6.6.9 1.1.6l7.4-4.8a.7.7 0 0 0 0-1.2L5.1 1.6C4.6 1.3 4 1.6 4 2.2Z"
              fill="currentColor"
            />
          </svg>
        )}
      </button>
    </div>
  );
}
