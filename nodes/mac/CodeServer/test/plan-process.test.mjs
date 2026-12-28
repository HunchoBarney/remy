import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function mac(root, folder, url, scenario, prior) {
  const { Adapter } = await import(pathToFileURL(join(root, "adapter.mjs")));
  const answers = new Map();
  const adapter = new Adapter({
    options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
    diagnostics: { log() {}, redact() {}, hide: (text) => text },
    write: (line) => { const one = JSON.parse(line); if (one.id) answers.set(one.id, one); },
    exit() {},
  });
  const { core, harness } = adapter;
  adapter.greeted = true;
  const provider = {
    driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
    auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true }, models: [{ slug: "m" }],
  };
  adapter.plan.observe(provider);
  const catalog = () => ({ providers: [provider] });
  const client = {
    rpc: {
      "server.getConfig": catalog, "server.refreshProviders": catalog,
      "orchestration.launchThread": (command) => command,
      "orchestration.dispatchCommand": (command) => command,
      "orchestration.getThreadProjection": ({ threadId }) => ({ type: "read", threadId }),
    },
    call: async (command) => {
      const { threadId } = command;
      const task = harness.task(threadId);
      if (command.type === "read") {
        if (scenario === "dispatch" && task.title === "Task C") return { thread: { projectId: "p", runtimeMode: "approval-required" }, runs: [] };
        throw new Error("No orchestration projection exists for thread " + threadId + ".");
      }
      if (!command.modelSelection) return command;
      const piece = task.title.at(-1);
      process.send({ event: "send", id: threadId, piece, route: command.type ?? "launch", path: task.path, messageId: command.initialMessage?.messageId ?? command.messageId });
      if (!prior && piece === "C") return new Promise(() => {});
    },
  };
  adapter.connection = { client };
  adapter.call = (go) => go(client);
  adapter.ensureProject = async (_, path) => {
    const task = harness.state.tasks.find((one) => one.path === path);
    if (!prior && scenario === "not sent" && task.title === "Task C") {
      process.send({ event: "prepared", piece: "C", path });
      return new Promise(() => {});
    }
    return "p";
  };
  const old = prior && JSON.parse(prior);
  adapter.conversation = async (id) => {
    const known = old?.id === id ? old : undefined;
    return {
      runs: known?.running ? [{ id: "engine", userMessageId: known.messageId, status: "running" }] : [],
      messages: known?.read ? [{ id: known.messageId }] : [], turnItems: [], providerTurns: [],
    };
  };
  adapter.follow = (turn) => {
    const { threadId: id, messageId, turnId } = turn;
    core.launched(id);
    const task = harness.task(id);
    const run = [...core.runs.values()].find((one) => one.threadId === id && !one.journal.ended);
    process.send({ event: "follow", piece: task.title.at(-1), id, messageId, turnId, path: task.path, from: task.sent[0].from, attempts: run.journal.saved.attempts });
  };
  Object.assign(core.host, { changes: async () => undefined, usage: async () => undefined });
  process.on("message", (id) => adapter.activeByThread.get(id).finish("completed"));
  const ws = new WebSocket(url);
  ws.onmessage = ({ data }) => core.receive(data, false);
  await once(ws, "open");
  await adapter.dispatch({ id: 1, method: "project.open", params: { path: folder } });
  core.link.context.send = (data) => ws.send(data);
  await adapter.dispatch({ id: 2, method: "runner.connect", params: { name: "Mac", folders: [answers.get(1).result.projectId], app: "same-app" } });
}

