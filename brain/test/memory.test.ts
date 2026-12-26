import assert from "node:assert/strict";
import { test } from "node:test";
import { assistant, system, user } from "@openai/agents";
import { factsNote, itemText, keywords, mentionsForgotten, SqlMemory } from "../src/memory.ts";
import { FORGET_ALL_QUESTION, forgetQuestion, memoryTools } from "../src/tools/memory.ts";
import { memorySql } from "./sqlite.ts";

const store = () => {
  let clock = 1_000;
  return new SqlMemory(memorySql(), () => (clock += 1));
};

test("the remember tool cannot turn inferred device location into a durable fact", async () => {
  const memory = store();
  const turn = { request: "remember where I am", location: { city: "Oakland", source: "mac" } };
  const [remember] = memoryTools(memory, turn as any) as any[];
  assert.match(await remember.invoke({}, JSON.stringify({ fact: "He is in Oakland.", kind: "place" })), /Not saved/);
  assert.deepEqual(await memory.recall("Oakland"), []);
});

test("remembers facts across store instances on the same database", async () => {
  const sql = memorySql();
  const first = new SqlMemory(sql);
  await first.remember("His sister is Priya.", "person");
  const again = new SqlMemory(sql);
  assert.deepEqual((await again.recall("", 10)).map((f) => f.text), ["His sister is Priya."]);
});

test("an explicit case correction survives reopening and a duplicate add", async () => {
  const sql = memorySql();
  const memory = new SqlMemory(sql, () => 1);
  const original = await memory.remember("My dog is max", "note", [], { fromNote: true });
  const edited = await memory.remember("My dog is Max", original.kind, [original.id]);
  assert.deepEqual(edited, { ...original, text: "My dog is Max" });

  const reopened = new SqlMemory(sql, () => 2);
  assert.deepEqual(await reopened.list("", 10), [
    { ...edited, id: `fact-${original.id}`, source: "saved" },
  ]);
  assert.deepEqual(await reopened.recall("dog", 10), [edited]);
  await reopened.remember("MY DOG IS MAX", "note", [], { fromNote: true });
  assert.deepEqual(await reopened.recall("", 10), [{ ...edited, at: 2 }]);
});

test("upgrading a home keeps ordinary saved notes distinct from explicitly selected excerpts", async () => {
  const sql = memorySql();
  sql.exec("CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)");
  sql.exec("INSERT INTO facts (kind, text, at) VALUES ('note', 'Saved manually', 1), ('preference', 'Green tiles', 2)");
  const memory = new SqlMemory(sql, () => 3);
  const excerpt = await memory.remember("  green   tiles ", "note", [], { fromNote: true });
  assert.equal(excerpt.id, 2);
  assert.deepEqual(await new SqlMemory(sql).list("", 10), [
    { id: "fact-2", kind: "preference", text: "Green tiles", at: 3, source: "saved", fromNote: true },
    { id: "fact-1", kind: "note", text: "Saved manually", at: 1, source: "saved" },
  ]);
});

test("recall puts facts that share words with the request first, then the newest", async () => {
  const memory = store();
  await memory.remember("He lives in Fremont, California.", "place");
  await memory.remember("His sister is Priya.", "person");
  await memory.remember("He likes his coffee black.", "preference");
  assert.deepEqual((await memory.recall("what's the weather in fremont", 3)).map((f) => f.text),
    ["He lives in Fremont, California.", "He likes his coffee black.", "His sister is Priya."]);
  assert.deepEqual((await memory.recall("call my sister", 1)).map((f) => f.text), ["His sister is Priya."]);
  assert.equal((await memory.recall("", 2)).length, 2);
});

test("saying the same fact again refreshes it, and replaces drops the old one", async () => {
  const memory = store();
  const green = await memory.remember("His favourite colour is green.", "preference");
  const same = await memory.remember("his favourite  colour is green.", "preference");
  assert.equal(same.id, green.id);
  assert.equal(same.at, (await memory.recall("", 1))[0].at);
  const blue = await memory.remember("His favourite colour is blue.", "preference", [green.id]);
  assert.deepEqual((await memory.recall("", 10)).map((f) => f.id), [blue.id]);
});

