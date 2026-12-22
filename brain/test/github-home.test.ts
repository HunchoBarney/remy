import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, mock, test } from "node:test";
import { StandInGitHub } from "./github-server.ts";
import { rpcStub } from "./rpc.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const index = await import("../src/index.ts");
const { Directory, Home } = index;
const { GrantedApps } = await import("../src/core/grants.ts");
const worker = index.default;

const BASE = "https://brain.example.test";
const MAC = "a".repeat(64), OTHER = "b".repeat(64);
const ON = { GITHUB_APP: "on", GITHUB_APP_KEY: "k".repeat(40) };
const PULL = { id: 77, number: 4, title: "Fix the thing", repository_url: "https://api.github.com/repos/octo-owner/first", html_url: "https://github.com/octo-owner/first/pull/4", updated_at: "2027-01-10T00:00:00Z", user: { login: "octo-friend" } };

const logged: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  logged.length = 0;
  for (const level of ["log", "warn", "error"] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
});
afterEach(() => { mock.restoreAll(); globalThis.fetch = realFetch; });

function setup(env: Record<string, unknown> = ON, name = "owner") {
  const hub = new StandInGitHub();
  hub.now = Date.now();
  hub.items = [PULL];
  const stored = new Map<string, unknown>(), work: Promise<unknown>[] = [], sockets: any[] = [];
  const composio = { github: true, ran: [] as string[], deleted: 0, /** Its account list stops answering once something was deleted. */ breaks: false };
  globalThis.fetch = (async (to: string | URL | Request, init: RequestInit = {}) => {
    const url = String(to instanceof Request ? to.url : to);
    if (/^https:\/\/(api\.)?github\.com\//.test(url)) return hub.fetch(url, init);
    assert.ok(url.startsWith("https://backend.composio.dev/"), `unexpected request to ${url}`);
    const path = url.replace(/^https:\/\/backend\.composio\.dev\/api\/v[\d.]+/, "");
    const row = { id: "ca_old", user_id: name, toolkit: { slug: "github" }, status: "ACTIVE", state: { val: { displayName: "old-login" } } };
    if (init.method === "DELETE") { composio.github = false; composio.deleted++; return new Response(null, { status: 204 }); }
    if (composio.breaks && composio.deleted && path.startsWith("/connected_accounts")) return Response.json({ error: { message: "down" } }, { status: 500 });
    if (path.startsWith("/connected_accounts")) return Response.json({ items: composio.github ? [row] : [] });
    if (path.startsWith("/tools/")) return Response.json({ toolkit: { slug: "github", name: "GitHub" } });
    if (path.endsWith("/session")) return Response.json({ session_id: "trs_1" }, { status: 201 });
    if (path.includes("/toolkits")) return Response.json({ items: [{ slug: "github", name: "GitHub", connected_account: composio.github ? { id: "ca_old" } : null }] });
    if (path.endsWith("/execute")) {
      composio.ran.push(JSON.parse(String(init.body)).tool_slug);
      return Response.json({ result_type: "completed", data: { successful: true, data: { items: [PULL] } } });
    }
    return Response.json({}, { status: 500 });
  }) as typeof fetch;
  const directory = { home: async () => name, kindOf: async (_: string, said: string) => said, milestone: async () => {}, homeInstalls: async () => [], callsTake: async (_h: string, _s: string, count: number) => ({ granted: count }), deviceRemove: async () => "removed", spendCheck: async () => ({ held: 0 }), spendCharge: async () => {} };
  let alarm: number | null = null;
  const home = new Home({
    storage: {
      sql: memorySql(), transactionSync: <T>(run: () => T): T => run(),
      kv: { get: (key: string) => structuredClone(stored.get(key)), put: (key: string, value: unknown) => void stored.set(key, structuredClone(value)) },
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => { for (const [k, v] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) stored.set(k, structuredClone(v)); },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async (at: number) => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; }, deleteAll: async () => stored.clear(),
    },
    getWebSockets: () => sockets.filter((ws) => !ws.closed.length),
    waitUntil: (p: Promise<unknown>) => work.push(p.catch(() => {})),
  } as never, { BRAIN_URL: BASE, COMPOSIO_API_KEY: "test-only", DIRECTORY: { idFromName: String, get: () => directory }, ...env } as never) as any;
  stored.set("homeName", name);
  const connect = (attachment: Record<string, unknown> = {}) => {
    let state: Record<string, unknown> = { home: name, node: MAC, conn: crypto.randomUUID(), kind: "mac", keyed: true, timeZone: "UTC", ...attachment };
    const ws = { sent: [] as any[], closed: [] as number[], readyState: 1, serializeAttachment: (value: any) => { state = structuredClone(value); }, deserializeAttachment: () => structuredClone(state),
      send: (text: string) => ws.sent.push(JSON.parse(text)), close: (code: number) => ws.closed.push(code) };
    sockets.push(ws);
    return ws;
  };
  const settle = async () => { while (work.length) await work.shift(); };
  const say = async (ws: any, message: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    await home.webSocketMessage(ws, JSON.stringify({ id, ...message }));
    await settle();
    return ws.sent.find((frame: any) => frame.id === id);
  };
  const routed = { ...env, DIRECTORY: { idFromName: String, get: () => directory }, HOME: { idFromName: String, get: (id: string) => { assert.equal(id, "owner"); return rpcStub(home); } } };
  const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(path.startsWith("http") ? path : `${BASE}${path}`, init), routed as never);
  return { hub, home, stored, composio, connect, say, settle, visit, get alarm() { return alarm; } };
}
type Setup = ReturnType<typeof setup>;
const hello = { type: "hello", capabilities: ["github.v1"], device: { kind: "mac", name: "Mac" }, tools: [] };

