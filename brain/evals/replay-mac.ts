import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { computer, say, verdict } from "../test/live-session-fixture.ts";
import { png } from "./desktop-pixels.ts";
import { desktopSession } from "./desktop-session.ts";

globalThis.fetch = async () => { throw new Error("No external network in replay."); };
const report = console.log;
console.log = () => {};
const width = 320, height = 160;
const blue = 0x136aed, green = 0x1aae62, gray = 0x8894a2, gold = 0xffaa00;
const board = (target: number, selected: number) => png(width, height, (x, y) => {
  const row = Math.floor(y / 80), col = Math.floor(x / 80);
  const tile = row * 4 + col;
  if (Math.hypot(x % 80 - 40, y % 80 - 40) >= 28) return 0xf1f5f9;
  if (selected === tile) return green;
  if (target === tile) return blue;
  return tile % 2 === 0 ? gray : gold;
});
const picture = (body: any): string | undefined => JSON.stringify(body.input).match(/data:image\/png;base64,[a-z0-9+/=]+/ig)?.at(-1)?.split(",")[1];
function find(image: string, color: number) {
  const data = Buffer.from(image, "base64");
  assert.equal(data.readUInt32BE(16), width);
  const pixels = inflateSync(data.subarray(41, 41 + data.readUInt32BE(33)));
  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (pixels.readUIntBE(y * (width * 3 + 1) + 1 + x * 3, 3) !== color) continue;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return maxX < 0 ? undefined : { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) };
}

type Packet = Record<string, any>;
const trials = ["navigate", "relayout", "correction", "revoke"] as const;
async function replay(scenario: typeof trials[number], seed: number) {
  const live = (event: Packet) => send({ type: "live", event });
  const said = (delta: string, start_ms: number, end_ms: number) => live({ type: "session.input_transcript.delta", delta, start_ms, end_ms });
  const delegate = (id: string, offset_ms: number) => live({ type: "session.delegation.created", delegation: { id, target: "client" }, offset_ms });
  let target = seed % 8, selected = -1;
  let stage = 0, writes = 0, interrupted = false, retry = false, corrected = false;
  const stamps: Record<string, number> = {};
  let session = false;
  const mark = (key: string) => { stamps[key] ??= performance.now(); };
  const update = (front = true) => send({
    type: "window", pid: 6701, window_id: 5207, app: "Boards", width, height, front, png: board(target, selected),
  });
  const { send, events, close, lab, origin } = await desktopSession(async (body, signal) => {
    if (lab.bodies.length > 10) throw new Error("Decision bound reached");
    const image = picture(body);
    if (!image) return computer({ type: "screenshot" });
    if (isJudge(body)) return verdict(!!find(image, green) && !find(image, blue));
    if (find(image, green)) return say("Selected.");
    const point = find(image, blue);
    if (!point) return say("No blue shape is visible.");
    if (stage++ === 0) {
      mark("decision");
      if (scenario === "relayout") {
        target = (target + 3) % 8;
        update();
        mark("relayout");
      } else if (scenario === "correction") {
        mark("bargeIn");
        send({ type: "audio", ms: 80, level: 0.15 });
        await delay(85);
        mark("correction");
        said("Actually the other one.", 2000, 2400);
        delegate("replacement", 2400);
        send({ type: "audio", ms: 800, level: 0 });
        target = (target + 5) % 8;
        update();
        await delay(3000, undefined, { signal });
      } else if (scenario === "revoke") {
        send({ type: "permissions", screen: false, control: true });
        await delay(3000, undefined, { signal });
      }
    } else {
      retry = JSON.stringify(body.input).includes("view changed before dispatch");
      corrected = JSON.stringify(body.input).includes("A correction interrupted this previous goal");
    }
    await delay(35, undefined, { signal });
    return computer({ type: "click", ...point, button: "left" });
  }, 16_000);
  const forward = origin.outgoing!;
  origin.outgoing = (frame) => {
    forward(frame);
    if (frame.type === "call") mark("firstRead");
  };
  let result: Packet | undefined;
  try {
    for await (const event of events) {
      if (event.type === "boot") {
        send({ type: "permissions", screen: true, control: true });
        send({ type: "quiet", value: true });
        send({ type: "window", pid: 6702, window_id: 5208, app: "Notebook", width, height, png: board(-1, -1) });
        update(false);
        send({ type: "session", active: true });
      } else if (event.type === "session" && event.active) {
        session = true;
        mark("onset");
        send({ type: "audio", ms: 120, level: 0.25 });
        said("Switch to Boards and select", 0, 420);
        mark("delegated");
        delegate("original", 420);
      } else if (event.type === "focus") {
        assert.equal(event.pid, 6701);
        mark("focus");
        await delay(90);
        said(" the blue shape.", 460, 680);
        mark("endSpeech");
        send({ type: "audio", ms: 900, level: 0 });
      } else if (event.type === "wire") {
        const f = event.frame;
        if (f.type === "request") {
          if (f.revises) mark("replacement");
          else {
            assert.equal(f.early_app, "Boards");
            assert.equal(f.text, "Switch to Boards and select the blue shape.");
          }
        }
        if (f.type === "request.stop" || f.type === "stop") {
          interrupted = true;
          mark("stop");
        }
      } else if (event.type === "playback" && stamps.bargeIn && !event.enabled) mark("muted");
      else if (event.type === "input") {
        mark("input");
        assert.equal(event.pid, 6701);
        assert.equal(event.window_id, 5207);
        assert.equal(event.action.type, "click");
        writes++;
        const { x, y } = event.action;
        if (Math.hypot(x % 80 - 40, y % 80 - 40) < 28) selected = 4 * Math.floor(y / 80) + Math.floor(x / 80);
        update();
        if (selected === target) mark("effect");
        send({ type: "effect", id: event.id, ok: true, text: "Clicked." });
      } else if (event.type === "session" && !event.active && session) {
        assert.equal(scenario, "revoke");
        send({ type: "stats" });
      } else if (event.type === "reply" && event.id === (scenario === "correction" ? "replacement" : "original")) {
        if (scenario !== "revoke") {
          assert.equal(event.state, "done");
          mark("answer");
          send({ type: "stats" });
        }
      } else if (event.type === "stats") {
        result = event;
        break;
      }
    }
    assert.ok(result, `No outcome: ${scenario}, ${Object.keys(stamps).join(", ")}`);
  } finally {
    await close();
  }
  assert.ok(stamps.focus < stamps.endSpeech);
  if (scenario === "revoke") {
    assert.ok(interrupted && !result.active);
    assert.equal(writes, 0);
  } else {
    assert.equal(selected, target);
    assert.equal(writes, 1);
    assert.ok(stamps.answer >= stamps.effect && result.samples >= 2);
    if (scenario === "relayout") assert.ok(retry);
    if (scenario === "correction") assert.ok(interrupted && corrected && stamps.muted && stamps.input > stamps.replacement);
  }
  const timings = Object.fromEntries(Object.entries(stamps).map(([key, t]) => [key, +(t - stamps.onset).toFixed(2)]));
  return { scenario, seed, writes, models: lab.bodies.length, samples: result.samples, relative_ms: timings };
}

const isJudge = (body: any) => body.text?.format?.name === "remy_check";
const n = Number(process.argv[2] ?? 1);
assert.ok(Number.isInteger(n) && n > 0 && n <= 20);
for (let i = 0; i < n; i++) for (const trial of trials) report(JSON.stringify(await replay(trial, i)));
