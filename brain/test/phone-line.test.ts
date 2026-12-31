import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Step } from "../src/phone/errand.ts";
import { Line, type LineDeps } from "../src/phone/line.ts";
import type { Call, Line as Said } from "../src/phone/store.ts";
import { TwilioError, type PlacedCall } from "../src/phone/twilio.ts";
import { PhoneError, type Socket } from "../src/phone/voice.ts";
import { callStop } from "../src/runs.ts";
import { farewell } from "../src/phone/words.ts";
import { memorySql } from "./sqlite.ts";

const REMY = "+14157362100", HIM = "+14157362199", STORE = "+14157362150", PIN = "482913";
const ACCOUNT = { sid: "AC" + "0".repeat(32), authToken: "token", number: REMY, api: "https://api.twilio.test" };
const BASE = "https://brain.test";
/** 9:30 on a Thursday morning in San Francisco. */
const MORNING = Date.UTC(2026, 0, 15, 17, 30);

/** One end of a socket pair: `sent` is what the code under test sent, `say` is the other side talking. */
class Wire implements Socket {
  readonly sent: any[] = [];
  closed?: number;
  readyState = 1;
  private readonly listeners: Record<string, ((event: any) => void)[]> = {};
  reply?: (message: any, wire: Wire) => void;
  send(data: string) {
    if (this.readyState > 1) throw new TypeError("closed");
    const message = JSON.parse(data);
    this.sent.push(message);
    this.reply?.(message, this);
  }
  close(code = 1000) {
    if (this.readyState > 1) return;
    this.closed = code;
    this.end();
  }
  addEventListener(type: string, listener: (event: any) => void) { (this.listeners[type] ??= []).push(listener); }
  say(message: unknown) { for (const listener of this.listeners.message ?? []) listener({ data: JSON.stringify(message) }); }
  end() {
    if (this.readyState > 1) return;
    this.readyState = 3;
    for (const listener of this.listeners.close ?? []) listener({});
  }
  of(type: string) { return this.sent.filter((message) => (message.type ?? message.event) === type); }
}

const LOUD = Buffer.alloc(160, 0x00).toString("base64"), SILENT = Buffer.alloc(160, 0xff).toString("base64");

