import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

/** Workers refuses a WebSocket attachment over 16 KB; his Mac's hello, with its computer tools, is about 62 KB. */
const ATTACHMENT_LIMIT = 16_384;

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Home } = await import("../src/index.ts");
test("Calendar prunes memory on an existing Home alarm and forgets it on restart and sign-out", async (t) => {
  const now = Date.parse("2026-11-25T10:00:00Z"), hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const sql = memorySql(), pending: Promise<unknown>[] = [];
  let alarm: number | null = now + hour;
  const scheduled: number[] = [];
  const storage = {
    sql, get: async () => undefined, put: async () => {}, delete: async () => {},
    getAlarm: async () => alarm, setAlarm: async (at: number) => { scheduled.push(at); alarm = at; },
  };
  const ctx = { storage, getWebSockets: () => [], waitUntil: (work: Promise<unknown>) => pending.push(work) };
  const home = new Home(ctx as never, {} as never) as any;
  const key = "cal:googlecalendar:events:calendar:today:1-2", lists = "cal:googlecalendar:calendars";
  const scoped = home.plansFor({ connections: [{ app: "googlecalendar", key: "fixture" }] }).calendar.cache;
  const noPages = () => assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key), [lists]);
  const checked_at = now + 10 * 60_000;
  t.mock.timers.setTime(checked_at);
  const read = async () => ({ rows: ["Fresh", "Carried"], checked_at, oldest_at: now, carried_at: [now], incomplete: true });
  await home.calendar.cache.read(lists, async () => ["Fixture list"]);
  await home.calendar.cache.read(key, read);
  await scoped.read(key, read);
  await Promise.all(pending);
  noPages();
  const restarted = new Home(ctx as never, {} as never) as any;
  assert.equal(restarted.calendar.cache.saved(key), undefined);
  assert.deepEqual(restarted.calendar.cache.saved(lists), ["Fixture list"]);
  assert.equal(alarm, now + hour);
  t.mock.timers.setTime(now + hour - 1);
  assert.deepEqual(home.calendar.cache.saved(key).rows, ["Fresh", "Carried"]);
  t.mock.timers.setTime(now + hour);
  alarm = null;
  await home.alarm();
  assert.deepEqual(home.calendar.cache.saved(key).rows, ["Fresh"]);
  assert.deepEqual(scoped.saved(key).rows, ["Fresh"]);
  noPages();
  await home.installSignedOut("fixture-node");
  assert.equal(home.calendar.cache.saved(key), undefined);
  assert.equal(scoped.saved(key), undefined);
  await home.calendar.cache.read(key, async () => ({ rows: ["New"], checked_at: Date.now() }));
  assert.ok(home.calendar.cache.saved(key));
  assert.equal(await home.signOut(), true);
  assert.equal(home.calendar.cache.saved(key), undefined);
  noPages();
  assert.deepEqual(scheduled, []);
  assert.equal(alarm, null);
});


test("a signed-out Calendar read cannot change the page refilled by a surviving install", async (t) => {
  const now = Date.parse("2026-11-25T10:00:00Z"), hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const sql = memorySql(), pending: Promise<unknown>[] = [];
  const storage = { sql, get: async () => undefined, put: async () => {}, delete: async () => {}, getAlarm: async () => null, setAlarm: async () => {} };
  const ctx = { storage, getWebSockets: () => [], waitUntil: (work: Promise<unknown>) => pending.push(work) };
  const home = new Home(ctx as never, {} as never) as any;
  await Promise.all(pending);

  const date = new Date(now + hour), from = now, to = now + 3 * hour;
  const events = "cal:googlecalendar:events:work:";
  const list = { items: [{ id: "work", summary: "Work", primary: true, accessRole: "owner" }] };
  const items = [{ id: "survivor-event", summary: "Before sign-out", start: { dateTime: date.toISOString() }, end: { dateTime: new Date(+date + hour).toISOString() } }];
  let begin!: () => void, release!: () => void, retiredReads = 0, survivorReads = 0;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  const retiring = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return list;
    retiredReads++;
    begin();
    await pause;
    return { items: [] };
  };
  const readRange = (run: (tool: string) => Promise<unknown>, check = false) =>
    home.calendar.cache.settled(() => home.calendar.get(["googlecalendar"], run, from, to, "UTC", true, undefined, undefined, check));
  const surviving = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return list;
    survivorReads++;
    return { items };
  };
  assert.equal((await readRange(surviving)).events[0].title, "Before sign-out");
  const old = readRange(retiring, true);
  await started;
  await home.installSignedOut("fixture-node");
  assert.deepEqual(home.calendar.cache.entries(events), []);
  items[0].summary = "Survivor";
  assert.equal((await readRange(surviving)).events[0].title, "Survivor");
  const saved = home.calendar.cache.entries(events);
  release();
  await assert.rejects(old, /apps changed/);
  assert.equal(retiredReads, 1);
  assert.deepEqual(home.calendar.cache.entries(events), saved);
  assert.equal((await readRange(surviving)).events[0].title, "Survivor");
  assert.equal(survivorReads, 2);
  items.length = 0;
  assert.equal((await readRange(surviving, true)).behind, true);
  assert.deepEqual((await readRange(surviving)).events, []);
  assert.equal(survivorReads, 3);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key), ["cal:googlecalendar:calendars", "cal:googlecalendar:calendars:today"]);
});


