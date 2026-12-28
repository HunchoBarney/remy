import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { codexFrames, makeScratch, removeScratch, startHelper } from "./harness.mjs";
import { State } from "../src/harness/state.ts";

for (const [catalog, block] of [["managed"], ["refused"], ["managed", "limited"], ["managed", "refused"]]) {
  test(`runner reports ${catalog} from T3, even with the same connected account${block ? " after restart: " + block : ""}`, async (t) => {
    const run = makeScratch();
    const file = join(run.base, "harness", "state.json");
    if (block) new State(file).blockCodex(block);
    const helper = startHelper(run, {
      args: ["--worktrees", join(run.root, "worktrees"), "--user-home", run.home],
      env: { FAKE_CODEX_CATALOG: catalog, FAKE_CODEX_SCENARIOS: "simple" },
    });
    t.after(async () => {
      helper.child.stdin.end();
      await helper.exited;
      removeScratch(run);
    });
    const { auth } = await helper.ok("hello", { protocol: 1 }, 60_000);
    assert.equal(auth.state, "connected");
    assert.equal(auth.planUnavailable, catalog === "refused" ? true : undefined);
    assert.equal(auth.disconnectRequired, block ? true : undefined);
    await helper.ok("runner.connect", { name: "Studio Mac", folders: [] });
    const { params } = await helper.event("runner.send", ({ text }) => JSON.parse(text).type === "runner.hello");
    if (block) assert.equal("codex" in JSON.parse(params.text), false);
    else assert.equal(JSON.parse(params.text).codex, catalog);
    const reply = await helper.request("turn.start", { cwd: run.workspace, prompt: "Say it.", mode: "readOnly" });
    if (block) {
      assert.equal(reply.error?.code, block === "limited" ? "limitReached" : "authRequired");
      assert.equal((await helper.ok("auth.status")).disconnectRequired, true);
      assert.deepEqual(await helper.ok("auth.disconnect", {}, 60_000), { state: "signedOut" });
      assert.equal((await helper.request("turn.start", { cwd: run.workspace, prompt: "Wait.", mode: "readOnly" })).error?.code, "authRequired");
      assert.equal(new State(file).codexBlock, undefined);
    } else if (catalog === "managed") {
      assert.ok(reply.result?.turnId, reply.error?.code);
      const turn = await helper.event("turn.finished", (event) => event.turnId === reply.result.turnId);
      assert.equal(turn.params.outcome, "completed");
    } else {
      assert.equal(reply.error?.code, "authRequired");
      assert.equal(new State(file).codexBlock, undefined);
      assert.deepEqual(await helper.ok("auth.disconnect", {}, 60_000), { state: "signedOut" });
    }
    const starts = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start");
    assert.equal(starts.length, !block && catalog === "managed" ? 1 : 0);
  });
}
