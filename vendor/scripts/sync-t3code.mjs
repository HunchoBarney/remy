#!/usr/bin/env node
// Vendors the T3 Code server subset at an upstream stable tag into
// vendor/t3code and re-applies Remy's patch series (vendor/t3code-patches)
// by rebasing it from the currently vendored upstream commit onto the new one.
//
//   node vendor/scripts/sync-t3code.mjs --tag v0.1.18            # move to a new tag
//   node vendor/scripts/sync-t3code.mjs --check                   # rebuild the pinned tag and diff
//
// Needs git and network access to github.com. Never touches anything outside
// vendor/t3code and vendor/t3code-patches.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
const SERVER_PACKAGE = "t3";
const EXCLUDED_WORKSPACES = new Set(["@t3tools/web"]);
const ROOT_PATHS = [
  ".gitattributes",
  ".gitignore",
  ".pnpmfile.cjs",
  "LICENSE",
  "TRADEMARK.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.effect.json",
  "vite.config.ts",
  "patches",
  "oxlint-plugin-t3code",
  "infra/task-cache",
  "scripts/package.json",
  "scripts/lib",
];

// Upstream test fixtures that Remy's .gitignore keeps out of the repository (TLS key material).
const EXCLUDED_PATTERNS = [":(exclude,glob)**/*.pem"];

const vendorRoot = resolve(import.meta.dirname, "..");
const vendorDir = join(vendorRoot, "t3code");
const patchDir = join(vendorRoot, "t3code-patches");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const check = args.includes("--check");
const allowPrerelease = args.includes("--allow-prerelease");

const git = (cwd, ...a) =>
  execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 2 ** 30 }).trim();
const gitQuiet = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore" });

const readPinned = () => {
  const path = join(vendorDir, "UPSTREAM.md");
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const tag = text.match(/^- Tag: `([^`]+)`/m)?.[1];
  const commit = text.match(/^- Commit: `([0-9a-f]{40})`/m)?.[1];
  return tag && commit ? { tag, commit } : undefined;
};

const pinned = readPinned();
const targetTag = check ? pinned?.tag : flag("--tag");
if (!targetTag) {
  console.error("usage: sync-t3code.mjs --tag vX.Y.Z | --check");
  process.exit(2);
}
if (!allowPrerelease && !/^v\d+\.\d+\.\d+$/.test(targetTag)) {
  console.error(`${targetTag} is not a stable tag (vX.Y.Z); pass --allow-prerelease to override`);
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "t3code-sync-"));
const upstream = join(work, "upstream");
mkdirSync(upstream);
gitQuiet(upstream, "init", "-q");
gitQuiet(upstream, "remote", "add", "origin", UPSTREAM_URL);
const fetchCommit = (ref) => {
  gitQuiet(upstream, "fetch", "-q", "--depth", "1", "origin", ref);
  return git(upstream, "rev-parse", "FETCH_HEAD^{commit}");
};
const targetCommit = fetchCommit(`refs/tags/${targetTag}`);
if (check && targetCommit !== pinned.commit) {
  console.error(`${targetTag} now resolves to ${targetCommit}, but UPSTREAM.md pins ${pinned.commit}`);
  process.exit(1);
}
const baseCommit = pinned && !check ? fetchCommit(pinned.commit) : targetCommit;

const showJson = (commit, path) => JSON.parse(git(upstream, "show", `${commit}:${path}`));
const subsetPaths = (commit) => {
  const dirs = git(upstream, "ls-tree", "-d", "--name-only", commit, "apps/", "packages/").split("\n");
  const byName = new Map();
  for (const dir of dirs) {
    try {
      byName.set(showJson(commit, `${dir}/package.json`).name, dir);
    } catch {}
  }
  const keep = new Set();
  const queue = [SERVER_PACKAGE];
  while (queue.length) {
    const name = queue.pop();
    if (keep.has(name) || EXCLUDED_WORKSPACES.has(name)) continue;
    const dir = byName.get(name);
    if (!dir) throw new Error(`workspace package ${name} not found at ${commit}`);
    keep.add(name);
    const manifest = showJson(commit, `${dir}/package.json`);
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [dep, spec] of Object.entries(manifest[field] ?? {})) {
        if (String(spec).startsWith("workspace:")) queue.push(dep);
      }
    }
  }
  return [...ROOT_PATHS, ...[...keep].map((name) => byName.get(name))].sort();
};

const tree = join(work, "tree");
mkdirSync(tree);
gitQuiet(tree, "init", "-q");
gitQuiet(tree, "config", "user.name", "Remy vendor sync");
gitQuiet(tree, "config", "user.email", "vendor-sync@invalid");
gitQuiet(tree, "config", "core.autocrlf", "false");
const commitSubset = (commit, tag, parent) => {
  for (const entry of readdirSync(tree)) if (entry !== ".git") rmSync(join(tree, entry), { recursive: true, force: true });
  const paths = subsetPaths(commit);
  const tar = execFileSync("git", ["archive", commit, "--", ...paths, ...EXCLUDED_PATTERNS], { cwd: upstream, maxBuffer: 2 ** 31 });
  execFileSync("tar", ["-x", "-C", tree], { input: tar, maxBuffer: 2 ** 31 });
  gitQuiet(tree, "add", "-A", "-f");
  if (parent) gitQuiet(tree, "checkout", "-q", "--orphan", `upstream-${tag}`);
  gitQuiet(tree, "commit", "-q", "--allow-empty", "-m", `upstream ${tag} ${commit}`);
  return { sha: git(tree, "rev-parse", "HEAD"), paths };
};

const patches = existsSync(patchDir)
  ? readdirSync(patchDir).filter((f) => f.endsWith(".patch")).sort().map((f) => join(patchDir, f))
  : [];
const base = commitSubset(baseCommit, pinned && !check ? pinned.tag : targetTag, false);
gitQuiet(tree, "branch", "-M", "remy");
for (const patch of patches) {
  try {
    gitQuiet(tree, "am", "-q", "--3way", "--keep-cr", patch);
  } catch {
    console.error(`patch ${patch} does not apply to the vendored base; resolve it in ${tree}`);
    process.exit(1);
  }
}
let result = base;
if (baseCommit !== targetCommit) {
  const remyHead = git(tree, "rev-parse", "remy");
  const target = commitSubset(targetCommit, targetTag, true);
  gitQuiet(tree, "checkout", "-q", "remy");
  try {
    gitQuiet(tree, "rebase", "-q", "--onto", target.sha, base.sha, "remy");
  } catch {
    console.error(`the patch series conflicts with ${targetTag}; resolve the rebase in ${tree}, then rerun`);
    process.exit(1);
  }
  result = target;
  void remyHead;
}

const upstreamMd = `# Vendored upstream: T3 Code server

