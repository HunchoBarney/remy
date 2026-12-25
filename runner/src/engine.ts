import type { Picture } from "./files.ts";
import type { Identity } from "./proc.ts";
import type { EventKind, RunSpec } from "./protocol.ts";

/** What a coding engine gets for one run. It edits files in `cwd` and reports; the runner does everything else. */
export interface EngineRun {
  /** Its prompt, like everything he adds, says where on this computer the files he sent with it are. */
  spec: RunSpec;
  cwd: string;
  /** The environment for anything the engine starts. It names the run, so a stop can find processes that left the tree. */
  env: Record<string, string>;
  /** The user it runs as, which owns `cwd`. */
  as?: Identity;
  /** Aborted by a stop, the time limit or the runner closing. The engine has ended everything it started when `run` settles. */
  signal: AbortSignal;
  /** The conversation to go on in: an earlier run's in the same workspace, or this run's own when it is tried `again`. */
  session?: string;
  /** The spec's, when the conversation doesn't have it yet or it changed. It goes ahead of the prompt. */
  context?: string;
  /** The runner restarted during this run, and the engine had already begun it. */
  again: boolean;
  /** What the person added before the restart. */
  said: string[];
  saveSession(session: string): void;
  /** The conversation has the context now, so the next run in it needn't bring it again. */
  gaveContext(): void;
  emit(kind: Extract<EventKind, "text" | "step" | "usage">, data: Record<string, unknown>): void;
  /**
   * It started a command. What the command prints stays on this computer, for him to open while it runs and later. One the
   * engine never ends is ended with the run.
   */
  began(command: string): Command;
  /** A value to take out of everything a command prints. */
  hide(secret: string): void;
  /** Puts one question to the person and waits. A stop rejects it. */
  ask(question: { title: string; detail?: string }): Promise<boolean>;
  /** The pictures that came with these words, for the model to see. */
  pictures(text: string): Picture[];
  /**
   * Calls `heard` with each message the person adds while the run works, which resolves once the files he sent with it are here.
   * Undefined takes no more, and says so to whoever sends one.
   */
  onSay(heard: ((text: Promise<string>) => void) | undefined): void;
}

export interface Command {
  printed(text: string): void;
  /** Without `how`, it was cut short. `all` is everything it printed, from an engine that may have passed on less. */
  ended(how?: { code?: number | null; ms?: number; all?: string | null }): void;
}

export interface Engine {
  /** Resolves with a short summary. A rejection fails the run with its message, which the person reads. */
  run(run: EngineRun): Promise<{ summary: string }>;
  /** Deletes a conversation, which has its own copy of what the commands in it printed. One that is gone already is fine. */
  forget?(session: string): Promise<void>;
  /** Ends anything the engine keeps between runs. */
  close?(): Promise<void>;
}
