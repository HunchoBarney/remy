import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";
import { GitHubApp } from "../src/github.ts";
import { sha256 } from "../src/homes.ts";
import { StandInGitHub } from "./github-server.ts";
import { RUNNER, runnerHome } from "./runner-home.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { UnbilledHome: Home } = await import("./unbilled-home.ts");
const { RunnerGate } = await import("../src/runner-gate.ts");

const BASE = "https://brain.example.test";

/** The owner's home with GitHub connected, a runner, and a run it was given in `repo`. */
async function setup(repo = "octo-owner/first", report: object | undefined = { branch: "remy/fix", base: "main" }) {
  for (const level of ["log", "warn"] as const) mock.method(console, level, () => {});
  const it = runnerHome(Home, { GITHUB_APP: "on", BRAIN_URL: BASE }, "owner");
  const hub = new StandInGitHub();
  hub.now = Date.now();
  const github = new GitHubApp({ sql: it.sql, base: BASE, key: "k".repeat(40), changed: () => {}, defer: () => {}, fetch: hub.fetch, now: () => hub.now, timeout: 20 } as never);
  const browser = "b".repeat(43);
  const step = await github.start(new URL(await github.connect()).searchParams.get("ticket")!, browser) as any;
  const { go } = await github.created(hub.create(JSON.parse(step.create.manifest)), step.create.state, browser) as any;
  const back = await github.callback(hub.allow(go), browser) as any;
  hub.install([1]);
  await github.installed(new URL(back.go).searchParams.get("state")!, browser, false);
  it.home.gitHubApp = github;

  await it.home.runnerAdded(RUNNER, "His PC", "pc");
  await it.hello();
  const { core } = it;
  const change = <T>(work: (work: any) => T): T => core().change(work).value;
  const project = change((work) => work.createProject({ name: "First", repos: [{ repo: "octo-owner/first", default_branch: "main" }, { repo: "octo-owner/second" }] })).id;
  const begin = (more: object = {}) => {
    const thread = change((work) => work.createThread({ title: "Fix it", runner: RUNNER, project, ...more })).id;
    return change((work) => work.startRun(thread, { text: "Fix it" })).id as string;
  };
  const tell = (run: string, seq: number, ...reports: object[]) => it.home.runnerSays(RUNNER, "pc", { type: "runner.report", run, seq, reports });
  const run = begin();
  if (report) await tell(run, 1, { type: "workspace", id: "w1", repo, ...report });
  const ask = (id = run, refused = false, runner = RUNNER) => it.home.runnerGit(runner, id, refused);
  const owed = () => it.sql.exec("SELECT kind FROM github_revoke").toArray().map(({ kind }) => String(kind)).sort();
  const minted = () => hub.calls.filter(({ path }) => path.endsWith("/token/scoped")).length;
  return { ...it, it, hub, github, change, begin, tell, run, ask, owed, minted };
}

test("a run gets a token for its own repository and branch, and none once it has ended", async () => {
  const { ask, tell, run, hub, minted } = await setup();
  const grant = await ask();
  assert.deepEqual({ ...grant, token: undefined, expiresAt: undefined }, { repo: "octo-owner/first", branch: "remy/fix", access: "write", token: undefined, expiresAt: undefined });
  assert.deepEqual(hub.tokens.get(grant.token)?.repositories, [1]);
  assert.ok(grant.expiresAt > Date.now() + 60_000);
  for (let i = 0; i < 200; i++) assert.equal((await ask()).token, grant.token, "a busy runner isn't held to GitHub's hourly limits");
  assert.equal(minted(), 1);
  const next = await ask(run, true);
  assert.ok(next.token && next.token !== grant.token, "one GitHub refused is replaced");

  assert.equal((await ask(run, false, `rnr_${"2".repeat(32)}`)).status, 404, "another runner can't ask for it");
  assert.equal((await ask("run_x")).status, 404);
  await tell(run, 2, { type: "state", state: "running" }, { type: "state", state: "done" });
  assert.equal((await ask()).status, 404);
});

test("a stop takes a run's Git away at once, also while a token is on its way", async () => {
  const { ask, change, run, hub } = await setup();
  const { promise, resolve } = Promise.withResolvers<void>();
  hub.hold = (path) => (path.endsWith("/token/scoped") ? promise : undefined);
  const asked = ask();
  change((work) => work.stopRuns([run]));
  resolve();
  assert.equal((await asked).status, 404);
  assert.equal((await ask()).status, 404);
});

