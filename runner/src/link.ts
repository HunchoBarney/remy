import { setTimeout as sleep } from "node:timers/promises";
import type { CoreWire } from "./core-wire.ts";
import type { Down, Up } from "./protocol.ts";

/** `token` is asked for on every connection, so a short-lived one is never stale. */
export interface LinkOptions { url: string; token: () => string | Promise<string>; wire?: CoreWire; /** Asked when no connection opens: whether that is because he removed this computer. */ removed?: () => Promise<boolean>; /** Told when the Brain has answered hello, and when the connection is gone. */ online?: (is: boolean) => void }

interface Handlers {
  hello(): Up;
  receive(message: Down): void;
  /** True while something is running or unsent. An idle link sends nothing often. */
  active(): boolean;
  /** He removed this computer, so nobody waits for its work any more. */
  removed(): void;
}

const BUSY_PING_MS = 15_000;
const IDLE_PING_MS = 240_000;
const PONG_MS = 10_000;
/** Why the Brain ended a connection for good, and how long to leave it alone. A second copy of this runner took its place: the two mustn't keep taking it from each other. Or he removed this computer. */
const REPLACED = 4000, REMOVED = 4001;
const TURNED_AWAY: Record<number, number> = { [REPLACED]: 5 * 60_000, [REMOVED]: 30_000 };

/** The runner's one connection, always opened from its side, so a computer behind a home router needs no open port. */
export class Link {
  private socket: WebSocket | undefined;
  private closed = false;
  private readonly waking = new AbortController();
  private readonly options: LinkOptions;
  private readonly handlers: Handlers;
  private timer: NodeJS.Timeout | undefined;
  /** What the timer is waiting for: the next ping at one of two paces, or the answer to one. */
  private pace: "idle" | "busy" | "pong" = "idle";
  private beat: () => void = () => {};

  constructor(options: LinkOptions, handlers: Handlers) {
    this.options = options;
    this.handlers = handlers;
    void this.keep();
  }

  /** False when there is no connection: the journal keeps the event, and the next welcome says to send it. */
  send(message: Up): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    for (const said of this.options.wire?.up(message) ?? [message]) this.socket.send(JSON.stringify(said));
    // Work just began on a quiet link: a dead connection must show in seconds from here on.
    if (this.pace === "idle" && this.handlers.active()) this.beat();
    return true;
  }

  hello(): void { this.send(this.handlers.hello()); }

  close(): void {
    this.closed = true;
    this.waking.abort();
    clearTimeout(this.timer);
    this.socket?.close(1000);
  }

  private async keep(): Promise<void> {
    for (let wait = 250; !this.closed; wait = Math.min(wait * 2, 30_000)) {
      const { welcomed, code } = await this.once();
      if (code !== undefined && TURNED_AWAY[code]) wait = TURNED_AWAY[code];
      else if (welcomed) wait = 125;
      if (this.closed) return;
      await sleep(wait * (0.5 + Math.random()), undefined, { signal: this.waking.signal }).catch(() => {});
    }
  }

  /** One connection, until it ends. Only one that the Brain welcomed counts as a good one. */
  private async once(): Promise<{ welcomed: boolean; code?: number }> {
    let token: string;
    try { token = await this.options.token(); } catch { return { welcomed: false }; }
    if (this.closed) return { welcomed: false };
    return new Promise((resolve) => {
      let opened = false, welcomed = false;
      // Node's WebSocket takes headers; the DOM type doesn't know them.
      const socket = new WebSocket(this.options.url, { headers: { authorization: `Bearer ${token}` } } as never);
      const connecting = setTimeout(() => done(), 15_000);
      let ended = false;
      // A socket given up on can still report its end later, when the next one is in use.
      const done = (code?: number) => {
        if (ended) return;
        ended = true;
        clearTimeout(connecting);
        clearTimeout(this.timer);
        if (this.socket === socket) this.socket = undefined;
        socket.close();
        if (opened) this.options.online?.(false);
        else if (!this.closed) void this.options.removed?.().then((is) => { if (is) this.handlers.removed(); }, () => {});
        if (code === REMOVED) this.handlers.removed();
        resolve({ welcomed, code });
      };
      this.beat = () => {
        clearTimeout(this.timer);
        this.pace = this.handlers.active() ? "busy" : "idle";
        this.timer = setTimeout(() => {
          this.pace = "pong";
          this.timer = setTimeout(() => done(), PONG_MS);
          socket.send("ping");
        }, this.pace === "busy" ? BUSY_PING_MS : IDLE_PING_MS);
      };
      socket.onopen = () => {
        if (ended) return;
        opened = true;
        clearTimeout(connecting);
        this.socket = socket;
        this.hello();
        this.beat();
      };
      socket.onmessage = ({ data }) => {
        if (ended) return;
        if (data === "pong") return this.beat();
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        const { down, up } = this.options.wire?.down(message) ?? { down: [message as Down], up: [] };
        for (const said of up) socket.send(JSON.stringify(said));
        for (const one of down) {
          if (one.type === "welcome") { welcomed = true; this.options.online?.(true); }
          this.handlers.receive(one);
        }
      };
      socket.onerror = () => done();
      socket.onclose = ({ code }) => done(code);
    });
  }
}
