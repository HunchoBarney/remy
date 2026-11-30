import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type OpenAI from "openai";
import { compareGmailDiagnostic } from "../src/gmail-diagnostic-comparison.ts";
import { GMAIL_DIAGNOSTIC_EXPIRY, GMAIL_DIAGNOSTIC_ROUTE, readGmailDiagnostic } from "../src/gmail-diagnostic.ts";
import { OWNER } from "../src/homes.ts";

const workers = "export class DurableObject {} export class WorkerEntrypoint { constructor(ctx, env) { this.env = env; } }";
registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(workers)}`, shortCircuit: true }
    : next(name, context),
});
const { default: worker, BrainAdmin, Home } = await import("../src/index.ts");
const BEFORE = Date.parse("2026-11-30T21:00:00Z");
const TOKEN = "fixture-operator-token";
const MAILBOX = { id: "ca_fixture", user_id: OWNER, account_type: "PRIVATE", toolkit: { slug: "gmail" }, status: "ACTIVE", is_disabled: false };

test("the diagnostic uses only the rate-limited operator path and hardcoded owner DO", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE });
  const rate: string[] = [];
  const routed: string[] = [];
  const env = {
    KAR_432_GMAIL_DIAGNOSTIC: "on",
    CLI_TOKEN: TOKEN,
    ADMIN_RATE: { limit: async ({ key }: { key: string }) => { rate.push(key); return { success: true }; } },
    HOME: { idFromName: (name: string) => name, get: (name: string) => ({
      gmailDiagnostic: async () => {
        routed.push(name);
        return Response.json({ messages: 2 }, { headers: { "cache-control": "no-store" } });
      },
    }) },
  };
  const http = (token: string | null, suffix = "", init: RequestInit = {}, overrides = {}) => worker.fetch(
    new Request(`https://brain.example${GMAIL_DIAGNOSTIC_ROUTE}${suffix}`, {
      method: "POST",
      headers: { "cf-connecting-ip": "2001:db8:1:2::5", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...init,
    }),
    { ...env, ...overrides } as never,
  );
  const status = (r: Response, expected: number) => assert.deepEqual([r.status, r.headers.get("cache-control")], [expected, "no-store"]);
  status(await http(TOKEN, "", {}, { KAR_432_GMAIL_DIAGNOSTIC: undefined }), 404);
  status(await http(TOKEN, "", {}, { CLI_TOKEN: undefined }), 404);
  status(await http(TOKEN, "?home=acct_other"), 404);
  status(await http(TOKEN, "", { body: '{"home":"acct_other"}' }), 404);
  status(await http(TOKEN, "", { method: "GET" }), 404);
  assert.equal(rate.length, 0);

  status(await http(TOKEN, "", {}, { ADMIN_RATE: undefined }), 429);
  status(await http(null), 401);
  status(await http("fixture-operator-tokeN"), 401);
  assert.deepEqual(routed, []);
  status(await http(TOKEN), 200);
  assert.deepEqual(rate, Array(3).fill("2001:db8:1:2::/64"));
  assert.deepEqual(routed, [OWNER]);

  const binding = new BrainAdmin({} as never, env as never);
  status(await binding.fetch(new Request(`https://brain.example${GMAIL_DIAGNOSTIC_ROUTE}`, { method: "POST" })), 404);

  t.mock.timers.setTime(GMAIL_DIAGNOSTIC_EXPIRY);
  status(await http(TOKEN), 404);
  assert.deepEqual(routed, [OWNER]);
});

test("the owner DO rejects wrong identity and expiry before doing diagnostic work", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE });
  const called: string[] = [];
  const home = {
    env: { HOME: { idFromName: (name: string) => name }, KAR_432_GMAIL_DIAGNOSTIC: "on" },
    ctx: { id: { equals: (name: string) => { called.push(name); return false; } } },
  } as never;
  const refused = await Home.prototype.gmailDiagnostic.call(home);
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get("cache-control"), "no-store");
  assert.deepEqual(called, [OWNER]);
  t.mock.timers.setTime(GMAIL_DIAGNOSTIC_EXPIRY);
  assert.equal((await Home.prototype.gmailDiagnostic.call(home)).status, 404);
  assert.deepEqual(called, [OWNER]);
});

function fixture(reply: (url: URL) => unknown, account: unknown = { items: [MAILBOX] }) {
  const requests: URL[] = [];
  let calls = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.hostname, "backend.composio.dev");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    if (url.pathname === "/api/v3.1/connected_accounts") {
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(url.searchParams.get("user_ids"), OWNER);
      assert.equal(url.searchParams.get("account_type"), "PRIVATE");
      assert.equal(url.searchParams.get("toolkit_slugs"), "gmail");
      return Response.json(account);
    }
    assert.equal(url.pathname, "/api/v3.1/tools/execute/proxy");
    assert.equal(init?.method, "POST");
    const { endpoint, ...other } = JSON.parse(String(init?.body));
    assert.deepEqual(other, { method: "GET", user_id: OWNER, connected_account_id: MAILBOX.id });
    const gmail = new URL(endpoint);
    assert.equal(gmail.hostname, "gmail.googleapis.com");
    requests.push(gmail);
    return Response.json({ status: 200, data: reply(gmail) });
  };
  return { fetcher, requests, calls: () => calls };
}

