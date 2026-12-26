import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { codexFrames, makeScratch, removeScratch, startHelper } from "./harness.mjs";

for (const catalog of ["managed", "refused"]) {
  test(`runner reports ${catalog} from T3, even with the same connected account`, async (t) => {
    const run = makeScratch();
    const helper = startHelper(run, {
      args: ["--worktrees", join(run.root, "worktrees"), "--user-home", run.home],
      env: { FAKE_CODEX_CATALOG: catalog, FAKE_CODEX_SCENARIOS: "simple" },
    });
    t.after(async () => {
      helper.child.stdin.end();
      await helper.exited;
      removeScratch(run);
    });
    assert.equal((await helper.ok("hello", { protocol: 1 }, 60_000)).auth.state, "connected");
    await helper.ok("runner.connect", { name: "Studio Mac", folders: [] });
    const { params } = await helper.event("runner.send", ({ text }) => JSON.parse(text).type === "runner.hello");
    assert.equal(JSON.parse(params.text).codex, catalog);
    const reply = await helper.request("turn.start", { cwd: run.workspace, prompt: "Say it.", mode: "readOnly" });
    if (catalog === "managed") {
      assert.ok(reply.result?.turnId, reply.error?.code);
      const turn = await helper.event("turn.finished", (event) => event.turnId === reply.result.turnId);
      assert.equal(turn.params.outcome, "completed");
    } else assert.equal(reply.error?.code, "authRequired");
    const starts = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start");
    assert.equal(starts.length, catalog === "managed" ? 1 : 0);
  });
}
