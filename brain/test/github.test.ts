import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { unknownOutcome } from "../src/apps.ts";
import { DETAILS, GitHubApp, type GitHubChange, type GitHubStatus, TOKEN_LIMITS } from "../src/github.ts";
import { APP_EVENTS, APP_PERMISSIONS, CODING_PERMISSIONS, GitHubError, Vault } from "../src/github-api.ts";
import { GitHubTools } from "../src/github-tools.ts";
import type { Sql } from "../src/memory.ts";
import { type Fault, OWNER_ID, StandInGitHub } from "./github-server.ts";
import { memorySql } from "./sqlite.ts";

const BASE = "https://brain.example.test";
const KEY = "k".repeat(40);
const MINUTE = 60_000, HOUR = 60 * MINUTE;

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  for (const level of ["log", "warn", "error"] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
});
afterEach(() => mock.restoreAll());

function setup({ key = KEY as string | undefined, sql = memorySql() as Sql, hub = new StandInGitHub() } = {}) {
  const statuses: GitHubStatus[] = [], hints: { changes: GitHubChange[]; reviews: boolean }[] = [], work: Promise<unknown>[] = [];
  let scheduled = 0;
  const make = () => new GitHubApp({
    sql, base: BASE, key, changed: (status) => statuses.push(status), hint: (changes, reviews) => hints.push({ changes, reviews }),
    defer: (one) => work.push(one), schedule: () => { scheduled++; }, fetch: hub.fetch, now: () => hub.now, timeout: 20,
  });
  const f = {
    hub, sql, statuses, hints, make, github: make(), browser: "b".repeat(43),
    get scheduled() { return scheduled; },
    settle: async () => { while (work.length) await work.shift(); },
    ticket: async () => new URL(await f.github.connect()).searchParams.get("ticket")!,
    /** From the link to GitHub's sign-in page. */
    async authorize(): Promise<string> {
      const step = await f.github.start(await f.ticket(), f.browser) as any;
      if (step.go) return step.go;
      const code = hub.create(JSON.parse(step.create.manifest));
      return (await f.github.created(code, step.create.state, f.browser) as any).go;
    },
    async signIn(user = OWNER_ID): Promise<any> { return f.github.callback(hub.allow(await f.authorize(), user), f.browser); },
    async connect(repositories: number[] | "all" = [1]): Promise<void> {
      const step = await f.signIn();
      hub.install(repositories);
      await f.github.installed(new URL(step.go).searchParams.get("state")!, f.browser, false);
      assert.equal(f.github.status().state, "connected");
    },
    token: (repository = "octo-owner/first", extra: object = {}, asker = { node: "a".repeat(64), live: () => true }) =>
      f.github.answer({ type: "github.token", id: "1", repository, ...extra } as never, asker) as Promise<any>,
    async event(event: string, data: object, { delivery = crypto.randomUUID(), signature }: { delivery?: string; signature?: string } = {}) {
      const body = JSON.stringify(data);
      return f.github.event({ event, delivery, signature: signature ?? hub.signed(body) }, body);
    },
    /** Everything the home has stored, as text. */
    stored: () => JSON.stringify(["github_state", "github_flows", "github_tokens", "github_revoke", "github_audit", "github_deliveries"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray())),
  };
  return f;
}
const failing = (path: string | RegExp, fault: Fault, from = 1, to = Infinity) => (_method: string, at: string, nth: number): Fault =>
  (typeof path === "string" ? at === path : path.test(at)) && nth >= from && nth <= to ? fault : undefined;
const RENEW = "/login/oauth/access_token";

// Creating the app and signing in

test("creating the app, signing in and choosing repositories is one path, and each step says what's next", async () => {
  const f = setup();
  assert.equal(f.github.status().state, "needs_app");
  const step = await f.github.start(await f.ticket(), undefined) as any;
  assert.match(step.cookie, /^[\w-]{43}$/);
  const manifest = JSON.parse(step.create.manifest);
  assert.equal(manifest.public, false);
  assert.deepEqual(manifest.default_permissions, APP_PERMISSIONS);
  assert.deepEqual(manifest.default_events, APP_EVENTS);
  assert.equal(manifest.hook_attributes.url, `${BASE}/v1/github/events`);
  assert.deepEqual(manifest.callback_urls, [`${BASE}/v1/github/callback`]);
  const go = (await f.github.created(f.hub.create(manifest), step.create.state, step.cookie) as any).go;
  assert.equal(f.github.status().state, "signed_out");
  const query = new URL(go).searchParams;
  assert.equal(query.get("login"), "octo-owner");
  assert.match(query.get("code_challenge")!, /^[\w-]{43}$/);
  const install = await f.github.callback(f.hub.allow(go), step.cookie) as any;
  assert.equal(f.github.status().state, "needs_install");
  assert.equal(f.github.active, false);
  assert.match(install.go, /^https:\/\/github\.com\/apps\/remy-[a-z0-9]+\/installations\/new\?state=/);
  f.hub.install([1]);
  const done = await f.github.installed(new URL(install.go).searchParams.get("state")!, step.cookie, false) as any;
  assert.equal(done.ok, true);
  assert.equal(f.github.status().state, "connected");
  assert.equal(f.github.status().repositories, "selected");
  assert.equal(f.github.active, true);
  assert.equal(f.statuses.at(-1)!.state, "connected");
  assert.deepEqual([...new Set(f.hub.calls.map(({ version }) => version))], ["2026-03-10"]);
});

test("secrets are sealed in storage, never logged or audited, and the app's private key is not kept", async () => {
  const f = setup();
  await f.connect();
  const { token } = await f.token();
  const everything = [f.stored(), ...logged, JSON.stringify(f.statuses), JSON.stringify(f.github.audit())].join("\n");
  assert.ok(token);
  for (const secret of [f.hub.app!.client_secret, f.hub.app!.webhook_secret, f.hub.app!.pem, ...f.hub.tokens.keys(), ...f.hub.refreshes.keys(), "code_standin", f.browser]) {
    assert.equal(everything.includes(secret), false, secret);
  }
});

