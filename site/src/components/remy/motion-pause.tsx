import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

type MotionPause = {
  /** True during Reduce Motion or while the visitor has paused the page. */
  paused: boolean;
  reduce: boolean;
  /** False until the browser's Reduce Motion setting has been read. */
  ready: boolean;
  toggle: () => void;
};

const Context = createContext<MotionPause>({
  paused: false,
  reduce: false,
  ready: false,
  toggle: () => {},
});

/** One pause for every moving thing on a page: the demo, shaders, glows,
 * marquees and bots all read it, so one button stops them all (WCAG 2.2.2). */
export function MotionPauseProvider({ children }: { children: ReactNode }) {
  const [reduce, setReduce] = useState(false);
  const [paused, setPaused] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => {
      setReduce(query.matches);
    };
    apply();
    setReady(true);
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);
  return (
    <Context.Provider
      value={{
        paused: paused || reduce,
        reduce,
        ready,
        toggle: () => setPaused((p) => !p),
      }}
    >
      {children}
    </Context.Provider>
  );
}

export const useMotionPause = () => useContext(Context);

export function PauseButton({ className = "" }: { className?: string }) {
  const { paused, reduce, toggle } = useMotionPause();
  if (reduce) return null;
  return (
    <button type="button" onClick={toggle} className={className}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        {paused ? (
          <path d="M3 1.5v9l7.5-4.5z" fill="currentColor" />
        ) : (
          <path d="M3 1.5h2v9H3zM7 1.5h2v9H7z" fill="currentColor" />
        )}
      </svg>
      {paused ? "Resume motion" : "Pause motion"}
    </button>
  );
}
