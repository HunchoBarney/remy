import { clockMinute, decentHour, dialable, namesCall, onlyKind, quietAt, shown, usNumber } from "./numbers.ts";
import { checkPin, Gate, hashPin, PIN, TRIES_PER_CALL, weakPin } from "./gate.ts";
import { PIN_TONE, RIGHT_TONE, WRONG_TONE } from "./audio.ts";
import { OPEN, type Call, type CallStop, type CallStops, type Left, type Line as Said, type Outcome, type PhoneRequest, PhoneStore, type Row, type Settings, shownCall, type Stopped } from "./store.ts";
import { CALL_SID, connect, hangup, pause, pressKey, reject, say, type Twilio, type TwilioAccount, TwilioError, twiml } from "./twilio.ts";
import { PhoneError, Voice, type Socket } from "./voice.ts";
import { closing, digits, disclosure, errandStart, farewell, ownerStart } from "./words.ts";
import type { Report, Step } from "./errand.ts";
import type { Sql } from "../memory.ts";

/**
 * Remy's phone line: answers his calls, calls him, and calls businesses and people for him. Twilio carries the call,
 * the voice model talks, and what he asks for goes to the same Remy as everywhere else through a connection to his home
 * that is opened only after he has proved it's him. A call for him to someone else never gets that connection.
 */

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

export interface Errand {
  kind: "business" | "contact";
  who: string;
  /** What he called them, when `who` says it otherwise. */
  called?: string;
  number: string;
  /** When the work that asks for it began, and when he last asked there to be called with the result. */
  began?: number;
  wants?: number;
  /** Finishes "I'm calling to …", said to the other side first. */
  purpose: string;
  find_out?: string;
  may_share?: string;
  /** Where the number was found. */
  source_url?: string;
  /** He asked for this call himself, in his own words, so it doesn't need another yes. */
  asked: boolean;
  /** The request that asks for it, which makes at most one call. */
  request?: string;
  /** The run in the shared record that asks for it. */
  run?: string;
  /** He asked on a call with Remy, so Remy has to tell him about it there, whatever a window shows. */
  spoken?: boolean;
}

/** How long he sees who Remy is about to call, and why, before it dials. */
export const SHOWN_MS = 8_000;
/** On a call Remy tells him instead, and has this long to say it and be heard. Otherwise the call waits for his tap. */
const TELL_MS = 20_000;
const HEAR_MS = 10_000;
/** How often Remy tries to work out how a call ended before it settles for less. */
const READS = 5;
/** How long a window has to say it shows the call. Without one, the call waits for his tap. */
const SEEN_MS = 2_500;
/** After "don't call me", how long new work doesn't ring him with its result either: he may still be putting the same request another way. */
const HUSH_MS = 60 * 60_000;
const ASK_MS = 10 * 60_000;
const TICKET_MS = 90_000;
const PIN_WAIT_MS = 6_000;
const PIN_MOST_MS = 25_000;
const QUIET_LINE_MS = 90_000;
const HOLD_MS = 6 * 60_000;
const QUESTION_MS = 60_000;
const REJOINS = 3;
const OWNER_SECONDS = 60 * 60;
/** The longest call Remy makes for him, and how many. */
const ERRAND_SECONDS = 10 * 60;
const ERRANDS_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60_000;
const RINGS_PER_DAY = 10;
const CHECK_MS = 30_000;
const LIMIT_CHECK_S = 5;
const STRANGER = "Hi, this is Remy, an AI assistant. I can't take calls from this number. Goodbye.";

type Link = { socket: Socket; waiting: Map<string, { delegation: string; timer: ReturnType<typeof setInterval> }>; confirm?: { id: string; prompt: string; app?: string; kind: PhoneRequest["kind"]; expires_at: number }; open: Set<string> };
interface Active { id: string; ws: Socket; voice: Voice; pin: string; verified: boolean; since: number; timers: Set<ReturnType<typeof setTimeout>>; link?: Promise<Link>; requests: Set<string>; telling?: { call: string; who: string; purpose: string; said: string; named?: boolean }; thinking?: boolean; again?: { delegation: string }; bye?: boolean; closed?: boolean }

const text = (value: unknown, most: number) => typeof value === "string" ? value.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, most) : "";
/** Whether `request` is `by` or one of the requests under it: a run's are its id and a count. */
const within = (by: string, request?: string) => request === by || request?.startsWith(`${by}:`) === true;

