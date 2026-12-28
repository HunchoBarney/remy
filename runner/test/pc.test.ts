import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Brain } from "./brain.ts";
import { env } from "./harness.ts";

const WINDOWS = process.platform === "win32";
// What his PC has. Elsewhere the newer one stands in, where it is installed.
const shell = process.env.REMY_POWERSHELL ?? (WINDOWS ? "powershell" : "pwsh");
const skip = spawnSync(shell, ["-NoProfile", "-Command", "exit 0"]).status !== 0 && "PowerShell isn't here";
const script = fileURLToPath(new URL("../pc/setup.ps1", import.meta.url));

// Where Windows PowerShell keeps its list of commands. Without it, each start takes 20 seconds; GitHub's computers keep it in a place of their own.
const cache = process.env.PSModuleAnalysisCachePath ?? join(tmpdir(), "remy-powershell-commands");
/** Where nothing is installed, so no test finds or starts this computer's own Docker. */
const own = (root: string) => ({ PSModuleAnalysisCachePath: cache, ProgramFiles: join(root, "nothing"), LOCALAPPDATA: join(root, "nothing") });

/** Stands in for Docker: it notes each command, and fails or answers as `state.json` says. */
const DOCKER = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const here = import.meta.dirname, file = join(here, "state.json"), args = process.argv.slice(2);
const state = JSON.parse(readFileSync(file, "utf8")), save = () => writeFileSync(file, JSON.stringify(state));
const line = args.join(" ").replace(/^compose --progress \\w+ -f .+compose\\.yaml /, "");
appendFileSync(join(here, "calls.txt"), line + "\\n");
const end = (code, said) => { if (said) console.log(said); process.exit(code); };
if (state.fail && line.startsWith(state.fail)) end(1);
if (args[0] === "info") state.off ? end(1) : end(0, state.info ?? "linux 20 33554432000 29.1.0");
if (line.startsWith("build")) end(state.build ?? 0, "step one\\nno space left on device");
if (line.endsWith("check.ts apart")) end(state.apart ?? 0, state.apart ? "  NO   An agent could reach the gateway's key" : "  OK   apart");
if (line.endsWith("setup.ts known")) end(state.known ?? (state.joined ? 0 : 1));
if (line.endsWith("setup.ts retire")) end(state.retire ?? 0);
if (line.includes("setup.ts join")) { if (!line.endsWith("GOOD-CODE-0001")) end(1, "That code isn't right."); state.joined = true; save(); end(0); }
if (line.endsWith("setup.ts forget")) { state.joined = false; save(); end(state.cleanup ?? 0); }
if (line.endsWith("login status")) end(state.codex ? 0 : 1);
if (line.endsWith("login --device-auth")) { console.log("Open https://auth.example.invalid and enter ABCD"); state.codex = !state.refuse; save(); end(state.refuse ? 1 : 0); }
if (line.endsWith("logout")) { if (state.stuck) end(1, "Error logging out"); state.codex = false; save(); }
if (line.endsWith("node src/check.ts")) end(state.check ?? 0, state.check ? "  NO   Remy can't be reached." : "  OK   Connected to Remy");
end(0);
`;

function pc(t: TestContext, state: object = {}) {
  const root = mkdtempSync(join(tmpdir(), "remy-pc-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const bin = join(root, "bin");
  const folder = join(root, "His Folder", "Runner");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker.mjs"), DOCKER);
  writeFileSync(join(bin, "docker.cmd"), `@"${process.execPath}" "%~dp0docker.mjs" %*\r\n`);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${bin}/docker.mjs" "$@"\n`);
  chmodSync(join(bin, "docker"), 0o755);
  if (WINDOWS) rmSync(join(bin, "docker"));
  const set = (next: object) => writeFileSync(join(bin, "state.json"), JSON.stringify(next));
  set(state);
  const calls = () => (existsSync(join(bin, "calls.txt")) ? readFileSync(join(bin, "calls.txt"), "utf8").trim().split("\n") : []);
  const run = async (typed = "", args: string[] = [], path = `${bin}${WINDOWS ? ";" : ":"}${env.PATH}`, more: object = {}, powershell = shell) => {
    writeFileSync(join(bin, "calls.txt"), "");
    const child = spawn(powershell, ["-NoProfile", ...(WINDOWS ? ["-ExecutionPolicy", "Bypass"] : []), "-File", script, "-Folder", folder, "-Name", "His PC", "-DockerWait", "1", ...args], { env: { ...env, ...own(root), HOME: root, PATH: path, ...more } });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => (said += text));
    child.stdin.end(typed);
    const code = await new Promise<number | null>((done) => child.once("close", done));
    return { code, said, calls: calls() };
  };
  return { root, bin, folder, set, run };
}

