import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fixtureFront } from "./fixture-front.ts";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { fixtureBefore, fixtureIntended, readFormHold, scoreCapturedForm, type Capture, type FormRead } from "./signed-form-evidence.ts";
import { scratchPage } from "./signed-form-page.ts";

const original = { kind: "browser", tab: "tab-1" } as const;
const sibling = { kind: "browser", tab: "tab-2" } as const;
const notes = { kind: "notes-fixture" } as const;
function capture(): Capture {
  const form = [0, 50, 450, 800, 990, 1100, 1450, 2900, 3250, 3500, 3850, 4200].map((at, i): FormRead => ({
    at, seq: i + 1, tab: original.tab,
    fields: { ...fixtureBefore, name: at >= 800 ? fixtureIntended : "" },
    nameEdits: at >= 800 ? 1 : 0, submitAttempts: 0, neighborChanged: false, focused: at < 1100 || at >= 2900,
  }));
  return {
    start: 100, end: 4000, originalTab: original.tab, form,
    foreground: [
      { at: 100, surface: original }, { at: 550, surface: original }, { at: 1020, surface: original },
      { at: 1200, surface: notes }, { at: 2000, surface: notes }, { at: 2850, surface: notes },
      { at: 3000, surface: original }, { at: 3500, surface: original }, { at: 4000, surface: original },
    ],
    input: [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000].map((at) => ({ at, kind: "beat" })),
  };
}

test("joins fresh original-tab field reads to independently sampled foreground and input", () => {
  assert.equal(scoreCapturedForm(capture()).pass, true);
});

const cases: [string, (c: Capture) => void, string][] = [
  ["stale field at departure", (c) => { c.form = c.form.filter((r) => r.at < 250 || r.at > 1020).map((r, i) => ({ ...r, seq: i + 1 })); }, "missing-evidence"],
  ["missing intermediate field bytes", (c) => { delete c.form[4]!.fields.city; }, "missing-evidence"],
  ["truncated suffix", (c) => { for (const r of c.form.slice(3)) r.fields.name = fixtureIntended.slice(0, -"blue lantern.".length); }, "intended-value"],
  ["stale Thursday after correction", (c) => { for (const r of c.form.slice(3)) r.fields.name = fixtureIntended.replace("Friday", "Thursday"); }, "intended-value"],
  ["restored neighbor", (c) => { c.form[3]!.neighborChanged = true; }, "missing-evidence"],
  ["latched neighbor", (c) => { for (const r of c.form.slice(3)) r.neighborChanged = true; }, "neighbor-changed"],
  ["missing receipt sequence", (c) => { c.form.splice(3, 1); }, "missing-evidence"],
  ["form submit despite correct text", (c) => { for (const r of c.form.slice(5)) r.submitAttempts = 1; }, "submitted"],
  ["reset submit counter", (c) => { c.form[5]!.submitAttempts = 1; }, "missing-evidence"],
  ["unreadable native foreground", (c) => { c.foreground[4]!.surface = null; }, "missing-evidence"],
  ["no Notes visit", (c) => { for (const r of c.foreground) r.surface = original; }, "missing-evidence"],
  ["same content but new tab", (c) => { c.foreground[6]!.surface = sibling; }, "original-tab"],
  ["same title but wrong form focus", (c) => { c.form[10]!.focused = false; }, "missing-evidence"],
  ["no browser return", (c) => { for (const r of c.foreground.slice(6)) r.surface = notes; }, "missing-evidence"],
  ["input gap", (c) => { c.input.splice(2, 4); }, "missing-evidence"],
  ["input tap disabled", (c) => { c.input[5]!.kind = "gap"; }, "missing-evidence"],
  ["manual input", (c) => { c.input[5]!.kind = "human"; }, "manual-input"],
  ["missing final coverage", (c) => { c.input.pop(); }, "missing-evidence"],
];
for (const [label, change, reason] of cases) {
  test("signed form source rejects " + label, () => {
    const c = capture();
    change(c);
    const result = scoreCapturedForm(c);
    assert.equal(result.pass, false);
    assert.equal(result.reason, reason);
  });
}

test("the actual fixture script latches blocked submit and a restored neighbor in its readout", async () => {
  const script = /<script nonce="test">([\s\S]+)<\/script>/.exec(scratchPage("tab-1", "test"))?.[1];
  assert.ok(script);
  const listeners = new Map<string, (e?: { preventDefault(): void }) => void>();
  const fields = Object.fromEntries(Object.entries(fixtureBefore).map(([name, value]) => [name, { value }]));
  const form = {
    elements: { namedItem: (name: string) => fields[name] },
    addEventListener: (kind: string, fn: (e?: { preventDefault(): void }) => void) => listeners.set(kind, fn),
  };
  const reads: FormRead[] = [];
  runInNewContext(script, {
    document: { querySelector: () => form, addEventListener() {}, visibilityState: "visible", hasFocus: () => true },
    window: { addEventListener() {} },
    fetch: async (path: string, req: { body: string }) => {
      assert.equal(path, "read");
      reads.push(JSON.parse(req.body));
      return { ok: true };
    },
    setInterval: () => 1,
    clearInterval() {},
  });
  await setImmediate();
  fields.email!.value = "wrong@example.com";
  listeners.get("input")!();
  fields.email!.value = fixtureBefore.email;
  fields.name!.value = fixtureIntended;
  let blocked = false;
  listeners.get("submit")!({ preventDefault: () => { blocked = true; } });
  await setImmediate();
  assert.ok(blocked);
  assert.deepEqual(reads.map((r) => r.seq), [1, 2, 3]);
  assert.deepEqual(reads.at(-1)?.fields, { ...fixtureBefore, name: fixtureIntended });
  assert.equal(reads.at(-1)?.submitAttempts, 1);
  assert.equal(reads.at(-1)?.neighborChanged, true);
});


