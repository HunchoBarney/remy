import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { ComposioApps } from "../src/apps.ts";
import { Catalog } from "../src/catalog.ts";
import { PersonalWhoop, type Host } from "../examples/whoop/server.ts";
import { sha256 } from "../src/homes.ts";
import { memorySql } from "./sqlite.ts";

const workers = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}";
registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(workers)}`, shortCircuit: true } : next(name, context),
});
const { default: worker } = await import("../src/index.ts");
const origin = "https://owner.example";
const callback = `${origin}/oauth/whoop/callback`;
const grantFor = (account = "owner") => JSON.stringify([account, `https://${account}.example`]) + ":whoop:grant";
const scopes = "read:sleep read:recovery offline";
const tokens = { token_type: "bearer", access_token: "fixture-bearer", refresh_token: "fixture-renewal", scope: scopes, expires_in: 3600 };

test("the shared Brain has no WHOOP browser callback, even if the old switch is set", async () => {
  for (const path of ["/v1/apps/whoop/start", "/v1/apps/whoop/callback", "/oauth/whoop/start", "/oauth/whoop/callback"]) {
    const response = await worker.fetch(new Request("https://remy-brain.gokayakusa.workers.dev" + path), {
      DIRECTORY: { idFromName: () => "directory", get: () => ({}) },
      WHOOP: "on", HOME: { idFromName() { throw new Error("A private callback must not select a shared Home"); } },
    } as never);
    assert.equal(response.status, 404);
  }
});

async function fixture(_t: TestContext, owner = "owner", stored = new Map<string, unknown>()) {
  const origin = `https://${owner}.example`;
  const callback = `${origin}/oauth/whoop/callback`;
  const calls: Request[] = [];
  const provider = { reply: async (_request: Request) => Response.json(tokens) };
  const directory = { home: async () => owner };
  const env = {
    simulate: true, owner, origin, clientId: `fixture-${owner}`, clientSecret: `fixture-credential-${owner}`,
    tokenKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  };
  const sessions: { link: Record<string, any>; sent: any[] }[] = [];
  const sharing = new Set<string>();
  const host: Host = {
    session(conn) {
      const link = sessions.find(s => s.link.conn === conn)?.link;
      if (!link) return;
      return {
        conn, account: link.home, node: link.node,
        verifiedMac: link.keyed && link.kind === "mac" && link.registered === "mac",
        sharing: sharing.has(link.node) || link.share?.send === true,
      };
    },
    admitted: async source => !stored.get(`retiredNode:${source.node}`) && await directory.home() === source.account,
    notify: (conn, status) => sessions.find(s => s.link.conn === conn)?.sent.push({ status }),
    simulate(request) {
      calls.push(request);
      assert.equal(new URL(request.url).origin, "https://provider.example");
      assert.equal(request.redirect, "manual");
      return provider.reply(request);
    },
  };
  const server = new PersonalWhoop(env, host, stored);
  const node = await sha256("fixture-install");
  function device(overrides: Record<string, unknown> = {}) {
    const link = { node, conn: crypto.randomUUID(), home: owner, kind: "mac", registered: "mac", keyed: true, ...overrides };
    const sent: any[] = [];
    sessions.push({ link, sent });
    const ask = async (action: Parameters<PersonalWhoop["action"]>[1]) => {
      const reply = await server.action(link.conn, action);
      sent.push(reply);
      return sent.at(-1);
    };
    return { link, sent, ask };
  }
  const mac = device();
  const browser = (url: string, cookie = "") => server.browser(new Request(url, { headers: { cookie } }));
  const begin = async () => {
    const { url, status } = await mac.ask("connect");
    assert.equal(status, "pending");
    assert.equal(new URL(url).origin, origin);
    const start = await browser(url);
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location")!);
    assert.equal(location.origin + location.pathname, "https://provider.example/oauth/oauth2/auth");
    assert.equal(location.searchParams.get("scope"), scopes);
    assert.equal(location.searchParams.get("redirect_uri"), callback);
    assert.equal(location.searchParams.get("response_type"), "code");
    const state = location.searchParams.get("state")!;
    assert.match(state, /^[a-zA-Z0-9_-]{8}$/);
    const cookie = start.headers.get("set-cookie")!;
    for (const flag of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) assert.ok(cookie.includes(flag));
    return { url, cookie: cookie.split(";")[0], state, complete: `${callback}?state=${state}&code=sample` };
  };
  const authorize = async () => {
    const { complete, cookie } = await begin();
    assert.equal((await browser(complete, cookie)).status, 200);
    assert.equal(mac.sent.at(-1).status, "connected");
  };
  return { env, directory, provider, stored, calls, server, sharing, device, mac, browser, begin, authorize };
}

