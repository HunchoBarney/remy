import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { RunnerOutbound } from "../src/core-contract.ts";
import { sha256 } from "../src/homes.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Home } = await import("../src/index.ts");
const { CODE_MS, RunnerGate, RunnerSignIns } = await import("../src/runner-gate.ts");

const HOME = "acct_a", RUNNER = `rnr_${"1".repeat(32)}`;
const code = async (signIns: InstanceType<typeof RunnerSignIns>, home = HOME, now?: number) => {
  const made = await signIns.invite(home, now);
  assert.ok("code" in made, JSON.stringify(made));
  return made.code;
};

test("a code adds one computer to the home that made it, for ten minutes", async () => {
  const signIns = new RunnerSignIns(memorySql());
  const key = await sha256("secret"), other = await sha256("other");
  const first = await code(signIns, HOME, 0);
  const second = await code(signIns, HOME, 1);
  const pc = { name: "  His   PC ", kind: "pc", key };
  assert.deepEqual(await signIns.join({ ...pc, code: first }, 2), { error: "used_up" }, "a new code replaces the unused one");
  assert.deepEqual(await signIns.join({ ...pc, code: second }, CODE_MS + 2), { error: "used_up" });
  const joined = await signIns.join({ ...pc, code: second.replaceAll("-", " ").toLowerCase() }, 2);
  assert.ok("runner" in joined && joined.fresh);
  assert.deepEqual([joined.runner.home, joined.runner.name, joined.runner.kind], [HOME, "His PC", "pc"]);
  const again = await signIns.join({ ...pc, code: second }, 3);
  assert.ok("runner" in again && !again.fresh && again.runner.id === joined.runner.id);
  assert.deepEqual(await signIns.join({ ...pc, code: second, key: other }, 3), { error: "used_up" });
  for (const wrong of [{ kind: "mac" }, { name: " " }, { key: "secret" }, { name: 1 }]) assert.deepEqual(await signIns.join({ ...pc, code: second, ...wrong }), { error: "invalid" });
  assert.deepEqual(await signIns.join(undefined), { error: "invalid" });

  assert.equal(signIns.check(joined.runner.id, other), undefined);
  assert.equal(signIns.check(joined.runner.id, key)?.home, HOME);
  assert.equal(signIns.remove("acct_b", joined.runner.id), false, "another home can't take it away");
  assert.deepEqual(signIns.clear("acct_b"), []);
  assert.deepEqual(signIns.clear(HOME), [joined.runner.id]);
  assert.equal(signIns.check(joined.runner.id, key), undefined);
});

test("a home makes ten codes an hour", async () => {
  const signIns = new RunnerSignIns(memorySql());
  for (let i = 0; i < 10; i++) await code(signIns, HOME, 1_000);
  assert.deepEqual(await signIns.invite(HOME, 1_000), { error: "rate_limited" });
  await code(signIns, "acct_b", 1_000);
  await code(signIns, HOME, 1_000 + 61 * 60_000);
});