/** From the Mac's Connect to a working connection, through the Worker's own pages as a browser would. */
async function signIn(f: Setup, ws: any, repositories: number[] | "all" = [1]) {
  const { url } = await f.say(ws, { type: "github.connect" });
  const first = await f.visit(url);
  const cookie = first.headers.get("set-cookie")!.split(";")[0];
  const page = await first.text();
  const state = decodeURIComponent(/state=([^"]+)"/.exec(page)![1]);
  const manifest = JSON.parse(/name=manifest value="([^"]+)"/.exec(page)![1].replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
  const headers = { cookie };
  const created = await f.visit(`/v1/github/created?code=${f.hub.create(manifest)}&state=${state}`, { headers });
  assert.equal(created.status, 303);
  const { code, state: signed } = f.hub.allow(created.headers.get("location")!);
  const back = await f.visit(`/v1/github/callback?code=${code}&state=${signed}`, { headers });
  f.hub.install(repositories);
  const install = new URL(back.headers.get("location")!).searchParams.get("state");
  const done = await f.visit(`/v1/github/installed?installation_id=1&setup_action=install&state=${install}`, { headers });
  await f.settle();
  return { first, page, done };
}

test("off, the pages answer 404, the Mac isn't told, its messages are ignored and GitHub stays with Composio", async () => {
  const f = setup({});
  for (const path of ["/v1/github/start?ticket=x", "/v1/github/created", "/v1/github/callback", "/v1/github/installed"]) assert.equal((await f.visit(path)).status, 404);
  assert.equal((await f.visit("/v1/github/events", { method: "POST", body: "{}" })).status, 404);
  const ws = f.connect();
  await f.say(ws, hello);
  assert.equal(ws.sent.find((frame) => frame.type === "features").types.includes("github.app"), false);
  assert.equal(await f.say(ws, { type: "github.status" }), undefined);
  const { apps } = await f.say(ws, { type: "apps.list" });
  assert.deepEqual(apps.map((app: any) => [app.slug, app.account]), [["github", "old-login"]]);
  await f.home.alarm();
  assert.equal(f.hub.calls.length, 0);
});

test("only the owner's Mac on a proven key is offered GitHub, and no other socket gets an answer or a hint", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  assert.ok(mac.sent.find((frame) => frame.type === "features").types.includes("github.app"));
  await signIn(f, mac);
  for (const attachment of [{ keyed: false, node: OTHER }, { kind: "ios", node: OTHER }]) {
    const ws = f.connect(attachment);
    await f.say(ws, { ...hello, device: { kind: attachment.kind ?? "mac", name: "Other" } });
    assert.equal(ws.sent.find((frame) => frame.type === "features").types.includes("github.app"), false);
    const reply = await f.say(ws, { type: "github.token", repository: "octo-owner/first" });
    assert.equal(reply.type, "error");
    if (attachment.keyed === false) assert.equal(reply.error, "device_key_required");
    assert.equal(ws.sent.some((frame) => frame.type.startsWith("github")), false);
  }
  const tester = setup(ON, "acct_0123456789abcdef0123");
  const ws = tester.connect();
  await tester.say(ws, hello);
  assert.equal(ws.sent.find((frame) => frame.type === "features").types.includes("github.app"), false);
  assert.equal(await tester.say(ws, { type: "github.connect" }), undefined);
  assert.equal(tester.hub.calls.length, 0);
});

