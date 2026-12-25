/**
 * His WHOOP connection (docs/whoop.md), in the owner's home, through the WHOOP developer app he made. It reads last
 * night's sleep and today's recovery when Home shows them and answers that one window. What it reads is never stored,
 * logged or given to a model; only the sealed sign-in is kept (github-api.ts Vault).
 */

import { secret, Vault } from "./github-api.ts";
import type { Sql } from "./memory.ts";
import {
  type Fetch, hashed, lastNight, recoveryFor, sleepsPath, WHOOP_AUTHORIZE, WHOOP_DATA, WHOOP_READS, WHOOP_SCOPE, WHOOP_TIMEOUT_MS, WHOOP_TOKEN,
  whoopCall, WhoopError, type WhoopRecovery, type WhoopReply, type WhoopSleep,
} from "./whoop-api.ts";

/** `unconfirmed`: Remy stopped using WHOOP, and WHOOP hasn't said the sign-in is over. */
export type WhoopState = "needs_setup" | "signed_out" | "connected" | "expired" | "unconfirmed";
/** `missing`: the Worker secrets that aren't set. `lost`: Remy has nothing left to end the sign-in with, so only he can, in WHOOP's app. */
export interface WhoopStatus { state: WhoopState; missing?: string[]; lost?: true }
export type WhoopReading = { state: "ok"; sleep: WhoopSleep; recovery: WhoopRecovery } | { state: "none" | "signed_out" } | { state: "unavailable"; retry_after?: number };
export type WhoopMessage =
  | { type: "whoop.status" | "whoop.connect" | "whoop.day"; id: string }
  /** `removed`: he says he ended it in WHOOP's app himself. */
  | { type: "whoop.disconnect"; id: string; removed?: unknown };
/** Where the browser goes next in a sign-in: on to WHOOP, or to a last word. */
export type WhoopStep = { cookie?: string } & ({ go: string } | { say: string; more?: string; again?: string; ok?: boolean });

export interface WhoopDeps {
  sql: Sql;
  /** The brain's own https address, which WHOOP sends the browser back to. */
  base: string;
  /** WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET, Worker secrets. The second also seals the sign-in. */
  id?: string;
  secret?: string;
  /** The connection changed: tell the windows. */
  changed(status: WhoopStatus): void;
  /** Something is waiting to be revoked, so the home's alarm has to come back. */
  schedule?(): void;
  fetch?: Fetch;
  now?(): number;
  timeout?: number;
}

