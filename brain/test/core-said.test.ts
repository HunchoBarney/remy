import assert from "node:assert/strict";
import { test } from "node:test";
import { said, takes } from "../src/core/said.ts";
import { type Ask, type Item, scriptedLab as lab, last, say, use } from "./agent-lab.ts";
import { RunnerStandIn } from "./runner-standin.ts";

const email = (to: string) => use("apps", { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: to, subject: "Hi", body: "Hello" } });

const CANCELED = "That was canceled before it did anything.";

/** A window that works with threads and takes his voice. */
async function talking(t: Parameters<typeof lab>[0], answer: Parameters<typeof lab>[1], env = {}) {
  const it = lab(t, answer, env);
  const ws = await it.open(["core.v1", "app-only.voice.v1"]);
  t.after(() => { for (const { abort } of it.home.hearing.values()) abort.abort(); });
  const send = (message: object) => it.home.webSocketMessage(ws, JSON.stringify(message));
  const looks = (talk?: unknown, logs: string[] = []) => send({ type: "core.watch", id: crypto.randomUUID(), logs, talk });
  const speak = async (text: string, id = `mac-${crypto.randomUUID()}`) => {
    const sent = ws.sent.length;
    void send({ type: "request", id, text, via: "voice", final: true });
    const reply = () => ws.sent.slice(sent).find((message: any) => message.type === "reply" && message.id === id);
    await it.until(reply, `an answer to "${text}"`);
    return reply();
  };
  const threads = () => it.list("thread").map(({ id }) => id);
  /** As a Mac that also negotiated receipts. */
  const receipts = (on = ws) => {
    const receiptGeneration = it.home.requestReceipts.open(on.deserializeAttachment().node);
    on.serializeAttachment({ ...on.deserializeAttachment(), install: "i", registered: "mac", keyed: true, registeredKey: "k", receiptGeneration, requestReceipts: true, receiptsPipeline: true, checked: Date.now() });
    it.home.receiptAdmission = async (socket: unknown) => it.home.receiptSocket(socket);
  };
  return { it, ws, send, looks, speak, threads, receipts };
}

test("what he says goes into the conversation he is looking at, and its answer is read to him", async (t) => {
  const { it, ws, looks, speak, threads } = await talking(t, (ask) => say(`Heard **${last(ask.input)}** [here](https://a.example)`));
  const thread = (await it.change({ op: "thread.create", text: "Plan my trip" })).made;
  await it.ended(thread);
  await looks(thread, [thread]);
  const reply = await speak("Add a day in Rome");
  assert.deepEqual([reply.state, reply.text], ["done", "Heard Add a day in Rome here"]);
  assert.deepEqual(it.log(thread).filter((body) => body.from === "me").map((body) => body.text), ["Plan my trip", "Add a day in Rome"]);
  assert.match(it.asks.at(-1)!.all, /He said this out loud/);
  assert.doesNotMatch(it.asks[0].all, /He said this out loud/);
  assert.equal(threads().length, 1);
  assert.equal(ws.sent.some((message: any) => message.type === "turn"), false, "nothing went to Chat");
});

test("with no conversation open he gets a new one that his window hears at once, what he says next goes there, and a resend changes nothing", async (t) => {
  const { it, ws, looks, speak, threads } = await talking(t, (ask) => say(`Heard: ${last(ask.input)}`));
  await looks(null);
  const id = `mac-${crypto.randomUUID()}`;
  assert.equal((await speak("Find flights to Rome", id)).text, "Heard: Find flights to Rome");
  const thread = `thr_said_${id}`;
  assert.deepEqual([threads(), it.object("thread", thread).title], [[thread], "Find flights to Rome"]);
  await it.until(() => ws.sent.some((message: any) => message.type === "core.changed" && message.events.some((event: any) => event.log === thread)), "its events");
  assert.equal((await speak("Find flights to Rome", id)).text, "Heard: Find flights to Rome");
  await looks(null);
  assert.equal((await speak("Find flights to Rome", id)).text, "Heard: Find flights to Rome");
  assert.deepEqual([threads(), it.list("run", { thread }).length], [[thread], 1], "a resend starts nothing");
  await looks(thread);
  await speak("Only direct ones");
  assert.deepEqual(threads(), [thread]);
  assert.equal(it.list("run", { thread }).length, 2);
});

test("a new conversation knows what he had open, and one whose thread is gone is a new one", async (t) => {
  const { it, looks, speak, threads } = await talking(t, () => say("Drafted."));
  await looks({ kind: "event", id: "ev_1", label: "Dentist" });
  await speak("Move this to Friday");
  assert.deepEqual(it.object("thread", threads()[0]).about, { kind: "event", id: "ev_1", label: "Dentist" });
  assert.match(it.asks[0].all, /He has this open, so "this" means it: a calendar event[\s\S]*Dentist/);
  await looks("thr_gone");
  await speak("What's next?");
  assert.equal(threads().length, 2);
});

for (const via of ["typed", "voice"]) {
  test(`a ${via} request to draft to Alex needs a separate choice for each proposed address`, async (t) => {
    const north = "alex.north@example.test", south = "alex.south@example.test";
    const draft = (to: string, cc?: string) => use("gmail", { action: "draft", to, cc, subject: "Lunch", body: "At noon?" });
    const { it, looks, speak } = await talking(t, ({ input, all }) => {
      const news = last(input);
      if (input.at(-1)?.role === "user") return use("ask_him", { questions: [{ text: "Which Alex should I leave off?", options: [north, south] }] });
      if (news.includes("He answered:")) return draft(north);
      if (news.includes("He said yes")) return draft(south, north);
      if (news.includes("He said no")) return all.includes("He said yes") ? say("Done.") : draft(south);
      return say("Waiting.");
    }, { MAIL_VIEW: "on" });
    it.onApp(async (tool) => Response.json({ result_type: "completed", data: { data: tool === "GMAIL_GET_PROFILE" ? { emailAddress: "me@example.test" } : { id: "draft" }, successful: true } }));
    const writes = () => it.ran.filter(({ tool }) => tool === "GMAIL_CREATE_EMAIL_DRAFT");
    const text = "Draft an email to Alex about lunch.";
    if (via === "voice") { await looks(null); await speak(text); }
    else await it.change({ op: "thread.create", text });
    const [choice] = await it.asked();
    await it.change({ op: "request.answer", request: choice.id, answers: { q1: [north] } });
    const [wrong] = await it.asked();
    assert.equal(wrong.yes, "Save draft");
    assert.equal(wrong.details.find(({ label }) => label === "To")?.value, north);
    if (via === "voice") assert.match((await speak("Yes")).text, /needs a tap/);
    assert.deepEqual(writes(), []);
    await it.change({ op: "request.answer", request: wrong.id, yes: false });
    const [right] = await it.asked();
    assert.notEqual(right.id, wrong.id);
    assert.deepEqual(right.details.map(({ value }) => value), ["me@example.test", south, "Lunch", "At noon?"]);
    assert.deepEqual(writes(), []);
    await it.change({ op: "request.answer", request: right.id, yes: true });
    const [changed] = await it.asked();
    assert.equal(changed.details.find(({ label }) => label === "Cc")?.value, north);
    await it.change({ op: "request.answer", request: changed.id, yes: false });
    await it.ended(right.thread!);
    assert.deepEqual(writes().map(({ args }) => [args.recipient_email, args.cc, args.body]), [[south, undefined, "At noon?"]]);
    assert.ok(!it.ran.some(({ tool }) => tool === "GMAIL_SEND_EMAIL"));
  });
}

test("a spoken yes approves nothing and leaves the card, a spoken no turns it down, and a tap still works", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => {
    const told = last(ask.input);
    if (/it's done/.test(told)) return say("Sent.");
    if (/He said no/.test(told)) return say("Okay, I won't send it.");
    return ask.input.at(-1)!.role === "user" ? email("ada@example.com") : say("Waiting.");
  });
  await looks(null);
  const asked = await speak("Email Ada");
  assert.deepEqual([asked.state, asked.text], ["done", "This needs your tap first: Send an email to ada@example.com: Hi."]);
  const [card] = await it.asked();
  for (const yes of ["Yes", "yes, send it", "go ahead"]) assert.match((await speak(yes)).text, /needs a tap/);
  assert.equal(it.object("request", card.id).state, "open");
  assert.deepEqual(it.ran, []);
  assert.equal((await speak("No, don't")).text, "Okay, I won't send it.");
  assert.equal(it.object("request", card.id).state, "declined");
  await speak("Email Ada again");
  const [again] = await it.asked();
  await it.change({ op: "request.answer", request: again.id, yes: true });
  await it.ended(again.thread!);
  assert.equal(it.ran.length, 1);
});

