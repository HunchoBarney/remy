import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstallAdmin, type InstallTier } from "../src/admin.ts";
import { createApp, LIVE_CLIENT_EVENTS, type MeteredSession } from "../src/app.ts";
import { loadConfig, RESPONSES_BOUNDS } from "../src/config.ts";
import { Ledger, type LedgerClient, type Sql } from "../src/ledger.ts";

const OPENAI_KEY = "sk-owner-openai-fixture";
const TYPESAFE_KEY = "ts-owner-typesafe-fixture";
const ADMIN = "admin-fixture-token";

const body = (response: Response): Promise<any> => response.json();
const hashed = (text: string) => createHash("sha256").update(text).digest("hex");

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

function harness(vars: Record<string, string> = {}, options: {
  crashStore?: boolean; ipLimit?: number; sendAlert?: Parameters<typeof createApp>[0]["sendAlert"];
  startMeter?: Parameters<typeof createApp>[0]["startMeter"];
} = {}) {
  const config = loadConfig({
    OPENAI_API_KEY: OPENAI_KEY, TYPESAFE_API_KEY: TYPESAFE_KEY, ADMIN_TOKEN: ADMIN, DEFAULT_TIER: "jarvis", ...vars,
  });
  const db = new DatabaseSync(":memory:");
  const sql: Sql = { all: (query, ...params) => db.prepare(query).all(...params) as any };
  const local = new Ledger(sql, config.metering);
  const ledger = Object.fromEntries(
    ([
      "register", "registerSignedIn", "admit", "renew", "settle", "noteUnresolvedSettlement", "setPaused", "setRevoked", "usage", "lookup", "checkHostedAccess", "setTier", "installState", "addTopup", "addLiveUsage", "liveStatus",
      "linkAccount", "unlinkAccount", "account", "setAccountTier",
      "countCrashReport", "countSpeaksFirst", "noteWebhookFailure", "dueAlerts", "pruneResponseComparisons", "pruneReservations",
      "openLiveSession", "endLiveSession", "linkBillingInstall", "billingCustomer", "bindBillingCustomer",
      "seenBillingEvent", "billingState", "billingManaged", "billingSnapshot", "recordBillingEvent",
    ] as const).map((name) => [name, async (...args: any[]) => (local[name] as any)(...args)]),
  ) as LedgerClient;
  const meters: MeteredSession[] = [];
  const background: Promise<unknown>[] = [];
  const crashes = new Map<string, { body: string; options: unknown }>();
  const calls: Call[] = [];
  let reply: (call: Call) => Response | Promise<Response> = (call) => {
    if (call.url.endsWith("/v1/responses")) {
      return Response.json({ output: [], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } });
    }
    if (call.url.endsWith("/v1/live/sessions")) {
      return Response.json({ session: { id: "live_fixture" }, transport: { type: "webrtc", sdp: "v=0 answer" } }, { status: 201 });
    }
    return Response.json({ answers: {} });
  };
  let clock = Date.UTC(2026, 10, 20, 12, 0, 0);
  let ip = "203.0.113.7";
  const ipHits = new Map<string, number>();
  const app = createApp({
    config,
    ledger,
    ipLimiter: options.ipLimit === undefined ? undefined : {
      limit: async ({ key }) => {
        ipHits.set(key, (ipHits.get(key) ?? 0) + 1);
        return { success: ipHits.get(key)! <= options.ipLimit! };
      },
    },
    now: () => clock,
    sendAlert: options.sendAlert,
    clientIP: () => ip,
    startMeter: async (session) => { await options.startMeter?.(session); meters.push(session); },
    waitUntil: (promise) => { background.push(promise); },
    crashReports: options.crashStore === false ? undefined : {
      put: async (key, value, putOptions) => { crashes.set(key, { body: new TextDecoder().decode(value), options: putOptions }); },
    },
    upstream: async (url, init) => {
      const text = String(init.body);
      let parsed: any;
      try { parsed = JSON.parse(text); } catch { parsed = Object.fromEntries(new URLSearchParams(text)); }
      const call = { url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: parsed };
      calls.push(call);
      return reply(call);
    },
  });
  const request = (path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method: init.method ?? "POST",
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    });
  const register = async () => {
    const response = await request("/v1/installs");
    expect(response.status).toBe(201);
    return (await body(response)) as { installID: string; token: string };
  };
  /** Signs an install in to an account of its own, as Google sign-in would; alone that gets 403 not_admitted (KAR-213). */
  const link = (installID: string, accountID = `google:${installID}`) =>
    local.linkAccount({ installID, accountID, email: `${accountID.slice(7)}@example.com`, now: clock });
  /** Signs an install in to an account on the jarvis plan, so hosted AI serves it. */
  const admit = (installID: string) => {
    link(installID);
    local.setAccountTier({ email: `${installID}@example.com`, tier: "jarvis" });
  };
  const signedIn = async () => {
    const install = await register();
    admit(install.installID);
    return install;
  };
  /** A signed-in install whose account has no plan or tier. */
  const tierless = async () => {
    const install = await register();
    link(install.installID);
    return install;
  };
  return {
    app, db, calls, request, register, link, admit, signedIn, tierless, config, local, ledger, meters, crashes, background,
    now: () => clock,
    setReply: (next: typeof reply) => { reply = next; },
    advance: (ms: number) => { clock += ms; },
    setClock: (ms: number) => { clock = ms; },
    setIP: (next: string) => { ip = next; },
    admin: (path: string, method = "POST") => request(path, { method, token: ADMIN }),
  };
}

const terra = { model: "gpt-6.1-terra", input: [], max_output_tokens: 1000 };
const googleBudget = (installID: string) => ({
  key: `account:google:${installID}`, holder: installID, own: installID, tier: "jarvis", anonymous: false,
});
const sol = { model: "gpt-6.2-sol", input: [], max_output_tokens: 1000 };
const jev = { model: "jev-1.14.0", state: {}, questions: {} };
const live = { sdp: "v=0 offer" };

describe("registration", () => {
  it("checks a declared body limit before reading the install registration stream", async () => {
    const h = harness();
    const request = new Request("http://localhost/v1/installs", {
      method: "POST", headers: { "content-length": "1025" }, body: "{}",
    });
    const read = vi.spyOn(request.body!, "getReader");
    const clone = vi.spyOn(request, "clone");
    expect((await h.app.request(request)).status).toBe(413);
    expect(read).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect((await body(await h.admin("/admin/usage", "GET"))).installs).toBe(0);
  });

  it("bounds a registration body without relying on the declared length", async () => {
    const h = harness();
    const cancelled = vi.fn();
    const bytes = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.encode(" ".repeat(1024)));
        controller.enqueue(bytes.encode(" "));
      },
      cancel: cancelled,
    });
    const request = new Request("http://localhost/v1/installs", {
      method: "POST", body: stream, duplex: "half",
    });
    const clone = vi.spyOn(request, "clone");
    expect((await h.app.request(request)).status).toBe(413);
    expect(clone).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledOnce();
    expect((await h.request("/v1/installs", { body: "" })).status).toBe(201);
    expect((await h.request("/v1/installs", { body: "{}" + " ".repeat(1022) })).status).toBe(201);
  });

  it("returns a token the service stores only as a hash", async () => {
    const h = harness();
    const { installID, token } = await h.register();
    expect(token).toMatch(/^jv1_[A-Za-z0-9_-]{43}$/);
    const rows = h.db.prepare("SELECT * FROM installs").all();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(installID);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("limits new installs per network per day", async () => {
    const h = harness({ REGISTRATIONS_PER_IP_PER_DAY: "2" });
    await h.register();
    await h.register();
    const third = await h.request("/v1/installs");
    expect(third.status).toBe(429);
    expect((await body(third)).error.code).toBe("registration_limited");
    h.setIP("198.51.100.4");
    await h.register();
    h.setIP("203.0.113.7");
    h.advance(86_400_000);
    await h.register();
  });

  it("counts an IPv6 /64 as one network", async () => {
    const h = harness({ REGISTRATIONS_PER_IP_PER_DAY: "2" });
    h.setIP("2001:db8:1:2::1");
    await h.register();
    h.setIP("2001:0db8:0001:0002:ffff:1:2:3");
    await h.register();
    h.setIP("2001:db8:1:2:abcd::9");
    expect((await h.request("/v1/installs")).status).toBe(429);
    h.setIP("2001:db8:1:3::1");
    await h.register();
  });

  it("caps new installs across all networks", async () => {
    const h = harness({ REGISTRATIONS_PER_DAY: "1" });
    await h.register();
    h.setIP("198.51.100.4");
    expect((await h.request("/v1/installs")).status).toBe(429);
  });

  const DEVICE_A = "a".repeat(32);
  const DEVICE_B = "b".repeat(32);

  it("lets a Mac it has seen register again without counting against its network", async () => {
    const h = harness({ REGISTRATIONS_PER_IP_PER_DAY: "1" });
    const first = await h.request("/v1/installs", { body: { device: DEVICE_A } });
    expect(first.status).toBe(201);
    const again = await h.request("/v1/installs", { body: { device: DEVICE_A } });
    expect(again.status).toBe(201);
    expect((await body(again)).installID).not.toBe((await body(first)).installID);
    const newMac = await h.request("/v1/installs", { body: { device: DEVICE_B } });
    expect(newMac.status).toBe(429);
    expect(await body(newMac)).toEqual({ error: {
      code: "registration_limited",
      message: "Too many new Macs were set up on this network today. Sign in to continue, or try again tomorrow.",
    } });
    expect(newMac.headers.get("retry-after")).toBe("43200");
    expect((await h.request("/v1/installs")).status).toBe(429);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.registrations).toContainEqual({ key: "register:all", count: 2 });
    expect(JSON.stringify(usage)).not.toContain(DEVICE_A);
  });

  it("limits registrations per Mac per day, and a refusal counts against nothing", async () => {
    const h = harness({ REGISTRATIONS_PER_DEVICE_PER_DAY: "2", REGISTRATIONS_PER_IP_PER_DAY: "1" });
    for (let i = 0; i < 2; i++) expect((await h.request("/v1/installs", { body: { device: DEVICE_A } })).status).toBe(201);
    const third = await h.request("/v1/installs", { body: { device: DEVICE_A } });
    expect(third.status).toBe(429);
    expect((await body(third)).error.message).toBe("This Mac registered with Remy's service too many times today. Try again tomorrow.");
    expect((await h.request("/v1/installs", { body: { device: DEVICE_B } })).status).toBe(429);
    const counted = h.db.prepare("SELECT key, count FROM counters WHERE key LIKE 'register:%' ORDER BY key").all() as any[];
    expect(counted.map((row) => row.count)).toEqual([2, 2, 1]);
    h.advance(86_400_000);
    expect((await h.request("/v1/installs", { body: { device: DEVICE_A } })).status).toBe(201);
  });

  it("refuses a malformed device id", async () => {
    const h = harness();
    for (const device of ["A".repeat(32), "a".repeat(31), 7]) {
      const response = await h.request("/v1/installs", { body: { device } });
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("bad_request");
    }
    expect((await h.request("/v1/installs", { body: "not json" })).status).toBe(400);
    expect(h.db.prepare("SELECT * FROM installs").all()).toHaveLength(0);
  });

  it("books a re-registered install's spend against its Mac's daily cap", async () => {
    const h = harness({ JEV_CALL_CENTS: "25", INSTALL_DAILY_CENTS: "60" });
    const first = await body(await h.request("/v1/installs", { body: { device: DEVICE_A } }));
    h.admit(first.installID);
    for (let i = 0; i < 2; i++) expect((await h.request("/v1/jev", { token: first.token, body: jev })).status).toBe(200);
    const again = await body(await h.request("/v1/installs", { body: { device: DEVICE_A } }));
    h.admit(again.installID);
    const refused = await h.request("/v1/jev", { token: again.token, body: jev });
    expect((await body(refused)).error.code).toBe("daily_limit");
    const other = await h.signedIn();
    expect((await h.request("/v1/jev", { token: other.token, body: jev })).status).toBe(200);
  });
});

describe("Live sessions", () => {
  const fixed = (installHash: string) => ({
    model: "gpt-live-1.1",
    delegation: { type: "client" },
    store: false,
    idle_timeout_s: 8,
    wake_policy: { type: "speech" },
    safety_identifier: installHash,
    client: { data_channel: { allowed_client_events: LIVE_CLIENT_EVENTS } },
  });
  const hash = async (text: string) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");

  it("opens a client-delegated session for the pinned model with the owner's key and returns OpenAI's answer", async () => {
    const h = harness({ LIVE_SESSION_CENTS: "8" });
    const { installID, token } = await h.signedIn();
    const input = [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "Context" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Earlier: open Notes" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Opened." }] },
    ];
    const response = await h.request("/v1/live/sessions", {
      token,
      body: { ...live, instructions: "Be brief.", input, voice: "cedar", idle_timeout_s: 20, vad_threshold: 0.6 },
    });
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ session: { id: "live_fixture" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/live/sessions");
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(h.calls[0].body).toEqual({
      session: {
        ...fixed(await hash(installID)),
        idle_timeout_s: 20,
        wake_policy: { type: "speech", vad_threshold: 0.6 },
        instructions: "Be brief.",
        input,
        audio: { output: { voice: "cedar" } },
      },
      transport: { type: "webrtc", sdp: "v=0 offer" },
    });
    expect(JSON.stringify(h.calls[0].body)).not.toContain(installID);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.top).toEqual([{ installID, cents: 8 }]);
  });

  it("fixes everything but the offer when the app sets nothing else", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    expect(h.calls[0].body.session).toEqual(fixed(await hash(installID)));
    expect(LIVE_CLIENT_EVENTS).toEqual([
      "session.close", "session.instructions.append", "session.thinking.append", "session.commentary.append",
      "session.input_audio.mute", "session.input_audio.unmute",
    ]);
  });

  it("starts a speaks_first session talking, with no wake policy, and has the meter close it after its limit", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.signedIn();
    expect((await h.request("/v1/live/sessions", { token, body: { ...live, speaks_first: true } })).status).toBe(201);
    const talking: Record<string, unknown> = { ...fixed(await hash(installID)) };
    delete talking.idle_timeout_s;
    delete talking.wake_policy;
    expect(h.calls[0].body.session).toEqual(talking);
    const budget = googleBudget(installID);
    expect(h.meters).toEqual([{ sessionID: "live_fixture", installID, budget, maxSeconds: 120 }]);
    expect((await h.request("/v1/live/sessions", { token, body: { ...live, speaks_first: false } })).status).toBe(201);
    expect(h.calls[1].body.session).toEqual(fixed(await hash(installID)));
    expect(h.meters[1]).toEqual({ sessionID: "live_fixture", installID, budget });
  });

  it("bounds speaks_first: a boolean only, never with a wait for speech, only metered, and so many a day per Mac", async () => {
    const h = harness({ LIVE_METERING: "1", LIVE_SPEAKS_FIRST_PER_DAY: "1" });
    const { token } = await h.signedIn();
    for (const extra of [{ speaks_first: "yes" }, { speaks_first: true, idle_timeout_s: 8 }, { speaks_first: true, vad_threshold: 0.5 }]) {
      const refused = await h.request("/v1/live/sessions", { token, body: { ...live, ...extra } });
      expect(refused.status).toBe(400);
      expect((await body(refused)).error.code).toBe("bad_request");
    }
    expect((await h.request("/v1/live/sessions", { token, body: { ...live, speaks_first: true } })).status).toBe(201);
    const limited = await h.request("/v1/live/sessions", { token, body: { ...live, speaks_first: true } });
    expect(limited.status).toBe(429);
    expect((await body(limited)).error.code).toBe("speaks_first_limit");
    expect(h.calls).toHaveLength(1);
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    h.advance(86_400_000);
    expect((await h.request("/v1/live/sessions", { token, body: { ...live, speaks_first: true } })).status).toBe(201);

    const unmetered = harness();
    const other = await unmetered.signedIn();
    const refused = await unmetered.request("/v1/live/sessions", { token: other.token, body: { ...live, speaks_first: true } });
    expect(refused.status).toBe(400);
    expect(unmetered.calls).toHaveLength(0);
  });

  it("refuses fields the service decides and malformed ones, without calling upstream or charging", async () => {
    const h = harness({ LIVE_PER_MINUTE: "100" });
    const { token } = await h.signedIn();
    for (const extra of [
      { model: "gpt-live-1" }, { delegation: { type: "responses" } }, { store: true }, { triggers: [] },
      { client: { data_channel: { allowed_client_events: "all" } } }, { tools: [] }, { safety_identifier: "x" },
      { audio: { output: { voice: "cedar" } } }, { wake_policy: { type: "speech" } }, { acknowledgement_delay_ms: 0 },
      { session: {} }, { transport: {} },
    ]) {
      const response = await h.request("/v1/live/sessions", { token, body: { ...live, ...extra } });
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("field_not_allowed");
    }
    for (const request of [
      {}, { sdp: "" }, { sdp: 7 }, { ...live, instructions: 7 }, { ...live, input: "hi" },
      { ...live, input: Array(129).fill({ type: "message", role: "user", content: [] }) },
      { ...live, input: [{ type: "message", role: "system", content: [] }] }, { ...live, input: [null] },
      { ...live, voice: "robot" }, { ...live, voice: { id: "voice_custom" } },
      { ...live, idle_timeout_s: 4 }, { ...live, idle_timeout_s: 61 }, { ...live, idle_timeout_s: 8.5 },
      { ...live, vad_threshold: 1.5 }, { ...live, vad_threshold: "0.5" },
    ]) {
      const response = await h.request("/v1/live/sessions", { token, body: request });
      expect(response.status, JSON.stringify(request).slice(0, 80)).toBe(400);
      expect((await body(response)).error.code).toBe("bad_request");
    }
    expect((await h.request("/v1/live/sessions", { token, body: { sdp: "a".repeat(64 * 1024 + 1) } })).status).toBe(413);
    expect((await h.request("/v1/live/sessions", { token, body: { ...live, instructions: "a".repeat(256 * 1024) } })).status).toBe(413);
    expect(h.calls).toHaveLength(0);
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBe(0);
  });

  it("passes a provider's 400 through, maps other failures, and refunds them all", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ error: { message: "Invalid SDP offer" } }, { status: 400 }));
    const rejected = await h.request("/v1/live/sessions", { token, body: live });
    expect(rejected.status).toBe(400);
    expect((await body(rejected)).error.message).toBe("Invalid SDP offer");
    h.setReply(() => Response.json({ error: { message: "Incorrect API key provided: sk-owner" } }, { status: 401 }));
    const unauthorized = await h.request("/v1/live/sessions", { token, body: live });
    expect(unauthorized.status).toBe(502);
    expect(await unauthorized.text()).not.toContain("sk-owner");
    h.setReply(() => new Response("slow down", { status: 429 }));
    const busy = await h.request("/v1/live/sessions", { token, body: live });
    expect(busy.status).toBe(503);
    expect((await body(busy)).error.code).toBe("upstream_busy");
    h.setReply(() => Response.json({ session: { id: "live_fixture" } }, { status: 201 }));
    expect((await body(await h.request("/v1/live/sessions", { token, body: live }))).error.code).toBe("upstream_error");
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBe(0);
  });

  it("has its own per-minute limit and shares the install's daily spend", async () => {
    const h = harness({ LIVE_PER_MINUTE: "1", LIVE_SESSION_CENTS: "30", JEV_CALL_CENTS: "25", INSTALL_DAILY_CENTS: "60" });
    const { token } = await h.signedIn();
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    const limited = await h.request("/v1/live/sessions", { token, body: live });
    expect((await body(limited)).error.code).toBe("rate_limited");
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    h.advance(60_000);
    const over = await h.request("/v1/live/sessions", { token, body: live });
    expect(over.status).toBe(429);
    expect((await body(over)).error.code).toBe("daily_limit");
    expect(h.calls.filter((call) => call.url.endsWith("/v1/live/sessions"))).toHaveLength(1);
  });

  it("refuses an unknown install and a paused service", async () => {
    const h = harness({ PAUSED: "1" });
    expect((await h.request("/v1/live/sessions", { token: "jv1_" + "A".repeat(43), body: live })).status).toBe(503);
    const open = harness();
    const response = await open.request("/v1/live/sessions", { token: "jv1_" + "A".repeat(43), body: live });
    expect((await body(response)).error.code).toBe("unknown_install");
    expect(h.calls.length + open.calls.length).toBe(0);
  });
});

