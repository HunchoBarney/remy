// Uploads the built site as a preview version of remy-website without
// deploying it. Preview versions bind the waitlist databases to separate test
// databases, so a form submitted on a preview never reaches real signups.
// Usage, after `pnpm build`: node scripts/upload-preview.mjs <alias>
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PREVIEW_DATABASES = {
  WAITLIST_DB: {
    database_name: "remy-waitlist-preview",
    database_id: "53ff344f-4276-4254-bc8e-3c01b3b5ae16",
  },
  RESERVATIONS_DB: {
    database_name: "remy-reservations-preview",
    database_id: "f4232c1b-c042-48dc-86f4-1fa2fa531454",
  },
};

const alias = process.argv[2];
if (!/^[a-z0-9-]+$/.test(alias ?? "")) {
  console.error("Usage: node scripts/upload-preview.mjs <alias>");
  process.exit(1);
}

const built = fileURLToPath(
  new URL("../dist/server/wrangler.json", import.meta.url),
);
const config = JSON.parse(readFileSync(built, "utf8"));
if (config.name !== "remy-website" || config.preview_urls !== true) {
  console.error("dist/server/wrangler.json is not a remy-website build.");
  process.exit(1);
}
const databases = config.d1_databases ?? [];
const unknown = databases.filter((db) => !PREVIEW_DATABASES[db.binding]);
if (unknown.length) {
  console.error(`No preview database for ${unknown.map((db) => db.binding)}.`);
  process.exit(1);
}
config.d1_databases = databases.map((db) => ({
  ...db,
  ...PREVIEW_DATABASES[db.binding],
}));
config.routes = [];
const previewConfig = built.replace(/wrangler\.json$/, "wrangler.preview.json");
writeFileSync(previewConfig, JSON.stringify(config));

const { status } = spawnSync(
  "pnpm",
  [
    "exec",
    "wrangler",
    "versions",
    "upload",
    "--config",
    previewConfig,
    "--preview-alias",
    alias,
  ],
  { stdio: "inherit", shell: process.platform === "win32" },
);
process.exit(status ?? 1);
