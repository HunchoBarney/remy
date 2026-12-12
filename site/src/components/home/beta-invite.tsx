import { type FormEvent, useEffect, useRef, useState } from "react";
import { regexes } from "zod";
import { LeaveLink } from "@/components/launch-waitlist";
import { SupportContact } from "@/components/pending";
import { useTurnstile } from "@/components/use-turnstile";

const preview = import.meta.env.VITE_DOCS_PREVIEW === "1";

export function BetaInvite() {
  const turnstile = useTurnstile("waitlist");
  const success = useRef<HTMLHeadingElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [leaveToken, setLeaveToken] = useState("");

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (done) success.current?.focus({ preventScroll: true });
  }, [done]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const input = form.querySelector<HTMLInputElement>("#invite-email")!;
    const email = input.value.trim();
    if (!input.validity.valid || !regexes.email.test(email)) {
      setError("Enter a valid email address.");
      input.focus();
      return;
    }
    setError("");
    setBusy(true);
    if (preview) {
      input.value = "";
      timer.current = window.setTimeout(() => setDone(true), 450);
      return;
    }
    const remy_hp = new FormData(form).get("remy_hp");
    let confirmed = false;
    try {
      const turnstileToken = await turnstile.getToken();
      if (!turnstileToken) {
        setError("Complete the human check and try again.");
        return;
      }
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          source: "home",
          remy_hp,
          turnstileToken,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await response.json()) as {
        ok?: unknown;
        leaveToken?: unknown;
      };
      if (
        !response.ok ||
        data.ok !== true ||
        typeof data.leaveToken !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(data.leaveToken)
      ) {
        setError(
          response.status === 429
            ? "Too many tries. Wait a minute and try again."
            : "We couldn’t confirm your request. Please try again.",
        );
        return;
      }
      input.value = "";
      confirmed = true;
      setLeaveToken(data.leaveToken);
      setDone(true);
    } catch {
      setError("We couldn’t confirm your request. Please try again.");
    } finally {
      setBusy(false);
      if (!confirmed) turnstile.reset();
    }
  }

  return (
    <div className="h-final-form beta-invite">
      {done ? (
        <div role="status" className="beta-invite-success [&_input]:flex-1!">
          <h3 ref={success} tabIndex={-1}>
            {preview ? "Invite request simulated." : "Beta invite requested."}
          </h3>
          {preview ? (
            <p>No email was sent or saved.</p>
          ) : (
            <>
              <LeaveLink token={leaveToken} beta />
              <p className="beta-invite-consent">
                Need help? Email <SupportContact />.
              </p>
            </>
          )}
        </div>
      ) : (
        <form
          aria-label="Request a beta invite"
          action={preview ? "about:blank" : "/api/waitlist"}
          method="post"
          noValidate
          onSubmit={submit}
          onFocus={preview ? undefined : turnstile.start}
          aria-busy={busy}
        >
          <div className="beta-invite-row">
            <label htmlFor="invite-email" className="sr-only">
              Email address
            </label>
            <input
              id="invite-email"
              type="email"
              inputMode="email"
              autoComplete={preview ? "off" : "email"}
              autoCapitalize="none"
              spellCheck={false}
              maxLength={254}
              required
              placeholder="you@example.com"
              disabled={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={
                error ? "invite-error invite-consent" : "invite-consent"
              }
              onInput={() => setError("")}
            />
            <div className="beta-invite-action">
              <button className="h-btn" type="submit" disabled={busy}>
                {busy ? "Requesting…" : "Request an invite"}
              </button>
            </div>
          </div>
          {!preview && (
            <>
              <label
                aria-hidden="true"
                className="absolute -left-[9999px] h-px w-px overflow-hidden"
              >
                Leave this empty
                <input
                  type="text"
                  name="remy_hp"
                  tabIndex={-1}
                  autoComplete="off"
                />
              </label>
              <div ref={turnstile.region} className="mt-2 empty:hidden" />
            </>
          )}
          {error && (
            <p id="invite-error" role="alert">
              {error}
            </p>
          )}
          <p id="invite-consent" className="beta-invite-consent">
            We’ll use your email only for this beta invite request, not for
            launch updates or a plan reservation. Read our{" "}
            <a href="/privacy">Privacy Policy</a>. Withdraw a new request with
            your private link or email <SupportContact />.
            {preview && " This preview doesn’t send or save your email."}
          </p>
        </form>
      )}
    </div>
  );
}
