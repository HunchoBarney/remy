import { type FormEvent, useEffect, useRef, useState } from "react";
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
    error?: string;
  };
  if (!response.ok || !data.ok) {
    throw new Error(data.error ?? "Something went wrong. Try again.");
  }
  return data;
}

export function LaunchWaitlist() {
  const turnstile = useTurnstile("reservation");
  const [maybe, setMaybe] = useState(false);
  const [stage, setStage] = useState<"join" | "reserve" | "declined" | "done">(
    "join",
  );
  const [receipt, setReceipt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (stage === "join") return;
    result.current?.scrollIntoView({ block: "start" });
    result.current?.focus({ preventScroll: true });
  }, [stage]);

  const join = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const fairPrice = fields.get("fairPrice");
    setBusy(true);
    setError("");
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
      if (!data.reserveToken)
        throw new Error("Something went wrong. Try again.");
      setReceipt(data.reserveToken);
      setStage("reserve");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
      turnstile.reset();
    }
  };

  const reserve = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const plan = new FormData(event.currentTarget).get("plan");
    setBusy(true);
    setError("");
    try {
      await post("/api/reservations/confirm", { reserveToken: receipt, plan });
      setStage("done");
      setReceipt("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (stage !== "join") {
    return (
      <div ref={result} tabIndex={-1} className="scroll-mt-24">
        {stage === "done" ? (
          <p role="status" className="text-fg">
            Reserved. You'll hear from us before plans open, and you'll get your
            invite first. Nothing was charged and no card was taken. You can
            cancel your reservation from any email we send.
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
                  Want to be first in when paid plans open? Reserve a spot. We
                  won't take a card or charge anything.
                </p>
                <label className="mt-5 grid gap-2 text-sm font-medium">
                  Plan (optional)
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
                  className="mx-auto mt-3 block px-4 py-2 text-sm text-fg-muted underline underline-offset-4"
                  onClick={() => {
                    setStage("declined");
                    setReceipt("");
                  }}
                >
                  No thanks
                </button>
              </form>
            )}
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
          Remy will be $30 a month when it opens to everyone. Would you pay
          that?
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
        We'll only email you about Remy. Unsubscribe anytime.
      </p>
      {error && (
        <p role="alert" className="mt-3 text-sm font-medium">
          {error}
        </p>
      )}
    </form>
  );
}
