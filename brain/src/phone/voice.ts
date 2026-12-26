import { decode, Ear, Playout } from "./audio.ts";

/** The parts of a WebSocket a call uses, so tests can stand in for either end. */
export interface Socket {
  readonly readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: (event: unknown) => void): void;
}

export function closeSocket(socket: Socket): void {
  try { socket.close(1000); } catch { return; }
}

function trySend(socket: Socket | undefined, message: string | Record<string, unknown>): void {
  try { socket?.send(typeof message === "string" ? message : JSON.stringify(message)); } catch { return; }
}

interface LiveEvent {
  type?: unknown;
  code?: unknown;
  delta?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  offset_ms?: unknown;
  delegation?: { id?: unknown };
  error?: { code?: unknown };
}

/** Something that went wrong, in words that hold nothing private: they may be logged or shown to him. */
export class PhoneError extends Error {}

export interface Line { who: "remy" | "you" | "them" | "note"; text: string; at: number }
export interface LiveStart { instructions: string; input: { type: "message"; role: "developer" | "user" | "assistant"; content: { type: "input_text" | "output_text"; text: string }[] }[]; voice?: string; speech_eagerness?: "low" | "medium" | "high"; max_seconds: number }

export interface VoiceHooks {
  /** Something either side finished saying. */
  said(who: "remy" | "caller", text: string, at: number): void;
  /** Remy's voice handed over a request, with the caller's own words for it. */
  asked(delegation: string, words: string): void;
  /** The voice session ended for good and couldn't be replaced. */
  lost(): void;
  log(event: string, fields?: Record<string, unknown>): void;
}

/** How long a caller's transcript may trail the hand-over, and how long it must be still to count as whole. */
const SETTLE_MS = 350;
const SETTLE_MOST_MS = 1_200;
/** A pause this long ends one line of the transcript. */
const LINE_GAP_MS = 900;
const START_MS = 10_000;
/** Tries in a row to get the voice back, about eight seconds of them. A session that ran for a minute earns them all again. */
const RECONNECTS = 5;
const STEADY_MS = 60_000;
/** Longer than twelve keys and their pauses take to play. */
const PRESS_MOST_MS = 10_000;
/** The caller's last four seconds, kept while a voice session starts so their first words aren't lost. */
const EARLY_FRAMES = 200;
/** The most one append may hold (500 tokens), kept well under in characters. */
const APPEND_CHARS = 1_400;

/** Splits a long answer at sentence ends so each part fits one append. */
export function parts(text: string, size = APPEND_CHARS): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf("\n"));
    const at = cut > size / 3 ? cut + 1 : window.lastIndexOf(" ") > 0 ? window.lastIndexOf(" ") : size;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return rest ? [...out, rest] : out;
}

interface Spoken { text: string; at: number }
type Fragment = { text: string; start: number; end: number };
const median = (values: number[]) => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined;

/**
 * One phone call's conversation: the caller's audio from Twilio goes to the voice model, its audio comes back, and
 * what the model wants done is handed to `hooks.asked`. The caller can always cut Remy off. If the voice model's
 * connection drops, a new one takes over on the same call with what was said so far.
 */
export class Voice {
  private live?: Socket;
  private warming?: Promise<Socket>;
  /** The hand-overs this voice session made: a later session refuses an earlier one's ids. */
  private readonly delegations = new Set<string>();
  private ready = false;
  private closed = false;
  private generation = 0;
  private reconnects = 0;
  private failures = 0;
  private startedAt = Infinity;
  private readonly ear = new Ear();
  private readonly playout: Playout;
  private heard: Fragment[] = [];
  private readonly spoken: { caller: Spoken; remy: Spoken } = { caller: { text: "", at: 0 }, remy: { text: "", at: 0 } };
  private lineTimers: { caller?: ReturnType<typeof setTimeout>; remy?: ReturnType<typeof setTimeout> } = {};
  private lastDelta = 0;
  private readonly appends: string[] = [];
  /** What the caller said while the voice session was starting. */
  private early: string[] = [];
  private endedSpeaking = 0;
  private readonly answers: number[] = [];
  private readonly stops: number[] = [];
  private talkedOver?: number;
  /** Keys on their way out: until Twilio says they're done, a clear would delete them. */
  private pressing?: { mark: string; until: number };
  /** Calls these when nothing is left to play. */
  private drained: (() => void)[] = [];
  private drainTimer?: ReturnType<typeof setTimeout>;
  private lastAudible = 0;

  private readonly phone: Socket;
  private readonly stream: string;
  private readonly dial: () => Promise<Socket>;
  private readonly start: (resumed: boolean) => LiveStart;
  private readonly hooks: VoiceHooks;
  private readonly now: () => number;
  constructor(phone: Socket, stream: string, dial: () => Promise<Socket>, start: (resumed: boolean) => LiveStart, hooks: VoiceHooks, now: () => number = Date.now) {
    this.phone = phone;
    this.stream = stream;
    this.dial = dial;
    this.start = start;
    this.hooks = hooks;
    this.now = now;
    this.playout = new Playout((payload) => this.toPhone({ event: "media", streamSid: stream, media: { payload } }),
      () => this.toPhone({ event: "clear", streamSid: stream }), now);
  }

