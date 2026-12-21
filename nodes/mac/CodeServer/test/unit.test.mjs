import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LineSplitter, encodeLine, probeId, truncateUtf8 } from "../src/jsonl.ts";
import { AllowedRoots } from "../src/paths.ts";
import { parseArgs } from "../src/args.ts";
import { t3Environment } from "../src/t3server.ts";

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