test("the project decides the repository, and work never goes on the branch it started from", async () => {
  assert.equal((await (await setup("octo-owner/elsewhere")).ask()).status, 403);
  assert.equal((await (await setup(undefined, { branch: "main", base: "release" })).ask()).status, 403, "the default branch");
  assert.equal((await (await setup("octo-owner/second", { branch: "release", base: "release" })).ask()).status, 403);
  const waiting = await setup(undefined, {});
  assert.equal((await waiting.ask()).status, 503, "its branch is still on the way");
  const closed = await setup("octo-owner/second");
  assert.deepEqual([(await closed.ask()).status, typeof (await closed.ask()).detail], [403, "string"], "he didn't choose that repository on GitHub");
  const reading = await setup();
  const run = reading.begin({ read_only: true });
  await reading.tell(run, 1, { type: "workspace", id: "w2", repo: "octo-owner/first", branch: "remy/look", base: "main" });
  assert.equal((await reading.ask(run)).access, "read");
});

test("removing the computer or disconnecting GitHub ends the tokens", async () => {
  const removed = await setup();
  const { token } = await removed.ask();
  await removed.say({ type: "runners.remove", id: "1", runner: RUNNER });
  assert.equal(removed.hub.tokens.has(token), false);
  assert.equal((await removed.ask()).status, 404);
  const left = await setup();
  await left.ask();
  await left.github.disconnect();
  assert.equal((await left.ask()).status, 403);
});

test("a token opens no more than the run may: one repository, Git only, and only reading for a run that reads", async () => {
  const { ask, tell, begin, hub, minted, run } = await setup();
  const { token } = await ask();
  assert.deepEqual(hub.tokens.get(token)?.permissions, { metadata: "read", contents: "write" });
  await tell(run, 2, { type: "state", state: "running" }, { type: "state", state: "done" });
  const reading = begin({ read_only: true });
  await tell(reading, 1, { type: "workspace", id: "w2", repo: "octo-owner/first", branch: "remy/look", base: "main" });
  const read = await ask(reading);
  assert.notEqual(read.token, token);
  assert.deepEqual(hub.tokens.get(read.token)?.permissions, { metadata: "read", contents: "read" });
  assert.equal(minted(), 2);
});

test("a run stays where it began, whatever its computer says later, and the project has the last word", async () => {
  const { ask, tell, begin, run, change, core, hub } = await setup();
  await tell(run, 2, { type: "workspace", id: "w1", repo: "octo-owner/second", branch: "remy/other", base: "main" });
  const grant = await ask();
  assert.deepEqual([grant.repo, grant.branch], ["octo-owner/first", "remy/fix"]);
  const early = begin();
  await tell(early, 2, { type: "workspace", id: "w4", repo: "octo-owner/first", branch: "remy/later", base: "main" });
  assert.equal((await ask(early)).status, 503, "a report that came before its turn doesn't count");
  await tell(early, 1, { type: "workspace", id: "w4", repo: "octo-owner/first", branch: "remy/early", base: "main" });
  assert.equal((await ask(early)).branch, "remy/early");
  await tell(early, 2, { type: "state", state: "running" }, { type: "state", state: "done" });
  const release = begin({ base: "release" });
  await tell(release, 1, { type: "workspace", id: "w3", repo: "octo-owner/first", branch: "release", base: "main" });
  assert.equal((await ask(release)).status, 403, "the branch he chose to start from");

  const { promise, resolve } = Promise.withResolvers<void>();
  hub.hold = (path) => (path.endsWith("/token/scoped") ? promise : undefined);
  const asked = ask(run, true);
  const project = core().store.all("project")[0];
  change((work) => work.updateProject(project.id, { repos: [{ repo: "octo-owner/second" }] }));
  resolve();
  assert.equal((await asked).status, 403, "he took the repository out while GitHub answered");
});

test("a token GitHub refused is never given again, also when there is no new one yet", async () => {
  const { ask, run, hub, github } = await setup();
  const { token } = await ask();
  hub.fault = (_, path) => (path.endsWith("/token/scoped") ? { status: 500 } : undefined);
  assert.equal((await ask(run, true)).status, 503);
  assert.equal((await ask()).status, 503);
  hub.fault = () => undefined;
  const next = (await ask()).token;
  assert.ok(next && next !== token);
  // He changed which repositories Remy may use.
  const body = JSON.stringify({ action: "removed", installation: { id: hub.installations[0]!.id } });
  assert.equal(await github.event({ event: "installation_repositories", delivery: "delivery-1", signature: hub.signed(body) }, body), 202);
  assert.notEqual((await ask()).token, next);
});

