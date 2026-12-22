import { ProtocolError } from "../protocol.ts";
import type { PullRequest } from "./pulls.ts";

const SOON_MS = 30_000;
const LATER_MS = 5 * 60_000;
/** GitHub sends several hints for one change. */
const HINT_MS = 1_000;
/** A check that never ends must not keep the helper up for good. */
const BUSY_MS = 2 * 60 * 60_000;

interface Watched {
  timer?: NodeJS.Timeout;
  reading: boolean;
  again: boolean;
  seen?: string;
  changedAt: number;
  pending: boolean;
}

export interface Hint {
  readonly number?: number | undefined;
  readonly head?: string | undefined;
}

/** Follows tasks' pull requests: at once when GitHub hints at a change, and by itself now and then. */
export class Watches {
  private readonly watched = new Map<string, Watched>();
  private readonly read: (threadId: string) => Promise<PullRequest | undefined>;
  private readonly found: (threadId: string, pullRequest: PullRequest) => void;
  private readonly changed: (threadId: string, pullRequest: PullRequest) => void;
  /** Nothing more will change: it was merged or closed, or the task is gone. */
  private readonly ended: (threadId: string) => void;
  private readonly log: (message: string) => void;
  private readonly idle: () => void;

  constructor(input: {
    read: (threadId: string) => Promise<PullRequest | undefined>;
    found: (threadId: string, pullRequest: PullRequest) => void;
    changed: (threadId: string, pullRequest: PullRequest) => void;
    ended: (threadId: string) => void;
    log: (message: string) => void;
    idle: () => void;
  }) {
    this.read = input.read;
    this.found = input.found;
    this.changed = input.changed;
    this.ended = input.ended;
    this.log = input.log;
    this.idle = input.idle;
  }

  /** Whether checks are still running that someone waits for. */
  get busy() {
    return [...this.watched.values()].some(({ pending, changedAt }) => pending && Date.now() - changedAt < BUSY_MS);
  }

  has(threadId: string) {
    return this.watched.has(threadId);
  }

  /** Starts afresh when it was watched already: what an earlier look still brings no longer counts. */
  start(threadId: string) {
    clearTimeout(this.watched.get(threadId)?.timer);
    this.watched.set(threadId, { reading: false, again: false, changedAt: Date.now(), pending: false });
    this.look(threadId, 0);
  }

  stop(threadId: string) {
    const watch = this.watched.get(threadId);
    if (!watch) return;
    clearTimeout(watch.timer);
    this.watched.delete(threadId);
    this.idle();
  }

  close() {
    for (const { timer } of this.watched.values()) clearTimeout(timer);
    this.watched.clear();
  }

  hint(threadId: string, { number, head }: Hint) {
    const watch = this.watched.get(threadId);
    if (!watch) return;
    const seen = watch.seen === undefined ? undefined : (JSON.parse(watch.seen) as PullRequest);
    if (seen && number !== undefined && number !== seen.number) return;
    if (watch.reading) watch.again = true;
    // A hint about a commit this hasn't seen is about a push, which is just as new.
    this.look(threadId, head !== undefined && seen && head !== seen.headCommit ? 0 : HINT_MS);
  }

  private look(threadId: string, ms: number) {
    const watch = this.watched.get(threadId);
    if (!watch) return;
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => void this.now(threadId, watch), ms);
    watch.timer.unref();
  }

  private async now(threadId: string, watch: Watched) {
    if (watch.reading) return void (watch.again = true);
    watch.reading = true;
    watch.again = false;
    let next = LATER_MS;
    try {
      const pullRequest = await this.read(threadId);
      if (this.watched.get(threadId) !== watch) return;
      if (pullRequest) {
        this.found(threadId, pullRequest);
        const text = JSON.stringify(pullRequest);
        if (text !== watch.seen) {
          watch.seen = text;
          watch.changedAt = Date.now();
          this.changed(threadId, pullRequest);
        }
        if (pullRequest.state === "merged" || pullRequest.state === "closed") {
          this.stop(threadId);
          return this.ended(threadId);
        }
        // One can have failed while others still run.
        watch.pending = pullRequest.checks.state === "pending" || pullRequest.checks.pending > 0;
        if (watch.pending || pullRequest.mergeable === "unknown") next = SOON_MS;
      }
    } catch (error) {
      if (this.watched.get(threadId) !== watch) return;
      this.log(`pull request: ${error instanceof Error ? error.message : "error"}`);
      if (error instanceof ProtocolError && error.code === "stale") {
        this.stop(threadId);
        return this.ended(threadId);
      }
      watch.pending = false;
    } finally {
      watch.reading = false;
      if (!this.busy) this.idle();
    }
    if (this.watched.get(threadId) === watch) this.look(threadId, watch.again ? HINT_MS : next);
  }
}
