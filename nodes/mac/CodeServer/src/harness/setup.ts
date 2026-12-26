import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Commands the person approved for a project, exactly as he saw them. */
export interface SavedSetup {
  readonly install?: string;
  readonly test?: string;
}

export interface Setup extends SavedSetup {
  readonly suggestedInstall?: string;
  readonly suggestedTest?: string;
}

const LOCKFILES: ReadonlyArray<readonly [string, string, string]> = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile", "pnpm"],
  ["yarn.lock", "yarn install --immutable", "yarn"],
  ["bun.lock", "bun install --frozen-lockfile", "bun run"],
  ["bun.lockb", "bun install --frozen-lockfile", "bun run"],
  ["package-lock.json", "npm ci", "npm"],
  ["npm-shrinkwrap.json", "npm ci", "npm"],
];

const OTHERS: ReadonlyArray<readonly [string, string | undefined, string]> = [
  ["uv.lock", "uv sync --frozen", "uv run pytest"],
  ["Cargo.toml", "cargo fetch", "cargo test"],
  ["go.mod", "go mod download", "go test ./..."],
  ["Package.swift", undefined, "swift test"],
  ["Gemfile.lock", "bundle install", "bundle exec rake test"],
];

const suggestion = (install: string | undefined, test: string | undefined) => ({
  ...(install ? { suggestedInstall: install } : {}),
  ...(test ? { suggestedTest: test } : {}),
});

/** What this project most likely needs, from its own files. Only ever offered, never run. */
export const suggestSetup = (root: string): Pick<Setup, "suggestedInstall" | "suggestedTest"> => {
  const has = (name: string) => existsSync(join(root, name));
  if (has("package.json")) {
    const [, install, runner] = LOCKFILES.find(([name]) => has(name)) ?? ["", undefined, "npm"];
    let test: unknown;
    try {
      test = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: unknown } }).scripts?.test;
    } catch {
      return suggestion(install, undefined);
    }
    const usable = typeof test === "string" && !test.includes("no test specified");
    return suggestion(install, usable ? `${runner} test` : undefined);
  }
  const other = OTHERS.find(([name]) => has(name));
  return other ? suggestion(other[1], other[2]) : {};
};
