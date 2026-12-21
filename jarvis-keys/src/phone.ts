import { LIVE_CLIENT_EVENTS, liveConversation, type MeteredSession, type PhoneSession, retryBookkeeping } from "./app.ts";
import type { Config } from "./config.ts";
import type { Denial, LedgerClient } from "./ledger.ts";
import type { Meter, MeterHost, MeterState } from "./meter.ts";

/** The admitted call as its object stores it; `sessionID` and what follows arrive with `session.started`. */
export interface PhoneRecord extends PhoneSession {
  sessionID?: string;
  maxSeconds?: number;
  enrolledAt?: number;
}

/** The part of a Durable Object's storage a call and its meter use. */
export interface PhoneStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAll(): Promise<void>;
}

type MeterLinks = Pick<MeterHost, "attach" | "wakeAt"> & { ledger: Pick<LedgerClient, "addLiveUsage" | "endLiveSession"> };

export interface PhoneHost {
  config: Config;
  storage: PhoneStorage;
  ledger: Pick<LedgerClient, "openLiveSession" | "settle" | "addLiveUsage" | "endLiveSession">;
  /** Opens the primary Live socket, not yet accepted, or says why it couldn't. */
  connect(): Promise<WorkerWebSocket | Denial>;
  meter(session: MeteredSession & { enrolledAt?: number }, links: MeterLinks, state?: MeterState): Meter;
}

/** How long the client has to send `phone.start`. */
const START_MS = 15_000;
/** How long OpenAI has to answer `session.start`. */
const STARTED_MS = 15_000;
/** How long OpenAI has to confirm `session.close`, as in its own examples. */
const CLOSE_MS = 15_000;
/** OpenAI reports usage every 15 s, so a socket silent for three reports is dead. */
const SILENT_MS = 45_000;
/** A capped call hangs up once neither side has said a word for this long. */
const TURN_QUIET_MS = 3_000;
/** The alarm runs at least this often during a call, so a restarted object settles soon. */
const KEEPALIVE_MS = 30_000;

const START_FIELDS = new Set(["type", "instructions", "input", "voice", "speech_eagerness", "max_seconds"]);
const EAGERNESS = new Set<unknown>(["low", "medium", "high"]);
const CLIENT_EVENTS = new Set<unknown>(["session.input_audio.append", ...LIVE_CLIENT_EVENTS]);
const TRANSCRIPTS = new Set<unknown>(["session.input_transcript.delta", "session.output_transcript.delta"]);
const METERED = new Set<unknown>(["session.usage.updated", "session.closed", "session.paused", "session.resumed"]);

const AUDIO_IN = '{"type":"session.input_audio.append","audio":"';
const AUDIO_OUT = '"session.output_audio.delta"';

/**
 * Whether a client frame is exactly an audio append, told without parsing
 * it. Nothing but one string may follow the prefix, so a frame can't pass
 * as audio and carry another event.
 */
function isAudioIn(data: string): boolean {
  return data.startsWith(AUDIO_IN) && data.indexOf('"', AUDIO_IN.length) === data.length - 2 && data.endsWith('"}');
}

interface LiveEvent { type?: unknown; reason?: unknown; session?: { id?: unknown }; error?: { code?: unknown; param?: unknown } }

function parse(data: unknown): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(data as string);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return undefined;
}

/** Turns the client's `phone.start` into OpenAI's `session.start`, or says why it can't. */
function sessionStart(data: unknown, config: Config, safetyIdentifier: string): { denial: Denial } | { start: string; maxSeconds: number } {
  const invalid = (message: string, code = "bad_request") => ({ denial: { status: 400, code, message } });
  if (typeof data === "string" && new TextEncoder().encode(data).byteLength > config.maxLiveBytes) {
    return invalid("The `phone.start` frame is too large.", "too_large");
  }
  const request = typeof data === "string" ? parse(data) : undefined;
  if (request?.type !== "phone.start") return invalid("The first frame must be `phone.start`.");
  const field = Object.keys(request).find((name) => !START_FIELDS.has(name));
  if (field) return invalid(`\`${field.slice(0, 64)}\` isn't allowed.`, "field_not_allowed");
  const { instructions, speech_eagerness: eagerness, max_seconds: maxSeconds } = request;
  if (instructions === undefined) return invalid("`instructions` must be a string.");
  const checked = liveConversation(request);
  if ("denial" in checked) return checked;
  if (eagerness !== undefined && !EAGERNESS.has(eagerness)) return invalid("`speech_eagerness` must be low, medium or high.");
  if (typeof maxSeconds !== "number" || !Number.isInteger(maxSeconds) || maxSeconds < 60 || maxSeconds > 3_600) {
    return invalid("`max_seconds` must be a whole number from 60 to 3600.");
  }
  const { audio, ...conversation } = checked.conversation;
  return {
    maxSeconds,
    start: JSON.stringify({
      type: "session.start",
      session: {
        model: config.liveModel,
        delegation: { type: "client" },
        store: false,
        audio: { format: { type: "audio/pcmu", rate: 8000 }, ...audio },
        safety_identifier: safetyIdentifier,
        ...conversation,
        ...(eagerness === undefined ? {} : { speech_eagerness: eagerness }),
      },
    }),
  };
}

