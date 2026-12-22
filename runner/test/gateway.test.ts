import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Gateway, type GatewayOptions, isPrivate } from "../src/gateway.ts";
import { run } from "../src/proc.ts";
import { GitHub } from "./github.ts";
import { env, fix, git, setUp, spec } from "./harness.ts";

const KEY = "gateway-key";
const SHOWS = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${KEY}` };

/** Git talking to a server in this process, which a waiting process couldn't answer. */
async function over(cwd: string, ...args: string[]): Promise<void> {
  const { code, err } = await run(["git", ...args], { cwd, env: { ...env, ...SHOWS, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "no-such-config"), GIT_TERMINAL_PROMPT: "0" } });
  if (code !== 0) throw new Error(err);
}

async function withGateway(t: TestContext, change: Partial<GatewayOptions> = {}) {
  const all = await setUp(t);
  mkdirSync(join(all.root, "hub", "owner"), { recursive: true });
  const repo = join(all.root, "hub", "owner", "app.git");
  renameSync(all.remote, repo);
  const github = await new GitHub(join(all.root, "hub")).listen();
  const log: Record<string, unknown>[] = [];
  const gateway = new Gateway({ key: KEY, grant: github.grant, git: `http://127.0.0.1:${github.port}`, allow: [], log: (entry) => log.push(entry), ...change });
  gateway.server.listen(0, "127.0.0.1");
  await once(gateway.server, "listening");
  const port = (gateway.server.address() as AddressInfo).port;
  t.after(() => { github.close(); gateway.server.closeAllConnections(); gateway.server.close(); });
  const url = (runId: string, name = "owner/app") => `http://127.0.0.1:${port}/git/${runId}/${name}.git`;
  const start = () => all.start({ remoteEnv: SHOWS, remote: (job) => url(job.runId, job.repo) });
  /** Starts a run as the Brain does, which is also when its Git is allowed. */
  const go = async (job: ReturnType<typeof spec>) => {
    github.runs.set(job.runId, { repo: job.repo, branch: job.branch, access: job.access });
    return all.brain.command("run.start", job);
  };
  const tunnel = (target: string) => new Promise<number>((resolve, reject) => {
    const ask = request({ host: "127.0.0.1", port, method: "CONNECT", path: target });
    ask.on("connect", (answer, socket) => { socket.destroy(); resolve(answer.statusCode!); }).on("error", reject).end();
  });
  return { ...all, repo, github, log, port, url, start, go, tunnel };
}