test("only an explicitly configured, verified owner Mac can start WHOOP; ordinary app reads do not fetch health data", async (t) => {
  const { mac, env, calls, device } = await fixture(t);
  env.simulate = false;
  await mac.ask("status");
  assert.ok(mac.sent.some((result) => result.status === "setup"));
  assert.equal((await mac.ask("connect")).url, undefined);
  env.simulate = true;
  for (const key of ["clientId", "clientSecret", "tokenKey", "origin"] as const) {
    const previous = env[key];
    env[key] = "";
    assert.equal((await mac.ask("connect")).status, "setup");
    env[key] = previous;
  }
  for (const source of [{ keyed: false }, { home: "acct_other" }, { kind: "tv" }, { registered: "ios" }]) {
    const other = device(source);
    assert.equal((await other.ask("connect")).url, undefined);
    assert.equal((await other.ask("latest")).latest, undefined);
  }
  assert.equal(calls.length, 0);
});

test("the offline example refuses real hosts, non-HTTPS origins and callback overrides", async (t) => {
  const { env, mac, calls } = await fixture(t);
  for (const host of ["https://remy-brain.gokayakusa.workers.dev", "http://owner.example", "https://owner.example/path", "https://owner.example?next=/", "https://owner.example.evil.test"]) {
    env.origin = host;
    assert.equal((await mac.ask("connect")).status, "setup");
  }
  assert.equal(calls.length, 0);
});

test("two members on the same device cannot exchange callbacks, read or remove one another’s grants", async (t) => {
  const stored = new Map<string, unknown>();
  const a = await fixture(t, "mira", stored);
  const b = await fixture(t, "kai", stored);
  const [first, second] = await Promise.all([a.begin(), b.begin()]);
  assert.equal((await b.browser(first.complete, first.cookie)).status, 400);
  assert.equal((await b.browser(first.complete.replace(a.env.origin, b.env.origin), first.cookie)).status, 400);
  assert.equal((await a.browser(first.complete, second.cookie)).status, 400);
  assert.equal((await a.browser(first.complete, first.cookie)).status, 200);
  assert.equal((await b.mac.ask("latest")).latest, undefined);
  assert.equal((await b.browser(second.complete, second.cookie)).status, 200);
  for (const member of [a, b]) {
    const params = new URLSearchParams(await member.calls[0].text());
    assert.equal(params.get("client_id"), member.env.clientId);
    assert.equal(params.get("client_secret"), member.env.clientSecret);
    assert.equal(params.get("redirect_uri"), member.env.origin + "/oauth/whoop/callback");
    assert.doesNotMatch(JSON.stringify(member.mac.sent), /fixture-|client_secret|access_token|refresh_token/);
  }
  const stolen = a.device({ home: "kai" });
  assert.equal((await stolen.ask("disconnect")).type, "error");
  await assert.rejects(b.server.wipe("mira"), /Wrong account/);
  a.provider.reply = async req => req.method === "DELETE" ? new Response(null, { status: 204 })
    : req.url.includes("/activity/sleep") ? Response.json({ records: [night()] }) : Response.json(recovery);
  assert.equal((await a.mac.ask("latest")).latest.hrvMs, 64.3);
  assert.equal(b.calls.length, 1);
  assert.doesNotMatch(JSON.stringify([...stored, ...b.mac.sent]), /"hrvMs"|"recovery"|fixture-credential|fixture-renewal|fixture-bearer/);
  const untouched = stored.get(grantFor("kai"));
  assert.equal((await a.mac.ask("disconnect")).status, "ready");
  assert.deepEqual(stored.get(grantFor("kai")), untouched);
  assert.equal((await b.mac.ask("status")).status, "connected");
  assert.equal(b.calls.length, 1);
});

