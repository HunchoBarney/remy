import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopTurn, LIVE_DESKTOP, desktopRequest, visualChange, visualRequest } from "../src/live-desktop.ts";
import { REQUEST_RECEIPTS_CAPABILITY, REQUEST_RECEIPTS_PIPELINE_CAPABILITY } from "../src/request-receipts.ts";
import { stripReserved } from "../src/untrusted.ts";
import { computer, laboratory, say, verdict } from "./live-session-fixture.ts";

const red = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATUlEQVR4nO3PQQkAMAzAwGqqf1kTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBY9dwffAl0daIcwAAAAASUVORK5CYII=";
const blue = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATklEQVR4nO3PUQkAIBTAwNfKusYxliH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ATrs+LXOTih3AAAAAElFTkSuQmCC";
const green = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAATUlEQVR4nO3PwQkAIBDAsHu7pSs7kUP4CEKhA6Szzv664YIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACx674L7oiH0gYREAAAAASUVORK5CYII=";
const frame = (sequence: number) => ({ sequence, ticket: randomUUID(), age_ms: 8, pid: 201, window_id: 301, width: 64, height: 32 });
const click = { type: "click", button: "left", x: 15, y: 12 };
const hello = { type: "hello", device: "mac", time_zone: "UTC", screen: true, runs: true, tools: [], capabilities: [LIVE_DESKTOP] };
const receipt = [REQUEST_RECEIPTS_CAPABILITY, REQUEST_RECEIPTS_PIPELINE_CAPABILITY];
const isJudge = (body: any) => body.text?.format?.name === "remy_check";
const goal = "Select the blue tile in this window.";

test("only a final local request enables a screen session; model args cannot choose a ticket", () => {
  assert.equal(desktopRequest({ via: "voice", live_desktop: true }), undefined);
  assert.equal(desktopRequest({ via: "typed" }), undefined);
  assert.equal(desktopRequest({ via: "typed", live_desktop: true, early_app: "x\nunsupported" })?.earlyApp, undefined);
  assert.equal(visualRequest("What did I ask you last time?"), false);
  assert.equal(visualRequest("Change this document"), true);
  assert.equal(visualChange("Switch to Notes and select the title."), true);
  assert.equal(visualChange("How do I select the title?"), false);
  assert.deepEqual(stripReserved({ live_desktop: true, frame_ticket: "borrowed", args: { known_ticket: "x", wait_for_change: true, color: "blue" } }), { args: { color: "blue" } });
});

test("frame cache refuses ambiguous evidence, wrong targets, old tickets, late images and replay", () => {
  const desktop = new DesktopTurn({});
  const first = frame(1);
  const before = desktop.accept({ ok: true, image: red, frame: first }, true)!;
  assert.ok(before);
  for (const invalid of [
    { pid: first.pid + 10 }, { window_id: first.window_id + 10 }, { height: 4 }, { age_ms: 601 }, { age_ms: -1 },
    { ticket: first.ticket }, { sequence: 0 }, { ticket: "not-a-ticket" }, { after: randomUUID() },
  ]) {
    assert.equal(desktop.accept({ ok: true, image: blue, frame: { ...frame(2), after: first.ticket, ...invalid } }, false, before), undefined);
  }
  for (const extra of [{ unsure: true }, { ok: false }, { consent: "Continue?" }, { image: undefined }, { busy: { run: "other", app: "Fixture" } }]) {
    assert.equal(desktop.accept({ ok: true, image: blue, frame: { ...frame(2), after: first.ticket }, ...extra }, false, before), undefined);
  }
  const view = desktop.accept({ ok: true, frame: { ...frame(2), unchanged: first.ticket } }, true, before);
  assert.equal(view?.image, red);
  assert.notEqual(view?.ticket, before.ticket);
  assert.equal(desktop.accept({ ok: true, frame: { ...frame(3), unchanged: first.ticket } }, true, view), undefined);
  assert.equal(desktop.accept({ ok: true, frame: { ...frame(3), ticket: first.ticket }, image: blue }, true, view), undefined);
  assert.equal(desktop.accept({ ok: true, frame: { ...frame(3), width: 128 }, image: red }, true, view), undefined);
  assert.equal(desktop.accept({ ok: true, frame: { ...frame(3), unchanged: view!.ticket }, image: blue }, true, view), undefined);
});

