import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { handle } from "../worker/app.ts";
import { brainSource } from "../worker/brain.ts";
import { demoSource } from "../worker/demo.ts";
import { accessIdentity, csrfToken } from "../worker/security.ts";
import type { AuditEntry } from "../shared/types.ts";
import type { Passkey, Pending, Store } from "../worker/store.ts";

const ORIGIN = "https://admin.example";
const SECRET = "test-secret";

function memoryStore(log: Omit<AuditEntry, "id" | "at">[]) {
  const keys: Passkey[] = [];
  const challenges = new Map<string, Pending & { expires: number }>();
  const grants = new Map<string, number>();
  const marks = { read: new Set<string>(), seen: new Set<string>() };
  const store: Store & { keys: Passkey[]; grants: Map<string, number>; allow(action: string, target?: string, session?: string, until?: number): void } = {
    keys, grants,
    allow: (action, target = "", session = "s1", until = Date.now() + 60_000) => void grants.set(`${session}|${action}|${target}`, until),
    record: async (entry) => void log.push(entry),
    list: async () => [],
    passkeys: async () => keys,
    addPasskey: async (passkey) => void keys.push(passkey),
    setCounter: async () => {},
    putChallenge: async (session, pending, expires) => void challenges.set(session, { ...pending, expires }),
    takeChallenge: async (session, now) => {
      const found = challenges.get(session);
      challenges.delete(session);
      if (!found || found.expires < now) return null;
      const { expires: _, ...pending } = found;
      return pending;
    },
    marked: async (kind) => new Set(marks[kind]),
    mark: async (kind, ids) => void ids.forEach((id) => marks[kind].add(id)),
    grant: async (session, action, target, until) => void grants.set(`${session}|${action}|${target}`, until),
    consumeGrant: async (session, action, target, now) => {
      const key = `${session}|${action}|${target}`;
      const until = grants.get(key) ?? 0;
      grants.delete(key);
      return until >= now;
    },
  };
  return store;
}

