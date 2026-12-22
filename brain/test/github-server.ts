/**
 * A stand-in GitHub that follows docs.github.com for the endpoints the Remy App uses: manifest conversion, sign-in with
 * PKCE, refresh rotation, scoped tokens, installations, revocation, repositories, search and signed webhooks. `fault`
 * makes any request fail, hang, or act and then lose its answer. Nothing here reaches a network.
 */

import { createHash, createHmac } from "node:crypto";

export type Fault = "hang" | "lost" | { status: number; headers?: Record<string, string>; body?: unknown } | undefined;
interface Token { user: number; expires: number; parent?: string; repositories?: number[]; permissions?: Record<string, string> }
interface Repo { id: number; full_name: string; owner: number; push: boolean; archived?: boolean }

export const OWNER_ID = 101;
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers });
const s256 = (text: string) => createHash("sha256").update(text).digest("base64url");

export class StandInGitHub {
  now = 1_800_000_000_000;
  users = new Map([[OWNER_ID, "octo-owner"], [202, "octo-stranger"]]);
  app?: { id: number; slug: string; name: string; client_id: string; client_secret: string; webhook_secret: string; pem: string; owner: { id: number; login: string }; manifest: any };
  installations: { id: number; app_id: number; account: { id: number; login: string }; repository_selection: "all" | "selected"; permissions: Record<string, string>; suspended_at: string | null; html_url: string; repositories: number[] }[] = [];
  repos: Repo[] = [
    { id: 1, full_name: "octo-owner/first", owner: OWNER_ID, push: true },
    { id: 2, full_name: "octo-owner/second", owner: OWNER_ID, push: true },
    { id: 4, full_name: "octo-owner/locked", owner: OWNER_ID, push: false },
    { id: 3, full_name: "octo-friend/readable", owner: 303, push: false },
  ];
  items: any[] = [];
  tokens = new Map<string, Token>();
  refreshes = new Map<string, { access: string; user: number; expires: number }>();
  codes = new Map<string, { user: number; challenge: string; redirect: string }>();
  conversions = new Map<string, any>();
  /** Every request, without its credentials. */
  calls: { method: string; path: string; body?: any; version: string | null }[] = [];
  fault: (method: string, path: string, nth: number) => Fault = () => undefined;
  /** Holds a request's answer until it resolves. */
  hold: (path: string) => Promise<void> | undefined = () => undefined;
  private count = 0;

  private mint(prefix: string) { return `${prefix}_standin${String(++this.count).padStart(6, "0")}`; }
  seen(path: string) { return this.calls.filter((call) => call.path === path).length; }

  /** He presses Create GitHub App on the page the manifest was posted to; GitHub redirects with a code. */
  create(manifest: any, owner = OWNER_ID): string {
    const code = this.mint("code");
    this.conversions.set(code, { manifest, owner });
    return code;
  }

  /** He allows the app on the authorize page; GitHub redirects with a code. */
  allow(authorize: string, user = OWNER_ID): { code: string; state: string } {
    const query = new URL(authorize).searchParams;
    if (query.get("client_id") !== this.app?.client_id || query.get("code_challenge_method") !== "S256") throw new Error("bad authorize link");
    const code = this.mint("code");
    this.codes.set(code, { user, challenge: query.get("code_challenge")!, redirect: query.get("redirect_uri")! });
    return { code, state: query.get("state")! };
  }

  install(repositories: number[] | "all" = [1], account = { id: OWNER_ID, login: "octo-owner" }) {
    const row = { id: 900 + this.installations.length, app_id: this.app!.id, account, repository_selection: repositories === "all" ? "all" as const : "selected" as const,
      permissions: { ...this.app!.manifest.default_permissions }, suspended_at: null as string | null, html_url: "https://github.com/settings/installations/900", repositories: repositories === "all" ? [] : repositories };
    this.installations.push(row);
    return row;
  }

  revokeAll() { this.tokens.clear(); this.refreshes.clear(); }

  signed(body: string, webhookSecret = this.app!.webhook_secret) { return `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`; }

  private pair(user: number) {
    const access = this.mint("ghu"), refresh = this.mint("ghr");
    this.tokens.set(access, { user, expires: this.now + 28_800_000 });
    this.refreshes.set(refresh, { access, user, expires: this.now + 15_897_600_000 });
    return { access_token: access, expires_in: 28_800, refresh_token: refresh, refresh_token_expires_in: 15_897_600, scope: "", token_type: "bearer" };
  }

  private drop(access: string) {
    this.tokens.delete(access);
    for (const [token, row] of this.tokens) if (row.parent === access) this.tokens.delete(token);
  }

  fetch = async (to: string, init: RequestInit): Promise<Response> => {
    const url = new URL(to);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const headers = new Headers(init.headers);
    const path = url.pathname;
    this.calls.push({ method, path, body, version: headers.get("x-github-api-version") });
    const fault = this.fault(method, path, this.seen(path));
    if (fault === "hang") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    if (fault && fault !== "lost") return json(fault.body ?? { message: "stand-in fault" }, fault.status, fault.headers);
    const reply = url.host === "github.com" ? this.web(path, body) : url.host === "api.github.com" ? this.api(method, path, url.searchParams, body, headers) : json({}, 404);
    await this.hold(path);
    if (fault === "lost") throw new TypeError("connection lost");
    return reply;
  };