test("connecting from the Mac ends connected, moves GitHub to the App once, and pushes the change", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  assert.equal((await f.say(mac, { type: "github.status" })).state, "needs_app");
  const { first, page, done } = await signIn(f, mac);
  assert.match(page, /will also be able to change GitHub Actions and workflow files.*only when a task asks for it/);
  assert.ok(page.indexOf("workflow files") < page.indexOf("Continue on GitHub"), "said before he goes on");
  assert.match(first.headers.get("content-security-policy")!, /default-src 'none'.*form-action https:\/\/github\.com/);
  assert.match(first.headers.get("set-cookie")!, /^__Host-.*Secure; HttpOnly; SameSite=Lax/);
  assert.equal(/ghu_|ghr_|clientsecret|webhooksecret/.test(page + await done.text()), false);
  assert.equal(done.status, 200);
  assert.equal(mac.sent.filter((frame) => frame.type === "github").at(-1).state, "connected");
  const listed = await f.say(mac, { type: "apps.list" });
  assert.deepEqual(listed.apps.map((app: any) => [app.slug, app.status, app.account]), [["github", "connected", "octo-owner"]]);
  const feed = await f.say(mac, { type: "feed.get" });
  assert.deepEqual(feed.items.map((item: any) => item.id), ["github:77"]);
  assert.deepEqual(f.composio.ran, [], "the old connection isn't read");
  assert.equal(f.composio.deleted, 0, "and is still there to go back to");
});

test("a token reaches the Mac that asked, and nothing else", async () => {
  const f = setup();
  const mac = f.connect(), second = f.connect({ node: OTHER });
  await f.say(mac, hello);
  await f.say(second, hello);
  await signIn(f, mac);
  const reply = await f.say(mac, { type: "github.token", repository: "octo-owner/first" });
  assert.match(reply.token, /^ghu_/);
  const everywhere = JSON.stringify(second.sent) + JSON.stringify([...f.stored]) + logged.join("\n");
  assert.equal(everywhere.includes("ghu_"), false);
  await f.say(mac, { type: "device.remove", device: OTHER });
  assert.ok(f.hub.tokens.has(reply.token));
  mac.closed.push(1006);
  await f.home.installSignedOut(MAC);
  await f.settle();
  assert.equal(f.hub.tokens.has(reply.token), false, "signing the Mac out ends its token");
});

test("removing a Mac on the dashboard ends its token while it's offline, and isn't done until the home has heard", async () => {
  for (const PC_SIGN_IN of ["off", "on"]) {
    const f = setup();
    const mac = f.connect(), second = f.connect({ node: OTHER });
    await f.say(mac, hello);
    await f.say(second, hello);
    await signIn(f, second);
    const { token } = await f.say(mac, { type: "github.token", repository: "octo-owner/first" });
    mac.closed.push(1006);
    let up = false;
    const directory = new Directory({ storage: { sql: memorySql(), getAlarm: async () => null, setAlarm: async () => {} }, waitUntil: () => {} } as never, {
      PC_SIGN_IN, KEYS_ADMIN: { revoke: async () => ({ ok: true, revoked: true }) },
      HOME: { idFromName: String, get: () => { if (!up) throw new Error("unreachable"); return rpcStub(f.home); } },
    } as never) as any;
    directory.accounts.bind(MAC, "owner");
    const remove = async () => (await directory.admin(new Request(`${BASE}/admin/installs/${MAC}/revoke`, { method: "POST" }), "binding")).status;
    assert.equal(await remove(), 502, PC_SIGN_IN);
    assert.equal(directory.accounts.home(MAC), "owner", "it's still there to remove");
    up = true;
    if (PC_SIGN_IN === "on") await directory.alarm();
    else assert.equal(await remove(), 200);
    await f.settle();
    assert.equal(directory.accounts.home(MAC), null);
    assert.equal(f.hub.tokens.has(token), false, PC_SIGN_IN);
  }
});