test("a spoken no with two things waiting turns down neither", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => ask.input.at(-1)!.role === "user" ? [email("ada@example.com"), email("bea@example.com")] : say("Both wait."));
  await looks(null);
  await speak("Email Ada and Bea");
  await it.asked(2);
  assert.match((await speak("No")).text, /More than one/);
  assert.equal(it.list("request", { state: ["open"] }).length, 2);
});

test("a question is read out with its choices, and his spoken words answer it in the conversation", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => {
    if (last(ask.input) === "The red one") return say("Red it is.");
    return ask.input.at(-1)!.role === "user" ? use("ask_him", { questions: [{ text: "Which one?", options: ["Red", "Blue"] }] }) : say("Waiting.");
  });
  await looks(null);
  const asked = await speak("Order the bike");
  assert.deepEqual([asked.state, asked.text], ["done", "Which one? Red, Blue"]);
  assert.equal((await speak("The red one")).text, "Red it is.");
  assert.equal(it.list("request", { state: ["answered"] }).length, 0);
});

test("stop ends the work in the conversation he is looking at and says which, and only stop everything reaches the rest", async (t) => {
  let running = 0;
  const { it, looks, speak } = await talking(t, () => { running++; return new Promise<Item>(() => {}); });
  const [here, there] = [(await it.change({ op: "thread.create", text: "Research bikes" })).made, (await it.change({ op: "thread.create", text: "Plan dinner" })).made];
  await it.until(() => running === 2, "both to run");
  await looks(here);
  assert.match((await speak("Stop")).text, /^Stopp(ing|ed) “Research bikes”\.$/);
  await it.ended(here);
  assert.equal(it.object("thread", there).state, "running");
  assert.match((await speak("Stop everything")).text, /Plan dinner/);
  await it.ended(there);
});

test("a Stop he says after asking a lot at once still stops the work, in a conversation and everywhere", async (t) => {
  let running = 0;
  const { it, looks, speak } = await talking(t, () => { running++; return new Promise<Item>(() => {}); });
  const [here, there] = [(await it.change({ op: "thread.create", text: "Research bikes" })).made, (await it.change({ op: "thread.create", text: "Plan dinner" })).made];
  await it.until(() => running === 2, "both to run");
  await looks(here);
  const { storage } = it.home.ctx;
  await storage.put("rateBuckets", { ...await storage.get("rateBuckets"), request: { tokens: 0, at: Date.now() + 3600_000 } });
  assert.equal((await speak("Add a red one")).text, "Too many requests at once. Try again in a moment.");
  assert.match((await speak("Stop")).text, /^Stopp(ing|ed) “Research bikes”\.$/);
  await it.ended(here);
  assert.equal(it.object("thread", there).state, "running");
  assert.match((await speak("Stop everything")).text, /Plan dinner/);
  await it.ended(there);
});

for (const words of ["Stop, Remy.", "Um, stop it now.", "Stop. Stop!", "Can you stop?", "Stop working on that, please."]) {
  test(`"${words}" stops the work he is looking at`, async (t) => {
    let running = 0;
    const { it, looks, speak } = await talking(t, () => { running++; return new Promise<Item>(() => {}); });
    const here = (await it.change({ op: "thread.create", text: "Research bikes" })).made;
    await it.until(() => running === 1, "it to run");
    await looks(here);
    assert.match((await speak(words)).text, /^Stopp(ing|ed) “Research bikes”\.$/);
    await it.ended(here);
  });
}

test("a request that only begins like a stop is held to the limit on requests", async (t) => {
  const { it, looks, speak } = await talking(t, () => say("Here it is."));
  await looks(null);
  const { storage } = it.home.ctx;
  await storage.put("rateBuckets", { ...await storage.get("rateBuckets"), request: { tokens: 0, at: Date.now() + 3600_000 } });
  assert.equal((await speak("Don't call Rome boring and write me an essay about its history")).text, "Too many requests at once. Try again in a moment.");
  assert.equal(it.asks.length, 0);
});

test("work that takes long goes on, and he is told so before the microphone closes", async (t) => {
  let release: (() => void) | undefined;
  const { it } = await talking(t, async () => { await new Promise<void>((resolve) => { release = resolve; }); return say("Here it is."); });
  await it.change({ op: "thread.create" });
  const aloud = new Set<string>();
  takes(it.core, "n", "mac-long", "Look into it", null, () => false);
  const heard = await said(it.core, { id: "mac-long", text: "Look into it", node: "n", shows: () => {}, aloud, stop: new AbortController().signal, gone: () => false }, 20);
  assert.match(heard!.text, /still working/);
  assert.equal(aloud.size, 0);
  await it.until(() => release, "the model to be asked");
  release!();
  await it.ended("thr_said_mac-long");
  assert.deepEqual(it.said("thr_said_mac-long"), ["Here it is."]);
});

test("a run that fails or waits for its helpers is told as it is", async (t) => {
  const { it, looks, speak } = await talking(t, (ask: Ask) => {
    if (last(ask.input).includes("Break")) return Response.json({ error: { message: "no", code: "bad" } }, { status: 400 });
    if (last(ask.input).includes("Find hotels")) return new Promise<Item>(() => {});
    return ask.input.at(-1)!.type === "function_call_output" ? say("I've started on hotels.") : use("start_work", { work: [{ title: "Hotels", text: "Find hotels" }] });
  });
  await looks(null);
  const broke = await speak("Break");
  assert.equal(broke.state, "error");
  await looks(null);
  assert.equal((await speak("Plan the trip")).text, "I've started on hotels.");
  assert.equal(it.list("run", { state: ["running"] }).length, 2, "both go on");
});

test("a window that doesn't say where his words go keeps talking to Chat", async (t) => {
  const { ws, looks, speak, threads } = await talking(t, () => say("Hello."));
  await looks(undefined);
  assert.equal((await speak("Hi")).text, "Hello.");
  assert.deepEqual(threads(), []);
  assert.ok(ws.sent.some((message: any) => message.type === "turn"));
});

test("words about calls go to the conversation while Remy has no phone, and leave Chat's work alone", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => last(ask.input) === "Research bikes" ? new Promise<Item>(() => {}) : say(`Heard: ${last(ask.input)}`));
  const thread = (await it.change({ op: "thread.create", text: "Plan my trip" })).made;
  await it.ended(thread);
  await looks(undefined);
  void it.home.webSocketMessage(it.home.ctx.getWebSockets()[0], JSON.stringify({ type: "request", id: "bikes", text: "Research bikes", via: "typed" }));
  await it.until(() => it.home.runs.has("bikes"), "Chat's work");
  await looks(thread);
  for (const text of ["No need to call Bob", "No, don't call me", "Hang up"]) assert.equal((await speak(text)).text, `Heard: ${text}`);
  assert.ok(it.home.runs.has("bikes"));
  await it.home.webSocketMessage(it.home.ctx.getWebSockets()[0], JSON.stringify({ type: "stop", run: "bikes" }));
});

test("what he said before a dropped window came back still goes where he was looking", async (t) => {
  const { it, looks, threads } = await talking(t, (ask) => say(`Heard: ${last(ask.input)}`));
  const thread = (await it.change({ op: "thread.create", text: "Plan my trip" })).made;
  await it.ended(thread);
  await looks(thread);
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  await it.home.webSocketMessage(back, JSON.stringify({ type: "request", id: "mac-held-1", text: "Add Rome", via: "voice", final: true }));
  await it.until(() => back.sent.some((message: any) => message.type === "reply"), "the answer");
  assert.deepEqual([threads(), it.said(thread).at(-1)], [[thread], "Heard: Add Rome"]);
});

