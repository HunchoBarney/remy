import { type FormEvent, useEffect, useRef, useState } from "react";
import { SupportContact } from "@/components/pending";
import { useTurnstile } from "@/components/use-turnstile";

const devices = [
  ["mac", "Mac"],
  ["windows", "Windows PC"],
  ["fire-tv", "Fire TV"],
  ["iphone", "iPhone"],
] as const;

const answers = [
  ["yes", "Yes, I'd pay $30 a month"],
  ["maybe", "Maybe, at a lower price"],
  ["no", "No, I'd only use it free"],
] as const;

const plans = [
  ["remy", "Remy $30/mo"],
  ["pro", "Remy Pro $100/mo"],
  ["max", "Remy Max $200/mo"],
] as const;

const inputClass =
  "h-12 w-full min-w-0 rounded-full border border-border bg-bg px-5 text-base focus:border-fg/40";
const buttonClass =
  "pressable mt-5 min-h-12 w-full rounded-full bg-accent px-5 py-3 text-[15px] font-medium text-accent-fg hover:opacity-85 disabled:opacity-60";
const quietButton =
  "mx-auto mt-3 block px-4 py-2 text-sm text-fg-muted underline underline-offset-4 disabled:opacity-60";

function campaign() {
  const query = new URLSearchParams(window.location.search);
  return Object.fromEntries(
    ["source", "medium", "campaign", "term", "content"].flatMap((key) => {
      const value = query.get(`utm_${key}`)?.trim();
      return value ? [[key, value.slice(0, 128)]] : [];
    }),
  );
}

async function post(path: string, payload: object) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    reserveToken?: string;
    alreadyJoined?: boolean;
    removed?: boolean;
    error?: string;
  };
  if (!response.ok || !data.ok) {
    throw new Error(data.error ?? "Something went wrong. Try again.");
  }
  return data;
}

/** Deletes the entry behind a private leave token. True when an entry was
 * deleted, false when none was left for that token. */
export async function leaveWaitlist(reserveToken: string) {
  const data = await post("/api/reservations/leave", { reserveToken });
  return data.removed === true;
}

/** The private link that deletes this entry later. It's the only copy: the
 * server keeps a hash of the token, never the token. */
export function LeaveLink({
  token,
  beta = false,
}: {
  token: string;
  beta?: boolean;
}) {
  const link = `${window.location.origin}/leave#${beta ? "beta." : ""}${token}`;
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-5 rounded-2xl border border-border bg-bg px-4 py-3 text-left text-sm">
      <p className="font-medium text-fg">Your private leave link</p>
      <p className="mt-1 text-fg-muted">
        {beta
          ? "Keep this link private. Anyone with it can withdraw a new request. If you asked before, only your original link or support can remove that earlier request."
          : "Keep it to leave the list or remove your reservation at any time. Anyone with the link can remove your entry."}
      </p>
      <div className="mt-3 flex gap-2">
        <input
          readOnly
          value={link}
          aria-label="Your private leave link"
          onFocus={(e) => e.currentTarget.select()}
          className="h-10 min-w-0 flex-1 rounded-full border border-border bg-bg-raised px-4 text-xs"
        />
        <button
          type="button"
          className="h-10 shrink-0 rounded-full border border-border px-4 font-medium"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(link);
              setCopied(true);
            } catch {}
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

type Stage = "join" | "reserve" | "declined" | "done" | "already" | "left";

