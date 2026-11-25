import { readFileSync } from "node:fs";

const formFactor = process.argv[2] ?? "mobile";
const manifest = JSON.parse(
  readFileSync("lighthouse-report/manifest.json", "utf8"),
);
const pct = (score) => Math.round(score * 100);
const ms = (audit) => `${(audit.numericValue / 1000).toFixed(1)} s`;

const rows = manifest
  .filter((run) => run.isRepresentativeRun)
  .map((run) => {
    const { audits } = JSON.parse(readFileSync(run.jsonPath, "utf8"));
    const { pathname } = new URL(run.url);
    const s = run.summary;
    return `| ${pathname} | ${pct(s.performance)} | ${pct(s.accessibility)} | ${pct(s["best-practices"])} | ${pct(s.seo)} | ${ms(audits["first-contentful-paint"])} | ${ms(audits["largest-contentful-paint"])} | ${Math.round(audits["total-blocking-time"].numericValue)} ms | ${audits["cumulative-layout-shift"].numericValue.toFixed(3)} | ${ms(audits["speed-index"])} |`;
  });

const table = [
  `### Lighthouse, ${formFactor} (median of ${manifest.length / rows.length} runs)`,
  "",
  "| Page | Perf | A11y | Best practices | SEO | FCP | LCP | TBT | CLS | Speed Index |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows,
  "",
].join("\n");

console.log(table);
