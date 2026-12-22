import { ACCOUNT_SID, KEY_SID, signed, type TwilioAccount } from "./twilio.ts";
import { usNumber } from "./numbers.ts";

/** What the phone needs from the Worker's settings. All of it is unset, and the phone off, until he sets it up. */
export interface PhoneEnv {
  /** "on" serves Remy's phone number. The setup script adds when it was switched on ("on-…"), which drops what was waiting to dial before. Without it, or without the rest below, every phone address is a 404. */
  PHONE?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_NUMBER?: string;
  /** A Twilio API key for the calls Remy makes to Twilio, so the auth token only checks signatures. */
  TWILIO_KEY_SID?: string;
  TWILIO_KEY_SECRET?: string;
  /** At least 32 random characters that PIN hashes need. Changing it means choosing a new PIN. */
  PHONE_SECRET?: string;
  BRAIN_URL?: string;
}
export interface PhoneSetup { account: TwilioAccount; base: string; secret: string }

export function phoneSetup(env: PhoneEnv): PhoneSetup | undefined {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: authToken, TWILIO_KEY_SID: key, TWILIO_KEY_SECRET: keySecret, PHONE_SECRET: secret, BRAIN_URL: base } = env;
  const number = usNumber(env.TWILIO_NUMBER);
  if (!/^on(?:-\w+)?$/.test(env.PHONE ?? "") || !sid || !ACCOUNT_SID.test(sid) || !authToken || !number || !secret || secret.length < 32 || !base) return undefined;
  return {
    account: { sid, authToken, number, api: "https://api.twilio.com", ...(key && keySecret && KEY_SID.test(key) ? { key: { sid: key, secret: keySecret } } : {}) },
    base: base.replace(/\/+$/, ""), secret,
  };
}

/** The line as the Worker reaches it. */
export interface PhoneStub {
  webhook(kind: string, call: string | null, body: string): Promise<string>;
  check(): Promise<Record<string, unknown>>;
  fetch(request: Request): Promise<Response>;
}

const HOOK = /^\/v1\/phone\/(voice|after|key|status|check)$/;
const CALL_ID = /^[0-9a-f-]{36}$/;
const BODY_BYTES = 16_384;
const notFound = () => new Response("Not found\n", { status: 404 });
const refused = (why: string) => {
  console.warn(JSON.stringify({ event: "phone_request_refused", why }));
  return new Response("Forbidden\n", { status: 403 });
};

/** Twilio's requests: checked here, before anything of his is touched, then passed to his line. */
export async function phoneRoute(request: Request, env: PhoneEnv, line: () => PhoneStub): Promise<Response> {
  const setup = phoneSetup(env);
  const url = new URL(request.url);
  if (!setup) return notFound();
  const given = request.headers.get("x-twilio-signature");
  if (url.pathname === "/v1/phone/stream") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return notFound();
    if (url.search || !(await signed(setup.account.authToken, given, `${setup.base.replace(/^http/, "ws")}/v1/phone/stream`))) return refused("stream_signature");
    return line().fetch(request);
  }
  const kind = HOOK.exec(url.pathname)?.[1];
  if (!kind || request.method !== "POST") return notFound();
  const call = url.searchParams.get("call");
  if (Number(request.headers.get("content-length") ?? 0) > BODY_BYTES || (call !== null && !CALL_ID.test(call))) return refused("shape");
  const body = await request.text();
  if (body.length > BODY_BYTES) return refused("shape");
  const at = `${setup.base}${url.pathname}${call ? `?call=${call}` : ""}`;
  if (url.search !== (call ? `?call=${call}` : "") || !(await signed(setup.account.authToken, given, at, new URLSearchParams(body)))) return refused("signature");
  if (kind === "check") return Response.json(await line().check());
  const answer = await line().webhook(kind, call, body);
  return answer ? new Response(answer, { headers: { "content-type": "text/xml; charset=utf-8", "cache-control": "no-store" } }) : new Response(null, { status: 204 });
}
