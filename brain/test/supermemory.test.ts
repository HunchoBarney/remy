import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlMemory } from "../src/memory.ts";
import { SupermemoryMemory } from "../src/supermemory.ts";
import { Transcript } from "../src/transcript.ts";
import { memorySql } from "./sqlite.ts";

function fake(options: { slow?: boolean; down?: boolean; slowWrites?: boolean; stuck?: number; slowForget?: boolean; forgetDown?: boolean } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const docs = new Set<string>();
  const send = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.supermemory.ai", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, body });
    if (options.down) return new Response("down", { status: 503 });
    if (path.endsWith("/document") && init.method === "POST") {
      if (options.slowWrites) await new Promise((resolve) => setTimeout(resolve, 20));
      docs.add(body.id);
    }
    if (path.endsWith("/document") && init.method === "DELETE") {
      if (options.stuck && options.stuck-- > 0) return Response.json({ count: 0, errors: body.ids.map((id: string) => ({ id, error: "Document is still processing" })) });
      for (const id of body.ids) docs.delete(id);
    }
    if (options.slowForget && path.endsWith("/memories/semantic")) {
      await new Promise((resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    if (options.slow && (path.endsWith("/search") || path.endsWith("/profile"))) {
      await new Promise((resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    if (path.endsWith("/profile")) {
      return Response.json({ profile: { static: [{ id: "m1", memory: "He works on Remy." }], dynamic: [{ id: "m2", memory: "[2026-11-24] He is testing Gmail." }] } });
    }
    if (path.endsWith("/search")) {
      const chunks = body.searchMode === "memories" ? [] : [{ id: "c1", chunk: "user: remember Project Titan ships in Q3" }];
      return Response.json({ results: [{ id: "m3", memory: "His sister is Priya." }, { id: "m4", memory: "Dinner with Priya on Friday at 7." }, ...chunks] });
    }
    if (path.endsWith("/memories/semantic")) return Response.json({ count: 1, matches: [{ id: "m9", memory: "Titan ships in Q3." }], errors: [] });
    if (path.includes("/list/memories?")) {
      return Response.json({ memories: [
        { id: "m5", memory: "He is training for a marathon.", system: { createdAt: "2026-11-20T10:00:00Z", updatedAt: "2026-11-24T10:00:00Z" } },
        { id: "m6", memory: "his sister is priya.", system: { updatedAt: "2026-11-23T10:00:00Z" } },
      ], pagination: { hasMore: false } });
    }
    if (path.endsWith("/memories") && init.method === "DELETE") {
      if (options.forgetDown) return new Response("down", { status: 503 });
      return Response.json({ count: 1, matches: body.ids.filter((id: string) => id === "m5").map((id: string) => ({ id, memory: "He is training for a marathon." })),
        errors: body.ids.filter((id: string) => id.startsWith("busy")).map((id: string) => ({ id, error: "Memory is still processing" })) });
    }
    return Response.json({ id: "x", status: "queued" });
  }) as unknown as typeof fetch;
  const pending: Promise<unknown>[] = [];
  const sql = memorySql();
  const local = new SqlMemory(sql);
  let clock = 1_000_000;
  const memory = () => new SupermemoryMemory(local, "key", "owner", (work) => pending.push(work), send, () => clock);
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { calls, docs, local, memory, settle, tick: (ms: number) => { clock += ms; } };
}

test("his existing facts move to Supermemory once, in the home's namespace, on the first request", async () => {
  const { calls, local, memory, settle } = fake();
  await local.remember("His sister is Priya.", "person");
  await local.remember("He likes his coffee black.", "preference");
  const store = memory();
  await store.context("hi");
  await store.context("hi again");
  await settle();
  await memory().context("a new instance doesn't resend them");
  await settle();
  const uploads = calls.filter((c) => c.path === "/ns/remy:owner/document");
  assert.deepEqual(uploads.map((c) => [c.body.id, c.body.content, c.body.dreaming]),
    [["fact-1", "His sister is Priya.", "instant"], ["fact-2", "He likes his coffee black.", "instant"]]);
});

test("note excerpts stay out of Supermemory across sync, edits, duplicate saves and forgetting", async () => {
  const { calls, local, memory, settle } = fake();
  await local.remember("Ordinary saved note", "note");
  const excerpt = await local.remember("Selected blue tiles", "note", [], { fromNote: true });
  const store = memory();
  await store.list("", 10);
  const edited = await store.remember("Selected green tiles", "note", [excerpt.id]);
  await store.remember("selected GREEN tiles", "note");
  const reopened = memory();
  assert.match(await reopened.context("tiles"), /Selected green tiles/);
  const items = await reopened.list("tiles", 10);
  assert.equal(items[0].fromNote, true);
  assert.equal(items[0].source, "saved");
  assert.ok(items.some((item) => item.source === "learned" && !item.fromNote));
  await reopened.forget([edited.id]);
  await settle();
  assert.deepEqual(calls.filter((call) => call.method === "POST" && call.path.endsWith("/document")).map((call) => call.body.content), ["Ordinary saved note"]);
  assert.doesNotMatch(JSON.stringify(calls), /selected/i);
});

test("a synced fact later saved from a note still has what Supermemory learned from it forgotten", async () => {
  const { calls, local, memory, settle } = fake();
  const fact = await local.remember("He likes green tea.", "preference");
  const store = memory();
  await store.context("hi");
  await settle();
  const excerpt = await local.remember("He likes green tea.", "note", [], { fromNote: true });
  assert.equal(excerpt.id, fact.id);
  await store.forget([fact.id]);
  await settle();
  assert.deepEqual(calls.filter((call) => call.method === "DELETE").map((call) => call.body), [{ ids: [`fact-${fact.id}`] }]);
});

test("conversation learning skips quotes of marked facts but still learns unrelated replies", async () => {
  const { calls, local, memory, settle, tick } = fake();
  await local.remember("Blue tiles on Fridays.", "note", [], { fromNote: true });
  await local.remember("東京駅", "note", [], { fromNote: true });
  await local.remember("🪴", "note", [], { fromNote: true });
  await local.remember("Green tiles on Mondays.", "note");
  const store = memory();
  assert.match(await store.context("tiles"), /Blue tiles on Fridays/);
  const replies = [
    "user: which tiles?\nassistant: You saved “Blue tiles on Fridays.”",
    "user: remind me\nassistant: BLUE  tiles\non Fridays!",
    "user: remind me\nassistant: `Blue tiles on Fridays.`",
    "user: which station?\nassistant: 東京駅",
    "user: what icon?\nassistant: 🪴",
    "user: Blue tiles on Fridays.\nassistant: Yes.",
  ];
  for (const exchange of replies) {
    tick(1);
    assert.equal(store.learn(exchange, "UTC"), undefined);
  }
  const ordinary = "user: which tiles on Mondays?\nassistant: Green tiles on Mondays.";
  tick(1);
  assert.ok(store.learn(ordinary, "UTC"));
  await settle();
  assert.deepEqual(calls.filter((c) => c.body?.metadata?.source === "conversation").map((c) => c.body.content), [ordinary]);
  assert.deepEqual(local.sql.exec("SELECT text FROM supermemory_exchanges").toArray().map((row) => row.text), [ordinary]);
});

test("learning checks edited note provenance after reopening, not just matching words or role labels", async () => {
  const { calls, local, memory, settle } = fake();
  const old = await local.remember("Old selection", "note", [], { fromNote: true });
  const edited = await memory().remember("Café on Alder", "note", [old.id]);
  await local.remember("assistant", "note", [], { fromNote: true });
  await local.remember("art", "note", [], { fromNote: true });
  const store = memory();
  assert.equal(store.learn("user: where?\nassistant: Cafe\u0301 on Alder", "UTC"), undefined);
  assert.equal(store.learn("user: save that\nassistant: Saved.", "UTC", [edited.id]), undefined);
  const ordinary = "user: start a timer\nassistant: Started.";
  assert.ok(store.learn(ordinary, "UTC"));
  await settle();
  assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => c.body.content), [ordinary]);
});

test("the opted-in passport country stays in local travel memory, not Supermemory or general agent context", async () => {
  const { calls, local, memory, settle } = fake();
  const passport = await local.remember("Passport country for travel: CA", "person");
  const store = memory();
  assert.doesNotMatch(await store.context("what should I pack next trip"), /Passport country/);
  assert.deepEqual((await store.list("", 10)).filter((item) => item.source === "saved").map((item) => item.text), [passport.text]);
  await store.forget([passport.id]);
  await settle();
  assert.doesNotMatch(JSON.stringify(calls), /Passport country/);
  assert.deepEqual(await local.recall("", 10), []);
});

test("each request carries the facts, the profile and related memories, without repeating a fact or raw conversation chunks", async () => {
  const { calls, local, memory } = fake();
  await local.remember("His sister is Priya.", "person");
  const note = await memory().context("dinner with my sister");
  assert.match(note, /#1 person: His sister is Priya\./);
  assert.match(note, /About the person:\n- He works on Remy\./);
  assert.match(note, /Lately:\n- \[2026-11-24\] He is testing Gmail\./);
  assert.match(note, /Related things you know:\n- Dinner with Priya on Friday at 7\.$/);
  assert.doesNotMatch(note, /Titan/);
  assert.deepEqual(calls.find((c) => c.path.endsWith("/search"))?.body, { query: "dinner with my sister", searchMode: "memories", limit: 8, threshold: 0.5 });
});

test("the profile is cached for ten minutes, and a new fact refreshes it", async () => {
  const { calls, memory, tick } = fake();
  const store = memory();
  await store.context("one");
  tick(9 * 60 * 1000);
  await store.context("two");
  assert.equal(calls.filter((c) => c.path.endsWith("/profile")).length, 1);
  await store.remember("He lives in Fremont.", "place");
  await store.context("three");
  tick(11 * 60 * 1000);
  await store.context("four");
  assert.equal(calls.filter((c) => c.path.endsWith("/profile")).length, 3);
});

test("a slow or failing Supermemory leaves the local facts, inside the time limit", async () => {
  for (const options of [{ slow: true }, { down: true }]) {
    const { local, memory } = fake(options);
    await local.remember("His sister is Priya.", "person");
    const started = Date.now();
    assert.equal(await memory().context("my sister"), "What you remember about the person (id, kind, fact):\n#1 person: His sister is Priya.");
    assert.ok(Date.now() - started < 1500);
  }
});

test("forget by id drops the fact's document, which takes what Supermemory learned of it; forget everything drops the namespace", async () => {
  const { calls, memory, settle } = fake();
  const store = memory();
  const fact = await store.remember("His sister is Priya.", "person");
  await settle();
  await store.forget([fact.id]);
  await settle();
  assert.deepEqual(calls.at(-1), { method: "DELETE", path: "/ns/remy:owner/document", body: { ids: ["fact-1"] } });
  await store.forget("all");
  await settle();
  assert.deepEqual(calls.at(-1), { method: "DELETE", path: "/ns/remy:owner", body: undefined });
});

test("a fact forgotten while its upload is still on the way doesn't stay in Supermemory", async () => {
  const { docs, memory, settle } = fake({ slowWrites: true });
  const store = memory();
  const fact = await store.remember("His sister is Priya.", "person");
  await store.forget([fact.id]);
  await settle();
  assert.ok(!docs.has(`fact-${fact.id}`));
});

test("a forget that fails while Supermemory is down is sent again on the next request", async () => {
  const options = { down: false };
  const { calls, docs, memory, settle } = fake(options);
  const store = memory();
  const fact = await store.remember("His sister is Priya.", "person");
  await settle();
  options.down = true;
  await store.forget([fact.id]);
  await store.forget("all");
  await settle();
  assert.ok(docs.has(`fact-${fact.id}`));
  options.down = false;
  const up = calls.length;
  await memory().context("hi");
  await settle();
  assert.ok(!docs.has(`fact-${fact.id}`));
  assert.ok(calls.slice(up).some((c) => c.method === "DELETE" && c.path === "/ns/remy:owner"));
  const before = calls.length;
  await memory().context("hi again");
  await settle();
  assert.equal(calls.filter((c, i) => i >= before && c.method === "DELETE").length, 0);
});

test("replacing a fact deletes the old document; forgetting about a topic forgets by meaning too", async () => {
  const { calls, memory, settle } = fake();
  const store = memory();
  const old = await store.remember("He lives in Fremont.", "place");
  await settle();
  await store.remember("He lives in San Jose.", "place", [old.id]);
  await settle();
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/document") && c.body.ids[0] === `fact-${old.id}`));
  const titan = await store.remember("Project Titan ships in Q3.", "note");
  await settle();
  assert.deepEqual(await store.forgetAbout("Project Titan"), ["Project Titan ships in Q3.", "Titan ships in Q3."]);
  await settle();
  assert.ok(calls.some((c) => c.path.endsWith("/memories/semantic") && c.body.query === "Project Titan" && c.body.dryRun === false));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/document") && c.body.ids.includes(`fact-${titan.id}`)));
});

test("each finished exchange is its own document, dated in the home's time zone, unless it mentions a secret", async () => {
  const { calls, memory, settle, tick } = fake();
  tick(Date.UTC(2026, 10, 25, 3, 0) - 1_000_000);
  const store = memory();
  store.learn("user: hi\nassistant: hello", "America/Los_Angeles");
  store.learn("user: the garage code is 4821\nassistant: Okay.", "America/Los_Angeles");
  store.learn("user: hi from Tokyo\nassistant: hello", "Asia/Tokyo");
  await settle();
  assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => [c.body.id, c.body.metadata.day]), [
    [`chat-2026-11-24-${Date.UTC(2026, 10, 25, 3, 0)}`, "2026-11-24"],
    [`chat-2026-11-25-${Date.UTC(2026, 10, 25, 3, 0)}`, "2026-11-25"],
  ]);
  assert.ok(calls.every((c) => !JSON.stringify(c.body ?? "").includes("4821")));
});

test("forgetting a fact or a topic deletes every exchange that mentions it, with what was learned from it", async () => {
  const { docs, local, memory, settle, tick } = fake();
  const store = memory();
  const sister = await store.remember("His sister is Priya.", "person");
  for (const exchange of ["user: my sister Priya is visiting\nassistant: Nice.", "user: Project Titan ships in Q3\nassistant: Noted.", "user: play jazz\nassistant: Playing jazz."]) {
    tick(1000);
    store.learn(exchange, "UTC");
  }
  await settle();
  assert.equal([...docs].filter((id) => id.startsWith("chat-")).length, 3);
  await store.forget([sister.id]);
  await store.forgetAbout("Project Titan");
  await settle();
  const left = local.sql.exec("SELECT text FROM supermemory_exchanges").toArray().map((row) => String(row.text));
  assert.deepEqual(left, ["user: play jazz\nassistant: Playing jazz."]);
  assert.deepEqual([...docs].filter((id) => id.startsWith("chat-")).length, 1);
});

test("an exchange forgotten while it uploads is deleted once the upload lands", async () => {
  const { docs, memory, settle } = fake({ slowWrites: true });
  const store = memory();
  store.learn("user: Project Titan ships in Q3\nassistant: Noted.", "UTC");
  await store.forgetAbout("Project Titan");
  await settle();
  await settle();
  assert.deepEqual([...docs], []);
});

test("a delete Supermemory reports as still processing is kept and retried", async () => {
  const { docs, local, memory, settle } = fake({ stuck: 1 });
  const store = memory();
  const fact = await store.remember("His sister is Priya.", "person");
  await settle();
  await store.forget([fact.id]);
  await settle();
  assert.ok(docs.has(`fact-${fact.id}`));
  assert.equal(local.sql.exec("SELECT op FROM supermemory_deletes").toArray().length > 0, true);
  await store.context("");
  await settle();
  assert.ok(!docs.has(`fact-${fact.id}`));
});

test("forget about a topic waits at most 1.5 s for Supermemory, then queues it", async () => {
  const { local, memory } = fake({ slowForget: true });
  const started = Date.now();
  await memory().forgetAbout("Project Titan");
  assert.ok(Date.now() - started < 2500);
  assert.ok(local.sql.exec("SELECT op FROM supermemory_deletes").toArray().some((row) => String(row.op).includes("Project Titan")));
});

test("forgetting or replacing a fact deletes the exchange that taught it, even when it shares too few words", async () => {
  const { docs, local, memory, settle, tick } = fake();
  const store = memory();
  const son = await store.remember("Has a son named Leo.", "person");
  tick(1000);
  store.learn("user: my kid is called Leo\nassistant: Got it.", "UTC", [son.id]);
  const home = await store.remember("He lives in Oakland.", "place");
  tick(1000);
  store.learn("user: we just moved\nassistant: Noted.", "UTC", [home.id]);
  tick(1000);
  store.learn("user: play jazz\nassistant: Playing jazz.", "UTC");
  await settle();
  await store.forget([son.id]);
  await store.remember("He lives in Seattle.", "place", [home.id]);
  await settle();
  const left = local.sql.exec("SELECT text FROM supermemory_exchanges").toArray().map((row) => String(row.text));
  assert.deepEqual(left, ["user: play jazz\nassistant: Playing jazz."]);
  assert.deepEqual([...docs].filter((id) => id.startsWith("chat-")).length, 1);
});

test("a home that used the day documents deletes them on its next request; a new home doesn't", async () => {
  const legacy = fake();
  legacy.local.sql.exec("CREATE TABLE supermemory_facts (fact INTEGER PRIMARY KEY)");
  legacy.tick(Date.UTC(2026, 10, 25, 12) - 1_000_000);
  await legacy.memory().context("");
  await legacy.settle();
  assert.deepEqual(legacy.calls.filter((c) => c.method === "DELETE").map((c) => c.body.ids), [["chat-2026-11-24", "chat-2026-11-25"]]);
  const fresh = fake();
  fresh.tick(Date.UTC(2026, 10, 25, 12) - 1_000_000);
  await fresh.memory().context("");
  await fresh.memory().context("");
  await fresh.settle();
  assert.deepEqual(fresh.calls.filter((c) => c.method === "DELETE"), []);
});

test("the Memory page shows what Supermemory learned beside the saved facts, without repeating a saved one", async () => {
  const { calls, memory, settle } = fake();
  const store = memory();
  await store.remember("His sister is Priya.", "person");
  const listed = await store.list("", 200);
  assert.deepEqual(listed.map((item) => [item.id, item.source, item.text]), [
    ["fact-1", "saved", "His sister is Priya."], ["m5", "learned", "He is training for a marathon."],
  ]);
  assert.equal(listed[1].at, Date.parse("2026-11-24T10:00:00Z"));
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/ns/remy:owner/list/memories?limit=100&sort=updatedAt&order=desc"));
  const found = await store.list("sister", 50);
  assert.deepEqual(found.map((item) => item.id), ["fact-1", "m4"]);
  assert.deepEqual(calls.filter((c) => c.path.endsWith("/search")).at(-1)?.body, { query: "sister", searchMode: "memories", limit: 50 });
  await settle();
});

test("forgetting a learned memory forgets it by id and deletes the exchanges that mention it; a failure is retried", async () => {
  const { calls, local, memory, settle, tick } = fake();
  const store = memory();
  store.learn("user: I'm training for a marathon\nassistant: Good luck.", "UTC");
  tick(1000);
  store.learn("user: play jazz\nassistant: Playing jazz.", "UTC");
  await settle();
  assert.deepEqual(await store.forgetLearned(["m5"]), { count: 1, texts: ["He is training for a marathon."] });
  await settle();
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/ns/remy:owner/memories" && c.body.ids[0] === "m5"));
  assert.deepEqual(local.sql.exec("SELECT text FROM supermemory_exchanges").toArray().map((row) => String(row.text)), ["user: play jazz\nassistant: Playing jazz."]);
  const down = fake({ down: true });
  const offline = down.memory();
  assert.deepEqual(await offline.forgetLearned(["m7"]), { count: 1, texts: [] });
  await down.settle();
  assert.deepEqual(down.local.sql.exec("SELECT op FROM supermemory_deletes").toArray().map((row) => JSON.parse(String(row.op))), [{ path: "/memories", body: { ids: ["m7"] } }]);
});

test("a learned memory forgotten while Supermemory is down takes its exchanges with it once the retry goes through", async () => {
  const options = { down: true };
  const { calls, local, memory, settle } = fake(options);
  const store = memory();
  store.learn("user: I'm training for a marathon\nassistant: Good luck.", "UTC");
  await settle();
  assert.deepEqual(await store.forgetLearned(["m5", ""]), { count: 1, texts: [] });
  await settle();
  assert.equal(local.sql.exec("SELECT id FROM supermemory_exchanges").toArray().length, 1);
  options.down = false;
  await store.context("");
  await settle();
  await settle();
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_exchanges").toArray(), []);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/ns/remy:owner/memories" && c.body.ids.length === 1));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/ns/remy:owner/document" && String(c.body.ids[0]).startsWith("chat-")));
  assert.deepEqual(local.sql.exec("SELECT op FROM supermemory_deletes").toArray(), []);
});