test("a signed webhook hints his Mac and rereads reviews; an unsigned one does nothing", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await signIn(f, mac);
  await f.say(mac, { type: "feed.get" });
  const searches = f.hub.seen("/search/issues");
  const body = JSON.stringify({ repository: { full_name: "octo-owner/first" }, pull_request: { number: 4, title: "private words" } });
  const post = (signature: string) => f.visit("/v1/github/events", { method: "POST", body, headers: { "x-github-event": "pull_request", "x-github-delivery": "delivery-1", "x-hub-signature-256": signature } });
  assert.equal((await post("sha256=" + "0".repeat(64))).status, 401);
  assert.equal(mac.sent.some((frame) => frame.type === "github.changed"), false);
  assert.equal((await post(f.hub.signed(body))).status, 202);
  const { at, ...hint } = mac.sent.find((frame) => frame.type === "github.changed");
  assert.deepEqual(hint, { type: "github.changed", repository: "octo-owner/first", pull_request: 4, kind: "pullRequest" });
  await f.say(mac, { type: "feed.get" });
  assert.equal(f.hub.seen("/search/issues"), searches + 1);
  assert.equal((await f.visit("/v1/github/events", { method: "POST", body: "{}" })).status, 400);
  assert.equal((await f.visit("/v1/github/events")).status, 404);
});

test("disconnecting ends the App and the old connection, and nothing comes back by itself", async () => {
  for (const type of ["github.disconnect", "apps.disconnect", "apps.remove"]) {
    const f = setup();
    const mac = f.connect();
    await f.say(mac, hello);
    await signIn(f, mac);
    const key = (await f.say(mac, { type: "apps.list" })).apps[0].accounts[0].key;
    const reply = await f.say(mac, { type, slug: "github", key });
    assert.notEqual(reply.type, "error", type);
    assert.equal(f.hub.refreshes.size, 0, type);
    assert.equal(f.composio.deleted, 1, type);
    assert.equal((await f.say(mac, { type: "github.status" })).state, "signed_out", type);
    assert.deepEqual((await f.say(mac, { type: "apps.list" })).apps, [], type);
  }
});

test("his word that he removed Remy on GitHub never signs a working connection out", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await signIn(f, mac);
  assert.equal((await f.say(mac, { type: "github.disconnect", removed: true, unconfirmed_id: "x" })).state, "connected");
  assert.equal((await f.say(mac, { type: "github.status" })).state, "connected");
  assert.equal(f.composio.deleted, 0);
});

test("a revocation GitHub didn't confirm is retried by the home's alarm", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await signIn(f, mac);
  f.hub.fault = (_method, path) => path.endsWith("/grant") ? { status: 503 } : undefined;
  assert.match((await f.say(mac, { type: "github.disconnect" })).detail, /hasn't confirmed/);
  const retry = Date.now() + 3 * 60_000;
  assert.ok(f.alarm && f.alarm <= retry);
  f.hub.fault = () => undefined;
  mock.timers.enable({ apis: ["Date"], now: retry + 1 });
  try { await f.home.alarm(); await f.settle(); } finally { mock.timers.reset(); }
  assert.equal(f.hub.refreshes.size, 0);
});

test("the old Settings Connect starts the same sign-in on his Mac", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  assert.match((await f.say(mac, { type: "apps.connect", slug: "github" })).url, new RegExp(`^${BASE}/v1/github/start\\?ticket=`));
});

test("before the App has worked, reviews still come from the old connection", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await f.say(mac, { type: "github.connect" });
  assert.deepEqual((await f.say(mac, { type: "feed.get" })).items.map((item: any) => item.id), ["github:77"]);
  assert.deepEqual(f.composio.ran, ["GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS"]);
  assert.deepEqual((await f.say(mac, { type: "apps.list" })).apps.map((app: any) => app.account), ["old-login"]);
});

