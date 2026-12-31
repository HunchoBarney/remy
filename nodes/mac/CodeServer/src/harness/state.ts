import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fail, type TurnMode, type TurnOutcome } from "../protocol.ts";
import type { SavedSetup } from "./setup.ts";

export const newTurnId = () => `turn-${randomUUID()}`;

/** A pull request by its address, which also names its repository. */
export interface Seen {
  readonly number: number;
  readonly url: string;
}

export interface Task {
  readonly threadId: string;
  readonly projectId: string;
  /** The person's own folder this task started from. */
  readonly root: string;
  readonly commonDir: string;
  /** The repository it was given for (`repositoryAt`). Its folder is made in no other one. */
  readonly repository?: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly baseCommit: string;
  readonly pinned?: true;
  readonly title: string;
  readonly createdAt: string;
  readonly commandId?: string;
  /** Its worktree is there. */
  readonly ready?: boolean;
  /** The engine knows its thread. Until then nothing has run in its worktree. */
  readonly launched: boolean;
  readonly updatedAt: string;
  readonly turnId?: string;
  /** The turn it began with, which a repeated start is told again. */
  readonly firstTurnId: string;
  readonly mode: TurnMode;
  readonly model: string;
  readonly effort?: string;
  readonly outcome?: TurnOutcome;
  readonly lfs?: boolean;
  /** Its folder still needs the project's packages. */
  readonly installs?: boolean;
  /** His uncommitted work that was put into its folder, as a tree. */
  readonly copied?: string;
  /** His uncommitted work still has to be looked at for it. */
  readonly includeUncommitted?: boolean;
  /** The remote's branch it starts from. */
  readonly fetch?: string;
  /** Folders an earlier helper ended in while making them, which may hold someone's work. */
  readonly left?: readonly Left[];
  /** Where its branch was when its folder was removed. */
  readonly tip?: string;
  /** Its pull request is being watched. */
  readonly watching?: { readonly autoFix: boolean; readonly pullRequest?: Seen };
  /** Messages the engine doesn't have yet, in order. One a turn has begun with is `turnId`'s, and first. */
  readonly queue?: readonly Queued[];
  readonly refused?: readonly Pick<Queued, "turnId" | "text" | "from">[];
  /** Messages given to the engine, until the turn they are for has ended. One its agent never got still has to run. */
  readonly sent?: readonly Sent[];
  /** What T3 called messages that Codex never took and that were given to it again under another name. */
  readonly replaced?: readonly string[];
  readonly interruptedOpening?: string;
  /** The Brain's run whose words that its agent never read one of these turns took along, or he stopped. */
  readonly carries?: string;
}

export function nextQueued(task: Task) {
  const next = task.queue?.[0];
  return task.turnId !== undefined && (task.outcome === "completed" || next?.turnId === task.turnId) ? next : undefined;
}

export function paused(task: Task) {
  const { turnId: _, ...held } = task;
  return held;
}

export interface Sent {
  readonly checkPin?: true;
  readonly messageEnds?: readonly number[];
  /** What T3 calls it. */
  readonly messageId: string;
  readonly turnId: string;
  readonly text: string;
  readonly commandId?: string;
  /** The turns it had before, any of which he may have been told of. */
  readonly from?: readonly string[];
  /** He stopped it, so it never runs. */
  readonly over?: true;
}

export type Left = Pick<Task, "path" | "branch" | "baseCommit" | "copied">;

export interface Queued {
  readonly checkPin?: true;
  readonly messageEnds?: readonly number[];
  readonly turnId: string;
  readonly text: string;
  /** What T3 already calls it, when it was first meant for an earlier turn. */
  readonly messageId?: string;
  /** The turns it had before, any of which he may have been told of. */
  readonly from?: readonly string[];
}

export function messageTexts({ text, messageEnds = [] }: Queued): string[] {
  let start = 0;
  return [...messageEnds, text.length].map((end) => {
    const part = text.slice(start, end);
    start = end + 2;
    return part;
  });
}

/** An agent that a task's agent started. */
export interface Child {
  readonly taskId: string;
  readonly parentThreadId: string;
  readonly title: string;
  readonly status: "queued" | "running" | "waiting" | "completed" | "failed" | "stopped";
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One run of a task's tests. */
export interface Check {
  readonly runId: string;
  readonly threadId: string;
  /** Which changes it ran on. */
  readonly mark?: string;
  readonly at?: number;
  readonly revision?: string;
  /** How it ended, as it was told. */
  readonly ended?: Record<string, unknown>;
}

interface Command {
  readonly at: number;
  readonly result: Record<string, unknown>;
}

export type CodexBlock = "refused" | "limited";

interface Saved {
  codexBlock?: CodexBlock;
  version: 1;
  setups: Record<string, SavedSetup>;
  tasks: Record<string, Task>;
  commands: Record<string, Command>;
  children?: Record<string, Child>;
  /** By run, oldest first. */
  checks?: Record<string, Check>;
}

const KEPT_COMMANDS = 1_000;
/** However many there are, a repeat within this time is still known. */
const KEPT_COMMANDS_MS = 7 * 24 * 60 * 60 * 1000;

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
      for (const task of this.tasks) {
        const old = task.refused as Task["refused"] | Pick<Queued, "turnId" | "text">;
        if (old && "turnId" in old) {
          this.saved.tasks[task.threadId] = { ...task, refused: [old, ...(task.queue ?? [])], queue: [] };
        }
      }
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

