import type { Accounts, RelinkRefusal } from "./accounts.ts";
import { fingerprint } from "./approval-keys.ts";
import type { DeviceKeys } from "./device-keys.ts";
import { deviceOf, type Kind } from "./devices.ts";
import { sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

/**
 * Device links (docs/node-protocol.md): a device signed in to a home mints a short code, a new install redeems it
 * where an invite would go, and the device that minted it taps Allow before the new install is bound, gets its tier
 * or is admitted anywhere. Only a code's SHA-256 is stored.
 */

/** No 0, O, 1, I, L or U, so a code read off a screen can't be misread. */
export const LINK_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
export const LINK_CHARS = 6;
/** How long a code, and the join it starts, stays good. */
export const LINK_MS = 10 * 60 * 1000;
/** Codes one install may mint in an hour. */
export const LINKS_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;

/** The 6 characters of a link code however they were typed (any case, spaces, dashes), or null for anything else. */
export function linkCode(code: string): string | null {
  const typed = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return typed.length === LINK_CHARS && [...typed].every((char) => LINK_ALPHABET.includes(char)) ? typed : null;
}

/**
 * A join the minting device is asked to allow: the link (its code's SHA-256), who minted it, the home, the new install,
 * what it says it is, and its device key's fingerprint, which the new device shows too.
 */
export interface JoinAsk { link: string; by: string; home: string; install: string; kind?: Kind; name: string; fingerprint: string; expires: number }

export type Claimed =
  | { home: string }
  | { waiting: true; expires: number; fingerprint: string; ask?: JoinAsk }
  | RelinkRefusal
  | { status: 409 | 410; error: "already_bound" | "used_up" };

export type MintedLink = { code: string; expires: number } | { error: "no_account" } | { error: "rate_limited"; reset_at?: number };

export class Links {
  constructor(private readonly sql: Sql, private readonly accounts: Accounts, private readonly devices: DeviceKeys, private readonly committing: (install: string) => boolean = () => false) {
    sql.exec("CREATE TABLE IF NOT EXISTS link_codes (code TEXT PRIMARY KEY, home TEXT NOT NULL, by_install TEXT NOT NULL, expires INTEGER NOT NULL, at INTEGER NOT NULL, claimed_by TEXT, kind TEXT, name TEXT, decided TEXT, device_key TEXT, key_sha TEXT)");
  }

  /** A new code for the device `by` to show, bound to its home; it replaces that device's unused code. */
  async mint(by: string, now?: number, withReset = false): Promise<MintedLink> {
    const plain = [...crypto.getRandomValues(new Uint8Array(LINK_CHARS))].map((byte) => LINK_ALPHABET[byte % LINK_ALPHABET.length]).join("");
    const hash = await sha256(plain);
    now ??= Date.now();
    const home = this.accounts.home(by);
    if (!home || !this.accounts.account(by) || this.accounts.retired(by)) return { error: "no_account" };
    this.sql.exec("DELETE FROM link_codes WHERE at < ? AND expires < ?", now - HOUR, now);
    const oldest = this.sql.exec("SELECT at FROM link_codes WHERE by_install = ? AND at > ? ORDER BY at DESC LIMIT 1 OFFSET ?", by, now - HOUR, LINKS_PER_HOUR - 1).toArray()[0];
    if (oldest) return withReset ? { error: "rate_limited", reset_at: Number(oldest.at) + HOUR } : { error: "rate_limited" };
    this.sql.exec("UPDATE link_codes SET expires = ? WHERE by_install = ? AND claimed_by IS NULL AND expires >= ?", now - 1, by, now);
    const expires = now + LINK_MS;
    this.sql.exec("INSERT INTO link_codes (code, home, by_install, expires, at) VALUES (?, ?, ?, ?, ?)", hash, home, by, expires, now);
    console.log(JSON.stringify({ event: "link_minted", by: by.slice(0, 12) }));
    return { code: plain, expires };
  }

  /**
   * A new install redeeming a code with the device key its proof checked out for: undefined when it isn't a code, so the
   * invite path counts it as a wrong code. The first redeem claims the code and asks the minting device; until that
   * device allows it, every redeem by the same install with the same key waits, and it's in once allowed. The key is
   * registered only on the Allow, so a join that's denied or expires leaves none behind.
   */
  async claim(install: string, code: string, device: unknown, key: string | null, now?: number): Promise<Claimed | { status: 401; error: "device_key_required" | "device_proof_invalid" } | { status: 503; error: "unavailable" } | undefined> {
    const plain = linkCode(code);
    if (!plain) return undefined;
    const [hash, keySha] = await Promise.all([sha256(plain), key ? sha256(key) : null]);
    now ??= Date.now();
    const blocked = this.accounts.relinkRefusal(install);
    if (blocked) return blocked;
    const row = this.sql.exec("SELECT home, by_install, expires, claimed_by, decided, device_key FROM link_codes WHERE code = ?", hash).toArray()[0];
    if (!row) return undefined;
    if (this.committing(install)) return { status: 503, error: "unavailable" };
    if (this.accounts.retired(install)) return { status: 410, error: "used_up" };
    const home = row.home as string;
    const bound = this.accounts.home(install);
    const registered = this.devices.key(install);
    if (row.claimed_by !== null && row.claimed_by !== install) return { status: 410, error: "used_up" };
    if (row.decided === "allowed" && row.claimed_by === install && bound === home) {
      return key && key === registered && key === row.device_key ? { home } : { status: 401, error: "device_proof_invalid" };
    }
    if (this.accounts.retired(row.by_install as string)) return { status: 410, error: "used_up" };
    if (row.decided !== null || Number(row.expires) < now || this.accounts.home(row.by_install as string) !== home) return { status: 410, error: "used_up" };
    if (bound && !bound.startsWith("install:")) return { status: 409, error: "already_bound" };
    if (!key || !keySha) return { status: 401, error: "device_key_required" };
    if (registered && key !== registered) return { status: 401, error: "device_proof_invalid" };
    const shown = fingerprint(keySha);
    if (row.claimed_by === install) {
      return row.device_key === key ? { waiting: true, expires: Number(row.expires), fingerprint: shown } : { status: 401, error: "device_proof_invalid" };
    }
    const said = device === undefined ? undefined : deviceOf(device);
    const name = said && typeof (device as { name?: unknown } | null)?.name === "string" ? said.name : "New device";
    const claimed = this.sql.exec(
      "UPDATE link_codes SET claimed_by = ?, kind = ?, name = ?, device_key = ?, key_sha = ? WHERE code = ? AND claimed_by IS NULL AND decided IS NULL AND expires >= ? RETURNING code",
      install, said?.kind ?? null, name, key, keySha, hash, now,
    ).toArray()[0];
    if (!claimed) return { status: 410, error: "used_up" };
    console.log(JSON.stringify({ event: "link_claimed", by: (row.by_install as string).slice(0, 12), install: install.slice(0, 12) }));
    return { waiting: true, expires: Number(row.expires), fingerprint: shown, ask: { link: hash, by: row.by_install as string, home, install, ...(said ? { kind: said.kind } : {}), name, fingerprint: shown, expires: Number(row.expires) } };
  }

  /**
   * The minting device's Allow or Deny for the displayed fingerprint on join `link`: only that device, only while the join is claimed, undecided and
   * not expired, and only while it's still in the home. An allowed install is bound to the home beside its other devices,
   * pinned to the kind it said. Null when there's nothing to decide, or the install was bound to another home since it claimed the code.
   */
  decide(link: string, by: string, shown: string, allowed: boolean, now = Date.now()): { install: string; home: string; kind?: Kind; name: string } | null {
    const row = this.sql.exec("SELECT home, by_install, expires, claimed_by, decided, kind, name, device_key, key_sha FROM link_codes WHERE code = ?", link).toArray()[0];
    if (!row || row.by_install !== by || row.claimed_by === null || row.decided !== null || Number(row.expires) < now
      || typeof row.key_sha !== "string" || fingerprint(row.key_sha) !== shown) return null;
    const home = row.home as string;
    if (this.accounts.home(by) !== home) return null;
    const install = row.claimed_by as string;
    if (this.committing(install) || this.accounts.relinkRefusal(install)) return null;
    const bound = this.accounts.home(install);
    if (this.accounts.retired(install) || this.accounts.retired(by) || (bound && !bound.startsWith("install:")) || (allowed && !this.devices.register(install, row.device_key as string, now))) {
      this.sql.exec("UPDATE link_codes SET decided = 'denied' WHERE code = ?", link);
      return null;
    }
    this.sql.exec("UPDATE link_codes SET decided = ? WHERE code = ?", allowed ? "allowed" : "denied", link);
    console.log(JSON.stringify({ event: allowed ? "device_linked" : "link_denied", by: by.slice(0, 12), install: install.slice(0, 12) }));
    const kind = (row.kind as Kind | null) ?? undefined;
    if (allowed) this.accounts.join(install, home, kind ?? null, now);
    return { install, home, ...(kind ? { kind } : {}), name: row.name as string };
  }

  /** The joins waiting on device `by`'s answer, so a device that was offline when they came in is asked when it connects. */
  asks(by: string, now = Date.now()): JoinAsk[] {
    return this.sql.exec("SELECT code, home, claimed_by, kind, name, key_sha, expires FROM link_codes WHERE by_install = ? AND claimed_by IS NOT NULL AND decided IS NULL AND expires >= ?", by, now).toArray()
      .map((row) => ({ link: row.code as string, by, home: row.home as string, install: row.claimed_by as string, ...(row.kind ? { kind: row.kind as Kind } : {}), name: row.name as string, fingerprint: fingerprint(row.key_sha as string), expires: Number(row.expires) }));
  }
}
