#!/usr/bin/env node
// Bundles the adapter and the vendored T3 contracts it compiles against into one ESM file.
import * as esbuild from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const contracts = join(here, "../../../vendor/t3code/packages/contracts");
const outfile = process.argv[2] ?? join(here, "dist/remy-code-server-adapter.mjs");

await esbuild.build({
  entryPoints: [join(here, "src/main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minify: true,
  legalComments: "eof",
  nodePaths: [join(contracts, "node_modules")],
  alias: { "@t3tools/contracts": join(contracts, "src/index.ts") },
  banner: { js: "import { createRequire as __remyRequire } from 'node:module'; const require = __remyRequire(import.meta.url);" },
  logLevel: "warning",
});
console.log(outfile);
