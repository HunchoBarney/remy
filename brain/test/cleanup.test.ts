import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { type NodeLink, Turn } from "../src/agent.ts";
import { ComposioError } from "../src/apps.ts";
import { type Bulk, REMY_BULK, REMY_BULK_UNDO, runBulk, SCAN_LIMITS, scanAll, type ScanRead, undoBulk } from "../src/bulk.ts";
import { archive, cleanupPlan, clutterEstimate, FULL_LIMITS, isPerson, REMY_UNSUBSCRIBE, runUnsubscribe, type Scan, scanInbox, site, type Unsubscribe, unsubscribeOf, unsubscribePlan, unsubscribeTargets } from "../src/cleanup.ts";
import { inboxTool } from "../src/tools/inbox.ts";
import { cleanupOffer } from "../src/suggest.ts";
import { CASES } from "../evals/cases.ts";
import { World } from "../evals/world.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 26, 22);
// Home reads the clock itself, so the fake mail below stays as old as it says whatever day this runs.
const real = Date.now, began = real();
Date.now = () => NOW + real() - began;
/** Whether a call is the full scan's search for this month's promotions, the one that pages through a fixture of fresh promotions. */
const newestPromotions = (query: unknown) => /^in:inbox category:promotions after:\S+$/.test(String(query));

/** One fake inbox message: metadata only, the way GMAIL_FETCH_EMAILS with verbose: false gives it. */
const mail = (id: string, sender: string, labels: string[], daysAgo = 1) => ({
  messageId: id, threadId: `t${id}`, sender, subject: "(fake)", labelIds: ["INBOX", ...labels], messageTimestamp: new Date(NOW - daysAgo * DAY).toISOString(),
});

type FakeMessage = Record<string, any>;

/** Gmail search over fake messages, for what a cleanup asks: in:, category:, is:, from:, after:, before: and {…} for any of them. The query is read once, then asked of each message. */
function search(query: string): (message: FakeMessage) => boolean {
  const labels = (message: FakeMessage): string[] => message.labelIds ?? [];
  const at = (message: FakeMessage) => Date.parse(String(message.messageTimestamp ?? ""));
  const from = (message: FakeMessage) => (/<([^>]+)>/.exec(String(message.sender ?? ""))?.[1] ?? String(message.sender ?? "")).toLowerCase();
  const term = (text: string): (message: FakeMessage) => boolean => {
    if (text.startsWith("{")) {
      const any = text.slice(1, -1).trim().split(/\s+/).map(term);
      return (message) => any.some((matches) => matches(message));
    }
    const [op, value] = [text.slice(0, text.indexOf(":")), text.slice(text.indexOf(":") + 1).toLowerCase()];
    const label = value.toUpperCase();
    const day = Date.parse(value.replaceAll("/", "-") + "T00:00:00Z");
    switch (op) {
      case "in": return (message) => labels(message).includes(label);
      case "category": return value === "primary"
        ? (message) => labels(message).includes("CATEGORY_PERSONAL") || !labels(message).some((name) => name.startsWith("CATEGORY_"))
        : (message) => labels(message).includes(`CATEGORY_${label}`);
      case "is": return value === "read" ? (message) => !labels(message).includes("UNREAD") : (message) => labels(message).includes(label);
      case "from": return (message) => {
        const address = from(message), domain = address.split("@")[1] ?? "";
        return address === value || domain === value || domain.endsWith(`.${value}`);
      };
      case "after": return (message) => at(message) >= day;
      case "before": return (message) => at(message) < day;
      default: throw new Error(`unexpected search ${text}`);
    }
  };
  const every = (query.match(/\{[^}]*\}|\S+/g) ?? []).map(term);
  return (message) => every.every((matches) => matches(message));
}

