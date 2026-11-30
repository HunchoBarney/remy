// Runs the real Worker and its Durable Object under `wrangler dev` against a
// fake upstream on this machine. No provider request leaves it and no key is real.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const seen = [];
const upstream = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    if (request.url === "/v1/live/sessions/live_smoke/attach") {
      response.writeHead(410).end();
      return;
    }
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/live/sessions") {
      response.statusCode = 201;
      response.end(JSON.stringify({ session: { id: "live_smoke" }, transport: { type: "webrtc", sdp: "v=0 answer" } }));
    } else if (request.url === "/v1/responses") {
      response.end(JSON.stringify({ output: [], usage: { input_tokens: 10, output_tokens: 10 } }));
    } else {
      response.end(JSON.stringify({ answers: {} }));
    }
  });
});
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamURL = `http://127.0.0.1:${upstream.address().port}`;

const state = await mkdtemp(join(tmpdir(), "jarvis-credentials-smoke-"));
const servers = [];

async function boot(vars) {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const pnpm = process.env.npm_execpath;
  const wrangler = spawn(pnpm ? process.execPath : "corepack", [
    pnpm ?? "pnpm", "dlx", "wrangler@4.165.0", "dev", "--port", String(port), "--ip", "127.0.0.1",
    "--persist-to", join(state, String(port)), ...Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`]),
  ], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  servers.push(wrangler);
  let log = "";
  wrangler.stdout.on("data", (chunk) => (log += chunk));
  wrangler.stderr.on("data", (chunk) => (log += chunk));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (Date.now() > deadline || wrangler.exitCode !== null) throw new Error("wrangler dev did not start:\n" + log);
    try {
      await fetch(base + "/health");
      return { base, wrangler };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function stop(wrangler) {
  if (!wrangler.pid || wrangler.exitCode !== null || wrangler.signalCode !== null) return;
  const exited = once(wrangler, "close");
  if (process.platform === "win32") {
    const killed = spawnSync("taskkill.exe", ["/pid", String(wrangler.pid), "/t", "/f"]);
    assert.equal(killed.status, 0, killed.stderr?.toString() || "could not stop wrangler");
  } else process.kill(-wrangler.pid, "SIGTERM");
  await exited;
}

const client = (base) => async (path, { token, body, method = "POST" } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
};

try {
  const unconfigured = await boot({});
  for (const path of ["/v1/installs", "/v1/jev", "/admin/usage"]) {
    const reply = await client(unconfigured.base)(path);
    assert.equal(reply.status, 503);
    assert.equal(reply.json.error.code, "not_configured");
  }
  await stop(unconfigured.wrangler);

  const admin = "admin-smoke-fixture";
  const { base } = await boot({
    OPENAI_API_KEY: "sk-smoke-fixture",
    TYPESAFE_API_KEY: "ts-smoke-fixture",
    ADMIN_TOKEN: admin,
    OPENAI_BASE_URL: upstreamURL,
    TYPESAFE_URL: `${upstreamURL}/v1/systemone`,
    JEV_PER_MINUTE: "2",
  });
  const request = client(base);

  const install = await request("/v1/installs");
  assert.equal(install.status, 201);
  const { token, installID } = install.json;

  const jev = { model: "jev-1.14.0", state: {}, questions: {} };
  const anonymous = await request("/v1/jev", { token, body: jev });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.error.code, "sign_in_required");
  assert.equal(seen.length, 0);
  assert.deepEqual(await request(`/admin/installs/${installID}/tier`, { token: admin, body: { tier: "member" } }), {
    status: 200, json: { installID, tier: "member" },
  });
  assert.deepEqual(await request("/v1/jev", { token, body: jev }), { status: 200, json: { answers: {} } });
  assert.equal((await request("/v1/jev", { token, body: jev })).status, 200);
  assert.equal((await request("/v1/jev", { token, body: jev })).json.error.code, "rate_limited");

  const live = await request("/v1/live/sessions", { token, body: { sdp: "v=0 offer" } });
  assert.deepEqual(live, { status: 201, json: { session: { id: "live_smoke" }, transport: { type: "webrtc", sdp: "v=0 answer" } } });

  assert.equal((await request("/v1/responses", { token, body: { model: "gpt-6.1-terra", input: [] } })).status, 200);
  assert.equal((await request("/v1/jev", { token: "jv1_" + "A".repeat(43), body: {} })).status, 401);

  const usage = await request("/admin/usage", { token: admin, method: "GET" });
  assert.equal(usage.json.installs, 1);
  assert.ok(usage.json.top.some((entry) => entry.installID === installID && entry.cents > 0));

  assert.equal((await request(`/admin/installs/${installID}/revoke`, { token: admin })).status, 200);
  assert.equal((await request("/v1/jev", { token, body: { model: "jev-1.14.0" } })).json.error.code, "revoked");
  assert.equal((await request("/admin/pause", { token: admin })).status, 200);
  assert.equal((await request("/v1/installs")).json.error.code, "paused");

  assert.deepEqual(seen.map((call) => call.url), [
    "/v1/systemone", "/v1/systemone", "/v1/live/sessions", "/v1/responses",
  ]);
  assert.equal(seen[0].authorization, "Bearer ts-smoke-fixture");
  assert.equal(seen[2].authorization, "Bearer sk-smoke-fixture");
  assert.equal(seen[3].authorization, "Bearer sk-smoke-fixture");
  console.log("smoke passed: wrangler dev, Durable Object ledger, fake upstream, fails closed without secrets");
} finally {
  await Promise.all(servers.map(stop));
  upstream.close();
  await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
