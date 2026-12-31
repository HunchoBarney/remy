import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../shared/types.ts";
import { brainSource } from "../worker/brain.ts";
import { attention } from "../worker/insights.ts";

const beta = `acct_${"a".repeat(20)}`;
const paid = `acct_${"b".repeat(20)}`;
const trial = `acct_${"c".repeat(20)}`;
const accounts = [beta, paid, trial].map((id) => ({ id, name: id, signedIn: true }));
const sourceWith = (fetch: (url: string) => Promise<Response>) => brainSource({ fetch } as unknown as Fetcher);

test("Problems asks the Brain for failed and stopped rows before merging the newest 200", async () => {
  const make = (outcome: Outcome, at: number) => ({
    id: `${outcome}-${at}`, outcome, at, home: paid, app: "Mail", reason: "timeout", attached: true, ms: 100, steps: 1, cents: 1,
  });
  const rows = [
    ...Array.from({ length: 201 }, (_, i) => make("ok", 1000 + i)),
    ...Array.from({ length: 160 }, (_, i) => make("failed", 100 + i * 2)),
    ...Array.from({ length: 160 }, (_, i) => make("stopped", 101 + i * 2)),
    make("failed", 99), { ...make("stopped", 600), app: "Safari" },
    { ...make("failed", 601), reason: "not_found" }, { ...make("stopped", 602), home: beta },
  ].sort((a, b) => b.at - a.at);
  const calls: (string | null)[] = [];
  let stoppedUnavailable = 0;
  const source = sourceWith(async (address) => {
    const { pathname, searchParams: q } = new URL(address);
    if (pathname === "/admin/accounts") return Response.json({ accounts });
    assert.equal(pathname, "/admin/requests");
    const outcome = q.get("outcome");
    calls.push(outcome);
    if (outcome && !["ok", "failed", "stopped"].includes(outcome)) return Response.json({ error: "invalid" }, { status: 400 });
    if (outcome === "stopped" && stoppedUnavailable === 404) return new Response("Not found", { status: 404 });
    if (outcome === "stopped" && stoppedUnavailable === 503) return Response.json({ error: "unavailable" }, { status: 503 });
    assert.equal(q.get("limit"), "200");
    const filtered = rows.filter((row) => (!outcome || row.outcome === outcome) && (!q.has("home") || row.home === q.get("home"))
      && (!q.has("app") || row.app === q.get("app")) && (!q.has("reason") || row.reason === q.get("reason")) && row.at >= Number(q.get("since")));
    return Response.json({ requests: filtered.slice(0, Number(q.get("limit"))) });
  });
  const scope = { home: paid, app: "Mail", reason: "timeout", since: 221 };
  const problems = await source.requests({ ...scope, outcome: "problems" });
  assert.deepEqual(calls, ["failed", "stopped"]);
  assert.deepEqual(problems?.map((row) => row.at), Array.from({ length: 199 }, (_, i) => 419 - i));
  assert.ok(problems?.every((row) => row.outcome !== "ok" && row.person === paid && row.attached));
  assert.deepEqual((await source.requests({ ...scope, since: 100, outcome: "problems" }))?.map((row) => row.at),
    Array.from({ length: 200 }, (_, i) => 419 - i));
  assert.ok((await source.requests({ ...scope, outcome: "failed" }))?.every((row) => row.outcome === "failed"));
  assert.equal((await source.requests(scope))?.[0].outcome, "ok");
  assert.deepEqual(await source.requests({ ...scope, app: "Calendar", outcome: "problems" }), []);
  stoppedUnavailable = 404;
  assert.equal(await source.requests({ ...scope, outcome: "problems" }), null);
  stoppedUnavailable = 503;
  await assert.rejects(source.requests({ ...scope, outcome: "problems" }), { status: 502, code: "unavailable" });
});

test("beta cap figures use whole-day spend for homes currently on beta", async () => {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  let betaSpend = 0;
  let onPaidPlan = true;
  const source = sourceWith(async (address) => {
    switch (new URL(address).pathname) {
      case "/admin/usage": return Response.json({ day, caps: { home: 200, all: 2500 }, testers: betaSpend + (onPaidPlan ? 0 : 2800), owner: 700, homes: [
        { home: "owner", cents: 700 }, { home: beta, cents: betaSpend, extraCents: 50 },
        { home: paid, cents: 2800, ...(onPaidPlan ? { plan: { plan: "pro", percent: 40 } } : {}) },
        { home: trial, cents: 900, plan: { plan: "trial", percent: 60 } },
      ] });
      case "/admin/overview": return Response.json({ days: [{ day, testerCents: 3700 + betaSpend }], homes: {} });
      case "/admin/accounts": return Response.json({ accounts });
      case "/admin/installs": return Response.json({ installs: [] });
      case "/admin/requests": return Response.json({ requests: [] });
      case "/admin/feedback": return Response.json({ feedback: [] });
      case "/admin/crashes": return Response.json({ crashes: [] });
      case "/admin/relinks": return Response.json({ relinks: [] });
      default: throw new Error("Unexpected Brain request");
    }
  });
  const store = { marked: async () => new Set<string>() };
  assert.equal((await source.overview()).currentBetaCentsToday, 0);
  assert.deepEqual((await attention(source, store, now)).capped, []);
  betaSpend = 249;
  assert.deepEqual((await attention(source, store, now)).capped, []);
  betaSpend = 250;
  const overview = await source.overview();
  assert.equal(overview.currentBetaCentsToday, 250);
  assert.equal(overview.days.find((row) => row.day === day)?.testerCents, 3950, "historical spend still includes paid homes");
  assert.deepEqual((await attention(source, store, now)).capped, [{ id: beta, name: beta, cents: 250, cap: 250 }]);
  assert.equal((await source.people()).find((person) => person.id === paid)?.centsToday, 2800);

  onPaidPlan = false;
  const afterSwitch = await source.overview();
  assert.equal(afterSwitch.currentBetaCentsToday, 3050, "no new spend; Beta now includes the switched home's whole day");
  assert.equal(afterSwitch.days.find((row) => row.day === day)?.testerCents, 3950);
  assert.deepEqual((await attention(source, store, now)).capped.map((person) => [person.id, person.cents, person.cap]),
    [[beta, 250, 250], [paid, 2800, 200]]);

  onPaidPlan = true;
  assert.equal((await source.overview()).currentBetaCentsToday, 250);
  assert.deepEqual((await attention(source, store, now)).capped.map((person) => person.id), [beta]);
});
