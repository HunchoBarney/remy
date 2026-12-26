import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { RunnerInbound } from "../../brain/src/core-contract.ts";
import { Journal } from "../src/journal.ts";
import { checkSpec } from "../src/protocol.ts";
import { Runner } from "../src/runner.ts";

test("pong alone cannot hold up a pending stop, on restart or after runner.ask", { timeout: 5_000 }, async (t) => {
  let opened = Promise.withResolvers<Socket>();
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    sent: RunnerInbound[] = [];
    constructor() { queueMicrotask(() => { this.onopen(); opened.resolve(this); }); }
    send(text: string) { if (text === "ping") this.receive("pong"); else this.sent.push(JSON.parse(text)); }
    receive(frame: object | "pong") { this.onmessage({ data: frame === "pong" ? frame : JSON.stringify(frame) }); }
    close() { this.readyState = 3; }
  }
  const original = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: Socket });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = mkdtempSync(join(tmpdir(), "remy-link-"));
  const spec = checkSpec({ runId: "a", repo: "owner/app", branch: "remy/test-a", base: "main", engine: "fake", prompt: "test", access: "read" });
  Journal.create(join(root, "runs"), spec);
  const runner = new Runner({
    root, env: {}, author: { name: "Test", email: "test@example.invalid" },
    info: { id: "r1", kind: "pc", name: "Test", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 1 },
    link: { url: "ws://127.0.0.1", token: () => "ticket" }, core: { engine: "fake" },
    remote: () => assert.fail("work started"), engines: { fake: { run: () => assert.fail("worker ran") } },
  });
  t.after(async () => {
    await runner.close();
    Object.assign(globalThis, { WebSocket: original });
    rmSync(root, { recursive: true, force: true });
  });
  const miss = async (socket: Socket) => {
    assert.equal(socket.sent.at(-1)?.type, "runner.hello");
    opened = Promise.withResolvers<Socket>();
    for (let i = 0; i < 3; i++) {
      socket.receive("pong");
      t.mock.timers.tick(5_000);
    }
    assert.equal(socket.readyState, 3);
    await setImmediate();
    t.mock.timers.tick(1_000);
    const next = await opened.promise;
    assert.notEqual(next, socket);
    assert.equal(next.sent[0]?.type, "runner.hello");
    return next;
  };
  const second = await miss(await opened.promise);
  const start = { op: "start", command: "start", run: "a", thread: "a", title: "Test", text: "test", access: "read", project: { repos: [{ repo: spec.repo }] } };
  second.receive({ type: "runner.ready", acked: {}, commands: [start, { op: "stop", command: "stop", run: "a" }, { ...start, command: "again" }] });
  t.mock.timers.tick(20_000);
  assert.equal(second.readyState, Socket.OPEN, "the deadline ends on ready, before Stop settles");
  await setImmediate();
  const accepted = second.sent.filter((m) => m.type === "runner.accept");
  assert.deepEqual(accepted.map((m) => m.command).sort(), ["again", "start", "stop"]);
  assert.ok(accepted.every((m) => !m.error));
  const reports = second.sent.flatMap((m) => m.type === "runner.report" ? m.reports : []);
  assert.deepEqual(reports.filter((r) => r.type === "state").map((r) => r.state), ["stopped"]);
  second.receive({ type: "runner.ask" });
  const third = await miss(second);
  third.receive({ type: "runner.ready", acked: {}, commands: [] });
});
