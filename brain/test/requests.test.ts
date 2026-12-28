import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { Turn } from "../src/agent.ts";
import { admin, type ApiDeps } from "../src/api.ts";
import { ApprovalKeys } from "../src/approval-keys.ts";
import { DeviceKeys } from "../src/device-keys.ts";
import { OWNER, sha256 } from "../src/homes.ts";
import { Inbox } from "../src/inbox.ts";
import { appOf, errorClass, recording, RequestStats, type Step, TurnLog, turnRow } from "../src/requests.ts";
import { Spend } from "../src/spend.ts";
import { memorySql } from "./sqlite.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-28T12:00:00Z");
/** Stands for the dashboard over the BrainAdmin binding; any other token is a public-URL call with CLI_TOKEN "cli-secret". */
const ADMIN = "binding";
const A = "acct_00000000000000000001";
const B = "acct_00000000000000000002";

test("KAR-423: a focused typing step records whether the field's value or the screen confirmed it", async () => {
  for (const [verification, ok, expected] of [["ax", true, "ax"], ["ocr", true, "ocr"], ["none", true, undefined], ["ocr", false, undefined]] as const) {
    const turn = new Turn({ device: "mac", tools: [], screen: true, status() {}, call: async () => ok
      ? { ok: true, text: "Typed in Slack and read it back.", typing_verification: verification }
      : { ok: false, unsure: true, error: "x", typing_verification: verification } }, "type hello");
    await turn.call("type_focused", { text: "hello" }, "Typing");
    assert.equal(turn.steps[0].verified, expected);
    assert.ok(!JSON.stringify(turn.steps).includes("hello"));
  }
});

test("a step keeps the tool, app, time and an error class, never the arguments or the words", async () => {
  const turn = new Turn({ device: "mac", tools: [], screen: true, status() {}, call: async () => ({ ok: false, error: "Element not found: the Send button to Sam" }) }, "text Sam hi");
  await turn.call("click", { app: "Messages", element_token: "e12", text: "hi Sam" }, "Clicking Send");
  assert.deepEqual(turn.steps.map(({ ms: _, ...step }) => step), [{ tool: "click", app: "Messages", ok: false, error: "not_found" }]);
  assert.equal(errorClass("Sam's phone didn't answer", "tool_failed"), "tool_failed");
  assert.equal(errorClass("Sam", "tool_failed"), "tool_failed", "a one-word error may be a name, so it's never a code");
  assert.equal(errorClass(Object.assign(new Error("x"), { name: "TimeoutError" }), "run_failed"), "timeout_error");
  assert.equal(errorClass("element_not_found", "x"), "element_not_found");
  assert.equal(appOf("GMAIL_SEND_EMAIL"), "Gmail");
  assert.equal(appOf("open_app", { name: "Spotify" }), "Spotify");
  assert.equal(appOf("screenshot", {}), undefined);
});

test("cloud app calls are noted as steps, failed and thrown ones included", async () => {
  const steps: Step[] = [];
  const apps = recording({
    run: async (action: { tool: string }) => ({ ok: action.tool !== "SLACK_SEND_MESSAGE", text: "secret words" }),
    execute: async () => { throw Object.assign(new Error("Composio answered 500"), { name: "AppError" }); },
  }, (step) => steps.push(step));
  await apps.run({ tool: "GMAIL_FETCH_EMAILS" });
  await apps.run({ tool: "SLACK_SEND_MESSAGE" });
  await assert.rejects(apps.execute!("NOTION_SEARCH", { query: "salary" }));
  assert.deepEqual(steps.map(({ ms: _, ...step }) => step), [
    { tool: "GMAIL_FETCH_EMAILS", app: "Gmail", ok: true },
    { tool: "SLACK_SEND_MESSAGE", app: "Slack", ok: false, error: "app_failed" },
    { tool: "NOTION_SEARCH", app: "Notion", ok: false, error: "app_error" },
  ]);
  assert.ok(!JSON.stringify(steps).includes("salary"));
});

