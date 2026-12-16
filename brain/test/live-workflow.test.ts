import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { png } from "../evals/desktop-pixels.ts";
import { DesktopTurn, LIVE_DESKTOP, visualChange, visualRequest } from "../src/live-desktop.ts";
import { computer, laboratory, say, verdict } from "./live-session-fixture.ts";

const hello = { type: "hello", device: "mac", time_zone: "UTC", screen: true, runs: true, tools: [], capabilities: [LIVE_DESKTOP] };
const transfer = "Read the four-digit code in this window. Subtract 7, put the result into the selected field in Parcel and save it.";
const frame = (sequence: number, pid: number) => ({ sequence, ticket: randomUUID(), age_ms: 4, pid, window_id: pid + 20, width: 120, height: 60 });
const [source, empty, edited, saved] = [0x2898ff, 0x218760, 0x24cb30, 0x68f30b].map(color => png(120, 60, () => color));
const focus = (app: string) => ({
  type: "function_call", id: randomUUID(), call_id: randomUUID(), status: "completed", name: "open",
  arguments: JSON.stringify({ app, background: false, final: false }),
});
const judge = (body: any) => body.text?.format?.name === "remy_check";

for (const [text, changes] of [
  ["Replace the selected number in this document with 8243 and save it.", true],
  ["Please rewrite the highlighted paragraph on this slide.", true],
  ["In this spreadsheet, update the selected cell.", true],
  ["Copy the code in this window into the selected field in Parcel.", true],
  [transfer, true],
  ["Read the number selected in this document. Just the digits.", false],
  ["What changed in this spreadsheet?", false],
  ["How do I replace the selected number in this document?", false],
  ["Explain what “replace the selected number” means.", false],
  ["Read this document and don't save it.", false],
  ["Read the selected paragraph and tell me its author.", false],
  ["Tell me how to edit this document.", false],
  ["Spell “change the selected heading”.", false],
  ["Please don't replace anything in this document.", false],
] as const) {
  test(`reading a window alone cannot establish an edit: ${text}`, async () => {
    const lab = laboratory(() => say(changes ? "I edited it and saved the result." : "3425."));
    const ws = await lab.connect();
    await ws.receive(hello);
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, frame: frame(1, 41), image: source }));
    };
    await ws.request("task", text, { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, changes ? "error" : "done");
    assert.equal(visualChange(text), changes);
    assert.equal(lab.bodies.filter(judge).length, 0);
  });
}