test("wiping the home revokes the sign-in first, and keeps everything to try again when GitHub refuses", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await signIn(f, mac);
  f.hub.fault = (_method, path) => path.endsWith("/grant") ? { status: 503 } : undefined;
  await assert.rejects(f.home.wipe("owner"), /not revoked yet/);
  f.hub.fault = () => undefined;
  mock.timers.enable({ apis: ["Date"], now: f.hub.now + 10 * 60_000 });
  try { await f.home.wipe("owner"); } finally { mock.timers.reset(); }
  assert.equal(f.hub.refreshes.size, 0);
});

test("an approved GitHub change stopped, withdrawn or already used before it leaves is never sent", async () => {
  const args = { owner: "octo-owner", repo: "first", issue_number: 1, body: "hi" };
  const action = { tool: "GITHUB_CREATE_AN_ISSUE_COMMENT", arguments: args };
  const path = "/repos/octo-owner/first/issues/1/comments";
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  await signIn(f, mac);
  const run = async (canDispatch?: () => boolean, approval?: object) =>
    (await f.home.apps("owner", true, canDispatch, approval)).run(action).then((result: any) => result.ok, (error: Error) => error.name);
  const approval = (extra: object = {}) => ({ action, checks: new Set<Promise<void>>(), ...extra }) as any;

  let live = true;
  mock.timers.enable({ apis: ["Date"], now: f.hub.now + 8 * 60 * 60_000 - 20 * 60_000 });
  f.hub.now = Date.now();
  f.hub.hold = (at) => { if (at.endsWith("/access_token")) live = false; return undefined; };
  try { assert.equal(await run(() => live, approval()), "Refusal", "stopped while his sign-in was being renewed"); } finally { mock.timers.reset(); }
  assert.equal(await run(undefined, approval({ withdrawn: true })), "Refusal");
  const checked = approval();
  checked.checks.add(new Promise<void>((resolve) => setTimeout(resolve, 30)).then(() => { checked.checks.clear(); checked.withdrawn = true; }));
  assert.equal(await run(undefined, checked), "Refusal", "withdrawn by a check still running");
  assert.equal(await run(undefined, approval({ batches: [][Symbol.iterator](), batch: { args: "{}", count: 1, used: false } })), "Refusal");
  assert.equal(f.hub.seen(path), 0);

  const once = approval();
  assert.equal(await run(() => true, once), true);
  assert.equal(once.dispatched, true);
  assert.equal(await run(() => true, once), "Refusal");
  assert.equal(f.hub.seen(path), 1);
});

test("a bot uses the same connection only as far as he let it, and never the old account's grant", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, hello);
  const old = (await f.say(mac, { type: "apps.list" })).apps[0].accounts[0].key;
  await signIn(f, mac);
  const { key } = (await f.say(mac, { type: "apps.list" })).apps[0].accounts[0];
  const apps = await f.home.apps("owner");
  const bot = (connections: object[]) => new GrantedApps(apps, { name: "Reviewer", tools: ["apps"], connections } as never);
  const read = { tool: "GITHUB_GET_A_REPOSITORY", arguments: { owner: "octo-owner", repo: "first" } };
  const write = { tool: "GITHUB_CREATE_AN_ISSUE_COMMENT", arguments: { owner: "octo-owner", repo: "first", issue_number: 1, body: "hi" } };
  const reader = bot([{ app: "github", key, access: "read" }]);
  assert.equal((await reader.run(read)).ok, true);
  assert.deepEqual((await reader.connected()).map(({ slug }) => slug), ["github"]);
  assert.match((await reader.run(write)).text, /may only read/);
  assert.match((await bot([]).run(read)).text, /isn't allowed/);
  await assert.rejects(bot([{ app: "github", key: old, access: "write" }]).run(write), /isn't connected any more/);
  await assert.rejects(apps.execute(read.tool, read.arguments, undefined, { app: "github", id: "ca_old" }), /no longer available/);
  assert.equal((await apps.run({ ...write, account: { app: "github", id: "ca_old" } })).ok, false);
  assert.equal(f.hub.seen("/repos/octo-owner/first/issues/1/comments"), 0);
  assert.deepEqual(f.composio.ran, []);
});

/** The same once Remy has its app and he only signs in. */
async function signInAgain(f: Setup, ws: any) {
  const { url } = await f.say(ws, { type: "github.connect" });
  const first = await f.visit(url);
  const { code, state } = f.hub.allow(first.headers.get("location")!);
  await f.visit(`/v1/github/callback?code=${code}&state=${state}`, { headers: { cookie: first.headers.get("set-cookie")!.split(";")[0] } });
  await f.settle();
  assert.equal((await f.say(ws, { type: "github.status" })).state, "connected");
}

