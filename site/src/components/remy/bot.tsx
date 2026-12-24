import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { BotAvatarProps } from "bot-avatars";

const BotAvatar = lazy(() =>
  import("bot-avatars").then((m) => ({ default: m.BotAvatar })),
);

/** A libraries.dev bot (bot-avatars, MIT). It draws on a canvas, so it mounts
 * in the browser once it is near the screen and the page is idle, fades in,
 * and stops drawing while it is off screen. Free shapes, states and shadings only. Decorative: the
 * agent's name is always in text beside it. */
export function Bot({
  size,
  className = "",
  paused,
  ...props
}: Omit<BotAvatarProps, "size"> & { size: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [ready, setReady] = useState(false);
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let id: number | undefined;
    const mount = () => {
      if (id !== undefined) return;
      id = window.requestIdleCallback
        ? window.requestIdleCallback(() => setReady(true), { timeout: 1500 })
        : window.setTimeout(() => setReady(true), 400);
    };
    const near = new IntersectionObserver(
      ([entry]) => entry.isIntersecting && mount(),
      { rootMargin: "300px 0px" },
    );
    const observer = new IntersectionObserver(([entry]) =>
      setSeen(entry.isIntersecting),
    );
    near.observe(el);
    observer.observe(el);
    return () => {
      if (id !== undefined) {
        if (window.cancelIdleCallback) window.cancelIdleCallback(id);
        else window.clearTimeout(id);
      }
      near.disconnect();
      observer.disconnect();
    };
  }, []);
  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={`remy-bot ${className}`}
      data-ready={ready || undefined}
      style={{
        display: "inline-block",
        width: size,
        height: size,
        flex: "none",
      }}
    >
      {ready && (
        <Suspense fallback={null}>
          <BotAvatar
            shading="plastic"
            {...props}
            paused={paused || !seen}
            size={size}
          />
        </Suspense>
      )}
    </span>
  );
}