describe("owner monthly admission", () => {
  const strict = { OWNER_MONTHLY_ADMISSION_CENTS: "100", JEV_CALL_CENTS: "1" };
  const owner = async (h: ReturnType<typeof harness>) => {
    const install = await h.register();
    expect(h.local.setTier({ installID: install.installID, tier: "developer" })).toBe(true);
    return install;
  };
  const call = (h: ReturnType<typeof harness>, token: string) =>
    h.request("/v1/jev", { token, body: { ...jev, reserveCents: 0, spentCents: 0 } });

  it("refuses a crossing before send, but leaves the original new-work threshold in place", async () => {
    for (const mode of ["strict", "legacy", "both"] as const) {
      const h = harness({
        ...(mode === "legacy" ? {} : strict), OWNER_MONTHLY_CENTS: mode === "both" ? "99" : "100",
        JEV_CALL_CENTS: mode === "both" ? "1" : "2",
      });
      const { token, installID } = await owner(h);
      h.local.charge({ installID, cents: 99, now: h.now() });
      const answer = await call(h, token);
      if (mode === "legacy") {
        expect(answer.status).toBe(200);
        expect(h.calls).toHaveLength(1);
      } else {
        expect(answer.status).toBe(429);
        expect((await body(answer)).error.code).toBe(mode === "both" ? "owner_monthly_limit" : "owner_admission_limit");
        expect(h.calls).toHaveLength(0);
        expect(h.local.usage(h.now()).globalCents).toBe(99);
      }
    }
  });

  it("gives two installs just one last cent and starts a fresh month at midnight UTC", async () => {
    const h = harness(strict);
    const a = await owner(h);
    const b = await owner(h);
    h.setClock(Date.UTC(2026, 11, 1) - 1);
    h.local.charge({ installID: a.installID, cents: 99, now: h.now() });
    const replies = await Promise.all([call(h, a.token), call(h, b.token)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(h.calls).toHaveLength(1);
    h.advance(1);
    expect((await call(h, a.token)).status).toBe(200);
    expect(h.local.usage(h.now()).ownerMonths).toEqual([{ month: "2026-12", cents: 1 }, { month: "2026-11", cents: 100 }]);
  });

  it("counts a hold once, refunds a failed call once, and keeps an expired reservation's debit", async () => {
    const h = harness({ ...strict, JEV_CALL_CENTS: "0.5", OWNER_MONTHLY_ADMISSION_CENTS: "1" });
    const { token } = await owner(h);
    const reserve = (reservationID: string) => h.local.admit({
      tokenHash: hashed(token), route: "jev", reserveCents: 0.5, reservationID, limits: h.config.limits, now: h.now(),
    });
    expect(reserve("held")).toMatchObject({ owner: true });
    h.setReply(() => new Response(null, { status: 422 }));
    expect((await call(h, token)).status).toBe(422);
    expect(h.local.usage(h.now()).globalCents).toBe(0.5);
    expect(reserve("failed")).toMatchObject({ owner: true });
    expect((await call(h, token)).status).toBe(429);
    for (let i = 0; i < 2; i++) h.local.settle({ reservationID: "failed", spentCents: 0 });
    expect(h.local.usage(h.now()).globalCents).toBe(0.5);
    h.advance(8 * 86_400_000);
    h.local.pruneReservations(h.now());
    expect(reserve("last")).toMatchObject({ owner: true });
    expect((await call(h, token)).status).toBe(429);
    expect(h.calls).toHaveLength(1);
  });

  it("does not grandfather retries, search, voice or even a priced call under zero", async () => {
    const h = harness({ LIVE_METERING: "1", JEV_CALL_CENTS: "1" });
    const { token } = await owner(h);
    const headers = { "x-remy-work": "w1" };
    const ask = () => h.request("/v1/responses", { token, headers, body: terra });
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1, output_tokens: 1 } }));
    expect((await ask()).status).toBe(200);
    h.calls.length = 0;
    h.config.limits.owner = harness({ ...strict, OWNER_MONTHLY_ADMISSION_CENTS: "0" }).config.limits.owner;
    expect((await ask()).ok).toBe(false);
    expect((await ask()).ok).toBe(false);
    expect((await call(h, token)).status).toBe(429);
    h.config.limits.owner = harness(strict).config.limits.owner;
    expect((await ask()).status).toBe(403);
    expect((await h.request("/v1/responses", {
      token, body: { ...terra, tools: [{ type: "web_search" }] }, headers: { "x-remy-work": "w2" },
    })).status).toBe(403);
    expect((await h.request("/v1/live/sessions", { token, body: live, headers })).status).toBe(403);
    expect(h.calls).toHaveLength(0);
    expect(h.meters).toHaveLength(0);
    for (const table of ["in_flight", "live_open", "reservations"]) expect(h.db.prepare("SELECT * FROM " + table).all()).toEqual([]);
    expect(h.db.prepare("SELECT id FROM owner_work").all()).toEqual([{ id: "w1" }]);
  });

  it("keeps an earlier response outstanding past slot expiry and permits its settlement exactly once", async () => {
    const h = harness();
    const a = await owner(h);
    const b = await owner(h);
    expect(h.local.admit({
      tokenHash: hashed(a.token), route: "responses", reserveCents: 5, limits: h.config.limits, now: h.now(),
      reservationID: "answer", inFlight: "answer", renews: true,
    })).toMatchObject({ owner: true });
    h.advance(90_000);
    h.config.limits.owner = harness({ ...strict, JEV_CALL_CENTS: "0.5" }).config.limits.owner;
    expect((await call(h, b.token)).status).toBe(403);
    expect(h.calls).toHaveLength(0);
    h.local.noteUnresolvedSettlement({ reservationID: "answer", spentCents: 99.5, now: h.now() });
    expect((await call(h, b.token)).status).toBe(200);
    expect((await call(h, b.token)).status).toBe(429);
    h.local.settle({ reservationID: "answer", spentCents: 99.5 });
    h.local.settle({ reservationID: "answer", spentCents: 0 });
    expect(h.local.usage(h.now()).globalCents).toBe(100);
  });

  it("keeps metering an earlier Live call, without authorizing new work against a reporting gap", async () => {
    const h = harness({ JEV_CALL_CENTS: "1" });
    const { token, installID } = await owner(h);
    expect(h.local.admit({
      tokenHash: hashed(token), route: "live", reserveCents: 4, live: true, limits: h.config.limits, now: h.now(),
      slot: { id: "voice", perInstall: 1, global: 1 },
    })).toMatchObject({ owner: true });
    h.local.openLiveSession({ slot: "voice", sessionID: "session" });
    h.config.limits.owner = harness(strict).config.limits.owner;
    for (const cents of [10, 99, 99]) {
      expect(h.local.addLiveUsage({ installID, sessionID: "session", weightedSeconds: 30, cents, now: h.now() }).capped).toBe(false);
      expect((await call(h, token)).status).toBe(403);
    }
    expect(h.calls).toHaveLength(0);
    h.local.endLiveSession({
      sessionID: "session", unresolved: { installID, observedAt: h.now(), recordedAt: h.now() },
    });
    expect((await call(h, token)).status).toBe(403);
    h.local.endLiveSession({ sessionID: "session" });
    expect((await call(h, token)).status).toBe(200);
    expect(h.local.usage(h.now()).globalCents).toBe(100);
  });

  it("requires a server price, matching hold and reservation, and never infers a free attempt", async () => {
    for (const price of [undefined, "", "0", "0.25"]) {
      const h = harness({ OWNER_MONTHLY_ADMISSION_CENTS: "10", ...(price === undefined ? {} : { JEV_CALL_CENTS: price }) });
      expect((await call(h, (await owner(h)).token)).status).toBe(403);
      expect(h.calls).toHaveLength(0);
    }
    const h = harness(strict);
    const { token } = await owner(h);
    const attempt = { tokenHash: hashed(token), route: "jev" as const, limits: h.config.limits, now: h.now() };
    expect(h.local.admit({ ...attempt, reserveCents: 1 })).toMatchObject({ status: 403 });
    for (const reserveCents of [0, -1, 0.5, NaN, Infinity]) {
      expect(h.local.admit({ ...attempt, reserveCents, reservationID: "incomplete" })).toMatchObject({ status: 403 });
    }
    expect(h.local.usage(h.now()).globalCents).toBe(0);
    for (const bad of ["", "-1", "NaN", "1.5", "1e25"]) {
      expect(() => harness({ OWNER_MONTHLY_ADMISSION_CENTS: bad })).toThrow(/OWNER_MONTHLY_ADMISSION_CENTS/);
    }
  });

  it("refuses unmetered voice and does not lose track of a legacy response without a reservation", async () => {
    const h = harness({ JEV_CALL_CENTS: "1" });
    const { token, installID } = await owner(h);
    expect(h.local.admit({
      tokenHash: hashed(token), route: "responses", reserveCents: 1, limits: h.config.limits, now: h.now(), inFlight: "older",
    })).toMatchObject({ owner: true });
    h.config.limits.owner = harness(strict).config.limits.owner;
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(403);
    expect((await call(h, token)).status).toBe(403);
    expect(h.calls).toHaveLength(0);
    h.local.settleLegacy({ installID, inFlight: "older", cents: 98, now: h.now() });
    expect((await call(h, token)).status).toBe(200);
    expect(h.local.usage(h.now()).globalCents).toBe(100);
  });

  it.each([
    { rollover: false, unresolved: false },
    { rollover: false, unresolved: true },
    { rollover: true, unresolved: false },
    { rollover: true, unresolved: true },
  ])("keeps shared Live exposure on the affected UTC days (rollover: $rollover, unresolved: $unresolved)", async ({ rollover, unresolved }) => {
    const h = harness(strict);
    const midnight = rollover ? Date.UTC(2026, 11, 1) : Date.UTC(2026, 10, 11);
    h.setClock(midnight - 60_000);
    const shared = await owner(h);
    const other = await owner(h);
    const { token, installID } = shared;
    h.local.charge({ installID, cents: 97, now: h.now() });
    h.local.setTier({ installID, tier: "member", account: "member" });
    const sessionID = "shared";
    const admitted = h.local.admit({
      tokenHash: hashed(token), route: "live", reserveCents: 4, live: true, limits: h.config.limits, now: h.now(),
      slot: { id: "voice", perInstall: 1, global: 1 },
    });
    if ("status" in admitted) throw new Error(admitted.code);
    const { budget } = admitted;
    h.local.openLiveSession({ slot: "voice", sessionID });
    const report = (cents: number, now: number) => h.local.addLiveUsage({
      installID, sessionID, budget, weightedSeconds: cents * 10, cents, now,
    });
    report(2, midnight - 30_000);
    expect(h.local.usage(h.now()).ownerMonths).toEqual([{ month: "2026-11", cents: 99 }]);
    const observedAt = midnight - 1;
    h.setClock(midnight);
    if (unresolved) h.local.endLiveSession({
      sessionID, unresolved: { installID, budget, observedAt, recordedAt: h.now(), cents: 2, seconds: 20 },
    });
    expect((await call(h, other.token)).status).toBe(rollover ? 200 : 403);
    expect(h.calls).toHaveLength(rollover ? 1 : 0);
    report(4, observedAt);
    report(4, observedAt);
    h.local.endLiveSession({ sessionID });
    expect(h.local.usage(h.now()).ownerMonths).toEqual([
      ...(rollover ? [{ month: "2026-12", cents: 1 }] : []), { month: "2026-11", cents: 101 },
    ]);
    expect((await call(h, other.token)).status).toBe(rollover ? 200 : 429);
  });

  it("does not block an owner for unrelated member Live or a device-day before that Live session", async () => {
    const h = harness(strict);
    const a = await owner(h);
    const b = await owner(h);
    const c = await h.register();
    h.local.charge({ installID: a.installID, cents: 99, now: h.now() });
    h.advance(86_400_000);
    for (const { installID, token } of [a, c]) {
      h.local.setTier({ installID, tier: "member" });
      expect(h.local.admit({
        tokenHash: hashed(token), route: "live", reserveCents: 4, live: true, limits: h.config.limits, now: h.now(),
        slot: { id: installID, perInstall: 1, global: 2 },
      })).toMatchObject({ installID });
      h.local.openLiveSession({ slot: installID, sessionID: installID });
    }
    expect((await call(h, b.token)).status).toBe(200);
    expect(h.calls).toHaveLength(1);
    expect(h.local.usage(h.now()).ownerMonths).toEqual([{ month: "2026-11", cents: 100 }]);
  });

  it("checks the whole day that a first owner charge would bring into the total", async () => {
    const h = harness(strict);
    const { installID, token } = await h.register();
    h.local.setTier({ installID, tier: "member" });
    h.local.charge({ installID, cents: 100, now: h.now() });
    h.local.setTier({ installID, tier: "developer" });
    expect((await call(h, token)).status).toBe(429);
    expect(h.calls).toHaveLength(0);
    expect(h.local.usage(h.now()).ownerMonths).toEqual([]);
  });

  it("does not apply the owner rule to members or account-linked developers", async () => {
    const h = harness({ OWNER_MONTHLY_ADMISSION_CENTS: "0" });
    for (const tier of ["member", "developer"]) {
      const { installID, token } = await h.register();
      expect(h.local.setTier({ installID, tier, account: "account-" + tier })).toBe(true);
      expect((await call(h, token)).status).toBe(200);
    }
    expect(h.calls).toHaveLength(2);
    expect(h.local.usage(h.now()).ownerMonths).toEqual([]);
  });
});

describe("limits", () => {
  it("refuses unknown and malformed tokens without calling upstream", async () => {
    const h = harness();
    for (const token of [undefined, "jv1_" + "A".repeat(43), "not-a-token"]) {
      const response = await h.request("/v1/jev", { token, body: jev });
      expect(response.status).toBe(401);
      expect((await body(response)).error.code).toBe("unknown_install");
    }
    expect(h.calls).toHaveLength(0);
  });

  it("rate-limits each install per route per minute", async () => {
    const h = harness({ JEV_PER_MINUTE: "2", JEV_CALL_CENTS: "0" });
    const { token } = await h.signedIn();
    const other = await h.signedIn();
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    const limited = await h.request("/v1/jev", { token, body: jev });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await body(limited)).error.code).toBe("rate_limited");
    expect((await h.request("/v1/jev", { token: other.token, body: jev })).status).toBe(200);
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    h.advance(60_000);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect(h.calls.filter((call) => call.url.endsWith("/v1/systemone"))).toHaveLength(4);
  });

  it("stops an install at its daily spend and resets at midnight UTC", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "50", JEV_CALL_CENTS: "25" });
    const { token } = await h.signedIn();
    const other = await h.signedIn();
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    const over = await h.request("/v1/jev", { token, body: jev });
    expect(over.status).toBe(429);
    expect((await body(over)).error.code).toBe("daily_limit");
    expect((await h.request("/v1/jev", { token: other.token, body: jev })).status).toBe(200);
    h.advance(12 * 3_600_000);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
  });

  it("stops every install at the global daily cap", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "50", JEV_CALL_CENTS: "25" });
    const first = await h.signedIn();
    const second = await h.signedIn();
    await h.request("/v1/jev", { token: first.token, body: jev });
    await h.request("/v1/jev", { token: second.token, body: jev });
    const capped = await h.request("/v1/jev", { token: (await h.signedIn()).token, body: jev });
    expect(capped.status).toBe(503);
    expect((await body(capped)).error.code).toBe("service_daily_limit");
    expect(h.calls).toHaveLength(2);
  });

  it("keeps strangers' spend away from developer and paid accounts: a tierless account gets 403 before it can spend (C-02)", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100", ANONYMOUS_DAILY_CENTS: "60", JEV_CALL_CENTS: "20" });
    for (let i = 0; i < 4; i++) {
      const stranger = await h.request("/v1/jev", { token: (await h.tierless()).token, body: jev });
      expect(stranger.status).toBe(403);
      expect((await body(stranger)).error.code).toBe("not_admitted");
    }
    expect(h.calls).toHaveLength(0);
    expect(h.local.dueAlerts({ now: h.now(), globalDailyCents: 100, warnFraction: 0.8 })).toEqual([]);
    const owner = await h.register();
    h.local.linkAccount({ installID: owner.installID, accountID: "google:owner", email: "owner@example.com", now: h.now() });
    expect((await h.request("/admin/accounts/tier", { token: ADMIN, body: { email: "owner@example.com", tier: "developer" } })).status)
      .toBe(200);
    expect((await h.request("/v1/jev", { token: owner.token, body: jev })).status).toBe(200);
    const paid = await h.signedIn();
    expect((await h.request("/admin/accounts/tier", { token: ADMIN, body: { email: `${paid.installID}@example.com`, tier: "jarvis" } })).status)
      .toBe(200);
    expect((await h.request("/v1/jev", { token: paid.token, body: jev })).status).toBe(200);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage).toMatchObject({ globalCents: 40, anonymousCents: 0 });
    expect(usage.top.map((row: { installID: string }) => row.installID)).not.toContain("pool:anonymous");
  });

  it("lets members spend anonymous headroom up to the global cap, and no further", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100", ANONYMOUS_DAILY_CENTS: "60", JEV_CALL_CENTS: "20" });
    const stranger = await h.signedIn();
    expect((await h.request("/v1/jev", { token: stranger.token, body: jev })).status).toBe(200);
    const owner = await h.register();
    h.local.setTier({ installID: owner.installID, tier: "developer" });
    for (let i = 0; i < 4; i++) expect((await h.request("/v1/jev", { token: owner.token, body: jev })).status).toBe(200);
    for (const token of [owner.token, stranger.token]) {
      const capped = await h.request("/v1/jev", { token, body: jev });
      expect(capped.status).toBe(503);
      expect((await body(capped)).error.code).toBe("service_daily_limit");
    }
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBe(100);
    expect(h.local.dueAlerts({ now: h.now(), globalDailyCents: 100, warnFraction: 0.8 }).map((alert) => alert.kind))
      .toEqual(["global_cap"]);
  });

  it("turns away a signed-in account with no tier, or on tier none, with 403 not_admitted before it spends", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100", ANONYMOUS_DAILY_CENTS: "60", JEV_CALL_CENTS: "20" });
    const free = await h.register();
    h.local.linkAccount({ installID: free.installID, accountID: "google:free", email: "free@example.com", now: h.now() });
    const cancelled = await h.register();
    h.local.linkAccount({ installID: cancelled.installID, accountID: "google:gone", email: "gone@example.com", now: h.now() });
    expect((await h.request("/admin/accounts/tier", { token: ADMIN, body: { email: "gone@example.com", tier: "none" } })).status).toBe(200);
    const none = await h.tierless();
    expect((await h.request(`/admin/installs/${none.installID}/tier`, { token: ADMIN, body: { tier: "none" } })).status).toBe(200);
    for (const { token } of [free, cancelled, none]) {
      const refused = await h.request("/v1/jev", { token, body: jev });
      expect(refused.status).toBe(403);
      expect(await body(refused)).toEqual({ error: { code: "not_admitted", message: "Your Remy access is pending." } });
    }
    expect(h.calls).toHaveLength(0);
    expect(await body(await h.admin("/admin/usage", "GET"))).toMatchObject({ globalCents: 0, anonymousCents: 0 });
  });

  it("charges Responses calls by each model's price for the tokens they used, cached input included", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "1000" });
    h.setReply(() => Response.json({
      output: [], usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000 }, output_tokens: 100_000 },
    }));
    const terraInstall = await h.signedIn();
    const solInstall = await h.signedIn();
    expect((await h.request("/v1/responses", { token: terraInstall.token, body: terra })).status).toBe(200);
    expect((await h.request("/v1/responses", { token: solInstall.token, body: sol })).status).toBe(200);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.top).toEqual([{ installID: solInstall.installID, cents: 474 }, { installID: terraInstall.installID, cents: 237 }]);
    expect(usage.globalCents).toBe(711);
  });

  it("allows gpt-6-luna by default, for the soft landing at 100% (KAR-296), at 10, 1 and 50 cents per million tokens", async () => {
    const h = harness();
    expect(h.config.responsesModels).toContain("gpt-6-luna");
    h.setReply(() => Response.json({
      output: [], usage: { input_tokens: 200_000, input_tokens_details: { cached_tokens: 50_000 }, output_tokens: 1_000 },
    }));
    const { installID, token } = await h.signedIn();
    expect((await h.request("/v1/responses", { token, body: { ...terra, model: "gpt-6-luna" } })).status).toBe(200);
    expect(h.calls.at(-1)?.body).toMatchObject({ model: "gpt-6-luna" });
    expect((await body(await h.admin("/admin/usage", "GET"))).top).toEqual([{ installID, cents: expect.closeTo(1.6, 6) }]);
  });

  it("charges a service tier's multiple of the Standard price, Ultrafast rising on March 1, 2027", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "10000" });
    h.setReply(() => Response.json({
      output: [], usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000 }, output_tokens: 100_000 },
    }));
    const installs = await Promise.all(["auto", "priority", "fast", "ultrafast"].map(async (tier) => ({ tier, ...await h.signedIn() })));
    for (const { tier, token } of installs) {
      expect((await h.request("/v1/responses", { token, body: { ...sol, service_tier: tier } })).status).toBe(200);
    }
    const spent = async () => Object.fromEntries((await body(await h.admin("/admin/usage", "GET"))).top
      .map((row: { installID: string; cents: number }) => [row.installID, row.cents]));
    const before = await spent();
    expect(installs.map(({ installID }) => before[installID])).toEqual([474, 948, 948, 1422]);
    h.advance(Date.UTC(2027, 2, 1, 8) - Date.UTC(2026, 10, 20, 12));
    const later = await h.signedIn();
    expect((await h.request("/v1/responses", { token: later.token, body: { ...sol, service_tier: "ultrafast" } })).status).toBe(200);
    expect((await spent())[later.installID]).toBe(2844);
  });

  it("charges the service tier OpenAI reports serving, falling back to the requested one", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "10000" });
    const usage = { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000 }, output_tokens: 100_000 };
    const cases = [
      { asked: "fast", served: "default", cents: 474 },
      { asked: "auto", served: "priority", cents: 948 },
      { asked: "ultrafast", served: "ultrafast", cents: 1422 },
      { asked: "fast", served: "scale", cents: 948 },
    ];
    const installs = [];
    for (const { asked, served, cents } of cases) {
      const install = await h.signedIn();
      h.setReply(() => Response.json({ output: [], service_tier: served, usage }));
      expect((await h.request("/v1/responses", { token: install.token, body: { ...sol, service_tier: asked } })).status).toBe(200);
      installs.push({ installID: install.installID, cents });
    }
    const top = Object.fromEntries((await body(await h.admin("/admin/usage", "GET"))).top
      .map((row: { installID: string; cents: number }) => [row.installID, row.cents]));
    expect(installs.map(({ installID }) => top[installID])).toEqual(installs.map(({ cents }) => cents));
  });

  it("prices a model from RESPONSES_CENTS_PER_MTOK and keeps the others' defaults", async () => {
    const h = harness({
      GLOBAL_DAILY_CENTS: "1000", RESPONSES_CENTS_PER_MTOK: '{"gpt-6.2-sol":{"input":300,"cachedInput":30,"output":1200}}',
    });
    const terraInstall = await h.signedIn();
    const solInstall = await h.signedIn();
    expect((await h.request("/v1/responses", { token: terraInstall.token, body: terra })).status).toBe(200);
    expect((await h.request("/v1/responses", { token: solInstall.token, body: sol })).status).toBe(200);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.top).toEqual([{ installID: solInstall.installID, cents: 780 }, { installID: terraInstall.installID, cents: 275 }]);
  });
});

describe("kill switch", () => {
  it("pauses and resumes every install from the admin endpoint", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    expect((await h.admin("/admin/pause")).status).toBe(200);
    for (const [path, payload] of [["/v1/jev", jev], ["/v1/installs", undefined]] as const) {
      const response = await h.request(path, { token, body: payload });
      expect(response.status).toBe(503);
      expect((await body(response)).error.code).toBe("paused");
    }
    expect((await h.admin("/admin/resume")).status).toBe(200);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect(h.calls).toHaveLength(1);
  });

  it("pauses everything from the PAUSED variable", async () => {
    const h = harness({ PAUSED: "1" });
    expect((await h.request("/v1/installs")).status).toBe(503);
  });

  it("revokes and restores one install", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    expect((await h.admin(`/admin/installs/${installID}/revoke`)).status).toBe(200);
    const revoked = await h.request("/v1/jev", { token, body: jev });
    expect(revoked.status).toBe(403);
    expect((await body(revoked)).error.code).toBe("revoked");
    expect((await h.admin(`/admin/installs/${installID}/restore`)).status).toBe(200);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect((await h.admin("/admin/installs/nobody/revoke")).status).toBe(404);
  });

  it("refuses admin calls without the admin token", async () => {
    const h = harness();
    const { token } = await h.register();
    for (const auth of [undefined, token, ADMIN + "x"]) {
      expect((await h.request("/admin/pause", { token: auth })).status).toBe(401);
    }
  });

  it("sends a test alert from the admin endpoint and says why one wasn't delivered", async () => {
    const sent: string[] = [];
    let outcome: { delivered: true } | { delivered: false; reason: string } = { delivered: true };
    const h = harness({}, { sendAlert: async (subject) => { sent.push(subject); return outcome; } });
    const { token } = await h.register();
    expect((await h.request("/admin/alerts/test", { token })).status).toBe(401);
    expect(sent).toEqual([]);
    const delivered = await h.admin("/admin/alerts/test");
    expect(delivered.status).toBe(200);
    expect(await body(delivered)).toEqual({ delivered: true });
    expect(sent).toEqual(["Remy service: test alert"]);
    outcome = { delivered: false, reason: "E_RECIPIENT_PLAN_RESTRICTED" };
    const refused = await h.admin("/admin/alerts/test");
    expect(refused.status).toBe(503);
    expect((await body(refused)).error).toMatchObject({ code: "alert_not_delivered", message: expect.stringContaining("E_RECIPIENT_PLAN_RESTRICTED") });
    const unwired = await harness().admin("/admin/alerts/test");
    expect((await body(unwired)).error.message).toContain("not_configured");
  });
});

