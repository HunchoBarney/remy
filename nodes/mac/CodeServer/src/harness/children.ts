import type { OrchestrationV2Subagent, OrchestrationV2ThreadStreamItem } from "@t3tools/contracts";
import type { Child, State } from "./state.ts";

const STATUS: Record<OrchestrationV2Subagent["status"], Child["status"]> = {
  pending: "queued",
  running: "running",
  waiting: "waiting",
  idle: "completed",
  completed: "completed",
  failed: "failed",
  cancelled: "stopped",
  interrupted: "stopped",
};
const AT_WORK: ReadonlySet<Child["status"]> = new Set(["queued", "running", "waiting"]);
const PROGRESS_MS = 1_000;

/** Codex names an agent by its path, such as `/root/check_tests`. */
const titleOf = ({ title, prompt }: OrchestrationV2Subagent) => {
  const name = (title ?? "").startsWith("/") ? title!.split("/").at(-1)!.replace(/[_-]+/g, " ").trim() : (title ?? "").trim();
  const text = name || (prompt.split("\n").find((line) => line.trim())?.trim() ?? "") || "Agent";
  return (text[0]!.toUpperCase() + text.slice(1)).slice(0, 80);
};

/** The agents a task's agent started: what they are called, how they are doing, and their own agents. */
export class Children {
  private readonly state: State;
  private readonly emit: (event: string, params: Record<string, unknown>, taskId: string) => void;
  private readonly subscribe: (threadId: string, onItem: (item: OrchestrationV2ThreadStreamItem) => void) => () => Promise<void>;
  /** Children at work, each with the task it belongs to. */
  private readonly live = new Map<string, { readonly taskId: string; readonly cancel: () => Promise<void> }>();
  private readonly progress = new Map<string, NodeJS.Timeout>();
  private readonly idle = new Map<string, Array<() => void>>();

  constructor(input: {
    state: State;
    emit: (event: string, params: Record<string, unknown>, taskId: string) => void;
    subscribe: (threadId: string, onItem: (item: OrchestrationV2ThreadStreamItem) => void) => () => Promise<void>;
  }) {
    this.state = input.state;
    this.emit = input.emit;
    this.subscribe = input.subscribe;
  }

  /** Reads what a thread's stream says about the agents it started. */
  apply(taskId: string, item: OrchestrationV2ThreadStreamItem) {
    if (item.kind === "snapshot") for (const subagent of item.projection.subagents) this.update(taskId, subagent);
    else if (item.kind === "event" && item.event.type === "subagent.updated") this.update(taskId, item.event.payload);
  }

  working(threadId: string) {
    return this.live.has(threadId);
  }

  active(taskId: string): string[] {
    return [...this.live].filter(([, child]) => child.taskId === taskId).map(([threadId]) => threadId);
  }

  /** Whether some worked when an earlier helper ended. */
  lost(taskId: string): boolean {
    return this.state.children(taskId).some(([threadId, { status }]) => AT_WORK.has(status) && !this.live.has(threadId));
  }

  /** Resolves once none of a task's children is at work. */
  settled(taskId: string): Promise<void> {
    if (this.active(taskId).length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.set(taskId, [...(this.idle.get(taskId) ?? []), resolve]));
  }

  /** The engine is gone, and every child with it. */
  crashed() {
    for (const threadId of [...this.live.keys()]) {
      const child = this.state.child(threadId);
      if (child) this.save(threadId, { ...child, status: "stopped", updatedAt: new Date().toISOString() });
      this.end(threadId);
    }
  }

  private update(taskId: string, subagent: OrchestrationV2Subagent) {
    const { childThreadId: threadId, threadId: parentThreadId } = subagent;
    if (threadId === null || !this.state.task(taskId)) return;
    const known = this.state.child(threadId);
    const status = subagent.parked === true ? "waiting" : STATUS[subagent.status];
    const title = titleOf(subagent);
    const now = new Date().toISOString();
    const working = AT_WORK.has(status);
    if (working && !this.live.has(threadId)) {
      this.live.set(threadId, {
        taskId,
        cancel: this.subscribe(threadId, (item) => {
          this.apply(taskId, item);
          if (item.kind !== "synchronized" && item.kind !== "snapshot") this.worked(threadId);
        }),
      });
    }
    if (known?.status !== status || known.title !== title) {
      this.save(threadId, { taskId, parentThreadId, title, status, createdAt: known?.createdAt ?? now, updatedAt: now });
    }
    if (!working) this.end(threadId);
  }

  private save(threadId: string, child: Child) {
    this.state.saveChild(threadId, child);
    this.send(threadId, child);
  }

  private send(threadId: string, { taskId, parentThreadId, title, status }: Child) {
    this.emit("turn.child", { threadId, parentThreadId, title, status }, taskId);
  }

  /** Says at most once a second that a child has more to read. */
  private worked(threadId: string) {
    if (this.progress.has(threadId) || !this.live.has(threadId)) return;
    this.progress.set(
      threadId,
      setTimeout(() => {
        this.progress.delete(threadId);
        const child = this.state.child(threadId);
        if (child && this.live.has(threadId)) this.send(threadId, child);
      }, PROGRESS_MS),
    );
  }

  private end(threadId: string) {
    const child = this.live.get(threadId);
    if (!child) return;
    this.live.delete(threadId);
    clearTimeout(this.progress.get(threadId));
    this.progress.delete(threadId);
    void child.cancel().catch(() => {});
    if (this.active(child.taskId).length > 0) return;
    for (const resolve of this.idle.get(child.taskId) ?? []) resolve();
    this.idle.delete(child.taskId);
  }
}