export class Line {
  readonly store: PhoneStore;
  readonly gate: Gate;
  private readonly active = new Map<string, Active>();
  private readonly links = new Set<Link>();
  private readonly questions = new Map<string, { call: string; delegation: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly dialing = new Map<string, ReturnType<typeof setTimeout>>();
  /** Calls whose number is being looked up, which a stop reaches before there is a row for them. */
  private readonly looking = new Set<{ kind: Errand["kind"]; who: string; called?: string; request?: string; stopped?: boolean; held?: boolean }>();
  /** Calls being written up now. */
  private readonly writing = new Set<string>();
  /** Calls waiting for a window to say it shows them. */
  private readonly unseen = new Map<string, () => void>();
  /** What to do next on a call, while it's still being decided. */
  private readonly deciding = new Map<string, Promise<void>>();
  /** Goes up when everything is forgotten, so what was waiting on something then changes nothing. */
  private era = 0;
  private readonly warmed = new Map<string, Promise<Socket>>();
  private readonly now: () => number;
  private readonly deps: LineDeps;

  constructor(deps: LineDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.store = new PhoneStore(deps.sql);
    this.gate = new Gate(deps.sql, this.now);
    // Their connections to his home didn't survive the restart, so nothing here could answer them.
    for (const { id } of this.store.requests(this.now())) this.store.settle(id);
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    (this.deps.log ?? ((name, more) => console.log(JSON.stringify({ event: name, ...more }))))(event, fields);
  }

  private url(path: string, call?: string): string {
    return `${this.deps.base}/v1/phone/${path}${call ? `?call=${call}` : ""}`;
  }

  private get left(): number {
    return Math.max(0, Math.floor(this.store.settings().day_minutes * 60 - this.store.usedSeconds(this.now())));
  }

  /** Follows the call's audio to this line. The ticket works once, for this call, for a short while. */
  private join(row: Row): string {
    const value = crypto.randomUUID();
    row.inner.ticket = { value, expires: this.now() + TICKET_MS };
    this.store.save(row);
    return connect(this.url("stream").replace(/^http/, "ws"), value, this.url("after", row.id));
  }

  // ---- Twilio's webhooks, whose signature the Worker has already checked

  /** Answers one webhook with TwiML, or with nothing for a status. */
  async webhook(kind: string, call: string | null, params: URLSearchParams): Promise<string> {
    const sid = params.get("CallSid") ?? "";
    if (!CALL_SID.test(sid) || params.get("AccountSid") !== this.deps.account.sid) return reject();
    if (kind === "voice") return this.incoming(sid, params);
    const row = call ? this.store.get(call) : this.store.bySid(sid);
    if (!row || (row.inner.sid && row.inner.sid !== sid)) return kind === "status" ? "" : hangup();
    if (!row.inner.sid) {
      row.inner.sid = sid;
      this.store.save(row);
      if (row.inner.stopped) this.deps.wait(this.deps.twilio.end(sid).catch(() => {}));
    }
    if (kind === "status") {
      await this.status(row, params);
      return "";
    }
    if (!OPEN.includes(row.state) || row.inner.stopped) return hangup();
    if (kind === "key") return this.key(row, params);
    return kind === "after" ? this.after(row) : hangup();
  }

  private async incoming(sid: string, params: URLSearchParams): Promise<string> {
    if (params.get("To") !== this.deps.account.number) return reject();
    const known = this.store.bySid(sid);
    if (known) return OPEN.includes(known.state) && !known.inner.stopped && !known.inner.ending && !this.active.has(known.id) ? twiml(this.join(known)) : hangup();
    if (!this.store.rang(sid, this.now())) return hangup();
    const settings = this.store.settings();
    const from = usNumber(params.get("From"));
    const owner = from !== undefined && from === settings.owner_number;
    if (!this.gate.called(owner || (settings.other_phones && from) ? from! : "stranger")) return reject("busy");
    if (!settings.owner_number || !settings.pin || (!owner && !(settings.other_phones && from))) return hangup(STRANGER);
    if (this.gate.lockedUntil()) {
      if (!owner || !this.gate.callBack()) return hangup("This line is locked for now. Unlock it in the Remy app.");
      this.deps.wait(new Promise((resolve) => setTimeout(resolve, 5_000)).then(() => this.callHim("Someone typed the wrong PIN too many times on your Remy number, so it was locked. Your PIN just now unlocked it. If the wrong ones weren't you, nobody got in.", true)).catch(() => {}));
      return hangup("This line is locked for now. I'll call you right back.");
    }
    if (this.left < 60) return hangup("You've used today's phone minutes. You can raise the limit in the Remy app.");
    if (this.store.open().some((row) => row.kind === "you" && row.state === "live")) return hangup("I'm already on another call with you. Try again in a moment.");
    const now = this.now();
    const row = this.store.add({ id: crypto.randomUUID(), direction: "in", kind: "you", who: "You", number: from!, state: "live", at: now, answered_at: now, inner: { sid, opened: now } });
    this.deps.alarm(now + CHECK_MS);
    this.changed(row);
    return twiml(this.join(row));
  }

  /** Someone pressed a key on a call Remy made to his number, so it isn't voicemail. They still have to type his PIN. */
  private key(row: Row, params: URLSearchParams): string {
    if (row.kind !== "you" || row.direction !== "out" || !/^[0-9*#]$/.test(params.get("Digits") ?? "")) return hangup();
    return twiml(this.join(this.live(row)));
  }

  /** The audio ended while the call goes on: Remy is done, wants the PIN said in words, or dropped and comes back. */
  private after(row: Row): string {
    if (row.inner.ending) return hangup(row.inner.ending.say);
    if (row.inner.prompt === "next") {
      row.inner.prompt = "said";
      return twiml(say("Hi, it's Remy. Type your PIN."), this.join(row));
    }
    row.inner.rejoins = (row.inner.rejoins ?? 0) + 1;
    if (row.inner.rejoins > REJOINS) {
      row.outcome = "dropped";
      row.inner.ending = {};
      this.store.save(row);
      return hangup("Sorry, I'm having trouble with this call. Goodbye.");
    }
    return twiml(this.join(row));
  }

  /** Connects to the voice model while Twilio still says the opening line, so the first answer isn't kept waiting. */
  private warm(id: string): void {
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

  private live(row: Row): Row {
    if (row.state !== "live") {
      row.state = "live";
      row.answered_at ??= this.now();
      this.store.save(row);
      this.changed(row);
    }
    return row;
  }

  private async status(row: Row, params: URLSearchParams): Promise<void> {
    const status = params.get("CallStatus");
    if (!OPEN.includes(row.state)) return;
    if (status === "in-progress" && row.direction === "out" && row.kind !== "you" && row.state === "dialing") {
      this.live(row);
      this.warm(row.id);
    }
    if (status === "completed") await this.over(row.id, undefined, Number(params.get("CallDuration")));
    if (status === "busy") await this.over(row.id, "busy");
    if (status === "no-answer") await this.over(row.id, "no_answer");
    if (status === "failed" || status === "canceled") await this.over(row.id, status === "failed" ? "dropped" : "no_answer", 0, true);
  }

  // ---- The call's audio

  /** Takes Twilio's audio socket. Nothing is known about it until its first message carries a ticket. */
  stream(ws: Socket): void {
    let call: Active | undefined;
    const late = setTimeout(() => ws.close(1008), 5_000);
    ws.addEventListener("message", ({ data }) => {
      let message: any;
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

  private later(call: Active, ms: number, then: () => void): void {
    const timer = setTimeout(() => {
      call.timers.delete(timer);
      if (!call.closed) then();
    }, Math.max(0, ms));
    call.timers.add(timer);
  }

  private fromPhone(call: Active, message: any): void {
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
      let frame: any;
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

  private async fromHome(call: Active, link: Link, frame: any): Promise<void> {
    if (frame?.type === "turn" || frame?.type === "activity" || frame?.type === "history.deleted") return this.deps.home.show([frame]);
    if (frame?.type === "confirm" && typeof frame.id === "string") {
      link.confirm = { id: frame.id, prompt: text(frame.prompt, 600), app: text(frame.app, 60) || undefined, kind: ["send", "delete", "pay"].includes(frame.kind) ? frame.kind : "other", expires_at: Number(frame.expires_at) || this.now() + 5 * 60_000 };
      return;
    }
    if (frame?.type === "confirm.cleared") {
      if (link.confirm?.id === frame.id) link.confirm = undefined;
      link.open.delete(frame.id);
      if (this.store.settle(String(frame.id))) this.push();
      if (call.closed && !link.waiting.size && !link.open.size) this.drop(link);
      return;
    }
    if (frame?.type !== "reply" || typeof frame.text !== "string") return;
    const waiting = link.waiting.get(frame.id);
    if (waiting) clearInterval(waiting.timer);
    const delegation = waiting?.delegation ?? null;
    const confirm = frame.state === "confirm" ? link.confirm : undefined;
    // It still counts as waiting here, so hanging up now doesn't close the connection its answer needs.
    const { era } = this;
    const how = confirm && await this.deps.home.consent(confirm.id).catch(() => undefined);
    if (era !== this.era) return;
    link.waiting.delete(frame.id);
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

  private drop(link: Link): void {
    this.links.delete(link);
    for (const { timer } of link.waiting.values()) clearInterval(timer);
    link.waiting.clear();
    try { link.socket.close(1000); } catch {}
  }

  // ---- Calls for him

  private decide(call: Active, delegation: string): Promise<void> {
    const deciding = this.step(call, delegation);
    if (!this.deciding.has(call.id)) {
      const settled = deciding.catch(() => {}).then(() => { if (this.deciding.get(call.id) === settled) this.deciding.delete(call.id); });
      this.deciding.set(call.id, settled);
    }
    return deciding;
  }

  /** They don't want calls like this: Remy never calls the number again, whether or not they're still on the line. */
  private decline({ id, number }: Row): void {
    this.store.block(number, this.now());
    if (this.store.get(id)) this.update(id, (now) => {
      now.outcome = "declined";
      now.summary = "";
      now.follow_ups = [];
    });
  }

  private async step(call: Active, delegation: string): Promise<void> {
    if (call.thinking) {
      call.again = { delegation };
      return;
    }
    call.thinking = true;
    let step: Step;
    const row = this.store.get(call.id)!;
    try {
      step = await this.deps.next(row, this.store.lines(call.id));
    } catch (error) {
      this.log("phone_step_failed", { error: error instanceof Error ? error.name : "error" });
      step = { do: "say", text: "Say you didn't catch that, and ask them to repeat it." };
    }
    call.thinking = false;
    const declined = step.do === "finish" && step.outcome === "declined";
    if (declined) this.decline(row);
    if (call.closed || !this.store.get(call.id)) return;
    const { voice } = call;
    const newer = call.again;
    call.again = undefined;
    const name = this.store.settings().owner_name ?? "him";
    if (step.do === "press") {
      voice.press(step.digits);
      this.store.say(call.id, { who: "note", text: `Pressed ${step.digits.replace(/w/gi, " ").trim()}`, at: this.now() });
      voice.note("The keys were pressed. Stay silent until something needs an answer. If a person answers, introduce yourself again first.", delegation);
    } else if (step.do === "say") voice.tell(step.text, delegation);
    else if (step.do === "ask") {
      const question = { id: crypto.randomUUID(), text: step.question, expires_at: this.now() + QUESTION_MS };
      this.update(call.id, (row) => { row.questions = [...(row.questions ?? []), question].slice(-5); });
      this.questions.set(question.id, { call: call.id, delegation, timer: setTimeout(() => {
        this.questions.delete(question.id);
        if (!call.closed) voice.tell(`${name} couldn't be reached to answer that. Carry on without it, or say he'll get back to them.`, delegation);
      }, QUESTION_MS) });
      voice.tell(`Ask them to hold on a moment while you check with ${name}.`, delegation);
      this.beside(`On the call to ${this.store.get(call.id)!.who}, this came up and needs his answer in the app: ${step.question}`);
    } else if (step.do === "finish") {
      const { outcome, summary, follow_ups } = step;
      if (!declined) this.update(call.id, (now) => Object.assign(now, { outcome, summary, follow_ups }));
      const last = { say: outcome === "voicemail" ? undefined : closing(name, this.store.settings().callback_number ?? this.deps.account.number) };
      if (outcome === "voicemail") return this.finish(call, last);
      voice.tell(declined ? "Say sorry for the trouble. Don't say goodbye yet." : "Thank them in one short sentence. Don't say goodbye yet.", delegation);
      voice.afterSpeech(() => this.finish(call, last), 6_000);
      return;
    }
    if (newer) await this.decide(call, newer.delegation);
  }

  /** Tells him on the call he's having with Remy at the same time, if there is one. */
  private beside(words: string): boolean {
    for (const call of this.active.values()) {
      if (call.closed || !call.verified || this.store.get(call.id)?.kind !== "you") continue;
      call.voice.tell(words);
      return true;
    }
    return false;
  }

  /** Why Remy may not call this number for him now. Asked again right before dialing, since a lookup, a yes or another call takes time. */
  private refusal(number: string, daily?: number): string | undefined {
    const settings = this.store.settings();
    const now = this.now(), recent = (at: number) => at > now - DAY_MS;
    if (!settings.calls_for_you || !settings.owner_name || !settings.callback_number) return "Calling other people is off. It's in Settings, under Phone.";
    if (this.store.blocked(number)) return "They asked not to be called by Remy, so it won't call this number again.";
    if (this.store.unsettled().some((row) => row.number === number)) return "Remy is still writing up its last call to this number. Try again in a minute.";
    if (this.store.open().some((row) => row.kind !== "you")) return "Remy is already on a call to someone. Wait until that one ends.";
    if (this.left < 60) return "Today's phone minutes are used up.";
    if (!decentHour(number, now, settings.time_zone)) return "It's outside 9 in the morning to 8 in the evening where that number is, so Remy won't call now.";
    if (this.store.dialed(now).filter(recent).length >= ERRANDS_PER_DAY) return `Remy makes at most ${ERRANDS_PER_DAY} calls like this in a day.`;
    const before = this.store.dialed(now, number);
    if (daily !== undefined && (before.length >= 3 || before.filter(recent).length >= daily)) return "Remy has called this number as often as it may for now.";
    return undefined;
  }

  /** Checks a call he asked for and shows it to him. It dials by itself only when he asked for exactly this kind of call, a window shows it and nothing about it needs a warning. */
  async propose(errand: Errand): Promise<Call> {
    const { era } = this;
    const refuse = (why: string): never => { throw new PhoneError(why); };
    const settings = this.store.settings();
    const who = text(errand.who, 60), purpose = text(errand.purpose, 160).replace(/[.!?\s]+$/, "").replace(/^to\s+/i, "");
    if (!who || !purpose) refuse("Say who to call and what for.");
    const target = dialable(errand.number, [this.deps.account.number, settings.owner_number, settings.callback_number]);
    if (!target.ok) {
      throw new PhoneError({ emergency: "Remy never calls emergency or other three-digit services. Tell him to dial it himself.", not_us: "Remy can only call US numbers.",
        special: "That number charges extra or isn't an ordinary phone, so Remy won't call it.", own_number: "That's his own number or Remy's." }[target.reason]);
    }
    const { number } = target;
    const key = errand.request && `call:${errand.request}`;
    const called = text(errand.called, 120) || undefined;
    const lookup: { kind: Errand["kind"]; who: string; called?: string; request?: string; stopped?: boolean; held?: boolean } = { kind: errand.kind, who, called, request: errand.request };
    const check = (daily?: number) => {
      if (era !== this.era) refuse("The phone was reset.");
      if (lookup.stopped) refuse("He stopped it before it dialed.");
      if (key && this.store.asked(key) !== undefined) refuse("One request makes one call, and this one already did or was stopped. He can ask again.");
      const why = this.refusal(number, daily);
      if (why) refuse(why);
    };
    check();
    let type: string | undefined;
    this.looking.add(lookup);
    try { type = await this.deps.twilio.lineType(number); } catch (error) {
      this.log("phone_lookup_failed", { status: error instanceof TwilioError ? error.status : 0 });
    } finally { this.looking.delete(lookup); }
    if (!type || !["landline", "fixedVoip", "mobile", "nonFixedVoip", "tollFree"].includes(type)) refuse(`Remy couldn't confirm what kind of number ${shown(number)} is, so it won't call it. Give him the number instead.`);
    const cell = type === "mobile" || type === "nonFixedVoip";
    const daily = cell || errand.kind === "contact" ? 1 : 2;
    check(daily);
    const source = /^https?:\/\/[^\s<>"]{4,400}$/.test(errand.source_url ?? "") ? errand.source_url : undefined;
    const consent = errand.kind === "contact" ? this.store.consented(number) ? "given" as const : "needed" as const : undefined;
    const warning = errand.kind === "contact" ? undefined
      : !source ? "Remy couldn't find a page that lists this number. Check it's right before calling."
      : cell ? "This looks like a cell phone. US law wants the person's yes before an AI calls one. Only go ahead if they give this number to customers."
      : type === "tollFree" ? "The rules on AI calls to toll-free numbers aren't settled. Only go ahead if they give this number to customers." : undefined;
    const on = errand.spoken ? this.asking(errand.request) : undefined;
    const starts = errand.asked && !lookup.held && !warning && errand.kind === "business" && (!errand.spoken || on !== undefined);
    const now = this.now();
    const row: Row = {
      id: crypto.randomUUID(), direction: "out", kind: errand.kind, who, number, purpose, find_out: text(errand.find_out, 600) || undefined, may_share: text(errand.may_share, 300) || undefined, ...(source ? { source_url: source } : {}), ...(errand.run ? { run: errand.run } : {}),
      state: starts ? "starting" : "asking", at: now, ...(warning ? { warning } : {}), ...(consent ? { consent } : {}),
      action: crypto.randomUUID(), inner: { daily, ...(called ? { called } : {}), began: errand.began ?? now, ...(errand.wants ? { wants: errand.wants } : {}), ...(errand.spoken ? { spoken: true } : {}), ...(starts ? { see_by: now + (on ? TELL_MS + HEAR_MS : SEEN_MS) } : {}) },
    };
    for (const other of this.store.waiting()) this.cancel(other);
    this.store.add(row);
    if (key) this.store.askOnce(key, row.id, now);
    this.deps.alarm(row.inner.see_by ?? now + CHECK_MS);
    const seen = starts && !on ? this.seen(row.id) : undefined;
    this.changed(row);
    if (starts && on) this.tellFirst(on, row);
    await seen;
    const placed = this.store.get(row.id);
    if (!placed) throw new PhoneError("The phone was reset.");
    return shownCall(placed);
  }

  /** The call with him on which he made this request, while it lasts. */
  private asking(request?: string): Active | undefined {
    return request ? [...this.active.values()].find((call) => call.verified && !call.closed && call.requests.has(request)) : undefined;
  }

  /** Has Remy tell him on their call what it is about to do. The countdown starts once Remy has named who it calls. */
  private tellFirst(call: Active, row: Row): void {
    if (call.telling) this.wait(call.telling.call);
    call.telling = { call: row.id, who: row.who, purpose: row.purpose ?? "", said: "" };
    call.voice.tell(`Tell him now, before anything else: you're about to call ${row.who} at ${digits(row.number)}, to ${row.purpose}.${row.may_share ? ` You may tell them: ${row.may_share}.` : ""} He can say stop.`);
    this.later(call, TELL_MS, () => {
      if (call.telling?.call !== row.id || call.telling.named) return;
      call.telling = undefined;
      if (this.wait(row.id)) call.voice.tell(`The call to ${row.who} hasn't started. It waits for his tap in the Remy app.`);
    });
  }

  /** Nobody saw or heard about this call in time, so it waits for his tap. With `counting`, also one that was about to dial. */
  private wait(id: string, counting = false): boolean {
    const row = this.store.get(id);
    if (row?.state !== "starting" || (row.starts_at && !counting)) return false;
    clearTimeout(this.dialing.get(id));
    this.dialing.delete(id);
    this.update(id, (now) => {
      now.state = "asking";
      now.starts_at = undefined;
    });
    this.unseen.get(id)?.();
    return true;
  }

  /** He wrote more to the run that asked, or in the call's own thread, so a call that hasn't dialed waits for his tap. `by`: that run, its request or the call. */
  hold(by: string): void {
    for (const one of this.looking) if (within(by, one.request)) one.held = true;
    for (const id of [by, ...this.store.made(`call:${by}`)]) this.wait(id, true);
  }

  /** He knows about this call: it dials in a moment unless he stops it. */
  private starts(id: string): void {
    const row = this.store.get(id);
    if (row?.state !== "starting" || row.starts_at) return;
    if (this.now() > (row.inner.see_by ?? 0)) return void this.wait(id);
    this.update(id, (now) => { now.starts_at = this.now() + SHOWN_MS; });
    this.countDown(id, SHOWN_MS);
    this.deps.alarm(this.now() + SHOWN_MS);
  }

  /** Waits for a window to say it shows this call, which starts the countdown. When none does, the call waits for his tap. */
  private seen(id: string): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.unseen.delete(id);
        resolve();
      };
      const timer = setTimeout(() => {
        this.wait(id);
        done();
      }, SEEN_MS);
      this.unseen.set(id, done);
    });
  }

  private countDown(id: string, ms: number): void {
    clearTimeout(this.dialing.get(id));
    this.dialing.set(id, setTimeout(() => this.deps.wait(this.dial(id)), ms));
  }

  private cancel(row: Row, why?: string): Row {
    clearTimeout(this.dialing.get(row.id));
    this.dialing.delete(row.id);
    const gone = this.update(row.id, (now) => {
      now.state = "cancelled";
      now.ended_at = this.now();
      now.starts_at = undefined;
      if (why) now.summary = why;
    });
    this.unseen.get(row.id)?.();
    return gone;
  }

  private async dial(id: string): Promise<void> {
    clearTimeout(this.dialing.get(id));
    this.dialing.delete(id);
    const row = this.store.get(id);
    if (!row || (row.state !== "starting" && row.state !== "asking")) return;
    const settings = this.store.settings();
    const seconds = Math.min(ERRAND_SECONDS, this.left);
    const now = this.now();
    const why = this.refusal(row.number, row.inner.daily);
    if (why) return void this.cancel(row, why);
    this.store.countDialed(row.number, now);
    Object.assign(row, { state: "dialing", at: now, starts_at: undefined });
    row.inner.opened = now;
    const opening = disclosure(settings.owner_name!, row.purpose!);
    await this.place(row, twiml(pause(1), say(opening), this.join(row)), seconds);
  }

  /** Whether the call is known to be over. One Twilio is still placing has no id to hang up yet: `place` does it. */
  private async stop(row: Row): Promise<boolean> {
    if (row.state === "asking" || row.state === "starting") {
      this.cancel(row);
      return true;
    }
    const call = this.active.get(row.id);
    if (call) this.finish(call, {});
    if (!OPEN.includes(row.state)) return true;
    this.update(row.id, (now) => {
      now.inner.stopped = true;
      now.inner.ticket = undefined;
      if (row.state === "dialing") now.summary = "You stopped this call before anyone answered.";
    });
    if (!row.inner.sid) return false;
    await this.deps.twilio.end(row.inner.sid);
    return true;
  }

  /** Stops every call for him to someone else, dialed or not, or those `CallStops` says, and says who they were to. One Twilio can't be told about now is `unsure` and ended by `tick`. */
  async stopCalls({ request, undialed, later, who, mine, never = [] }: CallStops = {}): Promise<Stopped[]> {
    const only = request ? this.store.made(`call:${request}`) : [], him = request ? this.store.made(`him:${request}`) : [];
    const now = this.now(), from = never.flatMap((one) => this.store.made(`call:${one}`));
    if (request) for (const kind of ["call", "him"]) this.store.askOnce(`${kind}:${request}`, "", now);
    for (const one of never) for (const kind of mine ? ["him"] : later ? ["call", "him"] : ["call"]) this.store.askOnce(`${kind}:${one}`, "", now);
    const going = [...this.store.waiting(), ...(undialed ? [] : this.store.open())];
    const errands = [...[...this.looking].map((one) => ({ ...one, one: one as object, asked: never.some((by) => within(by, one.request)) })),
      ...going.flatMap((row) => (row.kind === "you" ? [] : [{ kind: row.kind, who: row.who, called: row.inner.called, one: row as object, asked: from.includes(row.id) }]))];
    const named = (loosely: boolean) => errands.filter((one) => (!loosely || one.kind === "business") && [one.who, one.called].some((name) => name !== undefined && namesCall(name, who!, loosely)));
    // "The store" is the one a request for a store called, or any business when no request says so.
    const place = () => errands.filter((one) => one.kind === "business" && (never.length ? one.asked && onlyKind(who!) : onlyKind(who!, true)));
    const covered = new Set((mine ? [] : who === undefined ? errands : [named(false), named(true), place()].find((some) => some.length) ?? []).map(({ one }) => one));
    const looked = [...this.looking].filter((one) => !one.stopped && covered.has(one) && (!request || within(request, one.request)));
    for (const one of looked) {
      one.stopped = true;
      if (one.request) this.store.askOnce(`call:${one.request}`, "", now);
    }
    const rows = going.filter((row) => row.kind === "you" ? row.state === "dialing" && (later || him.includes(row.id)) : covered.has(row) && (!request || only.includes(row.id)));
    if (later) this.store.hush(now, now + (mine ? HUSH_MS : 0));
    const rings = later || request ? this.store.dropRings(request && `him:${request}`) : [];
    const stopped = await Promise.all(rows.map((row) => this.stop(row).then((over) => (over ? {} : { unsure: true as const }), () => {
      this.log("phone_stop_failed");
      return { unsure: true as const };
    })));
    return [...looked.map(({ who }) => ({ who, dialed: false })), ...rows.map(({ kind, who, state }, n) => ({ who: kind === "you" ? "you" : who, dialed: OPEN.includes(state), ...stopped[n] })), ...rings.map((at) => ({ who: "you", dialed: false, at }))];
  }

  /** Calls for him whose result he hasn't been told yet. */
  private underWay(): Row[] {
    const writing = [...this.writing].flatMap((id) => this.store.get(id) ?? []);
    return [...this.store.waiting(), ...this.store.open(), ...this.store.unsettled(), ...writing].filter((row) => row.kind !== "you");
  }

  /** What there is after a stop that ended no call, so nobody says one is off while it can go on. `never`: the requests it covers. `all`: every request for a call that is still being worked on. */
  outcome(never: string[], { who, mine, later }: CallStop, all: string[] = []): Left {
    const made = never.flatMap((one) => (mine ? ["him"] : later ? ["call", "him"] : ["call"]).map((kind) => this.store.asked(`${kind}:${one}`)));
    const going = [...this.store.waiting(), ...this.store.open()].filter((row) => row.kind !== "you");
    const off = (later && this.underWay().length > 0) || made.some((id) => id === "" || (id !== undefined && this.store.get(id)?.state === "cancelled"));
    const on = going.find((row) => made.includes(row.id)) ?? (who !== undefined && (!off || onlyKind(who)) ? going[0] : undefined);
    const yet = who === undefined || off || on ? undefined : all.find((one) => this.store.asked(`call:${one}`) === undefined);
    return { never: off, ...(on ? { going: on.who } : {}), ...(yet ? { yet } : {}) };
  }

  /** A call as the shared record keeps it, with what was said once it's written up. */
  look(id: string): { call: Call; lines?: Said[] } | undefined {
    const row = this.store.get(id);
    return row && { call: shownCall(row), ...(row.inner.told && row.summary ? { lines: this.store.lines(id) } : {}) };
  }

  /** Calls his own number. `ask`: nobody asked for it now, so his settings and quiet hours decide. */
  async callHim(brief: string | undefined, asked: boolean, key?: string, due = false): Promise<Call> {
    const settings = this.store.settings();
    const now = this.now();
    if (key && !due && this.store.asked(key) !== undefined) throw new PhoneError("This request already called him, or was stopped.");
    if (!settings.owner_number || !settings.pin) throw new PhoneError("Add his phone number and a PIN in Settings, under Phone, first.");
    if (this.store.blocked(settings.owner_number)) throw new PhoneError("Someone at that number asked not to be called by Remy.");
    if (!asked && (!settings.call_me || quietAt(settings.quiet, now, settings.time_zone))) throw new PhoneError("He doesn't want calls now.");
    if (this.store.open().some((row) => row.kind === "you")) throw new PhoneError("Remy is already on a call with him.");
    if (this.store.dialed(now, "him").filter((at) => at > now - DAY_MS).length >= RINGS_PER_DAY) throw new PhoneError(`Remy has called him ${RINGS_PER_DAY} times in the last day, which is its limit.`);
    if (this.left < 60) throw new PhoneError("Today's phone minutes are used up.");
    this.store.countDialed("him", now);
    const row: Row = { id: crypto.randomUUID(), direction: "out", kind: "you", who: "You", number: settings.owner_number, state: "dialing", at: now,
      inner: { opened: now, brief: brief && text(brief, 900) } };
    this.store.add(row);
    if (key && due) this.store.bind(key, row.id);
    else if (key) this.store.askOnce(key, row.id, now);
    await this.place(row, twiml(pressKey("Hi, it's Remy, your AI assistant. Press any key, then type your PIN at the tone.", this.url("key", row.id))), Math.min(OWNER_SECONDS, this.left));
    const placed = this.store.get(row.id);
    if (!placed) throw new PhoneError("The phone was reset.");
    if (placed.state === "failed") throw new PhoneError("The call didn't go through. Try again in a minute.");
    return shownCall(placed);
  }

  private async place(row: Row, answer: string, seconds: number): Promise<void> {
    this.store.save(row);
    this.changed(row);
    this.deps.alarm(this.now() + CHECK_MS);
    try {
      const sid = await this.deps.twilio.place({ to: row.number, twiml: answer, status: this.url("status", row.id), seconds });
      const now = this.store.get(row.id);
      if (now) this.update(row.id, (one) => { one.inner.sid = sid; }, true);
      if (!now || now.inner.stopped) await this.hangUp(sid);
    } catch (error) {
      this.log("phone_dial_failed", error instanceof TwilioError ? { status: error.status, code: error.code } : { error: "unreachable" });
      if (error instanceof TwilioError && error.status < 500) await this.over(row.id, "dropped", 0, true);
    }
  }

  /** Tells Twilio to end a call nothing here follows any more, and keeps trying from `tick` until it has. */
  private async hangUp(sid: string): Promise<void> {
    this.store.owed(sid);
    this.deps.alarm(this.now() + CHECK_MS);
    try { await this.deps.twilio.end(sid); } catch (error) {
      if (!(error instanceof TwilioError) || error.status >= 500 || error.status === 429) return;
    }
    this.store.hungUp(sid);
  }

  // ---- Endings

  /** Ends the audio; Twilio then asks what to do next and hears `ending`. If it doesn't, the call is hung up anyway. */
  private finish(call: Active, ending: { say?: string }, outcome?: Outcome): void {
    if (call.closed) return;
    this.update(call.id, (row) => {
      row.inner.ending = ending;
      if (outcome) row.outcome ??= outcome;
    }, true);
    this.shut(call);
    const sid = this.store.get(call.id)?.inner.sid;
    if (sid) setTimeout(() => { if (OPEN.includes(this.store.get(call.id)?.state ?? "done")) this.deps.wait(this.deps.twilio.end(sid).catch(() => {})); }, 20_000);
  }

  private shut(call: Active): void {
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
    try { call.ws.close(1000); } catch {}
    void call.link?.then((link) => { if (!link.waiting.size && !link.open.size) this.drop(link); }).catch(() => {});
  }

  /** Twilio's audio went away. The call may be over, or it asks for the audio again in a moment. */
  private dropped(call: Active): void {
    this.shut(call);
  }

  /** The call is over. Runs once however many times Twilio says so. */
  private async over(id: string, outcome?: Outcome, seconds = 0, failed = false): Promise<void> {
    const call = this.active.get(id);
    if (call) this.shut(call);
    const row = this.store.get(id);
    if (!row || row.inner.told) return;
    const now = this.now();
    const talked = row.answered_at !== undefined;
    row.state = failed ? "failed" : "done";
    row.ended_at = now;
    row.seconds = Number.isFinite(seconds) && seconds > 0 ? seconds : talked && !failed ? Math.round((now - row.answered_at!) / 1000) : 0;
    if (row.kind === "you" && talked && !row.inner.verified) row.outcome = "wrong_pin";
    row.outcome ??= outcome ?? (!talked ? "no_answer" : row.kind === "you" || row.inner.ending ? "answered" : "dropped");
    row.inner.told = true;
    row.inner.ticket = undefined;
    row.questions = undefined;
    this.store.save(row);
    this.store.countUsed(row.seconds, row.at);
    this.changed(row);
    this.log("phone_call_over", { kind: row.kind, direction: row.direction, outcome: row.outcome, seconds: row.seconds, ...row.timing });
    this.deps.alarm(now + CHECK_MS);
    await this.writeUp(row);
  }

  /** Finds out how a call ended and puts it in his thread. Until it has, Remy doesn't call that number again. */
  private async writeUp(row: Row): Promise<void> {
    if (this.writing.has(row.id)) return;
    this.writing.add(row.id);
    try { await this.written(row); } finally { this.writing.delete(row.id); }
  }

  private async written(row: Row): Promise<void> {
    const { id } = row, { era } = this;
    await this.deciding.get(id);
    if (era !== this.era || !this.store.get(id)) return;
    let lines = this.store.lines(id);
    if (!this.store.get(id)!.summary && this.store.get(id)!.outcome !== "declined" && lines.filter((line) => line.who === "them" || line.who === "you").length) {
      const found = await this.deps.report(row, lines).catch(() => undefined);
      if (era !== this.era || !this.store.get(id)) return;
      const theirs = lines.filter((line) => line.who === "them").map((line) => line.text);
      const no = theirs.some((words) => LEAVE_US.test(words));
      const unread = this.store.get(id)!.inner.unread ?? 0;
      // Without knowing what they said, Remy can't know whether it may call them again.
      if (!found && !no && theirs.length && unread + 1 < READS) return void this.update(id, (now) => { now.inner.unread = unread + 1; }, true);
      if (found?.declined || no) this.decline(row);
      else if (found) this.update(id, (now) => { now.summary = found.summary; now.follow_ups = found.follow_ups; }, true);
    }
    if (this.store.get(id)!.outcome === "declined") {
      this.store.unsay(id);
      lines = [];
    }
    if (this.store.get(id)!.inner.gone) return void await this.forget(id);
    const told = this.update(id, (now) => { now.summary ||= plain(now); });
    if (!await this.record(told, lines)) return;
    if (told.kind === "you" || told.inner.stopped) return;
    if (this.beside(`The call to ${told.who} is finished. Tell him: ${told.summary}`)) return;
    if (this.store.settings().call_me && await this.deps.home.away().catch(() => false) && !this.store.hushed(told.inner)) await this.callHim(`The call to ${told.who} is finished. ${told.summary}`, false).catch(() => {});
  }

  /** Tells his home how a call stands. False when it couldn't, and then `tick` does it again. */
  private async record(row: Row, lines?: Said[]): Promise<boolean> {
    const heard = await this.deps.home.call(shownCall(row), lines).then(() => true, (error) => {
      this.log("phone_record_failed", { error: error instanceof Error ? error.name : "error" });
      return false;
    });
    if (heard ? lines && this.store.get(row.id)?.inner.untold : this.store.get(row.id)) this.update(row.id, (now) => { now.inner.untold = !heard || undefined; }, true);
    if (!heard) this.deps.alarm(this.now() + CHECK_MS);
    return heard;
  }

  /** Deletes a call and its thread. When the thread can't go yet, the call stays too. */
  private async forget(id: string): Promise<boolean> {
    if (!await this.deps.home.gone(id)) return false;
    this.store.remove(id);
    return true;
  }

  /** Looks after what a timer or a lost webhook could leave behind; returns when to look again. */
  async tick(): Promise<void> {
    const now = this.now();
    for (const row of this.store.waiting()) {
      if (row.state === "starting" && (row.starts_at ?? row.inner.see_by ?? 0) <= now) {
        if (!row.starts_at) this.wait(row.id);
        else if (row.starts_at < now - 60_000) this.cancel(row, "Remy couldn't call in time, so it didn't.");
        else await this.dial(row.id);
      } else if (row.state === "asking" && row.at + ASK_MS <= now) this.cancel(row);
    }
    for (const row of this.store.open()) {
      if (!["dialing", "live"].includes(row.state) || now - row.at < 20_000) continue;
      if (!row.inner.sid) {
        if (now - row.at > 2 * 60_000) await this.over(row.id, "dropped", 0, true);
        continue;
      }
      const found = await this.deps.twilio.call(row.inner.sid).catch(() => null);
      if (found === null) continue;
      if (!found || ["completed", "failed", "canceled", "busy", "no-answer"].includes(found.status)) {
        await this.over(row.id, found?.status === "busy" ? "busy" : found?.status === "no-answer" ? "no_answer" : undefined, 0, found?.status === "failed");
      } else if (row.inner.stopped || (row.state === "live" && this.left <= 0) || now - (row.answered_at ?? row.at) > (row.kind === "you" ? OWNER_SECONDS : ERRAND_SECONDS) * 1000 + 60_000) await this.deps.twilio.end(row.inner.sid).catch(() => {});
    }
    for (const row of this.store.unsettled()) this.deps.wait(this.writeUp(row));
    for (const row of this.store.untold(now)) {
      if (row.inner.told) {
        if (row.summary) this.deps.wait(this.writeUp(row));
      } else if (await this.record(row) && this.store.get(row.id)) this.update(row.id, (one) => { one.inner.untold = undefined; }, true);
    }
    for (const sid of this.store.hangups()) await this.hangUp(sid);
    for (const { brief, key } of this.store.rings(now)) await this.callHim(brief, true, key, true).catch((error) => this.log("phone_ring_skipped", { reason: error instanceof PhoneError ? "refused" : "failed" }));
    const next = this.store.nextRing();
    if (this.store.open().length || this.store.waiting().length || this.store.unsettled().length || this.store.untold(now).length || this.store.hangups().length) this.deps.alarm(now + CHECK_MS);
    else if (next !== undefined) this.deps.alarm(Math.max(next, now + 1_000));
  }

  /** Calls him at a time he asked for. */
  ringAt(at: number, brief: string, key?: string): void {
    if (key && this.store.asked(key) !== undefined) throw new PhoneError("This request already set one, or was stopped.");
    if (!Number.isFinite(at) || at < this.now() - 60_000 || at > this.now() + 30 * DAY_MS) throw new PhoneError("Pick a time in the next 30 days.");
    const { owner_number, pin } = this.store.settings();
    if (!owner_number || !pin) throw new PhoneError("Add his phone number and a PIN in Settings, under Phone, first.");
    this.store.addRing(at, text(brief, 900), key);
    if (key) this.store.askOnce(key, "", this.now());
    this.deps.alarm(at);
  }

  // ---- The Home window

  private update(id: string, change: (row: Row) => void, quiet = false): Row {
    const row = this.store.get(id)!;
    change(row);
    this.store.save(row);
    if (!quiet) this.changed(row);
    return row;
  }

  private changed(row: Row): void {
    this.deps.wait(Promise.all([
      this.deps.home.show([{ type: "phone.call", call: shownCall(row) }]),
      row.inner.told ? undefined : this.record(row),
    ]).catch(() => {}));
  }

  private push(): void {
    this.deps.wait(this.deps.home.show([{ type: "phone", phone: this.phone() }]).catch(() => {}));
  }

  async check(): Promise<Record<string, unknown>> {
    const { owner_number, pin, calls_for_you } = this.store.settings();
    const voice = await this.deps.live().then((socket) => { socket.close(1000); return "ready"; }, (error) => error instanceof PhoneError ? error.message : "unreachable");
    return { number: this.deps.account.number, voice, owner_number_set: owner_number !== undefined, pin_set: pin !== undefined, calls_for_you };
  }

  phone() {
    const { pin, time_zone: _zone, ...settings } = this.store.settings();
    const locked = this.gate.lockedUntil();
    return {
      number: this.deps.account.number, ...settings, pin_set: pin !== undefined, used_minutes: Math.ceil(this.store.usedSeconds(this.now()) / 60),
      ...(locked ? { locked_until: locked } : {}), calls: this.store.recent(30).map(shownCall), requests: this.store.requests(this.now()),
    };
  }

  private async change(changes: Record<string, unknown>): Promise<void> {
    const set: Partial<Settings> = {};
    const settings = this.store.settings();
    const number = (value: unknown, own: (string | undefined)[]) => {
      const found = dialable(value, own);
      if (!found.ok) throw new PhoneError("bad_number");
      return found.number;
    };
    if ("owner_name" in changes) {
      const name = text(changes.owner_name, 41).replace(/[^\p{L}\p{M}\p{N} .'’-]/gu, "").trim();
      if (!name || name.length > 40) throw new PhoneError("bad_name");
      set.owner_name = name;
    }
    if ("owner_number" in changes) set.owner_number = number(changes.owner_number, [this.deps.account.number]);
    if ("callback_number" in changes) set.callback_number = number(changes.callback_number, [this.deps.account.number]);
    if ("pin" in changes) {
      const pin = String(changes.pin);
      if (!PIN.test(pin) || weakPin(pin)) throw new PhoneError("weak_pin");
      const { era } = this;
      set.pin = await hashPin(pin, this.deps.secret);
      if (era !== this.era) throw new PhoneError("gone");
    }
    if ("quiet" in changes) {
      const { from, to } = (changes.quiet ?? {}) as Record<string, unknown>;
      if (clockMinute(from) === undefined || clockMinute(to) === undefined) throw new PhoneError("bad_hours");
      set.quiet = { from: String(from), to: String(to) };
    }
    if ("day_minutes" in changes) {
      const minutes = Number(changes.day_minutes);
      if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) throw new PhoneError("bad_minutes");
      set.day_minutes = minutes;
    }
    for (const key of ["call_me", "other_phones", "calls_for_you"] as const) if (key in changes) set[key] = changes[key] === true;
    if (set.calls_for_you && !(set.owner_name ?? settings.owner_name)) throw new PhoneError("need_name");
    if (set.calls_for_you && !(set.callback_number ?? settings.callback_number)) throw new PhoneError("need_callback");
    this.store.set(set);
    if (set.owner_number && set.owner_number !== settings.owner_number) this.store.dropRings();
    if (changes.unlock === true || set.pin) this.gate.right();
    this.push();
  }

  /** Answers a window's `phone.*` message. The Home object has checked that this device may approve things. */
  async message(message: Record<string, any>): Promise<Record<string, unknown>> {
    const { id } = message;
    const found = typeof message.call === "string" ? this.store.get(message.call) : undefined;
    const row = found?.inner.gone ? undefined : found;
    const need = () => { if (!row) throw new PhoneError("not_found"); return row; };
    const shows = (call: string) => ({ type: "phone.call", id, call: { ...shownCall(this.store.get(call)!), transcript: this.store.lines(call) } });
    try {
      switch (message.type) {
        case "phone.get": break;
        case "phone.set":
          await this.change((message.changes ?? {}) as Record<string, unknown>);
          break;
        case "phone.ring": {
          const key = `ring:${id}`, made = this.store.asked(key);
          if (made !== undefined && !this.store.get(made)) throw new PhoneError("gone");
          return shows(made ?? (await this.callHim(undefined, true, key)).id);
        }
        case "phone.call.shown":
          if (!need().inner.spoken) this.starts(row!.id);
          this.unseen.get(row!.id)?.();
          return shows(row!.id);
        case "phone.call.get": return shows(need().id);
        case "phone.call.answer": {
          const { state, action, consent, number, who } = need();
          if (message.yes !== true && OPEN.includes(state)) {
            await this.stop(need());
            return shows(row!.id);
          }
          if (state !== "asking" && state !== "starting") throw new PhoneError("gone");
          if (need().at + ASK_MS <= this.now()) {
            this.cancel(need(), message.yes === true ? "Your yes came too late, so Remy didn't call." : undefined);
            throw new PhoneError("gone");
          }
          if (message.yes !== true) this.cancel(need());
          else {
            if (message.action !== action) throw new PhoneError("changed");
            if (consent === "needed") {
              if (message.consent !== true) throw new PhoneError("need_consent");
              this.store.consent(number, who, this.now());
              this.update(need().id, (now) => { now.consent = "given"; }, true);
            }
            if (this.store.open().some((other) => other.kind !== "you" && other.id !== row!.id)) throw new PhoneError("busy");
            await this.dial(need().id);
          }
          return shows(row!.id);
        }
        case "phone.call.stop": {
          await this.stop(need());
          return shows(row!.id);
        }
        case "phone.call.delete":
          if (OPEN.includes(need().state)) throw new PhoneError("still_going");
          if (this.store.waiting().some((one) => one.id === row!.id)) this.cancel(row!);
          if (this.store.unsettled().some((one) => one.id === row!.id)) this.update(row!.id, (now) => { now.inner.gone = true; }, true);
          else if (!await this.forget(row!.id)) throw new PhoneError("still_going");
          this.push();
          break;
        case "phone.call.reply": {
          const question = this.questions.get(message.question);
          const answer = text(message.text, 500);
          if (!question || question.call !== need().id || !answer) throw new PhoneError("gone");
          clearTimeout(question.timer);
          this.questions.delete(message.question);
          this.update(row!.id, (now) => { for (const one of now.questions ?? []) if (one.id === message.question) one.answer = answer; });
          this.store.say(row!.id, { who: "note", text: `You answered: ${answer}`, at: this.now() });
          this.active.get(row!.id)?.voice.tell(`Back to them with his answer: ${answer}`, question.delegation);
          return shows(row!.id);
        }
        case "phone.request.answer": {
          const link = [...this.links].find((one) => one.open.has(message.request));
          if (!link || typeof message.yes !== "boolean") throw new PhoneError("gone");
          link.socket.send(JSON.stringify({ type: "confirm.answer", id: message.request, yes: message.yes }));
          break;
        }
        default: throw new PhoneError("unknown");
      }
      return { type: "phone", id, phone: this.phone() };
    } catch (error) {
      if (!(error instanceof PhoneError)) this.log("phone_message_failed", { type: message.type, error: error instanceof Error ? error.name : "error" });
      return { type: "error", id, error: error instanceof PhoneError ? error.message : "phone_failed" };
    }
  }

  /** Forgets everything and hangs up, when his home is wiped or the phone is turned off for good. */
  async wipe(): Promise<void> {
    this.era += 1;
    const going = this.store.open().flatMap((row) => row.inner.sid ?? []);
    for (const call of [...this.active.values()]) this.shut(call);
    for (const link of [...this.links]) this.drop(link);
    for (const timer of this.dialing.values()) clearTimeout(timer);
    this.dialing.clear();
    for (const done of this.unseen.values()) done();
    this.store.wipe();
    for (const sid of going) this.store.owed(sid);
    if (going.length) this.deps.alarm(this.now() + CHECK_MS);
    this.gate.right();
    await Promise.all(going.map(async (sid) => {
      for (let wait = 1_000; ; wait *= 2) {
        try {
          await this.deps.twilio.end(sid);
          return this.store.hungUp(sid);
        } catch {
          if (wait > 4_000) return this.log("phone_wipe_hang_up_failed");
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    }));
  }
}

/** Asking not to be called again, in so many words, for when no model can say how the call ended. */
const LEAVE_US = /\b(?:(?:do not|don['’]?t|never|stop|quit)\s+(?:\w+\s+){0,2}call(?:ing)?\s+(?:me|us|here|this|again|back)|(?:take|remove)\s+(?:me|us|this number|our number|my number)\s+(?:off|from)|do[- ]not[- ]call list)\b/i;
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

/** What to tell him about a call nobody could sum up. */
function plain(row: Row): string {
  const who = row.kind === "you" ? "You" : row.who;
  if (row.outcome === "no_answer") return row.kind === "you" ? "You didn't pick up." : `${who} didn't answer.`;
  if (row.outcome === "busy") return row.kind === "you" ? "Your line was busy." : `${who}'s line was busy.`;
  if (row.outcome === "voicemail") return `${who} went to voicemail. Remy didn't leave a message.`;
  if (row.outcome === "declined") return `${who} didn't want to talk to an AI. Remy won't call this number again.`;
  if (row.outcome === "wrong_pin") return `${row.direction === "in" ? "Someone called" : "Someone picked up when Remy called you"} and didn't give the right PIN. They got nothing.`;
  if (row.outcome === "dropped") return row.kind === "you" ? "The call dropped." : `The call to ${who} dropped before Remy got an answer.`;
  if (row.outcome === "limit") return "The call reached its time limit.";
  return row.kind === "you" ? "You talked with Remy." : `Remy talked to ${who} but couldn't write up what they said. The transcript has it.`;
}
