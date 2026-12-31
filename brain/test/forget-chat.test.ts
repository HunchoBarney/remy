import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedLab as lab, say } from "./agent-lab.ts";

type Lab = ReturnType<typeof lab>;
type Window = Awaited<ReturnType<Lab["open"]>>;

async function request(it: Lab, ws: Window, message: { type: string; [key: string]: unknown }) {
  const id = crypto.randomUUID();
  await it.home.webSocketMessage(ws, JSON.stringify({ ...message, id }));
  const result = () => ws.sent.find((frame) => frame.id === id && (message.type !== "request" || frame.type === "reply"));
  await it.until(result, message.type);
  return result();
}

test("Forget everything reaches saved personal chats, including on a reconnect from an earlier client", async (t) => {
  const marker = "coral-lantern-349";
  const it = lab(t, () => say("A synthetic answer."));
  const ws = await it.open();
  const key = crypto.randomUUID();
  const create = { type: "core.change", key, command: { op: "thread.create", text: marker } };
  const thread = (await request(it, ws, create)).made;
  assert.ok(thread);
  await it.ended(thread);
  await it.change({ op: "thread.send", thread, text: "What was that?" });
  await it.ended(thread);
  assert.ok(it.asks.at(-1)!.all.includes(marker), "before forgetting, a follow-up reads it");
  const runs = it.list("run", { thread });
  await it.change({ op: "thread.update", thread, set: { archived: true } });
  const revision = it.core.store.revision;
  await it.home.facts.remember(marker, "note");
  it.close();
  const earlier = await it.open([]);
  assert.equal((await request(it, earlier, { type: "memory.forget", ids: "all" })).forgotten, 1);
  it.close();
  it.restart();
  const next = await it.open();
  const sync = await request(it, next, { type: "core.get", query: { op: "sync", revision } });
  assert.ok(sync.changes.some((change: { gone?: string }) => change.gone === thread));
  assert.equal((await request(it, next, create)).made, thread, "retrying the same key is not a new chat");
  assert.equal((await request(it, next, { type: "core.get", query: { op: "read", kind: "thread", id: thread } })).code, "not_found");
  assert.equal((await request(it, next, { type: "core.change", key: crypto.randomUUID(), command: { op: "thread.send", thread, text: "Again" } })).code, "not_found");
  assert.deepEqual(it.log(thread), []);
  assert.deepEqual(it.list("run", { thread }), []);
  for (const run of runs) assert.equal(it.core.store.body(run.id), "");
  assert.deepEqual(await it.home.facts.recall("", 10), []);
  const fresh = (await it.change({ op: "thread.create", text: "What do you remember?" })).made;
  await it.ended(fresh);
  assert.match(it.asks.at(-1)!.all, /What do you remember/);
  assert.ok(!JSON.stringify(it.asks.at(-1)!.input).includes(marker));
});

test("Forget one removes an identical Chinese turn from earlier chats and the next prompt, not another preference", async (t) => {
  const marker = "他的姐姐叫小丽。";
  const other = "Prefers jasmine tea.";
  const it = lab(t, () => say("Understood."));
  const ws = await it.open([]);
  const fact = await it.home.facts.remember(marker, "person");
  await it.home.facts.remember(other, "preference");
  await request(it, ws, { type: "request", text: marker, via: "typed" });
  assert.ok(JSON.stringify(it.home.transcript.page()).includes(marker));
  assert.ok(JSON.stringify(await it.home.history()).includes(marker));
  const result = await request(it, ws, { type: "memory.forget", ids: [`fact-${fact.id}`] });
  assert.equal(result.forgotten, 1);
  it.close();
  it.restart();
  const next = await it.open([]);
  assert.ok(!JSON.stringify(await request(it, next, { type: "history.get" })).includes(marker));
  assert.ok(!JSON.stringify(await it.home.history()).includes(marker));
  await request(it, next, { type: "request", text: "What preferences did I share?", via: "typed" });
  const input = JSON.stringify(it.asks.at(-1)!.input);
  assert.ok(input.includes("What preferences did I share?"));
  assert.ok(input.includes(other));
  assert.ok(!input.includes(marker));
});