test("a surviving Calendar open does not share a signed-out install's cold list read", async (t) => {
  const now = Date.parse("2026-11-25T10:00:00Z"), hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const sql = memorySql(), pending: Promise<unknown>[] = [];
  const storage = { sql, get: async () => undefined, put: async () => {}, delete: async () => {}, getAlarm: async () => null, setAlarm: async () => {} };
  const ctx = { storage, getWebSockets: () => [], waitUntil: (work: Promise<unknown>) => pending.push(work) };
  const home = new Home(ctx as never, {} as never) as any;
  await Promise.all(pending);

  let finishOld!: () => void, finishLive!: () => void;
  const stopped = new Promise<void>(resolve => { finishOld = resolve; });
  const loading = new Promise<void>(resolve => { finishLive = resolve; });
  t.after(() => { finishOld(); finishLive(); });
  let oldLists = 0, liveLists = 0, joinedLists = 0;
  const list = (summary: string) => ({ items: [
    { id: "work", summary, primary: true, accessRole: "owner" },
    { id: "hidden", summary: "Hidden", accessRole: "owner" },
  ] });
  const saved = () => sql.exec("SELECT at, value FROM plan_cache WHERE key = ?", "cal:googlecalendar:calendars").toArray()[0];
  const readRange = (run: (tool: string) => Promise<unknown>) =>
    home.calendar.cache.settled(() => home.calendar.get(["googlecalendar"], run, now, now + hour, "UTC", true));
  home.calendar.show("googlecalendar:hidden", false);
  assert.equal(saved(), undefined);
  const old = assert.rejects(readRange(async (tool) => {
    assert.equal(tool, "GOOGLECALENDAR_LIST_CALENDARS");
    oldLists++;
    await stopped;
    return list("Retired");
  }), /apps changed/);
  void old.catch(() => {});
  assert.equal(oldLists, 1);
  await home.installSignedOut("retired-node");

  const live = readRange(async (tool) => {
    if (tool !== "GOOGLECALENDAR_LIST_CALENDARS") return { items: [] };
    liveLists++;
    await loading;
    return list("Survivor");
  });
  void live.catch(() => {});
  assert.equal(liveLists, 1, "The survivor must start its own provider list read");
  finishOld();
  await old;
  assert.equal(oldLists, 1);
  assert.equal(saved(), undefined, "The retired response cannot fill the list");

  const join = () => readRange(async (tool) => {
    if (tool !== "GOOGLECALENDAR_LIST_CALENDARS") return { items: [] };
    joinedLists++;
    return list("Refetched");
  });
  const joined = join();
  void joined.catch(() => {});
  assert.equal(joinedLists, 0, "The retired completion must not remove the survivor's pending read");
  finishLive();
  const verify = (result: { calendars: { id: string; name: string; shown: boolean }[] }) => {
    assert.equal(result.calendars.find(c => c.id === "googlecalendar:work")?.name, "Survivor");
    assert.equal(result.calendars.find(c => c.id === "googlecalendar:hidden")?.shown, false);
  };
  for (const result of await Promise.all([live, joined])) verify(result);
  const warm = saved();
  assert.ok(warm);
  t.mock.timers.setTime(now + hour - 1);
  await home.installSignedOut("another-node");
  assert.deepEqual(saved(), warm);
  verify(await join());
  assert.equal(joinedLists, 0, "A warm list stays reusable across sign-out");
  assert.deepEqual(saved(), warm);
  t.mock.timers.setTime(now + hour);
  const refreshed = await join();
  assert.equal(refreshed.calendars.find((c: { id: string }) => c.id === "googlecalendar:work")?.name, "Refetched");
  assert.equal(joinedLists, 1, "Sign-out does not renew the list deadline");
});

