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
export const STEP_UP_ACTIONS = new Set(["invite.issue", "invite.reissue", "account.revoke", "install.revoke", "owner.code", "home.allowance", "account.plan"]);
const CHALLENGE_MS = 2 * 60_000;

const site = (request: Request) => {
  const url = new URL(request.url);
  return { rpID: url.hostname, origin: url.origin };
};

/**
 * The step-up challenge for this session. The first passkey is registered while none exists; after that only
 * an existing passkey can sign. User verification (Touch ID, not just presence) is required either way.
 * The preview has no fixed owner, so a browser that says it hasn't registered may register, and any of the
 * preview's passkeys can sign.
 */
export async function passkeyOptions(store: Store, request: Request, session: string, demo: boolean, input: { registered?: unknown; action?: unknown; target?: unknown }) {
  const { rpID } = site(request);
  const { action, target = "" } = input;
  if (typeof action !== "string" || !STEP_UP_ACTIONS.has(action) || typeof target !== "string" || target.length > 80) throw new SourceError(400, "invalid");
  const known = await store.passkeys();
  const register = demo ? input.registered !== true : known.length === 0;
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
  await store.putChallenge(session, { challenge: options.challenge, kind: register ? "register" : "authenticate", action, target }, Date.now() + CHALLENGE_MS);
  return { register, options };
}

/** Checks the browser's answer to this session's challenge; on success grants its one action, once, for GRANT_MS. */
export async function passkeyVerify(store: Store, request: Request, session: string, demo: boolean, response: unknown): Promise<{ kind: "register" | "authenticate"; action: string; target: string; until: number }> {
  const { rpID, origin } = site(request);
  const pending = await store.takeChallenge(session, Date.now());
  if (!pending || !response || typeof response !== "object") throw new SourceError(400, "passkey");
  const expected = { expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true };
  try {
    if (pending.kind === "register") {
      if (!demo && (await store.passkeys()).length) throw new SourceError(409, "passkey_exists");
      const { verified, registrationInfo } = await verifyRegistrationResponse({ response: response as RegistrationResponseJSON, ...expected });
      if (!verified || !registrationInfo) throw new SourceError(400, "passkey");
      const { credential } = registrationInfo;
      await store.addPasskey({
        id: credential.id, publicKey: isoBase64URL.fromBuffer(credential.publicKey), counter: credential.counter,
        ...(credential.transports ? { transports: credential.transports } : {}), at: Date.now(),
      });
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
  await store.grant(session, pending.action, pending.target, until);
  return { kind: pending.kind, action: pending.action, target: pending.target, until };
}