test("a learned memory Supermemory can't forget yet is queued for retry and still counted", async () => {
  const { local, memory, settle } = fake();
  assert.deepEqual(await memory().forgetLearned(["m5", "busy1", "m8"]), { count: 2, texts: ["He is training for a marathon."] });
  await settle();
  assert.deepEqual(local.sql.exec("SELECT op FROM supermemory_deletes").toArray().map((row) => JSON.parse(String(row.op))), [{ path: "/memories", body: { ids: ["busy1"] } }]);
});


test("a learned memory Supermemory can't forget right now still takes the exchanges that mention it, by the text the Memory page showed", async () => {
  const { local, memory, settle, tick } = fake({ forgetDown: true });
  const store = memory();
  store.learn("user: I'm training for a marathon\nassistant: Good luck.", "UTC");
  tick(1000);
  store.learn("user: play jazz\nassistant: Playing jazz.", "UTC");
  await settle();
  assert.ok((await store.list("", 200)).some((item) => item.id === "m5"));
  assert.deepEqual(await store.forgetLearned(["m5", "m-never-listed"]), { count: 2, texts: ["He is training for a marathon."] });
  await settle();
  assert.deepEqual(local.sql.exec("SELECT text FROM supermemory_exchanges").toArray().map((row) => String(row.text)), ["user: play jazz\nassistant: Playing jazz."]);
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_listed WHERE id = 'm5'").toArray(), []);
});