/**
 * Relays one phone call between the client's socket and a primary GPT-Live
 * socket, and meters it. The call goes from `waiting` for `phone.start`, to
 * `starting` until OpenAI's `session.started`, to `live`, to `over`. An
 * object restarted mid-call has lost both sockets, so it begins at `over`
 * and its alarm settles what the record says was open.
 *
 * A primary socket has no sideband, so the meter reads usage from the same
 * socket and can never reattach: once the socket is lost the session is
 * gone, and it's billed to OpenAI's last frame. Audio frames are only
 * passed on, with no parsing, storage or logging.
 */
export class PhoneCall {
  private phase: "waiting" | "starting" | "live" | "over" = "over";
  private client: WorkerWebSocket | null = null;
  private upstream: WorkerWebSocket | null = null;
  private start: string | null = null;
  private startSent = false;
  private closing = false;
  private closeSent = false;
  private meter?: Meter;
  private toMeter?: (data: string) => void;
  private meterWake: number | null = null;
  private bound?: Promise<boolean>;
  private heardAt = 0;
  private wordsAt = 0;
  private deadline?: ReturnType<typeof setTimeout>;
  private silence?: ReturnType<typeof setTimeout>;
  private quiet?: ReturnType<typeof setTimeout>;
  private readonly droppedTypes = new Set<string>();

  constructor(private record: PhoneRecord, private readonly host: PhoneHost) {}

  /** Takes the client's socket and starts OpenAI's handshake, so it's done by the time `phone.start` arrives. */
  async open(client: WorkerWebSocket): Promise<void> {
    this.phase = "waiting";
    this.client = client;
    client.addEventListener("message", (event) => this.fromClient(event.data));
    client.addEventListener("close", () => this.clientLeft());
    client.addEventListener("error", () => this.clientLeft());
    client.accept();
    this.expire(START_MS, () => this.fail({ status: 408, code: "start_timeout", message: "No `phone.start` arrived in time." }));
    void this.connect();
    await this.arm();
  }

  /** Runs the meter when it's due. After a restart, or a failed settlement, it settles instead. */
  async alarm(): Promise<void> {
    const { storage } = this.host;
    if (await storage.get("completed")) return storage.deleteAll();
    if (this.phase !== "over") {
      if (this.meter && this.meterWake !== null && Date.now() >= this.meterWake) await this.meter.alarm();
      else await this.arm();
      return;
    }
    if (this.record.sessionID === undefined) return this.release();
    this.meter ??= this.meterFor(this.record.sessionID, (await storage.get("state")) as MeterState | undefined);
    await this.meter.alarm();
  }

  private async connect(): Promise<void> {
    const upstream = await this.host.connect();
    if ("status" in upstream) return this.fail(upstream);
    upstream.addEventListener("message", (event) => this.fromUpstream(event.data));
    upstream.addEventListener("close", () => this.upstreamLeft());
    upstream.addEventListener("error", () => this.upstreamLeft());
    upstream.accept();
    if (this.phase === "over") return this.hangUp(upstream);
    this.upstream = upstream;
    this.sendStart();
  }

  private sendStart(): void {
    if (this.phase !== "starting" || !this.upstream || this.startSent) return;
    this.startSent = true;
    this.send(this.upstream, this.start!);
    this.start = null;
  }