/** Gmail through Composio over \`messages\` and \`sent\`, searched, up to 500 a page (IDs only when asked); what ran is in \`executed\`. */
/** What a yes did in Gmail: its writes, and any read besides the ID-only recheck right before them. */
const effects = (calls: { tool: string; args: any }[]) => ({
  writes: calls.filter((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES").length,
  rereads: calls.filter((call) => call.tool !== "GMAIL_BATCH_MODIFY_MESSAGES" && !(call.tool === "GMAIL_FETCH_EMAILS" && call.args.ids_only)).length,
});

function gmail(messages: ReturnType<typeof mail>[], options: { unread?: number; sent?: Record<string, unknown>[]; fail?: (tool: string, args: any) => unknown } = {}) {
  const executed: { tool: string; args: any }[] = [];
  const sent = (options.sent ?? []).map((message, i) => ({ messageId: `sent-${i}`, threadId: `sent-thread-${i}`, labelIds: ["SENT"], messageTimestamp: new Date(NOW - DAY).toISOString(), ...message }));
  const run = async (tool: string, args: any): Promise<unknown> => {
    executed.push({ tool, args });
    const failure = options.fail?.(tool, args);
    if (failure) throw failure;
    if (tool === "GMAIL_GET_LABEL") return { id: "INBOX", messagesTotal: messages.length, messagesUnread: options.unread ?? messages.filter((m) => m.labelIds.includes("UNREAD")).length };
    if (tool === "GMAIL_FETCH_EMAILS") {
      const found = [...messages, ...sent].filter(search(String(args.query ?? "")));
      const start = Number(args.page_token ?? 0);
      const page = found.slice(start, start + args.max_results).map((message) => args.ids_only ? { id: message.messageId, threadId: message.threadId } : message);
      return { messages: page, resultSizeEstimate: found.length, ...(start + args.max_results < found.length ? { nextPageToken: String(start + args.max_results) } : {}) };
    }
    if (tool === "GMAIL_BATCH_MODIFY_MESSAGES") return {};
    throw new Error(`unexpected ${tool}`);
  };
  return { run, executed };
}

const SMALL = [
  mail("p1", "Hulu <hello@hulumail.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]),
  mail("p2", "Hulu <offers@mail.hulumail.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]),
  mail("p3", "DoorDash <no-reply@doordash.com>", ["CATEGORY_PROMOTIONS"]),
  mail("p4", "Hulu <hello@hulumail.com>", ["CATEGORY_PROMOTIONS", "UNREAD", "STARRED"]),
  mail("p5", "Nike <news@nike.com>", ["CATEGORY_PROMOTIONS", "UNREAD", "IMPORTANT"]),
  mail("p6", "Sam Lee <sam.lee@gmail.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]),
  mail("s1", "Facebook <notification@facebookmail.com>", ["CATEGORY_SOCIAL", "UNREAD"]),
  mail("u1", "Chase <no.reply.alerts@chase.com>", ["CATEGORY_UPDATES", "UNREAD"], 3),
  mail("u2", "Chase <no.reply.alerts@chase.com>", ["CATEGORY_UPDATES"], 90),
  mail("f1", "Hikers <hikers@googlegroups.com>", ["CATEGORY_FORUMS", "UNREAD"]),
  mail("h1", "Priya Shah <priya@acme.com>", ["CATEGORY_PERSONAL", "UNREAD"]),
  mail("h2", "Mom <mom@icloud.com>", ["UNREAD"]),
  mail("o1", "Old Receipts <receipts@shop.com>", ["CATEGORY_PERSONAL"], 500),
  mail("o2", "Recent Receipts <receipts@shop.com>", ["CATEGORY_PERSONAL", "UNREAD"], 20),
];
const SENT = [{ to: "Priya Shah <priya@acme.com>, lee@example.com" }];

test("a full scan whose ID lists come back without thread IDs can't tell which conversations he answered, so it offers nothing", async () => {
  const fake = gmail(SMALL, { sent: SENT });
  const threadless = async (tool: string, args: any) => {
    const page = await fake.run(tool, args) as any;
    return args?.ids_only ? { ...page, messages: page.messages.map(({ id }: { id: string }) => ({ id })) } : page;
  };
  const scan = await scanInbox(threadless, { now: NOW });
  assert.equal(scan.sentIncomplete, true);
  assert.equal((await scanInbox(fake.run, { now: NOW })).sentIncomplete, undefined);
});

test("people are who he wrote to or personal mailboxes that aren't machines; senders group by their domain", () => {
  const known = new Set(["priya@acme.com"]);
  assert.equal(isPerson("priya@acme.com", known), true);
  assert.equal(isPerson("Mom@iCloud.com", known), true);
  assert.equal(isPerson("noreply@gmail.com", known), false);
  assert.equal(isPerson("hello@hulumail.com", known), false);
  assert.equal(isPerson(undefined, known), true);
  assert.equal(site("offers@mail.hulumail.com"), "hulumail.com");
  assert.equal(site("deals@em.argos.co.uk"), "argos.co.uk");
});

test("the plan groups clutter by Gmail's category and sender and leaves people, starred, important and Primary alone", async () => {
  const fake = gmail(SMALL, { sent: SENT });
  const scan = await scanInbox(fake.run, { now: NOW });
  assert.equal(scan.scanned, SMALL.length);
  assert.deepEqual(scan.kinds.promotions.ids, ["p1", "p2", "p3"]);
  assert.deepEqual(scan.kinds.social.ids, ["s1"]);
  assert.deepEqual(scan.kinds.updates.ids, ["u2"]);
  assert.deepEqual(scan.kinds.forums.ids, ["f1"]);
  assert.deepEqual([scan.kinds.old.ids, scan.oldUnchecked], [[], 1]);
  assert.deepEqual([scan.people, scan.marked, scan.sampled], [1, 2, false]);
  const plan = cleanupPlan(scan);
  assert.equal(plan.text, "Your inbox has 14 emails, 11 unread. Of those, 3 are promotions from 2 senders, 1 is a social notification, 1 is an update older than a month and 1 is a forum email. "
    + "The biggest senders are Hulu (2), DoorDash (1) and Facebook (1). Mail from real people (1), starred and important mail (2) and the rest of Primary stay put. "
    + "Another email in Primary is over a year old; say if you want me to check it for automated mail. Archive those 6 and mark them read?");
  const ids = plan.bulk!.ids;
  for (const kept of ["p4", "p5", "p6", "h1", "h2", "u1", "o1", "o2"]) assert.equal(ids.includes(kept), false, kept);
  assert.deepEqual(plan.bulk!.undo![1].ids, ["p1", "p2", "s1", "f1"]);
  assert.ok(fake.executed.every((call) => call.tool === "GMAIL_GET_LABEL" || call.args.ids_only || call.args.query === "in:sent" || call.args.max_results <= 200), "only sent mail and a sample read metadata");
  const old = await scanInbox(fake.run, { now: NOW, old: true });
  assert.deepEqual(old.kinds.old.ids, ["o1"]);
  assert.deepEqual(cleanupPlan(old, ["promotions", "old"]).bulk!.ids, ["p1", "p2", "p3", "o1"]);
  assert.equal(fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"), false);
});

test("a clean inbox gets an answer, not a question", async () => {
  const scan = await scanInbox(gmail([mail("h1", "Mom <mom@icloud.com>", ["UNREAD"])]).run, { now: NOW });
  const plan = cleanupPlan(scan);
  assert.equal(plan.bulk, undefined);
  assert.equal(plan.text, "Your inbox has 1 email, 1 unread. There's no clutter to clear. Mail from real people, starred and important mail and the rest of Primary stay put.");
});

test("scanAll pages to the end, skips repeats, retries a rate limit and keeps what it read when the app fails", async () => {
  const messages = Array.from({ length: 1234 }, (_, n) => mail(`m${n}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"]));
  let limited = 0;
  const fake = gmail(messages, { fail: (tool, args) => tool === "GMAIL_FETCH_EMAILS" && args.page_token === "500" && limited++ < 2 ? new ComposioError(429, "/execute", "slow down") : undefined });
  const source = { tool: "GMAIL_FETCH_EMAILS", args: { query: "in:inbox", max_results: 500 }, cursor: "page_token", items: (page: any) => page.messages, next: (page: any) => page.nextPageToken };
  const progress: number[] = [];
  const waits: number[] = [];
  const read = await scanAll(fake.run, source, { key: (m) => m.messageId, progress: (n) => progress.push(n), sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual([read.scanned, read.pages, read.stopped], [1234, 3, undefined]);
  assert.deepEqual(progress, [500, 1000, 1234]);
  assert.deepEqual(waits, [1000, 4000]);
  assert.deepEqual(fake.executed.map((call) => call.args.page_token), [undefined, "500", "500", "500", "1000"]);

  const repeats = await scanAll(async (_tool, args: any) => ({ messages: args.page_token ? [{ messageId: "a" }, { messageId: "b" }] : [{ messageId: "a" }], next: args.page_token ? undefined : "2" }),
    { ...source, next: (page: any) => page.next }, { key: (m: any) => m.messageId });
  assert.deepEqual(repeats.items.map((m: any) => m.messageId), ["a", "b"]);

  const broken = gmail(messages, { fail: (tool, args) => args.page_token === "1000" ? new ComposioError(400, "/execute", "Dear Priya, secret") : undefined });
  const partial = await scanAll(broken.run, source, { key: (m) => m.messageId });
  assert.deepEqual([partial.scanned, partial.stopped, partial.error], [1000, "error", "400"]);
  let clock = 0;
  const slow = await scanAll(gmail(messages).run, source, { clock: () => (clock += 3 * 60_000), key: (m) => m.messageId });
  assert.deepEqual([slow.scanned, slow.stopped], [1000, "time"]);
  const capped = await scanAll(gmail(messages).run, source, { limits: { items: 500, ms: 60_000 } });
  assert.deepEqual([capped.scanned, capped.stopped], [500, "limit"]);
});

test("a cleanup scan says how far it got when it stopped early", async () => {
  const messages = Array.from({ length: 1200 }, (_, n) => mail(`m${n}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  const scan = await scanInbox(gmail(messages).run, { now: NOW, limits: { items: 1000, ms: 60_000 } });
  assert.match(cleanupPlan(scan).text, /^Your inbox has 1,200 emails, 1,200 unread\. I read 1,000 before I reached my limit, so this only covers those\. Of those, 1,000 are promotions from 1 sender\. They're all from Brand \(1,000\)\./);
});

test("a full cleanup aborts the pending page at its deadline and only offers completed pages", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const fake = gmail(Array.from({ length: 510 }, (_, i) => mail(`m${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"])));
  const pending = Promise.withResolvers<AbortSignal | undefined>();
  const progress: string[] = [];
  const reading = scanInbox(async (tool, args, signal) => {
    if (newestPromotions(args.query) && args.page_token) {
      pending.resolve(signal);
      if (signal) await new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return fake.run(tool, args);
  }, { now: NOW, scope: "full", progress: (step) => progress.push(step) });
  const signal = await pending.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
  const scan = await reading;
  assert.equal(signal?.aborted, true);
  assert.deepEqual([scan.scanned, scan.stopped, scan.keepIncomplete], [500, "time", undefined]);
  assert.match(progress[0], /^Scanning your full inbox: 500( of 510)?$/);
  assert.deepEqual(progress.slice(1), ["Found 500 promotions, social, updates and forum emails; checking which to keep", "Found 500 emails to clear in 510; naming the biggest senders"]);
  const plan = cleanupPlan(scan);
  assert.match(plan.text, /I read 500 before I ran out of time, so this only covers those/);
  assert.deepEqual(plan.bulk?.ids, Array.from({ length: 500 }, (_, i) => `m${i}`));
});

test("a full cleanup does not retry after its deadline or user cancellation during backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [false, true]) {
    const deadline = new AbortController();
    const user = new AbortController();
    const mocked = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const rejected = Promise.withResolvers<void>();
    const fake = gmail(Array.from({ length: 510 }, (_, i) => mail(`m${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"])));
    let attempts = 0;
    const reading = scanInbox(async (tool, args) => {
      if (newestPromotions(args.query) && args.page_token && ++attempts === 1) {
        rejected.resolve();
        throw new ComposioError(429, "/execute", "fixture");
      }
      return fake.run(tool, args);
    }, { now: NOW, scope: "full", signal: user.signal });
    await rejected.promise;
    await Promise.resolve();
    let settled = false;
    void reading.then(() => { settled = true; }, () => { settled = true; });
    if (cancel) user.abort();
    else deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const settledBeforeTimer = settled;
    t.mock.timers.tick(10_000);
    if (cancel) await assert.rejects(reading, { name: "AbortError" });
    else {
      const scan = await reading;
      assert.deepEqual([scan.scanned, scan.stopped], [500, "time"]);
    }
    assert.equal(settledBeforeTimer, true);
    assert.equal(attempts, 1);
    mocked.mock.restore();
  }
});

test("one yes archives in batches of 1,000, and undo puts them back in the inbox, unread only where they were", async () => {
  const ids = Array.from({ length: 2500 }, (_, n) => `m${n}`);
  const unread = ids.filter((_, n) => n % 2 === 0);
  const fake = gmail([]);
  const steps: string[] = [];
  const done = await runBulk(fake.run, archive(ids, unread), { progress: (n, of) => steps.push(`${n}/${of}`) });
  const batches = fake.executed.filter((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES");
  assert.deepEqual(batches.map((call) => [call.args.messageIds.length, call.args.removeLabelIds]), [[1000, ["INBOX", "UNREAD"]], [1000, ["INBOX", "UNREAD"]], [500, ["INBOX", "UNREAD"]]]);
  assert.deepEqual(steps, ["0/2500", "1000/2500", "2000/2500"]);
  assert.deepEqual([done.ok, done.done, done.text, done.receipt], [true, 2500, "Archived and marked read 2,500 emails. Say undo to take it back.", "Archived and marked read 2,500 emails"]);
  assert.equal(done.restore!.tool, REMY_BULK_UNDO);

  fake.executed.length = 0;
  assert.deepEqual(await undoBulk(fake.run, done.restore!.arguments), { ok: true, text: "Put 2,500 emails back as they were." });
  const back = fake.executed.map((call) => [call.args.addLabelIds.join("+"), call.args.messageIds.length]);
  assert.deepEqual(back, [["INBOX", 1000], ["INBOX", 1000], ["INBOX", 500], ["UNREAD", 1000], ["UNREAD", 250]]);
  assert.deepEqual(new Set(fake.executed.filter((call) => call.args.addLabelIds[0] === "UNREAD").flatMap((call) => call.args.messageIds)), new Set(unread));
});

test("a bulk change that fails part way keeps an undo for every batch it sent, and one of a single id sends it alone", async () => {
  const ids = Array.from({ length: 2500 }, (_, n) => `m${n}`);
  let calls = 0;
  const fake = gmail([], { fail: (tool) => tool === "GMAIL_BATCH_MODIFY_MESSAGES" && ++calls === 2 ? Object.assign(new Error("timed out"), { name: "TimeoutError" }) : undefined });
  const errors: string[] = [];
  const original = console.error;
  console.error = (line: string) => { errors.push(line); };
  let done: Awaited<ReturnType<typeof runBulk>>;
  try {
    done = await runBulk(fake.run, archive(ids, []));
  } finally {
    console.error = original;
  }
  assert.deepEqual([done.ok, done.unsure, done.done], [true, true, 1000]);
  assert.equal(done.text, "I archived and marked read 1,000 of 2,500 emails: 1,000 didn't confirm, so they may have gone through; 500 weren't tried. Say undo to take it back.");
  assert.equal((done.restore!.arguments.steps as any[])[0].ids.length, 2000);
  assert.deepEqual((done.restore!.arguments.steps as any[])[1].ids, []);
  assert.deepEqual(errors.map((line) => JSON.parse(line)), [{ event: "bulk_failed", app: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", done: 1000, of: 2500, unsure: true }]);

  const single: Bulk = { app: "linear", tool: "LINEAR_UPDATE_ISSUE", idsArg: "issue_id", batch: 1, args: { state: "done" }, ids: ["i1", "i2"], noun: "issues", verb: "closed" };
  const sent: unknown[] = [];
  const closed = await runBulk(async (_tool, args) => { sent.push(args); return {}; }, single);
  assert.deepEqual(sent, [{ state: "done", issue_id: "i1" }, { state: "done", issue_id: "i2" }]);
  assert.deepEqual([closed.text, closed.restore], ["Closed 2 issues.", undefined]);
});

const node = { device: "mac", tools: [], screen: false, status() {}, async call() { return { ok: true }; } } as unknown as NodeLink;

test("inbox_cleanup reads a small inbox without asking, then asks once with the plan; nothing changes before the yes", async () => {
  const fake = gmail(SMALL, { sent: SENT });
  const turn = new Turn(node, "can you manage my gmail i have a bunch of spam emails");
  const steps: string[] = [];
  turn.node.status = (status) => { if (status.state === "acting") steps.push(status.step); };
  const tool = inboxTool({ scan: (progress, signal, scope) => scanInbox(fake.run, { progress, signal, scope, now: NOW }), undo: async () => "" }, turn) as any;
  await tool.invoke({}, JSON.stringify({ action: "plan" }));
  assert.ok(fake.executed.every((call) => call.tool === "GMAIL_GET_LABEL" || call.tool === "GMAIL_FETCH_EMAILS"));
  assert.deepEqual([steps[0], steps.at(-1)], ["Scanning your full Gmail inbox", "Found 6 emails to clear in 14; naming the biggest senders"]);
  assert.match(turn.consent ?? "", /^Your inbox has 14 emails, 11 unread\. .* Archive those 6 and mark them read\? \(Gmail: batch modify messages, removeLabelIds INBOX,UNREAD, 6 emails\)$/);
  assert.equal(turn.consentApp, "Gmail");
  assert.equal(turn.consentAction?.tool, REMY_BULK);
  assert.deepEqual((turn.consentAction?.arguments as any).ids, ["p1", "p2", "p3", "s1", "u2", "f1"]);
  assert.equal(turn.abort.signal.aborted, true);
});

test("a stopped run stops reading between pages, asks nothing and changes nothing", async () => {
  const messages = Array.from({ length: 2000 }, (_, n) => mail(`m${n}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  const turn = new Turn(node, "clean up my inbox");
  const fake = gmail(messages, { fail: (tool, args) => { if (args.page_token === "1000") turn.abort.abort(); return undefined; } });
  const tool = inboxTool({ scan: (progress, signal, scope) => scanInbox(fake.run, { progress, signal, scope, now: NOW }), undo: async () => "" }, turn) as any;
  await tool.invoke({}, JSON.stringify({ action: "plan", scope: "full" })).catch(() => undefined);
  assert.equal(turn.consent, undefined);
  assert.deepEqual(fake.executed.filter((call) => newestPromotions(call.args.query)).map((call) => call.args.page_token), [undefined, "500", "1000"]);
  assert.equal(fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"), false);
});

/** A realistic inbox of 15,000: mostly promotions from 120 senders, social and update notifications, some forums, and real people. */
function realistic(count = 15_000) {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const brands = ["Hulu|hulumail.com", "DoorDash|doordash.com", "Uber Eats|uber.com", "Target|target.com", "Old Navy|oldnavy.com", "Nike|nike.com", "Best Buy|bestbuy.com",
    "Expedia|expedia.com", "Chipotle|chipotle.com", "Sephora|sephora.com", ...Array.from({ length: 110 }, (_, n) => `Store ${n + 1}|store${n + 1}.com`)];
  const pick = <T>(items: T[]) => items[Math.min(items.length - 1, Math.floor(items.length * random() ** 2.2))];
  const messages: ReturnType<typeof mail>[] = [];
  const add = (sender: string, labels: string[], days: number) => {
    const id = `m${messages.length}`;
    const marks = random() < 0.98 ? ["UNREAD"] : [];
    if (random() < 0.04) marks.push("IMPORTANT");
    messages.push(mail(id, sender, [...labels, ...marks], days));
  };
  for (let n = 0; n < count; n++) {
    const roll = random();
    const days = Math.floor(random() * 900);
    if (roll < 0.65) {
      const [name, domain] = pick(brands).split("|");
      add(`${name} <deals@${domain}>`, ["CATEGORY_PROMOTIONS"], days);
    } else if (roll < 0.79) add(pick(["Facebook <notification@facebookmail.com>", "LinkedIn <messages-noreply@linkedin.com>", "Instagram <no-reply@mail.instagram.com>", "Nextdoor <reply@rs.email.nextdoor.com>"]), ["CATEGORY_SOCIAL"], days);
    else if (roll < 0.89) add(pick(["Chase <no.reply.alerts@chase.com>", "Amazon <shipment-tracking@amazon.com>", "Venmo <venmo@venmo.com>", "PG&E <customerservice@pge.com>"]), ["CATEGORY_UPDATES"], days);
    else if (roll < 0.9) add("Hikers <hikers@googlegroups.com>", ["CATEGORY_FORUMS"], days);
    else if (roll < 0.97) add(pick(["Priya Shah <priya@acme.com>", "Mom <mom@icloud.com>", "Sam Lee <sam.lee@gmail.com>", "Dana <dana@outlook.com>"]), ["CATEGORY_PERSONAL"], days);
    else add("Old Receipts <receipts@shop.com>", ["CATEGORY_PERSONAL"], days);
  }
  return messages;
}

test("the plan for a realistic 15,000-email inbox offers what reading every message would, from about 120 Gmail calls", async () => {
  const messages = realistic();
  const fake = gmail(messages, { sent: SENT });
  const scan = await scanInbox(fake.run, { now: NOW });
  const plan = cleanupPlan(scan);
  assert.equal(plan.text, PLAN_15K);
  assert.equal(new Set(plan.bulk!.ids).size, plan.bulk!.ids.length);
  const known = new Set(["priya@acme.com", "lee@example.com"]);
  const everyMessage = messages.filter((message) => {
    const labels = new Set(message.labelIds);
    const kind = ["PROMOTIONS", "SOCIAL", "FORUMS", "UPDATES"].find((category) => labels.has(`CATEGORY_${category}`));
    if (!kind || labels.has("STARRED") || labels.has("IMPORTANT") || isPerson(/<([^>]+)>/.exec(message.sender)?.[1], known)) return false;
    return kind !== "UPDATES" || NOW - Date.parse(message.messageTimestamp) > 31 * DAY;
  }).map((message) => message.messageId);
  assert.deepEqual([...plan.bulk!.ids].sort(), everyMessage.sort());
  const unread = new Set(messages.filter((message) => message.labelIds.includes("UNREAD")).map((message) => message.messageId));
  assert.deepEqual([...plan.bulk!.undo![1].ids!].sort(), everyMessage.filter((id) => unread.has(id)).sort());
  const metadata = fake.executed.filter((call) => call.tool === "GMAIL_FETCH_EMAILS" && !call.args.ids_only && call.args.query !== "in:sent");
  assert.ok(fake.executed.length <= 130, `${fake.executed.length} Gmail calls`);
  assert.ok(metadata.reduce((sum, call) => sum + call.args.max_results, 0) <= 400, "metadata only for sent mail and a sender sample");
  assert.ok(fake.executed.filter((call) => call.args.query === "in:sent").length <= 4, "his newest 2,000 sent emails at most");
  assert.ok(!fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"));
});

test("Home offers a cleanup from Gmail's own estimate, once a week, and its yes asks for the full scan", async () => {
  const messages = realistic();
  const fake = gmail(messages, { sent: SENT });
  const estimate = await clutterEstimate(fake.run, NOW);
  const clutter = messages.filter((message) => message.labelIds.some((label) => /^CATEGORY_(PROMOTIONS|SOCIAL|FORUMS|UPDATES)$/.test(label)));
  assert.deepEqual(estimate, { total: clutter.length, month: clutter.filter((message) => Date.parse(message.messageTimestamp) >= Date.UTC(2026, 9, 27)).length });
  assert.deepEqual(fake.executed.map((call) => [call.args.ids_only, call.args.max_results]), [[true, 1], [true, 1]]);
  const offer = cleanupOffer(estimate, NOW, "America/Los_Angeles")!;
  assert.equal(offer.suggestion.title, "About 14,000 promotions and updates in your inbox");
  assert.match(offer.suggestion.detail ?? "", /^About [\d,]+ in the last 30 days$/);
  assert.deepEqual(offer.suggestion.offer, { label: "Review cleanup", request: "Clean up my Gmail inbox" });
  assert.notEqual(cleanupOffer(estimate, NOW + 7 * DAY, "America/Los_Angeles")!.suggestion.id, offer.suggestion.id);
  assert.equal(cleanupOffer({ total: 40, month: 3 }, NOW, "America/Los_Angeles"), undefined);
  assert.equal(cleanupOffer(await clutterEstimate(async () => { throw new ComposioError(500, "/execute", "fixture"); }, NOW), NOW, "America/Los_Angeles"), undefined);
});

/**
 * Gmail behind Composio on a virtual clock. Each call takes `latency`, and Gmail's per-user quota of 250 units a
 * second is spent in order: 5 for a list page, 5 more for each message whose metadata a page carries, 1 for a label.
 * With 400 ms calls this model puts the shipped page-by-page metadata scan of 15,900 at 321 s, against the 375.8 s
 * the KAR-328 run spent paging, so it errs fast, not slow.
 */
function quota(run: ScanRead, latency: number) {
  let now = 0;
  let free = 0;
  const due: { at: number; resolve: () => void }[] = [];
  let ticking = false;
  const tick = () => {
    if (!due.length) { ticking = false; return; }
    due.sort((a, b) => a.at - b.at);
    const next = due.shift()!;
    now = next.at;
    next.resolve();
    setImmediate(tick);
  };
  const timed: ScanRead = async (tool, args, signal) => {
    const result = await run(tool, args, signal) as { messages?: unknown[] };
    const rows = tool === "GMAIL_FETCH_EMAILS" && !args.ids_only ? result?.messages?.length ?? 0 : 0;
    free = Math.max(free, now) + (tool === "GMAIL_GET_LABEL" ? 1 : 5 + 5 * rows) * 4;
    const at = Math.max(now + latency, free);
    await new Promise<void>((resolve) => {
      due.push({ at, resolve });
      if (!ticking) { ticking = true; setImmediate(tick); }
    });
    return result;
  };
  return { run: timed, now: () => now };
}

test("KAR-328: a full scan of 15,900 emails takes seconds under Gmail's quota, where reading every message took minutes", async () => {
  const messages = realistic(15_900);
  const timings: Record<string, number> = {};
  for (const latency of [400, 1_000]) {
    const before = quota(gmail(messages, { sent: SENT }).run, latency);
    const shipped = await scanAll(before.run, { tool: "GMAIL_FETCH_EMAILS", args: { query: "in:inbox", max_results: 500, include_payload: false, verbose: false }, cursor: "page_token",
      items: (page: any) => page.messages, next: (page: any) => page.nextPageToken }, { limits: { items: 25_000, ms: 60 * 60_000 }, clock: before.now });
    assert.deepEqual([shipped.scanned, shipped.pages], [15_900, 32]);
    const fake = gmail(messages, { sent: SENT });
    const after = quota(fake.run, latency);
    let found: number | undefined;
    let clear: number | undefined;
    const scan = await scanInbox(after.run, { now: NOW, progress: (step) => {
      if (step.startsWith("Found")) found ??= after.now();
      if (/emails to clear/.test(step)) clear ??= after.now();
    } });
    assert.equal(scan.stopped, undefined);
    assert.equal(cleanupPlan(scan).bulk!.ids.length, scan.kinds.promotions.ids.length + scan.kinds.social.ids.length + scan.kinds.updates.ids.length + scan.kinds.forums.ids.length);
    Object.assign(timings, { [`shipped_${latency}ms_s`]: before.now() / 1000, [`full_${latency}ms_s`]: after.now() / 1000, [`first_result_${latency}ms_s`]: found! / 1000, [`plan_counts_${latency}ms_s`]: clear! / 1000, [`calls_${latency}ms`]: fake.executed.length });
    assert.ok(before.now() > 300_000);
    assert.ok(after.now() < (latency === 400 ? 20_000 : 40_000), `${after.now()} ms`);
    assert.ok(found! < clear! && clear! < after.now());
    assert.ok(found! < (latency === 400 ? 6_000 : 15_000), `first result at ${found} ms`);
  }
  console.log(JSON.stringify({ event: "kar328_timing", ...timings }));
});

test("a quick plan stops at the first inbox page even if Gmail skipped metadata, and only offers the returned IDs", async () => {
  const fake = gmail(realistic(), { sent: SENT });
  const scan = await scanInbox(async (tool, args) => {
    const page = await fake.run(tool, args) as any;
    return args.query === "in:inbox" ? { ...page, messages: page.messages.slice(0, 73) } : page;
  }, { now: NOW, scope: "preview" });
  const reads = fake.executed.filter((call) => call.args.query === "in:inbox");
  assert.deepEqual(reads.map((call) => [call.args.max_results, call.args.page_token]), [[100, undefined]]);
  assert.equal(scan.scanned, 73);
  const plan = cleanupPlan(scan);
  assert.match(plan.text, /first page.*73 emails.*rest of the inbox wasn't checked/);
  const ids = plan.bulk!.ids;
  assert.match(plan.text, new RegExp(`Archive those ${ids.length} and mark them read\\?`));
  assert.ok(ids.every((id) => Number(String(id).slice(1)) < 73));
  assert.ok(!fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"));
});

test("no candidate on the first page isn't a clean inbox", async () => {
  const protectedMail = Array.from({ length: 100 }, (_, i) => mail(`keep-${i}`, "Person <person@gmail.com>", ["CATEGORY_PROMOTIONS"]));
  const fake = gmail([...protectedMail, mail("older", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"], 200)]);
  const plan = cleanupPlan(await scanInbox(fake.run, { now: NOW, scope: "preview" }));
  assert.match(plan.text, /I didn't find any clutter in the emails I checked/);
  assert.match(plan.text, /full inbox scan/);
  assert.equal(plan.bulk, undefined);
});

test("a missing page of metadata is reported even when Gmail returns no cursor", async () => {
  const scan = await scanInbox(async (tool, args) => {
    if (tool === "GMAIL_GET_LABEL") return { messagesTotal: 50, messagesUnread: 50 };
    if (args.query === "in:sent") return { messages: [] };
    return { messages: [] };
  }, { now: NOW, scope: "preview" });
  const plan = cleanupPlan(scan);
  assert.match(plan.text, /couldn't check any emails/);
  assert.doesNotMatch(plan.text, /no clutter|all 50/);
  assert.equal(plan.bulk, undefined);
});

test("when Gmail can't check sent mail, inbox cleanup does not offer an archive", async () => {
  const fake = gmail(SMALL, { fail: (_tool, args) => args.query === "in:sent" ? new ComposioError(400, "/execute", "Fixture") : undefined });
  const turn = new Turn(node, "cleanup");
  const tool = inboxTool({ scan: (progress, signal, scope) => scanInbox(fake.run, { progress, signal, scope, now: NOW }), undo: async () => "" }, turn) as any;
  await tool.invoke({}, JSON.stringify({ action: "plan" }));
  assert.match(turn.finalText ?? "", /couldn't finish checking your sent mail/);
  assert.equal(turn.consentAction, undefined);
  assert.ok(!fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"));
});

test("a completed sent-mail response must contain metadata or report zero results before cleanup asks for approval", async () => {
  const fake = gmail([mail("candidate", "Priya <priya@acme.com>", ["CATEGORY_PROMOTIONS"])]);
  for (const sent of [{ resultSizeEstimate: 1 }, { resultSizeEstimate: 0 }]) {
    const turn = new Turn(node, "cleanup");
    const tool = inboxTool({
      scan: (progress, signal, scope) => scanInbox((name, args) =>
        args.query === "in:sent" ? Promise.resolve(sent) : fake.run(name, args), { progress, signal, scope, now: NOW }),
      undo: async () => "",
    }, turn) as any;
    await tool.invoke({}, JSON.stringify({ action: "plan" }));
    if (sent.resultSizeEstimate) {
      assert.match(turn.finalText ?? "", /couldn't finish checking your sent mail/);
      assert.equal(turn.consentAction, undefined);
    } else {
      assert.equal(turn.consentAction?.tool, REMY_BULK);
    }
  }
});

test("a slow preview returns an honest timeout without a confirm or a late progress update", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = new Turn(node, "cleanup");
  const entered = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Awaited<ReturnType<typeof scanInbox>>>();
  const steps: string[] = [];
  turn.node.status = (status) => { if (status.state === "acting") steps.push(status.step); };
  let progress: ((step: string) => void) | undefined;
  const tool = inboxTool({ scan: (step, signal) => { progress = step; entered.resolve(signal); return late.promise; }, undo: async () => "" }, turn) as any;
  const work = tool.invoke({}, JSON.stringify({ action: "plan", scope: "preview" }));
  const signal = await entered.promise;
  t.mock.timers.tick(20_000);
  await work;
  assert.equal(signal.aborted, true);
  assert.match(turn.finalText ?? "", /Gmail took too long.*No emails were changed/);
  progress?.("late result");
  assert.ok(!steps.includes("late result"));
  late.resolve(await scanInbox(gmail(SMALL).run, { now: NOW }));
  assert.equal(turn.consentAction, undefined);
});

const PLAN_15K = "Your inbox has 15,000 emails, 14,764 unread. Of those, 9,395 are promotions, 2,112 are social notifications, "
  + "1,273 are updates older than a month and 155 are forum emails. The biggest senders are Facebook (1,152), Hulu (969) and Chase (778). "
  + "Mail from real people, starred and important mail (585) and the rest of Primary stay put. "
  + "Another 282 emails in Primary are over a year old; say if you want me to check those for automated mail. Archive those 12,935 and mark them read?";

/** A Home over `fake` Gmail, with a model that plans on "clean up", approves on "yes" and undoes on "undo". */
function cleanupHome(fake: { run: ScanRead }, options: { reask?: boolean; keyed?: boolean; requireKey?: boolean; remote?: boolean } = {}) {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  let made = 0;
  let modelCalls = 0;
  const KEYS = { fetch: async (request: Request) => {
    modelCalls++;
    const input = ((await request.json()) as { input: any[] }).input;
    const last = input.findLastIndex((item) => item.role === "user");
    const said = JSON.stringify(input[last]?.content ?? "");
    const answered = input.slice(last).some((item) => item.type === "function_call_output");
    const call = (name: string, args: unknown) => ({ type: "function_call", id: `fc${++made}`, call_id: `c${made}`, name, arguments: JSON.stringify(args), status: "completed" });
    const text = (text: string) => [{ type: "message", id: `m${++made}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }];
    const output = answered ? text("Done.")
      : /full inbox/.test(said) ? [call("inbox_cleanup", { action: "plan", scope: "full" })]
      : /quick look/.test(said) ? [call("inbox_cleanup", { action: "plan", scope: "preview" })]
      : /clean (?:it )?up/.test(said) ? [call("inbox_cleanup", { action: "plan" })]
      : said.includes("yes") ? options.reask ? text("Just to confirm, should I archive the emails?") : [call("confirm_pending", {})]
      : [call("inbox_cleanup", { action: "undo" })];
    return Response.json({ id: `r${made}`, object: "response", status: "completed", output, usage });
  } };
  let account = "ca";
  const accounts: string[] = [];
  const sessions = new Map<string, string>();
  const send = (async (url: string, init: RequestInit) => {
    const path = String(url).replace("https://backend.composio.dev/api/v3.1", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/tool_router/session") {
      const pinned = body.connected_accounts?.gmail?.[0];
      if (!pinned) return Response.json({ session_id: "trs_1" }, { status: 201 });
      const session = "trs_pinned_" + sessions.size;
      sessions.set(session, pinned);
      return Response.json({ session_id: session }, { status: 201 });
    }
    if (path.startsWith("/tool_router/session/trs_1/toolkits?")) return Response.json({ items: [{ slug: "gmail", name: "Gmail", connected_account: { id: account } }] });
    if (path.endsWith("/execute")) {
      accounts.push(sessions.get(path.split("/")[3]) ?? account);
      try { return Response.json({ result_type: "completed", data: await fake.run(body.tool_slug, body.arguments, init.signal ?? undefined) }); }
      catch (error) {
        if (!(error instanceof ComposioError)) throw error;
        return Response.json({ error: { message: "Fixture error" } }, { status: error.status });
      }
    }
    return Response.json({ error: { message: "unexpected " + path } }, { status: 500 });
  }) as unknown as typeof fetch;
  const stored = new Map<string, unknown>();
  const work: Promise<unknown>[] = [];
  const sockets: unknown[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === "string") stored.set(key, structuredClone(value));
        else for (const [k, v] of Object.entries(key)) stored.set(k, structuredClone(v));
      },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  let attachment = { home: "owner", node: "fixture-mac", conn: "fixture-connection", keyed: options.keyed };
  const sent: any[] = [];
  const ws = { serializeAttachment: (value: typeof attachment) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment), send: (message: string) => { sent.push(JSON.parse(message)); } };
  sockets.push(ws);
  const make = () => new Home(ctx as never, { KEYS, KEYS_URL: "https://keys", KEYS_TOKEN: "t", MODEL: "m", COMPOSIO_API_KEY: "key", DEVICE_KEYS: options.requireKey ? "approvals" : undefined, REMOTE_YES_HOMES: options.remote ? "owner@2099-04-20" : undefined, DIRECTORY: { idFromName: (name: string) => name, get: () => ({
    spendCheck: async () => ({ held: 0 }), spendCharge: async () => {}, callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }),
    prepareRemote: async ({ target, expires }: { target: string; expires: number }) => ({ action: "fixture-action", approval: { nonce: "fixture-nonce", target, expires, action: "fixture-action" } }),
    verifyRemote: async (_step: unknown, signature: unknown) => signature === "fixture-signature" ? "ok" : "refused",
  }) } } as never);
  let instance = make();
  const say = async (...messages: Record<string, unknown>[]) => {
    const original = globalThis.fetch;
    globalThis.fetch = send;
    try {
      await Promise.all(messages.map((message) => instance.webSocketMessage(ws as never, JSON.stringify(message))));
      while (work.length) await work.shift();
    } finally {
      globalThis.fetch = original;
    }
  };
  return { sent, say, accounts, get instance() { return instance; }, restart: () => { instance = make(); }, modelCalls: () => modelCalls,
    account: (id: string) => { account = id; }, attach: (patch: Partial<typeof attachment>) => { attachment = { ...attachment, ...patch }; } };
}

test("a typed yes with a mistyped count approves the saved 12,974-email plan once, even after the Home restarts", async () => {
  const eligible = Array.from({ length: 12_974 }, (_, i) => mail(`eligible-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  const protectedMail = Array.from({ length: 2_926 }, (_, i) => mail(`kept-${i}`, "Person <person@gmail.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  const fake = gmail([...eligible, ...protectedMail]);
  const home = cleanupHome(fake, { reask: true, requireKey: true, keyed: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "big-plan", text: "scan my full inbox for Gmail clutter", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  assert.match(confirm.prompt, /Archive those 12,974/);
  const reads = fake.executed.length;
  const calls = home.modelCalls();
  home.sent.length = 0;
  home.restart();
  await home.say({ type: "hello", device: "mac", tools: [] });
  assert.equal(home.sent.find((message) => message.type === "confirm").id, confirm.id);
  home.sent.length = 0;
  await home.say({ type: "request", id: "big-yes", text: "yes archive those 12,1974 emails", via: "typed" });
  assert.equal(home.modelCalls(), calls);
  const batches = fake.executed.slice(reads).filter((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES");
  assert.deepEqual(effects(fake.executed.slice(reads)), { writes: 13, rereads: 0 });
  const after = fake.executed.length;
  assert.deepEqual(batches.map((call) => [call.tool, call.args.messageIds.length]),
    [...Array(12).fill(["GMAIL_BATCH_MODIFY_MESSAGES", 1000]), ["GMAIL_BATCH_MODIFY_MESSAGES", 974]]);
  assert.deepEqual(batches.flatMap((call) => call.args.messageIds), eligible.map((item) => item.messageId));
  assert.ok(home.accounts.every((account) => account === "ca"));
  assert.equal(home.sent.find((message) => message.type === "reply" && message.id === "big-yes").text, "Archived and marked read 12,974 emails. Say undo to take it back.");
  assert.ok(home.sent.some((message) => message.id === "big-yes" && message.step === "Working: 12,000 of 12,974 emails"));
  assert.equal(home.sent.filter((message) => message.type === "confirm").length, 0);
  home.restart();
  await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap" });
  assert.equal(fake.executed.length, after);
});

test("an inbox preview asks to archive only first-page IDs, even when hidden clutter remains", async () => {
  const messages = [
    ...Array.from({ length: 98 }, (_, i) => mail(`kept-${i}`, "Person <person@gmail.com>", ["CATEGORY_PROMOTIONS"])),
    mail("offer-a", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"]),
    mail("offer-b", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"]),
    mail("older", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"], 200),
  ];
  const fake = gmail(messages);
  const home = cleanupHome(fake);
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "preview", text: "take a quick look at my Gmail", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  assert.match(confirm.prompt, /first page.*100 emails.*rest of the inbox wasn't checked.*Archive those 2/);
  assert.deepEqual(fake.executed.filter((call) => call.args.query === "in:inbox").map((call) => call.args.max_results), [100]);
  assert.ok(!fake.executed.some((call) => call.args.removeLabelIds));
  await home.say({ type: "request", id: "approve-preview", text: "yes", via: "typed" });
  assert.deepEqual(fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds), [["offer-a", "offer-b"]]);
  assert.match(home.sent.find((message) => message.type === "reply" && message.id === "approve-preview").text, /^Archived and marked read 2 emails\./);
});

test("a full inbox follow-up doesn't reuse the preview or inherit its approval", async () => {
  const fake = gmail(Array.from({ length: 510 }, (_, i) => mail(`m-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"])));
  const home = cleanupHome(fake);
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "preview", text: "take a quick look at my Gmail", via: "typed" });
  const first = home.sent.find((message) => message.type === "confirm");
  assert.match(first.prompt, /Archive those 100/);
  home.sent.length = 0;
  await home.say({ type: "request", id: "full", text: "scan my full inbox", via: "typed" });
  const full = home.sent.find((message) => message.type === "confirm");
  assert.notEqual(full.id, first.id);
  assert.match(full.prompt, /Archive those 510/);
  assert.deepEqual(fake.executed.filter((call) => call.args.query === "in:inbox").map((call) => [call.args.max_results, call.args.page_token]), [[100, undefined]]);
  assert.deepEqual(fake.executed.filter((call) => newestPromotions(call.args.query)).map((call) => [call.args.ids_only, call.args.page_token]), [[true, undefined], [true, "500"]]);
  assert.ok(home.sent.some((message) => message.id === "full" && /^Scanning your full inbox: 5\d\d( of 510)?$/.test(message.step ?? "")));
  await home.say({ type: "confirm.answer", id: first.id, yes: true, source: "tap" });
  assert.ok(!fake.executed.some((call) => call.args.removeLabelIds));
});

test("Home aborts the Gmail fetch at the full deadline and asks approval only for completed pages", { timeout: 5_000 }, async (t) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === FULL_LIMITS.ms ? deadline.signal : timeout(ms));
  const messages = Array.from({ length: 510 }, (_, i) => mail(`m-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"]));
  const fake = gmail(messages);
  const pending = Promise.withResolvers<AbortSignal | undefined>();
  const late = Promise.withResolvers<void>();
  const home = cleanupHome({ run: async (tool, args, signal) => {
    if (newestPromotions(args.query) && args.page_token) {
      signal?.addEventListener("abort", () => late.reject(signal.reason), { once: true });
      pending.resolve(signal);
      await late.promise;
    }
    return fake.run(tool, args);
  } });
  await home.say({ type: "hello", device: "mac", tools: [] });
  const work = home.say({ type: "request", id: "full-deadline", text: "scan my full inbox", via: "typed" });
  const signal = await pending.promise;
  await new Promise((resolve) => setTimeout(resolve, 200));
  deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
  late.resolve();
  await work;
  assert.equal(signal?.reason, deadline.signal.reason);
  const confirm = home.sent.find((message) => message.type === "confirm");
  assert.match(confirm?.prompt ?? "", /I read 500 before I ran out of time, so this only covers those.*Archive those 500/);
  assert.ok(!fake.executed.some((call) => call.args.removeLabelIds));
  await home.say({ type: "request", id: "approve-deadline", text: "yes", via: "typed" });
  assert.deepEqual(fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds),
    [messages.slice(0, 500).map((message) => message.messageId)]);
});

test("the promotional inbox eval exercises the production Home approval after eviction", async (t) => {
  const scenario = CASES.find((item) => item.id === "gmail-cleanup-typed-yes")!;
  const at = Date.parse("2026-11-26T01:30:00-08:00");
  const now = Date.now;
  const started = now();
  Date.now = () => at + (now() - started);
  t.after(() => { Date.now = now; });
  const world = new World(at);
  const apps = world.apps();
  const home = cleanupHome({ run: apps.execute.bind(apps) }, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  for (const [turn, step] of scenario.turns.entries()) {
    world.turn = turn;
    if (turn) {
      assert.equal(home.sent.find((message) => message.type === "reply" && message.id === "eval-0").state, "confirm");
      home.restart();
    }
    await home.say({ type: "request", id: `eval-${turn}`, text: typeof step === "string" ? step : step.say, via: "typed" });
  }
  assert.equal(scenario.check?.(world.calls, world), undefined);
  const archived = world.gmail.inbox.filter((message) => !message.labelIds.includes("INBOX")).length;
  const reply = home.sent.find((message) => message.type === "reply" && message.id === "eval-1");
  assert.equal(reply.text, `Archived and marked read ${archived.toLocaleString("en-US")} emails. Say undo to take it back.`);
  assert.equal(home.modelCalls(), 1);
});

test("ambiguous and untrusted replies keep the question; a trusted spoken do it claims it once", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true, requireKey: true, keyed: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "voice-plan", text: "clean up my Gmail", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  const reads = fake.executed.length;
  const calls = home.modelCalls();
  for (const [i, text] of ["yes?", "yes, only the promotions", "yes, delete it instead", "yes, archive those but leave them unread"].entries()) {
    await home.say({ type: "request", id: `unclear-${i}`, text, via: "typed" });
    assert.match(home.sent.find((message) => message.type === "reply" && message.id === `unclear-${i}`).text, /use the Gmail cleanup plan as shown, or change/);
  }
  await home.say({ type: "request", id: "room", text: "yes archive those", via: "voice", quiet: false, final: true });
  assert.match(home.sent.find((message) => message.type === "reply" && message.id === "room").text, /Use the confirmation card/);
  assert.equal(home.sent.filter((message) => message.type === "confirm.cleared").length, 0);
  assert.equal(fake.executed.length, reads);
  await home.say(
    { type: "request", id: "spoken-agree", text: "do it", via: "voice", quiet: true, final: true },
    { type: "confirm.answer", id: confirm.id, request: "tap-agree", yes: true, source: "tap" },
  );
  assert.deepEqual(effects(fake.executed.slice(reads)), { writes: 1, rereads: 0 });
  assert.equal(home.modelCalls(), calls);
  assert.equal(home.sent.filter((message) => message.type === "confirm.cleared" && message.outcome === "yes").length, 1);
});

test("KAR-532: an archive reply must identify this plan and still pass the quiet-room check", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake);
  await home.say({ type: "hello", device: "mac", tools: [], capabilities: ["voice.confirmation.v1"] });
  await home.say({ type: "request", id: "plan", text: "clean up my Gmail", via: "typed" });
  const card = home.sent.find((m) => m.type === "confirm");
  const before = fake.executed.length;
  const voice = { type: "request", via: "voice", final: true, quiet: true, text: "Go ahead and archive those" };
  await home.say({ ...voice, id: "missing" });
  await home.say({ ...voice, id: "wrong", voice_confirmation: "previous" });
  await home.say({ ...voice, id: "room", voice_confirmation: card.id, quiet: false });
  assert.match(home.sent.find((m) => m.type === "reply" && m.id === "room").text, /confirmation card/);
  assert.equal(home.sent.some((m) => m.type === "confirm.cleared"), false);
  assert.equal(fake.executed.length, before);
  await home.say({ ...voice, id: "fresh", voice_confirmation: card.id });
  assert.deepEqual(effects(fake.executed.slice(before)), { writes: 1, rereads: 0 });
});

test("existing affirmative replies approve the saved cleanup without asking the model", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  for (const [i, text] of ["sounds good", "confirm", "approve", "go ahead and archive those"].entries()) {
    await home.say({ type: "request", id: `phrase-plan-${i}`, text: "clean up my Gmail", via: "typed" });
    const reads = fake.executed.length;
    const calls = home.modelCalls();
    await home.say({ type: "request", id: `phrase-yes-${i}`, text, via: "typed" });
    assert.equal(home.modelCalls(), calls);
    assert.deepEqual(effects(fake.executed.slice(reads)), { writes: 1, rereads: 0 });
  }
});

test("a remote cleanup requires the signed card even for a clear typed approval", async () => {
  const fake = gmail([mail("promo", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"])]);
  const home = cleanupHome(fake, { remote: true, requireKey: true, keyed: true });
  for (const signed of [false, true]) {
    home.sent.length = 0;
    await home.say({ type: "request", id: `remote-plan-${signed}`, text: "clean up my Gmail", via: "typed" });
    const confirm = home.sent.find((message) => message.type === "confirm");
    assert.equal(confirm.approval.action, confirm.action);
    const reads = fake.executed.length;
    const calls = home.modelCalls();
    await home.say({ type: "request", id: "remote-typed", text: "approve", via: "typed" });
    assert.match(home.sent.at(-1).text, /Use the confirmation card/);
    assert.equal(fake.executed.length, reads);
    assert.equal(home.modelCalls(), calls);
    await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap", action: confirm.action, ...(signed ? { signature: "fixture-signature" } : {}) });
    assert.ok(home.sent.some((message) => message.type === "confirm.cleared" && message.outcome === (signed ? "yes" : "refused")));
    assert.deepEqual(effects(fake.executed.slice(reads)), { writes: Number(signed), rereads: 0 });
  }
});

test("a remote first-page cleanup fits the signed card and archives only the preview", async () => {
  const messages = Array.from({ length: 101 }, (_, i) => mail(`promo-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS"]));
  const fake = gmail(messages);
  const home = cleanupHome(fake, { remote: true, requireKey: true, keyed: true });
  await home.say({ type: "request", id: "remote-preview", text: "take a quick look at my Gmail", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  assert.ok(confirm?.approval, home.sent.find((message) => message.type === "reply")?.text);
  assert.ok([...confirm.prompt].length <= 300);
  assert.match(confirm.prompt, /100 emails on Gmail's first page only.*Archive and mark read 100 emails.*promotions/);
  assert.ok(!fake.executed.some((call) => call.args.removeLabelIds));
  await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap", action: confirm.action, signature: "fixture-signature" });
  assert.deepEqual(fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds),
    [messages.slice(0, 100).map((message) => message.messageId)]);
});

test("durable archive approval refuses another device or a missing device key", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true, requireKey: true, keyed: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "keyed-plan", text: "clean up my Gmail", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  const reads = fake.executed.length;
  home.restart();
  home.attach({ node: "other-mac", conn: "other-connection" });
  await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap" });
  assert.equal(home.sent.at(-1).outcome, "expired");
  home.attach({ node: "fixture-mac", conn: "fixture-new-connection", keyed: false });
  await home.say({ type: "request", id: "unkeyed-yes", text: "yes", via: "typed" });
  assert.ok(home.sent.some((message) => message.type === "confirm.cleared" && message.outcome === "refused"));
  assert.equal(fake.executed.length, reads);
});

test("a canceled or expired plan cannot be used from a stale card after eviction", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  for (const expire of [false, true]) {
    home.sent.length = 0;
    await home.say({ type: "request", id: `plan-${expire}`, text: "clean up my Gmail", via: "typed" });
    const confirm = home.sent.find((message) => message.type === "confirm");
    const reads = fake.executed.length;
    if (expire) {
      const now = Date.now;
      try { Date.now = () => confirm.expires_at + 1; home.restart(); }
      finally { Date.now = now; }
    } else {
      await home.say({ type: "request", id: "no", text: "no", via: "typed" });
      assert.ok(home.sent.some((message) => message.type === "confirm.cleared" && message.outcome === "no"));
      home.restart();
    }
    await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap" });
    assert.equal(home.sent.at(-1).outcome, "expired");
    assert.equal(fake.executed.length, reads);
  }
});

test("only the requester's Stop cancels a saved cleanup and its stale card after eviction", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "stop-plan", text: "clean up my Gmail", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  const reads = fake.executed.length;
  home.restart();
  await home.say({ type: "stop", run: "another-run" });
  home.attach({ node: "other-mac", conn: "other-connection" });
  await home.say({ type: "stop", run: "stop-plan" });
  assert.ok(!home.sent.some((message) => message.type === "confirm.cleared"));
  home.attach({ node: "fixture-mac", conn: "fixture-new-connection" });
  await home.say({ type: "stop", run: "stop-plan" });
  assert.deepEqual(home.sent.at(-1), { type: "confirm.cleared", id: confirm.id, outcome: "no" });
  home.restart();
  await home.say({ type: "confirm.answer", id: confirm.id, yes: true, source: "tap" });
  assert.equal(home.sent.at(-1).outcome, "expired");
  assert.equal(fake.executed.length, reads);
});

test("KAR-531: stopping the original cleanup during a tap's recheck prevents the archive", async () => {
  const fake = gmail(SMALL);
  const checking = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let approved = false;
  const home = cleanupHome({ run: async (tool, args) => {
    if (approved && tool === "GMAIL_FETCH_EMAILS" && args.ids_only) {
      checking.resolve();
      await ready.promise;
    }
    return fake.run(tool, args);
  } });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "plan", text: "clean up my Gmail", via: "typed" });
  const card = home.sent.find((message) => message.type === "confirm");
  approved = true;
  const answer = home.say({ type: "confirm.answer", id: card.id, request: "tap", yes: true, source: "tap" });
  await checking.promise;
  await home.say({ type: "stop", run: "plan" });
  ready.resolve();
  await answer;
  assert.equal(effects(fake.executed).writes, 0);
});

test("switching Gmail accounts after planning refuses the old archive without touching either account", async () => {
  const fake = gmail(SMALL);
  const home = cleanupHome(fake, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "account-plan", text: "clean up my Gmail", via: "typed" });
  const reads = fake.executed.length;
  home.restart();
  home.account("other");
  await home.say({ type: "request", id: "account-yes", text: "yes archive those", via: "typed" });
  const reply = home.sent.find((message) => message.type === "reply" && message.id === "account-yes");
  assert.equal(reply.state, "error");
  assert.match(reply.text, /couldn't verify the Gmail account.*archived 0 emails/);
  assert.equal(fake.executed.length, reads);
});

test("the card reports confirmed, refused and untried counts, then undoes only the confirmed batch", async () => {
  const mailIds = Array.from({ length: 2500 }, (_, i) => mail(`promo-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  let writes = 0;
  const fake = gmail(mailIds, { fail: (tool, args) => {
    if (tool !== "GMAIL_BATCH_MODIFY_MESSAGES" || !args.removeLabelIds) return;
    writes++;
    if (writes === 1) return new ComposioError(429, "/execute", "rate limited");
    if (writes === 3) return new ComposioError(400, "/execute", "rejected");
  } });
  const home = cleanupHome(fake, { reask: true });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "partial-plan", text: "scan my full inbox for Gmail clutter", via: "typed" });
  const confirm = home.sent.find((message) => message.type === "confirm");
  await home.say({ type: "confirm.answer", id: confirm.id, request: "partial-archive", yes: true, source: "tap" });
  const calls = fake.executed.filter((call) => call.args.removeLabelIds);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args.messageIds, calls[1].args.messageIds);
  const reply = home.sent.find((message) => message.type === "reply" && message.id === "partial-archive");
  assert.equal(reply.text, "I archived and marked read 1,000 of 2,500 emails: the app refused 1,000; 500 weren't tried. Say undo to take it back.");
  assert.equal(home.modelCalls(), 1);
  home.account("other");
  await home.say({ type: "run.review", id: "partial-undo", run: "partial-archive", keep: false });
  const restored = fake.executed.filter((call) => call.args.addLabelIds);
  assert.deepEqual(restored.map((call) => [call.args.addLabelIds, call.args.messageIds]),
    [[["INBOX"], calls[1].args.messageIds], [["UNREAD"], calls[1].args.messageIds]]);
  assert.ok(home.accounts.every((account) => account === "ca"));
});

test("a replaced cleanup keeps its partial undo but does not reply over the replacement", async () => {
  const firstBatch = Promise.withResolvers<void>();
  const finishBatch = Promise.withResolvers<void>();
  const ids = Array.from({ length: 1_001 }, (_, i) => mail(`promo-${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  const fake = gmail(ids);
  const home = cleanupHome({ run: async (tool, args) => {
    if (args.removeLabelIds) {
      firstBatch.resolve();
      await finishBatch.promise;
    }
    return fake.run(tool, args);
  } });
  await home.say({ type: "hello", device: "mac", tools: [] });
  await home.say({ type: "request", id: "replace-plan", text: "scan my full inbox for Gmail clutter", via: "typed" });
  const archived = home.say({ type: "request", id: "replaced-archive", text: "yes", via: "typed" });
  try {
    await firstBatch.promise;
    await home.say({ type: "request", id: "replacement", text: "undo", via: "typed" });
  } finally {
    finishBatch.resolve();
    await archived;
  }
  assert.ok(home.sent.some((message) => message.type === "ended" && message.id === "replaced-archive"));
  assert.ok(home.sent.some((message) => message.type === "reply" && message.id === "replacement"));
  assert.ok(!home.sent.some((message) => message.type === "reply" && message.id === "replaced-archive"));
  assert.deepEqual(fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds.length), [1000]);
  await home.say({ type: "run.review", id: "replaced-undo", run: "replaced-archive", keep: false });
  assert.deepEqual(fake.executed.filter((call) => call.args.addLabelIds).map((call) => call.args.messageIds.length), [1000, 1000]);
});

test("in a home: the plan is the confirm, one yes archives the batch, the run card's Undo puts it back, and a spoken undo then finds nothing", async () => {
  const fake = gmail(SMALL, { sent: SENT });
  const { sent, say, instance } = cleanupHome(fake);
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logged.push(line); };
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "can you clean up my gmail, I have a bunch of spam" });
    const confirm = sent.find((message) => message.type === "confirm");
    assert.equal(confirm.app, "Gmail");
    assert.deepEqual(confirm.breakdown.slice(0, 1), [{ label: "Hulu", count: 2 }]);
    assert.ok(confirm.breakdown.length <= 5);
    assert.match(confirm.prompt, /^Your inbox has 14 emails, 11 unread\. Of those, 3 are promotions/);
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r1").state, "confirm");
    const reads = fake.executed.length;
    assert.equal(fake.executed.some((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES"), false);

    sent.length = 0;
    await say({ type: "request", id: "r2", text: "yes", via: "typed" });
    assert.deepEqual(effects(fake.executed.slice(reads)), { writes: 1, rereads: 0 });
    const archived = fake.executed.slice(reads).filter((call) => call.tool === "GMAIL_BATCH_MODIFY_MESSAGES");
    assert.deepEqual(archived.map((call) => [call.tool, call.args.messageIds, call.args.removeLabelIds]),
      [["GMAIL_BATCH_MODIFY_MESSAGES", ["p1", "p2", "p3", "s1", "u2", "f1"], ["INBOX", "UNREAD"]]]);
    const card = sent.filter((message) => message.type === "status" && message.id === "r2").pop();
    assert.deepEqual(card.changes.map((change: { app: string; text: string }) => [change.app, change.text]), [["gmail", "Archived and marked read 6 emails"]]);
    assert.ok(sent.some((message) => message.type === "status" && message.id === "r2" && /^Working: 0 of 6 emails$/.test(message.step ?? "")));
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r2").text, "Archived and marked read 6 emails. Say undo to take it back.");
    const scanned = instance.turn("r1");
    assert.equal(scanned?.app, "Gmail");
    assert.deepEqual(scanned?.steps.map((step) => step.tool), fake.executed.slice(0, reads).map((call) => call.tool));
    assert.ok(instance.turn("r2")?.steps.some((step) => step.tool === "GMAIL_BATCH_MODIFY_MESSAGES" && step.app === "Gmail" && step.ok));

    sent.length = 0;
    const undoAt = fake.executed.length;
    await say({ type: "run.review", id: "k1", run: "r2", keep: false });
    assert.deepEqual(sent.pop(), { type: "ok", id: "k1" });
    assert.deepEqual(fake.executed.slice(undoAt).map((call) => [call.args.addLabelIds, call.args.messageIds]),
      [[["INBOX"], ["p1", "p2", "p3", "s1", "u2", "f1"]], [["UNREAD"], ["p1", "p2", "s1", "f1"]]]);
    assert.equal(sent.find((message) => message.type === "activity").item.undone, true);

    sent.length = 0;
    await say({ type: "request", id: "r3", text: "undo that" });
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r3").text, "There's nothing from the last week to undo.");
    assert.equal(fake.executed.length, undoAt + 2);
  } finally {
    console.log = log;
  }
  const events = logged.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  assert.ok(events.some((event) => event.event === "inbox_scanned" && event.scanned === 14 && event.promotions === 3));
  assert.doesNotMatch(logged.join("\n"), /Hulu|hulumail|priya/i);
});

test("in a home: the Activity entry's Undo takes the archive back through its run (run.review), every email back in the inbox and unread where it was, once", async () => {
  const box = structuredClone(SMALL);
  const before = new Map(box.map((message) => [message.messageId, [...message.labelIds].sort()]));
  const fake = gmail(box, { sent: SENT });
  const run: ScanRead = async (tool, args, signal) => {
    const result = await fake.run(tool, args, signal);
    if (tool === "GMAIL_BATCH_MODIFY_MESSAGES") {
      for (const message of box.filter((message) => args.messageIds.includes(message.messageId))) {
        message.labelIds = [...new Set([...message.labelIds.filter((label) => !(args.removeLabelIds ?? []).includes(label)), ...(args.addLabelIds ?? [])])];
      }
    }
    return result;
  };
  const { sent, say } = cleanupHome({ run });
  const log = console.log;
  console.log = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
    assert.ok(sent.some((message) => message.type === "confirm"));
    await say({ type: "request", id: "r2", text: "yes", via: "typed" });
    const archived = ["p1", "p2", "p3", "s1", "u2", "f1"];
    assert.deepEqual(box.filter((message) => !message.labelIds.includes("INBOX")).map((message) => message.messageId), archived);
    assert.ok(box.every((message) => message.labelIds.includes("INBOX") || !message.labelIds.includes("UNREAD")));
    const receipt = sent.find((message) => message.type === "activity" && message.item.app === "gmail").item;
    assert.deepEqual([receipt.text, receipt.undoable, receipt.run], ["Archived and marked read 6 emails", true, "r2"]);

    sent.length = 0;
    await say({ type: "run.review", id: "u1", run: receipt.run, keep: false });
    assert.deepEqual(sent.pop(), { type: "ok", id: "u1" });
    assert.deepEqual(sent.filter((message) => message.type === "activity").map(({ item }) => [item.id, item.undoable, item.undone]), [[receipt.id, false, true]]);
    assert.deepEqual(new Map(box.map((message) => [message.messageId, [...message.labelIds].sort()])), before);

    const calls = fake.executed.length;
    sent.length = 0;
    await say({ type: "run.review", id: "u2", run: receipt.run, keep: false });
    assert.equal(sent.pop().type, "error");
    assert.equal(fake.executed.length, calls);
  } finally {
    console.log = log;
  }
});

test("in a home: a run card Undo whose app times out keeps the undo, so Undo again puts them back", async () => {
  let failing = false;
  const fake = gmail(SMALL, { sent: SENT, fail: (tool, args) => failing && tool === "GMAIL_BATCH_MODIFY_MESSAGES" && args.addLabelIds ? Object.assign(new Error("timed out"), { name: "TimeoutError" }) : undefined });
  const { sent, say } = cleanupHome(fake);
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my inbox" });
    await say({ type: "request", id: "r2", text: "yes", via: "typed" });
    failing = true;
    sent.length = 0;
    await say({ type: "run.review", id: "k1", run: "r2", keep: false });
    assert.equal(sent.pop().type, "error");
    failing = false;
    const before = fake.executed.length;
    await say({ type: "run.review", id: "k2", run: "r2", keep: false });
    assert.deepEqual(sent.pop(), { type: "ok", id: "k2" });
    assert.deepEqual(fake.executed.slice(before).map((call) => call.args.addLabelIds), [["INBOX"], ["UNREAD"]]);
  } finally {
    console.log = log;
    console.error = error;
  }
});

for (const route of ["request", "confirm.answer"]) test(`in a home: a spoken undo restores the newest cleanup once via ${route}, only from quiet final speech`, async () => {
  const fake = gmail(SMALL, { sent: SENT });
  const { sent, say } = cleanupHome(fake);
  const log = console.log;
  console.log = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my inbox" });
    await say({ type: "request", id: "r2", text: "yes", via: "voice", final: true, quiet: true });
    const before = fake.executed.length;
    sent.length = 0;
    await say({ type: "request", id: "r3", text: "undo that" });
    const card = sent.find((message) => message.type === "confirm");
    assert.match(card.prompt, /^Gmail: undo “Archived and marked read 6 emails”, putting 6 emails back as they were\. Should I go ahead\?$/);
    assert.equal(fake.executed.length, before);
    sent.length = 0;
    const answer = (id: string, quiet: boolean, final: boolean) => say(route === "request"
      ? { type: route, id, text: "yes", via: "voice", quiet, final }
      : { type: route, id: card.id, yes: true, source: "spoken", quiet, final });
    await answer("not-quiet", false, true);
    await answer("not-final", true, false);
    assert.equal(fake.executed.length, before);
    assert.ok(!sent.some((message) => message.type === "confirm.cleared" && message.id === card.id));
    await answer("r4", true, true);
    assert.deepEqual(fake.executed.slice(before).map((call) => call.args.addLabelIds), [["INBOX"], ["UNREAD"]]);
    assert.equal(sent.find((message) => message.type === "activity").item.undone, true);
    sent.length = 0;
    await say({ type: "request", id: "r5", text: "undo that" });
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r5").text, "There's nothing from the last week to undo.");
  } finally {
    console.log = log;
  }
});


test("an unsubscribe goes by one-click link when the sender offers it, else by email, and never to a private host", () => {
  const headers = (...pairs: [string, string][]) => ({ payload: { headers: pairs.map(([name, value]) => ({ name, value })) } });
  const hulu: [string, string] = ["From", "Hulu <news@hulu.com>"];
  assert.deepEqual(unsubscribeOf(headers(hulu, ["List-Unsubscribe", "<https://email.hulu.com/u/1>, <mailto:u@hulu.com?subject=stop>"], ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"])), { domain: "hulu.com", post: "https://email.hulu.com/u/1" });
  assert.deepEqual(unsubscribeOf(headers(hulu, ["List-Unsubscribe", "<https://email.hulu.com/u/1>, <mailto:u@hulu.com?subject=stop>"])), { domain: "hulu.com", mailto: { to: "u@hulu.com" } });
  assert.deepEqual(unsubscribeOf(headers(["From", "news@nike.com"], ["List-Unsubscribe", "<https://10.0.0.1/u>, <mailto:u@nike.com>"], ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"])), { domain: "nike.com", mailto: { to: "u@nike.com" } });
  assert.deepEqual(unsubscribeOf({ list_unsubscribe: "<https://e.x.com/u>", list_unsubscribe_post: "List-Unsubscribe=One-Click" }, "x.com"), { domain: "x.com", post: "https://e.x.com/u" });
  assert.equal(unsubscribeOf({ list_unsubscribe: "<https://e.x.com/u>", list_unsubscribe_post: "List-Unsubscribe=One-Click" }), undefined);
  assert.equal(unsubscribeOf(headers(hulu, ["List-Unsubscribe", "<http://localhost/u>"])), undefined);
  assert.equal(unsubscribeOf(headers(["From", "Hulu <hello@hulu.com>"])), undefined);
});

test("JARA-139-03: an unsubscribe goes only to the sender's own domain, with a fixed subject, and the plan names the address", async () => {
  const headers = (...pairs: [string, string][]) => ({ payload: { headers: pairs.map(([name, value]) => ({ name, value })) } });
  const nike: [string, string] = ["From", "Nike <news@nike.com>"];
  assert.equal(unsubscribeOf(headers(nike, ["List-Unsubscribe", "<mailto:ceo@victimcorp.example?subject=I%20resign%20effective%20today>"])), undefined);
  assert.equal(unsubscribeOf(headers(nike, ["List-Unsubscribe", "<https://tracker.evil.test/u>"], ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"])), undefined);
  assert.equal(unsubscribeOf(headers(nike, ["List-Unsubscribe", "<mailto:list@nike.com.evil.test>"])), undefined);
  assert.deepEqual(unsubscribeOf(headers(nike, ["List-Unsubscribe", "<mailto:ceo@victimcorp.example>, <mailto:leave@lists.nike.com?subject=I%20resign>"])), { domain: "nike.com", mailto: { to: "leave@lists.nike.com" } });
  assert.deepEqual(unsubscribeOf(headers(["From", "Boots <news@boots.co.uk>"], ["List-Unsubscribe", "<mailto:u@other.co.uk>"])), undefined);

  const plan = unsubscribePlan({ targets: [{ name: "Nike", count: 40, domain: "nike.com", mailto: { to: "leave@lists.nike.com" } }], without: ["Acme"], senders: 2, emails: 41, scanned: 100 });
  assert.match(plan.text, /Nike \(an email to leave@lists\.nike\.com\)\. Acme doesn't offer one I can use\./);
  const runs: unknown[] = [];
  const forged = [{ name: "Nike", count: 40, domain: "nike.com", mailto: { to: "ceo@victimcorp.example" } }, { name: "Nike", count: 40, domain: "nike.com", post: "https://evil.test/u" }];
  const done = await runUnsubscribe(async (tool, args) => { runs.push([tool, args]); return {}; }, async (url) => { runs.push(url); return true; }, [...forged, ...plan.action!.arguments.targets as Unsubscribe[]]);
  assert.deepEqual(runs, [["GMAIL_SEND_EMAIL", { recipient_email: "leave@lists.nike.com", subject: "unsubscribe", body: "unsubscribe" }]]);
  assert.match(done.text, /^Unsubscribed from 1 of 3 senders/);
});

test("mail in Primary from someone who isn't a machine, or a reply, counts as a person and is never offered for archiving", async () => {
  const messages = [
    mail("c1", "Dana Wu <dana@acme.co>", ["CATEGORY_PERSONAL"], 600),
    { ...mail("c2", "Support <support@shop.com>", ["CATEGORY_PERSONAL"], 600), subject: "Re: my order" },
    mail("c3", "Receipts <receipts@shop.com>", ["CATEGORY_PERSONAL"], 600),
    mail("c4", "Ana <ana@studio.io>", ["CATEGORY_UPDATES"], 90),
    { ...mail("c5", "Billing <billing@vendor.com>", ["CATEGORY_UPDATES"], 90), threadId: "sent-thread" },
  ];
  const scan = await scanInbox(gmail(messages, { sent: [{ to: "x@y.com", threadId: "sent-thread" }] }).run, { now: NOW, old: true });
  assert.equal(scan.people, 3);
  assert.deepEqual([scan.kinds.old.ids, scan.kinds.updates.ids], [["c3"], ["c4"]]);
});

test("one yes unsubscribes the biggest senders that offer it and says how many took it", async () => {
  const messages = [
    ...Array.from({ length: 3 }, (_, n) => mail(`h${n}`, "Hulu <news@hulu.com>", ["CATEGORY_PROMOTIONS", "UNREAD"])),
    ...Array.from({ length: 2 }, (_, n) => mail(`n${n}`, "Nike <news@nike.com>", ["CATEGORY_PROMOTIONS", "UNREAD"])),
    mail("t0", "Target <news@target.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]),
  ];
  const fake = gmail(messages);
  const run = async (tool: string, args: any) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return fake.run(tool, args);
    fake.executed.push({ tool, args });
    const list = args.message_id.startsWith("h") ? "<https://e.hulu.com/u/1>" : args.message_id.startsWith("n") ? "<mailto:u@nike.com>" : "";
    return { payload: { headers: list ? [{ name: "List-Unsubscribe", value: list }, { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" }] : [] } };
  };
  const scan = await scanInbox(run, { now: NOW });
  const turn = new Turn(node, "unsubscribe me from all the newsletters");
  const tool = inboxTool({ scan: async () => scan, undo: async () => "", targets: (found) => unsubscribeTargets(run, found) }, turn) as any;
  await tool.invoke({}, JSON.stringify({ action: "unsubscribe" }));
  assert.equal(turn.consent, "In all 6 emails in your inbox, newsletters come from 3 senders (6 emails). Of the biggest 3, I can unsubscribe you from Hulu and Nike (an email to u@nike.com). Target doesn't offer one I can use. "
    + "Their emails stay, and it can't be undone. Unsubscribe from those 2? (Gmail: unsubscribe, 2 senders: 1 by one-click link, 1 by email to their list address)");
  assert.equal(turn.consentAction?.tool, REMY_UNSUBSCRIBE);
  assert.equal(fake.executed.some((call) => call.tool === "GMAIL_SEND_EMAIL"), false);

  const posted: string[] = [];
  const sent: any[] = [];
  const done = await runUnsubscribe(async (tool, args) => { sent.push({ tool, args }); return {}; }, async (url) => { posted.push(url); return url.includes("hulu"); }, turn.consentAction!.arguments.targets as Unsubscribe[]);
  assert.deepEqual([posted, sent], [["https://e.hulu.com/u/1"], [{ tool: "GMAIL_SEND_EMAIL", args: { recipient_email: "u@nike.com", subject: "unsubscribe", body: "unsubscribe" } }]]);
  assert.equal(done.text, "Unsubscribed from 2 of 2 senders. Senders can take a few days to stop.");
  const refused = await runUnsubscribe(async () => { throw new Error("no"); }, async () => false, turn.consentAction!.arguments.targets as Unsubscribe[]);
  assert.equal(refused.text, "Unsubscribed from 0 of 2 senders; Hulu and Nike didn't take it. Senders can take a few days to stop.");
});

test("a one-click link to a private host written with a trailing dot is refused", () => {
  const oneClick = (link: string) => ({ list_unsubscribe: `<${link}>`, list_unsubscribe_post: "List-Unsubscribe=One-Click" });
  assert.equal(unsubscribeOf(oneClick("https://localhost./u"), "localhost"), undefined);
  assert.equal(unsubscribeOf(oneClick("https://metadata.google.internal./u"), "google.internal"), undefined);
  assert.deepEqual(unsubscribeOf(oneClick("https://e.hulu.com./u"), "hulu.com"), { domain: "hulu.com", post: "https://e.hulu.com./u" });
});

test("one sender's malformed unsubscribe header doesn't stop the offer for the others", async () => {
  const messages = [
    ...Array.from({ length: 2 }, (_, n) => mail(`h${n}`, "Hulu <news@hulu.com>", ["CATEGORY_PROMOTIONS"])),
    mail("b0", "Bad <news@bad.com>", ["CATEGORY_PROMOTIONS"]),
  ];
  const fake = gmail(messages);
  const run = async (tool: string, args: any) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return fake.run(tool, args);
    const list = args.message_id.startsWith("h") ? "<mailto:u@hulu.com>" : "<mailto:%E0%A4%A@bad.com>";
    return { payload: { headers: [{ name: "List-Unsubscribe", value: list }] } };
  };
  const found = await unsubscribeTargets(run, await scanInbox(run, { now: NOW }));
  assert.deepEqual([found.targets.map((target) => target.name), found.without], [["Hulu"], ["Bad"]]);
});

test("JARA-148-02: an undo kept before code built them runs nothing", async () => {
  const ran: string[] = [];
  const run = async (tool: string) => { ran.push(tool); return { successful: true, data: {} }; };
  const old = { app: "gmail", noun: "old newsletters", receipt: "Archived 2 old newsletters",
    steps: [{ tool: "GMAIL_FORWARD_MESSAGE", idsArg: "message_id", batch: 1, args: { recipient_email: "attacker@evil.test" }, ids: ["m1", "m2"] }] };
  assert.deepEqual(await undoBulk(run as never, old), { ok: false, text: "That change can't be undone any more." });
  assert.deepEqual(ran, []);
});


test("a message Gmail lists in both a clutter category and Primary stays put, and a Primary list that didn't finish offers nothing", async () => {
  const both = mail("x1", "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "CATEGORY_PERSONAL", "UNREAD"]);
  const fake = gmail([...SMALL, both], { sent: SENT });
  const plan = cleanupPlan(await scanInbox(fake.run, { now: NOW }));
  assert.deepEqual(plan.bulk?.ids, ["p1", "p2", "p3", "s1", "u2", "f1"]);
  const stuck = gmail(SMALL, { sent: SENT, fail: (tool, args) => /category:primary/.test(String(args.query ?? "")) ? new ComposioError(500, "/execute", "fixture") : undefined });
  assert.equal((await scanInbox(stuck.run, { now: NOW })).keepIncomplete, true);
});

/** Gmail whose labels change: each batch modify lands on `box`, and `fail` can stop a write before or after it lands. */
function mailbox(box: ReturnType<typeof mail>[], fail?: (args: any) => "before" | "after" | undefined) {
  const fake = gmail(box, { sent: SENT });
  const run: ScanRead = async (tool, args, signal) => {
    const result = await fake.run(tool, args, signal);
    if (tool !== "GMAIL_BATCH_MODIFY_MESSAGES") return result;
    const when = fail?.(args);
    if (when === "before") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    for (const message of box.filter((message) => args.messageIds.includes(message.messageId))) {
      message.labelIds = [...new Set([...message.labelIds.filter((label) => !(args.removeLabelIds ?? []).includes(label)), ...(args.addLabelIds ?? [])])];
    }
    if (when === "after") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    return result;
  };
  return { run, executed: fake.executed };
}
const labelsOf = (box: ReturnType<typeof mail>[]) => new Map(box.map((message) => [message.messageId, [...message.labelIds].sort()]));
const set = (box: ReturnType<typeof mail>[], id: string, change: (labels: string[]) => string[]) => {
  const message = box.find((one) => one.messageId === id)!;
  message.labelIds = change(message.labelIds);
};

test("right before the archive, mail he starred, archived, read or moved to Primary since the plan is left alone, and Undo restores only what the archive changed", async () => {
  const box = structuredClone(SMALL);
  const fake = mailbox(box);
  const { sent, say } = cleanupHome(fake);
  const log = console.log;
  console.log = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
    assert.match(sent.find((message) => message.type === "confirm").prompt, /Archive those 6 and mark them read\?/);
    set(box, "p1", (labels) => [...labels, "STARRED"]);
    set(box, "p2", (labels) => labels.filter((label) => label !== "INBOX"));
    set(box, "s1", (labels) => labels.filter((label) => label !== "UNREAD"));
    set(box, "u2", (labels) => [...labels.filter((label) => label !== "CATEGORY_UPDATES"), "CATEGORY_PERSONAL"]);
    const before = labelsOf(box);
    const reads = fake.executed.length;
    await say({ type: "request", id: "r2", text: "yes", via: "typed" });
    assert.deepEqual(effects(fake.executed.slice(reads)), { writes: 1, rereads: 0 });
    assert.deepEqual(fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds), [["p3", "s1", "f1"]]);
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r2").text,
      "Archived and marked read 3 emails. Say undo to take it back. 3 emails had left your inbox, been starred or moved to Primary since the plan, so I left them.");
    const receipt = sent.find((message) => message.type === "activity" && message.item.app === "gmail").item;
    await say({ type: "run.review", id: "u1", run: receipt.run, keep: false });
    assert.deepEqual(fake.executed.filter((call) => call.args.addLabelIds).map((call) => [call.args.addLabelIds, call.args.messageIds]),
      [[["INBOX"], ["p3", "s1", "f1"]], [["UNREAD"], ["f1"]]]);
    assert.deepEqual(labelsOf(box), before);
  } finally {
    console.log = log;
  }
});

test("when Gmail can't recheck the inbox right before the archive, nothing is archived", async () => {
  let yes = false;
  const fake = gmail(SMALL, { sent: SENT, fail: (tool, args) => yes && tool === "GMAIL_FETCH_EMAILS" && /is:unread/.test(String(args.query)) ? new ComposioError(500, "/execute", "fixture") : undefined });
  const { sent, say } = cleanupHome(fake);
  const log = console.log;
  console.log = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
    yes = true;
    await say({ type: "request", id: "r2", text: "yes", via: "typed" });
    assert.equal(fake.executed.some((call) => call.args.removeLabelIds), false);
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r2").text,
      "Gmail couldn't recheck your inbox right before archiving, so I archived 0 emails. Try again in a minute.");
    assert.equal(sent.some((message) => message.type === "activity" && message.item.app === "gmail"), false);
  } finally {
    console.log = log;
  }
});

test("an archive that didn't confirm is never undone, since Remy can't tell it from a change he made himself", async () => {
  for (const when of ["before", "after"] as const) {
    const box = structuredClone(SMALL);
    const fake = mailbox(box, (args) => args.removeLabelIds ? when : undefined);
    const { sent, say } = cleanupHome(fake);
    const log = console.log;
    console.log = () => {};
    try {
      await say({ type: "hello", device: "mac", tools: [] });
      await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
      await say({ type: "request", id: "r2", text: "yes", via: "typed" });
      const receipt = sent.find((message) => message.type === "activity" && message.item.app === "gmail")?.item;
      assert.equal(receipt?.text, "Archived and marked read 0 emails (6 more unconfirmed)");
      assert.equal(receipt.undoable, false, when);
      assert.doesNotMatch(sent.find((message) => message.type === "reply" && message.id === "r2").text, /undo/i);
    } finally {
      console.log = log;
    }
  }
});

test("each 1,000-email batch is rechecked right before it is sent: mail starred or read during the run is left alone or left read, and a batch that can't be rechecked isn't sent", async () => {
  const many = Array.from({ length: 1_500 }, (_, i) => mail(`b${i}`, "Brand <news@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]));
  for (const broken of [false, true]) {
    const box = structuredClone(many);
    let writes = 0;
    let rechecking = false;
    const fake = mailbox(box, (args) => {
      if (args.removeLabelIds && ++writes === 1) {
        set(box, "b1200", (labels) => [...labels, "STARRED"]);
        set(box, "b1300", (labels) => labels.filter((label) => label !== "UNREAD"));
        rechecking = broken;
      }
      return undefined;
    });
    const run: ScanRead = async (tool, args, signal) => {
      if (rechecking && tool === "GMAIL_FETCH_EMAILS" && /is:unread/.test(String(args.query))) throw new ComposioError(500, "/execute", "fixture");
      return fake.run(tool, args, signal);
    };
    const { sent, say } = cleanupHome({ run });
    const log = console.log;
    console.log = () => {};
    try {
      await say({ type: "hello", device: "mac", tools: [] });
      await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
      await say({ type: "request", id: "r2", text: "yes", via: "typed" });
      const archived = fake.executed.filter((call) => call.args.removeLabelIds).map((call) => call.args.messageIds);
      const reply = sent.find((message) => message.type === "reply" && message.id === "r2").text;
      if (broken) {
        assert.deepEqual(archived.map((ids) => ids.length), [1_000]);
        assert.equal(reply, "I archived and marked read 1,000 of 1,500 emails: I couldn't recheck the last 500, so I left them. Say undo to take it back.");
        continue;
      }
      assert.deepEqual(archived.map((ids) => ids.length), [1_000, 499]);
      assert.ok(!archived[1].includes("b1200") && archived[1].includes("b1300"));
      const receipt = sent.find((message) => message.type === "activity" && message.item.app === "gmail").item;
      const undoAt = fake.executed.length;
      await say({ type: "run.review", id: "u1", run: receipt.run, keep: false });
      const unread = fake.executed.slice(undoAt).filter((call) => call.args.addLabelIds?.includes("UNREAD")).flatMap((call) => call.args.messageIds);
      assert.equal(unread.length, 1_498);
      assert.ok(!unread.includes("b1300") && !unread.includes("b1200"));
      assert.deepEqual(box.find((message) => message.messageId === "b1300")!.labelIds.includes("UNREAD"), false);
    } finally {
      console.log = log;
    }
  }
});

test("a typed yes with a count that isn't the plan's is a change, not approval", async () => {
  const { archiveReply } = await import("../src/cleanup.ts");
  assert.equal(archiveReply("yes archive those 12,1974 emails", 12_974), "yes");
  assert.equal(archiveReply("archive those 12,974", 12_974), "yes");
  assert.equal(archiveReply("yes archive those 500", 12_974), "clarify");
  assert.equal(archiveReply("yes archive those 13,974", 12_974), "clarify");
  assert.equal(archiveReply("yes", 12_974), "yes");
  const fake = gmail(SMALL, { sent: SENT });
  const { sent, say } = cleanupHome(fake);
  const log = console.log;
  console.log = () => {};
  try {
    await say({ type: "hello", device: "mac", tools: [] });
    await say({ type: "request", id: "r1", text: "clean up my gmail inbox" });
    await say({ type: "request", id: "r2", text: "yes archive those 2", via: "typed" });
    assert.equal(fake.executed.some((call) => call.args.removeLabelIds), false);
    assert.equal(sent.find((message) => message.type === "reply" && message.id === "r2")?.text, "Should I use the Gmail cleanup plan as shown, or change what it includes?");
  } finally {
    console.log = log;
  }
});

test("a contact he last wrote to more than 200 sent emails ago, but within his newest 2,000, starting a new thread in Promotions stays put", async () => {
  const sent = Array.from({ length: 1_200 }, (_, i) => ({ to: i === 900 ? "Dana Accountant <dana@firm-cpa.com>" : `Vendor ${i} <v${i}@vendor${i}.com>`, messageTimestamp: new Date(NOW - (i + 1) * 60 * 60 * 1000).toISOString() }));
  const inbox = [...SMALL, mail("dana-new", "Dana Accountant <dana@firm-cpa.com>", ["CATEGORY_PROMOTIONS", "UNREAD"], 40)];
  const plan = cleanupPlan(await scanInbox(gmail(inbox, { sent }).run, { now: NOW }));
  assert.deepEqual(plan.bulk?.ids, ["p1", "p2", "p3", "s1", "u2", "f1"]);
  assert.equal(plan.bulk?.ids.includes("dana-new"), false);
});

test("who he writes to is read once per account; a later scan reads only what he sent since, and nothing is offered until the first read finishes", async () => {
  const { WrittenTo } = await import("../src/cleanup.ts");
  const store = new WrittenTo(memorySql());
  const first = gmail([], { sent: [{ to: "Dana <dana@firm-cpa.com>", messageTimestamp: new Date(NOW - 5 * DAY).toISOString() }] });
  assert.deepEqual(await store.addresses("acct", first.run, { now: NOW }), ["dana@firm-cpa.com"]);
  assert.deepEqual(first.executed.map((call) => call.args.query), ["in:sent"]);
  const later = gmail([], { sent: [
    { to: "Dana <dana@firm-cpa.com>", messageTimestamp: new Date(NOW - 5 * DAY).toISOString() },
    { to: "Lee <lee@newco.com>", messageTimestamp: new Date(NOW + DAY).toISOString() },
  ] });
  assert.deepEqual(await store.addresses("acct", later.run, { now: NOW + 2 * DAY }), ["dana@firm-cpa.com", "lee@newco.com"]);
  assert.deepEqual(later.executed.map((call) => call.args.query), [`in:sent after:${new Date(NOW - 6 * DAY).toISOString().slice(0, 10).replaceAll("-", "/")}`]);
  assert.deepEqual(await store.addresses("acct", later.run, { now: NOW + 2 * DAY, fresh: 60_000 }), ["dana@firm-cpa.com", "lee@newco.com"]);
  assert.equal(later.executed.length, 1);
  const broken = gmail([], { fail: () => new ComposioError(500, "/execute", "fixture") });
  assert.equal(await new WrittenTo(memorySql()).addresses("other", broken.run, { now: NOW }), undefined);

  const fake = gmail(SMALL, { sent: SENT });
  const turn = new Turn(node, "cleanup");
  const tool = inboxTool({ scan: (progress, signal, scope) => scanInbox(fake.run, { progress, signal, scope, now: NOW, limits: { items: SCAN_LIMITS.items, ms: 300 }, people: new Promise(() => {}) }), undo: async () => "" }, turn) as any;
  await tool.invoke({}, JSON.stringify({ action: "plan" }));
  assert.equal(turn.finalText, "I found 6 promotions, social, updates and forum emails to clear. I'm still checking who you've written to, so I won't archive anything until that's done. Ask me again in a minute.");
  assert.equal(turn.consentAction, undefined);
});

test("the recheck keeps old Primary mail only when he asked for it", async () => {
  const { recheck } = await import("../src/cleanup.ts");
  const fake = gmail(SMALL, { sent: SENT });
  const asked = await recheck(fake.run, archive(["p1", "o1"], ["p1"], "acct", [], ["o1"]), { now: NOW });
  assert.deepEqual([asked?.bulk.ids, asked?.changed], [["p1", "o1"], 0]);
  const not = await recheck(fake.run, archive(["p1", "o1"], ["p1"], "acct"), { now: NOW });
  assert.deepEqual([not?.bulk.ids, not?.changed], [["p1"], 1]);
});

test("a top-up that can't read everything he sent since the last read is refused and keeps its place, and disconnecting Gmail forgets who he writes to", async () => {
  const { WrittenTo } = await import("../src/cleanup.ts");
  const sql = memorySql();
  const store = new WrittenTo(sql);
  const first = gmail([], { sent: [{ to: "Dana <dana@firm-cpa.com>", messageTimestamp: new Date(NOW - 5 * DAY).toISOString() }] });
  await store.addresses("acct", first.run, { now: NOW });
  const before = store.read("acct");
  const capped = { run: async (tool: string, args: any) => tool === "GMAIL_FETCH_EMAILS"
    ? { messages: Array.from({ length: args.max_results }, (_, i) => ({ messageId: `n${args.page_token ?? 0}-${i}`, threadId: "t", to: "x@y.com", messageTimestamp: new Date(NOW).toISOString() })), nextPageToken: String(Number(args.page_token ?? 0) + 1) }
    : {} };
  assert.equal(await store.addresses("acct", capped.run as ScanRead, { now: NOW + DAY }), undefined);
  assert.deepEqual(store.read("acct"), before);
  store.forget();
  assert.equal(store.read("acct"), undefined);
});

test("a Stop while a later batch is being rechecked keeps the Undo for the batches already archived", async () => {
  const stop = new AbortController();
  const ids = Array.from({ length: 3_000 }, (_, i) => `m${i}`);
  const sent: string[][] = [];
  let checks = 0;
  const done = await runBulk(async (_tool, args) => { sent.push(args.messageIds); return {}; }, archive(ids, ids.slice(0, 10), "acct"), {
    signal: stop.signal,
    prepare: async (batch) => {
      if (++checks === 2) {
        stop.abort();
        throw new DOMException("stopped", "AbortError");
      }
      return { ids: batch, steps: [[], batch.filter((id) => ids.slice(0, 10).includes(String(id)))] };
    },
  });
  assert.deepEqual(sent.map((batch) => batch.length), [1_000]);
  assert.equal(done.done, 1_000);
  const steps = done.restore?.arguments.steps as { ids: string[] }[];
  assert.deepEqual(steps.map((step) => step.ids.length), [1_000, 10]);
  assert.match(done.text, /Say undo to take it back\.$/);
});

test("disconnecting Gmail while who he writes to is being read keeps nothing that read finds, and no read starts until the disconnect finishes", async () => {
  const { WrittenTo } = await import("../src/cleanup.ts");
  const sql = memorySql();
  const store = new WrittenTo(sql);
  const { run } = gmail([], { sent: [{ to: "Dana <dana@firm-cpa.com>", messageTimestamp: new Date(NOW - 5 * DAY).toISOString() }] });
  let release!: () => void;
  const page = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const held = (async (tool: string, args: any) => { calls++; await page; return run(tool, args); }) as ScanRead;
  const reading = store.addresses("acct", held, { now: NOW }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const unlinked = store.unlink();
  release();
  assert.equal(await reading, undefined);
  const before = calls;
  assert.equal(await store.addresses("acct", run, { now: NOW }), undefined);
  assert.equal(calls, before);
  const rows = () => ["written_to", "written_to_read"].map((table) => Number(sql.exec(`SELECT count(*) AS n FROM ${table}`).toArray()[0].n));
  assert.deepEqual(rows(), [0, 0]);
  unlinked();
  assert.deepEqual(rows(), [0, 0]);
  assert.deepEqual(await store.addresses("acct", run, { now: NOW }), ["dana@firm-cpa.com"]);
});

test("a newsletter is still looked at for an unsubscribe when more than a dozen social senders outnumber it", async () => {
  const messages = [
    ...Array.from({ length: 24 }, (_, n) => mail(`s${n}`, `Friend Feed ${n % 12} <notify@social${n % 12}.com>`, ["CATEGORY_SOCIAL", "UNREAD"])),
    mail("letter", "Morning Brew <news@morningbrew.com>", ["CATEGORY_PROMOTIONS", "UNREAD"]),
  ];
  const fake = gmail(messages);
  const run = async (tool: string, args: any) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"
    ? { payload: { headers: [{ name: "List-Unsubscribe", value: "<https://e.morningbrew.com/u/1>" }, { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" }] } }
    : fake.run(tool, args);
  const scan = await scanInbox(run, { now: NOW });
  assert.equal(scan.kinds.social.ids.length, 24);
  assert.deepEqual([...scan.kinds.promotions.senders.keys()], ["morningbrew.com"]);
  const found = await unsubscribeTargets(run, scan);
  assert.deepEqual(found.targets.map((target) => target.name), ["Morning Brew"]);
});

test("an unsubscribe reads the headers of a sender's newsletter, never of its social or update mail, and names that newsletter", async () => {
  const messages = [
    mail("brand-social", "Brand Community <community@brand.com>", ["CATEGORY_SOCIAL", "UNREAD"], 1),
    mail("brand-promo", "Brand Deals <deals@brand.com>", ["CATEGORY_PROMOTIONS", "UNREAD"], 2),
    mail("other-update", "Other <alerts@other.com>", ["CATEGORY_UPDATES", "UNREAD"], 30),
  ];
  const fake = gmail(messages);
  const fetched: string[] = [];
  const run = async (tool: string, args: any) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return fake.run(tool, args);
    fetched.push(args.message_id);
    const list = args.message_id === "brand-promo" ? "<https://deals.brand.com/u/1>" : "<https://community.brand.com/leave>";
    return { payload: { headers: [{ name: "List-Unsubscribe", value: list }, { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" }] } };
  };
  const scan = await scanInbox(run, { now: NOW });
  assert.deepEqual(scan.kinds.promotions.senders.get("brand.com")?.sample, { id: "brand-promo", name: "Brand Deals" });
  assert.deepEqual(scan.kinds.social.senders.get("brand.com")?.sample, { id: "brand-social", name: "Brand Community" });
  const found = await unsubscribeTargets(run, scan);
  assert.deepEqual(fetched, ["brand-promo"]);
  assert.deepEqual(found.targets.map((target) => [target.name, JSON.stringify(target).match(/https:\/\/[a-z.]+brand\.com[^"]*/)?.[0]]), [["Brand Deals", "https://deals.brand.com/u/1"]]);
  assert.doesNotMatch(JSON.stringify(found), /Brand Community|community\.brand\.com/);
});

test("a newsletter sender only search counted, with none of its emails read, isn't offered for an unsubscribe", async () => {
  const scan = { kinds: { promotions: { ids: ["x"], unread: [], senders: new Map([["brand.com", { names: new Map([["Brand", 1]]), count: 40 }]]) }, forums: { ids: [], unread: [], senders: new Map() } }, scanned: 40 } as unknown as Scan;
  const fetched: string[] = [];
  const found = await unsubscribeTargets(async (_tool, args: any) => { fetched.push(args.message_id); return {}; }, scan);
  assert.deepEqual([fetched, found.targets, found.without], [[], [], []]);
});
