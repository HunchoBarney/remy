import { z } from "zod";
import { json, rateLimitKey, verifyTurnstile } from "./form-security.server";

const MAX_REQUEST_BYTES = 8192;
const UNAVAILABLE = { error: "Reservations are temporarily unavailable." };
const SAVE_FAILED = {
  error: "Couldn't save your reservation. Try again in a minute.",
};
const utmValue = z.string().max(200).optional();
const submissionSchema = z
  .object({
    email: z.string().trim().pipe(z.email().max(254)),
    payIntent: z.enum(["yes", "maybe", "no"]),
    devices: z
      .array(z.enum(["mac", "windows", "fire-tv", "iphone"]))
      .max(4)
      .optional(),
    fairPrice: z.number().min(0).max(10_000).optional(),
    utm: z
      .object({
        source: utmValue,
        medium: utmValue,
        campaign: utmValue,
        term: utmValue,
        content: utmValue,
      })
      .strict()
      .optional(),
    turnstileToken: z.string().trim().min(1).max(2048),
    remy_hp: z.string().max(200).optional(),
  })
  .refine(
    ({ payIntent, fairPrice }) =>
      fairPrice === undefined || payIntent === "maybe",
  );
const confirmationSchema = z.object({
  reserveToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  plan: z.enum(["remy", "pro", "max"]).default("remy"),
});

type ReservationEnv = {
  RESERVATIONS_DB?: D1Database;
  RESERVATIONS_RATE_LIMIT?: RateLimit;
  TURNSTILE_SECRET_KEY?: string;
};

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function handleReservations(
  request: Request,
  env: ReservationEnv,
  action: "submit" | "confirm",
) {
  if (request.method !== "POST") {
    const response = json({ error: "Method not allowed." }, 405);
    response.headers.set("Allow", "POST");
    return response;
  }
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return json({ error: "Expected a same-origin request." }, 403);
  }
  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return json({ error: "Expected application/json." }, 415);
  }
  const length = request.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > MAX_REQUEST_BYTES)
  ) {
    return json({ error: "Request too large." }, 413);
  }

  const {
    RESERVATIONS_DB: db,
    RESERVATIONS_RATE_LIMIT: limiter,
    TURNSTILE_SECRET_KEY: secret,
  } = env;
  if (!db || !limiter || !secret) return json(UNAVAILABLE, 503);

  const ip = request.headers.get("cf-connecting-ip");
  try {
    const { success } = await limiter.limit({ key: rateLimitKey(ip) });
    if (!success) {
      return json(
        { error: "Too many tries. Wait a minute and try again." },
        429,
      );
    }
  } catch {
    return json(UNAVAILABLE, 503);
  }

  const reader = request.body?.getReader();
  if (!reader) return json({ error: "Expected a JSON body." }, 400);
  const bytes = new Uint8Array(MAX_REQUEST_BYTES);
  let size = 0;
  let body: unknown;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        return json({ error: "Request too large." }, 413);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    body = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
  } catch {
    return json({ error: "Expected a JSON body." }, 400);
  } finally {
    reader.releaseLock();
  }

  if (action === "confirm") {
    const parsed = confirmationSchema.safeParse(body);
    if (!parsed.success)
      return json({ error: "Invalid reservation confirmation." }, 400);
    const { reserveToken, plan } = parsed.data;
    try {
      const result = await db
        .prepare(
          "UPDATE launch_waitlist SET reserved_at = ?1, plan = ?2 WHERE reserve_token_hash = ?3 AND reserved_at IS NULL",
        )
        .bind(new Date().toISOString(), plan, await hashToken(reserveToken))
        .run();
      return result.success ? json({ ok: true }, 200) : json(SAVE_FAILED, 500);
    } catch {
      return json(SAVE_FAILED, 500);
    }
  }

  const parsed = submissionSchema.safeParse(body);
  if (!parsed.success) {
    return json(
      { error: "Check your reservation details and complete the human check." },
      400,
    );
  }
  const { email, payIntent, devices, fairPrice, utm, remy_hp, turnstileToken } =
    parsed.data;
  const reserveToken = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  if (remy_hp) return json({ ok: true, reserveToken }, 200);
  if (
    !(await verifyTurnstile(secret, turnstileToken, ip, {
      action: "reservation",
    }))
  ) {
    return json(
      {
        error:
          "We couldn't confirm you're human. Reload the page and try again.",
      },
      403,
    );
  }

  try {
    const result = await db
      .prepare(
        "INSERT INTO launch_waitlist (email, created_at, pay_intent, devices, fair_price, utm, reserve_token_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (email) DO NOTHING",
      )
      .bind(
        email.toLowerCase(),
        new Date().toISOString(),
        payIntent,
        devices ? JSON.stringify([...new Set(devices)]) : null,
        fairPrice ?? null,
        utm ? JSON.stringify(utm) : null,
        await hashToken(reserveToken),
      )
      .run();
    return result.success
      ? json({ ok: true, reserveToken }, 200)
      : json(SAVE_FAILED, 500);
  } catch {
    return json(SAVE_FAILED, 500);
  }
}
