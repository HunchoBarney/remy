import { createRemoteJWKSet, jwtVerify } from "jose";

/** Who is asking: the owner, by the email Cloudflare Access signed in, and the Access session the CSRF token is bound to. */
export interface Identity {
  email: string;
  session: string;
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * The owner, from the Cloudflare Access JWT on the request, or null. The token is checked
 * against the team's signing keys, issuer and application audience, and its email must be
 * the owner's. Missing configuration lets nobody in.
 */
export function accessIdentity(config: { team?: string; aud?: string; owner?: string }) {
  const { team, aud, owner } = config;
  return async (request: Request): Promise<Identity | null> => {
    if (!team || !aud || !owner) return null;
    const token = request.headers.get("cf-access-jwt-assertion");
    if (!token) return null;
    let keys = keySets.get(team);
    if (!keys) keySets.set(team, (keys = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`))));
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: `https://${team}`, audience: aud, algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub", "email"], maxTokenAge: "24h", clockTolerance: 60,
      });
      const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
      if (!email || email !== owner.trim().toLowerCase()) return null;
      return { email, session: `${payload.sub}|${payload.iat}` };
    } catch {
      return null;
    }
  };
}

const encoder = new TextEncoder();
const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The CSRF token for an Access session: an HMAC of the session under the CSRF_SECRET, so a page on another site can't know it. */
export async function csrfToken(secret: string, session: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(`remy-admin-csrf|${session}`)));
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Why a state-changing request must be refused, or undefined when it may go ahead: it has to
 * come from this origin's own page (Origin, and Sec-Fetch-Site, which every current browser sends), be
 * JSON, and carry the session's CSRF token in x-csrf-token.
 */
export async function csrfRefusal(request: Request, secret: string, session: string): Promise<string | undefined> {
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin) return "origin";
  if (request.headers.get("sec-fetch-site") !== "same-origin") return "origin";
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return "content_type";
  const sent = request.headers.get("x-csrf-token") ?? "";
  return same(sent, await csrfToken(secret, session)) ? undefined : "csrf";
}

/** Headers on every reply: HTTPS only, nothing cached, nothing framed, no referrer, scripts only from this origin. */
export const SECURITY_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-opener-policy": "same-origin",
};