test("the browser exchange is single use, tied to this browser and Mac, and never trusts a callback's choice of home", async (t) => {
  const { mac, calls, stored, begin, browser, device } = await fixture(t);
  const other = device({ kind: "tv" });
  const { cookie, state, url, complete } = await begin();
  for (const bad of [url, complete.replace(origin, "https://untrusted.test"), complete.replace(state, "abcdefgh"),
    `${complete}&state=${state}`, `${complete}&code=more`, `${complete}&error=access_denied`, `${complete}&home=owner`, `${callback}?state=${state}`]) {
    assert.equal((await browser(bad, cookie)).status, 400);
  }
  assert.equal((await browser(complete)).status, 400);
  assert.equal((await browser(complete, cookie + "x")).status, 400);
  assert.equal(calls.length, 0);
  const responses = await Promise.all([browser(complete, cookie), browser(complete, cookie)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  for (const response of responses) {
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.doesNotMatch(await response.text(), /sample|fixture/);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://provider.example/oauth/oauth2/token");
  assert.equal(calls[0].method, "POST");
  assert.equal(new URLSearchParams(await calls[0].text()).get("redirect_uri"), callback);
  assert.equal(mac.sent.at(-1).status, "connected");
  assert.equal(other.sent.length, 0);
  assert.doesNotMatch(JSON.stringify([...stored, ...mac.sent]), /fixture-bearer|fixture-renewal|fixture-credential|sample/);
  assert.equal((await mac.ask("connect")).url, undefined);
});

test("denial, overwritten attempts, expiry, closed sockets and unbound installs cannot become a grant", async (t) => {
  const { calls, mac, begin, directory, browser } = await fixture(t);
  const first = await begin();
  const next = await begin();
  assert.equal((await browser(first.complete, first.cookie)).status, 400);
  const denied = await browser(next.complete.replace("code=sample", "error=access_denied"), next.cookie);
  assert.match(await denied.text(), /declined/);
  assert.equal(mac.sent.at(-1).status, "denied");
  assert.equal((await browser(next.complete, next.cookie)).status, 400);
  const expired = await begin();
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 601_000);
  assert.equal((await browser(expired.complete, expired.cookie)).status, 400);
  clock.mock.restore();
  const closed = await begin();
  mac.link.conn = crypto.randomUUID();
  assert.equal((await browser(closed.complete, closed.cookie)).status, 400);
  const moved = await begin();
  directory.home = async () => "acct_other";
  assert.equal((await browser(moved.complete, moved.cookie)).status, 400);
  assert.equal(calls.length, 0);
});

test("broader or unverified scopes do not connect, even with a successful token response", async (t) => {
  const { calls, mac, provider, browser, begin, stored } = await fixture(t);
  for (const scope of [undefined, "read:sleep offline", `${scopes} read:profile`]) {
    provider.reply = async (req) => req.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ ...tokens, scope });
    const { complete, cookie } = await begin();
    await browser(complete, cookie);
    assert.equal(mac.sent.at(-1).status, "failed");
    assert.equal(calls.at(-1)?.method, "DELETE");
    assert.equal(stored.has(grantFor()), false);
  }
  assert.equal((await mac.ask("latest")).latest, undefined);
});

test("a rejected grant stays encrypted and unusable until a failed revocation can be retried", async (t) => {
  const { calls, mac, provider, browser, begin, stored } = await fixture(t);
  for (const rejected of [{ scope: undefined }, { scope: `${scopes} read:profile` }, { refresh_token: undefined, expires_in: 1 }]) {
    const { complete, cookie } = await begin();
    provider.reply = async (req) => {
      if (req.method !== "DELETE") return Response.json({ ...tokens, ...rejected });
      if (rejected.scope) throw new Error("Lost connection");
      return new Response(null, { status: 503 });
    };
    await browser(complete, cookie);
    assert.equal(mac.sent.at(-1).status, "revoking");
    assert.equal(calls.at(-1)?.method, "DELETE");
    const saved = stored.get(grantFor()) as { revoking: boolean; data: ArrayBuffer };
    assert.equal(saved.revoking, true);
    assert.doesNotMatch(JSON.stringify([...stored, ...mac.sent]) + Buffer.from(saved.data).toString(), /fixture-bearer|fixture-renewal/);
    const count = calls.length;
    assert.equal((await mac.ask("latest")).latest, undefined);
    assert.equal((await mac.ask("connect")).url, undefined);
    assert.equal(calls.length, count);
    provider.reply = async () => new Response(null, { status: 204 });
    assert.equal((await mac.ask("disconnect")).status, "ready");
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1)?.method, "DELETE");
    assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer fixture-bearer");
    assert.equal(stored.has(grantFor()), false);
  }
});

