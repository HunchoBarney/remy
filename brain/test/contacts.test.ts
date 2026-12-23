import assert from "node:assert/strict";
import { test } from "node:test";
import { Feed } from "../src/feed.ts";
import { memorySql } from "./sqlite.ts";

test("Home gets people and recent subjects only from active, visible cached work without a provider call", async () => {
  const now = Date.UTC(2026, 10, 25, 18);
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  let reads = 0;
  const read = async () => { reads++; throw new Error("unexpected provider read"); };
  const source = { app: "gmail" as const, key: "current", account: "private-account", run: read, multi: false };
  const from = { name: "Alex", handle: "alex@example.test", id: "alex@example.test" };
  const mail = { id: "gmail:current:1", from, at: now, kind: "person", subject: "Next steps", body: "private body", account: source.account };
  const cache = (key: string, value: object) => sql.exec("INSERT INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, now, JSON.stringify(value));
  cache("items:gmail:v4:current", { items: [], mail: [
    mail,
    { ...mail, id: "gmail:current:2", subject: "Hidden" },
    { ...mail, id: "gmail:current:3", from: { ...from, id: "muted@example.test", handle: "muted@example.test" } },
    { ...mail, id: "gmail:current:4", from: { ...from, handle: "no-reply@example.test" } },
    { ...mail, id: "gmail:current:5", kind: "receipt" },
  ] });
  cache("items:gmail:v4:removed", { items: [], mail: [{ ...mail, subject: "Other mailbox" }] });
  cache("items:github", [{ id: "github:1", title: "Review layout", kind: "review", app: "github", at: now - 1, from: { name: "Alex", id: "alex-dev" } }]);
  feed.hide("gmail:current:2");
  sql.exec("INSERT INTO feed_muted (app, sender, name) VALUES (?, ?, ?)", "gmail", "muted@example.test", "Muted");
  const load = (contacts: boolean) => feed.get(["gmail", "github"], read, undefined, "UTC", true, undefined, [source], undefined, false, contacts);
  assert.equal((await load(false)).contacts, undefined);
  assert.deepEqual((await load(true)).contacts, [
    { name: "Alex", handle: from.handle, app: "gmail", title: "Next steps", at: now, id: mail.id },
    { name: "Alex", handle: "alex-dev", app: "github", title: "Review layout", at: now - 1, id: "github:1" },
  ]);
  assert.equal(reads, 0);
});
