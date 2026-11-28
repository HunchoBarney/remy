import type { Sql } from "./memory.ts";

/**
 * The owner's dashboard passkeys (WebAuthn, ES256), which root the approval keys in his home (D-1): the dashboard lists a
 * device's pending key with its fingerprint, he taps Trust, and his passkey's user-verified assertion over
 * `remy-approval-root-v1\n<install>\n<key_sha256>\n<nonce>` trusts it. A credential is added only over the BrainAdmin
 * binding while ADMIN_OWNER_GRANT is on.
 */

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

export class OwnerPasskeys {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS owner_passkeys (credential TEXT PRIMARY KEY, key TEXT NOT NULL, rp TEXT NOT NULL, origin TEXT NOT NULL, count INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  /** Adds the owner's passkey: its credential id, its P-256 SPKI (from the dashboard's registration), the RP id and the dashboard's origin. */
  async add(sent: { credential: unknown; key: unknown; rp: unknown; origin: unknown }, now = Date.now()): Promise<boolean> {
    const { credential, key, rp, origin } = sent;
    const spki = bytes(key);
    if (!bytes(credential) || !spki || typeof rp !== "string" || !rp || typeof origin !== "string" || !/^https:\/\/[^/]+$/.test(origin)) return false;
    try {
      await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch {
      return false;
    }
    this.sql.exec("INSERT OR REPLACE INTO owner_passkeys (credential, key, rp, origin, count, at) VALUES (?, ?, ?, ?, 0, ?)", credential as string, key as string, rp, origin, now);
    console.log(JSON.stringify({ event: "owner_passkey_added" }));
    return true;
  }

  list(): { credential: string; rp: string; origin: string; at: number }[] {
    return this.sql.exec("SELECT credential, rp, origin, at FROM owner_passkeys ORDER BY at DESC").toArray()
      .map((row) => ({ credential: String(row.credential), rp: String(row.rp), origin: String(row.origin), at: Number(row.at) }));
  }

  remove(credential: string): boolean {
    const had = this.sql.exec("SELECT 1 FROM owner_passkeys WHERE credential = ?", credential).toArray().length > 0;
    this.sql.exec("DELETE FROM owner_passkeys WHERE credential = ?", credential);
    return had;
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
