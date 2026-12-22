import type { OrchestrationV2ShellStreamItem, OrchestrationV2ThreadShell, RunId } from "@t3tools/contracts";

const RESTING: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/** Which of T3's threads have a run in progress or waiting, from its thread list stream. */
export class WorkingThreads {
  private readonly parents = new Map<string, string | null>();
  /** The run each working thread is in; null while its next run has not begun. */
  private readonly working = new Map<string, RunId | null>();
  private readonly waiters = new Set<() => void>();
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  ids(): string[] {
    return [...this.working.keys()];
  }

  runOf(threadId: string): RunId | undefined {
    return this.working.get(threadId) ?? undefined;
  }

  clear() {
    this.parents.clear();
    this.working.clear();
    this.changed();
  }

  apply(item: OrchestrationV2ShellStreamItem) {
    switch (item.kind) {
      case "snapshot":
        this.parents.clear();
        this.working.clear();
        for (const thread of [...item.snapshot.threads, ...item.snapshot.archivedThreads]) this.note(thread);
        break;
      case "thread.updated":
        this.note(item.thread);
        break;
      case "thread.removed":
        this.working.delete(item.threadId);
        this.parents.delete(item.threadId);
        break;
      default:
        return;
    }
    this.changed();
  }

  /** The nearest thread above this one that `owns` accepts. */
  ownerOf(threadId: string, owns: (threadId: string) => boolean): string | undefined {
    const seen = new Set([threadId]);
    let parent = this.parents.get(threadId);
    while (parent && !seen.has(parent)) {
      if (owns(parent)) return parent;
      seen.add(parent);
      parent = this.parents.get(parent);
    }
    return undefined;
  }

  /** Resolves once none of `threadIds` is working, or after `ms`. */
  settled(threadIds: readonly string[], ms: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (threadIds.some((threadId) => this.working.has(threadId))) return;
        done();
      };
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(check);
      check();
    });
  }

  private note(thread: OrchestrationV2ThreadShell) {
    this.parents.set(thread.id, thread.lineage.parentThreadId);
    if (thread.activeRunId === null && RESTING.has(thread.status)) this.working.delete(thread.id);
    else this.working.set(thread.id, thread.activeRunId);
  }

  private changed() {
    for (const waiter of [...this.waiters]) waiter();
    this.onChange();
  }
}