interface Tokens { access: string; refresh: string }
interface GrantOpen {
  /** Changes at every sign-in, so a reply that belongs to an earlier one is never kept. */
  generation: string;
  expires: number;
  ended?: true;
  /** A renewal went out and its answer hasn't been kept: WHOOP may have spent the refresh token. */
  sent?: number;
  /** It ended without Remy learning whether WHOOP still counts it as signed in. */
  lost?: true;
}
interface Grant { sealed: string; open: GrantOpen }

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The link Remy opens and the sign-in it leads to. */
const LINK_MS = 10 * MINUTE;
const LINKS = 5;
/** Access lasts an hour and is renewed with this much left. */
const RENEW_MS = 5 * MINUTE;
/** How long after each try WHOOP is asked again to end a sign-in, and when Remy gives up on it. */
const RETRY_MS = [5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
const GIVE_UP_MS = 7 * 24 * HOUR;

/** A sign-in that isn't there, or ended. */
class SignedOut extends Error {
  override name = "SignedOut";
}

/** WHOOP turned down the renewal itself, not the app or the pace. */
const refusedToken = ({ status, data }: WhoopReply) => (status === 400 || status === 401) && typeof data?.error === "string" && !["invalid_client", "temporarily_unavailable", "server_error"].includes(data.error);
/** The one refusal that says the refresh token no longer works. */
const spentToken = ({ data }: WhoopReply) => data?.error === "invalid_grant";
const refusedApp = ({ data }: WhoopReply) => data?.error === "invalid_client";

function tokensIn({ status, data }: WhoopReply, now: number): { tokens: Tokens; expires: number; scope?: string } | undefined {
  const { access_token: access, refresh_token: refresh, expires_in, scope } = data ?? {};
  if (status !== 200 || typeof access !== "string" || !access || !(Number(expires_in) > 0)) return undefined;
  return { tokens: { access, refresh: typeof refresh === "string" ? refresh : "" }, expires: now + Number(expires_in) * 1000, ...(typeof scope === "string" ? { scope } : {}) };
}

export class Whoop {
  private readonly sql: Sql;
  private readonly vault: Vault;
  private readonly now: () => number;
  private refreshing?: Promise<string>;
  private sweeping?: Promise<void>;
  /** A code being traded: WHOOP may already count him as signed in. */
  private trading?: Promise<WhoopStep>;
  /** Changes when he disconnects, so a sign-in still on its way in is dropped. */
  private cancelled = 0;
  /** WHOOP asked for no more requests until then. */
  private busyUntil = 0;

  constructor(private readonly deps: WhoopDeps) {
    this.sql = deps.sql;
    this.now = deps.now ?? (() => Date.now());
    this.vault = new Vault(deps.secret, "remy-whoop-v1", "WHOOP_CLIENT_SECRET");
    this.sql.exec("CREATE TABLE IF NOT EXISTS whoop_grant (one INTEGER PRIMARY KEY CHECK (one = 1), sealed TEXT NOT NULL, open TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS whoop_flows (id TEXT PRIMARY KEY, step TEXT NOT NULL, browser TEXT, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS whoop_revoke (id TEXT PRIMARY KEY, sealed TEXT NOT NULL, expires INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, lost INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL, next INTEGER NOT NULL)");
  }

  // What the connection is

  /** The Worker secrets that aren't set. A client secret too short to seal with isn't WHOOP's. */
  private missing(): string[] {
    return [...(this.deps.id?.trim() ? [] : ["WHOOP_CLIENT_ID"]), ...(this.vault.ready ? [] : ["WHOOP_CLIENT_SECRET"])];
  }

  status(): WhoopStatus {
    const missing = this.missing();
    if (missing.length) return { state: "needs_setup", missing };
    const grant = this.grant();
    if (grant) return { state: grant.open.ended ? "expired" : "connected" };
    const owed = this.sql.exec("SELECT MIN(lost) AS lost FROM whoop_revoke").toArray()[0]?.lost;
    return owed == null ? { state: "signed_out" } : { state: "unconfirmed", ...(Number(owed) ? { lost: true as const } : {}) };
  }

  private grant(): Grant | undefined {
    const row = this.sql.exec("SELECT sealed, open FROM whoop_grant").toArray()[0];
    return row && { sealed: String(row.sealed), open: JSON.parse(String(row.open)) as GrantOpen };
  }

  /** Changes the sign-in of this `generation`; false when it's no longer the one kept. */
  private patch(generation: string, change: Partial<GrantOpen>, sealed?: string): boolean {
    const row = this.grant();
    if (row?.open.generation !== generation) return false;
    this.sql.exec("UPDATE whoop_grant SET sealed = ?, open = ?", sealed ?? row.sealed, JSON.stringify({ ...row.open, ...change }));
    if (change.ended && !row.open.ended) {
      this.note("sign_in", change.lost ? "lost" : "ended");
      this.deps.changed(this.status());
    }
    return true;
  }

  /** The only thing this connection logs: what happened, never what WHOOP said. */
  private note(what: string, outcome: string): void {
    console.log(JSON.stringify({ event: "whoop", what, outcome }));
  }

  private call(method: string, url: string, call?: { token?: string; form?: Record<string, string> }): Promise<WhoopReply> {
    return whoopCall(this.deps.fetch ?? ((to, init) => fetch(to, init)), this.deps.timeout ?? WHOOP_TIMEOUT_MS, method, url, call);
  }

  private token(form: Record<string, string>): Promise<WhoopReply> {
    return this.call("POST", WHOOP_TOKEN, { form: { ...form, client_id: this.deps.id!.trim(), client_secret: this.deps.secret!.trim() } });
  }

  // Signing in

  private get redirect(): string {
    return `${this.deps.base}/v1/whoop/callback`;
  }

  private async flow(step: "start" | "sign_in", browser?: string): Promise<string> {
    const value = secret();
    const [id, bound] = await Promise.all([hashed(value), browser ? hashed(browser) : null]);
    this.sql.exec("DELETE FROM whoop_flows WHERE expires <= ?", this.now());
    this.sql.exec("DELETE FROM whoop_flows WHERE id IN (SELECT id FROM whoop_flows WHERE step = ? ORDER BY expires DESC LIMIT -1 OFFSET ?)", step, LINKS - 1);
    this.sql.exec("INSERT INTO whoop_flows (id, step, browser, expires) VALUES (?, ?, ?, ?)", id, step, bound, this.now() + LINK_MS);
    return value;
  }

  /** The one-time link his signed-in Mac opens. */
  async connect(): Promise<string> {
    return `${this.deps.base}/v1/whoop/start?ticket=${await this.flow("start")}`;
  }

  private async again(say: string, more?: string): Promise<WhoopStep> {
    return { say, ...(more ? { more } : {}), again: await this.connect() };
  }

  /** The link was opened. The first browser to open it owns it; the same one may reload it until it expires. */
  async start(ticket: string | undefined, cookie: string | undefined): Promise<WhoopStep> {
    if (this.missing().length) return { say: "WHOOP isn't set up yet." };
    const browser = cookie ?? secret();
    const [id, bound] = await Promise.all([hashed(ticket ?? ""), hashed(browser)]);
    const opened = this.sql.exec("UPDATE whoop_flows SET browser = ? WHERE id = ? AND step = 'start' AND expires > ? AND (browser IS NULL OR browser = ?) RETURNING id", bound, id, this.now(), bound).toArray();
    if (!opened.length) return { say: "This link has already been used or has expired.", more: "Go back to Remy and choose Connect again." };
    if (this.status().state === "connected") return this.done();
    const query = new URLSearchParams({ response_type: "code", client_id: this.deps.id!.trim(), redirect_uri: this.redirect, scope: WHOOP_SCOPE, state: await this.flow("sign_in", browser) });
    return { go: `${WHOOP_AUTHORIZE}?${query}`, cookie: browser };
  }

  private done(): WhoopStep {
    return { say: "WHOOP is connected.", more: "You can close this tab and go back to Remy.", ok: true };
  }

  /** He allowed Remy (or didn't): the state is spent once, in time, and only in the browser that started; then the code is traded. */
  async callback(query: { code?: string; error?: string; state?: string }, browser: string | undefined): Promise<WhoopStep> {
    const [id, bound] = await Promise.all([hashed(query.state ?? ""), hashed(browser ?? "")]);
    const spent = this.sql.exec("DELETE FROM whoop_flows WHERE id = ? AND step = 'sign_in' AND browser = ? AND expires > ? RETURNING id", id, bound, this.now()).toArray();
    if (!spent.length || this.missing().length) return { say: "Remy couldn't match this to a sign-in it started.", more: "Nothing changed. Go back to Remy and choose Connect again." };
    if (query.error || !query.code) return this.again(query.error === "access_denied" ? "You didn't allow it, so nothing changed." : "WHOOP didn't finish the sign-in.");
    return this.trading = this.trade(query.code, this.cancelled, this.trading);
  }

  private async trade(code: string, cancelled: number, before?: Promise<unknown>): Promise<WhoopStep> {
    await before?.catch(() => {});
    // Ending an earlier sign-in must not land on this one: let one on its way finish, and hold the next.
    await this.sweeping?.catch(() => {});
    this.sql.exec("UPDATE whoop_revoke SET next = MAX(next, ?) WHERE lost = 0", this.now() + MINUTE);
    let unheard = false;
    const reply = await this.token({ grant_type: "authorization_code", code, redirect_uri: this.redirect }).catch((error) => {
      unheard = !(error instanceof WhoopError) || error.lost;
      return undefined;
    });
    const got = reply && tokensIn(reply, this.now());
    if (!got) {
      this.note("sign_in", "failed");
      if (unheard || reply?.status === 200) {
        this.owe(crypto.randomUUID(), "", 0, { lost: true });
        this.deps.changed(this.status());
        return this.again("WHOOP didn't finish the sign-in.", "WHOOP may still list Remy. Try again, or remove Remy in WHOOP's app.");
      }
      return reply && refusedApp(reply) ? this.again("WHOOP didn't accept Remy's Client ID and Client Secret.", "Check both on Remy's server.") : this.again("WHOOP didn't finish the sign-in.");
    }
    const generation = crypto.randomUUID();
    const allowed = got.scope?.split(/\s+/);
    const short = !got.tokens.refresh || (allowed !== undefined && !WHOOP_READS.every((scope) => allowed.includes(scope)));
    const sealed = await this.vault.seal(short ? "revoke" : "grant", got.tokens);
    if (short || cancelled !== this.cancelled) {
      this.note("sign_in", short ? "short" : "cancelled");
      this.owe(generation, short ? sealed : await this.vault.seal("revoke", got.tokens), got.expires);
      this.deps.changed(this.status());
      await this.sweep();
      return short ? this.again("WHOOP didn't let Remy read your sleep and recovery.", "Check your app's scopes in WHOOP's Developer Dashboard.") : { say: "WHOOP was disconnected, so Remy didn't sign in." };
    }
    // One WHOOP account has one sign-in to his app, so ending an earlier one now would end this one too.
    this.sql.exec("DELETE FROM whoop_revoke");
    this.sql.exec("INSERT OR REPLACE INTO whoop_grant (one, sealed, open) VALUES (1, ?, ?)", sealed, JSON.stringify({ generation, expires: got.expires } satisfies GrantOpen));
    this.note("sign_in", "ok");
    this.deps.changed(this.status());
    return this.done();
  }

  // Staying signed in

  private working(): Grant {
    const row = this.grant();
    if (!row || row.open.ended) throw new SignedOut("signed out");
    return row;
  }

  /** The tokens of this sign-in. When the client secret changed they don't open, so he signs in again. */
  private async held({ sealed, open }: Grant): Promise<Tokens> {
    try {
      return await this.vault.open<Tokens>("grant", sealed);
    } catch {
      this.patch(open.generation, { ended: true, lost: true });
      throw new SignedOut("signed out");
    }
  }

  private async access(): Promise<string> {
    const row = this.working();
    if (!this.refreshing && row.open.expires - this.now() > RENEW_MS) return (await this.held(row)).access;
    try {
      return await this.refresh();
    } catch (error) {
      if (!(error instanceof WhoopError) || row.open.expires <= this.now()) throw error;
      return (await this.held(this.working())).access;
    }
  }

  /** One renewal at a time: WHOOP ends the old pair the moment it answers, so two at once would sign him out. */
  private refresh(): Promise<string> {
    return this.refreshing ??= this.refreshOnce().finally(() => { this.refreshing = undefined; });
  }

  private async refreshOnce(): Promise<string> {
    const row = this.working();
    const { generation, sent } = row.open;
    const { refresh } = await this.held(row);
    if (!this.patch(generation, { sent: sent ?? this.now() })) throw new SignedOut("signed out");
    const unsent = () => this.patch(generation, { sent });
    const reply = await this.token({ grant_type: "refresh_token", refresh_token: refresh, scope: "offline" }).catch((error) => {
      if (error instanceof WhoopError && !error.lost) unsent();
      throw this.paced(error);
    });
    if (refusedToken(reply)) {
      this.patch(generation, { ended: true, ...(sent || !spentToken(reply) ? { lost: true as const } : {}) }, "");
      throw new SignedOut("signed out");
    }
    const next = tokensIn(reply, this.now());
    if (!next) {
      if (reply.status !== 200) unsent();
      throw new WhoopError(reply.status, reply.status === 200);
    }
    // WHOOP documents a new refresh token every time. Without one, the old one is all there is.
    const tokens = { access: next.tokens.access, refresh: next.tokens.refresh || refresh };
    if (this.patch(generation, { expires: next.expires, sent: undefined }, await this.vault.seal("grant", tokens))) return tokens.access;
    // He disconnected meanwhile, and only the new pair can end the sign-in now.
    this.sql.exec("UPDATE whoop_revoke SET sealed = ?, expires = ?, sent = 0 WHERE id = ?", await this.vault.seal("revoke", tokens), next.expires, generation);
    throw new SignedOut("signed out");
  }

  /** Notes how long WHOOP asked to be left alone. */
  private paced(error: unknown): unknown {
    if (error instanceof WhoopError && error.retryAfter) this.busyUntil = this.now() + error.retryAfter * 1000;
    return error;
  }

  /** The access token after WHOOP refused `token`: the one another read already renewed, or a new one. */
  private async renewed(token: string): Promise<string> {
    const row = this.working();
    const { access } = await this.held(row);
    if (access !== token) return access;
    return this.grant()?.sealed === row.sealed ? this.refresh() : this.renewed(token);
  }

  /** A read as him. A token WHOOP refuses is renewed once. A new one refused too doesn't say he's signed out: only a refused renewal does. */
  private async read(path: string): Promise<WhoopReply> {
    const wait = this.busyUntil - this.now();
    if (wait > 0) throw new WhoopError(429, false, Math.ceil(wait / 1000));
    const get = (token: string) => this.call("GET", WHOOP_DATA + path, { token }).catch((error) => { throw this.paced(error); });
    const token = await this.access();
    const reply = await get(token);
    if (reply.status !== 401) return reply;
    const again = await get(await this.renewed(token));
    if (again.status === 401) throw new WhoopError(401, false);
    return again;
  }

  // What Home shows

  /** Last night's sleep and its recovery, asked of WHOOP now and kept nowhere. */
  async day(timeZone: string): Promise<WhoopReading> {
    const generation = this.grant()?.open.generation, { cancelled } = this;
    try {
      const { status, data } = await this.read(sleepsPath(this.now()));
      if (status !== 200) return { state: "unavailable" };
      const night = lastNight(data, this.now(), timeZone);
      const recovery: WhoopRecovery = !night || night.sleep.state === "pending" ? { state: "pending" }
        : await this.read(`/cycle/${night.cycle}/recovery`).then((reply) => recoveryFor(night.id, reply), (error) => {
          if (error instanceof WhoopError) return { state: "unavailable" as const };
          throw error;
        });
      // He may have disconnected with the sign-in still being opened for its goodbye.
      if (cancelled !== this.cancelled || this.grant()?.open.generation !== generation) return { state: "signed_out" };
      return night ? { state: "ok", sleep: night.sleep, recovery } : { state: "none" };
    } catch (error) {
      if (error instanceof SignedOut) return { state: "signed_out" };
      if (error instanceof WhoopError) return { state: "unavailable", ...(error.retryAfter ? { retry_after: error.retryAfter } : {}) };
      throw error;
    }
  }

  // Signing out

  private owe(id: string, sealed: string, expires: number, { sent = 0, lost = false } = {}): void {
    this.sql.exec("INSERT OR REPLACE INTO whoop_revoke (id, sealed, expires, sent, lost, since, next) VALUES (?, ?, ?, ?, ?, ?, ?)", id, sealed, expires, sent, lost ? 1 : 0, this.now(), this.now());
  }

  /** Remy stops using WHOOP now, whatever WHOOP says; then WHOOP is asked to end the sign-in, and asked again until it has. */
  async disconnect(removed = false): Promise<WhoopStatus> {
    this.cancelled++;
    this.sql.exec("DELETE FROM whoop_flows");
    const row = this.grant();
    if (row) {
      const { generation, ended, lost, expires, sent } = row.open;
      const sealed = ended ? undefined : await this.vault.open<Tokens>("grant", row.sealed).then((tokens) => this.vault.seal("revoke", tokens), () => "");
      // A renewal may have gone out or saved a new pair while the old one was opened.
      const kept = this.grant();
      if (kept?.sealed !== row.sealed || kept.open.sent !== sent) return this.disconnect(removed);
      if (sealed) this.owe(generation, sealed, expires, { sent });
      else if (sealed === "" || lost) this.owe(generation, "", 0, { lost: true });
      this.sql.exec("DELETE FROM whoop_grant");
      this.note("sign_out", "ok");
      this.deps.changed(this.status());
    } else if (removed) this.sql.exec("DELETE FROM whoop_revoke WHERE lost = 1");
    this.sql.exec("UPDATE whoop_revoke SET next = ? WHERE lost = 0", this.now());
    await this.trading?.catch(() => {});
    await this.sweep();
    return this.status();
  }

  /** When WHOOP is next asked to end a sign-in. */
  nextSweep(): number | undefined {
    const next = this.sql.exec("SELECT MIN(next) AS next FROM whoop_revoke WHERE lost = 0").toArray()[0]?.next;
    return next == null ? undefined : Number(next);
  }

  sweep(): Promise<void> {
    return this.sweeping ??= this.sweepOnce().finally(() => { this.sweeping = undefined; });
  }

  private async sweepOnce(): Promise<void> {
    await this.refreshing?.catch(() => {});
    if (this.missing().length) {
      this.sql.exec("UPDATE whoop_revoke SET next = ? WHERE lost = 0 AND next <= ?", this.now() + RETRY_MS.at(-1)!, this.now());
      return;
    }
    const before = JSON.stringify(this.status());
    for (const row of this.sql.exec("SELECT id, tries, since FROM whoop_revoke WHERE lost = 0 AND next <= ?", this.now()).toArray()) {
      const id = String(row.id), tries = Number(row.tries), since = Number(row.since);
      const outcome = await this.revoke(id).catch((error) => {
        if (error instanceof WhoopError) return "unconfirmed" as const;
        throw error;
      });
      this.note("revoke", outcome);
      if (outcome === "ended") this.sql.exec("DELETE FROM whoop_revoke WHERE id = ?", id);
      else if (outcome === "lost" || this.now() - since > GIVE_UP_MS) this.sql.exec("UPDATE whoop_revoke SET lost = 1, sealed = '' WHERE id = ?", id);
      else this.sql.exec("UPDATE whoop_revoke SET tries = tries + 1, next = ? WHERE id = ?", this.now() + RETRY_MS[Math.min(tries, RETRY_MS.length - 1)], id);
    }
    if (JSON.stringify(this.status()) !== before) this.deps.changed(this.status());
    if (this.nextSweep() !== undefined) this.deps.schedule?.();
  }

  /**
   * Asks WHOOP to end one sign-in. "ended": WHOOP answered 204, or takes neither token any more. "unconfirmed": anything
   * else, which proves nothing. "lost": what Remy holds is spent, and a renewal it never got may still be good.
   */
  private async revoke(id: string): Promise<"ended" | "unconfirmed" | "lost"> {
    const row = this.sql.exec("SELECT sealed, expires, sent FROM whoop_revoke WHERE id = ?", id).toArray()[0];
    if (!row) return "ended";
    const held = await this.vault.open<Tokens>("revoke", String(row.sealed)).catch(() => undefined);
    if (!held) return "lost";
    const end = (token: string) => this.call("DELETE", `${WHOOP_DATA}/user/access`, { token }).then(({ status }) => status);
    if (Number(row.expires) > this.now()) {
      const status = await end(held.access);
      if (status !== 401) return status === 204 ? "ended" : "unconfirmed";
    }
    const sent = Number(row.sent);
    const mark = (at: number) => this.sql.exec("UPDATE whoop_revoke SET sent = ? WHERE id = ?", at, id);
    if (!held.refresh) return Number(row.expires) > this.now() ? "ended" : "lost";
    mark(sent || this.now());
    const reply = await this.token({ grant_type: "refresh_token", refresh_token: held.refresh, scope: "offline" }).catch((error) => {
      if (error instanceof WhoopError && !error.lost) mark(sent);
      throw error;
    });
    if (refusedToken(reply)) return sent || !spentToken(reply) ? "lost" : "ended";
    const next = tokensIn(reply, this.now());
    if (!next) {
      if (reply.status !== 200) mark(sent);
      return "unconfirmed";
    }
    const tokens = { access: next.tokens.access, refresh: next.tokens.refresh || held.refresh };
    this.sql.exec("UPDATE whoop_revoke SET sealed = ?, expires = ?, sent = 0 WHERE id = ?", await this.vault.seal("revoke", tokens), next.expires, id);
    return await end(tokens.access) === 204 ? "ended" : "unconfirmed";
  }

  /** Answers one whoop.* message from his Mac. What it read goes to that socket and nowhere else. */
  async answer(message: WhoopMessage, timeZone: string): Promise<Record<string, unknown>> {
    const { type, id } = message;
    switch (type) {
      case "whoop.status": return { type: "whoop", id, ...this.status() };
      case "whoop.connect": return this.missing().length ? { type: "whoop", id, ...this.status() } : { type, id, url: await this.connect() };
      case "whoop.disconnect": return { type: "whoop", id, ...(await this.disconnect(message.removed === true)) };
      case "whoop.day": return { type, id, ...(await this.day(timeZone)) };
    }
  }
}
