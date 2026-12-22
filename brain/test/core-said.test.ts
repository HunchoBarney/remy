import assert from "node:assert/strict";
import { test } from "node:test";
import { said } from "../src/core/said.ts";
import { type Ask, type Item, lab, last, say, use } from "./agent-lab.ts";

const email = (to: string) => use("apps", { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: to, subject: "Hi", body: "Hello" } });

/** A window that works with threads and takes his voice. */
async function talking(t: Parameters<typeof lab>[0], answer: Parameters<typeof lab>[1], env = {}) {
  const it = lab(t, answer, env);
  const ws = await it.open(["core.v1", "app-only.voice.v1"]);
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
  return { it, ws, send, looks, speak, threads };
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

test("a spoken yes approves nothing and leaves the card, a spoken no turns it down, and a tap still works", async (t) => {
  const { it, looks, speak } = await talking(t, (ask) => {
    const told = last(ask.input);
    if (/it's done/.test(told)) return say("Sent.");
    if (/He said no/.test(told)) return say("Okay, I won't send it.");
    return ask.input.at(-1)!.role === "user" ? email("ada@example.com") : say("Waiting.");
  });
  await looks(null);
  const asked = await speak("Email Ada");
  assert.deepEqual([asked.state, asked.text], ["confirm", "This needs your yes first: Send an email to ada@example.com: Hi."]);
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

test("work that takes long goes on, and he is told so before the microphone closes", async (t) => {
  let release = () => {};
  const { it } = await talking(t, async () => { await new Promise<void>((resolve) => { release = resolve; }); return say("Here it is."); });
  await it.change({ op: "thread.create" });
  const aloud = new Set<string>();
  const heard = await said(it.core, { id: "mac-long", text: "Look into it", talk: null, node: "n", shows: () => {}, aloud, over: () => false }, 20);
  assert.match(heard!.text, /still working/);
  assert.equal(aloud.size, 0);
  release();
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
