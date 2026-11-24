import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlMemory } from "../src/memory.ts";
import { SupermemoryMemory } from "../src/supermemory.ts";
import { memorySql } from "./sqlite.ts";

function fake(options: { slow?: boolean; down?: boolean; slowWrites?: boolean } = {}) {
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
    if (path.endsWith("/document") && init.method === "DELETE") for (const id of body.ids) docs.delete(id);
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

test("forget by id drops the fact's document and what Supermemory learned of it; forget everything drops the namespace", async () => {
  const { calls, memory, settle } = fake();
  const store = memory();
  const fact = await store.remember("His sister is Priya.", "person");
  await settle();
  await store.forget([fact.id]);
  await settle();
  assert.deepEqual(calls.slice(-2), [
    { method: "DELETE", path: "/ns/remy:owner/document", body: { ids: ["fact-1"] } },
    { method: "DELETE", path: "/ns/remy:owner/memories/semantic", body: { query: "His sister is Priya.", dryRun: false } },
  ]);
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

test("each finished exchange is added to the day's conversation document, unless it mentions a secret", async () => {
  const { calls, memory, settle } = fake();
  memory().learn("user: hi\nassistant: hello");
  memory().learn("user: the garage code is 4821\nassistant: Okay.");
  await settle();
  assert.deepEqual(calls.at(-1), {
    method: "POST", path: "/ns/remy:owner/document",
    body: { id: "chat-1970-01-01", content: "user: hi\nassistant: hello", metadata: { source: "conversation" } },
  });
});
