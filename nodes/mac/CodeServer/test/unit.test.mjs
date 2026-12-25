import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LineSplitter, encodeLine, probeId, truncateUtf8 } from "../src/jsonl.ts";
import { AllowedRoots } from "../src/paths.ts";
import { parseArgs } from "../src/args.ts";
import { engineEnvironment } from "../src/harness/git.ts";
import { authFrom, isUnknownThread } from "../src/t3results.ts";
import { bundledCodex, t3Environment, warmCodex } from "../src/t3server.ts";
import { Turn } from "../src/turns.ts";
import { Diagnostics } from "../src/diagnostics.ts";
import { lacksEnd, shownOf, stepOf } from "../src/core/steps.ts";

test("what a step shows has none of the secrets this computer knows, also ones that a color splits or a cut goes through", () => {
  const diagnostics = new Diagnostics(() => {});
  const secret = "ghp_abcdefghijklmnop";
  diagnostics.redact(secret);
  const hide = (text) => diagnostics.hide(text);
  const command = { id: "c", type: "command_execution", nativeItemRef: {}, status: "completed", input: "/bin/bash -lc 'echo hi'" };
  assert.equal(shownOf({ ...command, output: `a ${secret} b ghp_abcd\x1b[31mefghijklmnop` }, undefined, hide), "a [hidden] b [hidden]");
  const long = `${"x".repeat(31_990)}${secret}${"y".repeat(300_000)}\n… output truncated for transport`;
  const both = shownOf({ ...command, output: long }, { kind: "replace", text: `${"z".repeat(100)}${secret}${"z".repeat(31_990)}`, truncated: true, running: false }, hide);
  assert.doesNotMatch(both, /ghp_|mnop/);
  assert.equal(lacksEnd({ ...command, output: long }), true);
  assert.equal(lacksEnd({ ...command, output: "all" }), false);
  assert.equal(lacksEnd({ ...command, status: "running", output: "so far" }), true);
  assert.deepEqual(stepOf({ ...command, exitCode: 2, status: "failed" }, "/w", hide), { id: "c", doing: "Running echo hi", done: "Ran echo hi", command: "echo hi", ended: { ok: true, code: 2 } });
  assert.deepEqual(stepOf({ ...command, status: "interrupted" }, "/w", hide).ended, { ok: false, cut: true });
  // The title is cut at 120 characters, wherever in the secret that is.
  for (let before = 80; before < 125; before++) {
    const { doing, done, command: told } = stepOf({ ...command, input: `${"x".repeat(before)} ${secret}` }, "/w", hide);
    for (const text of [doing, done, told]) assert.doesNotMatch(text, /ghp_/);
  }
  assert.deepEqual(stepOf({ id: "f", type: "file_change", status: "completed", fileName: `/w/${secret}.txt` }, "/w", hide).files, ["[hidden].txt"]);
});

test("splits lines across chunks and keeps a trailing partial line", () => {
  const splitter = new LineSplitter(64);
  assert.deepEqual(splitter.push(Buffer.from('{"id":1}\n{"id"')), [{ kind: "line", text: '{"id":1}' }]);
  assert.deepEqual(splitter.push(Buffer.from(':2}\n')), [{ kind: "line", text: '{"id":2}' }]);
  assert.deepEqual(splitter.push(Buffer.from('{"id":3}')), []);
  assert.deepEqual(splitter.finish(), [{ kind: "line", text: '{"id":3}' }]);
});

test("refuses a line over the limit without buffering it and recovers the id", () => {
  const splitter = new LineSplitter(32);
  const long = `{"id":7,"method":"turn.start","params":{"prompt":"${"x".repeat(100)}"}}`;
  assert.deepEqual(splitter.push(Buffer.from(long.slice(0, 50))), []);
  assert.deepEqual(splitter.push(Buffer.from(long.slice(50) + '\n{"id":8}\n')), [
    { kind: "tooLong", id: 7 },
    { kind: "line", text: '{"id":8}' },
  ]);
});

test("a line of exactly the limit is accepted", () => {
  const splitter = new LineSplitter(10);
  assert.deepEqual(splitter.push(Buffer.from("0123456789\n")), [{ kind: "line", text: "0123456789" }]);
  assert.deepEqual(splitter.push(Buffer.from("01234567890\n")), [{ kind: "tooLong", id: undefined }]);
});

test("probes ids only where they are plainly visible", () => {
  assert.equal(probeId('{"method":"x","id": 42}'), 42);
  assert.equal(probeId('{"id":"42"}'), undefined);
  assert.equal(probeId("garbage"), undefined);
});

test("truncates on a character boundary", () => {
  assert.equal(truncateUtf8("aé", 2), "a");
  assert.equal(truncateUtf8("héllo", 100), "héllo");
});

