import { OWNER, sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

/**
 * Approval keys (KAR-221 remote consent, docs/node-protocol.md): a second key per install that needs a person to use it
 * (a Secure Enclave key with .userPresence on the Mac and iPhone, Windows Hello on the PC). It signs the yes for a step
 * another device asked for, so a copied or resident install token can't approve anything. It's never used for
 * admission, and the device key never approves. A key registers as pending with its own signature, and it approves
 * only once it's trusted: by the home's root (the invite redeem, or a dashboard code for the owner's home) or by an
 * endorsement signed with an approval key the home already trusts (D-1). Its algorithm is pinned when it registers.
 */

export type ApprovalAlg = "es256" | "rs256";
export const APPROVAL_ALGS: readonly ApprovalAlg[] = ["es256", "rs256"];
/** What a nonce is for, so one is never spent on another. */
export type ApprovalPurpose = "register" | "endorse" | "approve" | "root";
/** How long a register or endorse nonce is good for; an approve nonce lives as long as its confirm. */
export const APPROVAL_NONCE_MS = 60 * 1000;
/** Live nonces an install may hold for one purpose; past that it's refused a new one rather than losing an old one. */
export const APPROVAL_NONCES = 8;
/** The smallest Windows Hello RSA key accepted. */
const RSA_BITS = 2048;

const B64URL = /^[A-Za-z0-9_-]+$/;

const bytes = (b64url: string): Uint8Array<ArrayBuffer> | null => {
  if (!B64URL.test(b64url)) return null;
  try {
    const binary = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
};

const b64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const text = (message: string) => Uint8Array.from(new TextEncoder().encode(message));

/** RFC 8785 JSON canonicalization: object keys sorted by UTF-16 code units, ECMAScript number and string forms. */
export function jcs(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JCS has no form for a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : jcs(item))).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${jcs(item)}`).join(",")}}`;
  }
  throw new TypeError(`JCS has no form for ${typeof value}`);
}

/** The action a remote yes approves: the SHA-256 hex of the JCS of what the brain will forward and the question it showed. */
export const actionHash = (action: { target: string; tool: string; args: Record<string, unknown>; prompt: string }) =>
  sha256(jcs({ target: action.target, tool: action.tool, args: action.args, prompt: action.prompt }));

/** The exact text each signature covers. */
export const registerMessage = (nonce: string, install: string, alg: ApprovalAlg, key: string) => `remy-approval-register-v1\n${nonce}\n${install}\n${alg}\n${key}`;
export const endorseMessage = (nonce: string, endorser: string, install: string, keySha: string) => `remy-approval-endorse-v1\n${nonce}\n${endorser}\n${install}\n${keySha}`;
export const approveMessage = (confirm: string, nonce: string, requester: string, target: string, expires: number, action: string) =>
  `remy-approve-v1\n${confirm}\n${nonce}\n${requester}\n${target}\n${expires}\n${action}`;

/** The public key, if `key` is a base64url SPKI of the pinned algorithm: P-256 for es256, RSA of RSA_BITS or more for rs256. */
async function publicKey(alg: ApprovalAlg, key: string): Promise<CryptoKey | null> {
  const der = bytes(key);
  if (!der) return null;
  try {
    const imported = alg === "es256"
      ? await crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"])
      : await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true, ["verify"]);
    if (alg === "rs256" && ((imported.algorithm as { modulusLength?: number }).modulusLength ?? 0) < RSA_BITS) return null;
    return imported;
  } catch {
    return null;
  }
}

/** Whether `signature` (base64url: raw r‖s for es256, PKCS#1 v1.5 bytes for rs256) is `key`'s signature of `message` under `alg`. */
export async function verifyApproval(alg: ApprovalAlg, key: string, signature: string, message: string): Promise<boolean> {
  const imported = await publicKey(alg, key);
  const sig = bytes(signature);
  if (!imported || !sig || (alg === "es256" && sig.length !== 64)) return false;
  try {
    return await crypto.subtle.verify(alg === "es256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" }, imported, sig, text(message));
  } catch {
    return false;
  }
}

/**
 * A key's display fingerprint: the first 80 bits of its SHA-256 as four groups of four RFC 4648 base32 characters.
 */