  private toPhone(message: Record<string, unknown>): void {
    trySend(this.phone, message);
  }

  tone(audio: string): void {
    this.playout.play(audio);
  }

  /** Opens the connection to the voice model early, without telling it anything; `ready` is one already on its way. */
  warm(ready?: Promise<Socket>): Promise<Socket> {
    if (!this.warming) {
      this.warming = ready ? ready.catch(() => this.dial()) : this.dial();
      this.warming.catch(() => {});
    }
    return this.warming;
  }

  /** Starts the voice session; false when it couldn't be reached. */
  async open(resumed = false): Promise<boolean> {
    const generation = ++this.generation;
    let socket: Socket;
    try {
      socket = await this.warm();
      if ((socket.readyState ?? 1) >= 2 && !this.closed) {
        this.warming = undefined;
        socket = await this.warm();
      }
    } catch (error) {
      this.hooks.log("phone_live_unreachable", { error: error instanceof PhoneError ? error.message : error instanceof Error ? error.name : "error" });
      return this.closed || generation !== this.generation ? true : this.again();
    } finally {
      this.warming = undefined;
    }
    if (this.closed || generation !== this.generation) {
      closeSocket(socket);
      return true;
    }
    this.live = socket;
    this.delegations.clear();
    this.heard = [];
    return new Promise((resolve) => {
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const lose = () => {
        if (this.closed || generation !== this.generation || this.live !== socket) return settle(true);
        this.live = undefined;
        this.ready = false;
        closeSocket(socket);
        void this.again().then(settle);
      };
      const timer = setTimeout(lose, START_MS);
      socket.addEventListener("message", ({ data }) => {
        if (generation !== this.generation || this.closed || typeof data !== "string") return;
        let event: LiveEvent;
        try { event = JSON.parse(data); } catch { return; }
        if (event?.type === "session.started") {
          this.ready = true;
          this.startedAt = this.now();
          for (const audio of this.early.splice(0)) this.sendAudio(audio);
          for (const append of this.appends.splice(0)) trySend(socket, append);
          settle(true);
        } else if (event?.type === "phone.error") {
          this.hooks.log("phone_live_error", { code: String(event.code).slice(0, 60) });
          lose();
        } else if (event?.type === "session.closed") lose();
        else this.fromLive(event);
      });
      socket.addEventListener("close", lose);
      socket.addEventListener("error", lose);
      try { socket.send(JSON.stringify({ type: "phone.start", ...this.start(resumed) })); } catch { lose(); }
    });
  }