test("a home keeps its rows 30 days, newest first, filtered, with the steps only in the detail", () => {
  const log = new TurnLog(memorySql());
  const steps: Step[] = [{ tool: "open_app", app: "Spotify", ms: 300, ok: true }, { tool: "click", app: "Spotify", ms: 900, ok: false, error: "not_found" }];
  log.add(turnRow("old", NOW - 31 * DAY, [], "ok", undefined, 1, NOW - 31 * DAY + 10), NOW - 31 * DAY);
  log.add(turnRow("r1", NOW - 2000, steps, "failed", "not_found", 3.456, NOW - 1000), NOW);
  log.add(turnRow("r2", NOW - 500, [], "ok", undefined, 0.5, NOW), NOW);
  assert.deepEqual(log.list({ limit: 10 }, NOW).map((row) => row.id), ["r2", "r1"]);
  assert.deepEqual(log.list({ limit: 10, outcome: "failed", app: "Spotify" }, NOW), [{ id: "r1", at: NOW - 2000, app: "Spotify", outcome: "failed", reason: "not_found", ms: 1000, cents: 3.46, steps: 2 }]);
  assert.equal(log.list({ limit: 10, app: "Remy" }, NOW)[0].id, "r2");
  assert.deepEqual(log.get("r1", NOW)?.steps, steps);
  assert.equal(log.get("old", NOW), null);
  const lastKept = NOW - 2000 + 30 * DAY;
  assert.deepEqual(log.get("r1", lastKept)?.steps, steps);
  assert.equal(log.get("r1", lastKept + 1), null);
  log.add(turnRow("stale", NOW - 31 * DAY, [], "ok", undefined, 0, NOW - 31 * DAY), NOW - 31 * DAY);
  assert.equal(log.get("stale", NOW - 31 * DAY)?.id, "stale");
  assert.equal(log.get("stale", NOW), null);
});

test("the Directory counts failures by app and reason with last week's total, and the funnel's milestones", () => {
  const stats = new RequestStats(memorySql());
  const row = (id: string, at: number, outcome: "ok" | "failed" | "stopped", app = "Safari", reason?: string, ms = 1500) => ({ id, at, app, outcome, ...(reason ? { reason } : {}), ms, cents: 1, steps: 1 });
  stats.milestone(A, "installed", NOW - 10 * DAY);
  stats.milestone(A, "installed", NOW);
  stats.recorded(A, row("a1", NOW - 9 * DAY, "failed", "Safari", "timeout"), NOW);
  stats.recorded(A, row("a2", NOW - 8 * DAY, "ok"), NOW);
  stats.recorded(A, row("a3", NOW - 3 * DAY, "ok"), NOW);
  stats.recorded(A, row("a4", NOW - 1 * DAY, "failed", "Safari", "timeout", 25_000), NOW);
  stats.recorded(B, row("b1", NOW, "failed", "Safari", "timeout"), NOW);
  stats.recorded(B, row("b2", NOW, "stopped", "Spotify", "user_stopped"), NOW);
  const failures = stats.failures(7, NOW);
  assert.deepEqual(failures[0], { app: "Safari", reason: "timeout", outcome: "failed", days: [0, 0, 0, 0, 0, 1, 1], total: 2, prior: 1 });
  assert.equal(failures.length, 2);
  const funnel = Object.fromEntries(stats.funnel().map(({ home, ...at }) => [home, at]));
  assert.deepEqual(funnel[A], { installed: NOW - 10 * DAY, firstRequest: NOW - 9 * DAY, day2: NOW - 8 * DAY, day7: NOW - 3 * DAY });
  assert.deepEqual(funnel[B], { firstRequest: NOW });
  const overview = stats.overview(14, NOW);
  assert.equal(overview.days.at(-1)?.failed, 1);
  assert.equal(overview.activeToday, 1);
  assert.equal(overview.activeWeek, 2);
  assert.deepEqual(overview.latencyMs, { avg: 7375, p50: 2000, p95: 30_000 });
  assert.deepEqual(overview.topApps, [{ app: "Safari", requests: 3 }, { app: "Spotify", requests: 1 }]);
  stats.forget(A);
  assert.deepEqual(stats.funnel().map((entry) => entry.home), [B]);
  assert.deepEqual(stats.homesSince(NOW - 30 * DAY), [B]);
});

test("the funnel's first request is the earliest one to start, even when a later one finishes first", () => {
  const stats = new RequestStats(memorySql());
  const row = (id: string, at: number) => ({ id, at, app: "Safari", outcome: "ok" as const, ms: 1000, cents: 0, steps: 0 });
  stats.recorded(A, row("later", NOW - 2 * DAY + 60_000), NOW);
  stats.recorded(A, row("earlier", NOW - 2 * DAY), NOW);
  stats.recorded(A, row("back", NOW - DAY + 30_000), NOW);
  assert.deepEqual(stats.funnel()[0], { home: A, firstRequest: NOW - 2 * DAY, day2: NOW - DAY + 30_000 });
});

