import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { ComposioApps } from "../src/apps.ts";
import { Catalog } from "../src/catalog.ts";
import { Whoop, type WhoopReading, type WhoopStatus } from "../src/whoop.ts";
import { lastNight, offsetOf } from "../src/whoop-api.ts";
import { memorySql } from "./sqlite.ts";
import { night, recovery, StandInWhoop } from "./whoop-server.ts";

const BASE = "https://brain.example.test";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** Noon in UTC, so "today" is the same day on both sides of a night. */
const NOON = Date.UTC(2027, 0, 15, 12);

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  for (const level of ["log", "warn", "error"] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
});
afterEach(() => mock.restoreAll());

function setup(options: { id?: string; secret?: string } = {}) {
  const hub = new StandInWhoop();
  hub.now = NOON;
  hub.app.redirects = [`${BASE}/v1/whoop/callback`];
  const sleep = night(NOON);
  hub.sleeps = [sleep];
  hub.recoveries.set(sleep.cycle_id, recovery(sleep));
  const sql = memorySql(), told: WhoopStatus[] = [];
  const scheduled = { times: 0 };
  const make = (secret = hub.app.secret) => new Whoop({ sql, base: BASE, id: hub.app.id, secret, fetch: hub.fetch, now: () => hub.now, timeout: 40, changed: (status) => told.push(status), schedule: () => { scheduled.times++; }, ...options });
  const kept = () => JSON.stringify(["whoop_grant", "whoop_flows", "whoop_revoke"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray()));
  return { hub, sql, told, make, kept, scheduled, whoop: make() };
}
type Setup = ReturnType<typeof setup>;

/** The browser's part: opens the link, allows it at WHOOP and comes back. */
async function toWhoop({ whoop }: Setup, cookie?: string) {
  const ticket = new URL(await whoop.connect()).searchParams.get("ticket")!;
  const step = await whoop.start(ticket, cookie);
  assert.ok("go" in step, JSON.stringify(step));
  return { ticket, go: step.go, browser: step.cookie! };
}
const back = (whoop: Whoop, url: string, browser?: string) => whoop.callback(Object.fromEntries(new URL(url).searchParams), browser);
async function signIn(f: Setup) {
  const { go, browser } = await toWhoop(f);
  return back(f.whoop, f.hub.allow(go), browser);
}
const said = (step: unknown) => (step as { say: string }).say;
const ok = (reading: WhoopReading) => { assert.equal(reading.state, "ok"); return reading as Extract<WhoopReading, { state: "ok" }>; };

test("the generic connector cannot start WHOOP or dispatch a WHOOP tool", async () => {
  let dispatches = 0;
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} },
    async () => { dispatches++; return new Response(null, { status: 500 }); });
  assert.ok("refused" in await apps.connect(" WHOOP "));
  assert.ok("refused" in await apps.connect("whoop", undefined, "attempt", "slug"));
  assert.equal(await apps.appOf("WHOOP_GET_RECOVERY"), undefined);
  await assert.rejects(apps.execute("WHOOP_GET_RECOVERY", {}));
  assert.equal((await apps.run({ tool: "WHOOP_GET_RECOVERY", arguments: {} })).ok, false);
  assert.equal(dispatches, 0);
});

test("the model gets no WHOOP recommendation from search guidance or a differently named tool", async () => {
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} }, async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["GMAIL_FETCH_EMAILS"], execution_guidance: "Use WHOOP_LIST_SLEEP for sleep." }],
    });
    assert.ok(path.endsWith("/tools/GET_SLEEP"));
    return Response.json({ toolkit: { slug: "whoop", name: "WHOOP" } });
  });
  const tools = await apps.find("fixture");
  assert.match(tools, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(tools, /whoop/i);
  assert.equal(await apps.appOf("GET_SLEEP"), undefined);
});

