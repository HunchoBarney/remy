import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { png } from "../evals/desktop-pixels.ts";
import { actsOnWindow, DesktopTurn, LIVE_DESKTOP, LIVE_DESKTOP_OUTDATED, desktopRequest, visualChange, visualRequest } from "../src/live-desktop.ts";
import { openRequest } from "../src/open-item.ts";
import { control } from "../src/runs.ts";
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
  assert.deepEqual(stripReserved({ live_desktop: true, frame_ticket: "borrowed", args: { known_ticket: "x", wait_for_change: true, verify_after: "x", window_context: "x", color: "blue" } }), { args: { color: "blue" } });
});

test("a request that acts on the window waits for the one acting there; a question or remark asked beside it does not", () => {
  for (const text of ["Select the red tile again.", "Then save.", "And then save it.", "Now press Return.", "Can you select the red tile again?",
    "Click the blue tile.", "Type INDIGO in the field."]) assert.equal(actsOnWindow(text), true, text);
  for (const text of ["Wait, is that the red one?", "What is a haiku?", "Actually, separately, tell me a joke.", "It's going to rain later.",
    "Sorry to interrupt, what is a haiku?", "Is the red tile on the left?", "Wait, does it matter?"]) assert.equal(actsOnWindow(text), false, text);
});

test("ordinary speech, quoted commands and explanations do not trigger a window upload", () => {
  for (const prompt of ["What about the other one?", "That one.", "Tell me a story about a window.",
    "What is this?", "Explain a menu.", "What does “click the icon” mean?",
    "How do I select the button?", "Choose between coffee and tea.", "What is an app?"]) {
    assert.equal(visualRequest(prompt), false, prompt);
  }
  const running = [{ id: "a", label: "Board", request: "Select the blue shape.", started: 1 }];
  for (const prompt of ["No worries, John.", "No problem.", "Actually, separately, tell me a joke.", "Actually, what is a comet?"]) {
    assert.equal(control(prompt, running), undefined, prompt);
  }
  assert.deepEqual(control("Actually, make it purple.", running), { kind: "redirect", run: "a" });
  assert.deepEqual(control("Stop.", running), { kind: "stop", runs: ["a"] });
});

for (const variant of ["moved", "before deciding", "old ticket", "other run", "keeps changing", "unchanged"] as const) {
  test(`a decision about a view the Mac says no longer shows is dropped and made on the newest view: ${variant}`, async () => {
    let shown = blue, target = { x: 15, y: 12 };
    const tickets: string[] = [];
    let run = "", decisions = 0, dropped = 0;
    const lab = laboratory(async (body, signal) => {
      if (isJudge(body)) return verdict(true);
      const images = JSON.stringify(body.input).match(/data:image\/png;base64,[\w+/=]+/g) ?? [];
      if (!images.length) return computer({ type: "screenshot" });
      if (images.at(-1)!.endsWith(green)) return say("Selected.");
      decisions++;
      if (decisions === 1 && variant !== "before deciding" || (variant === "keeps changing" && decisions <= 4)) {
        setTimeout(() => {
          if (variant === "moved" || variant === "keeps changing") { shown = red; target = { x: 40, y: 12 }; }
          const ticket = variant === "old ticket" ? randomUUID() : tickets.at(-1)!;
          void ws.receive({ type: "desktop.outdated", run: variant === "other run" ? "elsewhere" : run, ticket });
        }, 20);
      }
      try {
        await delay(200, undefined, { signal });
      } catch (error) {
        dropped++;
        throw error;
      }
      return computer({ ...click, ...target });
    });
    const ws = await lab.connect();
    await ws.receive({ ...hello, capabilities: [LIVE_DESKTOP, LIVE_DESKTOP_OUTDATED] });
    const inputs: any[] = [];
    let reads = 0;
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      run = packet.run ?? run;
      const action = packet.args.action;
      if (action.type === "screenshot") reads++;
      if (variant === "before deciding" && reads === 1 && action.type === "screenshot") {
        queueMicrotask(() => void ws.receive({ type: "desktop.outdated", run, ticket: tickets.at(-1) }));
      }
      if (action.type === "click") {
        inputs.push({ ...action, ticket: packet.args.frame_ticket, newest: tickets.at(-1), shown });
        shown = green;
      }
      const f = { ...frame(tickets.length + 1), ...(packet.args.frame_ticket ? { after: packet.args.frame_ticket } : {}),
        ...(packet.args.verify_after ? { after: packet.args.verify_after } : {}) };
      tickets.push(f.ticket);
      const same = action.type === "screenshot" && variant === "unchanged" && packet.args.known_ticket && reads > 1;
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, ...(same ? { frame: { ...f, unchanged: packet.args.known_ticket } } : { image: shown, frame: f }) }));
    };
    await ws.request("task", goal, { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, "done");
    assert.equal(inputs.length, 1);
    const live = ["moved", "before deciding", "keeps changing", "unchanged"].includes(variant);
    assert.equal(dropped, variant === "before deciding" || !live ? 0 : variant === "keeps changing" ? 2 : 1);
    if (variant === "moved" || variant === "keeps changing") {
      assert.deepEqual([inputs[0].x, inputs[0].shown], [40, red]);
    }
    assert.equal(inputs[0].ticket, inputs[0].newest);
    const decided = lab.bodies.filter(body => !isJudge(body)).length;
    assert.equal(decided, variant === "keeps changing" ? 4 : live && variant !== "before deciding" ? 3 : 2);
  });
}