test("Forget everything keeps work, linked conversations and the files in them", async (t) => {
  const it = lab(t, () => say("Saved answer."));
  const ws = await it.open();
  const project = (await it.change({ op: "project.create", project: { name: "Trip" } })).made;
  const issue = (await it.change({ op: "issue.create", issue: { title: "Pack" } })).made;
  const file = `fil_${crypto.randomUUID()}`;
  await it.change({ op: "file.put", file, name: "list.txt", size: 4, type: "text/plain", data: btoa("list"), at: 0 });
  const keep = [];
  for (const options of [{ project }, { issue }, { files: [file] }, { about: { kind: "event" as const, id: "flight", label: "Flight" } }]) {
    const thread = (await it.change({ op: "thread.create", text: "What is next?", ...options })).made;
    await it.ended(thread);
    keep.push(thread);
  }
  const personal = (await it.change({ op: "thread.create", text: "Pick a color" })).made;
  await it.ended(personal);
  const cleared = await request(it, ws, { type: "memory.forget", ids: "all", confirmChats: true });
  assert.equal(cleared.forgotten, 0);
  assert.equal(cleared.chatsForgotten, true);
  it.close();
  it.restart();
  assert.deepEqual(it.log(personal), []);
  for (const thread of keep) assert.deepEqual(it.said(thread), ["Saved answer."]);
  assert.equal(it.object("issue", issue).title, "Pack");
  assert.equal(it.object("project", project).name, "Trip");
  assert.equal(it.core.work.files.read(file).data, btoa("list"));
});

test("an active personal chat prevents success even after disconnect; retry after completion clears it", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const it = lab(t, async () => { await gate; return say("Late answer."); });
  await it.open();
  const thread = (await it.change({ op: "thread.create", text: "Still working" })).made;
  await it.until(() => it.asks.length);
  it.close();
  const ws = await it.open();
  await it.home.facts.remember("Green", "preference");
  try {
    const blocked = await request(it, ws, { type: "memory.forget", ids: "all" });
    assert.equal(blocked.type, "error");
    assert.match(blocked.error, /finish answering/);
    assert.equal((await it.home.facts.recall("", 1)).length, 1);
  } finally {
    release();
  }
  await it.ended(thread);
  assert.deepEqual(it.said(thread), ["Late answer."]);
  assert.equal((await request(it, ws, { type: "memory.forget", ids: "all" })).forgotten, 1);
  assert.deepEqual(it.log(thread), []);
});

test("a partial failure is not success, and a separate long-term store remains pending", async (t) => {
  const it = lab(t, () => say("OK"));
  const ws = await it.open();
  const thread = (await it.change({ op: "thread.create", text: "Synthetic" })).made;
  await it.ended(thread);
  const facts = it.home.facts;
  await facts.remember("Green", "preference");
  it.home.memoryFor = () => ({ forget: async () => { throw new Error("synthetic failure"); } });
  const failed = await request(it, ws, { type: "memory.forget", ids: "all" });
  assert.equal(failed.type, "error");
  assert.match(failed.error, /couldn’t confirm/);
  assert.deepEqual(it.log(thread), []);
  it.home.memoryFor = () => ({ forget: facts.forget.bind(facts), list: facts.list.bind(facts) });
  const retried = await request(it, ws, { type: "memory.forget", ids: "all" });
  assert.equal(retried.forgotten, 1);
  assert.equal(retried.pending, true);
});

test("Forget one matches a whole normalized field, never a substring in another chat message", async (t) => {
  const it = lab(t, () => say("OK"));
  const ws = await it.open([]);
  const fact = await it.home.facts.remember("кот", "note");
  const chat = it.home.transcript;
  chat.add({ who: "you", text: "  кот  " });
  chat.add({ who: "remy", text: "кот", markdown: "**кот**" });
  chat.add({ who: "you", text: "Купи скотч." });
  chat.add({ who: "remy", text: "Это кот." });
  assert.equal((await request(it, ws, { type: "memory.forget", ids: [`fact-${fact.id}`] })).forgotten, 1);
  assert.deepEqual(chat.page().turns.map(({ text }: { text: string }) => text), ["Купи скотч.", "Это кот."]);
});