describe("Responses proxy", () => {
  const contextPrices = [
    { model: sol.model, inputRate: 200, cachedRate: 10, outputRate: 1_000, tier: "fast", multiplier: 2 },
    { model: terra.model, inputRate: 100, cachedRate: 5, outputRate: 500, tier: "default", multiplier: 1 },
    { model: "gpt-6-luna", inputRate: 10, cachedRate: 1, outputRate: 50, tier: "default", multiplier: 1 },
  ].flatMap((rates) => [
    { estimated: 271_999, input: 271_999, longHold: false, longCharge: false },
    { estimated: 272_000, input: 272_000, longHold: false, longCharge: false },
    { estimated: 272_001, input: 272_001, longHold: true, longCharge: true },
    { estimated: 272_001, input: 271_999, longHold: true, longCharge: false },
  ].map((boundary) => ({ ...rates, ...boundary })));

  it.each(contextPrices)("prices $model with $estimated estimated and $input reported input tokens", async ({
    model, inputRate, cachedRate, outputRate, tier, multiplier, estimated, input, longHold, longCharge,
  }) => {
    const h = harness({ INSTALL_DAILY_CENTS: "1000", GLOBAL_DAILY_CENTS: "1000" });
    const { token } = await h.signedIn();
    const request = { ...sol, model, instructions: "", service_tier: tier, prompt_cache_options: { ttl: "12h" } };
    const framing = Buffer.byteLength(JSON.stringify(request)) + RESPONSES_BOUNDS.overheadTokens;
    request.instructions = "x".repeat(estimated - framing);
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({ service_tier: tier, usage: {
        input_tokens: input, output_tokens: 1_000,
        input_tokens_details: {
          cached_tokens: 50_000, cache_write_tokens: 50_000,
          cache_write_tokens_details: { ttl_30m_tokens: 30_000, ttl_12h_tokens: 20_000 },
        },
      } });
    });
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    const inputHold = estimated * inputRate * 2.5;
    const inputCharge = (input - 100_000) * inputRate + 50_000 * cachedRate + (30_000 * 1.25 + 20_000 * 2.5) * inputRate;
    const outputCost = 1_000 * outputRate;
    const hold = longHold ? inputHold * 2 + outputCost * 1.5 : inputHold + outputCost;
    const charge = longCharge ? inputCharge * 2 + outputCost * 1.5 : inputCharge + outputCost;
    expect.soft(held).toBeCloseTo(multiplier * hold / 1e6, 6);
    expect(h.local.usage(h.now()).globalCents).toBeCloseTo(multiplier * charge / 1e6, 6);
  });

  it.each([
    { limit: 1, forwarded: 1, expected: 35.5 },
    { limit: 2, forwarded: 2, expected: 63.5 },
    { limit: 3, forwarded: 3, expected: 99 },
    { limit: undefined, forwarded: 3, expected: 99 },
  ])("holds $expected cents for a 40 KB Sol search with max_tool_calls=$limit", async ({ limit, forwarded, expected }) => {
    const h = harness({ INSTALL_DAILY_CENTS: "300" });
    const { token } = await h.signedIn();
    const request = {
      ...sol, instructions: "", max_output_tokens: 4_000, max_tool_calls: limit,
      tools: [{ type: "web_search", search_context_size: "low" }],
    };
    request.instructions = "x".repeat(40_000 - Buffer.byteLength(JSON.stringify(request)));
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({ output: [{ type: "web_search_call" }], usage: { input_tokens: 1_000, output_tokens: 0 } });
    });
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(h.calls[0].body.max_tool_calls).toBe(forwarded);
    expect(held).toBeCloseTo(expected, 6);
    expect(h.local.usage(h.now()).globalCents).toBeCloseTo(1.2, 6);
  });

  it.each([
    { initial: 238_000, expected: 265 },
    { initial: 238_001, expected: 405.0015 },
  ])("prices each search pass with $initial initial input tokens and 34,000 follow-up tokens", async ({ initial, expected }) => {
    const h = harness({ INSTALL_DAILY_CENTS: "500", WEB_SEARCH_CALL_CENTS: "2" });
    const { token } = await h.signedIn();
    const request = {
      ...sol, instructions: "", max_output_tokens: 4_000, max_tool_calls: 1, service_tier: "fast",
      tools: [{ type: "web_search" }],
    };
    request.instructions = "x".repeat(initial - RESPONSES_BOUNDS.overheadTokens - Buffer.byteLength(JSON.stringify(request)));
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({ output: [{ type: "web_search_call" }], usage: { input_tokens: 275_000, output_tokens: 1_000 } });
    });
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(held).toBeCloseTo(expected, 6);
    expect(h.local.usage(h.now()).globalCents).toBe(225);
  });

  it.each([
    { tools: [{ type: "web_search", search_context_size: "high" }], initial: 44_000, expected: 56.25 },
    { tools: [{ type: "web_search", return_token_budget: "unlimited" }], initial: 900_000, expected: 913.5 },
  ])("reserves wider search budgets without exceeding the model's input window ($initial initial tokens)", async ({ tools, initial, expected }) => {
    const h = harness({ INSTALL_DAILY_CENTS: "1000", GLOBAL_DAILY_CENTS: "1000" });
    const { token } = await h.signedIn();
    const request = { ...sol, instructions: "", max_tool_calls: 1, tools };
    request.instructions = "x".repeat(initial - RESPONSES_BOUNDS.overheadTokens - Buffer.byteLength(JSON.stringify(request)));
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({ usage: { input_tokens: 1_000, output_tokens: 0 } });
    });
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(held).toBeCloseTo(expected, 6);
  });

  it.each([
    { scenario: "aggregate input crossing 272k", prior: 175, input: 300_000, output: 4_000, searches: 3, charge: 129 },
    { scenario: "a large usage report", prior: 0, input: 750_000, output: 1_000, searches: 1, charge: 302.5 },
  ])("logs and settles search overshoot in full for $scenario, then refuses new calls", async ({ prior, input, output, searches, charge }) => {
    const h = harness({ INSTALL_DAILY_CENTS: "300" });
    const { token } = await h.signedIn();
    if (prior) {
      expect(h.local.admit({ tokenHash: hashed(token), route: "jev", reserveCents: prior, limits: h.config.limits, now: h.now() }))
        .not.toHaveProperty("status");
    }
    const request = { ...sol, instructions: "", max_output_tokens: 4_000, tools: [{ type: "web_search" }] };
    request.instructions = "x".repeat(40_000 - Buffer.byteLength(JSON.stringify(request)));
    h.setReply(() => {
      expect(h.local.usage(h.now()).globalCents).toBe(prior + 99);
      return Response.json({
        output: Array.from({ length: searches }, () => ({ type: "web_search_call" })),
        usage: { input_tokens: input, output_tokens: output },
      });
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
      expect(h.local.usage(h.now()).globalCents).toBe(prior + charge);
      expect(warning).toHaveBeenCalledWith(JSON.stringify({ event: "responses_reserve_overshoot", reserveCents: 99, spentCents: charge }));
      const next = await h.request("/v1/responses", { token, body: sol });
      expect(next.status).toBe(429);
      expect((await body(next)).error.code).toBe("daily_limit");
      expect(h.calls).toHaveLength(1);
    } finally {
      warning.mockRestore();
    }
  });

  it("forwards an allowed request with store off and output capped", async () => {
    const h = harness({ MAX_OUTPUT_TOKENS: "500" });
    const { installID, token } = await h.signedIn();
    const response = await h.request("/v1/responses", { token, body: { ...terra, store: true } });
    expect(response.status).toBe(200);
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(h.calls[0].body).toEqual({ ...terra, service_tier: "default", store: false, max_output_tokens: 500, safety_identifier: hashed(installID) });
  });

  it("refuses other models, tools, malformed streaming and stored state", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    for (const body of [
      { ...terra, model: "gpt-6.2-astra" },
      { ...terra, tools: [{ type: "file_search" }] },
      { ...terra, stream: "yes" },
      { ...terra, previous_response_id: "resp_1" },
      { ...terra, service_tier: "flex" },
      { ...terra, include: ["file_search_call.results"] },
      { ...sol, model: "gpt-6.2-sol-preview" },
      [terra],
      "not json",
    ]) {
      expect((await h.request("/v1/responses", { token, body })).status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });

  it("streams an answer as it is written, and charges it like a whole one even when the reader leaves or it is cut off", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "1000" });
    const event = (type: string, rest: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
    const usage = { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000 }, output_tokens: 100_000 };
    let finish = (_whole: boolean) => {};
    h.setReply(() => new Response(new ReadableStream({
      start(controller) {
        const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
        send(event("response.output_text.delta", { delta: "Hel" }));
        finish = (whole) => { if (whole) send(event("response.completed", { response: { id: "resp_1", output: [], usage } })); controller.close(); };
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const cents = async (installID: string) => (await body(await h.admin("/admin/usage", "GET"))).top.find((row: any) => row.installID === installID)?.cents;
    const ask = async (token: string) => (await h.request("/v1/responses", { token, body: { ...terra, stream: true } }));

    const reader = await h.signedIn();
    const reply = await ask(reader.token);
    expect(reply.headers.get("content-type")).toBe("text/event-stream");
    expect(h.calls.at(-1)?.body.stream).toBe(true);
    const words = reply.body!.getReader();
    expect(new TextDecoder().decode((await words.read()).value)).toContain('"delta":"Hel"');
    finish(true);
    expect(new TextDecoder().decode((await words.read()).value)).toContain("response.completed");
    await Promise.all(h.background);
    expect(await cents(reader.installID)).toBe(237);

    const leaver = await h.signedIn();
    void (await ask(leaver.token)).body!.cancel();
    finish(true);
    await Promise.all(h.background);
    expect(await cents(leaver.installID)).toBe(237);

    const cut = await h.signedIn();
    const partial = await ask(cut.token);
    finish(false);
    await partial.text();
    await Promise.all(h.background);
    expect(await cents(cut.installID)).toBeCloseTo(1000 * h.config.prices.responses[terra.model].output / 1e6, 6);

    h.setReply(() => Response.json({ error: { message: "no" } }, { status: 400 }));
    const refused = await ask(cut.token);
    expect([refused.status, (await body(refused)).error.message]).toEqual([400, "no"]);
  });

  it("accepts the fields TerraClient sends", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    const request = {
      ...terra, store: false, instructions: "Answer.", reasoning: { effort: "low" },
      text: { format: { type: "json_schema", name: "answer", schema: {}, strict: true } },
    };
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(h.calls[0].body).toEqual({ ...request, service_tier: "default", safety_identifier: hashed(installID) });
  });

  it.each([
    { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "fixture", parameters: {} }] },
    { type: "tool_search_output", tools: [{ type: "function", name: "fixture", parameters: {} }] },
    { type: "compaction", encrypted_content: "opaque-fixture" },
    { type: "item_reference", id: "item_fixture" },
    { id: "item_fixture" },
  ])("rejects input tool declarations and opaque replay before admission (%j)", async (item) => {
    const h = harness();
    const { token } = await h.signedIn();
    const admit = vi.spyOn(h.ledger, "admit");
    const response = await h.request("/v1/responses", { token, body: { ...sol, input: [item] } });
    expect(response.status).toBe(400);
    expect((await body(response)).error.code).toBe("field_not_allowed");
    expect(admit).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it("forwards Sol with function and computer tools and encrypted reasoning", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    const request = {
      ...sol,
      input: [
        { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "opaque-fixture" },
        { type: "computer_call_output", call_id: "call_1", output: { type: "computer_screenshot", image_url: "data:image/png;base64,iVBORw0KGgo=" } },
      ],
      tools: [{ type: "computer" }, ...Array.from({ length: 31 }, (_, i) => ({ type: "function", name: `tool_${i}`, parameters: {} }))],
      tool_choice: "auto",
      parallel_tool_calls: false,
      include: ["reasoning.encrypted_content"],
    };
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(h.calls[0].body).toEqual({ ...request, service_tier: "default", store: false, safety_identifier: hashed(installID) });
    for (const tool_choice of ["required", { type: "function", name: "tool_0" }, { type: "computer" }]) {
      expect((await h.request("/v1/responses", { token, body: { ...terra, tools: [{ type: "function", name: "tool_0" }], tool_choice } })).status)
        .toBe(200);
    }
  });

  it.each([33, 128])("forwards %i function tools", async (count) => {
    const h = harness();
    const { token } = await h.signedIn();
    const tools = Array.from({ length: count }, (_, i) => ({ type: "function", name: `tool_${i}`, parameters: {} }));
    expect((await h.request("/v1/responses", { token, body: { ...sol, tools } })).status).toBe(200);
    expect(h.calls[0].body.tools).toEqual(tools);
  });

  it("refuses hosted tools, more than 128 tools and any other include", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    const hosted = ["web_search_preview", "file_search", "code_interpreter", "mcp", "shell", "local_shell",
      "image_generation", "computer_use_preview"];
    for (const request of [
      ...hosted.map((type) => ({ ...sol, tools: [{ type: "computer" }, { type }] })),
      { ...sol, tools: Array.from({ length: 129 }, (_, i) => ({ type: "function", name: `tool_${i}` })) },
      { ...sol, tools: [...Array.from({ length: 32 }, (_, i) => ({ type: "function", name: `tool_${i}` })), { type: "file_search" }] },
      { ...sol, tools: { type: "computer" } },
      { ...sol, tools: [null] },
      { ...sol, tools: [{ name: "untyped" }] },
      { ...sol, tool_choice: { type: "web_search_preview" } },
      { ...sol, tool_choice: "any" },
      { ...sol, parallel_tool_calls: "yes" },
      { ...sol, include: "reasoning.encrypted_content" },
      { ...sol, include: ["reasoning.encrypted_content", "web_search_call.action.sources", "message.output_text.logprobs"] },
      { ...sol, stream: "yes" },
    ]) {
      const response = await h.request("/v1/responses", { token, body: request });
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("field_not_allowed");
    }
    expect(h.calls).toHaveLength(0);
  });

  it("forwards both includes, returns web search sources, and books each search and its tokens against all caps", async () => {
    const h = harness({ WEB_SEARCH_CALL_CENTS: "2" });
    const { installID, token } = await h.register();
    expect(h.local.setTier({ installID, tier: "member", account: "acct_search" })).toBe(true);
    const search = { type: "web_search", search_context_size: "low", user_location: { type: "approximate", timezone: "America/Los_Angeles" } };
    const reply = {
      output: [
        { type: "web_search_call", id: "ws_1", action: { type: "search", sources: [
          { type: "url", url: "https://example.com/first" }, { type: "url", url: "https://example.com/second" },
        ] } },
        { type: "web_search_call", id: "ws_2", action: { type: "search", sources: [{ type: "url", url: "https://example.org/" }] } },
        { type: "message", content: [] },
      ],
      usage: { input_tokens: 10_000, output_tokens: 100 },
    };
    h.setReply(() => Response.json(reply));
    const request = {
      ...sol, tools: [{ type: "function", name: "open_app", parameters: {} }, search], tool_choice: "auto",
      include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
    };
    const response = await h.request("/v1/responses", { token, body: request });
    expect(response.status).toBe(200);
    expect(h.calls[0].body).toEqual({ ...request, service_tier: "default", store: false, max_tool_calls: 3, safety_identifier: hashed(installID) });
    expect(await body(response)).toEqual(reply);
    const cents = (10_000 * 200 + 100 * 1000) / 1e6 + 2 * 2;
    const spend = h.db.prepare("SELECT cents FROM spend WHERE scope = ? AND day = '2026-11-20'");
    for (const scope of [installID, "brain:acct_search", "global"]) {
      expect(spend.get(scope)?.cents).toBeCloseTo(cents, 6);
    }
  });

  it.each([1, 3])("forwards max_tool_calls of %i with and without web search", async (max_tool_calls) => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    for (const tools of [[], [{ type: "web_search" }]]) {
      const response = await h.request("/v1/responses", { token, body: { ...terra, tools, max_tool_calls } });
      expect(response.status).toBe(200);
      expect(h.calls.at(-1)!.body.max_tool_calls).toBe(max_tool_calls);
    }
  });

  it("refuses invalid max_tool_calls before calling upstream", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    for (const max_tool_calls of [0, 4, 1.5, "1"]) {
      const response = await h.request("/v1/responses", { token, body: { ...terra, max_tool_calls } });
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("field_not_allowed");
    }
    expect(h.calls).toHaveLength(0);
  });

  it("forwards each allowed service tier and refuses any other", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    for (const service_tier of ["default", "auto", "fast", "priority", "ultrafast"]) {
      expect((await h.request("/v1/responses", { token, body: { ...sol, service_tier } })).status).toBe(200);
      expect(h.calls.at(-1)!.body.service_tier).toBe(service_tier);
    }
    for (const service_tier of ["flex", "scale", "ULTRAFAST", "", null, 3]) {
      const response = await h.request("/v1/responses", { token, body: { ...sol, service_tier } });
      expect(response.status).toBe(400);
      expect((await body(response)).error).toMatchObject({ code: "field_not_allowed", message: expect.stringContaining("service_tier") });
    }
    expect(h.calls).toHaveLength(5);
  });

  it.each([
    { scenario: "a Fast project default", forceFast: false, spent: 285.5, nextStatus: 200 },
    { scenario: "an unexpected Fast reply", forceFast: true, spent: 416, nextStatus: 429 },
  ])("reserves Standard for an omitted service tier with $scenario", async ({ forceFast, spent, nextStatus }) => {
    const h = harness({
      INSTALL_DAILY_CENTS: "300", RESPONSES_RESERVE_CENTS: "141", JEV_CALL_CENTS: "5",
      RESPONSES_CENTS_PER_MTOK: '{"gpt-6.2-sol":{"input":2000,"cachedInput":100,"output":1000}}',
    });
    const { token } = await h.signedIn();
    const globalCents = () => h.local.usage(h.now()).globalCents;
    h.local.admit({ tokenHash: hashed(token), route: "jev", reserveCents: 155, limits: h.config.limits, now: h.now() });
    expect(globalCents()).toBe(155);
    let held = 0;
    h.setReply((call) => {
      if (call.body.model !== sol.model) return Response.json({ answers: {} });
      held = globalCents() - 155;
      return Response.json({
        service_tier: forceFast ? "fast" : call.body.service_tier ?? "fast",
        usage: { input_tokens: 65_000, output_tokens: 500 },
      });
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
      expect(held).toBe(141);
      expect(globalCents()).toBe(spent);
      expect(h.calls[0].body.service_tier).toBe("default");
      expect(warning.mock.calls).toEqual(forceFast ? [
        [JSON.stringify({ event: "tier_mismatch", requested_tier: "default", served_tier: "fast", reserved_multiplier: 1, served_multiplier: 2 })],
        [JSON.stringify({ event: "responses_reserve_overshoot", reserveCents: 141, spentCents: 261 })],
      ] : []);
      const next = await h.request("/v1/jev", { token, body: jev });
      expect(next.status).toBe(nextStatus);
      if (forceFast) {
        expect((await body(next)).error.code).toBe("daily_limit");
        expect(h.calls).toHaveLength(1);
      }
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    ["default", false, 1], ["fast", false, 2], ["priority", false, 2],
    ["ultrafast", false, 3], ["auto", false, 3],
    ["ultrafast", true, 6], ["auto", true, 6],
  ] as const)("holds the %s rate (after price rise: %s)", async (service_tier, afterPriceRise, multiplier) => {
    const h = harness({ RESPONSES_RESERVE_CENTS: "10" });
    if (afterPriceRise) h.setClock(Date.UTC(2027, 2, 1, 8));
    const { token } = await h.signedIn();
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({
        service_tier: service_tier === "auto" ? "fast" : service_tier,
        usage: { input_tokens: 0, output_tokens: 1000 },
      });
    });
    expect((await h.request("/v1/responses", { token, body: { ...sol, service_tier } })).status).toBe(200);
    expect(h.calls[0].body.service_tier).toBe(service_tier);
    expect(held).toBe(10 * multiplier);
    expect(h.local.usage(h.now()).globalCents).toBe(service_tier === "auto" ? 2 : multiplier);
  });

  it("refuses an oversized body before calling upstream", async () => {
    const h = harness({ MAX_RESPONSES_BYTES: "100" });
    const { token } = await h.signedIn();
    const response = await h.request("/v1/responses", { token, body: { ...terra, instructions: "x".repeat(200) } });
    expect(response.status).toBe(413);
    expect(h.calls).toHaveLength(0);
  });

  it("passes a provider's 400 through so the app can read it", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ error: { message: "Invalid schema" } }, { status: 400 }));
    const response = await h.request("/v1/responses", { token, body: terra });
    expect(response.status).toBe(400);
    expect((await body(response)).error.message).toBe("Invalid schema");
  });

  it("sends the install's hashed id as the safety identifier, whatever the app sets, and never a user (C-04)", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    for (const chosen of [{}, { safety_identifier: "someone-else", user: "someone-else" }, { safety_identifier: "", user: null }]) {
      expect((await h.request("/v1/responses", { token, body: { ...terra, ...chosen } })).status).toBe(200);
      expect(h.calls.at(-1)!.body.safety_identifier).toBe(hashed(installID));
      expect(h.calls.at(-1)!.body).not.toHaveProperty("user");
    }
  });
});