/** A home whose memory can be lost, and a gate that is only what the home may ask of it. */
function home(env: object = {}) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings); return { toArray: () => rows }; } };
  const kept = new Map<string, unknown>(), kv = new Map<string, unknown>();
  const heard: RunnerOutbound[] = [], work: Promise<unknown>[] = [], sent: any[] = [];
  let up = true;
  let attachment: Record<string, unknown> = { home: HOME, node: "a".repeat(64), conn: "1", keyed: true };
  const ws = { readyState: 1, close() {}, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next: any) => { attachment = structuredClone(next); }, send: (text: string) => sent.push(JSON.parse(text)) };
  const gate = {
    send: async (_: string, message: RunnerOutbound) => { if (up) heard.push(message); return up; },
    invite: async () => ({ code: "AAAA-BBBB-CCCC", expires: 1 }), remove: async () => {}, clear: async (name: string) => void cleared.push(name),
  };
  const cleared: string[] = [];
  const ctx = {
    id: { equals: (other: unknown) => other === HOME },
    getWebSockets: () => [ws], waitUntil: (p: Promise<unknown>) => work.push(p.catch(() => {})),
    storage: {
      sql, setAlarm: async () => {}, delete: async () => true, get: async (key: string) => kept.get(key), put: async (key: string, value: unknown) => void kept.set(key, value),
      kv: { get: (key: string) => structuredClone(kv.get(key)), put: (key: string, value: unknown) => void kv.set(key, structuredClone(value)) },
      transactionSync: (run: () => unknown) => { db.exec("BEGIN"); try { const value = run(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; } },
    },
  };
  const all = { CORE: "on", RUNNERS: "on", RUNNER_GATE: { idFromName: String, get: () => gate }, DIRECTORY: { idFromName: String, get: () => ({ milestone: async () => {}, homeInstalls: async () => [] }) }, ...env };
  const make = () => new Home(ctx as never, all as never);
  const it = {
    home: make(), heard, sent, cleared,
    restart() { it.home = make(); },
    link(on: boolean) { up = on; },
    /** Its runner does one thing in a thread, and is told to start it. */
    async busy(): Promise<string> {
      await it.home.runnerAdded(RUNNER, "His PC", "pc");
      await it.hello();
      it.core().change((work: any) => work.createThread({ id: "thr_1", title: "Fix it", runner: RUNNER }));
      return it.core().change((work: any) => work.startRun("thr_1", { text: "Fix it", runner: RUNNER })).value.id;
    },
    set keyed(on: boolean) { attachment = { ...attachment, keyed: on }; },
    async settle() { while (work.length) await work.shift(); },
    core: () => (it.home as any).core(),
    say: async (message: object) => { await it.home.webSocketMessage(ws as never, JSON.stringify(message)); await it.settle(); return sent.at(-1); },
    hello: (runs: object[] = []) => it.home.runnerSays(RUNNER, "pc", { type: "runner.hello", name: "His PC", engines: ["codex"], parallel: 2, folders: [], runs } as never),
  };
  return it;
}

test("a home that restarts still knows its runner, asks what it holds, and notices one that is gone", async () => {
  const it = home();
  await it.home.runnerAdded(RUNNER, "His PC", "pc");
  assert.equal(await it.home.runnerSays(RUNNER, "pc", { type: "runner.live", run: "x" }), false, "nothing counts before its hello");
  assert.equal(await it.hello(), true);
  it.restart();
  assert.equal(it.core().store.get("runner", RUNNER).online, true);
  assert.equal(it.heard.at(-1)?.type, "runner.ask");
  it.core().change((work: any) => work.createThread({ id: "thr_1", title: "Fix it", runner: RUNNER }));
  it.core().change((work: any) => work.startRun("thr_1", { text: "Fix it", runner: RUNNER }));
  await it.hello();
  const ready = it.heard.at(-1);
  assert.ok(ready?.type === "runner.ready" && ready.commands[0]?.op === "start");

  it.link(false);
  it.restart();
  it.core();
  await it.settle();
  assert.equal(it.core().store.get("runner", RUNNER).online, false);
  assert.equal(it.core().store.all("run")[0].lost, true);
  assert.equal(await it.home.runnerSays(RUNNER, "pc", { type: "runner.live", run: "x" }), false);
  it.link(true);
  await it.hello([{ run: it.core().store.all("run")[0].id, active: true }]);
  assert.equal(it.core().store.all("run")[0].lost, undefined);
});

test("a message the gate couldn't pass on doesn't take a runner offline that has said hello since", async () => {
  const it = home();
  await it.home.runnerAdded(RUNNER, "His PC", "pc");
  await it.hello();
  it.link(false);
  it.core().devices.send(RUNNER, { type: "runner.ask" });
  it.link(true);
  await it.hello();
  await it.settle();
  assert.equal(it.core().store.get("runner", RUNNER).online, true);
});

