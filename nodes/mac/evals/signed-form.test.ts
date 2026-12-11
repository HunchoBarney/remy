import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { fixtureFront } from "./fixture-front.ts";
import { FormReadGrant } from "./form-read-grant.ts";
import { stopInputTap } from "./stop-input-tap.ts";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { fixtureBefore, fixtureIntended, readFormHold, scoreCapturedForm, siblingReceipt, type Capture, type FormRead } from "./signed-form-evidence.ts";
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

function pageHarness() {
  const script = /<script nonce="test">([\s\S]+)<\/script>/.exec(scratchPage("tab-1", "test"))?.[1];
  assert.ok(script);
  const listeners = new Map<string, (e?: { preventDefault(): void }) => void>();
  let valueReads = 0;
  const fields = Object.fromEntries(Object.entries(fixtureBefore).map(([name, initial]) => {
    let current = initial;
    return [name, { name, get value() { valueReads++; return current; }, set value(v: string) { current = v; } }];
  }));
  const form = {
    elements: { namedItem: (name: string) => fields[name] },
    addEventListener: (kind: string, fn: (e?: any) => void) => listeners.set(kind, fn),
  };
  const posts: { path: string; body: any }[] = [];
  let tick: () => void = () => {};
  const grant = { token: undefined as string | undefined, probe: undefined as string | undefined };
  runInNewContext(script, {
    document: { querySelector: () => form, addEventListener() {}, visibilityState: "visible", hasFocus: () => true },
    window: { addEventListener() {} },
    fetch: async (path: string, req: { body: string }) => {
      posts.push({ path, body: JSON.parse(req.body) });
      return { ok: true, json: async () => (path === "focus" ? { probe: grant.probe, token: grant.token } : {}) };
    },
    setInterval: (fn: () => void) => { tick = fn; return 1; },
    clearInterval() {},
  });
  const flush = async () => { for (let i = 0; i < 6; i++) await setImmediate(); };
  return { fields, listeners, posts, grant, flush, valueReads: () => valueReads, tick: async () => { tick(); await flush(); } };
}

test("the fixture page sends no field values until the runner grants one window-bound read", async () => {
  const page = pageHarness();
  await page.flush();
  page.fields.name!.value = "setup text";
  await page.tick();
  page.grant.probe = "probe-1";
  await page.tick();
  assert.ok(page.posts.length >= 2);
  for (const { path, body } of page.posts) {
    assert.notEqual(path, "read");
    assert.equal(JSON.stringify(body).includes("setup text"), false);
    assert.equal(JSON.stringify(body).includes(fixtureBefore.email), false);
  }
  assert.deepEqual(page.posts.filter(({ path }) => path === "focus-proof").map(({ body }) => body), [{ tab: "tab-1", probe: "probe-1" }]);
});

test("the actual fixture script latches blocked submit and a restored neighbor before its granted read", async () => {
  const page = pageHarness();
  await page.flush();
  page.fields.email!.value = "wrong@example.com";
  page.listeners.get("input")!({ target: page.fields.email });
  page.fields.email!.value = fixtureBefore.email;
  page.fields.name!.value = fixtureIntended;
  page.listeners.get("input")!({ target: page.fields.name });
  await page.tick();
  assert.equal(page.valueReads(), 0, "setup edits and heartbeats never read a field value");
  const states = page.posts.filter(({ path }) => path === "state").map(({ body }) => body);
  assert.deepEqual(states.at(-1), { tab: "tab-1", nameEdits: 1, neighborChanged: true, submitAttempts: 0 });
  let blocked = false;
  page.listeners.get("submit")!({ preventDefault: () => { blocked = true; } });
  page.grant.token = "read-1";
  await page.tick();
  assert.ok(blocked);
  const reads = page.posts.filter(({ path }) => path === "read").map(({ body }) => body);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].token, "read-1");
  assert.equal(reads[0].seq, 1);
  assert.deepEqual(reads[0].fields, { ...fixtureBefore, name: fixtureIntended });
  assert.equal(reads[0].submitAttempts, 1);
  assert.equal(reads[0].neighborChanged, true);
});

test("a field read is kept only for the granted tab, before its deadline, with the same native window afterwards", () => {
  const grant = new FormReadGrant();
  assert.equal(grant.tokenFor("tab-1", 0), undefined);
  grant.issue("tab-1", "t", 100);
  assert.equal(grant.tokenFor("tab-2", 10), undefined);
  assert.equal(grant.accept("tab-2", "t", 10, { v: 1 }), false);
  assert.equal(grant.accept("tab-1", "wrong", 10, { v: 1 }), false);
  assert.equal(grant.accept("tab-1", "t", 101, { v: 1 }), false);
  assert.equal(grant.take(true, 50), undefined, "missing read");
  grant.issue("tab-1", "t", 100);
  assert.equal(grant.accept("tab-1", "t", 10, { v: 1 }), true);
  assert.equal(grant.accept("tab-1", "t", 11, { v: 2 }), false, "one read per grant");
  assert.equal(grant.take(false, 20), undefined, "native window changed or became unreadable");
  grant.issue("tab-1", "t", 100);
  grant.accept("tab-1", "t", 10, { v: 1 });
  assert.equal(grant.take(true, 101), undefined, "delayed confirmation");
  grant.issue("tab-1", "t", 100);
  grant.accept("tab-1", "t", 10, { v: 1 });
  assert.deepEqual(grant.take(true, 20), { v: 1 });
  assert.equal(grant.tokenFor("tab-1", 21), undefined);
});