test("a run clones and pushes through the gateway and never holds a token", async (t) => {
  const { root, repo, brain, github, start, go } = await withGateway(t);
  start();
  await go(spec("a", [fix, { sh: "git config --list --show-origin > config.txt" }]));
  assert.equal((await brain.ended("a")).state, "done");
  assert.equal(git(repo, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
  assert.ok(github.minted >= 1);
  const everything = (dir: string): string => readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1")).join("\n");
  assert.ok(!everything(join(root, "runner")).includes("ghs_standin"));
});

test("a token that ran out is replaced before it is used", async (t) => {
  const { brain, github, start, go } = await withGateway(t);
  github.lifeMs = 3_000;
  start();
  await go(spec("a", [fix, { wait: 3_500 }]));
  assert.equal((await brain.ended("a")).state, "done");
  assert.ok(github.minted >= 2);
  assert.deepEqual(github.refused, []);
});

test("a token GitHub ended early is replaced, once", async (t) => {
  const { root, github, log, url } = await withGateway(t);
  github.runs.set("w", { repo: "owner/app", branch: "remy/w", access: "write" });
  const copy = join(root, "copy");
  await over(root, "clone", "--quiet", url("w"), copy);
  github.forget();
  await over(copy, "fetch", "--quiet", url("w"), "main");
  assert.equal(github.minted, 2);
  github.lifeMs = -1;
  github.forget();
  await assert.rejects(over(copy, "fetch", "--quiet", url("w"), "main"), /GitHub turned Remy's access down/);
  // Why there is no Git is for him to read.
  await assert.rejects(over(copy, "fetch", "--quiet", url("nobody"), "main"), /Remy isn't running that/);
  assert.ok(log.some((entry) => entry.why === "Remy isn't running that."));
});

test("a token that ends halfway through a fetch isn't used again", async (t) => {
  const asked: boolean[] = [];
  let away = false;
  const github = await new GitHub("/nowhere").listen();
  t.after(() => github.close());
  const { url, github: hub } = await withGateway(t, { git: `http://127.0.0.1:${github.port}`, grant: async (run, refused) => { asked.push(refused); if (away) throw new Error("The Brain is away."); return hub.grant(run); } });
  hub.runs.set("w", { repo: "owner/app", branch: "remy/w", access: "read" });
  const ask = (path: string, body?: string) => fetch(`${url("w")}/${path}`, { method: body ? "POST" : "GET", body, headers: { authorization: `Bearer ${KEY}` } }).then(({ status }) => status);
  assert.equal(await ask("git-upload-pack", "0000"), 403);
  away = true;
  assert.equal(await ask("info/refs?service=git-upload-pack"), 502);
  assert.equal(asked.shift(), false);
  assert.ok(asked.length && asked.every((refused) => refused), "a Brain that is away doesn't bring the old token back");
  away = false;
  asked.length = 0;
  await ask("info/refs?service=git-upload-pack");
  assert.equal(asked[0], true);
});

test("a push waits for a Brain that is away, and stops waiting when told", async (t) => {
  const { repo, brain, github, start, go } = await withGateway(t);
  start();
  for (const id of ["a", "b"]) {
    await go(spec(id, [fix, { hear: "go.txt" }]));
    await brain.event(id, (event) => event.kind === "step");
  }
  github.down = true;
  for (const runId of ["a", "b"]) await brain.command("run.say", { runId, text: "go" });
  await brain.event("a", (event) => event.kind === "commit");
  await sleep(1_500);
  assert.deepEqual(await brain.command("run.stop", { runId: "b" }), { stopped: true, unconfirmed: [] });
  github.down = false;
  assert.equal((await brain.ended("a")).state, "done");
  assert.equal((await brain.ended("b")).state, "stopped");
  assert.equal(git(repo, "for-each-ref", "--format=%(refname)"), "refs/heads/main\nrefs/heads/remy/a");
});

test("a run reaches only its own repository and branch", async (t) => {
  const { root, repo, github, log, url } = await withGateway(t);
  github.runs.set("w", { repo: "owner/app", branch: "remy/w", access: "write" });
  github.runs.set("r", { repo: "owner/app", branch: "remy/r", access: "read" });
  const copy = join(root, "copy");
  await over(root, "clone", "--quiet", url("w"), copy);
  const push = (runId: string, ...refs: string[]) => over(copy, "push", "--quiet", "--force", url(runId), ...refs);
  await push("w", "HEAD:refs/heads/remy/w");
  git(copy, "-c", "user.name=A", "-c", "user.email=a@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "More");
  for (const refs of [["HEAD:refs/heads/main"], ["HEAD:refs/heads/remy/w2"], ["HEAD:refs/tags/v1"], [":refs/heads/remy/w"], ["HEAD~0:refs/heads/remy/w", "HEAD:refs/heads/main"]]) {
    await assert.rejects(push("w", ...refs), /403/, refs.join(" "));
  }
  await assert.rejects(push("r", "HEAD:refs/heads/remy/r"), /403/);
  await assert.rejects(push("nobody", "HEAD:refs/heads/remy/w"), /403/);
  await assert.rejects(over(root, "clone", "--quiet", url("w", "owner/other"), join(root, "other")), /403/);
  await over(root, "clone", "--quiet", url("r"), join(root, "read"));
  assert.equal(git(repo, "for-each-ref", "--format=%(refname)"), "refs/heads/main\nrefs/heads/remy/w");
  assert.ok(log.some((entry) => entry.ref === "refs/heads/main"));
  assert.ok(!JSON.stringify(log).includes("ghs_"));
  // Without the key, which no run has, it's nobody's.
  const plain = await fetch(`${url("w")}/info/refs?service=git-upload-pack`);
  assert.equal(plain.status, 403);
  // Once the Brain ends a run, its next push is refused.
  github.runs.delete("w");
  await assert.rejects(push("w", "HEAD:refs/heads/remy/w"), /403/);
});

test("only listed hosts can be reached, and none that lead inside", async (t) => {
  const inside = createServer((_, response) => response.end("inside"));
  inside.listen(0, "127.0.0.1");
  await once(inside, "listening");
  t.after(() => inside.close());
  const { port } = inside.address() as AddressInfo;
  const { log, tunnel, port: gateway } = await withGateway(t, { allow: [
    { host: "localhost", port }, { host: "127.0.0.1", port, private: true }, { host: "*.example.invalid", port: 443 },
  ] });
  assert.equal(await tunnel(`127.0.0.1:${port}`), 200);
  assert.equal(await tunnel(`localhost:${port}`), 403, "a listed name that leads to this machine");
  for (const target of ["169.254.169.254:80", `127.0.0.1:${port + 1}`, "example.com:443", "example.invalid:443", "evilexample.invalid:443"]) assert.equal(await tunnel(target), 403, target);
  assert.deepEqual(log.map((entry) => entry.why).slice(0, 2), ["private address", "not on the list"]);
  const plain = await fetch(`http://127.0.0.1:${gateway}/anything`);
  assert.equal(plain.status, 403);
});

test("addresses inside are recognised however they are written", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:a00:1", "nonsense"]) assert.ok(isPrivate(address), address);
  for (const address of ["1.1.1.1", "140.82.112.3", "2606:4700::1111", "172.32.0.1"]) assert.ok(!isPrivate(address), address);
});

test("a model key is added on the way out", async (t) => {
  const seen: unknown[] = [];
  const model = createServer((ask, response) => { seen.push([ask.url, ask.headers.authorization]); response.end("{}"); });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => model.close());
  const { port } = await withGateway(t, { model: { url: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, key: async () => "sk-standin" } });
  const call = (path: string) => fetch(`http://127.0.0.1:${port}/model/${path}`, { method: "POST", body: "{}", headers: { authorization: "Bearer mine" } });
  assert.equal((await call("responses")).status, 200);
  assert.equal((await call("files")).status, 403);
  assert.equal((await call("../files")).status, 403);
  assert.deepEqual(seen, [["/v1/responses", "Bearer sk-standin"]]);
});
