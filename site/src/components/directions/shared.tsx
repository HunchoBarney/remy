import { Link } from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";

export const RemyFooter = lazy(() => import("@/components/blocx/RemyFooter"));

/** Mounts children once they come near the screen; the fallback holds the space and the words. */
export function WhenNear({
  children,
  fallback,
  margin = "400px",
}: {
  children: ReactNode;
  fallback: ReactNode;
  margin?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seen = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) return;
        seen.disconnect();
        setNear(true);
      },
      { rootMargin: `${margin} 0px` },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, [margin]);
  return (
    <div ref={ref}>
      {near ? <Suspense fallback={fallback}>{children}</Suspense> : fallback}
    </div>
  );
}

/** True while the element is on screen: loops and timers run only then. */
export function useOnScreen<T extends HTMLElement>(margin = "0px") {
  const ref = useRef<T>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setOn(e.isIntersecting), {
      rootMargin: `${margin} 0px`,
    });
    io.observe(el);
    return () => io.disconnect();
  }, [margin]);
  return [ref, on] as const;
}

export function FooterFallback() {
  return (
    <footer style={{ minHeight: "100svh" }}>
      <nav
        aria-label="Footer"
        style={{ display: "flex", flexWrap: "wrap", gap: 16, padding: 48 }}
      >
        <Link to="/features">Features</Link>
        <Link to="/faq">FAQ</Link>
        <Link to="/support">Support</Link>
        <Link to="/privacy">Privacy</Link>
        <Link to="/terms">Terms</Link>
        <Link to="/acceptable-use">Acceptable use</Link>
      </nav>
    </footer>
  );
}

export function Arrow({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 8h9m0 0L8.75 4.25M12.5 8l-3.75 3.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** An agent's pointer: the macOS arrow in the agent's colour with a white keyline. */
export function AgentCursor({ colour }: { colour: string }) {
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
      <path
        d="M4 2.5v15.2l4.1-3.9 2.6 5.9 2.9-1.3-2.6-5.8 5.7-.3L4 2.5Z"
        fill={colour}
        stroke="#fff"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