test("a device push drops stale sockets without skipping a healthy device", async (t) => {
  const sent: Record<string, unknown[]> = { closed: [], rejected: [], live: [] };
  const closes: number[] = [];
  const socket = (conn: string) => ({
    readyState: 1,
    deserializeAttachment: () => ({ conn, home: "owner", node: conn, kind: "mac" }),
    close: (code: number) => { closes.push(code); },
    send(message: string) {
      if (this.readyState >= 2 || conn === "rejected") throw new TypeError("Can't call WebSocket send() after close().");
      sent[conn].push(JSON.parse(message));
    },
  });
  const closed = socket("closed"), rejected = socket("rejected"), live = socket("live");
  const pushes: Promise<unknown>[] = [];
  const ctx = { storage: { sql: memorySql(), get: async () => { closed.readyState = 3; return undefined; } }, getWebSockets: () => [closed, rejected, live], waitUntil: (p: Promise<unknown>) => pushes.push(p) };
  const directory = { homeInstalls: async () => Object.keys(sent).map((install) => ({ install, at: 1, kind: "mac" })) };
  const home = new Home(ctx as never, { DIRECTORY: { idFromName: () => "directory", get: () => directory } } as never) as any;
  const dropped: unknown[] = [];
  home.dropped = (ws: unknown) => { dropped.push(ws); if (ws === rejected) throw new Error("fixture cleanup failure"); };
  const warnings = t.mock.method(console, "warn", () => {});
  const logs = t.mock.method(console, "log", () => {});

  await home.pushDevices();
  while (pushes.length) await Promise.all(pushes.splice(0));
  assert.deepEqual(sent.closed, []);
  assert.deepEqual(sent.rejected, []);
  assert.deepEqual(sent.live.at(-1), { type: "devices", devices: [
    { id: "closed", kind: "mac", name: "Mac", linked_at: 1, online: false },
    { id: "rejected", kind: "mac", name: "Mac", linked_at: 1, online: false },
    { id: "live", kind: "mac", name: "Mac", linked_at: 1, online: true, this: true },
  ] });
  await home.webSocketClose(rejected, 1011, "fixture reason that must not be logged", true);
  assert.deepEqual(dropped, [closed, rejected]);
  assert.deepEqual(closes, [1011]);
  assert.deepEqual(warnings.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)).filter((event) => event.event === "socket_push_pruned")
    .map(({ close_code }) => close_code), [null, 1011]);
  assert.ok(logs.mock.calls.some(({ arguments: [message] }) => {
    const event = JSON.parse(message);
    return event.event === "socket_closed" && event.code === 1011 && !("reason" in event);
  }));
});

test("pruning a dead socket ends all its screen sessions and notifies the live peer", async () => {
  const dead = { readyState: 1, deserializeAttachment: () => ({ conn: "dead", kind: "mac" }), send() { throw new Error("closed"); }, close() {} };
  const frames: unknown[] = [];
  const live = { readyState: 1, deserializeAttachment: () => ({ conn: "live", kind: "ios" }), send: (frame: string) => frames.push(JSON.parse(frame)) };
  const stalePeer = { readyState: 1, deserializeAttachment: () => ({ conn: "stale", kind: "mac" }), send() { throw new Error("closed"); } };
  const ctx = { storage: { sql: memorySql(), get: async () => undefined }, getWebSockets: () => [dead, stalePeer, live], waitUntil() {} };
  const home = new Home(ctx as never, {} as never) as any;
  const releases: string[] = [];
  home.screenReleasing = (id: string) => releases.push(id);
  for (const id of ["one", "two"]) home.screenSessions.set(id, { id, source: { conn: "dead" }, viewer: { conn: "live" }, timers: [], started: Date.now(), turn: [] });

  assert.equal(home.pushToSocket(dead, "{}"), false);
  await home.webSocketClose(dead as never);
  assert.equal(home.screenSessions.size, 0);
  assert.deepEqual(releases, ["one", "two"]);
  assert.deepEqual(frames, ["one", "two"].map((session) => ({ type: "screen.ended", session, reason: "disconnected" })));
});

