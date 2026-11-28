import { sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

/**
 * The owner's dashboard passkeys (WebAuthn, ES256), which root the approval keys in his home (D-1): the dashboard lists a
 * device's pending key with its fingerprint, he taps Trust, and his passkey's user-verified assertion over
 * `remy-approval-root-v1\n<install>\n<key_sha256>\n<nonce>` trusts it. A credential is added only over the BrainAdmin
 * binding while ADMIN_OWNER_GRANT is on, and only with a user-verified WebAuthn registration over a challenge the brain
 * issued (A-2). With no attestation, a registration alone could be built by whoever calls the binding, so only the first
 * passkey comes in on it, while there's none: every later add, and every remove, also needs a user-verified assertion
 * from a passkey the brain already holds.
 */

/** How long the dashboard has to finish a passkey registration. */
export const REGISTER_MS = 2 * 60 * 1000;
/** Live registration challenges at once; past that a new one is refused. */
const LIVE_CHALLENGES = 8;
/** The transports WebAuthn names, which the dashboard passes back in allowCredentials. */
const TRANSPORTS = new Set(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);

const B64URL = /^[A-Za-z0-9_-]+$/;
const bytes = (b64url: unknown): Uint8Array<ArrayBuffer> | null => {
  if (typeof b64url !== "string" || !B64URL.test(b64url)) return null;
  try {
    const binary = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
};
const b64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const digest = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const utf8 = (text: string) => Uint8Array.from(new TextEncoder().encode(text));

/** What the owner's passkey signs to trust a device's approval key. */
export const rootMessage = (install: string, keySha: string, nonce: string) => `remy-approval-root-v1\n${install}\n${keySha}\n${nonce}`;
/** The WebAuthn challenge for a root message: its SHA-256, base64url. */
export const rootChallenge = async (message: string) => b64url(await digest(utf8(message)));
/** What an existing passkey signs to add another: the new credential id, the SHA-256 hex of its base64url SPKI, and the add challenge. */
export const addMessage = (credential: string, keySha: string, nonce: string) => `remy-passkey-add-v1\n${credential}\n${keySha}\n${nonce}`;
/** What a passkey signs to remove one (itself included). */
export const removeMessage = (credential: string, nonce: string) => `remy-passkey-remove-v1\n${credential}\n${nonce}`;

/** An ASN.1 DER ECDSA signature as the raw 64-byte r‖s WebCrypto takes; null when it isn't one. */
function raw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (const half of [0, 1]) {
    if (der[at] !== 0x02) return null;
    const length = der[at + 1];
    let int = der.subarray(at + 2, at + 2 + length);
    if (int.length !== length) return null;
    while (int.length > 32 && int[0] === 0) int = int.subarray(1);
    if (int.length > 32) return null;
    out.set(int, half * 32 + 32 - int.length);
    at += 2 + length;
  }
  return at === der.length ? out : null;
}

export interface Assertion { credential: unknown; authenticator_data: unknown; client_data_json: unknown; signature: unknown }
/** A webauthn.create as the dashboard sends it: the response's credential id, SPKI, authenticator data and client data, and the RP id and origin. */
export interface Registration { nonce: unknown; credential: unknown; key: unknown; authenticator_data: unknown; client_data_json: unknown; rp: unknown; origin: unknown; transports?: unknown; assertion?: unknown }
export type ChallengePurpose = "add" | "remove";

/** The COSE_Key that starts at `at` and where it ends: a CBOR map of integer labels to integers or byte strings, which is all an EC2 key holds. */
function coseKey(data: Uint8Array, at: number): { key: Map<number, number | Uint8Array>; end: number } | null {
  const head = () => {
    if (at >= data.length) return null;
    const major = data[at] >> 5;
    const info = data[at++] & 31;
    if (info < 24) return { major, value: info };
    const size = ({ 24: 1, 25: 2, 26: 4 } as Record<number, number>)[info];
    if (!size || at + size > data.length) return null;
    let value = 0;
    for (let n = 0; n < size; n++) value = value * 256 + data[at++];
    return { major, value };
  };
  const int = (item: { major: number; value: number } | null) => (item?.major === 0 ? item.value : item?.major === 1 ? -1 - item.value : null);
  const map = head();
  if (map?.major !== 5 || map.value > 16) return null;
  const key = new Map<number, number | Uint8Array>();
  for (let n = 0; n < map.value; n++) {
    const label = int(head());
    const item = head();
    if (label === null || !item) return null;
    if (item.major === 2) {
      if (at + item.value > data.length) return null;
      key.set(label, data.subarray(at, at + item.value));
      at += item.value;
      continue;
    }
    const value = int(item);
    if (value === null) return null;
    key.set(label, value);
  }
  return { key, end: at };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, n) => byte === b[n]);

