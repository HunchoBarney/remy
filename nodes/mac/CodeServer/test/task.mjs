// One task of the harness, ready to change, driven without T3 or Codex.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { Harness } from "../src/harness/harness.ts";
import { git, gitServer, plainRepo, write } from "./repos.mjs";

const fakeCodex = join(import.meta.dirname, "fake-codex", "codex");

export const cleanup = [];
after(() => cleanup.forEach((run) => run()));

/** The harness as a helper that starts now has it. */
export const anew = (run) => new Harness({
  codex: () => fakeCodex, baseDir: join(run.root, "base"), worktrees: join(run.root, "worktrees"), userHome: run.home, path: process.env.PATH, running: () => run.running,
  log: (line) => run.logs.push(line),
  emit: (event, params) => (run.events.push({ event, params }), run.onEvent?.(event, params)),
});

/** A task ready to change, in a repository of the given shape. */
export const setUp = async (make = plainRepo, workspace = {}) => {
  const root = realpathSync(mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-changes-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  write(home, { ".gitconfig": "[user]\n\tname = Test Person\n\temail = person@example.invalid\n[credential]\n\thelper = !touch " + join(root, "his-credentials-asked") + "\n" });
  const folder = await make(root);
  const run = { root, home, folder, events: [], logs: [], running: false };
  run.harness = anew(run);
  run.call = (method, params = {}) => run.harness.handle(method, { threadId: "task", ...params });
  run.refuses = async (method, params) => {
    const error = await run.call(method, params).then(() => assert.fail(`${method} should be refused`), (caught) => caught);
    assert.ok(error.extra?.detail, `${error.stack}\n${run.logs.join("\n")}`);
    return error.extra;
  };
  run.project = await run.call("project.open", { path: folder });
  run.plan = await run.harness.plan({ projectId: run.project.projectId, ...workspace }, "Change things", undefined);
  run.harness.begin(run.plan, { threadId: "task", turnId: "turn", commandId: undefined, mode: "workspaceWrite", model: "m", effort: undefined });
  await run.harness.build(run.plan, new AbortController().signal, () => {});
  run.harness.update("task", { launched: true, outcome: "completed" });
  run.path = run.plan.path;
  return run;
};

export const onServer = async (token = "first-token", prepare = () => {}) => {
  let server;
  const run = await setUp(async (root) => {
    const seed = plainRepo(root, "seed");
    const bare = join(root, "bare.git");
    git(root, "clone", "-q", "--bare", seed, bare);
    git(bare, "config", "http.receivepack", "true");
    server = await gitServer(root, bare, token);
    cleanup.push(server.close);
    git(root, "clone", "-q", bare, "repo");
    git(join(root, "repo"), "remote", "set-url", "origin", `http://${server.host}/someone/thing.git`);
    prepare(join(root, "repo"));
    return join(root, "repo");
  });
  run.server = server;
  run.bare = join(run.root, "bare.git");
  return run;
};