test("the app sign-in callback returns its page and updates healthy sockets when one closes", async (t) => {
  const listed = [{ slug: "gmail", name: "Gmail", status: "connected" }];
  const sent: unknown[] = [];
  const attachment = { home: "owner", kind: "mac" };
  const dead = { readyState: 1, deserializeAttachment: () => ({ ...attachment, conn: "old" }), send() { throw new TypeError("Can't call WebSocket send() after close()."); } };
  const live = { readyState: 1, deserializeAttachment: () => ({ ...attachment, conn: "new" }), send: (message: string) => sent.push(JSON.parse(message)) };
  const ctx = { storage: { sql: memorySql(), get: async () => "fixture-key" }, getWebSockets: () => [dead, live], waitUntil() {} };
  const home = new Home(ctx as never, {} as never) as any;
  const requestToResume = { slug: "gmail", conn: "new", request: "Check the inbox", at: Date.now(), offer: undefined as string | undefined };
  home.resumes.set("new:gmail", requestToResume);
  let refreshes = 0;
  home.apps = async () => ({ list: async () => {
    dead.readyState = 3;
    if (++refreshes > 1) throw new Error("fixture refresh budget exhausted");
    return listed;
  } });
  const logs = t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const request = new Request("https://brain.test/v1/apps/connected?home=owner&key=fixture-key");
  const response = await worker.fetch(request, { HOME: { idFromName: () => "owner", get: () => home } } as never);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /close this tab/i);
  assert.ok(requestToResume.offer);
  assert.deepEqual(sent, [
    { type: "apps", apps: listed },
    { type: "resume", offer: requestToResume.offer, app: "gmail", name: "Gmail", request: "Check the inbox", expires_at: requestToResume.at + 15 * 60_000 },
  ]);
  assert.equal(refreshes, 1);
  const invalid = await worker.fetch(new Request("https://brain.test/v1/apps/connected?home=owner&key=wrong"), {
    HOME: { idFromName: () => "owner", get: () => home },
  } as never);
  assert.equal(invalid.status, 200);
  assert.equal(refreshes, 1, "a mismatched key cannot refresh or fan out app status");
  assert.ok(logs.mock.calls.some(({ arguments: [message] }) => JSON.parse(message).event === "apps_connected"));

  const unavailable = await worker.fetch(request, { HOME: { idFromName: () => "owner", get: () => ({
    appsConnected: async () => { throw new Error("fixture callback unavailable"); },
  }) } } as never);
  assert.equal(unavailable.status, 200);
  assert.match(await unavailable.text(), /close this tab/i);
});


test("a hello bigger than a WebSocket attachment keeps its tools and readies the node", async () => {
  const stored = new Map<string, unknown>();
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
    },
    getWebSockets: () => [],
    waitUntil: () => {},
  };
  let attachment: unknown = { home: "owner" };
  const sent: string[] = [];
  const ws = {
    serializeAttachment(value: unknown) {
      const size = new TextEncoder().encode(JSON.stringify(value)).length;
      if (size > ATTACHMENT_LIMIT) throw new Error(`A WebSocket 'attachment' cannot be larger than ${ATTACHMENT_LIMIT} bytes.'attachment' was ${size} bytes.`);
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(message); },
  };
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(1_500), parameters: { type: "object", properties: {} } }));
  assert.ok(JSON.stringify(tools).length > 60_000);

  const home = new Home(ctx as never, {} as never);
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "hello", device: "mac", tools, time_zone: "America/Los_Angeles", screen: true }));

  assert.deepEqual(sent, [JSON.stringify({ type: "ready", reads_unsure: true }), JSON.stringify({ type: "features", types: ["gmail.reply.once", "feed.detail", "feed.find", "mail.teach", "event.rsvp", "suggestion.feedback", "run.review", "usage.get", "task.help", "activity.undo", "memory.remember", "did.get", "eyes", "eyes.buttons", "tv"] }), JSON.stringify({ type: "quick", items: [] })]);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<{ device: string; tools: unknown[]; screen: boolean; close(): void }> }).link(ws, "r1", Date.now());
  link.close();
  assert.equal(link.device, "mac");
  assert.equal(link.screen, true);
  assert.deepEqual(link.tools, tools);
  assert.equal((attachment as { home?: string }).home, "owner");
});

test("each status names its request and start, and a step repeated three times with the same arguments reads as stuck", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } } };
  const sent: any[] = [];
  const ws = { serializeAttachment() {}, deserializeAttachment: () => ({ home: "owner" }), send: (message: string) => { sent.push(JSON.parse(message)); } };
  const home = new Home(ctx as never, {} as never);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<any> }).link(ws, "r1", 1000);
  const acting = { state: "acting", device: "mac", app: "Mail", step: "Clicking Send" };
  link.status(acting);
  assert.deepEqual(sent.pop(), { type: "status", ...acting, id: "r1", started_at: 1000 });
  const calls = [1, 2, 3].map(() => link.call("click", { x: 10, y: 20 }));
  link.status(acting);
  assert.deepEqual(sent.pop(), { type: "status", ...acting, id: "r1", started_at: 1000, stuck: "Repeating clicking Send without getting anywhere, trying another way" });
  link.call("type", { text: "hi" });
  link.status({ ...acting, step: "Typing" });
  assert.equal(sent.pop().stuck, undefined);
  for (const call of sent.filter((message) => message.type === "call")) await home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: call.id, ok: true }));
  await Promise.all(calls);
  link.close();
});