describe("Jev proxy", () => {
  it("forwards to TypeSafe with the owner's key and the image header", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    const response = await h.request("/v1/jev", {
      token, body: jev, headers: { "TypeSafe-Danger-Zone-Images": "true" },
    });
    expect(response.status).toBe(200);
    expect(h.calls[0].url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${TYPESAFE_KEY}`);
    expect(h.calls[0].headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
    expect(h.calls[0].body).toEqual(jev);
  });

  it("refuses a model that isn't offered", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    expect((await h.request("/v1/jev", { token, body: { ...jev, model: "jev-2-preview" } })).status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  it("maps provider throttling to a retryable 503", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => new Response("slow down", { status: 429 }));
    const response = await h.request("/v1/jev", { token, body: jev });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  });
});

describe("sign-in required for hosted AI (KAR-213)", () => {
  const hosted = [
    { path: "/v1/live/sessions", body: live, ok: 201 },
    { path: "/v1/jev", body: jev, ok: 200 },
    { path: "/v1/responses", body: terra, ok: 200 },
  ];
  const rateCounters = (h: ReturnType<typeof harness>) =>
    h.db.prepare("SELECT key FROM counters WHERE key LIKE 'rate:%'").all();

  it("refuses an anonymous install on Live, Responses and Jev before any ledger rate counter, charge or upstream call", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { token } = await h.register();
    for (const route of hosted) {
      const refused = await h.request(route.path, { token, body: route.body });
      expect(refused.status, route.path).toBe(401);
      expect(refused.headers.get("retry-after")).toBeNull();
      expect(await body(refused)).toEqual({
        error: { code: "sign_in_required", message: "Sign in to Remy to use its voice and AI." },
      });
    }
    expect(h.calls).toHaveLength(0);
    expect(h.meters).toHaveLength(0);
    expect(rateCounters(h)).toEqual([]);
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBe(0);
  });

  it("checks Responses entitlement before reading the body", async () => {
    const h = harness();
    for (const [{ token }, status, code] of [
      [await h.register(), 401, "sign_in_required"],
      [await h.tierless(), 403, "not_admitted"],
    ] as const) {
      const request = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(terra),
      });
      const refused = await h.app.request(request);
      expect(refused.status).toBe(status);
      expect((await body(refused)).error.code).toBe(code);
      expect(request.bodyUsed).toBe(false);
    }
    expect(h.calls).toHaveLength(0);
  });

  it("rechecks Responses entitlement when reserving after a sign-out during the body read", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    const request = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(terra),
    });
    vi.spyOn(request, "arrayBuffer").mockImplementationOnce(() => {
      h.local.unlinkAccount({ installID });
      return Request.prototype.arrayBuffer.call(request);
    });
    const refused = await h.app.request(request);
    expect(refused.status).toBe(401);
    expect((await body(refused)).error.code).toBe("sign_in_required");
    expect(h.calls).toHaveLength(0);
    expect(rateCounters(h)).toEqual([]);
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBe(0);
  });

  it("still lets an anonymous install read its usage and account, and serves it once it signs in to an account with a plan, until it signs out", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.register();
    expect((await h.request("/v1/usage", { method: "GET", token })).status).toBe(200);
    expect(await body(await h.request("/v1/account", { method: "GET", token }))).toEqual({ account: null });
    h.link(installID);
    for (const route of hosted) {
      const pending = await h.request(route.path, { token, body: route.body });
      expect(pending.status, route.path).toBe(403);
      expect((await body(pending)).error.code).toBe("not_admitted");
    }
    expect(h.calls).toHaveLength(0);
    h.local.setAccountTier({ email: `${installID}@example.com`, tier: "jarvis" });
    for (const route of hosted) {
      expect((await h.request(route.path, { token, body: route.body })).status, route.path).toBe(route.ok);
    }
    expect(h.calls).toHaveLength(3);
    expect((await h.request("/v1/account/sign-out", { token })).status).toBe(200);
    for (const route of hosted) {
      expect((await body(await h.request(route.path, { token, body: route.body }))).error.code).toBe("sign_in_required");
    }
    expect(h.calls).toHaveLength(3);
  });
});

describe("configuration", () => {
  it("names the missing secret", () => {
    expect(() => loadConfig({ OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b" })).toThrow(/ADMIN_TOKEN/);
  });

  it("rejects a malformed Responses price and an allowed model with no price", () => {
    const base = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c" };
    for (const prices of ["not json", "[]", '{"gpt-6.2-sol":{"input":200,"output":1000}}', '{"gpt-6.2-sol":{"input":-1,"cachedInput":0,"output":0}}']) {
      expect(() => loadConfig({ ...base, RESPONSES_CENTS_PER_MTOK: prices })).toThrow(/RESPONSES_CENTS_PER_MTOK/);
    }
    expect(() => loadConfig({ ...base, RESPONSES_MODELS: "gpt-6.1-terra,gpt-6.2-astra" })).toThrow(/gpt-6\.2-astra/);
    expect(loadConfig({
      ...base, RESPONSES_MODELS: "gpt-6.2-astra", RESPONSES_CENTS_PER_MTOK: '{"gpt-6.2-astra":{"input":500,"cachedInput":50,"output":3000}}',
    }).prices.responses["gpt-6.2-astra"]).toEqual({ input: 500, cachedInput: 50, output: 3000 });
  });

  it("rejects a negative limit", () => {
    expect(() => loadConfig({ OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c", INSTALL_DAILY_CENTS: "-1" }))
      .toThrow(/INSTALL_DAILY_CENTS/);
  });

  it("defaults the anonymous pool to the global cap and refuses one above it", () => {
    const secrets = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c" };
    expect(loadConfig(secrets).limits).toMatchObject({ globalDailyCents: 500, anonymousDailyCents: 500 });
    expect(loadConfig({ ...secrets, GLOBAL_DAILY_CENTS: "200" }).limits.anonymousDailyCents).toBe(200);
    expect(loadConfig({ ...secrets, ANONYMOUS_DAILY_CENTS: "300" }).limits.anonymousDailyCents).toBe(300);
    for (const cents of ["501", "-1", "lots"]) {
      expect(() => loadConfig({ ...secrets, ANONYMOUS_DAILY_CENTS: cents })).toThrow(/ANONYMOUS_DAILY_CENTS/);
    }
  });

  it("never returns the owner's keys", async () => {
    const h = harness();
    const { token } = await h.register();
    const bodies = await Promise.all([
      h.request("/v1/responses", { token, body: terra }),
      h.request("/v1/jev", { token, body: jev }),
      h.request("/v1/live/sessions", { token, body: live }),
      h.admin("/admin/usage", "GET"),
      h.request("/health", { method: "GET" }),
    ].map(async (response) => (await response).text()));
    for (const body of bodies) {
      expect(body).not.toContain(OPENAI_KEY);
      expect(body).not.toContain(TYPESAFE_KEY);
      expect(body).not.toContain(ADMIN);
    }
  });
});

describe("reservations", () => {
  it.each(["before", "after", "exhausted"] as const)("retries reservation settlement through the app after failure %s commit", async (when) => {
    const h = harness({ RESPONSES_RESERVE_CENTS: "5" });
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 5_000, output_tokens: 1_000 } }));
    const settle = h.ledger.settle;
    const rpc = vi.spyOn(h.ledger, "settle");
    if (when === "exhausted") rpc.mockRejectedValue(new Error("ledger unavailable"));
    else rpc.mockImplementationOnce(async (input) => {
      if (when === "after") await settle(input);
      throw new Error("ledger call failed");
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(200);
      expect(rpc).toHaveBeenCalledTimes(when === "exhausted" ? 3 : 2);
      expect(rpc.mock.calls.every(([input]) => input === rpc.mock.calls[0][0])).toBe(true);
      expect(h.local.usage(h.now()).globalCents).toBe(when === "exhausted" ? 5 : 1);
      if (when === "exhausted") {
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("reservation_settlement_unresolved"));
        const unsettled = h.db.prepare("SELECT id, spent_cents FROM reservation_reconciliation").get() as { id: string; spent_cents: number };
        expect(unsettled.spent_cents).toBe(1);
        h.local.pruneReservations(h.now() + 8 * 86_400_000);
        expect(h.db.prepare("SELECT id FROM reservations").all()).toHaveLength(1);
        await settle({ reservationID: unsettled.id, spentCents: unsettled.spent_cents });
        expect(h.local.usage(h.now()).globalCents).toBe(1);
        expect(h.db.prepare("SELECT id FROM reservation_reconciliation").all()).toEqual([]);
      } else expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["responses", "jev", "live"] as const)("settles a %s reservation only once, even after a slot expires", async (route) => {
    const h = harness();
    const { token } = await h.signedIn();
    const reservationID = "reservation";
    const start = h.now();
    const admission = {
      tokenHash: hashed(token), route, reserveCents: 10, limits: h.config.limits, now: start, reservationID,
      inFlight: route === "responses" ? reservationID : undefined,
    };
    expect(h.local.admit(admission)).not.toHaveProperty("status");
    h.advance(10 * 60_000 + 1);
    if (route === "responses") {
      h.local.admit({ ...admission, now: h.now(), reserveCents: 0, reservationID: "next", inFlight: "next" });
      expect(h.db.prepare("SELECT id FROM in_flight").all()).toEqual([{ id: "next" }]);
    }
    expect(() => {
      h.local.settle({ reservationID, spentCents: 2 });
      throw new Error("settlement acknowledgement lost");
    }).toThrow("settlement acknowledgement lost");
    h.local.settle({ reservationID, spentCents: 0 });
    h.local.settle({ reservationID: "unknown", spentCents: 10 });
    expect(h.local.usage(h.now()).globalCents).toBe(2);
  });

  it("settles an identified legacy call once without crediting a new account", async () => {
    const h = harness();
    const { installID, token } = await h.register();
    h.local.setTier({ installID, tier: "member", account: "old" });
    h.local.admit({
      tokenHash: hashed(token), route: "responses", reserveCents: 10,
      limits: h.config.limits, now: h.now(), inFlight: "legacy",
    });
    h.local.setTier({ installID, tier: "member", account: "new" });
    const settlement = { installID, cents: -8, now: h.now(), inFlight: "legacy" };
    h.local.settleLegacy(settlement);
    h.local.settleLegacy(settlement);
    h.local.settleLegacy({ ...settlement, inFlight: undefined });
    expect(h.db.prepare("SELECT scope, cents FROM spend ORDER BY scope").all()).toEqual([
      { scope: installID, cents: 2 }, { scope: "brain:old", cents: 10 }, { scope: "global", cents: 2 },
    ].sort((a, b) => a.scope < b.scope ? -1 : 1));
  });

  it.each(["responses", "live"] as const)("corrects the trial baseline when its holder settles a pre-trial %s hold", async (route) => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.register();
    h.local.setTier({ installID, tier: "member", plan: "standard", account: "holder" });
    const admission = { tokenHash: hashed(token), route, reserveCents: 10, limits: h.config.limits, now: h.now() };
    if (route === "responses") {
      h.local.admit({ ...admission, reservationID: "pretrial", inFlight: "pretrial" });
    } else {
      h.local.admit({ ...admission, live: true, slot: { id: "pretrial", global: 1, perInstall: 1 } });
      h.local.openLiveSession({ slot: "pretrial", sessionID: "live_pretrial" });
    }
    h.advance(1);
    h.local.setTier({ installID, tier: "member", plan: "trial", account: "holder", trial: { now: h.now() } });
    const baseline = () => h.db.prepare("SELECT base_cents FROM install_trials WHERE install_id = 'brain:holder'").get();
    expect(baseline()).toEqual({ base_cents: 10 });
    if (route === "responses") h.local.settle({ reservationID: "pretrial", spentCents: 1 });
    else h.local.endLiveSession({ sessionID: "live_pretrial" });
    expect(baseline()).toEqual({ base_cents: route === "responses" ? 1 : 0 });
  });

  it.each(["acct_destination", null])("settles without crediting a new scope after moving to %s", async (account) => {
    const h = harness({ RESPONSES_RESERVE_CENTS: "100" });
    const device = "c".repeat(32);
    const { installID, token } = await body(await h.request("/v1/installs", { body: { device } }));
    h.local.setTier({ installID, tier: "member", plan: "trial", account: "acct_origin", trial: { now: h.now() } });
    const spend = () => h.db.prepare("SELECT scope, cents FROM spend ORDER BY scope").all();
    let reserved: ReturnType<typeof spend> | undefined;
    h.setReply(() => {
      reserved = spend();
      h.local.setTier({ installID, tier: "member", plan: "pro", account });
      return Response.json({ output: [], usage: { input_tokens: 5_000, output_tokens: 1_000 } });
    });
    expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(200);
    expect(reserved).toContainEqual({ scope: "brain:acct_origin", cents: 100 });
    expect(spend()).toEqual([
      { scope: "brain:acct_origin", cents: 1 },
      { scope: `device:${hashed(`device:${device}`)}`, cents: 1 },
      { scope: "global", cents: 1 },
    ]);
  });

  it("holds a reservation while calls run, so concurrent calls can't pass the daily cap", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10", RESPONSES_RESERVE_CENTS: "5" });
    const { installID, token } = await h.signedIn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    h.setReply(async () => {
      await held;
      return Response.json({ output: [], usage: { input_tokens: 5_000, output_tokens: 1_000 } });
    });
    const first = h.request("/v1/responses", { token, body: terra });
    const second = h.request("/v1/responses", { token, body: terra });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const third = await h.request("/v1/responses", { token, body: terra });
    expect(third.status).toBe(429);
    expect((await body(third)).error.code).toBe("daily_limit");
    expect(h.calls).toHaveLength(2);
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.top).toEqual([{ installID, cents: 2 }]);
  });

  it("scales the reservation by the service tier, so a pricier tier can't pass the daily cap", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10", RESPONSES_RESERVE_CENTS: "4" });
    const { installID, token } = await h.signedIn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    h.setReply(async () => {
      await held;
      return Response.json({ output: [], usage: { input_tokens: 0, output_tokens: 0 } });
    });
    const ultrafast = await h.request("/v1/responses", { token, body: { ...sol, service_tier: "ultrafast" } });
    expect(ultrafast.status).toBe(429);
    expect((await body(ultrafast)).error.code).toBe("daily_limit");
    const fast = h.request("/v1/responses", { token, body: { ...sol, service_tier: "fast" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(429);
    expect(h.calls).toHaveLength(1);
    release();
    expect((await fast).status).toBe(200);
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.top).toEqual([{ installID, cents: 0 }]);
  });

  it("refunds a call the provider fails or the service refuses", async () => {
    const h = harness({ JEV_CALL_CENTS: "25", RESPONSES_RESERVE_CENTS: "5" });
    const { token } = await h.signedIn();
    h.setReply(() => new Response("down", { status: 500 }));
    expect((await h.request("/v1/responses", { token, body: { ...terra, model: "gpt-6.2-astra" } })).status).toBe(400);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(502);
    const usage = await body(await h.admin("/admin/usage", "GET"));
    expect(usage.globalCents).toBe(0);
  });

  it("settles a call that runs past midnight UTC on the day it was admitted", async () => {
    const h = harness({ RESPONSES_RESERVE_CENTS: "5" });
    const { installID, token } = await h.signedIn();
    h.advance(12 * 3_600_000 - 1_000);
    h.setReply(() => {
      h.advance(2_000);
      return Response.json({ output: [], usage: { input_tokens: 5_000, output_tokens: 1_000 } });
    });
    expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(200);
    expect(h.db.prepare("SELECT scope, day, cents FROM spend ORDER BY scope = 'global'").all()).toEqual([
      { scope: installID, day: "2026-11-20", cents: 1 },
      { scope: "global", day: "2026-11-20", cents: 1 },
    ]);
  });

  it("refuses a call whose reservation would pass the cap", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "30", JEV_CALL_CENTS: "25" });
    const { token } = await h.signedIn();
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    const over = await h.request("/v1/jev", { token, body: jev });
    expect(over.status).toBe(429);
    expect(h.calls).toHaveLength(1);
  });

  const gate = (h: ReturnType<typeof harness>, usage: Record<string, unknown>, served?: string) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    h.setReply(async (call) => {
      if (!call.url.endsWith("/v1/responses")) return Response.json({ answers: {} });
      await held;
      return Response.json({ output: [], ...(served ? { service_tier: served } : {}), usage });
    });
    return release;
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done()).toBe(true);
  };
  const png = (width: number, height: number, padding = 0) => {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    return `data:image/png;base64,${Buffer.concat([header, Buffer.alloc(padding)]).toString("base64")}`;
  };
  const screenshots = (urls: string[]) => [{ role: "user", content: urls.map((image_url) => ({ type: "input_image", image_url, detail: "original" })) }];

  it("uses estimated holds to admit only two of 56 concurrent Ultrafast calls under the global cap (C-01)", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "100000" });
    const release = gate(h, { input_tokens: 240_000, output_tokens: 4_000 }, "ultrafast");
    const installs = [];
    for (let i = 0; i < 8; i++) installs.push(await h.signedIn());
    const request = { ...sol, service_tier: "ultrafast", max_output_tokens: 4_000, input: [{ role: "user", content: "x".repeat(240_000) }] };
    let finished = 0;
    const calls = installs.flatMap(({ token }) => Array.from({ length: 7 }, () =>
      Promise.resolve(h.request("/v1/responses", { token, body: request })).then((response) => { finished++; return response; })));
    await until(() => finished + h.calls.length === calls.length);
    release();
    const statuses = await Promise.all(calls.map(async (call) => (await call).status));
    const { globalCents } = await body(await h.admin("/admin/usage", "GET"));
    expect(statuses.filter((status) => status === 200)).toHaveLength(2);
    expect(globalCents).toBeLessThanOrEqual(500);
  });

  it("refuses a call whose estimated hold alone passes the install's cap, before calling upstream", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "200" });
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    const large = { ...sol, max_output_tokens: 4_000, input: [{ role: "user", content: "x".repeat(300_000) }] };
    const refused = await h.request("/v1/responses", { token, body: { ...large, service_tier: "ultrafast" } });
    expect(refused.status).toBe(429);
    expect((await body(refused)).error.code).toBe("daily_limit");
    expect(h.calls).toHaveLength(0);
    expect((await h.request("/v1/responses", { token, body: large })).status).toBe(200);
  });

  it("counts each image by its PNG dimensions, up to OpenAI's patch limit, not by its base64 length", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "20" });
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    const small = Array.from({ length: 20 }, () => png(32, 32, 100_000));
    expect((await h.request("/v1/responses", { token, body: { ...sol, input: screenshots(small) } })).status).toBe(200);
    const huge = Array.from({ length: 20 }, () => png(6000, 6000));
    expect((await h.request("/v1/responses", { token, body: { ...sol, input: screenshots(huge) } })).status).toBe(429);
    for (const image_url of ["https://example.com/screen.png", "data:image/jpeg;base64,/9j/4AAQ", png(32, 32).replace("iVBOR", "iVBXR")]) {
      expect((await h.request("/v1/responses", { token, body: { ...sol, input: screenshots(Array(4).fill(image_url)) } })).status).toBe(429);
    }
    const file = [{ role: "user", content: [{ type: "input_file", file_data: "data:application/pdf;base64,JVBERi0=" }] }];
    expect((await h.request("/v1/responses", { token, body: { ...terra, input: file } })).status).toBe(429);
    expect(h.calls).toHaveLength(1);
  });

  it("bounds web search to three calls and reserves their fees and search content", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "20" });
    const { token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(200);
    const searching = { ...terra, tools: [{ type: "web_search" }] };
    expect((await h.request("/v1/responses", { token, body: searching })).status).toBe(429);
    const roomy = harness({ INSTALL_DAILY_CENTS: "100" });
    roomy.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    expect((await roomy.request("/v1/responses", { token: (await roomy.signedIn()).token, body: searching })).status).toBe(200);
    expect(roomy.calls[0].body.max_tool_calls).toBe(3);
  });

  it("gives the owner's installs Responses limits of their own, and everyone's until they are set", async () => {
    const run = async (vars: Record<string, string>) => {
      const h = harness({ RESPONSES_IN_FLIGHT_PER_INSTALL: "1", RESPONSES_PER_MINUTE: "3", GLOBAL_DAILY_CENTS: "100000", ...vars });
      const [owner, member, brainAccount] = [await h.register(), await h.register(), await h.register()];
      h.local.setTier({ installID: owner.installID, tier: "developer" });
      h.local.setTier({ installID: member.installID, tier: "member" });
      h.local.setTier({ installID: brainAccount.installID, tier: "developer", account: `acct_${"1".repeat(20)}` });
      const release = gate(h, { input_tokens: 1_000, output_tokens: 100 });
      const seen: Record<string, unknown> = {};
      const held: Promise<Response>[] = [];
      for (const [name, { token }] of Object.entries({ owner, member, brainAccount })) {
        for (let sent = 0; ; sent++) {
          const before = h.calls.length;
          let refused: Response | undefined;
          const asked = Promise.resolve(h.request("/v1/responses", { token, body: terra }));
          void asked.then((reply) => { refused = reply; });
          await until(() => refused !== undefined || h.calls.length > before);
          if (h.calls.length > before) {
            held.push(asked);
            continue;
          }
          seen[name] = [sent, (await body(refused!)).error.code, refused!.headers.get("x-remy-places"), refused!.headers.get("x-remy-per-minute")];
          break;
        }
      }
      release();
      seen.answered = [...new Set((await Promise.all(held)).map((reply) => `${reply.status} ${reply.headers.get("x-remy-places")} ${reply.headers.get("x-remy-per-minute")}`))];
      let more = 0;
      while ((await h.request("/v1/responses", { token: owner.token, body: terra })).status === 200) more++;
      return { ...seen, inAMinute: held.length - 2 + more };
    };
    const everyones = [1, "too_many_in_flight", "1", "3"];
    expect(await run({})).toEqual({ owner: everyones, member: everyones, brainAccount: everyones, answered: ["200 1 3"], inAMinute: 3 });
    expect(await run({ OWNER_RESPONSES_IN_FLIGHT: "4", OWNER_RESPONSES_PER_MINUTE: "9" })).toEqual({
      owner: [4, "too_many_in_flight", "4", "9"], member: everyones, brainAccount: everyones, answered: ["200 4 9", "200 1 3"], inAMinute: 9,
    });
  });

  it("limits Responses calls in flight per install and across the service, freeing a slot when a call settles or goes stale", async () => {
    const h = harness({ RESPONSES_IN_FLIGHT_PER_INSTALL: "2", RESPONSES_IN_FLIGHT_GLOBAL: "3" });
    const release = gate(h, { input_tokens: 1_000, output_tokens: 100 });
    const [a, b, c] = [await h.signedIn(), await h.signedIn(), await h.signedIn()];
    const held = [h.request("/v1/responses", { token: a.token, body: terra }), h.request("/v1/responses", { token: a.token, body: terra })];
    await until(() => h.calls.length === 2);
    const perInstall = await h.request("/v1/responses", { token: a.token, body: terra });
    expect(perInstall.status).toBe(429);
    expect((await body(perInstall)).error.code).toBe("too_many_in_flight");
    expect([perInstall.headers.get("x-remy-places"), perInstall.headers.get("x-remy-per-minute")]).toEqual(["2", "20"]);
    held.push(h.request("/v1/responses", { token: b.token, body: terra }));
    await until(() => h.calls.length === 3);
    const global = await h.request("/v1/responses", { token: c.token, body: terra });
    expect(global.status).toBe(503);
    expect((await body(global)).error.code).toBe("service_busy");
    expect((await h.request("/v1/jev", { token: c.token, body: jev })).status).toBe(200);
    release();
    const answered = await Promise.all(held);
    expect(answered.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(answered.map((response) => response.headers.get("x-remy-places"))).toEqual(["2", "2", "2"]);

    expect((await h.request("/v1/responses", { token: c.token, body: terra })).status).toBe(200);

    const admit = () => h.local.admit({
      tokenHash: hashed(a.token), route: "responses", reserveCents: 0, limits: h.config.limits, now: h.now(),
      inFlight: crypto.randomUUID(),
    });
    const admission = { installID: a.installID, budget: googleBudget(a.installID), comparisonGeneration: 1 };
    expect(admit()).toEqual(admission);
    expect(admit()).toEqual(admission);
    expect(admit()).toMatchObject({ code: "too_many_in_flight" });
    h.advance(10 * 60_000 + 1);
    expect(admit()).toEqual(admission);
  });

  it("settles a Responses call in waitUntil, so a client that hangs up can't skip settlement", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    const release = gate(h, { input_tokens: 10_000, output_tokens: 1_000 });
    const pending = h.request("/v1/responses", { token, body: sol });
    await until(() => h.calls.length === 1);
    expect(h.background).toHaveLength(1);
    release();
    await h.background[0];
    expect((await body(await h.admin("/admin/usage", "GET"))).globalCents).toBeCloseTo((10_000 * 200 + 1_000 * 1000) / 1e6, 6);
    expect((await pending).status).toBe(200);
  });

  describe("places of calls that were cut off", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
    afterEach(() => { vi.useRealTimers(); });
    /** Four calls of one install with OpenAI, and what the ledger and the renewals do as time passes. */
    const running = async () => {
      const h = harness({ RESPONSES_RESERVE_CENTS: "5" });
      const { installID, token } = await h.signedIn();
      const release = gate(h, { input_tokens: 5_000, output_tokens: 1_000 });
      const calls = Array.from({ length: 4 }, () => h.request("/v1/responses", { token, body: terra }));
      await until(() => h.calls.length === 4);
      const pass = async (seconds: number) => {
        for (let i = 0; i < seconds; i++) { h.advance(1_000); await vi.advanceTimersByTimeAsync(1_000); }
      };
      const admit = (id: string) => {
        const result = h.local.admit({ tokenHash: hashed(token), route: "responses", reserveCents: 5, limits: h.config.limits, now: h.now(), inFlight: id, reservationID: id, renews: true });
        return "status" in result ? result.code : "admitted";
      };
      const places = () => h.db.prepare("SELECT id FROM in_flight ORDER BY id").all().map((row) => row.id);
      return { ...h, installID, token, release, answers: calls, pass, admit, places, cents: () => h.local.usage(h.now()).globalCents };
    };

    it("frees them 75 seconds after they were last renewed and not before, for no more than the limit, and keeps their reserves", async () => {
      const h = await running();
      await h.pass(20);
      vi.clearAllTimers();
      await h.pass(69);
      expect(h.admit("early")).toBe("too_many_in_flight");
      await h.pass(1);
      expect(["a", "b", "c", "d", "e"].map(h.admit)).toEqual(["admitted", "admitted", "admitted", "admitted", "too_many_in_flight"]);
      expect(h.places()).toEqual(["a", "b", "c", "d"]);
      expect(h.cents()).toBe(8 * 5);
      expect(h.db.prepare("SELECT id FROM reservations").all()).toHaveLength(8);
    });

    it("keeps the place of a call for as long as it runs, through failed renewals, and stops renewing once it settles", async () => {
      const h = await running();
      const renew = vi.spyOn(h.ledger, "renew");
      await h.pass(65);
      expect(h.admit("minute")).toBe("too_many_in_flight");
      for (let i = 0; i < 16; i++) renew.mockRejectedValueOnce(new Error("ledger unavailable"));
      await h.pass(55);
      expect(h.admit("failed")).toBe("too_many_in_flight");
      await h.pass(25 * 60);
      expect(h.admit("long")).toBe("too_many_in_flight");
      h.release();
      expect((await Promise.all(h.answers)).map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      expect([vi.getTimerCount(), h.places(), h.cents()]).toEqual([0, [], 4]);
      const renewed = renew.mock.calls.length;
      await h.pass(60);
      expect(renew).toHaveBeenCalledTimes(renewed);
    });

    it("renews a streamed answer whose reader left, and stops when the provider's call fails", async () => {
      const h = harness();
      const { token } = await h.signedIn();
      let end!: () => void;
      h.setReply(() => new Response(new ReadableStream({ start(controller) { end = () => controller.close(); } }), { headers: { "content-type": "text/event-stream" } }));
      void (await h.request("/v1/responses", { token, body: { ...terra, stream: true } })).body!.cancel();
      expect(vi.getTimerCount()).toBe(1);
      end();
      await Promise.all(h.background);
      expect(vi.getTimerCount()).toBe(0);

      h.setReply(() => { throw new Error("connection reset"); });
      expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(500);
      expect([vi.getTimerCount(), h.db.prepare("SELECT id FROM in_flight").all()]).toEqual([0, []]);
    });

    it("books a call that outlived its place once, and never gives the place back to it", async () => {
      const h = await running();
      const renew = vi.spyOn(h.ledger, "renew").mockRejectedValue(new Error("ledger unavailable"));
      await h.pass(75);
      expect(h.admit("next")).toBe("admitted");
      renew.mockRestore();
      await h.pass(30);
      expect(h.places()).toEqual(["next"]);
      expect(h.cents()).toBe(5 * 5);
      const ids = h.db.prepare("SELECT id FROM reservations WHERE id != 'next'").all().map((row) => String(row.id));
      h.release();
      await Promise.all(h.answers);
      for (const id of ids) {
        h.local.settle({ reservationID: id, spentCents: 5 });
        h.local.renew({ id, now: h.now() });
      }
      expect([h.places(), h.cents()]).toEqual([["next"], 4 + 5]);
    });

    it("keeps the ten minutes of calls from a Worker that doesn't renew, before and after the ledger is updated", async () => {
      const h = harness();
      const { installID, token } = await h.signedIn();
      const sql: Sql = { all: (query, ...params) => h.db.prepare(query).all(...params) as any };
      h.db.exec("DROP TABLE in_flight; CREATE TABLE in_flight (id TEXT PRIMARY KEY, install_id TEXT NOT NULL, started_at INTEGER NOT NULL)");
      const start = h.now();
      for (const id of ["a", "b"]) h.db.prepare("INSERT INTO in_flight VALUES (?, ?, ?)").run(id, installID, start);
      const ledger = [1, 2].map(() => new Ledger(sql, h.config.metering))[1];
      const admit = (inFlight: string, after: number, renews?: boolean) => {
        const result = ledger.admit({ tokenHash: hashed(token), route: "responses", reserveCents: 0, limits: h.config.limits, now: start + after, inFlight, renews });
        return "status" in result ? result.code : "admitted";
      };
      expect([admit("c", 0), admit("d", 0, true), admit("e", 74_999, true)]).toEqual(["admitted", "admitted", "too_many_in_flight"]);
      expect([admit("e", 75_000, true), admit("f", 75_000)]).toEqual(["admitted", "too_many_in_flight"]);
      ledger.renew({ id: "e", now: start + 599_999 });
      expect(admit("f", 599_999)).toBe("too_many_in_flight");
      expect(admit("f", 600_000)).toBe("admitted");
      expect(h.db.prepare("SELECT id FROM in_flight ORDER BY id").all()).toEqual([{ id: "e" }, { id: "f" }]);
    });
  });
});

describe("Live metering and tiers", () => {
  const TIERS = JSON.stringify({
    tiny: { liveMinutes: 1, tasks: 5, priceUSD: 0 }, open: { liveMinutes: null, tasks: null, priceUSD: 100 },
  });
  const usage = async (h: ReturnType<typeof harness>, token: string) => {
    const response = await h.request("/v1/usage", { method: "GET", token });
    expect(response.status).toBe(200);
    return body(response);
  };
  const spent = async (h: ReturnType<typeof harness>) => (await body(await h.admin("/admin/usage", "GET"))).globalCents;

  it("reads Live usage as zero and uncapped with metering off, and keeps the flat Live charge", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 99_999, cents: 0, now: h.now() });
    expect(await usage(h, token)).toEqual({
      metering: false, tier: "jarvis", period: "2026-11", periodEnds: "2026-12-01T00:00:00.000Z",
      liveSeconds: 0, liveSecondsLimit: null, warnAt: 0.8, capped: false, tasksLimit: 60,
    });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    expect(h.meters).toEqual([]);
    expect(await spent(h)).toBe(8);
  });

  it("reports this month's weighted Live usage against the tier, without charging", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.register();
    expect(await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 600, cents: 50, now: h.now() }))
      .toEqual({ used: 600, limit: 12_000, capped: false });
    expect(await usage(h, token)).toEqual({
      metering: true, tier: "jarvis", period: "2026-11", periodEnds: "2026-12-01T00:00:00.000Z",
      liveSeconds: 600, liveSecondsLimit: 12_000, warnAt: 0.8, capped: false, tasksLimit: 60,
    });
    expect(await spent(h)).toBe(50);
    expect(h.calls).toHaveLength(0);
    for (const token of [undefined, "jv1_" + "A".repeat(43)]) {
      expect((await body(await h.request("/v1/usage", { method: "GET", token }))).error.code).toBe("unknown_install");
    }
    await h.admin(`/admin/installs/${installID}/revoke`);
    expect((await h.request("/v1/usage", { method: "GET", token })).status).toBe(403);
  });

  it("meters a created session instead of charging its flat price", async () => {
    const h = harness({ LIVE_METERING: "1", LIVE_SESSION_CENTS: "8" });
    const { installID, token } = await h.signedIn();
    const response = await h.request("/v1/live/sessions", { token, body: live });
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ session: { id: "live_fixture" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    expect(h.meters).toEqual([{ sessionID: "live_fixture", installID, budget: googleBudget(installID) }]);
    expect(await spent(h)).toBe(10);
    h.setReply(() => new Response("down", { status: 500 }));
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(502);
    expect(h.meters).toHaveLength(1);
  });

  it("counts a session's replayed or stale totals once", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID } = await h.register();
    const report = (weightedSeconds: number, cents: number, sessionID = "live_a") =>
      h.local.addLiveUsage({ installID, sessionID, weightedSeconds, cents, now: h.now() });
    expect(report(30, 2.5).used).toBe(30);
    expect(report(30, 2.5).used).toBe(30);
    expect(report(20, 1).used).toBe(30);
    expect(report(45, 3.75).used).toBe(45);
    expect(report(10, 1, "live_b").used).toBe(55);
    expect(await spent(h)).toBeCloseTo(4.75, 6);
  });

  it("refuses a new Live session once the month is used up, without calling upstream or charging", async () => {
    const h = harness({ LIVE_METERING: "1", TIERS, DEFAULT_TIER: "tiny" });
    const { installID, token } = await h.signedIn();
    h.local.setAccountTier({ email: `${installID}@example.com`, tier: "tiny" });
    expect(await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 60, cents: 0, now: h.now() }))
      .toEqual({ used: 60, limit: 60, capped: true });
    const refused = await h.request("/v1/live/sessions", { token, body: live });
    expect(refused.status).toBe(429);
    expect(await body(refused)).toEqual({ error: {
      code: "live_limit",
      message: "This month's Live voice is used up. Remy keeps working in basic voice until December 1.",
    } });
    expect(h.calls).toHaveLength(0);
    expect(h.meters).toHaveLength(0);
    expect(await spent(h)).toBe(0);
    expect(await usage(h, token)).toMatchObject({ capped: true, liveSeconds: 60, liveSecondsLimit: 60, tasksLimit: 5 });
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
  });

  it("starts a new period at the start of the UTC month", async () => {
    const h = harness({ LIVE_METERING: "1", TIERS, DEFAULT_TIER: "tiny" });
    const { installID, token } = await h.signedIn();
    h.local.setAccountTier({ email: `${installID}@example.com`, tier: "tiny" });
    h.setClock(Date.UTC(2026, 10, 30, 23, 59, 59));
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 60, cents: 0, now: h.now() });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(429);
    h.advance(1_000);
    expect(await usage(h, token)).toEqual({
      metering: true, tier: "tiny", period: "2026-12", periodEnds: "2027-01-01T00:00:00.000Z",
      liveSeconds: 0, liveSecondsLimit: 60, warnAt: 0.8, capped: false, tasksLimit: 5,
    });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
  });

  it("puts an install on a tier from the admin endpoint", async () => {
    const h = harness({ LIVE_METERING: "1", TIERS, DEFAULT_TIER: "tiny" });
    const { installID, token } = await h.register();
    const set = (id: string, tier: unknown, auth = ADMIN) =>
      h.request(`/admin/installs/${id}/tier`, { token: auth, body: { tier } });
    const response = await set(installID, "open");
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ installID, tier: "open" });
    expect(await usage(h, token)).toMatchObject({ tier: "open", liveSecondsLimit: null, tasksLimit: null, capped: false });
    for (const tier of ["platinum", 7, undefined]) {
      const bad = await set(installID, tier);
      expect(bad.status).toBe(400);
      expect((await body(bad)).error.code).toBe("unknown_tier");
    }
    expect((await set("nobody", "tiny")).status).toBe(404);
    expect((await set(installID, "tiny", token)).status).toBe(401);
    expect(await usage(h, token)).toMatchObject({ tier: "open" });
  });

  it("validates the metering variables", () => {
    const secrets = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c" };
    expect(loadConfig(secrets).metering).toEqual({
      enabled: false,
      tiers: {
        jarvis: { liveMinutes: 200, tasks: 60, priceUSD: 30 },
        pro: { liveMinutes: 700, tasks: 300, priceUSD: 100 },
        trial: { liveMinutes: 60, tasks: 20, priceUSD: 0 },
        member: { liveMinutes: 200, tasks: 60, priceUSD: 0 },
        none: { liveMinutes: 0, tasks: 0, priceUSD: 0 },
        developer: { liveMinutes: null, tasks: null, priceUSD: 0 },
      },
      defaultTier: "none",
      memberLiveMinutes: { standard: 200, pro: 700, max: 1_200, trial: 90 },
      topup: { liveMinutes: 30, backstopCents: 700, maxPerMonth: 10 },
      trialDays: 7,
      warnFraction: 0.8,
      activeCentsPerMinute: 5,
      graceSeconds: 60,
      speaksFirstPerDay: 30,
      speaksFirstMaxSeconds: 120,
      reportGapSeconds: 60,
      sessionsPerInstall: 2,
      sessionsGlobal: 50,
    });
    for (const tiers of ["not json", "[]", "{}", '{"a":{"liveMinutes":-1,"tasks":1,"priceUSD":1}}', '{"a":{"tasks":1,"priceUSD":1}}',
      '{"a":{"liveMinutes":1,"tasks":1.5,"priceUSD":1}}']) {
      expect(() => loadConfig({ ...secrets, TIERS: tiers })).toThrow(/TIERS/);
    }
    expect(() => loadConfig({ ...secrets, DEFAULT_TIER: "gold" })).toThrow(/DEFAULT_TIER/);
    expect(() => loadConfig({ ...secrets, LIVE_WARN_FRACTION: "1.5" })).toThrow(/LIVE_WARN_FRACTION/);
    expect(loadConfig({ ...secrets, LIVE_METERING: "1" }).metering.enabled).toBe(true);
  });
});

describe("sign in with Google (KAR-105)", () => {
  const GOOGLE = { GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "google-secret-fixture" };
  const VERIFIER = "v".repeat(43);
  const DEVICE = "d".repeat(32);
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const idToken = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.sig`;
  const claims = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) => ({
    iss: "https://accounts.google.com", aud: GOOGLE.GOOGLE_CLIENT_ID, exp: Math.floor(h.now() / 1000) + 3600,
    sub: "1234567890", email: "owner@example.com", email_verified: true, ...extra,
  });
  const google = (h: ReturnType<typeof harness>, token: Record<string, unknown> | number) => h.setReply((call) =>
    call.url === "https://oauth2.googleapis.com/token"
      ? typeof token === "number" ? Response.json({ error: "invalid_grant" }, { status: token })
        : Response.json({ id_token: idToken(token), access_token: "unused" })
      : Response.json({}));
  const signIn = (h: ReturnType<typeof harness>, token: string) =>
    h.request("/v1/auth/google", { token, body: { code: "4/code-fixture", codeVerifier: VERIFIER } });

  it("sends the browser to Google with the app's challenge and back to the app with the code", async () => {
    const h = harness(GOOGLE);
    const start = await h.request(`/v1/auth/google/start?code_challenge=${"c".repeat(43)}&state=${"s".repeat(16)}`, { method: "GET" });
    expect(start.status).toBe(302);
    const to = new URL(start.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(to.searchParams)).toEqual({
      client_id: GOOGLE.GOOGLE_CLIENT_ID, redirect_uri: "http://localhost/v1/auth/google/callback", response_type: "code",
      scope: "openid email", code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "s".repeat(16),
      prompt: "select_account",
    });
    expect(to.toString()).not.toContain(GOOGLE.GOOGLE_CLIENT_SECRET);
    const back = await h.request("/v1/auth/google/callback?code=4%2Fabc&state=xyz&scope=email", { method: "GET" });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("remy-auth://google?code=4%2Fabc&state=xyz");
    const bad = await h.request("/v1/auth/google/start?code_challenge=short&state=x", { method: "GET" });
    expect(bad.status).toBe(400);
  });

  it("raises a network's daily allowance by one per signed-in install, up to the maximum", async () => {
    const h = harness({ ...GOOGLE, REGISTRATIONS_PER_IP_PER_DAY: "1", REGISTRATIONS_PER_NETWORK_MAX: "2" });
    const a = await body(await h.request("/v1/installs", { body: { device: "1".repeat(32) } }));
    expect((await h.request("/v1/installs", { body: { device: "2".repeat(32) } })).status).toBe(429);
    google(h, claims(h, { sub: "person-a", email: "a@example.com" }));
    expect((await signIn(h, a.token)).status).toBe(200);
    const b = await h.request("/v1/installs", { body: { device: "2".repeat(32) } });
    expect(b.status).toBe(201);
    google(h, claims(h, { sub: "person-b", email: "b@example.com" }));
    expect((await signIn(h, (await body(b)).token)).status).toBe(200);
    expect((await h.request("/v1/installs", { body: { device: "3".repeat(32) } })).status).toBe(429);
    h.setIP("198.51.100.4");
    expect((await h.request("/v1/installs", { body: { device: "3".repeat(32) } })).status).toBe(201);
  });

  it("counts an account signed in on many installs once toward its network's allowance", async () => {
    const h = harness({ ...GOOGLE, REGISTRATIONS_PER_IP_PER_DAY: "1" });
    const a = await body(await h.request("/v1/installs", { body: { device: "1".repeat(32) } }));
    google(h, claims(h));
    expect((await signIn(h, a.token)).status).toBe(200);
    const b = await h.request("/v1/installs", { body: { device: "2".repeat(32) } });
    expect(b.status).toBe(201);
    expect((await signIn(h, (await body(b)).token)).status).toBe(200);
    expect((await h.request("/v1/installs", { body: { device: "3".repeat(32) } })).status).toBe(429);
  });

  it("gives a Mac whose network is out an install already signed in, limited per account", async () => {
    const h = harness({ ...GOOGLE, REGISTRATIONS_PER_IP_PER_DAY: "1", NEW_DEVICES_PER_ACCOUNT_PER_DAY: "1" });
    await h.request("/v1/installs", { body: { device: "1".repeat(32) } });
    expect((await h.request("/v1/installs", { body: { device: "2".repeat(32) } })).status).toBe(429);
    google(h, claims(h));
    const created = await h.request("/v1/auth/google",
      { body: { code: "4/code-fixture", codeVerifier: VERIFIER, device: "2".repeat(32) } });
    expect(created.status).toBe(201);
    const reply = await body(created);
    expect(reply.token).toMatch(/^jv1_[A-Za-z0-9_-]{43}$/);
    expect(reply.account.email).toBe("owner@example.com");
    expect((await body(await h.request("/v1/account", { method: "GET", token: reply.token }))).account.email)
      .toBe("owner@example.com");
    const third = await h.request("/v1/auth/google",
      { body: { code: "4/code-fixture", codeVerifier: VERIFIER, device: "3".repeat(32) } });
    expect(third.status).toBe(429);
    expect((await body(third)).error).toEqual({
      code: "registration_limited", message: "This Google account set up too many Macs today. Try again tomorrow.",
    });
    const bare = await h.request("/v1/auth/google", { body: { code: "4/code-fixture", codeVerifier: VERIFIER } });
    expect((await body(bare)).error.code).toBe("unknown_install");
  });

  it("leaves the account link with the old install when a Mac registers again", async () => {
    const h = harness(GOOGLE);
    const first = await body(await h.request("/v1/installs", { body: { device: DEVICE } }));
    google(h, claims(h));
    expect((await signIn(h, first.token)).status).toBe(200);
    const again = await body(await h.request("/v1/installs", { body: { device: DEVICE } }));
    expect((await body(await h.request("/v1/account", { method: "GET", token: again.token }))).account).toBeNull();
    expect((await body(await h.request("/v1/account", { method: "GET", token: first.token }))).account.email)
      .toBe("owner@example.com");
  });

  it("is unavailable until the client id and secret are both set, sending the sheet straight back to the app", async () => {
    for (const vars of [{}, { GOOGLE_CLIENT_ID: GOOGLE.GOOGLE_CLIENT_ID }] as Record<string, string>[]) {
      const h = harness(vars);
      const { token } = await h.register();
      const start = await h.request(`/v1/auth/google/start?code_challenge=${"c".repeat(43)}&state=${"s".repeat(16)}`, { method: "GET" });
      expect(start.status).toBe(302);
      expect(start.headers.get("location")).toBe(`remy-auth://google?error=sign_in_unavailable&state=${"s".repeat(16)}`);
      const bare = await h.request("/v1/auth/google/start", { method: "GET" });
      expect(bare.headers.get("location")).toBe("remy-auth://google?error=sign_in_unavailable");
      expect((await body(await signIn(h, token))).error.code).toBe("sign_in_unavailable");
    }
  });

  it("gives a fresh account no Live minutes with DEFAULT_TIER=none until a trial or plan (KAR-107)", async () => {
    const h = harness({ ...GOOGLE, LIVE_METERING: "1", DEFAULT_TIER: "none" });
    const { token } = await h.register();
    google(h, claims(h, { sub: "fresh-1", email: "fresh@example.com" }));
    expect((await signIn(h, token)).status).toBe(200);
    expect(await body(await h.request("/v1/usage", { method: "GET", token }))).toMatchObject({
      metering: true, tier: "none", liveSeconds: 0, liveSecondsLimit: 0, capped: true, tasksLimit: 0,
    });
    expect((await body(await h.request("/v1/account", { method: "GET", token }))).account.plan)
      .toMatchObject({ kind: "none", liveMinutes: 0, trialAvailable: true });
    const calls = h.calls.length;
    const refused = await h.request("/v1/live/sessions", { token, body: live });
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("not_admitted");
    expect(h.calls).toHaveLength(calls);
    expect(h.meters).toEqual([]);
  });

  it("exchanges the code with the secret and verifier, links the install and reports the plan", async () => {
    const h = harness(GOOGLE);
    const { installID, token } = await h.register();
    google(h, claims(h));
    const response = await signIn(h, token);
    expect(response.status).toBe(200);
    const exchange = h.calls.find((call) => call.url === "https://oauth2.googleapis.com/token")!;
    expect(exchange.body).toEqual({
      code: "4/code-fixture", code_verifier: VERIFIER, client_id: GOOGLE.GOOGLE_CLIENT_ID,
      client_secret: GOOGLE.GOOGLE_CLIENT_SECRET, redirect_uri: "http://localhost/v1/auth/google/callback",
      grant_type: "authorization_code",
    });
    const account = {
      id: "1234567890", email: "owner@example.com",
      plan: { kind: "none", liveMinutes: 200, liveMinutesUsed: 0, endsAt: "2026-12-01T00:00:00.000Z", trialAvailable: true },
    };
    expect(await body(response)).toEqual({ account });
    expect(await body(await h.request("/v1/account", { method: "GET", token }))).toEqual({ account });
    expect(await h.local.account(installID)).toEqual({
      id: "google:1234567890", email: "owner@example.com", trialUsed: false, tier: null, plan: null, endsAt: null, customer: null,
    });
  });

  it("shares one month of Live usage across the account's Macs, and signing out separates them again", async () => {
    const h = harness({ ...GOOGLE, LIVE_METERING: "1" });
    const first = await h.register();
    const second = await h.register();
    google(h, claims(h));
    for (const install of [first, second]) expect((await signIn(h, install.token)).status).toBe(200);
    await h.local.addLiveUsage({ installID: first.installID, sessionID: "live_a", weightedSeconds: 600, cents: 50, now: h.now() });
    const usage = async (token: string) => body(await h.request("/v1/usage", { method: "GET", token }));
    expect((await usage(second.token)).liveSeconds).toBe(600);
    expect((await body(await h.request("/v1/account", { method: "GET", token: second.token }))).account.plan.liveMinutesUsed).toBe(10);
    expect(await body(await h.request("/v1/account/sign-out", { token: second.token }))).toEqual({ account: null });
    expect((await usage(second.token)).liveSeconds).toBe(0);
    expect(await body(await h.request("/v1/account", { method: "GET", token: second.token }))).toEqual({ account: null });
    expect((await usage(first.token)).liveSeconds).toBe(600);
  });

  it("reports no Live minutes used while metering is off, as /v1/usage does", async () => {
    const h = harness(GOOGLE);
    const { installID, token } = await h.register();
    google(h, claims(h));
    expect((await signIn(h, token)).status).toBe(200);
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 600, cents: 50, now: h.now() });
    expect((await body(await h.request("/v1/account", { method: "GET", token }))).account.plan.liveMinutesUsed).toBe(0);
    expect((await body(await h.request("/v1/usage", { method: "GET", token }))).liveSeconds).toBe(0);
  });

  it("refuses a sign-in Google didn't issue for this app, one that expired, or an unverified email", async () => {
    const h = harness(GOOGLE);
    const { installID, token } = await h.register();
    for (const bad of [{ aud: "other.apps.googleusercontent.com" }, { iss: "https://evil.example" },
      { exp: Math.floor(h.now() / 1000) - 1 }, { sub: "" }, { email_verified: false }]) {
      google(h, claims(h, bad));
      const response = await signIn(h, token);
      expect(response.status).toBe(401);
      expect((await body(response)).error.code).toBe("sign_in_rejected");
    }
    google(h, 400);
    expect((await body(await signIn(h, token))).error.code).toBe("sign_in_rejected");
    h.setReply(() => Response.json({ id_token: "not-a-jwt" }));
    expect((await body(await signIn(h, token))).error.code).toBe("sign_in_rejected");
    expect(await h.local.account(installID)).toBeNull();
    expect((await body(await signIn(h, "jv1_" + "A".repeat(43)))).error.code).toBe("unknown_install");
    expect((await h.request("/v1/auth/google", { token, body: { code: "x", codeVerifier: "short" } })).status).toBe(400);
  });
});