test("a rejected refresh retains the rotated grant, not the invalidated one, for a revocation retry", async (t) => {
  const { mac, calls, authorize, provider } = await fixture(t);
  await authorize();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600_000);
  provider.reply = async (req) => req.method === "DELETE" ? new Response(null, { status: 503 })
    : Response.json({ ...tokens, access_token: "rotated-access", refresh_token: "rotated-renewal", scope: `${scopes} read:profile` });
  const read = await mac.ask("latest");
  assert.equal(read.status, "revoking");
  assert.equal(read.latest, undefined);
  provider.reply = async () => new Response(null, { status: 204 });
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.deepEqual(calls.map((req) => req.method), ["POST", "POST", "DELETE", "DELETE"]);
  assert.ok(calls.slice(-2).every((req) => req.headers.get("authorization") === "Bearer rotated-access"));
});

test("a rejected response containing only a refresh credential can only be renewed to revoke it", async (t) => {
  const { mac, calls, begin, browser, provider, stored } = await fixture(t);
  const { complete, cookie } = await begin();
  provider.reply = async () => Response.json({ ...tokens, access_token: undefined, scope: `${scopes} read:profile` });
  await browser(complete, cookie);
  assert.equal(mac.sent.at(-1).status, "revoking");
  const saved = stored.get(grantFor()) as { revoking: boolean; data: ArrayBuffer };
  assert.equal(saved.revoking, true);
  assert.doesNotMatch(JSON.stringify([...stored, ...mac.sent]) + Buffer.from(saved.data).toString(), /fixture-renewal/);
  assert.equal((await mac.ask("latest")).latest, undefined);
  assert.equal((await mac.ask("connect")).url, undefined);
  assert.equal(calls.length, 1);
  provider.reply = async (req) => req.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(tokens);
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.deepEqual(calls.map((req) => req.method), ["POST", "POST", "DELETE"]);
  assert.equal(new URLSearchParams(await calls[1].text()).get("refresh_token"), "fixture-renewal");
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer fixture-bearer");
  assert.equal(stored.has(grantFor()), false);
});

test("an empty successful refresh is not proof that the existing grant was revoked", async (t) => {
  const { mac, calls, authorize, provider } = await fixture(t);
  await authorize();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600_000);
  provider.reply = async () => Response.json({});
  assert.equal((await mac.ask("latest")).status, "revoking");
  assert.equal((await mac.ask("connect")).url, undefined);
  provider.reply = async (req) => req.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(tokens);
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.deepEqual(calls.map((req) => req.method), ["POST", "POST", "POST", "DELETE"]);
  assert.equal(new URLSearchParams(await calls[2].text()).get("refresh_token"), "fixture-renewal");
});

test("a provider redirect is never followed with client credentials or bearer tokens", async (t) => {
  const { provider, calls, mac, begin, browser } = await fixture(t);
  provider.reply = async () => Response.redirect("https://untrusted.test", 307);
  const { complete, cookie } = await begin();
  await browser(complete, cookie);
  assert.equal(mac.sent.at(-1).status, "failed");
  assert.deepEqual(calls.map((request) => request.redirect), ["manual"]);
});

function night(hoursAgo = 5) {
  return { id: "main", cycle_id: 43, user_id: 12, end: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
    nap: false, score_state: "SCORED", score: { stage_summary: { total_light_sleep_time_milli: 240 * 60_000,
      total_slow_wave_sleep_time_milli: 65 * 60_000, total_rem_sleep_time_milli: 130 * 60_000 }, sleep_performance_percentage: 88, respiratory_rate: 17 } };
}
const recovery = { sleep_id: "main", cycle_id: 43, user_id: 12, score_state: "SCORED",
  score: { recovery_score: 82, resting_heart_rate: 47, hrv_rmssd_milli: 64.26, spo2_percentage: 95, skin_temp_celsius: 33 } };

test("latest is an explicit read on the authorizing Mac: one bounded sleep page, matching cycle only, no shared view or stored results", async (t) => {
  const { mac, provider, stored, calls, authorize, device, sharing } = await fixture(t);
  await authorize();
  const other = device({ node: "another" });
  await mac.ask("status");
  assert.equal((await other.ask("latest")).latest, undefined);
  sharing.add(mac.link.node);
  assert.equal((await mac.ask("latest")).latest, "private");
  sharing.clear();
  assert.equal(calls.length, 1);
  const record = night(38);
  provider.reply = async (req) => req.url.includes("/activity/sleep")
    ? Response.json({ records: [{ ...record, nap: true, id: "nap" }, record], next_token: "more" }) : Response.json(recovery);
  const { latest } = await mac.ask("latest");
  assert.deepEqual(latest, { ended: Date.parse(record.end), sleep: 435, light: 240, deep: 65, rem: 130,
    performance: 88, recovery: 82, hrvMs: 64.3, restingBpm: 47 });
  assert.deepEqual(calls.slice(1).map((r) => new URL(r.url).pathname), ["/developer/v2/activity/sleep", "/developer/v2/cycle/43/recovery"]);
  assert.equal(new URL(calls[1].url).searchParams.get("limit"), "5");
  assert.ok(new URL(calls[1].url).searchParams.get("start"));
  assert.ok(calls.slice(1).every((r) => r.method === "GET" && r.headers.get("authorization") === "Bearer fixture-bearer"));
  assert.doesNotMatch(JSON.stringify([...stored, ...other.sent]), /"recovery"|respiratory_rate|resting_heart_rate|435,|"hrvMs"|"restingBpm"|"performance"|"light"|"deep"|"rem"/);
  assert.doesNotMatch(JSON.stringify(mac.sent), /respiratory_rate|resting_heart_rate|hrv_rmssd_milli|spo2_percentage|skin_temp|fixture-bearer|fixture-renewal/);
  assert.equal(mac.sent.filter((frame) => frame.latest && typeof frame.latest === "object").length, 1);
});

