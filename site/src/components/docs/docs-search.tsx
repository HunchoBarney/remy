import { useNavigate } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DocsResult } from "@/lib/docs-search";

type State =
  | { kind: "empty" }
  | { kind: "results"; query: string; rows: DocsResult[] }
  | { kind: "error" };

const isEditable = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** Focuses the section a result points to once the new page has rendered,
 * so keyboard and screen-reader users land where they asked to go. */
export function focusTarget(hash: string | undefined) {
  requestAnimationFrame(() => {
    const target =
      (hash && document.getElementById(hash)) ||
      document.querySelector<HTMLElement>("#main h1");
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: Boolean(hash) });
    if (hash) target.scrollIntoView({ block: "start" });
  });
}

/** Search docs: a button, Ctrl/Cmd+K, and a dialog that searches the guides
 * in the browser. Radix Dialog keeps focus inside and restores it on close. */
export function DocsSearch() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<State>({ kind: "empty" });
  const [active, setActive] = useState(0);
  const [hint, setHint] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const listId = useId();
  const statusId = useId();
  const input = useRef<HTMLInputElement>(null);
  const leaving = useRef(false);

  useEffect(() => {
    setHint(/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K");
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.key.toLowerCase() !== "k") return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (isEditable(e.target)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setState({ kind: "empty" });
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      import("@/lib/docs-search")
        .then(({ searchDocs }) => searchDocs(q))
        .then((rows) => {
          if (!live) return;
          setState({ kind: "results", query: q, rows });
          setActive(0);
        })
        .catch(() => live && setState({ kind: "error" }));
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, query, attempt]);

  const go = useCallback(
    (row: DocsResult) => {
      const [to, hash] = row.href.split("#");
      leaving.current = true;
      setOpen(false);
      void navigate({ to, hash, hashScrollIntoView: false }).then(() =>
        focusTarget(hash),
      );
    },
    [navigate],
  );

  const rows =
    state.kind === "results" && state.query === query.trim() ? state.rows : [];
  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !rows.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next = (active + step + rows.length) % rows.length;
      setActive(next);
      document
        .getElementById(`${listId}-${next}`)
        ?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(rows[active]);
    }
  };

  const status =
    state.kind === "results" && state.query !== query.trim()
      ? ""
      : state.kind === "error"
        ? "Search is unavailable. Try again, or browse the guides."
        : state.kind === "empty"
          ? "Search by topic, or try “microphone” or “updates.”"
          : rows.length === 0
            ? "No results. Try a different word, or browse the guides."
            : rows.length === 1
              ? "1 result"
              : `${rows.length} results`;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Dialog.Trigger className="docs-search-trigger">
        <svg aria-hidden viewBox="0 0 20 20" width="16" height="16">
          <circle
            cx="9"
            cy="9"
            r="5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="m13.2 13.2 3.6 3.6"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
        <span>Search docs</span>
        {hint && (
          <kbd aria-hidden className="docs-kbd">
            {hint}
          </kbd>
        )}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="docs-search-scrim" />
        <Dialog.Content
          className="docs-search-dialog"
          aria-describedby={statusId}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            if (!leaving.current) return;
            leaving.current = false;
            e.preventDefault();
          }}
        >
          <div className="docs-search-bar">
            <Dialog.Title className="sr-only">Search docs</Dialog.Title>
            <label htmlFor={listId + "-input"} className="sr-only">
              Search docs
            </label>
            <svg
              aria-hidden
              viewBox="0 0 20 20"
              width="18"
              height="18"
              className="shrink-0 text-fg-muted"
            >
              <circle
                cx="9"
                cy="9"
                r="5.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <path
                d="m13.2 13.2 3.6 3.6"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
            <input
              ref={input}
              id={listId + "-input"}
              type="search"
              role="combobox"
              aria-expanded={rows.length > 0}
              aria-controls={listId}
              aria-activedescendant={
                rows.length ? `${listId}-${active}` : undefined
              }
              aria-autocomplete="list"
              autoComplete="off"
              spellCheck={false}
              placeholder="Search docs…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKey}
              className="docs-search-input"
            />
            <Dialog.Close className="docs-search-close">Close</Dialog.Close>
          </div>
          <p
            id={statusId}
            role="status"
            aria-live="polite"
            className="docs-search-status"
          >
            {status}
          </p>
          {state.kind === "error" && (
            <div className="docs-search-actions">
              <button
                type="button"
                className="docs-chip"
                onClick={() => setAttempt((n) => n + 1)}
              >
                Try again
              </button>
            </div>
          )}
          {rows.length > 0 && (
            <ul
              id={listId}
              role="listbox"
              aria-label="Results"
              className="docs-search-results"
            >
              {rows.map((row, i) => (
                <li
                  key={row.key}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className="docs-search-row"
                  onPointerMove={() => setActive(i)}
                  onClick={() => go(row)}
                >
                  <span className="docs-search-label">{row.label}</span>
                  {row.snippet && (
                    <span className="docs-search-snippet">{row.snippet}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {state.kind !== "results" || rows.length === 0 ? (
            <div className="docs-search-actions">
              <a
                href="/docs"
                className="docs-chip"
                onClick={(e) => {
                  e.preventDefault();
                  leaving.current = true;
                  setOpen(false);
                  void navigate({ to: "/docs" }).then(() =>
                    focusTarget(undefined),
                  );
                }}
              >
                Browse the guides
              </a>
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