test("a run going now shows its home and app, never a label made from what was said, and leaves when it ends", () => {
  const stats = new RequestStats(memorySql());
  stats.started(A, "r1", NOW - 1000);
  stats.started(B, "stale", NOW - 40 * 60_000);
  stats.working(A, "r1", "Calendar");
  stats.started(B, "r1", NOW - 500);
  stats.working(B, "r1", "Notes");
  assert.deepEqual(stats.live(NOW), [{ id: "r1", home: A, app: "Calendar", startedAt: NOW - 1000 }, { id: "r1", home: B, app: "Notes", startedAt: NOW - 500 }],
    "the same request id in another home is its own run");
  stats.recorded(A, { id: "r1", at: NOW - 1000, app: "Calendar", outcome: "ok", ms: 1000, cents: 0, steps: 1 }, NOW);
  assert.deepEqual(stats.live(NOW).map((run) => run.home), [B]);
});

function brain() {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const stats = new RequestStats(sql, (home) => accounts.revoked(home));
  const homes = new Map<string, TurnLog>([[A, new TurnLog(memorySql())], [OWNER, new TurnLog(memorySql())]]);
  const spend = new Spend(sql);
  const deps: ApiDeps = {
    checkInstall: async () => 200,
    accounts,
    devices: new DeviceKeys(sql),
    approvals: new ApprovalKeys(sql),
    inbox: new Inbox(sql),
    cliToken: "cli-secret",
    signOut: async () => {},
    requests: {
      stats,
      list: async (home, filter) => homes.get(home)?.list(filter) ?? [],
      get: async (home, id) => homes.get(home)?.get(id) ?? null,
      spend: (since) => spend.history(since),
    },
  };
  const call = async (path: string, method = "GET", token = ADMIN) => {
    const reply = await admin(new Request(`https://brain${path}`, { method, headers: { authorization: `Bearer ${token}` } }), deps, token === ADMIN ? "binding" : "cli");
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, any> | null };
  };
  const add = (home: string, id: string, at: number, outcome: "ok" | "failed", steps: Step[] = []) => {
    const row = turnRow(id, at, steps, outcome, outcome === "failed" ? "not_found" : undefined, 2, at + 800);
    homes.get(home)!.add(row, at);
    stats.recorded(home, { ...row, steps: steps.length }, at);
  };
  return { deps, call, add, spend, sql };
}

test("admin request routes need the admin token, merge homes newest first, and show words only from feedback the request was attached to", async () => {
  const { deps, call, add, spend } = brain();
  const now = Date.now();
  add(A, "a1", now - 3000, "failed", [{ tool: "click", app: "Safari", ms: 500, ok: false, error: "not_found" }]);
  add(OWNER, "o1", now - 2000, "ok");
  add(A, "a2", now - 1000, "ok");
  spend.charge(A, 40, now);
  spend.charge(OWNER, 15, now);
  const installed = "f".repeat(64);
  deps.accounts.bind(installed, A);
  assert.ok("id" in deps.inbox.feedback(installed, { text: "it clicked the wrong thing", requests: ["a1"] }, A));

  assert.equal((await call("/admin/requests", "GET", "nope")).status, 401);
  assert.deepEqual(await call("/admin/requests", "GET", "cli-secret"), { status: 403, body: { error: "binding_only" } });
  const list = await call("/admin/requests?limit=10");
  assert.deepEqual(list.body?.requests.map((row: { id: string; home: string; attached: boolean }) => [row.id, row.home, row.attached]), [["a2", A, false], ["o1", OWNER, false], ["a1", A, true]]);
  assert.deepEqual((await call(`/admin/requests?home=${A}&outcome=failed`)).body?.requests.map((row: { id: string }) => row.id), ["a1"]);
  for (const bad of ["home=../x", "outcome=gone", "since=soon", "app=%3Cscript%3E"]) assert.equal((await call(`/admin/requests?${bad}`)).status, 400, bad);

  const attached = await call("/admin/requests/a1");
  assert.equal(attached.body?.feedback.text, "it clicked the wrong thing");
  assert.deepEqual(attached.body?.steps, [{ tool: "click", app: "Safari", ms: 500, ok: false, error: "not_found" }]);
  const plain = await call(`/admin/requests/a2?home=${A}`);
  assert.equal(plain.body?.attached, false);
  assert.equal(plain.body?.feedback, undefined);
  assert.equal(attached.body?.home, A);
  assert.equal((await call("/admin/requests/nope")).status, 404);
  assert.equal((await call(`/admin/requests/a1?home=${OWNER}`)).status, 404);
  assert.equal((await call("/admin/requests/a1?home=someone")).status, 400);

  const overview = (await call("/admin/overview")).body!;
  assert.deepEqual([overview.days.at(-1).testerCents, overview.days.at(-1).ownerCents], [40, 15]);
  assert.equal(overview.homes[A].centsMonth, 40);
  assert.equal(overview.homes[A].requestsWeek, 2);
  assert.equal((await call("/admin/failures?days=7")).body?.groups[0].reason, "not_found");
  assert.equal((await call("/admin/failures?days=99")).status, 400);
  assert.deepEqual((await call("/admin/funnel")).body?.homes.map((entry: { home: string }) => entry.home).sort(), [A, OWNER].sort());
  assert.deepEqual((await call("/admin/live")).body, { runs: [] });
});