test("a PC is set up step by step, and a second time asks for nothing", { skip }, async (t) => {
  const { folder, run } = pc(t);
  const first = await run("nope\nGOOD-CODE-0001\n");
  assert.equal(first.code, 0, first.said);
  assert.match(first.said, /That code isn't right[\s\S]*Added[\s\S]*enter ABCD[\s\S]*Connected to Remy[\s\S]*Ready\. This PC now does coding work/);
  assert.match(readFileSync(join(folder, "sandbox", ".env"), "utf8"), /^REMY_MEMORY=23g\nREMY_CPUS=18\n$/);
  for (const file of ["src/main.ts", "sandbox/Dockerfile", "package.json", "pc/Check Remy.cmd"]) assert.ok(existsSync(join(folder, file)), file);
  const at = (what: string) => first.calls.findIndex((line) => line.includes(what));
  assert.ok(at("check.ts apart") < at("setup.ts join") && at("setup.ts join") < at("login --device-auth"), "safe first, then signed in");
  assert.ok(at("setup.ts join") < at("stop runner"), "it starts with the sign-in it just got");
  assert.ok(at("stop runner") < at("login --device-auth"), "one Codex at a time has the sign-in");
  assert.ok(first.calls.some((line) => line.endsWith("join https://remy-brain.gokayakusa.workers.dev His PC GOOD-CODE-0001")), first.calls.join("\n"));

  const again = await run();
  assert.equal(again.code, 0, again.said);
  assert.match(again.said, /already in Remy[\s\S]*already signed in[\s\S]*Ready/);
  assert.ok(!again.calls.some((line) => /join|device-auth|stop/.test(line)), again.calls.join("\n"));
});

test("one command fetches the setup and starts it, and leaves nothing else behind", { skip }, async (t) => {
  const { root, bin, folder } = pc(t);
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const zip = spawnSync("git", ["-C", repo, "archive", "--format=zip", "--prefix=remy-main/", "HEAD", "runner", "e2e"], { maxBuffer: 64 * 1024 * 1024 }).stdout;
  const get = readFileSync(new URL("../pc/get.ps1", import.meta.url));
  let whole = false;
  const server = createServer((req, res) => {
    if (req.url === "/pc") return void res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(`$env:REMY_BRAIN = '${at}'\nirm ${at}/get.ps1 | iex\n`);
    if (req.url === "/get.ps1") return void res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(get);
    if (whole) res.end(zip);
    else res.writeHead(200, { "content-length": zip.length }).write(zip.subarray(0, 1000), () => res.destroy());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const temp = join(root, "temp");
  mkdirSync(temp);
  const run = async (typed = "") => {
    const child = spawn(shell, ["-NoProfile", "-Command", `irm ${at}/pc | iex`], { env: { ...env, ...own(root), HOME: root, REMY_FOLDER: folder, TEMP: temp, TMP: temp, TMPDIR: temp, REMY_ZIP: `${at}/zip`, PATH: `${bin}${WINDOWS ? ";" : ":"}${env.PATH}` } });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => (said += text));
    child.stdin.end(typed);
    await new Promise((done) => child.once("close", done));
    return said;
  };
  assert.match(await run(), /Remy couldn't be downloaded\. Check this PC's connection/);
  whole = true;
  assert.match(await run("GOOD-CODE-0001\n"), /Getting Remy[\s\S]*Added[\s\S]*Ready\. This PC now does coding work/);
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("remy-")), []);
  assert.ok(existsSync(join(folder, "pc", "Check Remy.cmd")));
  assert.match(readFileSync(join(bin, "calls.txt"), "utf8"), new RegExp(`setup\\.ts join ${at} `), "the code goes to the Brain that made it");
});

