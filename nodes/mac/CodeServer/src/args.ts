import { resolve } from "node:path";

export interface Options {
  readonly baseDir: string;
  readonly allowedRoots: readonly string[];
  readonly serverEntry: string | undefined;
  readonly idleExitSeconds: number;
}

const DEFAULT_IDLE_EXIT_SECONDS = 120;

export const parseArgs = (argv: readonly string[]): Options => {
  let baseDir: string | undefined;
  const allowedRoots: string[] = [];
  let serverEntry: string | undefined;
  let idleExitSeconds = DEFAULT_IDLE_EXIT_SECONDS;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    index++;
    switch (flag) {
      case "--base-dir":
        baseDir = resolve(value);
        break;
      case "--allowed-root":
        allowedRoots.push(resolve(value));
        break;
      case "--server-entry":
        serverEntry = resolve(value);
        break;
      case "--idle-exit-seconds": {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds < 0) throw new Error("--idle-exit-seconds must be a number of seconds, 0 for never");
        idleExitSeconds = seconds;
        break;
      }
      default:
        throw new Error(`unknown option ${flag}`);
    }
  }
  if (!baseDir) throw new Error("--base-dir is required");
  if (allowedRoots.length === 0) throw new Error("at least one --allowed-root is required");
  return { baseDir, allowedRoots, serverEntry, idleExitSeconds };
};
