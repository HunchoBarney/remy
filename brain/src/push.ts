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

/**
 * Where an iPhone install's pushes go: its APNs device token, the APNs environment it was issued for, and the AES-GCM
 * key (256 bits, base64url) the brain made for it at register, which seals what each push says.
 */
export interface Registration { token: string; env: "sandbox" | "production"; key: string }

/**
 * One notification: its confirm or request id, which also collapses repeats at APNs; what it says, which goes to Apple
 * only sealed with the install's key; and when it stops being worth delivering (ms).
 */
export interface Notification { kind: "confirm" | "reply" | "remote"; id: string; alert: { title: string; body: string }; expires?: number }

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
/** A provider token is good for an hour at APNs; a new one is made after 50 minutes, and never within 20 of the last, even after a 403. */
const JWT_MS = 50 * 60 * 1000;
const MINT_MS = 20 * 60 * 1000;
/** Provider tokens by team, key id and key, shared by every Home in this isolate, since APNs refuses a provider that mints too often. */
const minted = new Map<string, { value: string; at: number; refused?: boolean }>();
const ALERT_CHARS = 180;
const HOSTS = { sandbox: "api.sandbox.push.apple.com", production: "api.push.apple.com" };

/** The registration a `push.register` carries, or undefined when its token isn't 64–200 hex characters or its env is unknown. */
export function registration(message: { token?: unknown; env?: unknown }): Omit<Registration, "key"> | undefined {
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
export const confirmPush = (id: string, prompt: string, expires: number): Notification => ({ kind: "confirm", id, alert: { title: "Remy needs your yes", body: cut(prompt) }, expires });

/** The push for a reply that's ready after the iPhone that asked has gone. */
export const replyPush = (id: string, text: string): Notification => ({ kind: "reply", id, alert: { title: "Remy", body: cut(text) } });

/** What Apple sees of each kind: a placeholder the app's notification service extension replaces with the sealed alert. */
export const remotePush = (id: string, expires: number): Notification => ({
  kind: "remote", id, alert: { title: "Remy", body: "A remote step was approved. Open Remy to check the activity." }, expires,
});

const SHOWN = {
  remote: { body: "A remote step was approved", category: "REMY_REMOTE_ACTIVITY", id: "run" },
  confirm: { body: "Remy needs your OK", category: "REMY_CONFIRM", id: "confirm" },
  reply: { body: "Remy answered", category: "REMY_REPLY", id: "request" },
};

export const base64url = (bytes: Uint8Array | string) => btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unbase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));

/** A fresh AES-GCM key for an install's pushes, base64url without padding. */
export const sealKey = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** `{title, body}` sealed with AES-GCM under the install's key, bound to the install by its SHA-256 as additional data. */
async function sealed(alert: Notification["alert"], key: string, node: string): Promise<{ v: 1; iv: string; data: string }> {
  const aes = await crypto.subtle.importKey("raw", unbase64url(key), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(node) }, aes, new TextEncoder().encode(JSON.stringify(alert)));
  return { v: 1, iv: base64url(iv), data: base64url(new Uint8Array(data)) };
}

/** Sends notifications to APNs with an ES256 provider token made from the Worker's secrets. Only APNS_TOPIC picks the topic, and only the registration's checked env picks the host. */
export class Push {
  constructor(private readonly env: PushEnv, private readonly transport: Transport = fetchTransport) {}

  /** "gone": APNs says the token is dead (410, or BadDeviceToken), so the caller drops it. Never logs the token, the keys or the alert. */
  async send(to: Registration, node: string, note: Notification): Promise<"sent" | "failed" | "gone" | "skipped"> {
    if (!this.env.APNS_KEY || !this.env.APNS_KEY_ID || !this.env.APNS_TEAM_ID) {
      console.log(JSON.stringify({ event: "push_skipped", reason: "unconfigured", kind: note.kind }));
      return "skipped";
    }
    if (!registration(to)) {
      console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: 0, reason: "registration" }));
      return "failed";
    }
    let jwt: string;
    let remy: Awaited<ReturnType<typeof sealed>>;
    try {
      jwt = await this.token();
    } catch {
      console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: 0, reason: "provider_token" }));
      return "failed";
    }
    try {
      remy = await sealed(note.alert, to.key, node);
    } catch {
      console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: 0, reason: "push_key" }));
      return "failed";
    }
    const shown = SHOWN[note.kind];
    const payload = {
      aps: { alert: { title: "Remy", body: shown.body }, category: shown.category, "mutable-content": 1, sound: "default" },
      remy, [shown.id]: note.id, ...(note.expires !== undefined ? { expires_at: note.expires } : {}),
    };
    const headers: Record<string, string> = {
      authorization: `bearer ${jwt}`,
      "apns-topic": this.env.APNS_TOPIC || TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    };
    if (new TextEncoder().encode(note.id).length <= 64) headers["apns-collapse-id"] = note.id;
    if (note.expires !== undefined) headers["apns-expiration"] = String(Math.floor(note.expires / 1000));
    let answer: { status: number; reason?: string };
    try {
      answer = await this.transport({ url: `https://${HOSTS[to.env]}/3/device/${to.token}`, headers, body: JSON.stringify(payload) });
    } catch {
      answer = { status: 0, reason: "unreachable" };
    }
    if (answer.status === 200) {
      console.log(JSON.stringify({ event: "push_sent", kind: note.kind, status: 200 }));
      return "sent";
    }
    const cached = minted.get(this.minter());
    if (answer.status === 403 && answer.reason?.endsWith("ProviderToken") && cached?.value === jwt) cached.refused = true;
    console.error(JSON.stringify({ event: "push_failed", kind: note.kind, status: answer.status, ...(answer.reason ? { reason: answer.reason } : {}) }));
    return answer.status === 410 || answer.reason === "BadDeviceToken" ? "gone" : "failed";
  }

  private minter = () => `${this.env.APNS_TEAM_ID}:${this.env.APNS_KEY_ID}:${this.env.APNS_KEY}`;

  /** The provider token: ES256 over {alg, kid}.{iss, iat}, signed with the .p8 key, reused for 50 minutes (20 once APNs refused it). */
  private async token(): Promise<string> {
    const cached = minted.get(this.minter());
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && (age < MINT_MS || (!cached.refused && age < JWT_MS))) return cached.value;
    const pem = this.env.APNS_KEY!.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\\n|\s/g, "");
    const der = Uint8Array.from(atob(pem), (char) => char.charCodeAt(0));
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const at = Date.now();
    const signed = base64url(JSON.stringify({ alg: "ES256", kid: this.env.APNS_KEY_ID })) + "." + base64url(JSON.stringify({ iss: this.env.APNS_TEAM_ID, iat: Math.floor(at / 1000) }));
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signed)));
    const value = signed + "." + base64url(signature);
    minted.set(this.minter(), { value, at });
    return value;
  }
}
