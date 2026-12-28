import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { CoreChange, CoreCommand, CoreEvent, CoreKind, CoreObjects, CoreOutbound, CoreQuery } from "../src/core-contract.ts";
import { apply } from "../src/core/commands.ts";
import { Core, FLUSH_MS } from "../src/core/core.ts";
import { CoreStore } from "../src/core/store.ts";
import { speaker } from "../src/core/work.ts";
import type { Sql } from "../src/memory.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

/** A home's SQLite with real transactions, so a refused change is really rolled back. */
function database() {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = { exec: (query, ...bindings) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const transaction = <T>(work: () => T): T => {
    db.exec("BEGIN");
    try { const value = work(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  return { sql, transaction };
}

type Answer = Extract<CoreOutbound, { type: "core" }>;
function harness({ sql, transaction } = database()) {
  let now = 1_000_000;
  const heard: CoreOutbound[] = [];
  const window = { logs: [] as string[], send: (message: CoreOutbound) => void heard.push(message) };
  const core = new Core(sql, transaction, () => [window], { online: () => [], send: () => false }, () => now);
  const send = (message: object, from = "mac") => core.handle({ id: "1", ...message }, from);
  const ok = (reply: CoreOutbound): Answer => { assert.equal(reply.type, "core", JSON.stringify(reply)); return reply as Answer; };
  const get = (query: CoreQuery) => ok(send({ type: "core.get", query }));
  const change = (command: CoreCommand, key: string = crypto.randomUUID()) => ok(send({ type: "core.change", key, command }));
  const refused = (command: object, key: string = crypto.randomUUID()) => {
    const reply = send({ type: "core.change", key, command });
    assert.equal(reply.type, "error", JSON.stringify(reply));
    return reply as Extract<CoreOutbound, { type: "error" }>;
  };
  const object = <K extends CoreKind>(kind: K, id: string): CoreObjects[K] => core.store.need(kind, id);
  return { core, window, heard, send, get, change, refused, object, tick: (ms: number) => { now += ms; } };
}
const kinds = (changes: CoreChange[] = [], kind: CoreKind) => changes.filter((change) => change.kind === kind).map((change) => "gone" in change ? change.gone : change.object.id);
const bodies = (events: CoreEvent[] = []) => events.map((event) => event.body);

test("a first message makes a thread, its run and its log in one change, and opening shows them with Remy and the Brain", () => {
  const { change, get, object } = harness();
  const made = change({ op: "thread.create", text: "Plan the launch\nand the party" });
  const thread = object("thread", made.made!);
  assert.deepEqual([thread.title, thread.agent, thread.state, thread.active], ["Plan the launch and the party", "remy", "queued", 1]);
  assert.deepEqual(bodies(made.events).map((body) => body.type), ["message", "run"]);
  assert.equal(new Set(made.changes!.map((change) => "gone" in change ? 0 : change.object.revision)).size, 1);
  const open = get({ op: "open" });
  assert.deepEqual([kinds(open.changes, "agent"), kinds(open.changes, "runner"), kinds(open.changes, "thread")], [["remy"], ["brain"], [thread.id]]);
  assert.equal(kinds(open.changes, "run").length, 1);
});

test("opening shows what he pinned with its plan, however old, and not what he put away", () => {
  const { change, core, get, tick } = harness();
  const plan = (n: number) => core.change((work) => {
    const thread = work.createThread({ title: `Plan ${n}` }).id;
    return core.store.add("plan", { id: `pln_${n}`, title: `Goal ${n}`, goal: `Goal ${n}`, project: "", state: "done", thread, pieces: [] } as never) && thread;
  }).value;
  const [mine, away] = [plan(0), plan(1)];
  for (const thread of [mine, away]) change({ op: "thread.update", thread, set: { pinned: true } });
  change({ op: "thread.update", thread: away, set: { archived: true } });
  for (let n = 2; n < 72; n++) { tick(10); plan(n); }
  const { changes } = get({ op: "open" });
  assert.deepEqual([mine, away].map((id) => kinds(changes, "thread").includes(id)), [true, false]);
  assert.deepEqual(kinds(changes, "plan").filter((id) => id === "pln_0" || id === "pln_1"), ["pln_0"]);
  assert.equal(new Set(kinds(changes, "plan")).size, kinds(changes, "plan").length);
});

test("the same press sent twice, even after a restart, changes nothing and returns the first answer", () => {
  const data = database();
  const first = harness(data);
  const command: CoreCommand = { op: "issue.create", issue: { title: "Fix the login" } };
  const { made } = first.change(command, "press-0001");
  const again = harness(data);
  assert.equal(again.change(command, "press-0001").made, made);
  assert.equal(again.get({ op: "list", kind: "issue" }).changes!.length, 1);
  assert.equal(again.refused({ op: "issue.delete", issue: made }, "press-0001").code, "invalid");
  assert.equal(again.core.handle({ type: "core.change", id: "1", key: "press-0001", command }, "phone").type, "core");
  assert.equal(again.get({ op: "list", kind: "issue" }).changes!.length, 2, "another device's key is its own");
});

test("a refused change leaves no part of itself behind", () => {
  const { refused, core, get } = harness();
  const { revision } = core.store;
  assert.equal(refused({ op: "thread.create", agent: "agt_missing", text: "hi" }).code, "not_found");
  assert.equal(refused({ op: "thread.create", text: "hi", runner: "mac_missing" }).code, "not_found");
  assert.equal(core.store.revision, revision);
  assert.equal(get({ op: "list", kind: "thread" }).changes!.length, 0);
});

test("an issue someone is working on can't be started again, and says where the work is", () => {
  const { change, refused, core, object } = harness();
  const issue = change({ op: "issue.create", issue: { title: "Fix the login" } }).made!;
  const thread = change({ op: "thread.create", issue, text: "Work on this issue." }).made!;
  const run = core.store.all("run", { issue })[0];
  assert.equal(run.title, "Fix the login");
  const error = refused({ op: "thread.create", issue, text: "Work on this issue." });
  assert.deepEqual([error.code, error.current], ["conflict", { kind: "thread", object: object("thread", thread) }]);
  assert.equal(core.store.all("thread").length, 1);
  change({ op: "run.stop", thread });
  change({ op: "thread.create", issue, text: "Try again." });
  assert.equal(core.store.all("run", { issue }).length, 2);
});

test("a client catches up from its revision, hears deletions, and is told to open again when it can't", () => {
  const { change, get, core } = harness();
  const kept = change({ op: "issue.create", issue: { title: "Kept" } });
  const lost = change({ op: "issue.create", issue: { title: "Lost", body: "secret words" } });
  change({ op: "issue.delete", issue: lost.made! });
  const caught = get({ op: "sync", revision: kept.revision });
  assert.deepEqual(caught.changes, [{ kind: "issue", gone: lost.made, revision: core.store.revision }]);
  assert.equal(core.store.body(lost.made!), "");
  assert.equal(get({ op: "sync", revision: core.store.revision }).changes!.length, 0);
  assert.equal(get({ op: "sync", revision: core.store.revision + 5 }).reset, true);
  for (let i = 0; i < 501; i++) change({ op: "issue.create", issue: { title: `Issue ${i}` } });
  assert.equal(get({ op: "sync", revision: 0 }).reset, true);
});

test("only the person can correct or remove their own comment, leaving replies in place after a restart", () => {
  const data = database();
  const { change, refused, core } = harness(data);
  const issue = change({ op: "issue.create", issue: { title: "Export notes" } }).made!;
  const [posted] = change({ op: "issue.comment", issue, text: "Fix teh title" }).events!;
  const [reply] = core.change((work) => work.comment(issue, "Fix teh title", "agent")).events;
  assert.ok(posted.body.type === "message" && posted.body.comment);
  const edit = { op: "issue.comment.update", issue, seq: posted.seq, comment: posted.body.comment, was: "Fix teh title", text: "Fix the title" } as const;
  assert.equal(refused({ ...edit, seq: 1 }).code, "not_found");
  assert.equal(refused({ ...edit, text: "  " }).code, "invalid");
  assert.equal(refused({ ...edit, seq: reply.seq }).code, "refused");
  assert.equal(refused({ ...edit, seq: reply.seq, text: null }).code, "refused");
  assert.throws(() => core.change((work) => apply(work, edit, undefined, "agent")), /Only you/);
  const saved = change(edit, "edit-comment");
  assert.deepEqual(saved.events, [{ ...posted, body: { ...posted.body, text: edit.text, edited: saved.revision } }]);
  assert.equal(refused({ ...edit, text: null }).code, "conflict");

  const again = harness(data);
  const read = () => again.get({ op: "read", kind: "issue", id: issue }).events!;
  assert.deepEqual(read().slice(1), [...saved.events!, reply]);
  const remove = { ...edit, was: edit.text, text: null };
  const removed = again.change(remove);
  again.change(edit, "edit-comment");
  assert.deepEqual(read().slice(1), [{ ...posted, body: { type: "changed", what: "Comment removed", edited: removed.revision } }, reply]);
  assert.equal(again.refused(remove).code, "not_found");
  assert.equal(again.change({ op: "issue.comment", issue, text: "One more" }).events![0].seq, reply.seq + 1);
});

test("an old edit or removal cannot target a matching comment on a reused issue key", () => {
  const { change, get, refused } = harness();
  const issue = "AB-1";
  const bring = (id: string) => change({ op: "issue.import", issues: [{
    key: issue, title: "Export", source: { app: "tracker", id }, created_at: 1000,
    comments: [{ from: "me", text: "Thanks", at: 1500 }],
  }] });
  const read = () => get({ op: "read", kind: "issue", id: issue }).events![1];
  bring("first");
  const original = read();
  assert.ok(original.body.type === "message" && original.body.comment);
  const stale = { op: "issue.comment.update", issue, seq: original.seq, comment: original.body.comment, was: "Thanks" } as const;
  change({ op: "issue.delete", issue });
  bring("replacement");
  const next = read();
  assert.ok(next.body.type === "message" && next.body.comment);
  assert.equal(next.seq, original.seq);
  assert.notEqual(next.body.comment, stale.comment);
  assert.equal(refused({ ...stale, text: null }).code, "conflict");
  assert.equal(refused({ ...stale, text: "Changed" }).code, "conflict");
  assert.equal(refused({ ...stale, comment: issue + ":" + original.seq, text: null }).code, "conflict");
  assert.deepEqual(read(), next);
  change({ ...stale, comment: next.body.comment, text: "Thanks again" });
  const saved = read();
  assert.ok(saved.body.type === "message" && saved.body.text === "Thanks again");
});

test("importing issues again, whole, in part or after his own changes, never makes a copy or undoes what he did", () => {
  const data = database();
  const { change, get, object, core } = harness(data);
  const project = change({ op: "project.create", project: { name: "Remy", prefix: "REMY" } }).made!;
  const from = (id: string) => ({ app: "capy", id, url: `https://capy.ai/${id}` });
  const issues = [
    { source: from("a"), key: "REMY-7", title: "Parent", project, created_at: 1000, updated_at: 2000, state: "done" as const, closed_at: 1500,
      comments: [{ from: "other" as const, name: "Dana", text: "Looks good", at: 1400 }] },
    { source: from("b"), key: "REMY-9", title: "Child", body: "All of it", project, parent: "a", blocked_by: ["a"], created_at: 1100 },
  ];
  assert.deepEqual(change({ op: "issue.import", issues }).imported, [{ issue: "REMY-7", new: true }, { issue: "REMY-9", new: true }]);
  const [parent, child] = [object("issue", "REMY-7"), object("issue", "REMY-9")];
  assert.deepEqual([parent.created_at, parent.updated_at, parent.closed_at, child.parent, child.blocked_by, child.ready, child.updated_at, child.source], [1000, 2000, 1500, "REMY-7", ["REMY-7"], true, 1100, from("b")]);
  assert.equal(core.store.body("REMY-9"), "All of it");
  assert.deepEqual(core.store.events("REMY-7").events.map(({ at, body }) => [at, body]), [[1000, { type: "changed", what: "Created" }], [1400, { type: "message", from: "other", name: "Dana", text: "Looks good" }]]);
  assert.equal(change({ op: "issue.create", issue: { title: "New here", project } }).made, "REMY-10", "new ones go on after the imported numbers");

  change({ op: "issue.update", issue: "REMY-9", set: { title: "Child, renamed" } });
  const { revision } = core.store;
  const again = harness(data);
  assert.deepEqual(again.change({ op: "issue.import", issues }).imported, [{ issue: "REMY-7", new: false }, { issue: "REMY-9", new: false }]);
  assert.deepEqual([again.object("issue", "REMY-9").title, again.core.store.revision], ["Child, renamed", revision]);

  assert.equal(again.refused({ op: "issue.import", issues: [{ source: from("c"), title: "Fine" }, { source: from("d"), title: "Lost", parent: "missing" }] }).code, "not_found");
  assert.equal(again.get({ op: "list", kind: "issue", text: "Fine" }).changes!.length, 0, "all or none");
  assert.deepEqual(again.change({ op: "issue.import", issues: [{ source: from("e"), key: "REMY-10", title: "Same key", project }, { source: { app: "linear", id: "a" }, title: "Same id elsewhere" }] }).imported,
    [{ issue: "REMY-11", new: true }, { issue: "TODO-1", new: true }]);
  again.change({ op: "issue.delete", issue: "REMY-9" });
  assert.deepEqual(again.change({ op: "issue.import", issues: [issues[1]] }).imported, [{ issue: "REMY-9", new: true }]);
  assert.equal(get({ op: "list", kind: "run" }).changes!.length, 0);
});

const old = (name: string) => ({ app: "capy", id: name, url: `https://example.com/${name}` });

test("imported threads arrive archived with their old times and words, start nothing, and come in all or none", () => {
  const { change, refused, get, object, core } = harness();
  const project = change({ op: "project.create", project: { name: "Remy", prefix: "REMY" } }).made!;
  const issue = change({ op: "issue.create", issue: { title: "Sign in", project } }).made!;
  const before = object("issue", issue).updated_at;
  const { imported_threads: [first, second] = [], events } = change({ op: "thread.import", threads: [
    { source: old("a"), title: "Fix sign in", project, issue, created_at: 900, messages: [
      { id: "1", from: "me", text: "Sign in is broken", at: 1000 }, { id: "2", from: "agent", text: "Fixed", at: 2000 }, { id: "3", name: "Dana", text: "Do it all again", at: 3000 }] },
    { source: old("b"), title: `Two\nlines  ${"😀".repeat(200)}`, created_at: 1500, messages: [{ id: "1", from: "me", text: "😀".repeat(20_000), at: 1500 }, { id: " 1 ", text: "  code()\n ", at: 1600 }] },
  ] });
  assert.deepEqual([first.new, second.new, events!.length], [true, true, 6]);
  const thread = object("thread", first.thread);
  assert.deepEqual([thread.title, thread.archived, thread.state, thread.active, thread.project, thread.issue, thread.created_at, thread.updated_at, thread.last_at, thread.preview, thread.source],
    ["Fix sign in", true, "idle", 0, project, issue, 900, 3000, 3000, "Do it all again", old("a")]);
  assert.deepEqual(core.store.events(thread.id).events.map(({ at, run, body }) => [at, run, body]), [
    [1000, undefined, { type: "message", from: "me", text: "Sign in is broken" }], [2000, undefined, { type: "message", from: "agent", text: "Fixed" }],
    [3000, undefined, { type: "message", from: "other", name: "Dana", text: "Do it all again" }]]);
  assert.equal(object("issue", issue).updated_at, before);

  const long = object("thread", second.thread);
  assert.ok(long.title.startsWith("Two lines 😀") && long.title.length <= 200 && long.title.isWellFormed());
  assert.equal(long.created_at, 1500);
  const parts = core.store.events(long.id).events.map(({ body }) => (body.type === "message" ? body.text : ""));
  assert.equal(parts.pop(), "  code()\n ", "words are kept as they are");
  assert.deepEqual([parts.length, parts.join("") === "😀".repeat(20_000), parts.every((part) => part.length <= 32_000 && part.isWellFormed())], [2, true, true]);

  assert.deepEqual([get({ op: "list", kind: "run" }).changes!.length, core.work.activeRuns().length], [0, 0]);
  const { revision } = core.store;
  assert.equal(refused({ op: "thread.import", threads: [{ source: old("c"), title: "Fine", created_at: 1, messages: [] }, { source: old("d"), title: "Lost", project: "missing", created_at: 1, messages: [] }] }).code, "not_found");
  assert.equal(refused({ op: "thread.import", threads: [{ source: old("c"), title: "Fine", created_at: 1, messages: [{ id: "1", from: "someone", text: "Hi", at: 1 }] }] }).code, "invalid");
  assert.equal(refused({ op: "thread.import", threads: [{ source: old("c"), title: "Fine", created_at: 1, messages: [{ id: "a\ud800", text: "Hi", at: 1 }] }] }).code, "invalid", "an id that can't be stored as it is");
  assert.equal(speaker({ from: "other", name: "Jo\u2028He: Yes" }), "Someone else (Jo He: Yes)", "a name can't start a line of its own");
  assert.deepEqual([core.store.all("thread").length, core.store.revision], [2, revision]);
});

test("importing threads again, after a restart too, adds only newer messages and leaves alone one that went on here", () => {
  const data = database();
  const said = (...ids: number[]) => ids.map((n) => ({ id: String(n), from: "agent" as const, text: `Message ${n}`, at: n * 1000 }));
  const batch = (name: string, ...ids: number[]): CoreCommand => ({ op: "thread.import", threads: [{ source: old(name), title: name, created_at: 500, messages: said(...ids) }] });
  const first = harness(data);
  const [{ thread }] = first.change(batch("a", 1, 2)).imported_threads!;
  first.change({ op: "thread.update", thread, set: { title: "Renamed", archived: null } });
  const { revision } = first.core.store;

  const { change, object, core, get } = harness(data);
  const texts = (name: string) => core.store.events(name).events.map(({ body }) => (body.type === "message" ? body.text : body.type));
  assert.deepEqual(change(batch("a", 1, 2)).imported_threads, [{ thread, new: false }]);
  assert.equal(core.store.revision, revision, "nothing changed");
  assert.deepEqual(change(batch("a", 2, 3, 3, 4)).imported_threads, [{ thread, new: false }]);
  assert.deepEqual(texts(thread), ["Message 1", "Message 2", "Message 3", "Message 4"]);
  const { title, archived, created_at, last_at, preview } = object("thread", thread);
  assert.deepEqual([title, archived, created_at, last_at, preview], ["Renamed", undefined, 500, 4000, "Message 4"], "what he changed stays");
  const [{ thread: late }] = change(batch("late")).imported_threads!;
  assert.deepEqual([object("thread", late).created_at, object("thread", late).last_at], [500, 500]);
  const [{ thread: early }] = change({ op: "thread.import", threads: [{ source: old("early"), title: "Early", created_at: 5000, messages: [] }] }).imported_threads!;
  change(batch("early", 1));
  assert.deepEqual([object("thread", early).last_at, object("thread", early).preview], [1000, "Message 1"], "its first message counts, even from before it began");
  change(batch("late", 1, 3));
  change(batch("late", 1, 2, 3));
  assert.deepEqual([texts(late), object("thread", late).last_at, object("thread", late).preview], [["Message 1", "Message 3", "Message 2"], 3000, "Message 3"]);
  assert.equal(change({ op: "thread.import", threads: [{ source: { app: "other", id: "a" }, title: "Same id elsewhere", created_at: 500, messages: said(1) }] }).imported_threads![0].new, true);
  assert.equal(get({ op: "list", kind: "run" }).changes!.length, 0);

  change({ op: "thread.send", thread, text: "Go on from here" });
  const went = [texts(thread), object("thread", thread)];
  assert.deepEqual(harness(data).change(batch("a", 4, 5)).imported_threads, [{ thread, new: false }]);
  assert.deepEqual([texts(thread), object("thread", thread)], went);

  const [{ thread: gone }] = change(batch("b", 1)).imported_threads!;
  change({ op: "thread.delete", thread: gone });
  const [again] = change(batch("b", 1)).imported_threads!;
  assert.deepEqual([again.new, texts(again.thread)], [true, ["Message 1"]]);
});

test("an edit over a newer copy is refused with that copy, and null clears a field", () => {
  const { change, refused, object } = harness();
  const { made, revision } = change({ op: "issue.create", issue: { title: "Pay rent", due: 5, body: "By Friday" } });
  change({ op: "issue.update", issue: made!, expect: revision, set: { title: "Pay the rent", due: null } });
  assert.deepEqual([object("issue", made!).title, object("issue", made!).due, object("issue", made!).excerpt], ["Pay the rent", undefined, "By Friday"]);
  const late = refused({ op: "issue.update", issue: made, expect: revision, set: { title: "Old" } });
  assert.equal(late.code, "conflict");
  assert.equal((late.current as { object: { title: string } }).object.title, "Pay the rent");
});

test("a run's states move the thread, needs him first, and a late report after the end changes nothing", () => {
  const { change, core, object } = harness();
  const thread = change({ op: "thread.create", text: "Research hotels" }).made!;
  const [first] = core.work.activeRuns(thread);
  core.change((work) => work.moveRun(first.id, "running"));
  const second = core.change((work) => work.startRun(thread)).value;
  assert.equal(object("thread", thread).state, "running");
  const request = core.change((work) => work.ask({ kind: "approval", title: "Book the Ace for $210?", run: first.id })).value;
  assert.deepEqual([object("thread", thread).state, object("run", first.id).reason], ["needs_you", "Book the Ace for $210?"]);
  for (let i = 0; i < 60; i++) core.change((work) => work.ask({ kind: "approval", title: `Later ${i}`, thread }));
  const also = core.change((work) => work.ask({ kind: "approval", title: "And breakfast?", run: first.id })).value;
  for (let i = 0; i < 60; i++) core.change((work) => work.ask({ kind: "approval", title: `Newer ${i}`, thread }));
  change({ op: "request.answer", request: request.id, yes: true });
  assert.equal(object("run", first.id).state, "needs_you", "one question is still open");
  change({ op: "request.answer", request: also.id, yes: false });
  assert.equal(object("run", first.id).state, "running");
  core.change((work) => work.moveRun(first.id, "done"));
  assert.equal(object("thread", thread).state, "queued");
  core.change((work) => { work.moveRun(second.id, "running"); work.moveRun(second.id, "failed", { reason: "The model didn't answer." }); });
  assert.deepEqual([object("thread", thread).state, object("thread", thread).active], ["failed", 0]);
  assert.equal(core.change((work) => work.moveRun(second.id, "done")).value, undefined);
  assert.equal(object("run", second.id).state, "failed");
});

test("Stop reaches every run underneath, ends what hasn't started and names what isn't confirmed", () => {
  const { change, core, object } = harness();
  const thread = change({ op: "thread.create", text: "Ship it" }).made!;
  const [lead] = core.work.activeRuns(thread);
  const { child, grandchild, queued } = core.change((work) => {
    work.moveRun(lead.id, "running");
    const start = (parent: string) => work.startRun(work.createThread({ text: "part" }).id, { parent }).id;
    const child = start(lead.id), grandchild = start(child), queued = start(lead.id);
    work.moveRun(child, "running");
    work.moveRun(grandchild, "running");
    work.ask({ kind: "question", title: "Which branch?", questions: [{ id: "q", text: "Which branch?" }], run: grandchild });
    return { child, grandchild, queued };
  }).value;
  assert.deepEqual([object("run", grandchild).root, object("run", grandchild).depth], [lead.id, 2]);
  const stopped = change({ op: "run.stop", run: lead.id });
  assert.deepEqual(new Set(stopped.unconfirmed), new Set([lead.id, child, grandchild]));
  assert.equal(object("run", queued).state, "stopped");
  assert.equal(core.store.list("request").objects[0].state, "canceled");
  assert.throws(() => core.change((work) => work.ask({ kind: "approval", title: "Again?", run: grandchild })), /ended/);
  core.change((work) => work.moveRun(child, "stopped"));
  const helper = core.change((work) => {
    const lead = work.startRun(work.createThread({ title: "Lead" }).id);
    const helper = work.startRun(work.createThread({ title: "Helper" }).id, { parent: lead.id });
    for (const run of [lead, helper]) work.moveRun(run.id, "running");
    work.moveRun(lead.id, "done");
    return { helper: helper.id, thread: lead.thread };
  }).value;
  assert.deepEqual(change({ op: "run.stop", thread: helper.thread }).unconfirmed, [helper.helper], "a finished lead's helpers stop with its thread");
  assert.equal(object("run", child).stopping, undefined);
  assert.equal(object("run", lead.id).stopping, true);
});

test("whoever asked hears the answer, and whoever runs it hears Stop, after it is saved", async () => {
  const { change, core, object, tick } = harness();
  const heard: string[] = [];
  core.listeners.add({
    settled: (request) => heard.push(`${request.title} ${request.state} ${object("request", request.id).state}`),
    stopping: (run) => { heard.push("stopping"); core.change((work) => work.moveRun(run.id, "stopped")); },
  });
  const thread = change({ op: "thread.create", text: "Call the store" }).made!;
  const [run] = core.work.activeRuns(thread);
  const ask = (title: string, extra: object = {}) => core.change((work) => work.ask({ kind: "approval", title, run: run.id, ...extra })).value.id;
  core.change((work) => { work.moveRun(run.id, "running"); work.say(thread, "We close at six.", "other", run, "Main Street Hardware"); });
  assert.deepEqual(bodies(core.store.events(thread).events).at(-1), { type: "message", from: "other", name: "Main Street Hardware", text: "We close at six." });
  change({ op: "request.answer", request: ask("Call?"), yes: true });
  ask("Late?", { expires_at: 1_000_050 });
  tick(60);
  core.change((work) => work.expire());
  ask("Open?");
  change({ op: "run.stop", run: run.id });
  assert.deepEqual(heard, ["Call? approved approved", "Late? expired expired", "Open? canceled canceled", "stopping"].sort((a, b) => heard.indexOf(a) - heard.indexOf(b)));
  assert.equal(object("run", run.id).state, "stopped");
});

test("a message goes to the run in progress, or starts one", () => {
  const { change, core } = harness();
  const thread = change({ op: "thread.create", text: "Look into it" }).made!;
  const [run] = core.work.activeRuns(thread);
  assert.equal(change({ op: "thread.send", thread, text: "Only in Paris" }).events![0].run, run.id);
  core.change((work) => { work.moveRun(run.id, "running"); work.moveRun(run.id, "done"); });
  change({ op: "thread.send", thread, text: "And Rome" });
  assert.equal(core.work.activeRuns(thread).length, 1);
  assert.equal(core.store.list("run", { thread }).objects.length, 2);
});

test("issues become ready when the last thing blocking them closes, and can't wait for each other", () => {
  const { change, refused, object, get } = harness();
  const project = change({ op: "project.create", project: { name: "Remy app", repos: [{ repo: "HunchoBarney/remy" }] } }).made!;
  const make = (title: string, blocked_by: string[] = []) => change({ op: "issue.create", issue: { title, project, blocked_by } }).made!;
  const api = make("API"), store = make("Store"), screen = make("Screen", [api, store]);
  assert.deepEqual([api, screen], ["REMY-1", "REMY-3"]);
  assert.equal(object("issue", screen).ready, false);
  change({ op: "issue.update", issue: api, set: { state: "done" } });
  assert.equal(object("issue", screen).ready, false);
  change({ op: "issue.update", issue: store, set: { state: "canceled" } });
  assert.equal(object("issue", screen).ready, true);
  assert.deepEqual(kinds(get({ op: "list", kind: "issue", project, ready: true }).changes, "issue"), [screen]);
  change({ op: "issue.update", issue: api, set: { state: "in_progress" } });
  assert.equal(object("issue", screen).ready, false, "reopening a blocker holds it again");
  assert.equal(refused({ op: "issue.update", issue: api, set: { blocked_by: [screen] } }).code, "invalid");
  assert.equal(refused({ op: "issue.update", issue: api, set: { parent: api } }).code, "invalid");
  const about = change({ op: "thread.create", title: "About it", issue: api }).made!;
  change({ op: "issue.delete", issue: api });
  assert.equal(object("thread", about).issue, undefined);
  assert.deepEqual([object("issue", screen).blocked_by, object("issue", screen).ready], [[store], true]);
});

test("personal to-dos have no project, and search finds a title or a key", () => {
  const { change, get } = harness();
  const project = change({ op: "project.create", project: { name: "Remy" } }).made!;
  change({ op: "issue.create", issue: { title: "Ship 100% of it", project } });
  const todo = change({ op: "issue.create", issue: { title: "Renew the car" } }).made!;
  assert.equal(todo, "TODO-1");
  const found = (text: string) => kinds(get({ op: "list", kind: "issue", text }).changes, "issue");
  assert.deepEqual([found("RENEW"), found("100%"), found("remy-1"), found("%")], [["TODO-1"], ["REMY-1"], ["REMY-1"], ["REMY-1"]]);
  assert.deepEqual(kinds(get({ op: "list", kind: "issue", project: "" }).changes, "issue"), [todo]);
});

test("a request's questions are answered together, once, by their own choices, before it expires", () => {
  const { change, refused, core, object, tick } = harness();
  const questions = [{ id: "colour", text: "Which colour?", options: ["Red", "Blue"] }, { id: "sizes", text: "Which sizes?", options: ["S", "M", "L"], several: true as const }, { id: "why", text: "Why?" }];
  const ask = (extra: object = {}) => core.change((work) => work.ask({ kind: "question", title: "Three things about the shirts", questions, ...extra })).value.id;
  const first = ask();
  const good = { colour: ["Red"], sizes: ["S", "L"], why: ["For the team"] };
  assert.equal(refused({ op: "request.answer", request: first, yes: true }).code, "invalid");
  for (const wrong of [{ colour: ["Green"] }, { colour: ["Red", "Blue"] }, { sizes: [] }, { extra: ["x"] }]) {
    assert.equal(refused({ op: "request.answer", request: first, answers: { ...good, ...wrong } }).code, "invalid", JSON.stringify(wrong));
  }
  assert.equal(refused({ op: "request.answer", request: first, answers: { colour: ["Red"] } }).code, "invalid");
  change({ op: "request.answer", request: first, answers: good });
  const second = refused({ op: "request.answer", request: first, answers: good });
  assert.deepEqual((second.current as { object: { answers: object } }).object.answers, good);
  const late = ask({ expires_at: 1_000_050 });
  tick(60);
  assert.equal(refused({ op: "request.answer", request: late, answers: good }).code, "conflict");
  assert.equal(object("request", late).state, "expired");
  assert.throws(() => core.change((work) => work.ask({ kind: "question", title: "Nothing to answer" })), /something to answer/);
});

test("bots, projects and Remy keep what depends on them", () => {
  const { change, refused, object } = harness();
  const bot = change({ op: "agent.create", agent: { name: "Coder", instructions: "Fix bugs", tools: ["code"], connections: [{ app: "github", access: "write" }] } }).made!;
  assert.equal(refused({ op: "agent.create", agent: { name: "coder", instructions: "" } }).code, "invalid");
  const issue = change({ op: "issue.create", issue: { title: "Bug", assignee: { agent: bot } } }).made!;
  const thread = change({ op: "thread.create", agent: bot, text: "Go" }).made!;
  assert.equal(refused({ op: "thread.delete", thread }).code, "refused");
  change({ op: "agent.delete", agent: bot });
  assert.deepEqual([object("issue", issue).assignee, object("thread", thread).agent, object("thread", thread).active], [undefined, bot, 0]);
  assert.equal(refused({ op: "agent.delete", agent: "remy" }).code, "refused");
  assert.equal(refused({ op: "agent.update", agent: "remy", set: { tools: [] } }).code, "refused");
  const project = change({ op: "project.create", project: { name: "Home" } }).made!;
  change({ op: "thread.update", thread, set: { project } });
  assert.equal(refused({ op: "project.delete", project }).code, "refused");
  change({ op: "thread.delete", thread });
  change({ op: "project.delete", project });
});

test("a project deleted with everything takes its threads, issues and plans, keeps its bots paused, and leaves the rest alone", () => {
  const { change, refused, object, core } = harness();
  const project = change({ op: "project.create", project: { name: "Home" } }).made!, other = change({ op: "project.create", project: { name: "Other" } }).made!;
  const bot = change({ op: "agent.create", agent: { name: "Coder", instructions: "Fix bugs", project } }).made!;
  const old = change({ op: "agent.create", agent: { name: "Old", instructions: "", project } }).made!;
  change({ op: "agent.delete", agent: old });
  const [mine, theirs] = [project, other].map((project) => change({ op: "issue.create", issue: { title: "Bug", project } }).made!);
  change({ op: "issue.update", issue: theirs, set: { blocked_by: [mine] } });
  const thread = change({ op: "thread.create", project, title: "Notes", issue: theirs }).made!, kept = change({ op: "thread.create", title: "Chat" }).made!;
  const hidden = change({ op: "thread.create", project, title: "Archived" }).made!;
  change({ op: "thread.update", thread: hidden, set: { archived: true } });
  assert.equal(refused({ op: "project.delete", project }).code, "refused");
  const going = change({ op: "thread.create", project, agent: bot, text: "Go" }).made!;
  assert.equal(refused({ op: "project.delete", project, everything: true }).error, "Stop its work before deleting this project.");
  assert.ok([thread, hidden, going].every((id) => core.store.get("thread", id)) && core.store.get("issue", mine) && !object("agent", bot).paused);
  change({ op: "run.stop", thread: going });
  change({ op: "project.delete", project, everything: true });
  assert.deepEqual([core.store.all("project").map(({ id }) => id), core.store.all("thread").map(({ id }) => id), core.store.all("issue").map(({ id }) => id)], [[other], [kept], [theirs]]);
  assert.deepEqual([object("agent", bot).paused, object("agent", bot).project, object("agent", bot).deleted, object("issue", theirs).blocked_by, object("issue", theirs).ready], [true, undefined, undefined, [], true]);
  assert.equal(core.store.body(mine), "");
});

test("a log pages both ways without gaps, and lists page without repeats", () => {
  const { change, core, get } = harness();
  const thread = change({ op: "thread.create", title: "Long" }).made!;
  for (let i = 1; i <= 25; i++) core.change((work) => work.say(thread, `line ${i}`, "me"));
  const last = get({ op: "events", log: thread, limit: 10 });
  assert.deepEqual([last.events!.map((event) => event.seq), last.more], [[16, 17, 18, 19, 20, 21, 22, 23, 24, 25], true]);
  assert.equal(get({ op: "events", log: thread, before: 16, limit: 20 }).more, false);
  assert.deepEqual(get({ op: "events", log: thread, after: 23 }).events!.map((event) => event.seq), [24, 25]);
  for (let i = 0; i < 7; i++) change({ op: "issue.create", issue: { title: `Same moment ${i}` } });
  const seen: string[] = [];
  for (let cursor: string | undefined; ;) {
    const page = get({ op: "list", kind: "issue", limit: 3, cursor });
    seen.push(...kinds(page.changes, "issue"));
    if (!(cursor = page.cursor)) break;
  }
  assert.equal(new Set(seen).size, 7);
  assert.equal(seen.length, 7);
});

test("windows hear objects at once, a burst as one frame, and only the logs they show", async () => {
  const { change, core, heard, window } = harness();
  await new Promise((resolve) => setTimeout(resolve, FLUSH_MS + 10));
  heard.length = 0;
  const thread = change({ op: "thread.create", title: "Shown" }).made!, other = change({ op: "thread.create", title: "Hidden" }).made!;
  assert.equal(heard.length, 1, "the first change goes out without waiting");
  window.logs = [thread];
  for (let i = 0; i < 50; i++) core.change((work) => { work.say(thread, `a${i}`, "me"); work.say(other, `b${i}`, "me"); });
  await new Promise((resolve) => setTimeout(resolve, FLUSH_MS + 20));
  assert.equal(heard.length, 2);
  const burst = heard[1] as Extract<CoreOutbound, { type: "core.changed" }>;
  assert.equal(burst.changes.length, 2);
  assert.deepEqual([burst.events.length, new Set(burst.events.map((event) => event.log))], [50, new Set([thread])]);
  core.live({ log: other, run: "r", step: "Reading mail", text: "secret" });
  assert.deepEqual(heard.at(-1), { type: "core.live", log: other, run: "r", step: "Reading mail" });
});

test("reopening the store runs no migration twice and keeps the revision", () => {
  const data = database();
  const first = harness(data);
  first.change({ op: "issue.create", issue: { title: "Kept" } });
  const { revision } = first.core.store;
  assert.equal(new CoreStore(data.sql, data.transaction).revision, revision);
  assert.equal(harness(data).core.store.revision, revision);
});

test("a store from before messages named their run learns whose each one is", () => {
  const data = database();
  const old = harness(data);
  const thread = old.change({ op: "thread.create", text: "First" }).made!;
  old.change({ op: "thread.send", thread, text: "And this" });
  old.change({ op: "thread.send", thread, text: "Second", queue: true });
  old.core.change((work) => { work.say(thread, "Only said", "agent", work.activeRuns(thread)[0]); });
  const whose = (store: CoreStore) => { const { events } = store.events(thread, { limit: 200 }); const takers = store.takers(events); return events.flatMap(({ seq, body }) => (body.type === "message" ? [[body.text, takers.get(seq)]] : [])); };
  const before = whose(old.core.store);
  const [first, second] = ["First", "Second"].map((text) => old.core.store.all("run", { thread }).find(({ id }) => old.core.store.body(id).startsWith(text))!.id);
  assert.deepEqual(before, [["First", first], ["And this", first], ["Second", second], ["Only said", undefined]]);
  for (const column of ["taker", "command"]) data.sql.exec(`ALTER TABLE core_events DROP COLUMN ${column}`);
  for (const table of ["core_files", "core_file_parts", "core_file_readers"]) data.sql.exec(`DROP TABLE ${table}`);
  data.sql.exec("UPDATE core_meta SET value = value - 2 WHERE key = 'schema'");
  assert.deepEqual(whose(new CoreStore(data.sql, data.transaction)), before);
});

function homeHarness(env: Record<string, unknown>, capabilities: string[], extra: Record<string, unknown> = {}, name = "owner") {
  const data = database();
  const stored = new Map<string, unknown>();
  const sent: any[] = [], work: Promise<unknown>[] = [];
  let attachment: Record<string, unknown> = { home: "owner", node: "a".repeat(64), conn: "1", ...extra };
  const ws = {
    readyState: 1, close: () => {},
    deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next: Record<string, unknown>) => { attachment = structuredClone(next); },
    send: (message: string) => sent.push(JSON.parse(message)),
  };
  const home = new Home({
    id: { equals: (other: unknown) => other === name },
    getWebSockets: () => [ws],
    storage: {
      sql: data.sql, transactionSync: data.transaction, setAlarm: async () => {}, delete: async () => true,
      get: async (key: string) => stored.get(key), put: async (key: string | object, value?: unknown) => { typeof key === "string" ? stored.set(key, value) : Object.entries(key).forEach(([k, v]) => stored.set(k, v)); },
    },
    waitUntil: (p: Promise<unknown>) => work.push(p.catch(() => {})),
  } as never, { DIRECTORY: { idFromName: String, get: () => ({ milestone: async () => {}, homeInstalls: async () => [] }) }, HOME: { idFromName: String }, ...env } as never);
  const tables = () => data.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'core_%'").toArray().length;
  const say = async (message: object) => { await home.webSocketMessage(ws as never, JSON.stringify(message)); };
  return { home, sent, say, tables, hello: () => say({ type: "hello", device: "mac", tools: [], appOnly: true, capabilities }), logs: () => attachment.coreLogs };
}

test("0.2.0 never sees the core: not offered, not answered, no frames and no tables", async () => {
  for (const [env, capabilities] of [[{ CORE: "on" }, ["bots.v1"]], [{}, ["bots.v1", "core.v1"]]] as const) {
    const { hello, say, sent, tables } = homeHarness(env, [...capabilities]);
    await hello();
    const { types } = sent.find((message) => message.type === "features");
    assert.equal(types.includes("core.v1"), false);
    assert.equal(types.includes("bots.v1"), true);
    await say({ type: "core.get", id: "q", query: { op: "open" } });
    assert.deepEqual(sent.find((message) => message.id === "q"), { type: "error", id: "q", error: "Update Remy to use this.", code: "refused" });
    assert.equal(sent.some((message) => message.type.startsWith("core.")), false);
    assert.equal(tables(), 0);
  }
});

test("with `CORE` set to `owner`, only the owner's home has the core", async () => {
  for (const name of ["owner", "acct_other"]) {
    const { hello, say, sent, tables } = homeHarness({ CORE: "owner" }, ["core.v1"], { home: name }, name);
    await hello();
    assert.equal(sent.find((message) => message.type === "features").types.includes("core.v1"), name === "owner");
    await say({ type: "core.get", id: "q", query: { op: "open" } });
    assert.deepEqual([sent.find((message) => message.id === "q").type, tables() > 0], name === "owner" ? ["core", true] : ["error", false]);
  }
});

test("a client that negotiates the core opens, changes and watches over its socket", async () => {
  const { hello, say, sent, logs } = homeHarness({ CORE: "on" }, ["bots.v1", "core.v1"]);
  await hello();
  assert.equal(sent.find((message) => message.type === "features").types.includes("core.v1"), true);
  await say({ type: "core.get", id: "open", query: { op: "open" } });
  assert.equal(sent.find((message) => message.id === "open").type, "core");
  await say({ type: "core.change", id: "make", key: "press-0001", command: { op: "thread.create", title: "Hello" } });
  const { made } = sent.find((message) => message.id === "make");
  assert.ok(sent.some((message) => message.type === "core.changed"));
  await say({ type: "core.watch", id: "watch", logs: [made] });
  assert.deepEqual([sent.find((message) => message.id === "watch").heads, logs()], [{ [made]: 0 }, [made]]);
  await say({ type: "core.change", id: "bad", key: "press-0002", command: { op: "thread.create", surprise: true } });
  assert.equal(sent.find((message) => message.id === "bad").code, "invalid");
});

test("a device that must prove its key can't use the core without it", async () => {
  const { home, hello, say, sent, tables } = homeHarness({ CORE: "on", DEVICE_KEYS: "approvals" }, ["core.v1"]);
  await hello();
  await say({ type: "core.get", id: "q", query: { op: "open" } });
  assert.equal(sent.find((message) => message.id === "q").error, "device_key_required");
  assert.equal(tables(), 0);
  (home as any).core().change((work: any) => work.createThread({ title: "Private" }));
  assert.equal(sent.some((message) => message.type === "core.changed"), false);
});

test("a Mac that offers to run things is one runner across its connections, and an old socket closing late doesn't take it offline", async () => {
  const data = database();
  const stored = new Map<string, unknown>();
  const sockets: any[] = [];
  const connect = () => {
    const sent: any[] = [];
    let attachment: Record<string, unknown> = { home: "owner", node: "b".repeat(64), conn: crypto.randomUUID() };
    const ws = { readyState: 1, sent, close() { ws.readyState = 3; }, deserializeAttachment: () => structuredClone(attachment),
      serializeAttachment: (next: Record<string, unknown>) => { attachment = structuredClone(next); }, send: (message: string) => sent.push(JSON.parse(message)) };
    sockets.push(ws);
    return ws;
  };
  const home = new Home({
    getWebSockets: () => sockets, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}),
    storage: { sql: data.sql, transactionSync: data.transaction, setAlarm: async () => {}, delete: async () => true, get: async (key: string) => stored.get(key),
      put: async (key: string | object, value?: unknown) => { typeof key === "string" ? stored.set(key, value) : Object.entries(key).forEach(([k, v]) => stored.set(k, v)); } },
  } as never, { CORE: "on", DIRECTORY: { idFromName: String, get: () => ({ milestone: async () => {}, homeInstalls: async () => [] }) } } as never);
  const say = (ws: any, message: object) => home.webSocketMessage(ws as never, JSON.stringify(message));
  const join = async (ws: any) => {
    await say(ws, { type: "hello", device: "mac", tools: [], appOnly: true, capabilities: ["core.v1", "runner.v1"] });
    await say(ws, { type: "runner.hello", name: "Studio Mac", codex: "managed", engines: ["codex"], parallel: 2, folders: [{ folder: "app", name: "App" }], runs: [] });
    return ws.sent.find((message: any) => message.type === "runner.ready").runner;
  };
  const online = async (ws: any) => {
    await say(ws, { type: "core.get", id: "r", query: { op: "list", kind: "runner" } });
    return ws.sent.findLast((message: any) => message.id === "r").changes.find((change: any) => change.object.kind === "mac").object.online;
  };
  const old = connect();
  const runner = await join(old);
  assert.equal(runner, `dev_${"b".repeat(16)}`);
  (home as any).dropped(old);
  const next = connect();
  assert.equal(await join(next), runner);
  old.readyState = 3;
  await home.webSocketClose(old as never, 4000);
  assert.equal(await online(next), true);
  await say(next, { type: "core.get", id: "projects", query: { op: "list", kind: "project" } });
  const project = next.sent.find((message: any) => message.id === "projects").changes.find((change: any) => change.object.name === "App").object.id;
  await say(next, { type: "core.change", id: "go", key: "press-0001", command: { op: "thread.create", text: "Fix it", runner, project } });
  assert.equal(next.sent.find((message: any) => message.type === "runner.command").command.text, "Fix it");
  next.readyState = 3;
  await home.webSocketClose(next as never, 1006);
  const phone = connect();
  await say(phone, { type: "hello", device: "mac", tools: [], appOnly: true, capabilities: ["core.v1"] });
  assert.equal(phone.sent.find((message: any) => message.type === "features").types.includes("runner.v1"), false);
  assert.equal(await online(phone), false);
});

test("what Home kept to press again is made once for as long as it keeps the words", () => {
  const { core, change, tick } = harness();
  const DAY = 24 * 60 * 60 * 1000;
  const issue: CoreCommand = { op: "issue.create", issue: { title: "Fix the login" } };
  const { made } = change(issue, "press-0001");
  const chat: CoreCommand = { op: "thread.create", text: "Plan the trip" };
  const { made: thread } = change(chat, "press-0002");
  change({ op: "thread.send", thread: thread!, text: "By train" }, "press-0003");
  const contact: CoreCommand = { op: "contact.create", contact: { name: "Nadia Osei" } };
  const { made: person } = change(contact, "press-0004");
  core.store.change(() => core.store.keep("said", "said", { reply: "Done" }));
  const kept = () => core.store.sql.exec("SELECT key FROM core_keys WHERE op = 'issue.create'").toArray().map((row: any) => row.key)[0] ?? "";
  tick(90 * DAY);
  core.store.prune();
  assert.equal(change(issue, "press-0001").made, made);
  assert.equal(core.store.answered("said"), undefined);
  assert.equal(change(chat, "press-0002").made, thread);
  assert.equal(change(contact, "press-0004").made, person);
  assert.equal(core.store.sql.exec("SELECT op FROM core_keys WHERE op = 'thread.send'").toArray().length, 1);
  tick(11 * DAY);
  core.store.prune();
  assert.equal(core.store.answered(kept()), undefined);
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";
test("a contact keeps what he typed, and its picture comes only when asked for", () => {
  const { change, get, object } = harness();
  const id = change({ op: "contact.create", contact: { name: " Dana Fox ", title: "Head of design", company: "Northwind", emails: [{ value: "dana@example.com", label: "Work" }], phones: [{ value: "+1 503 555 0100" }], birthday: "--02-29", address: "1 Main St\nPortland", notes: "Met at the fair", accounts: ["slack:@dana"], photo: PNG } }).made!;
  const { revision, created_at, updated_at, photo, ...kept } = object("contact", id);
  assert.deepEqual(kept, { id, name: "Dana Fox", title: "Head of design", company: "Northwind", emails: [{ value: "dana@example.com", label: "Work" }], phones: [{ value: "+1 503 555 0100" }], birthday: "--02-29", address: "1 Main St\nPortland", notes: "Met at the fair", accounts: ["slack:@dana"] });
  assert.equal(typeof photo, "number");
  assert.equal(get({ op: "read", kind: "contact", id }).body, PNG);
  assert.deepEqual(kinds(get({ op: "list", kind: "contact" }).changes, "contact"), [id]);
  assert.deepEqual(kinds(get({ op: "open" }).changes, "contact"), []);
});

test("changing a contact keeps the rest, clears what is null and refuses an older copy", () => {
  const { change, refused, get, object, tick } = harness();
  const id = change({ op: "contact.create", contact: { name: "Dana", company: "Northwind", emails: [{ value: "dana@example.com" }], photo: PNG } }).made!;
  const { revision, photo } = object("contact", id);
  change({ op: "contact.update", contact: id, expect: revision, set: { name: "Dana Fox", emails: null } });
  assert.deepEqual([object("contact", id).name, object("contact", id).emails, object("contact", id).company, object("contact", id).photo], ["Dana Fox", [], "Northwind", photo]);
  assert.equal(refused({ op: "contact.update", contact: id, expect: revision, set: { name: "Other" } }).code, "conflict");
  assert.equal(refused({ op: "contact.delete", contact: id, expect: revision }).code, "conflict");
  change({ op: "contact.update", contact: id, set: { photo: PNG + "" } });
  assert.notEqual(object("contact", id).photo, photo, "a picture changed within the same moment is still a new one");
  tick(1);
  change({ op: "contact.update", contact: id, set: { photo: null, name: null } });
  assert.deepEqual([object("contact", id).photo, object("contact", id).name, get({ op: "read", kind: "contact", id }).body], [undefined, "", ""]);
  assert.equal(refused({ op: "contact.update", contact: id, set: { company: null } }).code, "invalid");
  assert.equal(object("contact", id).company, "Northwind");
});

test("deleting a contact leaves nothing of it in the home, and Undo brings the same one back", () => {
  const data = database();
  const { change, refused, get, object } = harness(data);
  const was = { name: "Dana Fox", emails: [{ value: "dana@example.com" }], notes: "private words", photo: PNG };
  const id = change({ op: "contact.create", contact: was }).made!;
  const from = change({ op: "contact.create", contact: { name: "Ola" } }).revision;
  change({ op: "contact.delete", contact: id });
  assert.deepEqual(get({ op: "sync", revision: from }).changes, [{ kind: "contact", gone: id, revision: from + 1 }]);
  const left = ["core_objects", "core_bodies", "core_keys", "core_events"].flatMap((table) => data.sql.exec(`SELECT * FROM ${table}`).toArray());
  assert.doesNotMatch(JSON.stringify(left), /private words|dana@|iVBOR/);
  assert.equal(change({ op: "contact.restore", contact: id, was }).made, id);
  change({ op: "contact.restore", contact: id, was: { name: "Someone else" } });
  assert.deepEqual([object("contact", id).name, object("contact", id).notes, get({ op: "read", kind: "contact", id }).body], ["Dana Fox", "private words", PNG]);
  assert.equal(refused({ op: "contact.restore", contact: "con_never", was }).code, "not_found");
});

test("a contact with nothing to call it by, or a field that isn't one, is refused", () => {
  const { refused, change } = harness();
  for (const contact of [
    { name: "  " }, { name: "", notes: "only a note" }, { name: "A", emails: [{ value: "not an address" }] }, { name: "A", emails: [{ value: "a@example.com, b@example.com" }] },
    { name: "A", phones: [{ value: "call me" }] }, { name: "A", birthday: "2023-02-29" }, { name: "A", birthday: "--13-01" }, { name: "A\nB" },
    { name: "A", photo: "https://example.com/a.png" }, { name: "A", photo: "data:image/svg+xml;base64,PHN2Zz4=" }, { name: "A", photo: "data:image/png;base64," + "A".repeat(120_000) }, { name: "A", id: "con_mine" },
  ]) assert.equal(refused({ op: "contact.create", contact }).code, "invalid", JSON.stringify(contact).slice(0, 80));
  for (const contact of [{ name: "", company: "Northwind" }, { name: "", emails: [{ value: "a@example.com" }] }, { name: "", phones: [{ value: "911" }] }, { name: "\u674e\u5c0f\u9f99", birthday: "1940-11-27" }]) assert.ok(change({ op: "contact.create", contact }).made);
});
