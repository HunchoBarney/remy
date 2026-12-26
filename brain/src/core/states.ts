import type { Issue, IssueState, Run, RunState } from "../core-contract.ts";

export const REMY_AGENT = "remy";
export const BRAIN_RUNNER = "brain";
export const CALL_THREAD = "thr_call_";
export const isCallThread = (thread: string) => thread.startsWith(CALL_THREAD);
export const recordingCall = (run: Run) => !run.sent && run.runner === BRAIN_RUNNER && run.agent === REMY_AGENT &&
  (run.state === "running" || run.state === "needs_you") && isCallThread(run.thread);
export const ACTIVE = ["queued", "running", "needs_you"] as const satisfies RunState[];
export const OPEN_ISSUE = ["backlog", "todo", "in_progress", "in_review"] as const satisfies IssueState[];
export const isActive = (run: Run) => (ACTIVE as readonly RunState[]).includes(run.state);
/** Taken back or stopped before anything of it began. */
export const neverBegan = (run: Run) => run.state === "stopped" && !run.started_at;
export const isOpen = (issue: Issue) => (OPEN_ISSUE as readonly IssueState[]).includes(issue.state);
/** What a run can become from each state. */
export const NEXT: Record<RunState, readonly RunState[]> = {
  queued: ["running", "stopped", "failed"],
  running: ["needs_you", "done", "failed", "stopped"],
  needs_you: ["running", "done", "failed", "stopped"],
  done: [], failed: [], stopped: [],
};
