import { checkPin, Gate, TRIES_PER_CALL } from "./gate.ts";
import { PIN_TONE, RIGHT_TONE, WRONG_TONE } from "./audio.ts";
import { OPEN, type Call, type Line as Said, type Outcome, type PhoneRequest, PhoneStore, type Row } from "./store.ts";
import type { Twilio, TwilioAccount } from "./twilio.ts";
import { closeSocket, Voice, type Socket } from "./voice.ts";
import { disclosure, errandStart, farewell, ownerStart } from "./words.ts";
import type { Report, Step } from "./errand.ts";
import type { Sql } from "../memory.ts";

/** What the Home object does for the line. */
export interface HomeSide {
  /** The end of his last conversation with Remy, and his time zone. */
  context(): Promise<{ talk: { who: "you" | "remy"; text: string }[]; timeZone?: string }>;
  /** Shows these frames in every open window. */
  show(frames: Record<string, unknown>[]): Promise<void>;
  /** A call moved on. `lines` comes once, when it's over and written up. */
  call(call: Call, lines?: Said[]): Promise<void>;
  /** He deleted a call, so its thread goes too. False while Remy still works in that thread. */
  gone(call: string): Promise<boolean>;
  /** How the question waiting on the phone may be answered: by voice, only in the app, or not at all any more. */
  consent(id: string): Promise<"voice" | "app" | undefined>;
  /** No window of his is open, so a result would wait unseen. */
  away(): Promise<boolean>;
}

export interface LineDeps {
  sql: Sql;
  account: TwilioAccount;
  /** The Brain's public address, which Twilio signs. */
  base: string;
  /** The server's own secret that PIN hashes need. */
  secret: string;
  twilio: Pick<Twilio, "place" | "end" | "call" | "lineType">;
  /** A connection to the voice model. */
  live(): Promise<Socket>;
  /** A connection to his home, as him. */
  remy(): Promise<Socket>;
  home: HomeSide;
  next(row: Row, lines: Said[]): Promise<Step>;
  report(row: Row, lines: Said[]): Promise<Report>;
  alarm(at: number): void;
  wait(work: Promise<unknown>): void;
  now?(): number;
  log?(event: string, fields?: Record<string, unknown>): void;
}

export const HEAR_MS = 10_000;
const PIN_WAIT_MS = 6_000;
const PIN_MOST_MS = 25_000;
const QUIET_LINE_MS = 90_000;
const HOLD_MS = 6 * 60_000;
export const OWNER_SECONDS = 60 * 60;
/** The longest call Remy makes for him. */
export const ERRAND_SECONDS = 10 * 60;
const LIMIT_CHECK_S = 5;

interface StreamMessage {
  event?: unknown;
  start?: {
    callSid?: unknown;
    streamSid?: unknown;
    mediaFormat?: { encoding?: unknown; sampleRate?: unknown };
    customParameters?: { ticket?: unknown };
  };
  media?: { track?: unknown; payload?: unknown };
  mark?: { name?: unknown };
  dtmf?: { digit?: unknown };
}

type Link = { socket: Socket; waiting: Map<string, { delegation: string; timer: ReturnType<typeof setInterval> }>; confirm?: { id: string; prompt: string; app?: string; kind: PhoneRequest["kind"]; expires_at: number }; open: Set<string> };
export interface Active { id: string; ws: Socket; voice: Voice; pin: string; verified: boolean; since: number; timers: Set<ReturnType<typeof setTimeout>>; link?: Promise<Link>; requests: Set<string>; telling?: { call: string; who: string; purpose: string; said: string; named?: boolean }; thinking?: boolean; again?: { delegation: string }; bye?: boolean; closed?: boolean }

export const text = (value: unknown, most: number) => typeof value === "string" ? value.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, most) : "";

export abstract class CallSessions {
  readonly store: PhoneStore;
  readonly gate: Gate;
  protected readonly active = new Map<string, Active>();
  protected readonly links = new Set<Link>();
  protected readonly questions = new Map<string, { call: string; delegation: string; timer: ReturnType<typeof setTimeout> }>();
  /** Goes up when everything is forgotten, so what was waiting on something then changes nothing. */
  protected era = 0;
  private readonly warmed = new Map<string, Promise<Socket>>();
  protected readonly now: () => number;
  protected readonly deps: LineDeps;

  constructor(deps: LineDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.store = new PhoneStore(deps.sql);
    this.gate = new Gate(deps.sql, this.now);
    // Their connections to his home didn't survive the restart, so nothing here could answer them.
    for (const { id } of this.store.requests(this.now())) this.store.settle(id);
  }