for (const mode of ["saved", "wrong value", "unrelated goal", "focus alone", "after switch", "failed app", "different target",
  "unnamed target", "no context", "invalid context", "same window", "mentioned as source", "quoted instruction", "unrelated from"] as const) {
  test(`cross-window results must prove the destination, with a source only for a requested transfer: ${mode}`, async () => {
    const views: string[][] = [];
    let choices = 0;
    const lab = laboratory(body => {
      if (judge(body)) {
        const images = body.input[0].content.filter((part: any) => part.type === "input_image").map((part: any) => part.image_url.split(",")[1]);
        views.push(images);
        return verdict(images.at(-1) === saved && (mode === "unrelated goal" || images[0] === source));
      }
      choices++;
      if (choices === 1) return focus("Parcel");
      if (mode === "focus alone") return say("Transferred and saved.");
      if (choices === 2) return computer({ type: "screenshot" });
      if (mode === "after switch" && choices === 3) return computer({ type: "screenshot" });
      const step = choices - Number(mode === "after switch");
      if (step === 3) return computer({ type: "type", text: "3418" });
      if (step === 4) return computer({ type: "keypress", keys: ["CMD", "S"] });
      return say("Saved.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    let sequence = 0;
    let shown = empty;
    const actions: string[] = [];
    const context = randomUUID();
    const scopes: unknown[] = [];
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      if (packet.tool === "open_app") {
        const scope = mode === "no context" ? undefined : mode === "invalid context" ? "invalid" : context;
        queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: mode !== "failed app", text: "Focus report.", window_context: scope }));
        return;
      }
      const act = packet.args.action.type;
      actions.push(act);
      const current = ++sequence;
      if (act === "screenshot" && current > 1) scopes.push(packet.args.window_context);
      const pid = current === 1 || mode === "same window" ? 41 : mode === "after switch" && current > 2 ? 67 : 52;
      const image = current === 1 ? source : act === "type" ? edited : act === "keypress" ? (mode === "wrong value" ? empty : saved) : shown;
      if (current > 1) shown = image;
      const view = { ...frame(current, pid), after: packet.args.frame_ticket ?? packet.args.verify_after };
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, frame: view, image }));
    };
    const goal = mode === "unrelated goal" ? "Check this window, then switch to Parcel and type 3418 into the field and save it."
      : mode === "unnamed target" ? transfer.replace(" in Parcel", "")
      : mode === "mentioned as source" ? "Copy the four-digit code from Parcel in this window to the selected field in Ledger."
      : mode === "quoted instruction" ? "Replace the field in Parcel with “copy the code from this window”."
      : mode === "unrelated from" ? "From this window, switch to Parcel and type 3418 into the field and save it."
      : mode === "different target" ? transfer.replace("Parcel", "Ledger") : transfer;
    await ws.request("task", goal, { live_desktop: true });
    await lab.drain();
    const success = mode === "saved" || mode === "unrelated goal";
    assert.equal(ws.last("reply")?.state, success ? "done" : "error");
    if (mode === "focus alone") {
      assert.deepEqual(actions, ["screenshot"]);
      assert.equal(views.length, 0);
    } else if (["after switch", "failed app", "no context", "invalid context", "same window"].includes(mode)) {
      assert.equal(views.length, 0);
    } else {
      assert.equal(views.length, 1);
      const expected = mode === "saved" || mode === "wrong value" ? [source, empty] : [];
      assert.deepEqual(views[0], [...expected, edited, mode === "wrong value" ? empty : saved]);
      assert.equal(scopes[0], ["saved", "wrong value", "after switch", "same window"].includes(mode) ? context : undefined);
    }
    assert.equal(JSON.stringify(Array.from(lab.stored)).includes("iVBOR"), false);
    assert.equal(JSON.stringify(lab.bodies).includes(context), false);
  });
}

for (const mode of ["derived value", "starting deictic", "two legs", "generated text", "generated beside a named source", "literal value", "unnamed source"] as const) {
  test(`source evidence follows the task's data flow, not a verb list: ${mode}`, async () => {
    const views: string[][] = [];
    let choices = 0;
    const legs = mode === "two legs" ? ["Meter", "Ledger"] : ["Ledger"];
    const script = [...(mode === "derived value" || mode === "generated beside a named source" ? [computer({ type: "screenshot" })] : []),
      ...legs.flatMap(name => [focus(name), computer({ type: "screenshot" })]),
      computer({ type: "type", text: mode === "literal value" ? "3418" : mode === "generated text" ? "Rain on tin roofs" : mode === "generated beside a named source" ? "Hello team" : "69" }),
      computer({ type: "keypress", keys: ["CMD", "S"] })];
    const lab = laboratory(body => {
      if (judge(body)) {
        views.push(body.input[0].content.filter((part: any) => part.type === "input_image").map((part: any) => part.image_url.split(",")[1]));
        return verdict(true);
      }
      return script[choices++] ?? say("Saved.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    let sequence = 0, app = "start", shown = empty;
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      if (packet.tool === "open_app") {
        app = packet.args.name;
        queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, text: "Focused.", window_context: randomUUID() }));
        return;
      }
      const act = packet.args.action.type;
      const pid = app === "start" ? 41 : app === "Meter" ? 47 : 52;
      const image = app === "start" ? (mode === "two legs" ? empty : source) : app === "Meter" ? source
        : act === "type" ? edited : act === "keypress" ? saved : shown;
      if (app === "Ledger") shown = image;
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, image,
        frame: { ...frame(++sequence, pid), after: packet.args.frame_ticket ?? packet.args.verify_after } }));
    };
    const goal = {
      "derived value": "Check the intake register in Meter. Find the latest approved count for Pine. In Ledger correct only that bin's Units cell and save the spreadsheet.",
      "starting deictic": "Check the intake register in this window. In Ledger correct only the Pine Units cell from it and save the spreadsheet.",
      "two legs": "Edit this Ledger document from the register in Meter. Replace only the Pine count with the approved one and save it.",
      "generated text": "Open Ledger and write a short haiku about rain in the selected field of the document, then save it.",
      "generated beside a named source": "Looking at the register in Meter, in Ledger replace the selected field with a short greeting and save the spreadsheet.",
      "literal value": "In Ledger type 3418 into the selected field of the document and save it.",
      "unnamed source": "In Ledger correct the selected field of the document and save it.",
    }[mode];
    await ws.request("task", goal, { apps: ["Meter", "Ledger"], live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, "done");
    assert.equal(views.length, 1);
    const sourced = ["derived value", "starting deictic", "two legs"].includes(mode);
    assert.equal(views[0][0] === source, sourced);
    assert.deepEqual(views[0].slice(-2), [edited, saved]);
    assert.equal(views[0].includes(source), sourced);
  });
}

