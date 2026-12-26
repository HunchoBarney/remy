/**
 * Twilio's side of Remy's phone number: checks that a request really came from Twilio, writes the TwiML it follows
 * and calls its REST API. Nothing here logs a number, a digit someone pressed or a credential.
 */

export interface TwilioAccount {
  sid: string;
  /** Signs every webhook, so it's needed even when `key` makes the API calls. */
  authToken: string;
  key?: { sid: string; secret: string };
  number: string;
  /** Twilio's API, or a stand-in on a developer's machine. */
  api: string;
}

export const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
export const CALL_SID = /^CA[0-9a-f]{32}$/;
export const KEY_SID = /^SK[0-9a-f]{32}$/;
/** How long Remy waits for Twilio's API before giving up on a call. */
const API_MS = 8_000;

const encoder = new TextEncoder();

/** Compares in time that doesn't depend on where two strings differ. */
export function same(a: string, b: string): boolean {
  const [left, right] = [encoder.encode(a), encoder.encode(b)];
  let difference = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ (right[i % Math.max(right.length, 1)] ?? 0);
  return difference === 0;
}

/** What Twilio signs: the exact URL it was given, then each posted name and value in name order. */
export async function signature(authToken: string, url: string, params?: URLSearchParams): Promise<string> {
  let signed = url;
  for (const name of [...new Set(params?.keys() ?? [])].sort()) {
    for (const value of [...new Set(params!.getAll(name))].sort()) signed += name + value;
  }
  const key = await crypto.subtle.importKey("raw", encoder.encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
  return btoa(String.fromCharCode(...digest));
}

/**
 * Whether Twilio signed this request. `url` is the address Remy configured, never one built from the request's own
 * Host header. Twilio adds or leaves out the default port, so both forms count.
 */
export async function signed(authToken: string, given: string | null, url: string, params?: URLSearchParams): Promise<boolean> {
  if (!given || !authToken) return false;
  const at = new URL(url);
  const port = at.port || (at.protocol === "https:" || at.protocol === "wss:" ? "443" : "80");
  const rest = `${at.pathname}${at.search}`;
  const forms = [`${at.protocol}//${at.hostname}${rest}`, `${at.protocol}//${at.hostname}:${port}${rest}`];
  let matched = false;
  for (const form of forms) if (same(given, await signature(authToken, form, params))) matched = true;
  return matched;
}

export const xml = (text: string) => text.replace(/[\p{Cc}]/gu, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The voice for the few words Twilio says itself, before Remy's own voice is connected. */
const SAY_VOICE = "Polly.Joanna-Neural";
export const say = (text: string) => `<Say voice="${SAY_VOICE}">${xml(text)}</Say>`;
export const twiml = (...parts: string[]) => `<?xml version="1.0" encoding="UTF-8"?><Response>${parts.join("")}</Response>`;
export const reject = (reason: "rejected" | "busy" = "rejected") => twiml(`<Reject reason="${reason}"/>`);
export const hangup = (text?: string) => twiml(text ? say(text) : "", "<Hangup/>");
export const pause = (seconds: number) => `<Pause length="${seconds}"/>`;
/** Says `text` and waits for one key, twice, so voicemail gets no more than this. */
export const pressKey = (text: string, then: string) =>
  `<Gather input="dtmf" numDigits="1" timeout="6" method="POST" action="${xml(then)}">${say(text)}<Pause length="4"/>${say(text)}</Gather><Hangup/>`;
/** Joins the call to Remy's audio, and asks `after` what to do when that ends. */
export const connect = (stream: string, ticket: string, after: string) =>
  `<Connect><Stream url="${xml(stream)}"><Parameter name="ticket" value="${xml(ticket)}"/></Stream></Connect><Redirect method="POST">${xml(after)}</Redirect>`;

export interface PlacedCall { to: string; twiml: string; status: string; seconds: number; ringSeconds?: number }
export type TwilioCall = { sid: string; status: string; direction: string; from: string; to: string };
type CallReply = Partial<Record<keyof TwilioCall, unknown>>;
type Lookup = { valid?: unknown; country_code?: unknown; line_type_intelligence?: { type?: unknown } };

/** An answer from Twilio that wasn't a success, by its own code and never its text, which can hold a number. */
export class TwilioError extends Error {
  readonly status: number;
  readonly code?: number;
  constructor(status: number, code?: number) {
    super(`twilio ${status}${code ? ` ${code}` : ""}`);
    this.name = "TwilioError";
    this.status = status;
    this.code = code;
  }
}

export class Twilio {
  private readonly account: TwilioAccount;
  private readonly send: typeof fetch;
  constructor(account: TwilioAccount, send: typeof fetch = (input, init) => fetch(input, init)) {
    this.account = account;
    this.send = send;
  }

  private async request(path: string, body?: Record<string, string | string[]>): Promise<CallReply | undefined> {
    return this.ask<CallReply>(`${this.account.api}/2010-04-01/Accounts/${this.account.sid}${path}`, body);
  }

  private async ask<T>(url: string, body?: Record<string, string | string[]>): Promise<T | undefined> {
    const { sid, authToken, key } = this.account;
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(body ?? {})) for (const one of [value].flat()) form.append(name, one);
    const reply = await this.send(url, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Basic ${btoa(key ? `${key.sid}:${key.secret}` : `${sid}:${authToken}`)}`, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(body ? { body: form.toString() } : {}),
      signal: AbortSignal.timeout(API_MS),
    });
    const parsed = await reply.json<T & { code?: unknown }>().catch(() => undefined);
    if (!reply.ok) throw new TwilioError(reply.status, typeof parsed?.code === "number" ? parsed.code : undefined);
    return parsed;
  }

  /** Dials. Twilio itself ends the call after `seconds`, whatever happens to Remy. Never retried: a lost answer may have dialed. */
  async place(call: PlacedCall): Promise<string> {
    const placed = await this.request("/Calls.json", {
      To: call.to, From: this.account.number, Twiml: call.twiml, TimeLimit: String(call.seconds), Timeout: String(call.ringSeconds ?? 25),
      StatusCallback: call.status, StatusCallbackMethod: "POST", StatusCallbackEvent: ["answered", "completed"],
    });
    if (typeof placed?.sid !== "string" || !CALL_SID.test(placed.sid)) throw new TwilioError(502);
    return placed.sid;
  }

  async call(sid: string): Promise<TwilioCall | undefined> {
    try {
      const found = (await this.request(`/Calls/${sid}.json`))!;
      return { sid: String(found.sid), status: String(found.status), direction: String(found.direction), from: String(found.from), to: String(found.to) };
    } catch (error) {
      if (error instanceof TwilioError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** What kind of line this is, such as landline or mobile, when it's a US number Twilio knows. Costs under a cent. */
  async lineType(number: string): Promise<string | undefined> {
    const found = await this.ask<Lookup>(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(number)}?Fields=line_type_intelligence`);
    const type = found?.line_type_intelligence?.type;
    return found?.valid === true && found.country_code === "US" && typeof type === "string" ? type : undefined;
  }

  /** Ends a call. One that is already over is fine. */
  async end(sid: string): Promise<void> {
    await this.request(`/Calls/${sid}.json`, { Status: "completed" }).catch((error) => {
      if (!(error instanceof TwilioError && (error.status === 404 || error.code === 21220))) throw error;
    });
  }
}