for (const variant of ["speech", "grounded", "changed", "different grant", "no context", "intervening", "expired"] as const) {
  test(`ambiguous spoken references prefetch only in a recently grounded context: ${variant}`, async (t) => {
    const lab = laboratory(() => say(lab.bodies.length === 1 ? "Pine." : "Otter."));
    const ws = await lab.connect();
    await ws.receive(hello);
    const fields = { live_desktop: true, window_context: variant === "no context" ? undefined : randomUUID() };
    const calls: any[] = [];
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, image: calls.length === 1 ? blue : green, frame: frame(1) }));
    };
    const first = variant === "speech"
      ? "Falcon pairs with Pine, and Fir pairs with Otter. Which one goes with Falcon? Just the name."
      : "Which label is beside Falcon in this window?";
    await ws.request("first", first, fields);
    await lab.drain();
    assert.equal(calls.length, variant === "speech" ? 0 : 1);
    if (variant === "expired") {
      const expired = Date.now() + 20_000;
      t.mock.method(Date, "now", () => expired);
    }
    if (variant === "intervening") {
      await ws.request("unrelated", "What is the capital of Germany?", fields);
      await lab.drain();
    }
    if (variant === "changed" || variant === "different grant") fields.window_context = randomUUID();
    await ws.request("second", "What about the other one?", fields);
    await lab.drain();
    const grounded = variant === "grounded";
    const current = JSON.stringify(lab.bodies.at(-1)?.input);
    assert.equal(current.includes("data:image"), grounded);
    assert.ok(!current.includes(blue));
    assert.equal(calls.filter((c) => c.run === "second").length, Number(grounded));
    if (grounded) {
      assert.equal(calls[1].args.window_context, fields.window_context);
      assert.equal(calls[1].args.known_ticket, undefined);
      assert.ok(current.includes(green));
    }
    assert.doesNotMatch(JSON.stringify(Array.from(lab.stored)), /iVBORw0/);
  });
}

test("exact item names, app names and titles stay literal when they contain a conjunction", () => {
  for (const label of ["Point and Click", "Field and Stream", "Document called Maps and Select Views", "“Fixture and select the blue tile”"]) {
    assert.equal(openRequest(`Open ${label}.`, ["Fixture"])?.label, label);
  }
  assert.equal(openRequest("Open Fixture.", ["Fixture"])?.launch, true);
  assert.equal(openRequest("Open A and Click This.", ["A and Click This"])?.launch, true);
});

test("open and pick, choose, press or activate inside a named surface is navigation, not one item", () => {
  for (const prompt of ["Open the Pine panel in Fable Preview and pick Mint 69.", "Open the north workspace and choose Indigo 64.",
    "Open the layers panel in Fable Preview and activate Mist 14.", "Open the Marble group and select B.",
    "Open the context menu in Fable Preview and press Apply."]) {
    assert.equal(openRequest(prompt, ["Fable Preview"]), undefined, prompt);
    assert.equal(visualChange(prompt), true, prompt);
  }
  for (const label of ["Pick and Mix", "Document called Maps and Select Views"]) assert.equal(openRequest(`Open ${label}.`, [])?.label, label);
  assert.equal(visualChange("Pick a number between one and ten."), false);
});