  get codexBlock() {
    return this.saved.codexBlock;
  }

  blockCodex(block: CodexBlock) {
    this.saved.codexBlock = block;
    this.write();
  }

  pauseQueue(threadId: string) {
    const task = this.task(threadId);
    if (task && nextQueued(task)) this.saveTask(paused(task));
  }

  clearCodexBlock() {
    const before = this.saved.codexBlock;
    if (!before) return;
    const tasks = this.saved.tasks;
    this.saved.tasks = { ...tasks };
    for (const task of this.tasks) {
      if (nextQueued(task)) this.saved.tasks[task.threadId] = paused(task);
    }
    delete this.saved.codexBlock;
    try {
      this.write();
    } catch (error) {
      this.saved.tasks = tasks;
      this.saved.codexBlock = before;
      throw error;
    }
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

  /**
   * With `said`, also the answers to the person's messages, in the same write: neither is ever there without the other.
   * The first answer to a message stays. A message that couldn't be written, as on a full disk, is refused and never runs.
   */
  saveTask(task: Task, ...said: ReadonlyArray<{ readonly commandId: string | undefined; readonly turnId: string }>) {
    const { tasks, commands } = this.saved;
    const before = { task: tasks[task.threadId], commands: { ...(said.length > 0 && commands) } };
    tasks[task.threadId] = task;
    for (const { commandId, turnId } of said) if (commandId !== undefined && this.command(commandId) === undefined) this.remember(commandId, { turnId, threadId: task.threadId });
    try {
      this.write();
    } catch (error) {
      if (said.length === 0) throw error;
      if (before.task) tasks[task.threadId] = before.task;
      else delete tasks[task.threadId];
      this.saved.commands = before.commands;
      const detail = (error as NodeJS.ErrnoException).code === "ENOSPC" ? "There isn't enough free space on this Mac to keep your message." : "Remy couldn't keep your message on this Mac.";
      fail("busy", detail, { reason: "notKept", detail });
    }
  }

  dropTask(threadId: string, receipt = true) {
    const task = this.saved.tasks[threadId];
    if (receipt && task?.commandId !== undefined) this.saved.commands[task.commandId] = { at: Date.now(), result: { turnId: task.firstTurnId, threadId } };
    delete this.saved.tasks[threadId];
    for (const { runId } of this.checks) if (this.saved.checks![runId]!.threadId === threadId) delete this.saved.checks![runId];
    for (const [id, child] of Object.entries(this.saved.children ?? {})) if (child.taskId === threadId) delete this.saved.children![id];
    if (!receipt && task?.commandId !== undefined) delete this.saved.commands[task.commandId];
    this.write();
  }

  child(threadId: string): Child | undefined {
    return this.saved.children?.[threadId];
  }

  children(taskId: string): Array<readonly [string, Child]> {
    return Object.entries(this.saved.children ?? {}).filter(([, child]) => child.taskId === taskId);
  }

  saveChild(threadId: string, child: Child) {
    (this.saved.children ??= {})[threadId] = child;
    this.write();
  }

  get checks(): Check[] {
    return Object.values(this.saved.checks ?? {});
  }

  saveCheck(check: Check) {
    const checks = (this.saved.checks ??= {});
    checks[check.runId] = check;
    // As many as there are commands that can be repeated.
    for (const runId of Object.keys(checks).slice(0, -KEPT_COMMANDS)) delete checks[runId];
    this.write();
  }

  endCheck(runId: string, threadId: string, ended: Record<string, unknown>) {
    this.saveCheck({ ...this.saved.checks?.[runId], runId, threadId, ended });
  }

  command(commandId: string): Record<string, unknown> | undefined {
    const task = this.tasks.find((candidate) => candidate.commandId === commandId);
    if (task) return { turnId: task.firstTurnId, threadId: task.threadId };
    return this.saved.commands[commandId]?.result;
  }

  saveCommand(commandId: string, result: Record<string, unknown>) {
    this.remember(commandId, result);
    this.write();
  }

  private remember(commandId: string, result: Record<string, unknown>) {
    const { commands } = this.saved;
    commands[commandId] = { at: Date.now(), result };
    const ids = Object.keys(commands);
    if (ids.length > KEPT_COMMANDS) {
      ids.sort((a, b) => commands[a]!.at - commands[b]!.at);
      const old = Date.now() - KEPT_COMMANDS_MS;
      for (const id of ids.slice(0, ids.length - KEPT_COMMANDS)) if (commands[id]!.at < old) delete commands[id];
    }
  }
}