  protected log(event: string, fields: Record<string, unknown> = {}): void {
    (this.deps.log ?? ((name, more) => console.log(JSON.stringify({ event: name, ...more }))))(event, fields);
  }

  protected get left(): number {
    return Math.max(0, Math.floor(this.store.settings().day_minutes * 60 - this.store.usedSeconds(this.now())));
  }

  protected abstract changed(row: Row): void;
  protected abstract push(): void;
  protected abstract starts(id: string): void;
  protected abstract wait(id: string, counting?: boolean): boolean;
  protected abstract decide(call: Active, delegation: string): Promise<void>;

  protected update(id: string, change: (row: Row) => void, quiet = false): Row {
    const row = this.store.get(id)!;
    change(row);
    this.store.save(row);
    if (!quiet) this.changed(row);
    return row;
  }

  /** Connects to the voice model while Twilio still says the opening line, so the first answer isn't kept waiting. */
  protected warm(id: string): void {
    const socket = this.deps.live();
    socket.catch(() => {});
    this.warmed.set(id, socket);
    setTimeout(() => {
      if (this.warmed.get(id) !== socket) return;
      this.warmed.delete(id);
      void socket.then((unused) => unused.close(1000)).catch(() => {});
    }, 30_000);
  }
  private takeWarm(id: string): Promise<Socket> | undefined {
    const socket = this.warmed.get(id);
    this.warmed.delete(id);
    return socket;
  }

  protected live(row: Row): Row {
    if (row.state !== "live") {
      row.state = "live";
      row.answered_at ??= this.now();
      this.store.save(row);
      this.changed(row);
    }
    return row;
  }

  // ---- The call's audio

  /** Takes Twilio's audio socket. Nothing is known about it until its first message carries a ticket. */
  stream(ws: Socket): void {
    let call: Active | undefined;
    const late = setTimeout(() => ws.close(1008), 5_000);
    ws.addEventListener("message", ({ data }) => {
      let message: StreamMessage;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (call) return this.fromPhone(call, message);
      if (message?.event !== "start") return;
      clearTimeout(late);
      const row = this.store.bySid(String(message.start?.callSid ?? ""));
      const ticket = row?.inner.ticket;
      const { encoding, sampleRate } = message.start?.mediaFormat ?? {};
      if (!row || !ticket || !OPEN.includes(row.state) || row.inner.stopped || row.inner.ending || ticket.expires < this.now() || ticket.value !== message.start?.customParameters?.ticket || this.active.has(row.id)
        || encoding !== "audio/x-mulaw" || Number(sampleRate) !== 8000 || typeof message.start?.streamSid !== "string") {
        this.log("phone_stream_refused");
        return ws.close(1008);
      }
      const again = row.inner.rejoins !== undefined && row.inner.rejoins > 0;
      row.inner.ticket = undefined;
      this.store.save(row);
      call = this.begin(row, ws, message.start.streamSid, again);
    });
    const gone = () => {
      clearTimeout(late);
      if (call) this.dropped(call);
    };
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
  }

  private begin(row: Row, ws: Socket, stream: string, again: boolean): Active {
    const you = row.kind === "you";
    this.live(row);
    if (!you && !again) this.store.say(row.id, { who: "remy", text: disclosure(this.store.settings().owner_name ?? "", row.purpose ?? ""), at: this.now() });
    let context: Awaited<ReturnType<HomeSide["context"]>> | undefined;
    const answered = row.answered_at ?? this.now();
    const own = () => (you ? OWNER_SECONDS : ERRAND_SECONDS) - (this.now() - answered) / 1000;
    const seconds = Math.max(60, Math.ceil(Math.min(own(), this.left)));
    const voice = new Voice(ws, stream, () => this.deps.live(), (resumed) => {
      const now = this.store.get(row.id) ?? row;
      const settings = this.store.settings();
      const lines = this.store.lines(row.id);
      if (!you) return errandStart(now, settings.owner_name ?? "", lines, resumed || again, seconds);
      const clock = `It's ${new Date(this.now()).toLocaleString("en-US", { timeZone: settings.time_zone, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })} where he is.`;
      return ownerStart(settings, context?.talk ?? [], lines, resumed || again, seconds, clock, now.inner.brief);
    }, {
      said: (who, words, at) => this.heard(row.id, who, words, at),
      asked: (delegation, words) => {
        if (you) this.deps.wait(this.forRemy(call, delegation, words));
        else this.deps.wait(this.decide(call, delegation));
      },
      lost: () => this.finish(call, { say: you ? "Sorry, I lost my voice connection. Call me again in a moment." : undefined }, "dropped"),
      log: (event, fields) => this.log(event, { call: row.id.slice(0, 8), ...fields }),
    }, this.now);
    const call: Active = { id: row.id, ws, voice, pin: "", verified: !you || row.inner.verified === true, since: this.now(), timers: new Set(), requests: new Set() };
    this.active.set(row.id, call);
    // Two calls at once use up the day's minutes twice as fast, so this looks again instead of counting down once.
    const limit = () => this.later(call, Math.min(own(), this.left, LIMIT_CHECK_S) * 1000, () => {
      if (own() > 0 && this.left > 0) return limit();
      this.finish(call, { say: you ? "That's the time limit for this call. Goodbye." : undefined }, "limit");
    });
    limit();
    if (call.verified) void voice.warm(this.takeWarm(row.id)).catch(() => {});
    if (call.verified) this.talk(call, you ? async () => { context = await this.context(); } : undefined);
    else {
      voice.tone(PIN_TONE);
      this.later(call, row.inner.prompt ? PIN_MOST_MS : PIN_WAIT_MS, () => this.waitedForPin(call));
      this.ready.set(call, async () => { context = await this.context(); });
    }
    return call;
  }

