import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useRef, useState } from "react";
import { siteConfig } from "@/site.config";

// Public by design. The dev server uses Cloudflare's documented always-pass
// TEST key, so local work needs no Turnstile account; builds use the site's
// widget, whose secret the Worker holds as TURNSTILE_SECRET_KEY.
const TURNSTILE_SITE_KEY =
  (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) ||
  (import.meta.env.DEV
    ? "1x00000000000000000000AA"
    : siteConfig.turnstileSiteKey);

/** How long a submit waits for a Turnstile token before going without one. */
const TOKEN_TIMEOUT_MS = 10_000;

type TurnstileApi = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      appearance?: string;
      action?: string;
      callback: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
      "timeout-callback"?: () => void;
    },
  ): string;
  reset(widgetId?: string): void;
};

type Status = "idle" | "sending" | "done" | "error";

/**
 * The beta waitlist. Turnstile's script loads on the first focus of the email
 * field, never on page load, so the page's performance stays its own.
 */
export function WaitlistForm({ source }: { source: string }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [wants, setWants] = useState("");
  /* The question opens once there's an email to send it with, so the form
     stays one row until someone starts. */
  const asking = email.trim() !== "" || wants !== "";
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");
  const widgetRef = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const started = useRef(false);
  /** True from the first start until Turnstile fails: a token may still come. */
  const live = useRef(false);
  const token = useRef("");
  const waiting = useRef<((value: string) => void) | null>(null);

  const receive = (value: string) => {
    token.current = value;
    waiting.current?.(value);
    waiting.current = null;
  };

  const startTurnstile = () => {
    if (started.current) return;
    started.current = true;
    live.current = true;
    const w = window as unknown as {
      turnstile?: TurnstileApi;
      onloadRemyTurnstile?: () => void;
    };
    const render = () => {
      if (!w.turnstile || !widgetRef.current || widgetId.current) return;
      widgetId.current = w.turnstile.render(widgetRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        appearance: "interaction-only",
        action: "waitlist",
        callback: receive,
        "expired-callback": () => {
          token.current = "";
        },
        "error-callback": () => {
          live.current = false;
          receive("");
        },
        "timeout-callback": () => {
          live.current = false;
          receive("");
        },
      });
    };
    if (w.turnstile) return render();
    w.onloadRemyTurnstile = render;
    const script = document.createElement("script");
    script.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadRemyTurnstile";
    script.async = true;
    script.onerror = () => {
      live.current = false;
      receive("");
    };
    document.head.appendChild(script);
  };

  const nextToken = () =>
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        waiting.current = null;
        resolve("");
      }, TOKEN_TIMEOUT_MS);
      waiting.current = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
    });

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (status === "sending") return;
    const form = new FormData(e.currentTarget);
    setStatus("sending");
    setMessage("");
    startTurnstile();
    let value = token.current;
    if (!value && live.current) value = await nextToken();
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          source,
          remy_hp: form.get("remy_hp") ?? "",
          wants: wants.trim() || undefined,
          turnstileToken: value || undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Something went wrong.");
      setStatus("done");
    } catch (err) {
      setStatus("error");
      setMessage(
        err instanceof Error ? err.message : "Something went wrong. Try again.",
      );
    } finally {
      token.current = "";
      const w = window as unknown as { turnstile?: TurnstileApi };
      if (w.turnstile && widgetId.current) w.turnstile.reset(widgetId.current);
    }
  };

  if (status === "done") {
    return (
      <div aria-live="polite" className="rounded-2xl py-2">
        <p className="text-lg font-semibold tracking-tight">
          You&rsquo;re on the list.
        </p>
        <p className="mt-1 text-fg-muted">
          We&rsquo;ll email {email} when there&rsquo;s a Remy build for you.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate={false}>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor={`${id}-email`} className="sr-only">
          Email address
        </label>
        <input
          id={`${id}-email`}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={254}
          value={email}
          onFocus={startTurnstile}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
          aria-invalid={status === "error"}
          aria-describedby={`${id}-consent${status === "error" ? ` ${id}-error` : ""}`}
          className="h-12 min-w-0 flex-1 rounded-full border border-border bg-bg px-5 text-base placeholder:text-fg-muted/80 focus:border-fg/40"
        />
        {/* A field people never see. Bots fill it; the server ignores them. */}
        <div
          aria-hidden="true"
          className="absolute -left-[9999px] h-px w-px overflow-hidden"
        >
          <label>
            Leave this empty
            <input
              type="text"
              name="remy_hp"
              tabIndex={-1}
              autoComplete="off"
            />
          </label>
        </div>
        <button
          type="submit"
          disabled={status === "sending"}
          className="pressable h-12 shrink-0 rounded-full bg-accent px-6 text-[15px] font-medium text-accent-fg hover:opacity-85 disabled:opacity-60"
        >
          {status === "sending" ? "Sending…" : "Request an invite"}
        </button>
      </div>
      <div className="wl-more" data-open={asking || undefined} inert={!asking}>
        <div>
          <label
            htmlFor={`${id}-wants`}
            className="mt-4 block text-sm font-medium text-fg"
          >
            Besides your Mac, what would you want Remy to run first?{" "}
            <span className="font-normal text-fg-muted">Optional</span>
          </label>
          <input
            id={`${id}-wants`}
            name="wants"
            type="text"
            autoComplete="off"
            maxLength={280}
            value={wants}
            onChange={(e) => setWants(e.target.value)}
            className="mt-2 h-11 w-full rounded-full border border-border bg-bg px-5 text-base focus:border-fg/40"
          />
        </div>
      </div>
      <div ref={widgetRef} className="mt-2 empty:hidden" />
      <p id={`${id}-consent`} className="mt-3 text-sm text-fg-muted">
        We&rsquo;ll use your email only to invite you to the Remy beta and tell
        you when Remy launches. Ask us to remove it any time. See the{" "}
        <Link
          to="/privacy"
          className="underline underline-offset-3 hover:text-fg"
        >
          privacy policy
        </Link>
        .
      </p>
      <div aria-live="polite">
        {status === "error" && (
          <p id={`${id}-error`} className="mt-3 text-sm font-medium text-fg">
            {message}
          </p>
        )}
      </div>
    </form>
  );
}
