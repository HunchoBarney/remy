import { z } from "zod";
import { json, rateLimitKey, verifyTurnstile } from "./form-security.server";

const CONSENT_VERSION = "2026-12-12-beta-invite";
const signup = z.strictObject({
  email: z.string().trim().pipe(z.email().max(254)),
  source: z.literal("home"),
  remy_hp: z.string().max(200).optional(),
  turnstileToken: z.string().trim().min(1).max(4096),
});
const leave = z.strictObject({
  leaveToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

async function hashLeaveToken(token: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function handleBetaWaitlist(
  request: Request,
  env: {
    WAITLIST_DB?: D1Database;
    WAITLIST_RATE_LIMIT?: RateLimit;
    TURNSTILE_SECRET_KEY?: string;
  },
  action: "signup" | "leave",
) {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  if (request.headers.get("origin") !== new URL(request.url).origin)
    return json({ error: "Expected a same-origin request." }, 403);
  const type = request.headers.get("content-type")?.split(";")[0];
  if (type?.trim().toLowerCase() !== "application/json")
    return json({ error: "Expected application/json." }, 415);
  const size = request.headers.get("content-length");
  if (!size || !/^\d+$/.test(size) || Number(size) > 8192)
    return json({ error: "Request too large." }, 413);

  const { WAITLIST_DB: db, WAITLIST_RATE_LIMIT: limit } = env;
  const unavailable = () =>
    json({ error: "Please try again in a minute." }, 503);
  if (!db || !limit) return unavailable();
  const ip = request.headers.get("cf-connecting-ip");
  try {
    if (!(await limit.limit({ key: rateLimitKey(ip) })).success)
      return json(
        { error: "Too many tries. Wait a minute and try again." },
        429,
      );
    const body = await request.json().catch(() => null);
    if (action === "leave") {
      const parsed = leave.safeParse(body);
      if (!parsed.success) return json({ error: "Invalid beta link." }, 400);
      const result = await db
        .prepare("DELETE FROM waitlist WHERE leave_token_hash = ?1")
        .bind(await hashLeaveToken(parsed.data.leaveToken))
        .run();
      return result.success ? json({ ok: true }, 200) : unavailable();
    }

    const parsed = signup.safeParse(body);
    if (!parsed.success)
      return json({ error: "Check your invite request." }, 400);
    const { email, source, remy_hp, turnstileToken } = parsed.data;
    const leaveToken = btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    if (remy_hp) return json({ ok: true, leaveToken }, 200);
    if (!env.TURNSTILE_SECRET_KEY) return unavailable();
    if (
      !(await verifyTurnstile(env.TURNSTILE_SECRET_KEY, turnstileToken, ip, {
        action: "waitlist",
      }))
    )
      return json({ error: "Complete the human check and try again." }, 403);
    const result = await db
      .prepare(
        "INSERT INTO waitlist (email, created_at, source, consent_version, leave_token_hash) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (email) DO NOTHING",
      )
      .bind(
        email.toLowerCase(),
        new Date().toISOString(),
        source,
        CONSENT_VERSION,
        await hashLeaveToken(leaveToken),
      )
      .run();
    return result.success ? json({ ok: true, leaveToken }, 200) : unavailable();
  } catch {
    return unavailable();
  }
}