  /** What to load once the caller has proved it's him. */
  private readonly ready = new WeakMap<Active, () => Promise<void>>();

  private async context(): ReturnType<HomeSide["context"]> {
    const found = await Promise.race([this.deps.home.context().catch(() => undefined), new Promise<undefined>((resolve) => setTimeout(resolve, 1_500))]);
    if (found?.timeZone && found.timeZone !== this.store.settings().time_zone) this.store.set({ time_zone: found.timeZone });
    return found ?? { talk: [] };
  }

  private talk(call: Active, load?: () => Promise<void>): void {
    if (load) call.link = this.connect(call).catch((error) => { call.link = undefined; throw error; });
    call.link?.catch(() => {});
    this.deps.wait((load?.() ?? Promise.resolve()).then(() => { if (!call.closed) return call.voice.open(); }));
    const watch = () => this.later(call, 10_000, () => {
      const quiet = this.now() - Math.max(call.voice.lastSound, call.since);
      if (quiet > (load ? QUIET_LINE_MS : HOLD_MS) && !call.thinking) return this.finish(call, { say: load ? "I'll let you go. Call me any time." : undefined });
      watch();
    });
    watch();
  }

  protected later(call: Active, ms: number, then: () => void): void {
    const timer = setTimeout(() => {
      call.timers.delete(timer);
      if (!call.closed) then();
    }, Math.max(0, ms));
    call.timers.add(timer);
  }

  private fromPhone(call: Active, message: StreamMessage): void {
    if (call.closed) return;
    if (message.event === "media") {
      if (call.verified && message.media?.track !== "outbound" && typeof message.media?.payload === "string" && /^[\w+/=]{1,4096}$/.test(message.media.payload)) call.voice.hear(message.media.payload);
    } else if (message.event === "mark") call.voice.marked(String(message.mark?.name ?? ""));
    else if (message.event === "dtmf" && !call.verified) this.digit(call, String(message.dtmf?.digit ?? ""));
    else if (message.event === "stop") this.dropped(call);
  }

  private digit(call: Active, key: string): void {
    const settings = this.store.settings();
    if (call.thinking || !settings.pin) return;
    void call.voice.warm().catch(() => {});
    if (key === "*") call.pin = "";
    else if (/^\d$/.test(key)) call.pin += key;
    if (call.pin.length < settings.pin.length && !(key === "#" && call.pin)) return;
    const pin = call.pin;
    call.pin = "";
    const row = this.store.get(call.id)!;
    this.gate.tried(row.number);
    row.inner.tries = (row.inner.tries ?? 0) + 1;
    this.store.save(row);
    call.thinking = true;
    this.deps.wait(checkPin(pin, settings.pin, this.deps.secret).then((right) => {
      call.thinking = false;
      if (call.closed) return;
      if (right) {
        this.gate.right(row.number);
        call.verified = true;
        call.since = this.now();
        this.store.save({ ...this.store.get(call.id)!, inner: { ...this.store.get(call.id)!.inner, verified: true } });
        call.voice.tone(RIGHT_TONE);
        return this.talk(call, this.ready.get(call));
      }
      this.log("phone_pin_wrong", { tries: row.inner.tries });
      call.voice.tone(WRONG_TONE);
      if (this.gate.lockedUntil()) {
        this.push();
        return this.finish(call, { say: "That PIN isn't right, so I've locked this line for an hour. You can unlock it in the Remy app. Goodbye." }, "wrong_pin");
      }
      if (row.inner.tries! >= TRIES_PER_CALL) this.finish(call, { say: "That PIN isn't right. Goodbye." }, "wrong_pin");
    }));
  }