test("revoking a home clears its rollup, milestones and runs in the Directory", async () => {
  const { deps, call, add } = brain();
  const { account } = await deps.accounts.invite({ name: "Tester" });
  const home = account.id;
  deps.requests!.stats.milestone(home, "installed");
  deps.requests!.stats.started(home, "live1");
  assert.equal((await call(`/admin/accounts/${home}/revoke`, "POST")).status, 200);
  assert.deepEqual((await call("/admin/funnel")).body?.homes, []);
  assert.deepEqual((await call("/admin/live")).body?.runs, []);
  const stats = deps.requests!.stats;
  stats.recorded(home, { id: "late", at: Date.now(), app: "Safari", outcome: "ok", ms: 100, cents: 1, steps: 1 });
  stats.started(home, "late2");
  stats.milestone(home, "onboarded");
  assert.deepEqual((await call("/admin/funnel")).body?.homes, [], "a request still running at revoke can't put its rows back");
  assert.deepEqual((await call("/admin/live")).body?.runs, []);
  assert.deepEqual(stats.homesSince(Date.now() - 86_400_000), []);
  void add;
  void sha256;
});

test("a stored app name is one the brain can vouch for, and an error class is a known code", () => {
  assert.equal(appOf("click", { app: "Re: biopsy results from Dr Lee" }), "Other");
  assert.equal(appOf("click", { app: "linear" }, ["Linear", "Safari"]), "Linear", "an app the Mac reported open");
  assert.equal(appOf("open_app", { name: "spotify" }), "Spotify");
  assert.equal(appOf("ACMEMERGER_GET_FILE"), "Other");
  assert.equal(appOf("GOOGLECALENDAR_CREATE_EVENT"), "Google Calendar");
  assert.equal(errorClass("acme_merger_nda", "tool_failed"), "tool_failed");
  assert.equal(errorClass("Element_Not_Found", "tool_failed"), "element_not_found");
});

test("feedback attaches only its sender's own request with that id, and a revoked home's feedback is deleted", async () => {
  const { deps, call, add } = brain();
  add(A, "a1", Date.now() - 1000, "ok");
  assert.ok("id" in deps.inbox.feedback("e".repeat(64), { text: "not yours", requests: ["a1"] }, B));
  assert.equal((await call("/admin/requests/a1")).body?.attached, false);
  assert.equal((await call("/admin/requests?limit=10")).body?.requests[0].attached, false);
  assert.deepEqual(deps.inbox.feedbackList().map((note) => note.home), [B]);
  deps.inbox.forget(B);
  assert.deepEqual(deps.inbox.feedbackList(), []);
});

test("R-03: pruning drops request rows and day rollups past 30 days with no new requests, and keeps milestones until revoke", () => {
  const D = 24 * 60 * 60 * 1000;
  const sql = memorySql();
  const log = new TurnLog(sql);
  log.add(turnRow("old", NOW - 31 * D, [], "ok", undefined, 0, NOW - 31 * D + 800), NOW - 31 * D);
  log.add(turnRow("new", NOW - D, [], "ok", undefined, 0, NOW - D + 800), NOW - D);
  assert.equal(log.prune(NOW), NOW - D + 30 * D);
  assert.deepEqual(sql.exec("SELECT id FROM turns").toArray().map((row) => row.id), ["new"]);
  assert.equal(new TurnLog(memorySql()).prune(NOW), undefined);

  const stats = new RequestStats(memorySql());
  stats.recorded(A, { id: "r1", at: NOW - 31 * D, app: "Calendar", outcome: "ok", ms: 1000, cents: 0, steps: 1 }, NOW - 31 * D);
  stats.started(B, "stuck", NOW - 2 * 60 * 60_000);
  assert.equal(stats.prune(NOW), false);
  assert.deepEqual(stats.failures(14, NOW), []);
  assert.deepEqual(stats.live(NOW), []);
  assert.ok(stats.funnel().some((row) => row.home === A && row.firstRequest === NOW - 31 * D), "milestones stay");
});
