import type { FolderSpec } from "../../../../../runner/src/protocol.ts";
import type { MergeOffer } from "../harness/merge.ts";
import type { Offer, Question } from "../harness/publish.ts";
import type { Queued, Task } from "../harness/state.ts";
import type { TurnMode, TurnOutcome } from "../protocol.ts";
import type { Used } from "../t3results.ts";
import type { Pull } from "./journal.ts";
import type { ReviewCheck, TestReceipt } from "./reviewEvidence.ts";

/** What a task has changed by now. */
export interface Changes {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /** Another one once any of it is, and empty without changes. */
  readonly mark: string;
  /** How his last tests of exactly this went, or that there were none. */
  readonly tests: string;
  readonly check?: ReviewCheck;
}

/** Where a run's task stands. */
export interface Standing {
  readonly threadId: string;
  readonly branch: string;
  readonly base: string;
  /** A turn works on it, or is about to. */
  readonly active: boolean;
  /** A message waits for its turn, which can begin. */
  readonly queued: boolean;
  readonly held: boolean;
  readonly paused: boolean;
  /** The engine was given a message, and what became of it isn't settled. */
  readonly sent: boolean;
  /** Agents it started still work. */
  readonly agents: boolean;
  /** Agents it started worked when an earlier helper ended. */
  readonly lost: boolean;
  readonly outcome: TurnOutcome | undefined;
  /** What the engine said about its failure. */
  readonly why: string | undefined;
  /** The run whose words that its agent never read are dealt with in this task. */
  readonly carries?: string | undefined;
  readonly firstPinnedTurn?: string;
  readonly unresolvedPin?: true;
}

export function pinStatus(task: Task): Pick<Standing, "firstPinnedTurn" | "unresolvedPin"> {
  if (!task.pinned) return {};
  return {
    firstPinnedTurn: task.firstTurnId,
    ...(task.sent?.some((one) => one.checkPin && !one.over && one.turnId === task.turnId) && { unresolvedPin: true as const }),
  };
}

export function matchesRecovery(turnId: string, key: string): boolean {
  return turnId === key || (turnId.startsWith(key + "-") && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(turnId.slice(key.length + 1)));
}

export interface BuilderInput {
  readonly workspace: string;
  readonly run: string;
  readonly head: string | null;
  readonly finalCommand: string;
  readonly recoveryTurn: string;
}

export interface Message {
  readonly recoveryTurn?: string;
  /** Names it once, also after a restart. */
  readonly commandId?: string;
  readonly text: string;
  readonly mode: TurnMode;
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** A turn that is saved, and begins with `go`. */
export interface Begun {
  readonly threadId: string;
  readonly go: () => void;
}

/** What the helper does for a run. `work` names its task, which later runs of the same thread go on in. */
export interface Host {
  log(message: string): void;
  /** How many turns may work at once. */
  readonly parallel: number;
  look(work: string): Standing | undefined;
  /** Whether this message is with its task already. */
  had(commandId: string): boolean;
  showWaiting?(threadId: string): void;
  parked(commandId: string): boolean;
  park(threadId: string, words: readonly { commandId: string; text: string }[], error: unknown): void;
  /** `listed` is the repository that the Brain was told its folder has. */
  begin(message: Message & { readonly commandId: string }, place: Pick<FolderSpec, "folder" | "title" | "repo" | "base" | "pinned" | "includeUncommitted">, listed: string | undefined): Promise<Begun>;
  /** A turn of its own in a task that has none now. */
  next(threadId: string, message: Message, review?: (firstWaiting: boolean) => string | undefined, resumePiece?: string): Promise<Begun>;
  /** Adds to the turn that works now. */
  steer(threadId: string, commandId: string, text: string): Promise<void>;
  /** Settles what the engine was given and goes on with what waits. */
  advance(threadId: string): Promise<void>;
  /** Settles that without going on. What it never read stays with the task until `take`. Throws while the engine can't say. Undefined when he went on there himself. */
  unread(threadId: string): Promise<readonly Queued[] | undefined>;
  take(threadId: string, turnIds: readonly string[]): void;
  retirePin(threadId: string, left?: { readonly run: string; readonly words: readonly string[]; readonly turns: readonly { readonly turnId: string }[] }): void;
  /** False when nobody waits for that answer any more, or it didn't arrive. */
  answer(params: { readonly turnId: string; readonly approvalId: string; readonly allow?: boolean; readonly answers?: Record<string, string[]> }): Promise<boolean>;
  /** Ends everything the task does. True once nothing of it runs. */
  stop(threadId: string): Promise<boolean>;
  changes(threadId: string): Promise<Changes | undefined>;
  testReceipt?(threadId: string): TestReceipt | undefined;
  combine?(folder: string, inputs: readonly BuilderInput[]): Promise<string>;
  checkout(threadId: string): Promise<{ folder: string; head: string | null } | undefined>;
  diff(threadId: string): Promise<string>;
  /** What there is to see of one thing its agent did, so far if that still goes on. Undefined when the engine doesn't have it. */
  step(threadId: string, id: string): Promise<string | undefined>;
  /** The same text without the secrets this computer knows. */
  hide(text: string): string;
  /** What its whole conversation used, unless some of that wasn't counted. */
  usage(threadId: string): Promise<Used | undefined>;
  /** Commits what a task changed, here only, and says what publishing that would do. The pull request when it has all of it already. */
  propose(threadId: string, input: { readonly title: string; readonly words: string; readonly repo: string | undefined }, signal: AbortSignal): Promise<{ readonly offer: Offer; readonly question: Question; readonly mark: string; readonly tests: string } | { readonly pull: Pull } | undefined>;
  /** Publishes exactly that, however often it is asked to, or says why GitHub has something else. */
  publish(threadId: string, offer: Offer, signal: AbortSignal): Promise<{ readonly pull: Pull; readonly why?: string }>;
  /** Says what merging this pull request of the task's would do. The pull request instead when it is merged already or `why` it can't be. */
  proposeMerge(threadId: string, url: string, signal: AbortSignal): Promise<{ readonly offer: MergeOffer; readonly question: Question } | { readonly pull: Pull; readonly why?: string }>;
  /** Merges exactly that, or says why not. `sending` comes right before it goes out, and nothing calls this again once that may have worked. */
  merge(threadId: string, offer: MergeOffer, signal: AbortSignal, sending: () => void): Promise<{ readonly pull: Pull; readonly why?: string }>;
  /** Only looks whether that was merged. Undefined while it isn't known. */
  mergeOutcome(threadId: string, offer: MergeOffer, signal: AbortSignal): Promise<{ readonly pull: Pull; readonly why?: string } | undefined>;
  /** Removes the task and its folder, or says why it stays. */
  remove(threadId: string): Promise<string | undefined>;
  /** The helper may not be needed any more. */
  idle(): void;
}
