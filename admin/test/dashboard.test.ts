import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { handle } from "../worker/app.ts";
import { brainSource } from "../worker/brain.ts";
import { demoSource } from "../worker/demo.ts";
import { bodyHash } from "../worker/passkey.ts";
import { accessIdentity, csrfToken } from "../worker/security.ts";
import type { Attention, AuditEntry, Issued, Relink } from "../shared/types.ts";
import type { Passkey, Pending, Store } from "../worker/store.ts";

const ORIGIN = "https://admin.example";
const SECRET = "test-secret";

function memoryStore(log: Omit<AuditEntry, "id" | "at">[]) {
  const keys: Passkey[] = [];
  const used = new Set<string>();
  const challenges = new Map<string, Pending & { expires: number }>();
  const grants = new Map<string, { until: number; body: string }>();
  const marks = { read: new Set<string>(), seen: new Set<string>() };
  const store: Store & { keys: Passkey[]; grants: Map<string, { until: number; body: string }>; allow(action: string, target?: string, session?: string, until?: number, body?: unknown): Promise<void> } = {
    keys, grants,
    allow: async (action, target = "", session = "s1", until = Date.now() + 60_000, body = {}) => void grants.set(`${session}|${action}|${target}`, { until, body: await bodyHash(body) }),
    record: async (entry) => void log.push(entry),
    list: async () => [],
    passkeys: async () => keys,
    addPasskey: async (passkey) => void keys.push(passkey),
    replacePasskeys: async (passkey) => void keys.splice(0, keys.length, passkey),
    enrollUsed: async (hash) => used.has(hash),
    claimEnroll: async (hash) => !used.has(hash) && !!used.add(hash),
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
    grant: async (session, action, target, body, until) => void grants.set(`${session}|${action}|${target}`, { until, body }),
    consumeGrant: async (session, action, target, body, now) => {
      const key = `${session}|${action}|${target}`;
      const found = grants.get(key);
      grants.delete(key);
      return !!found && found.body === body && found.until >= now;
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

const RESERVATIONS_CSV = "/api/reservations.csv";
const RESERVATIONS_SUMMARY = "/api/reservations/summary";

test("reservation CSV fails closed without signed Access, same-origin CSRF or a live binding", async () => {
  const { deps, log } = setup();
  let reads = 0;
  const reservationsDb = { prepare: () => { reads++; throw new Error("unexpected read"); } } as unknown as D1Database;
  const live = { ...deps, reservationsDb };
  const ownerRead = (path: string) => new Request(ORIGIN + path, { headers: { "x-test-owner": "1" } });
  const hidden = { ...live, demo: true };

  assert.equal((await handle(await post(RESERVATIONS_CSV), { ...live, identify: accessIdentity({ aud: "test", owner: "owner@example.com" }) })).status, 403);
  assert.equal((await handle(await post(RESERVATIONS_CSV), { ...live, identify: accessIdentity({ team: "test.cloudflareaccess.com", aud: "test", owner: "owner@example.com" }) })).status, 403);
  assert.equal((await handle(ownerRead(RESERVATIONS_CSV), live)).status, 405);
  const refusedHeaders: Record<string, string>[] = [{ "x-csrf-token": "" }, { origin: "https://other.example" }, { "sec-fetch-site": "same-site" }, { "content-type": "text/plain" }];
  for (const headers of refusedHeaders) {
    assert.equal((await handle(await post(RESERVATIONS_CSV, headers), live)).status, 403);
  }
  assert.equal((await handle(await post(RESERVATIONS_CSV, {}, "[]"), live)).status, 400);
  assert.equal((await handle(await post(RESERVATIONS_CSV), deps)).status, 503);
  assert.equal((await handle(await post(RESERVATIONS_CSV), hidden)).status, 404);
  assert.equal((await handle(new Request(ORIGIN + RESERVATIONS_SUMMARY), live)).status, 403);
  assert.equal((await handle(ownerRead(RESERVATIONS_SUMMARY), deps)).status, 503);
  assert.equal((await handle(ownerRead(RESERVATIONS_SUMMARY), hidden)).status, 404);
  for (const [config, available] of [[deps, false], [hidden, false], [live, true]] as const) {
    const session = await (await handle(ownerRead("/api/session"), config)).json() as { reservationsAvailable: boolean };
    assert.equal(session.reservationsAvailable, available);
  }
  assert.equal(reads, 0);
  assert.deepEqual(log, []);

  for (const request of [await post(RESERVATIONS_CSV), ownerRead(RESERVATIONS_SUMMARY)]) {
    const reply = await handle(request, live);
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: "reservations_unavailable" });
  }
  assert.equal(reads, 2);
  assert.deepEqual(log, []);
});

test("reservation CSV quotes every value, neutralizes spreadsheet formulas and doesn't log rows", async () => {
  const { deps, log } = setup();
  const date = "2026-11-28T23:10:00.000Z";
  const reservationsDb = {
    prepare: (query: string) => {
      assert.equal(query, "SELECT email, created_at, pay_intent, devices, fair_price, utm, reserved_at, plan FROM launch_waitlist ORDER BY created_at, email");
      return { all: async () => ({ results: [
        { email: "sample@example.invalid", created_at: date, pay_intent: "yes", devices: '["mac","ios"]', fair_price: 29.95, utm: '{"source":"launch"}', reserved_at: date, plan: "remy" },
        { email: '+case"quote,comma@example.invalid', created_at: date, pay_intent: "　＝marker" },
        { email: "\tname@example.invalid", created_at: date, pay_intent: "\r\n@marker" },
      ].map((row) => ({ ...row, reserve_token_hash: "synthetic-token-marker" })) }) };
    },
  } as unknown as D1Database;
  const reply = await handle(await post(RESERVATIONS_CSV), { ...deps, reservationsDb });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(reply.headers.get("content-disposition"), 'attachment; filename="launch-reservations.csv"');
  assert.equal(reply.headers.get("cache-control"), "no-store");
  assert.equal(reply.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(reply.headers.get("access-control-allow-origin"), null);
  assert.equal(await reply.text(), [
    "email,created_at,pay_intent,devices,fair_price,utm,reserved_at,plan",
    `"sample@example.invalid","${date}","yes","[""mac"",""ios""]","29.95","{""source"":""launch""}","${date}","remy"`,
    `"'+case""quote,comma@example.invalid","${date}","'　＝marker","","","","",""`,
    `"'\tname@example.invalid","${date}","'\r\n@marker","","","","",""`,
    "",
  ].join("\r\n"));
  assert.deepEqual(log, []);
});

test("the daily reservation summary returns only aggregates, with UTC days and medians of supplied prices", async () => {
  const { deps, log } = setup();
  const sqlite = new DatabaseSync(":memory:");
  try {
    const reservationsDb = {
      prepare: (query: string) => {
        assert.doesNotMatch(query, /\b(?:email|devices|utm|reserve_token_hash)\b/i);
        return { all: async () => ({
          results: sqlite.prepare(query.replaceAll("'now'", "'2026-11-28'").replace("WITH recent AS (", `
            WITH launch_waitlist(created_at, pay_intent, fair_price, reserved_at, plan) AS (VALUES
              ('2026-11-28T01:10:00Z', 'yes', 10, '2026-11-28T01:11:00Z', 'remy'),
              ('2026-11-27T23:00:00-02:00', 'maybe', 50, NULL, NULL),
              ('2026-11-28T03:00:00Z', 'no', 100, '2026-11-28T03:01:00Z', 'max'),
              ('2026-11-27T01:00:00Z', 'yes', 0, '2026-11-27T01:01:00Z', 'pro'),
              ('2026-11-27T02:00:00Z', 'yes', 21.5, NULL, NULL),
              ('2026-11-27T03:00:00Z', 'maybe', NULL, NULL, NULL),
              ('2026-10-30T00:00:00Z', 'no', NULL, NULL, NULL),
              ('2026-10-29T23:59:59Z', 'no', 1000, NULL, NULL),
              ('2026-11-29T00:00:00Z', 'yes', 1000, NULL, NULL)
            ), recent AS (`)).all(),
        }) };
      },
    } as unknown as D1Database;
    const reply = await handle(new Request(ORIGIN + RESERVATIONS_SUMMARY, { headers: { "x-test-owner": "1" } }), { ...deps, reservationsDb });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.deepEqual(await reply.json(), { days: [
      { day: "2026-11-28", signups: 3, yes: 1, maybe: 1, no: 1, medianFairPrice: 50, reserved: 2, plans: { remy: 1, pro: 0, max: 1 } },
      { day: "2026-11-27", signups: 3, yes: 2, maybe: 1, no: 0, medianFairPrice: 10.75, reserved: 1, plans: { remy: 0, pro: 1, max: 0 } },
      { day: "2026-10-30", signups: 1, yes: 0, maybe: 0, no: 1, medianFairPrice: null, reserved: 0, plans: { remy: 0, pro: 0, max: 0 } },
    ] });
    assert.deepEqual(log, []);
  } finally {
    sqlite.close();
  }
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
  await store.allow("invite.issue", "", "s1", undefined, { name: "Rosa" });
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
  const source = brainSource(brain);
  const people = await source.people();
  assert.equal(people[1].installs[0].short, "a1b2c3d4e5f6");
  assert.ok(!JSON.stringify(people).includes(full));
  await source.revokeInstall("acct_" + "1".repeat(20), "a1b2c3d4e5f6");
  assert.ok(calls.includes(`POST /admin/installs/${full}/revoke undefined`), "the binding is the authentication, so no token is sent");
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

  await store.allow("account.revoke", account, "s1", Date.now() - 1);
  await refusedWith(`/api/accounts/${account}/revoke`);
  await store.allow("account.revoke", account, "s2");
  await refusedWith(`/api/accounts/${account}/revoke`);
  await store.allow("invite.reissue", account);
  await refusedWith(`/api/accounts/${account}/revoke`);
  await store.allow("account.revoke", "acct_" + "2".repeat(20));
  await refusedWith(`/api/accounts/${account}/revoke`);

  await store.allow("invite.issue");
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
  const give = async (cents: number) => (await store.allow("home.allowance", tester, "s1", undefined, { cents }), handle(await post(`/api/homes/${tester}/allowance`, {}, JSON.stringify({ cents })), deps));
  assert.equal((await give(300)).status, 200);
  assert.equal((await give(300)).status, 409);
  assert.equal((await give(10_000)).status, 400);
});

test("a passkey registers only with the setup code; after that only an existing one signs, and an answer with no challenge is refused", async () => {
  const { deps: plain, store, log } = setup();
  const deps = { ...plain, enroll: "setup-code-123" };
  const body = (extra: Record<string, unknown> = {}) => JSON.stringify({ action: "account.revoke", target: "acct_" + "1".repeat(20), ...extra });
  const options = async (extra: Record<string, unknown>, using: Parameters<typeof handle>[1] = deps) => handle(await post("/api/passkey/options", {}, body(extra)), using);
  assert.equal((await handle(await post("/api/passkey/options", {}, JSON.stringify({ action: "anything" })), deps)).status, 400);
  for (const [extra, using] of [[{}, deps], [{ enroll: "wrong" }, deps], [{ enroll: "setup-code-123" }, plain]] as const) {
    const refused = await options(extra, using);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: string }).error, "enroll_required");
  }
  const first = (await (await options({ enroll: "setup-code-123" })).json()) as { register: boolean; options: { challenge: string; authenticatorSelection?: { userVerification?: string } } };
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

/** A software authenticator's "none" attestation for `challenge`, as a browser would send it after Touch ID. */
async function attestation(challenge: string) {
  const cbor = (value: unknown): number[] => {
    const head = (major: number, n: number) => n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : [major << 5 | 25, n >> 8, n & 255];
    if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
    if (typeof value === "string") return [...head(3, value.length), ...new TextEncoder().encode(value)];
    if (value instanceof Uint8Array) return [...head(2, value.length), ...value];
    const entries = value instanceof Map ? [...value] : Object.entries(value as object);
    return [...head(5, entries.length), ...entries.flatMap(([key, item]) => [...cbor(key), ...cbor(item)])];
  };
  const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
  const id = crypto.getRandomValues(new Uint8Array(16));
  const key = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33)]]));
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(ORIGIN).hostname)));
  const authData = new Uint8Array([...rpIdHash, 0x45, 0, 0, 0, 0, ...new Uint8Array(16), 0, id.length, ...id, ...key]);
  const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin: ORIGIN }));
  return {
    id: b64url(id), rawId: b64url(id), type: "public-key", clientExtensionResults: {},
    response: { clientDataJSON: b64url(clientData), attestationObject: b64url(new Uint8Array(cbor({ fmt: "none", attStmt: {}, authData }))) },
  };
}