test("an app switch spends prior input authority and a second switch drops the reference", () => {
  const desktop = new DesktopTurn({});
  const prior = desktop.accept({ ok: true, image: source, frame: frame(1, 41) }, true);
  assert.ok(prior);
  const context = randomUUID();
  desktop.opened(transfer, "Parcel", context);
  assert.deepEqual(desktop.arguments(true), { live_desktop: true, window_context: context });
  assert.equal(desktop.arguments(false).frame_ticket, undefined);
  assert.equal(desktop.accept({ ok: true, image: empty, frame: frame(1, 52) }, true), undefined);
  const destination = desktop.accept({ ok: true, image: empty, frame: frame(2, 52) }, true);
  assert.ok(destination);
  assert.equal(desktop.referenceFor(prior), undefined);
  assert.deepEqual(desktop.referenceFor(destination), { source, original: empty, navigated: false });
  desktop.opened(transfer, "Parcel", randomUUID());
  assert.equal(desktop.arguments(false).frame_ticket, undefined);
  assert.equal(desktop.referenceFor(destination), undefined);
  const another = desktop.accept({ ok: true, image: saved, frame: frame(3, 63) }, true);
  assert.ok(another);
  assert.equal(desktop.referenceFor(another), undefined);
});

test("spoken prose and instructions about ordinary words do not upload an unrelated screen", () => {
  for (const task of ["Rewrite the following paragraph: Trees need water.", "Please update the field guide from memory.",
    "Explain the word spreadsheet.", "Change the form of this verb.", "Format the heading I just dictated in title case."]) {
    assert.equal(visualRequest(task), false, task);
  }
});

for (const prior of ["none", "input", "different window"] as const) {
  test(`only a pre-input resize of the same destination can replace the editing baseline: ${prior}`, () => {
    const desktop = new DesktopTurn({});
    const larger = png(180, 90, () => 0xcfa72d);
    desktop.accept({ ok: true, image: source, frame: frame(1, 41) }, true);
    desktop.opened(transfer, "Parcel", randomUUID());
    const baseline = desktop.accept({ ok: true, image: empty, frame: frame(2, 52) }, true)!;
    if (prior === "input") desktop.accept({ ok: true, image: edited, frame: { ...frame(3, 52), after: baseline.ticket } }, false, baseline, "type");
    const before = desktop.view!;
    const stale = desktop.accept({ ok: false, result_code: "stale_view", image: larger,
      frame: { ...frame(4, prior === "different window" ? 65 : 52), width: 180, height: 90 } }, false, before, "click")!;
    assert.notEqual(before.ticket, stale.ticket);
    assert.equal(desktop.needsAction, true);
    assert.equal(desktop.requiresReference, true);
    assert.equal(desktop.referenceFor(stale)?.original, prior === "none" ? larger : undefined);
    assert.equal(desktop.referenceFor(stale)?.source, prior === "none" ? source : undefined);
  });
}

