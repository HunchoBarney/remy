import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioApps } from "../src/apps.ts";
import { SqlMemory } from "../src/memory.ts";
import { SupermemoryMemory } from "../src/supermemory.ts";
import { memorySql } from "./sqlite.ts";

/** Workers' fetch throws "Illegal invocation" when called as a method of another object, as `this.send(...)` does with a stored fetch. */
test("Composio and Supermemory call the global fetch the way Workers allows", async () => {
  const original = globalThis.fetch;
  const thisArgs: unknown[] = [];
  globalThis.fetch = function (this: unknown) {
    thisArgs.push(this);
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return Promise.resolve(Response.json({ session_id: "trs_1", items: [], redirect_url: "https://connect.composio.dev/link/lk_1", profile: {} }));
  } as typeof fetch;
  try {
    const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} });
    assert.equal(await apps.connect("gmail"), "https://connect.composio.dev/link/lk_1");
    const memory = new SupermemoryMemory(new SqlMemory(memorySql()), "key", "owner", () => {});
    await memory.context("");
    assert.ok(thisArgs.length >= 2);
  } finally {
    globalThis.fetch = original;
  }
});