test("the owner DO rejects overlapping calls and only returns and logs aggregates", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE });
  const f = fixture((url) => url.pathname.endsWith("/messages") ? { messages: [{ id: "a1", threadId: "thread1" }] }
    : { id: "a1", internalDate: String(BEFORE - 1000), payload: { headers: [{ name: "Subject", value: "Synthetic private subject" }] } });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    await wait;
    return f.fetcher(...args);
  });
  const logs = t.mock.method(console, "log", () => {});
  const home = {
    env: { HOME: { idFromName: (name: string) => name }, KAR_432_GMAIL_DIAGNOSTIC: "on", COMPOSIO_API_KEY: "fixture-key",
      KEYS_TOKEN: "fixture-install", KEYS_URL: "https://keys.example.test" },
    ctx: { id: { equals: (name: string) => name === OWNER } },
  } as never;
  const first = Home.prototype.gmailDiagnostic.call(home);
  try {
    const busy = await Home.prototype.gmailDiagnostic.call(home);
    assert.equal(busy.status, 409);
    assert.equal(busy.headers.get("cache-control"), "no-store");
  } finally {
    release();
  }
  const result = await first;
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), {
    coverage: { windowDays: 14, pages: 1, messages: 1, missingReceivedAt: 0, dispatches: 3, reservedMicroUsd: 9_000, truncated: false, reason: null },
    metadataMs: 0, modelMs: 0, modelCalls: 0, modelCostMicroUsd: 0, reservedMicroUsd: 9_000,
    comparison: {
      method: "metadata_replay_estimate",
      before: { shown: 0, relevant: 0, unclear: 0, conservativeEstimatedPrecision: null, byCategory: { reply: 0, travel: 0, bill: 0, invite: 0, delivery: 0, other: 0 }, undecided: 0 },
      after: { shown: 0, relevant: 0, unclear: 0, conservativeEstimatedPrecision: null, byCategory: { reply: 0, travel: 0, bill: 0, invite: 0, delivery: 0, other: 0 }, undecided: 0 },
      eligible: 0, evaluated: 0, omitted: { noise: 0, already_replied: 0, same_thread: 0 },
    },
  });
  assert.deepEqual(logs.mock.calls.map(({ arguments: args }) => JSON.parse(args[0])), [
    { event: "gmail_diagnostic", messages: 1, pages: 1, dispatches: 3, modelCalls: 0 },
  ]);
});

test("fixed 14-day Gmail listing pages into scoped metadata GETs and strips all other data", async () => {
  const f = fixture((url) => {
    if (url.pathname.endsWith("/messages")) {
      assert.equal(url.searchParams.get("maxResults"), "100");
      assert.equal(url.searchParams.get("q"), `after:${(BEFORE - 14 * 86_400_000) / 1000} before:${BEFORE / 1000}`);
      assert.equal(url.searchParams.get("includeSpamTrash"), "false");
      assert.equal(url.searchParams.get("fields"), "messages(id,threadId),nextPageToken");
      return url.searchParams.get("pageToken") === "page-two"
        ? { messages: [{ id: "a1", threadId: "same" }, { id: "b2", threadId: "same" }] }
        : { messages: [{ id: "a1", threadId: "same" }], nextPageToken: "page-two" };
    }
    assert.equal(url.searchParams.get("format"), "metadata");
    assert.deepEqual(url.searchParams.getAll("metadataHeaders"), ["Subject", "From"]);
    assert.equal(url.searchParams.get("fields"), "id,labelIds,internalDate,payload(headers(name,value))");
    return {
      id: url.pathname.split("/").at(-1), labelIds: ["INBOX", "UNREAD", "Label_fixture"],
      internalDate: url.pathname.endsWith("/a1") ? String(BEFORE - 1000) : "not a timestamp",
      snippet: "forbidden fixture snippet", raw: "forbidden fixture raw",
      payload: {
        body: { data: "forbidden fixture body" },
        headers: [
          { name: "Subject", value: "Synthetic planning note fixture@example.org" },
          { name: "From", value: "Fixture Person <sender@Example.org>" },
          { name: "To", value: "recipient@example.net" },
        ],
      },
    };
  });
  const { coverage, rows, snapshotAt } = await readGmailDiagnostic("fixture-key", f.fetcher, () => BEFORE);
  assert.equal(snapshotAt, BEFORE);
  assert.deepEqual(coverage, { windowDays: 14, pages: 2, messages: 2, missingReceivedAt: 1, dispatches: 5, reservedMicroUsd: 15_000, truncated: false, reason: null });
  assert.deepEqual(rows, [BEFORE - 1000, null].map((receivedAt) => ({
    subject: "Synthetic planning note [redacted]", senderDomain: "example.org", labels: ["INBOX", "UNREAD"], receivedAt, threadKey: 0,
    noise: false, canReply: true,
  })));
  assert.equal(f.calls(), 5);
});

