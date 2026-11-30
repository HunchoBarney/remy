export interface MeterSettings {
  /** The price of one of OpenAI's billed Live seconds, per minute. */
  activeCentsPerMinute: number;
  graceSeconds: number;
  /** What a session that ends before its sideband ever attaches costs: no minutes, only this. */
  unattachedCents?: number;
  startedAt?: number;
  /**
   * The longest the session may run, by clock time from its start or by
   * billed seconds; then the meter closes it at once. Set for sessions that
   * start talking (`speaks_first`), which never return to Standby.
   */
  maxSeconds?: number;
}

export interface SidebandSocket {
  send(data: string): void;
  close(): void;
}

export interface SidebandHandlers {
  message(data: string): void;
  closed(): void;
}

/** What the meter needs from where it runs: a Durable Object in production, fakes in tests. */
export interface MeterHost {
  now(): number;
  /** Opens the session's sideband: a socket, "gone" when the session no longer exists, or "failed" to retry. */
  attach(handlers: SidebandHandlers): Promise<SidebandSocket | "gone" | "failed">;
  /** Records the session's totals so far; the ledger counts only what it hasn't counted for this session. */
  report(usage: { weightedSeconds: number; cents: number; now: number; startedAt: number }): Promise<{ capped: boolean }>;
  wakeAt(at: number | null): unknown;
  save(state: MeterState): unknown;
}

export interface MeterState {
  startedAt: number | null;
  seconds: number;
  billed: { weighted: number; cents: number };
  snapshotAt: number | null;
  droppedAt: number | null;
  retryStartedAt?: number | null;
  lastContactAt?: number;
  attempts: number;
  retryAt: number | null;
  standby: boolean;
  cap: { at: number; seconds: number; paused: boolean } | null;
  closePending: boolean;
  closeRequestedAt?: number;
  done: boolean;
  terminal?: { floorCents: number; observedAt?: number; unresolved?: true };
  wake: number | null;
  seen: string[];
}

type StoredMeterState = MeterState | (Omit<MeterState, "closePending"> & { closeSent: boolean });

const MAX_BACKOFF_MS = 30_000;
const DETACHED_LIMIT_MS = 86_400_000;
const WATCHDOG_MS = 300_000;
const SEEN_EVENTS = 256;

const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Meters one GPT-Live session from its sideband. `session.usage.updated`
 * and `session.closed` carry cumulative usage, so the meter keeps the
 * largest snapshot and bills only increases: replays, duplicates and
 * out-of-order events can't double-count. A snapshot's `seconds` is what
 * OpenAI bills: active time plus Standby time already weighted (0.4) in
 * `paused_seconds`, with the 15 s prepaid at creation included. So
 * `seconds` is both the session's Live seconds against the cap and its
 * cost at the active rate; the active/paused split isn't priced again. It
 * reports session totals, so a
 * report replayed after a restart counts once. Once the ledger says the
 * install is capped (its month used up, or the service's daily spend at
 * its cap), the current turn finishes: the meter sends
 * `session.close` at the next `session.paused` (or at once if Live is
 * already in Standby), or after the grace period of session time or clock
 * time. A dropped sideband is reattached with backoff until OpenAI says the
 * session is gone or the reconnect deadline expires. A close stays pending
 * across attachments until provider confirmation or that bounded fallback.
 * Without a final snapshot, account for the gap up to the last observed
 * contact or detachment at the active rate, not the unobserved outage.
 * A session whose sideband never attached can't be told apart from one
 * that never connected, so it costs
 * `unattachedCents` and no minutes. A session with `maxSeconds` is closed
 * once it has run that long.
 */
