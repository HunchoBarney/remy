import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { keysClient, limitReply } from "../src/keys.ts";
import { ModelLine, RANK, type Rank } from "../src/line.ts";
import { lab } from "./agent-lab.ts";

async function setup(t: TestContext) {
  const calls: string[] = [];
  const charges: number[] = [];
  const ok = () => Response.json({ id: "example", output: [], usage: { input_tokens: 100, output_tokens: 20 } });
  let answer: (request: Request) => Response | Promise<Response> = ok;
  const directory = { home: async () => "owner", kindOf: async () => "mac", milestone: async () => {}, homeInstalls: async () => [],
    spendCharge: async (_: string, amount: number) => { charges.push(amount); } };
  const it = lab(t, () => assert.fail("unexpected model"), {
    CORE: "off", COMPOSIO_API_KEY: undefined,
    DIRECTORY: { idFromName: String, get: () => directory },
    KEYS: { fetch: async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/usage") return Response.json({});
      calls.push(path);
      return answer(req);
    } },
  });
  const ws = await it.open([]);
  const owner = { ...ws.deserializeAttachment(), install: "synthetic", checked: Date.now(), keyed: true, registered: "mac" };
  ws.serializeAttachment(owner);
  const peer = { ...ws, sent: [] as any[], deserializeAttachment: () => ({ ...owner, node: "b".repeat(64), conn: "other" }),
    send: (frame: string) => peer.sent.push(JSON.parse(frame)) };
  it.home.homeCtx.getWebSockets().push(peer);
  const settings = async (fields: object = {}) => {
    const id = crypto.randomUUID();
    await it.home.webSocketMessage(ws, JSON.stringify({ type: "hosted.settings", id, ...fields }));
    const read = () => ws.sent.find((m) => m.id === id);
    await it.until(read, "a hosted settings reply");
    return read();
  };
  const model = (install?: string, rank: Rank = RANK.first) => {
    const home = it.home;
    const client = keysClient(home.homeEnv, install, undefined, undefined, install ? home.budget("owner") : undefined, undefined,
      { ...home.inLine(install, rank), work: "already-started" });
    return () => client.responses.create({ model: home.homeEnv.MODEL, input: "Short reply" });
  };
  return { it, ws, peer, owner, calls, charges, model, settings, ok, respond: (fn: typeof answer) => { answer = fn; } };
}

test("only a current owner Mac can pause or resume, with the revision it saw", async (t) => {
  const { it, ws, peer, owner, settings, model, calls } = await setup(t);
  assert.equal((await settings()).paused, false);
  for (const change of [{ home: "acct_" + "0".repeat(20) }, { keyed: false }, { registered: "ios" }, { install: undefined }]) {
    ws.serializeAttachment({ ...owner, ...change });
    assert.equal((await settings({ paused: true, expect: 0 })).type, "error");
  }
  ws.serializeAttachment(owner);
  assert.equal((await settings({ paused: "true", expect: 0 })).paused, false);
  await model()();
  const paused = await settings({ paused: true, expect: 0 });
  assert.equal(paused.paused, true);
  assert.deepEqual(peer.sent.at(-1), { type: "hosted.settings", paused: true, revision: 1 });
  assert.equal((await settings({ paused: false, expect: 0 })).conflict, true);
  it.restart();
  assert.equal((await settings()).paused, true);
  await assert.rejects(model()(), { code: "hosted_paused" });
  await assert.rejects(model("another-device", RANK.later)(), { code: "hosted_paused" });
  assert.equal(calls.length, 1);
  assert.equal((await settings({ paused: false, expect: 1 })).revision, 2);
  assert.equal((await settings({ paused: true, expect: 0 })).conflict, true);
  await model("another-device")();
  assert.equal(calls.length, 2);
});

test("pause catches simultaneous retries and stale clients but still settles the answer already sent", async (t) => {
  const { calls, charges, model, settings, respond, it, ok } = await setup(t);
  const stale = model("later", RANK.later);
  const barrier = Promise.withResolvers<void>();
  respond(async () => {
    const n = calls.length;
    await barrier.promise;
    if (n === 1) return Response.json({ error: { code: "busy" } }, { status: 503, headers: { "retry-after": "0.01" } });
    if (n === 2) return Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": "0.01" } });
    return ok();
  });
  const running = Promise.allSettled([model("one")(), model("two")(), model("three")()]);
  try {
    await it.until(() => calls.length === 3, "three in flight");
    await settings({ paused: true, expect: 0 });
  } finally { barrier.resolve(); }
  const results = await running;
  assert.deepEqual(results.map((result) => result.status === "rejected" ? result.reason.code : "ok"), ["hosted_paused", "hosted_paused", "ok"]);
  assert.equal(charges.length, 1);
  assert.ok(charges[0] > 0);
  await assert.rejects(stale(), { code: "hosted_paused" });
  assert.equal(calls.length, 3);
});

test("a legacy typed request cannot fall back to the Brain install; Stop and history still work", async (t) => {
  const { it, ws, settings, calls } = await setup(t);
  await settings({ paused: true, expect: 0 });
  ws.serializeAttachment({ ...ws.deserializeAttachment(), install: undefined, keyed: false, registered: undefined });
  const id = crypto.randomUUID();
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "request", text: "Suggest a name for my kite.", via: "typed", id }));
  const reply = () => ws.sent.find((frame) => frame.type === "reply" && frame.id === id);
  await it.until(reply, "a reply");
  assert.equal(reply().text, limitReply({ code: "hosted_paused" }));
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "stop", run: id }));
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "history.get", id: "history" }));
  await it.until(() => ws.sent.some((frame) => frame.type === "history"), "history");
  assert.deepEqual(calls, []);
});