test("whatever is wrong with Docker is said in words, before anything is changed", { skip }, async (t) => {
  const { folder, set, run } = pc(t);
  for (const [state, words] of [
    [{ off: true }, /Docker didn't start\. Open Docker Desktop/],
    [{ info: "windows 20 33554432000 29.1.0" }, /Switch to Linux containers/],
    [{ info: "linux 20 33554432000 24.0.7" }, /too old[\s\S]*Update Docker Desktop/],
    [{ info: "linux 2 2147483648 29.1.0" }, /only 2 GB of memory/],
  ] as const) {
    set(state);
    const { code, said, calls } = await run();
    assert.deepEqual([code, calls.every((line) => line.startsWith("info"))], [1, true], said);
    assert.match(said, words);
  }
  assert.equal(existsSync(folder), false);
  // A PowerShell on the same path as Docker can't be hidden from it, so this is tried where they are apart.
  if (WINDOWS) {
    const { said } = await run("", [], `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`);
    assert.match(said, /needs Docker Desktop, which isn't on this PC/);
  }
});

// Windows runs no stand-in for an .exe, so this is tried elsewhere.
test("Docker Desktop is found and started where he installed it for everyone, or for himself alone", { skip: skip || (WINDOWS && "needs a stand-in .exe") }, async (t) => {
  const powershell = spawnSync(shell, ["-NoProfile", "-Command", "(Get-Process -Id $PID).Path"], { encoding: "utf8" }).stdout.trim();
  for (const [name, at] of [["ProgramFiles", "Docker/Docker"], ["LOCALAPPDATA", "Programs/DockerDesktop"]] as const) {
    const { root, bin, run } = pc(t, { off: true });
    const app = join(root, "apps", at);
    mkdirSync(join(app, "resources", "bin"), { recursive: true });
    const stub = (file: string, text: string) => writeFileSync(join(app, file), text, { mode: 0o755 });
    stub("resources/bin/docker.exe", `#!/bin/sh\nexec "${process.execPath}" "${bin}/docker.mjs" "$@"\n`);
    stub("Docker Desktop.exe", `#!/bin/sh\necho '{}' > "${bin}/state.json"\n`);
    const { code, said } = await run("GOOD-CODE-0001\n", [], join(root, "empty"), { [name]: join(root, "apps") }, powershell);
    assert.equal(code, 0, said);
    assert.match(said, /Docker is not running\. Starting it[\s\S]*Ready\./);
  }
});

test("on real Docker it builds, proves itself safe, joins, and says what is missing", { skip: skip || (!process.env.REMY_IMAGE && "set REMY_IMAGE to test with Docker"), timeout: 600_000 }, async (t) => {
  const brain = await new Brain().listen(0, "0.0.0.0");
  const root = mkdtempSync(join(tmpdir(), "remy-pc-"));
  const real = {
    ...env, HOME: root, DOCKER_CONFIG: join(root, "docker"), COMPOSE_PROJECT_NAME: "remy-pc-test", REMY_IMAGE: `${process.env.REMY_IMAGE}-pc`,
    // Nothing here may reach OpenAI.
    REMY_GATEWAY: JSON.stringify({ allow: [{ host: "github.com", port: 443 }, { host: "registry.npmjs.org", port: 443 }] }), REMY_RUNNER: JSON.stringify({ core: false }),
  };
  const folder = join(root, "Runner");
  const run = (typed: string, ...args: string[]) => {
    const child = spawn(shell, ["-NoProfile", "-File", script, "-Folder", folder, "-Name", "His PC", "-Brain", `http://host.docker.internal:${brain.port}`, ...args], { env: real });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => (said += text));
    child.stdin.end(typed);
    return new Promise<{ code: number | null; said: string }>((done) => child.once("close", (code) => done({ code, said })));
  };
  const compose = (...args: string[]) => spawnSync("docker", ["compose", "-f", join(folder, "sandbox", "compose.yaml"), ...args], { env: real, encoding: "utf8" });
  t.after(async () => { compose("down", "-v", "--timeout", "5"); await brain.down(); rmSync(root, { recursive: true, force: true }); });

  const first = await run(`WRONG\n${brain.code}\n`);
  assert.equal(first.code, 1, first.said);
  assert.match(first.said, /OK {3}Agents can't reach the sign-ins[\s\S]*That code isn't right[\s\S]*Added[\s\S]*Codex isn't signed in/);
  assert.equal(brain.joined.length, 1);
  // Codex signed in, with a key that is nobody's.
  const codex = ["run", "--rm", "-T", "-u", "10002:10002", "-e", "HOME=/data/codex", "-e", "CODEX_HOME=/data/codex", "runner"];
  assert.equal(compose(...codex, "sh", "-c", "echo sk-nobody | /opt/codex/bin/codex login --with-api-key").status, 0);
  const second = await run("");
  assert.equal(second.code, 0, second.said);
  assert.match(second.said, /already in Remy[\s\S]*already signed in[\s\S]*Connected to Remy\s+OK {3}Codex is signed in[\s\S]*Ready\./);
  assert.equal(brain.joined.length, 1);

  brain.remove(brain.joined[0]!.runner);
  const removed = await run("", "-Do", "check");
  assert.match(removed.said, /NO {3}This computer was removed in Remy[\s\S]*Something needs you/);
  assert.equal(compose("stop", "runner").status, 0);
  const setup = (script: string) => compose("run", "--rm", "-T", "setup", "node", "--input-type=module", "-e", script);
  const files = `
    import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
    const root = "/data/runner", work = "run_" + "1".repeat(36), id = "fil_" + "2".repeat(36);
    const record = root + "/local-copies/" + work;
    const dir = root + "/files/" + work + "/" + id, path = dir + "/file.txt";
  `;
  const stored = setup(files + `
    import { download } from "./src/pc-copy.ts";
    mkdirSync(dir, { recursive: true });
    const copy = download({ dir: root + "/runs/" + work, saved: { spec: { workspace: work } } }, id, dir + ".1.2", path);
    copy.append(Buffer.from("local"));
    copy.publish();
    copy.close();
    writeFileSync(record + ".next", "{}");
    writeFileSync(dir + "/other.txt", "keep");
  `);
  assert.equal(stored.status, 0, stored.stderr);
  const kept = () => setup(files + `
    console.log([existsSync(record), existsSync(record + ".next"), readFileSync(path, "utf8"), readFileSync(dir + "/other.txt", "utf8")].join(" "));
  `).stdout.trim();
  assert.equal(kept(), "true true local keep");
  for (const status of [426, 503, 0]) {
    const uncertain = setup(`
      globalThis.fetch = async () => { if (!${status}) throw new Error("offline"); return new Response(null, { status: ${status} }); };
      process.argv = ["node", "setup", "retire"];
      await import("./src/setup.ts");
    `);
    assert.notEqual(uncertain.status, 0);
    assert.equal(kept(), "true true local keep");
  }
  const guarded = setup(`
    globalThis.fetch = async () => process.exit(99);
    process.argv = ["node", "setup", "join", "http://example.invalid", "PC", "unused"];
    await import("./src/setup.ts");
  `);
  assert.equal(guarded.status, 2);
  assert.equal(kept(), "true true local keep");
  const refused = `
    globalThis.fetch = async () => new Response(null, { status: 401 });
    process.argv = ["node", "setup", "retire"];
    await import("./src/setup.ts");
  `;
  const split = setup(`
    import { renameSync } from "node:fs";
    const gateway = "/secrets/gateway/sign-in.json";
    renameSync(gateway, gateway + ".away");
    try { ${refused} } finally { renameSync(gateway + ".away", gateway); }
  `);
  assert.equal(split.status, 2);
  assert.equal(kept(), "true true local keep");
  const malformed = setup(files + `
    writeFileSync(record + ".next", "{");
    ${refused}
    if (readFileSync(record + ".next", "utf8") !== "{") process.exit(99);
    writeFileSync(record + ".next", "{}");
  `);
  assert.equal(malformed.status, 2);
  assert.equal(kept(), "true true local keep");
  const third = await run(`${brain.code}\n`);
  assert.equal(third.code, 0, third.said);
  assert.equal(brain.joined.length, 2, "a removed PC is asked for a new code");
  assert.equal(kept(), "false false local keep");

  assert.equal(compose("stop", "runner").status, 0);
  const interrupted = setup(files + `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { download } from "./src/pc-copy.ts";
    const copy = download({ dir: root + "/runs/" + work, saved: { spec: { workspace: work } } }, id, dir + ".3.4", path + ".new");
    copy.append(Buffer.from("new"));
    copy.publish();
    copy.close();
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === record) throw new Error("busy");
      unlink(file);
    };
    syncBuiltinESMExports();
    process.argv = ["node", "setup", "forget"];
    await import("./src/setup.ts");
  `);
  const signedOut = () => setup(files + `
    const signedIn = ["runner", "gateway"].some(who => ["sign-in.json", "joining"].some(name => existsSync("/secrets/" + who + "/" + name)));
    console.log([signedIn, existsSync(record), readFileSync(path + ".new", "utf8")].join(" "));
  `).stdout.trim();
  assert.equal(signedOut(), "false true new");
  assert.equal(setup(`
    process.argv = ["node", "setup", "known"];
    await import("./src/setup.ts");
  `).status, 4);
  assert.equal(signedOut(), "false true new");
  const retried = setup(`
    process.argv = ["node", "setup", "forget"];
    await import("./src/setup.ts");
  `);
  assert.deepEqual([interrupted.status, retried.status, signedOut(), kept()], [4, 0, "false false new", "false false local keep"]);
  const fourth = await run(`${brain.code}\n`);
  assert.equal(fourth.code, 0, fourth.said);
  assert.equal(brain.joined.length, 3);
  assert.equal(kept(), "false false local keep");

  assert.equal(compose("stop", "runner").status, 0);
  const fresh = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const base = "/data/runner", place = "run_" + "3".repeat(36), key = "fil_" + "4".repeat(36);
    const target = base + "/files/" + place + "/" + key;
    const proof = base + "/local-copies/" + place, next = proof + ".next";
  `;
  const cut = setup(fresh + `
    import { download } from "./src/pc-copy.ts";
    fs.mkdirSync(target, { recursive: true });
    const copy = download({ dir: base + "/runs/" + place, saved: { spec: { workspace: place } } }, key, target + ".1.2", target + "/new.txt");
    copy.append(Buffer.from("unpublished"));
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (file !== next) return write(file, data, options);
      fs.openSync(file, "wx", 0o600);
      process.exit(71);
    };
    syncBuiltinESMExports();
    copy.publish();
  `);
  assert.equal(cut.status, 71, cut.stderr);
  const inspect = () => setup(fresh + `
    const signedIn = ["runner", "gateway"].some(who => fs.existsSync("/secrets/" + who + "/sign-in.json"));
    console.log([signedIn, fs.existsSync(proof), fs.existsSync(next) ? fs.statSync(next).size : "gone", fs.readFileSync(target + ".1.2", "utf8")].join(" "));
  `).stdout.trim();
  assert.equal(inspect(), "true false 0 unpublished");
  const signOut = `
    process.argv = ["node", "setup", "forget"];
    await import("./src/setup.ts");
  `;
  const failed = setup(fresh + `
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === next) throw new Error("busy");
      unlink(file);
    };
    syncBuiltinESMExports();
    ${signOut}
  `);
  assert.equal(failed.status, 4);
  assert.equal(inspect(), "false false 0 unpublished");
  assert.deepEqual([setup(signOut).status, inspect()], [0, "false false gone unpublished"]);
  const fifth = await run(`${brain.code}\n`);
  assert.equal(fifth.code, 0, fifth.said);
  assert.equal(brain.joined.length, 4);
  assert.equal(inspect(), "true false gone unpublished");
  assert.equal(kept(), "false false local keep");

  assert.equal((await run("REMOVE\n", "-Do", "remove")).code, 0);
  assert.equal(compose("ps", "-aq").stdout.trim(), "");
  const left = compose("run", "--rm", "-T", "setup", "sh", "-c", "ls /secrets/*/sign-in.json /data/codex/auth.json; true").stdout;
  assert.equal(left.trim(), "", "no sign-in is left");
});

test("the container has the Codex that the Mac has", () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replaceAll("\r\n", "\n");
  const pins = read("../../vendor/t3code/apps/server/src/provider/CodexInstallation.ts"), image = read("../sandbox/Dockerfile");
  for (const [ours, theirs] of [["amd64", "linux-x64"], ["arm64", "linux-arm64"]]) {
    const [, url, sha] = new RegExp(`"${theirs}": \\{[^}]+?url: "([^"]+)",\\s+sha256: "(\\w+)"`).exec(pins)!;
    assert.ok(image.includes(`FROM scratch AS release-${ours}\nADD --checksum=sha256:${sha} ${url} /codex.tar.gz\n`), theirs);
  }
});