test("encodeLine keeps small messages verbatim", () => {
  assert.equal(encodeLine({ event: "turn.delta", params: { text: "hi" } }), '{"event":"turn.delta","params":{"text":"hi"}}\n');
});

test("encodeLine never writes a line over the limit and marks the cut", () => {
  const line = encodeLine({ event: "turn.delta", params: { turnId: "t", text: "é".repeat(5000) } }, 1024);
  assert.ok(Buffer.byteLength(line) - 1 <= 1024);
  const message = JSON.parse(line);
  assert.equal(message.params.truncated, true);
  assert.equal(message.params.turnId, "t");
  assert.ok(message.params.text.length > 100);
});

test("allowed roots admit folders inside them and refuse everything else", () => {
  const root = mkdtempSync(join(tmpdir(), "remy-roots-"));
  try {
    const inside = join(root, "copies", "a");
    const outside = join(root, "elsewhere");
    mkdirSync(inside, { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(root, "copies", "escape"));
    const roots = new AllowedRoots([join(root, "copies")]);
    assert.ok(roots.check(inside).endsWith(join("copies", "a")));
    assert.throws(() => roots.check(outside), { code: "invalid" });
    assert.throws(() => roots.check(join(root, "copies", "escape")), { code: "invalid" });
    assert.throws(() => roots.check(join(root, "copies-sibling")), { code: "invalid" });
    assert.throws(() => roots.check("relative/path"), { code: "invalid" });
    assert.throws(() => roots.check(join(inside, "missing")), { code: "invalid" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("arguments: base dir and at least one allowed root are required", () => {
  assert.throws(() => parseArgs(["--allowed-root", "/tmp"]), /--base-dir/);
  assert.throws(() => parseArgs(["--base-dir", "/tmp"]), /--allowed-root/);
  const options = parseArgs(["--base-dir", "/b", "--allowed-root", "/r1", "--allowed-root", "/r2", "--idle-exit-seconds", "0"]);
  assert.deepEqual(options.allowedRoots, ["/r1", "/r2"]);
  assert.equal(options.idleExitSeconds, 0);
  assert.equal(parseArgs(["--base-dir", "/b", "--allowed-root", "/r"]).idleExitSeconds, 120);
});

test("T3's environment drops an inherited CODEX_HOME and carries the parent watch only for T3", () => {
  const parent = { PATH: "/usr/bin", HOME: "/fixture/x", CODEX_HOME: "/fixture/x/.codex", REMY_CODEX_HOME: "/fixture/x/managed" };
  const env = t3Environment(parent);
  assert.equal("CODEX_HOME" in env, false);
  assert.equal(env.REMY_CODEX_HOME, "/fixture/x/managed");
  assert.equal(env.REMY_EXIT_ON_STDIN_CLOSE, "1");
  assert.equal(env.PATH, "/usr/bin");
  assert.deepEqual(parent, { PATH: "/usr/bin", HOME: "/fixture/x", CODEX_HOME: "/fixture/x/.codex", REMY_CODEX_HOME: "/fixture/x/managed" });
  assert.equal(t3Environment({ REMY_EXIT_ON_STDIN_CLOSE: "0" }).REMY_EXIT_ON_STDIN_CLOSE, "1");
});

test("the pinned Codex staged beside the shipped helper goes first on T3's PATH, found through the app's symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "remy-codex-"));
  try {
    const server = join(root, "Resources", "CodeServer");
    mkdirSync(join(server, "codex", "bin"), { recursive: true });
    writeFileSync(join(server, "remy-code-server"), "");
    mkdirSync(join(root, "MacOS"));
    symlinkSync("../Resources/CodeServer/remy-code-server", join(root, "MacOS", "remy-code-server"));
    assert.equal(bundledCodex(join(root, "MacOS", "remy-code-server")), undefined, "no codex binary yet");
    writeFileSync(join(server, "codex", "bin", "codex"), "");
    assert.equal(bundledCodex(join(root, "MacOS", "remy-code-server")), undefined, "T3 would pass over one it can't run, for another on PATH");
    chmodSync(join(server, "codex", "bin", "codex"), 0o755);
    const bin = bundledCodex(join(root, "MacOS", "remy-code-server"));
    assert.equal(bin, join(realpathSync(server), "codex", "bin"));
    assert.equal(t3Environment({ PATH: "/usr/bin:/bin" }, bin).PATH, `${bin}:/usr/bin:/bin`);
    assert.equal(t3Environment({}, bin).PATH, bin);
    assert.equal(bundledCodex(join(root, "missing")), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the bundled Codex runs once before T3 probes it, in a scratch home, and a slow or failing run never blocks the start", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remy-warm-")));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const record = join(root, "record");
    const slowMarker = join(root, "slow");
    const started = join(root, "started");
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nprintf '%s\\n' "$HOME" > "${started}"\n[ -f "${slowMarker}" ] && sleep 30\nprintf '%s\\n' "$*" "$HOME" "$CODEX_HOME" "$PATH" > "${record}"\nmkdir -p "$HOME/.codex/tmp"\necho codex-cli 0.166.0\n`);
    chmodSync(join(bin, "codex"), 0o755);
    const begun = Date.now();
    await warmCodex(bin);
    const [args, home, codexHome, path] = readFileSync(record, "utf8").trim().split("\n");
    assert.equal(args, "--version");
    assert.match(home, /remy-codex-warm-/, "a scratch home, never the person's, so their Codex home is untouched");
    assert.equal(codexHome, home);
    assert.equal(path, "/usr/bin:/bin:/usr/sbin:/sbin");
    assert.equal(existsSync(home), false, "the scratch home is removed");
    assert.ok(Date.now() - begun < 5_000);
    rmSync(record);
    writeFileSync(slowMarker, "");
    const slow = Date.now();
    await warmCodex(bin, 300);
    assert.ok(Date.now() - slow < 5_000, "a run past its window is abandoned, not awaited");
    assert.equal(existsSync(record), false, "the slow run was killed before it finished");
    const slowHome = readFileSync(started, "utf8").trim();
    assert.match(slowHome, /remy-codex-warm-/);
    assert.equal(existsSync(slowHome), false, "the scratch home is removed after a killed run too");
    await warmCodex(join(root, "missing"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex that T3 cannot find to run reads unavailable, never signed out", () => {
  const codex = (installed, status, extra = {}) => [{ instanceId: "codex", enabled: true, installed, auth: { status, ...extra } }];
  assert.deepEqual(authFrom(codex(false, "unauthenticated")), { state: "unavailable" });
  assert.deepEqual(authFrom(codex(true, "unauthenticated")), { state: "signedOut" });
  assert.deepEqual(authFrom(codex(true, "authenticated", { email: "fixture@example.invalid" })), { state: "connected", account: "fixture@example.invalid" });
  assert.deepEqual(authFrom([{ ...codex(true, "authenticated")[0], enabled: false }]), { state: "unavailable" });
  assert.deepEqual(authFrom([]), { state: "unavailable" });
});

test("only T3's thread-not-found reply counts as an unknown thread for Forget", () => {
  const threadId = "00000000-0000-4000-8000-000000000000";
  const notFound = `No orchestration projection exists for thread ${threadId}.`;
  const reply = (fields) => ({ _tag: "OrchestrationV2DispatchCommandError", commandType: "thread.delete", ...fields });
  assert.equal(isUnknownThread(reply({ message: notFound, detail: notFound }), threadId), true);
  assert.equal(isUnknownThread(reply({ message: notFound }), threadId), true);
  assert.equal(isUnknownThread(reply({ message: "Failed to dispatch orchestration V2 command" }), threadId), false);
  assert.equal(isUnknownThread(reply({ message: `Failed to read orchestration projection for thread ${threadId}.` }), threadId), false);
  assert.equal(isUnknownThread(reply({ message: notFound.replace(threadId, "00000000-0000-4000-8000-000000000001") }), threadId), false);
  assert.equal(isUnknownThread(new Error("socket closed"), threadId), false);
  assert.equal(isUnknownThread(undefined, threadId), false);
});

test("a Read-only turn declines each non-question request once, across replays and status updates, and still asks its questions", () => {
  const run = { id: "run-1", userMessageId: "message-1", status: "running", ordinal: 1 };
  const projection = (status) => ({
    runs: [run],
    turnItems: [
      { type: "approval_request", id: "item-1", runId: run.id, requestId: "request-command", requestKind: "command", prompt: "touch x" },
      { type: "user_input_request", id: "item-2", runId: run.id, requestId: "request-question", questions: [{ question: "Which file?" }] },
    ],
    runtimeRequests: [
      { id: "request-command", kind: "command", status },
      { id: "request-question", kind: "user_input", status: "pending" },
    ],
    messages: [],
    checkpoints: [],
  });
  const session = (readOnly) => {
    const events = [];
    const declined = [];
    let counter = 0;
    const turn = new Turn({
      turnId: "turn-1",
      threadId: "thread-1",
      messageId: run.userMessageId,
      cwd: "/w",
      emit: (event, params) => events.push({ event, ...params }),
      nextApprovalId: () => `approval-${++counter}`,
      readOnly,
      decline: (requestId) => declined.push(requestId),
    });
    turn.applySnapshot(projection("pending"));
    turn.applySnapshot(projection("pending"));
    turn.applyEvent({ type: "runtime-request.updated", runId: run.id, payload: { id: "request-command", kind: "command", status: "pending" } });
    turn.applyEvent({ type: "runtime-request.updated", runId: run.id, payload: { id: "request-command", kind: "command", status: "resolved" } });
    turn.applySnapshot(projection("resolved"));
    return { turn, events, declined };
  };

  const readOnly = session(true);
  assert.deepEqual(readOnly.declined, ["request-command"]);
  assert.deepEqual(
    readOnly.events.map(({ event, kind }) => [event, kind]),
    [["turn.approval", "question"]],
  );
  assert.equal(readOnly.events[0].reason, "Which file?");
  assert.equal(readOnly.turn.pendingApprovals, 1);

  const edit = session(false);
  assert.deepEqual(edit.declined, []);
  assert.deepEqual(
    edit.events.map(({ event, kind }) => [event, kind]),
    [["turn.approval", "command"], ["turn.approval", "question"], ["turn.resolved", undefined]],
  );
});

test("a finished message that differs from what was streamed is corrected, each under its own id", () => {
  const run = { id: "run-1", ordinal: 1, userMessageId: "message-1", status: "running" };
  const events = [];
  const turn = new Turn({
    turnId: "turn-1", threadId: "thread-1", messageId: run.userMessageId, cwd: "/w",
    emit: (event, { turnId: _, id, text }) => events.push([event.slice("turn.".length), id, text]),
    nextApprovalId: () => "", readOnly: true, decline: () => {},
  });
  turn.applySnapshot({ runs: [run], turnItems: [], runtimeRequests: [], messages: [] });
  const item = (name, text, streaming, more) => turn.applyEvent({ type: "turn-item.updated", payload: { type: "assistant_message", id: `item-${name}`, runId: run.id, messageId: name, text, streaming, ...more } });
  const message = (name, text, streaming) => turn.applyEvent({ type: "message.updated", payload: { id: name, role: "assistant", runId: run.id, text, streaming } });
  item("draft", "The value is", true);
  item("draft", "The value is 12", true);
  message("draft", "The value", true);
  item("answer", "The value is 42.", false);
  message("answer", "The value is 42.", false);
  item("answer", "", false, { textOmitted: true });
  item("draft", "", false);
  message("late", "Only as a message", false);
  assert.deepEqual(events, [
    ["delta", "item-draft", "The value is"],
    ["delta", "item-draft", " 12"],
    ["delta", "item-answer", "The value is 42."],
    ["correction", "item-draft", ""],
    ["delta", "late", "Only as a message"],
  ]);
});

test("T3 and Codex find the helper's Git first, whatever was in its place, or don't start", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remy-git-")));
  try {
    const bin = join(root, "bin");
    const found = (env) => spawnSync("/bin/sh", ["-c", "command -v git && git --version && git status"], { cwd: root, env, encoding: "utf8" });
    const his = join(root, "it's his git");
    writeFileSync(his, "#!/bin/sh\necho his \"$@\"\n", { mode: 0o755 });
    mkdirSync(bin);
    for (const before of [
      () => {},
      () => writeFileSync(join(bin, "git"), "old", { mode: 0o600 }),
      () => symlinkSync(his, join(bin, "git")),
      () => writeFileSync(join(bin, "git.new"), "left over", { mode: 0o400 }),
    ]) {
      rmSync(join(bin, "git"), { force: true });
      before();
      const env = engineEnvironment(bin, "/usr/bin:/bin", his);
      assert.equal(env.REMY_AGENT_PATH, "/usr/bin:/bin");
      const { stdout, status } = found(env);
      assert.equal(stdout, `${join(bin, "git")}\nhis --version\n`);
      assert.equal(status, 128);
    }
    assert.match(readFileSync(his, "utf8"), /echo his/);
    assert.equal(spawnSync(join(bin, "git"), ["--version"]).status, 0);
    engineEnvironment(bin, "/usr/bin:/bin", undefined);
    assert.equal(spawnSync(join(bin, "git"), ["--version"]).status, 127);
    assert.throws(() => engineEnvironment(join(root, "a:b"), "/usr/bin:/bin", his), /another Git/);

    const env = engineEnvironment(bin, "/usr/bin:/bin", his);
    const tools = join(root, "tools");
    mkdirSync(tools);
    assert.equal(found(t3Environment(env, tools)).stdout.split("\n")[0], join(bin, "git"));
    for (const split of [`${root}/odd:${tools}`, `${tools}:relative`, `${tools}:`]) assert.throws(() => t3Environment(env, split), /colon/);
    writeFileSync(join(tools, "git"), "#!/bin/sh\n", { mode: 0o755 });
    assert.throws(() => t3Environment(env, tools), /another Git/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