  private fromClient(data: unknown): void {
    if (this.phase === "over") return;
    if (this.phase === "waiting") return this.begin(data);
    const relaying = this.phase === "live" && !this.closing;
    if (typeof data === "string" && isAudioIn(data)) {
      if (relaying) this.send(this.upstream, data);
      return;
    }
    const event = typeof data === "string" ? parse(data) : undefined;
    if (!CLIENT_EVENTS.has(event?.type)) return this.dropped(event?.type);
    if (event!.type === "session.close") this.close(JSON.stringify(event));
    else if (relaying) this.send(this.upstream, JSON.stringify(event));
  }

  private begin(data: unknown): void {
    const { config } = this.host;
    const request = sessionStart(data, config, this.record.safetyIdentifier);
    if ("denial" in request) return this.fail(request.denial, 4400);
    this.phase = "starting";
    this.record = { ...this.record, maxSeconds: request.maxSeconds };
    this.start = request.start;
    this.expire(STARTED_MS, () => this.fail({ status: 504, code: "upstream_timeout", message: "The model provider didn't start the session in time." }));
    this.sendStart();
  }

  private fromUpstream(data: unknown): void {
    if (this.phase === "over" || typeof data !== "string") return;
    this.heardAt = Date.now();
    if (data.slice(0, 160).includes(AUDIO_OUT)) return this.send(this.client, data);
    const event = parse(data) as LiveEvent | undefined;
    if (this.phase !== "live") {
      const id = event?.type === "session.started" ? event.session?.id : undefined;
      if (typeof id === "string" && id) this.live(id);
      else if (event?.type === "error" || event?.type === "session.closed") return this.fail(refusal(event));
    }
    if (TRANSCRIPTS.has(event?.type)) this.wordsAt = this.heardAt;
    this.send(this.client, data);
    if (METERED.has(event?.type)) this.toMeter?.(data);
    if (event?.type === "session.closed") this.finish(event.reason === "connection_lost" && !this.closing);
  }

  private live(sessionID: string): void {
    this.phase = "live";
    this.wordsAt = this.heardAt;
    this.record = { ...this.record, sessionID, enrolledAt: this.heardAt };
    clearTimeout(this.deadline);
    void this.host.storage.put("session", this.record);
    this.meter = this.meterFor(sessionID);
    void this.bind();
    void this.meter.start();
    this.watchSilence();
    if (this.closing) this.close();
  }

  private meterFor(sessionID: string, state?: MeterState): Meter {
    const { ledger } = this.host;
    const { slot, installID, budget, maxSeconds, enrolledAt } = this.record;
    return this.host.meter({ sessionID, installID, budget, maxSeconds, enrolledAt }, {
      attach: async (handlers) => {
        if (this.phase !== "live") return "gone";
        this.toMeter = handlers.message;
        return { send: () => this.close(), close: () => {} };
      },
      wakeAt: (at) => {
        this.meterWake = at;
        return this.arm();
      },
      ledger: {
        addLiveUsage: async (usage) => {
          const bound = await this.bind();
          const status = await ledger.addLiveUsage(usage);
          if (!bound) return { ...status, capped: false };
          if (status.capped) this.finishTurn();
          return status;
        },
        endLiveSession: async (session) => {
          await this.bind();
          await ledger.endLiveSession(session);
          await ledger.settle({ slot });
        },
      },
    }, state);
  }

  /**
   * Ties the slot to the session before usage is reported against it, trying again at the next report if the ledger
   * couldn't be reached. Until then the reserve counts on top of the usage, so a report's cap can't be trusted.
   */
  private bind(): Promise<boolean> {
    const { slot, sessionID } = this.record;
    return this.bound ??= retryBookkeeping(() => this.host.ledger.openLiveSession({ slot, sessionID: sessionID! })).then((bound) => {
      if (!bound) this.bound = undefined;
      return bound;
    });
  }

  /** Asks OpenAI to end the session and waits for its final usage; before the session starts, does so once it has. */
  private close(event = '{"type":"session.close"}'): void {
    this.closing = true;
    if (this.phase !== "live" || this.closeSent) return;
    this.closeSent = true;
    this.expire(CLOSE_MS, () => this.lose());
    this.send(this.upstream, event);
  }

