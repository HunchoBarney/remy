#!/usr/bin/env node
// Gets everything the Code rig runs into one cache folder. Safe to run again: a step whose inputs
// have not changed is skipped. README.md says what lands where.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, constants, copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");

const SWIFT = {
  version: "6.4.4",
  url: "https://download.swift.org/swift-6.4.4-release/ubuntu2404/swift-6.4.4-RELEASE/swift-6.4.4-RELEASE-ubuntu24.04.tar.gz",
  // Taken from the tarball after checking its signature against key 52BB7E3DE28A71BE22EC05FFEF80A866B47A981F (Swift 6.x).
  sha256: "d43c5cd756284117b617ffc7a2bfa262073c2777eb13c26ef5f2fc68b6e28ef6",
};
const NODE = {
  version: "26.14.0",
  url: "https://nodejs.org/dist/v26.14.0/node-v26.14.0-linux-x64.tar.gz",
  sha256: "a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c",
};
const PNPM = {
  version: "12.26.0",
  url: "https://registry.npmjs.org/pnpm/-/pnpm-12.26.0.tgz",
  sha512: "W05eCOcD3LyL/gkedH0c9ws0Sdlto5E3sFDLSQTz6qTOPPnkX7CaMpCmTwPY6LNw+VuQ75qTf9APs5+DNINFqQ==",
};
const SWIFT_APT = ["binutils", "git", "libc6-dev", "libgcc-13-dev", "libstdc++-13-dev", "libcurl4t64", "libedit2", "libncurses6",
  "libpython3.12t64", "libsqlite3-0", "libxml2", "tzdata", "zlib1g-dev"];

export const cacheDir = () => resolve(process.env.REMY_RIG_CACHE || join(here, ".cache"));

const files = (path) => {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => !["node_modules", "dist", ".build", ".git"].includes(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => (entry.isDirectory() ? files(join(path, entry.name)) : entry.isFile() ? [join(path, entry.name)] : []));
};

const hashOf = (salt, ...paths) => {
  const hash = createHash("sha256").update(salt);
  for (const path of paths) for (const file of files(path)) hash.update(`\0${relative(repo, file)}\0`).update(readFileSync(file));
  return hash.digest("hex").slice(0, 16);
};

const executable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const onPath = (name) => (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, name)).find(executable);

/** Where each piece is for the sources now checked out, whether or not it is built yet. */
export const layout = () => {
  const cache = cacheDir();
  const vendor = join(repo, "vendor/t3code");
  const adapterSource = join(repo, "nodes/mac/CodeServer");
  const engine = join(cache, "engine", hashOf(`node ${NODE.version} pnpm ${PNPM.version}`, vendor));
  const adapterHash = hashOf("adapter", join(adapterSource, "src"), join(adapterSource, "build.mjs"), join(adapterSource, "package-lock.json"), join(repo, "runner/src"), join(vendor, "packages/contracts/src"));
  const bridgeHash = hashOf(`swift ${SWIFT.version}`, join(here, "bridge"), join(repo, "nodes/mac/RemyCode/Package.swift"), join(repo, "nodes/mac/RemyCode/Sources"));
  const node = join(cache, `node-${NODE.version}`);
  return {
    cache, engine, adapterSource,
    nodeDir: node,
    node: join(node, "bin/node"),
    pnpm: join(cache, `pnpm-${PNPM.version}`, "bin/pnpm.mjs"),
    serverEntry: join(engine, "vendor/t3code/apps/server/dist/bin.mjs"),
    engineReady: join(engine, ".ready"),
    adapter: join(cache, "adapter", `${adapterHash}.mjs`),
    bridge: join(cache, "bridge", `code-bridge-${bridgeHash}`),
    tls: join(cache, "tls"),
  };
};

/** The built pieces, or a plain error when the checkout has moved on since the last setup. */
export const built = () => {
  const at = layout();
  const missing = [at.node, at.engineReady, at.adapter, at.bridge, join(at.tls, "ca.crt")].filter((path) => !existsSync(path));
  if (missing.length > 0) throw new Error("The Code rig is not set up for this checkout. Run: node e2e/code/setup.mjs");
  return at;
};