test("where he moved, said again after a drop, doesn't leave the conversation his words began there", async (t) => {
  const { it, send, speak, threads } = await talking(t, (ask) => say(`Heard: ${last(ask.input)}`));
  const moves = (aim: string, talk: unknown = null) => send({ type: "core.watch", id: crypto.randomUUID(), logs: [], talk, aim });
  await moves("one");
  await speak("Find flights to Rome", "mac-1");
  await moves("one");
  await speak("Only direct ones", "mac-2");
  await moves("one");
  await speak("And a hotel");
  assert.deepEqual(threads(), ["thr_said_mac-1"]);
  await moves("two");
  await speak("Plan my week", "mac-3");
  assert.equal(threads().length, 2, "a new move to a new conversation starts one");
  for (const [aim, id, text] of [["one", "mac-1", "Find flights to Rome"], ["two", "mac-3", "Plan my week"]]) {
    await moves(aim);
    await speak(text, id);
  }
  await speak("Start with Monday");
  assert.equal(threads().length, 2, "everything sent again leaves him where he was");
  assert.deepEqual(it.log("thr_said_mac-3").filter((body) => body.from === "me").map((body) => body.text), ["Plan my week", "Start with Monday"]);
});

test("a no that is sent again changes nothing more, and an answer after many steps is still found", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => ask.input.at(-1)!.role === "user" ? email("ada@example.com") : say(/He said no/.test(last(ask.input)) ? "Okay, I won't." : "Waiting."));
  await looks(null);
  await speak("Email Ada");
  const [card] = await it.asked();
  const id = `mac-${crypto.randomUUID()}`;
  for (let n = 0; n < 2; n++) assert.equal((await speak("No", id)).text, "Okay, I won't.");
  assert.equal(it.object("request", card.id).state, "declined");
  assert.deepEqual(it.log(card.thread!).filter((body) => body.from === "me").map((body) => body.text), ["Email Ada"]);

  let release = () => {};
  const long = await talking(t, async () => { await new Promise<void>((resolve) => { release = resolve; }); return say("Found it."); });
  const thread = (await long.it.change({ op: "thread.create" })).made;
  await long.looks(thread);
  const heard = long.speak("Search everything");
  await long.it.until(() => long.it.asks.length === 1, "the work to start");
  long.it.core.change(() => { for (let n = 0; n < 250; n++) long.it.core.store.append(thread, { type: "step", step: `s${n}`, title: "Looked", state: "done" }); });
  release();
  assert.equal((await heard).text, "Found it.");
});

const spoken = (id: string, text: string, more: object = {}) => ({ type: "request", id, text, via: "voice", final: true, ...more });
const never = () => new Promise<Item>(() => {});
/** Spoken requests listening for their answer. */
const waits = (it: any) => [...it.core.listeners].filter((listener: any) => listener.changed).length;
const settled = () => new Promise((resolve) => setTimeout(resolve, 25));

test("however a yes goes on, it neither approves nor takes the card away, on the Brain and on his Mac", async (t) => {
  const { it, looks, speak, threads } = await talking(t, (ask) => ask.input.at(-1)!.role === "user" ? email("ada@example.com") : say("Waiting."));
  await looks(null);
  await speak("Email Ada");
  const [card] = await it.asked();
  for (const yes of ["Yes, send that email to Ada.", "okay, yes please go ahead with that one", "Go ahead and do both"]) assert.match((await speak(yes)).text, /needs a tap/);
  assert.equal(it.object("request", card.id).state, "open");

  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  const thread = (await it.change({ op: "thread.create", runner, text: "Fix the test" })).made;
  await it.until(() => mac.started.length, "the Mac to start");
  mac.report(mac.started[0].run, { type: "request", kind: "approval", key: "install", title: "Install dependencies?" });
  await it.asked(2);
  await looks(thread);
  assert.match((await speak("Yes, install the dependencies.")).text, /needs a tap/);
  await settled();
  assert.deepEqual(mac.told.filter((command) => command.op === "message"), []);
  assert.equal(threads().length, 2);
});

test("a yes said just before the card opens leaves the card for his tap", async (t) => {
  let ask = (_: Item) => {};
  const { it, looks, speak } = await talking(t, (asked) => last(asked.input) === "Email Ada" ? new Promise<Item>((resolve) => { ask = resolve; }) : say("Waiting."));
  const thread = (await it.change({ op: "thread.create", text: "Email Ada" })).made;
  await it.until(() => it.asks.length, "the work to start");
  await looks(thread);
  assert.match((await speak("Yes")).text, /Nothing there waits/);
  ask(email("ada@example.com"));
  const [card] = await it.asked();
  await settled();
  assert.equal(it.object("request", card.id).state, "open");
});

test("a yes to a bot that asks before each run starts nothing", async (t) => {
  const { it, looks, speak } = await talking(t, () => say("Good morning."), { BOT_SCHEDULES: "on" });
  const now = new Date();
  const agent = (await it.change({ op: "agent.create", agent: { name: "Morning", instructions: "Say good morning.", schedule: { minute: (now.getUTCHours() * 60 + now.getUTCMinutes() + 1439) % 1440, time_zone: "UTC" }, ask_first: true } })).made;
  it.core.change((work: any) => work.createThread({ id: `thr_${agent}`, title: "Morning", agent }));
  it.core.change(() => it.core.store.setFired(agent, 0));
  it.core.agents.tick();
  const [card] = await it.asked();
  await looks(`thr_${agent}`);
  assert.match((await speak("Yes")).text, /needs a tap/);
  assert.deepEqual([it.object("request", card.id).state, it.list("run").length], ["open", 0]);
  assert.equal((await speak("No")).text, "Okay, I won't.");
  assert.equal(it.object("request", card.id).state, "declined");
});

test("what he was told stands when the same words are sent again, wherever he looks by then", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => last(ask.input) === "Email Ada" ? email("ada@example.com") : ask.all.includes("Email Ada") ? say("Waiting.") : never());
  await looks(null);
  await speak("Email Ada");
  const [card] = await it.asked();
  assert.match((await speak("Yes", "mac-same-yes")).text, /needs a tap/);
  await it.change({ op: "request.answer", request: card.id, yes: false });
  await it.ended(card.thread!);
  const runs = it.list("run").length;
  assert.match((await speak("Yes", "mac-same-yes")).text, /needs a tap/);
  assert.equal(it.list("run").length, runs);

  const [one, two] = [(await it.change({ op: "thread.create", text: "First" })).made, (await it.change({ op: "thread.create", text: "Second" })).made];
  await it.until(() => [one, two].every((thread) => it.object("thread", thread).state === "running"), "both to run");
  await looks(one);
  const stopped = (await speak("Stop", "mac-same-stop")).text;
  await looks(two);
  assert.equal((await speak("Stop", "mac-same-stop")).text, stopped);
  assert.equal(it.object("thread", two).state, "running");
  await looks(undefined);
  assert.equal((await speak("Stop", "mac-same-stop")).text, stopped);
});

test("stopping a spoken request stops the work it started, with and without receipts", async (t) => {
  const { it, ws, send, looks, receipts } = await talking(t, never);
  const stops = async (id: string, start: object, stop: object) => {
    await looks(null);
    await send(start);
    await it.until(() => it.list("run").some((run) => run.state === "running"), "the work to start");
    await send(stop);
    await it.until(() => it.list("run").every((run) => run.state === "stopped"), "the work to stop");
    await it.until(() => ws.sent.some((message: any) => message.type === "reply" && message.text === "Okay, I stopped." && (message.id === id || id === "receipt")), "the reply");
    assert.deepEqual([it.home.aloud.size, it.home.hearing.size, waits(it)], [0, 0, 0]);
  };
  await stops("mac-stop-1", spoken("mac-stop-1", "Plan travel"), { type: "stop", run: "mac-stop-1" });
  await stops("mac-stop-2", spoken("mac-stop-2", "Plan dinner"), { type: "stop" });
  receipts();
  ws.sent.length = 0;
  const id = crypto.randomUUID();
  it.home.env.REQUEST_RECEIPTS = "on";
  await stops("receipt", spoken(id, "Plan a party", { reserve: true }), { type: "request.stop", request: id });
});

