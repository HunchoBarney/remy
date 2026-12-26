import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const TOOLS = ["git", "git-lfs", "gh", "node", "npm", "pnpm", "yarn", "bun", "python3", "uv", "cargo", "go", "swift", "ruby"] as const;
export type ToolName = (typeof TOOLS)[number];

export interface Tools {
  /** Folders to look for programs in, best first. */
  readonly path: string;
  readonly find: (name: ToolName) => string | undefined;
  readonly list: () => ReadonlyArray<{ readonly name: ToolName; readonly path?: string }>;
}

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The program a `PATH` finds first, as a shell looks for it. */
export const firstOnPath = (name: string, path = ""): string | undefined =>
  path.split(delimiter).filter(Boolean).map((folder) => join(folder, name)).find(executable);

const numbers = (version: string) => version.replace(/^v/, "").split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);

const newest = (folder: string, prefix = ""): string | undefined => {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => /^v?\d/.test(name) && name.replace(/^v/, "").startsWith(prefix));
  } catch {
    return undefined;
  }
  const [best] = names.sort((a, b) => {
    const [left, right] = [numbers(a), numbers(b)];
    for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return (right[index] ?? 0) - (left[index] ?? 0);
    return 0;
  });
  return best === undefined ? undefined : join(folder, best);
};

/** The version nvm's default alias names, or the newest one it installed. */
const nvmVersion = (home: string): string | undefined => {
  const versions = join(home, ".nvm", "versions", "node");
  let alias: string;
  try {
    alias = readFileSync(join(home, ".nvm", "alias", "default"), "utf8").trim();
  } catch {
    return newest(versions);
  }
  return (/^v?\d/.test(alias) ? newest(versions, alias.replace(/^v/, "")) : undefined) ?? newest(versions);
};

/**
 * Where a person's own tools usually are. A Mac app starts without his shell's PATH, and his shell's
 * start-up files may hold secrets, so the known places are checked instead of running or reading them.
 * Version managers are entered at the installed version: their shims need the settings left unread.
 */
const folders = (home: string): string[] => {
  const under = (base: string | undefined) => (base === undefined ? [] : [join(base, "bin")]);
  return [
    join(home, ".local", "bin"),
    ...under(nvmVersion(home)),
    ...under(newest(join(home, ".volta", "tools", "image", "node"))),
    join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    ...["node", "python", "ruby", "go", "bun"].flatMap((tool) => [
      ...under(newest(join(home, ".local", "share", "mise", "installs", tool))),
      ...under(newest(join(home, ".asdf", "installs", tool === "node" ? "nodejs" : tool === "go" ? "golang" : tool))),
    ]),
    ...under(newest(join(home, ".pyenv", "versions"))),
    ...under(newest(join(home, ".rbenv", "versions"))),
    join(home, "Library", "pnpm"),
    join(home, ".local", "share", "pnpm"),
    join(home, ".bun", "bin"),
    join(home, ".cargo", "bin"),
    join(home, "go", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/go/bin",
  ];
};

/** Apple's /usr/bin/git opens an install window when its command line tools are missing. */
const appleToolsMissing = () => {
  try {
    execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 5_000 });
    return false;
  } catch {
    return true;
  }
};

export const findTools = (userHome: string | undefined, inherited: string, platform: NodeJS.Platform = process.platform): Tools => {
  const known = (userHome === undefined ? [] : folders(userHome)).filter((folder) => existsSync(folder));
  const path = [...new Set([...known, ...inherited.split(delimiter).filter(Boolean)])];
  const find = (name: ToolName) => {
    const found = path.map((folder) => join(folder, name)).find(executable);
    return found === "/usr/bin/git" && platform === "darwin" && appleToolsMissing() ? undefined : found;
  };
  return {
    path: path.join(delimiter),
    find,
    list: () => TOOLS.map((name) => ({ name, path: find(name) })).map((tool) => (tool.path === undefined ? { name: tool.name } : { name: tool.name, path: tool.path })),
  };
};