test("removing the computer ends its tokens with GitHub's switch off, and once GitHub is back if it was away", async () => {
  for (const trouble of ["off", 500, 401, 422] as const) {
    const it = await setup();
    const { token } = await it.ask();
    if (trouble === "off") it.it.home.env = { ...it.it.home.env, GITHUB_APP: undefined, GITHUB_APP_KEY: "k".repeat(40) };
    else it.hub.fault = (method) => (method === "DELETE" ? { status: trouble } : undefined);
    await it.say({ type: "runners.remove", id: "1", runner: RUNNER });
    if (trouble !== "off") {
      assert.equal(it.hub.tokens.has(token), true);
      assert.ok(it.github.nextSweep(), "it is still owed");
      it.hub.fault = () => undefined;
      it.hub.now += 10 * 60_000;
      await it.github.sweep();
    }
    assert.equal(it.hub.tokens.has(token), false, String(trouble));
    assert.equal(it.github.nextSweep(), undefined);
  }
});

test("disconnecting GitHub forgets a removed computer's token only once GitHub ended it", async () => {
  for (const status of [401, 422, 500]) {
    const it = await setup();
    const { token } = await it.ask();
    it.hub.fault = (method) => (method === "DELETE" ? { status } : undefined);
    await it.say({ type: "runners.remove", id: "1", runner: RUNNER });
    await it.github.disconnect();
    assert.deepEqual(it.owed(), ["grant", "token"], `still owed after ${status}`);
    it.hub.fault = () => undefined;
    it.hub.now += 20 * 60_000;
    await it.github.sweep();
    assert.deepEqual([it.hub.tokens.has(token), it.github.nextSweep()], [false, undefined]);
  }
  const it = await setup();
  const { token } = await it.ask();
  it.hub.fault = (method) => (method === "DELETE" ? { status: 422 } : undefined);
  await it.say({ type: "runners.remove", id: "1", runner: RUNNER });
  await it.github.disconnect();
  it.hub.fault = () => undefined;
  it.hub.now += 10 * 60_000;
  await it.github.sweep();
  assert.deepEqual([it.hub.tokens.has(token), it.github.nextSweep()], [false, undefined]);

  // A refusal, and then a GitHub that is away.
  const away = await setup();
  await away.ask();
  let answer = 422;
  away.hub.fault = (method) => (method === "DELETE" ? { status: answer } : undefined);
  await away.say({ type: "runners.remove", id: "1", runner: RUNNER });
  answer = 500;
  await away.github.disconnect();
  assert.ok(away.github.nextSweep(), "the last answer counts, not the one before");
  for (let i = 0; i < 50; i++) { away.hub.now += 60_000; await away.github.disconnect(); }
  assert.ok(away.github.nextSweep(), "it isn't given up while the token may work");

  // Nobody signs in again while the sign-out is owed, and its token is still owed beside it.
  const mixed = await setup();
  const his = (await mixed.ask()).token;
  mixed.hub.fault = (method) => (method === "DELETE" ? { status: 422 } : undefined);
  await mixed.say({ type: "runners.remove", id: "1", runner: RUNNER });
  await mixed.github.disconnect();
  const browser = "c".repeat(43);
  const step = await mixed.github.start(new URL(await mixed.github.connect()).searchParams.get("ticket")!, browser) as any;
  assert.equal(step.go, undefined);
  assert.ok(mixed.hub.tokens.has(his));
  assert.deepEqual(mixed.owed(), ["grant", "token"]);
  mixed.hub.fault = () => undefined;
  mixed.hub.now += 60 * 60_000;
  await mixed.github.sweep();
  assert.deepEqual([mixed.hub.tokens.has(his), mixed.github.nextSweep()], [false, undefined]);

  const expired = await setup();
  await expired.ask();
  expired.hub.fault = (method) => (method === "DELETE" ? { status: 401 } : undefined);
  await expired.say({ type: "runners.remove", id: "1", runner: RUNNER });
  expired.hub.now += 9 * 60 * 60_000;
  await expired.github.sweep();
  assert.equal(expired.github.nextSweep(), undefined, "an expired one needs no answer");
});