test("forgetting everything, or a topic, drops the text the Memory page listed", async () => {
  const { local, memory, settle } = fake();
  const store = memory();
  store.learn("user: I'm training for a marathon\nassistant: Good luck.", "UTC");
  await settle();
  await store.list("", 200);
  assert.ok(local.sql.exec("SELECT id FROM supermemory_listed WHERE text LIKE '%marathon%'").toArray().length);
  await store.forgetAbout("marathon");
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_listed WHERE text LIKE '%marathon%'").toArray(), []);
  await store.list("", 200);
  assert.ok(local.sql.exec("SELECT id FROM supermemory_listed").toArray().length);
  await store.forget("all");
  await settle();
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_listed").toArray(), []);
});

test("deleting chat turns also drops the learned texts the Memory page listed, since what they taught may be among them", async () => {
  const { local, memory, settle } = fake();
  const store = memory();
  const exchange = store.learn("user: I'm training for a marathon\nassistant: Good luck.", "UTC");
  await settle();
  await store.list("", 200);
  assert.ok(local.sql.exec("SELECT id FROM supermemory_listed").toArray().length);
  store.unlearn(["chat-never-stored"]);
  assert.ok(local.sql.exec("SELECT id FROM supermemory_listed").toArray().length);
  store.unlearn([exchange!]);
  await settle();
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_listed").toArray(), []);
});