for (const phrase of ["Open Fixture and select", "Open Fixture and click", "Open Fixture and then select", "Switch to Fixture and select"]) {
  test(`coordinated application navigation stays in the bound controller: ${phrase}`, async () => {
    const lab = laboratory((body) => isJudge(body) ? verdict(true) : lab.bodies.length === 1 ? computer(click) : say("Selected."));
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      calls.push(packet);
      const current = { ...frame(calls.length), after: packet.args.frame_ticket ?? packet.args.verify_after };
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, frame: current, image: calls.length === 1 ? blue : green }));
    };
    await ws.request("open", `${phrase} the blue tile.`, { apps: ["Fixture"], early_app: "Fixture", live_desktop: true });
    await lab.drain();
    assert.deepEqual(calls.map(c => [c.tool, c.args.action?.type, c.args.live_desktop]), [["computer", "screenshot", true], ["computer", "click", true], ["computer", "screenshot", true]]);
    assert.ok(calls[1].args.frame_ticket);
    assert.equal(calls[2].args.verify_after, calls[1].args.frame_ticket);
    assert.match(JSON.stringify(lab.bodies[0].input), /already brought this running app forward/);
    assert.doesNotMatch(JSON.stringify(lab.bodies[0].input), /outstanding goal is to open this exact/);
    assert.equal(lab.bodies.filter(isJudge).length, 1);
    assert.equal(ws.last("reply")?.state, "done");
  });
}

test("frame cache refuses ambiguous evidence, wrong targets, old tickets, late images and replay", () => {
  const desktop = new DesktopTurn({});
  for (const image of ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="]) {
    assert.equal(desktop.accept({ ok: true, image, frame: { ...frame(1), width: 1, height: 1 } }, true), undefined);
  }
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
    let shown = blue;
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      const action = packet.args.action;
      const result: any = { type: "result", id: packet.id, ok: true, image: shown, frame: frame(calls.length) };
      if (packet.args.verify_after) result.frame.after = packet.args.verify_after;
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
          } else shown = result.image;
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
    if (mode === "wrong" || mode === "other-window") assert.equal(calls.filter((c) => c.args.wait_for_change).length, 0);
    if (passed) {
      assert.equal(calls.length, mode === "stale" ? 4 : 3);
      assert.equal(calls.at(-1).args.verify_after, calls.at(-2).args.frame_ticket);
      assert.ok(JSON.stringify(lab.bodies.at(-1)?.input).includes(green));
    }
  });
}

