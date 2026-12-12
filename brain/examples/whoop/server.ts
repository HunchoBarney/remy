const callback = "/oauth/whoop/callback";
const scopes = "read:sleep read:recovery offline";
const start = "/oauth/whoop/start";
const provider = "https://provider.example";
const cookie = "__Host-remy-whoop";
const pending = "whoop:pending";
const grant = "whoop:grant";
const attemptMs = 10 * 60_000;
const encoder = new TextEncoder();

export interface ServerConfig {
  simulate?: boolean;
  owner: string;
  origin: string;
  clientId: string;
  clientSecret: string;
  tokenKey: string;
}

type WhoopSource = { account: string; node: string; conn: string };
type Session = WhoopSource & { verifiedMac: boolean; sharing: boolean };
export interface Host {
  session(conn: string): Session | undefined;
  admitted(source: WhoopSource): Promise<boolean>;
  notify(conn: string, status: Status): void;
  simulate(request: Request): Promise<Response>;
}

function sealKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256(text: string) {
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))));
}

type Attempt = WhoopSource & { digest: string; until: number; state?: string };
type Tokens = { access: string; refresh: string; until: number };
type Sealed = { node: string; iv: Uint8Array; data: ArrayBuffer; revoking?: boolean };
type Status = "setup" | "ready" | "pending" | "connected" | "reconnect" | "other_mac" | "revoking" | "denied" | "failed" | "expired";
type Metric = number | "missing" | "pending" | "unscorable";
type Reading = {
  ended: number; sleep: Metric; light?: number; deep?: number; rem?: number; performance?: number;
  recovery: Metric | "unavailable"; hrvMs?: number; restingBpm?: number;
};
type Latest = Reading | "missing" | "unavailable";
type WhoopRequest = { ticket: string } | { nonce: string; state: string; code?: string; error?: string };
type BrowserReply = { location: string; nonce: string } | { status: Status } | null;

function parseStep(url: URL, headers: Headers): WhoopRequest | null {
  const query = url.searchParams;
  const one = (name: string) => query.getAll(name).length === 1 ? query.get(name)! : "";
  if (url.pathname === start) {
    const ticket = one("ticket");
    return [...query].length === 1 && /^[\w-]{43}$/.test(ticket) ? { ticket } : null;
  }
  const cookies = (headers.get("cookie") ?? "").split(";").map((v) => v.trim()).filter((v) => v.startsWith(`${cookie}=`));
  const nonce = cookies[0]?.slice(cookie.length + 1);
  const state = one("state");
  if (cookies.length !== 1 || !/^[\w-]{43}$/.test(nonce) || !/^[\w-]{8}$/.test(state)
      || query.has("code") === query.has("error")
      || [...query.keys()].some((key) => !["state", "code", "error", "error_description", "error_hint", "error_uri", "scope"].includes(key))) return null;
  const code = one("code");
  const error = one("error");
  if (code && code.length <= 4096 && !/\s/.test(code)) return { nonce, state, code };
  return error ? { nonce, state, error } : null;
}

