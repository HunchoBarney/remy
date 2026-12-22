import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Adapter } from "./adapter.ts";
import { parseArgs, type Options } from "./args.ts";
import { Diagnostics } from "./diagnostics.ts";
import { LineSplitter } from "./jsonl.ts";

const USAGE =
  "usage: remy-code-server --base-dir <dir> --allowed-root <path> [--allowed-root <path> ...] [--server-entry <path>] [--idle-exit-seconds <n>] [--worktrees <dir>] [--user-home <dir>] [--max-running <n>]";

/** Runs the helper on this process's stdio until shutdown, end of input or idle exit. */
export const main = (argv: readonly string[]) => {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`remy-code-server: ${error instanceof Error ? error.message : "bad arguments"}\n${USAGE}\n`);
    process.exit(2);
  }
  const diagnostics = new Diagnostics();
  let exiting = false;
  const exit = (code: number) => {
    if (exiting) return;
    exiting = true;
    process.stdin.pause();
    setImmediate(() => process.stdout.write("", () => process.exit(code)));
  };
  const adapter = new Adapter({
    options,
    diagnostics,
    write: (line) => process.stdout.write(line),
    exit,
  });
  const stop = () => void adapter.endOfInput();
  process.stdout.on("error", stop);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);
  process.on("exit", () => adapter.abandon());
  process.on("uncaughtException", (error) => {
    diagnostics.log(`fatal: ${error.name}`);
    adapter.abandon();
    process.exit(1);
  });

  const splitter = new LineSplitter();
  process.stdin.on("data", (chunk: Buffer) => {
    for (const line of splitter.push(chunk)) adapter.receive(line);
  });
  process.stdin.on("end", () => {
    for (const line of splitter.finish()) adapter.receive(line);
    stop();
  });
};

const self = fileURLToPath(import.meta.url);
const invokedAs = (path: string | undefined) => {
  try {
    return path !== undefined && realpathSync(path) === self;
  } catch {
    return false;
  }
};
const marker = process.argv.indexOf("--remy-adapter");
if (marker !== -1) main(process.argv.slice(marker + 1));
else if (invokedAs(process.argv[1])) main(process.argv.slice(2));