for (const timing of ["no input", "first look unchanged", "loading", "reverted", "expired", "malformed verdict"] as const) {
  test(`a claim isn't a verified result: ${timing}`, { timeout: 5000 }, async () => {
    const lab = laboratory((body) => {
      if (isJudge(body)) {
        if (timing === "malformed verdict") return say('{"achieved":true}');
        const achieved = JSON.stringify(body.input).includes(green);
        return verdict(achieved, timing === "loading" && !achieved);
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
      assert.equal(calls.at(-2).args.wait_for_change, true);
      assert.equal(calls.at(-2).args.verify_after, first.ticket);
      assert.equal(calls.at(-1).args.wait_for_change, undefined);
      assert.equal(calls.at(-1).args.verify_after, first.ticket);
      assert.ok(judges[0].text.format.schema.required.includes("settling"));
      const evidence = JSON.stringify(judges.at(-1)?.input);
      assert.ok(evidence.indexOf(blue) >= 0 && evidence.indexOf(green) > evidence.indexOf(blue));
    } else if (timing !== "malformed verdict") assert.equal(judges.length, 0);
  });
}

for (const detail of ["stable", "reverted", "replaced", "different window"] as const) {
  test(`an answer delayed inside the independent checker refreshes its exact evidence: ${detail}`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const lab = laboratory((body) => {
      if (!isJudge(body)) return lab.bodies.length === 1 ? computer(click) : say("Selected.");
      now += 755;
      return verdict(lastImage(body) === green);
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const first = frame(1);
    const calls: any[] = [];
    ws.outgoing = c => {
      if (c.type !== "call") return;
      calls.push(c);
      const current = calls.length === 1 ? first : { ...frame(calls.length), after: first.ticket };
      if (calls.length > 2 && detail === "different window") current.window_id++;
      const image = calls.length === 1 ? blue : calls.length === 2 || detail === "stable" ? green : detail === "reverted" ? blue : red;
      queueMicrotask(() => void ws.receive({ type: "result", id: c.id, ok: true, frame: current, image }));
    };
    await ws.request("slow", goal, { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, detail === "stable" ? "done" : "error");
    assert.deepEqual(calls.map(c => c.args.action.type), ["screenshot", "click", "screenshot"]);
    assert.equal(calls[2].args.verify_after, first.ticket);
    assert.equal(calls[2].args.wait_for_change, undefined);
    assert.equal(lab.bodies.filter(isJudge).length, detail === "replaced" ? 2 : 1);
  });
}

const redrawn = png(64, 32, () => 0x88ff00);
const lastImage = (body: any) => JSON.stringify(body.input).match(/data:image\/png;base64,([\w+/=]+)/g)?.at(-1)?.split(",")[1];

for (const detail of ["stable", "reverted", "replaced", "redrawn", "different window", "unavailable"] as const) {
  test(`an instant checker still re-reads the window before a done reply: ${detail}`, async () => {
    const lab = laboratory((body) => isJudge(body) ? verdict([green, redrawn].includes(lastImage(body)!))
      : lab.bodies.length === 1 ? computer(click) : say("Selected."));
    const ws = await lab.connect();
    await ws.receive(hello);
    const first = frame(1);
    const calls: any[] = [];
    let clicked: any;
    ws.outgoing = c => {
      if (c.type !== "call") return;
      calls.push(c);
      let result: any;
      if (calls.length === 1) result = { ok: true, frame: first, image: blue };
      else if (calls.length === 2) result = { ok: true, frame: clicked = { ...frame(2), after: first.ticket }, image: green };
      else if (detail === "unavailable") result = { ok: false, error: "The original window observation is no longer available." };
      else if (detail === "stable") result = { ok: true, frame: { ...frame(calls.length), after: first.ticket, unchanged: clicked.ticket } };
      else if (detail === "redrawn" && calls.length > 3) result = { ok: true, frame: { ...frame(calls.length), after: first.ticket, unchanged: c.args.known_ticket } };
      else if (detail === "redrawn") result = { ok: true, frame: { ...frame(calls.length), after: first.ticket }, image: redrawn };
      else {
        const current = { ...frame(calls.length), after: first.ticket };
        if (detail === "different window") current.window_id++;
        result = { ok: true, frame: current, image: detail === "reverted" ? blue : red };
      }
      queueMicrotask(() => void ws.receive({ type: "result", id: c.id, ...result }));
    };
    await ws.request("instant", goal, { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, detail === "stable" || detail === "redrawn" ? "done" : "error");
    assert.deepEqual(calls.map(c => c.args.action.type), ["screenshot", "click", "screenshot", ...(detail === "redrawn" ? ["screenshot"] : [])]);
    assert.equal(calls[2].args.verify_after, first.ticket);
    assert.equal(calls[2].args.known_ticket, clicked.ticket);
    assert.equal(lab.bodies.filter(isJudge).length, detail === "replaced" || detail === "redrawn" ? 2 : 1);
  });
}

for (const outcome of ["reverted", "different", "unchanged", "moved again", "wrong window"] as const) {
  test(`a pointer move supersedes the earlier click image: ${outcome}`, { timeout: 5000 }, async () => {
    const lab = laboratory((body) => {
      if (isJudge(body)) return verdict(JSON.stringify(body.input).includes(green));
      if (lab.bodies.length === 1) return computer(click);
      if (lab.bodies.length === 2 || (outcome === "moved again" && lab.bodies.length === 3)) {
        return computer({ type: "move", x: 28 + lab.bodies.length, y: 12 });
      }
      return say("Selected the blue tile.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    let previous: string | undefined, source: string | undefined;
    ws.outgoing = (c) => {
      if (c.type !== "call") return;
      calls.push(c);
      const action = c.args.action.type;
      if (action !== "screenshot") source = c.args.frame_ticket;
      const current: any = { ...frame(calls.length), after: source };
      const result: any = { type: "result", id: c.id, ok: true, frame: current };
      if (calls.length === 1) result.image = blue;
      else if (action === "click") result.image = green;
      else if (outcome === "unchanged" || (outcome === "moved again" && calls.length === 3)) current.unchanged = previous;
      else result.image = outcome === "different" ? red : blue;
      if (outcome === "wrong window" && calls.length >= 3) current.window_id++;
      previous = current.ticket;
      queueMicrotask(() => void ws.receive(result));
    };
    await ws.request("run", goal, { live_desktop: true });
    await lab.drain();
    const judges = lab.bodies.filter(isJudge);
    assert.equal(ws.last("reply")?.state, outcome === "unchanged" ? "done" : "error");
    assert.equal(calls.filter((c) => c.args.action.type === "click").length, 1);
    assert.equal(calls.filter((c) => c.args.action.type === "move").length, outcome === "moved again" ? 2 : 1);
    assert.equal(judges.length, outcome === "unchanged" || outcome === "different" ? 1 : 0);
    if (judges.length) {
      const images = judges[0].input[0].content.filter((item: any) => item.type === "input_image");
      assert.deepEqual(images.map((image: any) => image.image_url.split(",")[1]), [blue, outcome === "different" ? red : green]);
    }
  });
}

test("a controller repeating an unobserved press gets a fresh look but never a second press", { timeout: 5000 }, async () => {
  const lab = laboratory((body) => {
    if (isJudge(body)) return verdict(true);
    return lab.bodies.length <= 2 ? computer(click) : say("Selected.");
  });
  const ws = await lab.connect();
  await ws.receive(hello);
  const first = frame(1);
  const calls: any[] = [];
  ws.outgoing = (packet) => {
    if (packet.type !== "call") return;
    calls.push(packet);
    const result = calls.length === 1 ? { frame: first, image: blue }
      : calls.length === 2 ? { frame: { ...frame(2), after: first.ticket, unchanged: first.ticket } }
      : { frame: { ...frame(calls.length), after: first.ticket }, image: green };
    queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, ...result }));
  };
  await ws.request("press", goal, { live_desktop: true });
  await lab.drain();
  assert.deepEqual(calls.map((c) => c.args.action.type), ["screenshot", "click", "screenshot", "screenshot"]);
  assert.equal(calls[3].args.verify_after, first.ticket);
  assert.equal(calls[2].args.wait_for_change, true);
  assert.match(JSON.stringify(lab.bodies[2].input), /repeat was withheld/);
  assert.equal(ws.last("reply")?.state, "done");
});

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
      : { frame: { ...frame(calls.length), after: first.ticket, unchanged: packet.args.known_ticket } };
    queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, ...answer }));
  };
  await ws.request("wait", goal, { live_desktop: true });
  await lab.drain();
  assert.deepEqual(calls.map((c) => c.args.action.type), ["screenshot", "click", "screenshot", "screenshot"]);
  assert.equal(calls[3].args.verify_after, first.ticket);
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
    const view = frame(c.args.verify_after ? 3 : c.run === "first" || c.args.action.type === "screenshot" ? 1 : 2);
    const after = c.args.action.type === "click" ? { after: current } : c.args.verify_after ? { after: c.args.verify_after } : {};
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
  assert.deepEqual(calls.map((c) => c.args.action.type), ["screenshot", "click", "screenshot", "click", "screenshot"]);
  assert.equal(calls[4].args.verify_after, calls[3].args.frame_ticket);
  assert.equal(calls[2].args.known_ticket, undefined);
  assert.equal(calls[3].args.approval, undefined);
  assert.notEqual(calls[3].args.frame_ticket, calls[1].args.frame_ticket);
  assert.ok(JSON.stringify(lab.bodies[1].input).includes(red));
  assert.ok(!JSON.stringify(lab.bodies[1].input).includes(blue));
  assert.ok(JSON.stringify(lab.bodies.at(-1)?.input).includes(goal));
  assert.equal(ws.last("reply")?.state, "done");
});