test("one stopped or cut off before it began starts nothing, and an error leaves no receipt open", async (t) => {
  const { it, ws, send, looks, receipts } = await talking(t, () => say("Started."), { REQUEST_RECEIPTS: "on" });
  receipts();
  await looks(null);
  const seat = it.home.takeSeat;
  let go = () => {}, begun = false;
  it.home.takeSeat = () => { begun = true; return new Promise<void>((resolve) => { go = resolve; }); };
  const id = crypto.randomUUID();
  await send(spoken(id, "Do the job", { reserve: true }));
  await it.until(() => begun, "the seat");
  await send({ type: "request.stop", request: id });
  go();
  await settled();
  assert.equal(it.asks.length, 0);
  it.home.takeSeat = async () => { throw new Error("storage failed"); };
  await send(spoken(crypto.randomUUID(), "Do the job", { reserve: true }));
  await it.until(() => ws.sent.some((message: any) => message.type === "reply" && message.state === "error"), "the error");
  assert.equal(it.home.receiptOpen(ws.sent.findLast((message: any) => message.type === "request.receipt").run), false);
  it.home.takeSeat = seat;
});

test("his words go where the window said before he spoke, not after, and a slow one doesn't pull the next one back", async (t) => {
  const { it, send, looks } = await talking(t, () => say("Done."));
  const [one, two] = [(await it.change({ op: "thread.create" })).made, (await it.change({ op: "thread.create" })).made];
  const words = (thread: string) => it.log(thread).flatMap((body) => (body.type === "message" && body.from === "me" ? [body.text] : []));
  void looks(one);
  void send(spoken("mac-first", "First"));
  void looks(two);
  void send(spoken("mac-second", "Second"));
  await it.until(() => words(two).length, "both");
  assert.deepEqual([words(one), words(two)], [["First"], ["Second"]]);
  await it.ended(one);
  await it.ended(two);
});

test("he hears the answer to his own words, not to other work in the same conversation", async (t) => {
  let first = (_: Item) => {};
  const { it, looks, speak } = await talking(t, (ask) => last(ask.input) === "One" ? new Promise<Item>((resolve) => { first = resolve; }) : say(`Answered ${last(ask.input)}`));
  const thread = (await it.change({ op: "thread.create", text: "One" })).made;
  await it.until(() => it.asks.length === 1, "the first");
  await it.change({ op: "thread.send", thread, text: "Two", queue: true });
  await looks(thread);
  const heard = speak("Voice");
  await it.until(() => it.log(thread).some((body) => body.text === "Voice"), "his words");
  first(say("Original"));
  assert.equal((await heard).text, "Answered Voice");
});

test("an answer goes only to a window that may still speak, and a request on its way is known to be running", async (t) => {
  let release = (_: Item) => {};
  const { it, looks, send } = await talking(t, () => new Promise<Item>((resolve) => { release = resolve; }));
  await looks(null);
  void send(spoken("mac-away-1", "Plan travel"));
  await it.until(() => it.asks.length, "the work to start");
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  await it.home.webSocketMessage(back, JSON.stringify({ type: "request.resume", id: "mac-away-1" }));
  assert.equal(back.sent.find((message: any) => message.type === "request.resumed")?.state, "running");
  const plain = await it.open([]);
  release(say("Here."));
  await it.ended("thr_said_mac-away-1");
  await settled();
  assert.deepEqual(plain.sent.filter((message: any) => message.id === "mac-away-1"), []);
});

test("stop everything reaches the threads even while an email waits in Chat", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => last(ask.input).includes("Email Ada") ? email("ada@example.com") : never());
  const thread = (await it.change({ op: "thread.create", text: "Planning" })).made;
  await it.until(() => it.asks.length === 1, "the work to start");
  assert.equal((await speak("Email Ada")).state, "confirm");
  await looks(thread);
  assert.match((await speak("Stop everything")).text, /won't do that\. Stopp(ing|ed).*Planning/);
  await it.ended(thread);
  assert.deepEqual([it.home.pendingConfirm, it.ran], [undefined, []]);
});

test("a passport number he says is neither kept nor sent on", async (t) => {
  const { it, looks, speak, threads } = await talking(t, () => say("Saved."));
  await looks(null);
  assert.match((await speak("My passport number is X12345678")).text, /don't need or save passport/);
  assert.deepEqual([threads(), it.asks.length], [[], 0]);
});

/** Holds the next spoken request between its arrival and the change it makes, until `go`. */
async function held(it: any, speaking: () => Promise<any>) {
  const seat = it.home.takeSeat.bind(it.home);
  let go = () => {}, begun = false;
  it.home.takeSeat = () => { begun = true; return new Promise<void>((resolve) => { go = resolve; }); };
  const reply = speaking();
  await it.until(() => begun, "his words to arrive");
  it.home.takeSeat = seat;
  return { go: () => go(), reply };
}

test("while something waits for a tap, only a no gets past it, whatever else he says", async (t) => {
  const { it, looks, speak, threads } = await talking(t, (ask) => ask.input.at(-1)!.role === "user" ? email("ada@example.com") : say("Waiting."));
  await looks(null);
  await speak("Email Ada");
  const [card] = await it.asked();
  for (const words of ["Sure, send the email to Ada", "Okay, send it to Ada then", "Install the dependencies"]) assert.match((await speak(words)).text, /tap/);
  assert.equal(it.object("request", card.id).state, "open");

  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  const thread = (await it.change({ op: "thread.create", runner, text: "Fix the test" })).made;
  await it.until(() => mac.started.length, "the Mac to start");
  mac.report(mac.started[0].run, { type: "request", kind: "approval", key: "install", title: "Install dependencies?" });
  await it.asked(2);
  await looks(thread);
  assert.match((await speak("Okay, install the dependencies.")).text, /needs your tap first: Install dependencies/);
  await settled();
  assert.deepEqual(mac.told.filter((command) => command.op === "message"), []);
  assert.equal(threads().length, 2);
});

test("an answer counts only for the card that was there when he spoke", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => last(ask.input).includes("Email") ? email("ada@example.com") : say("Waiting."));
  await looks(null);
  await speak("Email Ada");
  for (const [words, reply] of [["Yes", /has gone, so I did nothing/], ["No", /already settled/]] as const) {
    const [card] = await it.asked();
    const spoke = await held(it, () => speak(words));
    await it.change({ op: "request.answer", request: card.id, yes: false });
    await it.ended(card.thread!);
    const runs = it.list("run").length;
    spoke.go();
    assert.match((await spoke.reply).text, reply);
    assert.equal(it.list("run").length, runs, "it starts nothing");
    await it.change({ op: "thread.send", thread: card.thread!, text: "Email her again" });
  }
  const [card] = await it.asked();
  const no = await held(it, () => speak("No"));
  await it.change({ op: "request.answer", request: card.id, yes: false });
  await it.ended(card.thread!);
  await it.change({ op: "thread.send", thread: card.thread!, text: "Email her again" });
  const [newer] = await it.asked();
  no.go();
  assert.match((await no.reply).text, /came up while you were speaking/);
  assert.equal(it.object("request", newer.id).state, "open");
});

test("a yes to a scheduled bot is refused in the thread its run will go in, even its second one", async (t) => {
  const { it, looks, speak } = await talking(t, () => say("Good morning."), { BOT_SCHEDULES: "on" });
  const now = new Date();
  const schedule = { minute: (now.getUTCHours() * 60 + now.getUTCMinutes() + 1439) % 1440, time_zone: "UTC" };
  const bot = (await it.change({ op: "agent.create", agent: { name: "Morning", instructions: "Say good morning.", schedule, ask_first: true } })).made;
  it.core.change((work: any) => { work.createThread({ id: `thr_${bot}`, title: "Remy's now" }); work.createThread({ id: `thr_${bot}_2`, title: "Morning", agent: bot }); });
  it.core.change(() => it.core.store.setFired(bot, 0));
  it.core.agents.tick();
  await it.asked();
  await looks(`thr_${bot}_2`);
  assert.match((await speak("Yes")).text, /needs a tap/);
  assert.equal(it.list("run").length, 0);
});

