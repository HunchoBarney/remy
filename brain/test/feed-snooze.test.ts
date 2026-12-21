import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

const workers = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(workers)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const now = Date.UTC(2026, 11, 20, 20);
const item = "slack:1";

async function snooze(until: unknown) {
  const sql = memorySql();
  const work: Promise<unknown>[] = [];
  const sent: { type: string; id: string }[] = [];
  const ws = {
    deserializeAttachment: () => ({ home: "owner" }),
    send: (message: string) => sent.push(JSON.parse(message)),
  };
  const home = new Home({
    storage: { sql, get: async () => undefined, put: async () => {}, setAlarm: async () => {} },
    getWebSockets: () => [ws],
    waitUntil(task: Promise<unknown>) { work.push(task); },
  } as never, {} as never);
  const mention = { id: item, app: "slack", kind: "mention", title: "Check the schedule", at: now };
  sql.exec("INSERT INTO feed_cache (key, at, value) VALUES (?, ?, ?)", "items:slack", now, JSON.stringify([mention]));
  sql.exec("INSERT INTO feed_drafts (item, at, draft) VALUES (?, ?, ?)", item, now, "Looks good.");
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "feed.act", id: "later", item, action: "snooze", until }));
  while (work.length) await work.shift();
  return {
    reply: sent.find(message => message.id === "later")?.type,
    draft: sql.exec("SELECT draft FROM feed_drafts WHERE item = ?", item).toArray()[0]?.draft,
    hiddenUntil: sql.exec("SELECT until FROM feed_hidden WHERE id = ?", item).toArray()[0]?.until,
  };
}

test("feed.act rejects expired, missing and malformed snoozes without hiding the item or clearing its draft", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const until of [now - 1, now, undefined, 0, null, "invalid", String(now + 1), now + 0.5, Number.MAX_VALUE]) {
    assert.deepEqual(await snooze(until), { reply: "error", draft: "Looks good.", hiddenUntil: undefined }, `until: ${until}`);
  }
});

test("feed.act still accepts a future snooze", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const until = now + 3_600_000;
  const result = await snooze(until);
  assert.equal(result.reply, "feed");
  assert.equal(result.hiddenUntil, until);
});