test("removing a computer never says that its work stopped, and leaves nothing waiting for it", async () => {
  const it = home();
  const run = await it.busy();
  const now = () => it.core().store.all("run").map(({ id, state, reason }: any) => [id, state, reason]);
  it.core().change((work: any) => work.steer(it.core().store.need("run", run), "And this"));
  assert.deepEqual(await it.say({ type: "runners.remove", id: "1", runner: RUNNER }), { type: "ok", id: "1" });
  assert.deepEqual(now(), [[run, "failed", "His PC was removed."]]);

  const other = home();
  const stopping = await other.busy();
  other.link(false);
  await other.home.runnerDropped(RUNNER);
  other.core().change((work: any) => work.stopRuns([stopping]));
  await other.say({ type: "runners.remove", id: "1", runner: RUNNER });
  const { state, reason } = other.core().store.need("run", stopping);
  assert.deepEqual([state, reason], ["failed", "His PC was removed before it said that this had stopped."]);
  assert.equal(other.core().store.get("runner", RUNNER), undefined);
  // Asked again, in case the first was cut off.
  assert.equal((await other.say({ type: "runners.remove", id: "2", runner: RUNNER })).type, "ok");
  assert.equal((await other.say({ type: "runners.remove", id: "3", runner: "dev_mac" })).type, "error", "his Mac isn't one of these");
});

test("a thread deleted before or after its computer was removed leaves no order behind", async () => {
  const it = home();
  const run = await it.busy();
  const finish = (run: string, workspace: string) => it.home.runnerSays(RUNNER, "pc", { type: "runner.report", run, seq: 1, reports: [{ type: "workspace", id: workspace }, { type: "state", state: "running" }, { type: "state", state: "done" }] });
  await finish(run, "w1");
  it.core().change((work: any) => work.createThread({ id: "thr_2", title: "Later", runner: RUNNER }));
  const second = it.core().change((work: any) => work.startRun("thr_2", { text: "Go", runner: RUNNER })).value.id;
  await finish(second, "w2");
  const orders = () => it.core().store.orders(RUNNER).map(({ command }: any) => command.op);

  it.core().change((work: any) => work.deleteThread("thr_1"));
  assert.ok(orders().includes("close"), orders().join());
  await it.say({ type: "runners.remove", id: "1", runner: RUNNER });
  assert.deepEqual(orders(), []);
  it.core().change((work: any) => work.deleteThread("thr_2"));
  assert.deepEqual(orders(), []);
});

test("a deleted home takes its computers with it, also with the switches off", async () => {
  for (const env of [{}, { RUNNERS: undefined }, { CORE: undefined }]) {
    const it = home(env);
    await it.home.wipe(HOME).catch(() => {});
    assert.deepEqual(it.cleared, [HOME]);
  }
});

test("a home that failed once is asked anew, and a sign-in can be tried without a socket", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
  let stubs = 0;
  const added: string[] = [];
  const gate = new RunnerGate({ storage: { sql: memorySql() }, setWebSocketAutoResponse() {}, getWebSockets: () => [] } as never, {
    // What a stub does after its object threw: it goes on failing.
    HOME: { idFromName: String, get: () => { const broken = ++stubs === 1; return { runnerAdded: async (id: string) => { if (broken) throw new Error("reset"); added.push(id); } }; } },
  } as never);
  const made = await gate.invite(HOME);
  assert.ok("code" in made);
  const join = () => gate.fetch(new Request("https://brain/v1/runner/join", { method: "POST", body: JSON.stringify({ code: made.code, name: "His PC", kind: "pc", key }) }));
  const secret = "s".repeat(43), key = await sha256(secret);
  await assert.rejects(join());
  const joined = await join();
  assert.equal(joined.status, 201);
  const { runner } = await joined.json() as { runner: string };
  assert.deepEqual([stubs, added], [2, [runner]]);
  const ask = async (token: string) => (await gate.fetch(new Request("https://brain/v1/runner", { headers: { authorization: `Bearer ${token}` } }))).status;
  assert.deepEqual([await ask(`${runner}.${secret}`), await ask(`${runner}.${"x".repeat(43)}`)], [426, 401]);
});