const started = Date.now();
const say = (text) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s] ${text}`);

class Failure extends Error {}

const run = (what, command, args, options = {}) =>
  new Promise((done, fail) => {
    const log = join(cacheDir(), "logs", `${what.replaceAll(/[^a-z0-9]+/gi, "-")}.log`);
    mkdirSync(dirname(log), { recursive: true });
    const output = createWriteStream(log);
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output.write(chunk);
        tail = (tail + chunk).slice(-4000);
      });
    }
    child.once("error", (error) => fail(new Failure(`${what} could not run: ${error.message}`)));
    child.once("close", (code) => {
      output.end();
      if (code === 0) return done();
      const lines = tail.split("\n").map((line) => line.trim()).filter(Boolean);
      const reason = lines.find((line) => /\berror\b/i.test(line)) ?? lines.at(-1) ?? `exit ${code}`;
      fail(new Failure(`${what} failed: ${reason} (log: ${log})`));
    });
  });

const digest = async (path, algorithm, encoding) => {
  const hash = createHash(algorithm);
  await pipeline(createReadStream(path), hash);
  return hash.digest(encoding);
};

const fetchTo = async (what, { url, sha256, sha512 }, into) => {
  const archive = `${into}.download`;
  mkdirSync(dirname(archive), { recursive: true });
  const response = await fetch(url).catch((error) => {
    throw new Failure(`${what} could not be downloaded: ${error.cause?.message ?? error.message}`);
  });
  if (!response.ok) throw new Failure(`${what} could not be downloaded: HTTP ${response.status} from ${url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
  const matches = sha256 ? (await digest(archive, "sha256", "hex")) === sha256 : (await digest(archive, "sha512", "base64")) === sha512;
  if (!matches) {
    rmSync(archive);
    throw new Failure(`${what} does not match its pinned checksum; nothing was installed.`);
  }
  const next = `${into}.next`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  await run(`unpack ${what}`, "tar", ["-xzf", archive, "-C", next, "--strip-components=1"]);
  rmSync(archive);
  rmSync(into, { recursive: true, force: true });
  renameSync(next, into);
};

const installSwiftLibraries = async () => {
  const missing = SWIFT_APT.filter((name) => !/^ii/.test(spawnSync("dpkg-query", ["-W", "-f=${db:Status-Abbrev}", name], { encoding: "utf8" }).stdout ?? ""));
  if (missing.length === 0) return;
  say(`Installing system packages Swift needs: ${missing.join(" ")}`);
  const root = process.getuid() === 0;
  const apt = (...args) => run("apt-get", root ? "apt-get" : "sudo", root ? args : ["-n", "apt-get", ...args], { env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  await apt("update");
  await apt("install", "-y", "--no-install-recommends", ...missing);
};

const swift = async (cache) => {
  const own = onPath("swift");
  if (own) return own;
  const dir = join(cache, `swift-${SWIFT.version}`);
  const bin = join(dir, "usr/bin/swift");
  if (!existsSync(bin)) {
    const release = readFileSync("/etc/os-release", "utf8");
    if (process.arch !== "x64" || !/VERSION_ID="24\.04"/.test(release)) {
      throw new Failure("Swift is not on PATH, and this setup only knows how to install it on Ubuntu 24.04 x64.");
    }
    say(`Swift ${SWIFT.version}: downloading 1.1 GB`);
    await fetchTo("Swift", SWIFT, dir);
  }
  await installSwiftLibraries();
  return bin;
};

const certificates = (dir) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const openssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  writeFileSync(join(dir, "names.cnf"), "subjectAltName=DNS:auth.openai.com,DNS:api.openai.com\n");
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=Remy rig", "-keyout", "ca.key", "-out", "ca.next",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=auth.openai.com", "-keyout", "server.key", "-out", "server.csr");
  openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.next", "-CAkey", "ca.key", "-CAcreateserial", "-days", "3650", "-extfile", "names.cnf", "-out", "server.crt");
  for (const spent of ["ca.key", "ca.srl", "server.csr", "names.cnf"]) rmSync(join(dir, spent), { force: true });
  renameSync(join(dir, "ca.next"), join(dir, "ca.crt"));
};