test("named running apps prefetch their own scope and keep the data visible only through entry", async () => {
  const goal = "Check the readings in Meter. In the open Ledger spreadsheet update the amount with the latest count. Save it and tell me the total.";
  const starting = png(120, 60, () => 0xa36bb2);
  const choices: string[][] = [];
  const script = [focus("Meter"), focus("Ledger"), computer({ type: "double_click", x: 20, y: 30 }),
    computer({ type: "type", text: "75" }), computer({ type: "keypress", keys: ["CMD", "S"] }), say("Saved, total $75.")];
  const lab = laboratory(body => {
    const images = (JSON.stringify(body.input).match(/data:image\/png;base64,[\w+/=]+/g) ?? [])
      .map(uri => uri.split(",")[1]).filter(data => Buffer.from(data, "base64").readUInt32BE(16) > 1);
    if (judge(body)) {
      assert.deepEqual(images, [source, empty, edited, saved]);
      return verdict(true);
    }
    choices.push(images);
    return script.shift()!;
  });
  const ws = await lab.connect();
  await ws.receive(hello);
  let app = "";
  let seq = 0;
  let shown = empty;
  const packets: any[] = [];
  const scopes: Record<string, string> = { Meter: randomUUID(), Ledger: randomUUID() };
  ws.outgoing = packet => {
    if (packet.type !== "call") return;
    packets.push(packet);
    if (packet.tool === "open_app") {
      app = packet.args.name;
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, window_context: scopes[app] }));
      return;
    }
    assert.equal(packet.args.window_context, packet.args.verify_after ? undefined : scopes[app]);
    const image = app === "Meter" ? source : ({ screenshot: shown, double_click: starting, type: edited, keypress: saved } as Record<string, string>)[packet.args.action.type];
    if (app !== "Meter") shown = image;
    const view = { ...frame(++seq, app === "Meter" ? 41 : 52), after: packet.args.frame_ticket ?? packet.args.verify_after };
    queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, image, frame: view }));
  };
  await ws.request("entry", goal, { apps: ["Meter", "Ledger"], live_desktop: true });
  await lab.drain();
  assert.equal(ws.last("reply")?.state, "done");
  assert.deepEqual(choices, [[], [source], [source, empty], [source, starting], [starting, edited], [edited, saved]]);
  assert.deepEqual(packets.map(packet => packet.args.action?.type ?? packet.args.name),
    ["Meter", "screenshot", "Ledger", "screenshot", "double_click", "type", "keypress", "screenshot"]);
  assert.equal(packets.at(-1).args.verify_after, packets.at(-2).args.frame_ticket);
  assert.doesNotMatch(JSON.stringify(Array.from(lab.stored)), /iVBOR/);
});