test("a setup code registers one passkey: once it has, the code and any challenge already handed out for it are refused", async () => {
  const { deps: plain, store } = setup();
  const deps = { ...plain, enroll: "setup-code-123" };
  const as = async (session: string, path: string, body: unknown) =>
    handle(await post(path, { "x-test-session": session, "x-csrf-token": await csrfToken(SECRET, session) }, JSON.stringify(body)), deps);
  const begin = async (session: string) => {
    const reply = await as(session, "/api/passkey/options", { action: "account.revoke", target: "acct_" + "1".repeat(20), enroll: "setup-code-123" });
    assert.equal(reply.status, 200);
    return ((await reply.json()) as { options: { challenge: string } }).options.challenge;
  };
  const [first, second] = [await begin("s1"), await begin("s2")];
  assert.equal((await as("s1", "/api/passkey/verify", { response: await attestation(first) })).status, 200);
  assert.equal(store.keys.length, 1);
  const registered = store.keys[0].id;
  assert.equal((await as("s1", "/api/passkey/options", { action: "account.revoke", target: "acct_" + "1".repeat(20), enroll: "setup-code-123" })).status, 403, "a setup code registers once, even if the secret is never deleted");
  const stale = await as("s2", "/api/passkey/verify", { response: await attestation(second) });
  assert.equal(stale.status, 403, "a challenge handed out before the code was used can't replace the passkey");
  assert.deepEqual(store.keys.map((key) => key.id), [registered]);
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

test("a request opens scoped to its home, an install's home included, and a malformed home is refused", async () => {
  const { deps } = setup();
  const homes: (string | undefined)[] = [];
  const source = { ...deps.source, request: async (id: string, home?: string) => (homes.push(home), deps.source.request(id)) };
  const get = (path: string) => handle(new Request(ORIGIN + path, { headers: { "x-test-owner": "1" } }), { ...deps, source });
  const { requests } = (await (await get("/api/requests?outcome=problems")).json()) as { requests: { id: string }[] };
  const install = "install:" + "a".repeat(64);
  assert.equal((await get(`/api/requests/${requests[0].id}?home=${encodeURIComponent(install)}`)).status, 200);
  assert.equal((await get(`/api/requests/${requests[0].id}?home=acct_${"1".repeat(20)}`)).status, 200);
  assert.deepEqual(homes, [install, "acct_" + "1".repeat(20)]);
  assert.equal((await get(`/api/requests/${requests[0].id}?home=install:nothex`)).status, 400);
});

test("the audit is written before acting: a failed start write stops the action, a failed outcome write doesn't undo it", async () => {
  const { deps, store, log } = setup();
  let calls = 0;
  const source = { ...deps.source, invite: async (name?: string) => (calls++, deps.source.invite(name)) };
  const failing = (on: (entry: Omit<AuditEntry, "id" | "at">) => boolean) => ({ ...store, record: async (entry: Omit<AuditEntry, "id" | "at">) => { if (on(entry)) throw new Error("audit down"); log.push(entry); } });

  await store.allow("invite.issue");
  const stopped = await handle(await post("/api/invites"), { ...deps, source, store: failing((entry) => entry.outcome === "started") });
  assert.equal(stopped.status, 503);
  assert.equal(((await stopped.json()) as { error: string }).error, "audit_unavailable");
  assert.equal(calls, 0);

  await store.allow("invite.issue");
  const lines: string[] = [];
  const error = console.error;
  console.error = (line: string) => void lines.push(line);
  const done = await handle(await post("/api/invites"), { ...deps, source, store: failing((entry) => entry.outcome !== "started") }).finally(() => (console.error = error));
  assert.equal(done.status, 200);
  assert.equal(done.headers.get("x-audit"), "incomplete");
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ["audit", "action", "target", "outcome"]);
  assert.ok(!lines[0].includes("REMY-"), "the code never reaches the log");
  assert.match(((await done.json()) as { code: string }).code, /^REMY-/);
  assert.equal(calls, 1);
  assert.deepEqual(log.map((entry) => entry.outcome), ["started"]);
});

test("Touch ID approves one body: the card names the person and amount, and a grant for $1 doesn't let $5 through", async () => {
  const { deps, store } = setup();
  const people = (await (await handle(new Request(ORIGIN + "/api/people", { headers: { "x-test-owner": "1" } }), deps)).json()) as { people: { id: string; name: string; owner: boolean }[] };
  const tester = people.people.find((person) => !person.owner)!;
  const give = (cents: number) => post(`/api/homes/${tester.id}/allowance`, {}, JSON.stringify({ cents }));
  const refused = await handle(await give(100), deps);
  assert.equal(refused.status, 403);
  const card = async (body: Record<string, unknown>) => ((await (await handle(await post("/api/passkey/options", {}, JSON.stringify({ registered: false, ...body })), { ...deps, demo: true })).json()) as { label: string }).label;
  assert.equal(await card({ action: "home.allowance", target: tester.id, body: { cents: 100 } }), `Give ${tester.name} $1.00 more today`);
  await store.allow("home.allowance", tester.id, "s1", undefined, { cents: 100 });
  assert.equal((await handle(await give(500), deps)).status, 403, "the body changed after Touch ID");
  await store.allow("home.allowance", tester.id, "s1", undefined, { cents: 100 });
  assert.equal((await handle(await give(100), deps)).status, 200);
  assert.equal(await card({ action: "account.revoke", target: tester.id }), `Revoke ${tester.name} and delete their data`);
});

test("the brain client reads the request log's shapes: names joined in, steps only in the detail, words only from attached feedback, no run labels", async () => {
  const account = "acct_" + "1".repeat(20);
  const now = Date.now();
  const replies: Record<string, unknown> = {
    "/admin/accounts": { accounts: [{ id: account, name: "Maya", uses: 1, used: 1, signedIn: true, revoked: false, at: now - 10 * 86_400_000 }] },
    "/admin/live": { runs: [{ id: "r9", home: account, startedAt: now - 5000 }, { id: "r8", home: "owner", app: "Safari", startedAt: now - 1000 }] },
    "/admin/requests/r1": { id: "r1", at: now, home: account, app: "Spotify", outcome: "failed", reason: "not_found", ms: 900, cents: 2, attached: true,
      steps: [{ tool: "click", app: "Spotify", ms: 400, ok: false, error: "not_found" }], feedback: { id: "fb1", text: "play my focus playlist" } },
    "/admin/funnel": { homes: [{ home: account, installed: now - 9 * 86_400_000, firstRequest: now - 9 * 86_400_000, day2: now - 8 * 86_400_000 }] },
  };
  const brain = { fetch: async (url: string) => Response.json(replies[new URL(url).pathname] ?? {}) } as unknown as Fetcher;
  const source = brainSource(brain);
  assert.deepEqual((await source.live())?.map((run) => [run.person, run.app]), [["Maya", "Starting"], ["You", "Safari"]]);
  const detail = await source.request("r1");
  assert.equal(detail.person, "Maya");
  assert.equal(detail.steps, 1);
  assert.equal(detail.stepList[0].error, "not_found");
  assert.equal(detail.text, "play my focus playlist");
  const funnel = await source.funnel();
  assert.deepEqual(funnel?.people[0], { id: account, name: "Maya", invited: now - 10 * 86_400_000, installed: now - 9 * 86_400_000, firstRequest: now - 9 * 86_400_000, day2: true, day7: false });
});


test("binding a device to the owner's home needs Touch ID for that full install and kind, and the brain gets the kind", async () => {
  const { deps, store, log } = setup();
  const install = "ab".repeat(32);
  const bound: [string, string | undefined][] = [];
  const withBind = { ...deps, source: { ...deps.source, bindOwner: async (to: string, kind?: string) => { bound.push([to, kind]); } } };
  const bind = async (body: Record<string, unknown>) => (await handle(await post(`/api/installs/${install}/owner`, {}, JSON.stringify(body)), withBind)).status;
  assert.equal(await bind({ install, kind: "windows" }), 403, "no Touch ID yet");
  await store.allow("install.owner", `owner/${install.slice(0, 12)}`, "s1", undefined, { install, kind: "windows" });
  assert.equal(await bind({ install, kind: "mac" }), 403, "the kind changed after Touch ID");
  await store.allow("install.owner", `owner/${install.slice(0, 12)}`, "s1", undefined, { install, kind: "windows" });
  assert.equal(await bind({ install, kind: "windows" }), 200);
  assert.deepEqual(bound, [[install, "windows"]]);
  assert.ok(!JSON.stringify(log).includes(install), "the audit keeps only the 12-character prefix");
  for (const kind of ["constructor", "toString", ["mac"]]) {
    await store.allow("install.owner", `owner/${install.slice(0, 12)}`, "s1", undefined, { install, kind });
    assert.equal(await bind({ install, kind }), 400, `${String(kind)} isn't a kind`);
  }
  assert.deepEqual(bound, [[install, "windows"]], "nothing unknown reaches the brain");

  const calls: string[] = [];
  const brain = { fetch: async (url: string, init: RequestInit) => (calls.push(`${init.method} ${new URL(url).pathname}${new URL(url).search}`), Response.json({ bound: true })) } as unknown as Fetcher;
  await brainSource(brain).bindOwner(install, "windows");
  await brainSource(brain).bindOwner(install);
  assert.deepEqual(calls, [`POST /admin/installs/${install}/owner?kind=windows`, `POST /admin/installs/${install}/owner`]);
});

test("re-links expose only prefixes and match the current binding by full digest and home", async () => {
  const [from, to, gone, elsewhere] = ["a", "b", "c", "e"].map((char) => char.repeat(64));
  const home = `acct_${"1".repeat(20)}`;
  const calls: string[] = [];
  const brain = {
    fetch: async (url: string) => {
      const { pathname, search } = new URL(url);
      calls.push(pathname + search);
      if (pathname === "/admin/relinks") return Response.json({ relinks: [
        { from, to, home, at: 3 }, { from: to, to: gone, home, at: 2 }, { from: gone, to: elsewhere, home, at: 1 },
      ] });
      if (pathname === "/admin/installs") return Response.json({ installs: [
        { install: to, home, at: 3 }, { install: gone.slice(0, 12) + "d".repeat(52), home, at: 2 }, { install: elsewhere, home: "owner", at: 1 },
      ] });
      return new Response("Not found\n", { status: 404 });
    },
  } as unknown as Fetcher;
  const expected = { relinks: [
    { from: from.slice(0, 12), to: to.slice(0, 12), bound: true, home, at: 3 },
    { from: to.slice(0, 12), to: gone.slice(0, 12), bound: false, home, at: 2 },
    { from: gone.slice(0, 12), to: elsewhere.slice(0, 12), bound: false, home, at: 1 },
  ] };
  const { deps } = setup();
  const get = (path: string, source = brainSource(brain)) => handle(new Request(ORIGIN + path, { headers: { "x-test-owner": "1" } }), { ...deps, source });
  assert.deepEqual(await (await get(`/api/relinks?home=${home}`)).json(), expected);
  assert.deepEqual(await (await get("/api/relinks")).json(), expected);
  assert.equal((await get(`/api/relinks?home=install:${"a".repeat(64)}`)).status, 400);
  assert.deepEqual(calls, [`/admin/relinks?home=${home}`, `/admin/installs?home=${home}`, "/admin/relinks", "/admin/installs"]);
  assert.equal((await handle(new Request(ORIGIN + "/api/relinks"), deps)).status, 403);

  const missing = () => new Response("Not found\n", { status: 404 });
  const oldBrain = { fetch: async (url: string) => {
    assert.equal(new URL(url).pathname, "/admin/relinks");
    return missing();
  } } as unknown as Fetcher;
  assert.deepEqual(await (await get("/api/relinks", brainSource(oldBrain))).json(), { relinks: null });
  const noInstalls = { fetch: async (url: string) => new URL(url).pathname === "/admin/relinks" ? brain.fetch(url) : missing() } as unknown as Fetcher;
  assert.equal((await get("/api/relinks", brainSource(noInstalls))).status, 502);
});

test("re-link recovery actions require CSRF and Touch ID, audit the prefix or account only, and clear demo bindings", async () => {
  const { deps, log, store } = setup();
  const get = async <T>(path: string) => (await (await handle(new Request(ORIGIN + path, { headers: { "x-test-owner": "1" } }), deps)).json()) as T;
  const { relinks } = await get<Attention>("/api/attention");
  const move = relinks[0];
  assert.ok(move);
  const { home, to } = move;
  const target = `${home}/${to}`;
  const signOut = `/api/homes/${home}/installs/${to}/revoke`;
  const replacement = `/api/accounts/${home}/reissue`;
  for (const path of [signOut, replacement]) {
    for (const [headers, error] of [[{ "x-csrf-token": "" }, "csrf"], [{}, "step_up"]] as const) {
      const reply = await handle(await post(path, headers), deps);
      assert.equal(reply.status, 403);
      assert.deepEqual(await reply.json(), error === "csrf" ? { error } : { error, action: path === signOut ? "install.revoke" : "invite.reissue", target: path === signOut ? target : home });
    }
  }
  const moves = () => get<{ relinks: Relink[] }>(`/api/relinks?home=${home}`);
  assert.equal((await moves()).relinks[0].bound, true);

  const person = (await deps.source.people()).find((row) => row.id === home)!;
  person.installs.push({ short: "abcdef012345", at: Date.now() });
  log.length = 0;
  await store.allow("install.revoke", target);
  assert.equal((await handle(await post(signOut), deps)).status, 200);
  assert.equal((await moves()).relinks[0].bound, false);
  assert.ok(!(await get<Attention>("/api/attention")).relinks.some((row) => row.home === home));
  assert.equal(person.installs.length, 1);

  await store.allow("invite.reissue", home);
  const reply = await handle(await post(replacement), deps);
  assert.equal(reply.status, 200);
  assert.match(((await reply.json()) as Issued).code, /^REMY-/);
  assert.equal(person.installs.length, 0);
  assert.ok(!(await deps.source.people()).some((row) => row.id === home));
  assert.equal((await deps.source.invites()).find((row) => row.id === home)?.status, "unused");
  assert.deepEqual(log.map(({ action, target, outcome }) => [action, target, outcome]), [
    ["install.revoke", target, "started"], ["install.revoke", target, "ok"],
    ["invite.reissue", home, "started"], ["invite.reissue", home, "ok"],
  ]);
});

test("approval keys: the page sees prefixes, and the brain client trusts the one full install a prefix names with exactly the signed fields", async () => {
  const full = "c0ffee".repeat(10) + "abcd";
  const calls: { path: string; body?: unknown }[] = [];
  const brain = {
    fetch: async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      calls.push({ path: `${init.method} ${pathname}${search}`, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (pathname === "/admin/approval-keys") return Response.json({ trusted: [], pending: [{ install: full, home: "owner", alg: "ES256", keySha256: "k".repeat(64), fingerprint: "B663-H6XU-75BU-64RN", at: 1, kind: "windows", name: "Karanvir's PC" }] });
      if (pathname === "/admin/passkeys") return Response.json({ passkeys: [{ credential: "cred1", rp: "admin.example", origin: "https://admin.example", transports: ["internal"], at: 2 }] });
      if (pathname.endsWith("/trust")) return Response.json({ install: full, fingerprint: "B663-H6XU-75BU-64RN", trusted: true });
      if (pathname === "/admin/passkeys/challenge") return Response.json({ nonce: "n2", challenge: "n2", expires: 3, endorse: true });
      if (pathname === "/admin/passkeys/cred1/challenge") return Response.json({ nonce: "n3", challenge: "c3", expires: 3 });
      if (pathname === "/admin/passkeys" || pathname.endsWith("/remove")) return Response.json({ ok: true });
      return new Response("Not found\n", { status: 404 });
    },
  } as unknown as Fetcher;
  const source = brainSource(brain);
  const approvals = await source.approvals();
  assert.deepEqual(approvals?.keys, [{ short: full.slice(0, 12), home: "owner", fingerprint: "B663-H6XU-75BU-64RN", keySha256: "k".repeat(64), trusted: false, at: 1, kind: "windows", name: "Karanvir's PC" }]);
  assert.deepEqual(approvals?.passkeys, [{ credential: "cred1", transports: ["internal"], at: 2 }]);
  assert.ok(!JSON.stringify(approvals).includes(full));
  const signed = { nonce: "n1", keySha256: "k".repeat(64), credential: "cred1", authenticatorData: "ad", clientDataJson: "cd", signature: "sig" };
  assert.deepEqual(await source.trust(full.slice(0, 12), signed), { fingerprint: "B663-H6XU-75BU-64RN" });
  assert.deepEqual(calls.at(-1), { path: `POST /admin/approval-keys/${full}/trust`, body: { key_sha256: "k".repeat(64), nonce: "n1", credential: "cred1", authenticator_data: "ad", client_data_json: "cd", signature: "sig" } });
  await assert.rejects(source.trust("ffffffffffff", signed), { status: 404, code: "no_pending_key" });

  const assertion = { credential: "cred1", authenticatorData: "ad", clientDataJson: "cd", signature: "sig" };
  const sent = { credential: "cred1", authenticator_data: "ad", client_data_json: "cd", signature: "sig" };
  assert.deepEqual(await source.passkeyChallenge(), { nonce: "n2", challenge: "n2", endorse: true });
  await source.addPasskey({ nonce: "n2", credential: "cred2", key: "pk", authenticatorData: "ad2", clientDataJson: "cd2", transports: [], rp: "admin.example", origin: "https://admin.example", assertion });
  assert.deepEqual(calls.at(-1), { path: "POST /admin/passkeys", body: { nonce: "n2", credential: "cred2", key: "pk", authenticator_data: "ad2", client_data_json: "cd2", transports: [], rp: "admin.example", origin: "https://admin.example", assertion: sent } });
  assert.deepEqual(await source.removeChallenge("cred1"), { nonce: "n3", challenge: "c3" });
  await source.removePasskey("cred1", "n3", assertion);
  assert.deepEqual(calls.at(-1), { path: "POST /admin/passkeys/cred1/remove", body: { nonce: "n3", assertion: sent } });
});

test("trusting a key needs Touch ID for that key and that signed body, only for the owner's devices, and a new passkey's site comes from the request", async () => {
  const { deps, store } = setup();
  const added: unknown[] = [];
  const trusted: unknown[] = [];
  const withKeys = { ...deps, source: { ...deps.source, addPasskey: async (passkey: unknown) => { added.push(passkey); }, trust: async (short: string, signed: unknown) => (trusted.push([short, signed]), { fingerprint: "B663-H6XU-75BU-64RN" }) } };
  const send = async (path: string, body: unknown) => (await handle(await post(path, {}, JSON.stringify(body)), withKeys)).status;
  const short = "c0ffeec0ffee";
  const body = { nonce: "n1", keySha256: "k".repeat(64), response: { id: "cred1", response: { authenticatorData: "ad", clientDataJSON: "cd", signature: "sig" } } };
  assert.equal(await send(`/api/approvals/owner/${short}/trust`, body), 403, "no Touch ID yet");
  await store.allow("approvals.key.trust", `owner/${short}`, "s1", undefined, body);
  assert.equal(await send(`/api/approvals/owner/${short}/trust`, { ...body, nonce: "n2" }), 403, "the signed body changed after Touch ID");
  await store.allow("approvals.key.trust", `owner/${short}`, "s1", undefined, body);
  assert.equal(await send(`/api/approvals/owner/${short}/trust`, body), 200);
  assert.deepEqual(trusted, [[short, { nonce: "n1", keySha256: "k".repeat(64), credential: "cred1", authenticatorData: "ad", clientDataJson: "cd", signature: "sig" }]]);
  assert.equal(await send(`/api/approvals/acct_${"1".repeat(20)}/${short}/trust`, body), 404, "only the owner's devices are trusted here");

  const registration = { nonce: "n3", response: { id: "cred2", response: { publicKey: "pk", authenticatorData: "ad2", clientDataJSON: "cd2", transports: ["internal"] } }, rp: "evil.example", origin: "https://evil.example" };
  await store.allow("approvals.passkey.add", "owner", "s1", undefined, registration);
  assert.equal(await send("/api/approvals/passkeys", registration), 200);
  assert.deepEqual(added, [{ nonce: "n3", credential: "cred2", key: "pk", authenticatorData: "ad2", clientDataJson: "cd2", transports: ["internal"], rp: new URL(ORIGIN).hostname, origin: ORIGIN }]);

  const endorse = await handle(await post("/api/approvals/passkey-endorse-options", {}, JSON.stringify({ nonce: "n4", credential: "cred2", key: "pk" })), withKeys);
  const keySha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pk")))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const message = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`remy-passkey-add-v1\ncred2\n${keySha}\nn4`)));
  assert.equal((await endorse.json() as { options: { challenge: string } }).options.challenge, Buffer.from(message).toString("base64url"), "the brain's addMessage challenge");

  const removal = { credential: "cred1", nonce: "n5", response: { id: "cred1", response: { authenticatorData: "ad", clientDataJSON: "cd", signature: "sig" } } };
  assert.equal(await send("/api/approvals/passkeys/remove", removal), 403, "removing a passkey needs Touch ID too");
});

test("saving a plan reports synced and failed devices without changing the grant requirement", async () => {
  const account = `acct_${"a".repeat(20)}`;
  const { deps, log, store } = setup();
  const url = `/api/accounts/${account}/plan`;
  const input = { plan: "pro" };
  let calls = 0;
  let failed = 1;
  let managed = false;
  const brain = { fetch: async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, `/admin/accounts/${account}/plan`);
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), input);
    calls++;
    return managed ? Response.json({ error: "billing_managed" }, { status: 409 })
      : Response.json({ id: account, plan: input.plan, installs: 2 - failed, failed });
  } } as unknown as Fetcher;
  const real = { ...deps, source: brainSource(brain) };
  const save = async () => handle(await post(url, {}, JSON.stringify(input)), real);
  assert.equal((await save()).status, 403);
  assert.equal(calls, 0);

  for (const failures of [1, 0, 2]) {
    failed = failures;
    await store.allow("account.plan", account, "s1", Date.now() + 60_000, input);
    const reply = await save();
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { plan: "pro", installs: 2 - failures, failed: failures });
    assert.equal(log.at(-1)?.detail, `pro saved; devices synced ${2 - failures}, failed ${failures}`);
  }
  managed = true;
  await store.allow("account.plan", account, "s1", Date.now() + 60_000, input);
  const refusal = await save();
  assert.equal(refusal.status, 409);
  assert.deepEqual(await refusal.json(), { error: "billing_managed" });
  assert.equal(calls, 4);
});
