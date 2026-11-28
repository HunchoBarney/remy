/**
 * Push to the iPhone through APNs (docs/node-protocol.md, "Push (iOS)"). A deployed Worker's fetch reaches APNs over
 * HTTP/2 through Cloudflare's proxy; local `wrangler dev` speaks only HTTP/1.1, so it can't. The transport is one
 * function, so it can change without touching the sender.
 */

export interface PushEnv {
  /** The APNs auth key's .p8 PEM, its key id, and the team id (Worker secrets). Without all three nothing is pushed. */
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** The iPhone app's bundle id. */
  APNS_TOPIC?: string;
}

/** Where an iPhone install's pushes go: its APNs device token and the APNs environment it was issued for. */
export interface Registration { token: string; env: "sandbox" | "production" }

/** One notification: its APNs payload, and when it stops being worth delivering (ms). */
export interface Notification { kind: "confirm" | "reply"; payload: Record<string, unknown>; expires?: number }

/** One POST to APNs, and APNs' answer: its status and, on a refusal, its reason. A throw counts as a failed send. */
export type Transport = (request: { url: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; reason?: string }>;

export const fetchTransport: Transport = async ({ url, headers, body }) => {
  const response = await fetch(url, { method: "POST", headers, body });
  if (response.status === 200) {
    await response.body?.cancel();
    return { status: 200 };
  }
  const reason = await response.json<{ reason?: unknown }>().then((answer) => (typeof answer.reason === "string" ? answer.reason : undefined), () => undefined);
  return { status: response.status, reason };
};

export const TOPIC = "com.karanvirkang.remy.ios";
/** A provider token is good for an hour at APNs; a new one is made after 50 minutes. */
const JWT_MS = 50 * 60 * 1000;
const ALERT_CHARS = 180;
const HOSTS = { sandbox: "api.sandbox.push.apple.com", production: "api.push.apple.com" };

/** The registration a `push.register` carries, or undefined when its token isn't 64–200 hex characters or its env is unknown. */
export function registration(message: { token?: unknown; env?: unknown }): Registration | undefined {
  const { token, env } = message;
  if (typeof token !== "string" || !/^[0-9a-fA-F]{64,200}$/.test(token)) return undefined;
  if (env !== "sandbox" && env !== "production") return undefined;
  return { token: token.toLowerCase(), env };
}

const cut = (text: string) => {
  const chars = [...text];
  return chars.length > ALERT_CHARS ? chars.slice(0, ALERT_CHARS - 1).join("") + "…" : text;
};

/** The push for a confirm an iPhone's request is waiting on; `expires` is the confirm's expires_at. */
export const confirmPush = (id: string, prompt: string, expires: number): Notification => ({
  kind: "confirm",
  expires,
  payload: { aps: { alert: { title: "Remy needs your yes", body: cut(prompt) }, category: "REMY_CONFIRM", "interruption-level": "time-sensitive" }, confirm: id, expires_at: expires },
});

/** The push for a reply that's ready after the iPhone that asked has gone. */
export const replyPush = (id: string, text: string): Notification => ({
  kind: "reply",
  payload: { aps: { alert: { title: "Remy", body: cut(text) }, category: "REMY_REPLY" }, request: id },
});

const base64url = (bytes: Uint8Array | string) => btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Sends notifications to APNs with an ES256 provider token made from the Worker's secrets. */
export class Push {
  private jwt?: { value: string; at: number };

  constructor(private readonly env: PushEnv, private readonly transport: Transport = fetchTransport) {}

  /** "gone": APNs says the token is dead (410, or BadDeviceToken), so the caller drops it. Never logs the token, the key or the alert. */
  async send(to: Registration, note: Notification): Promise<"sent" | "failed" | "gone" | "skipped"> {
    if (!this.env.APNS_KEY || !this.env.APNS_KEY_ID || !this.env.APNS_TEAM_ID) {
      console.log(JSON.stringify({ event: "push_skipped", reason: "unconfigured", kind: note.kind }));
      return "skipped";
    }
    let jwt: string;
    try {
      jwt = await this.token();
    } catch {
      console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: 0, reason: "provider_token" }));
      return "failed";
    }
    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      "apns-topic": this.env.APNS_TOPIC || TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    };
    if (note.expires !== undefined) headers["apns-expiration"] = String(Math.floor(note.expires / 1000));
    let answer: { status: number; reason?: string };
    try {
      answer = await this.transport({ url: `https://${HOSTS[to.env]}/3/device/${to.token}`, headers, body: JSON.stringify(note.payload) });
    } catch {
      answer = { status: 0, reason: "unreachable" };
    }
    if (answer.status === 200) {
      console.log(JSON.stringify({ event: "push_sent", kind: note.kind, status: 200 }));
      return "sent";
    }
    if (answer.status === 403 && answer.reason?.endsWith("ProviderToken")) this.jwt = undefined;
    console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: answer.status, ...(answer.reason ? { reason: answer.reason } : {}) }));
    return answer.status === 410 || answer.reason === "BadDeviceToken" ? "gone" : "failed";
  }

  /** The provider token: ES256 over {alg, kid}.{iss, iat}, signed with the .p8 key, reused for 50 minutes. */
  private async token(): Promise<string> {
    if (this.jwt && Date.now() - this.jwt.at < JWT_MS) return this.jwt.value;
    const pem = this.env.APNS_KEY!.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\\n|\s/g, "");
    const der = Uint8Array.from(atob(pem), (char) => char.charCodeAt(0));
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const at = Date.now();
    const signed = base64url(JSON.stringify({ alg: "ES256", kid: this.env.APNS_KEY_ID })) + "." + base64url(JSON.stringify({ iss: this.env.APNS_TEAM_ID, iat: Math.floor(at / 1000) }));
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signed)));
    this.jwt = { value: signed + "." + base64url(signature), at };
    return this.jwt.value;
  }
}