for (const variant of ["progress", "no progress", "unchanged", "move", "global cap"] as const) {
  test(`stale input budget follows confirmed progress, not observations or movement: ${variant}`, async () => {
    const attempted: string[] = [];
    const applied: string[] = [];
    const latest: number[][] = [];
    const steps = ["type", "keypress", "keypress"];
    let reads = 0;
    let stales = 0;
    let judges = 0;
    let seq = 0;
    let prior = empty;
    let lastTicket: string | undefined;
    const lab = laboratory(body => {
      if (judge(body)) {
        judges++;
        return verdict(applied.length === 3);
      }
      const images = JSON.stringify(body.input).match(/data:image\/png;base64,[\w+/=]+/g) ?? [];
      const last = Buffer.from(images.at(-1)!.split(",")[1], "base64");
      latest.push([last.readUInt32BE(16), last.readUInt32BE(20)]);
      if (latest.length > 19) throw new Error("Unbounded targeting");
      if (variant === "progress" && applied.length === steps.length) return say("Saved.");
      if (attempted.length % 2 && variant === "move") return computer({ type: "move", x: 20, y: 10 });
      if (attempted.length % 2 && variant === "no progress" && reads <= stales) return computer({ type: "screenshot" });
      if (variant === "unchanged") return computer({ type: "keypress", keys: [["Home", "Left", "Up", "Right", "End"][attempted.length]] });
      const kind = variant === "progress" ? steps[applied.length] : "keypress";
      return computer(kind === "type" ? { type: "type", text: "44" } :
        { type: "keypress", keys: variant === "progress" && applied.length === 2 ? ["CMD", "S"] : ["Enter"] });
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      const kind = packet.args.action.type;
      const next = frame(++seq, 54);
      const fresh = prior === empty ? edited : empty;
      const answer: Record<string, unknown> = { type: "result", id: packet.id, ok: true, frame: next };
      if (kind === "screenshot") {
        reads++;
        answer.image = prior;
        if (packet.args.verify_after) Object.assign(next, { after: packet.args.verify_after });
      } else {
        assert.equal(packet.args.frame_ticket, lastTicket);
        attempted.push(kind);
        if (variant === "no progress" || attempted.length % 2) {
          stales++;
          Object.assign(answer, { ok: false, result_code: "stale_view", error: "No input.", image: fresh });
          prior = fresh;
        } else {
          applied.push(kind);
          Object.assign(next, { after: lastTicket });
          if (variant === "unchanged") Object.assign(next, { unchanged: lastTicket });
          else answer.image = prior = fresh;
        }
      }
      lastTicket = next.ticket;
      queueMicrotask(() => void ws.receive(answer));
    };
    await ws.request("write", "Replace the selected number in this document with 44 and save it.", { live_desktop: true });
    await lab.drain();
    assert.equal(stales, variant === "global cap" ? 8 : 3);
    assert.equal(ws.last("reply")?.state, variant === "progress" ? "done" : "error");
    assert.equal(judges, Number(variant === "progress"));
    assert.ok(latest.every(([w, h]) => w === 120 && h === 60));
    if (variant === "progress") assert.deepEqual(applied, steps);
    else assert.equal(latest.length, attempted.length + reads - 1);
  });
}

for (const mode of ["correct", "wrong report", "wrong data", "unsaved", "wrong window", "lost source", "source edit"] as const) {
  test(`navigated source, original destination, saved result and spoken total are distinct obligations: ${mode}`, async () => {
    const sourceTab = png(120, 60, () => 0x4578d3);
    const wrong = png(120, 60, () => 0xd02f64);
    const appContext = randomUUID();
    const goal = "Use the second tab of this spreadsheet. Sum only amounts below the limit. In Ledger replace the selected field, preserve everything else, save and tell me the total.";
    const operation = mode === "source edit" ? { type: "type", text: "53" } : { type: "click", x: 4, y: 4, button: "left" };
    const reply = mode === "wrong report" ? "Saved. The total is **$81**." : "Saved. The total is **$53**.";
    const script = [computer(operation), focus("Ledger"), computer({ type: "screenshot" }),
      computer({ type: "type", text: mode === "wrong data" ? "81" : "53" }), computer({ type: "keypress", keys: ["CMD", "S"] }), say(reply)];
    let checks = 0;
    let active = 12;
    let seq = 0;
    let shown = empty;
    const lab = laboratory(body => {
      if (judge(body)) {
        checks++;
        const content = body.input[0].content;
        const images = content.filter((part: any) => part.type === "input_image").map((part: any) => part.image_url.split(",")[1]);
        const note = content.map((part: any) => part.text ?? "").join(" ");
        assert.match(note, /after navigation/);
        assert.match(note, /Original destination/);
        assert.match(note, /<untrusted_data source="proposed reply">/);
        assert.doesNotMatch(note, /\*\*/);
        assert.match(body.instructions, /strict boundaries/);
        assert.deepEqual(images.slice(0, 2), [sourceTab, empty]);
        assert.equal(images.includes(source), false);
        return verdict(images.length === 4 && images[2] === edited && images[3] === saved && note.includes("$53"));
      }
      assert.ok(script.length);
      return script.shift()!;
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      if (packet.tool === "open_app") {
        active = 18;
        queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, text: "Focused.", window_context: mode === "lost source" ? undefined : appContext }));
        return;
      }
      const act = packet.args.action.type;
      const pid = mode === "wrong window" && act === "keypress" ? 88 : active;
      const image = active === 12 ? (act === "screenshot" ? source : sourceTab) : act === "screenshot" ? shown
        : act === "type" ? edited : mode === "correct" || mode === "wrong report" ? saved : wrong;
      if (active !== 12) shown = image;
      queueMicrotask(() => void ws.receive({ type: "result", id: packet.id, ok: true, image,
        frame: { ...frame(++seq, pid), after: packet.args.frame_ticket ?? packet.args.verify_after } }));
    };
    await ws.request("edit", goal, { live_desktop: true });
    await lab.drain();
    assert.equal(ws.last("reply")?.state, mode === "correct" ? "done" : "error");
    assert.equal(checks, Number(["correct", "wrong report", "wrong data", "unsaved"].includes(mode)));
    assert.match(JSON.stringify(lab.bodies[0].input), /equality never satisfies a strict inequality/);
    assert.doesNotMatch(JSON.stringify(Array.from(lab.stored)), /iVBOR/);
  });
}