export class OwnerPasskeys {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS owner_passkeys (credential TEXT PRIMARY KEY, key TEXT NOT NULL, rp TEXT NOT NULL, origin TEXT NOT NULL, count INTEGER NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS passkey_challenges (nonce TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires INTEGER NOT NULL)");
    try {
      sql.exec("ALTER TABLE owner_passkeys ADD COLUMN transports TEXT NOT NULL DEFAULT '[]'");
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }

  /** A new add or remove nonce (an add's is also its registration challenge); null while LIVE_CHALLENGES are live. */
  challenge(purpose: ChallengePurpose, now = Date.now()): { nonce: string; expires: number } | null {
    this.sql.exec("DELETE FROM passkey_challenges WHERE expires < ?", now);
    if (Number(this.sql.exec("SELECT COUNT(*) AS n FROM passkey_challenges").toArray()[0]?.n ?? 0) >= LIVE_CHALLENGES) return null;
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec("INSERT INTO passkey_challenges (nonce, purpose, expires) VALUES (?, ?, ?)", nonce, purpose, now + REGISTER_MS);
    return { nonce, expires: now + REGISTER_MS };
  }

  /** Spends a nonce issued for `purpose`; whether it was live. Any attempt to use it spends it. */
  private spend(nonce: unknown, purpose: ChallengePurpose, now: number): boolean {
    if (typeof nonce !== "string") return false;
    const live = this.sql.exec("SELECT expires FROM passkey_challenges WHERE nonce = ? AND purpose = ?", nonce, purpose).toArray()[0];
    if (live) this.sql.exec("DELETE FROM passkey_challenges WHERE nonce = ?", nonce);
    return live !== undefined && Number(live.expires) >= now;
  }

  /** Whether the brain holds any passkey, so a new one needs an existing one's assertion. */
  any(): boolean {
    return this.sql.exec("SELECT 1 FROM owner_passkeys LIMIT 1").toArray().length > 0;
  }

  /**
   * Adds the owner's passkey from a webauthn.create over a live challenge from `challenge` (spent by any attempt): from the
   * dashboard's https origin, on the RP id or a domain above it, for that RP id, with the user present and verified, and
   * attested credential data whose id and ES256 P-256 key are the ones sent. Unless it's the first, `assertion` must be an
   * existing passkey's over addMessage. False otherwise.
   */
  async add(sent: Registration, now = Date.now()): Promise<boolean> {
    const { nonce, credential, key, rp, origin } = sent;
    if (!this.spend(nonce, "add", now)) return false;
    const first = !this.any();
    const id = bytes(credential);
    const spki = bytes(key);
    const data = bytes(sent.authenticator_data);
    const client = bytes(sent.client_data_json);
    if (!id || !spki || !data || !client || typeof rp !== "string" || !rp || typeof origin !== "string") return false;
    let host: string;
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:" || url.origin !== origin) return false;
      host = url.hostname;
    } catch {
      return false;
    }
    if (host !== rp && !host.endsWith(`.${rp}`)) return false;
    let parsed: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
    try {
      parsed = JSON.parse(new TextDecoder().decode(client));
    } catch {
      return false;
    }
    if (parsed.type !== "webauthn.create" || parsed.challenge !== nonce || parsed.origin !== origin || parsed.crossOrigin === true) return false;
    if (data.length < 55 || !same(data.subarray(0, 32), await digest(utf8(rp)))) return false;
    if ((data[32] & 0x45) !== 0x45) return false;
    const idLength = (data[53] << 8) | data[54];
    if (!same(data.subarray(55, 55 + idLength), id)) return false;
    const cose = coseKey(data, 55 + idLength);
    if (!cose || (!(data[32] & 0x80) && cose.end !== data.length)) return false;
    const [kty, alg, crv, x, y] = [1, 3, -1, -2, -3].map((label) => cose.key.get(label));
    if (kty !== 2 || alg !== -7 || crv !== 1 || !(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) return false;
    try {
      const imported = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
      if (!same(new Uint8Array(await crypto.subtle.exportKey("raw", imported) as ArrayBuffer), new Uint8Array([4, ...x, ...y]))) return false;
    } catch {
      return false;
    }
    const endorsed = typeof sent.assertion === "object" && sent.assertion !== null ? sent.assertion as Assertion : undefined;
    if (!first && !(endorsed && (await this.verify(endorsed, await rootChallenge(addMessage(credential as string, await sha256(key as string), nonce as string)))))) return false;
    if (first && this.any()) return false;
    const transports = Array.isArray(sent.transports) ? [...new Set(sent.transports.filter((item): item is string => TRANSPORTS.has(item as string)))] : [];
    this.sql.exec("INSERT OR REPLACE INTO owner_passkeys (credential, key, rp, origin, count, at, transports) VALUES (?, ?, ?, ?, ?, ?, ?)",
      credential as string, key as string, rp, origin, new DataView(data.buffer).getUint32(33), now, JSON.stringify(transports));
    console.log(JSON.stringify({ event: "owner_passkey_added", first }));
    return true;
  }

  list(): { credential: string; rp: string; origin: string; transports: string[]; at: number }[] {
    return this.sql.exec("SELECT credential, rp, origin, transports, at FROM owner_passkeys ORDER BY at DESC").toArray()
      .map((row) => ({ credential: String(row.credential), rp: String(row.rp), origin: String(row.origin), transports: JSON.parse(String(row.transports)) as string[], at: Number(row.at) }));
  }

  /** Whether the brain holds this passkey. */
  has(credential: string): boolean {
    return this.sql.exec("SELECT 1 FROM owner_passkeys WHERE credential = ?", credential).toArray().length > 0;
  }

  /** How many passkeys the brain holds. */
  count(): number {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM owner_passkeys").toArray()[0]?.n ?? 0);
  }

  /**
   * Removes a passkey on a user-verified assertion by one of the owner's passkeys (itself included) over removeMessage and
   * a live remove nonce. The last one is never removed, so a bare first add can't open again (JARA-116 R-2).
   */
  async remove(credential: string, nonce: unknown, assertion: unknown, now = Date.now()): Promise<"removed" | "last" | "invalid"> {
    if (!this.spend(nonce, "remove", now) || typeof assertion !== "object" || assertion === null || !this.has(credential)) return "invalid";
    if (!(await this.verify(assertion as Assertion, await rootChallenge(removeMessage(credential, nonce as string))))) return "invalid";
    if (this.count() <= 1) return "last";
    this.sql.exec("DELETE FROM owner_passkeys WHERE credential = ?", credential);
    console.log(JSON.stringify({ event: "owner_passkey_removed" }));
    return "removed";
  }

  /**
   * Whether `assertion` is a user-verified WebAuthn assertion by one of the owner's passkeys over `challenge`: a
   * webauthn.get from the dashboard's origin for its RP id, with the user present and verified, a signature counter
   * that moved forward (when the authenticator keeps one), and a valid ES256 signature.
   */
  async verify(assertion: Assertion, challenge: string): Promise<boolean> {
    const found = typeof assertion.credential === "string" ? this.sql.exec("SELECT * FROM owner_passkeys WHERE credential = ?", assertion.credential).toArray()[0] : undefined;
    const data = bytes(assertion.authenticator_data);
    const client = bytes(assertion.client_data_json);
    const der = bytes(assertion.signature);
    if (!found || !data || data.length < 37 || !client || !der) return false;
    let parsed: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
    try {
      parsed = JSON.parse(new TextDecoder().decode(client));
    } catch {
      return false;
    }
    if (parsed.type !== "webauthn.get" || parsed.challenge !== challenge || parsed.origin !== found.origin || parsed.crossOrigin === true) return false;
    const rpHash = await digest(utf8(String(found.rp)));
    if (rpHash.some((byte, n) => byte !== data[n])) return false;
    if ((data[32] & 0x05) !== 0x05) return false;
    const count = new DataView(data.buffer).getUint32(33);
    if ((count !== 0 || Number(found.count) !== 0) && count <= Number(found.count)) return false;
    const signature = raw(der);
    if (!signature) return false;
    const signed = new Uint8Array(data.length + 32);
    signed.set(data);
    signed.set(await digest(client), data.length);
    try {
      const key = await crypto.subtle.importKey("spki", bytes(found.key)!, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, signed))) return false;
    } catch {
      return false;
    }
    this.sql.exec("UPDATE owner_passkeys SET count = ? WHERE credential = ?", count, String(found.credential));
    return true;
  }
}