test("a link opens in one browser only, expires, and a page GitHub sends back must match the browser and be fresh", async () => {
  const f = setup();
  const ticket = await f.ticket();
  const first = await f.github.start(ticket, undefined) as any;
  assert.match((await f.github.start(ticket, undefined) as any).say, /already been used/);
  assert.ok((await f.github.start(ticket, first.cookie) as any).create, "the same browser may reload it");
  const code = f.hub.create(JSON.parse(first.create.manifest));
  assert.match((await f.github.created(code, first.create.state, "x".repeat(43)) as any).say, /couldn't match/);
  assert.equal(f.github.status().state, "needs_app");
  assert.equal(f.hub.seen(`/app-manifests/${code}/conversions`), 0);
  const step = await f.github.created(code, first.create.state, first.cookie) as any;
  assert.ok(step.go);
  assert.match((await f.github.created(code, first.create.state, first.cookie) as any).say, /couldn't match/, "a state works once");
  const allowed = f.hub.allow(step.go);
  f.hub.now += 11 * MINUTE;
  assert.match((await f.github.callback(allowed, first.cookie) as any).say, /couldn't match/);
  const late = await f.ticket();
  f.hub.now += 11 * MINUTE;
  assert.match((await f.github.start(late, undefined) as any).say, /expired/);
});

test("only the account that made the app can sign in, and a stranger's sign-in is revoked", async () => {
  const f = setup();
  const step = await f.signIn(202);
  assert.match(step.say, /different GitHub account/);
  assert.equal(f.github.status().state, "signed_out");
  assert.equal(f.hub.tokens.size, 0);
  assert.equal(f.hub.refreshes.size, 0);
});

test("saying no, a failed exchange and a refused conversion change nothing and offer another try", async () => {
  const f = setup();
  const start = await f.github.start(await f.ticket(), f.browser) as any;
  assert.match((await f.github.created("made-up-code", start.create.state, f.browser) as any).again, /ticket=/);
  assert.equal(f.github.status().state, "needs_app");
  const { state } = f.hub.allow(await f.authorize());
  const no = await f.github.callback({ error: "access_denied", state }, f.browser) as any;
  assert.match(no.say, /didn't allow/);
  assert.match(no.again, /ticket=/);
  f.hub.fault = failing(RENEW, { status: 502 });
  assert.match((await f.signIn()).say, /didn't finish the sign-in/);
  assert.equal(f.github.status().state, "signed_out");
});

test("a conversion GitHub didn't answer is asked again", async () => {
  const f = setup();
  f.hub.fault = failing(/conversions$/, "hang", 1, 1);
  await f.connect();
});

test("without its key, or with the wrong one, GitHub is unavailable and nothing is sent", async () => {
  const f = setup({ key: "short" });
  assert.equal(f.github.status().state, "unavailable");
  assert.equal((await f.github.answer({ type: "github.connect", id: "1" }, { node: "n", live: () => true })).error, "unavailable");
  const g = setup();
  await g.connect();
  const other = setup({ key: "z".repeat(40), sql: g.sql, hub: g.hub });
  const before = g.hub.calls.length;
  g.hub.now += HOUR;
  assert.equal((await other.token()).error, "unavailable");
  assert.equal(other.github.status().state, "unavailable");
  assert.equal(g.hub.calls.length, before);
  assert.equal(g.make().status().state, "connected", "the right key still works");
  await other.connect();
  assert.equal(other.github.status().state, "connected", "connecting again under the new key starts over");
});

// Staying signed in

test("access is renewed before it expires, by one request however many ask, and survives a restart", async () => {
  const f = setup();
  await f.connect();
  const before = f.hub.seen(RENEW);
  f.hub.now += 8 * HOUR - 20 * MINUTE;
  await Promise.all([f.github.asHim("GET", "/user"), f.github.asHim("GET", "/user"), f.token(), f.token("octo-owner/first", { needs: ["rerun"] })]);
  assert.equal(f.hub.seen(RENEW), before + 1);
  assert.equal((await f.make().asHim("GET", "/user")).status, 200);
  assert.equal(f.hub.seen(RENEW), before + 1);
});

test("while GitHub can't renew, what's left of the access is used and he stays signed in", async () => {
  const f = setup();
  await f.connect();
  f.hub.now += 8 * HOUR - 20 * MINUTE;
  for (const fault of ["hang", { status: 503 }, { status: 429, headers: { "retry-after": "30" } }] as Fault[]) {
    f.hub.fault = failing(RENEW, fault);
    assert.equal((await f.github.asHim("GET", "/user")).status, 200);
    assert.equal(f.github.status().state, "connected");
  }
  f.hub.fault = () => undefined;
  await f.github.asHim("GET", "/user");
  f.hub.now += 7 * HOUR;
  assert.equal((await f.github.asHim("GET", "/user")).status, 200);
});

test("a renewal whose answer was lost says so instead of signing him out silently", async () => {
  const f = setup();
  await f.connect();
  f.hub.now += 8 * HOUR - 20 * MINUTE;
  f.hub.fault = failing(RENEW, "lost");
  await assert.rejects(f.github.asHim("GET", "/user"));
  f.hub.fault = () => undefined;
  await assert.rejects(f.make().asHim("GET", "/user"));
  assert.equal(f.github.status().state, "expired");
  assert.match(f.github.status().detail!, /answer got lost/);
  assert.equal(f.github.active, true, "GitHub doesn't fall back to the old connection");
  assert.match((await f.github.start(await f.ticket(), f.browser) as any).go, /login\/oauth\/authorize/);
});

test("a sign-in unused for six months has expired, and one he revoked on GitHub says revoked", async () => {
  const f = setup();
  await f.connect();
  f.hub.now += 190 * 24 * HOUR;
  assert.equal((await f.token()).error, "expired");
  assert.equal(f.github.status().state, "expired");
  const g = setup();
  await g.connect();
  g.hub.revokeAll();
  await g.event("github_app_authorization", { action: "revoked", sender: { id: OWNER_ID } });
  await g.settle();
  assert.equal(g.github.status().state, "revoked");
  assert.equal(g.statuses.at(-1)!.state, "revoked");
  assert.equal((await g.token()).error, "revoked");
});

test("disconnecting while a renewal is running leaves nothing signed in, here or at GitHub", async () => {
  const f = setup();
  await f.connect();
  f.hub.now += 8 * HOUR - 20 * MINUTE;
  let release!: () => void, renewed!: () => void, left!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const atGitHub = new Promise<void>((resolve) => { renewed = resolve; }), signInTaken = new Promise<void>((resolve) => { left = resolve; });
  const fetch = f.hub.fetch;
  const slow = new GitHubApp({ sql: f.sql, base: BASE, key: KEY, changed: () => {}, leaving: () => left(), now: () => f.hub.now, timeout: 5_000,
    fetch: async (url, init) => { const reply = await fetch(url, init); if (url.endsWith(RENEW)) { renewed(); await held; } return reply; } });
  const asked = assert.rejects(slow.asHim("GET", "/user"));
  await atGitHub;
  const gone = slow.disconnect();
  await signInTaken;
  release();
  await Promise.all([asked, gone]);
  assert.equal(slow.status().state, "signed_out");
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(f.hub.tokens.size, 0);
});

test("disconnecting works at once when GitHub is down, and the revocation is tried again until it lands", async () => {
  const f = setup();
  await f.connect();
  const { token } = await f.token();
  f.hub.fault = failing(/\/grant$/, { status: 503 });
  const after = await f.github.disconnect();
  assert.equal(after.state, "signed_out");
  assert.equal(f.github.active, true, "the old connection doesn't come back");
  assert.match(after.detail!, /hasn't confirmed/);
  assert.equal((await f.token()).error, "signed_out");
  assert.ok(f.hub.tokens.has(token));
  assert.ok(f.scheduled > 0);
  f.hub.fault = () => undefined;
  assert.ok(f.github.nextSweep()! > f.hub.now);
  f.hub.now = f.github.nextSweep()!;
  await f.make().sweep();
  assert.equal(f.hub.tokens.size, 0);
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(f.github.nextSweep(), undefined);
  assert.equal(f.stored().includes("ghu_"), false);
});

test("disconnecting while a sign-in is on its way in stops it, and GitHub forgets it", async () => {
  const f = setup();
  const allowed = f.hub.allow(await f.authorize());
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; }), waiting = new Promise<void>((resolve) => { reached = resolve; });
  f.hub.hold = (path) => { if (path !== "/user") return undefined; reached(); return held; };
  const callback = f.github.callback(allowed, f.browser) as Promise<any>;
  await waiting;
  await f.github.disconnect();
  release();
  assert.match((await callback).say, /was disconnected/);
  assert.equal(f.github.status().state, "signed_out");
  assert.equal(f.hub.tokens.size, 0);
  assert.equal(f.hub.refreshes.size, 0);
});

test("a new sign-in waits for an unconfirmed sign-out, which would end it too", async () => {
  const f = setup();
  await f.connect();
  f.hub.fault = failing(/\/grant$/, { status: 503 });
  await f.github.disconnect();
  const step = await f.github.start(await f.ticket(), f.browser) as any;
  assert.match(step.say, /hasn't finished signing Remy out/);
  assert.match(step.again, /ticket=/);
  f.hub.fault = () => undefined;
  const go = (await f.github.start(await f.ticket(), f.browser) as any).go;
  assert.equal(f.github.nextSweep(), undefined);
  await f.github.callback(f.hub.allow(go), f.browser);
  f.hub.now += HOUR;
  await f.github.sweep();
  assert.equal(f.github.status().state, "connected");
  assert.equal((await f.github.asHim("GET", "/user")).status, 200);
});

test("a revocation GitHub refuses isn't a sign-out: it stays owed, he's told, and it's tried until it lands", async () => {
  for (const status of [401, 422]) {
    const f = setup();
    await f.connect();
    f.hub.fault = failing(/\/grant$/, { status });
    assert.match((await f.github.disconnect()).detail!, /hasn't confirmed/, String(status));
    assert.equal(f.hub.refreshes.size, 1);
    assert.equal(f.github.audit().some(({ what, outcome }) => what === "revoke_grant" && outcome === "ok"), false);
    for (let tries = 0; tries < 60; tries++) {
      f.hub.now = f.make().nextSweep()!;
      await f.make().sweep();
    }
    assert.match(f.make().status().detail!, /hasn't confirmed/, "still owed, and still said, after a restart");
    f.hub.fault = () => undefined;
    f.hub.now = f.github.nextSweep()!;
    await f.github.sweep();
    assert.equal(f.hub.refreshes.size, 0);
    assert.equal(f.github.nextSweep(), undefined);
    assert.equal(f.statuses.at(-1)!.detail, DETAILS.signed_out, "his Mac hears it ended");
  }
});

/** He presses "I removed it on GitHub" beside the warning with this id. */
const removed = (github: GitHubApp, warning = github.status().unconfirmed_id) => github.answer({ type: "github.disconnect", id: "1", removed: true, unconfirmed_id: warning }, { node: "n", live: () => true });

/** Signs him out after the access ran out, with the renewal that needs acted on at GitHub and its answer lost, then tries again. */
async function lostWhileEnding() {
  const f = setup();
  await f.connect();
  f.hub.now += 9 * HOUR;
  f.hub.fault = failing(RENEW, "lost");
  await f.github.disconnect();
  f.hub.fault = () => undefined;
  f.hub.now = f.github.nextSweep()!;
  await f.make().sweep();
  assert.equal(f.hub.refreshes.size, 1, "GitHub still has a sign-in");
  assert.match(f.github.status().detail!, /hasn't confirmed/);
  return f;
}

test("a sign-out whose renewal's answer was lost stays owed until he says he removed Remy on GitHub", async () => {
  const f = await lostWhileEnding();
  assert.equal(f.github.audit().some(({ what, outcome }) => what === "revoke_grant" && ["ok", "dead"].includes(outcome)), false);
  const calls = f.hub.calls.length;
  f.hub.now += 30 * 24 * HOUR;
  await f.make().sweep();
  assert.equal(f.hub.calls.length, calls, "there's nothing left to send");
  await f.event("github_app_authorization", { action: "revoked", sender: { id: OWNER_ID } });
  await f.settle();
  assert.equal(f.github.status().unconfirmed, true, "GitHub's notice doesn't say when he removed it");
  for (const wrong of ["", "x", true, null]) {
    await removed(f.github, wrong as string);
    assert.equal(f.github.status().unconfirmed, true);
  }
  await f.github.answer({ type: "github.disconnect", id: "1", removed: true }, { node: "n", live: () => true });
  assert.equal(f.github.status().unconfirmed, true, "it has to say which one");
  await removed(f.github);
  assert.equal(f.github.nextSweep(), undefined);
  assert.equal(f.statuses.at(-1)!.detail, DETAILS.signed_out);
});

test("a sign-out Remy can't finish doesn't stop a new sign-in, and ending that one ends both", async () => {
  const f = await lostWhileEnding();
  await f.signIn();
  assert.equal(f.github.linked, true);
  f.hub.now += HOUR;
  await f.github.sweep();
  assert.equal((await f.github.asHim("GET", "/user")).status, 200);
  assert.equal((await f.github.disconnect()).detail, DETAILS.signed_out);
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(f.github.nextSweep(), undefined);
});

test("his word that he removed Remy on GitHub ends only what Remy can't check", async () => {
  const f = await lostWhileEnding();
  assert.equal(f.github.status().unconfirmed, true);
  assert.equal((await removed(f.github)).detail, DETAILS.signed_out);
  assert.equal(f.github.nextSweep(), undefined);
  const g = setup();
  await g.connect();
  g.hub.fault = failing(/\/grant$/, { status: 422 });
  assert.equal((await g.github.disconnect()).unconfirmed, undefined, "Remy can still end it");
  assert.match(String((await removed(g.github)).detail), /hasn't confirmed/);
  assert.notEqual(g.github.nextSweep(), undefined);
});

test("his word on a working connection changes nothing", async () => {
  const f = await lostWhileEnding();
  const warning = f.github.status().unconfirmed_id;
  await f.signIn();
  const { token } = await f.token();
  assert.equal(f.github.status().unconfirmed, undefined);
  const reply = await removed(f.github, warning);
  assert.deepEqual([reply.state, reply.unconfirmed], ["connected", undefined]);
  assert.equal((await f.token()).token, token);
  assert.equal((await f.github.asHim("GET", "/user")).status, 200);
  assert.notEqual(f.github.nextSweep(), undefined, "what he wasn't shown is still owed");
});

test("a renewal that was out when he disconnected, and whose answer never came, isn't taken for a sign-out", async () => {
  for (const again of [false, true]) {
    const f = setup();
    await f.connect();
    f.hub.now += 8 * HOUR - 20 * MINUTE;
    f.hub.fault = failing(RENEW, "lost");
    await assert.rejects(f.github.asHim("GET", "/user"));
    f.hub.fault = () => undefined;
    if (again) await assert.rejects(f.github.asHim("GET", "/user"));
    assert.equal(f.github.status().state, again ? "expired" : "connected");
    assert.match((await f.make().disconnect()).detail!, /hasn't confirmed/);
    assert.equal(f.hub.refreshes.size, 1);
    assert.notEqual(f.make().nextSweep(), undefined);
  }
});

test("a sign-in whose answer was lost is owed, since GitHub may have made it", async () => {
  const f = setup();
  const allowed = f.hub.allow(await f.authorize());
  f.hub.fault = failing(RENEW, "lost");
  assert.match((await f.github.callback(allowed, f.browser) as any).say, /didn't finish/);
  assert.equal(f.hub.refreshes.size, 1);
  assert.match(f.github.status().detail!, /hasn't confirmed/);
  const h = setup();
  const coming = h.hub.allow(await h.authorize());
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  h.hub.hold = (path) => { if (path !== "/user") return undefined; reached(); return new Promise(() => {}); };
  void h.github.callback(coming, h.browser);
  await waiting;
  assert.match(h.make().status().detail!, /hasn't confirmed/, "a restart halfway doesn't forget it");
  const g = setup();
  g.hub.fault = failing(RENEW, { status: 200, body: { error: "bad_verification_code" } });
  await g.signIn();
  assert.equal(g.github.status().detail, DETAILS.signed_out, "GitHub said no, so there's nothing to end");
});

test("an access token GitHub dropped early doesn't mean the sign-in is over", async () => {
  const f = setup();
  await f.connect();
  f.hub.tokens.clear();
  assert.equal((await f.github.disconnect()).detail, DETAILS.signed_out);
  assert.equal(f.hub.refreshes.size, 0);

  const g = setup();
  await g.connect();
  g.hub.fault = failing("/user", { status: 401 });
  await assert.rejects(g.github.asHim("GET", "/user"));
  await g.settle();
  assert.equal(g.github.status().state, "revoked");
  assert.equal(g.hub.refreshes.size, 0, "Remy ends it rather than forgetting it");
});

test("signing in again over an old sign-in keeps what the old one still owes", async () => {
  for (const lost of [true, false]) {
    const f = setup();
    const second = lost ? undefined : f.hub.allow(await f.authorize());
    await f.connect();
    if (lost) {
      f.hub.now += 8 * HOUR - 20 * MINUTE;
      f.hub.fault = failing(RENEW, "lost");
      await assert.rejects(f.github.asHim("GET", "/user"));
      f.hub.fault = () => undefined;
      await assert.rejects(f.github.asHim("GET", "/user"));
    }
    const [old] = f.hub.refreshes.keys();
    if (second) await f.github.callback(second, f.browser);
    else await f.signIn();
    assert.equal(f.github.status().state, "connected");
    assert.equal(f.hub.refreshes.size, 2);
    for (const [refresh, { access }] of f.hub.refreshes) if (refresh !== old) { f.hub.refreshes.delete(refresh); f.hub.tokens.delete(access); }
    assert.match((await f.github.disconnect()).detail!, /hasn't confirmed/, "the new one being over says nothing about the old one");
    assert.ok(f.hub.refreshes.has(old));
  }
});

test("making a new app keeps what the old one still owes", async () => {
  for (const key of [KEY, "z".repeat(40)]) {
    const f = setup();
    await f.connect();
    f.hub.app!.client_secret = "changed-by-him";
    if (key === KEY) assert.equal((await f.token()).error, "needs_app");
    const next = setup({ key, sql: f.sql, hub: f.hub });
    f.hub.installations = [];
    await next.connect();
    assert.equal(next.github.status().state, "connected");
    assert.notEqual(next.github.nextSweep(), undefined);
    assert.match((await next.github.disconnect()).detail!, /hasn't confirmed/);
  }
});

test("his Macs hear one status when he signs out, and it already says when GitHub hasn't confirmed", async () => {
  for (const [status, detail] of [[422, /hasn't confirmed/], [undefined, /^Sign in/]] as const) {
    const f = setup();
    await f.connect();
    f.hub.fault = failing(/\/grant$/, status && { status });
    const before = f.statuses.length;
    await f.github.disconnect();
    assert.deepEqual(f.statuses.slice(before).map(({ state }) => state), ["signed_out"]);
    assert.match(f.statuses.at(-1)!.detail!, detail);
  }
});

test("a sign-in whose access runs out while GitHub refuses to end it is still owed", async () => {
  const f = setup();
  await f.connect();
  f.hub.now += 8 * HOUR - MINUTE / 2;
  f.hub.fault = (_method, path) => { if (!path.endsWith("/grant")) return undefined; f.hub.now += MINUTE; return { status: 403 }; };
  assert.match((await f.github.disconnect()).detail!, /hasn't confirmed/);
  f.hub.fault = () => undefined;
  f.hub.now = f.github.nextSweep()!;
  await f.make().sweep();
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(f.github.nextSweep(), undefined);
});

test("a home that already kept tokens gets the column for ones whose Mac left", async () => {
  const sql = memorySql() as Sql;
  sql.exec("CREATE TABLE github_tokens (id TEXT PRIMARY KEY, node TEXT NOT NULL, ask TEXT NOT NULL, sealed TEXT NOT NULL, expires INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0)");
  sql.exec("CREATE TABLE github_revoke (id TEXT PRIMARY KEY, kind TEXT NOT NULL, app TEXT NOT NULL, sealed TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL)");
  const f = setup({ sql });
  await f.connect();
  const { token } = await f.make().answer({ type: "github.token", id: "1", repository: "octo-owner/first" } as never, { node: "a".repeat(64), live: () => true }) as any;
  await f.github.macGone("a".repeat(64));
  assert.equal(f.hub.tokens.has(token), false);
});

test("what an older home still owes is kept, for an account nobody proved, and ends when its kind does", async () => {
  const older = async () => {
    const sql = memorySql() as Sql;
    sql.exec("CREATE TABLE github_revoke (id TEXT PRIMARY KEY, kind TEXT NOT NULL, app TEXT NOT NULL, sealed TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL)");
    const f = setup({ sql });
    await f.connect();
    const { client_id: clientId, client_secret: clientSecret } = f.hub.app!;
    const add = async (id: string, access: string, refresh?: string) => sql.exec("INSERT INTO github_revoke (id, kind, app, sealed, next) VALUES (?, ?, ?, ?, ?)", id, refresh ? "grant" : "token", clientId,
      await new Vault(KEY).seal("revoke", { access, ...(refresh ? { refresh } : {}), accessExpires: f.hub.now + 8 * HOUR, clientId, clientSecret }), f.hub.now);
    f.hub.tokens.set("ghu_other", { user: 202, expires: f.hub.now + 8 * HOUR }).set("ghu_mac", { user: 202, expires: f.hub.now + 8 * HOUR });
    f.hub.refreshes.set("ghr_other", { access: "ghu_other", user: 202, expires: f.hub.now + 184 * 24 * HOUR });
    await add("older", "ghu_other", "ghr_other");
    await add("mac", "ghu_mac");
    return f;
  };
  const f = await older();
  const github = f.make();
  let nth = 0;
  f.hub.fault = (method, path) => method === "DELETE" && path.endsWith("/grant") && ++nth === 1 ? { status: 503 } : undefined;
  await github.sweep();
  assert.match((await github.disconnect()).detail!, /hasn't confirmed/, "the owner's sign-out says nothing about it");
  assert.ok(f.hub.refreshes.has("ghr_other"));
  f.hub.now = github.nextSweep()!;
  await github.sweep();
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(github.nextSweep(), undefined);

  const g = await older();
  const locked = setup({ key: "", sql: g.sql, hub: g.hub }).github;
  const owed = () => g.sql.exec("SELECT id FROM github_revoke ORDER BY id").toArray().map(({ id }) => id);
  const start = g.hub.now;
  for (const [after, left] of [[7 * HOUR, ["mac", "older"]], [8 * HOUR, ["older"]], [184 * 24 * HOUR, ["older"]], [185 * 24 * HOUR, []]] as const) {
    g.hub.now = start + after;
    await locked.sweep();
    assert.deepEqual(owed(), left);
    assert.ok(!left.length || locked.nextSweep()! <= start + (left.length === 2 ? 8 : 185 * 24) * HOUR, "looked at again by the time it ends");
  }
});

test("GitHub saying no to a renewal doesn't make what's owed last longer", async () => {
  for (const fault of [{ status: 429, headers: { "retry-after": "60" } }, { status: 200, body: { error: "slow_down" } }] as Fault[]) {
    const f = setup();
    await f.connect();
    f.hub.now += 9 * HOUR;
    f.hub.fault = failing(RENEW, fault);
    const start = f.hub.now;
    assert.match((await f.github.disconnect()).detail!, /hasn't confirmed/);
    for (let day = 1; day <= 185; day++) {
      assert.notEqual(f.make().nextSweep(), undefined);
      f.hub.now = start + day * 24 * HOUR;
      await f.make().sweep();
    }
    assert.equal(f.make().nextSweep(), undefined);
  }
});

test("a Mac that asked in the middle of a sign-in or a sign-out hears how it ended", async () => {
  const f = setup();
  const ask = () => f.github.answer({ type: "github.status", id: "1" }, { node: "n", live: () => true });
  const during = async (path: string, work: () => Promise<unknown>) => {
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; }), waiting = new Promise<void>((resolve) => { reached = resolve; });
    f.hub.hold = (at) => { if (!at.endsWith(path)) return undefined; reached(); return held; };
    const working = work();
    await waiting;
    const told = await ask();
    release();
    await working;
    f.hub.hold = () => undefined;
    return told;
  };
  await f.connect();
  await f.github.disconnect();
  const wrong = f.hub.allow(await f.authorize(), 202);
  const before = f.statuses.length;
  assert.match(String((await during("/user", () => f.github.callback(wrong, f.browser))).detail), /hasn't confirmed a sign-in/);
  assert.deepEqual(f.statuses.slice(before).map(({ detail }) => detail), [DETAILS.signed_out]);
  const heard = f.statuses.length;
  await ask();
  await f.github.sweep();
  assert.equal(f.statuses.length, heard, "nothing changed, so nothing is sent");
  await f.signIn();
  assert.match(String((await during("/grant", () => f.github.disconnect())).detail), /hasn't confirmed/);
  assert.equal(f.statuses.at(-1)!.detail, DETAILS.signed_out);
  await f.signIn();
  f.hub.fault = failing(/\/grant$/, "lost");
  const told = await during("/grant", () => f.github.disconnect());
  assert.equal(f.statuses.at(-1)!.detail, told.detail, "his other Macs still showed him signed in");
});

test("a Mac's token GitHub refuses to revoke is tried again", async () => {
  for (const status of [401, 422]) {
    const f = setup();
    await f.connect();
    const { token } = await f.token();
    f.hub.fault = failing(/\/token$/, { status });
    await f.github.macGone("a".repeat(64));
    assert.ok(f.hub.tokens.has(token));
    f.hub.fault = () => undefined;
    f.hub.now = f.github.nextSweep()!;
    await f.make().sweep();
    assert.equal(f.hub.tokens.has(token), false, String(status));
    assert.equal(f.github.nextSweep(), undefined);
  }
});

test("GitHub refusing the app's secret never ends a sign-out by itself, whether he changed it or deleted the app", async () => {
  for (const [drop, noticed] of [["nothing", false], ["nothing", true], ["access", false], ["app", false]] as const) {
    const f = setup();
    await f.connect();
    f.hub.app!.client_secret = "changed-by-him";
    if (noticed) assert.equal((await f.token()).error, "needs_app");
    if (drop === "access") f.hub.tokens.clear();
    if (drop === "app") f.hub.revokeAll();
    const started = f.hub.now;
    assert.match((await f.github.disconnect()).detail!, /hasn't confirmed/, drop);
    while (f.hub.now < started + 180 * 24 * HOUR) {
      f.hub.now = Math.min(f.make().nextSweep()!, started + 180 * 24 * HOUR);
      await f.make().sweep();
      assert.match(f.make().status().detail!, /hasn't confirmed/, drop);
    }
    assert.equal(f.make().status().state, "needs_app", "he can still make a new one");
    f.hub.now = f.make().nextSweep()!;
    await f.make().sweep();
    assert.equal(f.make().nextSweep(), undefined, "every token from it has run out");
  }
});

/** A home whose requests wait at each gate before they reach GitHub, or before its answer comes back. */
function gated(f: ReturnType<typeof setup>) {
  const signal = () => { let give!: () => void; const given = new Promise<void>((resolve) => { give = resolve; }); return { give, given }; };
  const gate = () => { const opened = signal(), reached = signal(); return { open: opened.give, opened: opened.given, arrive: reached.give, reached: reached.given }; };
  const sending = gate(), answering = gate(), made = signal();
  const github = new GitHubApp({ sql: f.sql, base: BASE, key: KEY, changed: () => {}, now: () => f.hub.now, timeout: 5_000, fetch: async (url, init) => {
    if (url.endsWith(RENEW)) { sending.arrive(); await sending.opened; }
    const reply = await f.hub.fetch(url, init);
    if (url.endsWith(RENEW)) made.give();
    if (url.endsWith("/grant")) { answering.arrive(); await answering.opened; }
    return reply;
  } });
  return { github, sending, answering, made: made.given };
}

test("nothing he or GitHub says ends a sign-in GitHub may still be making", async () => {
  for (const said of ["his word", "GitHub's notice", "an earlier sign-in ending"]) {
    const f = setup();
    const allowed = f.hub.allow(await f.authorize());
    if (said === "an earlier sign-in ending") await f.connect();
    const { github, sending, answering } = gated(f);
    answering.open();
    f.hub.fault = failing(RENEW, "lost");
    const coming = github.callback(allowed, f.browser);
    await sending.reached;
    if (said === "GitHub's notice") {
      const body = JSON.stringify({ action: "revoked", sender: { id: OWNER_ID } });
      await github.event({ event: "github_app_authorization", delivery: crypto.randomUUID(), signature: f.hub.signed(body) }, body);
    } else if (said === "his word") await removed(github);
    else await github.disconnect();
    sending.open();
    await coming;
    assert.equal(f.hub.refreshes.size, 1, said);
    assert.match(f.make().status().detail!, /hasn't confirmed a sign-in/, said);
    assert.equal((await removed(f.github)).unconfirmed, undefined);
    assert.match(f.make().status().detail!, /hasn't confirmed a sign-in/, "he hasn't been asked to remove it yet");
    f.hub.now = f.github.nextSweep()!;
    await f.github.sweep();
    assert.match(f.statuses.at(-1)!.detail!, new RegExp(`Remove ${f.hub.app!.name} in`));
    assert.equal(f.statuses.at(-1)!.unconfirmed, true);
    assert.equal((await removed(f.github)).detail, DETAILS.signed_out);
    assert.equal(f.github.nextSweep(), undefined);
  }
});

test("a sign-in whose account GitHub never named is settled only by its own warning", async () => {
  for (const user of [OWNER_ID, 202]) {
    const f = setup();
    const allowed = f.hub.allow(await f.authorize(), user);
    f.hub.fault = failing(RENEW, "lost");
    await f.github.callback(allowed, f.browser);
    f.hub.fault = () => undefined;
    assert.match(f.statuses.at(-1)!.detail!, /hasn't confirmed a sign-in/);
    await f.connect();
    assert.match((await f.github.disconnect()).detail!, /hasn't confirmed a sign-in/, "the owner's sign-out says nothing about it");
    f.hub.now = f.github.nextSweep()!;
    await f.github.sweep();
    assert.match(f.statuses.at(-1)!.detail!, /on every account you tried/);
    assert.equal((await removed(f.github)).detail, DETAILS.signed_out);
  }
});

test("a late notice from GitHub leaves a newer sign-in owed", async () => {
  const f = setup();
  await f.connect();
  await f.github.disconnect();
  await f.signIn();
  f.hub.now += 9 * HOUR;
  f.hub.fault = failing(RENEW, "lost");
  await f.github.disconnect();
  f.hub.fault = () => undefined;
  f.hub.now = f.github.nextSweep()!;
  await f.github.sweep();
  const warning = f.github.status().unconfirmed_id;
  assert.ok(warning);
  await f.event("github_app_authorization", { action: "revoked", sender: { id: OWNER_ID } });
  await f.settle();
  assert.equal(f.github.status().unconfirmed_id, warning);
  assert.equal(f.hub.refreshes.size, 1);
});

test("GitHub's notice has Remy check at once what it still can", async () => {
  const f = setup();
  await f.connect();
  f.hub.fault = failing(/\/grant$/, { status: 422 });
  await f.github.disconnect();
  f.hub.revokeAll();
  await f.event("github_app_authorization", { action: "revoked", sender: { id: OWNER_ID } });
  await f.settle();
  assert.equal(f.github.nextSweep(), undefined);
  assert.equal(f.statuses.at(-1)!.detail, DETAILS.signed_out);
});

test("his Macs hear every change in what's owed, and never one that isn't so any more", async () => {
  const f = setup();
  const wrong = f.hub.allow(await f.authorize(), 202);
  const before = f.statuses.length;
  assert.match((await f.github.callback(wrong, f.browser) as any).say, /different GitHub account/);
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(f.statuses.at(-1)!.detail, DETAILS.signed_out);
  assert.equal(f.statuses.slice(before).some(({ detail }) => /hasn't confirmed/.test(detail ?? "")), false);
  const allowed = f.hub.allow(await f.authorize());
  f.hub.fault = failing(RENEW, "lost");
  await f.github.callback(allowed, f.browser);
  assert.deepEqual(f.statuses.at(-1), f.github.status());
  assert.match(f.statuses.at(-1)!.detail!, /10 minutes/);
});

test("after the home slept, a sign-out reaches every Mac still connected, whatever one of them asked meanwhile", async () => {
  for (const answer of ["lost", undefined] as Fault[]) {
    const f = setup();
    await f.connect();
    const awake = f.make(), heard = f.statuses.length;
    f.hub.fault = failing(/\/grant$/, answer);
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; }), waiting = new Promise<void>((resolve) => { reached = resolve; });
    f.hub.hold = (path) => { if (!path.endsWith("/grant")) return undefined; reached(); return held; };
    const gone = awake.disconnect();
    await waiting;
    const told = await awake.answer({ type: "github.status", id: "1" }, { node: "n", live: () => true });
    assert.equal(told.state, "signed_out");
    release();
    const last = await gone;
    assert.deepEqual(f.statuses.slice(heard), [last]);
  }
});

test("a removed Mac's token is let go the moment it expires, also when the key is missing", async () => {
  const f = setup();
  await f.connect();
  await f.token();
  const expires = Number(f.sql.exec("SELECT expires FROM github_tokens").toArray()[0].expires);
  f.hub.now = expires - MINUTE;
  const locked = () => setup({ key: "", sql: f.sql, hub: f.hub }).github;
  await locked().macGone("a".repeat(64));
  assert.equal(locked().nextSweep(), expires);
  f.hub.now = expires;
  await locked().sweep();
  assert.equal(locked().nextSweep(), undefined);
});

test("a token owed at GitHub is let go when it expires, also if the server's key is gone for good", async () => {
  const f = setup();
  await f.connect();
  await f.token();
  f.hub.fault = failing(/\/token$/, { status: 503 });
  await f.github.macGone("a".repeat(64));
  const locked = setup({ key: "", sql: f.sql, hub: f.hub });
  const ends = Number(f.sql.exec("SELECT ends FROM github_revoke").toArray()[0].ends);
  for (let tries = 0; tries < 20 && locked.github.nextSweep() !== undefined; tries++) {
    f.hub.now = locked.github.nextSweep()!;
    await locked.github.sweep();
  }
  assert.equal(locked.github.nextSweep(), undefined);
  assert.equal(f.hub.now, ends, "not hours later, at the next try");
});

test("a sign-in that came in after GitHub ended the last one is ended too", async () => {
  const f = setup();
  const allowed = f.hub.allow(await f.authorize());
  await f.connect();
  const { github, sending, answering, made } = gated(f);
  const coming = github.callback(allowed, f.browser);
  await sending.reached;
  const gone = github.disconnect();
  await answering.reached;
  sending.open();
  await made;
  assert.equal(f.hub.refreshes.size, 1);
  answering.open();
  await Promise.all([coming, gone]);
  assert.equal(f.hub.refreshes.size, 0);
  assert.equal(github.nextSweep(), undefined);
});

test("his word covers only the app he was asked to remove, and only once he was asked", async () => {
  const f = await lostWhileEnding();
  const first = f.hub.app!.name;
  f.hub.app!.client_secret = "changed-by-him";
  await f.signIn();
  assert.equal(f.github.status().state, "needs_app");
  await f.connect();
  f.hub.now += 9 * HOUR;
  f.hub.fault = failing(RENEW, "lost");
  await f.github.disconnect();
  f.hub.fault = () => undefined;
  const old = f.github.status().unconfirmed_id;
  f.hub.now = f.github.nextSweep()!;
  await f.github.sweep();
  const second = f.hub.app!.name;
  assert.notEqual(second, first);
  assert.match(f.github.status().detail!, new RegExp(`Remove ${first} in`));
  const shown = f.github.status().unconfirmed_id!;
  assert.equal(old, undefined, "while Remy can still end it, there's nothing to confirm");
  assert.match(String((await removed(f.github, shown)).detail), new RegExp(`Remove ${second} in`));
  assert.equal(f.statuses.at(-1)!.unconfirmed_id, f.github.status().unconfirmed_id);
  assert.notEqual(f.github.status().unconfirmed_id, shown);
  assert.match(String((await removed(f.github, shown)).detail), new RegExp(`Remove ${second} in`), "his other Mac's button was about the first one");
  assert.equal((await removed(f.github)).detail, DETAILS.signed_out);
});

test("suspended, uninstalled and pending installs each have their own state", async () => {
  const f = setup();
  await f.connect();
  const install = f.hub.installations[0];
  install.suspended_at = "2027-01-01T00:00:00Z";
  await f.event("installation", { action: "suspend", installation: { id: install.id } });
  await f.settle();
  assert.equal(f.github.status().state, "suspended");
  assert.equal((await f.token()).error, "suspended");
  install.suspended_at = null;
  await f.event("installation", { action: "unsuspend", installation: { id: install.id } });
  await f.settle();
  assert.equal(f.github.status().state, "connected");
  f.hub.installations = [];
  await f.event("installation", { action: "deleted", installation: { id: install.id } });
  await f.settle();
  assert.equal(f.github.status().state, "needs_install");
  assert.match((await f.github.installed(undefined, undefined, true) as any).say, /approve/);
});

test("a stranger opening the installed address can't make Remy ask GitHub more than once in 5 seconds", async () => {
  const f = setup();
  await f.connect();
  const before = f.hub.seen("/user/installations");
  for (let i = 0; i < 5; i++) await f.github.installed("made-up", undefined, false);
  assert.equal(f.hub.seen("/user/installations"), before);
  f.hub.fault = failing("/user/installations", { status: 503 });
  f.hub.now += 6_000;
  for (let i = 0; i < 5; i++) await f.github.installed("made-up", undefined, false);
  assert.equal(f.hub.seen("/user/installations"), before + 1, "failed looks count too");
});

// Tokens for the Mac

test("a Mac gets a token for one repository with the coding permissions only, as him", async () => {
  const f = setup();
  await f.connect([1, 2]);
  const reply = await f.token();
  assert.deepEqual(Object.keys(reply).sort(), ["expires_at", "host", "id", "login", "repository", "token", "type"]);
  assert.equal(reply.login, "octo-owner");
  assert.ok(Date.parse(reply.expires_at) <= f.hub.now + 8 * HOUR);
  const made = f.hub.tokens.get(reply.token)!;
  assert.deepEqual(made.repositories, [1]);
  assert.deepEqual(made.permissions, CODING_PERMISSIONS);
  assert.equal(made.permissions!.workflows, undefined);
  assert.equal((await f.token()).token, reply.token, "asked again, it's the same one");
  const wider = f.hub.tokens.get((await f.token("octo-owner/first", { needs: ["workflows", "rerun"] })).token)!;
  assert.equal(wider.permissions!.workflows, "write");
  assert.equal(wider.permissions!.actions, "write");
  const again = await f.token("octo-owner/first", { refused: true });
  assert.notEqual(again.token, reply.token);
  assert.equal(f.github.audit().filter(({ outcome }) => outcome === "minted").length, 3);
});

test("only a token asked for that task can change Actions or workflow files", async () => {
  const f = setup();
  await f.connect();
  const levels = async (extra: object = {}) => {
    const { workflows, actions } = f.hub.tokens.get((await f.token("octo-owner/first", extra)).token)!.permissions!;
    return { workflows, actions };
  };
  const ordinary = { workflows: undefined, actions: "read" };
  assert.deepEqual(await levels(), ordinary);
  assert.deepEqual(await levels({ needs: [] }), ordinary);
  assert.deepEqual(await levels({ needs: ["workflows"] }), { workflows: "write", actions: "read" });
  assert.deepEqual(await levels({ needs: ["rerun"] }), { workflows: undefined, actions: "write" });
  assert.deepEqual(await levels({ needs: ["workflows", "rerun"] }), { workflows: "write", actions: "write" });
  assert.deepEqual(await levels(), ordinary, "a wider token is never handed out for an ordinary ask");
  assert.deepEqual(await levels({ refused: true }), ordinary);
});

test("two asks at once share one token, and another Mac gets its own", async () => {
  const f = setup();
  await f.connect();
  const [one, two] = await Promise.all([f.token(), f.token()]);
  assert.equal(one.token, two.token);
  const other = await f.token("octo-owner/first", {}, { node: "c".repeat(64), live: () => true });
  assert.notEqual(other.token, one.token);
  await f.github.macGone("a".repeat(64));
  assert.equal(f.hub.tokens.has(one.token), false);
  assert.equal(f.hub.tokens.has(other.token), true);
});

test("a repository he didn't choose, can't write to, or that is archived gets no token", async () => {
  const f = setup();
  await f.connect([1, 4]);
  for (const repository of ["octo-owner/second", "octo-owner/locked", "octo-friend/readable", "octo-owner/missing"]) assert.equal((await f.token(repository)).error, "no_access", repository);
  f.hub.repos[0].archived = true;
  assert.equal((await f.token()).error, "no_access");
  for (const bad of ["first", "../x", "octo-owner/..", "octo owner/x", 7]) assert.equal((await f.token(bad as string)).error, "invalid");
  assert.equal((await f.token("octo-owner/first", { host: "example.test" })).error, "invalid");
  assert.equal((await f.token("octo-owner/first", { needs: ["administration"] })).error, "invalid");
  assert.equal(f.hub.calls.filter(({ path }) => path.endsWith("/scoped")).length, 0);
});

test("permissions he hasn't accepted yet are named, not guessed around", async () => {
  const f = setup();
  await f.connect();
  delete f.hub.installations[0].permissions.workflows;
  f.hub.now += 6 * MINUTE;
  assert.equal((await f.token("octo-owner/first", { needs: ["workflows"] })).error, "needs_permission");
  assert.ok((await f.token()).token);
});

test("a Mac that left while the server's key was missing loses its token once the key is back", async () => {
  const f = setup();
  await f.connect();
  const { token } = await f.token();
  const other = await f.token("octo-owner/first", {}, { node: "c".repeat(64), live: () => true });
  const locked = setup({ key: "", sql: f.sql, hub: f.hub });
  await locked.github.macGone("a".repeat(64));
  assert.ok(f.hub.tokens.has(token));
  assert.ok(locked.github.nextSweep()! > f.hub.now);
  assert.ok(locked.scheduled > 0, "the home's alarm will try again");
  assert.notEqual((await f.token()).token, token, "it's never handed out again");
  f.hub.now = f.github.nextSweep()!;
  await f.make().sweep();
  assert.equal(f.hub.tokens.has(token), false);
  assert.ok(f.hub.tokens.has(other.token));
  assert.equal(f.github.nextSweep(), undefined);

  await locked.github.macGone("c".repeat(64));
  f.hub.now += 8 * HOUR;
  await locked.github.sweep();
  assert.equal(locked.github.nextSweep(), undefined, "one that expired needs nothing more");
});

test("a Mac that left while its token was being made never gets it, and the token is revoked", async () => {
  const f = setup();
  await f.connect();
  let live = true;
  f.hub.fault = (_method, path) => { if (path.endsWith("/scoped")) live = false; return undefined; };
  const reply = await f.token("octo-owner/first", {}, { node: "a".repeat(64), live: () => live });
  assert.equal(reply.token, undefined);
  assert.equal(reply.error, "signed_out");
  assert.equal([...f.hub.tokens.values()].filter(({ parent }) => parent).length, 0);
});

test("GitHub down, slow or limiting gives a plain reason, not a sign-out", async () => {
  const f = setup();
  await f.connect();
  for (const fault of ["hang", "lost", { status: 500 }] as Fault[]) {
    f.hub.fault = failing(/scoped$/, fault);
    assert.equal((await f.token()).error, "unavailable");
  }
  f.hub.fault = failing(/scoped$/, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(f.hub.now / 1000 + 90) } });
  const limited = await f.token();
  assert.equal(limited.error, "rate_limited");
  assert.equal(limited.retry_after, 90);
  assert.equal(f.github.status().state, "connected");
});

test("one Mac's asks are limited by the hour, and each limit says when to come back", async () => {
  const f = setup();
  await f.connect();
  for (let i = 0; i < TOKEN_LIMITS.minted; i++) assert.ok((await f.token("octo-owner/first", { refused: true })).token);
  const over = await f.token("octo-owner/first", { refused: true });
  assert.equal(over.error, "rate_limited");
  assert.ok(over.retry_after > 0 && over.retry_after <= 3600);
  assert.ok((await f.token("octo-owner/first", {}, { node: "d".repeat(64), live: () => true })).token);
  f.hub.now += HOUR + 1;
  assert.ok((await f.token("octo-owner/first", { refused: true })).token);
});

test("asks for many repositories at once stay within the hour's limit", async () => {
  const f = setup();
  f.hub.repos = Array.from({ length: TOKEN_LIMITS.minted + 5 }, (_, i) => ({ id: i + 1, full_name: `octo-owner/r${i}`, owner: OWNER_ID, push: true }));
  await f.connect("all");
  const replies = await Promise.all(f.hub.repos.map(({ full_name }) => f.token(full_name)));
  assert.equal(replies.filter(({ token }) => token).length, TOKEN_LIMITS.minted);
  assert.ok(replies.filter(({ token }) => !token).every(({ error, retry_after }) => error === "rate_limited" && retry_after > 0));
});

test("the app deleted on GitHub reads as not set up, and connecting makes a new one", async () => {
  const f = setup();
  await f.connect();
  f.hub.app!.client_secret = "changed-by-him";
  assert.equal((await f.token()).error, "needs_app");
  assert.equal(f.github.status().state, "needs_app");
  assert.ok((await f.github.start(await f.ticket(), f.browser) as any).create);
});

// Webhooks

test("webhooks need GitHub's signature, count once, and carry only which pull request changed", async () => {
  const f = setup();
  await f.connect();
  const sha = "a".repeat(40);
  const data = { action: "opened", repository: { full_name: "octo-owner/first" }, pull_request: { number: 4, title: "private words", head: { sha } } };
  assert.equal(await f.event("pull_request", data, { signature: f.hub.signed(JSON.stringify(data), "guess") }), 401);
  assert.equal(await f.github.event({ event: "pull_request", delivery: "delivery-1", signature: null }, JSON.stringify(data)), 401);
  assert.equal(f.hints.length, 0);
  assert.equal(await f.event("pull_request", data, { delivery: "delivery-1" }), 202);
  assert.equal(await f.event("pull_request", data, { delivery: "delivery-1" }), 200);
  assert.equal(await f.event("pull_request", data, { delivery: "delivery-2" }), 200, "a replay under a new id is dropped");
  assert.deepEqual(f.hints, [{ changes: [{ repository: "octo-owner/first", pull_request: 4, head: sha, kind: "pullRequest", at: f.hub.now }], reviews: true }]);
  await f.event("check_run", { repository: { full_name: "octo-owner/first" }, check_run: { head_sha: sha, pull_requests: [] } });
  await f.event("status", { repository: { full_name: "octo-owner/first" }, sha });
  await f.event("issue_comment", { repository: { full_name: "octo-owner/first" }, issue: { number: 9 } });
  await f.event("issue_comment", { repository: { full_name: "octo-owner/first" }, issue: { number: 4, pull_request: {} } });
  assert.deepEqual(f.hints.slice(1).flatMap(({ changes }) => changes.map(({ kind, head, pull_request }) => [kind, head, pull_request])),
    [["checks", sha, undefined], ["checks", sha, undefined], ["comment", undefined, 4]]);
});

// Remy's and his bots' actions

test("an agent gets GitHub's answer without a token, within the repositories and access it was given", async () => {
  const f = setup();
  await f.connect("all");
  f.hub.items = ["first", "second"].map((name, i) => ({ id: i, title: name, repository_url: `https://api.github.com/repos/octo-owner/${name}` }));
  const remy = new GitHubTools(f.github);
  const bot = new GitHubTools(f.github, { agent: "reviewer", repositories: ["octo-owner/first"], access: "read" });
  const search = { tool: "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", arguments: { q: "is:open is:pr" } };
  assert.equal(((await remy.run(search)).data as any).items.length, 2);
  assert.deepEqual(((await bot.run(search)).data as any).items.map((item: any) => item.title), ["first"]);
  const comment = { tool: "GITHUB_CREATE_AN_ISSUE_COMMENT", arguments: { owner: "octo-owner", repo: "first", issue_number: 1, body: "hi" } };
  assert.match((await bot.run(comment)).text, /only read/);
  assert.match((await bot.run({ tool: "GITHUB_GET_A_REPOSITORY", arguments: { owner: "octo-owner", repo: "second" } })).text, /wasn't given/);
  const sent = await remy.run(comment);
  assert.equal(sent.ok, true);
  assert.equal(/ghu_|node_id|api\.github/.test(sent.text), false);
  assert.equal((await remy.execute("GITHUB_GET_REPOSITORY_CONTENT", { owner: "octo-owner", repo: "first", path: "docs/a.md" }) as any).content, "héllo\n");
});

test("an action never drops an approved detail or leaves its repository", async () => {
  const f = setup();
  await f.connect();
  const remy = new GitHubTools(f.github);
  const before = f.hub.calls.length;
  const at = { owner: "octo-owner", repo: "first" };
  assert.match((await remy.run({ tool: "GITHUB_CREATE_AN_ISSUE", arguments: { ...at, title: "x", parent_issue_id: 3 } })).text, /can't set parent issue id/);
  for (const args of [{ ...at, repo: ".." }, { ...at, owner: "a/b" }]) assert.equal((await remy.run({ tool: "GITHUB_GET_A_REPOSITORY", arguments: args })).ok, false);
  assert.equal((await remy.run({ tool: "GITHUB_GET_REPOSITORY_CONTENT", arguments: { ...at, path: "../../second" } })).ok, false);
  assert.equal((await remy.run({ tool: "GITHUB_DELETE_A_REPOSITORY", arguments: at })).ok, false);
  assert.equal(f.hub.calls.length, before);
});

test("a write whose answer was lost is unknown, never reported as failed, and isn't sent twice", async () => {
  const f = setup();
  await f.connect();
  f.hub.fault = failing(/comments$/, "lost");
  const comment = { tool: "GITHUB_CREATE_AN_ISSUE_COMMENT", arguments: { owner: "octo-owner", repo: "first", issue_number: 1, body: "hi" } };
  const error = await new GitHubTools(f.github).run(comment).then(() => undefined, (thrown) => thrown);
  assert.ok(error instanceof GitHubError);
  assert.equal(unknownOutcome(error), true);
  assert.equal(f.hub.seen("/repos/octo-owner/first/issues/1/comments"), 1);
  f.hub.fault = failing(/comments$/, { status: 502 });
  assert.equal(unknownOutcome(await new GitHubTools(f.github).run(comment).catch((thrown) => thrown)), true);
  f.hub.fault = failing(/comments$/, { status: 403 });
  assert.equal((await new GitHubTools(f.github).run(comment)).ok, false);
});
