import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { sha256 } from "../src/homes.ts";
import { HOME, RUNNER, runnerHome } from "./runner-home.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { default: worker } = await import("../src/index.ts");
const { UnbilledHome: Home } = await import("./unbilled-home.ts");
const { CODE_MS, RunnerGate, RunnerSignIns } = await import("../src/runner-gate.ts");

const home = (env: object = {}) => runnerHome(Home, env);
const code = async (signIns: InstanceType<typeof RunnerSignIns>, home = HOME, now?: number) => {
  const made = await signIns.invite(home, now);
  assert.ok("code" in made, JSON.stringify(made));
  return made.code;
};

test("an updated PC can clear old work but cannot start subscription work", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
  const sent: any[] = [];
  const connect = () => ({
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => ({ id: RUNNER, home: HOME, kind: "pc" }),
    send: (data: string) => sent.push(JSON.parse(data)),
  }) as unknown as WebSocket;
  let socket = connect();
  const it = runnerHome((await import("../src/index.ts")).Home, { RUNNER_GATE: { idFromName: String, get: () => gate } });
  const gate = new RunnerGate({ storage: { sql: memorySql() }, setWebSocketAutoResponse() {}, getWebSockets: () => [socket] } as never, {
    HOME: { idFromName: String, get: () => ({ runnerSays: (...args: any[]) => it.home.runnerSays(...args) }) },
  } as never);
  const say = async (message: object) => {
    await gate.webSocketMessage(socket, JSON.stringify(message));
    await it.settle();
  };
  const hello = (checkedRemoval?: true) => say({
    type: "runner.hello", name: "Laptop", engines: ["codex"], codex: "managed", parallel: 2, folders: [], files: true, runs: [], checkedRemoval,
  });
  const delivered = () => sent.splice(0).flatMap((m) => m.commands ?? (m.command ? [m.command] : []));
  const refused = () => {
    const pc = it.core().store.need("runner", RUNNER);
    assert.deepEqual([pc.kind, pc.online, pc.codex], ["pc", true, undefined]);
    assert.throws(() => it.core().change((work: any) => work.startRun("thr_new", { text: "Task", runner: RUNNER })), /connect ChatGPT/);
    assert.deepEqual(it.core().store.all("run"), []);
  };
  const close = { op: "close", command: "one", run: "run_1", thread: "thr_plain", workspace: { runner: RUNNER, id: "run_1" } };
  const no = { op: "answer", command: "two", run: "run_2", request: "permission", yes: false };
  const stop = { op: "stop", command: "three", run: "run_2" };
  const forget = { op: "forget", command: "four", run: "fil_1", files: ["fil_1"] };
  await it.home.runnerAdded(RUNNER, "Laptop", "pc");
  it.core().change((work: any) => {
    work.createThread({ id: "thr_new", title: "Task", runner: RUNNER });
    for (const order of [close, no, stop]) work.store.order(RUNNER, order);
  });
  await hello();
  refused();
  assert.deepEqual(delivered(), [no, stop]);
  for (const { command } of [no, stop]) await say({ type: "runner.accept", command });
  it.core().change((work: any) => work.store.order(RUNNER, forget));
  await hello(true);
  assert.deepEqual(delivered(), []);
  socket = connect();
  await hello(true);
  refused();
  assert.deepEqual(delivered(), [close, forget]);
  await say({ type: "runner.accept", command: close.command });
  await say({ type: "runner.accept", command: forget.command, error: "Busy" });
  it.restart();
  socket = connect();
  await hello(true);
  refused();
  assert.deepEqual(delivered(), [forget]);
  await say({ type: "runner.accept", command: forget.command });
  assert.deepEqual(it.core().store.orders(RUNNER), []);
});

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
  it.core().change((work: any) => { const now = it.core().store.need("run", run); work.steer(now, "And this", work.say(now.thread, "And this", "me", now)); });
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

