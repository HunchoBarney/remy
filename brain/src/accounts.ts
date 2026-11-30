import { ACCOUNT, OWNER, sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

/** Crockford base32: no I, L, O or U, so a code read aloud or typed can't be misread. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS = 8;
/** Wrong codes one install may try in an hour, and every install together. */
const TRIES_PER_HOUR = 10;
const ALL_TRIES_PER_HOUR = 100;
/** redeem_tries' row for every install together. */
const ALL = "*";
/**
 * code_install for a code from before single-use codes whose account no Mac held when they came in: spent, so the
 * owner re-issues it. It is the column's default, so the column and the spent codes arrive in one statement.
 */
const LEGACY = "legacy";
const HOUR = 60 * 60 * 1000;
const STATE_WINDOW_MS = 60_000;
const STATE_PER_INSTALL = 12;
const STATE_PER_IP = 60;
/** How long an owner code from the admin command stays good. */
export const OWNER_CODE_MS = 15 * 60 * 1000;
/** How long a re-link code stays good. */
export const RELINK_MS = 10 * 60 * 1000;
const RELINK_MIN_AGE_MS = 24 * HOUR;
/** How long a Mac that signed itself out may redeem its spent invite again with the same device key. */
export const SIGN_OUT_REARM_MS = 24 * HOUR;

export interface Account { id: string; name?: string }
interface InviteReceipt { generation: number; hash: string | null }
interface InviteReplacementChecks {
  fence?(): Promise<boolean>;
  expected?: number;
  demote(installs: string[]): Promise<boolean>;
  cleanup(installs: string[]): Promise<void>;
  repair(installs: string[]): Promise<void>;
  schedule?(): Promise<void>;
}
type InviteReplacement = {
  code: string; account: Account; signedOut: number; receipt: InviteReceipt;
} | { error: "not_found" | "replacement_pending" | "keys_unavailable" | "membership_changed" }
  | { error: "stale_generation"; receipt: InviteReceipt };
interface Relinking { hash: string; install: string; home: string; key: string; expires: number; movedTo: string | null; finished: boolean }
export type RelinkRefusal = { status: 410; error: "used_up" } | { status: 503; error: "unavailable" };
export type Redeemed = { account: Account } | RelinkRefusal | { status: 400 | 401 | 409 | 410 | 429; error: "invalid" | "device_proof_invalid" | "already_bound" | "used_up" | "rate_limited" };

/** The 8 characters of an invite code, however it was typed: any case, spaces, dashes, the REMY prefix, O for 0 and I or L for 1. */
export function normalizeCode(code: string): string | null {
  const typed = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
  const plain = (typed.length === CODE_CHARS + 4 && typed.startsWith("REMY") ? typed.slice(4) : typed).replace(/O/g, "0").replace(/[IL]/g, "1");
  return plain.length === CODE_CHARS && [...plain].every((char) => ALPHABET.includes(char)) ? plain : null;
}

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const newCode = () => [...random(CODE_CHARS)].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
const shown = (plain: string) => `REMY-${plain.slice(0, 4)}-${plain.slice(4)}`;

/**
 * Who may use Remy: the owner, and each person the owner invited. An invite
 * code signs in one install, the first that redeems it, and only that install
 * can redeem it again; a reinstall or another Mac needs a new code from the
 * owner (`reissue`), which turns the old one off and keeps the account's
 * home. Only a code's SHA-256 is stored. An account is on one Mac at a time,
 * since its home serves one node: signing in on a Mac signs the account's
 * other Macs out.
 * Each install (by its token's SHA-256) is bound to one home: the owner's or
 * an account's, whose id is the home's name.
 */
export class Accounts {
  private readonly ownerGrants = new Set<string>();
  private readonly replacingInvites = new Set<string>();

  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS homes (install TEXT PRIMARY KEY, home TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT, code TEXT NOT NULL UNIQUE, uses INTEGER NOT NULL, revoked_at INTEGER, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS bound_install_history (install TEXT PRIMARY KEY)");
    sql.exec("CREATE TABLE IF NOT EXISTS device_removals (install TEXT PRIMARY KEY, home TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS sign_ins (account TEXT NOT NULL, install TEXT NOT NULL, PRIMARY KEY (account, install))");
    sql.exec("CREATE TABLE IF NOT EXISTS redeem_tries (install TEXT NOT NULL, hour INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (install, hour))");
    sql.exec("CREATE TABLE IF NOT EXISTS account_state_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS owner_codes (code TEXT PRIMARY KEY, expires INTEGER NOT NULL, install TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS relinks (install TEXT PRIMARY KEY, home TEXT NOT NULL, key TEXT NOT NULL, code TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, moved_to TEXT UNIQUE, at INTEGER, finished_at INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS sign_out_rearms (account TEXT PRIMARY KEY, code TEXT NOT NULL, key TEXT NOT NULL, expires INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS account_revoke_intents (install TEXT NOT NULL, home TEXT NOT NULL, generation INTEGER NOT NULL, pending INTEGER NOT NULL, PRIMARY KEY (install, home))");
    sql.exec("CREATE TABLE IF NOT EXISTS invite_demotions (home TEXT NOT NULL, install TEXT NOT NULL, PRIMARY KEY (home, install))");
    sql.exec("CREATE TABLE IF NOT EXISTS sign_outs (install TEXT PRIMARY KEY, home TEXT NOT NULL, rearm_code TEXT, rearm_key TEXT, left_home INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, finished_at INTEGER)");
    try {
      sql.exec(`ALTER TABLE accounts ADD COLUMN code_install TEXT DEFAULT '${LEGACY}'`);
      sql.exec("UPDATE accounts SET code_install = (SELECT install FROM homes WHERE home = accounts.id) WHERE EXISTS (SELECT 1 FROM homes WHERE home = accounts.id)");
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
    for (const definition of ["invite_generation INTEGER NOT NULL DEFAULT 0", "invite_receipt_hash TEXT"]) {
      try {
        sql.exec(`ALTER TABLE accounts ADD COLUMN ${definition}`);
      } catch (error) {
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
    for (const column of ["kind", "name"]) {
      try {
        sql.exec(`ALTER TABLE homes ADD COLUMN ${column} TEXT`);
      } catch (error) {
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
  }

  /**
   * The kind of device an install was registered as: the one bind-owner named, or else what its first hello said, which
   * every later hello must match. Null when it isn't bound. A hello of that kind also keeps the device's `name` for the dashboard.
   */
  kind(install: string, said: string, name?: string): string | null {
    this.sql.exec("UPDATE homes SET kind = ? WHERE install = ? AND kind IS NULL", said, install);
    if (name) this.sql.exec("UPDATE homes SET name = ? WHERE install = ? AND kind = ?", name, install, said);
    return (this.sql.exec("SELECT kind FROM homes WHERE install = ?", install).toArray()[0]?.kind as string | null | undefined) ?? null;
  }

  /** What a bound install's last hello said it is, for the dashboard: its kind and the device's own name. */
  device(install: string): { kind: string | null; name: string | null } {
    const found = this.sql.exec("SELECT kind, name FROM homes WHERE install = ?", install).toArray()[0];
    return { kind: (found?.kind as string | null | undefined) ?? null, name: (found?.name as string | null | undefined) ?? null };
  }

  /** Registers the kind of device a bound install is, unless it's pinned already. */
  setKind(install: string, kind: string): void {
    this.sql.exec("UPDATE homes SET kind = ? WHERE install = ? AND kind IS NULL", kind, install);
  }

  /** The kind a bound install is pinned to, or null when it's unbound or not pinned yet. */
  pinned(install: string): string | null {
    return (this.sql.exec("SELECT kind FROM homes WHERE install = ?", install).toArray()[0]?.kind as string | null | undefined) ?? null;
  }

  /** The home an install is bound to, if any. */
  home(install: string): string | null {
    return (this.sql.exec("SELECT home FROM homes WHERE install = ?", install).toArray()[0]?.home as string | undefined) ?? null;
  }

  hasBound(install: string): boolean {
    return this.home(install) !== null || this.everSignedIn(install)
      || this.sql.exec("SELECT 1 FROM bound_install_history WHERE install = ?", install).toArray().length > 0;
  }

  private rememberBinding(install: string): void {
    this.sql.exec("INSERT OR IGNORE INTO bound_install_history (install) VALUES (?)", install);
  }

  /** Binds an install to a home unless it's bound already; returns its home. */
  bind(install: string, home: string, now = Date.now()): string {
    this.sql.exec("INSERT OR IGNORE INTO homes (install, home, at) VALUES (?, ?, ?)", install, home, now);
    this.rememberBinding(install);
    return this.home(install) ?? home;
  }

  /** Puts an install in a home beside its other devices (a device link), and records it as the account's, so revoking the account revokes it too. */
  join(install: string, home: string, kind: string | null, now = Date.now()): void {
    if (this.retired(install)) return void console.log(JSON.stringify({ event: "join_retired_refused", install: install.slice(0, 12) }));
    this.sql.exec("INSERT OR REPLACE INTO homes (install, home, at, kind) VALUES (?, ?, ?, ?)", install, home, now, kind);
    this.rememberBinding(install);
    if (ACCOUNT.test(home)) this.sql.exec("INSERT OR IGNORE INTO sign_ins (account, install) VALUES (?, ?)", home, install);
  }

  /** Whether an install, or every install together, has tried as many wrong codes as an hour allows. */
  limited(install: string, now = Date.now()): boolean {
    return this.redeemReset(install, now) !== undefined || this.redeemTries(ALL, now) >= ALL_TRIES_PER_HOUR;
  }

  private redeemTries(install: string, now: number): number {
    return Number(this.sql.exec("SELECT count FROM redeem_tries WHERE install = ? AND hour = ?", install, Math.floor(now / HOUR)).toArray()[0]?.count ?? 0);
  }

  redeemReset(install: string, now: number): number | undefined {
    return this.redeemTries(install, now) >= TRIES_PER_HOUR ? (Math.floor(now / HOUR) + 1) * HOUR : undefined;
  }

  accountStateLimit(install: string, ipHash: string, now = Date.now()): { reset_at?: number } | null {
    const reset = (Math.floor(now / STATE_WINDOW_MS) + 1) * STATE_WINDOW_MS;
    this.sql.exec("DELETE FROM account_state_limits WHERE reset_at <= ?", now);
    const count = (key: string) => Number(this.sql.exec("SELECT count FROM account_state_limits WHERE bucket = ?", key).toArray()[0]?.count ?? 0);
    const credential = "install:" + install;
    const address = "ip:" + ipHash;
    if (count(credential) >= STATE_PER_INSTALL) return { reset_at: reset };
    if (count(address) >= STATE_PER_IP) return {};
    for (const key of [credential, address]) {
      this.sql.exec("INSERT INTO account_state_limits (bucket, count, reset_at) VALUES (?, 1, ?) ON CONFLICT (bucket) DO UPDATE SET count = count + 1", key, reset);
    }
    return null;
  }

  /** Every bound install, by its token's SHA-256, with its home: one home's, or all of them. */
  installs(home?: string): { install: string; home: string; at: number; kind: string | null }[] {
    return this.sql.exec(`SELECT install, home, at, kind FROM homes${home ? " WHERE home = ?" : ""} ORDER BY at DESC, install`, ...(home ? [home] : [])).toArray()
      .map((row) => ({ install: row.install as string, home: row.home as string, at: Number(row.at), kind: (row.kind as string | null | undefined) ?? null }));
  }

  startDeviceRemoval(install: string, home: string): boolean {
    if (this.home(install) !== home) return false;
    this.sql.exec("INSERT OR IGNORE INTO device_removals (install, home) VALUES (?, ?)", install, home);
    return true;
  }

  deviceRemovalPending(install: string): boolean {
    return this.sql.exec("SELECT 1 FROM device_removals WHERE install = ?", install).toArray().length > 0;
  }

  finishDeviceRemoval(install: string, home: string): void {
    if (this.home(install) === home) this.unbind(install);
    this.sql.exec("DELETE FROM device_removals WHERE install = ? AND home = ?", install, home);
  }

  /** Takes an install out of its home, the owner's included; the home it was in, or null when it wasn't bound. */
  unbind(install: string): string | null {
    const home = this.home(install);
    if (home) {
      this.rememberBinding(install);
      this.sql.exec("DELETE FROM homes WHERE install = ?", install);
    }
    return home;
  }

  /**
   * Records an install's own sign-out (POST /v1/account/sign-out) before its token is revoked, so it finishes even if
   * that request doesn't. From here the install is retired: no redeem, re-link or join binds it again. When its
   * account's current invite was spent on it and it has a device `key`, that invite and key are kept to re-arm it
   * (`leave`). False when it's in no home or has signed out before.
   */
  beginSignOut(install: string, key: string | null, now = Date.now()): boolean {
    const home = this.home(install);
    if (!home || this.retired(install)) return false;
    const code = key === null ? undefined : this.sql.exec("SELECT code FROM accounts WHERE id = ? AND code_install = ? AND revoked_at IS NULL", home, install).toArray()[0]?.code as string | undefined;
    this.sql.exec("INSERT INTO sign_outs (install, home, rearm_code, rearm_key, at) VALUES (?, ?, ?, ?, ?)", install, home, code ?? null, code ? key : null, now);
    return true;
  }

  /** jarvis-keys refused to revoke the token, so the install stays signed in. */
  abandonSignOut(install: string): void {
    this.sql.exec("DELETE FROM sign_outs WHERE install = ? AND left_home = 0", install);
  }

  /** A sign-out that hasn't finished: the home it's leaving. */
  signingOut(install: string): { home: string } | null {
    const row = this.sql.exec("SELECT home FROM sign_outs WHERE install = ? AND finished_at IS NULL", install).toArray()[0];
    return row ? { home: String(row.home) } : null;
  }

  /** Whether an install signed itself out or is signing out: it's never bound again. */
  retired(install: string): boolean {
    return this.sql.exec("SELECT 1 FROM sign_outs WHERE install = ?", install).toArray().length > 0;
  }

  /** Every install whose sign-out hasn't finished. */
  signOuts(): string[] {
    return this.sql.exec("SELECT install FROM sign_outs WHERE finished_at IS NULL ORDER BY at").toArray().map((row) => row.install as string);
  }

  /**
   * Takes a revoked sign-out's install out of its home, once, with its unused re-link code: no other device's binding
   * changes. When the invite it kept is still the account's and still spent on it, that invite may be redeemed again
   * for SIGN_OUT_REARM_MS, only with a fresh proof by the same device key, so this Mac signs back in with a new token
   * and the code works on no other device.
   */
  leave(install: string, now = Date.now()): void {
    const row = this.sql.exec("SELECT home, rearm_code, rearm_key FROM sign_outs WHERE install = ? AND left_home = 0", install).toArray()[0];
    if (!row) return;
    const home = String(row.home);
    this.sql.exec("DELETE FROM homes WHERE install = ? AND home = ?", install, home);
    this.sql.exec("DELETE FROM relinks WHERE install = ? AND moved_to IS NULL", install);
    const code = row.rearm_code as string | null;
    const current = code !== null && this.sql.exec("SELECT 1 FROM accounts WHERE id = ? AND code = ? AND code_install = ? AND revoked_at IS NULL", home, code, install).toArray().length > 0;
    if (current) this.sql.exec("INSERT OR REPLACE INTO sign_out_rearms (account, code, key, expires) VALUES (?, ?, ?, ?)", home, code, String(row.rearm_key), now + SIGN_OUT_REARM_MS);
    this.sql.exec("UPDATE sign_outs SET left_home = 1, rearm_code = NULL, rearm_key = NULL WHERE install = ?", install);
    this.purgeRearms(now);
  }

  /** Drops re-arms that lapsed or whose invite the account no longer has. */
  private purgeRearms(now: number): void {
    this.sql.exec("DELETE FROM sign_out_rearms WHERE expires < ? OR NOT EXISTS (SELECT 1 FROM accounts WHERE accounts.id = sign_out_rearms.account AND accounts.code = sign_out_rearms.code AND accounts.revoked_at IS NULL)", now);
  }

  /** A sign-out finished: its home has closed the install's sockets. The install stays retired. */
  signedOut(install: string, now = Date.now()): void {
    this.sql.exec("UPDATE sign_outs SET finished_at = ? WHERE install = ?", now, install);
  }

  /** Whether an account's spent invite `code` may be redeemed again with a proof by `key` (leave). */
  private rearmed(account: string, code: string, key: string | undefined, now: number): boolean {
    return key !== undefined && this.sql.exec("SELECT 1 FROM sign_out_rearms WHERE account = ? AND code = ? AND key = ? AND expires >= ?", account, code, key, now).toArray().length > 0;
  }

  /** Whether an install ever signed in to an account. */
  everSignedIn(install: string): boolean {
    return this.sql.exec("SELECT 1 FROM sign_ins WHERE install = ?", install).toArray().length > 0;
  }

  /** Every install that ever signed in to an account, by its token's SHA-256. */
  signIns(account: string): string[] {
    return this.sql.exec("SELECT install FROM sign_ins WHERE account = ? ORDER BY install", account).toArray().map((row) => row.install as string);
  }

  /** The installs that once signed in to an account and are now in no home: the account's, to take its grant from, and nobody else's. */
  strays(account: string): string[] {
    return this.sql.exec("SELECT s.install FROM sign_ins s LEFT JOIN homes h ON h.install = s.install WHERE s.account = ? AND h.install IS NULL ORDER BY s.install", account).toArray()
      .map((row) => row.install as string);
  }

  /** A one-time code that signs one install in to the owner's home, good for OWNER_CODE_MS and shown only now. */
  async ownerCode(now = Date.now()): Promise<{ code: string; expires: number }> {
    const plain = newCode();
    const expires = now + OWNER_CODE_MS;
    this.sql.exec("DELETE FROM owner_codes WHERE expires < ?", now);
    this.sql.exec("INSERT INTO owner_codes (code, expires) VALUES (?, ?)", await sha256(plain), expires);
    return { code: shown(plain), expires };
  }

  /** A new account and its single-use invite code, which is shown only now. */
  async invite(input: { name?: string }, now = Date.now()): Promise<{ code: string; account: Account }> {
    const plain = newCode();
    const id = `acct_${[...random(10)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    const name = input.name?.trim() || undefined;
    this.sql.exec("INSERT INTO accounts (id, name, code, uses, at, code_install) VALUES (?, ?, ?, 1, ?, NULL)", id, name ?? null, await sha256(plain), now);
    return { code: shown(plain), account: { id, ...(name ? { name } : {}) } };
  }

  inviteReceipt(id: string): InviteReceipt | null {
    const row = this.sql.exec("SELECT invite_generation, invite_receipt_hash FROM accounts WHERE id = ? AND revoked_at IS NULL", id).toArray()[0];
    return row ? { generation: Number(row.invite_generation), hash: (row.invite_receipt_hash as string | null) ?? null } : null;
  }

  private inviteDemotions(home: string): string[] {
    return this.sql.exec("SELECT install FROM invite_demotions WHERE home = ?", home).toArray().map((row) => String(row.install));
  }

  finishInviteDemotion(home: string, install: string): void {
    this.sql.exec("DELETE FROM invite_demotions WHERE home = ? AND install = ?", home, install);
  }

  async repairInviteDemotions(repair: (home: string, installs: string[]) => Promise<void>): Promise<boolean> {
    const homes = this.sql.exec("SELECT DISTINCT home FROM invite_demotions").toArray();
    for (const row of homes) {
      const home = String(row.home);
      if (this.replacingInvites.has(home)) continue;
      this.replacingInvites.add(home);
      try { await repair(home, this.inviteDemotions(home)); }
      finally { this.replacingInvites.delete(home); }
    }
    return this.sql.exec("SELECT 1 FROM invite_demotions LIMIT 1").toArray().length > 0;
  }

  inviteReplacing(home: string): boolean {
    return this.replacingInvites.has(home);
  }

  reissue(id: string): Promise<{ code: string; account: Account } | null>;
  reissue(id: string, checks: InviteReplacementChecks): Promise<InviteReplacement>;
  async reissue(id: string, checks?: InviteReplacementChecks): Promise<InviteReplacement | { code: string; account: Account } | null> {
    const receipt = this.inviteReceipt(id);
    if (!receipt) return checks ? { error: "not_found" } : null;
    const expected = checks?.expected;
    if (expected !== undefined && expected !== receipt.generation) return { error: "stale_generation", receipt };
    if (this.replacingInvites.has(id)) return checks ? { error: "replacement_pending" } : null;
    this.replacingInvites.add(id);
    try {
      if (checks) {
        const earlier = this.inviteDemotions(id);
        if (earlier.length) {
          await checks.repair(earlier);
          if (this.inviteDemotions(id).length) return { error: "keys_unavailable" };
        }
      }
      const plain = newCode();
      const [code, hash] = await Promise.all([sha256(plain), sha256(crypto.randomUUID() + crypto.randomUUID())]);
      if (!this.inviteReceipt(id)) return checks ? { error: "not_found" } : null;
      if (checks?.fence && !(await checks.fence())) return { error: "keys_unavailable" };
      if (!this.inviteReceipt(id)) return checks ? { error: "not_found" } : null;
      const holders = checks ? this.installs(id).map((row) => row.install) : [];
      if (checks) {
        for (const install of holders) this.sql.exec("INSERT INTO invite_demotions (home, install) VALUES (?, ?)", id, install);
        if (holders.length) {
          try { await checks.schedule?.(); }
          catch {
            for (const install of holders) this.finishInviteDemotion(id, install);
            return { error: "keys_unavailable" };
          }
        }
        if (!(await checks.demote(holders))) return { error: "keys_unavailable" };
      }
      if (checks) {
        const current = this.installs(id);
        const held = new Set(holders);
        if (current.length !== holders.length || current.some((row) => !held.has(row.install))) return { error: "membership_changed" };
      }
      const row = this.sql.exec(`UPDATE accounts SET code = ?, code_install = NULL, invite_generation = invite_generation + 1,
        invite_receipt_hash = ? WHERE id = ? AND revoked_at IS NULL AND invite_generation = ? RETURNING name`,
        code, hash, id, receipt.generation).toArray()[0];
      if (!row) return checks ? { error: "not_found" } : null;
      this.sql.exec("DELETE FROM sign_out_rearms WHERE account = ?", id);
      const issued = { code: shown(plain), account: { id, ...(row.name ? { name: row.name as string } : {}) } };
      if (!checks) return issued;
      for (const install of holders) {
        this.unbind(install);
        this.finishInviteDemotion(id, install);
      }
      await checks.cleanup(holders);
      return { ...issued, signedOut: holders.length, receipt: { generation: receipt.generation + 1, hash } };
    } finally {
      try {
        const pending = checks ? this.inviteDemotions(id) : [];
        if (pending.length) await checks!.repair(pending);
      } finally { this.replacingInvites.delete(id); }
    }
  }

  /**
   * Signs `install` in to the account whose code this is, and its other Macs out. A code is spent by the first install
   * that redeems it; that install redeeming it again changes nothing. Wrong codes are limited per install and for
   * every install together, since installs are free. `claim` runs in the same synchronous step that spends the code, just
   * before it does (D-03): the redeem registers the device's key there, and false refuses without spending anything.
   * `key` is the device key this redeem proved, which lets a Mac that signed itself out spend its invite again (signOut).
   */
  async redeem(install: string, code: string, now = Date.now(), claim: () => boolean = () => true, key?: string): Promise<Redeemed> {
    const plain = normalizeCode(code);
    const hash = plain ? await sha256(plain) : undefined;
    const blocked = this.relinkRefusal(install);
    if (blocked) return blocked;
    if (this.retired(install)) return { status: 410, error: "used_up" };
    const hour = Math.floor(now / HOUR);
    if (this.redeemReset(install, now) !== undefined) return { status: 429, error: "rate_limited" };
    const owner = hash ? this.sql.exec("SELECT expires, install FROM owner_codes WHERE code = ?", hash).toArray()[0] : undefined;
    if (owner) {
      const bound = this.home(install);
      if (owner.install === install && bound === OWNER) return { account: { id: OWNER } };
      if (owner.install !== null || Number(owner.expires) < now) return { status: 410, error: "used_up" };
      if (bound && !bound.startsWith("install:")) return { status: 409, error: "already_bound" };
      if (!claim()) return { status: 401, error: "device_proof_invalid" };
      this.sql.exec("UPDATE owner_codes SET install = ? WHERE code = ?", install, hash!);
      this.sql.exec("INSERT OR REPLACE INTO homes (install, home, at) VALUES (?, ?, ?)", install, OWNER, now);
      this.rememberBinding(install);
      console.log(JSON.stringify({ event: "owner_bound", install: install.slice(0, 12) }));
      return { account: { id: OWNER } };
    }
    const row = hash ? this.sql.exec("SELECT id, name, revoked_at, code_install FROM accounts WHERE code = ?", hash).toArray()[0] : undefined;
    if (!row) {
      this.sql.exec("DELETE FROM redeem_tries WHERE hour < ?", hour);
      for (const key of [install, ALL]) {
        this.sql.exec("INSERT INTO redeem_tries (install, hour, count) VALUES (?, ?, 1) ON CONFLICT (install, hour) DO UPDATE SET count = count + 1", key, hour);
      }
      return this.redeemTries(ALL, now) > ALL_TRIES_PER_HOUR ? { status: 429, error: "rate_limited" } : { status: 400, error: "invalid" };
    }
    const account = { id: row.id as string, ...(row.name ? { name: row.name as string } : {}) };
    const rearmed = row.code_install !== null && row.code_install !== install && this.rearmed(account.id, hash!, key, now);
    if (row.revoked_at !== null || (row.code_install !== null && row.code_install !== install && !rearmed)) return { status: 410, error: "used_up" };
    const bound = this.home(install);
    if (bound === account.id && row.code_install === install) return { account };
    if (bound && bound !== account.id && !bound.startsWith("install:")) return { status: 409, error: "already_bound" };
    if (!claim()) return { status: 401, error: "device_proof_invalid" };
    this.sql.exec("UPDATE accounts SET code_install = ? WHERE id = ?", install, account.id);
    this.sql.exec("DELETE FROM sign_out_rearms WHERE account = ?", account.id);
    if (!rearmed) this.sql.exec("DELETE FROM homes WHERE home = ?", account.id);
    this.sql.exec("INSERT OR REPLACE INTO homes (install, home, at) VALUES (?, ?, ?)", install, account.id, now);
    this.rememberBinding(install);
    this.sql.exec("INSERT OR IGNORE INTO sign_ins (account, install) VALUES (?, ?)", account.id, install);
    return { account };
  }

  /**
   * A one-time re-link code for a keyless install that's signed in (K-02, JARA-116 (C)): good for RELINK_MS, bound to
   * the install, its home and the Secure Enclave key its socket proved, so only a new token proving that same key on this
   * Mac can redeem it. A new code replaces one that wasn't used; an install that already moved gets none. Each request
   * counts against the install's redeem tries.
   */
  async relinkCode(install: string, key: string, now = Date.now()): Promise<{ code: string; expires_at: number } | { error: "no_account" | "already_relinked" | "rate_limited" | "too_recent" | "pending" }> {
    if (this.movedAt(install) !== null) {
      console.log(JSON.stringify({ event: "relink_already_moved", install: install.slice(0, 12) }));
      return { error: "already_relinked" };
    }
    const home = this.home(install);
    if (!home || (home !== OWNER && !this.account(install)) || this.retired(install)) return { error: "no_account" };
    const bound = this.sql.exec("SELECT at FROM homes WHERE install = ?", install).toArray()[0];
    if (!bound || Number(bound.at) + RELINK_MIN_AGE_MS > now) return { error: "too_recent" };
    const hour = Math.floor(now / HOUR);
    if (Number(this.sql.exec("SELECT count FROM redeem_tries WHERE install = ? AND hour = ?", install, hour).toArray()[0]?.count ?? 0) >= TRIES_PER_HOUR) return { error: "rate_limited" };
    this.sql.exec("INSERT INTO redeem_tries (install, hour, count) VALUES (?, ?, 1) ON CONFLICT (install, hour) DO UPDATE SET count = count + 1", install, hour);
    const plain = newCode();
    const code = await sha256(plain);
    if (this.home(install) !== home || this.movedAt(install) !== null) return { error: "no_account" };
    const issued = this.sql.exec("INSERT INTO relinks (install, home, key, code, expires) VALUES (?, ?, ?, ?, ?) ON CONFLICT (install) DO UPDATE SET home = excluded.home, key = excluded.key, code = excluded.code, expires = excluded.expires WHERE relinks.expires < ? AND relinks.moved_to IS NULL RETURNING install", install, home, key, code, now + RELINK_MS, now).toArray();
    if (!issued.length) return { error: "pending" };
    console.log(JSON.stringify({ event: "relink_code", install: install.slice(0, 12) }));
    return { code: shown(plain), expires_at: now + RELINK_MS };
  }

  /** The re-link a code is for, if it's one: the old install, its home and the key it must be redeemed with. */
  async relinking(code: string): Promise<Relinking | null> {
    const plain = normalizeCode(code);
    return plain ? this.relinkByHash(await sha256(plain)) : null;
  }

  relinkByHash(hash: string): Relinking | null {
    const row = this.sql.exec("SELECT install, home, key, expires, moved_to, finished_at FROM relinks WHERE code = ?", hash).toArray()[0];
    return row ? { hash, install: String(row.install), home: String(row.home), key: String(row.key), expires: Number(row.expires), movedTo: (row.moved_to as string | null) ?? null, finished: row.finished_at !== null } : null;
  }

  /**
   * Moves a re-link's home from the old install to `install`, the new token on the same Mac: its kind and name, its
   * account's Mac and sign-in go with it. Claims its device key only after validating both bindings.
   */
  relink(old: string, install: string, claim: () => boolean, now = Date.now()): "moved" | "used_up" | "device_proof_invalid" {
    const row = this.sql.exec("SELECT home, expires, moved_to FROM relinks WHERE install = ?", old).toArray()[0];
    if (!row || row.moved_to !== null) return "used_up";
    const home = String(row.home);
    const device = this.sql.exec("SELECT at, kind, name FROM homes WHERE install = ? AND home = ?", old, home).toArray()[0];
    if (Number(row.expires) < now || device?.kind !== "mac" || Number(device.at) + RELINK_MIN_AGE_MS > now ||
        this.account(old)?.id !== home || this.home(install) || this.relinkRefusal(install) || this.retired(old) || this.retired(install) ||
        this.ownerGrants.has(old) || this.ownerGrants.has(install)) return "used_up";
    if (!claim()) return "device_proof_invalid";
    this.sql.exec("DELETE FROM homes WHERE install = ?", old);
    this.sql.exec("INSERT INTO homes (install, home, at, kind, name) VALUES (?, ?, ?, ?, ?)", install, home, now, device.kind, device.name as string | null);
    this.rememberBinding(install);
    if (home !== OWNER) {
      this.sql.exec("UPDATE accounts SET code_install = ? WHERE id = ? AND code_install = ?", install, home, old);
      this.sql.exec("INSERT OR IGNORE INTO sign_ins (account, install) VALUES (?, ?)", home, install);
    }
    this.sql.exec("UPDATE relinks SET moved_to = ?, at = ? WHERE install = ?", install, now, old);
    console.log(JSON.stringify({ event: "relinked", from: old.slice(0, 12), to: install.slice(0, 12), owner: home === OWNER }));
    return "moved";
  }

  /** Whether an install re-linked to a new token, so it was signed out on purpose. */
  movedAt(install: string): number | null {
    const row = this.sql.exec("SELECT at FROM relinks WHERE install = ? AND moved_to IS NOT NULL", install).toArray()[0];
    return row ? Number(row.at) : null;
  }

  pendingRelink(install: string): boolean {
    return this.sql.exec("SELECT 1 FROM relinks WHERE moved_to = ? AND finished_at IS NULL", install).toArray().length > 0;
  }

  relinkRefusal(install: string): RelinkRefusal | null {
    if (this.movedAt(install) !== null) return { status: 410, error: "used_up" };
    return this.pendingRelink(install) ? { status: 503, error: "unavailable" } : null;
  }

  ownerGrantPending(install: string): boolean {
    return this.ownerGrants.has(install);
  }

  async withOwnerGrant<T>(install: string, grant: () => Promise<T>): Promise<T | null> {
    if (this.ownerGrants.has(install)) return null;
    this.ownerGrants.add(install);
    try {
      return await grant();
    } finally {
      this.ownerGrants.delete(install);
    }
  }

  finishRelink(install: string): boolean {
    return this.sql.exec("UPDATE relinks SET finished_at = ? WHERE moved_to = ? AND finished_at IS NULL RETURNING install", Date.now(), install).toArray().length > 0;
  }

  /** The newest 50 completed re-links from the last 30 days, optionally scoped to one home. */
  relinks(home?: string, now = Date.now()): { from: string; to: string; home: string; at: number }[] {
    return this.sql.exec(`SELECT install, moved_to, home, at FROM relinks WHERE finished_at >= ?${home ? " AND home = ?" : ""} ORDER BY finished_at DESC, install LIMIT 50`, now - 30 * 24 * HOUR, ...(home ? [home] : [])).toArray()
      .map((row) => ({ from: String(row.install), to: String(row.moved_to), home: String(row.home), at: Number(row.at) }));
  }

  /** The account an install is signed in to: the owner's, or an invited person's that isn't revoked. */
  account(install: string): Account | null {
    const home = this.home(install);
    if (home === OWNER) return { id: OWNER };
    if (!home || !ACCOUNT.test(home)) return null;
    const row = this.sql.exec("SELECT id, name FROM accounts WHERE id = ? AND revoked_at IS NULL", home).toArray()[0];
    return row ? { id: row.id as string, ...(row.name ? { name: row.name as string } : {}) } : null;
  }

  /** Whether `id` is an account that was revoked. */
  revoked(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM accounts WHERE id = ? AND revoked_at IS NOT NULL", id).toArray().length > 0;
  }

  accountRevocation(install: string): { pending: boolean; generation: number } {
    const row = this.sql.exec("SELECT MAX(pending) AS pending, SUM(generation) AS generation FROM account_revoke_intents WHERE install = ?", install).toArray()[0];
    return { pending: row?.pending === 1, generation: Number(row?.generation ?? 0) };
  }

  finishAccountRevocation(home: string, install: string, generation: number): void {
    this.sql.exec("UPDATE account_revoke_intents SET pending = 0 WHERE install = ? AND home = ? AND generation = ?", install, home, generation);
  }

  /** Turns the account's code off and signs out its installs, returning the gateway revocations that must settle. */
  revoke(id: string, now = Date.now(), activating: string[] = []): Map<string, number> | null {
    if (!this.sql.exec("SELECT id FROM accounts WHERE id = ?", id).toArray().length) return null;
    const intents = this.sql.exec(`INSERT INTO account_revoke_intents (install, home, generation, pending)
      SELECT s.install, s.account, 1, 1 FROM sign_ins s LEFT JOIN homes h ON h.install = s.install
      WHERE s.account = ? AND (h.home = s.account OR h.install IS NULL)
      ON CONFLICT (install, home) DO UPDATE SET generation = generation + 1, pending = 1 RETURNING install, generation`, id).toArray();
    this.sql.exec("UPDATE accounts SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", now, id);
    this.sql.exec("DELETE FROM homes WHERE home = ?", id);
    this.sql.exec("DELETE FROM sign_out_rearms WHERE account = ?", id);
    const all = new Map(intents.map((row) => [String(row.install), Number(row.generation)]));
    for (const install of activating) {
      if (all.has(install)) continue;
      const row = this.sql.exec(`INSERT INTO account_revoke_intents (install, home, generation, pending) VALUES (?, ?, 1, 1)
        ON CONFLICT (install, home) DO UPDATE SET generation = generation + 1, pending = 1 RETURNING generation`, install, id).toArray()[0];
      all.set(install, Number(row.generation));
    }
    return all;
  }

  /** Every account for the owner, newest first, without codes: whether its current code has been redeemed (`used` of `uses`, 1). */
  list(): { id: string; name?: string; uses: number; used: number; signedIn: boolean; revoked: boolean; at: number }[] {
    return this.sql.exec(
      "SELECT a.id, a.name, a.revoked_at, a.at, a.code_install IS NOT NULL AS used, EXISTS (SELECT 1 FROM homes h WHERE h.home = a.id) AS signed_in FROM accounts a ORDER BY a.at DESC, a.id").toArray()
      .map((row) => ({
        id: row.id as string, ...(row.name ? { name: row.name as string } : {}),
        uses: 1, used: Number(row.used), signedIn: Boolean(row.signed_in), revoked: row.revoked_at !== null, at: Number(row.at),
      }));
  }
}
