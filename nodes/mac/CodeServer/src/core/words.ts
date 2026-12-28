// What a run says to him, and the few things its agent is told, apart from when it says them.
import type { QuestionPart } from "../../../../../runner/src/protocol.ts";
import type { ApprovalKind, TurnOutcome } from "../protocol.ts";
import { waitsBecause } from "../waits.ts";

export const NOT_ALLOWED = "Remy may not publish from this computer any more, so nothing was published.";
export const NO_MERGES = "Remy may not merge from this computer any more, so nothing was merged.";
export const MERGE_UNSURE = "GitHub's answer didn't arrive, so this may be merged already. Look at it on GitHub.";
export const MERGE_CUT = "Remy was cut off too often before it could merge this, so nothing was merged.";
export const MOVED_ON = "Something newer began in this task, so the question to merge was taken back.";
export const UNREAD = "Remy couldn't check whether the changes and tests are still what you said yes to, so nothing was published. Write here to be asked again.";
export const UNSURE = "Remy was cut off while it published this, so some of it may be on GitHub already.";
/** What a yes can be about. Whatever else Codex asks, such as a form with values filled in, can't be shown whole. */
const WANTS: Partial<Record<ApprovalKind, string>> = {
  command: "Codex wants to run a command",
  fileChange: "Codex wants to change files",
  fileRead: "Codex wants to read files",
};
/** More than this the Brain would cut, and he would say yes to something he can't see. */
const SHOWN_CHARS = 8_000;

interface Shown {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiple: boolean;
  readonly freeText: boolean;
}

/** What he is shown of something the agent asks, and the names of its questions. Undefined when he couldn't see all of what a yes would allow. */
export const askedOf = (params: Record<string, unknown>): { data: Record<string, unknown>; parts: string[] } | undefined => {
  const { kind, command, changes, reason } = params as { kind: ApprovalKind; command?: string | null; changes?: string | null; reason?: string | null };
  const questions = params.questions as readonly Shown[] | undefined;
  if (questions) {
    const about = questions.flatMap(({ options }) => options.filter(({ description }) => description).map(({ label, description }) => `${label}: ${description}`)).join("\n");
    const parts = questions.map(({ question, options, multiple, freeText }): QuestionPart => ({ text: question, options: options.map(({ label }) => label), several: multiple, open: freeText }));
    return { data: { questions: parts, ...(about && { detail: about }) }, parts: questions.map(({ id }) => id) };
  }
  const what = [command, changes].filter(Boolean).join("\n\n");
  const detail = [what, reason].filter(Boolean).join("\n\n");
  const title = WANTS[kind];
  return title && what && detail.length <= SHOWN_CHARS ? { data: { title, detail }, parts: [] } : undefined;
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

/** Why it hasn't begun. Nothing once it has its place. */
export const waitsFor = (position: number, why: unknown) => (position > 0 ? { reason: waitsBecause(position, why) } : {});

const STOPPED = "Codex stopped unexpectedly. Reply here to go on from where it was.";
/** Words of T3's own, about things he never sees. What Codex itself says is for him. */
const ENGINE_WORDS = /\bprovider\b|\bserver logs?\b|\bT3\b|\bretry the turn\b/i;
const TOO_LONG = /too large for the provider|too little context/i;
const FAILED: Partial<Record<TurnOutcome, string>> = {
  authenticationRequired: "ChatGPT declined access. Reconnect in Create with a plan that supports Codex and enable token sharing.",
  limitReached: "Check Usage in ChatGPT. Reconnect in Create once your limit resets.",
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