test("KAR-381: waiting for his yes never reads as stuck, so a run isn't told to route around a question he declined or left", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } } };
  const sent: any[] = [];
  const ws = { serializeAttachment() {}, deserializeAttachment: () => ({ home: "owner" }), send: (message: string) => { sent.push(JSON.parse(message)); } };
  const home = new Home(ctx as never, {} as never);
  const run = { id: "r1", asking: false, turn: { abort: new AbortController() } };
  (home as any).runs.set("r1", run);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<any> }).link(ws, "r1", 1000);
  link.status({ state: "acting", device: "mac", app: "Mail", step: "Clicking Send" });
  const pending = link.call("click", { x: 10, y: 20 });
  const call = sent.find((message) => message.type === "call");
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "asking", id: call.id, prompt: "Send it?" }));
  assert.equal(run.asking, true);
  t.mock.timers.tick(150_000);
  assert.equal(link.stuck(), undefined, "a question waiting on him is not a stall");
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: call.id, ok: false, error: "declined" }));
  await pending;
  assert.equal(link.stuck(), undefined, "his no doesn't leave a stuck note for the next model call");
  t.mock.timers.tick(150_000);
  assert.match(link.stuck(), /^No progress/, "a real stall after the question still reads as stuck");
  link.close();
});

test("JARA-139-11: a connection whose install jarvis-keys has since revoked is closed on its next message, and runs nothing", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } }, getWebSockets: () => [], waitUntil: () => {} };
  let status = 200;
  const asked: string[] = [];
  const KEYS = { fetch: async (request: Request) => { asked.push(new URL(request.url).pathname); return new Response("{}", { status }); } };
  const minute = 60 * 1000;
  let attachment: Record<string, unknown> = { home: `acct_${"1".repeat(20)}`, install: "jv1_x", checked: Date.now() - minute };
  const closed: number[] = [];
  const sent: any[] = [];
  const ws = {
    serializeAttachment: (value: Record<string, unknown>) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(JSON.parse(message)); },
    close: (code: number) => { closed.push(code); },
  };
  let bound: string | null = `acct_${"1".repeat(20)}`;
  const DIRECTORY = { idFromName: (name: string) => name, get: () => ({ home: async () => bound }) };
  const home = new Home(ctx as never, { KEYS, KEYS_URL: "https://keys", DIRECTORY } as never);
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "quick.pin", id: "q1", text: "weather", pinned: true }));
  assert.deepEqual(asked, [], "checked a minute ago, so not asked again");
  attachment.checked = Date.now() - 6 * minute;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "quick.pin", id: "q2", text: "weather", pinned: true }));
  assert.deepEqual([asked, closed], [["/v1/usage"], []]);
  assert.ok((attachment.checked as number) > Date.now() - minute);
  status = 403;
  attachment.checked = Date.now() - 6 * minute;
  sent.length = 0;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "feed.detail", id: "f1", item: "gmail:1" }));
  assert.deepEqual(closed, [4003]);
  assert.deepEqual(sent, []);

  status = 200;
  bound = null;
  attachment.checked = Date.now() - 6 * minute;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "feed.detail", id: "f2", item: "gmail:1" }));
  assert.deepEqual(closed, [4003, 4003], "an install the Directory no longer binds to this home is closed too");
  assert.deepEqual(sent, []);
});

test("a recheck that can't reach jarvis-keys or the Directory keeps the connection and still runs its message", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } }, getWebSockets: () => [], waitUntil: () => {} };
  let keysDown = true;
  const KEYS = { fetch: async () => { if (keysDown) throw new Error("service binding unavailable"); return new Response("{}"); } };
  const DIRECTORY = { idFromName: (name: string) => name, get: () => ({ home: async () => { throw new Error("directory unavailable"); } }) };
  let attachment: Record<string, unknown> = { home: `acct_${"1".repeat(20)}`, install: "jv1_x", checked: Date.now() - 6 * 60 * 1000 };
  const closed: number[] = [];
  const ws = {
    serializeAttachment: (value: Record<string, unknown>) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: () => {},
    close: (code: number) => { closed.push(code); },
  };
  const home = new Home(ctx as never, { KEYS, KEYS_URL: "https://keys", DIRECTORY } as never);
  const checked = attachment.checked;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "memory.learning", id: "m1", on: false }));
  assert.equal(stored.get("learning"), false, "the message ran while jarvis-keys was down");
  keysDown = false;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "memory.learning", id: "m2", on: true }));
  assert.equal(stored.get("learning"), true, "the message ran while the Directory was down");
  assert.deepEqual(closed, []);
  assert.equal(attachment.checked, checked, "an unanswered recheck is asked again on the next message");
});

