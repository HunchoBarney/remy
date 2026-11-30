import type { Sql } from "./memory.ts";

/**
 * Each install's device key (KAR-286, docs/node-protocol.md): a P-256 key the node keeps in hardware that won't export
 * it (the Secure Enclave on a Mac or iPhone, the TPM on Windows). The node proves it holds the key by signing a
 * one-time challenge when its socket opens and when it redeems a code. A key registers only when a new install token
 * redeems a code for the first time, never on a connect, so a token copied before then can't claim the install. From
 * then on that install is never admitted on its token alone. One without a key is still admitted until
 * `DEVICE_KEYS=required` is set (once every node sends a key and today's installs have re-linked).
 */

/** How long a challenge is good for. */
export const CHALLENGE_MS = 60 * 1000;
/** Live challenges an install may hold at once; past that it's refused a new one rather than losing an old one. */
export const LIVE_CHALLENGES = 8;
/** What a proof is for, signed into it so a proof for one never works for the other. */
export type ProofPurpose = "node" | "redeem" | "sign_out" | "account_state" | "pc_join_start" | "pc_join_status" | "pc_join_cancel" | "pc_join_complete";
/** The two headers a proof travels in: the install's public key, and `<nonce>.<signature>`. */
export const DEVICE_KEY = "x-remy-device-key";
export const DEVICE_PROOF = "x-remy-device-proof";

/**
 * `device_proof_required`: the install has a key and sent no proof. `device_proof_invalid`: the proof was wrong, spent,
 * expired, or made with another key. `device_key_required`: DEVICE_KEYS is required and the install has no key; it
 * re-links with a new install token and a code.
 */
export type DeviceRefusal = "device_proof_required" | "device_proof_invalid" | "device_key_required";
export interface SentProof {
  key?: string | null;
  proof?: string | null;
}
/** A refusal, or an admitted check with the key it proved when the install has none registered yet. */
/** `keyed`: the proof verified against the install's registered key. */
export type Checked = { refused: DeviceRefusal } | { unregistered?: string; keyed?: true };

export const sentProof = (request: Request): SentProof => ({ key: request.headers.get(DEVICE_KEY), proof: request.headers.get(DEVICE_PROOF) });

const B64URL = /^[A-Za-z0-9_-]+$/;

const bytes = (b64url: string): Uint8Array<ArrayBuffer> | null => {
  if (!B64URL.test(b64url)) return null;
  const binary = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const b64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The exact bytes a node signs: `install` is its token's SHA-256 in lowercase hex. */
export const proofMessage = (purpose: ProofPurpose, nonce: string, install: string) =>
  Uint8Array.from(new TextEncoder().encode(`remy-device-v1\n${purpose}\n${nonce}\n${install}`));

export class DeviceKeys {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS device_keys (install TEXT PRIMARY KEY, key TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS device_nonces (nonce TEXT PRIMARY KEY, install TEXT NOT NULL, expires INTEGER NOT NULL)");
    try {
      sql.exec("ALTER TABLE device_nonces ADD COLUMN purpose TEXT");
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }

  /** A new challenge for an install (by its token's SHA-256); null while it holds LIVE_CHALLENGES already. */
  challenge(install: string, now = Date.now(), purpose: "account_state" | null = null): { nonce: string; expires: number } | null {
    this.sql.exec("DELETE FROM device_nonces WHERE expires < ?", now);
    if (Number(this.sql.exec("SELECT COUNT(*) AS n FROM device_nonces WHERE install = ? AND purpose IS ?", install, purpose).toArray()[0]?.n ?? 0) >= LIVE_CHALLENGES) return null;
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expires = now + CHALLENGE_MS;
    this.sql.exec("INSERT INTO device_nonces (nonce, install, expires, purpose) VALUES (?, ?, ?, ?)", nonce, install, expires, purpose);
    return { nonce, expires };
  }

  challengeReset(install: string, purpose: "account_state" | null = null): number | undefined {
    const expires = this.sql.exec("SELECT MIN(expires) AS first FROM device_nonces WHERE install = ? AND purpose IS ?", install, purpose).toArray()[0]?.first;
    return typeof expires === "number" ? expires + 1 : undefined;
  }

  /** The key an install registered, if it has. */
  key(install: string): string | null {
    return (this.sql.exec("SELECT key FROM device_keys WHERE install = ?", install).toArray()[0]?.key as string | undefined) ?? null;
  }

  /**
   * Checks the proof a request carries for `install`. A registered key must sign one of this install's live challenges,
   * which that attempt spends, and the key header, if sent, must be that key. With no registered key, a proof that's
   * sent must still be good, and the key it proved comes back as `unregistered` for `register`. No proof at all is
   * admitted only for an install with no key, and only while DEVICE_KEYS isn't required.
   */
  async check(install: string, purpose: ProofPurpose, sent: SentProof, required: boolean, now = Date.now()): Promise<Checked> {
    const refuse = (reason: DeviceRefusal): Checked => {
      console.log(JSON.stringify({ event: "device_proof_refused", install: install.slice(0, 12), purpose, reason }));
      return { refused: reason };
    };
    const stored = this.key(install);
    if (!sent.proof) return stored ? refuse("device_proof_required") : required ? refuse("device_key_required") : {};
    const [nonce = "", signature = "", extra] = sent.proof.split(".");
    const live = this.sql.exec("SELECT expires FROM device_nonces WHERE nonce = ? AND install = ? AND (purpose IS NULL OR purpose = ?)", nonce, install, purpose).toArray()[0];
    if (live) this.sql.exec("DELETE FROM device_nonces WHERE nonce = ?", nonce);
    if (extra !== undefined || !live || Number(live.expires) < now) return refuse("device_proof_invalid");
    if (stored && sent.key && sent.key !== stored) return refuse("device_proof_invalid");
    const key = stored ?? sent.key;
    if (!key || !(await verify(key, signature, proofMessage(purpose, nonce, install)))) return refuse("device_proof_invalid");
    if (stored) return { keyed: true };
    return required && purpose === "node" ? refuse("device_key_required") : { unregistered: key };
  }

  /** Registers an install's first key; false when another key got there first. */
  register(install: string, key: string, now = Date.now()): boolean {
    this.sql.exec("INSERT OR IGNORE INTO device_keys (install, key, at) VALUES (?, ?, ?)", install, key, now);
    if (this.key(install) !== key) return false;
    console.log(JSON.stringify({ event: "device_key_registered", install: install.slice(0, 12) }));
    return true;
  }

  /** Drops installs' keys and challenges: they were removed, revoked or reset. */
  forget(installs: string[]): void {
    for (const install of installs) {
      this.sql.exec("DELETE FROM device_keys WHERE install = ?", install);
      this.sql.exec("DELETE FROM device_nonces WHERE install = ?", install);
    }
  }
}

/** Whether `signature` (raw r‖s, base64url) is `key`'s (an uncompressed P-256 point, base64url) ECDSA-SHA256 signature of `message`. */
async function verify(key: string, signature: string, message: Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    const point = bytes(key);
    const sig = bytes(signature);
    if (point?.length !== 65 || point[0] !== 4 || sig?.length !== 64) return false;
    const imported = await crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported, sig, message);
  } catch {
    return false;
  }
}
