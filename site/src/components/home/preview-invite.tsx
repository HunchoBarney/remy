import { type FormEvent, useEffect, useRef, useState } from "react";
import { siteConfig } from "@/site.config";

export function PreviewInvite() {
  const success = useRef<HTMLHeadingElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [stage, setStage] = useState<"rest" | "error" | "busy" | "done">(
    "rest",
  );

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (stage === "done") success.current?.focus({ preventScroll: true });
  }, [stage]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stage === "busy") return;
    const input = event.currentTarget.querySelector("input");
    if (!input?.validity.valid) {
      setStage("error");
      input?.focus();
      return;
    }
    input.value = "";
    setStage("busy");
    timer.current = window.setTimeout(() => setStage("done"), 450);
  }

  return (
    <div className="h-final-form preview-invite">
      {stage === "done" ? (
        <div role="status" className="preview-invite-success">
          <h3 ref={success} tabIndex={-1}>
            Invite request simulated.
          </h3>
          <p>No email was sent or saved.</p>
        </div>
      ) : (
        <form
          aria-label="Request a beta invite"
          action="about:blank"
          method="post"
          noValidate
          onSubmit={submit}
          aria-busy={stage === "busy"}
        >
          <div className="preview-invite-row">
            <label htmlFor="invite-email" className="sr-only">
              Email address
            </label>
            <input
              id="invite-email"
              type="email"
              inputMode="email"
              autoComplete="off"
              maxLength={254}
              required
              placeholder="you@example.com"
              disabled={stage === "busy"}
              aria-invalid={stage === "error" || undefined}
              aria-describedby={
                stage === "error"
                  ? "invite-error invite-consent"
                  : "invite-consent"
              }
              onInput={() => stage === "error" && setStage("rest")}
            />
            <div className="preview-invite-action">
              <button
                className="h-btn"
                type="submit"
                disabled={stage === "busy"}
              >
                {stage === "busy" ? "Requesting…" : "Request an invite"}
              </button>
            </div>
          </div>
          {stage === "error" && (
            <p id="invite-error" role="alert">
              Enter a valid email address.
            </p>
          )}
          <p id="invite-consent" className="preview-invite-consent">
            In the invite beta, we use your email to contact you about Remy’s
            availability. Read our <a href="/privacy">Privacy Policy</a>. Leave
            the list using your private link, unsubscribe from launch emails
            using the link in the email, or contact{" "}
            {siteConfig.supportEmail ? (
              <a href={"mailto:" + siteConfig.supportEmail}>
                {siteConfig.supportEmail}
              </a>
            ) : (
              <a href="/support">Support</a>
            )}
            . This preview doesn’t send or save your email.
          </p>
        </form>
      )}
    </div>
  );
}