function setup() {
  const log: Omit<AuditEntry, "id" | "at">[] = [];
  const store = memoryStore(log);
  const deps = {
    identify: async (request: Request) => (request.headers.get("x-test-owner") ? { email: "owner@example.com", session: request.headers.get("x-test-session") ?? "s1" } : null),
    csrfSecret: SECRET, source: demoSource(), store, assets: async () => new Response("<html>"), demo: false,
  };
  return { log, deps, store };
}
const post = async (path: string, headers: Record<string, string> = {}, body = "{}") =>
  new Request(ORIGIN + path, { method: "POST", body, headers: { "x-test-owner": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json", "x-csrf-token": await csrfToken(SECRET, "s1"), ...headers } });

test("nobody but the owner gets the page or the API", async () => {
  const { deps } = setup();
  assert.equal((await handle(new Request(ORIGIN + "/"), deps)).status, 403);
  assert.equal((await handle(new Request(ORIGIN + "/api/people"), deps)).status, 403);
  const page = await handle(new Request(ORIGIN + "/", { headers: { "x-test-owner": "1" } }), deps);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
});

test("an action without the CSRF token, from another origin or not as JSON is refused and audited", async () => {
  const { deps, log } = setup();
  for (const [headers, reason] of [
    [{ "x-csrf-token": "" }, "csrf"],
    [{ "x-csrf-token": "forged" }, "csrf"],
    [{ origin: "https://evil.example" }, "origin"],
    [{ "sec-fetch-site": "cross-site" }, "origin"],
    [{ "sec-fetch-site": "" }, "origin"],
    [{ "content-type": "text/plain" }, "content_type"],
  ] as [Record<string, string>, string][]) {
    const reply = await handle(await post("/api/invites", headers), deps);
    assert.equal(reply.status, 403);
    assert.equal(((await reply.json()) as { error: string }).error, reason);
  }
  assert.equal(log.length, 6);
  assert.ok(log.every((entry) => entry.outcome === "refused" && entry.action === "invite.issue"));
});

test("a good action runs, is audited before and after without its code, and a token from another session fails", async () => {
  const { deps, log, store } = setup();
  store.allow("invite.issue");
  const reply = await handle(await post("/api/invites", {}, JSON.stringify({ name: "Rosa" })), deps);
  assert.equal(reply.status, 200);
  const issued = (await reply.json()) as { code: string; account: { id: string } };
  assert.match(issued.code, /^REMY-/);
  assert.deepEqual(log, [
    { actor: "owner@example.com", action: "invite.issue", outcome: "started" },
    { actor: "owner@example.com", action: "invite.issue", target: issued.account.id, outcome: "ok" },
  ]);
  assert.ok(!JSON.stringify(log).includes(issued.code));
  const other = await handle(await post("/api/invites", { "x-csrf-token": await csrfToken(SECRET, "s2") }), deps);
  assert.equal(other.status, 403);
});

test("malformed ids never reach the source", async () => {
  const { deps, log } = setup();
  assert.equal((await handle(await post("/api/accounts/owner/revoke"), deps)).status, 404);
  assert.equal((await handle(await post("/api/homes/owner/installs/zz/revoke"), deps)).status, 404);
  assert.equal(log.length, 0);
});

test("Access: only a valid token for this application and the owner's email gets in", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ keys: [jwk] })) as typeof fetch;
  try {
    const identify = accessIdentity({ team: "remy.cloudflareaccess.com", aud: "aud1", owner: "Owner@Example.com" });
    const sign = (claims: Record<string, unknown>, aud = "aud1", iss = "https://remy.cloudflareaccess.com") =>
      new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setSubject("u1").setIssuedAt().setExpirationTime("1h").sign(privateKey);
    const ask = async (token: string) => identify(new Request(ORIGIN, { headers: { "cf-access-jwt-assertion": token } }));
    assert.equal((await ask(await sign({ email: "owner@example.com" })))?.email, "owner@example.com");
    assert.equal(await ask(await sign({ email: "someone@example.com" })), null);
    assert.equal(await ask(await sign({ email: "owner@example.com" }, "other-app")), null);
    assert.equal(await ask(await sign({ email: "owner@example.com" }, "aud1", "https://evil.cloudflareaccess.com")), null);
    assert.equal(await identify(new Request(ORIGIN)), null);
    const now = Math.floor(Date.now() / 1000);
    const stale = await new SignJWT({ email: "owner@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer("https://remy.cloudflareaccess.com").setAudience("aud1").setSubject("u1").setIssuedAt(now - 2 * 3600).setExpirationTime(now + 3600).sign(privateKey);
    assert.equal(await ask(stale), null, "a token older than the one-hour session is refused");
    const ageless = await new SignJWT({ email: "owner@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer("https://remy.cloudflareaccess.com").setAudience("aud1").setSubject("u1").setExpirationTime("1h").sign(privateKey);
    assert.equal(await ask(ageless), null, "a token with no iat is refused");
    assert.equal(await accessIdentity({ team: "", aud: "aud1", owner: "o" })(new Request(ORIGIN, { headers: { "cf-access-jwt-assertion": await sign({ email: "o" }) } })), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the brain client sends the admin token, keeps hashes to a 12-character prefix and resolves it for a revoke", async () => {
  const full = "a1b2c3d4e5f6" + "0".repeat(52);
  const calls: string[] = [];
  const brain = {
    fetch: async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      calls.push(`${init.method} ${pathname}${search} ${(init.headers as Record<string, string>).authorization}`);
      if (pathname === "/admin/installs") return Response.json({ installs: [{ install: full, home: "acct_" + "1".repeat(20), at: 1 }] });
      if (pathname === "/admin/accounts") return Response.json({ accounts: [{ id: "acct_" + "1".repeat(20), name: "Maya", uses: 1, used: 1, signedIn: true, revoked: false, at: 1 }] });
      if (pathname === "/admin/usage") return Response.json({ day: "2026-11-28", caps: { home: 200, all: 2500 }, testers: 10, owner: 5, homes: [] });
      if (pathname.endsWith("/revoke")) return Response.json({ revoked: true });
      return new Response("Not found\n", { status: 404 });
    },
  } as unknown as Fetcher;
  const source = brainSource(brain, "tok");
  const people = await source.people();
  assert.equal(people[1].installs[0].short, "a1b2c3d4e5f6");
  assert.ok(!JSON.stringify(people).includes(full));
  await source.revokeInstall("acct_" + "1".repeat(20), "a1b2c3d4e5f6");
  assert.ok(calls.includes(`POST /admin/installs/${full}/revoke Bearer tok`));
  await assert.rejects(source.ownerCode(), { code: "not_on_brain_yet" });
  await assert.rejects(source.revoke("acct_" + "1".repeat(20)), { status: 502, code: "not_deleted" });
});

test("every change needs Touch ID for that action and target: none, expired, replayed, another session's or another action's grant is refused", async () => {
  const { deps, log, store } = setup();
  const account = "acct_" + "1".repeat(20);
  const refusedWith = async (path: string, headers: Record<string, string> = {}) => {
    const reply = await handle(await post(path, headers), deps);
    assert.equal(reply.status, 403, path);
    assert.equal(((await reply.json()) as { error: string }).error, "step_up");
  };
  for (const path of ["/api/invites", "/api/owner-code", `/api/accounts/${account}/revoke`, `/api/accounts/${account}/reissue`, `/api/accounts/${account}/plan`, `/api/homes/${account}/allowance`]) await refusedWith(path);
  assert.ok(log.every((entry) => entry.outcome === "refused" && entry.detail === "step_up"));

  store.allow("account.revoke", account, "s1", Date.now() - 1);
  await refusedWith(`/api/accounts/${account}/revoke`);
  store.allow("account.revoke", account, "s2");
  await refusedWith(`/api/accounts/${account}/revoke`);
  store.allow("invite.reissue", account);
  await refusedWith(`/api/accounts/${account}/revoke`);
  store.allow("account.revoke", "acct_" + "2".repeat(20));
  await refusedWith(`/api/accounts/${account}/revoke`);

  store.allow("invite.issue");
  assert.equal((await handle(await post("/api/invites"), deps)).status, 200);
  await refusedWith("/api/invites");
});

test("marking feedback read and crashes seen needs no Touch ID but is CSRF-checked and audited", async () => {
  const { deps, log } = setup();
  const inbox = (await (await handle(new Request(ORIGIN + "/api/inbox", { headers: { "x-test-owner": "1" } }), deps)).json()) as { feedback: { id: string; read: boolean }[] };
  const first = inbox.feedback[0].id;
  assert.equal((await handle(await post("/api/feedback/read", {}, JSON.stringify({ ids: [first] })), deps)).status, 200);
  assert.equal((await handle(await post("/api/feedback/read", { "x-csrf-token": "" }, JSON.stringify({ ids: [first] })), deps)).status, 403);
  assert.equal((await handle(await post("/api/feedback/read", {}, JSON.stringify({ ids: ["<script>"] })), deps)).status, 400);
  const after = (await (await handle(new Request(ORIGIN + "/api/inbox", { headers: { "x-test-owner": "1" } }), deps)).json()) as { feedback: { id: string; read: boolean }[] };
  assert.equal(after.feedback.find((note) => note.id === first)?.read, true);
  assert.deepEqual(log.map((entry) => entry.outcome), ["started", "ok", "refused", "started", "refused"]);
});

test("extra allowance is capped per day", async () => {
  const { deps, store } = setup();
  const people = (await (await handle(new Request(ORIGIN + "/api/people", { headers: { "x-test-owner": "1" } }), deps)).json()) as { people: { id: string; owner: boolean }[] };
  const tester = people.people.find((person) => !person.owner)!.id;
  const give = async (cents: number) => (store.allow("home.allowance", tester), handle(await post(`/api/homes/${tester}/allowance`, {}, JSON.stringify({ cents })), deps));
  assert.equal((await give(300)).status, 200);
  assert.equal((await give(300)).status, 409);
  assert.equal((await give(10_000)).status, 400);
});

test("the first passkey registers; after that only an existing one signs, and an answer with no challenge is refused", async () => {
  const { deps, store, log } = setup();
  const body = (extra: Record<string, unknown> = {}) => JSON.stringify({ action: "account.revoke", target: "acct_" + "1".repeat(20), ...extra });
  assert.equal((await handle(await post("/api/passkey/options", {}, JSON.stringify({ action: "anything" })), deps)).status, 400);
  const first = (await (await handle(await post("/api/passkey/options", {}, body()), deps)).json()) as { register: boolean; options: { challenge: string; authenticatorSelection?: { userVerification?: string } } };
  assert.equal(first.register, true);
  assert.equal(first.options.authenticatorSelection?.userVerification, "required");
  store.keys.push({ id: "cred1", publicKey: "AA", counter: 0, at: 1 });
  const next = (await (await handle(await post("/api/passkey/options", {}, body({ registered: false })), deps)).json()) as { register: boolean; options: { userVerification?: string; allowCredentials?: { id: string }[] } };
  assert.equal(next.register, false, "the hint only counts in the preview");
  assert.equal(next.options.userVerification, "required");
  assert.deepEqual(next.options.allowCredentials?.map((key) => key.id), ["cred1"]);
  const forged = await handle(await post("/api/passkey/verify", {}, JSON.stringify({ response: { id: "cred1", rawId: "cred1", type: "public-key", response: {} } })), deps);
  assert.equal(forged.status, 400);
  const replay = await handle(await post("/api/passkey/verify", {}, JSON.stringify({ response: {} })), deps);
  assert.equal(replay.status, 400, "the challenge was used up by the first answer");
  assert.equal(store.grants.size, 0);
  assert.ok(log.filter((entry) => entry.action === "passkey.verify").every((entry) => entry.outcome !== "ok"));
});

test("the request detail holds the words only when the tester attached it to feedback", async () => {
  const { deps } = setup();
  const get = async (path: string) => (await handle(new Request(ORIGIN + path, { headers: { "x-test-owner": "1" } }), deps)).json();
  const { requests } = (await get("/api/requests?outcome=problems")) as { requests: { id: string; attached: boolean; text?: string }[] };
  assert.ok(requests.every((row) => row.text === undefined), "lists never carry words");
  const attached = requests.find((row) => row.attached)!;
  const plain = requests.find((row) => !row.attached)!;
  assert.equal(typeof ((await get(`/api/requests/${attached.id}`)) as { text?: string }).text, "string");
  assert.equal(((await get(`/api/requests/${plain.id}`)) as { text?: string }).text, undefined);
});

test("the audit is written before acting: a failed start write stops the action, a failed outcome write doesn't undo it", async () => {
  const { deps, store, log } = setup();
  let calls = 0;
  const source = { ...deps.source, invite: async (name?: string) => (calls++, deps.source.invite(name)) };
  const failing = (on: (entry: Omit<AuditEntry, "id" | "at">) => boolean) => ({ ...store, record: async (entry: Omit<AuditEntry, "id" | "at">) => { if (on(entry)) throw new Error("audit down"); log.push(entry); } });

  store.allow("invite.issue");
  const stopped = await handle(await post("/api/invites"), { ...deps, source, store: failing((entry) => entry.outcome === "started") });
  assert.equal(stopped.status, 503);
  assert.equal(((await stopped.json()) as { error: string }).error, "audit_unavailable");
  assert.equal(calls, 0);

  store.allow("invite.issue");
  const done = await handle(await post("/api/invites"), { ...deps, source, store: failing((entry) => entry.outcome !== "started") });
  assert.equal(done.status, 200);
  assert.match(((await done.json()) as { code: string }).code, /^REMY-/);
  assert.equal(calls, 1);
  assert.deepEqual(log.map((entry) => entry.outcome), ["started"]);
});