test("a wipe waits for the Supermemory writes still running before it erases the namespace, so none lands after", async () => {
  const order: string[] = [];
  let land!: () => void;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const what = `${init?.method} ${new URL(String(input)).pathname}`;
    if (what.endsWith("/document")) await new Promise<void>((resolve) => { land = resolve; });
    order.push(what);
    return new Response("{}");
  }) as typeof fetch;
  try {
    const ctx = {
      storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => { order.push("deleteAll"); } },
      getWebSockets: () => [], waitUntil: () => {},
    };
    const name = `acct_${"1".repeat(20)}`;
    const DIRECTORY = { idFromName: (id: string) => id, get: () => ({ callsTake: async (_home: string, _service: string, wanted: number) => ({ granted: wanted }), spendCharge: async () => {} }) };
    const home = new Home(ctx as never, { SUPERMEMORY_API_KEY: "test", DIRECTORY } as never);
    (home as any).memoryFor(name).learn("He takes his coffee black.", "America/Los_Angeles");
    const wiping = home.wipe(name);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, [], "the namespace isn't erased while a write is still out");
    land();
    await wiping;
    assert.deepEqual(order, [`POST /ns/remy:${name}/document`, `DELETE /ns/remy:${name}`, "deleteAll"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a request still ending after its home's wipe can't write its row back", async () => {
  const { turnRow } = await import("../src/requests.ts");
  const sql = memorySql();
  const ctx = {
    storage: { sql, get: async () => undefined, put: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => {} },
    getWebSockets: () => [], waitUntil: () => {},
  };
  const name = `acct_${"2".repeat(20)}`;
  const home = new Home(ctx as never, {} as never);
  await home.wipe(name);
  (home as any).recordTurn(name, turnRow("late", Date.now() - 100, [], "ok", undefined, 0));
  assert.equal(Number(sql.exec("SELECT COUNT(*) AS n FROM turns").toArray()[0].n), 0);
});