export const setup = async () => {
  const at = layout();
  mkdirSync(at.cache, { recursive: true });
  const step = async (name, path, work) => {
    if (existsSync(path)) return say(`${name}: ready`);
    say(`${name}: working`);
    await work();
    say(`${name}: done`);
  };
  const env = {
    ...process.env,
    PATH: `${join(at.nodeDir, "bin")}:${process.env.PATH}`,
    npm_config_cache: join(at.cache, "npm"),
    npm_config_store_dir: join(at.cache, "pnpm-store"),
    CI: "1",
  };
  await step(`Node ${NODE.version}`, at.node, () => fetchTo("Node", NODE, at.nodeDir));
  await step(`pnpm ${PNPM.version}`, at.pnpm, () => fetchTo("pnpm", PNPM, dirname(dirname(at.pnpm))));

  const engineSource = join(at.engine, "vendor/t3code");
  await step("T3 server", at.engineReady, async () => {
    rmSync(at.engine, { recursive: true, force: true });
    mkdirSync(engineSource, { recursive: true });
    cpSync(join(repo, "vendor/t3code"), engineSource, {
      recursive: true, verbatimSymlinks: true, filter: (path) => !["node_modules", "dist"].includes(path.split("/").at(-1)),
    });
    await run("T3 server install", at.node, [at.pnpm, "install", "--frozen-lockfile", "--ignore-scripts", "--store-dir", join(at.cache, "pnpm-store"),
      "--filter", "t3...", "--filter", "@t3tools/scripts"], { cwd: engineSource, env });
    const server = join(engineSource, "apps/server");
    await run("T3 server build", join(server, "node_modules/.bin/vp"), ["pack"], { cwd: server, env: { ...env, PATH: `${join(server, "node_modules/.bin")}:${env.PATH}` } });
    writeFileSync(at.engineReady, "");
  });

  await step("Adapter", at.adapter, async () => {
    // Built beside the engine's own copy of vendor/t3code, at the same relative path as in the repo. So is what it takes from the runner.
    const work = join(at.engine, "nodes/mac/CodeServer");
    mkdirSync(work, { recursive: true });
    for (const name of ["src", "build.mjs", "package.json", "package-lock.json", "tsconfig.json"]) {
      rmSync(join(work, name), { recursive: true, force: true });
      cpSync(join(at.adapterSource, name), join(work, name), { recursive: true });
    }
    const shared = join(at.engine, "runner/src");
    rmSync(shared, { recursive: true, force: true });
    cpSync(join(repo, "runner/src"), shared, { recursive: true });
    await run("Adapter install", join(at.nodeDir, "bin/npm"), ["ci", "--no-audit", "--no-fund"], { cwd: work, env });
    mkdirSync(dirname(at.adapter), { recursive: true });
    await run("Adapter build", at.node, ["build.mjs", `${at.adapter}.next.mjs`], { cwd: work, env });
    renameSync(`${at.adapter}.next.mjs`, at.adapter);
  });

  await step("Bridge", at.bridge, async () => {
    const compiler = await swift(at.cache);
    const scratch = join(at.cache, "bridge-build", createHash("sha256").update(repo).digest("hex").slice(0, 12));
    const sources = files(join(repo, "nodes/mac/RemyCode/Sources")).map((path) => readFileSync(path, "utf8")).join("\n");
    const flags = /\beditingEnabled\s*:/.test(sources) ? ["-Xswiftc", "-DEDITING_OPTION"] : [];
    await run("Bridge build", compiler, ["build", "--package-path", join(here, "bridge"), "--scratch-path", scratch, "--static-swift-stdlib", ...flags],
      { env: { ...process.env, PATH: `${dirname(compiler)}:${process.env.PATH}` } });
    mkdirSync(dirname(at.bridge), { recursive: true });
    copyFileSync(join(scratch, "debug/code-bridge"), `${at.bridge}.next`);
    renameSync(`${at.bridge}.next`, at.bridge);
  });

  await step("Local stand-in certificates", join(at.tls, "ca.crt"), async () => certificates(at.tls));
  say(`Ready in ${at.cache}`);
  return at;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await setup();
  } catch (error) {
    console.error(`Setup stopped: ${error.message.split("\n")[0]}`);
    process.exit(1);
  }
}
