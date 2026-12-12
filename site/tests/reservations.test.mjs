import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

// The Worker source imports siblings without an extension, as Vite allows.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});
const { handleReservations } =
  await import("../src/lib/reservations.server.ts");

const origin = "https://preview.example.test";
const schema = readFileSync(
  new URL(
    "../reservation-migrations/0001_launch_waitlist.sql",
    import.meta.url,
  ),
  "utf8",
);

/** D1's prepare/bind/run/first over a real in-memory SQLite database with the
 * production schema. */
function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  return {
    db,
    prepare(sql) {
      const statement = db.prepare(sql);
      let args = [];
      const api = {
        bind: (...values) => ((args = values), api),
        run: async () => ({
          success: true,
          meta: { changes: Number(statement.run(...args).changes) },
        }),
        first: async () => statement.get(...args) ?? null,
      };
      return api;
    },
  };
}

function env() {
  return {
    RESERVATIONS_DB: d1(),
    RESERVATIONS_RATE_LIMIT: { limit: async () => ({ success: true }) },
    TURNSTILE_SECRET_KEY: "test-secret",
  };
}

globalThis.fetch = async () =>
  Response.json({ success: true, action: "reservation" });

const call = (e, action, body) =>
  handleReservations(
    new Request(
      `${origin}/api/reservations${action === "submit" ? "" : `/${action}`}`,
      {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.7",
        },
        body: JSON.stringify(body),
      },
    ),
    e,
    action,
  ).then(async (res) => ({ status: res.status, body: await res.json() }));

const join = (e, email = "Tester@Example.com") =>
  call(e, "submit", {
    email,
    payIntent: "yes",
    devices: ["mac"],
    turnstileToken: "t",
  });
const rows = (e) =>
  e.RESERVATIONS_DB.db.prepare("SELECT * FROM launch_waitlist").all();

test("a new email saves one entry and returns a working private token", async () => {
  const e = env();
  const res = await join(e);
  assert.equal(res.status, 200);
  assert.match(res.body.reserveToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(rows(e).length, 1);
  assert.equal(rows(e)[0].email, "tester@example.com");
});

test("a double submit saves exactly one entry and only one token", async () => {
  const e = env();
  const [a, b] = await Promise.all([join(e), join(e, "tester@example.com")]);
  assert.equal(rows(e).length, 1);
  const tokens = [a, b].filter((r) => r.body.reserveToken);
  assert.equal(tokens.length, 1);
  assert.deepEqual([a, b].find((r) => !r.body.reserveToken).body, {
    ok: true,
    alreadyJoined: true,
  });
});

test("a network retry after a saved join changes nothing and hands out no unsaved token", async () => {
  const e = env();
  const first = await join(e);
  const before = rows(e);
  const retry = await join(e);
  assert.deepEqual(retry.body, { ok: true, alreadyJoined: true });
  assert.deepEqual(rows(e), before);
  const confirm = await call(e, "confirm", {
    reserveToken: first.body.reserveToken,
    plan: "pro",
  });
  assert.deepEqual(confirm, { status: 200, body: { ok: true } });
});

test("reserving twice keeps one reservation with its first time and plan", async () => {
  const e = env();
  const { reserveToken } = (await join(e)).body;
  const one = await call(e, "confirm", { reserveToken, plan: "pro" });
  const [saved] = rows(e);
  const two = await call(e, "confirm", { reserveToken, plan: "max" });
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.equal(rows(e).length, 1);
  assert.equal(rows(e)[0].plan, "pro");
  assert.equal(rows(e)[0].reserved_at, saved.reserved_at);
});

test("a reservation for a token that was never saved fails instead of claiming success", async () => {
  const e = env();
  await join(e);
  const res = await call(e, "confirm", {
    reserveToken: "A".repeat(43),
    plan: "remy",
  });
  assert.equal(res.status, 404);
  assert.equal(rows(e)[0].reserved_at, null);
});

test("the private leave link deletes the entry and its reservation, and a repeat is harmless", async () => {
  const e = env();
  const { reserveToken } = (await join(e)).body;
  await call(e, "confirm", { reserveToken, plan: "remy" });
  await join(e, "someone-else@example.com");
  const left = await call(e, "leave", { reserveToken });
  assert.deepEqual(left, { status: 200, body: { ok: true, removed: true } });
  assert.deepEqual(
    rows(e).map((r) => r.email),
    ["someone-else@example.com"],
  );
  const again = await call(e, "leave", { reserveToken });
  assert.deepEqual(again, { status: 200, body: { ok: true, removed: false } });
  assert.equal(
    (await call(e, "confirm", { reserveToken, plan: "remy" })).status,
    404,
  );
  const rejoin = await join(e);
  assert.match(rejoin.body.reserveToken, /^[A-Za-z0-9_-]{43}$/);
});

test("leaving needs the private token, not just an email address", async () => {
  const e = env();
  await join(e);
  for (const body of [
    { email: "tester@example.com" },
    { reserveToken: "short" },
  ]) {
    assert.equal((await call(e, "leave", body)).status, 400);
  }
  assert.equal(
    (await call(e, "leave", { reserveToken: "B".repeat(43) })).body.removed,
    false,
  );
  assert.equal(rows(e).length, 1);
});