  private waitedForPin(call: Active): void {
    if (call.verified) return;
    const row = this.store.get(call.id)!;
    if (row.inner.prompt || call.pin || row.inner.tries) {
      if (row.inner.prompt || this.now() - call.since > PIN_MOST_MS) return this.finish(call, { say: "I didn't get your PIN. Goodbye." }, "wrong_pin");
      return this.later(call, PIN_MOST_MS, () => this.waitedForPin(call));
    }
    this.store.save({ ...row, inner: { ...row.inner, prompt: "next" } });
    this.shut(call);
  }

  private heard(id: string, who: "remy" | "caller", words: string, at: number): void {
    const row = this.store.get(id);
    if (!row) return;
    this.store.say(id, { who: who === "remy" ? "remy" : row.kind === "you" ? "you" : "them", text: words, at });
    const call = this.active.get(id);
    if (row.kind === "you" && who === "caller" && call && farewell(words)) {
      call.bye = true;
      call.voice.afterSpeech(() => { if (call.bye) this.finish(call, {}); }, 4_000);
    } else if (call && who === "caller") call.bye = false;
    const told = who === "remy" ? call?.telling : undefined;
    if (told) told.said += ` ${words}`;
    if (told && !told.named && named(told)) {
      told.named = true;
      call!.voice.afterSpeech(() => {
        if (call!.telling !== told) return;
        call!.telling = undefined;
        this.starts(told.call);
      }, HEAR_MS);
    }
  }

  // ---- What he asks for, through his home