  private async again(): Promise<boolean> {
    if (this.closed) return true;
    if (this.now() - this.startedAt > STEADY_MS) this.failures = 0;
    this.startedAt = Infinity;
    if (this.failures >= RECONNECTS) {
      this.hooks.lost();
      return false;
    }
    this.reconnects += 1;
    this.failures += 1;
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (this.failures - 1)));
    return this.closed ? true : this.open(true);
  }

  /** A 20 ms frame of the caller's audio. */
  hear(payload: string): void {
    if (this.closed) return;
    if (this.ready) this.sendAudio(payload);
    else if (this.early.push(payload) > EARLY_FRAMES) this.early.shift();
    const now = this.now();
    if (this.talkedOver !== undefined && !this.playout.audible) {
      this.stops.push(now - this.talkedOver);
      this.talkedOver = undefined;
    }
    const change = this.ear.hear(decode(payload), now);
    if (change === "began") {
      if (this.playout.audible && !(this.pressing && this.pressing.until > now)) {
        this.talkedOver = now;
        this.playout.interrupt();
      }
      this.endedSpeaking = 0;
    } else if (change === "ended") {
      this.endedSpeaking = this.ear.lastHeard;
      this.talkedOver = undefined;
    }
  }

  private sendAudio(payload: string): void {
    trySend(this.live, `{"type":"session.input_audio.append","audio":"${payload}"}`);
  }

  get speaking(): boolean {
    return this.ear.speaking;
  }

  /** When either side was last heard, for hanging up on silence. */
  get lastSound(): number {
    return Math.max(this.ear.lastHeard, this.lastAudible);
  }

  private fromLive(event: LiveEvent): void {
    const now = this.now();
    switch (event?.type) {
      case "session.output_audio.delta": {
        if (typeof event.delta !== "string") return;
        if (!this.playout.play(event.delta)) return;
        this.lastAudible = now + this.playout.left;
        if (this.endedSpeaking) {
          this.answers.push(now - this.endedSpeaking);
          this.endedSpeaking = 0;
        }
        return;
      }
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        if (typeof event.delta !== "string") return;
        const who = event.type === "session.input_transcript.delta" ? "caller" : "remy";
        if (who === "caller") {
          this.lastDelta = now;
          this.heard.push({ text: event.delta, start: Number(event.start_ms) || 0, end: Number(event.end_ms) || 0 });
          if (this.heard.length > 2_000) this.heard.splice(0, 1_000);
        }
        const line = this.spoken[who];
        if (!line.text) line.at = now;
        line.text += event.delta;
        clearTimeout(this.lineTimers[who]);
        this.lineTimers[who] = setTimeout(() => this.endLine(who), LINE_GAP_MS);
        return;
      }
      case "session.delegation.created":
        if (typeof event.delegation?.id !== "string" || this.delegations.has(event.delegation.id)) return;
        this.delegations.add(event.delegation.id);
        void this.request(event.delegation.id, Number(event.offset_ms) || 0);
        return;
      case "error":
        this.hooks.log("phone_live_refused", { code: String(event.error?.code ?? "").slice(0, 60) });
    }
  }

  private endLine(who: "caller" | "remy"): void {
    clearTimeout(this.lineTimers[who]);
    const { text, at } = this.spoken[who];
    this.spoken[who] = { text: "", at: 0 };
    if (text.trim()) this.hooks.said(who, text.replace(/\s+/g, " ").trim(), at);
  }

  private async request(delegation: string, offset: number): Promise<void> {
    const since = this.now();
    while (!this.closed && this.now() - since < SETTLE_MOST_MS && this.now() - Math.max(this.lastDelta, since) < SETTLE_MS) await new Promise((resolve) => setTimeout(resolve, 40));
    if (this.closed) return;
    const mine = this.heard.filter((fragment) => fragment.start <= offset + 300);
    this.heard = this.heard.filter((fragment) => fragment.start > offset + 300);
    this.endLine("caller");
    this.hooks.asked(delegation, mine.map((fragment) => fragment.text).join("").replace(/\s+/g, " ").trim());
  }

  private append(kind: "commentary" | "thinking" | "instructions", content: string, delegation: string | null): void {
    for (const part of parts(content)) {
      const known = this.ready && delegation !== null && this.delegations.has(delegation) ? delegation : null;
      const message = JSON.stringify({ type: `session.${kind}.append`, event_id: crypto.randomUUID(), delegation_id: known, content: part });
      if (!this.ready) this.appends.push(message);
      else trySend(this.live, message);
    }
  }

  /** Has Remy say this, in its own words. */
  tell(text: string, delegation: string | null = null): void {
    this.append("commentary", text, delegation);
  }
  /** Lets Remy know this without saying it now. */
  note(text: string, delegation: string | null = null): void {
    this.append("thinking", text, delegation);
  }
  /** Remy's own rules for the rest of the call. Never holds words from the caller, an app or a page. */
  instruct(text: string): void {
    this.append("instructions", text, null);
  }

  /** Presses keys on the other end's phone menu, ahead of anything Remy was still saying. */
  press(digits: string): void {
    this.playout.interrupt();
    this.pressing = { mark: crypto.randomUUID(), until: this.now() + PRESS_MOST_MS };
    this.toPhone({ event: "dtmf", streamSid: this.stream, dtmf: { digits } });
    this.toPhone({ event: "mark", streamSid: this.stream, mark: { name: this.pressing.mark } });
  }
  /** Twilio finished playing everything up to this mark. */
  marked(name: string): void {
    if (this.pressing?.mark === name) this.pressing = undefined;
  }

  /** Runs `then` once Remy has said something after now and gone quiet, or after `most` ms. */
  afterSpeech(then: () => void, most = 8_000): void {
    const from = this.now();
    this.drained.push(then);
    clearTimeout(this.drainTimer);
    const check = () => {
      const now = this.now();
      if (this.closed || now - from > most || (this.lastAudible > from && now > this.lastAudible + 700 && !this.playout.left)) {
        for (const run of this.drained.splice(0)) run();
      } else this.drainTimer = setTimeout(check, 100);
    };
    this.drainTimer = setTimeout(check, 100);
  }

  /** Typical delays the caller felt, for the call's record. */
  timing(): { answer_ms?: number; stop_ms?: number; reconnects?: number } {
    const [answer, stop] = [median(this.answers), median(this.stops)];
    return { ...(answer !== undefined ? { answer_ms: Math.round(answer) } : {}), ...(stop !== undefined ? { stop_ms: Math.round(stop) } : {}), ...(this.reconnects ? { reconnects: this.reconnects } : {}) };
  }

  close(): void {
    if (this.closed) return;
    this.endLine("caller");
    this.endLine("remy");
    this.closed = true;
    clearTimeout(this.drainTimer);
    for (const run of this.drained.splice(0)) run();
    this.playout.close();
    const live = this.live;
    this.live = undefined;
    if (live) {
      trySend(live, { type: "session.close" });
      setTimeout(() => closeSocket(live), 1_000);
    } else void this.warming?.then((socket) => socket.close(1000)).catch(() => {});
  }
}