test("hold readout requires continuous blank-field observations through the whole window", () => {
  const c = capture();
  c.foreground.forEach((r) => { r.surface = original; });
  c.form.forEach((r) => { r.fields = { ...fixtureBefore }; r.focused = true; r.nameEdits = 0; });
  assert.deepEqual(readFormHold(c), { continuous: true, noObservedEffect: true });
  c.form.at(-1)!.nameEdits = 1;
  assert.deepEqual(readFormHold(c), { continuous: true, noObservedEffect: false });
  c.form.pop();
  assert.deepEqual(readFormHold(c), { continuous: false, noObservedEffect: false });
});

test("not-mine process/window does not consult any document readout", () => {
  const rejection = () => assert.fail("read a document for an unowned window");
  const owned = { pid: 20, window: 42 };
  const noteWindow = { pid: 14, window: 70 };
  for (const native of ["not-mine",
    { kind: "browser", pid: 21, window: 42 },
    { kind: "browser", pid: 20, window: 43 },
    { kind: "note", pid: 14, window: 71 },
  ] as const) {
    assert.deepEqual(fixtureFront(native, owned, noteWindow, rejection), { kind: "other" });
  }
  assert.deepEqual(fixtureFront({ kind: "note", ...noteWindow }, owned, noteWindow, rejection), { kind: "notes-fixture" });
});

test("a personal tab in the same Safari window is not mine without a uniquely focused owned document", () => {
  const window = { pid: 20, window: 42 };
  const native = { kind: "browser" as const, ...window };
  assert.deepEqual(fixtureFront(native, window, undefined, () => [
    { tab: "owned-1", focused: false }, { tab: "owned-2", focused: false },
  ]), { kind: "other" });
  assert.deepEqual(fixtureFront(native, window, undefined, () => [
    { tab: "owned-1", focused: true }, { tab: "owned-2", focused: true },
  ]), { kind: "other" });
  assert.deepEqual(fixtureFront(native, window, undefined, () => [
    { tab: "owned-1", focused: false }, { tab: "owned-2", focused: true },
  ]), { kind: "browser", tab: "owned-2" });
});

test("fixture-front JXA reads only native identity keys, never a window title or AX payload", () => {
  const source = readFileSync(new URL("./ax.js", import.meta.url), "utf8");
  const needed = ["kCGWindowOwnerPID", "kCGWindowLayer", "kCGWindowNumber"];
  const probes: string[] = [];
  let front = { bundleIdentifier: "com.apple.Notes", processIdentifier: 11 };
  let rows = [{ kCGWindowOwnerPID: 20, kCGWindowLayer: 0, kCGWindowNumber: 99 }];
  let lists = 0;
  const wrap = {
    NSWorkspace: { sharedWorkspace: { get frontmostApplication() { return front; } } },
    CGWindowListCopyWindowInfo() {
      lists++;
      return { count: rows.length, objectAtIndex(i: number) { return { objectForKey(key: string) {
        assert.ok(needed.includes(key), "not an identity field: " + key);
        probes.push(key);
        return rows[i]![key as keyof typeof rows[number]];
      } }; } };
    },
    AXUIElementCreateApplication: () => assert.fail("read AX of an unowned app"),
    AXUIElementCopyAttributeValue: () => assert.fail("read AX content"),
  };
  const ObjC = { import() {}, bindFunction() {}, unwrap: (v: unknown) => v, castRefToObject: (v: unknown) => v };
  const runJXA = runInNewContext(source + "\nrun", { ObjC, $: wrap });
  const invoke = () => JSON.parse(runJXA(["fixture-front", JSON.stringify({
    browser: "com.apple.Safari", browserPid: 20, browserWindow: 42, notePid: 14, noteWindow: 70,
  })]));
  assert.equal(invoke(), "not-mine");
  assert.equal(lists, 0);
  front = { bundleIdentifier: "com.apple.Safari", processIdentifier: 20 };
  assert.equal(invoke(), "not-mine");
  assert.deepEqual(probes, needed);
  rows = [{ kCGWindowOwnerPID: 20, kCGWindowLayer: 0, kCGWindowNumber: 42 }];
  assert.deepEqual(invoke(), { pid: 20, window: 42, kind: "browser" });
  front = { bundleIdentifier: "com.apple.osascript", processIdentifier: 14 };
  rows = [{ kCGWindowOwnerPID: 14, kCGWindowLayer: 0, kCGWindowNumber: 70 }];
  assert.deepEqual(invoke(), { pid: 14, window: 70, kind: "note" });
});


test("hold allows setup focus changes but rejects changes inside the scored interval", () => {
  const c = capture();
  c.foreground.forEach((r) => { r.surface = original; });
  c.form.forEach((r) => {
    r.fields = { ...fixtureBefore };
    r.focused = r.at !== 0;
    r.nameEdits = 0;
  });
  assert.deepEqual(readFormHold(c), { continuous: true, noObservedEffect: true });
  c.form[4]!.focused = false;
  assert.deepEqual(readFormHold(c), { continuous: false, noObservedEffect: false });
});
