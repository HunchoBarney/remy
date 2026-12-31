import type { Journal } from "./journal.ts";
import type { Found } from "./run.ts";

export interface ReviewCheck {
  readonly at?: number;
  readonly revision?: string;
  readonly current: boolean;
  readonly outcome: unknown;
  readonly exit: unknown;
}

export function verificationOf(started: number, check?: ReviewCheck): string {
  if (!check) return "No configured test result recorded.";
  if (check.at !== undefined && check.at < started) return "Earlier test result superseded.";
  if (check.outcome === undefined) return "Test result pending. Tests not verified.";
  if (check.outcome === "noCommand") return "No test command configured.";
  if (check.outcome === "stopped") return "Tests stopped. No verified result.";
  const hasExit = typeof check.exit === "number" && Number.isSafeInteger(check.exit);
  const failed = check.outcome === "failed" && hasExit && check.exit !== 0;
  if (check.revision && !check.current) {
    return failed ? `Tests failed (exit ${check.exit}) on an earlier checkout.` : "Checkout changed after testing. Tests not verified.";
  }
  if (failed) return `Tests failed (exit ${check.exit})${check.revision ? ` on ${check.revision}` : "; tested revision unavailable"}.`;
  if (check.outcome === "passed" && check.exit === 0 && check.revision && check.current && check.at !== undefined) {
    return `Configured test passed (exit 0) on ${check.revision}.`;
  }
  return "Test revision or exit unavailable. Tests not verified.";
}

export function tellReview(journal: Journal, told: Journal["saved"] | undefined, { changes, unread }: Found, last: boolean, pinned: boolean, review: boolean) {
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
  if (pinned && (last || journal.ended)) {
    const verification = unread || !changes ? "Checkout evidence unavailable. Tests not verified." : verificationOf(journal.saved.at, changes.check);
    if (review || verification !== journal.saved.verification) {
      journal.add("verification", { verification });
      journal.save({ verification });
    }
  }
}