test("screen sharing, retired installs and failed final admission cannot expose a WHOOP result", async (t) => {
  const { mac, provider, stored, directory, calls, authorize } = await fixture(t);
  await authorize();
  Object.assign(mac.link, { share: { send: true, view: false } });
  assert.equal((await mac.ask("latest")).latest, "private");
  Object.assign(mac.link, { share: undefined });
  const key = `retiredNode:${mac.link.node}`;
  stored.set(key, true);
  assert.equal((await mac.ask("latest")).type, "error");
  stored.delete(key);
  assert.equal(calls.length, 1);
  provider.reply = async (req) => {
    if (req.url.includes("/activity/sleep")) return Response.json({ records: [night()] });
    directory.home = async () => { throw new Error("Directory unavailable"); };
    return Response.json(recovery);
  };
  assert.equal((await mac.ask("latest")).latest, "unavailable");
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(mac.sent), /"sleep":435|"recovery":82|"hrvMs"|"restingBpm"|"performance"|"light"|"deep"|"rem"/);
});

test("missing, unscored, mismatched, invalid, and pending measurements do not turn into old or zero scores", async (t) => {
  const { mac, provider, authorize } = await fixture(t);
  await authorize();
  const sleep = night();
  const read = async (records: object[], answer: object | null = recovery) => {
    provider.reply = async (req) => req.url.includes("/activity/sleep") ? Response.json({ records })
      : answer ? Response.json(answer) : new Response(null, { status: 404 });
    return (await mac.ask("latest")).latest;
  };
  assert.equal(await read([]), "missing");
  assert.equal(await read([{ ...sleep, nap: true }]), "missing");
  assert.equal(await read([night(96)]), "unavailable");
  assert.equal((await read([sleep], null)).recovery, "missing");
  assert.equal((await read([{ ...sleep, score: {} }])).sleep, "missing");
  for (const mismatch of [{ user_id: 987 }, { cycle_id: 99 }, { sleep_id: "previous" }, { score: { recovery_score: 123 } }]) {
    const result = await read([sleep], { ...recovery, ...mismatch });
    assert.equal(result.recovery, "missing");
    assert.equal(result.restingBpm, undefined);
    assert.equal(result.hrvMs, undefined);
  }
  const pending = await read([{ ...sleep, score_state: "PENDING_SCORE" }, night(25)], { ...recovery, score_state: "UNSCORABLE" });
  assert.equal(pending.sleep, "pending");
  assert.equal(pending.recovery, "unscorable");
  assert.deepEqual(pending, { ended: Date.parse(sleep.end), sleep: "pending", recovery: "unscorable" });
  assert.equal((await read([sleep], { ...recovery, score: { recovery_score: 0 } })).recovery, 0);
});

test("a partial sleep page cannot prove that three days had no main sleep or that an older sleep is the latest", async (t) => {
  const { mac, calls, provider, authorize } = await fixture(t);
  await authorize();
  const naps = Array.from({ length: 5 }, (_, i) => ({ ...night(i + 1), nap: true }));
  for (const page of [{ records: naps, next_token: "another-page" }, { records: [null, night(24)] }]) {
    provider.reply = async () => Response.json(page);
    assert.equal((await mac.ask("latest")).latest, "unavailable");
  }
  assert.deepEqual(calls.slice(1).map((req) => new URL(req.url).pathname), Array(2).fill("/developer/v2/activity/sleep"));
});

