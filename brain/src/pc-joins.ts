import type { Accounts } from "./accounts.ts";
import { fingerprint } from "./approval-keys.ts";
import type { DeviceKeys } from "./device-keys.ts";
import { sha256, type PCJoinActivation, type PCJoinGrant } from "./homes.ts";
import type { JoinAsk } from "./links.ts";
import type { Sql } from "./memory.ts";

const CODE = /^PC-([23456789ABCDEFGHJKMNPQRSTVWXYZ]{4})-([23456789ABCDEFGHJKMNPQRSTVWXYZ]{4})$/;
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const WINDOW = 10 * 60_000;
const RETAIN = 24 * 60 * 60_000;
const MAX_MISSES = 5;
const IP_MISSES = 20;
export const PC_JOIN_ID = /^pcj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PC_JOIN_OP = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type JoinState = "pending" | "approved" | "committing" | "bound" | "denied" | "cancelled" | "expired" | "revoked";
export type PCJoinTicket = {
  id: string; code_hash: string; prefix: string; home: string; issuer: string; issuer_key: string;
  expires: number; state: "open" | JoinState; applicant: string | null; applicant_key: string | null;
  key_hash: string | null; op: string | null; misses: number; authorization: string | null; closing: "expired" | "revoked" | null; finalizing: number;
};

