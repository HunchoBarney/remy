import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangedFile } from "./changes.ts";
import type { Ran } from "./commands.ts";

export interface TestPlan {
  readonly line: string;
  readonly scopeUsed: "affected" | "all";
  readonly why: string;
  /** What to run unless that surely ran a test. */
  readonly instead?: TestPlan;
}

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
/** Test runners read these before anything else, so a change there can matter everywhere. */
const SETTINGS = /(?:^|\/)[^/]*(?:config|setup)[^/]*\.[cm]?[jt]s$/i;
const MAX_FILES = 200;

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/** Whether the test runner's own summary counts a test that ran. Finding none can end like a pass, in words that change with each version. */
export const ranSome = ({ tail }: Ran): boolean => /^\s*Tests:?\s.*\b[1-9]\d* (?:passed|failed)\b/m.test(tail);

/** Which test runner a project's saved command comes down to, when that is beyond doubt. */
const runnerOf = (folder: string, line: string): "vitest" | "jest" | undefined => {
  let script = line.trim();
  if (/^(?:npm|pnpm|yarn|bun)(?: run)? test$/.test(script)) {
    try {
      const { scripts } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
      // What runs around the tests can matter to them.
      if (scripts?.pretest !== undefined || scripts?.posttest !== undefined) return undefined;
      script = typeof scripts?.test === "string" ? scripts.test.trim() : "";
    } catch {
      return undefined;
    }
  }
  const plain = script.replace(/^(?:npx|pnpm exec|yarn|bunx) /, "");
  const runner = /^vitest(?: run)?$/.test(plain) ? "vitest" : plain === "jest" ? "jest" : undefined;
  return runner && existsSync(join(folder, "node_modules", ".bin", runner)) ? runner : undefined;
};

/** What to run for a task's changes: only the tests that depend on them where the test runner can tell, or else all. */
export const planTests = (folder: string, line: string, scope: "affected" | "all", changed: readonly ChangedFile[]): TestPlan => {
  const all = (why: string): TestPlan => ({ line, scopeUsed: "all", why });
  if (scope === "all") return all("You asked for everything.");
  if (changed.length === 0) return all("Nothing has changed yet, so this ran everything.");
  const runner = runnerOf(folder, line);
  if (!runner) return all("This project's test command can't pick out what changed, so this ran everything.");
  const other = changed.find(({ path, oldPath, status }) => status === "deleted" || oldPath !== undefined || !SOURCE.test(path) || SETTINGS.test(path));
  if (other) return all(`${other.path} can affect any test, so this ran everything.`);
  if (changed.length > MAX_FILES) return all("Too many files changed to pick tests, so this ran everything.");
  const files = changed.map(({ path }) => quoted(`./${path}`)).join(" ");
  const tool = runner === "vitest" ? `./node_modules/.bin/vitest related --run --reporter=default ${files}` : `./node_modules/.bin/jest --reporters=default --findRelatedTests ${files}`;
  const which = changed.length === 1 ? "file" : `${changed.length} files`;
  return {
    line: tool,
    scopeUsed: "affected",
    why: `Only the tests that import the ${which} this task changed.`,
    instead: all(`No test imports the ${which} this task changed, so this ran everything.`),
  };
};
