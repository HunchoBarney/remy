/**
 * The Remy GitHub App: one GitHub sign-in that Remy, his bots and coding all use (docs/github-app.md). It lives in the
 * owner's home. The app is private, so GitHub lets only the account that created it sign in or install it. What GitHub
 * hands over is kept sealed (github-api.ts Vault), and the app's private key is thrown away unread because nothing here
 * needs it. The Mac gets one repository's token at a time, as him; agents get results, never a token.
 */

import {
  challenge, CODING_PERMISSIONS, type Fetch, GITHUB_API, GITHUB_TIMEOUT_MS, GITHUB_WEB, type GitHubCall, githubCall, GitHubError, type GitHubReply,
  hashed, manifest, NEEDS, type Permissions, secret, signedByGitHub, Vault,
} from "./github-api.ts";
import type { Sql } from "./memory.ts";
import { fields } from "./json-fields.ts";

export type GitHubState = "connected" | "needs_app" | "signed_out" | "needs_install" | "expired" | "revoked" | "suspended" | "unavailable";
export interface GitHubStatus { state: GitHubState; login?: string; detail?: string; app?: { name: string; url: string }; repositories?: "all" | "selected"; manage_url?: string; unconfirmed?: true; unconfirmed_id?: string }
/** A hint that a pull request changed, never what it changed to: the reader asks GitHub again. */
export interface GitHubChange { repository: string; pull_request?: number; head?: string; kind: "pullRequest" | "checks" | "review" | "comment"; at: number }
export type TokenRefusal = Exclude<GitHubState, "connected"> | "no_access" | "needs_permission" | "rate_limited" | "invalid";
export type GitHubMessage =
  | { type: "github.status" | "github.connect"; id: string }
  /** `removed`: he says he did what the warning with this `unconfirmed_id` asked. It ends that one, and never a sign-in. */
  | { type: "github.disconnect"; id: string; removed?: unknown; unconfirmed_id?: unknown }
  | { type: "github.token"; id: string; repository?: unknown; host?: unknown; needs?: unknown; refused?: unknown };
/** The Mac asking: its install, and whether it's still signed in to this home. */
export interface Asker {
  node: string;
  live(): boolean;
  /** A runner's gateway: a token for Git alone, and only this much of it. It asks before every push, so one it still has is given again uncounted. */
  git?: "read" | "write";
}
/** Where the browser goes next in a sign-in: on to GitHub, to the page that creates the app, or to a last word. */
export type GitHubStep = { cookie?: string } & ({ go: string } | { create: { state: string; manifest: string } } | { say: string; more?: string; again?: string; ok?: boolean });

export interface GitHubDeps {
  sql: Sql;
  /** The brain's own https address, which GitHub sends the browser and its webhooks back to. */
  base: string;
  /** GITHUB_APP_KEY, the Worker secret that seals everything below. */
  key?: string;
  /** The connection changed: tell the windows and read the feed again. */
  changed(status: GitHubStatus): void;
  /** He disconnected, and his sign-in goes in this same step. */
  leaving?(): void;
  /** Webhook hints for the home's Macs, and whether the reviews waiting on him may have changed. */
  hint?(changes: GitHubChange[], reviews: boolean): void;
  /** Keeps the home awake for work that outlives its caller. */
  defer?(work: Promise<unknown>): void;
  /** Something is waiting to be revoked, so the home's alarm has to come back. */
  schedule?(): void;
  fetch?: Fetch;
  now?(): number;
  timeout?: number;
}

interface AppOpen { id: number; slug: string; name: string; clientId: string; url: string; owner: { id: number; login: string }; gone?: true }
interface AppSealed { clientSecret: string; webhookSecret: string }
interface Installation { id: number; account: number; login: string; selection: "all" | "selected"; permissions: Permissions; suspended: boolean; url?: string }
interface GrantOpen {
  /** Changes at every sign-in, so a reply that belongs to an earlier one is never kept. */
  generation: string;
  login: string; accessExpires: number; refreshExpires: number;
  /** Set once a sign-in ended without him disconnecting. */
  ended?: "expired" | "revoked"; lost?: true;
  /** A refresh went out and its answer hasn't been kept: GitHub may have spent the refresh token. */
  refreshSent?: number;
  installations: Installation[]; suspended: number[]; checked: number;
}
interface GrantSealed { access: string; refresh: string }
interface RevokeSealed { access: string; refresh?: string; accessExpires: number; clientId: string; clientSecret: string }
type FlowStep = "start" | "create" | "sign_in" | "install";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The link Remy opens and the sign-in it leads to. */
const LINK_MS = 10 * MINUTE;
/** GitHub's own limit for finishing the app's creation. */
const CREATE_MS = HOUR;
/** Access is renewed with this much left, so a failed renewal has time to be tried again. */
const RENEW_MS = 30 * MINUTE;
/** How long the list of installations is trusted between webhooks. */
const CHECK_MS = 5 * MINUTE;
/** A stranger can open the "installed" address, so its checks are spaced out. */
const PUBLIC_CHECK_MS = 5_000;
/** One Mac's token requests in an hour, and how many of those may reach GitHub. */
export const TOKEN_LIMITS = { asks: 120, minted: 30 };
const AUDIT_KEPT = 500;
/** GitHub can redeliver a webhook for 3 days; ids are kept past that. */
const DELIVERIES_MS = 4 * DAY;
/** How soon a token whose Mac left is tried again when it can't be read. */
const GONE_RETRY_MS = 5 * MINUTE;
/** How long GitHub takes the code of one sign-in. */
const CODE_MS = 10 * MINUTE;
/** What's owed in github_revoke.lost: Remy can end it, or can't any more, or GitHub may still be making it. */
const OURS = 0, LOST_TO_US = 1, BEING_MADE = 2;
/** What's owed on an account GitHub never named. */
const UNPROVEN = 0;
/** GitHub's own limits on a token, and, with a day to spare, on a refresh token nobody uses. */
const TOKEN_MS = 8 * HOUR, REFRESH_MS = 185 * DAY;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[\w.-]{1,100}$/;
const PAGES = 30;

export const DETAILS: Record<Exclude<GitHubState, "connected"> | "no_access" | "needs_permission" | "rate_limited" | "invalid", string> = {
  needs_app: "GitHub isn't set up yet. Connect it to create Remy's own GitHub app.",
  signed_out: "Sign in to GitHub to use your repositories.",
  needs_install: "Choose which repositories Remy may use.",
  expired: "Your GitHub sign-in expired. Sign in again.",
  revoked: "GitHub signed Remy out. Sign in again to keep using your repositories.",
  suspended: "Remy's access is suspended on GitHub. Turn it back on in GitHub's settings.",
  unavailable: "GitHub didn't answer. Try again in a minute.",
  no_access: "Remy can't change that repository. Add it to the repositories you chose on GitHub.",
  needs_permission: "GitHub is waiting for you to accept Remy's new permissions.",
  rate_limited: "Too many GitHub requests. Try again shortly.",
  invalid: "That isn't a GitHub repository Remy can use.",
};
const LOST = "GitHub's answer got lost while Remy renewed your sign-in. Sign in again.";
const WRONG_KEY = "Remy's server can't read its saved GitHub sign-in: its GitHub key changed. Connect GitHub again.";
const UNCONFIRMED = "Remy stopped using GitHub, but GitHub hasn't confirmed it yet. Remy will keep trying, or you can remove it in GitHub's settings, under Applications.";
const PENDING = "GitHub hasn't confirmed a sign-in Remy asked it for. Sign in again, or wait 10 minutes to see how to end it.";
const cantCheck = (name: string, account: number) => `GitHub hasn't confirmed that Remy is signed out, and Remy can't finish it from here. Remove ${name} in GitHub's settings, under Applications${account ? "" : ", on every account you tried to sign in with"}.`;
const STILL_OWED = "Try again in a minute. If it keeps happening, remove Remy in GitHub's settings, under Applications.";
const NO_KEY = "Remy's server needs its GitHub key before you can connect.";