  private web(path: string, body: any): Response {
    if (path !== "/login/oauth/access_token") return json({}, 404);
    if (!this.app || body.client_id !== this.app.client_id || body.client_secret !== this.app.client_secret) return json({ error: "incorrect_client_credentials" });
    if (body.grant_type === "refresh_token") {
      const held = this.refreshes.get(body.refresh_token);
      if (!held || held.expires <= this.now) return json({ error: "bad_refresh_token" });
      this.refreshes.delete(body.refresh_token);
      this.drop(held.access);
      return json(this.pair(held.user));
    }
    const code = this.codes.get(body.code);
    this.codes.delete(body.code);
    if (!code || code.redirect !== body.redirect_uri || code.challenge !== s256(String(body.code_verifier))) return json({ error: "bad_verification_code" });
    return json(this.pair(code.user));
  }

  private api(method: string, path: string, query: URLSearchParams, body: any, headers: Headers): Response {
    const conversion = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (conversion) {
      const made = this.conversions.get(conversion[1]);
      this.conversions.delete(conversion[1]);
      if (!made || method !== "POST") return json({ message: "Not Found" }, 404);
      const n = ++this.count;
      this.app = { id: 7000 + n, slug: made.manifest.name.toLowerCase().replaceAll(" ", "-"), name: made.manifest.name, client_id: `Iv-standin-${n}`, client_secret: this.mint("clientsecret"), webhook_secret: this.mint("webhooksecret"),
        pem: "stand-in-private-key", owner: { id: made.owner, login: this.users.get(made.owner)! }, manifest: made.manifest };
      const { manifest: _, ...answer } = this.app;
      return json({ ...answer, html_url: `https://github.com/apps/${this.app.slug}` }, 201);
    }
    const application = /^\/applications\/([^/]+)\/(token\/scoped|token|grant)$/.exec(path);
    if (application) {
      if (!this.app || headers.get("authorization") !== `Basic ${btoa(`${this.app.client_id}:${this.app.client_secret}`)}` || application[1] !== this.app.client_id) return json({ message: "Bad credentials" }, 401);
      const held = this.tokens.get(body.access_token);
      if (!held || held.expires <= this.now) return json({ message: "Not Found" }, 404);
      if (application[2] === "token/scoped") {
        const install = this.installations.find(({ account }) => account.id === body.target_id);
        const covered = body.repository_ids.every((id: number) => install && (install.repository_selection === "all" || install.repositories.includes(id)));
        const allowed = Object.entries(body.permissions as Record<string, string>).every(([name, level]) => install?.permissions[name] === level || install?.permissions[name] === "write");
        if (held.parent || !covered || !allowed || install?.suspended_at) return json({ message: "Validation Failed" }, 422);
        const token = this.mint("ghu");
        this.tokens.set(token, { user: held.user, expires: held.expires, parent: body.access_token, repositories: body.repository_ids, permissions: body.permissions });
        return json({ id: this.count, token, expires_at: new Date(held.expires).toISOString() });
      }
      if (application[2] === "token") this.drop(body.access_token);
      else for (const [token, row] of this.tokens) if (row.user === held.user) { this.drop(token); for (const [refresh, r] of this.refreshes) if (r.user === held.user) this.refreshes.delete(refresh); }
      return json(undefined, 204);
    }
    const held = this.tokens.get(headers.get("authorization")?.replace("Bearer ", "") ?? "");
    if (!held || held.expires <= this.now) return json({ message: "Bad credentials" }, 401);
    if (path === "/user") return json({ id: held.user, login: this.users.get(held.user), url: "https://api.github.com/user" });
    const page = Number(query.get("page") ?? 1), size = Number(query.get("per_page") ?? 30);
    const slice = <T>(rows: T[]) => rows.slice((page - 1) * size, page * size);
    if (path === "/user/installations") return json({ total_count: this.installations.length, installations: slice(this.installations).map(({ repositories: _, ...row }) => row) });
    const chosen = /^\/user\/installations\/(\d+)\/repositories$/.exec(path);
    if (chosen) return json({ repositories: slice(this.installations.find(({ id }) => id === Number(chosen[1]))?.repositories ?? []).map((id) => ({ id })) });
    if (path === "/search/issues") {
      const q = query.get("q") ?? "";
      if (!/\bis:(pr|pull-request|issue)\b/.test(q)) return json({ message: "Validation Failed" }, 422);
      return json({ total_count: this.items.length, items: this.items });
    }
    const repo = this.repos.find(({ full_name }) => path === `/repos/${full_name}` || path.startsWith(`/repos/${full_name}/`));
    if (!repo) return json({ message: "Not Found" }, 404);
    if (path === `/repos/${repo.full_name}`) return json({ id: repo.id, full_name: repo.full_name, owner: { id: repo.owner }, permissions: { push: repo.push }, archived: repo.archived ?? false });
    if (method === "POST" && path.endsWith("/issues")) return json({ id: 56, number: 9, title: body.title, html_url: "https://github.com/octo-owner/first/issues/9" }, 201);
    if (method === "POST" && path.endsWith("/comments")) return json({ id: 55, body: body.body, html_url: "https://github.com/octo-owner/first/issues/1#issuecomment-55", url: "https://api.github.com/x", node_id: "n" }, 201);
    if (path.endsWith("/contents/docs/a.md")) return json({ name: "a.md", encoding: "base64", content: Buffer.from("héllo\n").toString("base64") });
    return json([]);
  }
}
