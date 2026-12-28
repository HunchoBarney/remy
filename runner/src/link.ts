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
  /** He removed this computer (`gone`) or another copy took its place, so nobody waits for its work any more. */
  removed(gone: boolean): void;
}

const BUSY_PING_MS = 15_000;
const IDLE_PING_MS = 240_000;
const PONG_MS = 10_000;
const HELLO_MS = 15_000;
/** Why the Brain ended a connection. A second copy of this runner took its place, he removed this computer, or it didn't take a message. */
const REPLACED = 4000, REMOVED = 4001, NOT_TAKEN = 1013;
/** A connection that lasted this long was a good one, however it ended. */
const LASTING_MS = 30_000;

/** The runner's one connection, always opened from its side, so a computer behind a home router needs no open port. */
export class Link {
  private socket: WebSocket | undefined;
  private closed = false;
  /** How many connections have opened. */
  private opens = 0;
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
      const began = Date.now();
      const { welcomed, code } = await this.once();
      // Taking the place back would fail the other copy's work, so this one stays away until it is started again.
      while (code === REPLACED && !this.closed) await sleep(86_400_000, undefined, { signal: this.waking.signal }).catch(() => {});
      if (code === REMOVED) wait = 30_000;
      // A message it didn't take is sent again, and may be refused again at once.
      else if (welcomed && (code !== NOT_TAKEN || Date.now() - began > LASTING_MS)) wait = 125;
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
      const deadline = () => setTimeout(() => done(), HELLO_MS);
      let waiting: NodeJS.Timeout | undefined = deadline();
      let ended = false;
      // A socket given up on can still report its end later, when the next one is in use.
      const done = (code?: number) => {
        if (ended) return;
        ended = true;
        clearTimeout(waiting);
        clearTimeout(this.timer);
        if (this.socket === socket) this.socket = undefined;
        socket.close();
        if (opened) this.options.online?.(false);
        else if (!this.closed) {
          // An answer that comes once it is connected again is about a sign-in from before.
          const { opens } = this;
          void this.options.removed?.().then((is) => { if (is && opens === this.opens) this.handlers.removed(true); }, () => {});
        }
        if (code === REMOVED || code === REPLACED) this.handlers.removed(code === REMOVED);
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
        this.opens++;
        waiting?.refresh();
        this.socket = socket;
        this.options.wire?.opened();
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
          if (one.type === "again") waiting ??= deadline();
          if (one.type === "welcome") {
            clearTimeout(waiting);
            waiting = undefined;
            welcomed = true;
            this.options.online?.(true);
          }
          this.handlers.receive(one);
        }
      };
      socket.onerror = () => done();
      socket.onclose = ({ code }) => done(code);
    });
  }
}
