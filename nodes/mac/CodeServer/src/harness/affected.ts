import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangedFile } from "./changes.ts";

export interface TestPlan {
  readonly line: string;
  readonly scopeUsed: "affected" | "all";
  readonly why: string;
}

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
/** Test runners read these before anything else, so a change there can matter everywhere. */
const SETTINGS = /(?:^|\/)[^/]*(?:config|setup)[^/]*\.[cm]?[jt]s$/i;
const MAX_FILES = 200;

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/** Which test runner a project's saved command comes down to, when that is beyond doubt. */
const runnerOf = (folder: string, line: string): "vitest" | "jest" | undefined => {
  let script = line.trim();
  if (/^(?:npm|pnpm|yarn|bun)(?: run)? test$/.test(script)) {
    try {
      const { scripts } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { scripts?: { test?: unknown } };
      script = typeof scripts?.test === "string" ? scripts.test.trim() : "";
    } catch {
      return undefined;
    }
  }
  const plain = script.replace(/^(?:npx|pnpm exec|yarn|bunx) /, "");
  if (/^vitest(?: run)?$/.test(plain)) return "vitest";
  return plain === "jest" ? "jest" : undefined;
};

/** What to run for a task's changes: only the tests that depend on them where the test runner can tell, or else all. */
export const planTests = (folder: string, line: string, scope: "affected" | "all", changed: readonly ChangedFile[]): TestPlan => {
  const all = (why: string): TestPlan => ({ line, scopeUsed: "all", why });
  if (scope === "all") return all("You asked for everything.");
  if (changed.length === 0) return all("Nothing has changed yet, so this ran everything.");
  const runner = runnerOf(folder, line);
  const code = changed.filter(({ path }) => !path.endsWith(".md"));
  if (!runner || code.length === 0) return all("This project's test command can't pick out what changed, so this ran everything.");
  const other = code.find(({ path, oldPath, status }) => status === "deleted" || oldPath !== undefined || !SOURCE.test(path) || SETTINGS.test(path));
  if (other) return all(`${other.path} can affect any test, so this ran everything.`);
  if (code.length > MAX_FILES) return all("Too many files changed to pick tests, so this ran everything.");
  const files = code.map(({ path }) => quoted(`./${path}`)).join(" ");
  const tool = runner === "vitest" ? `./node_modules/.bin/vitest related --run --passWithNoTests ${files}` : `./node_modules/.bin/jest --passWithNoTests --findRelatedTests ${files}`;
  return { line: tool, scopeUsed: "affected", why: `These are the tests that use the ${code.length === 1 ? "file" : `${code.length} files`} this task changed.` };
};