describe("crash reports (KAR-110)", () => {
  const INSTALL = "3f2c1b9e-5a6d-4e8f-9a0b-1c2d3e4f5a6b";
  const report = (extra: Record<string, unknown> = {}) => ({
    schema: 1, kind: "diagnostic", install: INSTALL,
    app: { bundle: "com.karanvirkang.jarvis", version: "0.1.6", build: "7" },
    os: "Version 26.1 (Build 25B78)", arch: "arm64", sentAt: "2026-11-20T12:00:00Z",
    payload: { crashDiagnostics: [{ diagnosticMetaData: { signal: 11 } }], aKeyAppleAddsLater: { opaque: true } },
    ...extra,
  });
  const send = (h: ReturnType<typeof harness>, token: string | undefined, value: unknown, headers: Record<string, string> = {}) =>
    h.request("/v1/crash-reports", { token, body: typeof value === "string" ? value : JSON.stringify(value), headers });

  it("stores a report exactly as sent, under its version and day, and keeps nothing else about the request", async () => {
    const h = harness();
    const { token } = await h.register();
    const sent = JSON.stringify(report());
    const response = await send(h, token, sent);
    expect(response.status).toBe(202);
    expect(await body(response)).toEqual({ received: true });
    const [[key, stored]] = [...h.crashes];
    expect(key).toMatch(new RegExp(`^crash/0\\.1\\.6/2026-11-20/${INSTALL}-[0-9a-f-]{36}\\.json$`));
    expect(stored.body).toBe(sent);
    expect(stored.options).toEqual({ httpMetadata: { contentType: "application/json" } });
    expect(JSON.stringify(stored)).not.toContain("203.0.113.7");
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("needs a registered install", async () => {
    const h = harness();
    expect((await send(h, undefined, report())).status).toBe(401);
    expect((await send(h, "jv1_" + "A".repeat(43), report())).status).toBe(401);
    expect(h.crashes.size).toBe(0);
  });

  it("answers what the app drops with 400, 413, 415 or 422, and stores none of it", async () => {
    const h = harness();
    const { token } = await h.register();
    expect((await send(h, token, report(), { "content-type": "text/plain" })).status).toBe(415);
    expect((await send(h, token, report({ payload: { big: "x".repeat(512 * 1024) } }))).status).toBe(413);
    expect((await send(h, token, "{not json")).status).toBe(400);
    for (const bad of [
      { schema: 2 }, { install: "not-a-uuid" }, { install: INSTALL.toUpperCase() }, { kind: 7 }, { payload: null },
      { app: { bundle: "com.example.other", version: "0.1.6" } }, { app: { bundle: "com.karanvirkang.jarvis", version: "../0.1.6" } },
    ]) {
      const response = await send(h, token, report(bad));
      expect(response.status).toBe(422);
      expect((await body(response)).error.code).toBe("invalid_report");
    }
    expect(h.crashes.size).toBe(0);
  });

  it("takes about 20 a day per install, then asks the app to retry tomorrow", async () => {
    const h = harness();
    const { token } = await h.register();
    const other = await h.register();
    for (let i = 0; i < 20; i++) expect((await send(h, token, report())).status).toBe(202);
    const limited = await send(h, token, report());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("43200");
    expect((await send(h, other.token, report())).status).toBe(202);
    h.advance(12 * 3_600_000);
    expect((await send(h, token, report())).status).toBe(202);
    expect(h.crashes.size).toBe(22);
  });

  it("asks the app to retry while the bucket isn't bound or the service is paused", async () => {
    const unbound = harness({}, { crashStore: false });
    const { token } = await unbound.register();
    const response = await send(unbound, token, report());
    expect(response.status).toBe(503);
    expect((await body(response)).error.code).toBe("crash_reports_unavailable");
    const paused = harness({ PAUSED: "1" });
    expect((await send(paused, "jv1_" + "A".repeat(43), report())).status).toBe(503);
  });
});


describe("backend hardening (KAR-107)", () => {
  const spent = async (h: ReturnType<typeof harness>) => body(await h.admin("/admin/usage", "GET"));

  it("leaves metered Live out of the install's daily cap but not the global one", async () => {
    const h = harness({ LIVE_METERING: "1", INSTALL_DAILY_CENTS: "10", GLOBAL_DAILY_CENTS: "1000" });
    const { installID, token } = await h.signedIn();
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 1_200, cents: 100, now: h.now() });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    const usage = await spent(h);
    expect(usage.globalCents).toBeCloseTo(110.5, 6);
    expect(usage.top).toEqual([{ installID: `live:${installID}`, cents: 110 }, { installID, cents: 0.5 }]);
    for (let i = 0; i < 19; i++) await h.request("/v1/jev", { token, body: jev });
    const over = await h.request("/v1/jev", { token, body: jev });
    expect((await body(over)).error.code).toBe("daily_limit");
  });

  it("still counts Live toward the install's cap with metering off", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10", LIVE_SESSION_CENTS: "8" });
    const { token } = await h.signedIn();
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    expect((await body(await h.request("/v1/live/sessions", { token, body: live }))).error.code).toBe("daily_limit");
  });

  it("caps a metered session once the day's global spend reaches GLOBAL_DAILY_CENTS", async () => {
    const h = harness({ LIVE_METERING: "1", GLOBAL_DAILY_CENTS: "100" });
    const { installID } = await h.register();
    const report = (cents: number) => h.local.addLiveUsage({
      installID, sessionID: "live_a", weightedSeconds: cents * 12, cents, now: h.now(), globalDailyCents: 100,
    });
    expect(report(99).capped).toBe(false);
    expect(report(100).capped).toBe(true);
    h.advance(86_400_000);
    expect(report(101).capped).toBe(false);
  });

  it("caps an anonymous metered session at ANONYMOUS_DAILY_CENTS and a member's at the global cap", async () => {
    const h = harness({ LIVE_METERING: "1", GLOBAL_DAILY_CENTS: "100", ANONYMOUS_DAILY_CENTS: "60" });
    const stranger = await h.tierless();
    const owner = await h.register();
    h.local.setTier({ installID: owner.installID, tier: "developer" });
    const report = (installID: string, sessionID: string, cents: number) => h.local.addLiveUsage({
      installID, sessionID, weightedSeconds: cents * 12, cents, now: h.now(), globalDailyCents: 100, anonymousDailyCents: 60,
    });
    expect(report(stranger.installID, "live_a", 59).capped).toBe(false);
    expect(report(stranger.installID, "live_a", 60).capped).toBe(true);
    expect((await body(await h.request("/v1/jev", { token: stranger.token, body: jev }))).error.code).toBe("not_admitted");
    expect(report(owner.installID, "live_b", 39).capped).toBe(false);
    expect((await h.request("/v1/jev", { token: owner.token, body: jev })).status).toBe(200);
    expect(report(owner.installID, "live_b", 40).capped).toBe(true);
    expect((await spent(h)).anonymousCents).toBe(60);
  });

  it("splits usage reported across a month's end between the two months by time", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.register();
    const startedAt = Date.UTC(2026, 10, 30, 23, 59, 0);
    h.setClock(Date.UTC(2026, 11, 1, 0, 1, 0));
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 120, cents: 10, now: h.now(), startedAt });
    h.advance(60_000);
    await h.local.addLiveUsage({ installID, sessionID: "live_a", weightedSeconds: 180, cents: 15, now: h.now() });
    const months = h.db.prepare("SELECT period, seconds FROM live_usage ORDER BY period").all();
    expect(months).toEqual([{ period: "2026-11", seconds: 60 }, { period: "2026-12", seconds: 120 }]);
    expect((await body(await h.request("/v1/usage", { method: "GET", token }))).liveSeconds).toBe(120);
  });

  it("limits requests per signed-in account across its Macs", async () => {
    const h = harness({ JEV_PER_MINUTE: "2" });
    const a = await h.register();
    const b = await h.register();
    for (const { installID } of [a, b]) {
      await h.local.linkAccount({ installID, accountID: "google:1", email: "owner@example.com", now: h.now() });
    }
    h.local.setAccountTier({ email: "owner@example.com", tier: "jarvis" });
    expect((await h.request("/v1/jev", { token: a.token, body: jev })).status).toBe(200);
    expect((await h.request("/v1/jev", { token: b.token, body: jev })).status).toBe(200);
    const third = await h.request("/v1/jev", { token: b.token, body: jev });
    expect(third.status).toBe(429);
    expect((await body(third)).error.code).toBe("rate_limited");
    const solo = await h.signedIn();
    expect((await h.request("/v1/jev", { token: solo.token, body: jev })).status).toBe(200);
    h.advance(60_000);
    expect((await h.request("/v1/jev", { token: a.token, body: jev })).status).toBe(200);
  });

  it("limits /v1 requests per network, but never the Stripe webhook", async () => {
    const h = harness({}, { ipLimit: 2 });
    h.setIP("2001:db8:1:2::1");
    await h.signedIn();
    h.setIP("2001:db8:1:2::9");
    const { token } = await h.signedIn();
    const limited = await h.request("/v1/jev", { token, body: jev });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await body(limited)).error.code).toBe("rate_limited");
    expect((await h.request("/v1/stripe/webhook", { body: "{}" })).status).toBe(503);
    expect((await h.request("/health", { method: "GET" })).status).toBe(200);
    h.setIP("198.51.100.4");
    expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
  });

  it("raises the cap alert on the first call the cap refuses, even short of the cap", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100", INSTALL_DAILY_CENTS: "1000" });
    const { installID, token } = await h.signedIn();
    const due = () => h.local.dueAlerts({ now: h.now(), globalDailyCents: 100, warnFraction: 0.8 }).map((alert) => alert.kind);
    h.local.charge({ installID, cents: 97, now: h.now() });
    expect(due()).toEqual(["global_warning"]);
    const refused = await h.request("/v1/responses", { token, body: terra });
    expect((await body(refused)).error.code).toBe("service_daily_limit");
    expect(due()).toEqual(["global_cap"]);
    expect((await h.request("/v1/responses", { token, body: terra })).status).toBe(503);
    expect(due()).toEqual([]);
    h.advance(86_400_000);
    expect(due()).toEqual([]);
  });

  it("raises each operator alert once per UTC day", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100" });
    const due = () => h.local.dueAlerts({ now: h.now(), globalDailyCents: 100, warnFraction: 0.8 }).map((alert) => alert.kind);
    expect(due()).toEqual([]);
    h.local.charge({ installID: "i", cents: 80, now: h.now() });
    expect(due()).toEqual(["global_warning"]);
    expect(due()).toEqual([]);
    h.local.charge({ installID: "i", cents: 20, now: h.now() });
    h.local.noteWebhookFailure(h.now());
    expect(h.local.dueAlerts({ now: h.now(), globalDailyCents: 100, warnFraction: 0.8 })).toEqual([
      { kind: "global_cap", day: "2026-11-20", globalCents: 100, globalDailyCents: 100, webhookFailures: 1 },
      { kind: "webhook_failures", day: "2026-11-20", globalCents: 100, globalDailyCents: 100, webhookFailures: 1 },
    ]);
    expect(due()).toEqual([]);
    h.advance(86_400_000);
    expect(due()).toEqual([]);
  });

  it("warns once a month near the owner's cap, once more at it, and never without one", async () => {
    const h = harness();
    const install = await h.register();
    h.local.setTier({ installID: install.installID, tier: "developer" });
    const due = (ownerMonthlyCents?: number) => h.local.dueAlerts({ now: h.now(), globalDailyCents: 100_000, warnFraction: 0.8, ownerMonthlyCents })
      .map(({ kind, owner }) => [kind, owner]);
    h.local.charge({ installID: install.installID, cents: 80, now: h.now() });
    expect(due()).toEqual([]);
    expect(due(100)).toEqual([["owner_warning", { cents: 80, monthlyCents: 100 }]]);
    h.advance(86_400_000);
    expect(due(100)).toEqual([]);
    h.local.charge({ installID: install.installID, cents: 20, now: h.now() });
    expect(due(100)).toEqual([["owner_cap", { cents: 100, monthlyCents: 100 }]]);
    expect(due(100)).toEqual([]);
    expect(due(200)).toEqual([]);
    h.local.charge({ installID: install.installID, cents: 60, now: h.now() });
    expect(due(200), "a raised cap warns again").toEqual([["owner_warning", { cents: 160, monthlyCents: 200 }]]);
    h.setClock(Date.UTC(2026, 11, 2));
    expect(due(100)).toEqual([]);
  });
});