export function fingerprint(keySha: string): string {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = BigInt(`0x${keySha.slice(0, 20)}`);
  const chars = Array.from({ length: 16 }, (_, n) => ALPHABET[Number((bits >> BigInt(75 - 5 * n)) & 31n)]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

/** How long APPROVAL_RECOVERY lets a locked home with no passkey add one, from the first add it lets through. */
export const RECOVERY_MS = 30 * 60 * 1000;

/** How long a pending key waits to be trusted. */
export const PENDING_MS = 10 * 60 * 1000;

const row = (r: Record<string, unknown>) => ({
  install: String(r.install), home: String(r.home), alg: r.alg as ApprovalAlg, key: String(r.key), keySha: String(r.key_sha), at: Number(r.at),
});
export type PendingKey = ReturnType<typeof row>;
export type TrustedKey = PendingKey & { by: string };

/** Whether an approval SPKI holds the same P-256 point as the install's device key (base64url uncompressed point), compared as bytes since base64url has more than one spelling. */
async function sameAsDeviceKey(alg: ApprovalAlg, key: string, deviceKey: string | null): Promise<boolean> {
  const device = deviceKey ? bytes(deviceKey) : null;
  if (!device || alg !== "es256") return false;
  const imported = await publicKey(alg, key);
  if (!imported) return false;
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", imported) as ArrayBuffer);
  return point.length === device.length && point.every((byte, n) => byte === device[n]);
}

export class ApprovalKeys {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS approval_keys (install TEXT PRIMARY KEY, home TEXT NOT NULL, alg TEXT NOT NULL, key TEXT NOT NULL, key_sha TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS approval_pending (install TEXT PRIMARY KEY, home TEXT NOT NULL, alg TEXT NOT NULL, key TEXT NOT NULL, key_sha TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS approval_nonces (nonce TEXT PRIMARY KEY, install TEXT NOT NULL, purpose TEXT NOT NULL, expires INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS approval_locks (home TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS approval_recovery (id INTEGER PRIMARY KEY CHECK (id = 1), seen INTEGER NOT NULL)");
  }

  /**
   * Whether a home is locked: an admin action dropped its last trusted key, so an owner code can't root it again and only
   * the owner's passkey trusts a key there. Only the owner's home locks.
   */
  locked(home: string): boolean {
    return this.sql.exec("SELECT 1 FROM approval_locks WHERE home = ?", home).toArray().length > 0;
  }

  /**
   * Whether APPROVAL_RECOVERY lets a locked home with no passkey add one now: it's `on`, and the first add it let through
   * was within RECOVERY_MS, so a switch left on can't stay open. Off forgets that first add.
   */
  recovery(on: boolean, now = Date.now()): boolean {
    if (!on) {
      this.sql.exec("DELETE FROM approval_recovery");
      return false;
    }
    this.sql.exec("INSERT OR IGNORE INTO approval_recovery (id, seen) VALUES (1, ?)", now);
    return now - Number(this.sql.exec("SELECT seen FROM approval_recovery").toArray()[0]?.seen ?? now) <= RECOVERY_MS;
  }

  /** A new nonce for an install and purpose, good for `ms`; null while it holds APPROVAL_NONCES for that purpose. */
  nonce(install: string, purpose: ApprovalPurpose, ms = APPROVAL_NONCE_MS, now = Date.now()): { nonce: string; expires: number } | null {
    this.sql.exec("DELETE FROM approval_nonces WHERE expires < ?", now);
    if (Number(this.sql.exec("SELECT COUNT(*) AS n FROM approval_nonces WHERE install = ? AND purpose = ?", install, purpose).toArray()[0]?.n ?? 0) >= APPROVAL_NONCES) return null;
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expires = now + ms;
    this.sql.exec("INSERT INTO approval_nonces (nonce, install, purpose, expires) VALUES (?, ?, ?, ?)", nonce, install, purpose, expires);
    return { nonce, expires };
  }

  /** Spends a nonce this install holds for `purpose`; whether it was live. Any attempt to use it spends it. */
  spend(install: string, purpose: ApprovalPurpose, nonce: unknown, now = Date.now()): boolean {
    if (typeof nonce !== "string") return false;
    const live = this.sql.exec("SELECT expires FROM approval_nonces WHERE nonce = ? AND install = ? AND purpose = ?", nonce, install, purpose).toArray()[0];
    if (live) this.sql.exec("DELETE FROM approval_nonces WHERE nonce = ?", nonce);
    return live !== undefined && Number(live.expires) >= now;
  }

  /** The key an install approves with, if it's trusted and still in `home`. */
  trusted(install: string, home: string): TrustedKey | null {
    const found = this.sql.exec("SELECT * FROM approval_keys WHERE install = ? AND home = ?", install, home).toArray()[0];
    return found ? { ...row(found), by: String(found.by) } : null;
  }

  /** Whether any install in `home` has a trusted key. */
  rooted(home: string): boolean {
    return this.sql.exec("SELECT 1 FROM approval_keys WHERE home = ? LIMIT 1", home).toArray().length > 0;
  }

  /** An install's key waiting to be trusted, if it hasn't expired. */
  pending(install: string, now = Date.now()): PendingKey | null {
    this.sql.exec("DELETE FROM approval_pending WHERE at < ?", now - PENDING_MS);
    const found = this.sql.exec("SELECT * FROM approval_pending WHERE install = ?", install).toArray()[0];
    return found ? row(found) : null;
  }

  /** Every trusted and pending key, a home's or all of them, newest first, for the dashboard. */
  list(home?: string, now = Date.now()): { trusted: TrustedKey[]; pending: PendingKey[] } {
    this.sql.exec("DELETE FROM approval_pending WHERE at < ?", now - PENDING_MS);
    const where = home ? " WHERE home = ?" : "";
    const bindings = home ? [home] : [];
    return {
      trusted: this.sql.exec(`SELECT * FROM approval_keys${where} ORDER BY at DESC, install`, ...bindings).toArray().map((found) => ({ ...row(found), by: String(found.by) })),
      pending: this.sql.exec(`SELECT * FROM approval_pending${where} ORDER BY at DESC, install`, ...bindings).toArray().map(row),
    };
  }

  /**
   * Holds `key` for an install in `home` as pending, once its own signature over `nonce` (already spent by the caller)
   * checks out: the person said yes on the device. It replaces any earlier pending key, one per install, and never a
   * trusted one, which keeps approving until the new key is trusted. Null when the algorithm, key or signature is wrong, or
   * the key is the install's device key.
   */
  async hold(install: string, home: string, nonce: string, sent: { alg: unknown; key: unknown; signature: unknown }, deviceKey: string | null, now = Date.now(), eligible = () => true): Promise<PendingKey | null> {
    const { alg, key, signature } = sent;
    if (!APPROVAL_ALGS.includes(alg as ApprovalAlg) || typeof key !== "string" || typeof signature !== "string") return null;
    if (!(await verifyApproval(alg as ApprovalAlg, key, signature, registerMessage(nonce, install, alg as ApprovalAlg, key)))) return null;
    if (await sameAsDeviceKey(alg as ApprovalAlg, key, deviceKey)) return null;
    const keySha = await sha256(key);
    if (!eligible()) return null;
    this.sql.exec("INSERT OR REPLACE INTO approval_pending (install, home, alg, key, key_sha, at) VALUES (?, ?, ?, ?, ?, ?)", install, home, alg as string, key, keySha, now);
    console.log(JSON.stringify({ event: "approval_key_pending", install: install.slice(0, 12), alg }));
    return this.pending(install, now);
  }

  /** Trusts an install's pending key whose SPKI hashes to `keySha`, on the word of `by`; the trusted key, or null when there's no such key. */
  trust(install: string, keySha: string, by: string, now = Date.now()): TrustedKey | null {
    const pending = this.pending(install, now);
    if (!pending || pending.keySha !== keySha) return null;
    this.sql.exec("INSERT OR REPLACE INTO approval_keys (install, home, alg, key, key_sha, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)", install, pending.home, pending.alg, pending.key, pending.keySha, by, now);
    this.sql.exec("DELETE FROM approval_pending WHERE install = ?", install);
    this.sql.exec("DELETE FROM approval_locks WHERE home = ?", pending.home);
    console.log(JSON.stringify({ event: "approval_key_trusted", install: install.slice(0, 12), by: by.slice(0, 12) }));
    return this.trusted(install, pending.home);
  }

  /**
   * Trusts another install's pending key in the same home on the word of `endorser`, whose own trusted key signs the
   * endorsement over a live endorse nonce: a person's yes on a device the home already trusts. Null otherwise.
   */
  async endorse(endorser: string, home: string, sent: { install: unknown; key_sha256: unknown; nonce: unknown; signature: unknown }, now = Date.now(), eligible = () => true): Promise<TrustedKey | null> {
    const { install, key_sha256: keySha, nonce, signature } = sent;
    if (!this.spend(endorser, "endorse", nonce, now)) return null;
    if (typeof install !== "string" || typeof keySha !== "string" || typeof signature !== "string" || install === endorser) return null;
    const mine = this.trusted(endorser, home);
    const theirs = this.pending(install, now);
    if (!mine || theirs?.home !== home || theirs.keySha !== keySha) return null;
    if (!(await verifyApproval(mine.alg, mine.key, signature, endorseMessage(nonce as string, endorser, install, keySha)))) return null;
    if (!eligible()) return null;
    return this.trust(install, keySha, endorser, now);
  }

  /** Whether a remote yes is the requester's trusted key's signature over this confirm's live nonce and the action's hash. */
  async approve(requester: string, home: string, answer: { confirm: string; nonce: string; target: string; expires: number; action: string; signature: unknown }, now = Date.now(), keySha?: string): Promise<boolean> {
    if (!this.spend(requester, "approve", answer.nonce, now) || answer.expires < now || typeof answer.signature !== "string") return false;
    const key = this.trusted(requester, home);
    return key !== null && (keySha === undefined || key.keySha === keySha)
      && verifyApproval(key.alg, key.key, answer.signature, approveMessage(answer.confirm, answer.nonce, requester, answer.target, answer.expires, answer.action));
  }

  /**
   * Drops installs' approval keys, pending keys and nonces: they were removed, revoked or reset. When that takes the owner's
   * home's last trusted key, the home locks; true then.
   */
  forget(installs: string[], now = Date.now()): boolean {
    const owner = this.rooted(OWNER);
    for (const install of installs) {
      this.sql.exec("DELETE FROM approval_keys WHERE install = ?", install);
      this.sql.exec("DELETE FROM approval_pending WHERE install = ?", install);
      this.sql.exec("DELETE FROM approval_nonces WHERE install = ?", install);
    }
    if (!owner || this.rooted(OWNER)) return false;
    this.sql.exec("INSERT OR IGNORE INTO approval_locks (home, at) VALUES (?, ?)", OWNER, now);
    console.log(JSON.stringify({ event: "approval_home_locked" }));
    return true;
  }
}
