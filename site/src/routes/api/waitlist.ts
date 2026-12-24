/**
 * The beta waitlist: an email into Cloudflare D1, behind a same-origin JSON
 * check, a size cap, a per-IP rate limit and Turnstile. Nothing but the email,
 * the time, the page it came from, the consent wording's version and the
 * optional answer to what they'd want Remy to run first is kept;
 * the IP address is used for the rate limit and Turnstile only, never stored.
 */
import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  json,
  rateLimitKey,
  verifyTurnstile,
} from "@/lib/form-security.server";

/** Bump when the consent line under the form changes. */
const CONSENT_VERSION = "2026-11-21";

const schema = z.object({
  email: z.email("Enter a valid email address.").max(254),
  source: z.enum(["home", "download", "pricing"]).catch("download"),
  remy_hp: z.string().max(200).optional(),
  wants: z
    .string()
    .trim()
    .max(280, "Keep your answer under 280 characters.")
    .optional(),
  turnstileToken: z.string().max(4096).optional(),
});

export const Route = createFileRoute("/api/waitlist")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        // Same-origin JSON only: a browser can't send application/json to
        // another origin without a preflight, and this route answers none.
        if (
          !(request.headers.get("content-type") ?? "").startsWith(
            "application/json",
          )
        ) {
          return json({ error: "Expected application/json." }, 415);
        }
        const size = Number(request.headers.get("content-length") ?? NaN);
        if (!Number.isFinite(size) || size > 8192) {
          return json({ error: "Request too large." }, 413);
        }

        const ip = request.headers.get("cf-connecting-ip");
        const { success } = await env.WAITLIST_RATE_LIMIT.limit({
          key: rateLimitKey(ip),
        });
        if (!success) {
          return json(
            { error: "Too many tries. Wait a minute and try again." },
            429,
          );
        }

        const parsed = schema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          return json(
            {
              error:
                parsed.error.issues[0]?.message ?? "Check your email address.",
            },
            400,
          );
        }
        const { email, source, remy_hp, turnstileToken, wants } = parsed.data;

        // The hidden field is empty for people. Answer a bot as if it worked.
        if (remy_hp) return json({ ok: true }, 200);

        const secret = env.TURNSTILE_SECRET_KEY;
        if (secret) {
          if (
            !turnstileToken ||
            !(await verifyTurnstile(secret, turnstileToken, ip, {
              action: "waitlist",
              allowMissingAction: true,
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
        } else if (!import.meta.env.DEV) {
          // A deployed Worker without the secret must not accept unverified
          // writes. Set it with: pnpm wrangler secret put TURNSTILE_SECRET_KEY
          console.error(
            "[waitlist] TURNSTILE_SECRET_KEY is not set; refusing.",
          );
          return json(
            { error: "The waitlist is closed for a moment. Email us instead." },
            503,
          );
        }

        try {
          // A repeat signup changes nothing and reads the same, so the form
          // can't be used to find out who is already on the list.
          await env.WAITLIST_DB.prepare(
            "INSERT INTO waitlist (email, created_at, source, consent_version, wants) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (email) DO NOTHING",
          )
            .bind(
              email.trim().toLowerCase(),
              new Date().toISOString(),
              source,
              CONSENT_VERSION,
              wants || null,
            )
            .run();
        } catch (err) {
          console.error("[waitlist] D1 insert failed:", err);
          return json(
            {
              error: "Something went wrong on our side. Try again in a minute.",
            },
            500,
          );
        }
        return json({ ok: true }, 200);
      },
    },
  },
});