export class PCJoins {
  constructor(private readonly sql: Sql, private readonly accounts: Accounts, private readonly devices: DeviceKeys) {
    sql.exec(`CREATE TABLE IF NOT EXISTS pc_join_tickets (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, home TEXT NOT NULL, issuer TEXT NOT NULL,
      issuer_key TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL, applicant TEXT, applicant_key TEXT,
      key_hash TEXT, op TEXT, misses INTEGER NOT NULL DEFAULT 0, authorization TEXT, closing TEXT, finalizing INTEGER NOT NULL DEFAULT 0, UNIQUE (applicant, op)
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS pc_join_ip_misses (ip TEXT PRIMARY KEY, until_at INTEGER NOT NULL, count INTEGER NOT NULL)");
  }

  private readonly active = new Set<string>();
  private readonly changingInstalls = new Set<string>();
  private readonly revokingHomes = new Set<string>();

  private rows(query: string, ...args: (string | number)[]): PCJoinTicket[] {
    return this.sql.exec(query, ...args).toArray() as unknown as PCJoinTicket[];
  }

  applicantRetired(install: string): boolean {
    return this.accounts.retired(install) || this.accounts.movedAt(install) !== null || this.accounts.accountRevocation(install).generation > 0;
  }

  eligible(install: string): boolean {
    return !this.applicantRetired(install) && !this.accounts.ownerGrantPending(install) && !this.accounts.hasBound(install)
      && !this.accounts.relinkRefusal(install) && this.devices.key(install) === null;
  }

  homeRevoked(home: string): boolean {
    return this.accounts.revoked(home);
  }

  issuerChanging(issuer: string, home: string): boolean {
    return this.accounts.deviceRemovalPending(issuer) || this.changingInstalls.has(issuer)
      || this.revokingHomes.has(home) || this.accounts.inviteReplacing(home);
  }

  bindingChanging(ticket: PCJoinTicket): boolean {
    return this.revokingHomes.has(ticket.home) || (!!ticket.applicant && this.accounts.deviceRemovalPending(ticket.applicant));
  }

  async duringChange<T>(scope: "install" | "home", key: string, change: () => Promise<T>): Promise<T | undefined> {
    const changing = scope === "install" ? this.changingInstalls : this.revokingHomes;
    if (changing.has(key)) return undefined;
    changing.add(key);
    try { return await change(); }
    finally { changing.delete(key); }
  }

  issuerLive(ticket: Pick<PCJoinTicket, "issuer" | "issuer_key" | "home">): boolean {
    return this.accounts.account(ticket.issuer)?.id === ticket.home && !this.accounts.retired(ticket.issuer)
      && !this.accounts.relinkRefusal(ticket.issuer) && !this.accounts.accountRevocation(ticket.issuer).pending
      && this.devices.key(ticket.issuer) === ticket.issuer_key;
  }

  async mint(issuer: string, proven: string, home: string): Promise<{ code: string; expires_at: number } | { error: string }> {
    const account = this.accounts.account(issuer);
    const key = this.devices.key(issuer);
    if (this.issuerChanging(issuer, home) || !account || account.id !== home || !key || key !== proven || !this.issuerLive({ issuer, issuer_key: key, home: account.id })) return { error: "not_allowed" };
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const plain = [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
    const code = "PC-" + plain.slice(0, 4) + "-" + plain.slice(4);
    const [digest, prefix] = await Promise.all([sha256(code), sha256(plain.slice(0, 3))]);
    const now = Date.now();
    if (this.issuerChanging(issuer, home) || !this.issuerLive({ issuer, issuer_key: key, home: account.id })) return { error: "not_allowed" };
    this.sql.exec("DELETE FROM pc_join_tickets WHERE expires < ? AND (state <> 'committing' OR authorization IS NULL)", now - RETAIN);
    const busy = this.rows("SELECT * FROM pc_join_tickets WHERE issuer = ? AND ((state = 'committing' AND authorization IS NOT NULL) OR (expires > ? AND state IN ('open', 'pending', 'approved', 'committing')))", issuer, now);
    if (busy.length) return { error: "join_pending" };
    if (this.rows("SELECT * FROM pc_join_tickets WHERE prefix = ? AND expires > ?", prefix, now).length) return { error: "unavailable" };
    const expires_at = now + WINDOW;
    const inserted = this.sql.exec("INSERT OR IGNORE INTO pc_join_tickets (id, code_hash, prefix, home, issuer, issuer_key, expires, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'open') RETURNING id",
      "pcj_" + crypto.randomUUID(), digest, prefix, account.id, issuer, key, expires_at).toArray();
    return inserted.length ? { code, expires_at } : { error: "unavailable" };
  }

  async claim(install: string, key: string, op: string, supplied: string, ip: string, authorize: (issuer: string) => Promise<boolean>): Promise<{ ticket: PCJoinTicket; ask?: JoinAsk } | { error: string }> {
    const code = supplied.trim().toUpperCase();
    const parts = CODE.exec(code);
    const nowBefore = Date.now();
    this.sql.exec("DELETE FROM pc_join_ip_misses WHERE until_at <= ?", nowBefore);
    const [digest, prefix, keyHash] = await Promise.all([sha256(code), parts ? sha256(parts[1].slice(0, 3)) : null, sha256(key)]);
    const now = Date.now();
    const prior = this.rows("SELECT * FROM pc_join_tickets WHERE applicant = ? AND op = ?", install, op)[0];
    if (prior) return prior.applicant_key === key && prior.code_hash === digest ? { ticket: prior } : { error: "invalid_join" };
    if (!this.eligible(install)) return { error: "not_allowed" };
    if (Number(this.sql.exec("SELECT count FROM pc_join_ip_misses WHERE ip = ? AND until_at > ?", ip, now).toArray()[0]?.count ?? 0) >= IP_MISSES) return { error: "rate_limited" };
    const ticket = prefix ? this.rows("SELECT * FROM pc_join_tickets WHERE prefix = ? AND expires > ? ORDER BY expires DESC LIMIT 1", prefix, now)[0] : undefined;
    if (!ticket || ticket.code_hash !== digest || ticket.state !== "open" || ticket.misses >= MAX_MISSES || !this.issuerLive(ticket)) {
      this.sql.exec(`INSERT INTO pc_join_ip_misses (ip, until_at, count) VALUES (?, ?, 1)
        ON CONFLICT (ip) DO UPDATE SET count = CASE WHEN until_at <= ? THEN 1 ELSE count + 1 END,
        until_at = CASE WHEN until_at <= ? THEN excluded.until_at ELSE until_at END`, ip, now + WINDOW, now, now);
      if (ticket?.state === "open" && ticket.code_hash !== digest && ticket.misses < MAX_MISSES) {
        this.sql.exec("UPDATE pc_join_tickets SET misses = misses + 1 WHERE id = ?", ticket.id);
      }
      return { error: "invalid_join" };
    }
    if (this.issuerChanging(ticket.issuer, ticket.home) || !(await authorize(ticket.issuer))) return { error: "unavailable" };
    const current = this.get(ticket.id);
    const checkedAt = Date.now();
    const repeated = this.rows("SELECT * FROM pc_join_tickets WHERE applicant = ? AND op = ?", install, op)[0];
    if (repeated) return repeated.applicant_key === key && repeated.code_hash === digest ? { ticket: repeated } : { error: "invalid_join" };
    if (!current || current.state !== "open" || current.expires <= checkedAt || current.misses >= MAX_MISSES || !this.issuerLive(current) || this.issuerChanging(current.issuer, current.home) || !this.eligible(install)) {
      return { error: "invalid_join" };
    }
    if (Number(this.sql.exec("SELECT count FROM pc_join_ip_misses WHERE ip = ? AND until_at > ?", ip, checkedAt).toArray()[0]?.count ?? 0) >= IP_MISSES) return { error: "rate_limited" };
    if (this.rows("SELECT * FROM pc_join_tickets WHERE applicant = ? AND ((state = 'committing' AND authorization IS NOT NULL) OR (expires > ? AND state IN ('pending', 'approved', 'committing')))", install, checkedAt).length) return { error: "join_pending" };
    this.sql.exec("UPDATE pc_join_tickets SET state = 'pending', applicant = ?, applicant_key = ?, key_hash = ?, op = ? WHERE id = ?", install, key, keyHash, op, ticket.id);
    const claimed = { ...ticket, state: "pending" as const, applicant: install, applicant_key: key, key_hash: keyHash, op };
    return { ticket: claimed, ask: this.ask(claimed) };
  }

  async replay(install: string, key: string, op: string, code: string): Promise<PCJoinTicket | "invalid" | undefined> {
    const prior = this.rows("SELECT * FROM pc_join_tickets WHERE applicant = ? AND op = ?", install, op)[0];
    if (!prior) return undefined;
    if (key !== prior.applicant_key || (await sha256(code.trim().toUpperCase())) !== prior.code_hash) return "invalid";
    return this.get(prior.id);
  }

  get(id: string): PCJoinTicket | undefined {
    return this.rows("SELECT * FROM pc_join_tickets WHERE id = ?", id)[0];
  }

  state(ticket: PCJoinTicket, now = Date.now()): JoinState {
    if (ticket.state === "open") return "expired";
    if (["denied", "cancelled", "expired", "revoked", "bound"].includes(ticket.state)) return ticket.state;
    if (ticket.state === "committing" && ticket.authorization) return "committing";
    if (ticket.expires <= now) return "expired";
    return this.issuerLive(ticket) ? ticket.state : "revoked";
  }

  change(id: string, from: JoinState, to: JoinState): boolean {
    return this.sql.exec("UPDATE pc_join_tickets SET state = ? WHERE id = ? AND state = ? RETURNING id", to, id, from).toArray().length > 0;
  }

  ask(ticket: PCJoinTicket): JoinAsk {
    return { link: ticket.id, by: ticket.issuer, home: ticket.home, install: ticket.applicant!, kind: "windows",
      name: "Windows PC", fingerprint: fingerprint(ticket.key_hash!), expires: ticket.expires };
  }

  asks(issuer: string, key: string): JoinAsk[] {
    return this.rows("SELECT * FROM pc_join_tickets WHERE issuer = ? AND state = 'pending' AND expires > ?", issuer, Date.now())
      .filter((ticket) => ticket.issuer_key === key && !this.issuerChanging(issuer, ticket.home) && this.issuerLive(ticket)).map((ticket) => this.ask(ticket));
  }

  decide(ticket: PCJoinTicket, issuer: string, shown: string, allow: boolean): JoinState | null {
    if (ticket.issuer !== issuer || this.issuerChanging(issuer, ticket.home) || !ticket.key_hash || fingerprint(ticket.key_hash) !== shown || this.state(ticket) !== "pending") return null;
    const next = allow ? "approved" : "denied";
    return this.change(ticket.id, "pending", next) ? next : null;
  }

  startCommit(ticket: PCJoinTicket): boolean {
    return !!ticket.applicant && this.state(ticket) === "approved" && this.eligible(ticket.applicant)
      && !this.issuerChanging(ticket.issuer, ticket.home) && this.change(ticket.id, "approved", "committing");
  }

  authorize(ticket: PCJoinTicket, grant: PCJoinGrant): PCJoinActivation | null {
    const { applicant } = ticket;
    if (!applicant || this.changingInstalls.has(applicant) || !this.eligible(applicant) || this.issuerChanging(ticket.issuer, ticket.home) || this.state(ticket) !== "committing") return null;
    const input = { join: ticket.id, applicant, issuer: ticket.issuer, home: ticket.home, expires: ticket.expires, grant };
    const authorized = this.sql.exec("UPDATE pc_join_tickets SET authorization = ? WHERE id = ? AND state = 'committing' AND authorization IS NULL RETURNING id",
      JSON.stringify(input), ticket.id).toArray().length > 0;
    return authorized ? input : null;
  }

  authorization(ticket: PCJoinTicket): PCJoinActivation | null {
    return ticket.authorization ? JSON.parse(ticket.authorization) as PCJoinActivation : null;
  }

  startClosing(id: string, reason: "expired" | "revoked"): "expired" | "revoked" | null {
    const ticket = this.get(id);
    if (ticket?.state !== "committing" || !ticket.authorization) return null;
    if (ticket.closing) return ticket.closing;
    this.sql.exec("UPDATE pc_join_tickets SET closing = ? WHERE id = ?", reason, id);
    return reason;
  }

  private canBind(ticket: PCJoinTicket): boolean {
    return ticket.state === "committing" && !!ticket.authorization && !ticket.closing && !!ticket.applicant && !!ticket.applicant_key
      && !this.revokingHomes.has(ticket.home) && !this.accounts.revoked(ticket.home) && this.eligible(ticket.applicant);
  }

  prepareBinding(ticket: PCJoinTicket): boolean {
    if (!this.canBind(ticket)) return false;
    if (!ticket.finalizing) this.sql.exec("UPDATE pc_join_tickets SET finalizing = 1 WHERE id = ?", ticket.id);
    return true;
  }

  finish(ticket: PCJoinTicket): boolean {
    if (!ticket.finalizing || !this.canBind(ticket)) return false;
    const { applicant, applicant_key } = ticket;
    if (!this.devices.register(applicant!, applicant_key!)) return false;
    this.accounts.join(applicant!, ticket.home, "windows");
    return this.change(ticket.id, "committing", "bound");
  }

  ownsBinding(ticket: PCJoinTicket): boolean {
    return !!ticket.applicant && this.accounts.account(ticket.applicant)?.id === ticket.home
      && this.devices.key(ticket.applicant) === ticket.applicant_key && !this.accounts.retired(ticket.applicant)
      && !this.accounts.relinkRefusal(ticket.applicant) && !this.accounts.accountRevocation(ticket.applicant).pending;
  }

  async serialized<T>(id: string, operation: () => Promise<T>): Promise<T | null> {
    if (this.active.has(id)) return null;
    this.active.add(id);
    try { return await operation(); }
    finally { this.active.delete(id); }
  }

  pending(): PCJoinTicket[] {
    return this.rows("SELECT * FROM pc_join_tickets WHERE state = 'committing'");
  }

  committing(install: string): boolean {
    return this.rows("SELECT * FROM pc_join_tickets WHERE applicant = ? AND state = 'committing' AND (authorization IS NOT NULL OR expires > ?)", install, Date.now()).length > 0;
  }
}
