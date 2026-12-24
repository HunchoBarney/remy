// Prepares a throwaway account and repository, and prints how to start the
// built helper (nodes/mac/CodeServer) on them, for HarnessRealHelperTests:
//   REMY_REAL_HELPER="$(node Tests/real-helper.mjs)" swift test --no-parallel --filter RealHelper
// REMY_CODE_SERVER names another checkout's nodes/mac/CodeServer.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const server = resolve(process.env.REMY_CODE_SERVER ?? join(dirname(fileURLToPath(import.meta.url)), "../../CodeServer"));
const { adapterBundle, makeScratch, serverEntry } = await import(join(server, "test/harness.mjs"));
const run = makeScratch();
const repo = join(run.root, "project");
mkdirSync(repo);
const git = (...args) => execFileSync("git", ["-c", "user.name=Replay", "-c", "user.email=replay@example.invalid", ...args], { cwd: repo });
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "first");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(run.root, "remote.git")]);
git("remote", "add", "origin", join(run.root, "remote.git"));
git("push", "-q", "origin", "main");
writeFileSync(join(run.home, ".gitconfig"), "[user]\n\tname = Replay\n\temail = replay@example.invalid\n");
console.log(JSON.stringify({
  server, root: run.root, base: run.base, home: run.home, copies: run.roots, repo,
  executable: process.execPath, arguments: [adapterBundle, "--server-entry", serverEntry],
  environment: {
    PATH: `${join(server, "test/fake-codex")}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: run.home, LANG: "C.UTF-8",
    FAKE_CODEX_FIXTURES: join(server, "../../../vendor/t3code/apps/server/testkit/fixtures"),
    FAKE_CODEX_SCENARIOS: "simple,turn_interrupt,tool_call_read_only_on_request,message_steering,plan_questions,subagent_v2,subagent_v2_approval", FAKE_CODEX_LOG: join(run.root, "codex.ndjson"),
    NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
  },
}));