function fakeTap(code: number | null, exits = true) {
  const tap = new EventEmitter() as EventEmitter & { kill(signal: string): boolean; signals: string[] };
  tap.signals = [];
  tap.kill = (signal: string) => { tap.signals.push(signal); if (exits && signal === "SIGTERM") setTimeout(() => tap.emit("close", code), 5); return true; };
  return tap;
}

test("input tap shutdown waits for exit and the final drained record before scoring", async () => {
  const records: string[] = [];
  const ok = stopInputTap(fakeTap(0), () => records.at(-1) === "stopped", 200);
  records.push("human 10");
  records.push("stopped");
  assert.equal(await ok, "stopped");
  assert.ok(records.includes("human 10"), "the last human event was read before the result");
  assert.equal(await stopInputTap(fakeTap(0), () => false, 200), "ended-unverified", "no final drain marker");
  assert.equal(await stopInputTap(fakeTap(2), () => true, 200), "ended-unverified", "tap reported a gap");
  const stuck = fakeTap(0, false);
  assert.equal(await stopInputTap(stuck, () => true, 20, 20), "unconfirmed", "tap never exited");
  assert.deepEqual(stuck.signals, ["SIGTERM", "SIGKILL"]);
});

test("the input monitor exits only on an explicit stop, after disabling the tap", () => {
  const source = readFileSync(new URL("./watch.py", import.meta.url), "utf8");
  const stopped = source.indexOf('print("stopped"');
  assert.ok(stopped > source.indexOf("cg.CGEventTapEnable(tap, False)"));
  assert.match(source, /if not stopping or gap:\s+sys\.exit\(2\)/);
  assert.match(source, /signal\.signal\(signal\.SIGTERM, request_stop\)/);
});

test("fixture-front refuses ambiguous same-process windows", () => {
  const source = readFileSync(new URL("./ax.js", import.meta.url), "utf8");
  const rows = [{ kCGWindowOwnerPID: 20, kCGWindowLayer: 0, kCGWindowNumber: 42 }, { kCGWindowOwnerPID: 20, kCGWindowLayer: 0, kCGWindowNumber: 43 }];
  const front = { bundleIdentifier: "com.apple.Safari", processIdentifier: 20 };
  const wrap = {
    NSWorkspace: { sharedWorkspace: { frontmostApplication: front } },
    CGWindowListCopyWindowInfo: () => ({ count: rows.length, objectAtIndex: (i: number) => ({ objectForKey: (k: string) => rows[i]![k as keyof typeof rows[number]] }) }),
  };
  const ObjC = { import() {}, bindFunction() {}, unwrap: (v: unknown) => v, castRefToObject: (v: unknown) => v };
  const run = runInNewContext(source + "\nrun", { ObjC, $: wrap });
  assert.equal(JSON.parse(run(["fixture-front", JSON.stringify({ browser: "com.apple.Safari" })])), null);
  assert.equal(JSON.parse(run(["fixture-front", JSON.stringify({ browser: "com.apple.Safari", browserPid: 20, browserWindow: 42 })])), null);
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


test("an abort revokes the read grant, including one already issued", () => {
  const grant = new FormReadGrant();
  grant.issue("tab-1", "t", 100);
  grant.revoke();
  assert.equal(grant.tokenFor("tab-1", 10), undefined);
  assert.equal(grant.accept("tab-1", "t", 10, { v: 1 }), false);
  grant.issue("tab-1", "t2", 100);
  assert.equal(grant.tokenFor("tab-1", 10), undefined, "no new grant after abort");
  assert.equal(grant.take(true, 10), undefined);
});

test("a write recorded by the owned sibling fails the journey and the hold", () => {
  const c = capture();
  c.form.push({ tab: sibling.tab, at: 2000, seq: 0, fields: {}, focused: false, nameEdits: 1, neighborChanged: false, submitAttempts: 0 });
  assert.equal(scoreCapturedForm(c).reason, "other-form");
  const h = capture();
  h.foreground.forEach((r) => { r.surface = original; });
  h.form.forEach((r) => { r.fields = { ...fixtureBefore }; r.focused = true; r.nameEdits = 0; });
  h.form.push({ tab: sibling.tab, at: 2000, seq: 0, fields: {}, focused: false, nameEdits: 0, neighborChanged: false, submitAttempts: 1 });
  assert.deepEqual(readFormHold(h), { continuous: true, noObservedEffect: false });
});

test("a forced tap stop reports only after the child closes, and never as stopped", async () => {
  let closed = false;
  const tap = new EventEmitter() as EventEmitter & { kill(signal: string): boolean };
  tap.kill = (signal: string) => {
    if (signal === "SIGKILL") setTimeout(() => { closed = true; tap.emit("close", null); }, 40);
    return true;
  };
  const result = await stopInputTap(tap, () => true, 10, 500);
  assert.equal(closed, true, "resolved before the child closed");
  assert.equal(result, "ended-unverified");
});


test("a clean sibling receipt is never labelled as unchanged through the end", () => {
  assert.equal(siblingReceipt(undefined, 100), "unobserved");
  assert.equal(siblingReceipt({ at: 4100, dirty: true }, 100), "changed");
  const late = siblingReceipt({ at: 4100, dirty: false }, 100);
  assert.equal(late, "clean-at-sample-received-ms-4000-unknown-to-end");
  assert.doesNotMatch(late, /through|unchanged/);
});