/** Lets promises, Web Crypto and mocked timers all move until `done`. */
async function until(done: () => unknown, why = "condition") {
  for (const started = performance.now(); performance.now() - started < 5_000;) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never happened: ${why}`);
}
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 100) {
    mock.timers.tick(Math.min(100, left));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function setup(t: { after(done: () => void): void }, options: Partial<LineDeps> & { steps?: Step[] } = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: MORNING });
  t.after(() => mock.timers.reset());
  const lives: Wire[] = [], homes: Wire[] = [], placed: PlacedCall[] = [], ended: string[] = [], frames: any[] = [], logs: string[] = [], alarms: number[] = [];
  const records: { call: Call; lines?: Said[] }[] = [];
  const state = { window: true, type: "landline" as string | undefined, away: false, consent: "voice" as "voice" | "app" | undefined, live: true, twilio: undefined as unknown, call: "in-progress", steps: options.steps ?? [], asked: [] as Said[][] };
  const sql = memorySql();
  const deps: LineDeps = {
    sql, account: ACCOUNT, base: BASE, secret: "server secret",
    twilio: {
      place: async (call) => {
        if (state.twilio) throw state.twilio;
        placed.push(call);
        return "CA" + String(placed.length).padStart(32, "f");
      },
      end: async (sid) => { ended.push(sid); }, call: async (sid) => ({ sid, status: state.call, direction: "", from: "", to: "" }), lineType: async () => state.type,
    },
    live: async () => {
      if (!state.live) throw new Error("down");
      const wire = new Wire();
      wire.reply = (message, self) => { if (message.type === "phone.start") queueMicrotask(() => self.say({ type: "session.started", session: { id: "live_1" } })); };
      lives.push(wire);
      return wire;
    },
    remy: async () => { const wire = new Wire(); homes.push(wire); return wire; },
    home: {
      context: async () => ({ talk: [{ who: "you", text: "Remind me about the lease" }], timeZone: "America/Los_Angeles" }),
      show: async (shown) => { frames.push(...shown); for (const { type, call } of shown as any[]) if (state.window && type === "phone.call" && call.state === "starting" && !call.starts_at) queueMicrotask(() => void line.message({ type: "phone.call.shown", id: "w", call: call.id })); }, call: async (call, lines) => { records.push({ call, lines }); },
      consent: async () => state.consent, away: async () => state.away, gone: async () => true,
    },
    next: async (_row, lines) => { state.asked.push(lines); return state.steps.shift() ?? { do: "wait" }; },
    report: async () => ({ summary: "You asked about the lease.", follow_ups: ["Reply to Dana"] }),
    alarm: (at) => { alarms.push(at); }, wait: (work) => { work.catch((error) => { logs.push(`failed ${error}`); }); }, log: (event, fields) => { logs.push(`${event} ${JSON.stringify(fields ?? {})}`); },
    ...options,
  };
  const line = new Line(deps);
  return { line, deps, lives, homes, placed, ended, frames, logs, records, state, alarms };
}
type World = ReturnType<typeof setup>;

const sidOf = (n: number) => "CA" + String(n).padStart(32, "a");
const hook = (line: Line, kind: string, fields: Record<string, string>, call: string | null = null) => line.webhook(kind, call, new URLSearchParams({ AccountSid: ACCOUNT.sid, ...fields }));
const ring = (line: Line, n = 1, from = HIM) => hook(line, "voice", { CallSid: sidOf(n), From: from, To: REMY, Direction: "inbound" });
const ready = async (line: Line, more: Record<string, unknown> = {}) => {
  const reply = await line.message({ type: "phone.set", id: "s", changes: { owner_number: HIM, pin: PIN, owner_name: "Sam Rivera", callback_number: HIM, ...more } });
  assert.equal(reply.type, "phone", JSON.stringify(reply));
};
const ticketOf = (twiml: string) => /name="ticket" value="([^"]+)"/.exec(twiml)?.[1];
function stream(line: Line, sid: string, ticket: string | undefined, format: unknown = { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 }) {
  const wire = new Wire();
  line.stream(wire);
  wire.say({ event: "connected", protocol: "Call", version: "1.0.0" });
  wire.say({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1", callSid: sid, mediaFormat: format, customParameters: { ticket } } });
  return wire;
}
const type = (wire: Wire, digits: string) => { for (const digit of digits) wire.say({ event: "dtmf", dtmf: { track: "inbound_track", digit } }); };
const media = (wire: Wire, payload: string, times = 1) => { for (let i = 0; i < times; i++) wire.say({ event: "media", media: { track: "inbound", payload } }); };
/** He calls, types his PIN and is talking with Remy. */
async function talking(world: World, n = 1) {
  const phone = stream(world.line, sidOf(n), ticketOf(await ring(world.line, n)));
  type(phone, PIN);
  await until(() => world.lives.at(-1)?.of("phone.start").length && world.homes.length, "talking");
  return { phone, live: world.lives.at(-1)!, home: world.homes.at(-1)! };
}
const delegate = (live: Wire, words: string, id = `d${Math.random()}`) => {
  live.say({ type: "session.input_transcript.delta", delta: words, start_ms: 0, end_ms: 500 });
  live.say({ type: "session.delegation.created", offset_ms: 600, delegation: { id, target: "client" } });
  return id;
};
const spoken = (live: Wire) => live.of("session.commentary.append").map((message) => message.content);

test("nobody gets in before he sets a number and PIN, or from another phone, and strangers can't run up his bill", async (t) => {
  const { line, lives, homes } = setup(t);
  assert.match(await ring(line, 1), /can't take calls from this number.*<Hangup\/>/);
  await ready(line);
  assert.match(await ring(line, 2, "+12127362100"), /can't take calls/);
  assert.match(await ring(line, 3, "anonymous"), /can't take calls/);
  const answers: string[] = [];
  for (let n = 4; n < 12; n++) answers.push(await ring(line, n, `+1212736210${n % 10}`));
  assert.match(answers.at(-1)!, /<Reject reason="busy"\/>/);
  assert.match(await hook(line, "voice", { CallSid: sidOf(20), From: HIM, To: "+14157360000" }), /<Reject/);
  assert.match(await line.webhook("voice", null, new URLSearchParams({ AccountSid: "AC" + "9".repeat(32), CallSid: sidOf(21), From: HIM, To: REMY })), /<Reject/);
  assert.equal(lives.length + homes.length, 0);
});

test("a copy of an old request from Twilio never opens a call, even one that was turned away", async (t) => {
  const world = setup(t);
  assert.match(await ring(world.line, 1), /can't take calls/);
  await ready(world.line);
  assert.doesNotMatch(await ring(world.line, 1), /<Stream/);
  assert.match(await ring(world.line, 2), /<Stream/);
  await hook(world.line, "status", { CallSid: sidOf(2), CallStatus: "completed", CallDuration: "3" });
  const [call] = (world.line.phone() as any).calls;
  await world.line.message({ type: "phone.call.delete", id: "d", call: call.id });
  assert.doesNotMatch(await ring(world.line, 2), /<Stream/);
});

test("until the PIN is right, nothing of his is loaded and none of the caller's sound leaves", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const phone = stream(world.line, sidOf(1), ticketOf(await ring(world.line)));
  assert.equal(phone.of("media").length > 0, true, "a tone asks for the PIN");
  media(phone, LOUD, 50);
  type(phone, "111222");
  await until(() => world.logs.some((line) => line.startsWith("phone_pin_wrong")));
  assert.equal(world.homes.length, 0);
  assert.equal(world.lives.flatMap((live) => live.sent).length, 0);
  type(phone, PIN);
  await until(() => world.lives.at(-1)?.of("phone.start").length);
  const [start] = world.lives.at(-1)!.of("phone.start");
  assert.match(JSON.stringify(start.input), /Remind me about the lease/);
  assert.equal(JSON.stringify(world.frames).includes(PIN), false);
  assert.equal(world.logs.join().includes(PIN), false);
  media(phone, LOUD, 3);
  await until(() => world.lives.at(-1)!.of("session.input_audio.append").length === 3);
});

test("three wrong PINs end the call; five lock the line, and Remy calls his real number back", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const phone = stream(world.line, sidOf(1), ticketOf(await ring(world.line)));
  for (let i = 1; i <= 3; i++) {
    type(phone, "111222");
    await until(() => world.logs.filter((line) => line.startsWith("phone_pin_wrong")).length === i);
  }
  await until(() => phone.closed !== undefined);
  assert.match(await hook(world.line, "after", { CallSid: sidOf(1) }), /PIN isn't right.*<Hangup/);
  await hook(world.line, "status", { CallSid: sidOf(1), CallStatus: "completed", CallDuration: "20" });
  const second = stream(world.line, sidOf(2), ticketOf(await ring(world.line, 2)));
  for (let i = 4; i <= 5; i++) {
    type(second, "111222");
    await until(() => world.logs.filter((line) => line.startsWith("phone_pin_wrong")).length === i);
  }
  await until(() => second.closed !== undefined);
  await hook(world.line, "status", { CallSid: sidOf(2), CallStatus: "completed", CallDuration: "20" });
  assert.ok((world.line.phone() as any).locked_until);
  assert.match(await ring(world.line, 3), /I'll call you right back/);
  await pass(5_100);
  await until(() => world.placed.length === 1);
  assert.equal(world.placed[0].to, HIM);
  assert.match(world.placed[0].twiml, /Press any key, then type your PIN/);
  assert.equal(world.placed[0].twiml.includes("wrong PIN"), false, "voicemail hears nothing about it");
  assert.match(await ring(world.line, 4), /locked for now/);
  const call = /call=([\w-]+)/.exec(world.placed[0].twiml)![1];
  const joined = await hook(world.line, "key", { CallSid: world.placed.length ? "CA" + "1".padStart(32, "f") : "", Digits: "1" }, call);
  assert.ok((world.line.phone() as any).locked_until, "a key alone unlocks nothing");
  const back = stream(world.line, world.placed.length ? "CA" + "1".padStart(32, "f") : "", ticketOf(joined));
  assert.equal(world.homes.length, 0);
  type(back, PIN);
  await until(() => world.homes.length === 1, "the PIN lets him in");
  assert.equal((world.line.phone() as any).locked_until, undefined);
});

test("typing nothing gets a spoken question once, then a goodbye", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const phone = stream(world.line, sidOf(1), ticketOf(await ring(world.line)));
  await pass(6_100);
  assert.equal(phone.closed, 1000);
  const again = await hook(world.line, "after", { CallSid: sidOf(1) });
  assert.match(again, /Type your PIN/);
  const second = stream(world.line, sidOf(1), ticketOf(again));
  await pass(25_100);
  assert.equal(second.closed, 1000);
  assert.match(await hook(world.line, "after", { CallSid: sidOf(1) }), /didn't get your PIN.*<Hangup/);
});

test("an audio connection needs this call's ticket, once, in the right format", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const ticket = ticketOf(await ring(world.line));
  assert.equal(stream(world.line, sidOf(1), "wrong").closed, 1008);
  assert.equal(stream(world.line, sidOf(2), ticket).closed, 1008);
  assert.equal(stream(world.line, sidOf(1), ticket, { encoding: "audio/x-l16", sampleRate: 16000 }).closed, 1008);
  const phone = stream(world.line, sidOf(1), ticket);
  assert.equal(phone.closed, undefined);
  assert.equal(stream(world.line, sidOf(1), ticket).closed, 1008);
  assert.match(await ring(world.line), /<Hangup/, "the same webhook sent again while the call goes on");
  const quiet = new Wire();
  world.line.stream(quiet);
  await pass(5_100);
  assert.equal(quiet.closed, 1008);
});

test("what he asks goes to his own Remy and the answer comes back on the same request", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const { live, home } = await talking(world);
  const first = delegate(live, "What's on my calendar tomorrow?");
  await pass(500);
  await until(() => home.of("request").length === 1);
  const [request] = home.of("request");
  assert.deepEqual([request.text, request.via, request.final], ["What's on my calendar tomorrow?", "voice", true]);
  const second = delegate(live, "And the weather?");
  await pass(500);
  await until(() => home.of("request").length === 2);
  home.say({ type: "turn", turn: { id: "1", who: "you", text: "What's on my calendar tomorrow?" } });
  home.say({ type: "reply", id: home.of("request")[1].id, text: "Sunny, 64.", state: "done" });
  home.say({ type: "reply", id: request.id, text: "Lunch with Dana at noon.", state: "done" });
  await until(() => spoken(live).length === 2);
  assert.deepEqual(live.of("session.commentary.append").map((message) => [message.content, message.delegation_id]), [["Sunny, 64.", second], ["Lunch with Dana at noon.", first]]);
  assert.ok(world.frames.some((frame) => frame.type === "turn"), "his open window sees the conversation");
});

test("a send can be approved by voice, and what needs the app waits there and still works after he hangs up", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const { live, home, phone } = await talking(world);
  delegate(live, "Email Dana that I'm late");
  await pass(500);
  await until(() => home.of("request").length === 1);
  home.say({ type: "confirm", id: "c1", prompt: "Gmail: Send Dana “I'm running late”?", app: "Gmail", kind: "send", expires_at: Date.now() + 300_000 });
  home.say({ type: "reply", id: home.of("request")[0].id, text: "Gmail: Send Dana…", state: "confirm" });
  await until(() => spoken(live).length === 1);
  assert.match(spoken(live)[0], /clear yes or no.*isn't done yet.*I'm running late/);
  assert.equal((world.line.phone() as any).requests.length, 0);
  world.state.consent = "app";
  delegate(live, "Delete the lunch event");
  await pass(500);
  await until(() => home.of("request").length === 2);
  home.say({ type: "confirm", id: "c2", prompt: "Delete Lunch with Dana?", app: "Calendar", kind: "delete", expires_at: Date.now() + 300_000 });
  home.say({ type: "reply", id: home.of("request")[1].id, text: "Delete Lunch with Dana?", state: "confirm" });
  await until(() => (world.line.phone() as any).requests.length === 1);
  assert.match(spoken(live)[1], /needs a tap in the Remy app/);
  phone.say({ event: "stop" });
  await hook(world.line, "status", { CallSid: sidOf(1), CallStatus: "completed", CallDuration: "60" });
  assert.equal(home.closed, undefined);
  assert.equal((await world.line.message({ type: "phone.request.answer", id: "m", request: "c2", yes: true })).type, "phone");
  assert.deepEqual(home.of("confirm.answer"), [{ type: "confirm.answer", id: "c2", yes: true }]);
  home.say({ type: "confirm.cleared", id: "c2", outcome: "yes" });
  await until(() => home.closed !== undefined);
  assert.deepEqual((world.line.phone() as any).requests, []);
  assert.equal((await world.line.message({ type: "phone.request.answer", id: "m", request: "c2", yes: true })).error, "gone");
});

test("talking over Remy cuts it off at once, and a lost voice session comes back with what was said", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const { live, phone } = await talking(world);
  live.say({ type: "session.output_transcript.delta", delta: "Tomorrow you have lunch", start_ms: 0, end_ms: 900 });
  for (let i = 0; i < 40; i++) live.say({ type: "session.output_audio.delta", delta: Buffer.alloc(800, 0x00).toString("base64") });
  const before = phone.of("media").length;
  assert.ok(before < 20, `only a little sound is ahead of him, not ${before} frames`);
  for (let i = 0; i < 12; i++) { media(phone, LOUD); await pass(20); }
  assert.equal(phone.of("clear").length, 1);
  const cut = phone.of("media").length;
  await pass(500);
  assert.equal(phone.of("media").length, cut, "the rest of what Remy was saying is gone");
  await pass(1_000);
  live.end();
  await pass(500);
  await until(() => world.lives.length === 2 && world.lives[1].of("phone.start").length);
  assert.match(JSON.stringify(world.lives[1].of("phone.start")[0].input), /Tomorrow you have lunch.*line dropped/);
});

test("a dropped audio connection rejoins the same call, and a call that ends is written up once", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const { phone, live } = await talking(world);
  live.say({ type: "session.input_transcript.delta", delta: "What about the lease?", start_ms: 0, end_ms: 900 });
  await pass(1_000);
  phone.end();
  const back = await hook(world.line, "after", { CallSid: sidOf(1) });
  const again = stream(world.line, sidOf(1), ticketOf(back));
  await until(() => world.lives.at(-1) !== live && world.lives.at(-1)!.of("phone.start").length);
  assert.match(JSON.stringify(world.lives.at(-1)!.of("phone.start")[0].input), /What about the lease.*line dropped/);
  assert.equal(again.of("media").length, 0, "no second PIN");
  for (let i = 0; i < 2; i++) await hook(world.line, "status", { CallSid: sidOf(1), CallStatus: "completed", CallDuration: "95" });
  const done = world.records.filter(({ lines }) => lines);
  assert.equal(done.length, 1);
  assert.deepEqual([done[0].call.state, done[0].call.outcome, done[0].call.seconds, done[0].call.summary, done[0].call.follow_ups], ["done", "answered", 95, "You asked about the lease.", ["Reply to Dana"]]);
  assert.equal(done[0].lines!.some((said) => said.who === "you" && said.text === "What about the lease?"), true);
  assert.match(await hook(world.line, "after", { CallSid: sidOf(1) }), /<Hangup/);
  assert.equal(JSON.stringify(world.records).includes("ticket"), false);
});

test("he can call as often as he likes once he's typed his PIN", async (t) => {
  const world = setup(t);
  await ready(world.line);
  for (let n = 1; n <= 9; n++) {
    const { phone } = await talking(world, n);
    phone.end();
    await hook(world.line, "status", { CallSid: sidOf(n), CallStatus: "completed", CallDuration: "5" });
  }
});

test("when the voice model can't be reached he hears why, and goodbye ends the call", async (t) => {
  const world = setup(t);
  await ready(world.line);
  world.state.live = false;
  const phone = stream(world.line, sidOf(1), ticketOf(await ring(world.line)));
  type(phone, PIN);
  await until(() => world.homes.length);
  await pass(8_500);
  await until(() => phone.closed !== undefined, "gave up");
  assert.match(await hook(world.line, "after", { CallSid: sidOf(1) }), /lost my voice connection/);
  await hook(world.line, "status", { CallSid: sidOf(1), CallStatus: "completed", CallDuration: "9" });
  world.state.live = true;
  const next = await talking(world, 2);
  next.live.say({ type: "session.input_transcript.delta", delta: "Okay, bye.", start_ms: 0, end_ms: 300 });
  await pass(5_500);
  assert.equal(next.phone.closed, 1000);
  assert.match(await hook(world.line, "after", { CallSid: sidOf(2) }), /<Response><Hangup\/>/);
});

test("a long call outlives any number of lost voice sessions, as long as each comes back", async (t) => {
  const world = setup(t);
  await ready(world.line, { day_minutes: 60 });
  const { phone } = await talking(world);
  for (let drop = 1; drop <= 8; drop++) {
    for (let i = 0; i < 7; i++) { await pass(10_000); media(phone, LOUD, 20); media(phone, SILENT, 30); }
    const before = world.lives.length;
    world.lives.at(-1)!.end();
    await pass(300);
    await until(() => world.lives.length > before && world.lives.at(-1)!.of("phone.start").length, `back after drop ${drop}`);
  }
  assert.equal(phone.closed, undefined);
});

test("a silent line, his daily minutes and a lost webhook all end a call", async (t) => {
  const world = setup(t);
  await ready(world.line, { day_minutes: 5 });
  const { phone } = await talking(world);
  await pass(101_000);
  assert.equal(phone.closed, 1000);
  world.state.call = "completed";
  await world.line.tick();
  assert.equal(world.records.filter(({ lines }) => lines).length, 1);
  await talking(world, 2);
  await hook(world.line, "status", { CallSid: sidOf(2), CallStatus: "completed", CallDuration: "280" });
  assert.match(await ring(world.line, 3), /today's phone minutes/);
});

test("sound that drops and comes back leaves him the rest of his minutes, and no more", async (t) => {
  const world = setup(t);
  await ready(world.line, { day_minutes: 5 });
  const { phone } = await talking(world);
  const chat = async (wire: Wire, seconds: number) => { for (let i = 0; i < seconds / 10; i++) { await pass(10_000); media(wire, LOUD, 20); media(wire, SILENT, 30); } };
  await chat(phone, 120);
  phone.end();
  const again = stream(world.line, sidOf(1), ticketOf(await hook(world.line, "after", { CallSid: sidOf(1) }, world.line.store.bySid(sidOf(1))!.id)));
  await chat(again, 170);
  assert.equal(again.closed, undefined, "ten seconds are left");
  await pass(11_000);
  assert.equal(again.closed, 1000);
});

test("a goodbye ends the call, and asking Remy not to hang up doesn't", () => {
  for (const words of ["Bye", "No, bye.", "I can't talk now, goodbye Remy", "Okay hang up", "Thanks, talk to you later!"]) assert.equal(farewell(words), true, words);
  for (const words of ["Don't hang up.", "Wait, don't say goodbye", "Please do not hang up", "One thing before you hang up", "Never say bye"]) assert.equal(farewell(words), false, words);
});

const ERRAND = { kind: "business" as const, who: "Main Street Hardware", number: "(415) 736-2150", purpose: "To ask if you have a DeWalt 20 volt charger in stock.", source_url: "https://mainsthardware.example/contact", asked: true };
/** Remy has dialed the store and they've answered. */
async function calling(world: World) {
  await ready(world.line, { calls_for_you: true });
  const call = await world.line.propose(ERRAND);
  await pass(8_100);
  await until(() => world.placed.length === 1);
  const sid = "CA" + "1".padStart(32, "f");
  await until(() => world.line.store.get(call.id)?.inner.sid);
  await hook(world.line, "status", { CallSid: sid, CallStatus: "in-progress" }, call.id);
  const phone = stream(world.line, sid, ticketOf(world.placed[0].twiml));
  await until(() => world.lives.at(-1)?.of("phone.start").length);
  return { id: call.id, sid, phone, live: world.lives.at(-1)! };
}

test("an older live acknowledgment cannot hide a question that failed to reach Home", async (t) => {
  const world = setup(t, { steps: [{ do: "ask", question: "Which color?" }] });
  const { line, deps, records, placed } = world;
  const deliver = deps.home.call, held = Promise.withResolvers<void>();
  let waiting = false, missed = false;
  deps.home.call = async (call, lines) => {
    if (call.state === "dialing") throw new Error("disconnected before answer");
    if (call.state === "live" && !call.questions) {
      waiting = true;
      await held.promise;
    }
    if (call.questions && !missed) {
      missed = true;
      throw new Error("disconnected");
    }
    await deliver(call, lines);
  };
  const { id, live } = await calling(world);
  assert.ok(waiting);
  delegate(live, "What color would you like?");
  await pass(500);
  await until(() => missed && line.store.get(id)?.inner.untold, "the missed question");
  held.resolve();
  await pass(100);
  await line.tick();
  const questions = records.flatMap(({ call }) => call.questions ?? []);
  assert.deepEqual(questions.map(({ text }) => text), ["Which color?"]);
  assert.ok(questions[0].expires_at > Date.now());
  assert.equal(line.store.untold(Date.now()).length, 0);
  assert.equal(placed.length, 1);
});

test("a menu that talks while Remy presses a key can't make it lose the key", async (t) => {
  const world = setup(t, { steps: [{ do: "press", digits: "1w2" }] });
  await ready(world.line, { calls_for_you: true });
  const { phone, live } = await calling(world);
  const speak = () => { for (let i = 0; i < 20; i++) live.say({ type: "session.output_audio.delta", delta: LOUD }); };
  speak();
  delegate(live, "For sales press 1, then 2");
  await pass(500);
  await until(() => phone.of("dtmf").length === 1);
  const cleared = phone.of("clear").length;
  const talkOver = async () => { media(phone, SILENT, 30); await pass(400); speak(); media(phone, LOUD, 12); await pass(40); };
  await talkOver();
  assert.equal(phone.of("clear").length, cleared, "a clear now would delete the key");
  phone.say({ event: "mark", mark: { name: phone.of("mark")[0].mark.name } });
  await talkOver();
  assert.equal(phone.of("clear").length, cleared + 1, "once the keys are out, talking over Remy stops it again");
});

test("a call he asked for is shown first, says what it is before listening, and reports back", async (t) => {
  const world = setup(t, { steps: [{ do: "press", digits: "2" }, { do: "ask", question: "The 20 volt is $79. Hold one?" }, { do: "finish", outcome: "answered", summary: "They have three, $79 each, and close at 6.", follow_ups: ["Pick up the charger"] }] });
  await ready(world.line, { calls_for_you: true });
  const shown = await world.line.propose(ERRAND);
  assert.deepEqual([shown.state, shown.number, shown.purpose, shown.starts_at], ["starting", STORE, "ask if you have a DeWalt 20 volt charger in stock", MORNING + 8_000]);
  await pass(7_900);
  assert.equal(world.placed.length, 0);
  await world.line.message({ type: "phone.call.answer", id: "x", call: shown.id, yes: false });
  await pass(1_000);
  assert.equal(world.placed.length, 0, "he stopped it");

  const { id, sid, phone, live } = await calling(world);
  const { twiml, seconds, to } = world.placed[0];
  assert.deepEqual([to, seconds], [STORE, 600]);
  assert.match(twiml, /AI assistant calling for Sam Rivera\. This call is being transcribed\. I'm calling to ask if you have a DeWalt 20 volt charger in stock\. Is it okay to continue\?.*<Connect><Stream/);
  assert.equal(twiml.includes("<Record"), false);
  assert.equal(world.homes.length, 0, "a call to someone else never reaches his accounts");
  assert.match(JSON.stringify(live.of("phone.start")[0].input), /The task: ask if you have a DeWalt/);

  delegate(live, "For sales press 2");
  await pass(500);
  await until(() => phone.of("dtmf").length === 1);
  assert.match(world.state.asked[0].at(-1)!.text, /For sales press 2/, "the next step is decided with the words that asked for it");
  assert.equal(phone.of("dtmf")[0].dtmf.digits, "2");
  delegate(live, "It's 79 dollars, want me to hold one?");
  await pass(500);
  await until(() => world.line.store.get(id)?.questions?.length);
  const [question] = world.line.store.get(id)!.questions!;
  await world.line.message({ type: "phone.call.reply", id: "r", call: id, question: question.id, text: "No thanks, just checking" });
  assert.match(spoken(live).at(-1), /No thanks, just checking/);
  delegate(live, "We have three and close at six");
  await pass(500);
  await pass(6_500);
  await until(() => phone.closed !== undefined);
  assert.match(await hook(world.line, "after", { CallSid: sid }, id), /You can reach Sam Rivera at 4 1 5, 7 3 6, 2 1 9 9\. Thank you\. Goodbye\..*<Hangup/);
  await hook(world.line, "status", { CallSid: sid, CallStatus: "completed", CallDuration: "80" }, id);
  const done = world.records.filter(({ lines }) => lines).at(-1)!;
  assert.deepEqual([done.call.outcome, done.call.summary, done.call.follow_ups], ["answered", "They have three, $79 each, and close at 6.", ["Pick up the charger"]]);
  assert.deepEqual(done.lines!.map(({ who }) => who).filter((who) => who === "you"), []);
  assert.match(done.lines![0].text, /AI assistant calling for Sam Rivera/);
});

test("someone who doesn't want an AI call is let go, their words are dropped, and they're never called again", async (t) => {
  const world = setup(t, { steps: [{ do: "finish", outcome: "declined", summary: "They said no.", follow_ups: [] }] });
  const { id, sid, live } = await calling(world);
  delegate(live, "No, I don't want to be transcribed");
  await pass(7_500);
  await hook(world.line, "status", { CallSid: sid, CallStatus: "completed", CallDuration: "20" }, id);
  assert.deepEqual(world.line.store.lines(id), []);
  assert.match(world.records.at(-1)!.call.summary!, /won't call this number again/);
  await assert.rejects(world.line.propose(ERRAND), /asked not to be called/);
  await world.line.wipe();
  await ready(world.line, { calls_for_you: true });
  await assert.rejects(world.line.propose(ERRAND), /asked not to be called/);
});

test("calls that need his tap wait for it, and a yes covers only what he was shown", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  for (const [change, warned] of [[{ asked: false }, undefined], [{ source_url: undefined }, /couldn't find a page/], [{}, /looks like a cell phone/]] as const) {
    world.state.type = warned?.source.includes("cell") ? "mobile" : "landline";
    const call = await world.line.propose({ ...ERRAND, ...change });
    assert.equal(call.state, "asking");
    if (warned) assert.match(call.warning!, warned);
  }
  await pass(20_000);
  assert.equal(world.placed.length, 0);
  assert.equal(world.line.store.waiting().length, 1, "a newer call replaces one he hasn't answered");
  const [row] = world.line.store.waiting();
  assert.equal((await world.line.message({ type: "phone.call.answer", id: "a", call: row.id, yes: true, action: "old" })).error, "changed");
  assert.equal((await world.line.message({ type: "phone.call.answer", id: "a", call: row.id, yes: true, action: row.action })).type, "phone.call");
  assert.equal(world.placed.length, 1);
  assert.equal((await world.line.message({ type: "phone.call.answer", id: "a", call: row.id, yes: true, action: row.action })).error, "gone");
  await hook(world.line, "status", { CallSid: "CA" + "1".padStart(32, "f"), CallStatus: "no-answer" }, row.id);
  assert.equal(world.line.store.get(row.id)!.summary, "Main Street Hardware didn't answer.");
  await assert.rejects(world.line.propose(ERRAND), /as often as it may/);
  const person = await world.line.propose({ ...ERRAND, kind: "contact", who: "Dana", number: "415 736 2151" });
  assert.deepEqual([person.state, person.consent], ["asking", "needed"]);
  const answer = { type: "phone.call.answer", id: "b", call: person.id, yes: true, action: person.action };
  assert.equal((await world.line.message(answer)).error, "need_consent");
  assert.equal((await world.line.message({ ...answer, consent: true })).type, "phone.call");
});

test("a yes that comes after hours doesn't dial", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  mock.timers.setTime(new Date("2026-12-22T03:59:00Z").getTime());
  const call = await world.line.propose({ ...ERRAND, asked: false });
  mock.timers.setTime(new Date("2026-12-22T04:01:00Z").getTime());
  const { call: shown } = await world.line.message({ type: "phone.call.answer", id: "a", call: call.id, yes: true, action: call.action });
  assert.equal(shown.state, "cancelled");
  assert.match(shown.summary, /outside 9 in the morning to 8 in the evening/);
  assert.equal(world.placed.length, 0);
});

test("stopping a call while Twilio is still placing it hangs it up", async (t) => {
  const sid = "CA" + "1".padStart(32, "f"), ended: string[] = [];
  let placed: ((sid: string) => void) | undefined;
  const world = setup(t, { twilio: { place: () => new Promise((resolve) => { placed = resolve; }), end: async (one) => { ended.push(one); }, call: async () => undefined, lineType: async () => "landline" } });
  await ready(world.line, { calls_for_you: true });
  const call = await world.line.propose(ERRAND);
  await pass(8_100);
  await until(() => placed);
  await world.line.message({ type: "phone.call.stop", id: "x", call: call.id });
  assert.deepEqual(ended, []);
  assert.deepEqual(await world.line.stopCalls({ who: "Main Street Hardware" }), [{ who: call.who, dialed: true, unsure: true }], "Twilio hasn't said which call to hang up yet");
  placed!(sid);
  await until(() => ended.length);
  assert.deepEqual(ended, [sid]);
  await hook(world.line, "status", { CallSid: sid, CallStatus: "completed" }, call.id);
  assert.match(world.line.store.get(call.id)!.summary!, /You stopped this call/);
});

test("stopping every call reaches one that is counting down and one that is live, and leaves his own call with Remy", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  await talking(world);
  const first = await world.line.propose(ERRAND);
  assert.deepEqual(await world.line.stopCalls(), [{ who: first.who, dialed: false }]);
  await pass(9_000);
  assert.deepEqual([world.line.store.get(first.id)!.state, world.placed.length], ["cancelled", 0]);
  const second = await world.line.propose(ERRAND);
  await pass(8_100);
  await until(() => world.placed.length);
  assert.deepEqual(await world.line.stopCalls(), [{ who: second.who, dialed: true }]);
  assert.equal(world.ended.length, 1);
  assert.equal(world.line.store.open().length, 2, "his own call goes on, and the other ends when Twilio says so");
  assert.equal(world.ended.includes(sidOf(1)), false);
});

test("Remy refuses calls it shouldn't make", async (t) => {
  const world = setup(t);
  await ready(world.line);
  await assert.rejects(world.line.propose(ERRAND), /is off/);
  assert.equal((await world.line.message({ type: "phone.set", id: "s", changes: { calls_for_you: true } })).type, "phone");
  for (const [number, why] of [["911", /emergency/], ["+44 20 7946 0958", /only call US/], ["900 736 2100", /charges extra/], [HIM, /his own number/]] as const) await assert.rejects(world.line.propose({ ...ERRAND, number }), (error) => error instanceof PhoneError && why.test(error.message));
  await assert.rejects(world.line.propose({ ...ERRAND, number: "808 736 2100" }), /outside 9 in the morning/, "7:30 in Honolulu");
  for (const type of [undefined, "premium", "unknown", "pager"]) {
    world.state.type = type;
    await assert.rejects(world.line.propose(ERRAND), /couldn't confirm what kind/);
  }
  world.state.type = "landline";
  mock.timers.setTime(MORNING + 11 * 60 * 60_000);
  await assert.rejects(world.line.propose(ERRAND), /outside 9 in the morning/);
});

test("a call Twilio refuses fails plainly, and one it may have placed isn't placed again", async (t) => {
  const world = setup(t);
  await ready(world.line);
  world.state.twilio = new TwilioError(400, 21215);
  assert.match(String((await world.line.message({ type: "phone.ring", id: "r" })).error), /didn't go through/);
  world.state.twilio = new Error("timed out");
  const reply = await world.line.message({ type: "phone.ring", id: "r2" }) as any;
  assert.equal(reply.call.state, "dialing");
  assert.match(String((await world.line.message({ type: "phone.ring", id: "r3" })).error), /already on a call with him/);
  const late = await hook(world.line, "key", { CallSid: sidOf(7), Digits: "5" }, reply.call.id);
  assert.ok(ticketOf(late), "the call that did go out still works");
});

test("Remy calls him with a result when nothing of his is open, but not in quiet hours or when he's said no", async (t) => {
  const world = setup(t, { steps: [{ do: "finish", outcome: "voicemail", summary: "It went to voicemail.", follow_ups: [] }] });
  world.state.away = true;
  const { id, sid, live } = await calling(world);
  await world.line.message({ type: "phone.set", id: "s", changes: { call_me: true } });
  delegate(live, "Please leave a message after the tone");
  await pass(1_000);
  assert.match(await hook(world.line, "after", { CallSid: sid }, id), /<Response><Hangup\/>/, "no message is left");
  await hook(world.line, "status", { CallSid: sid, CallStatus: "completed", CallDuration: "20" }, id);
  assert.equal(world.placed.length, 2);
  assert.equal(world.placed[1].to, HIM);
  assert.equal(world.placed[1].twiml.includes("voicemail"), false);
  await hook(world.line, "status", { CallSid: "CA" + "2".padStart(32, "f"), CallStatus: "no-answer" }, /call=([\w-]+)/.exec(world.placed[1].status)![1]);
  mock.timers.setTime(MORNING + 14 * 60 * 60_000);
  await assert.rejects(world.line.callHim("something", false), /doesn't want calls now/);
  world.line.ringAt(Date.now() + 60_000, "Take the bread out");
  await pass(61_000);
  await world.line.tick();
  assert.equal(world.placed.length, 3, "a call he asked for ignores quiet hours");
});

test("settings are checked and the PIN never comes back", async (t) => {
  const { line } = setup(t);
  const set = (changes: Record<string, unknown>) => line.message({ type: "phone.set", id: "s", changes });
  for (const [changes, error] of [[{ pin: "123456" }, "weak_pin"], [{ owner_number: "911" }, "bad_number"], [{ owner_number: REMY }, "bad_number"], [{ quiet: { from: "25:00", to: "08:00" } }, "bad_hours"], [{ day_minutes: 500 }, "bad_minutes"],
    [{ owner_name: "  " }, "bad_name"], [{ calls_for_you: true }, "need_name"], [{ calls_for_you: true, owner_name: "Sam Rivera" }, "need_callback"]] as const) assert.equal((await set(changes)).error, error);
  const reply = await set({ pin: PIN, owner_number: "(415) 736-2199" }) as any;
  assert.deepEqual([reply.phone.pin_set, reply.phone.owner_number, reply.phone.pin], [true, HIM, undefined]);
  assert.equal(JSON.stringify(reply).includes("hash"), false);
  assert.equal((await line.message({ type: "phone.call.get", id: "g", call: "none" })).error, "not_found");
});

const ended = (line: Line, sid: string, id?: string, seconds = "60", status = "completed") => hook(line, "status", { CallSid: sid, CallStatus: status, CallDuration: seconds }, id ?? null);
const placedSid = (n: number) => "CA" + String(n).padStart(32, "f");

test("whoever picks up when Remy calls him gets nothing without the PIN, and he can't be called before he sets one", async (t) => {
  const world = setup(t);
  assert.equal((await world.line.message({ type: "phone.set", id: "s", changes: { owner_number: HIM } })).type, "phone");
  await assert.rejects(world.line.callHim("Dana replied", true), /and a PIN/);
  assert.throws(() => world.line.ringAt(Date.now() + 60_000, "Dana replied"), /and a PIN/);
  await ready(world.line);
  const call = await world.line.callHim("Dana replied about the lease", true);
  const phone = stream(world.line, placedSid(1), ticketOf(await hook(world.line, "key", { CallSid: placedSid(1), Digits: "1" }, call.id)));
  media(phone, LOUD, 20);
  type(phone, "111222");
  await until(() => world.logs.some((line) => line.startsWith("phone_pin_wrong")));
  assert.deepEqual([world.homes.length, world.lives.flatMap((live) => live.sent).length], [0, 0]);
  type(phone, PIN);
  await until(() => world.homes.length === 1 && world.lives.at(-1)!.of("phone.start").length);
  assert.match(JSON.stringify(world.lives.at(-1)!.of("phone.start")[0].input), /Dana replied about the lease/);
});

test("a call set for later isn't made to a number he changed it to since", async (t) => {
  const world = setup(t);
  await ready(world.line);
  world.line.ringAt(Date.now() + 60_000, "Take the bread out");
  await ready(world.line, { owner_number: "+14157362188" });
  await pass(61_000);
  await world.line.tick();
  assert.equal(world.placed.length, 0);
});

test("once a call is over for Remy, Twilio's request for it sent again opens nothing", async (t) => {
  const world = setup(t);
  await ready(world.line);
  const ticket = ticketOf(await ring(world.line));
  const [{ id }] = world.line.store.open();
  await world.line.message({ type: "phone.call.stop", id: "x", call: id });
  assert.equal(ticketOf(await ring(world.line)), undefined);
  assert.equal(stream(world.line, sidOf(1), ticket).closed, 1008);
  await ended(world.line, sidOf(1));
  const phone = stream(world.line, sidOf(2), ticketOf(await ring(world.line, 2)));
  for (let i = 1; i <= 3; i++) {
    type(phone, "111222");
    await until(() => world.logs.filter((line) => line.startsWith("phone_pin_wrong")).length === i);
  }
  await until(() => phone.closed !== undefined);
  assert.equal(ticketOf(await ring(world.line, 2)), undefined, "three wrong PINs are the end of that call");
});

test("a call dials by itself only after a window shows it, and otherwise waits for his tap", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  world.state.window = false;
  const proposing = world.line.propose(ERRAND);
  await pass(3_000);
  const call = await proposing;
  assert.deepEqual([call.state, call.starts_at], ["asking", undefined]);
  await pass(20_000);
  assert.equal(world.placed.length, 0);
  const slow = world.line.propose(ERRAND);
  await until(() => world.line.store.waiting().some((row) => row.state === "starting"));
  const [{ id }] = world.line.store.waiting(), after = new Line(world.deps);
  mock.timers.setTime(Date.now() + 12_000);
  const late = await after.message({ type: "phone.call.shown", id: "w", call: id }) as any;
  assert.equal(late.call.state, "asking", "a window that comes too late, after a restart");
  await pass(9_000);
  await slow;
  assert.equal(world.placed.length, 0);
});

test("a call he asks for on the phone dials only after Remy has told him who and why", async (t) => {
  const asking = async () => {
    const world = setup(t);
    world.state.window = false;
    await ready(world.line, { calls_for_you: true });
    const { phone, live, home } = await talking(world);
    delegate(live, "Call Main Street Hardware about the charger");
    await pass(500);
    await until(() => home.of("request").length);
    const call = await world.line.propose({ ...ERRAND, request: home.of("request")[0].id, spoken: true });
    assert.deepEqual([call.state, call.starts_at], ["starting", undefined]);
    const shown = await world.line.message({ type: "phone.call.shown", id: "w", call: call.id }) as any;
    assert.equal(shown.call.starts_at, undefined, "a window can't stand in for telling him");
    assert.ok(spoken(live).some((text) => /about to call .* at 4 1 5, 7 3 6, 2 1 5 0, to ask if you have/.test(text)));
    return { world, phone, live, state: () => world.line.store.get(call.id)!.state, says: (text: string) => live.say({ type: "session.output_transcript.delta", delta: text, start_ms: 0, end_ms: 500 }) };
  };
  const told = await asking();
  told.says("Let me check the main point. Okay, calling Main Street Hardware ");
  await pass(1_500);
  assert.equal(told.world.line.store.waiting()[0].starts_at, undefined, "who, but not why");
  told.says("to ask about the DeWalt charger. Say stop if you don't want that. ");
  await pass(1_500);
  assert.equal(told.world.line.store.waiting()[0].starts_at, undefined, "written, but not heard yet");
  await pass(10_000);
  assert.ok(told.world.line.store.waiting()[0].starts_at);
  await pass(8_100);
  assert.deepEqual([told.state(), told.world.placed.length], ["dialing", 1]);
  const cut = await asking();
  cut.phone.end();
  assert.equal(cut.state(), "asking", "the sound went before Remy said it");
  const half = await asking();
  half.says("Calling Main Street Hardware about the DeWalt charger in stock. ");
  await pass(1_500);
  half.phone.end();
  await pass(20_000);
  assert.deepEqual([half.state(), half.world.placed.length], ["asking", 0], "the sound went before he heard all of it");
  const gone = await asking();
  assert.equal((await gone.world.line.propose({ ...ERRAND, number: "(415) 736-2151", request: "a call that is over", spoken: true })).state, "asking");
  const vague = await asking();
  vague.says("On it. ");
  await pass(21_000);
  assert.deepEqual([vague.state(), vague.world.placed.length], ["asking", 0]);
  assert.match(spoken(vague.live).at(-1), /waits for his tap/);
});

test("a stop reaches a call whose number is still being looked up", async (t) => {
  let look: ((type: string) => void) | undefined;
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  world.deps.twilio.lineType = () => new Promise((resolve) => { look = resolve; });
  const proposing = assert.rejects(world.line.propose({ ...ERRAND, request: "r1" }), /stopped it/);
  assert.deepEqual(await world.line.stopCalls({ request: "other" }), []);
  assert.deepEqual(await world.line.stopCalls(), [{ who: ERRAND.who, dialed: false }]);
  look!("landline");
  await proposing;
  await pass(20_000);
  assert.equal(world.placed.length, 0);
});

test("one request sets one call to him, its stop drops it, and a deleted call isn't made again", async (t) => {
  const world = setup(t);
  await ready(world.line);
  world.line.ringAt(Date.now() + 60_000, "Take the bread out", "him:r1");
  assert.throws(() => world.line.ringAt(Date.now() + 60_000, "Take the bread out", "him:r1"), /already set one/);
  world.line.ringAt(Date.now() + 90_000, "Leave now", "him:r2");
  assert.equal((await world.line.stopCalls({ request: "r1" })).length, 1);
  assert.equal(world.line.store.nextRing(), MORNING + 90_000);
  await assert.rejects(world.line.callHim("Hi", true, "him:r1"), /was stopped/);
  mock.timers.setTime(MORNING + 90_000);
  await world.line.tick();
  assert.deepEqual((await world.line.stopCalls({ request: "r2" })).map(({ dialed }) => dialed), [true], "his phone is ringing");
  assert.deepEqual(world.ended, [placedSid(1)]);
  await ended(world.line, placedSid(1), world.line.store.open()[0].id, "0", "canceled");
  const { call } = await world.line.message({ type: "phone.ring", id: "ring-1" }) as any;
  await ended(world.line, placedSid(2), call.id);
  await world.line.message({ type: "phone.call.delete", id: "d", call: call.id });
  assert.equal((await world.line.message({ type: "phone.ring", id: "ring-1" })).error, "gone");
  assert.equal(world.placed.length, 2);
});

test("one request makes one call, however often it is sent, and none once it was stopped", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  const call = await world.line.propose({ ...ERRAND, request: "r1" });
  await pass(8_100);
  await ended(world.line, placedSid(1), call.id);
  await assert.rejects(world.line.propose({ ...ERRAND, request: "r1" }), /One request makes one call/);
  await world.line.stopCalls({ request: "r2" });
  await assert.rejects(world.line.propose({ ...ERRAND, request: "r2" }), /was stopped/);
  const first = await world.line.message({ type: "phone.ring", id: "ring-1" }) as any;
  await ended(world.line, placedSid(2), first.call.id);
  const again = await world.line.message({ type: "phone.ring", id: "ring-1" }) as any;
  assert.deepEqual([again.call.id, world.placed.length], [first.call.id, 2]);
});

test("stopping one request's call leaves another's going, and a no that comes after it dialed hangs up", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  const call = await world.line.propose({ ...ERRAND, request: "r1" });
  assert.deepEqual(await world.line.stopCalls({ request: "other" }), []);
  await pass(8_100);
  assert.deepEqual(await world.line.stopCalls({ undialed: true }), [], "a Mac that goes to sleep doesn't cut it off");
  assert.equal((await world.line.message({ type: "phone.call.answer", id: "n", call: call.id, yes: false })).type, "phone.call");
  assert.deepEqual(world.ended, [placedSid(1)]);
});

test("limits hold at the moment of dialing: the day's calls, and a yes that comes too late", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  const late = await world.line.propose({ ...ERRAND, asked: false });
  for (let i = 0; i < 10; i++) world.line.store.countDialed(`+1415736${3000 + i}`, Date.now());
  const { call } = await world.line.message({ type: "phone.call.answer", id: "a", call: late.id, yes: true, action: late.action }) as any;
  assert.deepEqual([call.state, world.placed.length], ["cancelled", 0]);
  assert.match(call.summary, /at most 10 calls/);
  const fresh = setup(t);
  await ready(fresh.line, { calls_for_you: true });
  const old = await fresh.line.propose({ ...ERRAND, asked: false });
  mock.timers.setTime(Date.now() + 11 * 60_000);
  assert.equal((await fresh.line.message({ type: "phone.call.answer", id: "a", call: old.id, yes: true, action: old.action })).error, "gone");
  const counting = await fresh.line.propose(ERRAND), after = new Line(fresh.deps);
  mock.timers.setTime(Date.now() + 2 * 60 * 60_000);
  assert.equal((await after.message({ type: "phone.call.answer", id: "a", call: counting.id, yes: true, action: counting.action })).error, "gone");
  assert.equal(fresh.placed.length, 0);
});

test("the day's minutes are shared by calls at the same time, and deleting a call doesn't give them back", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true, day_minutes: 5 });
  const { phone, live } = await talking(world);
  const call = await world.line.propose(ERRAND);
  await pass(8_100);
  const store = stream(world.line, placedSid(1), ticketOf(world.placed[0].twiml));
  for (let i = 0; i < 20 && (phone.closed === undefined || store.closed === undefined); i++) {
    media(phone, LOUD, 20);
    media(store, LOUD, 20);
    await pass(10_000);
  }
  assert.ok(phone.closed !== undefined && store.closed !== undefined, "both ended");
  const again = new Line(world.deps);
  await again.tick();
  assert.deepEqual(new Set(world.ended.slice(-2)), new Set([sidOf(1), placedSid(1)]), "a restart doesn't lose the limit");
  void live;
  assert.ok((world.line.phone() as any).used_minutes <= 6);
  const [his] = world.line.store.open().filter((row) => row.kind === "you");
  await ended(world.line, sidOf(1), his.id, "155");
  await ended(world.line, placedSid(1), call.id, "150");
  await world.line.message({ type: "phone.call.delete", id: "d", call: his.id });
  await world.line.message({ type: "phone.call.delete", id: "d", call: call.id });
  assert.match(await ring(world.line, 5), /used today's phone minutes/);
});

test("a no that is only understood after they hung up still counts, and so does one the write-up finds", async (t) => {
  let decide: ((step: Step) => void) | undefined;
  const world = setup(t, { next: () => new Promise((resolve) => { decide = resolve; }) });
  const { id, sid, live } = await calling(world);
  delegate(live, "No. Don't call here again");
  await pass(500);
  await until(() => decide);
  const over = ended(world.line, sid, id, "9");
  await pass(100);
  await assert.rejects(world.line.propose(ERRAND), /still writing up its last call/);
  decide!({ do: "finish", outcome: "declined", summary: "They said no.", follow_ups: [] });
  await over;
  assert.deepEqual([world.line.store.blocked(STORE), world.line.store.lines(id), world.line.store.get(id)!.outcome], [true, [], "declined"]);
  const deleted = setup(t, { next: () => new Promise((resolve) => { decide = resolve; }) });
  const third = await calling(deleted);
  delegate(third.live, "No. Don't call here again");
  await pass(500);
  const ending = ended(deleted.line, third.sid, third.id, "9");
  await pass(100);
  assert.equal((await deleted.line.message({ type: "phone.call.delete", id: "d", call: third.id })).type, "phone");
  assert.equal((deleted.line.phone() as any).calls.length, 0);
  decide!({ do: "finish", outcome: "declined", summary: "They said no.", follow_ups: [] });
  await ending;
  assert.deepEqual([deleted.line.store.blocked(STORE), deleted.line.store.get(third.id), deleted.records.some(({ lines }) => lines)], [true, undefined, false], "deleting it doesn't lose the no");
  const other = setup(t, { report: async () => ({ summary: "They asked not to be called.", follow_ups: [], declined: true }) });
  const second = await calling(other);
  delegate(second.live, "Take us off your list");
  await pass(500);
  await ended(other.line, second.sid, second.id, "9");
  assert.deepEqual([other.line.store.blocked(STORE), other.line.store.lines(second.id)], [true, []]);
});

test("wiping leaves nothing that can dial or come back, even with Twilio slow and a PIN half saved", async (t) => {
  let hung: (() => void) | undefined;
  const world = setup(t);
  world.deps.twilio.end = () => new Promise((resolve) => { hung = resolve; });
  await ready(world.line, { calls_for_you: true });
  await talking(world);
  await world.line.propose(ERRAND);
  const setting = world.line.message({ type: "phone.set", id: "s", changes: { pin: "739154", owner_number: HIM } });
  const wiping = world.line.wipe();
  await pass(9_000);
  assert.equal(world.placed.length, 0);
  assert.equal((await setting).error, "gone");
  hung!();
  await wiping;
  assert.deepEqual([(world.line.phone() as any).pin_set, (world.line.phone() as any).owner_number], [false, undefined]);
});

test("when no model can say how a call ended, Remy holds the number, tries again, and takes a plain no for a no", async (t) => {
  let down = true, reads = 0;
  const report = async () => { reads += 1; if (down) throw new Error("down"); return { summary: "They have two.", follow_ups: [] }; };
  const next = async () => { throw new Error("down"); };
  const no = setup(t, { report, next });
  const first = await calling(no);
  delegate(first.live, "Please don't call me again");
  await pass(500);
  await ended(no.line, first.sid, first.id, "9");
  assert.deepEqual([no.line.store.blocked(STORE), no.line.store.lines(first.id)], [true, []]);
  const unclear = setup(t, { report, next });
  const second = await calling(unclear);
  delegate(second.live, "Hm, let me look");
  await pass(500);
  await ended(unclear.line, second.sid, second.id, "9");
  await assert.rejects(unclear.line.propose(ERRAND), /still writing up/);
  down = false;
  await new Line(unclear.deps).tick();
  await until(() => unclear.line.store.get(second.id)!.summary);
  assert.deepEqual([unclear.line.store.get(second.id)!.summary, unclear.line.store.blocked(STORE)], ["They have two.", false]);
  down = true;
  reads = 0;
  const never = setup(t, { report, next });
  const third = await calling(never);
  delegate(third.live, "Hm, let me look");
  await pass(500);
  await ended(never.line, third.sid, third.id, "9");
  for (let i = 0; i < 6; i++) { await never.line.tick(); await pass(100); }
  assert.equal(reads, 5);
  assert.match(never.line.store.get(third.id)!.summary!, /dropped before Remy got an answer/);
});

test("a call Twilio only confirms after a wipe is hung up, however long that takes", async (t) => {
  let place: ((sid: string) => void) | undefined, down = true;
  const world = setup(t);
  await ready(world.line);
  world.deps.twilio.place = () => new Promise((resolve) => { place = resolve; });
  const { end } = world.deps.twilio;
  world.deps.twilio.end = async (sid) => { if (down) throw new TwilioError(503); return end(sid); };
  const calling = world.line.callHim("Hi", true).catch(() => {});
  await until(() => place);
  await world.line.wipe();
  place!(placedSid(7));
  await calling;
  down = false;
  await new Line(world.deps).tick();
  assert.deepEqual(world.ended, [placedSid(7)]);
});

test("a wipe takes back a question still being looked at, and keeps trying to hang up", async (t) => {
  let how: ((way: "app") => void) | undefined, down = true;
  const world = setup(t);
  world.deps.home.consent = () => new Promise((resolve) => { how = resolve; });
  const { end } = world.deps.twilio;
  world.deps.twilio.end = async (sid) => { if (down) throw new TwilioError(503); return end(sid); };
  await ready(world.line);
  const { live, home } = await talking(world);
  delegate(live, "Delete the old invoices");
  await pass(500);
  await until(() => home.of("request").length);
  home.say({ type: "confirm", id: "k1", prompt: "Delete 3 emails?", kind: "delete", expires_at: Date.now() + 60_000 });
  home.say({ type: "reply", id: home.of("request")[0].id, state: "confirm", text: "Delete 3 emails?" });
  await until(() => how);
  const wiping = world.line.wipe();
  how!("app");
  await pass(10_000);
  await wiping;
  assert.deepEqual([(world.line.phone() as any).requests, world.ended], [[], []]);
  down = false;
  await new Line(world.deps).tick();
  await world.line.tick();
  assert.deepEqual(world.ended, [sidOf(1)], "once, after a restart");
});

test("stopping a call for him doesn't make Remy ring him about it", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true, call_me: true });
  world.state.away = true;
  const call = await world.line.propose(ERRAND);
  await pass(8_100);
  await world.line.message({ type: "phone.call.stop", id: "x", call: call.id });
  await ended(world.line, placedSid(1), call.id, "0", "canceled");
  assert.equal(world.placed.length, 1);
});

test("hanging up while Remy finds out how a question may be answered keeps it answerable in the app", async (t) => {
  let how: ((way: "app") => void) | undefined;
  const world = setup(t);
  world.deps.home.consent = () => new Promise((resolve) => { how = resolve; });
  await ready(world.line);
  const { phone, live, home } = await talking(world);
  delegate(live, "Delete the old invoices");
  await pass(500);
  await until(() => home.of("request").length);
  home.say({ type: "confirm", id: "k1", prompt: "Delete 3 emails?", kind: "delete", expires_at: Date.now() + 60_000 });
  home.say({ type: "reply", id: home.of("request")[0].id, state: "confirm", text: "Delete 3 emails?" });
  await until(() => how);
  phone.end();
  how!("app");
  await until(() => (world.line.phone() as any).requests.length === 1);
  assert.equal((await world.line.message({ type: "phone.request.answer", id: "y", request: "k1", yes: true })).type, "phone");
  assert.deepEqual(home.of("confirm.answer"), [{ type: "confirm.answer", id: "k1", yes: true }]);
  const after = new Line(world.deps);
  assert.deepEqual((after.phone() as any).requests, [], "a restart takes back what it can't pass on any more");
});

test("a caller who never types a PIN isn't written up as him", async (t) => {
  const world = setup(t);
  await ready(world.line);
  await ring(world.line);
  await ended(world.line, sidOf(1), undefined, "4");
  assert.match(world.records.at(-1)!.call.summary!, /didn't give the right PIN/);
});

test("what he writes stops only the calls it plainly names, and a message that says anything more stops none", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  const { store } = world.line, made = await world.line.propose({ ...ERRAND, who: "Main Street Hardware" });
  const row = store.get(made.id)!;
  await world.line.stopCalls();
  let n = 0;
  const stops = async (text: string) => {
    store.add({ ...row, id: `c${++n}`, state: "asking" });
    world.line.ringAt(Date.now() + 60 * 60_000, "Leave now", `him:t${n}`);
    const which = callStop(text);
    if (which) await world.line.stopCalls(which);
    const left = [store.get(`c${n}`)!.state === "asking" ? "" : "call", store.nextRing() ? "" : "later"].filter(Boolean).join("+");
    await world.line.stopCalls({ later: true });
    return left;
  };
  for (const [covers, said] of [
    ["call", ["Hang up", "Hang up!", "Stop! Hang up!", "No, hang up", "please hang up now", "Hang up. Thanks!", "hang up on them", "Stop the call", "stop calling them", "stop calling", "Stop everything", "OK, cancel the call to Main Street Hardware", "Hang up on the hardware", "actually no need to call the store", "stop the call now", "End the call. Hang up."]],
    ["later", ["Never mind, don't call me", "No, don't call me", "Stop calling me", "Don't call me again"]],
    ["call+later", ["Cancel all calls", "Remy, stop all the calls please", "Hang up. Don't call me."]],
    ["", ["Hang up?", "Did you hang up?", "Stop everything?", "Stop all?", "Stop the call? No.", "Dana wrote:\nHang up.", "Text Dana:\nCancel all calls.", "The email says \"cancel all calls\"", "Hang up \"the gallery\"", "She said hang up", "Tell Dana to hang up",
      "Cancel the call to Dana", "cancel the call to Main Street Hardware never mind", "cancel the call to Main Street Hardware she said", "Cancel the call to Main Street Hardware call Bob", "Cancel the call to the store tomorrow", "stop calling dibs", "Stop calling me Bob.", "Don't call me Bob", "Don't call it a day", "stop calling them names", "Hang up my coat.", "hang up the picture",
      "Cancel all calls. Actually, continue as planned.", "Hang up. On second thought, carry on with the call.", "Cancel the call. Actually wait", "Cancel the call. No.", "Hang up, never mind", "Cancel all calls. Actually, don't.", "Cancel the calls but keep Dana's",
      "Don't hang up", "no hang up", "don't you dare hang up on them", "Don't cancel any calls", "Do not stop the call", "never drop a call", "Don't, whatever you do, hang up", "Do not - ever - cancel my calls", "Under no circumstances hang up", "No need to cancel any calls", "No reason to stop the call", "Nobody should cancel the call", "Refuse to hang up",
      "If they get rude, hang up", "Hang up if they get rude", "Hang up on them if they're rude", "Don't call the store until noon", "Don't call me today", "Don't call me right now", "No need to call me now", "Don't call them today", "Hang up on me now", "hang up on me", "Don't forget to call me at five", "Call me when it stops raining", "Call the store", "Summarize the email"]],
  ] as const) for (const text of said) assert.equal(await stops(text), covers, text);
});

test("a stop also refuses the calls it covers that haven't been placed: one being looked up when it is tried again, and one not asked for yet", async (t) => {
  const world = setup(t);
  await ready(world.line, { calls_for_you: true });
  const { line } = world, errand = { ...ERRAND, who: "Main Street Hardware" };
  const looking = line.propose({ ...errand, request: "r1" });
  assert.deepEqual(await line.stopCalls({ who: "Main Street Hardware" }), [{ who: "Main Street Hardware", dialed: false }]);
  await assert.rejects(looking, /stopped it before it dialed/);
  await assert.rejects(line.propose({ ...errand, request: "r1" }), /was stopped/, "the same request can't try again");
  line.ringAt(Date.now() + 60 * 60_000, "Leave now", "him:other");
  assert.equal((await line.stopCalls({ later: true, never: ["r2"] })).length, 1, "only the call to him was there to stop");
  await assert.rejects(line.propose({ ...errand, request: "r2" }), /was stopped/);
  assert.throws(() => line.ringAt(Date.now() + 60_000, "Leave now", "him:r2"), /was stopped/);
  await line.stopCalls({ mine: true, later: true, never: ["r3"] });
  const kept = await line.propose({ ...errand, called: "mom", request: "r3" });
  assert.deepEqual(await line.stopCalls({ who: "Bob", never: ["r3"] }), [], "a call the same request already made for someone else goes on");
  assert.deepEqual(await line.stopCalls({ who: "Mom" }), [{ who: "Main Street Hardware", dialed: false }], "by the name he used, whatever name it got");
  assert.equal(line.store.get(kept.id)!.state, "cancelled");
  const store = await line.propose({ ...errand, request: "r4" });
  assert.deepEqual([line.outcome(["r4"], {}), line.outcome(["r3"], {}), line.outcome(["r2"], {}), line.outcome(["r9"], {})], [{ never: false, going: "Main Street Hardware" }, { never: true }, { never: true }, { never: false }], "only a call that can't happen is said not to");
  assert.deepEqual(await line.stopCalls({ who: "Main Avenue Hardware store" }), []);
  assert.deepEqual(await line.stopCalls({ who: "Main Street Hardware store" }), [{ who: "Main Street Hardware", dialed: false }], "a word for what it is doesn't make it another place");
  assert.equal(line.store.get(store.id)!.state, "cancelled");
  await pass(9_000);
  assert.equal(world.placed.length, 0);
});
