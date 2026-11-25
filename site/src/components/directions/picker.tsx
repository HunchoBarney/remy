import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** The prototype skill's picker (PICKER.md): number keys, arrows and R, the
 * choice kept in ?v=, and a keyed re-mount so entrances replay. */
export function usePicker(count: number) {
  const [current, setCurrent] = useState(0);
  const [run, setRun] = useState(0);
  useEffect(() => {
    const v = parseInt(new URLSearchParams(location.search).get("v") ?? "", 10);
    if (v >= 1 && v <= count) setCurrent(v - 1);
  }, [count]);
  const select = (i: number) => {
    if (i < 0 || i >= count) return;
    setCurrent(i);
    setRun((r) => r + 1);
    const url = new URL(location.href);
    url.searchParams.set("v", String(i + 1));
    history.replaceState(null, "", url);
  };
  const replay = () => setRun((r) => r + 1);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const n = parseInt(e.key, 10);
      if (n >= 1 && n <= count) select(n - 1);
      else if (e.key === "ArrowRight") select((current + 1) % count);
      else if (e.key === "ArrowLeft") select((current - 1 + count) % count);
      else if (e.key === "r" || e.key === "R") replay();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  return { current, run, select, replay };
}

export function Picker({
  names,
  current,
  onSelect,
  onReplay,
}: {
  names: string[];
  current: number;
  onSelect: (i: number) => void;
  onReplay: () => void;
}) {
  const nav = useRef<HTMLElement>(null);
  const highlight = useRef<HTMLSpanElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  useLayoutEffect(() => {
    const move = () => {
      const el = items.current[current];
      if (!el || !highlight.current) return;
      highlight.current.style.width = el.offsetWidth + "px";
      highlight.current.style.transform = `translateX(${el.offsetLeft}px)`;
    };
    move();
    window.addEventListener("resize", move);
    return () => window.removeEventListener("resize", move);
  }, [current]);
  useEffect(() => {
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => nav.current?.setAttribute("data-ready", "")),
    );
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <nav ref={nav} className="proto-picker" aria-label="Prototype variants">
      <span
        ref={highlight}
        className="proto-picker-highlight"
        aria-hidden="true"
      />
      {names.map((n, i) => (
        <button
          key={n}
          ref={(el) => {
            items.current[i] = el;
          }}
          className="proto-picker-item"
          data-active={i === current ? "" : undefined}
          aria-current={i === current ? "true" : undefined}
          onClick={() => onSelect(i)}
        >
          {n}
        </button>
      ))}
      <span className="proto-picker-divider" aria-hidden="true" />
      <button
        className="proto-picker-item proto-picker-replay"
        aria-label="Replay animation (R)"
        onClick={onReplay}
      >
        ↻
      </button>
    </nav>
  );
}
