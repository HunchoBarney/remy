import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import {
  contentSecurityPolicy,
  inlineScriptHashes,
  securityHeaders,
} from "../src/lib/security-headers.ts";
import { isStagingBillingPreview } from "../src/lib/staging-billing.ts";

const { vars = {} } = JSON.parse(
  readFileSync("dist/server/wrangler.json", "utf8"),
);

const lines = ["/*"];
for (const [name, value] of Object.entries(securityHeaders)) {
  lines.push(`  ${name}: ${value}`);
}
if (isStagingBillingPreview(vars)) {
  lines.push("  X-Robots-Tag: noindex, nofollow");
}
const pages = readdirSync("dist/client", { recursive: true })
  .filter((file) => file.endsWith(".html"))
  .map((file) => file.replaceAll("\\", "/"))
  .sort();
for (const file of pages) {
  const html = readFileSync(`dist/client/${file}`, "utf8").replaceAll(
    / nonce="[^"]*"/g,
    "",
  );
  writeFileSync(`dist/client/${file}`, html);
  lines.push(
    `/${file.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, "")}`,
    `  Content-Security-Policy: ${contentSecurityPolicy(await inlineScriptHashes(html))}`,
  );
}
writeFileSync("dist/client/_headers", `${lines.join("\n")}\n`);
console.log(`_headers: ${pages.length} pages`);