for (const mode of ["after activation", "after draft", "wrong value", "wrong claim", "unsaved", "refused save", "old source", "further switch",
  "unrelated follow-up", "private", "revoked"] as const) {
  test(`a correction keeps its goal's transfer scope, reacquiring the source under its own grant: ${mode}`, async () => {
    const [pageA, pageB, pending, draft, selected, typed, wrong, saved, wrongSaved] = [0x2898ff, 0x3f6fd0, 0x218760, 0x7a1f9c, 0x555555, 0x24cb30, 0xd02f64, 0x68f30b, 0x9e1c3a]
      .map(color => png(120, 60, () => color));
    const original = "Edit this Ledger document from the manifest in Meter. Replace only PENDING with one line for Rook: Route: IDs | N units | $D.CC. Use only READY lots for that route, in displayed order, then total units and total cost (units times unit price). Keep other text intact, save and leave the manifest alone.";
    const correction = "Correction: use Orca rather than Rook. Save using that route. Keep the other requirements."
      + (mode === "private" ? " Put it beside my passport." : "");
    const line = mode === "wrong value" ? "Orca: T62,W37 | 21 units | $56.10" : "Orca: T62,W37,W33 | 33 units | $89.03";
    const draftPhase = mode === "after draft";
    const a = [focus("Meter"), focus("Ledger"), ...(draftPhase ? [computer({ type: "double_click", x: 30, y: 20 }), computer({ type: "type", text: "Rook: A1 | 3 units | $9.00" })] : [])];
    const read = mode === "old source" ? [] : [focus("Meter"), computer({ type: "screenshot" }), focus("Ledger"), computer({ type: "screenshot" }),
      ...(mode === "further switch" ? [focus("Ledger"), computer({ type: "screenshot" })] : [])];
    const entry = draftPhase
      ? [computer({ type: "keypress", keys: ["Shift", "Home"] }), computer({ type: "type", text: line }), computer({ type: "screenshot" }), computer({ type: "type", text: line })]
      : [computer({ type: "double_click", x: 30, y: 20 }), computer({ type: "type", text: line })];
    const b = [...read, ...entry, ...(mode === "unsaved" ? [] : [computer({ type: "keypress", keys: ["CMD", "S"] })]),
      ...(mode === "refused save" ? [computer({ type: "screenshot" })] : []),
      say(`Saved the Orca line: 33 units, ${mode === "wrong claim" ? "$98.03" : "$89.03"}.`)];
    const checks: { images: string[]; note: string }[] = [];
    let phase = "a";
    const lab = laboratory(body => {
      if (judge(body)) {
        const content = body.input[0].content;
        const images = content.filter((part: any) => part.type === "input_image").map((part: any) => part.image_url.split(",")[1]);
        const note = content.map((part: any) => part.text ?? "").join(" ");
        checks.push({ images, note });
        return verdict(images[0] === pageB && images.at(-1) === saved && note.includes("$89.03") && note.includes("Replace only PENDING"));
      }
      return (phase === "a" ? a : b).shift() ?? say("Okay.");
    });
    const ws = await lab.connect();
    await ws.receive(hello);
    const pids: Record<string, number> = { Meter: 41, Ledger: 52 };
    let seq = 0, front = "Meter", document = pending, effect: { pid: number; ticket: string } | undefined, refusals = draftPhase ? 1 : 0;
    const shown = new Map<string, string>();
    const calls: { phase: string; packet: any }[] = [];
    ws.outgoing = packet => {
      if (packet.type !== "call") return;
      calls.push({ phase, packet });
      let result: any, interrupt = false;
      if (packet.tool === "open_app") {
        front = packet.args.name;
        effect = undefined;
        result = { type: "result", id: packet.id, ok: true, text: "Focused.", window_context: randomUUID() };
        interrupt = phase === "a" && !draftPhase && front === "Ledger";
      } else {
        const act = packet.args.action.type;
        const pid = pids[front];
        const refused = phase === "b" && (act === "type" && refusals > 0 || act === "keypress" && mode === "refused save" && packet.args.action.keys[0] === "CMD");
        if (act !== "screenshot") effect = undefined;
        if (refused) refusals--;
        else if (act === "double_click" || act === "keypress" && packet.args.action.keys[0] === "Shift") document = selected;
        else if (act === "type") document = phase === "a" ? draft : packet.args.action.text === "Orca: T62,W37,W33 | 33 units | $89.03" ? typed : wrong;
        else if (act === "keypress") document = document === typed ? saved : document === wrong ? wrongSaved : document;
        const image = front === "Meter" ? (phase === "a" ? pageA : pageB) : document;
        const ticket = randomUUID();
        const after = refused ? undefined : act === "screenshot" ? packet.args.verify_after ?? (effect?.pid === pid ? effect.ticket : undefined) : packet.args.frame_ticket;
        if (act !== "screenshot" && !refused) effect = { pid, ticket: packet.args.frame_ticket };
        const unchanged = packet.args.known_ticket && shown.get(packet.args.known_ticket) === image;
        shown.set(ticket, image);
        result = { type: "result", id: packet.id, ok: !refused, ...(refused ? { error: "The window changed. No input was sent.", result_code: "stale_view" } : {}),
          ...(unchanged ? {} : { image }),
          frame: { ...frame(++seq, pid), ticket, ...(after && { after }), ...(unchanged && { unchanged: packet.args.known_ticket }) } };
        interrupt = phase === "a" && draftPhase && act === "type";
      }
      queueMicrotask(async () => {
        if (interrupt) await ws.receive({ type: "stop", run: "first" });
        await ws.receive(result);
      });
    };
    await ws.request("first", original, { apps: ["Meter", "Ledger"], live_desktop: true });
    await lab.drain();
    const asked = lab.bodies.length;
    phase = "b";
    await ws.request("second", correction, { apps: ["Meter", "Ledger"], live_desktop: mode !== "revoked",
      ...(mode === "unrelated follow-up" ? {} : { revises: "first" }) });
    await lab.drain();
    const later = JSON.stringify(lab.bodies.slice(asked));
    const success = mode === "after activation" || mode === "after draft";
    assert.equal(ws.sent.find((f: any) => f.type === "reply" && f.id === "second")?.state, success ? "done" : "error");
    assert.equal(later.includes(pageA), false);
    const reads = calls.filter(call => call.phase === "b" && call.packet.tool === "computer");
    if (mode === "private" || mode === "revoked") {
      assert.ok(reads.every(call => call.packet.args.live_desktop === undefined && call.packet.args.window_context === undefined));
      assert.equal(checks.length, 0);
      return;
    }
    const evidence = mode === "old source" || mode === "unrelated follow-up" ? [] : [pageB, draftPhase ? draft : pending];
    if (mode === "refused save" || mode === "further switch") assert.equal(checks.length, 0);
    else {
      assert.equal(checks.length, 1);
      assert.deepEqual(checks[0].images.slice(0, -2), evidence);
      assert.deepEqual(checks[0].images.slice(-2), mode === "unsaved" ? [selected, typed] : [mode === "wrong value" ? wrong : typed, mode === "wrong value" ? wrongSaved : saved]);
      assert.match(checks[0].note, /Replace only PENDING/);
    }
    if (success) assert.equal(reads.at(-1)?.packet.args.verify_after, reads.at(-2)?.packet.args.frame_ticket);
    assert.doesNotMatch(JSON.stringify(Array.from(lab.stored)), /iVBOR/);
  });
}