test("task file removal needs this PC socket's own hello, not an earlier version's", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
  const sent: { type: string; commands?: unknown[] }[] = [];
  const connect = (kind = "pc") => ({
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => ({ id: RUNNER, home: HOME, kind }),
    send: (data: string) => sent.push(JSON.parse(data)),
  }) as unknown as WebSocket;
  let socket = connect();
  const gate = new RunnerGate({ storage: { sql: memorySql() }, setWebSocketAutoResponse() {}, getWebSockets: () => [socket] } as never, {
    HOME: { idFromName: String, get: () => ({ runnerSays: async () => true }) },
  } as never);
  const hello = (checkedRemoval?: true) => gate.webSocketMessage(socket, JSON.stringify({
    type: "runner.hello", name: "Laptop", engines: ["engine"], parallel: 1, folders: [], runs: [], files: true, checkedRemoval,
  }));
  const forget = { op: "forget" as const, run: "fil_1", command: "one", files: ["fil_1"] };
  const stop = { op: "stop" as const, run: "run_2", command: "two" };
  const live = () => gate.send(RUNNER, { type: "runner.command", command: forget });
  const ready = () => gate.send(RUNNER, { type: "runner.ready", runner: RUNNER, commands: [forget, stop], acked: {}, live: true });
  await hello(true);
  await live();
  assert.equal(sent.pop()?.type, "runner.command");
  socket = connect();
  await live();
  assert.equal(sent.pop()?.type, "runner.ask");
  await hello();
  await live();
  await ready();
  assert.deepEqual(sent.pop()?.commands, [stop]);
  assert.equal(sent.length, 0);
  socket = connect();
  await hello(true);
  await ready();
  assert.deepEqual(sent.pop()?.commands, [forget, stop]);
  await hello();
  await live();
  assert.equal(sent.length, 0);
  socket = connect("cloud");
  await hello();
  await live();
  assert.equal(sent.pop()?.type, "runner.command");
});

test("only a checked PC connection takes workspace closes and file removals, in order", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
  const sent: any[] = [];
  const sockets = new Map<string, WebSocket>();
  const connect = (id: string, kind = "pc") => {
    sockets.set(id, {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({ id, home: HOME, kind }),
      send: (data: string) => sent.push([id, JSON.parse(data)]),
    } as unknown as WebSocket);
  };
  const sql = memorySql();
  const start = () => new RunnerGate({
    storage: { sql }, setWebSocketAutoResponse() {},
    getWebSockets: (id: string) => sockets.has(id) ? [sockets.get(id)] : [],
  } as never, { HOME: { idFromName: String, get: () => ({ runnerSays: async () => true }) } } as never);
  let gate = start();
  const hello = (id: string, checkedRemoval?: true) => gate.webSocketMessage(sockets.get(id)!, JSON.stringify({
    type: "runner.hello", name: "Laptop", engines: ["engine"], parallel: 1, folders: [], runs: [], files: true, checkedRemoval,
  }));
  const close = (runner: string) => ({ op: "close" as const, command: "one", run: "run_1", thread: "thr_1", workspace: { runner, id: "run_1" } });
  const stop = { op: "stop" as const, run: "run_2", command: "two" };
  const forget = { op: "forget" as const, run: "fil_1", command: "three", files: ["fil_1"] };
  const direct = (runner: string) => ({ type: "runner.command" as const, command: close(runner) });
  const batch = { type: "runner.ready" as const, runner: RUNNER, commands: [close(RUNNER), stop, forget], acked: { run_2: 4 }, live: true as const };
  const held = async () => {
    assert.equal(await gate.send(RUNNER, direct(RUNNER)), true);
    assert.equal(await gate.send(RUNNER, batch), true);
    assert.deepEqual(sent.splice(0), [[RUNNER, { ...batch, commands: [stop] }]]);
  };
  connect(RUNNER);
  await hello(RUNNER);
  await held();
  await hello(RUNNER, true);
  await held();
  for (const [id, kind] of [["other", "pc"], ["remote", "cloud"]] as const) {
    connect(id, kind);
    await hello(id, kind === "pc" ? true : undefined);
    await gate.send(id, direct(id));
    assert.deepEqual(sent.splice(0), [[id, direct(id)]]);
  }
  await held();
  connect(RUNNER);
  await hello(RUNNER, true);
  await gate.send(RUNNER, direct(RUNNER));
  await gate.send(RUNNER, batch);
  assert.deepEqual(sent.splice(0), [[RUNNER, direct(RUNNER)], [RUNNER, batch]]);
  await hello(RUNNER);
  await hello(RUNNER, true);
  await held();
  gate = start();
  assert.equal(await gate.send(RUNNER, direct(RUNNER)), true);
  assert.deepEqual(sent.splice(0), [[RUNNER, { type: "runner.ask" }]]);
  await hello(RUNNER);
  await held();
  connect(RUNNER);
  await hello(RUNNER, true);
  await gate.send(RUNNER, batch);
  assert.deepEqual(sent.splice(0), [[RUNNER, batch]]);
});