test("the $1 shared reserve leaves room for six model calls and stops Gmail before any excess dispatch", async () => {
  const f = fixture((url) => {
    if (!url.pathname.endsWith("/messages")) return { id: url.pathname.split("/").at(-1) };
    const page = Number(url.searchParams.get("pageToken") ?? "0");
    return {
      messages: Array.from({ length: 100 }, (_, i) => ({ id: `fixture${100 * page + i}`, threadId: `thread${100 * page + i}` })),
      ...(page < 4 ? { nextPageToken: String(page + 1) } : {}),
    };
  });
  const { coverage, rows } = await readGmailDiagnostic("fixture-key", f.fetcher, () => BEFORE);
  assert.equal(coverage.reason, "budget");
  assert.equal(coverage.truncated, true);
  assert.equal(coverage.dispatches, 233);
  assert.equal(f.calls(), 233);
  assert.equal(coverage.reservedMicroUsd, 699_000);
  assert.equal(rows.length, 229);
  assert.equal(coverage.pages, 3);
});

test("wrong mailbox ownership, invalid message IDs and a deadline transition never retry or widen a read", async () => {
  const wrong = fixture(() => assert.fail("read another mailbox"), { items: [{ ...MAILBOX, user_id: "acct_other" }] });
  const refused = await readGmailDiagnostic("fixture-key", wrong.fetcher, () => BEFORE);
  assert.equal(refused.coverage.reason, "mailbox_unavailable");
  assert.equal(wrong.calls(), 1);

  const malformed = fixture(() => ({ messages: [{ id: "../unexpected" }] }));
  const bad = await readGmailDiagnostic("fixture-key", malformed.fetcher, () => BEFORE);
  assert.equal(bad.coverage.reason, "upstream");
  assert.equal(malformed.calls(), 2);

  const expiring = fixture(() => ({ messages: [{ id: "a1" }] }));
  let now = GMAIL_DIAGNOSTIC_EXPIRY - 1;
  const result = await readGmailDiagnostic("fixture-key", async (...args) => {
    const response = await expiring.fetcher(...args);
    now = GMAIL_DIAGNOSTIC_EXPIRY;
    return response;
  }, () => now);
  assert.equal(result.coverage.reason, "expired");
  assert.equal(expiring.calls(), 1);
});

test("metadata replay scores the same snapshot without returning source text", async () => {
  const callNames: string[] = [];
  const client = { responses: { create: async (request: OpenAI.Responses.ResponseCreateParamsNonStreaming) => {
    const format = request.text?.format;
    assert.equal(format?.type, "json_schema");
    const name = format.name;
    callNames.push(name);
    const input = String(request.input);
    assert.match(input, /<untrusted_data/);
    const rows = JSON.parse(input.split("\n").find((line) => line.startsWith("["))!) as { subject: string }[];
    return { status: "completed", output_text: JSON.stringify(name === "mail_relevance_grade"
      ? { grades: rows.map(({ subject }, n) => ({ n, label: subject.includes("fixture flight") ? "relevant" : "irrelevant" })) }
      : { emails: rows.map(({ subject }, n) => ({ n, intent: subject.includes("fixture flight") ? "travel" : "informational",
        actions: subject.includes("fixture flight") ? ["calendar"] : [], reply_expected: false, summary: "" })) }) };
  } } } as unknown as OpenAI;
  const metadata = [
    { subject: "A fixture CI notification", receivedAt: BEFORE - 1000, labels: ["INBOX", "UNREAD"], senderDomain: "github.com", threadKey: 0,
      canReply: false, noise: true },
    { subject: "A fixture flight", receivedAt: BEFORE - 8 * 86_400_000, labels: ["INBOX", "CATEGORY_UPDATES"], senderDomain: "example.test", threadKey: 1,
      canReply: false, noise: false },
  ];
  const result = await compareGmailDiagnostic(client, metadata, BEFORE, new AbortController().signal);
  assert.deepEqual(callNames, ["mail_intents", "mail_intents", "mail_relevance_grade"]);
  assert.equal(result.before.conservativeEstimatedPrecision, 0);
  assert.equal(result.after.conservativeEstimatedPrecision, 1);
  assert.equal(result.after.byCategory.travel, 1);
  assert.equal(result.omitted.noise, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture|example\.test|github\.com/);
});
