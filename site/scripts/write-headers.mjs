import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import {
  contentSecurityPolicy,
  securityHeaders,
} from "../src/lib/security-headers.ts";

const lines = ["/*"];
for (const [name, value] of Object.entries(securityHeaders)) {
  lines.push(`  ${name}: ${value}`);
}
const pages = readdirSync("dist/client", { recursive: true })
  .filter((file) => file.endsWith(".html"))
  .sort();
for (const file of pages) {
  const html = readFileSync(`dist/client/${file}`, "utf8");
  lines.push(
    `/${file.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, "")}`,
    `  Content-Security-Policy: ${await contentSecurityPolicy(html)}`,
  );
}
writeFileSync("dist/client/_headers", `${lines.join("\n")}\n`);
console.log(`_headers: ${pages.length} pages`);