async function whoopBrowser(request: Request, origin: string, step: (input: WhoopRequest) => Promise<BrowserReply>): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "content-type": "text/plain; charset=utf-8" });
  const input = request.method === "GET" && url.origin === origin && !url.username && !url.password && !url.hash
    && (url.pathname === start || url.pathname === callback) ? parseStep(url, request.headers) : null;
  const reply = input && await step(input).catch(() => null);
  if (!reply) return new Response("Invalid or expired sign-in. Start again in Remy.", { status: 400, headers });
  const setCookie = (value: string, seconds: number) => headers.set("set-cookie", `${cookie}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  if ("location" in reply) {
    setCookie(reply.nonce, attemptMs / 1000);
    headers.set("location", reply.location);
    return new Response(null, { status: 302, headers });
  }
  setCookie("", 0);
  const result = reply.status === "connected" ? "WHOOP connected." : reply.status === "denied" ? "Permission declined." : "WHOOP didn't connect.";
  return new Response(`${result} Return to Remy.`, { headers });
}

async function api(host: Host, path: string, init: RequestInit) {
  const response = await host.simulate(new Request(provider + path, { ...init, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(6_000) }));
  if (response.status >= 300 && response.status < 400) throw new Error("Unexpected WHOOP redirect");
  return response;
}

function data(host: Host, path: string, access: string, method = "GET") {
  return api(host, "/developer/v2/" + path, { method, headers: { authorization: `Bearer ${access}` } });
}

class InvalidGrant extends Error {}
class Unauthorized extends Error {}

type RecordData = { id?: string; user_id?: number; cycle_id?: number; sleep_id?: string; nap?: boolean; end?: string; score_state?: string;
  score?: { stage_summary?: Record<string, unknown>; sleep_performance_percentage?: number; recovery_score?: number;
    hrv_rmssd_milli?: number; resting_heart_rate?: number } };

function percent(value?: number) {
  return typeof value === "number" && value >= 0 && value <= 100 ? value : undefined;
}

function metric(record: RecordData, value?: number): Metric {
  if (record.score_state === "PENDING_SCORE") return "pending";
  if (record.score_state === "UNSCORABLE") return "unscorable";
  return record.score_state === "SCORED" && value !== undefined ? value : "missing";
}

function sleepReading(sleep: RecordData, ended: number): Reading {
  const result: Reading = { ended, sleep: metric(sleep), recovery: "missing" };
  if (sleep.score_state !== "SCORED") return result;
  const performance = percent(sleep.score?.sleep_performance_percentage);
  if (performance !== undefined) result.performance = performance;
  const stages = sleep.score?.stage_summary;
  let total = 0;
  for (const [stage, key] of [["light", "light"], ["deep", "slow_wave"], ["rem", "rem"]] as const) {
    const ms = stages?.[`total_${key}_sleep_time_milli`];
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0 || ms > 86_400_000) continue;
    const previous = Math.round(total / 60_000);
    total += ms;
    result[stage] = Math.round(total / 60_000) - previous;
  }
  if (result.light !== undefined && result.deep !== undefined && result.rem !== undefined) result.sleep = Math.round(total / 60_000);
  return result;
}

async function latest(host: Host, access: string, live: () => boolean): Promise<Latest> {
  const since = Date.now() - 72 * 3600_000;
  const read = async (path: string) => {
    if (!live()) throw new Error("Closed");
    const response = await data(host, path, access);
    if (response.status === 401 || response.status === 403) throw new Unauthorized();
    return response;
  };
  const sleeps = await read(`activity/sleep?limit=5&start=${encodeURIComponent(new Date(since).toISOString())}`);
  if (!sleeps.ok) return "unavailable";
  const { records, next_token } = await sleeps.json<{ records: RecordData[]; next_token?: string }>();
  if (!Array.isArray(records)) return "unavailable";
  const sleep = records.find((entry) => entry?.nap !== true);
  if (sleep === undefined) return next_token ? "unavailable" : "missing";
  if (sleep?.nap !== false) return "unavailable";
  const ended = Date.parse(sleep.end ?? "");
  if (!sleep.id || !Number.isSafeInteger(sleep.cycle_id) || !Number.isSafeInteger(sleep.user_id)
      || !Number.isFinite(ended) || ended < since || ended > Date.now()) return "unavailable";
  const result = sleepReading(sleep, ended);
  let recovery: RecordData | null;
  try {
    const response = await read(`cycle/${sleep.cycle_id}/recovery`);
    if (response.status === 404) return result;
    if (!response.ok) return { ...result, recovery: "unavailable" };
    recovery = await response.json<RecordData | null>();
  } catch (error) {
    if (error instanceof Unauthorized || !live()) throw error;
    return { ...result, recovery: "unavailable" };
  }
  if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) return { ...result, recovery: "unavailable" };
  if (recovery.sleep_id !== sleep.id || recovery.user_id !== sleep.user_id || recovery.cycle_id !== sleep.cycle_id) return result;
  result.recovery = metric(recovery, percent(recovery.score?.recovery_score));
  if (recovery.score_state === "SCORED") {
    const { hrv_rmssd_milli: hrv, resting_heart_rate: resting } = recovery.score ?? {};
    if (typeof hrv === "number" && Number.isFinite(hrv) && hrv >= 0) result.hrvMs = Number(hrv.toFixed(1));
    if (typeof resting === "number" && Number.isFinite(resting) && resting > 0) result.restingBpm = resting;
  }
  return result;
}

export class PersonalWhoop {
  private tail = Promise.resolve();
  private closing = false;
  private generation = 0;
  private readonly kv;

  constructor(private readonly config: ServerConfig, private readonly host: Host, storage: Map<string, unknown>) {
    const prefix = JSON.stringify([config.owner, config.origin]) + ":";
    this.kv = {
      get: <T>(key: string) => structuredClone(storage.get(prefix + key)) as T | undefined,
      put: (key: string, value: unknown) => storage.set(prefix + key, structuredClone(value)),
      delete: (key: string) => storage.delete(prefix + key),
    };
  }

  private current(source: WhoopSource) {
    const session = this.host.session(source.conn);
    return !!session?.verifiedMac && !!source.node && !!source.conn && session.conn === source.conn && session.node === source.node
      && source.account === this.config.owner && session.account === source.account;
  }

  private async admitted(source: WhoopSource) {
    return this.current(source) && await this.host.admitted(source) && this.current(source);
  }

  async action(conn: string, action: "status" | "connect" | "latest" | "disconnect") {
    const session = this.host.session(conn);
    const error = { type: "error" } as const;
    if (!session || session.conn !== conn) return error;
    const source = { account: session.account, node: session.node, conn };
    const generation = this.generation;
    if (!await this.admitted(source) || generation !== this.generation) return error;
    const status = this.status(source.node, conn);
    if (action === "connect") return this.begin(source, () => this.current(source));
    if (action === "disconnect") {
      await this.disconnect().catch(() => {});
      return { status: this.status(source.node, conn) };
    }
    if (action !== "latest" || status !== "connected") return { status };
    const live = () => this.current(source) && this.host.session(conn)?.sharing === false;
    if (!live()) return { status, latest: "private" };
    const result = await this.read(source.node, live, () => this.admitted(source));
    if (!this.current(source)) return error;
    const after = this.status(source.node, conn);
    if (after !== "connected" || generation !== this.generation) return { status: after };
    return { status: after, latest: live() ? result : "private" };
  }

  async browser(request: Request) {
    return whoopBrowser(request, this.config.origin, async (input) => {
      let origin: WhoopSource | undefined;
      const reply = await this.step(input, async source => {
        if (!await this.admitted(source)) return false;
        origin = source;
        return true;
      });
      if (reply && "status" in reply && origin && this.current(origin)) this.host.notify(origin.conn, reply.status);
      return reply;
    });
  }

  async wipe(owner: string) {
    if (owner !== this.config.owner) throw new Error("Wrong account");
    await this.disconnect();
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private configured() {
    const { simulate, owner, origin, clientId, clientSecret, tokenKey } = this.config;
    return simulate === true && owner && /^https:\/\/[a-z0-9-]+\.example$/.test(origin) && clientId.trim()
      && clientSecret.trim() && /^[A-Za-z0-9+/]{43}=$/.test(tokenKey);
  }

  private status(node: string, conn?: string): Status {
    const saved = this.kv.get<Sealed>(grant);
    if (this.closing || saved?.revoking) return "revoking";
    if (!this.configured()) return saved ? "revoking" : "setup";
    if (saved) return saved.node === node ? "connected" : "other_mac";
    const attempt = this.kv.get<Attempt>(pending);
    if (attempt?.node === node) return attempt.until > Date.now() && (!conn || attempt.conn === conn) ? "pending" : "expired";
    return this.kv.get<Status>("whoop:state") ?? "ready";
  }

  private async begin(source: WhoopSource, live: () => boolean) {
    const generation = this.generation;
    const ticket = sealKey();
    const digest = await this.digest(ticket);
    const status = this.status(source.node);
    if (generation !== this.generation || !live() || !["ready", "pending", "reconnect", "failed", "denied", "expired"].includes(status)) return { status };
    this.generation++;
    const until = Date.now() + attemptMs;
    this.kv.put(pending, { ...source, digest, until } satisfies Attempt);
    return { status: "pending", until, url: `${this.config.origin}${start}?ticket=${ticket}` };
  }

  private digest(value: string) {
    return sha256(JSON.stringify([this.config.owner, this.config.origin, this.config.clientId, value]));
  }

  private async step(input: WhoopRequest, admit: (source: WhoopSource) => Promise<boolean>): Promise<BrowserReply> {
    if (!this.configured() || this.closing) return null;
    const digest = await this.digest("ticket" in input ? input.ticket : input.nonce);
    const attempt = this.kv.get<Attempt>(pending);
    if (this.kv.get(grant) || !attempt || digest !== attempt.digest || attempt.until <= Date.now()
        || attempt.state !== ("ticket" in input ? undefined : input.state)) return null;
    this.kv.delete(pending);
    const generation = this.generation;
    const current = async () => await admit(attempt) && !this.closing && generation === this.generation && attempt.until > Date.now();
    if (!await current()) return null;
    if ("ticket" in input) {
      const nonce = sealKey();
      const state = sealKey().slice(0, 8);
      const browserDigest = await this.digest(nonce);
      if (generation !== this.generation || this.kv.get(grant)) return null;
      this.kv.put(pending, { ...attempt, digest: browserDigest, state });
      const params = new URLSearchParams({ client_id: this.config.clientId, response_type: "code", redirect_uri: this.config.origin + callback, scope: scopes, state });
      return { location: `${provider}/oauth/oauth2/auth?${params}`, nonce };
    }
    return this.exclusive(async () => {
      if (generation !== this.generation || this.kv.get(grant)) return null;
      let status: Status = input.error === "access_denied" ? "denied" : "failed";
      if (input.code) {
        try {
          const tokens = await this.exchange(attempt.node, { grant_type: "authorization_code", redirect_uri: this.config.origin + callback, code: input.code });
          const saved = await this.seal(attempt.node, tokens);
          if (!await current().catch(() => false)) {
            await this.revoke(saved, tokens);
            return null;
          }
          this.kv.put(grant, saved);
          status = "connected";
        } catch { status = this.kv.get<Sealed>(grant)?.revoking ? "revoking" : "failed"; }
      }
      if (generation !== this.generation) return null;
      if (status === "connected" || status === "revoking") this.kv.delete("whoop:state");
      else this.kv.put("whoop:state", status);
      return { status };
    });
  }

  private async key() {
    return crypto.subtle.importKey("raw", Uint8Array.from(atob(this.config.tokenKey), (c) => c.charCodeAt(0)), "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  private params(node: string, iv: Uint8Array) {
    return { name: "AES-GCM", iv, additionalData: encoder.encode(JSON.stringify(["whoop", this.config.owner, this.config.origin, node, this.config.clientId])) };
  }

  private async seal(node: string, tokens: Tokens): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(this.params(node, iv), await this.key(), encoder.encode(JSON.stringify(tokens)));
    return { node, iv, data };
  }

  private async open(saved: Sealed): Promise<Tokens> {
    try {
      const bytes = await crypto.subtle.decrypt(this.params(saved.node, saved.iv), await this.key(), saved.data);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      this.kv.put(grant, { ...saved, revoking: true });
      throw new Error("WHOOP credential unavailable");
    }
  }

  private async exchange(node: string, params: Record<string, string>): Promise<Tokens> {
    const response = await api(this.host, "/oauth/oauth2/token", { method: "POST", body: new URLSearchParams({
      client_id: this.config.clientId, client_secret: this.config.clientSecret, ...params,
    }) });
    const body = await response.json<Record<string, unknown>>();
    if (!response.ok) {
      if (response.status === 400 && body.error === "invalid_grant") throw new InvalidGrant();
      throw new Error("Token exchange failed");
    }
    const { token_type, access_token, refresh_token, scope, expires_in } = body;
    const refresh = typeof refresh_token === "string" ? refresh_token : "";
    if (typeof access_token !== "string" || !access_token) {
      const saved = refresh ? await this.seal(node, { access: "", refresh, until: 0 }) : this.kv.get<Sealed>(grant);
      if (saved) this.kv.put(grant, { ...saved, revoking: true });
      throw new InvalidGrant();
    }
    const granted = typeof scope === "string" ? scope.trim().split(/\s+/).sort().join(" ") : "";
    const until = typeof expires_in === "number" && Number.isSafeInteger(expires_in) && expires_in > 0 ? Date.now() + 1000 * expires_in : 0;
    const tokens = { access: access_token, refresh, until };
    if (typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" || !tokens.refresh || !until || granted !== scopes.split(" ").sort().join(" ")) {
      await this.revoke(await this.seal(node, tokens), tokens);
      if (!this.closing && params.grant_type === "refresh_token") this.kv.put("whoop:state", "reconnect");
      throw new InvalidGrant();
    }
    return tokens;
  }

  private async refresh(saved: Sealed, tokens: Tokens) {
    const next = await this.exchange(saved.node, { grant_type: "refresh_token", refresh_token: tokens.refresh, scope: "offline" });
    this.kv.put(grant, { ...await this.seal(saved.node, next), revoking: saved.revoking || this.closing });
    return next;
  }

  private read(node: string, live: () => boolean, admitted: () => Promise<boolean>): Promise<Latest> {
    const generation = this.generation;
    const current = () => generation === this.generation && this.status(node) === "connected" && live();
    return this.exclusive(async () => {
      const saved = this.kv.get<Sealed>(grant);
      if (!saved || !current()) return "unavailable";
      try {
        let tokens = await this.open(saved);
        if (!current()) return "unavailable";
        const renew = tokens.until <= Date.now() + 15_000;
        if (renew) tokens = await this.refresh(saved, tokens);
        let result: Latest;
        try {
          result = await latest(this.host, tokens.access, current);
        } catch (error) {
          if (!(error instanceof Unauthorized) || renew || !current()) throw error;
          tokens = await this.refresh(saved, tokens);
          result = await latest(this.host, tokens.access, current);
        }
        return current() && await admitted() && current() ? result : "unavailable";
      } catch (error) {
        if (!current()) return "unavailable";
        if (error instanceof Unauthorized) {
          const stale = this.kv.get<Sealed>(grant)!;
          try { await this.revoke(stale, await this.open(stale)); } catch { return "unavailable"; }
        }
        if (error instanceof Unauthorized || error instanceof InvalidGrant) {
          this.kv.delete(grant);
          this.kv.put("whoop:state", "reconnect");
        }
        return "unavailable";
      }
    });
  }

  private async revoke(saved: Sealed, tokens: Tokens) {
    this.kv.put(grant, { ...saved, revoking: true });
    if ((await data(this.host, "user/access", tokens.access, "DELETE")).status !== 204) throw new Error("WHOOP revocation not confirmed");
    this.kv.delete(grant);
  }

  private disconnect() {
    this.generation++;
    this.closing = true;
    this.kv.delete(pending);
    this.kv.delete("whoop:state");
    const active = this.kv.get<Sealed>(grant);
    if (active) this.kv.put(grant, { ...active, revoking: true });
    return this.exclusive(async () => {
      try {
        const saved = this.kv.get<Sealed>(grant);
        if (!saved) return;
        let tokens = await this.open(saved);
        if (tokens.refresh && tokens.until <= Date.now() + 15_000) tokens = await this.refresh(saved, tokens);
        await this.revoke(this.kv.get<Sealed>(grant)!, tokens);
      } finally { this.closing = false; }
    });
  }
}