test("sleep stage minutes add up; incomplete or invalid fields never manufacture a total, a score or a heart measurement", async (t) => {
  const { mac, provider, authorize } = await fixture(t);
  await authorize();
  const sleep = night();
  const stage = sleep.score.stage_summary;
  const read = async (record: object, answer: Response) => {
    provider.reply = async (req) => req.url.includes("/activity/sleep") ? Response.json({ records: [record] }) : answer;
    return (await mac.ask("latest")).latest;
  };
  const record = { ...sleep, score: { ...sleep.score, stage_summary: {
    total_light_sleep_time_milli: 240 * 60_000, total_slow_wave_sleep_time_milli: 84 * 60_000, total_rem_sleep_time_milli: 120 * 60_000,
  } } };
  const complete = await read(record, Response.json({ ...recovery, score: { recovery_score: 72, resting_heart_rate: 52, hrv_rmssd_milli: 64 } }));
  assert.deepEqual(complete, { ended: Date.parse(sleep.end), sleep: 444, light: 240, deep: 84, rem: 120,
    performance: 88, recovery: 72, restingBpm: 52, hrvMs: 64 });
  const rounded = await read({ ...sleep, score: { stage_summary: Object.fromEntries(Object.entries(stage).map(([k, v]) => [k, v + 31_000])) } }, Response.json(recovery));
  assert.equal(rounded.sleep, 437);
  assert.equal(rounded.light + rounded.deep + rounded.rem, rounded.sleep);
  const partial = await read({ ...sleep, score: { stage_summary: { ...stage, total_slow_wave_sleep_time_milli: -1 }, sleep_performance_percentage: 101 } },
    Response.json({ ...recovery, score: { recovery_score: 74, hrv_rmssd_milli: -2, resting_heart_rate: "51" } }));
  assert.deepEqual(partial, { ended: Date.parse(sleep.end), sleep: "missing", light: 240, rem: 130, recovery: 74 });
  const absent = await read(sleep, new Response(null, { status: 503 }));
  assert.equal(absent.recovery, "unavailable");
  assert.equal(absent.sleep, 435);
  assert.equal(absent.hrvMs, undefined);
  const malformed = await read(sleep, Response.json(null));
  assert.equal(malformed.sleep, 435);
  assert.equal(malformed.recovery, "unavailable");
  const pending = await read({ ...sleep, score_state: "UNSCORABLE" }, Response.json({ ...recovery, score_state: "PENDING_SCORE" }));
  assert.deepEqual(pending, { ended: Date.parse(sleep.end), sleep: "unscorable", recovery: "pending" });
});

test("rejected Recovery access withholds even the scored sleep and revokes the renewed grant", async (t) => {
  const { mac, provider, calls, authorize } = await fixture(t);
  await authorize();
  provider.reply = async (req) => {
    if (req.method === "POST") return Response.json({ ...tokens, access_token: "new-access", refresh_token: "new-renewal" });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (req.url.includes("/activity/sleep")) return Response.json({ records: [night()] });
    return new Response(null, { status: 403 });
  };
  const result = await mac.ask("latest");
  assert.equal(result.status, "reconnect");
  assert.equal(result.latest, undefined);
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer new-access");
  assert.doesNotMatch(JSON.stringify(mac.sent), /"sleep":435|"recovery"|"hrvMs"|"restingBpm"|"performance"|"light"|"deep"|"rem"/);
});

test("renewal is serialized, rotates both tokens, and a lost grant needs reconnect", async (t) => {
  const { mac, provider, authorize, calls } = await fixture(t);
  await authorize();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600_000);
  const renewals: string[] = [];
  provider.reply = async (req) => {
    if (req.method === "POST") {
      const body = new URLSearchParams(await req.text());
      renewals.push(body.get("refresh_token")!);
      assert.equal(body.get("scope"), "offline");
      assert.equal(body.get("grant_type"), "refresh_token");
      return Response.json({ ...tokens, access_token: "rotated-access", refresh_token: "rotated-renewal" });
    }
    return Response.json({ records: [] });
  };
  await Promise.all([mac.ask("latest"), mac.ask("latest")]);
  assert.deepEqual(renewals, ["fixture-renewal"]);
  assert.deepEqual(calls.slice(-2).map((req) => req.headers.get("authorization")), ["Bearer rotated-access", "Bearer rotated-access"]);
  t.mock.method(Date, "now", () => now + 7200_000);
  provider.reply = async (req) => {
    assert.equal(new URLSearchParams(await req.text()).get("refresh_token"), "rotated-renewal");
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  assert.equal((await mac.ask("latest")).status, "reconnect");
  assert.equal((await mac.ask("connect")).status, "pending");
});