test("forget drops only the named facts, or all of them", async () => {
  const memory = store();
  const a = await memory.remember("He walks the dog at 7am.", "routine");
  const b = await memory.remember("His dog is called Milo.", "note");
  assert.deepEqual((await memory.forget([a.id, 999])).map((f) => f.id), [a.id]);
  assert.deepEqual((await memory.recall("", 10)).map((f) => f.id), [b.id]);
  await memory.remember("He works at Acme.", "place");
  assert.equal((await memory.forget("all")).length, 2);
  assert.deepEqual(await memory.recall("", 10), []);
});

test("keywords drop filler words and plurals", () => {
  assert.deepEqual([...keywords("What do you remember about my dogs?")], ["remember", "dog"]);
});

test("the facts note lists each fact with its id, and is empty with no facts", async () => {
  const memory = store();
  assert.equal(factsNote([]), "");
  const fact = await memory.remember("He is vegetarian.", "preference");
  assert.match(factsNote([fact]), new RegExp(`#${fact.id} preference: He is vegetarian\\.`));
});

test("the remember tool saves, refuses secrets and ends the run only when final", async () => {
  const memory = store();
  const turn = { actions: [] as string[], remembered: [] as number[], forgotten: [] as string[], finalText: undefined as string | undefined, request: "remember that, and forget that" };
  const [remember, forget, recall] = memoryTools(memory, turn as any) as any[];
  const run = (t: any, args: unknown) => t.invoke({}, JSON.stringify(args));
  assert.match(await run(remember, { fact: "His wifi password is hunter2.", kind: "note" }), /Not saved/);
  for (const fact of ["His garage code is 4821.", "His door codes are 1234 and 5678.", "His bank PIN is 0000.", "His card numbers end in 4242."])
    assert.match(await run(remember, { fact, kind: "note" }), /Not saved/, fact);
  assert.deepEqual(await memory.recall("", 10), []);
  assert.match(await run(remember, { fact: "His sister is Priya.", kind: "person" }), /Saved #\d+ person/);
  assert.equal(turn.finalText, undefined);
  await run(remember, { fact: "He lives in Fremont.", kind: "place", final: true });
  assert.equal(turn.finalText, "Got it, I'll remember that.");
  assert.match(await run(recall, {}), /Priya[\s\S]*Fremont|Fremont[\s\S]*Priya/);
  const [priya] = await memory.recall("sister", 1);
  assert.match(await run(forget, { ids: [priya.id], final: true }), /must confirm/);
  assert.equal(turn.finalText, forgetQuestion("“His sister is Priya.”"));
  Object.assign(turn, { request: "yes, forget it", forgetAsked: (turn as any).asksForget, finalText: undefined });
  assert.match(await run(forget, { ids: [priya.id], final: true }), /Forgot/);
  assert.equal(turn.finalText, "Okay, I've forgotten that.");
  assert.doesNotMatch(await run(recall, {}), /Priya/);
});

test("with learning off, remember saves only what the person asked to keep", async () => {
  const memory = store();
  const turn = (request: string) => ({ request, learning: false, actions: [] as string[], remembered: [] as number[], forgotten: [] as string[] });
  const run = (t: any, args: unknown) => t.invoke({}, JSON.stringify(args));
  const [unasked] = memoryTools(memory, turn("I'm vegetarian, find me a lunch spot") as any) as any[];
  assert.match(await run(unasked, { fact: "He is vegetarian.", kind: "preference" }), /Not saved: the person turned memory learning off/);
  assert.deepEqual(await memory.recall("", 10), []);
  const [asked] = memoryTools(memory, turn("remember that I'm vegetarian") as any) as any[];
  assert.match(await run(asked, { fact: "He is vegetarian.", kind: "preference" }), /Saved #\d+ preference/);
  const [kept] = memoryTools(memory, turn("Don't forget my sister is Priya") as any) as any[];
  assert.match(await run(kept, { fact: "His sister is Priya.", kind: "person" }), /Saved/);
  for (const request of ["Don’t forget I'm allergic to peanuts", "keep that in mind: I'm allergic to peanuts", "make a note I'm allergic to peanuts"]) {
    const [tool] = memoryTools(memory, turn(request) as any) as any[];
    assert.match(await run(tool, { fact: "He is allergic to peanuts.", kind: "preference" }), /Saved/, request);
  }
  const [learningOn] = memoryTools(memory, { ...turn("I'm vegetarian, find me a lunch spot"), learning: true } as any) as any[];
  assert.match(await run(learningOn, { fact: "He likes ramen.", kind: "preference" }), /Saved/);
});

test("history lines that mention a forgotten fact are dropped, and the rest stay", () => {
  const forgotten = ["The user's sister's name is Priya."];
  const history = [
    user("Remember that my sister's name is Priya."),
    system("What Remy did on the mac: remembered #1 person: The user's sister's name is Priya."),
    assistant("Got it, I'll remember that."),
    user("Remember that I live in San Francisco."),
    assistant("I remember that you live in San Francisco and your sister's name is Priya."),
    user("Open Notes."),
  ];
  assert.deepEqual(history.filter((item) => !mentionsForgotten(itemText(item), forgotten)).map((item) => JSON.stringify(item)),
    [history[2], history[3], history[5]].map((item) => JSON.stringify(item)));
  assert.equal(mentionsForgotten("Priya called.", ["Priya"]), true);
  assert.equal(mentionsForgotten("anything", []), false);
});

test("the history filter matches what an item says, not its JSON keys", () => {
  assert.equal(itemText(assistant("Opened Safari.")), "Opened Safari.");
  assert.equal(mentionsForgotten(itemText(user("What's the name of that song?")), ["The user's sister's name is Priya."]), false);
  assert.equal(mentionsForgotten(itemText(assistant("Opened Safari.")), ["He prefers text messages over calls."]), false);
});

test("a fact's pronouns don't count, so a one-word fact still matches the lines that said it", () => {
  assert.equal(mentionsForgotten("Remember I'm vegetarian.", ["He is vegetarian."]), true);
  assert.equal(mentionsForgotten("Got it, you're vegetarian.", ["He is vegetarian."]), true);
  assert.equal(mentionsForgotten("Call him back.", ["He is vegetarian."]), false);
});

test("a forgotten fact with no keywords matches nothing", () => {
  assert.equal(mentionsForgotten("Open Notes.", ["他的姐姐叫小丽。"]), false);
});

test("the forget tool records what it forgot on the turn", async () => {
  const memory = store();
  const fact = await memory.remember("His sister is Priya.", "person");
  const turn = { actions: [] as string[], forgotten: [] as string[], request: "yes, forget it", forgetAsked: { ids: [fact.id] } };
  const [, forget] = memoryTools(memory, turn as any) as any[];
  await forget.invoke({}, JSON.stringify({ ids: [fact.id] }));
  assert.deepEqual(turn.forgotten, ["His sister is Priya."]);
});

test("JARA-174: forgetting a fact or a topic asks first, and the person's own yes forgets exactly what was asked about", async () => {
  const memory = store();
  const sister = await memory.remember("His sister is Priya.", "person");
  const work = await memory.remember("He works on Project Titan.", "note");
  const tools = (request: string, forgetAsked?: { ids: number[]; about?: string }) => {
    const turn = { actions: [], forgotten: [], request, forgetAsked } as any;
    return { turn, forget: memoryTools(memory, turn).find((t) => t.name === "forget") as any };
  };
  const texts = async () => (await memory.recall("", 10)).map((fact) => fact.text).sort();

  const first = tools("forget my sister");
  assert.match(await first.forget.invoke({}, JSON.stringify({ ids: [sister.id] })), /must confirm/);
  assert.deepEqual([first.turn.asksForget, first.turn.finalText], [{ ids: [sister.id] }, forgetQuestion("“His sister is Priya.”")]);
  assert.deepEqual(await texts(), ["He works on Project Titan.", "His sister is Priya."]);

  const topic = tools("forget everything about Project Titan");
  await topic.forget.invoke({}, JSON.stringify({ about: "Project Titan" }));
  assert.equal(topic.turn.finalText, forgetQuestion("everything I know about Project Titan"));
  assert.deepEqual(await texts(), ["He works on Project Titan.", "His sister is Priya."]);

  for (const [request, asked] of [["yes", first.turn.asksForget], ["yes, forget it", undefined], ["yes, forget it, and my brother too", first.turn.asksForget]] as const) {
    const next = tools(request, asked);
    await next.forget.invoke({}, JSON.stringify({ ids: [sister.id] }));
    assert.deepEqual(await texts(), ["He works on Project Titan.", "His sister is Priya."], request);
  }
  assert.match(await tools("forget my aunt").forget.invoke({}, JSON.stringify({ ids: [999] })), /Nothing matched/);

  const yes = tools("Yes, forget it.", first.turn.asksForget);
  assert.match(await yes.forget.invoke({}, JSON.stringify({ ids: [work.id] })), /Forgot/);
  assert.deepEqual(await texts(), ["He works on Project Titan."], "the yes forgets what was asked about, not what the model names now");
  const yesTopic = tools("ok forget that", topic.turn.asksForget);
  await yesTopic.forget.invoke({}, JSON.stringify({}));
  assert.deepEqual(await texts(), []);
});

test("forget everything drops the conversation history too, even with no facts, once the person confirms", async () => {
  const memory = store();
  const turn = { actions: [], forgotten: [], forgotAll: false, forgetAllAsked: true, request: "yes, forget everything" } as any;
  const forget = memoryTools(memory, turn).find((t) => t.name === "forget") as any;
  await forget.invoke({}, JSON.stringify({ all: true }));
  assert.equal(turn.forgotAll, true);
});

test("KAR-239: forget everything asks first, and runs only on the person's own \"yes, forget everything\" right after", async () => {
  const memory = store();
  await memory.remember("His sister is Priya.", "person");
  const tools = (request: string, forgetAllAsked = false) => {
    const turn = { actions: [], forgotten: [], forgotAll: false, forgetAllAsked, asksForgetAll: false, request } as any;
    return { turn, forget: memoryTools(memory, turn).find((t) => t.name === "forget") as any };
  };
  const first = tools("forget everything you know about me");
  assert.match(await first.forget.invoke({}, JSON.stringify({ all: true })), /must confirm/);
  assert.deepEqual([first.turn.forgotAll, first.turn.asksForgetAll, first.turn.finalText], [false, true, FORGET_ALL_QUESTION]);
  for (const [request, asked] of [["yes", true], ["yes, forget everything", false], ["ok what's the weather, then forget everything", true], ["sure, but forget everything about work", true], ["yes, forget everything about my job", true], ["yes forget everything except my wife's name", true]] as const) {
    const next = tools(request, asked);
    await next.forget.invoke({}, JSON.stringify({ all: true }));
    assert.equal(next.turn.forgotAll, false, request);
  }
  assert.equal((await memory.recall("", 10)).length, 1);
  const yes = tools("Yes, forget everything.", true);
  await yes.forget.invoke({}, JSON.stringify({ all: true }));
  assert.equal(yes.turn.forgotAll, true);
  assert.equal((await memory.recall("", 10)).length, 0);
  for (const request of ["ok, erase it all", "yes, wipe everything"]) {
    const other = tools(request, true);
    await other.forget.invoke({}, JSON.stringify({ all: true }));
    assert.equal(other.turn.forgotAll, true, request);
  }
});

test("only a request about forgetting counts as asking: app verbs and \"don't forget\" don't", async () => {
  const memory = store();
  await memory.remember("His sister is Priya.", "person");
  for (const request of ["delete the spam emails", "clear my calendar for Friday", "remove that reminder", "don't forget my sister is Priya", "never forget this", "delete those spam emails, you know, the old ones", "clear my calendar, you remember, the Friday one", "remind me at 5 so I won't forget to call mom", "I can't forget that"]) {
    const turn = { actions: [], forgotten: [], forgotAll: false, request } as any;
    const forget = memoryTools(memory, turn).find((t) => t.name === "forget") as any;
    assert.match(await forget.invoke({}, JSON.stringify({ about: "Priya" })), /didn't ask/, request);
  }
  for (const request of ["forget Priya", "please forget what I said about Priya", "delete what you know about Priya", "wipe your memory of Priya", "clear that fact", "erase everything you know about Priya"]) {
    const turn = { actions: [], forgotten: [], forgotAll: false, request } as any;
    const forget = memoryTools(memory, turn).find((t) => t.name === "forget") as any;
    assert.doesNotMatch(await forget.invoke({}, JSON.stringify({ ids: [999] })), /didn't ask/, request);
  }
});

test("JARA-139-04: forget runs only when the person's own words ask to forget, not on the model's word", async () => {
  const memory = store();
  const fact = await memory.remember("His sister is Priya.", "person");
  const turn = { actions: [], forgotten: [], forgotAll: false, request: "summarize my latest email" } as any;
  const forget = memoryTools(memory, turn).find((t) => t.name === "forget") as any;
  for (const args of [{ all: true }, { ids: [fact.id] }, { about: "Priya" }]) assert.match(await forget.invoke({}, JSON.stringify(args)), /didn't ask/);
  assert.equal((await memory.recall("", 10)).length, 1);
  assert.equal(turn.forgotAll, false);
});