test("codes and removals need a device that proved its key, and all of it needs the switch", async () => {
  const it = home({ BRAIN_URL: "https://brain/" });
  const { command, ...invited } = await it.say({ type: "runners.invite", id: "1" });
  assert.deepEqual(invited, { type: "runners.invite", id: "1", code: "AAAA-BBBB-CCCC", expires: 1 });
  const on = { RUNNERS: "on", CORE: "on", RUNNER_GATE: { idFromName: String, get: () => ({}) }, DIRECTORY: { idFromName: String, get: () => ({}) } };
  const typed = (method: string, url = "https://brain/") => worker.fetch(new Request(/^irm (\S+) \| iex$/.exec(command)![1]!, { method }), { ...on, BRAIN_URL: url } as never);
  assert.equal(await (await typed("GET")).text(), "& {\n  $was = $env:REMY_BRAIN\n  try {\n    $env:REMY_BRAIN = 'https://brain'\n    irm https://raw.githubusercontent.com/HunchoBarney/remy/main/runner/pc/get.ps1 | iex\n  } finally { $env:REMY_BRAIN = $was }\n}\n");
  assert.deepEqual([(await typed("POST")).status, (await typed("GET", "")).status], [405, 404]);
  for (const url of [undefined, "", "brain", "localhost:8787"]) assert.equal((await home({ BRAIN_URL: url }).say({ type: "runners.invite", id: "1" })).error, "unavailable", "no code without a command that works");
  it.keyed = false;
  for (const type of ["runners.invite", "runners.remove"]) assert.equal((await it.say({ type, id: type, runner: RUNNER })).error, "device_key_required");
  for (const env of [{ RUNNERS: undefined }, { CORE: undefined }, { RUNNER_GATE: undefined }]) {
    const off = home(env);
    assert.equal((await off.say({ type: "runners.invite", id: "1" })).type, "error");
    assert.equal(await off.hello(), false);
    await assert.rejects(off.home.runnerAdded(RUNNER, "His PC", "pc"));
    const reply = await worker.fetch(new Request("https://brain/v1/runner/join", { method: "POST" }), { RUNNERS: "on", CORE: "on", RUNNER_GATE: {}, DIRECTORY: { idFromName: String, get: () => ({}) }, ...env } as never);
    assert.equal(reply.status, 404);
    assert.equal((await worker.fetch(new Request("https://brain/pc"), { ...on, ...env } as never)).status, 404);
  }
});

test("with `CORE` set to `owner`, computers join the owner's home and no other", async () => {
  for (const owner of [true, false]) {
    const it = home({ CORE: "owner", BRAIN_URL: "https://brain.example", HOME: { idFromName: () => (owner ? HOME : "owner") } });
    assert.equal((await it.say({ type: "runners.invite", id: "1" })).type, owner ? "runners.invite" : "error");
    if (owner) await it.home.runnerAdded(RUNNER, "His PC", "pc");
    else await assert.rejects(it.home.runnerAdded(RUNNER, "His PC", "pc"));
    assert.equal(await it.hello(), owner);
    await it.home.runnerDropped(RUNNER);
  }
  const gate = { idFromName: String, get: () => ({ fetch: async () => new Response("the gate") }) };
  const reply = await worker.fetch(new Request("https://brain/v1/runner"), { RUNNERS: "on", CORE: "owner", RUNNER_GATE: gate, DIRECTORY: { idFromName: String, get: () => ({}) } } as never);
  assert.equal(await reply.text(), "the gate");
});
