import { DurableObject } from "cloudflare:workers";
import { OWNER } from "../homes.ts";
import { keysClient } from "../keys.ts";
import { ModelLine, RANK, type Rank } from "../line.ts";
import { nextStep, report as callReport } from "../phone/errand.ts";
import { Gate } from "../phone/gate.ts";
import { type Errand as PhoneErrand, Line as PhoneCalls } from "../phone/line.ts";
import { phoneSetup } from "../phone/routes.ts";
import {
  type Call as PhoneCall, type CallStop, type CallStops, type Left, type Line as PhoneSaid, PhoneStore, type Stopped,
} from "../phone/store.ts";
import { Twilio } from "../phone/twilio.ts";
import { PhoneError, type Socket as PhoneSocket } from "../phone/voice.ts";
import { LINE } from "./constants.ts";
import type { SharedEnv, PhoneMessage } from "./types.ts";

/**
 * Remy's phone line: Twilio's calls and their sound (src/phone/line.ts). There is one, the owner's. It asks his home
 * for what he wants over a socket of its own, opened only once the caller has proved to be him.
 */
export class PhoneLine extends DurableObject<SharedEnv> {
  private made?: PhoneCalls;
  private alarmAt?: number;
  constructor(ctx: DurableObjectState, env: SharedEnv) {
    super(ctx, env);
    // An alarm set before a restart still stands, and a later one must not replace it.
    void ctx.blockConcurrencyWhile(async () => { this.alarmAt = await ctx.storage.getAlarm() ?? undefined; });
    // Switched off or on again since: what was waiting to dial was asked for before that, so it's dropped.
    const store = new PhoneStore(ctx.storage.sql);
    if (store.switched(env.PHONE ?? "")) store.quiet(Date.now());
  }

  private get line(): PhoneCalls {
    const setup = phoneSetup(this.env);
    if (!setup) throw new Error("phone off");
    const home = this.env.HOME.get(this.env.HOME.idFromName(OWNER));
    const accept = async (response: Response): Promise<PhoneSocket> => {
      if (!response.webSocket) {
        const { error } = await response.json<{ error?: { code?: unknown } }>().catch(() => ({ error: undefined }));
        throw new PhoneError(`refused with ${response.status}${/^[a-z_]{1,40}$/.test(String(error?.code)) ? ` ${error!.code}` : ""}`);
      }
      response.webSocket.accept();
      return response.webSocket as unknown as PhoneSocket;
    };
    const send = (request: Request) => home.phoneModel(request);
    const turns = new ModelLine();
    const model = (rank: Rank, ms: number) => ({ client: keysClient(this.env, undefined, undefined, this.env.SERVICE_TIER, undefined, undefined, { line: turns, rank, ms, send }), model: this.env.SIMPLE_MODEL ?? this.env.MODEL });
    return this.made ??= new PhoneCalls({
      sql: this.ctx.storage.sql, account: setup.account, base: setup.base, secret: setup.secret, twilio: new Twilio(setup.account),
      live: async () => {
        // A signal still armed after the upgrade would close the open socket, so its timer ends with the handshake.
        const late = new AbortController();
        const timer = setTimeout(() => late.abort(), 6_000);
        try {
          return await accept(await home.fetch(new Request(`${this.env.KEYS_URL}/v1/live/phone`, {
            headers: { authorization: `Bearer ${this.env.KEYS_TOKEN}`, upgrade: "websocket" }, signal: late.signal,
          })));
        } finally {
          clearTimeout(timer);
        }
      },
      remy: async () => accept(await home.fetch(new Request("https://home/v1/node", { headers: { upgrade: "websocket", [LINE]: "1" } }))),
      home: {
        context: () => home.phoneContext(), show: (frames) => home.phoneShow(frames), call: (call, lines) => home.phoneCall(call, lines), gone: (call) => home.phoneGone(call),
        consent: (id) => home.phoneConsent(id), away: () => home.phoneAway(),
      },
      next: (row, lines) => nextStep(model(RANK.first, 12_000), row, lines, AbortSignal.timeout(12_000)),
      report: (row, lines) => callReport(model(RANK.later, 20_000), row, lines, AbortSignal.timeout(120_000)),
      alarm: (at) => {
        if (this.alarmAt !== undefined && this.alarmAt <= at) return;
        this.alarmAt = at;
        this.ctx.waitUntil(this.ctx.storage.setAlarm(at));
      },
      wait: (work) => this.ctx.waitUntil(work.catch((error) => console.error(JSON.stringify({ event: "phone_failed", error: error instanceof Error ? error.name : "error" })))),
    });
  }

  webhook(kind: string, call: string | null, body: string): Promise<string> {
    return this.line.webhook(kind, call, new URLSearchParams(body));
  }

  /** Whether a call would work now, for scripts/phone-setup.mjs, which signs its request as Twilio does. Starts no voice session, so it costs nothing. */
  check(): Promise<Record<string, unknown>> {
    return this.line.check();
  }

  /** Twilio's audio, whose signature the Worker has checked. */
  async fetch(_request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    this.line.stream(server as unknown as PhoneSocket);
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    this.alarmAt = undefined;
    if (phoneSetup(this.env)) await this.line.tick();
  }

  message(message: PhoneMessage): Promise<Record<string, unknown>> {
    return this.line.message(message);
  }

  async look(call: string): Promise<{ call: PhoneCall; lines?: PhoneSaid[] } | undefined> {
    return this.line.look(call);
  }

  stopCalls(which?: CallStops): Promise<Stopped[]> {
    return this.line.stopCalls(which);
  }

  async outcome(never: string[], which: CallStop, all?: string[]): Promise<Left> {
    return this.line.outcome(never, which, all);
  }

  async hold(by: string): Promise<void> {
    this.line.hold(by);
  }

  async propose(errand: PhoneErrand): Promise<{ call: PhoneCall } | { refused: string }> {
    try { return { call: await this.line.propose(errand) }; } catch (error) {
      if (error instanceof PhoneError) return { refused: error.message };
      throw error;
    }
  }

  async callHim(brief: string, at?: number, request?: string): Promise<{ refused?: string }> {
    try {
      if (at === undefined) await this.line.callHim(brief, true, request && `him:${request}`);
      else this.line.ringAt(at, brief, request && `him:${request}`);
      return {};
    } catch (error) {
      if (error instanceof PhoneError) return { refused: error.message };
      throw error;
    }
  }

  async wipe(): Promise<void> {
    if (phoneSetup(this.env)) return this.line.wipe();
    // Who asked not to be called outlives everything else, also while the phone is off.
    new PhoneStore(this.ctx.storage.sql).wipe();
    new Gate(this.ctx.storage.sql).right();
  }
}