test("a step that fails stops there, and nothing is signed in on a PC that isn't safe", { skip }, async (t) => {
  const { set, run } = pc(t);
  const fails = async (state: object, words: RegExp, never: RegExp, typed = "GOOD-CODE-0001\n") => {
    set(state);
    const { code, said, calls } = await run(typed);
    assert.equal(code, 1, said);
    assert.match(said, words);
    assert.ok(!calls.some((line) => never.test(line)), calls.join("\n"));
  };
  await fails({ build: 1 }, /no space left on device[\s\S]*couldn't be made/, /run /);
  await fails({ apart: 1 }, /could reach the gateway's key[\s\S]*nothing was signed in/, /join|login|up -d/);
  await fails({}, /Nothing was added/, /login|up -d/, "\n");
  await fails({ refuse: true }, /Codex isn't signed in[\s\S]*The rest is kept/, /up -d/);
  await fails({ joined: true, fail: "stop" }, /couldn't be stopped, so nothing more was changed/, /device-auth|up -d/);
  await fails({ joined: true, codex: true, fail: "up" }, /containers couldn't start/, /check\.ts$/);
  await fails({ joined: true, codex: true, check: 1 }, /Remy can't be reached[\s\S]*something needs you/, /join/);
});

test("it can be checked, and taken away with its sign-ins but not its work", { skip }, async (t) => {
  const { set, run } = pc(t);
  assert.match((await run("", ["-Do", "check"])).said, /isn't set up on this PC/);
  assert.equal((await run("GOOD-CODE-0001\n")).code, 0);
  assert.match((await run("", ["-Do", "check"])).said, /Everything works/);
  assert.match((await run("no\n", ["-Do", "remove"])).said, /Nothing was changed/);
  const { code, said, calls } = await run("REMOVE\n", ["-Do", "remove"]);
  assert.equal(code, 0, said);
  assert.ok(["logout", "setup.ts forget", "down --remove-orphans"].every((what) => calls.some((line) => line.endsWith(what))), calls.join("\n"));
  assert.ok(!calls.some((line) => /down.* -v|volume rm/.test(line)));
  assert.match(said, /Take this PC away in Remy too/);
  set({ stuck: true });
  const stuck = await run("REMOVE\n", ["-Do", "remove"]);
  assert.equal(stuck.code, 1, stuck.said);
  assert.match(stuck.said, /Codex sign-in is still on this PC/);
  assert.ok(stuck.calls.some((line) => line.endsWith("setup.ts forget")) && !/Done\./.test(stuck.said), stuck.said);
  for (const [fail, words, never] of [["stop", /couldn't be stopped, so nothing more was changed/, /logout|forget|down/], ["down", /containers couldn't be taken away/, /volume/]] as const) {
    set({ joined: true, codex: true, fail });
    const failed = await run("REMOVE\n", ["-Do", "remove"]);
    assert.equal(failed.code, 1, failed.said);
    assert.match(failed.said, words);
    assert.ok(!/Done\./.test(failed.said) && !failed.calls.some((line) => never.test(line)), failed.calls.join("\n"));
  }
  set({ joined: true, codex: true, fail: "up" });
  assert.doesNotMatch((await run("", ["-Do", "check"])).said, /Everything works/);
  set({ off: true });
  assert.equal((await run("", ["-Do", "check"])).code, 1);
});

test("PC setup stops before retiring records and cannot join on uncertainty", { skip }, async (t) => {
  const { set, run } = pc(t);
  for (const state of [{ known: 2 }, { known: 3, fail: "stop" }, { known: 3, retire: 2 }]) {
    set(state);
    const blocked = await run("GOOD-CODE-0001\n");
    assert.equal(blocked.code, 1, blocked.said);
    assert.ok(!blocked.calls.some((line) => /setup.ts join|up -d/.test(line)));
    assert.equal(blocked.calls.some((line) => line.endsWith("setup.ts retire")), state.retire === 2);
  }
  set({ known: 3, codex: true });
  const added = await run("GOOD-CODE-0001\n");
  assert.equal(added.code, 0, added.said);
  const at = (what: string) => added.calls.findIndex((line) => line.includes(what));
  assert.ok(at("stop runner") >= 0 && at("stop runner") < at("setup.ts retire") && at("setup.ts retire") < at("setup.ts join"));
});

test("incomplete local retirement asks for another removal, not another sign-in", { skip }, async (t) => {
  const { run, set } = pc(t);
  assert.equal((await run("GOOD-CODE-0001\n")).code, 0);
  set({ cleanup: 4 });
  const stopped = await run("REMOVE\n", ["-Do", "remove"]);
  assert.equal(stopped.code, 1, stopped.said);
  assert.match(stopped.said, /signed out.*task file records.*Run removal again/);
  assert.doesNotMatch(stopped.said, /Done\./);
  assert.ok(!stopped.calls.some((line) => line.includes("down --remove-orphans")));
  set({ known: 4 });
  const blocked = await run();
  assert.equal(blocked.code, 1);
  assert.match(blocked.said, /Run Remove Remy from this PC again/);
  assert.ok(!blocked.calls.some((line) => line.includes("setup.ts join")));
  set({});
  const again = await run("REMOVE\n", ["-Do", "remove"]);
  assert.equal(again.code, 0, again.said);
  const at = (what: string) => again.calls.findIndex((line) => line.includes(what));
  assert.ok(at("stop runner") >= 0 && at("stop runner") < at("setup.ts forget"));
  assert.ok(at("setup.ts join") < 0);
});