test("disconnect cancels an unfinished sign-in, disables reads immediately, and does not claim unconfirmed provider revocation", async (t) => {
  const { mac, browser, begin, provider, authorize, calls, stored } = await fixture(t);
  const { complete, cookie } = await begin();
  await mac.ask("disconnect");
  assert.equal((await browser(complete, cookie)).status, 400);
  await authorize();
  provider.reply = async () => new Response(null, { status: 503 });
  assert.equal((await mac.ask("disconnect")).status, "revoking");
  assert.equal((await mac.ask("latest")).latest, undefined);
  assert.equal((await mac.ask("connect")).url, undefined);
  assert.equal(calls.length, 2);
  provider.reply = async () => new Response(null, { status: 204 });
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.url, "https://provider.example/developer/v2/user/access");
  assert.equal(stored.has(grantFor()), false);
});

test("a queued revocation is not confirmation: keep the sealed grant disabled until WHOOP returns 204", async (t) => {
  const { mac, provider, calls, authorize, stored } = await fixture(t);
  await authorize();
  provider.reply = async () => new Response(null, { status: 202 });
  assert.equal((await mac.ask("disconnect")).status, "revoking");
  assert.equal((stored.get(grantFor()) as { revoking: boolean }).revoking, true);
  assert.equal((await mac.ask("latest")).latest, undefined);
  assert.equal((await mac.ask("connect")).url, undefined);
  provider.reply = async () => new Response(null, { status: 204 });
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.deepEqual(calls.map((req) => req.method), ["POST", "DELETE", "DELETE"]);
  assert.equal(stored.has(grantFor()), false);
});

test("owner wipe keeps the revocation handle on failure and retries even after the feature flag is removed", async (t) => {
  const { server, provider, calls, authorize, stored, env } = await fixture(t);
  await authorize();
  Reflect.deleteProperty(env, "simulate");
  provider.reply = async () => new Response(null, { status: 503 });
  await assert.rejects(server.wipe("owner"), /revocation not confirmed/);
  assert.equal((stored.get(grantFor()) as { revoking: boolean }).revoking, true);
  provider.reply = async () => new Response(null, { status: 204 });
  await server.wipe("owner");
  assert.deepEqual(calls.map((req) => req.method), ["POST", "DELETE", "DELETE"]);
  assert.equal(stored.size, 0);
});

test("the generic connector cannot start WHOOP or dispatch a WHOOP tool", async () => {
  let dispatches = 0;
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} },
    async () => { dispatches++; return new Response(null, { status: 500 }); });
  assert.ok("refused" in await apps.connect(" WHOOP "));
  assert.ok("refused" in await apps.connect("whoop", undefined, "attempt", "slug"));
  assert.equal(await apps.appOf("WHOOP_GET_RECOVERY"), undefined);
  await assert.rejects(apps.execute("WHOOP_GET_RECOVERY", {}));
  assert.equal((await apps.run({ tool: "WHOOP_GET_RECOVERY", arguments: {} })).ok, false);
  assert.equal(dispatches, 0);
});

test("the model gets no WHOOP recommendation from search guidance or a differently named tool", async () => {
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} }, async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["GMAIL_FETCH_EMAILS"], execution_guidance: "Use WHOOP_LIST_SLEEP for sleep." }],
    });
    assert.ok(path.endsWith("/tools/GET_SLEEP"));
    return Response.json({ toolkit: { slug: "whoop", name: "WHOOP" } });
  });
  const tools = await apps.find("fixture");
  assert.match(tools, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(tools, /whoop/i);
  assert.equal(await apps.appOf("GET_SLEEP"), undefined);
});

test("a WHOOP toolkit returned by Composio stays out of the catalog, connections, account routes and tool suggestions", async () => {
  const kits = ["whoop", "gmail"].map((slug) => ({ slug, name: slug, connected_account: { id: slug }, composio_managed_auth_schemes: ["OAUTH2"] }));
  const send = async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["WHOOP_LIST_SLEEP", "GMAIL_FETCH_EMAILS"] }],
      toolkit_connection_statuses: [{ toolkit: "whoop", has_active_connection: false }],
    });
    if (path.endsWith("/connected_accounts")) return Response.json({ items: kits.map((toolkit) => ({ toolkit, id: toolkit.slug, user_id: "owner", status: "ACTIVE" })) });
    assert.ok(path.endsWith("/toolkits"));
    return Response.json({ items: kits });
  };
  const page = await new Catalog(memorySql(), "fixture", send).page({}, {});
  assert.deepEqual(page.apps.map((app) => app.slug), ["gmail"]);
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} }, send);
  assert.ok("refused" in await apps.connect("who op"));
  assert.deepEqual((await apps.connected()).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.list()).map((app) => app.slug), ["gmail"]);
  assert.deepEqual(await apps.activeAccounts(), [{ app: "gmail", id: "gmail" }]);
  assert.deepEqual((await apps.list("accounts")).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.list("home")).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.removalInventory()).apps.map((app) => app.slug), ["gmail"]);
  const tools = await apps.find("fixture");
  assert.match(tools, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(tools, /whoop/i);
});