for (const outcome of ["no input", "no grant", "changed", "wrong target"] as const) {
  test(`a short correction still requires proof of the original visual change: ${outcome}`, { timeout: 6000 }, async () => {
    const started = Promise.withResolvers<void>();
    const lab = laboratory(async (body, signal) => {
      if (isJudge(body)) return verdict(outcome === "changed");
      if (lab.bodies.length === 1) {
        started.resolve();
        await delay(3000, undefined, { signal });
      }
      if (lab.bodies.length === 2 && (outcome === "changed" || outcome === "wrong target")) return computer(click);
      return say("Selected the blue tile.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      const input = packet.args.action.type === "click";
      queueMicrotask(() => void ws.receive({
        type: "result", id: packet.id, ok: true,
        frame: { ...frame(calls.length), after: packet.args.frame_ticket ?? packet.args.verify_after },
        image: packet.run === "first" ? red : input || packet.args.verify_after ? green : blue,
      }));
    };
    const original = "Select the red tile in the ribbon on the front window.";
    await ws.request("first", original, { live_desktop: true });
    await started.promise;
    await ws.receive({ type: "stop", run: "first" });
    await lab.drain();
    await ws.request("second", "Actually, the blue one.", { revises: "first", live_desktop: outcome !== "no grant" });
    await lab.drain();
    const verification = lab.bodies.filter(isJudge);
    const acted = outcome === "changed" || outcome === "wrong target";
    assert.equal(ws.last("reply")?.state, outcome === "changed" ? "done" : "error");
    assert.equal(verification.length, acted ? 1 : 0);
    assert.equal(calls.length, outcome === "no grant" ? 1 : outcome === "changed" ? 4 : acted ? 3 : 2);
    const next = JSON.stringify(lab.bodies[1].input);
    assert.ok(next.includes(original));
    assert.equal(next.includes(blue), outcome !== "no grant");
    assert.ok(!next.includes(red));
    if (acted) {
      const checked = JSON.stringify(verification[0].input);
      assert.ok(checked.includes(original) && checked.includes("Actually, the blue one."));
      assert.ok(!checked.includes(red));
      assert.equal(calls[2].args.approval, undefined);
    }
  });
}

for (const second of ["Select the blue tile, please.", "The one I want is the blue tile.", "Select the blue tile again.", "Select the green tile.",
  "What time is it?"] as const) {
  test(`a pending same-scope restatement joins the running goal instead of starting another: ${second}`, { timeout: 6000 }, async () => {
    const thinking = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const lab = laboratory(async (body) => {
      if (isJudge(body)) return verdict(true);
      const text = JSON.stringify(body.input);
      if (text.includes(second) && !text.includes(goal)) return say("Separate answer.");
      if (lab.bodies.filter(b => !isJudge(b)).length === 1) {
        thinking.resolve();
        await release.promise;
        return computer(click);
      }
      return say("Selected.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true,
        frame: { ...frame(calls.length), after: packet.args.frame_ticket ?? packet.args.verify_after },
        image: calls.length === 1 ? blue : green }));
    };
    const first = ws.request("first", goal, { live_desktop: true });
    await thinking.promise;
    const later = ws.request("second", second, { live_desktop: true });
    const joined = second.startsWith("Select the blue tile,") || second.startsWith("The one I want");
    const replies = () => ws.sent.filter((f: any) => f.type === "reply" && f.id === "second");
    await new Promise(resolve => setTimeout(resolve, 60));
    const asked = () => lab.bodies.filter(b => !isJudge(b) && JSON.stringify(b.input).includes(second)).length;
    if (!joined && second !== "What time is it?") assert.equal(asked(), 0, "a second request that acts on the window waits for the first");
    release.resolve();
    await first;
    await later;
    await lab.drain();
    if (!joined) assert.ok(asked() >= 1);
    if (joined) assert.equal(replies().at(-1)?.text, "I'm already on that.");
    assert.equal(ws.sent.findLast((f: any) => f.type === "reply" && f.id === "first")?.state, "done");
    if (joined) assert.equal(calls.filter(c => c.args.action?.type === "click").length, 1);
    else assert.notEqual(replies().at(-1)?.text, "I'm already on that.");
  });
}

for (const variant of ["mac", "windows", "receipt", "stop all", "other socket", "remote", "location", "passport", "typed", "expired"] as const) {
  test(`a named interruption while Home reads node tools preserves only the local voice goal: ${variant}`, { timeout: 6000 }, async (t) => {
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const lab = laboratory(() => say("Which blue one?"));
    const ws = await lab.connect();
    const keyed = variant === "receipt";
    const device = variant === "windows" ? { kind: "windows", name: "PC" } : "mac";
    await ws.receive({ ...hello, device, capabilities: keyed ? receipt : [] });
    const get = lab.storage.get;
    lab.storage.get = async (key) => {
      if (key.startsWith("nodeTools:")) {
        lab.storage.get = get;
        reading.resolve();
        await release.promise;
      }
      return get(key);
    };
    const id = keyed ? randomUUID() : "delegation-1";
    const fields = keyed ? { reserve: true } : variant === "windows" ? { final: undefined } : {};
    const goal = "Find the indigo ribbon and adjust its border" +
      (variant === "remote" ? " on my PC" : variant === "passport" ? " beside my passport" : "");
    await ws.request(id, goal, { ...fields, ...(variant === "location" ? { place: null } : {}) });
    await reading.promise;
    const stop = keyed ? { type: "request.stop", request: id } : { type: "stop", run: variant === "stop all" ? undefined : id };
    await ws.receive(stop);
    let next = ws;
    if (variant === "other socket") {
      next = await lab.connect();
      await next.receive({ ...hello, capabilities: [] });
    }
    if (variant === "expired") {
      const expired = Date.now() + 20_000;
      t.mock.method(Date, "now", () => expired);
    }
    await next.request(keyed ? randomUUID() : "delegation-2", "Actually, the blue one.", {
      ...fields, revises: id, via: variant === "typed" ? "typed" : "voice",
    });
    release.resolve();
    await lab.drain();
    assert.equal(lab.bodies.length, 1);
    const prompt = JSON.stringify(lab.bodies[0].input);
    const carried = ["mac", "windows", "receipt"].includes(variant);
    assert.equal(prompt.includes("indigo ribbon"), carried);
    assert.equal(prompt.includes("A correction interrupted this previous goal"), carried);
    assert.match(prompt, /Actually, the blue one/);
    if (carried) assert.match(prompt, /not any prior permission/);
    assert.doesNotMatch(JSON.stringify(ws.sent), /indigo ribbon/);
    assert.equal(ws.last("call"), undefined);
    if (!keyed) assert.equal(ws.sent.find((f) => f.type === "reply" && f.id === id)?.history, false);
    await next.receive(stop);
    await next.request(keyed ? randomUUID() : "delegation-3", "Actually, use purple.", { ...fields, revises: id });
    await lab.drain();
    assert.doesNotMatch(JSON.stringify(lab.bodies.at(-1)?.input), /A correction interrupted this previous goal/);
  });
}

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

for (const variant of ["receipt", "plain", "acknowledged", "expired", "other run"] as const) {
  test(`a correction before the node accepted a finished reply keeps only that goal: ${variant}`, { timeout: 6000 }, async (t) => {
    const lab = laboratory(() => say(lab.bodies.length === 1 ? "Selected Ruby." : "Which one?"));
    const ws = await lab.connect();
    const keyed = variant !== "plain";
    await ws.receive({ ...hello, capabilities: keyed ? receipt : [] });
    const id = keyed ? randomUUID() : "delegation-1";
    await ws.request(id, "Show the Pine panel and select Ruby 53", keyed ? { reserve: true } : {});
    await lab.drain();
    assert.equal(ws.last("reply")?.state, "done");
    const run = keyed ? ws.last("request.receipt")?.run : id;
    assert.ok(run);
    if (variant === "acknowledged") await ws.receive({ type: "request.result_ack", request: id, run });
    if (variant === "expired") {
      const expired = Date.now() + 21_000;
      t.mock.method(Date, "now", () => expired);
    }
    await ws.receive(keyed ? { type: "request.stop", request: variant === "other run" ? randomUUID() : id } : { type: "stop", run });
    await lab.drain();
    await ws.request(keyed ? randomUUID() : "delegation-2", "The one I want is Bloom 27, not Ruby 53.", { ...(keyed ? { reserve: true } : {}), revises: id });
    await lab.drain();
    const prompt = JSON.stringify(lab.bodies.at(-1)?.input);
    const carried = variant === "receipt" || variant === "plain";
    assert.equal(prompt.includes("A correction interrupted this previous goal"), carried);
    if (carried) assert.match(prompt, /Pine panel and select Ruby 53/);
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

for (const variant of ["attested caret", "unattested", "right click", "after an unproven input"] as const) {
  test(`an unchanged click leaves later inputs provable only when the Mac attests it just placed the caret: ${variant}`, { timeout: 5000 }, async () => {
    const lab = laboratory((body) => {
      if (isJudge(body)) return verdict(true);
      const turns = lab.bodies.filter((b) => !isJudge(b)).length;
      if (variant === "after an unproven input" && turns === 1) return computer({ type: "keypress", keys: ["tab"] });
      const offset = variant === "after an unproven input" ? 1 : 0;
      if (turns === 1 + offset) return computer(variant === "right click" ? { ...click, button: "right" } : click);
      if (turns === 2 + offset) return computer({ type: "keypress", keys: ["shift", "home"] });
      return say("Selected the blue tile.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    let latest: any;
    ws.outgoing = (c) => {
      if (c.type !== "call") return;
      calls.push(c);
      const action = c.args.action.type;
      const current: any = { ...frame(calls.length), ...(action !== "screenshot" && { after: c.args.frame_ticket }) };
      const result: any = { type: "result", id: c.id, ok: true, frame: current };
      if (calls.length === 1) result.image = blue;
      else if (action === "keypress" && c.args.action.keys.includes("home")) result.image = green;
      else if (action === "click") {
        current.unchanged = latest.ticket;
        if (variant !== "unattested") result.effect = "caret";
      } else if (action === "keypress" || c.args.verify_after) {
        if (c.args.verify_after) current.after = c.args.verify_after;
        current.unchanged = latest.ticket;
      } else result.image = green;
      latest = current;
      queueMicrotask(() => void ws.receive(result));
    };
    await ws.request("caret", goal, { live_desktop: true });
    await lab.drain();
    const proven = variant === "attested caret";
    assert.equal(ws.last("reply")?.state, proven ? "done" : "error");
    assert.equal(calls.filter((c) => c.args.action.type === "click").length, 1);
    assert.equal(lab.bodies.filter(isJudge).length, proven ? 1 : 0);
  });
}

for (const variant of ["save", "other key", "save never settles"] as const) {
  test(`a save judged on a frame still marked unsaved is judged once more on the next changed frame: ${variant}`, { timeout: 5000 }, async () => {
    const keys = variant === "other key" ? ["cmd", "b"] : ["cmd", "s"];
    const lab = laboratory((body) => isJudge(body) ? verdict(lastImage(body) === green)
      : lab.bodies.filter((b) => !isJudge(b)).length === 1 ? computer({ type: "keypress", keys }) : say("Saved."));
    const ws = await lab.connect();
    await ws.receive(hello);
    const first = frame(1);
    const calls: any[] = [];
    let latest: any;
    ws.outgoing = (c) => {
      if (c.type !== "call") return;
      calls.push(c);
      let result: any;
      if (calls.length === 1) result = { ok: true, frame: first, image: blue };
      else if (calls.length === 2) result = { ok: true, frame: { ...frame(2), after: first.ticket }, image: red };
      else if (c.args.wait_for_change && variant !== "save never settles") result = { ok: true, frame: { ...frame(calls.length), after: first.ticket }, image: green };
      else result = { ok: true, frame: { ...frame(calls.length), after: first.ticket, unchanged: latest.ticket } };
      latest = result.frame;
      queueMicrotask(() => void ws.receive({ type: "result", id: c.id, ...result }));
    };
    await ws.request("save", "Save this document.", { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, variant === "save" ? "done" : "error");
    assert.equal(calls.filter((c) => c.args.action.type === "keypress").length, 1);
    assert.equal(lab.bodies.filter(isJudge).length, variant === "save" ? 2 : 1);
    assert.equal(calls.filter((c) => c.args.wait_for_change).length, variant === "other key" ? 0 : 1);
  });
}

for (const variant of ["accurate", "inaccurate", "save sent", "changed after the check", "click sent"] as const) {
  test(`a checked account of a save left undone is spoken only when no sent input could have saved: ${variant}`, { timeout: 5000 }, async () => {
    const said = "I typed Ruby 79, but the record number changed before saving, so I didn't save it.";
    const steps = [
      ...(variant === "click sent" ? [click] : []),
      { type: "type", text: "Ruby 79" },
      ...(variant === "save sent" ? [{ type: "keypress", keys: ["cmd", "s"] }] : []),
    ];
    const lab = laboratory((body) => {
      if (isJudge(body)) return say(JSON.stringify({ achieved: false, settling: false, evidence: "Not saved", accurate: variant !== "inaccurate" }));
      const turns = lab.bodies.filter((b) => !isJudge(b)).length;
      return turns <= steps.length ? computer(steps[turns - 1]) : say(said);
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    let latest: any;
    const first = frame(1);
    ws.outgoing = (c) => {
      if (c.type !== "call") return;
      calls.push(c);
      const action = c.args.action.type;
      let result: any;
      if (calls.length === 1) result = { ok: true, frame: first, image: blue };
      else if (action !== "screenshot") result = { ok: true, frame: { ...frame(calls.length), after: c.args.frame_ticket }, image: action === "type" ? green : red };
      else if (variant === "changed after the check" && lab.bodies.some(isJudge)) result = { ok: true, frame: { ...frame(calls.length), after: c.args.verify_after }, image: red };
      else result = { ok: true, frame: { ...frame(calls.length), after: c.args.verify_after ?? latest.after, unchanged: latest.ticket } };
      latest = result.frame;
      queueMicrotask(() => void ws.receive({ type: "result", id: c.id, ...result }));
    };
    await ws.request("undone", "Change the selected text to Ruby 79 and save the file.", { live_desktop: true });
    await lab.drain();
    const judges = lab.bodies.filter(isJudge);
    assert.equal(judges.length, 1);
    assert.ok(judges[0].text.format.schema.required.includes("accurate"));
    assert.equal(ws.last("reply")?.text, variant === "accurate" ? said : "I attempted the action, but I couldn't confirm it worked.");
    assert.equal(ws.last("reply")?.state, "error");
    assert.equal(calls.filter((c) => c.args.action.type === "keypress").length, variant === "save sent" ? 1 : 0);
  });
}

for (const first of ["Write me a short poem about clocks.", "Select the red tile in this window."] as const) {
  test(`a request that acts on the window waits only for a run that acts there too: ${first}`, { timeout: 6000 }, async () => {
    const thinking = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const later = "Select the blue tile in this window.";
    const lab = laboratory(async (body) => {
      if (isJudge(body)) return verdict(true);
      const text = JSON.stringify(body.input);
      if (text.includes(first) && !text.includes(later)) {
        thinking.resolve();
        await release.promise;
        return say("Done with that.");
      }
      return text.includes("data:image/png") && text.includes("Clicked") ? say("Selected.") : computer(click);
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const calls: any[] = [];
    ws.outgoing = (packet) => {
      if (packet.type !== "call") return;
      calls.push(packet);
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true,
        frame: { ...frame(calls.length), after: packet.args.frame_ticket ?? packet.args.verify_after },
        image: calls.length === 1 ? blue : green }));
    };
    const running = ws.request("first", first, { live_desktop: true });
    await thinking.promise;
    const second = ws.request("second", later, { live_desktop: true });
    await new Promise(resolve => setTimeout(resolve, 80));
    const asked = lab.bodies.filter(b => !isJudge(b) && JSON.stringify(b.input).includes(later)).length;
    if (first.startsWith("Write")) assert.ok(asked >= 1, "an unrelated request in the session doesn't hold a window request back");
    else assert.equal(asked, 0, "a second window request waits for the one acting there");
    release.resolve();
    await running;
    await second;
    await lab.drain();
  });
}
