import type { ReviewCheck, ReviewChanged } from "../core/reviewEvidence.ts";
import type { Git } from "./git.ts";
import { taskCheckout } from "./planCheckout.ts";
import type { State, Task } from "./state.ts";

export type { ReviewChanged } from "../core/reviewEvidence.ts";

export async function readReviewStatus<T>(task: Task, changed: ReviewChanged, status: () => Promise<T>): Promise<T> {
  let read = false;
  try {
    const value = await status();
    read = true;
    return value;
  } finally {
    if (task.pinned) await changed(task.threadId, read ? "local" : "unread");
  }
}

export async function reviewCheck(git: Git, state: State, task: Task, mark: string): Promise<ReviewCheck | undefined> {
  const head = mark === "" ? (await taskCheckout(git, task).catch(() => undefined))?.head : undefined;
  const latest = state.checks.findLast((check) => check.threadId === task.threadId);
  if (!latest) return;
  const { at, revision, ended } = latest;
  return {
    ...(at !== undefined && { at }), ...(revision && { revision }),
    current: !!revision && revision === head, outcome: ended?.outcome, exit: ended?.exitCode,
  };
}
