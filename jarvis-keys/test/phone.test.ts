import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/app.ts";
import worker, { LedgerObject, PhoneLive } from "../src/worker.ts";

vi.mock("cloudflare:workers", () => {
  class Runtime {
    constructor(protected ctx: unknown, protected env: unknown) {}
  }
  return { DurableObject: Runtime, WorkerEntrypoint: Runtime };
});

const START = Date.UTC(2026, 11, 1, 12, 0, 0);
const OPENAI_KEY = "sk-owner-openai-fixture";
const TOKEN = "jv1_" + "A".repeat(43);
const INSTALL = "install-fixture";
const AUDIO = JSON.stringify({ type: "session.input_audio.append", audio: "f39/fw==" });
const VOICE = JSON.stringify({ type: "session.output_audio.delta", delta: "f39/fw==" });
const hello = { type: "phone.start", instructions: "Be brief.", max_seconds: 600 };

const RealResponse = Response;

type Listener = (event: { data: unknown }) => void;

/** One end of a socket: what the object sends lands in `sent`, and the test plays the other side. */
class FakeSocket implements WorkerWebSocket {
  sent: any[] = [];
  raw: string[] = [];
  closed?: { code?: number; reason?: string };
  accepted = false;
  private readonly listeners: Record<string, Listener[]> = {};
  accept() { this.accepted = true; }
  send(data: string) {
    if (!this.accepted || this.closed) throw new TypeError("The socket isn't open.");
    this.raw.push(data);
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) { this.closed ??= { code, reason }; }
  addEventListener(type: string, listener: Listener | (() => void)) { (this.listeners[type] ??= []).push(listener); }
  receive(data: unknown) {
    if (!this.closed) for (const listener of this.listeners.message ?? []) listener({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
  leave(type: "close" | "error" = "close") { for (const listener of this.listeners[type] ?? []) listener({ data: undefined }); }
  /** Cuts the socket off from an object that no longer exists. */
  sever() { for (const type of Object.keys(this.listeners)) this.listeners[type] = []; }
  types() { return this.sent.map((event) => event.type); }
}

/** The real Worker, ledger and phone object on Node's SQLite, fake sockets and a fake clock that also runs alarms. */
function harness(vars: Record<string, string> = {}) {
  const db = new DatabaseSync(":memory:");
  const env: any = {
    OPENAI_API_KEY: OPENAI_KEY, TYPESAFE_API_KEY: "ts-fixture", ADMIN_TOKEN: "admin-fixture",
    LIVE_METERING: "1", PHONE_LIVE: "on", DEFAULT_TIER: "none", GLOBAL_DAILY_CENTS: "3500", LIVE_PER_MINUTE: "100", ...vars,
  };
  const ledger = new LedgerObject({ storage: {
    sql: { exec: (query: string, ...params: any[]) => ({ toArray: () => db.prepare(query).all(...params) }) },
    transactionSync: (run: () => unknown) => run(),
  } } as any, env);
  const failures: Record<string, number> = {};
  env.LEDGER = { idFromName: () => "ledger", get: () => new Proxy(ledger, { get: (target: any, name: string) => async (...args: unknown[]) => {
    if (failures[name]) {
      failures[name] -= 1;
      throw new Error("ledger unavailable");
    }
    return target[name](...args);
  } }) };

  const objects = new Map<string, PhoneLive>();
  const stored = new Map<string, unknown>();
  let puts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alarm = { id: "", at: 0 };
  const wake = (id: string, at: number) => {
    alarm = { id, at };
    clearTimeout(timer);
    timer = setTimeout(() => void objectFor(id).alarm().catch(() => wake(id, Date.now() + 2_000)), Math.max(0, at - Date.now()));
  };
  const objectFor = (id: string) => {
    let object = objects.get(id);
    if (!object) {
      object = new PhoneLive({ storage: {
        get: async (key: string) => structuredClone(stored.get(key)),
        put: async (key: string, value: unknown) => { puts += 1; stored.set(key, structuredClone(value)); },
        setAlarm: async (at: number) => { puts += 1; wake(id, at); },
        deleteAll: async () => { stored.clear(); clearTimeout(timer); },
      } } as any, env);
      objects.set(id, object);
    }
    return object;
  };
  env.PHONE_CALLS = { idFromName: (name: string) => name, get: objectFor };

  const upstream = new FakeSocket();
  let handshake: () => Promise<unknown> = async () => ({ status: 101, webSocket: upstream });
  const dial = vi.fn((_url: string, _init: RequestInit) => handshake());
  vi.stubGlobal("fetch", dial);
  vi.stubGlobal("Response", class extends RealResponse {
    readonly webSocket?: WorkerWebSocket;
    constructor(body?: ConstructorParameters<typeof RealResponse>[0], init: ResponseInit & { webSocket?: WorkerWebSocket } = {}) {
      super(body, init.webSocket ? { ...init, status: 200 } : init);
      if (init.webSocket) {
        this.webSocket = init.webSocket;
        Object.defineProperty(this, "status", { value: init.status });
      }
    }
  });
  const clients: FakeSocket[] = [];
  vi.stubGlobal("WebSocketPair", class {
    0 = {};
    1 = new FakeSocket();
    constructor() { clients.push(this[1]); }
  });

  ledger.register({
    installID: INSTALL, tokenHash: createHash("sha256").update(TOKEN).digest("hex"), ipKey: "ip",
    limits: { registrationsPerIPPerDay: 10, registrationsPerNetworkMax: 10, registrationsPerDay: 10 } as any, now: START,
  });
  ledger.setTier({ installID: INSTALL, tier: "member" });

  const settle = () => vi.advanceTimersByTimeAsync(0);
  const connect = async (headers: Record<string, string> = {}) => {
    const response: Response = await worker.fetch(new Request("https://keys.test/v1/live/phone", {
      headers: { upgrade: "websocket", authorization: `Bearer ${TOKEN}`, ...headers },
    }), env, { waitUntil: () => {} });
    await settle();
    return response;
  };
  /** An admitted call, waiting for `phone.start`. */
  const open = async () => expect((await connect()).status).toBe(101);
  return {
    env, ledger, upstream, dial, connect, open, settle, clients, stored, failures,
    get client() { return clients.at(-1)!; },
    puts: () => puts,
    setHandshake: (next: typeof handshake) => { handshake = next; },
    /** A call with OpenAI's session running. */
    async live(start: Record<string, unknown> = {}) {
      await open();
      this.client.receive({ ...hello, ...start });
      upstream.receive({ type: "session.started", event_id: "s1", session: { id: "live_phone" } });
      await settle();
    },
    async usage(seconds: number) {
      upstream.receive({ type: "session.usage.updated", event_id: `u${seconds}`, usage: { seconds } });
      await settle();
    },
    async closed(seconds: number, reason = "close_requested") {
      upstream.receive({ type: "session.closed", event_id: "c1", reason, usage: { seconds } });
      await settle();
    },
    /** Passes time with OpenAI still talking, so the socket isn't taken for dead. */
    async talk(ms: number, event: unknown = VOICE) {
      for (let passed = 0; passed < ms; passed += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        upstream.receive(event);
      }
    },
    /** Loses the object, its timers and both sockets; only its storage and alarm survive. */
    restart: () => {
      objects.clear();
      vi.clearAllTimers();
      wake(alarm.id, alarm.at);
      upstream.sever();
      clients.at(-1)!.sever();
    },
    slots: () => db.prepare("SELECT session_id, cents FROM live_open").all(),
    unresolved: () => db.prepare("SELECT * FROM unresolved_live").all(),
    cents: () => ledger.usage(Date.now()).globalCents,
    seconds: () => ledger.liveStatus(INSTALL, Date.now()).liveSeconds,
  };
}

const code = async (response: Response) => ((await response.json()) as any).error.code;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("phone socket admission", () => {
  it("has no storage in the Worker's own settings, so a deploy can be rolled back until the phone is switched on", () => {
    const own = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").split("[env.")[0];
    expect([...own.matchAll(/^class_name = "(\w+)"/gm)].map(([, name]) => name)).toEqual(["LedgerObject", "LiveMeter"]);
    expect([...own.matchAll(/^\[\[migrations\]\]\n((?:.+\n)*)/gm)].map(([, body]) => body)).toEqual([
      'tag = "v1"\nnew_sqlite_classes = ["LedgerObject"]\n', 'tag = "v2"\nnew_sqlite_classes = ["LiveMeter"]\n',
    ]);
  });

  it("answers 404 without that storage, even when switched on", async () => {
    const h = harness();
    delete h.env.PHONE_CALLS;
    expect((await h.connect()).status).toBe(404);
    expect(h.dial).not.toHaveBeenCalled();
  });

  it("is off unless PHONE_LIVE is on, and needs Live metering and an upgrade", async () => {
    for (const value of ["", "off", "1"]) {
      const off = harness({ PHONE_LIVE: value });
      const response = await off.connect();
      expect(response.status).toBe(404);
      expect(off.dial).not.toHaveBeenCalled();
    }
    const unmetered = harness({ LIVE_METERING: "0" });
    const refused = await unmetered.connect();
    expect(refused.status).toBe(503);
    expect(await code(refused)).toBe("not_configured");
    const plain = harness();
    expect((await plain.connect({ upgrade: "h2c" })).status).toBe(426);
    expect(unmetered.dial).not.toHaveBeenCalled();
    expect(plain.dial).not.toHaveBeenCalled();
    expect(plain.slots()).toEqual([]);
  });

  it.each([
    ["an unknown token", 401, "unknown_install", (h: ReturnType<typeof harness>) => h.connect({ authorization: "Bearer jv1_" + "B".repeat(43) })],
    ["no token", 401, "unknown_install", (h: ReturnType<typeof harness>) => h.connect({ authorization: "" })],
    ["no tier", 401, "sign_in_required", (h: ReturnType<typeof harness>) => {
      h.ledger.setTier({ installID: INSTALL, tier: "none" });
      return h.connect();
    }],
    ["the kill switch", 503, "paused", (h: ReturnType<typeof harness>) => {
      h.ledger.setPaused(true);
      return h.connect();
    }],
    ["the PAUSED variable", 503, "paused", (h: ReturnType<typeof harness>) => {
      h.env.PAUSED = "1";
      return h.connect();
    }],
    ["a revoked install", 403, "revoked", (h: ReturnType<typeof harness>) => {
      h.ledger.setRevoked({ installID: INSTALL, revoked: true, now: START });
      return h.connect();
    }],
    ["the month's minutes used up", 429, "live_limit", (h: ReturnType<typeof harness>) => {
      h.ledger.addLiveUsage({ installID: INSTALL, sessionID: "earlier", weightedSeconds: 200 * 60, cents: 1, now: START,
        budget: { key: INSTALL, holder: INSTALL, own: INSTALL, tier: "member", anonymous: false } });
      return h.connect();
    }],
    ["the global daily cap", 503, "service_daily_limit", (h: ReturnType<typeof harness>) => {
      h.env.GLOBAL_DAILY_CENTS = "5";
      return h.connect();
    }],
  ] as const)("refuses %s before anything reaches OpenAI, and holds nothing", async (_name, status, expected, run) => {
    const h = harness();
    const response = await run(h);
    expect(response.status).toBe(status);
    expect(await code(response)).toBe(expected);
    expect(h.dial).not.toHaveBeenCalled();
    expect(h.clients).toEqual([]);
    expect(h.slots()).toEqual([]);
  });

  it("counts against the install's open Live sessions while the call is up", async () => {
    const h = harness({ LIVE_SESSIONS_PER_INSTALL: "1" });
    await h.live();
    expect(await code(await h.connect())).toBe("live_sessions_limited");
    expect(h.dial).toHaveBeenCalledTimes(1);
  });

  it("frees the slot when the call's object can't take it", async () => {
    const h = harness();
    h.env.PHONE_CALLS = { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("object unavailable"); } }) };
    expect((await h.connect()).status).toBe(500);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
  });
});

describe("starting a phone session", () => {
  it("opens OpenAI's socket before phone.start arrives, then sends exactly the session it fixes", async () => {
    const h = harness();
    await h.open();
    expect(h.dial).toHaveBeenCalledTimes(1);
    const [url, init] = h.dial.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    expect(init.headers).toEqual({ Upgrade: "websocket", Authorization: `Bearer ${OPENAI_KEY}` });
    expect(h.upstream.sent).toEqual([]);
    const input = [{ type: "message", role: "developer", content: [{ type: "input_text", text: "Greet him now." }] }];
    h.client.receive({ ...hello, input, voice: "cedar", speech_eagerness: "low" });
    expect(h.upstream.sent).toEqual([{
      type: "session.start",
      session: {
        model: "gpt-live-1.1",
        delegation: { type: "client" },
        store: false,
        audio: { format: { type: "audio/pcmu", rate: 8000 }, output: { voice: "cedar" } },
        safety_identifier: await sha256Hex(INSTALL),
        instructions: "Be brief.",
        input,
        speech_eagerness: "low",
      },
    }]);
    expect(h.upstream.raw[0]).not.toContain(INSTALL);
  });

  it("gives the handshake 5 s, and never cuts the socket once it's open", async () => {
    const h = harness();
    await h.live();
    await h.talk(20_000);
    expect(h.dial.mock.calls[0][1].signal!.aborted).toBe(false);

    const slow = harness();
    slow.setHandshake(() => new Promise((_resolve, reject) => {
      slow.dial.mock.calls[0][1].signal!.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    await slow.open();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(slow.client.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(slow.client.sent).toMatchObject([{ type: "phone.error", code: "upstream_error" }]);
    expect(slow.slots()).toEqual([]);
  });

  it("leaves out what the client doesn't set, and waits for a slow handshake", async () => {
    const h = harness();
    let shake!: (response: unknown) => void;
    h.setHandshake(() => new Promise((resolve) => { shake = resolve; }));
    await h.open();
    h.client.receive(hello);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.upstream.sent).toEqual([]);
    shake({ status: 101, webSocket: h.upstream });
    await h.settle();
    expect(h.upstream.sent).toEqual([{ type: "session.start", session: {
      model: "gpt-live-1.1", delegation: { type: "client" }, store: false, audio: { format: { type: "audio/pcmu", rate: 8000 } },
      safety_identifier: await sha256Hex(INSTALL), instructions: "Be brief.",
    } }]);
  });

  it.each([
    [{ ...hello, model: "gpt-live-1" }, "field_not_allowed"],
    [{ ...hello, tools: [] }, "field_not_allowed"],
    [{ ...hello, store: true }, "field_not_allowed"],
    [{ ...hello, delegation: { type: "responses" } }, "field_not_allowed"],
    [{ ...hello, audio: {} }, "field_not_allowed"],
    [{ ...hello, instructions: undefined }, "bad_request"],
    [{ ...hello, instructions: 7 }, "bad_request"],
    [{ ...hello, input: Array(129).fill({ role: "user" }) }, "bad_request"],
    [{ ...hello, input: [{ role: "system" }] }, "bad_request"],
    [{ ...hello, voice: "robot" }, "bad_request"],
    [{ ...hello, speech_eagerness: "eager" }, "bad_request"],
    [{ ...hello, max_seconds: undefined }, "bad_request"],
    [{ ...hello, max_seconds: 59 }, "bad_request"],
    [{ ...hello, max_seconds: 3601 }, "bad_request"],
    [{ ...hello, max_seconds: 90.5 }, "bad_request"],
    [{ ...hello, instructions: "a".repeat(256 * 1024) }, "too_large"],
    [{ type: "session.start", session: {} }, "bad_request"],
    ["not json", "bad_request"],
    [AUDIO, "bad_request"],
  ] as const)("closes with 4400 on a bad first frame (%#)", async (frame, expected) => {
    const h = harness();
    await h.open();
    h.client.receive(frame);
    await h.settle();
    expect(h.client.sent).toEqual([{ type: "phone.error", code: expected, message: expect.any(String) }]);
    expect(h.client.closed?.code).toBe(4400);
    expect(h.upstream.sent).toEqual([]);
    expect(h.upstream.closed).toBeDefined();
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
  });

  it("gives up after 15 s without phone.start", async () => {
    const h = harness();
    await h.open();
    expect(h.slots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.client.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.client.sent).toMatchObject([{ type: "phone.error", code: "start_timeout" }]);
    expect(h.client.closed?.code).toBe(4500);
    expect(h.upstream.closed).toBeDefined();
    expect(h.upstream.sent).toEqual([]);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
    expect(h.stored.size).toBe(0);
  });

  it("charges nothing and frees the slot when the client leaves before phone.start", async () => {
    const h = harness();
    await h.open();
    h.client.leave();
    await h.settle();
    expect(h.upstream.sent).toEqual([]);
    expect(h.upstream.closed).toBeDefined();
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
  });

  it.each([
    ["is busy", async () => ({ status: 429 }), "upstream_busy"],
    ["refuses the key", async () => ({ status: 401 }), "upstream_error"],
    ["can't be reached", async () => { throw new Error("timed out"); }, "upstream_error"],
  ] as const)("reports a handshake OpenAI %s, for free", async (_name, reply, expected) => {
    const h = harness();
    h.setHandshake(reply);
    await h.open();
    expect(h.client.sent).toMatchObject([{ type: "phone.error", code: expected }]);
    expect(h.client.closed?.code).toBe(4500);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
  });

  it("reports a session OpenAI refuses by its code and field only, for free", async () => {
    const h = harness();
    await h.open();
    h.client.receive(hello);
    h.upstream.receive({ type: "error", error: { code: "unknown_parameter", param: "session.voice", message: `Bad key ${OPENAI_KEY}` } });
    await h.settle();
    expect(h.client.sent).toEqual([{
      type: "phone.error", code: "upstream_error", message: "The model provider refused the session (unknown_parameter, session.voice).",
    }]);
    expect(h.client.closed?.code).toBe(4500);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
  });

  it("gives up on a session OpenAI never starts or hangs up on", async () => {
    const silent = harness();
    await silent.open();
    silent.client.receive(hello);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(silent.client.sent).toMatchObject([{ type: "phone.error", code: "upstream_timeout" }]);
    expect(silent.client.closed?.code).toBe(4500);
    expect(silent.slots()).toEqual([]);

    const dropped = harness();
    await dropped.open();
    dropped.client.receive(hello);
    dropped.upstream.leave();
    await dropped.settle();
    expect(dropped.client.sent).toMatchObject([{ type: "phone.error", code: "upstream_error" }]);
    expect(dropped.slots()).toEqual([]);
    expect(dropped.cents()).toBe(0);
  });

  it("closes and bills a session that starts after the client already left", async () => {
    const h = harness();
    await h.open();
    h.client.receive(hello);
    h.client.leave();
    await h.settle();
    expect(h.slots()).toHaveLength(1);
    h.upstream.receive({ type: "session.started", session: { id: "live_phone" } });
    await h.settle();
    expect(h.upstream.types()).toEqual(["session.start", "session.close"]);
    await h.closed(15);
    expect(h.seconds()).toBe(15);
    expect(h.slots()).toEqual([]);
  });
});

describe("a live phone session", () => {
  it("passes OpenAI's events on unchanged and binds the slot to its session", async () => {
    const h = harness();
    await h.live();
    expect(h.slots()).toEqual([{ session_id: "live_phone", cents: 10 }]);
    const spaced = '{ "event_id": "t1", "type": "session.output_transcript.delta", "delta": "Hi" }';
    const late = '{"delta":"f39/fw==","type":"session.output_audio.delta"}';
    for (const frame of [VOICE, spaced, late]) h.upstream.receive(frame);
    expect(h.client.raw.slice(1)).toEqual([VOICE, spaced, late]);
    expect(h.client.types()[0]).toBe("session.started");
  });

  it("forwards only the client events it knows, and logs the rest by type alone", async () => {
    const h = harness();
    await h.live();
    h.client.receive(AUDIO);
    const allowed = [
      { type: "session.input_audio.append", event_id: "a1", audio: "f39/fw==" },
      { type: "session.instructions.append", delegation_id: null, content: "Say goodbye." },
      { type: "session.thinking.append", delegation_id: "d1", content: "Looking." },
      { type: "session.commentary.append", delegation_id: "d1", content: "Found it." },
      { type: "session.input_audio.mute" }, { type: "session.input_audio.unmute" },
    ];
    for (const event of allowed) h.client.receive(event);
    const secret = "his private words";
    for (const frame of [
      { type: "session.update", session: { delegation: { type: "responses" }, instructions: secret } },
      { type: "session.update", session: {} },
      { type: "response.create", content: secret },
      { type: `x ${secret}` },
      hello,
      `not json ${secret}`,
      "[]",
      '{"type":"session.input_audio.append","audio":"","type":"session.update","session":{}}',
      '{"event_id":"session.input_audio.append","type":"session.update","session":{}}',
    ]) h.client.receive(frame);
    expect(h.upstream.raw[1]).toBe(AUDIO);
    expect(h.upstream.sent.slice(2)).toEqual(allowed);
    const logged = vi.mocked(console.log).mock.calls.flat().map((line) => JSON.parse(line));
    expect(logged).toEqual(["session.update", "response.create", "unknown", "phone.start"]
      .map((type) => ({ event: "phone_event_dropped", type })));
  });

  it("does no storage write, log or ledger call for audio", async () => {
    const h = harness();
    await h.live();
    const before = h.puts();
    const parsed = vi.spyOn(JSON, "parse");
    const usage = vi.spyOn(h.ledger, "addLiveUsage");
    h.client.send = h.upstream.send = () => {};
    for (let i = 0; i < 1_000; i++) {
      h.client.receive(AUDIO);
      h.upstream.receive(VOICE);
    }
    await h.settle();
    expect(parsed).not.toHaveBeenCalled();
    expect(h.puts()).toBe(before);
    expect(usage).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it("bills the final usage once and frees the slot when the client closes the session", async () => {
    const h = harness();
    await h.live();
    await h.usage(15);
    await h.usage(30);
    await h.usage(30);
    expect(h.cents()).toBe(2.5);
    h.client.receive({ type: "session.close", event_id: "bye" });
    h.client.receive(AUDIO);
    expect(h.upstream.sent.at(-1)).toEqual({ type: "session.close", event_id: "bye" });
    await h.closed(36);
    expect(h.client.types().at(-1)).toBe("session.closed");
    expect(h.client.closed?.code).toBe(1000);
    expect(h.upstream.closed).toBeDefined();
    expect(h.seconds()).toBe(36);
    expect(h.cents()).toBe(3);
    expect(h.slots()).toEqual([]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.stored.size).toBe(0);
    expect(h.cents()).toBe(3);
    expect(h.unresolved()).toEqual([]);
  });

  it.each(["close", "error"] as const)("ends the session and bills its final usage when the client drops (%s)", async (how) => {
    const h = harness();
    await h.live();
    await h.usage(15);
    h.client.leave(how);
    expect(h.upstream.types()).toEqual(["session.start", "session.close"]);
    await h.closed(22);
    expect(h.seconds()).toBe(22);
    expect(h.slots()).toEqual([]);
  });

  it("bills to OpenAI's last frame when both sides are gone", async () => {
    const h = harness();
    await h.live();
    await h.usage(15);
    await h.talk(5_000);
    h.client.leave();
    h.upstream.leave();
    await h.settle();
    expect(h.seconds()).toBe(20);
    expect(h.slots()).toEqual([]);
  });

  it.each(["close", "error"] as const)("says live_lost and bills to the last frame when OpenAI drops mid-call (%s)", async (how) => {
    const h = harness();
    await h.live();
    await h.talk(15_000);
    await h.usage(15);
    await h.talk(8_000);
    h.upstream.leave(how);
    h.upstream.leave();
    await h.settle();
    expect(h.client.sent.at(-1)).toMatchObject({ type: "phone.error", code: "live_lost" });
    expect(h.client.closed?.code).toBe(4502);
    expect(h.seconds()).toBe(23);
    expect(h.cents()).toBeCloseTo(23 * 5 / 60);
    expect(h.slots()).toEqual([]);
    expect(h.dial).toHaveBeenCalledTimes(1);
  });

  it("says live_lost after OpenAI's own connection_lost, but not after other endings", async () => {
    const lost = harness();
    await lost.live();
    await lost.closed(9, "connection_lost");
    expect(lost.client.types().slice(-2)).toEqual(["session.closed", "phone.error"]);
    expect(lost.client.closed?.code).toBe(4502);
    expect(lost.seconds()).toBe(9);
    const content = harness();
    await content.live();
    await content.closed(9, "content");
    expect(content.client.types().at(-1)).toBe("session.closed");
    expect(content.client.closed?.code).toBe(1000);
    expect(content.slots()).toEqual([]);
  });

  it("treats 45 s without a frame from OpenAI as a lost session, billed to the last one", async () => {
    const h = harness();
    await h.live();
    await h.usage(15);
    await h.talk(10_000);
    for (let i = 0; i < 44; i++) {
      h.client.receive(AUDIO);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(h.client.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.client.closed?.code).toBe(4502);
    expect(h.upstream.closed).toBeDefined();
    expect(h.seconds()).toBe(25);
    expect(h.slots()).toEqual([]);
  });

  it("frees the slot when OpenAI never confirms a close", async () => {
    const h = harness();
    await h.live();
    await h.usage(15);
    h.client.receive({ type: "session.close" });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.slots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.client.closed?.code).toBe(1000);
    expect(h.client.types()).not.toContain("phone.error");
    expect(h.seconds()).toBe(15);
    expect(h.slots()).toEqual([]);
  });

  it("closes the session at max_seconds", async () => {
    const h = harness();
    await h.live({ max_seconds: 60 });
    await h.talk(59_000);
    expect(h.upstream.types()).toEqual(["session.start"]);
    await h.talk(1_000);
    expect(h.upstream.types()).toEqual(["session.start", "session.close"]);
    await h.closed(60);
    expect(h.client.closed?.code).toBe(1000);
    expect(h.seconds()).toBe(60);
    expect(h.slots()).toEqual([]);
  });

  it("lets the turn finish once the cap is reached, then closes", async () => {
    const h = harness({ MEMBER_PLAN_LIVE_MINUTES: '{"standard":1}' });
    await h.live();
    const words = { type: "session.output_transcript.delta", delta: "and " };
    await h.talk(59_000, words);
    await h.usage(60);
    await h.talk(10_000, words);
    expect(h.upstream.types()).toEqual(["session.start"]);
    await h.talk(2_000);
    expect(h.upstream.types()).toEqual(["session.start"]);
    await h.talk(1_000);
    expect(h.upstream.types()).toEqual(["session.start", "session.close"]);
    await h.closed(74);
    expect(h.client.closed?.code).toBe(1000);
    expect(h.seconds()).toBe(74);
    expect(h.slots()).toEqual([]);
  });

  it("isn't cut off by its own reserve when the ledger misses the session's start", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "12" });
    h.failures.openLiveSession = 6;
    await h.live();
    const [{ cents: reserve }] = h.slots() as { cents: number }[];
    await h.talk(1_000);
    void h.usage(60);
    await h.talk(1_000);
    expect(h.failures.openLiveSession).toBe(0);
    expect(h.cents()).toBe(5 + reserve);
    expect(h.cents()).toBeGreaterThanOrEqual(12);
    await h.talk(20_000);
    expect(h.upstream.types()).not.toContain("session.close");
    expect(h.client.closed).toBeUndefined();
    await h.usage(72);
    expect(h.slots()).toEqual([{ session_id: "live_phone", cents: 0 }]);
    expect(h.cents()).toBe(6);
    await h.closed(75);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(6.25);
  });

  it("closes a capped call that never stops talking after CAP_GRACE_SECONDS", async () => {
    const h = harness({ MEMBER_PLAN_LIVE_MINUTES: '{"standard":1}', CAP_GRACE_SECONDS: "20" });
    await h.live();
    await h.usage(60);
    const words = { type: "session.input_transcript.delta", delta: "and " };
    await h.talk(19_000, words);
    expect(h.upstream.types()).toEqual(["session.start"]);
    await h.talk(1_000, words);
    expect(h.upstream.types()).toEqual(["session.start", "session.close"]);
  });
});

describe("a restarted phone object", () => {
  it("bills a live session to the last usage it saved and frees its slot", async () => {
    const h = harness();
    await h.live();
    await h.talk(15_000);
    await h.usage(15);
    h.restart();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.seconds()).toBe(15);
    expect(h.slots()).toEqual([]);
    expect(h.dial).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.stored.size).toBe(0);
  });

  it("frees the slot of a call whose session never started", async () => {
    const h = harness();
    await h.open();
    h.restart();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.slots()).toEqual([]);
    expect(h.cents()).toBe(0);
    expect(h.stored.size).toBe(0);
  });

  it("retries a settlement the ledger missed, without billing twice", async () => {
    const h = harness();
    await h.live();
    h.failures.addLiveUsage = 1;
    await h.closed(30);
    expect(h.slots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.slots()).toEqual([]);
    expect(h.seconds()).toBe(30);

    const unstarted = harness();
    await unstarted.open();
    unstarted.failures.settle = 3;
    unstarted.client.leave();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(unstarted.slots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(unstarted.slots()).toEqual([]);
    expect(unstarted.cents()).toBe(0);
  });
});