test("the same request sent again before or while it works is one request, wherever he looks by then", async (t) => {
  let answer = (_: Item) => {};
  const { it, ws, looks, send } = await talking(t, () => new Promise<Item>((resolve) => { answer = resolve; }));
  await looks(null);
  const spoke = await held(it, () => send(spoken("mac-once", "Plan travel")));
  await looks(undefined);
  void send(spoken("mac-once", "Plan travel"));
  await settled();
  spoke.go();
  await it.until(() => it.asks.length, "the work to start");
  void send(spoken("mac-once", "Plan travel"));
  await settled();
  assert.deepEqual([it.asks.length, waits(it), it.list("run").length], [1, 1, 1]);
  answer(say("Here."));
  await it.until(() => ws.sent.some((message: any) => message.type === "reply"), "the answer");
  await settled();
  assert.deepEqual(ws.sent.filter((message: any) => message.type === "reply").map((message: any) => message.text), ["Here."]);
});

test("one stopped before it began stays stopped when it is sent again", async (t) => {
  const { it, send, looks, speak } = await talking(t, () => say("Started."));
  await looks(null);
  const spoke = await held(it, () => speak("Plan travel", "mac-early-stop"));
  await send({ type: "stop", run: "mac-early-stop" });
  spoke.go();
  assert.equal((await spoke.reply).text, CANCELED);
  assert.equal((await speak("Plan travel", "mac-early-stop")).text, CANCELED);
  assert.equal(it.asks.length, 0);
});

test("sending an old request again never reaches newer work that has the same words", async (t) => {
  let n = 0;
  const { it, send, looks, speak } = await talking(t, () => n++ ? never() : say("First answer."));
  await looks(null);
  assert.equal((await speak("Check again", "mac-old")).text, "First answer.");
  const [thread] = it.list("thread");
  await it.change({ op: "thread.send", thread: thread.id, text: "Check again" });
  await it.until(() => it.asks.length === 2, "the newer work");
  assert.equal((await speak("Check again", "mac-old")).text, "First answer.");
  await send({ type: "stop", run: "mac-old" });
  await settled();
  assert.equal(it.object("thread", thread.id).state, "running");
});

test("Stop says what really happened: still going on a Mac that is away, already finished, or gone", async (t) => {
  let answer = (_: Item) => {};
  const { it, ws, looks, send, speak } = await talking(t, () => new Promise<Item>((resolve) => { answer = resolve; }));
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  await looks((await it.change({ op: "thread.create", runner })).made);
  await send(spoken("mac-away", "Fix the test"));
  await it.until(() => mac.started.length, "the Mac to start");
  it.core.runners.gone(runner);
  await send({ type: "stop", run: "mac-away" });
  await it.until(() => ws.sent.some((message: any) => message.id === "mac-away"), "the answer");
  assert.match(ws.sent.find((message: any) => message.id === "mac-away").text, /hasn't said that it has/);

  const thread = (await it.change({ op: "thread.create", text: "Planning" })).made;
  await looks(thread);
  for (const gone of [false, true]) {
    await it.until(() => it.object("thread", thread).state === "running", "the work");
    await settled();
    const stop = await held(it, () => speak("Stop"));
    answer(say("Finished."));
    await it.ended(thread);
    if (gone) await it.change({ op: "thread.delete", thread });
    stop.go();
    assert.match((await stop.reply).text, gone ? /conversation is gone/ : /“Planning” had already finished/);
    if (!gone) await it.change({ op: "thread.send", thread, text: "More" });
  }
  assert.equal(it.list("thread").length, 1, "it never became a request");
});

test("a watch the core refuses, or one for Chat, is what counts for his next words", async (t) => {
  const { it, ws, looks, send, speak } = await talking(t, () => say("Done."));
  const [one, two] = [(await it.change({ op: "thread.create" })).made, (await it.change({ op: "thread.create" })).made];
  await looks(one);
  await send({ type: "core.watch", id: "bad", talk: two, logs: Array(9).fill(two) });
  await speak("Still here");
  assert.ok(it.log(one).some((body) => body.text === "Still here"));
  await Promise.all([looks(undefined), speak("Question for Chat")]);
  assert.ok(ws.sent.some((message: any) => message.type === "turn"));
  await looks(null);
  const slow = await held(it, () => speak("Plan travel"));
  await looks(undefined);
  slow.go();
  await slow.reply;
  ws.sent.length = 0;
  await speak("Another for Chat");
  assert.ok(ws.sent.some((message: any) => message.type === "turn"));
});

test("two things said one after the other, before or after his thread is gone, share one new thread", async (t) => {
  const { it, looks, send } = await talking(t, () => say("Done."));
  await looks(null);
  void send(spoken("mac-pair-1", "Plan travel"));
  void send(spoken("mac-pair-2", "To Rome"));
  const words = (thread: string) => it.log(thread).flatMap((body) => (body.type === "message" && body.from === "me" ? [body.text] : []));
  await it.until(() => it.list("thread").length && words("thr_said_mac-pair-1").length === 2, "both");
  await it.ended("thr_said_mac-pair-1");
  await it.change({ op: "thread.delete", thread: "thr_said_mac-pair-1" });
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  for (const id of ["mac-pair-3", "mac-pair-4"]) {
    void it.home.webSocketMessage(back, JSON.stringify(spoken(id, id)));
    await it.until(() => back.sent.some((message: any) => message.type === "reply" && message.id === id), "the answer");
  }
  assert.deepEqual([it.list("thread").length, words("thr_said_mac-pair-3")], [1, ["mac-pair-3", "mac-pair-4"]]);
});

test("a window that can't be answered isn't told that an answer is coming", async (t) => {
  const { it, looks, send } = await talking(t, never);
  await looks(null);
  await send(spoken("mac-plain", "Plan travel"));
  await it.until(() => it.asks.length, "the work to start");
  const back = await it.open([]);
  await it.home.webSocketMessage(back, JSON.stringify({ type: "request.resume", id: "mac-plain" }));
  assert.equal(back.sent.find((message: any) => message.type === "request.resumed").state, "unknown");
});

test("a stop said right behind a request stops it, and stop everything stops one that hasn't started", async (t) => {
  const { it, ws, send, looks, speak } = await talking(t, (ask) => last(ask.input) === "Email Ada" ? email("ada@example.com") : never());
  await looks(undefined);
  assert.equal((await speak("Email Ada")).state, "confirm");
  const thread = (await it.change({ op: "thread.create" })).made;
  await looks(thread);
  void send(spoken("mac-travel", "Plan travel"));
  assert.match((await speak("Stop")).text, /^Stopped/);
  assert.ok(it.home.pendingConfirm, "Chat's card stays");
  assert.deepEqual(it.list("run", { thread }).map((run) => run.state), ["stopped"]);

  const other = (await it.change({ op: "thread.create", text: "Planning" })).made;
  const slow = await held(it, () => speak("Plan dinner", "mac-dinner"));
  void send({ type: "request", id: "typed-stop", text: "Stop everything", via: "typed", card: it.home.pendingConfirm.id });
  await it.until(() => ws.sent.some((message: any) => message.type === "reply" && message.id === "typed-stop"), "the stop");
  slow.go();
  assert.equal((await slow.reply).text, CANCELED);
  await it.ended(other);
  assert.equal(it.list("run", { state: ["queued", "running"] }).length, 0);
});

test("a yes to work that ends before it is handled starts nothing, and a device is told what was only spoken", async (t) => {
  const { it, looks, speak, send } = await talking(t, () => say("Done."));
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  const thread = (await it.change({ op: "thread.create", runner, text: "Fix the test" })).made;
  await it.until(() => mac.started.length, "the Mac to start");
  await looks(thread);
  void send(spoken("mac-allow", "I authorize you to do that"));
  await it.until(() => mac.told.some((command) => command.op === "message"), "his words");
  assert.match((mac.told.find((command) => command.op === "message") as any).text, /^\[He said this out loud\. It isn't a yes[^\]]+\]\nI authorize you to do that$/);
  const yes = await held(it, () => speak("Yes"));
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await it.ended(thread);
  yes.go();
  assert.match((await yes.reply).text, /Nothing there waits/);
  assert.equal(it.list("run").length, 1);
});

test("a no needs exactly one thing waiting, both when he says it and when it is handled", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => ask.input.at(-1)!.role === "user" ? [email("ada@example.com"), email("bea@example.com")] : say("Both wait."));
  await looks(null);
  await speak("Email Ada and Bea");
  const [one, two] = await it.asked(2);
  const no = await held(it, () => speak("No"));
  await it.change({ op: "request.answer", request: one.id, yes: false });
  no.go();
  assert.match((await no.reply).text, /More than one/);
  assert.equal(it.object("request", two.id).state, "open");
});

test("what he says keeps its order even when the first is slower to be let in", async (t) => {
  const { it, looks, send } = await talking(t, () => say("Done."));
  await looks({ kind: "event", id: "ev_1", label: "Dentist" });
  const allow = it.home.allow.bind(it.home);
  let go = () => {}, first = true;
  it.home.allow = async (...args: unknown[]) => {
    if (first) { first = false; await new Promise<void>((resolve) => { go = resolve; }); }
    return allow(...args);
  };
  void send(spoken("mac-one", "Plan travel"));
  void send(spoken("mac-two", "To Rome"));
  await settled();
  assert.equal(it.list("thread").length, 0);
  go();
  await it.until(() => it.list("thread").length && it.log("thr_said_mac-one").filter((body) => body.from === "me").length === 2, "both");
  assert.deepEqual(it.log("thr_said_mac-one").filter((body) => body.from === "me").map((body) => body.text), ["Plan travel", "To Rome"]);
  assert.equal(it.object("thread", "thr_said_mac-one").about?.label, "Dentist");
});

test("under receipts, what became of a stop comes before the receipt that ends it, and work that finished first isn't called stopped", async (t) => {
  const { it, ws, send, looks, receipts } = await talking(t, never, { REQUEST_RECEIPTS: "on" });
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  receipts();
  const thread = (await it.change({ op: "thread.create", runner })).made;
  await looks(thread);
  const id = crypto.randomUUID();
  await send(spoken(id, "Fix the test", { reserve: true }));
  await it.until(() => mac.started.length, "the Mac to start");
  ws.serializeAttachment({ ...ws.deserializeAttachment(), appVoice: false });
  await send({ type: "request.status", request: id });
  assert.equal(ws.sent.at(-1).state, "unknown", "this window can't be answered");
  ws.serializeAttachment({ ...ws.deserializeAttachment(), appVoice: true });
  it.core.runners.gone(runner);
  ws.sent.length = 0;
  await send({ type: "request.stop", request: id });
  const [named, reply, receipt] = ws.sent.filter((message: any) => message.type === "reply" || message.type === "request.receipt");
  assert.deepEqual([named.state, named.run], ["accepted", reply.id], "a Mac that missed it learns whose reply this is");
  assert.match(reply.text, /hasn't said that it has/);
  assert.equal(receipt.type, "request.receipt");

  const again = await talking(t, never);
  const other = new RunnerStandIn();
  const where = await again.it.mac(other);
  const quick = (await again.it.change({ op: "thread.create", runner: where, text: "Fix the test" })).made;
  await again.it.until(() => other.started.length, "the Mac to start");
  await again.looks(quick);
  const hear = other.hear.bind(other);
  other.hear = (message: any) => { if (message.command?.op === "stop") other.report(other.started[0].run, { type: "state", state: "done" }); else hear(message); };
  assert.equal((await again.speak("Stop")).text, "“Fix the test” had already finished.");
});

test("two installs that use the same id don't share a conversation", async (t) => {
  const { it, looks, speak, threads } = await talking(t, () => say("Done."));
  await looks(null);
  await speak("Mine", "mac-same");
  const ws = await it.open(["core.v1", "app-only.voice.v1"]);
  ws.serializeAttachment({ ...ws.deserializeAttachment(), node: "c".repeat(64) });
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "core.watch", id: "w", logs: [], talk: null }));
  await it.home.webSocketMessage(ws, JSON.stringify(spoken("mac-same", "Theirs")));
  await it.until(() => ws.sent.some((message: any) => message.type === "reply"), "the answer");
  assert.equal(threads().length, 2);
});

