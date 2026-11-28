import type { Sql } from "./memory.ts";

/**
 * Each install's device key (KAR-286, docs/node-protocol.md): a P-256 key the node keeps in hardware that won't export
 * it (the Secure Enclave on a Mac or iPhone, the TPM on Windows). The node proves it holds the key by signing a
 * one-time challenge when its socket opens and when it redeems a code, so an install token copied off the machine
 * stops working. An install that has registered a key is never admitted on its token alone again. One that hasn't
 * registers on its next valid proof, and until `DEVICE_KEYS=required` is set (once every node sends a key) it's still
 * admitted without one.
 */

/** How long a challenge is good for. */
export const CHALLENGE_MS = 60 * 1000;
/** What a proof is for, signed into it so a proof for one never works for the other. */
export type ProofPurpose = "node" | "redeem";
/** The two headers a proof travels in: the install's public key, and `<nonce>.<signature>`. */
export const DEVICE_KEY = "x-remy-device-key";
export const DEVICE_PROOF = "x-remy-device-proof";

export type DeviceRefusal = "device_proof_required" | "device_proof_invalid";
export interface SentProof {
  key?: string | null;
  proof?: string | null;
}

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
    sql.exec("CREATE TABLE IF NOT EXISTS device_challenges (install TEXT PRIMARY KEY, nonce TEXT NOT NULL, expires INTEGER NOT NULL)");
  }

  /** A new challenge for an install (by its token's SHA-256), replacing any it had, so each install holds at most one. */
  challenge(install: string, now = Date.now()): { nonce: string; expires: number } {
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expires = now + CHALLENGE_MS;
    this.sql.exec("DELETE FROM device_challenges WHERE expires < ?", now);
    this.sql.exec("INSERT OR REPLACE INTO device_challenges (install, nonce, expires) VALUES (?, ?, ?)", install, nonce, expires);
    return { nonce, expires };
  }

  /** The key an install registered, if it has. */
  key(install: string): string | null {
    return (this.sql.exec("SELECT key FROM device_keys WHERE install = ?", install).toArray()[0]?.key as string | undefined) ?? null;
  }

  /**
   * Checks the proof a request carries for `install`; null admits it. A registered key must sign this install's live
   * challenge, and the key header, if sent, must be that key. With no registered key, a valid proof registers the key
   * it was made with, and no proof at all is admitted unless `required`. Any attempt spends the challenge.
   */
  async check(install: string, purpose: ProofPurpose, sent: SentProof, required: boolean, now = Date.now()): Promise<DeviceRefusal | null> {
    const stored = this.key(install);
    if (!sent.proof) return stored || required ? "device_proof_required" : null;
    const [nonce, signature, extra] = sent.proof.split(".");
    const live = this.sql.exec("SELECT nonce, expires FROM device_challenges WHERE install = ?", install).toArray()[0];
    this.sql.exec("DELETE FROM device_challenges WHERE install = ?", install);
    if (extra !== undefined || !live || live.nonce !== nonce || Number(live.expires) < now) return "device_proof_invalid";
    if (stored && sent.key && sent.key !== stored) return "device_proof_invalid";
    const key = stored ?? sent.key;
    if (!key || !(await verify(key, signature ?? "", proofMessage(purpose, nonce, install)))) return "device_proof_invalid";
    if (!stored) {
      this.sql.exec("INSERT OR IGNORE INTO device_keys (install, key, at) VALUES (?, ?, ?)", install, key, now);
      if (this.key(install) !== key) return "device_proof_invalid";
      console.log(JSON.stringify({ event: "device_key_registered", install: install.slice(0, 12), purpose }));
    }
    return null;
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