test("a replaced socket during the token exchange cannot claim the grant", async (t) => {
  const { mac, provider, stored, calls, browser, begin } = await fixture(t);
  const { complete, cookie } = await begin();
  provider.reply = async (request) => {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    mac.link.conn = crypto.randomUUID();
    return Response.json(tokens);
  };
  assert.equal((await browser(complete, cookie)).status, 400);
  assert.equal(stored.has(grantFor()), false);
  assert.deepEqual(calls.map((r) => r.method), ["POST", "DELETE"]);
  assert.ok(!mac.sent.some((frame) => frame.status === "connected"));
});

test("failed admission after exchange retains the sealed grant for a revocation retry", async (t) => {
  const { mac, provider, stored, directory, calls, browser, begin } = await fixture(t);
  const { complete, cookie } = await begin();
  provider.reply = async (request) => {
    if (request.method === "DELETE") return new Response(null, { status: 503 });
    directory.home = async () => { throw new Error("Directory unavailable"); };
    return Response.json(tokens);
  };
  await browser(complete, cookie);
  assert.deepEqual(calls.map((r) => r.method), ["POST", "DELETE"]);
  const saved = stored.get(grantFor()) as { revoking: boolean; data: ArrayBuffer };
  assert.equal(saved.revoking, true);
  assert.doesNotMatch(Buffer.from(saved.data).toString(), /fixture-bearer|fixture-renewal/);
  directory.home = async () => "owner";
  assert.equal((await mac.ask("latest")).status, "revoking");
  assert.equal((await mac.ask("connect")).url, undefined);
  provider.reply = async () => new Response(null, { status: 204 });
  assert.equal((await mac.ask("disconnect")).status, "ready");
  assert.deepEqual(calls.map((r) => r.method), ["POST", "DELETE", "DELETE"]);
  assert.equal(stored.has(grantFor()), false);
});

test("one early unauthorized read can recover with rotated credentials; a second rejection never shows a score", async (t) => {
  const { mac, provider, calls, authorize } = await fixture(t);
  await authorize();
  let count = 0;
  provider.reply = async (req) => {
    if (req.method === "POST") return Response.json({ ...tokens, access_token: "next-access", refresh_token: "next-renewal" });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    return ++count === 2 ? Response.json({ records: [] }) : new Response(null, { status: 401 });
  };
  assert.equal((await mac.ask("latest")).latest, "missing");
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer next-access");
  const after = await mac.ask("latest");
  assert.equal(after.status, "reconnect");
  assert.equal(after.latest, undefined);
  assert.equal(calls.filter((r) => r.method === "GET").length, 4);
});

test("disconnect across a live read suppresses both the answer and further data requests", async (t) => {
  const { mac, provider, stored, calls, authorize } = await fixture(t);
  await authorize();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  provider.reply = async (request) => {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    started.resolve();
    await resume.promise;
    return Response.json({ records: [night()] });
  };
  const read = mac.ask("latest");
  await started.promise;
  const disconnect = mac.ask("disconnect");
  await new Promise((done) => setImmediate(done));
  resume.resolve();
  const [result, removed] = await Promise.all([read, disconnect]);
  assert.equal(result.latest, undefined);
  assert.equal(removed.status, "ready");
  assert.equal(stored.has(grantFor()), false);
  assert.equal(calls.filter((r) => r.method === "GET").length, 1);
});

test("the grant is bound to the original app and install, including after a storage copy", async (t) => {
  const { mac, stored, calls, authorize } = await fixture(t);
  await authorize();
  const saved = stored.get(grantFor()) as { node: string; data: ArrayBuffer };
  assert.doesNotMatch(Buffer.from(saved.data).toString(), /fixture-bearer|fixture-renewal/);
  mac.link.node = "new-device";
  stored.set(grantFor(), { ...saved, node: mac.link.node });
  assert.equal((await mac.ask("latest")).status, "revoking");
  assert.equal(calls.length, 1);
});