export class Meter {
  readonly state: MeterState;
  private socket: SidebandSocket | null = null;
  private closeSentOnSocket = false;
  private attachedAt: number | null = null;
  private finalized = false;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly settings: MeterSettings, private readonly host: MeterHost, state?: StoredMeterState) {
    this.state = state ? { ...state, closePending: "closePending" in state ? state.closePending : state.closeSent } : {
      startedAt: settings.startedAt ?? null, seconds: 0,
      billed: { weighted: 0, cents: 0 },
      snapshotAt: null, droppedAt: null, attempts: 0, retryAt: null, standby: false,
      cap: null, closePending: false, done: false, wake: null, seen: [],
    };
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      this.state.startedAt ??= this.host.now();
      if (!this.socket && (this.state.retryAt === null || this.host.now() >= this.state.retryAt)) await this.connect();
    });
  }

  /** Runs when the host's wake time arrives: reattaches when due and applies the clock grace. */
  alarm(): Promise<void> {
    return this.enqueue(async () => {
      this.state.wake = null;
      this.state.startedAt ??= this.host.now();
      const deadline = this.closeDeadline;
      if (deadline !== null && this.host.now() >= deadline) return this.endedWhileDetached(true);
      this.closeSentOnSocket = false;
      if (!this.socket && (this.state.retryAt === null || this.host.now() >= this.state.retryAt)) await this.connect();
    }, true);
  }

  /** Settles once every event received so far is handled. */
  async idle(): Promise<void> {
    let settled;
    do {
      settled = this.queue;
      await settled;
    } while (settled !== this.queue);
  }

  private enqueue(task: () => Promise<void>, reportFailure = false): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.finalized) return;
      try {
        if (!this.state.terminal && !this.state.done) await task();
      } finally {
        if (!this.state.terminal && !this.state.done) this.checkClose();
        if (this.state.terminal || this.state.done) await this.finish();
        else {
          await this.schedule();
          await this.host.save(this.state);
        }
      }
    });
    this.queue = run.catch(() => {});
    return reportFailure ? run : this.queue;
  }

  private async connect(): Promise<void> {
    const since = this.state.retryStartedAt;
    if (this.state.retryAt !== null && since != null && this.host.now() >= since + DETACHED_LIMIT_MS) {
      this.endedWhileDetached(true);
      return;
    }
    const generation = ++this.generation;
    const current = (task: () => Promise<void>) => {
      void this.enqueue(async () => {
        if (generation === this.generation) await task();
      });
    };
    const result = await this.host.attach({
      message: (data) => current(() => this.handle(data)),
      closed: () => current(() => this.dropped()),
    });
    if (result === "gone") return this.endedWhileDetached();
    if (result === "failed") {
      this.state.retryStartedAt ??= this.state.droppedAt ?? this.state.startedAt ?? this.host.now();
      if (this.host.now() >= this.state.retryStartedAt + DETACHED_LIMIT_MS) return this.endedWhileDetached(true);
      this.deferRetry();
      return;
    }
    this.socket = result;
    this.attachedAt = this.host.now();
    this.state.lastContactAt = this.attachedAt;
    this.closeSentOnSocket = false;
    this.state.retryAt = null;
  }

  private async dropped(): Promise<void> {
    if (this.noteDrop()) await this.connect();
    else this.deferRetry();
  }

  private noteDrop(): boolean {
    const now = this.host.now();
    const fresh = this.state.retryStartedAt == null || (!this.state.closePending && this.attachedAt !== null
      && now - this.attachedAt >= MAX_BACKOFF_MS);
    this.socket = null;
    this.generation += 1;
    this.attachedAt = null;
    this.state.droppedAt = now;
    if (fresh) {
      this.state.retryStartedAt = now;
      this.state.attempts = 0;
    }
    return fresh;
  }

  private deferRetry(): void {
    const { state } = this;
    const now = this.host.now();
    const deadline = (state.retryStartedAt ?? now) + DETACHED_LIMIT_MS;
    const delay = Math.min(1000 * 2 ** state.attempts++, MAX_BACKOFF_MS);
    state.retryAt = Math.min(now + delay, deadline);
  }

  private async handle(data: string): Promise<void> {
    let event: { type?: unknown; event_id?: unknown; usage?: Record<string, unknown> } | null;
    try { event = JSON.parse(data); } catch { return; }
    if (!event || typeof event !== "object") return;
    this.state.lastContactAt = this.host.now();
    if (typeof event.event_id === "string") {
      if (this.state.seen.includes(event.event_id)) return;
      this.state.seen.push(event.event_id);
      if (this.state.seen.length > SEEN_EVENTS) this.state.seen.shift();
    }
    if (event.type === "session.paused") {
      this.state.standby = true;
      if (this.state.cap) this.state.cap.paused = true;
    } else if (event.type === "session.resumed") {
      this.state.standby = false;
    } else if (event.type === "session.usage.updated" || event.type === "session.closed") {
      this.observe(event.usage);
      if (event.type === "session.closed") this.beginFinish();
      else await this.bill();
    }
  }

  private observe(usage: Record<string, unknown> | undefined): void {
    const total = amount(usage?.seconds);
    if (total === undefined) return;
    if (total > this.state.seconds) {
      this.state.seconds = total;
      this.state.snapshotAt = this.host.now();
    }
  }

  private async bill(floorCents = 0, now = this.host.now()): Promise<void> {
    const { state, settings } = this;
    const weighted = state.seconds;
    const cents = Math.max(floorCents, (state.seconds * settings.activeCentsPerMinute) / 60);
    if (weighted <= state.billed.weighted && cents <= state.billed.cents) return;
    const { capped } = await this.host.report({ weightedSeconds: weighted, cents, now, startedAt: state.startedAt ?? now });
    state.billed = { weighted: Math.max(weighted, state.billed.weighted), cents: Math.max(cents, state.billed.cents) };
    if (capped && !state.cap) state.cap = { at: now, seconds: state.seconds, paused: state.standby };
    if (!capped && !state.closePending) state.cap = null;
  }

  private endedWhileDetached(unresolved = false): void {
    const { state } = this;
    const until = state.lastContactAt === undefined ? state.droppedAt
      : Math.max(state.lastContactAt, state.droppedAt ?? state.lastContactAt);
    if (until === null && state.snapshotAt === null) {
      return this.beginFinish(this.settings.unattachedCents ?? 0, state.startedAt ?? this.host.now(), unresolved);
    }
    const from = state.snapshotAt ?? state.startedAt;
    const observedAt = until ?? state.snapshotAt ?? this.host.now();
    const extra = until !== null && from !== null ? Math.max(0, until - from) / 1000 : 0;
    state.seconds += extra;
    state.snapshotAt = until;
    this.beginFinish(0, observedAt, unresolved);
  }

  private beginFinish(floorCents = 0, observedAt = this.host.now(), unresolved = false): void {
    this.state.terminal = { floorCents, observedAt, ...(unresolved ? { unresolved: true } : {}) };
    this.state.retryAt = null;
    const socket = this.socket;
    this.socket = null;
    this.generation += 1;
    socket?.close();
  }

  private async finish(): Promise<void> {
    const { state } = this;
    const retryAt = this.host.now() + MAX_BACKOFF_MS;
    await this.host.wakeAt(retryAt);
    state.wake = retryAt;
    if (!state.done) {
      await this.host.save(state);
      await this.bill(state.terminal?.floorCents, state.terminal?.observedAt ?? state.snapshotAt ?? undefined);
      state.done = true;
      state.closePending = false;
    }
    await this.host.save(state);
    await this.schedule();
    this.finalized = true;
  }

  /** When a session with `maxSeconds` must close by the clock; null without one. */
  private get closesAt(): number | null {
    const { maxSeconds } = this.settings;
    return maxSeconds === undefined || this.state.startedAt === null ? null : this.state.startedAt + maxSeconds * 1000;
  }

  private get closeDeadline(): number | null {
    const { closePending, closeRequestedAt } = this.state;
    return closePending && closeRequestedAt !== undefined ? closeRequestedAt + DETACHED_LIMIT_MS : null;
  }

  private checkClose(): void {
    const { state, socket } = this;
    if (state.done) return;
    const { maxSeconds, graceSeconds: grace } = this.settings;
    const overMax = maxSeconds !== undefined
      && (state.seconds >= maxSeconds || (this.closesAt !== null && this.host.now() >= this.closesAt));
    const cap = state.cap;
    state.closePending ||= overMax || (cap !== null
      && (cap.paused || state.seconds >= cap.seconds + grace || this.host.now() >= cap.at + grace * 1000));
    if (!state.closePending) return;
    state.closeRequestedAt ??= this.host.now();
    if (!socket || this.closeSentOnSocket) return;
    try {
      socket.send(JSON.stringify({ type: "session.close" }));
      this.closeSentOnSocket = true;
    } catch {
      this.noteDrop();
      this.deferRetry();
      socket.close();
    }
  }

  private async schedule(): Promise<void> {
    const { state } = this;
    const now = this.host.now();
    const watchdog = state.wake !== null && state.wake > now ? state.wake : now + WATCHDOG_MS;
    const due = [
      state.retryAt,
      this.closeDeadline,
      state.closePending && this.socket ? watchdog : null,
      state.cap && !state.closePending ? state.cap.at + this.settings.graceSeconds * 1000 : null,
      !state.closePending ? this.closesAt : null,
    ]
      .filter((at): at is number => at !== null);
    const at = state.done ? null
      : due.length ? Math.min(...due)
      : watchdog;
    if (at === state.wake) return;
    await this.host.wakeAt(at);
    state.wake = at;
  }
}