- Project: [pingdotgg/t3code](https://github.com/pingdotgg/t3code), MIT License, Copyright (c) 2026 T3 Tools Inc. See [LICENSE](LICENSE).
- Tag: \`${targetTag}\`
- Commit: \`${targetCommit}\`
- Synced by \`vendor/scripts/sync-t3code.mjs\`; Remy's changes are the patch series in \`vendor/t3code-patches\`, described in \`vendor/REMY-PATCHES.md\`.

This directory is an unofficial, modified copy of part of the T3 Code source. Remy is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. T3 names and logos are T3 Tools' trademarks (see [TRADEMARK.md](TRADEMARK.md)); Remy does not use them as its branding.

Do not edit files here by hand: change or add a patch in \`vendor/t3code-patches\` and run the sync script.

## Included paths

Everything else in the upstream repository (the web, desktop and mobile apps, marketing, assets, the relay infrastructure and most scripts) is left out, as are \`*.pem\` test fixtures (a self-signed localhost key and certificate for T3's peer-pairing tests), which Remy's .gitignore keeps out of the repository.

${result.paths.map((p) => `- \`${p}\``).join("\n")}

## Patch series

${patches.length === 0 ? "None." : patches.map((p) => `- \`${p.split("/").pop()}\``).join("\n")}
`;

const out = join(work, "out");
mkdirSync(out);
execFileSync("tar", ["-x", "-C", out], { input: execFileSync("git", ["archive", "HEAD"], { cwd: tree, maxBuffer: 2 ** 31 }), maxBuffer: 2 ** 31 });
writeFileSync(join(out, "UPSTREAM.md"), upstreamMd);

if (check) {
  const walk = (dir, prefix = "") =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
    );
  const expected = new Set(walk(out));
  const repoRoot = resolve(vendorRoot, "..");
  const tracked = new Map(
    git(repoRoot, "ls-files", "-s", "-z", "--", "vendor/t3code")
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [meta, f] = entry.split("\t");
        return [f.slice("vendor/t3code/".length), meta.split(" ")[0]];
      }),
  );
  const problems = [];
  for (const f of expected) {
    if (!tracked.has(f)) problems.push(`missing: ${f}`);
    else if (!readFileSync(join(out, f)).equals(readFileSync(join(vendorDir, f)))) problems.push(`changed: ${f}`);
    else if ((statSync(join(out, f)).mode & 0o100 ? "100755" : "100644") !== tracked.get(f)) problems.push(`mode: ${f}`);
  }
  for (const f of tracked.keys()) if (!expected.has(f)) problems.push(`extra: ${f}`);
  if (problems.length > 0) {
    console.error(problems.slice(0, 50).join("\n"));
    console.error(`vendor/t3code differs from ${targetTag} plus the patch series in ${problems.length} file(s)`);
    process.exit(1);
  }
  console.log(`vendor/t3code matches ${targetTag} (${targetCommit}) plus ${patches.length} patch(es): ${expected.size} files`);
} else {
  rmSync(vendorDir, { recursive: true, force: true });
  cpSync(out, vendorDir, { recursive: true });
  if (patches.length > 0) {
    rmSync(patchDir, { recursive: true, force: true });
    mkdirSync(patchDir);
    execFileSync("git", ["format-patch", "-q", "--zero-commit", "--no-signature", "--no-stat", "-o", patchDir, `${result.sha}..remy`], { cwd: tree });
  }
  console.log(`vendored ${targetTag} (${targetCommit}) with ${patches.length} patch(es) into ${vendorDir}`);
}
rmSync(work, { recursive: true, force: true });
