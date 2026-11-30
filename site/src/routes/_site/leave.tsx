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
    const value = window.location.hash.slice(1);
    setToken(/^[A-Za-z0-9_-]{43}$/.test(value) ? value : "");
  }, []);

  const leave = async () => {
    if (!token) return;
    setState("busy");
    setError("");
    try {
      const removed = await leaveWaitlist(token);
      setState(removed ? "left" : "gone");
      history.replaceState(null, "", window.location.pathname);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Something went wrong. Try again.",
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
          Leave the waitlist
        </h1>
      </header>
      {state === "left" ? (
        <p role="status" className="text-lg">
          You&rsquo;ve left the list. Your waitlist entry and any reservation
          are deleted.
        </p>
      ) : state === "gone" ? (
        <p role="status" className="text-lg">
          There&rsquo;s no waitlist entry for this link. It may already be
          deleted.
        </p>
      ) : token ? (
        <>
          <p className="text-lg text-fg-muted">
            This deletes your waitlist entry, your answers and any reservation.
            You can join again later.
          </p>
          <button
            type="button"
            className={buttonClass}
            disabled={state === "busy"}
            onClick={leave}
          >
            {state === "busy" ? "Leaving…" : "Leave the waitlist"}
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
