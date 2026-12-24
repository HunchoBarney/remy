// What a run says to him, and the few things its agent is told, apart from when it says them.
import type { ApprovalKind, TurnOutcome } from "../protocol.ts";

export const NOT_ALLOWED = "Remy may not publish from this computer any more, so nothing was published.";
export const NO_MERGES = "Remy may not merge from this computer any more, so nothing was merged.";
export const MERGE_UNSURE = "GitHub's answer didn't arrive, so this may be merged already. Look at it on GitHub.";
export const MERGE_CUT = "Remy was cut off too often before it could merge this, so nothing was merged.";
export const MOVED_ON = "Something newer began in this task, so the question to merge was taken back.";
export const UNREAD = "Remy couldn't check whether the changes and tests are still what you said yes to, so nothing was published. Write here to be asked again.";
export const UNSURE = "Remy was cut off while it published this, so some of it may be on GitHub already.";
/** What a yes can be about. Whatever else Codex asks, such as a form with values filled in, can't be shown whole. */
export const WANTS: Partial<Record<ApprovalKind, string>> = {
  command: "Codex wants to run a command",
  fileChange: "Codex wants to change files",
  fileRead: "Codex wants to read files",
};

export const CLOSED = "Remy closed while this was running.";
/** For its agent. */
export const CUT = "Remy closed or lost its connection while you worked on this. Look at where the work stands before you go on.";

export const HELPED: Partial<Record<string, string>> = {
  queued: "Started a helper",
  running: "Started a helper",
  completed: "A helper finished",
  failed: "A helper failed",
  stopped: "A helper stopped",
};

const ordinal = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? "th"}`;
/** Why it hasn't begun, in the words that Code uses here. Nothing once it has its place. */
export const waitsFor = (position: number, why: unknown) => (position > 0 ? { reason: `${why === "memory" ? "This Mac is low on memory" : "Other tasks are running"} · ${ordinal(position)} in line` } : {});

const STOPPED = "Codex stopped unexpectedly. Reply here to go on from where it was.";
/** Words of T3's own, about things he never sees. What Codex itself says is for him. */
const ENGINE_WORDS = /\bprovider\b|\bserver logs?\b|\bT3\b|\bretry the turn\b/i;
const TOO_LONG = /too large for the provider|too little context/i;
const FAILED: Partial<Record<TurnOutcome, string>> = {
  authenticationRequired: "Remy isn't signed in to ChatGPT on this computer.",
  limitReached: "ChatGPT's usage limit is reached.",
};
/** Why it failed. What the engine says comes in his words, and `other` is what else went wrong. */
export const failedOf = (outcome: TurnOutcome | undefined, why: string | undefined, other: string | undefined) => {
  if (outcome && FAILED[outcome]) return FAILED[outcome];
  if (why === undefined) return other ?? STOPPED;
  // T3 puts this line of its own ahead of what Codex said.
  why = why.replace(/^The provider rate-limited the request and the retry timed out\.\n/, "");
  if (TOO_LONG.test(why)) return "This conversation is too long for Codex. Start a new task to go on.";
  return ENGINE_WORDS.test(why) ? STOPPED : why;
};