describe("Live session holds and concurrency (C-03)", () => {
  const spent = async (h: ReturnType<typeof harness>) => (await body(await h.admin("/admin/usage", "GET"))).globalCents;
  const open = (h: ReturnType<typeof harness>) =>
    h.db.prepare("SELECT install_id, session_id, cents FROM live_open ORDER BY opened_at, rowid").all();
  const created = (id: string) => Response.json({ session: { id }, transport: { type: "webrtc", sdp: "v=0 answer" } }, { status: 201 });
  const numbered = (h: ReturnType<typeof harness>) => {
    let next = 0;
    h.setReply(() => created(`live_${++next}`));
  };

  it("waits for durable meter enrollment before exposing the SDP", async () => {
    let started!: () => void;
    const enrollmentStarted = new Promise<void>((resolve) => { started = resolve; });
    let enrolled!: () => void;
    const durable = new Promise<void>((resolve) => { enrolled = resolve; });
    const h = harness({ LIVE_METERING: "1" }, { startMeter: async () => { started(); await durable; } });
    const { token } = await h.signedIn();
    let exposed = false;
    const result = Promise.resolve(h.request("/v1/live/sessions", { token, body: live })).then((response) => {
      exposed = true;
      return response;
    });
    await enrollmentStarted;
    expect(exposed).toBe(false);
    expect(open(h)).toHaveLength(1);
    enrolled();
    expect((await result).status).toBe(201);
  });

  it("never exposes the SDP if enrollment is unavailable and keeps the unconfirmed session identifiable", async () => {
    const startMeter = vi.fn().mockRejectedValue(new Error("meter unavailable"));
    const h = harness({ LIVE_METERING: "1" }, { startMeter });
    const { installID, token } = await h.signedIn();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await h.request("/v1/live/sessions", { token, body: live });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("v=0 answer");
      expect(startMeter).toHaveBeenCalledTimes(3);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("live_meter_enrollment_unresolved"));
      expect(open(h)).toEqual([{ install_id: installID, session_id: "live_fixture", cents: 10 }]);
    } finally {
      warning.mockRestore();
    }
  });

  it("holds each open metered session's reserve, so spend plus open holds stops admission at GLOBAL_DAILY_CENTS", async () => {
    const h = harness({ LIVE_METERING: "1", LIVE_SESSIONS_GLOBAL: "1000" });
    numbered(h);
    const hold = 10;
    let opened = 0;
    let refused: Response | undefined;
    for (let i = 0; i < 30 && !refused; i++) {
      h.setIP(`198.51.100.${i}`);
      const { token } = await h.signedIn();
      for (let j = 0; j < 2 && !refused; j++) {
        const response = await h.request("/v1/live/sessions", { token, body: live });
        if (response.status === 201) opened += 1;
        else refused = response;
      }
    }
    expect(opened).toBe(h.config.limits.globalDailyCents / hold);
    expect(refused?.status).toBe(503);
    expect((await body(refused!)).error.code).toBe("service_daily_limit");
    expect(h.calls).toHaveLength(opened);
    expect(await spent(h)).toBe(500);
    expect(h.db.prepare("SELECT COUNT(*) AS sessions, SUM(cents) AS cents FROM live_open").get())
      .toEqual({ sessions: 50, cents: 500 });
  });

  it("caps concurrent metered sessions per install and in all, until one ends or a day passes", async () => {
    const h = harness({ LIVE_METERING: "1", LIVE_SESSIONS_GLOBAL: "3" });
    numbered(h);
    const a = await h.signedIn();
    const b = await h.signedIn();
    const create = (token: string) => h.request("/v1/live/sessions", { token, body: live });
    expect((await create(a.token)).status).toBe(201);
    expect((await create(a.token)).status).toBe(201);
    const perInstall = await create(a.token);
    expect(perInstall.status).toBe(429);
    expect((await body(perInstall)).error.code).toBe("live_sessions_limited");
    expect((await create(b.token)).status).toBe(201);
    const global = await create(b.token);
    expect(global.status).toBe(503);
    expect((await body(global)).error.code).toBe("service_busy");
    expect(h.calls).toHaveLength(3);
    expect(await spent(h)).toBe(30);
    await h.local.endLiveSession({ sessionID: "live_1" });
    expect(await spent(h)).toBe(20);
    expect(open(h)).toHaveLength(2);
    expect((await create(a.token)).status).toBe(201);
    expect((await create(b.token)).status).toBe(503);
    h.advance(86_400_000);
    expect((await create(b.token)).status).toBe(201);
    expect(open(h)).toEqual([{ install_id: b.installID, session_id: "live_5", cents: 10 }]);
    expect(h.db.prepare("SELECT cents FROM spend WHERE scope = 'global' ORDER BY day").all()).toEqual([{ cents: 0 }, { cents: 10 }]);
    const unresolved = () => h.db.prepare("SELECT session_id FROM unresolved_live ORDER BY session_id").all();
    expect(unresolved()).toEqual([{ session_id: "live_2" }, { session_id: "live_3" }, { session_id: "live_4" }]);
    h.local.endLiveSession({ sessionID: "live_2" });
    expect(unresolved()).toEqual([{ session_id: "live_3" }, { session_id: "live_4" }]);
  });

  it("releases a session's hold at its first usage report, once, on the day it was booked", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.signedIn();
    h.setClock(Date.UTC(2026, 10, 20, 23, 59, 30));
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    expect(await spent(h)).toBe(10);
    const report = (weightedSeconds: number, cents: number) =>
      h.local.addLiveUsage({ installID, sessionID: "live_fixture", weightedSeconds, cents, now: h.now() });
    const days = () => h.db.prepare("SELECT day, cents FROM spend WHERE scope = 'global' ORDER BY day").all();
    h.advance(60_000);
    report(60, 5);
    expect(days()).toEqual([{ day: "2026-11-20", cents: 0 }, { day: "2026-11-21", cents: 5 }]);
    report(60, 5);
    report(90, 7.5);
    expect(days()).toEqual([{ day: "2026-11-20", cents: 0 }, { day: "2026-11-21", cents: 7.5 }]);
    expect(open(h)).toEqual([{ install_id: installID, session_id: "live_fixture", cents: 0 }]);
    h.local.endLiveSession({ sessionID: "live_fixture" });
    expect(open(h)).toEqual([]);
    expect(await spent(h)).toBe(7.5);
  });

  it("doesn't move the Live month-split anchor when replaying the same totals", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID } = await h.signedIn();
    const before = Date.UTC(2026, 10, 30, 23, 59, 50);
    const report = (now: number, seconds: number) => h.local.addLiveUsage({
      installID, sessionID: "live_replay", weightedSeconds: seconds, cents: seconds / 12, now,
    });
    report(before, 20);
    report(before + 15_000, 20);
    expect(h.db.prepare("SELECT updated_at FROM live_sessions").get()).toEqual({ updated_at: before });
    report(before + 20_000, 40);
    expect(h.db.prepare("SELECT period, seconds FROM live_usage ORDER BY period").all()).toEqual([
      { period: "2026-11", seconds: 30 }, { period: "2026-12", seconds: 10 },
    ]);
  });

  it.each(["usage", "close", "failed open"] as const)("settles a Live hold in its original trial scope on %s", async (reason) => {
    const h = harness({ LIVE_METERING: "1", MEMBER_PLAN_LIVE_MINUTES: JSON.stringify({ trial: 1, pro: 700 }) });
    const { installID, token } = await h.register();
    h.local.setTier({ installID, tier: "member", plan: "trial", account: "acct_origin", trial: { now: h.now() } });
    const move = () => h.local.setTier({ installID, tier: "member", plan: "pro", account: "acct_destination" });
    h.setReply(() => {
      if (reason !== "failed open") return created("live_fixture");
      move();
      return new Response("down", { status: 500 });
    });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(reason === "failed open" ? 502 : 201);
    move();
    const sql: Sql = { all: (query, ...params) => h.db.prepare(query).all(...params) as any };
    const ledger = new Ledger(sql, h.config.metering);
    if (reason === "usage") {
      const report = { installID, sessionID: "live_fixture", weightedSeconds: 60, cents: 5, now: h.now() };
      expect(ledger.addLiveUsage(report)).toEqual({ used: 60, limit: 60, capped: true });
      expect(ledger.addLiveUsage(report)).toEqual({ used: 60, limit: 60, capped: true });
    }
    ledger.endLiveSession({ sessionID: "live_fixture" });
    expect(open(h)).toEqual([]);
    const cents = reason === "usage" ? 5 : 0;
    const spend = h.db.prepare("SELECT scope, cents FROM spend").all();
    expect(spend).toHaveLength(3);
    expect(spend).toEqual(expect.arrayContaining([
      { scope: "global", cents }, { scope: "live:brain:acct_origin", cents }, { scope: `live:${installID}`, cents },
    ]));
    expect(ledger.liveStatus(installID, h.now())).toMatchObject({ liveSeconds: 0, capped: false });
  });

  it("refreshes the original holder's Live limits on upgrade and downgrade, even after relink", async () => {
    const h = harness({ LIVE_METERING: "1", MEMBER_PLAN_LIVE_MINUTES: JSON.stringify({ trial: 1, standard: 200 }) });
    const { installID, token } = await h.register();
    const trialEnds = h.now() + 60_000;
    h.local.setTier({ installID, tier: "member", plan: "trial", account: "original", trial: { now: h.now(), endsAt: trialEnds } });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    const report = (seconds: number) => h.local.addLiveUsage({
      installID, sessionID: "live_fixture", weightedSeconds: seconds, cents: seconds / 12, now: h.now(),
    });
    h.local.setTier({ installID, tier: "member", plan: "standard", account: "original" });
    h.setClock(trialEnds + 1);
    expect(report(60)).toEqual({ used: 60, limit: 12_000, capped: false });
    h.local.setRevoked({ installID, revoked: true, now: h.now() });
    expect(report(60)).toMatchObject({ capped: true });
    h.local.setRevoked({ installID, revoked: false, now: h.now() });
    const { installID: originalDevice } = await h.register();
    h.local.setTier({ installID, tier: "member", plan: "pro", account: "destination" });
    h.local.setTier({ installID: originalDevice, tier: "none", account: "original" });
    expect(report(72)).toEqual({ used: 72, limit: 0, capped: true });
    expect(h.local.liveStatus(installID, h.now())).toMatchObject({ liveSeconds: 0, capped: false });
    expect(h.db.prepare("SELECT scope, cents FROM spend WHERE scope LIKE 'live:brain:%'").all())
      .toEqual([{ scope: "live:brain:original", cents: 6 }]);
  });

  it("does not infer the account for an old Live hold or credit the destination after relink", async () => {
    const h = harness({ LIVE_METERING: "1" });
    const { installID, token } = await h.register();
    h.local.setTier({ installID, tier: "member", plan: "standard", account: "original" });
    expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
    h.db.exec("ALTER TABLE live_open DROP COLUMN budget");
    h.local.setTier({ installID, tier: "member", plan: "standard", account: "destination" });
    const sql: Sql = { all: (query, ...params) => h.db.prepare(query).all(...params) as any };
    const ledger = new Ledger(sql, h.config.metering);
    expect(ledger.addLiveUsage({
      installID, sessionID: "live_fixture", weightedSeconds: 60, cents: 5, now: h.now(), legacy: true,
    })).toMatchObject({ capped: true });
    ledger.endLiveSession({ sessionID: "live_fixture" });
    expect(h.db.prepare("SELECT scope, cents FROM spend WHERE scope LIKE 'live:brain:%'").all())
      .toEqual([{ scope: "live:brain:original", cents: 10 }]);
    expect(ledger.liveStatus(installID, h.now()).liveSeconds).toBe(0);
    expect(ledger.usage(h.now()).globalCents).toBe(5);
    expect(open(h)).toEqual([]);
  });

  it("refunds a metered session that fails to open and frees its slot", async () => {
    const h = harness({ LIVE_METERING: "1", LIVE_SESSIONS_PER_INSTALL: "1" });
    const { token } = await h.signedIn();
    const create = (extra: Record<string, unknown> = {}) => h.request("/v1/live/sessions", { token, body: { ...live, ...extra } });
    h.setReply(() => new Response("down", { status: 500 }));
    expect((await create()).status).toBe(502);
    h.setReply(() => Response.json({ error: { message: "Bad offer." } }, { status: 400 }));
    expect((await create()).status).toBe(400);
    h.setReply(() => Response.json({ session: {} }, { status: 201 }));
    expect((await create()).status).toBe(502);
    expect((await create({ voice: "nobody" })).status).toBe(400);
    expect(await spent(h)).toBe(0);
    expect(open(h)).toEqual([]);
    h.setReply(() => created("live_ok"));
    expect((await create()).status).toBe(201);
    expect(open(h)).toHaveLength(1);
    expect(await spent(h)).toBe(10);
  });
});

