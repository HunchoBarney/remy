#!/usr/bin/env node
// Assembles the Code server helper from the vendored T3 Code server: the
// upstream single-executable build plus only the runtime-external packages
// the Codex path loads. Run from a `pnpm install`ed vendor/t3code on the
// target platform with the Node version T3's build-exe requires.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const RUNTIME_EXTERNALS = ["undici", "zod", "node-pty", "@ff-labs/fff-node"];

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const vendorDir = resolve(flag("--vendor") ?? join(import.meta.dirname, "..", "t3code"));
const outDir = resolve(flag("--out") ?? "code-server-helper");
const serverDir = join(vendorDir, "apps/server");
const platformKey = `${process.platform}-${process.arch}`;

const binPath = [join(serverDir, "node_modules/.bin"), join(vendorDir, "node_modules/.bin"), process.env.PATH].join(":");
execFileSync(process.execPath, ["scripts/cli.ts", "build-exe"], {
  cwd: serverDir,
  stdio: "inherit",
  env: { ...process.env, PATH: binPath },
});

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "node_modules"), { recursive: true });
cpSync(join(serverDir, "dist-exe/t3"), join(outDir, "remy-code-server"));
// Remy's adapter bundle sits beside the executable, which runs it as `remy-code-server --remy-adapter`.
const adapter = flag("--adapter");
if (adapter !== undefined) cpSync(resolve(adapter), join(outDir, "remy-code-server-adapter.mjs"));

const copied = new Set();
const copyPackage = (name, fromDir) => {
  if (copied.has(name)) return;
  const require = createRequire(join(fromDir, "package.json"));
  let pkgDir;
  try {
    pkgDir = dirname(require.resolve(`${name}/package.json`));
  } catch {
    return false;
  }
  copied.add(name);
  cpSync(pkgDir, join(outDir, "node_modules", name), { recursive: true, dereference: true });
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  for (const dep of Object.keys(manifest.dependencies ?? {})) {
    if (copyPackage(dep, pkgDir) === false) throw new Error(`${name} needs ${dep}, which is not installed`);
  }
  for (const dep of Object.keys(manifest.optionalDependencies ?? {})) copyPackage(dep, pkgDir);
  return true;
};
for (const name of RUNTIME_EXTERNALS) {
  if (copyPackage(name, serverDir) === false) throw new Error(`${name} is not installed`);
}

const pty = join(outDir, "node_modules/node-pty");
for (const entry of readdirSync(join(pty, "prebuilds"))) {
  if (entry !== platformKey) rmSync(join(pty, "prebuilds", entry), { recursive: true });
}
for (const entry of ["src", "third_party", "scripts", "binding.gyp"]) rmSync(join(pty, entry), { recursive: true, force: true });

const sizeOf = (path) => {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((sum, entry) => sum + sizeOf(join(path, entry)), 0);
};
const report = {
  platform: platformKey,
  node: process.versions.node,
  executableBytes: sizeOf(join(outDir, "remy-code-server")),
  nodeModulesBytes: sizeOf(join(outDir, "node_modules")),
  totalBytes: sizeOf(outDir),
  packages: [...copied].sort(),
};
writeFileSync(join(outDir, "helper-size.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