test("a revoke whose Composio account outlives its delete answers 502 wipe_failed through a real Home.wipe, with the home's storage kept", async () => {
  const { admin } = await import("../src/api.ts");
  const { Accounts } = await import("../src/accounts.ts");
  const { DeviceKeys } = await import("../src/device-keys.ts");
  const { ApprovalKeys } = await import("../src/approval-keys.ts");
  const { Inbox } = await import("../src/inbox.ts");
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    asked.push(`${init?.method ?? "GET"} ${pathname}`);
    return pathname.endsWith("/connected_accounts") ? Response.json({ items: [{ id: "ca_1" }] }) : Response.json({});
  }) as typeof fetch;
  try {
    const stored = new Map<string, unknown>();
    let erased = false;
    const ctx = {
      storage: {
        sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); },
        delete: async (key: string) => stored.delete(key), deleteAlarm: async () => {}, deleteAll: async () => { erased = true; },
      },
      getWebSockets: () => [], waitUntil: () => {},
    };
    const home = new Home(ctx as never, { COMPOSIO_API_KEY: "test" } as never);
    const sql = memorySql();
    const accounts = new Accounts(sql);
    const { account } = await accounts.invite({});
    const reply = await admin(new Request(`https://brain/admin/accounts/${account.id}/revoke`, { method: "POST" }),
      { checkInstall: async () => 200, accounts, devices: new DeviceKeys(sql), approvals: new ApprovalKeys(sql), inbox: new Inbox(sql), wipe: (name) => home.wipe(name) }, "binding");
    assert.deepEqual([reply?.status, await reply?.json()], [502, { error: "wipe_failed" }]);
    assert.equal(erased, false);
    assert.ok(asked.includes("DELETE /api/v3.1/connected_accounts/ca_1"), asked.join(", "));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("KAR-381: a sign-in Remy opened mid-request offers that request back on the same device once it lands, and only his tap on that exact offer runs it", async () => {
  const sent: Record<string, unknown[]> = { c1: [], c2: [] };
  const socket = (conn: string) => ({ readyState: 1, deserializeAttachment: () => ({ conn, home: "owner", node: `n-${conn}`, kind: "mac" }), send: (message: string) => sent[conn].push(JSON.parse(message)) });
  const sockets = [socket("c1"), socket("c2")];
  const stored = new Map<string, unknown>();
  const alarms: number[] = [];
  const ctx = {
    storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); }, delete: async (key: string) => stored.delete(key), setAlarm: async (at: number) => { alarms.push(at); } },
    getWebSockets: () => sockets,
    waitUntil() {},
  };
  const home = new Home(ctx as never, {} as never) as any;
  home.socketOf = (conn: string) => sockets.find((ws) => ws.deserializeAttachment().conn === conn);
  let status = "needs_auth";
  home.apps = async () => ({ list: async () => [{ slug: "notion", name: "Notion", status }] });
  const ran: unknown[][] = [];
  home.answer = async (...args: unknown[]) => { ran.push(args); };
  home.allow = async () => true;
  let admit = async () => true;
  home.admitted = () => admit();
  stored.set("appsKey", "k");
  const offers = (conn: string) => sent[conn].filter((message: any) => message.type === "resume") as any[];
  const errors = (conn: string) => sent[conn].filter((message: any) => message.type === "error") as any[];
  const at = Date.now();
  await home.armResume({ slug: "notion", request: "summarise my Notion pages", conn: "c2", turn: "t0", at }, "owner");
  await home.armResume({ slug: "notion", request: "yes", conn: "c1", turn: "t-yes", at }, "owner");
  await home.armResume({ slug: "slack", request: "x".repeat(281), conn: "c1", turn: "t-long", at }, "owner");
  await home.armResume({ slug: "linear", request: "a\nb\nc\nd\ne\nf\ng", conn: "c1", turn: "t-lines", at }, "owner");
  await home.armResume({ slug: "asana", request: "a\rb\rc\rd\re\rf\rg", conn: "c1", turn: "t-returns", at }, "owner");
  await home.armResume({ slug: "jira", request: "a\u2028b\u2028c\u2028d\u2028e\u2028f\u2028g", conn: "c1", turn: "t-separators", at }, "owner");
  assert.equal(home.resumes.size, 1, "a yes, an overlong or a many-line request is never kept");
  assert.equal(alarms.at(-1), at + 15 * 60 * 1000, "the alarm is set for its deadline");
  await home.appsConnected("wrong");
  await home.appsConnected("k");
  assert.deepEqual([offers("c1"), offers("c2")], [[], []], "not signed in yet, so it waits");
  status = "connected";
  await home.appsConnected("wrong");
  assert.deepEqual(offers("c2"), [], "the callback key is checked");
  await home.appsConnected("k");
  const [offered] = offers("c2");
  assert.deepEqual([offers("c1").length, { ...offered, offer: "id" }], [0, { type: "resume", offer: "id", app: "notion", name: "Notion", request: "summarise my Notion pages", expires_at: at + 15 * 60 * 1000 }]);
  await home.appsConnected("k");
  assert.equal(offers("c2").length, 1, "offered once");
  assert.equal(ran.length, 0, "nothing runs until he taps");

  await home.finishResume(sockets[1], "ui-0", offered.offer, undefined);
  await home.finishResume(sockets[1], "ui-0", offered.offer, "click");
  assert.deepEqual(errors("c2").map((error) => error.error), ["tap_required", "tap_required"], "only the Mac's physical tap counts");
  await home.finishResume(sockets[1], "ui-1", "an older offer", "tap");
  await home.finishResume(sockets[0], "ui-1", offered.offer, "tap");
  assert.deepEqual([ran.length, errors("c1").length, errors("c2").length], [0, 1, 3], "another offer id or another device can't finish it");
  admit = async () => false;
  await home.finishResume(sockets[1], "ui-2", offered.offer, "tap");
  assert.equal(ran.length, 0, "a device that's no longer signed in can't finish it");
  admit = async () => { home.resumes.get("c2:notion").at -= 16 * 60 * 1000; return true; };
  const saved = home.resumes.get("c2:notion");
  const savedAt = saved.at;
  await home.finishResume(sockets[1], "ui-2", offered.offer, "tap");
  assert.equal(ran.length, 0, "expiry is checked again after the waits");
  saved.at = savedAt;
  home.resumes.set("c2:notion", saved);
  admit = async () => { sockets[1].readyState = 3; return true; };
  await home.finishResume(sockets[1], "ui-2", offered.offer, "tap");
  assert.equal(ran.length, 0, "and so is the socket");
  sockets[1].readyState = 1;
  admit = async () => true;
  home.pendingNode = "n-c2";
  home.pending = "send the email?";
  home.pendingConfirm = { id: "q1", at: Date.now() };
  await home.finishResume(sockets[1], "ui-3", offered.offer, "tap");
  assert.equal(ran.length, 0, `a question waiting for his answer comes first`);
  assert.equal(home.pendingConfirm?.id, "q1");
  assert.equal(offers("c2").at(-1).offer, offered.offer, "and the same offer comes back for after");
  home.pendingNode = home.pending = home.pendingConfirm = undefined;
  await home.finishResume(sockets[1], "ui-4", offered.offer, "tap");
  assert.deepEqual(ran.map((args) => args.slice(1, 5)), [["ui-4", "summarise my Notion pages", [], "typed"]]);
  assert.deepEqual(sent.c2.filter((message: any) => message.type === "ok"), [{ type: "ok", id: "ui-4" }]);
  await home.finishResume(sockets[1], "ui-5", offered.offer, "tap");
  assert.equal(ran.length, 1, "one tap, one run");

  await home.armResume({ slug: "notion", request: "read my Notion inbox", conn: "c2", turn: "t-inbox", at: Date.now() }, "owner");
  assert.ok(offers("c2").at(-1).offer !== offered.offer, "a sign-in that landed before the turn ended is offered at once, under a new id");
  home.resumes.get("c2:notion").at -= 16 * 60 * 1000;
  await home.alarm().catch(() => {});
  assert.equal(home.resumes.size, 0, "an expired request goes without any callback");
  status = "needs_auth";
  for (let i = 0; i < 12; i++) await home.armResume({ slug: `app${i}`, request: `request ${i}`, conn: "c2", turn: `t${i}`, at: Date.now() }, "owner");
  assert.deepEqual([...home.resumes.keys()].slice(0, 1), ["c2:app2"], "at most ten are kept, newest first to stay");
  assert.equal(home.resumes.size, 10);
  home.dropped(sockets[1]);
  assert.equal(home.resumes.size, 0, "a socket the brain closes (replaced, removed, signed out) leaves nothing kept");
  await home.armResume({ slug: "notion", request: "closed one", conn: "c1", turn: "t-closed", at: Date.now() }, "owner");
  await home.webSocketClose(sockets[0]);
  await home.armResume({ slug: "notion", request: "deleted one", conn: "c2", turn: "t-deleted", at: Date.now() }, "owner");
  await home.forgetTurns({ turns: [{ id: "t-deleted", at: 0, who: "you", text: "something else" }], exchanges: [] }, "owner");
  assert.equal(home.resumes.size, 0, "a closed connection or a deleted request leaves nothing kept");
  status = "connected";
  await home.armResume({ slug: "notion", request: "shown then deleted", conn: "c2", turn: "t-shown", at: Date.now() }, "owner");
  const shown = offers("c2").at(-1).offer;
  await home.forgetTurns({ turns: [{ id: "t-shown", at: 0, who: "you", text: "shown then deleted" }], exchanges: [] }, "owner");
  assert.deepEqual([home.resumes.size, sent.c2.at(-1)], [0, { type: "resume.cleared", offer: shown }], "deleting an offered request takes the Mac's prompt down too");
});

