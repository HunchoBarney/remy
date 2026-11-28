import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts, normalizeCode } from "../src/accounts.ts";
import { api, type ApiDeps, CRASH_BYTES } from "../src/api.ts";
import { INVITE_REQUIRED, OWNER, route, sha256 } from "../src/homes.ts";
import { Inbox, redact } from "../src/inbox.ts";
import { memorySql } from "./sqlite.ts";

const install = (n: number) => `jv1_${String(n).repeat(43).slice(0, 43)}`;
const ADMIN = "admin-secret";

function brain(statuses: Record<string, number> = {}) {
  const sql = memorySql();
  const signedOut: string[] = [];
  const deps: ApiDeps = {
    checkInstall: async (token) => statuses[token] ?? 200,
    accounts: new Accounts(sql),
    inbox: new Inbox(sql),
    adminToken: ADMIN,
    signOut: async (home) => { signedOut.push(home); },
  };
  const call = async (method: string, path: string, token: string, body?: unknown, type = "application/json") => {
    const reply = await api(new Request(`https://brain${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }), deps);
    assert.ok(reply, `${method} ${path} is a route`);
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, any> | null };
  };
  const invite = async (body: Record<string, unknown> = {}) => (await call("POST", "/admin/invites", ADMIN, body)).body as { code: string; account: { id: string; name?: string } };
  const routing = {
    checkInstall: deps.checkInstall,
    directory: { home: async (key: string) => deps.accounts.home(key), bind: async (key: string, home: string) => deps.accounts.bind(key, home) },
    ownsNode: async () => false,
  };
  const connect = (token: string) => route(new Request("https://brain/v1/node", { headers: { authorization: `Bearer ${token}` } }), routing);
  /** Signs installs in to the owner's home, as feedback and crash reports need. */
  const signIn = async (...ns: number[]) => { for (const n of ns) deps.accounts.bind(await sha256(install(n)), OWNER); };
  return { sql, deps, call, invite, connect, signedOut, signIn };
}

test("a tester redeems their invite code once and reaches their own home from then on", async () => {
  const { call, invite, connect } = brain();
  const { code, account } = await invite({ name: "Sam" });
  assert.match(code, /^REMY-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  const typed = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o");
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code: typed }), { status: 200, body: { account: { id: account.id, name: "Sam" } } });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: account.id, name: "Sam" } } });
  assert.deepEqual(await connect(install(1)), { home: account.id, install: install(1) });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 200, body: { account: { id: account.id, name: "Sam" } } });
});

test("the same code signs in again after a reinstall, up to its installs, and two people never share a home", async () => {
  const { call, invite, connect } = brain();
  const sam = await invite({ uses: 2 });
  const kim = await invite();
  assert.notEqual(sam.account.id, kim.account.id);
  assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: sam.code })).status, 200);
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code: sam.code })).status, 200);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(3), { code: sam.code }), { status: 410, body: { error: "used_up" } });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(2), { code: kim.code }), { status: 409, body: { error: "already_bound" } });
  assert.deepEqual(await connect(install(2)), { home: sam.account.id, install: install(2) });
  assert.deepEqual(await connect(install(3)), { refused: 403, reason: INVITE_REQUIRED });
});

test("an account is on one Mac at a time: signing in on one signs the other out, and signing it back in uses nothing up", async () => {
  const { call, invite, connect } = brain();
  const { code, account } = await invite({ uses: 2 });
  await call("POST", "/v1/account/redeem", install(1), { code });
  await call("POST", "/v1/account/redeem", install(2), { code });
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  assert.deepEqual(await connect(install(2)), { home: account.id, install: install(2) });
  for (let n = 0; n < 3; n++) {
    assert.equal((await call("POST", "/v1/account/redeem", install(1), { code })).status, 200);
    assert.equal((await call("POST", "/v1/account/redeem", install(2), { code })).status, 200);
  }
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await connect(install(2)), { home: account.id, install: install(2) });
  assert.deepEqual((await call("GET", "/admin/accounts", ADMIN)).body?.accounts.map((row: { used: number; uses: number; signedIn: boolean }) => [row.used, row.uses, row.signedIn]), [[2, 2, true]]);
});

test("the owner's install answers as the owner and can't be moved to another account", async () => {
  const { deps, call, invite } = brain();
  deps.accounts.bind(await sha256(install(1)), OWNER);
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: OWNER } } });
  const { code } = await invite();
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 409, body: { error: "already_bound" } });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 200, body: { account: { id: OWNER } } });
});

test("wrong codes are refused, and an install that keeps guessing is held off for the hour", async () => {
  const { call, invite } = brain();
  const { code } = await invite();
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code: "REMY-0000-000" }), { status: 400, body: { error: "invalid" } });
  for (let n = 0; n < 9; n++) assert.equal((await call("POST", "/v1/account/redeem", install(1), { code: "REMY-ZZZZ-ZZZZ" })).status, 400);
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 429, body: { error: "rate_limited" } });
  assert.equal((await call("POST", "/v1/account/redeem", install(2), { code })).status, 200);
});

test("revoking an account signs out its Macs and turns its code off", async () => {
  const { call, invite, connect, signedOut } = brain();
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.deepEqual(await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN), { status: 200, body: { id: account.id, revoked: true } });
  assert.deepEqual(signedOut, [account.id]);
  assert.deepEqual(await connect(install(1)), { refused: 403, reason: INVITE_REQUIRED });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 404, body: { error: "no_account" } });
  assert.deepEqual(await call("POST", "/v1/account/redeem", install(1), { code }), { status: 410, body: { error: "used_up" } });
  assert.deepEqual((await call("GET", "/admin/accounts", ADMIN)).body?.accounts.map((row: { revoked: boolean; signedIn: boolean }) => [row.revoked, row.signedIn]), [[true, false]]);
});

test("codes are stored only as their hash", async () => {
  const { sql, invite } = brain();
  const { code } = await invite();
  const stored = JSON.stringify(sql.exec("SELECT * FROM accounts").toArray());
  assert.equal(stored.includes(normalizeCode(code)!), false);
  assert.ok(stored.includes(await sha256(normalizeCode(code)!)));
});

test("unknown installs and an unreachable jarvis-keys are refused before anything is read", async () => {
  const { call } = brain({ [install(1)]: 403, [install(2)]: 503 });
  assert.deepEqual(await call("GET", "/v1/account", install(1)), { status: 401, body: { error: "unknown_install" } });
  assert.deepEqual(await call("GET", "/v1/account", "not-a-token"), { status: 401, body: { error: "unknown_install" } });
  assert.deepEqual(await call("POST", "/v1/feedback", install(2), { text: "hi" }), { status: 503, body: { error: "unavailable" } });
});

test("feedback is stored with nothing that says who sent it, and an email address, phone number or home folder in it is taken out", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1);
  const sent = await call("POST", "/v1/feedback", install(1), {
    text: "Mail to sam.lee+x@example.co.uk failed, call me on +1 (415) 555-0134. Log at /Users/samlee/Library/Logs. Build 2026-11-25 v1.2.3",
    requests: ["req_1", "req-2"], app: { version: "1.0", build: "42" }, os: "macOS 26.1", sentAt: "2026-11-25T20:00:00Z",
  });
  assert.equal(sent.status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.deepEqual(row, {
    id: sent.body?.id, day: row.day,
    text: "Mail to [email] failed, call me on [phone]. Log at ~/Library/Logs. Build 2026-11-25 v1.2.3",
    requests: ["req_1", "req-2"], app: { version: "1.0", build: "42" }, os: "macOS 26.1",
  });
  const everything = JSON.stringify(["feedback", "crashes", "sent_today"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray()));
  for (const personal of [install(1), "samlee", "example.co.uk", "555"]) assert.equal(everything.includes(personal), false, personal);
});

test("gaze diagnostics on feedback keep only known counts and flags, never text", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1, 2);
  const sent = await call("POST", "/v1/feedback", install(1), {
    text: "Gaze picked the wrong button",
    gaze: {
      allowed: true, buttons: false, on: true, calibrated: "yes", camera: "allowed", sigma: [0.041, 0.057],
      counts: { frames: 1200, face_frames: 1100, picks: 3, unsure: -1, targets: 2.5, nexts: "4", screen_text: 9 },
      screen: "Inbox – sam@example.com", point: { x: 10, y: 20 },
    },
  });
  assert.equal(sent.status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.deepEqual(row.gaze, { allowed: true, buttons: false, on: true, camera: "allowed", sigma: [0.041, 0.057], counts: { frames: 1200, face_frames: 1100, picks: 3 } });
  assert.equal(JSON.stringify(sql.exec("SELECT * FROM feedback").toArray()).includes("Inbox"), false);

  for (const gaze of [undefined, "on", [1, 2], { camera: "webcam", sigma: [1], counts: [] }]) {
    const plain = await call("POST", "/v1/feedback", install(2), { text: "hi", gaze });
    assert.equal(plain.status, 201);
  }
  assert.equal((await call("GET", "/admin/feedback", ADMIN)).body?.feedback.filter((r: { gaze?: unknown }) => r.gaze).length, 1);
});

test("a feedback table from before gaze gains the column and keeps its rows", async () => {
  const sql = memorySql();
  sql.exec("CREATE TABLE feedback (id TEXT PRIMARY KEY, day TEXT NOT NULL, text TEXT NOT NULL, requests TEXT NOT NULL, app TEXT NOT NULL, os TEXT, at INTEGER NOT NULL)");
  sql.exec("INSERT INTO feedback (id, day, text, requests, app, os, at) VALUES ('old', '2026-11-25', 'hi', '[]', '{}', NULL, 1)");
  const inbox = new Inbox(sql);
  new Inbox(sql);
  assert.ok("id" in inbox.feedback(install(1), { text: "new", gaze: { on: false } }));
  assert.deepEqual(inbox.feedbackList().map((r) => [r.text, r.gaze]), [["new", { on: false }], ["hi", undefined]]);
});

test("feedback it can't use is refused, and each install sends at most 20 a day", async () => {
  const { call, signIn } = brain();
  await signIn(1, 2);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: " " })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "x".repeat(4001) })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi", requests: ["a b"] })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi", requests: Array(11).fill("a") })).status, 400);
  assert.equal((await call("POST", "/v1/feedback", install(1), "hi", "text/plain")).status, 415);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "x".repeat(17_000) })).status, 413);
  for (let n = 0; n < 20; n++) assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 201);
  assert.deepEqual(await call("POST", "/v1/feedback", install(1), { text: "hi" }), { status: 429, body: { error: "rate_limited" } });
  assert.equal((await call("POST", "/v1/feedback", install(2), { text: "hi" })).status, 201);
});

test("a crash report is kept without its install id or home folder names, and one the Mac shouldn't retry is refused", async () => {
  const { sql, call, signIn } = brain();
  await signIn(1);
  const envelope = {
    schema: 1, kind: "diagnostic", install: "5B1C9E2A-1111-4222-8333-944455556666",
    app: { bundle: "com.karanvirkang.jarvis", version: "1.0", build: "42" }, os: "macOS 26.1", arch: "arm64", sentAt: "2026-11-25T20:00:00Z",
    payload: { crashDiagnostics: [{ callStackTree: { binaryPath: "/Users/samlee/remy-local/Remy.app/Contents/MacOS/Remy" } }] },
  };
  const sent = await call("POST", "/v1/crash-reports", install(1), envelope);
  assert.equal(sent.status, 201);
  const [listed] = (await call("GET", "/admin/crashes", ADMIN)).body?.crashes;
  assert.equal(listed.id, sent.body?.id);
  const report = (await call("GET", `/admin/crashes/${sent.body?.id}`, ADMIN)).body;
  assert.equal(report?.payload.crashDiagnostics[0].callStackTree.binaryPath, "~/remy-local/Remy.app/Contents/MacOS/Remy");
  const everything = JSON.stringify(sql.exec("SELECT * FROM crashes").toArray());
  for (const personal of [envelope.install, install(1), "samlee"]) assert.equal(everything.includes(personal), false, personal);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, app: { ...envelope.app, bundle: "com.example.other" } })).status, 422);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, schema: 2 })).status, 422);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), { ...envelope, payload: { blob: "x".repeat(CRASH_BYTES) } })).status, 413);
});

test("a streamed body with no length is cut off at the limit instead of read to the end", async () => {
  const { deps, signIn } = brain();
  await signIn(1);
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024).fill(32)); } });
  const reply = await api(new Request("https://brain/v1/feedback", {
    method: "POST", body: endless, duplex: "half", headers: { authorization: `Bearer ${install(1)}`, "content-type": "application/json" },
  } as RequestInit), deps);
  assert.equal(reply?.status, 413);
  assert.ok(pulled < 10, `read ${pulled} chunks`);
});

test("crash reports older than 30 days are gone even when no new report arrives", async () => {
  const { deps } = brain();
  const day = 24 * 60 * 60 * 1000;
  const envelope = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: {} };
  const old = deps.inbox.crash(install(1), envelope, Date.now() - 31 * day) as { id: string };
  assert.deepEqual(deps.inbox.crashList(), []);
  assert.equal(deps.inbox.crashReport(old.id), null);
});

test("the admin routes need the admin token, and don't exist without one", async () => {
  const { deps, call } = brain();
  assert.equal((await call("GET", "/admin/feedback", "wrong")).status, 401);
  assert.equal((await call("GET", "/admin/feedback", install(1))).status, 401);
  assert.equal((await call("POST", "/admin/invites", ADMIN, { uses: 0 })).status, 400);
  assert.equal((await call("POST", "/admin/accounts/acct_nope/revoke", ADMIN)).status, 404);
  deps.adminToken = undefined;
  assert.equal((await call("GET", "/admin/feedback", ADMIN)).status, 404);
});

test("redaction keeps dates, versions and short numbers", () => {
  assert.equal(redact("On 2026-11-25 at 10:30, v26.1.0 (25B78) took 1234 ms"), "On 2026-11-25 at 10:30, v26.1.0 (25B78) took 1234 ms");
  assert.equal(redact("text 415.555.0134 or 07700 900123"), "text [phone] or [phone]");
  assert.equal(redact("Call 4155550134 2125550199"), "Call [phone] [phone]");
  assert.equal(redact("Call 4155550134 (2026-11-25)").includes("4155550134"), false);
  assert.equal(redact("order 12345678901234567890"), "order 12345678901234567890");
});

test("JARA-139-08: feedback and crash reports need a signed-in Mac; an anonymous install is refused before its body is read", async () => {
  const { call, invite, signIn } = brain();
  const envelope = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: {} };
  assert.deepEqual(await call("POST", "/v1/feedback", install(1), { text: "hi" }), { status: 403, body: { error: "no_account" } });
  assert.deepEqual(await call("POST", "/v1/crash-reports", install(1), envelope), { status: 403, body: { error: "no_account" } });
  const { code, account } = await invite();
  await call("POST", "/v1/account/redeem", install(1), { code });
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 201);
  assert.equal((await call("POST", "/v1/crash-reports", install(1), envelope)).status, 201);
  await call("POST", `/admin/accounts/${account.id}/revoke`, ADMIN);
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: "hi" })).status, 403);
  await signIn(2);
  assert.equal((await call("POST", "/v1/feedback", install(2), { text: "hi" })).status, 201);
});

test("JARA-139-08: every install together stops at 500 reports and 25 MB of crash payloads a day, so the Directory can't be filled", () => {
  const inbox = new Inbox(memorySql());
  for (let n = 0; n < 500; n++) assert.ok("id" in inbox.feedback(`install-${n}`, { text: "hi" }));
  assert.deepEqual(inbox.feedback("install-new", { text: "hi" }), { status: 429, error: "rate_limited" });
  const crashes = new Inbox(memorySql());
  const big = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: { blob: "x".repeat(500 * 1024) } };
  let stored = 0;
  for (let n = 0; n < 100; n++) if ("id" in crashes.crash(`install-${n}`, big)) stored++;
  assert.equal(stored, 51);
});

test("JARA-139-14: feedback is stored without control characters, so ESC and OSC sequences can't reach the owner's terminal", async () => {
  const { call, signIn } = brain();
  await signIn(1);
  const evil = "Looks fine\u001b[2J\u001b]52;c;cm0gLXJmIH4=\u0007 click \u001b]8;;https://evil.test\u001b\\here\u001b]8;;\u001b\\\u009b31m\r\nline two\ttab";
  assert.equal((await call("POST", "/v1/feedback", install(1), { text: evil, app: { version: "1.0\u001b[31m" }, os: "macOS\u0007" })).status, 201);
  const [row] = (await call("GET", "/admin/feedback", ADMIN)).body?.feedback;
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(JSON.stringify([row.text, row.app, row.os]).replace(/\\[nt]/g, "")), false);
  assert.equal(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(row.text + row.app.version + row.os), false);
  assert.match(row.text, /^Looks fine\[2J\]52;c;cm0gLXJmIH4= click \]8;;https:\/\/evil\.test\\here\]8;;\\31m\nline two\ttab$/);
});

test("JARA-139-08: the daily crash limit counts stored UTF-8 bytes, not characters", () => {
  const inbox = new Inbox(memorySql());
  const wide = { schema: 1, kind: "diagnostic", app: { bundle: "com.karanvirkang.jarvis" }, payload: { blob: "\u20ac".repeat(170 * 1024) } };
  let stored = 0;
  for (let n = 0; n < 100; n++) if ("id" in inbox.crash(`install-${n}`, wide)) stored++;
  assert.equal(stored, 50);
});