test("a restored owner preference stops old work without affecting a different home", async (t) => {
  const owner = await setup(t);
  const other = await setup(t);
  const retry = owner.model(undefined, RANK.later);
  owner.it.home.homeCtx.storage.kv.put("hostedAI", { paused: true, revision: 1 });
  owner.it.restart();
  await Promise.all([other.model("unrelated")(), assert.rejects(retry(), { code: "hosted_paused" }),
    assert.rejects(owner.model()(), { code: "hosted_paused" })]);
  assert.deepEqual(owner.calls, []);
  assert.equal(other.calls.length, 1);
});

async function phone(t: TestContext) {
  const { PhoneLine } = await import("../src/index.ts");
  const { memorySql } = await import("./sqlite.ts");
  const fixture = await setup(t);
  const { it } = fixture;
  const env = Object.assign(it.home.homeEnv, {
    PHONE: "on", TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32), TWILIO_AUTH_TOKEN: "example", TWILIO_NUMBER: "+14155550100",
    PHONE_SECRET: "example".repeat(6), BRAIN_URL: "https://brain.test", HOME: { idFromName: String, get: () => it.home },
  });
  const worker = new PhoneLine({
    storage: { sql: memorySql(), getAlarm: async () => null }, blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
  } as never, env) as any;
  return { ...fixture, deps: worker.line.deps };
}

test("the separate phone worker cannot open a new voice session or send a summary while paused", async (t) => {
  const { deps: { live, report }, settings, calls } = await phone(t);
  await settings({ paused: true, expect: 0 });
  await assert.rejects(live(), /hosted_paused/);
  await assert.rejects(report({ who: "Example" }, []), { code: "hosted_paused" });
  assert.deepEqual(calls, []);
});

for (const reason of ["home", "provider", "after a send"] as const) {
  test(`the phone line counts the last slot only if it reached the provider: ${reason}`, async (t) => {
    const now = Date.parse("2026-12-21T10:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const { deps, settings, calls, respond } = await phone(t);
    const next = () => deps.next({ who: "Example" }, []);
    const ok = () => Response.json({ id: "example", output: [] }, { headers: { "x-remy-places": "4", "x-remy-per-minute": "20" } });
    respond(ok);
    for (let i = 0; i < 19; i++) await next();
    if (reason === "home") assert.equal((await settings({ paused: true, expect: 0 })).paused, true);
    else if (reason === "provider") respond(() => Response.json({ error: { code: "hosted_paused" } }, { status: 403, headers: { "x-remy-home-paused": "1" } }));
    else respond(async () => {
      assert.equal((await settings({ paused: true, expect: 0 })).paused, true);
      return Response.json({ error: { code: "busy" } }, { status: 503, headers: { "retry-after": "0.01" } });
    });
    await assert.rejects(next(), { code: "hosted_paused" });
    assert.equal(calls.length, reason === "home" ? 19 : 20);
    if (reason !== "provider") assert.equal((await settings({ paused: false, expect: 1 })).paused, false);
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    let sentAt = 0;
    respond(() => { sentAt = Date.now(); return ok(); });
    const resumed = next();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(60_000);
    await resumed;
    assert.equal(sentAt, reason === "home" ? now : now + 60_000);
  });
}

for (const state of ["queued", "requeued", "retrying"] as const) {
  test(`resume counts only sent admissions when paused while ${state}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T10:00:00Z") });
    const line = new ModelLine();
    line.learn(new Headers({ "x-remy-places": "4", "x-remy-per-minute": "20" }));
    const enter = () => line.enter(line.turn(RANK.first));
    for (let i = 0; i < 15; i++) (await enter())();
    const [finish] = await Promise.all([enter(), enter(), enter(), enter()]);
    const waiting = Promise.withResolvers<void>();
    let paused = false, sent = 0;
    const client = keysClient({ KEYS_URL: "https://keys.test", KEYS_TOKEN: "test" }, undefined, undefined, undefined, undefined, undefined, {
      line, rank: RANK.first, paused: () => paused,
      queued: (on) => {
        if (on && sent) t.mock.timers.setTime(Date.now() + 1_000);
        if (on) waiting.resolve();
      },
      send: async () => {
        sent++;
        paused = true;
        return Response.json({ error: { code: state === "requeued" ? "rate_limited" : "busy" } },
          { status: state === "requeued" ? 429 : 503, headers: { "retry-after": state === "requeued" ? "1" : "0.01" } });
      },
    });
    const blocked = assert.rejects(client.responses.create({ model: "example", input: "Test" }), { code: "hosted_paused" });
    await waiting.promise;
    if (state === "queued") paused = true;
    finish();
    await blocked;
    assert.equal(sent, state === "queued" ? 0 : 1);
    paused = false;
    const resumed = Date.now();
    const next = enter().then((leave) => { leave(); return Date.now(); });
    await Promise.resolve();
    t.mock.timers.setTime(resumed + 60_000);
    line.look();
    if (state === "retrying") assert.ok(await next > resumed, "the first send still counts");
    else assert.equal(await next, resumed, "an unsent admission must not cost the final slot");
  });
}
