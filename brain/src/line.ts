/** Who goes first when there isn't room for every model call: what he is waiting on, work he asked for, then what Remy does by itself. */
export const RANK = { first: 0, asked: 1, later: 2 } as const;
export type Rank = (typeof RANK)[keyof typeof RANK];

/** The part of a minute's calls the rest leave for him, until this far into the minute. */
const HIS_SHARE = 1 / 4;
const SHARE_ENDS_MS = 45_000;
/** The part they never use, so what he presses late in a busy minute doesn't wait for the next. */
const HIS_LAST = 1 / 10;
const MINUTE_MS = 60_000;
/** Remy's own work that has waited this long goes in line with what he asked for, so it is never left out for good. */
const LONG_MS = 5 * 60_000;
/** The limits of a jarvis-keys that doesn't say what they are: the defaults in its src/config.ts. */
const USUAL = { places: 4, perMinute: 20 };

/** One call's place in the line. It keeps it when jarvis-keys turns it away. */
export interface Turn { readonly rank: Rank; at: number; since: number }
/** Ends a call. `refused`: jarvis-keys had no room for it, so it didn't run and nothing is sent for this many ms. */
export type Leave = (refused?: number) => void;

/**
 * The model calls of one install, in line for the places and the calls a minute jarvis-keys allows it. jarvis-keys
 * keeps the limits and says what they are with each answer. The line sends no more than fits, in order of rank and
 * then of arrival, so a call waits its turn instead of failing.
 */
export class ModelLine {
  private places = Infinity;
  private perMinute = Infinity;
  private arrived = 0;
  private running: Turn[] = [];
  private sent: { minute: number; turns: Turn[] } = { minute: 0, turns: [] };
  private shutUntil = 0;
  private waiting: { turn: Turn; go: () => void; drop: (reason: unknown) => void }[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private closed?: Error;

  /** `rank` may be a question, for a call that starts or stops being what he waits on while it is in line. */
  turn(rank: Rank | (() => Rank)): Turn {
    return { get rank() { return typeof rank === "function" ? rank() : rank; }, at: this.arrived++, since: Date.now() };
  }

  /** Looks at the line again, for when something a rank depends on changed. */
  look(): void {
    this.serve();
  }

  /** Resolves when the call may be sent. Rejects as soon as `signal` stops it. */
  enter(turn: Turn, signal?: AbortSignal | null): Promise<Leave> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted || this.closed) return reject(signal?.aborted ? signal.reason : this.closed);
      const stop = () => {
        this.waiting = this.waiting.filter((other) => other !== mine);
        this.serve();
        reject(signal!.reason);
      };
      const out = () => signal?.removeEventListener("abort", stop);
      const mine = { turn, go: () => { out(); resolve(this.start(turn)); }, drop: (reason: unknown) => { out(); reject(reason); } };
      signal?.addEventListener("abort", stop, { once: true });
      this.waiting.push(mine);
      this.serve();
    });
  }

  /** The home was wiped: nothing that waits is sent any more. */
  close(): void {
    this.closed = new Error("This home was removed.");
    clearTimeout(this.timer);
    for (const { drop } of this.waiting.splice(0)) drop(this.closed);
  }

  /** What an answer from jarvis-keys says its limits are. An older one doesn't say, so its first refusal stands for its usual ones. */
  learn(headers: Headers, refused = false): void {
    const told = (name: string, now: number, usual: number) => Number(headers.get(name)) || (refused ? Math.min(now, usual) : now);
    this.places = told("x-remy-places", this.places, USUAL.places);
    this.perMinute = told("x-remy-per-minute", this.perMinute, USUAL.perMinute);
    this.serve();
  }

  private start(turn: Turn): Leave {
    const { sent } = this;
    this.running.push(turn);
    sent.turns.push(turn);
    let left = false;
    return (refused) => {
      if (left) return;
      left = true;
      this.running.splice(this.running.indexOf(turn), 1);
      if (refused !== undefined) {
        sent.turns.splice(sent.turns.indexOf(turn), 1);
        this.shutUntil = Math.max(this.shutUntil, Date.now() + refused);
      }
      this.serve();
    };
  }

  /** What he doesn't wait on always leaves him a place, and calls to use it with: he may press something at any moment. */
  private hasRoom(rank: Rank, now: number): boolean {
    const { running, places, perMinute, sent: { turns } } = this;
    if (now < this.shutUntil || running.length >= places || turns.length >= perMinute) return false;
    if (rank === RANK.first) return true;
    // Asked now, not when it was sent: he may have opened a conversation, or left it, since.
    const others = (list: Turn[]) => list.filter((other) => other.rank !== RANK.first).length;
    const without = (share: number) => Math.max(1, Math.floor(perMinute * (1 - share)));
    if (others(running) >= Math.max(1, places - 1) || turns.length >= without(HIS_LAST)) return false;
    return now % MINUTE_MS >= SHARE_ENDS_MS || others(turns) < without(HIS_SHARE);
  }

  /** Sends whoever fits, and looks again when the next limit eases. */
  private serve(): void {
    clearTimeout(this.timer);
    const now = Date.now(), minute = Math.floor(now / MINUTE_MS);
    if (this.sent.minute !== minute) this.sent = { minute, turns: [] };
    const rank = ({ turn }: { turn: Turn }) => (turn.rank === RANK.later && now - turn.since >= LONG_MS ? RANK.asked : turn.rank);
    this.waiting.sort((a, b) => rank(a) - rank(b) || a.turn.at - b.turn.at);
    while (this.waiting.length && this.hasRoom(this.waiting[0].turn.rank, now)) this.waiting.shift()!.go();
    if (!this.waiting.length) return;
    const eases = [this.shutUntil, minute * MINUTE_MS + SHARE_ENDS_MS, (minute + 1) * MINUTE_MS];
    this.timer = setTimeout(() => this.serve(), Math.min(...eases.filter((at) => at > now)) - now);
  }
}