describe("brain admin interface (KAR-213)", () => {
  const adminOf = (h: ReturnType<typeof harness>) => {
    const lines: string[] = [];
    const admin = createInstallAdmin({ ledger: h.ledger, tiers: h.config.metering.tiers, now: h.now, log: (line) => lines.push(line) });
    return { admin, lines };
  };

  it("names an install by its token or its token's hash, idempotently, and logs only the install id", async () => {
    const h = harness();
    const { admin, lines } = adminOf(h);
    const a = await h.register();
    const b = await h.register();
    expect(await admin.getInstall(a.token)).toEqual({ ok: true, installID: a.installID, tier: null, plan: null, revoked: false });
    expect(await admin.setTier(a.token, "member")).toEqual({ ok: true, installID: a.installID, tier: "member", plan: null, revoked: false });
    const byHash = { tokenHash: hashed(b.token) };
    expect(await admin.setTier(byHash, "developer")).toEqual({ ok: true, installID: b.installID, tier: "developer", plan: null, revoked: false });
    expect(await admin.setTier(byHash, "developer")).toEqual({ ok: true, installID: b.installID, tier: "developer", plan: null, revoked: false });
    expect(await admin.getInstall(byHash)).toEqual({ ok: true, installID: b.installID, tier: "developer", plan: null, revoked: false });
    expect(lines).toHaveLength(2);
    for (const missing of ["jv1_unknown", "", { tokenHash: hashed("jv1_unknown") }, { tokenHash: hashed(a.token).toUpperCase() },
      { tokenHash: "abc" }, undefined, 42]) {
      expect(await admin.getInstall(missing as never)).toEqual({ ok: false, error: "unknown_install" });
      expect(await admin.revoke(missing as never)).toEqual({ ok: false, error: "unknown_install" });
    }
    for (const tier of ["jarvis", "owner", "pro", ""]) {
      expect(await admin.setTier(a.token, tier as InstallTier)).toEqual({ ok: false, error: "unknown_tier" });
    }
    expect((await admin.getInstall(a.token) as { tier: string }).tier).toBe("member");
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ event: "install_admin", action: "set_tier" });
      for (const secret of [a.token, b.token, hashed(a.token), hashed(b.token)]) expect(line).not.toContain(secret);
    }
  });

  it("keeps a member or developer install working after DEFAULT_TIER becomes none", async () => {
    const h = harness({ DEFAULT_TIER: "none", LIVE_METERING: "1" });
    const { admin } = adminOf(h);
    const stranger = await h.register();
    const member = await h.register();
    const owner = await h.register();
    await admin.setTier(member.token, "member");
    await admin.setTier(owner.token, "developer");
    const free = await h.tierless();
    const usage = async (token: string) => body(await h.request("/v1/usage", { method: "GET", token }));
    for (const { token } of [stranger, free]) expect(await usage(token)).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
    expect(await usage(member.token)).toMatchObject({ tier: "member", liveSecondsLimit: 200 * 60 });
    expect(await usage(owner.token)).toMatchObject({ tier: "developer", liveSecondsLimit: null });
    const signIn = await h.request("/v1/live/sessions", { token: stranger.token, body: live });
    expect(signIn.status).toBe(401);
    expect((await body(signIn)).error.code).toBe("sign_in_required");
    const refused = await h.request("/v1/live/sessions", { token: free.token, body: live });
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("not_admitted");
    for (const { token } of [member, owner]) {
      expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
      expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    }
    await admin.setTier(member.token, "none");
    expect(await usage(member.token)).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
    for (const path of ["/v1/jev", "/v1/live/sessions"]) {
      const gone = await h.request(path, { token: member.token, body: path === "/v1/jev" ? jev : live });
      expect(gone.status).toBe(401);
      expect((await body(gone)).error.code).toBe("sign_in_required");
    }
  });

  it("turns a revoked install away on every route, and setTier never restores it", async () => {
    const h = harness();
    const { admin, lines } = adminOf(h);
    const install = await h.register();
    await admin.setTier(install.token, "member");
    expect(await admin.revoke(install.token)).toEqual({ ok: true, installID: install.installID, tier: "member", plan: null, revoked: true });
    expect(await admin.revoke({ tokenHash: hashed(install.token) }))
      .toEqual({ ok: true, installID: install.installID, tier: "member", plan: null, revoked: true });
    expect(await admin.setTier(install.token, "developer"))
      .toEqual({ ok: true, installID: install.installID, tier: "developer", plan: null, revoked: true });
    for (const [path, init] of [
      ["/v1/jev", { body: jev }], ["/v1/responses", { body: terra }], ["/v1/live/sessions", { body: live }], ["/v1/usage", { method: "GET" }],
    ] as const) {
      const refused = await h.request(path, { ...init, token: install.token });
      expect(refused.status).toBe(403);
      expect((await body(refused)).error.code).toBe("revoked");
    }
    expect(h.calls).toHaveLength(0);
    expect(lines.map((line) => JSON.parse(line).action)).toEqual(["set_tier", "revoke", "set_tier"]);
  });

  it("keeps anonymous spend from draining what member and developer installs draw on", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100", ANONYMOUS_DAILY_CENTS: "40", JEV_CALL_CENTS: "20" });
    const { admin } = adminOf(h);
    for (let i = 0; i < 3; i++) {
      const stranger = await h.request("/v1/jev", { token: (await h.tierless()).token, body: jev });
      expect(stranger.status).toBe(403);
      expect((await body(stranger)).error.code).toBe("not_admitted");
    }
    const member = await h.register();
    const owner = await h.register();
    await admin.setTier(member.token, "member");
    await admin.setTier({ tokenHash: hashed(owner.token) }, "developer");
    for (const { token } of [member, owner, member]) expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    expect(await body(await h.admin("/admin/usage", "GET"))).toMatchObject({ globalCents: 60, anonymousCents: 0 });
  });

  it("caps a member install at its daily and monthly spend, and leaves developer to the global cap alone", async () => {
    const h = harness({
      GLOBAL_DAILY_CENTS: "1000", INSTALL_DAILY_CENTS: "100", MEMBER_DAILY_CENTS: "300", MEMBER_MONTHLY_CENTS: "500", JEV_CALL_CENTS: "100",
    });
    const { admin } = adminOf(h);
    const stranger = await h.signedIn();
    const member = await h.register();
    const owner = await h.register();
    await admin.setTier(member.token, "member");
    await admin.setTier(owner.token, "developer");
    const jevCall = async (token: string) => {
      const response = await h.request("/v1/jev", { token, body: jev });
      return response.status === 200 ? 200 : (await body(response)).error.code;
    };
    expect(await jevCall(stranger.token)).toBe(200);
    expect(await jevCall(stranger.token)).toBe("daily_limit");
    for (let i = 0; i < 3; i++) expect(await jevCall(member.token)).toBe(200);
    expect(await jevCall(member.token)).toBe("daily_limit");
    for (let i = 0; i < 6; i++) expect(await jevCall(owner.token)).toBe(200);
    expect(await jevCall(owner.token)).toBe("service_daily_limit");
    h.setClock(Date.UTC(2026, 10, 21, 12, 0, 0));
    expect(await jevCall(member.token)).toBe(200);
    expect(await jevCall(member.token)).toBe(200);
    const monthly = await h.request("/v1/jev", { token: member.token, body: jev });
    expect(monthly.status).toBe(429);
    expect((await body(monthly)).error.code).toBe("monthly_limit");
    expect(monthly.headers.get("retry-after")).toBe(String(9 * 86_400 + 12 * 3_600));
    h.setClock(Date.UTC(2026, 11, 1, 0, 0, 0));
    expect(await jevCall(member.token)).toBe(200);
  });

  it("caps the month of the owner's home, removed devices and voice included, only once it is set, and leaves members alone", async () => {
    const vars = { GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100", MEMBER_DAILY_CENTS: "10000", MEMBER_MONTHLY_CENTS: "10000" };
    const h = harness(vars);
    const { admin } = adminOf(h);
    const [mac, pc, member] = [await h.register(), await h.register(), await h.register()];
    await admin.setTier(mac.token, "developer");
    await admin.setTier(pc.token, "developer");
    await admin.setTier(member.token, "member");
    const jevCall = async (token: string) => {
      const response = await h.request("/v1/jev", { token, body: jev });
      return response.status === 200 ? 200 : (await body(response)).error.code;
    };
    const months = async () => (await body(await h.admin("/admin/usage", "GET"))).ownerMonths;
    for (let i = 0; i < 5; i++) expect(await jevCall(mac.token)).toBe(200);
    expect(await jevCall(member.token)).toBe(200);
    const report = (cents: number) => h.local.addLiveUsage({ installID: pc.installID, sessionID: "live_pc", weightedSeconds: 60, cents, now: h.now() });
    expect(report(100)).toMatchObject({ capped: false });
    expect(await months()).toEqual([{ month: "2026-11", cents: 600 }]);

    h.config.limits.owner = { monthlyCents: 800 };
    expect(await jevCall(pc.token)).toBe(200);
    await admin.setTier(pc.token, "none");
    expect(await months(), "a removed device's spending stays").toEqual([{ month: "2026-11", cents: 700 }]);
    await admin.setTier(pc.token, "developer");
    expect(await jevCall(mac.token)).toBe(200);
    for (const { token } of [mac, pc]) expect(await jevCall(token)).toBe("owner_monthly_limit");
    expect((await h.request("/v1/live/sessions", { token: mac.token, body: live })).status).toBe(429);
    expect(report(150), "a voice call that is on goes on").toMatchObject({ capped: false });
    expect(await jevCall(member.token)).toBe(200);
    const refused = await h.request("/v1/jev", { token: mac.token, body: jev });
    expect([refused.status, Number(refused.headers.get("retry-after"))]).toEqual([429, (Date.UTC(2026, 11, 1) - h.now()) / 1000]);

    h.setClock(Date.UTC(2026, 11, 1));
    expect(await jevCall(mac.token)).toBe(200);
    expect(await months()).toEqual([{ month: "2026-12", cents: 100 }, { month: "2026-11", cents: 850 }]);
    expect(harness(vars).config.limits.owner).toEqual({});
  });

  it("lets work the owner began under his cap finish past it for a day, and gives that to no other work, route or person", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100000", OWNER_MONTHLY_CENTS: "100", MEMBER_MONTHLY_CENTS: "100" });
    const { admin } = adminOf(h);
    const [owner, member] = [await h.register(), await h.register()];
    await admin.setTier(owner.token, "developer");
    await admin.setTier(member.token, "member");
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 0, output_tokens: 80_000 } }));
    const ask = async (token: string, work?: string) => {
      const reply = await h.request("/v1/responses", { token, body: terra, headers: work ? { "x-remy-work": work } : {} });
      return [reply.status === 200 ? 200 : (await body(reply)).error.code, reply.headers.get("x-remy-month-percent"), reply.headers.get("x-remy-month-limit")];
    };
    expect(await ask(owner.token, "w1")).toEqual([200, "0", "100"]);
    expect(await ask(owner.token, "w2")).toEqual([200, "40", "100"]);
    expect(await ask(owner.token)).toEqual([200, "80", "100"]);
    for (const work of [undefined, "w3", "w3"]) expect(await ask(owner.token, work)).toEqual(["owner_monthly_limit", "120", "100"]);
    expect(await ask(owner.token, "w1")).toEqual([200, "120", "100"]);
    for (const [path, request] of [["/v1/jev", jev], ["/v1/live/sessions", live]] as const) {
      expect((await body(await h.request(path, { token: owner.token, body: request, headers: { "x-remy-work": "w1" } }))).error.code).toBe("owner_monthly_limit");
    }
    for (let i = 0; i < 3; i++) await ask(member.token, "m1");
    expect(await ask(member.token, "m1")).toEqual(["monthly_limit", null, null]);
    h.advance(86_400_000);
    expect((await ask(owner.token, "w1"))[0]).toBe("owner_monthly_limit");
  });

  it("finishes the work the owner had under way when his cap was set", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100000" });
    const { token } = await h.register();
    await adminOf(h).admin.setTier(token, "developer");
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 0, output_tokens: 80_000 } }));
    const ask = async (work: string) => (await h.request("/v1/responses", { token, body: terra, headers: { "x-remy-work": work } })).status;
    expect(await ask("w1")).toBe(200);
    h.config.limits.owner = { monthlyCents: 40 };
    expect([await ask("w1"), await ask("w2")]).toEqual([200, 429]);
  });

  it("knows what the owner's home spent before this and while it was rolled back, and leaves out a device a member has now", async () => {
    const h = harness({ GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100", MEMBER_DAILY_CENTS: "10000", MEMBER_MONTHLY_CENTS: "10000" });
    const { admin } = adminOf(h);
    const [owner, old, member, removed] = [await h.register(), await h.register(), await h.register(), await h.register()];
    for (const { token } of [owner, old, removed]) await admin.setTier(token, "developer");
    await admin.setTier(member.token, "member");
    for (const { installID } of [old, member]) h.db.prepare("INSERT INTO install_devices (install_id, device) VALUES (?, 'shared')").run(installID);
    for (const { token } of [owner, old, member, removed]) expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    for (const { installID } of [old, removed]) h.local.setRevoked({ installID, revoked: true, now: h.now() });
    h.local.addLiveUsage({ installID: owner.installID, sessionID: "live_a", weightedSeconds: 60, cents: 50, now: h.now() });
    h.db.exec("DROP TABLE owner_days");
    const sql = { all: (query: string, ...params: any[]) => h.db.prepare(query).all(...params) as any[] };
    const restart = () => new Ledger(sql, h.config.metering);
    for (let i = 0; i < 2; i++) expect(restart().usage(h.now()).ownerMonths).toEqual([{ month: "2026-11", cents: 250 }]);
    const reserved = { tokenHash: hashed(owner.token), route: "responses" as const, limits: h.config.limits, now: h.now(), reserveCents: 90, inFlight: "r1", reservationID: "r1" };
    expect(restart().admit(reserved)).toMatchObject({ owner: true });
    h.db.exec("DROP TABLE owner_days");
    restart().settle({ reservationID: "r1", spentCents: 0 });
    expect(restart().usage(h.now()).ownerMonths, "a refund never leaves less than was spent").toEqual([{ month: "2026-11", cents: 250 }]);
  });

  it("takes the limits of a Worker from before the owner had any", async () => {
    const h = harness();
    const owner = await h.register();
    h.local.setTier({ installID: owner.installID, tier: "developer" });
    const { owner: _none, ...limits } = h.config.limits;
    expect(h.local.admit({ tokenHash: hashed(owner.token), route: "responses", reserveCents: 5, limits, now: h.now(), inFlight: "r1" })).toMatchObject({ installID: owner.installID });
  });

  it("gives each of the owner's installs its own calls a minute, though they share a Google account", async () => {
    const run = async (vars: Record<string, string>) => {
      const h = harness({ RESPONSES_PER_MINUTE: "2", GLOBAL_DAILY_CENTS: "100000", ...vars });
      const installs = [await h.register(), await h.register()];
      for (const { installID } of installs) h.link(installID, "google:him");
      h.local.setAccountTier({ email: "him@example.com", tier: "developer" });
      const statuses: number[] = [];
      for (const { token } of installs) for (let i = 0; i < 2; i++) statuses.push((await h.request("/v1/responses", { token, body: terra })).status);
      return statuses;
    };
    expect(await run({})).toEqual([200, 200, 429, 429]);
    expect(await run({ OWNER_RESPONSES_PER_MINUTE: "2" })).toEqual([200, 200, 200, 200]);
  });

  it("answers a signed-in account with no tier 403 not_admitted on Responses, Jev and Live, not a limit", async () => {
    const h = harness({ ANONYMOUS_DAILY_CENTS: "0", JEV_CALL_CENTS: "20" });
    const { admin } = adminOf(h);
    const free = await h.tierless();
    for (const [path, request] of [["/v1/jev", jev], ["/v1/responses", terra], ["/v1/live/sessions", live]] as const) {
      const refused = await h.request(path, { token: free.token, body: request });
      expect(refused.status, path).toBe(403);
      expect(await body(refused)).toEqual({ error: { code: "not_admitted", message: "Your Remy access is pending." } });
    }
    const member = await h.register();
    await admin.setTier(member.token, "member");
    expect((await h.request("/v1/jev", { token: member.token, body: jev })).status).toBe(200);
    expect(h.calls).toHaveLength(1);
  });

  it("gives a member install its plan's Live minutes, standard's on no plan, and refuses past them", async () => {
    const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none", MEMBER_PLAN_LIVE_MINUTES: '{"standard":2,"pro":7,"max":12}' });
    const { admin } = adminOf(h);
    for (const [plan, minutes] of [[undefined, 2], ["standard", 2], ["pro", 7], ["max", 12]] as const) {
      const install = await h.register();
      expect(await admin.setTier(install.token, "member", plan))
        .toEqual({ ok: true, installID: install.installID, tier: "member", plan: plan ?? null, revoked: false });
      const usage = async () => body(await h.request("/v1/usage", { method: "GET", token: install.token }));
      expect(await usage()).toMatchObject({ tier: "member", liveSeconds: 0, liveSecondsLimit: minutes * 60, capped: false });
      expect((await h.request("/v1/live/sessions", { token: install.token, body: live })).status).toBe(201);
      await h.local.addLiveUsage({ installID: install.installID, sessionID: `live_${install.installID}`, weightedSeconds: minutes * 60, cents: 0, now: h.now() });
      expect(await usage()).toMatchObject({ liveSeconds: minutes * 60, liveSecondsLimit: minutes * 60, capped: true });
      const refused = await h.request("/v1/live/sessions", { token: install.token, body: live });
      expect(refused.status).toBe(429);
      expect((await body(refused)).error.code).toBe("live_limit");
    }
  });

  it("keeps the default plan minutes in wrangler order, and moves a member between plans", async () => {
    const h = harness({ LIVE_METERING: "1" });
    expect(h.config.metering.memberLiveMinutes).toEqual({ standard: 200, pro: 700, max: 1_200, trial: 90 });
    const { admin, lines } = adminOf(h);
    const install = await h.register();
    const limit = async () => (await body(await h.request("/v1/usage", { method: "GET", token: install.token }))).liveSecondsLimit;
    await admin.setTier(install.token, "member", "max");
    expect(await limit()).toBe(1_200 * 60);
    expect((await admin.setTier(install.token, "member", "max") as { plan: string }).plan).toBe("max");
    await admin.setTier(install.token, "member");
    expect(await limit()).toBe(200 * 60);
    await admin.setTier(install.token, "member", "pro");
    await admin.setTier(install.token, "developer");
    expect(await admin.getInstall(install.token)).toEqual({ ok: true, installID: install.installID, tier: "developer", plan: null, revoked: false });
    expect(await limit()).toBe(null);
    expect(lines.map((line) => JSON.parse(line).plan)).toEqual(["max", undefined, "pro", undefined]);
    for (const [tier, plan] of [["developer", "pro"], ["none", "standard"], ["member", "gold"], ["member", "Pro"]] as const) {
      expect(await admin.setTier(install.token, tier as InstallTier, plan as never)).toEqual({ ok: false, error: "unknown_plan" });
    }
    for (const minutes of ["not json", '{"gold":5}', '{"pro":-1}', '{"max":null}', "[]"]) {
      expect(() => loadConfig({ OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c", MEMBER_PLAN_LIVE_MINUTES: minutes }))
        .toThrow(/MEMBER_PLAN_LIVE_MINUTES/);
    }
  });

  it("caps each member plan at its own daily and monthly spend, and a member on no plan at the no-plan caps", async () => {
    const h = harness({
      GLOBAL_DAILY_CENTS: "100000", INSTALL_DAILY_CENTS: "50", JEV_CALL_CENTS: "100", MEMBER_DAILY_CENTS: "200", MEMBER_MONTHLY_CENTS: "300",
      MEMBER_PLAN_CAPS: JSON.stringify({
        standard: { dailyCents: 300, monthlyCents: 400 }, pro: { dailyCents: 400, monthlyCents: 600 }, max: { dailyCents: 500, monthlyCents: 900 },
      }),
    });
    const { admin } = adminOf(h);
    const plans = [[undefined, 2, 3], ["standard", 3, 4], ["pro", 4, 6], ["max", 5, 9]] as const;
    const installs = await Promise.all(plans.map(async ([plan]) => {
      const install = await h.register();
      await admin.setTier(install.token, "member", plan);
      return install;
    }));
    const jevCall = async (token: string) => {
      const response = await h.request("/v1/jev", { token, body: jev });
      return response.status === 200 ? 200 : (await body(response)).error.code;
    };
    for (const [i, [, daily]] of plans.entries()) {
      for (let call = 0; call < daily; call++) expect(await jevCall(installs[i].token)).toBe(200);
      expect(await jevCall(installs[i].token)).toBe("daily_limit");
    }
    h.setClock(Date.UTC(2026, 10, 21, 12, 0, 0));
    for (const [i, [, daily, monthly]] of plans.entries()) {
      for (let call = daily; call < monthly; call++) expect(await jevCall(installs[i].token)).toBe(200);
      expect(await jevCall(installs[i].token)).toBe("monthly_limit");
    }
  });

  it("gives plans the no-plan caps until MEMBER_PLAN_CAPS names them, and refuses a malformed one", async () => {
    const base = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c", MEMBER_DAILY_CENTS: "300", MEMBER_MONTHLY_CENTS: "4000" };
    const noPlan = { dailyCents: 300, monthlyCents: 4_000 };
    const trial = { dailyCents: 300, monthlyCents: 800 };
    expect(loadConfig(base).limits.memberCaps).toEqual({ none: noPlan, standard: noPlan, pro: noPlan, max: noPlan, trial });
    expect(loadConfig({ ...base, MEMBER_PLAN_CAPS: '{"pro":{"dailyCents":2500,"monthlyCents":10000}}' }).limits.memberCaps)
      .toEqual({ none: noPlan, standard: noPlan, pro: { dailyCents: 2_500, monthlyCents: 10_000 }, max: noPlan, trial });
    for (const caps of ["not json", "[]", '{"none":{"dailyCents":1,"monthlyCents":1}}', '{"pro":{"dailyCents":1}}',
      '{"pro":{"dailyCents":-1,"monthlyCents":1}}', '{"pro":{"dailyCents":1,"monthlyCents":1,"extra":1}}']) {
      expect(() => loadConfig({ ...base, MEMBER_PLAN_CAPS: caps })).toThrow(/MEMBER_PLAN_CAPS/);
    }
  });

  it("can't be reached by any HTTP request", async () => {
    const h = harness();
    const { admin } = adminOf(h);
    const install = await h.register();
    const paths = ["/InstallAdmin/setTier", "/setTier", "/revoke", "/getInstall", "/admin/setTier", "/admin/revoke",
      "/admin/installs/setTier", "/v1/setTier", "/v1/admin/setTier", "/v1/installs/tier", "/rpc", "/"];
    for (const path of paths) {
      for (const token of [install.token, ADMIN, undefined]) {
        for (const payload of [{ install: install.token, tier: "developer" }, [install.token, "developer"], { tokenHash: hashed(install.token) }]) {
          expect((await h.request(path, { token, body: payload })).status).toBeGreaterThanOrEqual(400);
        }
      }
    }
    expect(await admin.getInstall(install.token)).toEqual({ ok: true, installID: install.installID, tier: null, plan: null, revoked: false });
    const worker = readFileSync(new URL("../src/worker.ts", import.meta.url), "utf8");
    const entrypoint = worker.slice(worker.indexOf("export class InstallAdmin"), worker.indexOf("export default"));
    expect(entrypoint).toMatch(/extends WorkerEntrypoint/);
    expect(entrypoint).toMatch(/fetch\(request: Request\) \{ return createBillingRoutes\(billingOf\(this.env\)\)\.fetch\(request\); \}/);
    expect(worker.slice(worker.indexOf("export default"))).not.toMatch(/InstallAdmin|createInstallAdmin/);
    expect(readFileSync(new URL("../src/app.ts", import.meta.url), "utf8")).not.toMatch(/admin\.ts|createInstallAdmin/);
  });

  describe("trial and top-ups (KAR-295, KAR-296)", () => {
    const DAY = 86_400_000;
    const usageOf = (h: ReturnType<typeof harness>, token: string) => async () => body(await h.request("/v1/usage", { method: "GET", token }));
    const jevCall = (h: ReturnType<typeof harness>) => async (token: string) => {
      const response = await h.request("/v1/jev", { token, body: jev });
      return response.status === 200 ? 200 : (await body(response)).error.code;
    };

    it("starts a trial at the first trial setTier, for TRIAL_DAYS or until the brain's trialEndsAt, and never restarts it", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      const { admin } = adminOf(h);
      const install = await h.register();
      const usage = usageOf(h, install.token);
      const start = h.now();
      expect(await admin.setTier(install.token, "member", "trial", { account: "acct_trial" })).toEqual({
        ok: true, installID: install.installID, tier: "member", plan: "trial", revoked: false, account: "acct_trial", trialEndsAt: start + 7 * DAY,
      });
      expect(await usage()).toMatchObject({ tier: "member", liveSeconds: 0, liveSecondsLimit: 90 * 60, capped: false });
      h.advance(DAY);
      expect(await admin.setTier(install.token, "member", "trial", { account: "acct_trial" })).toMatchObject({ plan: "trial", trialEndsAt: start + 7 * DAY });
      expect(await admin.setTier(install.token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 3 * DAY }))
        .toMatchObject({ plan: "trial", trialEndsAt: start + 3 * DAY });
      for (const trialEndsAt of [h.now() + 32 * DAY, Number.NaN, Number.POSITIVE_INFINITY, "soon" as never]) {
        expect(await admin.setTier(install.token, "member", "trial", { account: "acct_trial", trialEndsAt })).toEqual({ ok: false, error: "bad_request" });
      }
      expect(await admin.setTier(install.token, "member", "standard", { trialEndsAt: start + 3 * DAY })).toEqual({ ok: false, error: "bad_request" });
      expect(await admin.getInstall(install.token)).toMatchObject({ plan: "trial", trialEndsAt: start + 3 * DAY });
      expect((await h.request("/v1/live/sessions", { token: install.token, body: live })).status).toBe(201);
      h.setClock(start + 3 * DAY);
      expect(await usage()).toMatchObject({ tier: "none", liveSecondsLimit: 0, capped: true });
      const ended = await h.request("/v1/live/sessions", { token: install.token, body: live });
      expect(ended.status).toBe(403);
      expect((await body(ended)).error.code).toBe("trial_ended");
      expect(await admin.setTier(install.token, "member", "standard")).toEqual({
        ok: true, installID: install.installID, tier: "member", plan: "standard", revoked: false,
      });
      expect(await usage()).toMatchObject({ tier: "member", liveSecondsLimit: 200 * 60 });
      expect(await admin.setTier(install.token, "member", "trial", { account: "acct_trial" })).toMatchObject({ plan: "trial", trialEndsAt: start + 3 * DAY });
      expect(await usage()).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
    });

    it("gives a trial 90 Live minutes for the whole trial across a month boundary, not counting Live used before it", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      h.setClock(Date.UTC(2026, 10, 28, 12, 0, 0));
      const { admin } = adminOf(h);
      const { installID, token } = await h.register();
      const usage = usageOf(h, token);
      const report = (sessionID: string, minutes: number) =>
        h.local.addLiveUsage({ installID, sessionID, weightedSeconds: minutes * 60, cents: 0, now: h.now() });
      await admin.setTier(token, "member");
      await report("live_a", 150);
      await admin.setTier(token, "member", "trial", { account: "acct_trial" });
      expect(await usage()).toMatchObject({ tier: "member", liveSeconds: 0, liveSecondsLimit: 90 * 60, capped: false });
      await report("live_b", 50);
      h.setClock(Date.UTC(2026, 11, 2, 12, 0, 0));
      expect(await usage()).toMatchObject({ liveSeconds: 50 * 60, liveSecondsLimit: 90 * 60, capped: false });
      expect((await h.request("/v1/live/sessions", { token, body: live })).status).toBe(201);
      await report("live_c", 40);
      expect(await usage()).toMatchObject({ liveSeconds: 90 * 60, liveSecondsLimit: 90 * 60, capped: true });
      const refused = await h.request("/v1/live/sessions", { token, body: live });
      expect(refused.status).toBe(429);
      expect((await body(refused)).error.code).toBe("live_limit");
    });

    it("caps a trial at its daily cap, and at its trial cap over the whole trial rather than the month", async () => {
      const h = harness({
        GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100", MEMBER_PLAN_CAPS: JSON.stringify({ trial: { dailyCents: 300, monthlyCents: 500 } }),
      });
      h.setClock(Date.UTC(2026, 10, 29, 12, 0, 0));
      const { admin } = adminOf(h);
      const { token } = await h.register();
      await admin.setTier(token, "member", "trial", { account: "acct_trial" });
      const call = jevCall(h);
      for (let i = 0; i < 3; i++) expect(await call(token)).toBe(200);
      expect(await call(token)).toBe("daily_limit");
      h.setClock(Date.UTC(2026, 11, 1, 12, 0, 0));
      for (let i = 0; i < 2; i++) expect(await call(token)).toBe(200);
      const refused = await h.request("/v1/jev", { token, body: jev });
      expect(refused.status).toBe(429);
      expect(await body(refused)).toEqual({ error: { code: "monthly_limit", message: "This Mac reached its trial's limit." } });
      expect(refused.headers.get("retry-after")).toBe(String(5 * 86_400));
      const base = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c" };
      expect(loadConfig(base).limits.memberCaps.trial).toEqual({ dailyCents: 300, monthlyCents: 800 });
      expect(loadConfig(base).metering).toMatchObject({ trialDays: 7, topup: { liveMinutes: 30, backstopCents: 700, maxPerMonth: 10 } });
      for (const [name, value] of [["TOPUP_LIVE_MINUTES", "-1"], ["TOPUP_BACKSTOP_CENTS", "lots"], ["TOPUP_MAX_PER_MONTH", "2.5"], ["TRIAL_DAYS", "-7"]]) {
        expect(() => loadConfig({ ...base, [name]: value })).toThrow(new RegExp(name));
      }
    });

    it("adds a top-up's Live minutes and backstop for the current month only, once per purchase, at most TOPUP_MAX_PER_MONTH", async () => {
      const h = harness({
        LIVE_METERING: "1", DEFAULT_TIER: "none", GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100", TOPUP_MAX_PER_MONTH: "3",
        MEMBER_PLAN_CAPS: JSON.stringify({ standard: { dailyCents: 100_000, monthlyCents: 300 } }),
      });
      const { admin, lines } = adminOf(h);
      const install = await h.register();
      const { installID, token } = install;
      const usage = usageOf(h, token);
      const call = jevCall(h);
      await admin.setTier(token, "member", "standard");
      for (let i = 0; i < 3; i++) expect(await call(token)).toBe(200);
      expect(await call(token)).toBe("monthly_limit");
      const topped = { ok: true, installID, tier: "member", plan: "standard", revoked: false };
      expect(await admin.addTopup(token, "topup_1", "2026-11")).toEqual({ ...topped, topups: 1, liveSecondsLimit: 230 * 60 });
      expect(await admin.addTopup({ tokenHash: hashed(token) }, "topup_1", "2026-11")).toEqual({ ...topped, topups: 1, liveSecondsLimit: 230 * 60 });
      expect(await usage()).toMatchObject({ tier: "member", liveSecondsLimit: 230 * 60 });
      for (let i = 0; i < 7; i++) expect(await call(token)).toBe(200);
      expect(await call(token)).toBe("monthly_limit");
      expect(await admin.addTopup(token, "topup_2", "2026-11")).toMatchObject({ ok: true, topups: 2 });
      expect(await admin.addTopup(token, "topup_3", "2026-11")).toEqual({ ...topped, topups: 3, liveSecondsLimit: 290 * 60 });
      expect(await admin.addTopup(token, "topup_4", "2026-11")).toEqual({ ok: false, error: "topup_limit" });
      expect(await admin.addTopup(token, "topup_3", "2026-11")).toMatchObject({ ok: true, topups: 3 });
      for (const month of ["2026-12", "2026-10"]) expect(await admin.addTopup(token, "topup_5", month)).toEqual({ ok: false, error: "wrong_month" });
      for (const [purchase, month] of [["", "2026-11"], ["x".repeat(201), "2026-11"], ["topup_5", "2026-13"], ["topup_5", "nov"], [7 as never, "2026-11"]]) {
        expect(await admin.addTopup(token, purchase, month)).toEqual({ ok: false, error: "bad_request" });
      }
      expect(await admin.addTopup("jv1_nobody", "topup_5", "2026-11")).toEqual({ ok: false, error: "unknown_install" });
      const topupLines = lines.map((line) => JSON.parse(line)).filter((line) => line.action === "topup");
      expect(topupLines).toEqual([1, 2, 3].map(() => ({ event: "install_admin", action: "topup", installID, month: "2026-11" })));
      expect(lines.join("\n")).not.toContain(token);
      expect(lines.join("\n")).not.toContain(hashed(token));
      h.setClock(Date.UTC(2026, 11, 1, 0, 0, 0));
      expect(await usage()).toMatchObject({ liveSecondsLimit: 200 * 60 });
      for (let i = 0; i < 3; i++) expect(await call(token)).toBe(200);
      expect(await call(token)).toBe("monthly_limit");
      expect(await admin.addTopup(token, "topup_1", "2026-12")).toEqual({ ...topped, topups: 0, liveSecondsLimit: 200 * 60 });
      expect(await admin.addTopup(token, "topup_6", "2026-12")).toEqual({ ...topped, topups: 1, liveSecondsLimit: 230 * 60 });
    });

    it("refuses a top-up from any HTTP request, the install's own token included", async () => {
      const h = harness({ LIVE_METERING: "1" });
      const { admin } = adminOf(h);
      const install = await h.register();
      await admin.setTier(install.token, "member", "standard");
      const paths = ["/InstallAdmin/addTopup", "/addTopup", "/topup", "/v1/topup", "/v1/topups", "/v1/installs/topup",
        `/admin/installs/${install.installID}/topup`, "/admin/topup", "/admin/addTopup", "/v1/usage/topup"];
      for (const path of paths) {
        for (const token of [install.token, ADMIN, undefined]) {
          for (const payload of [{ install: install.token, purchaseId: "topup_1", month: "2026-11" }, [install.token, "topup_1", "2026-11"]]) {
            expect((await h.request(path, { token, body: payload })).status).toBeGreaterThanOrEqual(400);
          }
        }
      }
      expect(await body(await h.request("/v1/usage", { method: "GET", token: install.token }))).toMatchObject({ liveSecondsLimit: 200 * 60 });
      expect(readFileSync(new URL("../src/app.ts", import.meta.url), "utf8")).not.toMatch(/addTopup|install_topups|trialEndsAt/);
    });

    it("answers an install whose trial has ended 403 trial_ended on Live, Responses and Jev, before any spend", async () => {
      const h = harness({ LIVE_METERING: "1" });
      const { admin } = adminOf(h);
      const { token } = await h.register();
      await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: h.now() + DAY });
      expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
      const calls = h.calls.length;
      h.advance(DAY);
      for (const [path, request] of [["/v1/jev", jev], ["/v1/responses", terra], ["/v1/live/sessions", live]] as const) {
        const refused = await h.request(path, { token, body: request });
        expect(refused.status, path).toBe(403);
        expect(await body(refused)).toEqual({ error: { code: "trial_ended", message: "Your Remy trial has ended." } });
      }
      expect(h.calls).toHaveLength(calls);
      await admin.setTier(token, "member", "standard", { account: "acct_trial" });
      expect((await h.request("/v1/jev", { token, body: jev })).status).toBe(200);
    });

    it("keeps one trial per account, so a new install on the same Mac can't start another", async () => {
      const h = harness({
        LIVE_METERING: "1", GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100",
        MEMBER_PLAN_CAPS: JSON.stringify({ trial: { dailyCents: 100_000, monthlyCents: 300 } }),
      });
      const { admin } = adminOf(h);
      const device = "b".repeat(32);
      const first = await body(await h.request("/v1/installs", { body: { device: device } }));
      const ends = h.now() + 7 * DAY;
      await admin.setTier(first.token, "member", "trial", { account: "acct_trial", trialEndsAt: ends });
      const call = jevCall(h);
      for (let i = 0; i < 3; i++) expect(await call(first.token)).toBe(200);
      await h.local.addLiveUsage({ installID: first.installID, sessionID: "live_a", weightedSeconds: 90 * 60, cents: 0, now: h.now() });
      h.advance(DAY);
      const again = await body(await h.request("/v1/installs", { body: { device: device } }));
      expect(await admin.setTier(again.token, "member", "trial", { account: "acct_trial", trialEndsAt: ends })).toMatchObject({ plan: "trial", trialEndsAt: ends });
      expect(await call(again.token)).toBe("monthly_limit");
      expect(await usageOf(h, again.token)()).toMatchObject({ liveSeconds: 90 * 60, liveSecondsLimit: 90 * 60, capped: true });
    });

    it("never moves a trial's end past 31 days from its start, nor once it has ended", async () => {
      const h = harness({ LIVE_METERING: "1" });
      const { admin } = adminOf(h);
      const { token } = await h.register();
      const start = h.now();
      await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 20 * DAY });
      h.advance(15 * DAY);
      expect(await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 35 * DAY })).toEqual({ ok: false, error: "bad_request" });
      expect(await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 31 * DAY })).toMatchObject({ trialEndsAt: start + 31 * DAY });
      h.setClock(start + 31 * DAY);
      expect(await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 31 * DAY })).toMatchObject({ trialEndsAt: start + 31 * DAY });
      expect(await admin.setTier(token, "member", "trial", { account: "acct_trial", trialEndsAt: start + 33 * DAY })).toEqual({ ok: false, error: "bad_request" });
      expect(await admin.getInstall(token)).toMatchObject({ plan: "trial", trialEndsAt: start + 31 * DAY });
      expect(await usageOf(h, token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
    });

    it("tops up only a member install that isn't revoked", async () => {
      const h = harness({ LIVE_METERING: "1" });
      const { admin } = adminOf(h);
      const plain = await h.register();
      const none = await h.register();
      const revoked = await h.register();
      const owner = await h.register();
      await admin.setTier(none.token, "none");
      await admin.setTier(revoked.token, "member", "standard");
      await admin.revoke(revoked.token);
      await admin.setTier(owner.token, "developer");
      for (const { token } of [plain, none, revoked, owner]) {
        expect(await admin.addTopup(token, "topup_1", "2026-11")).toEqual({ ok: false, error: "not_member" });
      }
      expect(await usageOf(h, plain.token)()).toMatchObject({ liveSecondsLimit: 200 * 60 });
    });

    it("reads the top-up and trial vars as numbers or strings, refuses other types, and bounds TRIAL_DAYS at 31", () => {
      const base = { OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c" };
      expect(loadConfig({ ...base, TOPUP_MAX_PER_MONTH: 0, TOPUP_LIVE_MINUTES: "45", TRIAL_DAYS: 3 }).metering)
        .toMatchObject({ trialDays: 3, topup: { liveMinutes: 45, maxPerMonth: 0 } });
      for (const [name, value] of [["TRIAL_DAYS", "1e6"], ["TRIAL_DAYS", "32"], ["TOPUP_MAX_PER_MONTH", {}], ["TOPUP_LIVE_MINUTES", true]] as const) {
        expect(() => loadConfig({ ...base, [name]: value })).toThrow(new RegExp(name));
      }
    });

    it("gives top-up minutes only while the install has a tier, not once it's set to none or its trial ends", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      const { admin } = adminOf(h);
      const paid = await h.register();
      await admin.setTier(paid.token, "member", "standard");
      expect(await admin.addTopup(paid.token, "topup_1", "2026-11")).toMatchObject({ ok: true, liveSecondsLimit: 230 * 60 });
      await admin.setTier(paid.token, "none");
      expect(await usageOf(h, paid.token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0, capped: true });
      const refused = await h.request("/v1/live/sessions", { token: paid.token, body: live });
      expect((await body(refused)).error.code).toBe("sign_in_required");
      const trial = await h.register();
      await admin.setTier(trial.token, "member", "trial", { account: "acct_trial", trialEndsAt: h.now() + DAY });
      expect(await admin.addTopup(trial.token, "topup_1", "2026-11")).toMatchObject({ ok: true, liveSecondsLimit: 120 * 60 });
      h.advance(DAY);
      expect(await usageOf(h, trial.token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0, capped: true });
    });

    it("doesn't count what the Mac spent earlier on the day its trial starts against the trial cap", async () => {
      const h = harness({
        GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100", MEMBER_DAILY_CENTS: "100000",
        MEMBER_PLAN_CAPS: JSON.stringify({ trial: { dailyCents: 100_000, monthlyCents: 300 } }),
      });
      const { admin } = adminOf(h);
      const { token } = await h.register();
      const call = jevCall(h);
      await admin.setTier(token, "member");
      for (let i = 0; i < 5; i++) expect(await call(token)).toBe(200);
      await admin.setTier(token, "member", "trial", { account: "acct_trial" });
      for (let i = 0; i < 3; i++) expect(await call(token)).toBe(200);
      expect(await call(token)).toBe("monthly_limit");
    });

    it("hangs up a member's Live session once its spend reaches its trial or monthly cap", async () => {
      const h = harness({
        LIVE_METERING: "1", GLOBAL_DAILY_CENTS: "100000",
        MEMBER_PLAN_CAPS: JSON.stringify({ standard: { dailyCents: 1_000, monthlyCents: 500 }, trial: { dailyCents: 300, monthlyCents: 800 } }),
      });
      const { admin } = adminOf(h);
      const memberCaps = h.config.limits.memberCaps;
      for (const [plan, cap] of [["trial", 800], ["standard", 500]] as const) {
        const { installID, token } = await h.register();
        await admin.setTier(token, "member", plan, plan === "trial" ? { account: "acct_trial" } : undefined);
        const report = (cents: number) => h.local.addLiveUsage({
          installID, sessionID: `live_${plan}`, weightedSeconds: cents, cents, now: h.now(), memberCaps,
        });
        expect((await report(cap - 1)).capped, plan).toBe(false);
        expect((await report(cap)).capped, plan).toBe(true);
      }
      const worker = readFileSync(new URL("../src/worker.ts", import.meta.url), "utf8");
      expect(worker).toMatch(/addLiveUsage\(\{[^}]*memberCaps: config\.limits\.memberCaps/);
    });
  });

  describe("plans, trials and top-ups per brain account", () => {
    const DAY = 86_400_000;
    const usageOf = (h: ReturnType<typeof harness>, token: string) => async () => body(await h.request("/v1/usage", { method: "GET", token }));
    const jevCall = (h: ReturnType<typeof harness>) => async (token: string) => {
      const response = await h.request("/v1/jev", { token, body: jev });
      return response.status === 200 ? 200 : (await body(response)).error.code;
    };

    it("shares one account's plan, Live minutes and caps across its installs, and leaves other installs alone", async () => {
      const h = harness({
        LIVE_METERING: "1", DEFAULT_TIER: "none", GLOBAL_DAILY_CENTS: "100000", JEV_CALL_CENTS: "100",
        MEMBER_PLAN_LIVE_MINUTES: '{"standard":10}', MEMBER_PLAN_CAPS: JSON.stringify({ standard: { dailyCents: 300, monthlyCents: 500 } }),
      });
      const { admin } = adminOf(h);
      const [mac, phone, other] = [await h.register(), await h.register(), await h.register()];
      for (const install of [mac, phone]) {
        expect(await admin.setTier(install.token, "member", "standard", { account: "acct_1" })).toEqual({
          ok: true, installID: install.installID, tier: "member", plan: "standard", revoked: false, account: "acct_1",
        });
      }
      await admin.setTier(other.token, "member", "standard");
      await h.local.addLiveUsage({ installID: mac.installID, sessionID: "live_a", weightedSeconds: 6 * 60, cents: 0, now: h.now() });
      expect(await usageOf(h, phone.token)()).toMatchObject({ liveSeconds: 6 * 60, liveSecondsLimit: 10 * 60, capped: false });
      await h.local.addLiveUsage({ installID: phone.installID, sessionID: "live_b", weightedSeconds: 4 * 60, cents: 0, now: h.now() });
      for (const install of [mac, phone]) {
        expect(await usageOf(h, install.token)()).toMatchObject({ liveSeconds: 10 * 60, capped: true });
        const refused = await h.request("/v1/live/sessions", { token: install.token, body: live });
        expect((await body(refused)).error.code).toBe("live_limit");
      }
      expect(await usageOf(h, other.token)()).toMatchObject({ liveSeconds: 0, capped: false });
      const call = jevCall(h);
      for (const token of [mac.token, mac.token, phone.token]) expect(await call(token)).toBe(200);
      expect(await call(phone.token)).toBe("daily_limit");
      expect(await call(mac.token)).toBe("daily_limit");
      for (let i = 0; i < 3; i++) expect(await call(other.token)).toBe(200);
      h.setClock(Date.UTC(2026, 10, 21, 12, 0, 0));
      for (const token of [phone.token, mac.token]) expect(await call(token)).toBe(200);
      expect(await call(mac.token)).toBe("monthly_limit");
      expect(await call(phone.token)).toBe("monthly_limit");
      await admin.setTier(phone.token, "member", "pro", { account: "acct_1" });
      expect(await admin.getInstall(mac.token)).toMatchObject({ plan: "pro", account: "acct_1" });
      const top = (await body(await h.admin("/admin/usage", "GET"))).top.map((row: { installID: string }) => row.installID);
      expect(top.some((scope: string) => scope.includes("brain:"))).toBe(false);
    });

    it("gives an account one trial ever, which a second device or a fresh install can't restart", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      const { admin } = adminOf(h);
      const start = h.now();
      const mac = await h.register();
      expect(await admin.setTier(mac.token, "member", "trial", { account: "acct_1" }))
        .toMatchObject({ plan: "trial", account: "acct_1", trialEndsAt: start + 7 * DAY });
      await h.local.addLiveUsage({ installID: mac.installID, sessionID: "live_a", weightedSeconds: 60 * 60, cents: 0, now: h.now() });
      h.advance(2 * DAY);
      const phone = await h.register();
      expect(await admin.setTier(phone.token, "member", "trial", { account: "acct_1" })).toMatchObject({ trialEndsAt: start + 7 * DAY });
      expect(await usageOf(h, phone.token)()).toMatchObject({ tier: "member", liveSeconds: 60 * 60, liveSecondsLimit: 90 * 60 });
      h.setClock(start + 7 * DAY);
      for (const install of [mac, phone]) expect(await usageOf(h, install.token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
      const fresh = await h.register();
      expect(await admin.setTier(fresh.token, "member", "trial", { account: "acct_1" })).toMatchObject({ trialEndsAt: start + 7 * DAY });
      expect(await usageOf(h, fresh.token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
      expect(await admin.setTier(fresh.token, "member", "standard", { account: "acct_1" })).toMatchObject({ plan: "standard" });
      expect(await admin.setTier(fresh.token, "member", "trial", { account: "acct_1" })).toMatchObject({ trialEndsAt: start + 7 * DAY });
      expect(await usageOf(h, mac.token)()).toMatchObject({ tier: "none" });
      expect(await admin.setTier(fresh.token, "member", "trial")).toEqual({ ok: false, error: "bad_request" });
      await admin.setTier(fresh.token, "none");
      expect(await admin.setTier(fresh.token, "member", "trial")).toEqual({ ok: false, error: "bad_request" });
      expect(await admin.setTier(fresh.token, "member", "trial", { account: "acct_1" })).toMatchObject({ trialEndsAt: start + 7 * DAY });
      expect(await usageOf(h, fresh.token)()).toMatchObject({ tier: "none", liveSecondsLimit: 0 });
      expect(await admin.addTopup(fresh.token, "topup_1", "2026-11")).toEqual({ ok: false, error: "not_member" });
    });

    it("keeps the brain account over a Google sign-in, refuses the owner's tier route on a linked install, and refuses an account id with spaces", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      const { admin } = adminOf(h);
      const { installID, token } = await h.register();
      await admin.setTier(token, "member", "pro", { account: "acct_1" });
      h.local.linkAccount({ installID, accountID: "google:owner", email: "owner@example.com", now: h.now() });
      expect(await usageOf(h, token)()).toMatchObject({ tier: "member", liveSecondsLimit: 700 * 60 });
      const route = await h.request(`/admin/installs/${installID}/tier`, { token: ADMIN, body: { tier: "none" } });
      expect(route.status).toBe(409);
      expect((await body(route)).error.code).toBe("linked_to_account");
      expect(await admin.getInstall(token)).toMatchObject({ tier: "member", plan: "pro", account: "acct_1" });
      expect(await usageOf(h, token)()).toMatchObject({ tier: "member", liveSecondsLimit: 700 * 60 });
      for (const account of [" ", "acct 1", " acct_1", "acct_1\n"]) {
        expect(await admin.setTier(token, "member", "pro", { account })).toEqual({ ok: false, error: "bad_request" });
      }
    });

    it("applies a top-up once per account, whichever of its installs the brain sends it to", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none", TOPUP_MAX_PER_MONTH: "2" });
      const { admin, lines } = adminOf(h);
      const [mac, phone] = [await h.register(), await h.register()];
      for (const install of [mac, phone]) await admin.setTier(install.token, "member", "standard", { account: "acct_1" });
      expect(await admin.addTopup(mac.token, "topup_1", "2026-11")).toMatchObject({ ok: true, account: "acct_1", topups: 1, liveSecondsLimit: 230 * 60 });
      expect(await admin.addTopup(phone.token, "topup_1", "2026-11")).toMatchObject({ ok: true, topups: 1, liveSecondsLimit: 230 * 60 });
      expect(await admin.addTopup(phone.token, "topup_2", "2026-11")).toMatchObject({ ok: true, topups: 2, liveSecondsLimit: 260 * 60 });
      expect(await usageOf(h, mac.token)()).toMatchObject({ liveSecondsLimit: 260 * 60 });
      expect(await admin.addTopup(mac.token, "topup_3", "2026-11")).toEqual({ ok: false, error: "topup_limit" });
      expect(lines.filter((line) => JSON.parse(line).action === "topup")).toHaveLength(2);
      expect(lines.join("\n")).not.toContain("acct_1");
    });

    it("takes an install off its account when a call names none, and moves it to the account a call names", async () => {
      const h = harness({ LIVE_METERING: "1", DEFAULT_TIER: "none" });
      const { admin } = adminOf(h);
      const [mac, phone] = [await h.register(), await h.register()];
      for (const install of [mac, phone]) await admin.setTier(install.token, "member", "pro", { account: "acct_1" });
      await h.local.addLiveUsage({ installID: mac.installID, sessionID: "live_a", weightedSeconds: 60, cents: 0, now: h.now() });
      expect(await admin.setTier(phone.token, "none")).toEqual({ ok: true, installID: phone.installID, tier: "none", plan: null, revoked: false });
      expect(await usageOf(h, phone.token)()).toMatchObject({ tier: "none", liveSeconds: 0, liveSecondsLimit: 0 });
      expect(await admin.getInstall(mac.token)).toMatchObject({ tier: "member", plan: "pro", account: "acct_1" });
      expect(await usageOf(h, mac.token)()).toMatchObject({ liveSeconds: 60, liveSecondsLimit: 700 * 60 });
      await admin.setTier(mac.token, "member", "max", { account: "acct_2" });
      expect(await usageOf(h, mac.token)()).toMatchObject({ liveSeconds: 0, liveSecondsLimit: 1_200 * 60 });
      expect(await admin.setTier(mac.token, "developer")).toEqual({ ok: true, installID: mac.installID, tier: "developer", plan: null, revoked: false });
      expect(await usageOf(h, mac.token)()).toMatchObject({ liveSecondsLimit: null });
      for (const account of ["", "x".repeat(201), 7 as never]) {
        expect(await admin.setTier(mac.token, "member", "standard", { account })).toEqual({ ok: false, error: "bad_request" });
      }
    });
  });
});