/** The app a sign-in was made through, and the account that owns it. */
interface Credentials { id: string; secret: string; webhook: string; owner: number; name: string }

/** A sign-in that isn't there, or ended. */
class SignedOut extends Error {
  override name = "SignedOut";
}

const covers = (have: string | undefined, want: string) => have === want || (have === "write" && want === "read") || have === "admin";
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export class GitHubApp {
  private readonly sql: Sql;
  private readonly vault: Vault;
  private readonly now: () => number;
  private refreshing?: Promise<string>;
  private checking?: Promise<void>;
  /** When GitHub was last asked about installations, answered or not. */
  private asked = 0;
  /** Changes when he disconnects or a sign-in is being revoked, so one still on its way in is dropped. */
  private cancelled = 0;
  private sweeping?: Promise<void>;
  /** Every status a Mac may still be showing: the one last pushed, and what's been given in a reply since. Unknown until the first push, since Macs stay connected while the home sleeps. */
  private told?: Set<string>;
  private readonly minting = new Map<string, Promise<Record<string, unknown>>>();

  constructor(private readonly deps: GitHubDeps) {
    this.sql = deps.sql;
    this.now = deps.now ?? (() => Date.now());
    this.vault = new Vault(deps.key);
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_state (name TEXT PRIMARY KEY, sealed TEXT NOT NULL, open TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_flows (id TEXT PRIMARY KEY, step TEXT NOT NULL, browser TEXT, verifier TEXT, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_tokens (id TEXT PRIMARY KEY, node TEXT NOT NULL, ask TEXT NOT NULL, sealed TEXT NOT NULL, expires INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_revoke (id TEXT PRIMARY KEY, kind TEXT NOT NULL, app TEXT NOT NULL, sealed TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL)");
    for (const column of ["github_tokens ADD COLUMN gone INTEGER NOT NULL DEFAULT 0", "github_revoke ADD COLUMN user INTEGER NOT NULL DEFAULT 0", "github_revoke ADD COLUMN sent INTEGER NOT NULL DEFAULT 0",
      "github_revoke ADD COLUMN lost INTEGER NOT NULL DEFAULT 0", "github_revoke ADD COLUMN name TEXT NOT NULL DEFAULT 'Remy'", "github_revoke ADD COLUMN ends INTEGER NOT NULL DEFAULT 0"]) {
      try {
        this.sql.exec(`ALTER TABLE ${column}`);
      } catch (error) {
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
    this.sql.exec("UPDATE github_revoke SET ends = ? + CASE kind WHEN 'token' THEN ? ELSE ? END WHERE ends = 0", this.now(), TOKEN_MS, REFRESH_MS);
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_audit (n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL, repository TEXT, outcome TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_deliveries (id TEXT PRIMARY KEY, signature TEXT UNIQUE NOT NULL, at INTEGER NOT NULL)");
  }

  // What the connection is

  status(): GitHubStatus {
    if (!this.vault.ready || this.vault.wrong) return { state: "unavailable", detail: this.vault.ready ? WRONG_KEY : NO_KEY };
    const app = this.app();
    if (!app || app.gone) return { state: "needs_app", detail: DETAILS.needs_app, ...this.unconfirmed() };
    const grant = this.grant();
    const about = { app: { name: app.name, url: app.url } };
    if (!grant) return { state: "signed_out", detail: DETAILS.signed_out, ...this.unconfirmed(), ...about };
    const state = this.stateOf(grant);
    const usable = grant.installations.filter(({ suspended }) => !suspended);
    return {
      state, login: grant.login, ...about,
      ...(state === "connected" ? { repositories: usable.every(({ selection }) => selection === "all") ? "all" as const : "selected" as const }
        : { detail: grant.lost ? LOST : DETAILS[state] }),
      ...(grant.installations[0]?.url ? { manage_url: grant.installations[0].url } : {}),
    };
  }

  /** The sign-in GitHub hasn't confirmed ended that he's told about: one Remy can still end, then one being made, then the oldest it can't end. */
  private owed(): { id: string; lost: number; user: number; name: string } | undefined {
    const row = this.sql.exec("SELECT id, lost, user, name FROM github_revoke WHERE kind = 'grant' ORDER BY lost != ?, lost DESC, rowid LIMIT 1", OURS).toArray()[0];
    return row && { id: String(row.id), lost: Number(row.lost), user: Number(row.user), name: String(row.name) };
  }

  /** What the status says about it, and which one only he can end. */
  private unconfirmed(): Pick<GitHubStatus, "detail" | "unconfirmed" | "unconfirmed_id"> | undefined {
    const owed = this.owed();
    if (owed?.lost === LOST_TO_US) return { detail: cantCheck(owed.name, owed.user), unconfirmed: true, unconfirmed_id: owed.id };
    return owed && { detail: owed.lost === BEING_MADE ? PENDING : UNCONFIRMED };
  }

  private changed(status = this.status()): void {
    this.told = new Set([JSON.stringify(status)]);
    this.deps.changed(status);
  }

  /** The status, for a reply. */
  private given(): GitHubStatus {
    const status = this.status();
    this.told?.add(JSON.stringify(status));
    return status;
  }

  /** Pushes the status unless it's the only one a Mac may be showing, or a new sign-in is still being looked at, which pushes its own. */
  private tell(): void {
    const grant = this.grant();
    if (grant && !grant.ended && !grant.checked) return;
    if (this.told?.size !== 1 || !this.told.has(JSON.stringify(this.status()))) this.changed();
  }

  private stateOf(grant: GrantOpen): GitHubState {
    if (grant.ended) return grant.ended;
    if (!grant.checked) return "unavailable";
    if (grant.installations.some(({ suspended }) => !suspended)) return "connected";
    return grant.installations.length || grant.suspended.length ? "suspended" : "needs_install";
  }

  /** Whether the App is this home's GitHub. Composio's is until the App has worked once, and never again after, so disconnecting can't bring it back. */
  get active(): boolean {
    return this.read("used") !== undefined;
  }

  /** Whether there's a sign-in to show, working or not. */
  get linked(): boolean {
    return this.grant() !== undefined;
  }

  /** Which sign-in it is: every new one has another. */
  get signIn(): string | undefined {
    return this.grant()?.generation;
  }

  private read<Open>(name: string): { sealed: string; open: Open } | undefined {
    const row = this.sql.exec("SELECT sealed, open FROM github_state WHERE name = ?", name).toArray()[0];
    return row ? { sealed: String(row.sealed), open: JSON.parse(String(row.open)) as Open } : undefined;
  }
  private app = () => this.read<AppOpen>("app")?.open;
  private grant = () => this.read<GrantOpen>("grant")?.open;

  /** Changes what's known about the sign-in of this `generation`; false when it's no longer the one kept. */
  private patch(generation: string, change: Partial<GrantOpen>, sealed?: string): boolean {
    const row = this.read<GrantOpen>("grant");
    if (row?.open.generation !== generation) return false;
    const before = JSON.stringify(this.status());
    this.sql.exec("UPDATE github_state SET sealed = ?, open = ? WHERE name = 'grant'", sealed ?? row.sealed, JSON.stringify({ ...row.open, ...change }));
    const status = this.status();
    if (JSON.stringify(status) !== before) this.changed(status);
    return true;
  }

  private async credentials(gone = false): Promise<Credentials> {
    const row = this.read<AppOpen>("app");
    if (!row || (row.open.gone && !gone)) throw new SignedOut("no app");
    const { clientSecret, webhookSecret } = await this.vault.open<AppSealed>("app", row.sealed);
    return { id: row.open.clientId, secret: clientSecret, webhook: webhookSecret, owner: row.open.owner.id, name: row.open.name };
  }

  private call(method: string, url: string, call?: GitHubCall): Promise<GitHubReply> {
    return githubCall(this.deps.fetch ?? ((to, init) => fetch(to, init)), this.deps.timeout ?? GITHUB_TIMEOUT_MS, this.now, method, url, call);
  }

  /** Whether the app's saved secrets open with the key the server has now. */
  private readable = () => this.credentials().then(() => true, () => false);

  /** GitHub no longer knows the app's id and secret: he deleted the app, or made a new secret for it. */
  private appGone(): void {
    const row = this.read<AppOpen>("app");
    if (!row || row.open.gone) return;
    this.sql.exec("UPDATE github_state SET open = ? WHERE name = 'app'", JSON.stringify({ ...row.open, gone: true }));
    this.note("remy", "app", undefined, "gone");
    this.changed();
  }

  private note(who: string, what: string, repository: string | undefined, outcome: string): void {
    this.sql.exec("INSERT INTO github_audit (at, who, what, repository, outcome) VALUES (?, ?, ?, ?, ?)", this.now(), who.slice(0, 40), what, repository ?? null, outcome);
    this.sql.exec("DELETE FROM github_audit WHERE n <= (SELECT MAX(n) FROM github_audit) - ? AND at < ?", AUDIT_KEPT, this.now() - HOUR);
    console.log(JSON.stringify({ event: "github", what, outcome }));
  }

  /** Who asked for what and how it ended, newest first. No token, code or secret is ever in it. */
  audit(limit = 100): { at: number; who: string; what: string; repository?: string; outcome: string }[] {
    return this.sql.exec("SELECT at, who, what, repository, outcome FROM github_audit ORDER BY n DESC LIMIT ?", limit).toArray()
      .map((row) => ({ at: Number(row.at), who: String(row.who), what: String(row.what), ...(row.repository ? { repository: String(row.repository) } : {}), outcome: String(row.outcome) }));
  }

  // Signing in

  /** The one-time link that takes him to whatever is next: creating the app, signing in, or choosing repositories. */
  async connect(): Promise<string> {
    return `${this.deps.base}/v1/github/start?ticket=${await this.flow("start", LINK_MS)}`;
  }

  /** Whether the next step would create the app, which only a Mac that proved its device key may start. */
  get needsApp(): boolean {
    const app = this.app();
    return !app || app.gone === true || this.vault.wrong;
  }

  private async flow(step: FlowStep, ms: number, browser?: string, verifier?: string): Promise<string> {
    const value = secret();
    const [id, bound, sealed] = await Promise.all([hashed(value), browser ? hashed(browser) : null, verifier ? this.vault.seal("verifier", verifier) : null]);
    this.sql.exec("DELETE FROM github_flows WHERE expires <= ?", this.now());
    if (step === "start") this.sql.exec("DELETE FROM github_flows WHERE id IN (SELECT id FROM github_flows WHERE step = 'start' ORDER BY expires DESC LIMIT -1 OFFSET 4)");
    this.sql.exec("INSERT INTO github_flows (id, step, browser, verifier, expires) VALUES (?, ?, ?, ?, ?)", id, step, bound, sealed, this.now() + ms);
    return value;
  }

  /** Spends a state GitHub sent back: once, in time, and only from the browser that started. */
  private async spend(step: FlowStep, state: string | undefined, browser: string | undefined): Promise<{ verifier?: string } | undefined> {
    if (!state || !browser) return undefined;
    const [id, bound] = await Promise.all([hashed(state), hashed(browser)]);
    const row = this.sql.exec("DELETE FROM github_flows WHERE id = ? AND step = ? AND browser = ? AND expires > ? RETURNING verifier", id, step, bound, this.now()).toArray()[0];
    return row && { ...(row.verifier ? { verifier: await this.vault.open<string>("verifier", String(row.verifier)) } : {}) };
  }

  private async again(say: string, more?: string): Promise<GitHubStep> {
    return { say, ...(more ? { more } : {}), again: await this.connect() };
  }

  /** The link was opened. The first browser to open it owns it; the same one may reload it until it expires. */
  async start(ticket: string | undefined, cookie: string | undefined): Promise<GitHubStep> {
    if (!this.vault.ready) return { say: "GitHub isn't ready yet.", more: NO_KEY };
    const browser = cookie ?? secret();
    const [id, bound] = await Promise.all([hashed(ticket ?? ""), hashed(browser)]);
    const opened = this.sql.exec("UPDATE github_flows SET browser = ? WHERE id = ? AND step = 'start' AND expires > ? AND (browser IS NULL OR browser = ?) RETURNING id", bound, id, this.now(), bound).toArray();
    if (!opened.length) return { say: "This link has already been used or has expired.", more: "Go back to Remy and choose Connect GitHub again." };
    return { ...(await this.next(browser)), cookie: browser };
  }

  private async next(browser: string): Promise<GitHubStep> {
    const app = this.app();
    if (!app || app.gone || !(await this.readable())) {
      const name = `Remy ${secret().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6)}`;
      return { create: { state: await this.flow("create", CREATE_MS, browser), manifest: JSON.stringify(manifest(this.deps.base, name)) } };
    }
    const grant = this.grant();
    if (!grant || grant.ended) return this.authorize(app, browser);
    if (this.stateOf(grant) === "needs_install" || !grant.installations[0]?.url) return { go: await this.installUrl(app, browser) };
    return { go: grant.installations[0].url };
  }

  /** Whether an earlier sign-out is still owed at GitHub, tried again now. It would end a new sign-in too, so that waits for it, unless Remy has nothing left to send. */
  private async owing(app: AppOpen): Promise<boolean> {
    const owed = () => this.sql.exec("SELECT 1 FROM github_revoke WHERE kind = 'grant' AND app = ? AND lost = ?", app.clientId, OURS).toArray().length > 0;
    if (!owed()) return false;
    this.sql.exec("UPDATE github_revoke SET next = ? WHERE kind = 'grant' AND app = ? AND lost = ?", this.now(), app.clientId, OURS);
    await this.sweep();
    return owed();
  }

  private async authorize(app: AppOpen, browser: string): Promise<GitHubStep> {
    if (await this.owing(app)) return this.again("GitHub hasn't finished signing Remy out.", STILL_OWED);
    const verifier = secret();
    const query = new URLSearchParams({
      client_id: app.clientId, redirect_uri: `${this.deps.base}/v1/github/callback`, state: await this.flow("sign_in", LINK_MS, browser, verifier),
      code_challenge: await challenge(verifier), code_challenge_method: "S256", scope: "offline_access", login: app.owner.login, allow_signup: "false",
    });
    return { go: `${GITHUB_WEB}/login/oauth/authorize?${query}` };
  }

  private async installUrl(app: AppOpen, browser: string): Promise<string> {
    return `${GITHUB_WEB}/apps/${encodeURIComponent(app.slug)}/installations/new?state=${await this.flow("install", CREATE_MS, browser)}`;
  }

  /** GitHub made the app and sent a code good once, for an hour: trade it for the app's credentials and go straight on to signing in. */
  async created(code: string | undefined, state: string | undefined, browser: string | undefined): Promise<GitHubStep> {
    const { cancelled } = this;
    if (!(await this.spend("create", state, browser)) || !code || !/^[\w-]{8,200}$/.test(code)) return this.unknown();
    const existing = this.app();
    if (existing && !existing.gone && await this.readable()) return { say: "Remy's GitHub app already exists.", more: "GitHub may have made a second one just now. You can delete it in GitHub's settings.", again: await this.connect() };
    let reply: GitHubReply | undefined;
    for (let tries = 0; !reply && tries < 3; tries++) {
      reply = await this.call("POST", `${GITHUB_API}/app-manifests/${code}/conversions`, { as: "/app-manifests/conversions" }).catch(() => undefined);
    }
    const made = fields(reply?.data);
    const owner = fields(made.owner);
    if (reply?.status !== 201 || !integer(made.id) || !integer(owner.id) || typeof owner.login !== "string"
      || !nonempty(made.slug) || !nonempty(made.name) || !nonempty(made.client_id) || !nonempty(made.client_secret) || !nonempty(made.webhook_secret)) {
      this.note("remy", "app", undefined, "not_created");
      return this.again("GitHub didn't finish setting up the app.", "If GitHub's settings show a new app called Remy, delete it, then try again.");
    }
    const open: AppOpen = { id: made.id, slug: made.slug, name: made.name, clientId: made.client_id, url: `${GITHUB_WEB}/settings/apps/${encodeURIComponent(made.slug)}`, owner: { id: owner.id, login: owner.login } };
    const sealed = await this.vault.seal("app", { clientSecret: made.client_secret, webhookSecret: made.webhook_secret } satisfies AppSealed);
    const replace = () => {
      this.sql.exec("DELETE FROM github_state WHERE name != 'used'");
      this.sql.exec("DELETE FROM github_tokens");
      this.vault.wrong = false;
      this.sql.exec("INSERT INTO github_state (name, sealed, open) VALUES ('app', ?, ?)", sealed, JSON.stringify(open));
      this.note("remy", "app", undefined, "created");
    };
    if (await this.credentials(true).then(() => true, () => false)) await this.release(replace);
    else {
      if (existing && this.grant()) this.oweLost(existing);
      replace();
    }
    this.changed();
    if (cancelled !== this.cancelled) return this.stopped();
    return this.authorize(open, browser!);
  }

  private stopped(): GitHubStep {
    return { say: "GitHub was disconnected, so Remy didn't sign in.", more: "To use GitHub again, choose Connect GitHub in Remy." };
  }

  private unknown(): GitHubStep {
    return { say: "Remy couldn't match this to a sign-in it started.", more: "Nothing changed. Go back to Remy and choose Connect GitHub again." };
  }

  /** He allowed the app (or didn't): trade the code, check it's the app's owner, and go on to choosing repositories. */
  async callback(query: { code?: string; error?: string; state?: string }, browser: string | undefined): Promise<GitHubStep> {
    const { cancelled } = this;
    const flow = await this.spend("sign_in", query.state, browser);
    if (!flow?.verifier) return this.unknown();
    if (query.error || !query.code) return this.again("You didn't allow it, so nothing changed.");
    const app = this.app();
    if (!app || app.gone) return this.again("Remy's GitHub app is gone.");
    const credentials = await this.credentials();
    if (await this.owing(app)) return this.again("GitHub hasn't finished signing Remy out.", STILL_OWED);
    if (cancelled !== this.cancelled) return this.stopped();
    const making = this.oweLost(app, BEING_MADE);
    const reply = await this.call("POST", `${GITHUB_WEB}/login/oauth/access_token`, { body: {
      client_id: credentials.id, client_secret: credentials.secret, code: query.code, redirect_uri: `${this.deps.base}/v1/github/callback`, code_verifier: flow.verifier,
    } }).catch((error) => {
      if (error instanceof GitHubError && !error.lost) this.settle([making]);
      return undefined;
    });
    const refused = fields(reply?.data).error;
    if (refused === "incorrect_client_credentials") this.appGone();
    const tokens = this.tokens(reply);
    if (!tokens) {
      if (refused) this.settle([making]);
      this.tell();
      this.note("remy", "sign_in", undefined, "failed");
      return this.again("GitHub didn't finish the sign-in.");
    }
    const who = await this.call("GET", `${GITHUB_API}/user`, { token: tokens.sealed.access }).catch(() => undefined);
    const user = fields(who?.data);
    if (user.id !== app.owner.id) {
      await this.discard("grant", credentials, tokens, who?.status === 200 && integer(user.id) ? user.id : UNPROVEN, making);
      this.note("remy", "sign_in", undefined, who?.status === 200 ? "other_account" : "failed");
      return who?.status === 200 ? this.again("That's a different GitHub account.", `Sign in to GitHub as ${app.owner.login}, who created Remy's app.`) : this.again("GitHub didn't finish the sign-in.");
    }
    const generation = crypto.randomUUID();
    const sealed = await this.vault.seal("grant", tokens.sealed);
    if (cancelled !== this.cancelled) {
      await this.discard(this.grant() ? "token" : "grant", credentials, tokens, credentials.owner, making);
      this.note("remy", "sign_in", undefined, "cancelled");
      return this.stopped();
    }
    const open: GrantOpen = { generation, login: String(user.login), accessExpires: tokens.accessExpires, refreshExpires: tokens.refreshExpires, installations: [], suspended: [], checked: 0 };
    const before = this.grant();
    if (before && (!before.ended || before.lost)) this.oweLost(app);
    this.sql.exec("INSERT OR REPLACE INTO github_state (name, sealed, open) VALUES ('grant', ?, ?)", sealed, JSON.stringify(open));
    this.settle([making]);
    this.sql.exec("UPDATE github_tokens SET stale = 1");
    this.note("remy", "sign_in", undefined, "ok");
    await this.check(0).catch(() => {});
    this.changed();
    if (this.status().state === "needs_install") return { go: await this.installUrl(app, browser!) };
    return this.done();
  }

  private done(): GitHubStep {
    const { state, detail } = this.status();
    return state === "connected" ? { say: "GitHub is connected.", more: "You can close this tab and go back to Remy.", ok: true } : { say: "You're signed in, but GitHub isn't ready yet.", more: detail };
  }

  /** He installed the app or changed its repositories. The address is public and its installation id can be made up, so it only prompts a look. */
  async installed(state: string | undefined, browser: string | undefined, asked: boolean): Promise<GitHubStep> {
    const his = !!(await this.spend("install", state, browser));
    if (his || this.now() - this.asked >= PUBLIC_CHECK_MS) await this.check(his ? 0 : PUBLIC_CHECK_MS).catch(() => {});
    if (asked) return { say: "GitHub asked the organization's owner to approve Remy.", more: "Remy can use those repositories once they do." };
    return his ? this.done() : { say: "Remy is checking your repositories.", more: "You can close this tab and go back to Remy.", ok: true };
  }

  private tokens(reply: GitHubReply | undefined): { sealed: GrantSealed; accessExpires: number; refreshExpires: number } | undefined {
    const { access_token: access, refresh_token: refresh, expires_in, refresh_token_expires_in } = fields(reply?.data);
    if (reply?.status !== 200 || !nonempty(access) || !nonempty(refresh) || !(Number(expires_in) > 0) || !(Number(refresh_token_expires_in) > 0)) return undefined;
    return { sealed: { access, refresh }, accessExpires: this.now() + Number(expires_in) * 1000, refreshExpires: this.now() + Number(refresh_token_expires_in) * 1000 };
  }

  // Staying signed in

  /** His access token, renewed first when it's close to expiring. When GitHub can't renew it now, what's left of it is used. */
  private async access(): Promise<string> {
    const row = this.read<GrantOpen>("grant");
    if (!row || row.open.ended) throw new SignedOut("signed out");
    if (!this.refreshing && row.open.accessExpires - this.now() > RENEW_MS) return (await this.vault.open<GrantSealed>("grant", row.sealed)).access;
    try {
      return await this.refresh();
    } catch (error) {
      if (!(error instanceof GitHubError) || row.open.accessExpires - this.now() <= MINUTE) throw error;
      return (await this.vault.open<GrantSealed>("grant", row.sealed)).access;
    }
  }

  /** One renewal at a time: GitHub kills the old pair the moment it answers, so two at once would sign him out. */
  private refresh(): Promise<string> {
    return this.refreshing ??= this.refreshOnce().finally(() => { this.refreshing = undefined; });
  }

  private async refreshOnce(): Promise<string> {
    const row = this.read<GrantOpen>("grant");
    if (!row || row.open.ended) throw new SignedOut("signed out");
    const { generation, refreshSent } = row.open;
    const [held, app] = await Promise.all([this.vault.open<GrantSealed>("grant", row.sealed), this.credentials()]);
    if (!this.patch(generation, { refreshSent: refreshSent ?? this.now() })) throw new SignedOut("signed out");
    const reply = await this.renew(app, held.refresh).catch((error) => {
      if (error instanceof GitHubError && !error.lost && refreshSent === undefined) this.patch(generation, { refreshSent: undefined });
      throw error;
    });
    const refused = fields(reply.data).error;
    if (refused === "bad_refresh_token") {
      const late = this.now() >= row.open.refreshExpires;
      this.end(generation, late || refreshSent !== undefined ? "expired" : "revoked", refreshSent !== undefined);
      throw new SignedOut("signed out");
    }
    if (refused) {
      if (refused === "incorrect_client_credentials") this.appGone();
      this.patch(generation, { refreshSent });
      throw refused === "incorrect_client_credentials" ? new SignedOut("no app") : new GitHubError(400, "/login/oauth/access_token");
    }
    const next = this.tokens(reply);
    if (!next) throw new GitHubError(reply.status === 200 ? 408 : reply.status, "/login/oauth/access_token", undefined, true);
    const sealed = await this.vault.seal("grant", next.sealed);
    if (!this.patch(generation, { accessExpires: next.accessExpires, refreshExpires: next.refreshExpires, refreshSent: undefined }, sealed)) {
      await this.discard(this.grant() ? "token" : "grant", app, next);
      throw new SignedOut("signed out");
    }
    this.sql.exec("UPDATE github_tokens SET stale = 1");
    return next.sealed.access;
  }

  private renew(app: { id: string; secret: string }, refresh: string): Promise<GitHubReply> {
    return this.call("POST", `${GITHUB_WEB}/login/oauth/access_token`, { body: { client_id: app.id, client_secret: app.secret, grant_type: "refresh_token", refresh_token: refresh } });
  }

  /** The sign-in stopped working: its tokens aren't handed out again, and he's told why and what to do. */
  private end(generation: string, ended: "expired" | "revoked", lost = false): void {
    if (!this.patch(generation, { ended, ...(lost ? { lost: true as const } : {}), refreshSent: undefined }, "")) return;
    this.sql.exec("UPDATE github_tokens SET stale = 1");
    this.note("remy", "sign_in", undefined, lost ? "reply_lost" : ended);
  }

  /** A request as him. A token GitHub refuses is renewed once; refused again, he's signed out. */
  async asHim(method: string, path: string, call: Omit<GitHubCall, "token" | "basic"> = {}): Promise<GitHubReply> {
    const url = `${GITHUB_API}${path}`;
    const token = await this.access();
    const reply = await this.call(method, url, { ...call, token });
    if (reply.status !== 401) return reply;
    const current = this.read<GrantOpen>("grant");
    if (!current || current.open.ended) throw new SignedOut("signed out");
    const held = await this.vault.open<GrantSealed>("grant", current.sealed);
    const again = await this.call(method, url, { ...call, token: held.access === token ? await this.refresh() : held.access });
    if (again.status === 401) {
      const { generation } = current.open;
      if (this.grant()?.generation === generation) {
        this.cancelled++;
        await this.release(() => this.end(generation, "revoked"), generation);
      }
      this.deps.defer?.(this.sweep());
      throw new SignedOut("signed out");
    }
    return again;
  }

  /** Which accounts the app is installed on, asked again once the last answer is older than `maxAge`. A failed look keeps the last answer. */
  async check(maxAge = CHECK_MS): Promise<void> {
    const grant = this.grant();
    if (!grant || grant.ended || (grant.checked && this.now() - grant.checked < maxAge)) return;
    return this.checking ??= this.checkOnce(grant.generation).finally(() => { this.checking = undefined; });
  }

  private async checkOnce(generation: string): Promise<void> {
    this.asked = this.now();
    const app = this.app();
    const found: Installation[] = [];
    try {
      for (let page = 1; page <= PAGES; page++) {
        const { status, data } = await this.asHim("GET", `/user/installations?per_page=100&page=${page}`);
        const { installations } = fields(data);
        if (status !== 200 || !Array.isArray(installations)) throw new GitHubError(status === 200 ? 408 : status, "/user/installations");
        for (const value of installations) {
          const row = fields(value), account = fields(row.account);
          if (row.app_id !== app?.id || !integer(row.id) || !integer(account.id)) continue;
          found.push({ id: row.id, account: account.id, login: String(account.login ?? ""), selection: row.repository_selection === "all" ? "all" : "selected", permissions: (row.permissions ?? {}) as Permissions, suspended: !!row.suspended_at,
            ...(typeof row.html_url === "string" && row.html_url.startsWith(`${GITHUB_WEB}/`) ? { url: row.html_url } : {}) });
        }
        if (installations.length < 100) break;
      }
    } catch (error) {
      if (error instanceof SignedOut) return;
      throw error;
    }
    const listed = new Set(found.map(({ id }) => id));
    const suspended = (this.grant()?.suspended ?? []).filter((id) => !listed.has(id));
    if (this.grant()?.generation === generation && found.some((one) => !one.suspended)) this.sql.exec("INSERT OR IGNORE INTO github_state (name, sealed, open) VALUES ('used', '', '{}')");
    this.patch(generation, { installations: found, suspended, checked: this.now() });
  }

  // Signing out

  /** Remy stops using GitHub now, whatever GitHub says; the sign-in and every token made from it are revoked there, and tried again until they are. */
  async disconnect(): Promise<GitHubStatus> {
    this.cancelled++;
    const row = this.grant();
    await this.release(() => {
      this.deps.leaving?.();
      // Ending a working sign-in ends its tokens. Without one, and for a computer that left before, each token is owed on its own.
      const grant = this.grant();
      if (grant && !grant.ended) this.sql.exec("DELETE FROM github_tokens WHERE gone = 0");
      this.sql.exec("UPDATE github_tokens SET gone = ?", this.now());
      this.sql.exec("DELETE FROM github_state WHERE name = 'grant'");
      this.sql.exec("DELETE FROM github_flows");
    });
    if (row) this.note("remy", "sign_out", undefined, "ok");
    await this.sweep();
    if (row) this.tell();
    return this.status();
  }

  /** He says he did what a warning asked. That covers the one it was about, while it's still the one shown. */
  private removed(id: unknown): void {
    const shown = this.status().unconfirmed_id;
    if (shown !== undefined && id === shown) {
      this.note("remy", "revoke_grant", undefined, "removed_by_him");
      this.settle([shown]);
    }
  }

  /** Puts the sign-in with what's owed at GitHub and does `after` in the same step. */
  private async release(after: () => void, generation?: string): Promise<void> {
    const row = this.read<GrantOpen>("grant");
    const app = this.app();
    if (generation && row?.open.generation !== generation) return;
    if (row && !row.open.ended && app) {
      const [held, credentials] = await Promise.all([this.vault.open<GrantSealed>("grant", row.sealed), this.credentials(true)]);
      const sealed = await this.vault.seal("revoke", { ...held, accessExpires: row.open.accessExpires, clientId: credentials.id, clientSecret: credentials.secret } satisfies RevokeSealed);
      const current = this.read<GrantOpen>("grant");
      if (current?.sealed !== row.sealed) return this.release(after, generation);
      this.owe("grant", credentials, sealed, { sent: current.open.refreshSent });
    } else if (row?.open.lost && app) this.oweLost(app);
    after();
  }

  /** What's owed at GitHub, one row and one id for each sign-in or token from the time GitHub may have made it. `sent`: when a renewal of it went out whose answer never came. */
  private owe(kind: "grant" | "token", app: Credentials, sealed: string, { user = app.owner, sent = 0, id = crypto.randomUUID() as string, ends = this.now() + REFRESH_MS } = {}): void {
    this.sql.exec("INSERT OR REPLACE INTO github_revoke (id, kind, app, name, sealed, next, user, sent, ends) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, kind, app.id, app.name, sealed, this.now(), user, sent, ends);
  }

  /** GitHub may have a sign-in of the owner's whose tokens never got here, or is making one, for an account it hasn't named yet. Returns its id. */
  private oweLost(app: AppOpen, lost = LOST_TO_US): string {
    const id = crypto.randomUUID();
    const ends = this.now() + REFRESH_MS + (lost === BEING_MADE ? CODE_MS : 0);
    this.sql.exec("INSERT INTO github_revoke (id, kind, app, name, sealed, next, user, lost, ends) VALUES (?, 'grant', ?, ?, '', ?, ?, ?, ?)",
      id, app.clientId, app.name, lost === BEING_MADE ? this.now() + CODE_MS : ends, lost === BEING_MADE ? UNPROVEN : app.owner.id, lost, ends);
    this.deps.schedule?.();
    return id;
  }

  /** The only way anything stops being owed: by its id, on evidence about that very one. Whoever is watching hears what's left. */
  private settle(ids: string[]): void {
    for (const id of ids) this.sql.exec("DELETE FROM github_revoke WHERE id = ?", id);
    this.tell();
  }

  private async discard(kind: "grant" | "token", app: Credentials, { sealed, accessExpires }: { sealed: { access: string; refresh?: string }; accessExpires: number }, user?: number, id?: string): Promise<void> {
    if (kind === "grant") this.cancelled++;
    this.owe(kind, app, await this.vault.seal("revoke", { ...sealed, accessExpires, clientId: app.id, clientSecret: app.secret } satisfies RevokeSealed), { user, id, ...(sealed.refresh ? {} : { ends: accessExpires }) });
    await this.sweep();
  }

  /** An install left the home: the tokens it was given are never handed out again, and stop working. */
  async macGone(node: string): Promise<void> {
    this.sql.exec("UPDATE github_tokens SET gone = ? WHERE node = ? AND gone = 0", this.now(), node);
    if (this.nextSweep() === undefined) return;
    this.deps.schedule?.();
    await this.sweep();
  }

  /** Moves tokens whose Mac left to what's owed, each in one step. One that can't be read yet stays here until it can, or until it expires. */
  private async oweGone(): Promise<void> {
    for (;;) {
      this.sql.exec("DELETE FROM github_tokens WHERE gone > 0 AND expires <= ?", this.now());
      const row = this.sql.exec("UPDATE github_tokens SET gone = MIN(?, expires) WHERE id = (SELECT id FROM github_tokens WHERE gone > 0 AND gone <= ? LIMIT 1) RETURNING id, sealed, expires", this.now() + GONE_RETRY_MS, this.now()).toArray()[0];
      if (!row) return;
      try {
        const [app, access] = await Promise.all([this.credentials(true), this.vault.open<string>(`token:${row.id}`, String(row.sealed))]);
        const sealed = await this.vault.seal("revoke", { access, accessExpires: Number(row.expires), clientId: app.id, clientSecret: app.secret } satisfies RevokeSealed);
        if (this.sql.exec("DELETE FROM github_tokens WHERE id = ? RETURNING id", String(row.id)).toArray().length) this.owe("token", app, sealed, { ends: Number(row.expires) });
      } catch (error) {
        console.error(JSON.stringify({ event: "github_revoke_waiting", error: error instanceof Error ? error.name : "error" }));
      }
    }
  }

  /** When the home's alarm should next call sweep, or undefined when nothing is owed. */
  nextSweep(): number | undefined {
    const next = this.sql.exec("SELECT MIN(next) AS next FROM (SELECT next FROM github_revoke UNION ALL SELECT gone AS next FROM github_tokens WHERE gone > 0)").toArray()[0]?.next;
    return typeof next === "number" ? next : undefined;
  }

  /** Revokes what's owed at GitHub, leaving what it couldn't confirm for the alarm. */
  sweep(): Promise<void> {
    return this.sweeping ??= this.sweepOnce().finally(() => {
      this.sweeping = undefined;
      if (this.nextSweep() !== undefined) this.deps.schedule?.();
    });
  }

  private async sweepOnce(): Promise<void> {
    for (;;) {
      await this.oweGone();
      const row = this.sql.exec("SELECT id, kind, app, user, sealed, tries, sent, lost, ends FROM github_revoke WHERE next <= ? ORDER BY next LIMIT 1", this.now()).toArray()[0];
      if (!row) return;
      const id = String(row.id);
      const tries = Number(row.tries) + 1;
      this.sql.exec("UPDATE github_revoke SET tries = ?, next = MIN(?, ends) WHERE id = ?", tries, this.now() + Math.min(6 * HOUR, MINUTE * 2 ** Math.min(tries, 10)), id);
      const over = Number(row.ends) <= this.now();
      if (row.lost && !over) {
        this.sql.exec("UPDATE github_revoke SET lost = ?, next = ends WHERE id = ?", LOST_TO_US, id);
        this.tell();
        continue;
      }
      // Ending a sign-in ends everything its account had from the app by then.
      const same = row.kind === "grant" && row.user !== UNPROVEN ? this.sql.exec("SELECT id FROM github_revoke WHERE app = ? AND user = ?", String(row.app), Number(row.user)).toArray().map((one) => String(one.id)) : [id];
      const outcome = over ? "expired" : await this.revoke(id, row.kind === "grant" ? "grant" : "token", String(row.sealed), Number(row.sent), Number(row.ends)).catch(() => "unconfirmed" as const);
      this.note("remy", `revoke_${row.kind}`, undefined, outcome);
      if (outcome === "unknown") this.sql.exec("UPDATE github_revoke SET lost = ?, sealed = '', next = ends WHERE id = ?", LOST_TO_US, id);
      if (outcome === "unknown" || outcome === "unconfirmed") this.tell();
      else this.settle(outcome === "ok" ? same : [id]);
    }
  }

  /**
   * One try at ending what's owed. "ok": GitHub ended it. "dead": none of its tokens works any more. "unconfirmed": to
   * be tried again; a refusal (401 for the app's secret, 422 for too many asks) or no answer proves nothing. "unknown":
   * its tokens are spent, but a renewal whose answer was lost, or the app's secret changing, may have left it signed in.
   */
  private async revoke(id: string, kind: "grant" | "token", sealed: string, sent: number, ends: number): Promise<"ok" | "dead" | "unconfirmed" | "unknown"> {
    const held = await this.vault.open<RevokeSealed>("revoke", sealed);
    const app = { id: held.clientId, secret: held.clientSecret };
    const end = async (access: string) => (await this.call("DELETE", `${GITHUB_API}/applications/${encodeURIComponent(app.id)}/${kind}`, { basic: app, body: { access_token: access } })).status === 204;
    if (held.accessExpires > this.now()) {
      if (await end(held.access)) return "ok";
      if ((await this.call("GET", `${GITHUB_API}/user`, { token: held.access })).status !== 401) return "unconfirmed";
    }
    if (!held.refresh) return "dead";
    const renewing = (at: number, until: number) => this.sql.exec("UPDATE github_revoke SET sent = ?, ends = ? WHERE id = ?", at, until, id);
    renewing(this.now(), this.now() + REFRESH_MS);
    const reply = await this.renew(app, held.refresh).catch((error) => {
      if (error instanceof GitHubError && !error.lost) renewing(sent, ends);
      throw error;
    });
    const refused = fields(reply.data).error;
    if (refused) renewing(sent, ends);
    if (refused === "bad_refresh_token") return sent ? "unknown" : "dead";
    if (refused === "incorrect_client_credentials") {
      if (this.app()?.clientId === app.id) this.appGone();
      return "unknown";
    }
    const next = this.tokens(reply);
    if (!next) return "unconfirmed";
    const kept = await this.vault.seal("revoke", { ...held, ...next.sealed, accessExpires: next.accessExpires } satisfies RevokeSealed);
    this.sql.exec("UPDATE github_revoke SET sealed = ?, sent = 0 WHERE id = ?", kept, id);
    return await end(next.sealed.access) ? "ok" : "unconfirmed";
  }

  // Tokens for his Mac

  /** Answers one github.* message from a Mac. The reply can hold a token, so it goes to that socket and nowhere else. */
  async answer(message: GitHubMessage, asker: Asker): Promise<Record<string, unknown>> {
    const { type, id } = message;
    switch (type) {
      case "github.status":
        await this.check().catch(() => {});
        return { type: "github", id, ...this.given() };
      case "github.connect":
        if (!this.vault.ready) return { type, id, error: "unavailable", detail: NO_KEY };
        return { type, id, url: await this.connect() };
      case "github.disconnect":
        if (message.removed === true) this.removed(message.unconfirmed_id);
        else await this.disconnect();
        return { type: "github", id, ...this.given() };
      case "github.token": {
        const repository = typeof message.repository === "string" ? message.repository.slice(0, 200) : "";
        const reply = await this.token(message, repository, asker);
        return { type, id, host: "github.com", repository, ...reply };
      }
    }
  }

  private refuse(asker: Asker, repository: string | undefined, error: TokenRefusal, extra: { detail?: string; retry_after?: number } = {}) {
    this.note(asker.node.slice(0, 12), "token", repository, error);
    return { error, detail: DETAILS[error], ...extra };
  }

  private async token(message: GitHubMessage & { type: "github.token" }, repository: string, asker: Asker): Promise<Record<string, unknown>> {
    const needs = message.needs === undefined ? [] : message.needs;
    if (!REPOSITORY.test(repository) || (message.host !== undefined && message.host !== "github.com") || !Array.isArray(needs) || !needs.every((need) => Object.hasOwn(NEEDS, String(need)))) {
      return this.refuse(asker, undefined, "invalid");
    }
    const who = asker.node.slice(0, 12);
    const ask = `${repository.toLowerCase()}|${asker.git ? `git:${asker.git}` : [...new Set(needs.map(String))].sort().join(",")}`;
    if (message.refused === true) this.sql.exec("UPDATE github_tokens SET stale = 1 WHERE node = ? AND ask = ?", asker.node, ask);
    const kept = () => {
      const grant = this.grant();
      const row = grant && !grant.ended ? this.sql.exec("SELECT id, sealed, expires FROM github_tokens WHERE node = ? AND ask = ? AND stale = 0 AND gone = 0 AND expires > ? ORDER BY expires DESC LIMIT 1", asker.node, ask, this.now() + RENEW_MS).toArray()[0] : undefined;
      return row && this.vault.open<string>(`token:${row.id}`, String(row.sealed)).then((token) => ({ token, expires_at: new Date(Number(row.expires)).toISOString(), login: grant!.login }));
    };
    const again = asker.git && kept();
    if (again) return again;
    const used = this.sql.exec("SELECT COUNT(*) AS asks, SUM(outcome = 'minted') AS minted, MIN(at) AS first FROM github_audit WHERE who = ? AND what = 'token' AND outcome != 'rate_limited' AND at > ?", who, this.now() - HOUR).toArray()[0];
    const retry_after = Math.max(1, Math.ceil((Number(used.first ?? this.now() - HOUR + MINUTE) + HOUR - this.now()) / 1000));
    const going = [...this.minting.keys()].filter((key) => key.startsWith(`${asker.node}|`)).length;
    if (Number(used.asks) + going >= TOKEN_LIMITS.asks) return this.refuse(asker, repository, "rate_limited", { retry_after });
    const reused = kept();
    if (reused) {
      const reply = await reused;
      this.note(who, "token", repository, "reused");
      return reply;
    }
    const flight = `${asker.node}|${ask}`;
    const joined = this.minting.get(flight);
    if (joined) return joined;
    if (Number(used.minted) + going >= TOKEN_LIMITS.minted) return this.refuse(asker, repository, "rate_limited", { retry_after });
    const running = this.mint(repository, ask, needs.map(String), asker)
      .catch((error) => this.refusal(error, asker, repository)).finally(() => { this.minting.delete(flight); });
    this.minting.set(flight, running);
    return running;
  }

  /** Why a token couldn't be made, from what went wrong. */
  private refusal(error: unknown, asker: Asker, repository: string) {
    if (error instanceof GitHubError && error.retryAfter) return this.refuse(asker, repository, "rate_limited", { retry_after: error.retryAfter });
    const { state, detail } = this.status();
    if (error instanceof SignedOut && state !== "connected") return this.refuse(asker, repository, state, { detail });
    if (!(error instanceof GitHubError)) console.error(JSON.stringify({ event: "github_token_failed", error: error instanceof Error ? error.name : "error" }));
    return this.refuse(asker, repository, "unavailable");
  }

  private async mint(repository: string, ask: string, needs: string[], asker: Asker): Promise<Record<string, unknown>> {
    await this.check();
    const { state, detail } = this.status();
    if (state !== "connected") return this.refuse(asker, repository, state, { detail });
    const found = await this.repository(repository);
    if ("error" in found) return this.refuse(asker, repository, found.error);
    const wanted = asker.git ? { metadata: "read", contents: asker.git } : { ...CODING_PERMISSIONS, ...Object.assign({}, ...needs.map((need) => NEEDS[need])) } as Permissions;
    const required: Permissions = asker.git ? { contents: asker.git } : { contents: "write", pull_requests: "write", ...Object.assign({}, ...needs.map((need) => NEEDS[need])) };
    if (Object.entries(required).some(([name, level]) => !covers(found.permissions[name], level))) return this.refuse(asker, repository, "needs_permission");
    const permissions = Object.fromEntries(Object.entries(wanted).flatMap(([name, level]) => covers(found.permissions[name], level) ? [[name, level]] : found.permissions[name] ? [[name, "read"]] : []));
    const app = await this.credentials();
    const generation = this.grant()?.generation;
    let access = await this.access();
    const scope = () => this.call("POST", `${GITHUB_API}/applications/${encodeURIComponent(app.id)}/token/scoped`, { basic: app, body: { access_token: access, target_id: found.owner, repository_ids: [found.id], permissions } });
    let reply = await scope();
    if (reply.status === 404) {
      access = await this.refresh();
      reply = await scope();
    }
    if (reply.status === 401) {
      this.appGone();
      return this.refuse(asker, repository, "needs_app");
    }
    if (reply.status === 403 || reply.status === 422) return this.refuse(asker, repository, "no_access");
    const { token, expires_at } = fields(reply.data);
    if (reply.status !== 200 || typeof token !== "string" || !token) throw new GitHubError(reply.status, "/token/scoped");
    const grant = this.grant();
    const said = Date.parse(String(expires_at ?? ""));
    const expires = Math.min(Number.isFinite(said) ? said : Infinity, grant?.accessExpires ?? 0);
    if (!grant || grant.generation !== generation) {
      await this.discard("token", app, { sealed: { access: token }, accessExpires: Number.isFinite(said) ? said : this.now() + TOKEN_MS });
      return this.refuse(asker, repository, "signed_out");
    }
    const id = crypto.randomUUID();
    const sealed = await this.vault.seal(`token:${id}`, token);
    this.sql.exec("DELETE FROM github_tokens WHERE expires <= ?", this.now());
    this.sql.exec("INSERT INTO github_tokens (id, node, ask, sealed, expires) VALUES (?, ?, ?, ?, ?)", id, asker.node, ask, sealed, expires);
    if (!asker.live() || this.grant()?.generation !== generation) {
      await this.macGone(asker.node);
      return this.refuse(asker, repository, "signed_out");
    }
    this.note(asker.node.slice(0, 12), "token", repository, "minted");
    return { token, expires_at: new Date(expires).toISOString(), login: grant.login };
  }

  /** The repository by its own id (a renamed one still answers), if he can write to it and the app is installed on it. */
  private async repository(name: string): Promise<{ id: number; owner: number; permissions: Permissions } | { error: "no_access" | "suspended" }> {
    const { status, data } = await this.asHim("GET", `/repos/${name}`);
    if (status !== 200 && status !== 403 && status !== 404 && status !== 451) throw new GitHubError(status, "/repos");
    const repository = fields(data);
    if (status !== 200 || !integer(repository.id) || fields(repository.permissions).push !== true || repository.archived === true) return { error: "no_access" };
    const installation = this.grant()?.installations.find(({ account }) => account === fields(repository.owner).id);
    if (!installation) return { error: "no_access" };
    if (installation.suspended) return { error: "suspended" };
    const found = { id: repository.id, owner: installation.account, permissions: installation.permissions };
    if (installation.selection === "all") return found;
    for (let page = 1; page <= PAGES; page++) {
      const listed = await this.asHim("GET", `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`);
      const { repositories } = fields(listed.data);
      if (listed.status !== 200 || !Array.isArray(repositories)) throw new GitHubError(listed.status === 200 ? 408 : listed.status, "/user/installations/repositories");
      if (repositories.some((row: unknown) => fields(row).id === repository.id)) return found;
      if (repositories.length < 100) break;
    }
    return { error: "no_access" };
  }

  // What GitHub tells the home

  /**
   * One webhook delivery. The signature covers only the body, so a body seen before is dropped even under a new delivery
   * id. What's in it is a hint: the Mac reads the pull request again, and the home asks GitHub about its own access.
   */
  async event(headers: { event: string | null; delivery: string | null; signature: string | null }, body: string): Promise<number> {
    const app = this.vault.ready ? await this.credentials(true).catch(() => undefined) : undefined;
    if (!app) return 404;
    if (!(await signedByGitHub(app.webhook, headers.signature, body))) return 401;
    if (!headers.delivery || !/^[\w-]{8,100}$/.test(headers.delivery) || !headers.event) return 400;
    let data: Record<string, unknown>;
    try { data = fields(JSON.parse(body)); } catch { return 400; }
    this.sql.exec("DELETE FROM github_deliveries WHERE at < ?", this.now() - DELIVERIES_MS);
    if (!this.sql.exec("INSERT INTO github_deliveries (id, signature, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id", headers.delivery, headers.signature, this.now()).toArray().length) return 200;
    if (["installation", "installation_repositories", "github_app_authorization"].includes(headers.event)) {
      if (headers.event === "github_app_authorization" && data.action === "revoked") this.removedThere(app.id, fields(data.sender).id);
      this.accessChanged(headers.event, data);
      return 202;
    }
    const changes = changesIn(headers.event, data, this.now());
    if (changes.length) this.deps.hint?.(changes, headers.event === "pull_request" || headers.event === "pull_request_review");
    return 202;
  }

  /** Someone removed Remy in GitHub's settings. The notice doesn't say when, so it ends nothing by itself: what Remy can still check is checked now. */
  private removedThere(app: string, user: unknown): void {
    if (!Number.isSafeInteger(user)) return;
    this.sql.exec("UPDATE github_revoke SET next = ? WHERE lost = ? AND app = ? AND user = ?", this.now(), OURS, app, user as number);
    this.deps.defer?.(this.sweep());
  }

  private accessChanged(event: string, data: Record<string, unknown>): void {
    const grant = this.grant();
    if (!grant || grant.ended) return;
    const id = fields(data.installation).id;
    const suspended = event === "installation" && integer(id) && (data.action === "suspend" || data.action === "unsuspend")
      ? [...grant.suspended.filter((one) => one !== id), ...(data.action === "suspend" ? [id] : [])] : grant.suspended;
    this.sql.exec("UPDATE github_tokens SET stale = 1");
    this.patch(grant.generation, { suspended, ...(grant.checked ? { checked: 1 } : {}) });
    const looking = (this.checking ?? Promise.resolve()).catch(() => {}).then(() => this.check(0)).catch(() => {});
    this.deps.defer?.(looking);
  }
}

/** The pull requests an event is about, by repository, number and commit only: nobody's words are carried on. */
function changesIn(event: string, data: Record<string, unknown>, at: number): GitHubChange[] {
  const repository = fields(data.repository).full_name;
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) return [];
  const sha = (value: unknown) => typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value) ? { head: value } : {};
  const one = (kind: GitHubChange["kind"], value: unknown): GitHubChange[] => {
    const { number, head } = fields(value);
    return integer(number) ? [{ repository, pull_request: number, ...sha(fields(head).sha), kind, at }] : [];
  };
  switch (event) {
    case "pull_request": return one("pullRequest", data.pull_request);
    case "pull_request_review": return one("review", data.pull_request);
    case "pull_request_review_comment":
    case "pull_request_review_thread": return one("comment", data.pull_request);
    case "issue_comment": return fields(data.issue).pull_request ? one("comment", data.issue) : [];
    case "check_run": {
      const check = fields(data.check_run);
      const head = sha(check.head_sha);
      const pulls = Array.isArray(check.pull_requests) ? check.pull_requests.flatMap((value: unknown) => one("checks", value)) : [];
      return pulls.length ? pulls : "head" in head ? [{ repository, ...head, kind: "checks", at }] : [];
    }
    case "status": {
      const head = sha(data.sha);
      return "head" in head ? [{ repository, ...head, kind: "checks", at }] : [];
    }
    default: return [];
  }
}
