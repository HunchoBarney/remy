import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, BrainAdmin } = await import("../src/index.ts");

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

test("KAR-269: the dashboard's BrainAdmin binding serves /admin as the binding and nothing else, and Mac routes never reach the admin routes", async () => {
  const { env: bound, reached } = env(() => true);
  const admin = new BrainAdmin({} as never, bound);
  assert.equal((await admin.fetch(new Request("https://remy-brain/admin/owner-code", { method: "POST" }))).status, 200);
  assert.equal((await admin.fetch(new Request("https://remy-brain/v1/account"))).status, 404);
  assert.equal((await worker.fetch(from("/v1/feedback"), bound)).status, 200);
  assert.deepEqual(reached, ["admin binding /admin/owner-code", "fetch /v1/feedback"]);
});
