import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TurnMode, TurnOutcome } from "../protocol.ts";
import type { SavedSetup } from "./setup.ts";

export interface Task {
  readonly threadId: string;
  readonly projectId: string;
  /** The person's own folder this task started from. */
  readonly root: string;
  readonly commonDir: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly baseCommit: string;
  readonly title: string;
  readonly createdAt: string;
  readonly commandId?: string;
  /** The engine knows its thread. Until then nothing has run in its worktree. */
  readonly launched: boolean;
  readonly updatedAt: string;
  readonly turnId: string;
  /** The turn it began with, which a repeated start is told again. */
  readonly firstTurnId: string;
  readonly mode: TurnMode;
  readonly model: string;
  readonly effort?: string;
  readonly outcome?: TurnOutcome;
  readonly lfs?: boolean;
  /** Where its branch was when its folder was removed. */
  readonly tip?: string;
}

interface Command {
  readonly at: number;
  readonly result: Record<string, unknown>;
}

interface Saved {
  version: 1;
  setups: Record<string, SavedSetup>;
  tasks: Record<string, Task>;
  commands: Record<string, Command>;
}

const KEPT_COMMANDS = 1_000;

/** What the harness must remember across a restart, in one small file replaced whole each time. */
export class State {
  private readonly file: string;
  private readonly saved: Saved;

  constructor(file: string) {
    this.file = file;
    this.saved = { version: 1, setups: {}, tasks: {}, commands: {} };
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const read = JSON.parse(text) as Partial<Saved>;
      if (read.version !== 1) throw new Error("unknown version");
      Object.assign(this.saved, read);
    } catch {
      // Worktrees and branches are still in the person's repository; keep the file for a look.
      renameSync(file, `${file}.unreadable`);
    }
  }

  private write() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const next = `${this.file}.next`;
    writeFileSync(next, JSON.stringify(this.saved), { mode: 0o600 });
    renameSync(next, this.file);
  }

  setup(projectId: string): SavedSetup {
    return this.saved.setups[projectId] ?? {};
  }

  saveSetup(projectId: string, setup: SavedSetup) {
    this.saved.setups[projectId] = setup;
    this.write();
  }

  get tasks(): Task[] {
    return Object.values(this.saved.tasks);
  }

  task(threadId: string): Task | undefined {
    return this.saved.tasks[threadId];
  }

  saveTask(task: Task) {
    this.saved.tasks[task.threadId] = task;
    this.write();
  }

  dropTask(threadId: string) {
    const commandId = this.saved.tasks[threadId]?.commandId;
    delete this.saved.tasks[threadId];
    if (commandId !== undefined) delete this.saved.commands[commandId];
    this.write();
  }

  command(commandId: string): Record<string, unknown> | undefined {
    const task = this.tasks.find((candidate) => candidate.commandId === commandId);
    if (task) return { turnId: task.firstTurnId, threadId: task.threadId };
    return this.saved.commands[commandId]?.result;
  }

  saveCommand(commandId: string, result: Record<string, unknown>) {
    const { commands } = this.saved;
    commands[commandId] = { at: Date.now(), result };
    const ids = Object.keys(commands);
    if (ids.length > KEPT_COMMANDS) {
      ids.sort((a, b) => commands[a]!.at - commands[b]!.at);
      for (const id of ids.slice(0, ids.length - KEPT_COMMANDS)) delete commands[id];
    }
    this.write();
  }
}
