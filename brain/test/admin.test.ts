import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, BrainAdmin, limitKey } = await import("../src/index.ts");

/** A Directory that records what reaches it, and an env around it with an optional rate limiter. */
function env(limiter?: (key: string) => boolean) {
  const reached: string[] = [];
  const keys: string[] = [];
  const directory = {
    admin: async (request: Request, via: string) => { reached.push(`admin ${via} ${new URL(request.url).pathname}`); return Response.json({ ok: true }); },
    fetch: async (request: Request) => { reached.push(`fetch ${new URL(request.url).pathname}`); return Response.json({ ok: true }); },
  };
  return {
    reached, keys,
    env: {
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      ...(limiter ? { ADMIN_RATE: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: limiter(key) }; } } } : {}),
    } as never,
  };
}

const from = (path: string, ip = "203.0.113.7") => new Request(`https://remy-brain.example${path}`, { method: "POST", headers: { "cf-connecting-ip": ip, authorization: "Bearer anything" } });

test("KAR-269: /admin on the public URL is admin.mjs's narrow path, rate-limited per IP, and refused when the limiter is missing", async () => {
  const open = env(() => true);
  assert.equal((await worker.fetch(from("/admin/admit"), open.env)).status, 200);
  assert.deepEqual(open.reached, ["admin cli /admin/admit"]);
  assert.deepEqual(open.keys, ["203.0.113.7"]);

  const shut = env(() => false);
  const refused = await worker.fetch(from("/admin/accounts"), shut.env);
  assert.deepEqual([refused.status, await refused.json()], [429, { error: "rate_limited" }]);
  assert.deepEqual(shut.reached, []);

  const missing = env();
  assert.equal((await worker.fetch(from("/admin/accounts"), missing.env)).status, 429);
  assert.deepEqual(missing.reached, []);
});

test("JARA-156 K-02: the limiter keys IPv4 callers by address and IPv6 callers by their /64, so one client can't spread over its addresses", async () => {
  assert.equal(limitKey("203.0.113.7"), "203.0.113.7");
  assert.equal(limitKey("2001:db8:1:2:aaaa::1"), limitKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
  assert.equal(limitKey("2001:DB8::1"), "2001:db8:0:0::/64");
  assert.notEqual(limitKey("2001:db8:1:2::1"), limitKey("2001:db8:1:3::1"));
  const both = env(() => true);
  await worker.fetch(from("/admin/usage", "2001:db8:1:2::5"), both.env);
  await worker.fetch(from("/admin/usage", "2001:db8:1:2:9::9"), both.env);
  assert.deepEqual(both.keys, ["2001:db8:1:2::/64", "2001:db8:1:2::/64"]);
});

test("JARA-156 K-02: an IPv4-mapped caller keeps its own IPv4 key, and a malformed address gets a key instead of throwing", async () => {
  assert.equal(limitKey("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(limitKey("::FFFF:5.6.7.8"), "5.6.7.8");
  assert.notEqual(limitKey("::ffff:1.2.3.4"), limitKey("::ffff:5.6.7.8"));
  assert.equal(limitKey(""), "");
  assert.equal(limitKey("::"), "0:0:0:0::/64");
  for (const junk of ["1:2:3:4:5:6:7:8:9::1", "a::b::c", ":::", "zzz:", "::ffff:999.1.1"]) {
    assert.equal(typeof limitKey(junk), "string", junk);
  }
  const { env: limited, keys } = env(() => true);
  assert.equal((await worker.fetch(from("/admin/usage", "1:2:3:4:5:6:7:8:9::1"), limited)).status, 200);
  assert.equal(keys.length, 1);
});

test("KAR-269: the dashboard's BrainAdmin binding serves /admin as the binding and nothing else, and Mac routes never reach the admin routes", async () => {
  const { env: bound, reached } = env(() => true);
  const admin = new BrainAdmin({} as never, bound);
  assert.equal((await admin.fetch(new Request("https://remy-brain/admin/owner-code", { method: "POST" }))).status, 200);
  assert.equal((await admin.fetch(new Request("https://remy-brain/v1/account"))).status, 404);
  assert.equal((await worker.fetch(from("/v1/feedback"), bound)).status, 200);
  assert.deepEqual(reached, ["admin binding /admin/owner-code", "fetch /v1/feedback"]);
});

test("KAR-351: the Worker sends a Mac's sign-out to the Directory", async () => {
  const { env: bound, reached } = env(() => true);
  assert.equal((await worker.fetch(from("/v1/account/sign-out"), bound)).status, 200);
  assert.deepEqual(reached, ["fetch /v1/account/sign-out"]);
});

test("V-04: only the Worker marks a connection keyed; a client's own x-remy-device-keyed never reaches the home", async () => {
  for (const keyed of [false, true]) {
    let reached: Request | undefined;
    const env = {
      KEYS: { fetch: async () => new Response(null, { status: 200 }) }, KEYS_URL: "https://keys.test",
      DIRECTORY: { idFromName: (name: string) => name, get: () => ({ home: async () => "owner", deviceProof: async () => (keyed ? { keyed: true } : {}) }) },
      HOME: { idFromName: (name: string) => name, get: () => ({ fetch: async (request: Request) => { reached = request; return new Response("ok"); } }) },
    } as never;
    const request = new Request("https://remy-brain.example/v1/node", { headers: { authorization: `Bearer jv1_${"a".repeat(43)}`, upgrade: "websocket", "x-remy-device-keyed": "1" } });
    assert.equal((await worker.fetch(request, env)).status, 200);
    assert.equal(reached?.headers.get("x-remy-device-keyed") ?? null, keyed ? "1" : null, `proved its key: ${keyed}`);
  }
});