test("a WHOOP toolkit returned by Composio stays out of the catalog, connections, account routes and tool suggestions", async () => {
  const kits = ["whoop", "gmail"].map((slug) => ({ slug, name: slug, connected_account: { id: slug }, composio_managed_auth_schemes: ["OAUTH2"] }));
  const send = async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["WHOOP_LIST_SLEEP", "GMAIL_FETCH_EMAILS"] }],
      toolkit_connection_statuses: [{ toolkit: "whoop", has_active_connection: false }],
    });
    if (path.endsWith("/connected_accounts")) return Response.json({ items: kits.map((toolkit) => ({ toolkit, id: toolkit.slug, user_id: "owner", status: "ACTIVE" })) });
    assert.ok(path.endsWith("/toolkits"));
    return Response.json({ items: kits });
  };
  const page = await new Catalog(memorySql(), "fixture", send).page({}, {});
  assert.deepEqual(page.apps.map((app) => app.slug), ["gmail"]);
  const apps = new ComposioApps("fixture", "owner", { get: async () => "test", put: async () => {} }, send);
  assert.ok("refused" in await apps.connect("who op"));
  assert.deepEqual((await apps.connected()).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.list()).map((app) => app.slug), ["gmail"]);
  assert.deepEqual(await apps.activeAccounts(), [{ app: "gmail", id: "gmail" }]);
  assert.deepEqual((await apps.list("accounts")).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.list("home")).map((app) => app.slug), ["gmail"]);
  assert.deepEqual((await apps.removalInventory()).apps.map((app) => app.slug), ["gmail"]);
  const tools = await apps.find("fixture");
  assert.match(tools, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(tools, /whoop/i);
});

test("before setup it names the secrets that are missing, and starts nothing", async () => {
  const f = setup({ id: " ", secret: undefined });
  assert.deepEqual(f.whoop.status(), { state: "needs_setup", missing: ["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET"] });
  assert.deepEqual(await f.whoop.answer({ type: "whoop.connect", id: "1" }, "UTC"), { type: "whoop", id: "1", state: "needs_setup", missing: ["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET"] });
  assert.equal(said(await f.whoop.start("x", undefined)), "WHOOP isn't set up yet.");
  assert.deepEqual(await f.whoop.day("UTC"), { state: "signed_out" });
  await f.whoop.sweep();
  assert.equal(f.hub.calls.length, 0);
});

test("he signs in once, asking for sleep, recovery and renewal only, at the exact address", async () => {
  const f = setup();
  assert.deepEqual(f.whoop.status(), { state: "signed_out" });
  const { go, browser } = await toWhoop(f);
  const query = new URL(go).searchParams;
  assert.equal(query.get("scope"), "read:sleep read:recovery offline");
  assert.equal(query.get("redirect_uri"), `${BASE}/v1/whoop/callback`);
  assert.equal(go.includes(f.hub.app.secret), false);
  const step = await back(f.whoop, f.hub.allow(go), browser);
  assert.equal(said(step), "WHOOP is connected.");
  assert.deepEqual(f.told, [{ state: "connected" }]);
  assert.equal(/standin/.test(f.kept() + logged.join()), false, "no token is kept in the open or logged");
});