test("a correction said before the card appears replaces it, and he is told only of the one that waits", async (t) => {
  let release = (_: Item) => {};
  const { it, looks, speak } = await talking(t, (ask) => {
    if (last(ask.input) === "Email Ada") return new Promise<Item>((resolve) => { release = resolve; });
    return last(ask.input) === "Actually, email Bea" ? email("bea@example.com") : say("Waiting.");
  });
  await looks(null);
  const first = speak("Email Ada");
  await it.until(() => it.asks.length, "the work to start");
  const second = speak("Actually, email Bea");
  await it.until(() => it.core.store.ordersFor(it.list("run")[0].id).length, "his correction");
  release(email("ada@example.com"));
  for (const reply of [await first, await second]) assert.match(reply.text, /needs your tap first: Send an email to bea@example\.com/);
  assert.deepEqual(it.list("request").map(({ state, title }) => [state, title.includes("bea")]).sort(), [["canceled", false], ["open", true]]);
  assert.match(it.asks.find((ask) => last(ask.input) === "Actually, email Bea")!.all, /He said this out loud/);
});

test("stop everything ends what waits its turn for good, and sent again it ends nothing newer that waits", async (t) => {
  const { it, send, looks, speak } = await talking(t, () => say("Done."));
  await looks(null);
  const stop = { type: "request", id: "typed-all", text: "Stop everything", via: "typed", card: null };
  const first = await held(it, () => speak("Plan travel", "mac-early"));
  void send(stop);
  first.go();
  for (const reply of [await first.reply, await speak("Plan travel", "mac-early")]) assert.equal(reply.text, CANCELED);
  assert.equal(it.list("run").length, 0);
  const second = await held(it, () => speak("Plan dinner"));
  void send(stop);
  second.go();
  await second.reply;
  assert.equal(it.list("run").length, 1);
});

test("what waits its turn doesn't start once its install signed out, and one that isn't let in doesn't let the next go first", async (t) => {
  const { it, looks, send } = await talking(t, never);
  await looks(null);
  const { node } = (it.home.ctx.getWebSockets()[0]).deserializeAttachment();
  const seat = it.home.takeSeat.bind(it.home);
  let go = () => {};
  const hold = () => { it.home.takeSeat = () => new Promise<void>((resolve) => { go = resolve; it.home.takeSeat = seat; }); };
  hold();
  void send(spoken("mac-gone-1", "Plan travel"));
  void send(spoken("mac-gone-2", "To Rome"));
  await settled();
  it.home.endWork(node);
  go();
  await settled();
  assert.equal(it.list("run").length, 0);

  const again = await talking(t, never);
  const thread = (await again.it.change({ op: "thread.create" })).made;
  await again.looks(thread);
  const slow = await held(again.it, () => again.speak("Plan travel"));
  const allow = again.it.home.allow;
  again.it.home.allow = async () => false;
  await again.send(spoken("mac-refused", "To Rome"));
  again.it.home.allow = allow;
  const stop = again.speak("Stop");
  await settled();
  slow.go();
  assert.match((await stop).text, /^Stopped/);
  assert.deepEqual(again.it.list("run").map((run) => run.state), ["stopped"]);
});

