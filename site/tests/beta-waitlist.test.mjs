import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./form-security.server")
      return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});
const { handleBetaWaitlist } =
  await import("../src/lib/beta-waitlist.server.ts");
const { handleReservations } =
  await import("../src/lib/reservations.server.ts");
const origin = "https://fixture.invalid";
const sql = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const signup = {
  email: "Beta@example.invalid",
  source: "home",
  turnstileToken: "fixture",
};

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql("migrations/0001_waitlist.sql"));
  db.exec(sql("migrations/0002_waitlist_wants.sql"));
  db.exec(`INSERT INTO waitlist VALUES
    ('existing@example.invalid', 'before', 'home', 'original', 'original answer'),
    ('earlier@example.invalid', 'before', 'download', 'original', NULL)`);
  db.exec(sql("migrations/0003_beta_leave.sql"));
  db.exec(sql("reservation-migrations/0001_launch_waitlist.sql"));
  const store = {
    prepare(statement) {
      const query = db.prepare(statement);
      return {
        bind(...values) {
          return {
            run: async () => ({
              success: true,
              meta: { changes: Number(query.run(...values).changes) },
            }),
          };
        },
      };
    },
  };
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    WAITLIST_DB: store,
    RESERVATIONS_DB: store,
    WAITLIST_RATE_LIMIT: limiter,
    RESERVATIONS_RATE_LIMIT: limiter,
    TURNSTILE_SECRET_KEY: "fixture",
  };
  const verify = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, action: "waitlist" }),
  );
  const call = async (action, data, overrides = {}) => {
    const body = JSON.stringify(data);
    const request = new Request(`${origin}/api/${action}`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        ...overrides,
      },
      body,
    });
    const response = action.startsWith("reservations/")
      ? await handleReservations(request, env, action.split("/")[1])
      : await handleBetaWaitlist(request, env, action);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, data: await response.json() };
  };
  const rows = () => db.prepare("SELECT * FROM waitlist ORDER BY email").all();
  return { db, env, call, rows, verify };
}

test("beta consent is versioned, email-only and independent of the launch list", async (t) => {
  const { call, db, rows } = fixture(t);
  const before = rows();
  assert.ok(before.every((row) => row.leave_token_hash === null));
  const { status, data } = await call("signup", signup);
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.ok(/^[\w-]{43}$/.test(data.leaveToken));
  const [entry, ...original] = rows();
  assert.deepEqual(original, before);
  assert.equal(entry.email, "beta@example.invalid");
  assert.equal(entry.consent_version, "2026-12-12-beta-invite");
  assert.equal(entry.source, "home");
  assert.equal(entry.wants, null);
  assert.ok(/^[a-f0-9]{64}$/.test(entry.leave_token_hash));
  assert.equal(db.prepare("SELECT count(*) n FROM launch_waitlist").get().n, 0);
});

test("duplicates and pre-migration signups keep their first consent and cannot be withdrawn by a repeat request", async (t) => {
  const { call, rows } = fixture(t);
  const first = await call("signup", signup);
  const before = rows();
  for (const email of ["beta@example.invalid", "Existing@example.invalid"]) {
    const repeat = await call("signup", { ...signup, email });
    assert.equal(repeat.status, first.status);
    assert.deepEqual(Object.keys(repeat.data), Object.keys(first.data));
    assert.equal(repeat.data.ok, true);
    assert.ok(/^[\w-]{43}$/.test(repeat.data.leaveToken));
    assert.ok(repeat.data.leaveToken !== first.data.leaveToken);
    const result = await call("leave", { leaveToken: repeat.data.leaveToken });
    assert.deepEqual(result, { status: 200, data: { ok: true } });
    assert.deepEqual(rows(), before);
  }
  for (let i = 0; i < 2; i++) {
    const result = await call("leave", { leaveToken: first.data.leaveToken });
    assert.deepEqual(result, { status: 200, data: { ok: true } });
    assert.deepEqual(rows(), before.slice(1));
  }
});

test("beta and reservation links cannot affect the other list, even with the same address", async (t) => {
  const { call, verify, db, rows } = fixture(t);
  const { leaveToken } = (await call("signup", signup)).data;
  verify.mock.mockImplementation(async () =>
    Response.json({ success: true, action: "reservation" }),
  );
  const { reserveToken } = (
    await call("reservations/submit", { ...signup, payIntent: "yes" })
  ).data;
  const count = () =>
    db.prepare("SELECT count(*) n FROM launch_waitlist").get().n;
  assert.equal(count(), 1);
  await call("leave", { leaveToken: reserveToken });
  await call("reservations/leave", { reserveToken: leaveToken });
  assert.equal(count(), 1);
  assert.equal(rows().length, 3);
  await call("leave", { leaveToken });
  assert.equal(rows().length, 2);
  assert.equal(count(), 1);
  const result = await call("reservations/leave", { reserveToken });
  assert.equal(result.data.removed, true);
  assert.equal(count(), 0);
  assert.equal(rows().length, 2);
});

test("invalid consent payloads, unverifiable requests and failed writes fail closed", async (t) => {
  const { call, env, verify, rows } = fixture(t);
  const before = rows();
  for (const extra of [
    { email: "invalid" },
    { source: "download" },
    { wants: "optional" },
    { payIntent: "yes" },
    { utm: { source: "campaign" } },
    { turnstileToken: "" },
  ])
    assert.equal((await call("signup", { ...signup, ...extra })).status, 400);
  assert.equal((await call("leave", { email: signup.email })).status, 400);
  for (const action of ["signup", "leave"]) {
    assert.equal(
      (await call(action, signup, { origin: "https://other.invalid" })).status,
      403,
    );
    assert.equal(
      (await call(action, signup, { "content-type": "text/plain" })).status,
      415,
    );
    assert.equal(
      (await call(action, signup, { "content-length": "8193" })).status,
      413,
    );
  }
  await call("signup", { ...signup, remy_hp: "fixture" });
  assert.equal(verify.mock.callCount(), 0);
  verify.mock.mockImplementationOnce(async () =>
    Response.json({ success: true, action: "reservation" }),
  );
  assert.equal((await call("signup", signup)).status, 403);
  const key = env.TURNSTILE_SECRET_KEY;
  env.TURNSTILE_SECRET_KEY = undefined;
  assert.equal((await call("signup", signup)).status, 503);
  env.TURNSTILE_SECRET_KEY = key;
  env.WAITLIST_DB = {
    prepare() {
      throw new Error("fixture");
    },
  };
  assert.equal((await call("signup", signup)).status, 503);
  assert.equal(
    (await call("leave", { leaveToken: "a".repeat(43) })).status,
    503,
  );
  env.WAITLIST_RATE_LIMIT = { limit: async () => ({ success: false }) };
  assert.equal((await call("signup", signup)).status, 429);
  assert.equal(
    (await call("leave", { leaveToken: "a".repeat(43) })).status,
    429,
  );
  assert.deepEqual(rows(), before);
});
