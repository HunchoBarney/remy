import { useEffect, useState } from "react";

const KEY = "remy-own-cursor";

/** Swaps Remy's blue cursor for the visitor's own system pointer, and
 * remembers the choice on this device. */
export function CursorToggle({ className = "" }: { className?: string }) {
  const [own, setOwn] = useState(false);
  useEffect(() => {
    setOwn(document.documentElement.classList.contains("own-cursor"));
  }, []);
  return (
    <button
      type="button"
      aria-pressed={own}
      className={className}
      onClick={() => {
        const next = !own;
        setOwn(next);
        document.documentElement.classList.toggle("own-cursor", next);
        try {
          if (next) localStorage.setItem(KEY, "1");
          else localStorage.removeItem(KEY);
        } catch {}
      }}
    >
      <svg width="14" height="14" viewBox="0 0 128 128" aria-hidden="true">
        <path
          d="M55 30C48 28 42 33 43 41C43 41 64 98 64 98C67 106 73 106 77 99C77 99 86 79 86 79C88 75 91 72 95 70C95 70 108 63 108 63C115 59 114 53 107 50C107 50 55 30 55 30Z"
          fill={own ? "none" : "#5EC0E8"}
          stroke="currentColor"
          strokeWidth="9"
          strokeLinejoin="round"
        />
      </svg>
      Use standard cursor
    </button>
  );
}
