import type { Journal } from "./journal.ts";
import type { Host } from "./host.ts";
import { messageOf, type Found, type Run } from "./run.ts";

export type ReviewRead = "local" | "unread" | "remote" | "check";
export type ReviewChanged = (threadId: string, read?: ReviewRead) => Promise<ReviewObservation | undefined> | undefined;

export interface ReviewObservation {
  readonly run: string;
  readonly seq: number;
  readonly stamp: number;
  readonly text: string;
}

export function countReview(host: Host, run: Run, threadId: string, last: boolean, unread = false): Promise<Found> {
  const before = run.counting;
  const known = <A>(asked: Promise<A>, no?: () => void) => asked.catch((error) => {
    host.log(`core: ${messageOf(error)}`);
    no?.();
    return undefined;
  });
  const mine: Promise<Found> = (async () => {
    await before;
    const [changes, used] = await Promise.all([
      unread ? undefined : known(host.changes(threadId), () => (unread = true)), last ? known(host.usage(threadId)) : undefined,
    ]);
    return { changes: changes ?? undefined, used: used ?? undefined, unread };
  })().finally(() => {
    if (run.counting === mine) run.counting = undefined;
    host.idle();
  });
  return (run.counting = mine);
}

export interface TestReceipt {
  readonly at?: number;
  readonly revision?: string;
  readonly outcome: unknown;
  readonly exit: unknown;
}

export interface ReviewCheck extends TestReceipt {
  readonly current: boolean;
}

function resultOf(started: number, check?: TestReceipt): string {
  if (!check) return "No configured test result recorded.";
  if (check.at !== undefined && check.at < started) return "Earlier test result superseded.";
  if (check.outcome === undefined) return "Test result pending. Tests not verified.";
  if (check.outcome === "noCommand") return "No test command configured.";
  if (check.outcome === "stopped") return "Tests stopped. No verified result.";
  const hasExit = typeof check.exit === "number" && Number.isSafeInteger(check.exit);
  const failed = check.outcome === "failed" && hasExit && check.exit !== 0;
  if (failed) return `Tests failed (exit ${check.exit})${check.revision ? ` on ${check.revision}` : "; tested revision unavailable"}.`;
  if (check.outcome === "passed" && check.exit === 0 && check.revision && check.at !== undefined) {
    return `Configured test passed (exit 0) on ${check.revision}.`;
  }
  return "Test revision or exit unavailable. Tests not verified.";
}

const unavailable = "Checkout evidence unavailable. Tests not verified.";

export function recordTest(journal: Journal, receipt?: TestReceipt): void {
  const verification = resultOf(journal.saved.at, receipt);
  if (verification === journal.saved.verification) return;
  journal.add("verification", { verification });
  journal.save({ verification });
}

function observedTest(journal: Journal, { changes, unread }: Found): string {
  if (unread || !changes) return unavailable;
  const { check } = changes, result = resultOf(journal.saved.at, check);
  if (!check?.revision || check.current) return result;
  if (result.startsWith("Configured test passed ")) return "Checkout changed after testing. Tests not verified.";
  return result.startsWith("Tests failed ") ? `Tests failed (exit ${check.exit}) on an earlier checkout.` : result;
}

export function tellReview(journal: Journal, told: Journal["saved"] | undefined, found: Found, last: boolean, pinned: boolean): string | undefined {
  const { changes, unread } = found;
  const unavailable = unread || (!changes && told?.mark !== undefined);
  const tests = pinned ? "" : (changes?.tests ?? "");
  if (unavailable && last && !journal.told.has("unread")) journal.add("step", { id: "unread", title: "Remy couldn't read what this changed", ok: false });
  if (unavailable && told?.mark !== null) {
    journal.add("commit", { unavailable: true });
    journal.save({ mark: null, tests: "", stale: true });
  } else if (changes && (told?.mark === null || changes.mark !== (told?.mark ?? "") || tests !== (told?.tests ?? ""))) {
    const { files, additions: added, deletions: removed, mark } = changes;
    journal.add("commit", { files, added, removed, tests });
    journal.save({ mark, tests });
  }
  if (pinned && (last || journal.ended)) return observedTest(journal, found);
}
