#!/usr/bin/env node
// Fails when the built Code server helper still carries code Remy's patch series removes.
// Pass the staged executable, a built dist directory, or single files; every file is read as bytes.
//
//   node vendor/scripts/check-helper-bundle.mjs <helper-or-dist>...
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Each marker belongs only to code a patch removes; see vendor/REMY-PATCHES.md.
const FORBIDDEN = [
  { marker: "account/login/start", why: "Codex's own login (0002)" },
  { marker: ".credentials.json", why: "Claude's credential file (0003)" },
  { marker: "/reset_rate_limits", why: "Claude reset-credit redemption (0003)" },
  { marker: "claude-agent-sdk", why: "Claude agent SDK (0003)" },
  { marker: "ingest.t3.codes", why: "T3 telemetry endpoint (0004)" },
  { marker: "phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m", why: "T3 telemetry project key (0004)" },
];

const files = [];
const collect = (path) => {
  const st = statSync(path);
  if (st.isDirectory()) {
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules" || entry.endsWith(".map")) continue;
      collect(join(path, entry));
    }
  } else files.push(path);
};
const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("usage: check-helper-bundle.mjs <helper-or-dist>...");
  process.exit(2);
}
for (const target of targets) collect(target);

const found = [];
let bytes = 0;
for (const file of files) {
  const data = readFileSync(file);
  bytes += data.length;
  for (const { marker, why } of FORBIDDEN) {
    if (data.includes(Buffer.from(marker))) found.push(`${file}: "${marker}" (${why})`);
  }
}
if (found.length > 0) {
  console.error(`helper bundle carries removed code:\n${found.join("\n")}`);
  process.exit(1);
}
console.log(`helper bundle clean: ${FORBIDDEN.length} markers absent from ${files.length} file(s), ${bytes} bytes`);
