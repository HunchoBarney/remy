import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { SourceError } from "./source.ts";
import type { Store } from "./store.ts";

/** How long a Touch ID confirmation stays good for the one action it was given for. */
export const GRANT_MS = 5 * 60_000;
/** The actions that need Touch ID: everything that changes a person, a code or an allowance. */
export const STEP_UP_ACTIONS = new Set(["invite.issue", "invite.reissue", "account.revoke", "install.revoke", "owner.code", "install.owner", "home.allowance", "account.plan",
  "approvals.passkey.add", "approvals.passkey.remove", "approvals.key.trust"]);
const CHALLENGE_MS = 2 * 60_000;

/** A body's JSON with its keys sorted, so the same action hashes the same however it was written. */
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value) ?? "null";

/** What a Touch ID grant is bound to besides its action and target: the SHA-256 of the action's body. */
export const bodyHash = (body: unknown) => sha256(canonical(body ?? {}));

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether `given` is the enrollment secret, compared through HMAC so the time taken says nothing about it. */
async function sameSecret(given: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [a, b] = await Promise.all([given, secret].map(async (text) => new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)))));
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

export const site = (request: Request) => {
  const url = new URL(request.url);
  return { rpID: url.hostname, origin: url.origin };
};

/**
 * The step-up challenge for this session, for one action on one target with one body. Registering needs the
 * one-time enrollment secret (PASSKEY_ENROLL) and replaces any passkey there was, which is also how a lost one is
 * recovered; otherwise only an existing passkey can sign. User verification (Touch ID, not just presence) is
 * required either way. The preview has no fixed owner or secret, so a browser that says it hasn't registered may
 * register, and any of the preview's passkeys can sign.
 */
export async function passkeyOptions(store: Store, request: Request, session: string, demo: boolean, input: { registered?: unknown; action?: unknown; target?: unknown; body?: unknown; enroll?: unknown }, enroll?: string) {
  const { rpID } = site(request);
  const { action, target = "", body = {} } = input;
  if (typeof action !== "string" || !STEP_UP_ACTIONS.has(action) || typeof target !== "string" || target.length > 80 || !body || typeof body !== "object" || Array.isArray(body)) {
    throw new SourceError(400, "invalid");
  }
  const known = await store.passkeys();
  const register = demo ? input.registered !== true : known.length === 0 || input.enroll !== undefined;
  if (register && !demo && !(enroll && typeof input.enroll === "string" && await sameSecret(input.enroll, enroll) && !(await store.enrollUsed(await sha256(enroll))))) {
    throw new SourceError(403, "enroll_required");
  }
  const options = register
    ? await generateRegistrationOptions({
        rpName: "Remy Admin", rpID, userName: "owner", userDisplayName: "Remy owner", attestationType: "none",
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        excludeCredentials: demo ? [] : known.map((key) => ({ id: key.id, ...(key.transports ? { transports: key.transports } : {}) })),
      })
    : await generateAuthenticationOptions({
        rpID, userVerification: "required",
        allowCredentials: demo ? [] : known.map((key) => ({ id: key.id, ...(key.transports ? { transports: key.transports as never } : {}) })),
      });
  await store.putChallenge(session, { challenge: options.challenge, kind: register ? "register" : "authenticate", action, target, body: await bodyHash(body) }, Date.now() + CHALLENGE_MS);
  return { register, options };
}

/** Checks the browser's answer to this session's challenge; on success grants its one action, once, for GRANT_MS. */
export async function passkeyVerify(store: Store, request: Request, session: string, demo: boolean, response: unknown, enroll?: string): Promise<{ kind: "register" | "authenticate"; action: string; target: string; until: number }> {
  const { rpID, origin } = site(request);
  const pending = await store.takeChallenge(session, Date.now());
  if (!pending || !response || typeof response !== "object") throw new SourceError(400, "passkey");
  const expected = { expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true };
  try {
    if (pending.kind === "register") {
      const { verified, registrationInfo } = await verifyRegistrationResponse({ response: response as RegistrationResponseJSON, ...expected });
      if (!verified || !registrationInfo) throw new SourceError(400, "passkey");
      const { credential } = registrationInfo;
      const passkey = {
        id: credential.id, publicKey: isoBase64URL.fromBuffer(credential.publicKey), counter: credential.counter,
        ...(credential.transports ? { transports: credential.transports } : {}), at: Date.now(),
      };
      if (demo) await store.addPasskey(passkey);
      else {
        if (!enroll || !(await store.claimEnroll(await sha256(enroll)))) throw new SourceError(403, "enroll_required");
        await store.replacePasskeys(passkey);
      }
    } else {
      const answer = response as AuthenticationResponseJSON;
      const key = (await store.passkeys()).find((row) => row.id === answer.id);
      if (!key) throw new SourceError(400, "passkey");
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response: answer, ...expected,
        credential: { id: key.id, publicKey: isoBase64URL.toBuffer(key.publicKey), counter: key.counter, ...(key.transports ? { transports: key.transports as never } : {}) },
      });
      if (!verified) throw new SourceError(400, "passkey");
      await store.setCounter(key.id, authenticationInfo.newCounter);
    }
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError(400, "passkey");
  }
  const until = Date.now() + GRANT_MS;
  await store.grant(session, pending.action, pending.target, pending.body, until);
  return { kind: pending.kind, action: pending.action, target: pending.target, until };
}