  private async connect(call: Active): Promise<Link> {
    const socket = await this.deps.remy();
    const link: Link = { socket, waiting: new Map(), open: new Set() };
    this.links.add(link);
    socket.addEventListener("message", ({ data }) => {
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(String(data)); } catch { return; }
      this.deps.wait(this.fromHome(call, link, frame).catch((error) => this.log("phone_home_failed", { error: error instanceof Error ? error.name : "error" })));
    });
    const gone = () => {
      this.links.delete(link);
      for (const [id, { delegation, timer }] of link.waiting) {
        clearInterval(timer);
        link.waiting.delete(id);
        call.voice.tell("Something went wrong on your side. Say you lost track of that request and he should check whether it went through before asking again.", delegation);
      }
      for (const id of link.open) this.store.settle(id);
      if (link.open.size) this.push();
      if (call.link) call.link = undefined;
    };
    socket.addEventListener("close", gone);
    socket.addEventListener("error", gone);
    return link;
  }

  private async forRemy(call: Active, delegation: string, words: string): Promise<void> {
    if (!words) return call.voice.tell("You didn't catch what he wants. Ask him to say it again.", delegation);
    let link: Link;
    try {
      link = await (call.link ??= this.connect(call));
    } catch {
      call.link = undefined;
      return call.voice.tell("You can't reach your tools right now. Say so, and that he can try again in a minute.", delegation);
    }
    if (call.closed) return;
    const id = crypto.randomUUID();
    call.requests.add(id);
    let beats = 0;
    const timer = setInterval(() => {
      beats += 1;
      if (beats === 1 || beats % 4 === 0) call.voice.tell("Still working on it. Say so in three or four words.", delegation);
    }, 9_000);
    link.waiting.set(id, { delegation, timer });
    link.socket.send(JSON.stringify({ type: "request", id, text: words, via: "voice", final: true }));
  }

  private async fromHome(call: Active, link: Link, frame: Record<string, unknown>): Promise<void> {
    if (frame?.type === "turn" || frame?.type === "activity" || frame?.type === "history.deleted") return this.deps.home.show([frame]);
    if (frame?.type === "confirm" && typeof frame.id === "string") {
      const kind = frame.kind === "send" || frame.kind === "delete" || frame.kind === "pay" ? frame.kind : "other";
      link.confirm = { id: frame.id, prompt: text(frame.prompt, 600), app: text(frame.app, 60) || undefined, kind, expires_at: Number(frame.expires_at) || this.now() + 5 * 60_000 };
      return;
    }
    if (frame?.type === "confirm.cleared") {
      if (link.confirm?.id === frame.id) link.confirm = undefined;
      if (typeof frame.id === "string") link.open.delete(frame.id);
      if (this.store.settle(String(frame.id))) this.push();
      if (call.closed && !link.waiting.size && !link.open.size) this.drop(link);
      return;
    }
    if (frame?.type !== "reply" || typeof frame.text !== "string") return;
    const waiting = typeof frame.id === "string" ? link.waiting.get(frame.id) : undefined;
    if (waiting) clearInterval(waiting.timer);
    const delegation = waiting?.delegation ?? null;
    const confirm = frame.state === "confirm" ? link.confirm : undefined;
    // It still counts as waiting here, so hanging up now doesn't close the connection its answer needs.
    const { era } = this;
    const how = confirm && await this.deps.home.consent(confirm.id).catch(() => undefined);
    if (era !== this.era) return;
    if (typeof frame.id === "string") link.waiting.delete(frame.id);
    if (confirm && how === "app") {
      this.store.ask({ id: confirm.id, call: call.id, prompt: confirm.prompt, ...(confirm.app ? { app: confirm.app } : {}), kind: confirm.kind, expires_at: confirm.expires_at });
      link.open.add(confirm.id);
      this.push();
      setTimeout(() => {
        link.open.delete(confirm.id);
        if (this.store.settle(confirm.id)) this.push();
        if (call.closed && !link.waiting.size && !link.open.size) this.drop(link);
      }, Math.max(0, confirm.expires_at - this.now()));
      if (!call.closed) call.voice.tell(`This one needs a tap in the Remy app, where it's waiting for him now. It isn't done yet: ${confirm.prompt}`, delegation);
    } else if (!call.closed) call.voice.tell(confirm ? `Ask him exactly this and wait for a clear yes or no. It isn't done yet: ${confirm.prompt}` : frame.text, delegation);
    if (call.closed && !link.waiting.size && !link.open.size) this.drop(link);
  }

  protected drop(link: Link): void {
    this.links.delete(link);
    for (const { timer } of link.waiting.values()) clearInterval(timer);
    link.waiting.clear();
    closeSocket(link.socket);
  }

  /** Ends the audio; Twilio then asks what to do next and hears `ending`. If it doesn't, the call is hung up anyway. */
  protected finish(call: Active, ending: { say?: string }, outcome?: Outcome): void {
    if (call.closed) return;
    this.update(call.id, (row) => {
      row.inner.ending = ending;
      if (outcome) row.outcome ??= outcome;
    }, true);
    this.shut(call);
    const sid = this.store.get(call.id)?.inner.sid;
    if (sid) setTimeout(() => { if (OPEN.includes(this.store.get(call.id)?.state ?? "done")) this.deps.wait(this.deps.twilio.end(sid).catch(() => {})); }, 20_000);
  }

  protected shut(call: Active): void {
    if (call.closed) return;
    if (call.telling) this.wait(call.telling.call);
    call.telling = undefined;
    call.voice.close();
    call.closed = true;
    this.active.delete(call.id);
    for (const timer of call.timers) clearTimeout(timer);
    for (const [id, question] of this.questions) if (question.call === call.id) {
      clearTimeout(question.timer);
      this.questions.delete(id);
    }
    const timing = call.voice.timing();
    if (Object.keys(timing).length) this.update(call.id, (row) => { row.timing = { ...row.timing, ...timing, ...(row.inner.rejoins ? { reconnects: (timing.reconnects ?? 0) + row.inner.rejoins } : {}) }; }, true);
    closeSocket(call.ws);
    void call.link?.then((link) => { if (!link.waiting.size && !link.open.size) this.drop(link); }).catch(() => {});
  }

  /** Twilio's audio went away. The call may be over, or it asks for the audio again in a moment. */
  private dropped(call: Active): void {
    this.shut(call);
  }
}

const FILLER = new Set("the and ask you your have has had for are can could would they them their there with about any whether that this what when from".split(" "));

/** Whether what Remy said names who the call is to and what it's about: at least half the words that matter of each. */
function named({ who, purpose, said }: { who: string; purpose: string; said: string }): boolean {
  const words = (value: string): string[] => value.toLowerCase().replace(/['’]s?\b/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const heard = words(said);
  return [who, purpose].every((value) => {
    const matter = words(value).filter((word) => word.length >= 3 && !FILLER.has(word));
    return matter.length > 0 && matter.filter((word) => heard.includes(word)).length * 2 >= matter.length;
  });
}
