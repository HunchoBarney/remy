import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { leaveWaitlist } from "@/components/launch-waitlist";
import { SupportContact } from "@/components/pending";
import { buildPageSeo } from "@/lib/seo";

export const Route = createFileRoute("/_site/leave")({
  head: () => {
    const seo = buildPageSeo({
      title: "Leave the waitlist",
      description:
        "Use the link from your Remy waitlist email to remove your entry and any reservation.",
      path: "/leave",
    });
    return {
      ...seo,
      meta: [...seo.meta, { name: "robots", content: "noindex" }],
    };
  },
  component: Leave,
});

const buttonClass = "h-btn mt-6 disabled:opacity-60";

/** The private leave link from the waitlist form: the token rides in the
 * fragment, so it never reaches a server log, and one press deletes the
 * entry. */
function Leave() {
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<"ready" | "busy" | "left" | "gone">(
    "ready",
  );
  const [error, setError] = useState("");
  useEffect(() => {
    const readLink = () => {
      const value = window.location.hash.slice(1);
      setToken(/^(?:beta\.)?[A-Za-z0-9_-]{43}$/.test(value) ? value : "");
      setState("ready");
      setError("");
    };
    readLink();
    window.addEventListener("hashchange", readLink);
    return () => window.removeEventListener("hashchange", readLink);
  }, []);
  const beta = token?.startsWith("beta.");

  const leave = async () => {
    if (!token || token !== window.location.hash.slice(1) || state !== "ready")
      return;
    setState("busy");
    setError("");
    try {
      if (beta) {
        const response = await fetch("/api/beta-leave", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leaveToken: token.slice(5) }),
          signal: AbortSignal.timeout(15000),
        });
        const data = (await response.json()) as { ok?: unknown };
        if (!response.ok || data.ok !== true)
          throw new Error("Couldn’t withdraw your request. Please try again.");
        if (token !== window.location.hash.slice(1)) return;
        setState("left");
      } else {
        const removed = await leaveWaitlist(token);
        if (token !== window.location.hash.slice(1)) return;
        setState(removed ? "left" : "gone");
      }
      history.replaceState(null, "", window.location.pathname);
    } catch (err) {
      if (token !== window.location.hash.slice(1)) return;
      setError(
        !beta && err instanceof Error
          ? err.message
          : "Something went wrong. Try again.",
      );
      setState("ready");
    }
  };

  return (
    <div
      data-short-page
      className="mx-auto max-w-2xl px-5 pb-16 md:px-6 md:pb-24"
    >
      <header className="py-16 md:py-24">
        <h1 className="text-5xl leading-[1.05] font-semibold tracking-[-0.035em] md:text-7xl">
          {beta ? "Withdraw a beta invite request" : "Leave the waitlist"}
        </h1>
      </header>
      {state === "left" ? (
        <p role="status" className="text-lg">
          {beta ? (
            <>
              No beta invite request remains for this link. If you requested an
              invite earlier, use your original link or email <SupportContact />
              . Your launch waitlist entry and any reservation are unaffected.
            </>
          ) : (
            <>
              You&rsquo;ve left the list. Your waitlist entry and any
              reservation are deleted.
            </>
          )}
        </p>
      ) : state === "gone" ? (
        <p role="status" className="text-lg">
          There&rsquo;s no waitlist entry for this link. It may already be
          deleted.
        </p>
      ) : token ? (
        <>
          <p className="text-lg text-fg-muted">
            {beta
              ? "This removes only the beta invite request made with this link. It won’t affect the launch waitlist or any reservation."
              : "This deletes your waitlist entry, your answers and any reservation. You can join again later."}
          </p>
          <button
            type="button"
            className={buttonClass}
            disabled={state === "busy"}
            onClick={leave}
          >
            {state === "busy"
              ? "Leaving…"
              : beta
                ? "Withdraw request"
                : "Leave the waitlist"}
          </button>
          {error && (
            <p role="alert" className="mt-3 text-sm font-medium">
              {error}
            </p>
          )}
        </>
      ) : (
        <p className="text-lg text-fg-muted">
          Open the private leave link you got when you joined. If you
          don&rsquo;t have it, email <SupportContact /> from the address you
          used and we&rsquo;ll remove your entry.
        </p>
      )}
    </div>
  );
}