if (process.argv[2] === "mac") {
  await mac(...process.argv.slice(3));
} else {
  const { test } = await import("node:test");
  const { coreBrain } = await import("../../../../runner/test/core-brain.ts");
  const { bundle } = await import("../build.mjs");
  const { git, plainRepo, write } = await import("./repos.mjs");

  for (const scenario of ["launch", "dispatch", "not sent", "repeat adoption"]) {
    test("pinned handoff across killed helper processes: " + scenario, async () => {
      const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-pair-"));
      const folder = plainRepo(root);
      write(folder, {
        "a.txt": "0", "b.txt": "0",
        "verify.cjs": 'const read = n => require("node:fs").readFileSync(n + ".txt", "utf8"); require("node:assert/strict").equal(read("a") + read("b"), "11");',
      });
      git(folder, "add", ".");
      git(folder, "commit", "-qm", "Require both");
      const check = (cwd) => spawnSync(process.execPath, ["verify.cjs"], { cwd, env: {} }).status;
      assert.equal(check(folder), 1);
      const brainPath = join(root, "brain.mjs");
      await bundle("test/harness-exports.ts", join(root, "adapter.mjs"));
      await bundle("../../../brain/src/core/core.ts", brainPath);
      const brain = await coreBrain(brainPath, "mac", true);
      const events = [], runner = "dev_test";
      let child;
      const start = async (prior) => {
        child = fork(new URL(import.meta.url), ["mac", root, folder, brain.url, scenario, ...(prior ? [JSON.stringify(prior)] : [])], { execArgv: [] });
        child.on("message", (one) => events.push(one));
        await brain.online();
      };
      const kill = async () => {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        assert.equal((await exited)[1], "SIGKILL");
        child = undefined;
        await brain.offline();
      };
      const seen = (piece, event) => events.filter((one) => one.piece === piece && one.event === event);
      const take = async (piece, count = 1, event = "follow") => {
        await brain.wait(piece + " " + event + " " + count, () => seen(piece, event).length >= count);
        return seen(piece, event)[count - 1];
      };
      const finish = ({ piece, path, id }) => {
        write(path, { [piece.toLowerCase() + ".txt"]: "1" });
        git(path, "commit", "-qam", "Fix " + piece);
        assert.equal(check(path), 1);
        child.send(id);
      };
      try {
        await start();
        const place = brain.get("runner", runner).folders[0].folder;
        const project = brain.change({ op: "project.create", project: { name: "App", repos: [], folders: [{ runner, folder: place, name: "app" }] } }).made;
        const agent = brain.change({ op: "agent.create", agent: { name: "Builder", instructions: "Check", tools: ["code"], project, runner } }).made;
        const plan = brain.readyPlan(project, agent);
        const current = () => brain.get("plan", plan.id);
        const pieces = () => current().pieces;
        brain.change({ op: "plan.update", plan: plan.id, expect: plan.revision, pieces: pieces().map((piece, i) => ({ ...piece, after: i === 2 ? ["B", "A"] : [] })) });
        brain.change({ op: "plan.start", plan: plan.id, expect: current().revision });
        finish(await take("A"));
        const b = await take("B");
        await brain.wait("A finished", () => pieces()[0].state === "done");
        if (scenario === "repeat adoption") {
          await kill();
          await start({ id: b.id, messageId: b.messageId, read: true });
          const go = await take("B", 2);
          assert.notEqual(go.messageId, b.messageId);
          assert.equal(go.attempts, 1);
          const from = [go.turnId];
          let adopted;
          for (let attempt = 2; attempt <= 5; attempt++) {
            await kill();
            await start({ id: go.id, messageId: go.messageId, running: true });
            adopted = await take("B", attempt + 1);
            assert.deepEqual([adopted.messageId, adopted.from, adopted.attempts], [go.messageId, from, attempt]);
            assert.ok(!from.includes(adopted.turnId));
            from.push(adopted.turnId);
          }
          assert.equal(seen("B", "send").length, 2);
          assert.equal(brain.runs(pieces()[1].thread).length, 1);
          finish(adopted);
        } else {
          finish(b);
          const absent = scenario === "not sent";
          const received = await take("C", 1, absent ? "prepared" : "send");
          if (!absent) assert.equal(received.route, scenario === "launch" ? "launch" : "message.dispatch");
          const [run] = brain.runs(pieces()[2].thread);
          const revision = git(received.path, "rev-parse", "HEAD");
          const thread = pieces()[1].thread;
          brain.change({ op: "thread.send", thread, text: "Independent later work." });
          child.send((await take("B", 2)).id);
          const b2 = brain.runs(thread).find((one) => one.id !== pieces()[1].finished);
          assert.equal((await brain.ended(b2.id)).state, "done");
          assert.equal(brain.get("run", run.id).started_at, undefined);
          await kill();
          const before = brain.heard.length;
          await start({ id: received.id, messageId: received.messageId, running: !absent });
          const hello = brain.heard.slice(before).find((one) => one.type === "runner.hello");
          const status = hello.runs.find((one) => one.run === run.id);
          assert.deepEqual([status.active, status.in_flight, status.launched], [true, "checking", undefined]);
          if (absent) {
            const refused = await brain.ended(run.id);
            assert.equal(refused.state, "failed");
            assert.equal(refused.pin_refused, true);
            assert.equal(pieces()[2].state, "blocked");
            assert.deepEqual(seen("C", "send"), []);
            return;
          }
          const adopted = await take("C");
          assert.equal(adopted.messageId, received.messageId);
          assert.equal(git(adopted.path, "rev-parse", "HEAD"), revision);
        }
        const c = await take("C");
        assert.equal(seen("C", "send").length, 1);
        assert.equal(check(c.path), 0);
        assert.deepEqual(git(c.path, "show", "-s", "--format=%P").split(" "), [pieces()[1], pieces()[0]].map((one) => brain.get("run", one.finished).checkout.head));
        child.send(c.id);
        await brain.wait("tester completed", () => pieces()[2].state === "done");
        assert.equal(brain.runs(pieces()[2].thread).length, 1);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) await kill();
        await brain.down();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