describe("prompt-cache comparisons (KAR-371)", () => {
  const responseID = (n: number) => `resp_${n.toString(16).padStart(48, "0")}`;
  const request = (id: unknown) => ({ ...sol, prompt_cache_options: { comparison_response_id: id } });
  const seed = async (h: ReturnType<typeof harness>, token: string, n: number) => {
    h.setReply(() => Response.json({ id: responseID(n), usage: {} }));
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    h.setReply(() => Response.json({ usage: {} }));
  };
  const compare = async (h: ReturnType<typeof harness>, token: string, n: number, owned: boolean) => {
    const response = await h.request("/v1/responses", { token, body: request(responseID(n)) });
    expect(response.status).toBe(owned ? 200 : 400);
    if (!owned) expect((await body(response)).error.code).toBe("comparison_not_owned");
  };

  it("accepts a comparison to the same install's earlier response and passes diagnostics through unchanged", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    const baseline = responseID(1);
    h.setReply(() => Response.json({ id: baseline, object: "response", usage: {} }));
    const first = await h.request("/v1/responses", { token, body: sol });
    expect(first.status).toBe(200);
    expect((await body(first)).id).toBe(baseline);

    const diagnostics = {
      type: "cache_miss", reason: "tools_changed", cache_missed_tokens: 120, comparison_reusable_tokens: 512,
    };
    const raw = JSON.stringify({ id: responseID(2), object: "response", prompt_cache_diagnostics: diagnostics, usage: {} }, null, 2);
    h.setReply(() => new Response(raw));
    const options = { comparison_response_id: baseline, ttl: "30m", mode: "implicit" };
    const response = await h.request("/v1/responses", { token, body: { ...sol, store: true, prompt_cache_options: options } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(raw);
    expect(h.calls[1].body).toMatchObject({ store: false, prompt_cache_options: options });
    expect(h.db.prepare("SELECT install_id, id_hash FROM response_comparisons ORDER BY rowid").all()).toEqual([
      { install_id: installID, id_hash: hashed(baseline) },
      { install_id: installID, id_hash: hashed(responseID(2)) },
    ]);
  });

  it("rejects another install's ID before a provider call or charge, even on the same account", async () => {
    const h = harness();
    const a = await h.signedIn();
    const b = await h.register();
    h.link(b.installID, `google:${a.installID}`);
    h.setReply(() => Response.json({ id: responseID(1), usage: {} }));
    expect((await h.request("/v1/responses", { token: a.token, body: sol })).status).toBe(200);
    const charge = vi.spyOn(h.local, "charge");
    const response = await h.request("/v1/responses", { token: b.token, body: request(responseID(1)) });
    expect(response.status).toBe(400);
    expect((await body(response)).error.code).toBe("comparison_not_owned");
    expect(h.calls).toHaveLength(1);
    expect(charge).not.toHaveBeenCalled();
  });

  it("expires ownership one hour after the response, not after the last comparison", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    h.setReply(() => {
      h.advance(2_000);
      return Response.json({ id: responseID(1), usage: {} });
    });
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    h.advance(3_600_000 - 1);
    h.setReply(() => Response.json({ id: responseID(2), usage: {} }));
    expect((await h.request("/v1/responses", { token, body: request(responseID(1)) })).status).toBe(200);
    h.advance(2);
    const charge = vi.spyOn(h.local, "charge");
    const expired = await h.request("/v1/responses", { token, body: request(responseID(1)) });
    expect(expired.status).toBe(400);
    expect((await body(expired)).error.code).toBe("comparison_not_owned");
    expect(h.calls).toHaveLength(2);
    expect(charge).not.toHaveBeenCalled();
    await h.ledger.pruneResponseComparisons(h.now());
    expect(h.db.prepare("SELECT id_hash FROM response_comparisons").all()).toEqual([{ id_hash: hashed(responseID(2)) }]);
  });

  it("refuses malformed comparison IDs and still rejects unknown cache options", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    const malformed = [null, 123, [responseID(1)], "resp_", `resp_${"g".repeat(48)}`, `chatcmpl_${"a".repeat(48)}`,
      `resp_${"a".repeat(124)}`, `${responseID(1)}/`, `${responseID(1)}\n`];
    const charge = vi.spyOn(h.local, "charge");
    for (const invalid of [...malformed.map(request), {
      ...sol, prompt_cache_options: { comparison_response_id: responseID(1), unknown: true },
    }]) {
      const response = await h.request("/v1/responses", { token, body: invalid });
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("field_not_allowed");
    }
    expect(h.calls).toHaveLength(0);
    expect(charge).not.toHaveBeenCalled();
  });

  it("does not grant ownership from a provider error body", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    const id = responseID(1);
    h.setReply(() => Response.json({ id, error: { code: "bad_request" } }, { status: 400 }));
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(400);
    const response = await h.request("/v1/responses", { token, body: request(id) });
    expect(response.status).toBe(400);
    expect((await body(response)).error.code).toBe("comparison_not_owned");
    expect(h.calls).toHaveLength(1);
  });

  it("clears history on a Google account change or sign-out, not on idempotent updates", async () => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    h.local.setTier({ installID, tier: "developer" });
    await seed(h, token, 1);
    h.link(installID);
    await compare(h, token, 1, true);
    h.link(installID, "google:other");
    h.local.setAccountTier({ email: "other@example.com", tier: "jarvis" });
    await compare(h, token, 1, false);
    await seed(h, token, 2);
    expect((await h.request("/v1/account/sign-out", { token })).status).toBe(200);
    await compare(h, token, 2, false);
    await seed(h, token, 3);
    expect((await h.request("/v1/account/sign-out", { token })).status).toBe(200);
    await compare(h, token, 3, true);
  });

  it.each([false, true])("clears history on real brain account changes (billing link: %s)", async (billingLink) => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    const set = (account: string | null) => h.local.setTier({ installID, tier: "developer", account });
    await seed(h, token, 1);
    if (billingLink) {
      expect(h.local.linkBillingInstall({ installID, account: "acct_a" })).toBe(true);
      expect(h.db.prepare("SELECT id_hash FROM response_comparisons").all()).toEqual([]);
    }
    expect(set("acct_a")).toBe(true);
    await compare(h, token, 1, false);
    await seed(h, token, 2);
    expect(h.local.linkBillingInstall({ installID, account: "acct_a" })).toBe(true);
    expect(h.local.linkBillingInstall({ installID, account: "acct_b" })).toBe("linked_to_account");
    expect(set("acct_a")).toBe(true);
    await compare(h, token, 2, true);
    expect(set("acct_b")).toBe(true);
    await compare(h, token, 2, false);
    await seed(h, token, 3);
    expect(set(null)).toBe(true);
    await compare(h, token, 3, false);
  });

  it.each(["account", "revocation"] as const)("settles but doesn't remember an in-flight response after %s transition and reversal", async (change) => {
    const h = harness();
    const { installID, token } = await h.signedIn();
    await seed(h, token, 1);
    let release!: (reply: Response) => void;
    h.setReply(() => new Promise((resolve) => { release = resolve; }));
    const pending = h.request("/v1/responses", { token, body: sol });
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    expect(h.local.usage(h.now()).globalCents).toBe(5);
    if (change === "account") {
      h.link(installID, "google:other");
      h.link(installID);
    } else {
      expect((await h.admin(`/admin/installs/${installID}/revoke`)).status).toBe(200);
      expect((await h.admin(`/admin/installs/${installID}/revoke`)).status).toBe(200);
      expect((await h.admin(`/admin/installs/${installID}/restore`)).status).toBe(200);
    }
    release(Response.json({ id: responseID(2), usage: { input_tokens: 10_000, output_tokens: 1000 } }));
    expect((await pending).status).toBe(200);
    expect(h.local.usage(h.now()).globalCents).toBe(3);
    expect(h.db.prepare("SELECT id FROM in_flight").all()).toEqual([]);
    expect(h.db.prepare("SELECT id_hash FROM response_comparisons").all()).toEqual([]);
    h.setReply(() => Response.json({ usage: {} }));
    await compare(h, token, 1, false);
    await compare(h, token, 2, false);
    await seed(h, token, 3);
    await compare(h, token, 3, true);
  });

  it("reclaims expired hashes across installs on a new response without the cron", async () => {
    const h = harness();
    const old = await h.signedIn();
    const next = await h.signedIn();
    await seed(h, old.token, 1);
    h.advance(3_600_000);
    await seed(h, next.token, 2);
    expect(h.db.prepare("SELECT id_hash FROM response_comparisons").all()).toEqual([{ id_hash: hashed(responseID(2)) }]);
  });

  it("keeps only the newest 64 IDs per install, including when responses share a timestamp", async () => {
    const h = harness({ RESPONSES_PER_MINUTE: "80" });
    const { installID, token } = await h.signedIn();
    const other = await h.signedIn();
    h.setReply(() => Response.json({ id: responseID(0), usage: {} }));
    expect((await h.request("/v1/responses", { token: other.token, body: sol })).status).toBe(200);
    for (let n = 1; n <= 65; n++) {
      h.setReply(() => Response.json({ id: responseID(n), usage: {} }));
      expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    }
    expect(h.db.prepare("SELECT id_hash FROM response_comparisons WHERE install_id = ? ORDER BY rowid").all(installID))
      .toEqual(Array.from({ length: 64 }, (_, i) => ({ id_hash: hashed(responseID(i + 2)) })));
    const evicted = await h.request("/v1/responses", { token, body: request(responseID(1)) });
    expect(evicted.status).toBe(400);
    expect((await body(evicted)).error.code).toBe("comparison_not_owned");
    h.setReply(() => Response.json({ usage: {} }));
    expect((await h.request("/v1/responses", { token: other.token, body: request(responseID(0)) })).status).toBe(200);
  });
});

describe("prompt-cache writes and the Responses body (KAR-262)", () => {
  const cents = async (h: ReturnType<typeof harness>, installID: string) =>
    (await body(await h.admin("/admin/usage", "GET"))).top.find((row: { installID: string }) => row.installID === installID)?.cents;
  const reply = (details: Record<string, unknown>) => () => Response.json({
    output: [], usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000, ...details }, output_tokens: 100_000 },
  });

  it("bills cache writes at 1.25x the input price, and 2.5x for the 12-hour lifetime OpenAI reports", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10000", GLOBAL_DAILY_CENTS: "100000" });
    const { installID, token } = await h.signedIn();
    h.setReply(reply({ cache_write_tokens: 500_000, cache_write_tokens_details: { ttl_30m_tokens: 300_000, ttl_12h_tokens: 200_000 } }));
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    // Long-context rates: 300k ordinary at 400, 200k read at 20, 300k 30m writes at 500, 200k 12h writes at 1000, 100k output at 1500.
    expect(await cents(h, installID)).toBe(120 + 4 + 150 + 200 + 150);
  });

  it("bills writes OpenAI doesn't split by lifetime at the rate the request asked for", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10000", GLOBAL_DAILY_CENTS: "100000" });
    h.setReply(reply({ cache_write_tokens: 500_000 }));
    const breakpoint = { role: "developer", content: [{ type: "input_text", text: "rules", prompt_cache_breakpoint: { ttl: "12h" } }] };
    for (const [request, expected] of [
      [sol, 120 + 4 + 250 + 150],
      [{ ...sol, prompt_cache_options: { ttl: "30m" } }, 120 + 4 + 250 + 150],
      [{ ...sol, prompt_cache_options: { ttl: "12h" } }, 120 + 4 + 500 + 150],
      [{ ...sol, input: [breakpoint] }, 120 + 4 + 500 + 150],
    ] as const) {
      const { installID, token } = await h.signedIn();
      expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
      expect(await cents(h, installID)).toBe(expected);
    }
  });

  it("never bills more cached and written tokens than the call's input", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "10000", GLOBAL_DAILY_CENTS: "100000" });
    const { installID, token } = await h.signedIn();
    h.setReply(() => Response.json({ output: [], usage: {
      input_tokens: 1_000_000, output_tokens: 0,
      input_tokens_details: { cached_tokens: 600_000, cache_write_tokens: 900_000, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 900_000 } },
    } }));
    expect((await h.request("/v1/responses", { token, body: sol })).status).toBe(200);
    expect(await cents(h, installID)).toBe(12 + 400);
  });

  it.each([["30m", 1.25], ["12h", 2.5]] as const)("forwards a nested %s breakpoint and holds and settles at its write rate", async (ttl, rate) => {
    const h = harness({ RESPONSES_RESERVE_CENTS: "0" });
    const { installID, token } = await h.signedIn();
    const input = [{ role: "developer", content: [{ type: "input_text", text: "guide", prompt_cache_breakpoint: { ttl } }] }];
    const request = { ...sol, input };
    let held = 0;
    h.setReply(() => {
      held = h.local.usage(h.now()).globalCents;
      return Response.json({ usage: { input_tokens: 1000, input_tokens_details: { cache_write_tokens: 1000 }, output_tokens: 0 } });
    });
    expect((await h.request("/v1/responses", { token, body: request })).status).toBe(200);
    expect(h.calls[0].body.input).toEqual(input);
    const bytes = Buffer.byteLength(JSON.stringify(request));
    expect(held).toBeCloseTo(((bytes + RESPONSES_BOUNDS.overheadTokens) * 200 * rate + 1000 * 1000) / 1e6);
    expect(await cents(h, installID)).toBeCloseTo(1000 * 200 * rate / 1e6);
  });

  it("reserves every input token as a cache write, at 2.5x when the request can write a 12-hour entry", async () => {
    const h = harness({ INSTALL_DAILY_CENTS: "200" });
    h.setReply(() => Response.json({ output: [], usage: { input_tokens: 1_000, output_tokens: 100 } }));
    const large = { ...sol, max_output_tokens: 4_000, input: [{ role: "user", content: "x".repeat(300_000) }] };
    const breakpoint = { type: "input_text", text: "x".repeat(300_000), prompt_cache_breakpoint: { ttl: "12h" } };
    for (const request of [{ ...large, prompt_cache_options: { ttl: "12h" } }, { ...large, input: [{ role: "user", content: [breakpoint] }] }]) {
      const refused = await h.request("/v1/responses", { token: (await h.signedIn()).token, body: request });
      expect(refused.status).toBe(429);
      expect((await body(refused)).error.code).toBe("daily_limit");
    }
    expect(h.calls).toHaveLength(0);
    expect((await h.request("/v1/responses", { token: (await h.signedIn()).token, body: large })).status).toBe(200);
    expect((await h.request("/v1/responses", { token: (await h.signedIn()).token, body: { ...large, prompt_cache_options: { ttl: "30m" } } }))
      .status).toBe(200);
  });

  it("passes prompt_cache_options through only with a known ttl and mode", async () => {
    const h = harness();
    const { token } = await h.signedIn();
    for (const options of [{ ttl: "24h" }, { ttl: 12 }, { retention: "24h" }, { mode: "always" }, "12h", null, []]) {
      const refused = await h.request("/v1/responses", { token, body: { ...sol, prompt_cache_options: options } });
      expect(refused.status).toBe(400);
      expect((await body(refused)).error.code).toBe("field_not_allowed");
    }
    expect(h.calls).toHaveLength(0);
    const options = { ttl: "12h", mode: "explicit" };
    expect((await h.request("/v1/responses", { token, body: { ...sol, prompt_cache_options: options } })).status).toBe(200);
    expect(h.calls[0].body.prompt_cache_options).toEqual(options);
  });

  it("turns away an unknown or revoked install before reading its body", async () => {
    const h = harness();
    const revoked = await h.register();
    h.local.setRevoked({ installID: revoked.installID, revoked: true, now: h.now() });
    for (const [token, code] of [[`jv1_${"a".repeat(43)}`, "unknown_install"], [revoked.token, "revoked"]]) {
      let read = false;
      const stream = new ReadableStream({ pull(controller) { read = true; controller.enqueue(new TextEncoder().encode(JSON.stringify(sol))); controller.close(); } },
        { highWaterMark: 0 });
      const refused = await h.app.request("/v1/responses", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: stream, duplex: "half",
      } as RequestInit);
      expect((await body(refused)).error.code).toBe(code);
      expect(read).toBe(false);
    }
  });
});