test("the gateway has a sign-in of its own, which opens nothing else", async () => {
  (globalThis as any).WebSocketRequestResponsePair = class {};
  const asked: unknown[][] = [];
  let answer: object = { repo: "octo-owner/first", branch: "remy/fix", access: "write", token: "t", expiresAt: 1 };
  const home = { runnerAdded: async () => {}, runnerGit: async (...args: unknown[]) => { asked.push(args); return answer; } };
  const gate = new RunnerGate({ storage: { sql: memorySql() }, setWebSocketAutoResponse() {}, getWebSockets: () => [] } as never, { HOME: { idFromName: String, get: () => home } } as never);
  const post = (path: string, body: object, token?: string) => gate.fetch(new Request(`${BASE}/v1/runner${path}`, { method: "POST", body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} }));
  const { code } = await gate.invite("owner") as { code: string };
  const secret = "s".repeat(43), git = "g".repeat(43);
  const same = await post("/join", { code, name: "PC", kind: "pc", key: await sha256(secret), git: await sha256(secret) });
  assert.equal(same.status, 400, "two secrets, not one twice");
  const { runner } = await (await post("/join", { code, name: "PC", kind: "pc", key: await sha256(secret), git: await sha256(git) })).json() as { runner: string };
  assert.equal((await post("/git", { run: "run_1" }, `${runner}.${secret}`)).status, 401);
  assert.equal((await post("/git", { run: "run_1" })).status, 401);
  assert.equal((await post("/git", {}, `${runner}.${git}`)).status, 400);
  assert.deepEqual(await (await post("/git", { run: "run_1", refused: true }, `${runner}.${git}`)).json(), answer);
  assert.deepEqual(asked, [[runner, "run_1", true]]);
  answer = { status: 503, detail: "Later." };
  assert.equal((await post("/git", { run: "run_1" }, `${runner}.${git}`)).status, 503);
  const socket = await gate.fetch(new Request(`${BASE}/v1/runner`, { headers: { upgrade: "websocket", authorization: `Bearer ${runner}.${git}` } }));
  assert.equal(socket.status, 401);
});

test("a removed computer's token that couldn't be read yet stays owed through every disconnect", async () => {
  for (const signIn of ["ended", "kept"] as const) {
    const it = await setup();
    const { token } = await it.ask();
    if (signIn === "ended") {
      it.hub.now = it.hub.tokens.get(token)!.expires - 20 * 60_000;
      it.hub.refreshes.clear();
      await it.github.check(0).catch(() => {});
      assert.notEqual(it.github.status().state, "connected");
    }
    const keyless = new GitHubApp({ sql: it.it.sql, base: BASE, changed: () => {}, defer: () => {}, fetch: it.hub.fetch, now: () => it.hub.now, timeout: 20 } as never);
    await keyless.macGone(RUNNER);
    it.hub.fault = (method) => (method === "DELETE" ? { status: 422 } : undefined);
    await it.github.disconnect();
    await it.github.disconnect();
    assert.ok(it.hub.tokens.has(token) && it.github.nextSweep(), `still owed, sign-in ${signIn}`);
    it.hub.fault = (method, path) => (method === "DELETE" && path.endsWith("/grant") ? { status: 422 } : undefined);
    it.hub.now += 10 * 60_000;
    await it.github.sweep();
    assert.equal(it.hub.tokens.has(token), false, "GitHub was asked about this very token");
  }
});

test("a token owed on its own doesn't keep him from signing in again, and is still ended", async () => {
  const it = await setup();
  const { token } = await it.ask();
  it.hub.now = it.hub.tokens.get(token)!.expires - 20 * 60_000;
  it.hub.refreshes.clear();
  await it.github.check(0).catch(() => {});
  it.hub.fault = (method) => (method === "DELETE" ? { status: 422 } : undefined);
  await it.say({ type: "runners.remove", id: "1", runner: RUNNER });
  await it.github.disconnect();
  assert.deepEqual(it.owed(), ["token"]);
  const browser = "c".repeat(43);
  const step = await it.github.start(new URL(await it.github.connect()).searchParams.get("ticket")!, browser) as any;
  await it.github.callback(it.hub.allow(step.go), browser);
  assert.equal(it.github.status().state, "connected");
  assert.ok(it.hub.tokens.has(token));
  assert.deepEqual(it.owed(), ["token"], "signing in doesn't forget it");
  it.hub.fault = () => undefined;
  it.hub.now += 10 * 60_000;
  await it.github.sweep();
  assert.deepEqual([it.hub.tokens.has(token), it.github.nextSweep(), it.github.status().state], [false, undefined, "connected"]);
});
