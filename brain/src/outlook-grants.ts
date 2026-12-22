import type { Sql } from "./memory.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPES = new Set(["mail.read", "openid", "profile", "offline_access"]);
export const OUTLOOK_MAIL_USER_PREFIX = "remy-outlook-mail:";

export interface OutlookGrantRequest {
  user: string;
  config: string;
  project: string;
  account: string;
  attempt: string;
}

export interface OutlookProjectKeys {
  genericFingerprint: string;
  mailFingerprint: string;
}

export interface OutlookGrantIdentity {
  audience: string;
  issuer: string;
  tenant: string;
  principal: string;
  generation: string;
}

export interface OutlookMailBroker {
  outlookMailConfig(config: string, keys: OutlookProjectKeys): Promise<unknown>;
  outlookMailGrant(request: OutlookGrantRequest): Promise<unknown>;
}

export interface OutlookLink extends OutlookGrantRequest, OutlookGrantIdentity {
  id: string;
  keys: OutlookProjectKeys;
}

export interface OutlookConnectAttempt extends OutlookGrantRequest {
  linkId: string;
  audience: string;
  started: number;
  keys: OutlookProjectKeys;
}

function scopes(value: unknown, required: readonly string[]): boolean {
  if (!Array.isArray(value) || value.some((scope) => typeof scope !== "string")) return false;
  const granted = new Set<string>(value.map((scope: string) => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "")));
  return required.every((scope) => granted.has(scope)) && [...granted].every((scope) => SCOPES.has(scope));
}

export function outlookMailConfig(value: unknown, config: string, keys: OutlookProjectKeys): { audience: string; project: string } | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Partial<OutlookProjectKeys> & { config?: unknown; audience?: unknown; genericProject?: unknown; mailProject?: unknown; requestedScopes?: unknown };
  const projectId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
  if (row.config === config && row.genericFingerprint === keys.genericFingerprint && row.mailFingerprint === keys.mailFingerprint
    && projectId(row.genericProject) && projectId(row.mailProject) && row.genericProject !== row.mailProject
    && typeof row.audience === "string" && UUID.test(row.audience)
    && scopes(row.requestedScopes, ["mail.read", "openid", "profile", "offline_access"])) return { audience: row.audience, project: row.mailProject };
}

export function outlookGrant(value: unknown, request: OutlookGrantRequest, audience: string): OutlookGrantIdentity | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Partial<OutlookGrantRequest & OutlookGrantIdentity> & { requestedScopes?: unknown; grantedScopes?: unknown };
  if (row.user !== request.user || row.config !== request.config || row.project !== request.project || row.account !== request.account || row.attempt !== request.attempt
    || row.audience !== audience || !UUID.test(audience) || typeof row.tenant !== "string" || !UUID.test(row.tenant)
    || row.issuer !== `https://login.microsoftonline.com/${row.tenant}/v2.0` || typeof row.principal !== "string" || !UUID.test(row.principal)
    || typeof row.generation !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.generation)
    || !scopes(row.requestedScopes, ["mail.read", "openid", "profile", "offline_access"]) || !scopes(row.grantedScopes, ["mail.read"])) return;
  return { audience, issuer: row.issuer, tenant: row.tenant, principal: row.principal, generation: row.generation };
}

export class OutlookLinks {
  /** `retired` hears of each link that is gone, in the same step that cleared or replaced it. */
  constructor(private readonly sql: Sql, private readonly retired: (id: string) => void) {
    sql.exec("CREATE TABLE IF NOT EXISTS outlook_mail_links (account TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS outlook_mail_pending (slot INTEGER PRIMARY KEY, attempt TEXT NOT NULL, value TEXT)");
  }

  list(): OutlookLink[] {
    return this.sql.exec("SELECT value FROM outlook_mail_links").toArray().map(({ value }) => JSON.parse(String(value)) as OutlookLink);
  }

  get(id: string): OutlookLink | undefined {
    const row = this.sql.exec("SELECT value FROM outlook_mail_links WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(String(row.value)) as OutlookLink : undefined;
  }

  currentAttempt(attempt: string): boolean {
    return this.sql.exec("SELECT 1 FROM outlook_mail_pending WHERE slot = 1 AND attempt = ?", attempt).toArray().length === 1;
  }

  begin(attempt: string): void {
    this.sql.exec("INSERT OR REPLACE INTO outlook_mail_pending (slot, attempt) VALUES (1, ?)", attempt);
  }

  ready(pending: OutlookConnectAttempt): boolean {
    return this.sql.exec("UPDATE outlook_mail_pending SET value = ? WHERE slot = 1 AND attempt = ? RETURNING slot", JSON.stringify(pending), pending.attempt).toArray().length === 1;
  }

  pending(): OutlookConnectAttempt | undefined {
    const row = this.sql.exec("SELECT value FROM outlook_mail_pending WHERE slot = 1").toArray()[0];
    return row?.value ? JSON.parse(String(row.value)) as OutlookConnectAttempt : undefined;
  }

  finish(attempt: string, pending?: OutlookConnectAttempt, identity?: OutlookGrantIdentity): boolean {
    if (!this.sql.exec("DELETE FROM outlook_mail_pending WHERE slot = 1 AND attempt = ? RETURNING slot", attempt).toArray().length) return false;
    if (!pending || !identity) return true;
    const { user, config, project, account, keys } = pending;
    const link = { user, config, project, account, attempt, keys, ...identity, id: pending.linkId ?? crypto.randomUUID() } satisfies OutlookLink;
    this.change(() => this.sql.exec("INSERT OR REPLACE INTO outlook_mail_links (account, id, value) VALUES (?, ?, ?)", link.account, link.id, JSON.stringify(link)));
    return true;
  }

  remove(id: string, account: string): boolean {
    return this.change(() => this.sql.exec("DELETE FROM outlook_mail_links WHERE id = ? AND account = ? RETURNING id", id, account).toArray().length === 1);
  }

  clear(): void {
    this.sql.exec("DELETE FROM outlook_mail_pending");
    this.change(() => this.sql.exec("DELETE FROM outlook_mail_links"));
  }

  /** The one way the links change. */
  private change<T>(run: () => T): T {
    const before = this.list();
    const result = run();
    for (const { id } of before) if (!this.get(id)) this.retired(id);
    return result;
  }
}