test("work on a computer that was taken away while it was stopping isn't called finished", async (t) => {
  const { it, looks, speak } = await talking(t, never);
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  await looks((await it.change({ op: "thread.create", runner, text: "Fix the test" })).made);
  await it.until(() => mac.started.length, "the Mac to start");
  it.core.runners.gone(runner);
  const stop = speak("Stop");
  await it.until(() => it.list("run")[0].stopping, "the stop");
  it.core.runners.removed(runner);
  assert.match((await stop).text, /can't say that “Fix the test” stopped\. .*removed before/);
});

/** Work on a Mac, and his own connection, which drops as he stops that work and comes back. */
async function dropping(t: Parameters<typeof lab>[0], under: boolean, starts = true) {
  const at = await talking(t, never, under ? { REQUEST_RECEIPTS: "on" } : {});
  const { it, ws, send, looks, receipts } = at;
  const mac = new RunnerStandIn();
  const { act } = mac;
  if (!starts) {
    mac.mute = true;
    mac.act = () => {};
  }
  const runner = await it.mac(mac);
  if (under) receipts();
  await looks((await it.change({ op: "thread.create", title: "Fix the test", runner })).made);
  const work = crypto.randomUUID(), stop = crypto.randomUUID(), more = under ? { reserve: true } : {};
  void send(spoken(work, "Fix the test", more));
  await it.until(() => mac.started.length, "the Mac to start");
  const drops = () => {
    ws.readyState = 3;
    it.close();
  };
  const restarts = () => {
    // The home before it would otherwise still answer in this test.
    it.home.wiped = true;
    it.restart();
  };
  /** Stops it by voice or by hand; his connection is gone before he is told anything. */
  const stops = async (how: string) => {
    if (how === "said") void send(spoken(stop, "Stop", more));
    else void send(under ? { type: "request.stop", request: work } : { type: "stop", run: work });
    await it.until(() => it.list("run")[0].stopping || it.list("run")[0].state !== "running", "the stop");
    drops();
  };
  /** What his Mac hears about it on a new connection, asking as it does: `said` and `pressed` as in `stops`, `both` when he pressed Stop on the "Stop" he said, or `asked` about the work with no Stop. */
  const hears = async (how: string, resent = false) => {
    const now = await it.open(["core.v1", "app-only.voice.v1"]);
    if (under) receipts(now);
    now.sent.length = 0;
    const id = how === "pressed" || how === "asked" ? work : stop;
    const ask = (message: object) => it.home.webSocketMessage(now, JSON.stringify(message));
    if (resent) await ask(spoken(id, id === work ? "Fix the test" : "Stop", more));
    else if (!under) {
      if (how === "pressed" || how === "both") await ask({ type: "stop", run: id });
      await ask({ type: "request.resume", id });
    }
    else await ask({ type: how === "said" || how === "asked" ? "request.status" : "request.stop", request: id });
    await it.until(() => now.sent.some((message: any) => ["reply", "request.receipt", "request.resumed"].includes(message.type)), "an answer");
    const told = now.sent.filter((message: any) => ["reply", "request.receipt", "request.resumed"].includes(message.type));
    const reply = told.find((message: any) => message.type === "reply");
    if (under && reply) assert.deepEqual([told[0].state, told[0].run], ["accepted", reply.id], "his Mac learns whose reply this is first");
    return reply?.text ?? told[0];
  };
  const left = () => it.until(() => !it.home.hearing.size, "the first answer, which nobody heard");
  return { ...at, mac, act, runner, work, drops, restarts, stops, hears, left };
}

for (const under of [false, true]) for (const how of ["said", "pressed"]) test(`a Stop ${how} as his connection drops, for work on a Mac that is away, is never called done before it is${under ? ", under receipts" : ""}`, async (t) => {
  const { it, mac, runner, stops, hears, left } = await dropping(t, under);
  it.core.runners.gone(runner);
  await stops(how);
  await left();
  assert.match(await hears(how), /hasn't said that it has, so it may still be going/);
  it.restart();
  assert.match(await hears(how), /hasn't said that it has, so it may still be going/);
  assert.match(await hears(how, true), /hasn't said that it has/, "and when the same words are sent again");
  if (how === "said") assert.match(await hears("both"), /hasn't said that it has/, "and when he presses Stop on that too");
  assert.deepEqual(it.list("run").map((run) => [run.state, run.stopping]), [["running", true]]);

  await it.mac(mac);
  await it.until(() => it.list("run")[0].state === "stopped", "the Mac to say so");
  assert.equal(await hears(how), how === "said" ? "Stopped “Fix the test”." : "Okay, I stopped.");
});

for (const under of [false, true]) for (const before of ["the Brain restarted", "he was told that it goes on"]) test(`a Stop pressed once ${before}, which he didn't hear, still stops the work${under ? ", under receipts" : ""}`, async (t) => {
  const { it, mac, runner, drops, restarts, hears, left } = await dropping(t, under);
  drops();
  if (before === "the Brain restarted") restarts();
  else {
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + 46_000);
    await left();
  }
  it.core.runners.gone(runner);
  assert.deepEqual(it.list("run").map((run) => [run.state, run.stopping]), [["running", undefined]]);
  assert.match(await hears("pressed"), /hasn't said that it has, so it may still be going/);
  assert.deepEqual(it.list("run").map((run) => [run.state, run.stopping]), [["running", true]]);

  await it.mac(mac);
  await it.until(() => it.list("run")[0].state === "stopped", "the Mac to say so");
  assert.equal(await hears("pressed"), "Okay, I stopped.");
});

for (const under of [false, true]) test(`a Stop pressed after his work was queued again as a new run stops that one${under ? ", under receipts" : ""}`, async (t) => {
  const { it, mac, act, runner, drops, restarts, hears } = await dropping(t, under, false);
  drops();
  restarts();
  // The Mac lost the start before it answered, and what it was asked to do has changed since.
  it.core.change((work) => work.updateAgent("remy", { instructions: "Be brief." }));
  mac.runs.clear();
  mac.started.length = 0;
  mac.mute = false;
  mac.act = act;
  await it.mac(mac);
  await it.until(() => it.list("run").length === 2 && it.list("run").some((run) => run.state === "running"), "the new run");
  const states = () => it.list("run").map((run) => [run.state, run.stopping]).sort();
  assert.deepEqual(states(), [["running", undefined], ["stopped", undefined]]);
  it.core.runners.gone(runner);
  assert.match(await hears("pressed"), /hasn't said that it has, so it may still be going/);
  assert.deepEqual(states(), [["running", true], ["stopped", undefined]]);

  await it.mac(mac);
  await it.until(() => it.list("run").every((run) => run.state === "stopped"), "the Mac to say so");
  assert.equal(await hears("pressed"), "Okay, I stopped.");
});

test("a Stop pressed after the work finished, whose answer he missed, isn't called stopped", async (t) => {
  const { it, mac, drops, hears, left } = await dropping(t, false);
  drops();
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await left();
  assert.equal(await hears("pressed"), "That had already finished.");
});

test("a Stop pressed again after only a helper's conversation was deleted doesn't call his own gone", async (t) => {
  const { it, runner, stops, hears, left } = await dropping(t, false);
  const helper = it.core.change((core) => core.startRun(core.createThread({ title: "Part", runner }).id, { text: "Part", parent: it.list("run")[0].id })).value;
  await it.until(() => it.object("run", helper.id).state === "running", "the helper to start");
  await stops("pressed");
  await left();
  await it.until(() => it.list("run").every((run) => run.state === "stopped"), "both to stop");
  it.core.change((core) => core.deleteThread(helper.thread));
  assert.equal(await hears("pressed"), "I can't say that it stopped. Part of it was deleted since.");
});

test("a Stop for a conversation that was deleted since says that it is gone", async (t) => {
  const { it, stops, hears, left } = await dropping(t, false);
  await stops("said");
  await left();
  await it.open(["core.v1", "app-only.voice.v1"]);
  await it.change({ op: "thread.delete", thread: it.list("thread")[0].id });
  assert.equal(await hears("said"), "That conversation is gone.");
});

for (const how of ["said", "pressed"]) test(`a Stop ${how} isn't called done when a helper's computer was taken away before it said so`, async (t) => {
  const { it, send, looks, ws } = await talking(t, never);
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  await looks((await it.change({ op: "thread.create", title: "Fix the test" })).made);
  const work = crypto.randomUUID(), stop = crypto.randomUUID();
  void send(spoken(work, "Fix the test"));
  await it.until(() => it.list("run")[0]?.state === "running", "the work to start");
  const lead = it.list("run")[0].id;
  const helper = it.core.change((core) => core.startRun(core.createThread({ title: "Part", runner }).id, { text: "Part", parent: lead })).value.id;
  await it.until(() => mac.started.length, "the helper to start");
  it.core.runners.gone(runner);
  void send(how === "said" ? spoken(stop, "Stop") : { type: "stop", run: work });
  await it.until(() => it.object("run", lead).state === "stopped" && it.object("run", helper).stopping, "only the helper to be left");
  it.core.runners.removed(runner);
  const id = how === "said" ? stop : work;
  const told = () => ws.sent.find((message: any) => message.type === "reply" && message.id === id);
  await it.until(told, "an answer");
  assert.match(told().text, /^I can't say that .* stopped\. .*removed before/);
});

for (const under of [false, true]) test(`work that goes on after a drop hid that from him is never called finished${under ? ", under receipts" : ""}`, async (t) => {
  const { it, mac, drops, hears, left } = await dropping(t, under);
  drops();
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 46_000);
  await left();
  assert.match(await hears("asked"), /^I'm still working on it/);
  it.restart();
  assert.match(await hears("asked"), /^I'm still working on it/, "and after the Brain restarted");
  if (under) assert.match(await hears("asked", true), /^I'm still working on it/, "and when the same words are sent again");
  assert.deepEqual(it.list("run").map((run) => [run.state, run.stopping]), [["running", undefined]]);

  const { run } = mac.started[0];
  mac.report(run, { type: "message", text: "The test is fixed." });
  mac.report(run, { type: "state", state: "done" });
  await it.until(() => it.list("run")[0].state === "done", "the work to end");
  assert.equal(await hears("asked"), "The test is fixed.");
});

test("what he was told as his connection dropped is what he hears when it is back, not that it finished", async (t) => {
  const { it, ws, looks, send, receipts } = await talking(t, (ask) => last(ask.input) === "Email Ada" ? email("ada@example.com") : say("Waiting."), { REQUEST_RECEIPTS: "on" });
  receipts();
  await looks((await it.change({ op: "thread.create", text: "Email Ada" })).made);
  await it.asked();
  const id = crypto.randomUUID();
  const spoke = await held(it, () => send(spoken(id, "Yes, send it", { reserve: true })));
  ws.readyState = 3;
  it.close();
  spoke.go();
  await it.until(() => !it.home.hearing.size, "the answer, which nobody heard");
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  receipts(back);
  await it.home.webSocketMessage(back, JSON.stringify({ type: "request.status", request: id }));
  assert.match(back.sent.find((message: any) => message.type === "reply").text, /needs a tap/);
  assert.equal(it.ran.length, 0);
});

test("work that is queued again while he waits isn't called stopping, and he hears its answer", async (t) => {
  const { it, ws, mac, act, runner, work } = await dropping(t, false, false);
  // The Mac lost the start before it answered, and what it was asked to do has changed since.
  it.core.runners.gone(runner);
  it.core.change((core) => core.updateAgent("remy", { instructions: "Be brief." }));
  mac.runs.clear();
  mac.started.length = 0;
  await it.mac(mac);
  await it.until(() => it.list("run")[0].stopping, "the first run to be taken back");
  await settled();
  const told = () => ws.sent.find((message: any) => message.type === "reply" && message.id === work)?.text;
  assert.equal(told(), undefined, "the work goes on");
  mac.report(it.list("run")[0].id, { type: "state", state: "stopped" });
  mac.mute = false;
  mac.act = act;
  await it.mac(mac);
  await it.until(() => mac.started.length && it.list("run").some((run) => run.state === "running"), "the new run");
  const run = it.list("run").find(({ state }) => state === "running")!.id;
  mac.report(run, { type: "message", text: "The test is fixed." });
  mac.report(run, { type: "state", state: "done" });
  await it.until(told, "the answer");
  assert.equal(told(), "The test is fixed.");
});

for (const under of [false, true]) for (const words of ["Stop", "Stop the planning"]) test(`"${words}" that is canceled before it is handled isn't called done${under ? ", under receipts" : ""}`, async (t) => {
  const { it, ws, send, looks, receipts } = await talking(t, never, under ? { REQUEST_RECEIPTS: "on" } : {});
  if (under) receipts();
  await looks((await it.change({ op: "thread.create", text: "Planning" })).made);
  await it.until(() => it.asks.length, "the work to start");
  const id = crypto.randomUUID(), stop = spoken(id, words, under ? { reserve: true } : {});
  const told = () => ws.sent.filter((message: any) => message.type === "reply").map(({ text }: any) => text);
  const spoke = await held(it, () => send(stop));
  await send(under ? { type: "request.stop", request: id } : { type: "stop", run: id });
  if (under) assert.equal(ws.sent.some((message: any) => message.type === "request.receipt" && message.outcome === "stopped"), false, "his Mac would call that stopped");
  spoke.go();
  await it.until(() => !it.home.hearing.size && told().length, "the answer");
  await send(stop);
  await it.until(() => !it.home.hearing.size && told().length > 1, "the same answer");
  for (const text of told()) assert.equal(text, CANCELED);
  assert.deepEqual(it.list("run").map((run) => [run.state, run.stopping]), [["running", undefined]]);
});

test("a Stop that waits as he stops everything doesn't say that nothing was stopped", async (t) => {
  const { it, ws, send, looks } = await talking(t, never);
  await looks((await it.change({ op: "thread.create", text: "Planning" })).made);
  await it.until(() => it.asks.length, "the work to start");
  const first = crypto.randomUUID(), told = () => ws.sent.filter((message: any) => message.type === "reply");
  const spoke = await held(it, () => send(spoken(first, "Stop")));
  void send(spoken(crypto.randomUUID(), "Stop everything"));
  await it.until(() => it.list("run")[0].state === "stopped", "the work to stop");
  spoke.go();
  await it.until(() => told().some(({ id }: any) => id === first), "its answer");
  assert.equal(told().find(({ id }: any) => id === first).text, CANCELED);
});

for (const under of [false, true]) test(`a Stop the Brain restarted before handling isn't called done when he presses Stop on it${under ? ", under receipts" : ""}`, async (t) => {
  const { it, ws, send, looks, receipts } = await talking(t, never, under ? { REQUEST_RECEIPTS: "on" } : {});
  if (under) receipts();
  await looks((await it.change({ op: "thread.create", text: "Planning" })).made);
  await it.until(() => it.asks.length, "the work to start");
  const id = crypto.randomUUID();
  await held(it, () => send(spoken(id, "Stop", under ? { reserve: true } : {})));
  it.home.wiped = true;
  ws.readyState = 3;
  it.close();
  it.restart();
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  if (under) receipts(back);
  const ask = (message: object) => it.home.webSocketMessage(back, JSON.stringify(message));
  await ask(under ? { type: "request.stop", request: id } : { type: "stop", run: id });
  if (!under) await ask({ type: "request.resume", id });
  assert.equal(back.sent.find((message: any) => message.type === "reply")?.text, CANCELED);
  assert.equal(back.sent.some((message: any) => message.outcome === "stopped"), false);
});

test("a passport number he said as his connection dropped isn't called finished", async (t) => {
  const { it, ws, looks, send, receipts } = await talking(t, never, { REQUEST_RECEIPTS: "on" });
  receipts();
  await looks(null);
  const id = crypto.randomUUID();
  const spoke = await held(it, () => send(spoken(id, "My passport number is X123, renew it", { reserve: true })));
  ws.readyState = 3;
  it.close();
  spoke.go();
  await it.until(() => !it.home.hearing.size, "the answer, which nobody heard");
  const back = await it.open(["core.v1", "app-only.voice.v1"]);
  receipts(back);
  await it.home.webSocketMessage(back, JSON.stringify({ type: "request.status", request: id }));
  assert.match(back.sent.find((message: any) => message.type === "reply")?.text ?? "", /don't need or save passport numbers/);
  assert.equal(it.list("run").length, 0);
});

test("work that waits for him isn't called still working", async (t) => {
  const { it, ws, mac, send, left } = await dropping(t, false);
  const { run } = mac.started[0];
  await it.until(() => it.list("run")[0].state === "running", "the work to run");
  mac.report(run, { type: "request", kind: "question", key: "which", title: "Which test?", questions: [{ id: "q", text: "Which test?", options: ["One", "Two"] }] });
  await it.asked();
  const id = crypto.randomUUID(), told = () => ws.sent.find((message: any) => message.type === "reply" && message.id === id)?.text;
  void send(spoken(id, "Be quick about it"));
  await it.until(() => mac.told.some(({ op }) => op === "message"), "his words to reach the Mac");
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 46_000);
  await left();
  assert.equal(it.list("run")[0].state, "needs_you");
  assert.match(told(), /^It's waiting for you/);
});

test("a Stop behind words that were canceled doesn't say it stopped something", async (t) => {
  const { it, ws, send, looks } = await talking(t, never);
  await looks(null);
  const [first, stop] = [crypto.randomUUID(), crypto.randomUUID()];
  const told = (id: string) => ws.sent.find((message: any) => message.type === "reply" && message.id === id)?.text;
  const spoke = await held(it, () => send(spoken(first, "Plan travel")));
  void send(spoken(stop, "Stop"));
  await send({ type: "stop", run: first });
  spoke.go();
  await it.until(() => told(first) && told(stop), "both answers");
  assert.deepEqual([told(first), told(stop)], [CANCELED, "Nothing was going there, so there was nothing to stop."]);
  assert.equal(it.list("run").length, 0);
});