test("a sign-in counts once, in time, and only in the browser that opened the link", async () => {
  const f = setup();
  const { ticket, go, browser } = await toWhoop(f);
  assert.match(said(await f.whoop.start(ticket, "another-browser")), /already been used/);
  assert.ok("go" in await f.whoop.start(ticket, browser), "his own browser may reload it");
  const url = f.hub.allow(go);
  for (const [name, cookie] of [["another", "x"], ["none", undefined]]) assert.match(said(await back(f.whoop, url, cookie)), /couldn't match/, name);
  assert.equal(f.hub.seen("/token"), 0);
  assert.equal(said(await back(f.whoop, url, browser)), "WHOOP is connected.");
  assert.match(said(await back(f.whoop, url, browser)), /couldn't match/, "used once");
  const late = setup(), next = await toWhoop(late);
  const answer = late.hub.allow(next.go);
  late.hub.now += 10 * MINUTE;
  assert.match(said(await back(late.whoop, answer, next.browser)), /couldn't match/);
  assert.equal(late.whoop.status().state, "signed_out");
  assert.match(said(await late.whoop.start("made-up", undefined)), /already been used/);
});

test("a no, a refused app, a lost answer and a missing permission leave nothing connected and offer another try", async () => {
  const no = setup(), asked = await toWhoop(no);
  const step = await back(no.whoop, no.hub.allow(asked.go, "no"), asked.browser);
  assert.equal(said(step), "You didn't allow it, so nothing changed.");
  assert.ok("again" in step && step.again);

  const app = setup();
  app.hub.fault = (_, path) => path.endsWith("/token") ? { status: 401, body: { error: "invalid_client" } } : undefined;
  assert.match(said(await signIn(app)), /didn't accept Remy's Client ID/);

  const lost = setup();
  lost.hub.fault = (_, path) => path.endsWith("/token") ? "lost" : undefined;
  assert.equal(said(await signIn(lost)), "WHOOP didn't finish the sign-in.");

  for (const left of ["read:sleep offline", "read:sleep read:recovery"]) {
    const short = setup();
    short.hub.grants = () => left;
    assert.match(said(await signIn(short)), /didn't let Remy read/, left);
    assert.equal(short.hub.signedIn, false, "what it was given is handed back");
    assert.equal(short.whoop.status().state, "signed_out");
  }
  for (const f of [no, app, lost]) assert.equal(f.whoop.status().state, "signed_out");
});

test("last night and today's recovery come from WHOOP each time and are kept nowhere", async () => {
  const f = setup();
  await signIn(f);
  const before = f.kept();
  const reading = ok(await f.whoop.day("UTC"));
  assert.deepEqual(reading, {
    state: "ok", sleep: { state: "scored", start: NOON - 10 * HOUR, end: NOON - 2 * HOUR, offset: 0, asleep: 441, light: 231, deep: 92, rem: 118, awake: 33, performance: 91 },
    recovery: { state: "scored", score: 67, hrv: 62, resting: 53 },
  });
  await f.whoop.day("UTC");
  assert.equal(f.hub.seen("/activity/sleep"), 2);
  assert.equal(f.kept(), before, "reading changed nothing in storage");
  assert.equal(/\d{2,}/.test(logged.join("\n")), false, logged.join("\n"));
});

test("naps, other days and a night still going aren't last night; time zones don't lose it", async () => {
  const at = (sleeps: unknown[], zone = "UTC", now = NOON) => lastNight({ records: sleeps }, now, zone);
  const main = night(NOON), nap = night(NOON, { id: "nap", ago: 0.5, long: 1, nap: true });
  assert.equal(at([nap, main])?.id, main.id);
  assert.equal(at([nap]), undefined);
  assert.equal(at([night(NOON, { ago: 26 })]), undefined, "yesterday's");
  assert.equal(at([night(NOON, { ago: -2 })]), undefined, "not over yet");
  assert.equal(at([]), undefined);
  // Awake at 11 PM on the 14th in Los Angeles; WHOOP recorded the sleep there, and he's in London when he looks.
  const flown = { ...night(NOON), start: "2027-01-14T23:00:00Z", end: "2027-01-15T07:00:00Z", timezone_offset: "-08:00" };
  assert.equal(at([flown], "Europe/London")?.id, flown.id);
  // He slept in Tokyo until 7 AM on the 16th, and it's still the 15th in Los Angeles where he looks from.
  const tokyo = { ...night(NOON), start: "2027-01-15T14:00:00Z", end: "2027-01-15T22:00:00Z", timezone_offset: "+09:00" };
  assert.equal(at([tokyo], "America/Los_Angeles", Date.UTC(2027, 0, 16, 1))?.sleep.offset, 540);
  assert.deepEqual(["+05:30", "-08:00", "Z", "nonsense", undefined].map(offsetOf), [330, -480, 0, 0, 0]);
  assert.throws(() => lastNight({ nothing: true }, NOON, "UTC"));
});

test("a night with no score, no recovery or another night's recovery says so and never shows a made-up number", async () => {
  const f = setup();
  await signIn(f);
  const [scored] = f.hub.sleeps;
  const day = async (sleep: any, found?: any) => {
    f.hub.sleeps = sleep ? [sleep] : [];
    f.hub.recoveries.clear();
    if (found) f.hub.recoveries.set(sleep.cycle_id, found);
    return f.whoop.day("UTC");
  };
  assert.deepEqual(await day(undefined), { state: "none" });
  const pending = ok(await day(night(NOON, { state: "PENDING_SCORE" })));
  assert.deepEqual([pending.sleep.state, pending.sleep.asleep, pending.recovery.state], ["pending", undefined, "pending"]);
  assert.equal(ok(await day(night(NOON, { state: "UNSCORABLE" }))).sleep.state, "unscorable");
  assert.deepEqual(ok(await day(scored)).recovery, { state: "none" });
  assert.deepEqual(ok(await day(scored, recovery(scored, "PENDING_SCORE"))).recovery, { state: "pending" });
  assert.deepEqual(ok(await day(scored, recovery({ ...scored, id: "another" }))).recovery, { state: "none" });
  assert.deepEqual(ok(await day(scored, { ...recovery(scored), score: { recovery_score: 140 } })).recovery, { state: "unscorable" });
  const calibrating = recovery(scored);
  calibrating.score!.user_calibrating = true;
  assert.equal(ok(await day(scored, calibrating)).recovery.calibrating, true);
  const { score: _, ...bare } = scored;
  assert.deepEqual([ok(await day(bare)).sleep.state, ok(await day(bare)).sleep.asleep], ["unscorable", undefined]);
});

test("many windows asking at once renew the sign-in once, and the new pair replaces the old", async () => {
  const f = setup();
  await signIn(f);
  f.hub.now += HOUR;
  const readings = await Promise.all(Array.from({ length: 5 }, () => f.whoop.day("UTC")));
  assert.deepEqual(readings.map(({ state }) => state), Array(5).fill("ok"));
  assert.equal(f.hub.calls.filter(({ grant }) => grant === "refresh_token").length, 1);
  f.hub.now += HOUR;
  assert.equal((await f.make().day("UTC")).state, "ok", "a restarted home renews with the pair it kept");
  assert.equal(f.whoop.status().state, "connected");
});

test("a token WHOOP turns down is renewed once; ended at WHOOP, he's signed out and told", async () => {
  const f = setup();
  await signIn(f);
  f.hub.access.clear();
  assert.equal((await f.whoop.day("UTC")).state, "ok");
  f.hub.revokeAll();
  assert.deepEqual(await f.whoop.day("UTC"), { state: "signed_out" });
  assert.deepEqual(f.told.at(-1), { state: "expired" });
  const calls = f.hub.calls.length;
  await f.whoop.day("UTC");
  assert.equal(f.hub.calls.length, calls, "and WHOOP isn't asked again");
  assert.equal(said(await signIn(f)), "WHOOP is connected.");
  assert.equal((await f.whoop.day("UTC")).state, "ok");

  const always = setup();
  await signIn(always);
  always.hub.fault = (method, path) => method === "GET" && path.includes("/developer/") ? { status: 401 } : undefined;
  assert.deepEqual(await always.whoop.day("UTC"), { state: "signed_out" });
  assert.equal(always.whoop.status().state, "expired");
});

test("no answer, a fault or a limit says unavailable and keeps him signed in", async () => {
  for (const fault of ["hang", "lost", { status: 503 }, { status: 403 }] as const) {
    const f = setup();
    await signIn(f);
    f.hub.fault = (_, path) => path.endsWith("/activity/sleep") ? fault : undefined;
    assert.deepEqual(await f.whoop.day("UTC"), { state: "unavailable" });
    assert.equal(f.whoop.status().state, "connected");
  }
  const half = setup();
  await signIn(half);
  half.hub.fault = (_, path) => path.endsWith("/recovery") ? { status: 500 } : undefined;
  const reading = ok(await half.whoop.day("UTC"));
  assert.deepEqual([reading.sleep.asleep, reading.recovery], [441, { state: "unavailable" }]);

  const f = setup();
  await signIn(f);
  f.hub.fault = (_, path) => path.endsWith("/activity/sleep") ? { status: 429, headers: { "x-ratelimit-reset": "42" } } : undefined;
  assert.deepEqual(await f.whoop.day("UTC"), { state: "unavailable", retry_after: 42 });
  const calls = f.hub.calls.length;
  f.hub.fault = () => undefined;
  f.hub.now += 10_000;
  assert.deepEqual(await f.whoop.day("UTC"), { state: "unavailable", retry_after: 32 });
  assert.equal(f.hub.calls.length, calls, "WHOOP is left alone for as long as it asked");
  f.hub.now += 32_000;
  assert.equal((await f.whoop.day("UTC")).state, "ok");
});

test("a renewal that never arrives keeps the working token, and one whose answer was lost ends honestly", async () => {
  const f = setup();
  await signIn(f);
  f.hub.now += 57 * MINUTE;
  f.hub.fault = (_, __, ___, grant) => grant === "refresh_token" ? { status: 503 } : undefined;
  assert.equal((await f.whoop.day("UTC")).state, "ok", "the old token still has three minutes");
  f.hub.now += 5 * MINUTE;
  assert.equal((await f.whoop.day("UTC")).state, "unavailable");
  f.hub.fault = () => undefined;
  assert.equal((await f.whoop.day("UTC")).state, "ok");

  const lost = setup();
  await signIn(lost);
  lost.hub.now += HOUR;
  lost.hub.fault = (_, __, nth, grant) => grant === "refresh_token" && nth === 2 ? "lost" : undefined;
  assert.equal((await lost.whoop.day("UTC")).state, "unavailable");
  assert.equal((await lost.whoop.day("UTC")).state, "signed_out");
  assert.equal(lost.whoop.status().state, "expired");
  assert.deepEqual(await lost.whoop.disconnect(), { state: "unconfirmed", lost: true }, "WHOOP still has a pair Remy never got");
  assert.deepEqual(await lost.whoop.disconnect(true), { state: "signed_out" });
});

test("disconnecting ends it at WHOOP, and says so only when WHOOP answered 204", async () => {
  const f = setup();
  await signIn(f);
  assert.deepEqual(await f.whoop.disconnect(), { state: "signed_out" });
  assert.equal(f.hub.signedIn, false);
  assert.deepEqual(await f.whoop.day("UTC"), { state: "signed_out" });

  for (const fault of ["hang", { status: 500 }, { status: 200 }, { status: 404 }, { status: 429 }] as const) {
    const g = setup();
    await signIn(g);
    g.hub.fault = (method) => method === "DELETE" ? fault : undefined;
    assert.deepEqual(await g.whoop.disconnect(), { state: "unconfirmed" }, JSON.stringify(fault));
    assert.deepEqual(await g.whoop.day("UTC"), { state: "signed_out" }, "Remy stopped reading at once");
    assert.ok(g.scheduled.times > 0);
    const due = g.whoop.nextSweep()!;
    assert.equal(due, g.hub.now + 5 * MINUTE);
    g.hub.fault = () => undefined;
    g.hub.now = due;
    await g.whoop.sweep();
    assert.deepEqual(g.whoop.status(), { state: "signed_out" });
    assert.deepEqual(g.told.at(-1), { state: "signed_out" });
    assert.equal(g.hub.signedIn, false);
    assert.equal(g.whoop.nextSweep(), undefined);
  }
});

test("a disconnect left waiting renews to finish, gives up after a week, and signing in again clears it", async () => {
  const f = setup();
  await signIn(f);
  f.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
  await f.whoop.disconnect();
  f.hub.now += 3 * HOUR;
  f.hub.fault = () => undefined;
  await f.whoop.sweep();
  assert.equal(f.hub.signedIn, false, "its token had expired, so it renewed to end it");

  const stuck = setup();
  await signIn(stuck);
  stuck.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
  await stuck.whoop.disconnect();
  for (let next = stuck.whoop.nextSweep(); next !== undefined; next = stuck.whoop.nextSweep()) { stuck.hub.now = next; await stuck.whoop.sweep(); }
  assert.deepEqual(stuck.whoop.status(), { state: "unconfirmed", lost: true });
  assert.equal(/standin/.test(stuck.kept()), false);

  const again = setup();
  await signIn(again);
  again.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
  await again.whoop.disconnect();
  again.hub.fault = () => undefined;
  assert.equal(said(await signIn(again)), "WHOOP is connected.");
  again.hub.now += 10 * MINUTE;
  await again.whoop.sweep();
  assert.equal((await again.whoop.day("UTC")).state, "ok", "the old goodbye doesn't end the new sign-in");
});

test("disconnecting during a sign-in, a renewal or a read leaves nothing connected and hands no reading back", async () => {
  const gate = () => { let open = () => {}; const wait = new Promise<void>((done) => { open = done; }); return { open, wait }; };
  const f = setup(), { go, browser } = await toWhoop(f), one = gate();
  const url = f.hub.allow(go);
  f.hub.hold = (path) => path.endsWith("/token") ? one.wait : undefined;
  const coming = back(f.whoop, url, browser);
  while (!f.hub.seen("/token")) await new Promise((done) => setTimeout(done));
  const left = f.whoop.disconnect();
  one.open();
  assert.match(said(await coming), /was disconnected/);
  await left;
  assert.deepEqual([f.whoop.status().state, f.hub.signedIn], ["signed_out", false]);

  for (const path of ["/token", "/activity/sleep", "/recovery"]) {
    const g = setup(), two = gate();
    await signIn(g);
    if (path === "/token") g.hub.now += HOUR;
    const seen = g.hub.seen(path);
    g.hub.hold = (at) => at.endsWith(path) ? two.wait : undefined;
    const reading = g.whoop.day("UTC");
    while (g.hub.seen(path) === seen) await new Promise((done) => setTimeout(done));
    const ended = g.whoop.disconnect();
    await new Promise((done) => setTimeout(done, 5));
    two.open();
    assert.deepEqual(await reading, { state: "signed_out" }, path);
    assert.deepEqual([await ended, g.hub.signedIn], [{ state: "signed_out" }, false], path);
  }
});

test("with another client secret the sign-in can't be opened: he signs in again, and Remy says WHOOP may still list it", async () => {
  const f = setup();
  await signIn(f);
  const changed = f.make("another-secret-".repeat(4));
  assert.equal((await changed.day("UTC")).state, "signed_out");
  assert.equal(changed.status().state, "expired");
  assert.deepEqual(await changed.disconnect(), { state: "unconfirmed", lost: true });
});