test("deleting threads leaves only existing orders until the PC reconnects and answers", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
  const sent: any[] = [];
  const connect = () => ({
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => ({ id: RUNNER, home: HOME, kind: "pc" }),
    send: (data: string) => sent.push(JSON.parse(data)),
  }) as unknown as WebSocket;
  let socket = connect();
  const it = home({ RUNNER_GATE: { idFromName: String, get: () => gate } });
  const gate = new RunnerGate({ storage: { sql: memorySql() }, setWebSocketAutoResponse() {}, getWebSockets: () => [socket] } as never, {
    HOME: { idFromName: String, get: () => ({ runnerSays: (...args: any[]) => it.home.runnerSays(...args) }) },
  } as never);
  const say = async (message: object) => {
    await gate.webSocketMessage(socket, JSON.stringify(message));
    await it.settle();
  };
  const hello = (checkedRemoval?: true) => say({
    type: "runner.hello", name: "Laptop", engines: ["codex"], parallel: 2, folders: [], files: true, runs: [], checkedRemoval,
  });
  const orders = () => it.core().store.orders(RUNNER);
  const delivered = () => sent.splice(0).flatMap((m) => m.commands ?? (m.command ? [m.command] : []));
  await it.home.runnerAdded(RUNNER, "Laptop", "pc");
  await hello();
  const file = "fil_" + crypto.randomUUID();
  for (const thread of ["thr_plain", "thr_file"]) {
    const run = it.core().change((work: any) => {
      work.createThread({ id: thread, title: "Task", runner: RUNNER });
      if (thread === "thr_plain") return work.startRun(thread, { text: "Task", runner: RUNNER });
      work.files.put({ file, name: "task.txt", type: "text/plain", size: 1, at: 0, data: "YQ==" });
      const files = work.files.claim([file], thread);
      const said = work.say(thread, "Task", "me", undefined, undefined, false, undefined, files);
      return work.startRun(thread, { text: "Task", runner: RUNNER, said });
    }).value.id;
    assert.deepEqual(delivered().map((c) => c.op), ["start"]);
    if (thread === "thr_file") {
      await say({ type: "runner.read", run, file, read: "read", offset: 0 });
      assert.equal(sent.at(-1)?.data, "YQ==");
    }
    await say({ type: "runner.report", run, seq: 1, reports: [
      { type: "workspace", id: run }, { type: "state", state: "running" }, { type: "state", state: "done" },
    ] });
    it.core().change((work: any) => work.deleteThread(thread));
    await it.settle();
    assert.equal(it.core().store.get("thread", thread), undefined);
    assert.equal(it.core().store.get("run", run), undefined);
    assert.equal(it.core().store.body(run), "");
    assert.deepEqual(it.core().store.events(thread).events, []);
  }
  const pending = orders();
  const commands = pending.map(({ command }: any) => command);
  assert.deepEqual(commands.map((c: any) => c.op), ["close", "close", "forget"]);
  assert.equal(it.core().store.get("file", file), undefined);
  assert.deepEqual(it.sql.exec("SELECT * FROM core_file_parts").toArray(), []);
  assert.deepEqual(delivered(), []);
  it.restart();
  it.core();
  await hello();
  await hello(true);
  assert.deepEqual(delivered(), []);
  assert.deepEqual(orders(), pending);
  socket = connect();
  await hello(true);
  assert.deepEqual(delivered(), commands);
  assert.deepEqual(orders(), pending);
  socket = connect();
  await hello();
  assert.deepEqual(delivered(), []);
  assert.deepEqual(orders(), pending);
  socket = connect();
  await hello(true);
  assert.deepEqual(delivered(), commands);
  for (const { command } of commands) await say({ type: "runner.accept", command });
  assert.deepEqual(orders(), []);
});