for (const [kind, screen, runs, offered] of [
  ["mac", true, true, true], ["mac", false, true, true], ["mac", true, false, true], ["mac", true, true, false],
  ["windows", true, true, true], ["ios", true, true, true],
] as const) {
  test(`negotiation: ${kind}, screen=${screen}, runs=${runs}, offered=${offered}`, async () => {
    const lab = laboratory(() => say("No action."));
    const ws = await lab.connect();
    await ws.receive({ ...hello, device: { kind, name: "Fixture" }, screen, runs, capabilities: offered ? [LIVE_DESKTOP] : [] });
    const enabled = kind === "mac" && screen && runs && offered;
    assert.equal(ws.last("features")?.types.includes(LIVE_DESKTOP), enabled);
    if (!enabled) {
      await ws.request("request-1", goal, { live_desktop: true, early_app: "Fixture" });
      await lab.drain();
      assert.equal(ws.last("call"), undefined);
      assert.doesNotMatch(JSON.stringify(lab.bodies), /already brought this running app/);
    }
  });
}

for (const mode of ["good", "batch", "stale", "wrong", "unchanged", "other-window", "consent", "stopped", "legacy"] as const) {
  test(`production Home and Runner: ${mode}`, { timeout: 6000 }, async () => {
    const decisions: any[] = [];
    let judges = 0;
    const lab = laboratory((body) => {
      if (isJudge(body)) {
        judges++;
        return verdict(mode !== "wrong");
      }
      decisions.push(body);
      if (mode === "legacy") return say("What would you like to see?");
      if (decisions.length === 1) return computer(mode === "batch" ? [click, { ...click, x: 30 }] : click);
      if (decisions.length === 2 && mode === "stale") return computer({ ...click, x: 40 });
      return say("Selected.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    let previous: string | undefined;
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      const action = packet.args.action;
      const result: any = { type: "result", id: packet.id, ok: true, image: blue, frame: frame(calls.length) };
      if (action?.type === "click") {
        if (mode === "stopped") return void ws.receive({ type: "stop", run: "run" });
        if (mode === "consent") return void ws.receive({ type: "result", id: packet.id, ok: false, consent: "Allow this change?", consent_token: "fixture" });
        if (mode === "stale" && calls.length === 2) Object.assign(result, { ok: false, result_code: "stale_view", image: red });
        else {
          result.frame.after = previous;
          result.image = mode === "wrong" ? red : green;
          if (mode === "other-window") result.frame.window_id++;
          if (mode === "unchanged") {
            delete result.image;
            result.frame.unchanged = previous;
          }
        }
      }
      previous = result.frame.ticket;
      queueMicrotask(() => void ws.receive(result));
    };
    await ws.request("run", goal, mode === "legacy" ? {} : { live_desktop: true, early_app: "Fixture" });
    await lab.drain();
    if (mode === "legacy") {
      assert.equal(calls.length, 0);
      assert.doesNotMatch(JSON.stringify(decisions), /data:image/);
      return;
    }
    assert.equal(calls[0]?.args.action.type, "screenshot");
    assert.ok(calls[0].args.live_desktop);
    assert.ok(JSON.stringify(decisions[0].input).includes(blue));
    assert.ok(calls[1]?.args.frame_ticket);
    assert.equal(calls.filter((c) => c.args.action.type === "click").length, mode === "stale" ? 2 : 1);
    assert.equal(JSON.stringify(Array.from(lab.stored)).includes("iVBOR"), false);
    if (mode === "stopped") {
      assert.equal(ws.last("cancel")?.id, calls[1].id);
      assert.equal(judges, 0);
      return;
    }
    if (mode === "consent") {
      assert.equal(ws.last("reply")?.state, "confirm");
      assert.equal(judges, 0);
      return;
    }
    if (mode === "stale") {
      assert.notEqual(calls[1].args.frame_ticket, calls[2].args.frame_ticket);
      assert.match(JSON.stringify(decisions[1]), /view changed before dispatch/);
    }
    if (mode === "batch") assert.match(JSON.stringify(decisions[1]), /rest of the batch was withheld/);
    const passed = ["good", "stale", "batch"].includes(mode);
    assert.equal(ws.last("reply")?.state, passed ? "done" : "error");
    assert.equal(judges, passed || mode === "wrong" ? 1 : 0);
    if (passed) {
      assert.equal(calls.length, mode === "stale" ? 3 : 2);
      assert.ok(JSON.stringify(lab.bodies.at(-1)?.input).includes(green));
    }
  });
}

for (const timing of ["no input", "first look unchanged", "loading", "reverted", "expired", "malformed verdict"] as const) {
  test(`a claim isn't a verified result: ${timing}`, { timeout: 5000 }, async () => {
    const lab = laboratory((body) => {
      if (isJudge(body)) {
        if (timing === "malformed verdict") return say('{"achieved":true}');
        return verdict(JSON.stringify(body.input).includes(green));
      }
      if (lab.bodies.length === 1 && timing !== "no input") return computer(click);
      if (lab.bodies.length === 2 && timing === "reverted") return computer({ type: "screenshot" });
      return say("Selected.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const first = frame(1);
    const calls: any[] = [];
    ws.outgoing = (c) => {
      if (c.type !== "call") return;
      calls.push(c);
      const result: any = { type: "result", id: c.id, ok: true };
      if (calls.length === 1) Object.assign(result, { frame: first, image: blue });
      else {
        result.frame = { ...frame(calls.length), after: first.ticket };
        if (calls.length === 2 && (timing === "first look unchanged" || timing === "expired")) result.frame.unchanged = first.ticket;
        else if (calls.length === 2 && timing === "loading") result.image = red;
        else if (timing === "reverted" && calls.length > 2) result.image = blue;
        else result.image = green;
        if (timing === "expired" && calls.length > 2) result.frame.after = randomUUID();
      }
      queueMicrotask(() => void ws.receive(result));
    };
    await ws.request("run", goal, { live_desktop: true });
    await lab.drain();
    const judges = lab.bodies.filter(isJudge);
    const good = timing === "first look unchanged" || timing === "loading";
    assert.equal(ws.last("reply")?.state, good ? "done" : "error");
    assert.equal(calls.filter((c) => c.args.action.type === "click").length, timing === "no input" ? 0 : 1);
    if (good) {
      assert.equal(judges.length, timing === "loading" ? 2 : 1);
      assert.equal(calls.at(-1).args.wait_for_change, true);
      const evidence = JSON.stringify(judges.at(-1)?.input);
      assert.ok(evidence.indexOf(blue) >= 0 && evidence.indexOf(green) > evidence.indexOf(blue));
    } else if (timing !== "malformed verdict") assert.equal(judges.length, 0);
  });
}

test("a wait between inputs cannot bypass a new decision or send duplicate screenshots", { timeout: 5000 }, async () => {
  const lab = laboratory((body) => {
    if (isJudge(body)) return verdict(true);
    if (lab.bodies.length === 1) return computer([click, { type: "wait" }, { ...click, x: 30 }]);
    return say("Selected.");
  });
  const ws = await lab.connect();
  await ws.receive(hello);
  const first = frame(1), changed = { ...frame(2), after: first.ticket };
  const calls: any[] = [];
  ws.outgoing = (packet) => {
    if (packet.type !== "call") return;
    calls.push(packet);
    const answer = calls.length === 1 ? { frame: first, image: blue } : calls.length === 2 ? { frame: changed, image: green }
      : { frame: { ...frame(calls.length), after: first.ticket, unchanged: changed.ticket } };
    queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, ...answer }));
  };
  await ws.request("wait", goal, { live_desktop: true });
  await lab.drain();
  assert.deepEqual(calls.map((c) => c.args.action.type), ["screenshot", "click", "screenshot"]);
  assert.equal(calls[2].args.wait_for_change, true);
  assert.equal(calls[2].args.known_ticket, changed.ticket);
  assert.equal(JSON.stringify(lab.bodies[1].input).split(green).length, 2);
  assert.equal(ws.last("reply")?.state, "done");
});

test("a corrected in-flight change requires a new inspection, never the old view or authority", { timeout: 5000 }, async () => {
  const pending = Promise.withResolvers<void>();
  const lab = laboratory((body) => {
    if (isJudge(body)) return verdict(true);
    if (lab.bodies.length === 1 || lab.bodies.length === 2) return computer(click);
    return say("Selected.");
  });
  const ws = await lab.connect();
  await ws.receive(hello);
  const calls: any[] = [];
  let current: string;
  ws.outgoing = (c) => {
    if (c.type !== "call") return;
    calls.push(c);
    if (c.run === "first" && c.args.action.type === "click") return pending.resolve();
    const view = frame(c.run === "first" || c.args.action.type === "screenshot" ? 1 : 2);
    const after = c.args.action.type === "click" ? { after: current } : {};
    current = view.ticket;
    queueMicrotask(() => void ws.receive({
      type: "result", id: c.id, ok: true, image: c.run === "first" ? blue : after.after ? green : red,
      frame: { ...view, ...after },
    }));
  };
  await ws.request("first", goal, { live_desktop: true });
  await pending.promise;
  await ws.receive({ type: "stop", run: "first" });
  await lab.drain();
  assert.equal(ws.last("cancel")?.id, calls[1].id);
  await ws.request("second", "Actually use violet.", { revises: "first", live_desktop: true });
  await lab.drain();
  assert.deepEqual(calls.map((c) => c.args.action.type), ["screenshot", "click", "screenshot", "click"]);
  assert.equal(calls[2].args.known_ticket, undefined);
  assert.equal(calls[3].args.approval, undefined);
  assert.notEqual(calls[3].args.frame_ticket, calls[1].args.frame_ticket);
  assert.ok(JSON.stringify(lab.bodies[1].input).includes(red));
  assert.ok(!JSON.stringify(lab.bodies[1].input).includes(blue));
  assert.ok(JSON.stringify(lab.bodies.at(-1)?.input).includes(goal));
  assert.equal(ws.last("reply")?.state, "done");
});

for (const variant of ["mac", "windows", "receipt", "wrong id", "another socket", "unregistered", "run id", "expired", "typed", "intervening"] as const) {
  test(`a correction carries only the interrupted local voice goal: ${variant}`, { timeout: 6000 }, async (t) => {
    const started = Promise.withResolvers<void>();
    const lab = laboratory(async (_body, signal) => {
      if (lab.bodies.length === 1) {
        started.resolve();
        await delay(3000, undefined, { signal });
      }
      return say("Which of the two should I use?");
    });
    const ws = await lab.connect();
    const keyed = variant === "receipt" || variant === "run id";
    const device = variant === "windows" ? { kind: "windows", name: "PC" } : "mac";
    await ws.receive({ ...hello, device, capabilities: keyed ? receipt : [] });
    if (variant === "unregistered") delete ws.attachment.registered;
    const id = keyed ? randomUUID() : "delegation-1";
    const fields = keyed ? { reserve: true } : variant === "windows" ? { final: undefined } : {};
    await ws.request(id, "Find the indigo ribbon and adjust its border", fields);
    await started.promise;
    const run = keyed ? ws.last("request.receipt")?.run : id;
    assert.ok(run);
    await ws.receive(keyed ? { type: "request.stop", request: id } : { type: "stop", run });
    await lab.drain();
    let next = ws;
    if (variant === "another socket") {
      next = await lab.connect();
      await next.receive({ ...hello, capabilities: [] });
    }
    if (variant === "expired") {
      const expired = Date.now() + 21_000;
      t.mock.method(Date, "now", () => expired);
    }
    if (variant === "intervening") {
      await next.request("unrelated", "Explain what a histogram is.");
      await lab.drain();
    }
    const revises = variant === "wrong id" ? "wrong" : variant === "run id" ? run : id;
    await next.request(keyed ? randomUUID() : "delegation-2", "Actually the other one, make it thinner.", {
      ...fields, revises, via: variant === "typed" ? "typed" : "voice",
    });
    await lab.drain();
    const prompt = JSON.stringify(lab.bodies.at(-1)?.input);
    const carried = ["mac", "windows", "receipt"].includes(variant);
    assert.equal(prompt.includes("A correction interrupted this previous goal"), carried);
    if (carried) {
      assert.match(prompt, /indigo ribbon/);
      assert.match(prompt, /not any prior permission/);
    }
    assert.equal(next.last("call"), undefined);
  });
}

for (const remote of [false, true]) for (const ok of [false, true]) {
  test(`Windows completion unknown fences another mutation and success, remote=${remote} ok=${ok}`, { timeout: 5000 }, async () => {
    const lab = laboratory(() => lab.bodies.length <= 2 ? {
      type: "function_call", id: randomUUID(), call_id: randomUUID(), status: "completed",
      name: remote ? "pc__open_app" : "open_app", arguments: JSON.stringify({ name: "Calendar" }),
    } : say("Calendar opened."));
    const source = await lab.connect("source");
    if (remote) await source.receive({ ...hello, device: { kind: "mac", name: "Mac", remote: true } });
    const pc = remote ? await lab.connect("target") : source;
    await pc.receive({
      ...hello, device: { kind: "windows", name: "PC", remote: true },
      tools: [{ name: "open_app", description: "Open an app.", input_schema: { type: "object", properties: { name: { type: "string" } } } }],
    });
    pc.outgoing = (frame) => {
      if (frame.type === "call") queueMicrotask(() => void pc.receive({
        type: "result", id: frame.id, ok, completion: "unknown", error: "Timed out.",
      }));
    };
    await source.request("request-1", remote ? "On my PC open Calendar" : "Open Calendar", { live_desktop: true });
    await lab.drain();
    const calls = pc.sent.filter((frame) => frame.type === "call");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tool, "open_app");
    assert.equal(calls[0].args.live_desktop, undefined);
    assert.equal(source.last("reply")?.state, "error");
    assert.match(source.last("reply")?.text, /couldn.t confirm/i);
  });
}