export function LaunchWaitlist() {
  const turnstile = useTurnstile("reservation");
  const [maybe, setMaybe] = useState(false);
  const [stage, setStage] = useState<Stage>("join");
  const [receipt, setReceipt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (stage === "join") return;
    result.current?.scrollIntoView({ block: "start" });
    result.current?.focus({ preventScroll: true });
  }, [stage]);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const join = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const fairPrice = fields.get("fairPrice");
    void run(async () => {
      try {
        const data = await post("/api/reservations", {
          email: fields.get("email"),
          devices: fields.getAll("devices"),
          payIntent: fields.get("payIntent"),
          fairPrice:
            typeof fairPrice === "string" && fairPrice
              ? Number(fairPrice)
              : undefined,
          utm: campaign(),
          remy_hp: fields.get("remy_hp"),
          turnstileToken: await turnstile.getToken(),
        });
        if (data.alreadyJoined) return setStage("already");
        if (!data.reserveToken)
          throw new Error("Something went wrong. Try again.");
        setReceipt(data.reserveToken);
        setStage("reserve");
      } finally {
        turnstile.reset();
      }
    });
  };

  const reserve = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const plan = new FormData(event.currentTarget).get("plan");
    void run(async () => {
      await post("/api/reservations/confirm", { reserveToken: receipt, plan });
      setStage("done");
    });
  };

  const leave = () =>
    run(async () => {
      await leaveWaitlist(receipt);
      setReceipt("");
      setStage("left");
    });

  if (stage !== "join") {
    return (
      <div ref={result} tabIndex={-1} className="scroll-mt-24">
        {stage === "left" ? (
          <p role="status" className="text-fg">
            You&rsquo;ve left the list. Your entry and any reservation are
            deleted.
          </p>
        ) : stage === "already" ? (
          <p role="status" className="text-fg">
            You&rsquo;re already on the list, so we didn&rsquo;t change your
            entry. To leave it, use the private leave link you got when you
            joined, or email <SupportContact />.
          </p>
        ) : stage === "done" ? (
          <p role="status" className="text-fg">
            We recorded your interest. No card was taken, and nothing was
            charged. We&rsquo;ll email you when access is available. To remove
            your reservation or leave the list, use your private leave link.
          </p>
        ) : (
          <>
            <h3
              aria-live="polite"
              className="text-xl font-semibold tracking-tight"
            >
              You're on the list.
            </h3>
            {stage === "reserve" && (
              <form
                action="/api/reservations/confirm"
                method="post"
                onSubmit={reserve}
                className="mt-3"
              >
                <p className="text-fg-muted">
                  Want to tell us which plan you&rsquo;re interested in?
                  Reserving a spot records your interest. It doesn&rsquo;t start
                  a trial or subscription, take a card, charge you, or guarantee
                  access or a price.
                </p>
                <label className="mt-5 grid gap-2 text-sm font-medium">
                  Plan you&rsquo;re interested in
                  <select
                    className={inputClass}
                    name="plan"
                    defaultValue="remy"
                  >
                    {plans.map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" className={buttonClass} disabled={busy}>
                  Reserve my spot (nothing is charged)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={quietButton}
                  onClick={() => setStage("declined")}
                >
                  No thanks
                </button>
              </form>
            )}
          </>
        )}
        {receipt &&
          (stage === "reserve" || stage === "declined" || stage === "done") && (
            <>
              <LeaveLink token={receipt} />
              <button
                type="button"
                disabled={busy}
                className={quietButton}
                onClick={leave}
              >
                Leave the list now
              </button>
            </>
          )}
        {error && (
          <p role="alert" className="mt-3 text-sm font-medium">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <form
      action="/api/reservations"
      method="post"
      onSubmit={join}
      onFocus={turnstile.start}
    >
      <label className="grid gap-2 text-sm font-medium">
        Email
        <input
          className={inputClass}
          name="email"
          type="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={254}
          placeholder="you@example.com"
        />
      </label>
      <fieldset className="mt-5">
        <legend className="text-sm font-medium">What do you use?</legend>
        <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
          {devices.map(([id, label]) => (
            <label
              key={id}
              className="flex min-h-10 cursor-pointer items-center gap-2 text-sm"
            >
              <input
                type="checkbox"
                name="devices"
                value={id}
                className="size-4 accent-accent"
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="mt-5">
        <legend className="text-sm font-medium">
          If the Remy plan were US$30 a month, would you pay that? Your answer
          helps us plan. It isn&rsquo;t a purchase or a price commitment.
        </legend>
        <div className="mt-2 grid gap-2">
          {answers.map(([id, label]) => (
            <label
              key={id}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl border border-border bg-bg px-4 py-2 text-sm has-checked:border-fg/65 has-checked:bg-bg-raised"
            >
              <input
                type="radio"
                name="payIntent"
                value={id}
                required
                className="size-4 accent-accent"
                onChange={() => setMaybe(id === "maybe")}
              />
              {label}
            </label>
          ))}
        </div>
        {maybe && (
          <label className="mt-3 grid gap-2 text-sm font-medium">
            What would feel fair per month?
            <input
              className={inputClass}
              name="fairPrice"
              type="number"
              inputMode="decimal"
              min={0}
              max={10_000}
              step="0.01"
              placeholder="$ per month"
            />
          </label>
        )}
      </fieldset>
      <label
        aria-hidden="true"
        className="absolute -left-[9999px] h-px w-px overflow-hidden"
      >
        Leave this empty
        <input type="text" name="remy_hp" tabIndex={-1} autoComplete="off" />
      </label>
      <div ref={turnstile.region} className="mt-2 empty:hidden" />
      <button type="submit" disabled={busy} className={buttonClass}>
        Join the waitlist
      </button>
      <p className="mt-3 text-sm text-fg-muted">
        We use your email to contact you about Remy&rsquo;s availability and
        your reservation. We use your answers and campaign information to plan
        the launch. No card is needed. Read our{" "}
        <a href="/privacy" className="text-fg underline underline-offset-4">
          Privacy Policy
        </a>
        . After you join you get a private link to leave the list at any time,
        or you can email <SupportContact />.
      </p>
      {error && (
        <p role="alert" className="mt-3 text-sm font-medium">
          {error}
        </p>
      )}
    </form>
  );
}
