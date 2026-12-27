import assert from "node:assert/strict";
import { test } from "node:test";
import { keysClient } from "../src/keys.ts";

for (const end of ["answer", "stop", "slow answer"]) {
  test(`short refusals show a single wait until the call can go on: ${end}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-21T10:00:00Z") });
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    const waits: boolean[] = [];
    let sent = 0;
    const client = keysClient({ KEYS_URL: "https://keys.test", KEYS_TOKEN: "test" }, undefined, undefined, undefined, undefined, undefined, {
      waiting: (on) => waits.push(on),
      send: async () => {
        if (++sent <= 4) return Response.json({ error: { code: "too_many_in_flight" } }, { status: 429, headers: { "retry-after": "5" } });
        if (end === "slow answer") await release.promise;
        return Response.json({ id: "done", output: [] });
      },
    });
    const answer = client.responses.create({ model: "example", input: "Test" }, { signal: stop.signal });
    const advance = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await advance(0);
    await advance(400);
    await advance(400);
    assert.deepEqual(waits, []);
    await advance(200);
    assert.deepEqual(waits, [true]);
    await advance(200);
    assert.equal(sent, 4);
    assert.deepEqual(waits, [true]);
    if (end === "stop") {
      stop.abort();
      await assert.rejects(answer);
      assert.equal(sent, 4);
    } else {
      await advance(400);
      if (end === "slow answer") {
        await advance(1_000);
        assert.deepEqual(waits, [true, false]);
        release.resolve();
      }
      assert.equal((await answer).id, "done");
      assert.equal(sent, 5);
    }
    await advance(2_000);
    assert.deepEqual(waits, [true, false]);
    assert.equal(sent, end === "stop" ? 4 : 5);
  });
}
