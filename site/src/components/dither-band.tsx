import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useMotionPause } from "@/components/remy/motion-pause";

/* The owner's components, as given: React Bits Dither loads on its own. */
const Dither = lazy(() => import("@/components/Dither"));

/** True once the page has loaded and the browser is idle, so decoration never
 * competes with the first paint. */
export function useIdleAfterLoad(enabled = true) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let id: number | undefined;
    const start = () => {
      id = window.requestIdleCallback
        ? window.requestIdleCallback(() => setReady(true), { timeout: 1500 })
        : window.setTimeout(() => setReady(true), 200);
    };
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    return () => {
      window.removeEventListener("load", start);
      if (id === undefined) return;
      if (window.cancelIdleCallback) window.cancelIdleCallback(id);
      else window.clearTimeout(id);
    };
  }, [enabled]);
  return enabled && ready;
}

/** The Dither band at the top of a page. The first paint is a still of the
 * Dither's first frame, so the band looks finished at once. With `live`, the
 * real Dither mounts under it once the page is idle and the still fades away.
 * Under Reduce Motion, or without WebGL, the still stays. */
export function DitherBand({
  live = false,
  defer = false,
}: {
  live?: boolean;
  defer?: boolean;
}) {
  const { reduce, paused, ready } = useMotionPause();
  const [near, setNear] = useState(!defer);
  const on = useIdleAfterLoad(live && ready && !reduce && near);
  const [shown, setShown] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!live || !defer || near || reduce || !ref.current) return;
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setNear(true);
          seen.disconnect();
        }
      },
      { rootMargin: "180px 0px" },
    );
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, [live, defer, near, reduce]);
  useEffect(() => {
    setShown(false);
    const root = ref.current;
    if (!on || !root) return;
    const reveal = () => setShown(!!root.querySelector("canvas[data-drawn]"));
    const seen = new MutationObserver(reveal);
    seen.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-drawn"],
    });
    reveal();
    return () => seen.disconnect();
  }, [on]);
  return (
    <div
      ref={ref}
      className="dither-band"
      data-live={(on && shown) || undefined}
      aria-hidden="true"
    >
      {on && (
        <Suspense fallback={null}>
          <Dither
            palette={["#ffffff", "#F784AA", "#E85262", "#507EEC", "#B8DC36"]}
            backgroundColor="#ffffff"
            waveColor="#507EEC"
            colorNum={5}
            pixelSize={3}
            waveSpeed={0.03}
            waveFrequency={2.4}
            waveAmplitude={0.32}
            brightness={0.18}
            mouseRadius={0.6}
            dpr={1}
            disableAnimation={reduce || paused}
            enableMouseInteraction={!paused}
            clickRipple={!paused}
            intro={false}
          />
        </Suspense>
      )}
      <div className="dither-band-still" />
    </div>
  );
}