test("KAR-381: Finish it runs as a fresh request that never takes a question, a deleted turn or a closed socket that changes while it starts", async () => {
  const sent: unknown[] = [];
  const ws = { readyState: 1, deserializeAttachment: () => ({ conn: "c1", home: "owner", node: "n1", kind: "mac" }), send: (message: string) => sent.push(JSON.parse(message)) };
  const ctx = { storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, delete: async () => {}, setAlarm: async () => {} }, getWebSockets: () => [ws], waitUntil() {} };
  const home = new Home(ctx as never, {} as never) as any;
  home.socketOf = () => ws;
  home.allow = async () => true;
  home.admitted = async () => true;
  const said: string[] = [];
  home.say = async (_ws: unknown, _id: string, _text: string, _via: unknown, reply: string) => { said.push(reply); };
  let closed = 0;
  const attempt = async (during: (turn: string) => void) => {
    const source = home.transcript.add({ who: "you", via: "typed", text: "summarise my Notion pages" });
    home.link = async () => { during(source.id); return { close: () => { closed++; } }; };
    home.resumes.set("c1:notion", { slug: "notion", request: "summarise my Notion pages", conn: "c1", turn: source.id, at: Date.now(), offer: "o1", name: "Notion" });
    const count = () => home.transcript.page({ limit: 1000 }).turns.length;
    const before = count();
    await home.finishResume(ws, "ui-1", "o1", "tap");
    return count() - before + (home.transcript.get(source.id) ? 0 : 1);
  };

  assert.equal(await attempt(() => {
    home.pendingNode = "n1";
    home.pending = "Send the email to Priya?";
    home.pendingAction = { tool: "GMAIL_SEND_EMAIL", arguments: {} };
    home.pendingConfirm = { id: "q2", at: Date.now() };
  }), 0);
  assert.deepEqual(said, ["Something else is waiting on you now, so I didn't start that. Ask me again when you're ready."]);
  assert.deepEqual([home.pendingConfirm?.id, home.pending, home.pendingAction?.tool], ["q2", "Send the email to Priya?", "GMAIL_SEND_EMAIL"], "the question that arrived stays exactly as it was");
  assert.equal(sent.some((message: any) => message.type === "confirm.cleared"), false);
  home.pendingNode = home.pending = home.pendingAction = home.pendingConfirm = undefined;

  assert.equal(await attempt((turn) => home.transcript.remove({ turns: [turn] })), 0, "deleting the request while it starts stops it");
  const realNow = Date.now;
  assert.equal(await attempt(() => { Date.now = () => realNow() + 16 * 60 * 1000; }), 0, "so does its deadline passing");
  Date.now = realNow;
  assert.equal(await attempt(() => { ws.readyState = 3; }), 0, "and its socket closing");
  ws.readyState = 1;
  assert.deepEqual([closed, said.length], [4, 1], "each one ends quietly, before the run is claimed or the transcript written");
});