/** Every column of the record, in every table of it. */
const recorded = (f: Setup) => JSON.stringify(["did", "did_by", "did_connections"].map((table) => f.home.ctx.storage.sql.exec(`SELECT * FROM ${table}`).toArray()));
const FILE = (title: string) => ({ tool: "GITHUB_CREATE_AN_ISSUE", arguments: { owner: "octo-owner", repo: "first", title } });

test("an issue a bot asked about before GitHub was removed has no title once he signs in again and says yes, and a new one does", async () => {
  let title = "Marzipan";
  const item = (body: object) => Response.json({ id: "r", object: "response", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, output: [body] });
  const KEYS = { fetch: async (request: Request) => {
    const said = JSON.stringify((await request.json() as any).input.slice(-1));
    return /He said yes|He has been asked|it's done/.test(said) ? item({ type: "message", id: crypto.randomUUID(), role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] })
      : item({ type: "function_call", id: crypto.randomUUID(), call_id: crypto.randomUUID(), name: "apps", arguments: JSON.stringify({ action: "run", ...FILE(title) }), status: "completed" });
  } };
  for (const granted of [true, false]) {
    const f = setup({ ...ON, CORE: "on", MODEL: "test", KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t" });
    const mac = f.connect();
    await f.say(mac, { ...hello, capabilities: ["github.v1", "core.v1"], appOnly: false });
    await signIn(f, mac);
    const key = (await f.say(mac, { type: "apps.list" })).apps[0].accounts[0].key;
    const change = (command: object) => f.say(mac, { type: "core.change", key: crypto.randomUUID(), command });
    const agent = (await change({ op: "agent.create", agent: { name: "Filer", instructions: "", tools: ["apps"], connections: [{ app: "github", access: "write", ...(granted ? { key } : {}) }] } })).made;
    const until = async (ready: () => any) => { for (let i = 0; i < 1000; i++) { const found = ready(); if (found) return found; await new Promise((resolve) => setTimeout(resolve, 2)); } assert.fail(`waited too long for ${ready}`); };
    const asked = async () => { await change({ op: "thread.create", agent, text: "File it" }); return until(() => f.home.core().store.all("request", { state: ["open"] })[0]); };
    const approve = async (id: string, rows: number) => { await change({ op: "request.answer", request: id, yes: true }); await until(() => f.home.record.page().items.filter((row: any) => row.item?.kind === "issue" || /issue/.test(row.text)).length === rows); };
    title = "Marzipan";
    const old = await asked();
    assert.equal((await f.say(mac, { type: "apps.remove", slug: "github", key })).type, "apps");
    await signInAgain(f, mac);
    await approve(old.id, 1);
    assert.doesNotMatch(recorded(f), /Marzipan/);
    title = "Nougat";
    await approve((await asked()).id, 2);
    assert.match(recorded(f), /Nougat/);
    f.home.core().agents.end();
  }
});

test("titles go with his GitHub sign-in, whichever way it was ended and whatever fails after it", async () => {
  for (const type of ["github.disconnect", "apps.disconnect", "apps.remove"]) for (const breaks of [false, true]) {
    const f = setup();
    const mac = f.connect();
    await f.say(mac, hello);
    await signIn(f, mac);
    const key = (await f.say(mac, { type: "apps.list" })).apps[0].accounts[0].key;
    const file = async (id: string, title: string) => f.home.didAct(id, { ...FILE(title), from: f.home.record.connections("github") }, { slug: "github", name: "GitHub" }, { ok: true }, { gone: f.home.gone() });
    await file("one", "Marzipan");
    assert.match(recorded(f), /Marzipan/);
    f.composio.breaks = breaks;
    await f.say(mac, { type, slug: "github", key });
    const what = `${type}${breaks ? ", with the account list down" : ""}`;
    assert.doesNotMatch(recorded(f), /Marzipan/, what);
    assert.equal(f.home.record.page().items.filter(({ text }: any) => text === "Removed GitHub").length, 1, what);
    f.composio.breaks = false;
    await signInAgain(f, mac);
    await file("two", "Nougat");
    assert.match(recorded(f), /Nougat/, what);
  }
});