  /**
   * Hangs up a capped call when the turn ends. A primary socket never enters
   * Standby, so OpenAI sends no `session.paused`; a pause in both transcripts
   * stands in for it. The meter's grace period still bounds the wait.
   */
  private finishTurn(): void {
    if (this.quiet !== undefined) return;
    this.quiet = setTimeout(() => {
      this.quiet = undefined;
      if (this.phase !== "live" || !this.meter?.state.cap) return;
      if (Date.now() - this.wordsAt < TURN_QUIET_MS) this.finishTurn();
      else this.toMeter?.('{"type":"session.paused"}');
    }, Math.max(0, this.wordsAt + TURN_QUIET_MS - Date.now()));
  }

  private watchSilence(): void {
    this.silence = setTimeout(() => {
      if (Date.now() - this.heardAt < SILENT_MS) this.watchSilence();
      else this.lose();
    }, this.heardAt + SILENT_MS - Date.now());
  }

  private clientLeft(): void {
    if (this.phase === "over") return;
    this.client = null;
    if (this.phase === "live" || this.startSent) return this.close();
    this.end();
    void this.release();
  }

  private upstreamLeft(): void {
    if (this.phase === "live") this.lose();
    else this.fail({ status: 502, code: "upstream_error", message: "The model provider closed the connection." });
  }

  /** Ends a call whose session never started: nothing is charged and the slot is free again. */
  private fail(denial: Denial, code = 4500): void {
    if (this.phase === "over") return;
    if (this.startSent) console.warn(JSON.stringify({ event: "phone_start_failed", slot: this.record.slot, code: denial.code }));
    this.end(denial, code);
    void this.release();
  }

  /** Ends a call whose upstream socket is gone without `session.closed`, billing to OpenAI's last frame. */
  private lose(): void {
    if (this.phase === "over") return;
    const meter = this.meter!;
    console.warn(JSON.stringify({ event: "phone_live_lost", slot: this.record.slot, closing: this.closing }));
    this.finish(!this.closing);
    void (async () => {
      await meter.idle();
      this.meter = this.meterFor(this.record.sessionID!, { ...meter.state, lastContactAt: this.heardAt });
      await this.meter.start();
    })();
  }

  private finish(lost: boolean): void {
    if (lost) this.end({ status: 502, code: "live_lost", message: "The connection to the model provider was lost." }, 4502);
    else this.end();
  }

  private end(error?: Denial, code = 1000): void {
    this.phase = "over";
    for (const timer of [this.deadline, this.silence, this.quiet]) clearTimeout(timer);
    if (error) this.send(this.client, JSON.stringify({ type: "phone.error", code: error.code, message: error.message }));
    this.hangUp(this.client, code, error?.code);
    this.hangUp(this.upstream);
    this.client = this.upstream = null;
  }

  private async release(): Promise<void> {
    const { ledger, storage } = this.host;
    if (await retryBookkeeping(() => ledger.settle({ slot: this.record.slot }))) await storage.deleteAll();
    else await this.arm();
  }

  private arm(): Promise<void> {
    const keepalive = Date.now() + KEEPALIVE_MS;
    return this.host.storage.setAlarm(this.phase === "over" ? this.meterWake ?? keepalive : Math.min(this.meterWake ?? keepalive, keepalive));
  }

  private expire(ms: number, then: () => void): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(then, ms);
  }

  /** Logs each type of event the client may not send once per call. */
  private dropped(type: unknown): void {
    const name = typeof type === "string" && /^[\w.]{1,64}$/.test(type) ? type : "unknown";
    if (this.droppedTypes.has(name) || this.droppedTypes.size >= 16) return;
    this.droppedTypes.add(name);
    console.log(JSON.stringify({ event: "phone_event_dropped", type: name }));
  }

  /** A socket that closed under us throws here; its close event ends the call. */
  private send(socket: WorkerWebSocket | null, data: string): void {
    try { socket?.send(data); } catch {}
  }

  private hangUp(socket: WorkerWebSocket | null, code = 1000, reason?: string): void {
    try { socket?.close(code, reason); } catch {}
  }
}

/** Why OpenAI refused a session: its error's code and field, never its free text. */
function refusal({ error }: LiveEvent): Denial {
  const detail = [error?.code, error?.param].filter((value) => typeof value === "string" && /^[\w.[\]-]{1,64}$/.test(value)).join(", ");
  return { status: 502, code: "upstream_error", message: `The model provider refused the session${detail ? ` (${detail})` : ""}.` };
}