test("forgetting a saved fact drops the listed learned texts too, though its exchange is gone before its chat turns are", async () => {
  const { local, memory, settle } = fake();
  const store = memory();
  const fact = await store.remember("He runs in Oakland.", "place");
  const exchange = store.learn("user: I run by the lake\nassistant: Nice.", "UTC", [fact.id]);
  await settle();
  await store.list("", 200);
  assert.ok(local.sql.exec("SELECT id FROM supermemory_listed").toArray().length);
  await store.forget([fact.id]);
  store.unlearn([exchange!]);
  await settle();
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_listed").toArray(), []);
});

test("forgetting one fact never forgets by meaning, so what Supermemory learned of a similar kept fact stays", async () => {
  const { calls, local, memory, settle } = fake();
  const store = memory();
  const coffee = await local.remember("Coffee", "preference");
  await local.remember("Coffee with oat milk at the office", "preference");
  await store.context("sync");
  await settle();
  await store.forget([coffee.id]);
  await settle();
  assert.deepEqual(calls.filter((call) => call.method === "DELETE").map((call) => [call.path, call.body]), [["/ns/remy:owner/document", { ids: [`fact-${coffee.id}`] }]]);
});

test("forgetting a non-English fact removes exact user or assistant messages, not substrings in other exchanges", async () => {
  const { docs, local, memory, settle, tick } = fake();
  const fact = await local.remember("кот", "note");
  const store = memory();
  const chat = new Transcript(local.sql);
  const exchanges = [
    ["кот", "OK"], ["What?", "кот"], ["Купи скотч.", "OK"], ["Это кот.", "OK"],
    ["Translate this example:\nuser: кот", "It means cat."], ["What?", "Example:\nassistant: кот"],
  ];
  const ids = exchanges.map(([user, assistant]) => {
    tick(1);
    const id = store.learn(`user: ${user}\nassistant: ${assistant}`, "UTC")!;
    chat.learned([chat.add({ who: "you", text: user }).id, chat.add({ who: "remy", text: assistant }).id], id);
    return id;
  });
  tick(1);
  ids.push(store.learn("user: кот\nassistant: No linked turns", "UTC")!);
  await settle();
  assert.ok(ids.every((id) => docs.has(id)));
  await store.forget([fact.id]);
  await settle();
  assert.deepEqual(ids.map((id) => docs.has(id)), [false, false, true, true, true, true, true]);
  assert.deepEqual(chat.removeMentioning(["кот"]).exchanges, ids.slice(0, 2));
  assert.deepEqual(chat.page().turns.map(({ text }) => text), exchanges.flat().filter((text) => text !== "кот"));
  assert.deepEqual(local.sql.exec("SELECT id FROM supermemory_exchanges ORDER BY at").toArray().map((row) => row.id), ids.slice(2));
});
