import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Ledger, type Sql } from "../src/ledger.ts";
import { Meter, type MeterHost, type MeterSettings, type MeterState, type SidebandHandlers } from "../src/meter.ts";

const START = Date.UTC(2026, 10, 20, 12, 0, 0);
const INSTALL = "install-fixture";
const TINY = JSON.stringify({ tiny: { liveMinutes: 1, tasks: 1, priceUSD: 0 } });

type Attach = "ok" | "failed" | "gone";
interface Step { at: number; event?: Record<string, unknown>; drop?: true }
interface Fixture {
  name: string;
  finalSeconds: number;
  attaches: Attach[];
  timeline: Step[];
}

const dir = new URL("./fixtures/live-usage/", import.meta.url);
const fixtures: [string, Fixture][] = readdirSync(dir).filter((file) => file.endsWith(".json")).sort()
  .map((file) => [file, JSON.parse(readFileSync(new URL(file, dir), "utf8"))]);

/** A meter on a fake clock and fake sideband, reporting to a real ledger on Node's SQLite. */
function rig(vars: Record<string, string> = {}, attaches: Attach[] = ["ok"], settings: Partial<MeterSettings> = {}, start = START) {
  const config = loadConfig({ OPENAI_API_KEY: "a", TYPESAFE_API_KEY: "b", ADMIN_TOKEN: "c", DEFAULT_TIER: "jarvis", ...vars });
  const db = new DatabaseSync(":memory:");
  const sql: Sql = { all: (query, ...params) => db.prepare(query).all(...params) as any };
  const ledger = new Ledger(sql, config.metering);
  ledger.register({ installID: INSTALL, tokenHash: "hash", ipKey: "ip", limits: config.limits, now: start });
  let clock = start;
  let wake: number | null = null;
  const pending = [...attaches];
  const attachedAt: number[] = [];
  const reports: number[] = [];
  const sent: unknown[] = [];
  let socket: SidebandHandlers | null = null;
  let saved: MeterState | undefined;
  let reportFailure: "before" | "after" | undefined;
  let endFailure: "before" | "after" | undefined;
  let wakeFailure = false;
  const host: MeterHost = {
    now: () => clock,
    attach: async (handlers) => {
      attachedAt.push(clock - start);
      const result = pending.shift() ?? "failed";
      if (result !== "ok") return result;
      socket = handlers;
      return {
        send: (data) => { if (socket === handlers) sent.push(JSON.parse(data)); },
        close: () => { if (socket === handlers) socket = null; },
      };
    },
    report: async (usage) => {
      reports.push(usage.weightedSeconds);
      const failure = reportFailure;
      reportFailure = undefined;
      if (failure === "before") throw new Error("report failed before commit");
      const result = ledger.addLiveUsage({
        installID: INSTALL, sessionID: "live_fixture",
        globalDailyCents: vars.GLOBAL_DAILY_CENTS ? config.limits.globalDailyCents : undefined, ...usage,
      });
      if (failure === "after") throw new Error("report acknowledgement lost");
      return result;
    },
    wakeAt: (at) => {
      if (wakeFailure) {
        wakeFailure = false;
        throw new Error("alarm write failed");
      }
      wake = at;
    },
    save: (state) => {
      saved = structuredClone(state);
      if (!state.done) return;
      const failure = endFailure;
      endFailure = undefined;
      if (failure === "before") throw new Error("end failed before commit");
      ledger.endLiveSession({
        sessionID: "live_fixture",
        unresolved: state.terminal?.unresolved ? {
          installID: INSTALL, observedAt: state.terminal.observedAt ?? clock, recordedAt: clock,
          seconds: state.billed.weighted, cents: state.billed.cents,
        } : undefined,
      });
      if (failure === "after") throw new Error("end acknowledgement lost");
    },
  };
  let meter = new Meter({ ...config.metering, ...settings }, host);
  const advanceTo = async (at: number) => {
    for (let i = 0; i < 10_000 && wake !== null && wake <= start + at; i++) {
      clock = Math.max(clock, wake);
      wake = null;
      await meter.alarm();
    }
    clock = Math.max(clock, start + at);
  };
  const step = async ({ at, event, drop }: Step) => {
    await advanceTo(at);
    const current = socket;
    if (!current) return;
    if (drop) {
      socket = null;
      current.closed();
    } else {
      current.message(JSON.stringify(event));
    }
    await meter.idle();
  };
  return {
    get meter() { return meter; },
    ledger, sent, reports, attachedAt, pending, advanceTo, step,
    restart: () => {
      socket = null;
      meter = new Meter({ ...config.metering, ...settings }, host, structuredClone(saved));
      return meter.start();
    },
    failReport: (when: "before" | "after") => { reportFailure = when; },
    failEnd: (when: "before" | "after") => { endFailure = when; },
    failWake: () => { wakeFailure = true; },
    elapseWithoutWake: (at: number) => { clock = start + at; },
    openSlots: () => db.prepare("SELECT slot FROM live_open").all().length,
    unresolved: () => db.prepare("SELECT session_id, observed_at, seconds FROM unresolved_live").all(),
    openWithHold: (sessionID = "live_fixture") => {
      ledger.setTier({ installID: INSTALL, tier: "member" });
      expect(ledger.admit({
        tokenHash: "hash", route: "live", reserveCents: 10, limits: config.limits, now: clock, live: true,
        slot: { id: sessionID, perInstall: 1, global: 1 },
      })).toMatchObject({ installID: INSTALL });
      ledger.openLiveSession({ slot: sessionID, sessionID });
    },
    socket: () => socket,
    wake: () => (wake === null ? null : wake - start),
    usage: (at: number, seconds: number, id = `u${seconds}`) =>
      step({ at, event: { type: "session.usage.updated", event_id: id, usage: { seconds } } }),
    event: (at: number, type: string, id: string) => step({ at, event: { type, event_id: id } }),
    liveSeconds: () => ledger.liveStatus(INSTALL, start).liveSeconds,
    cents: () => ledger.usage(start).globalCents,
  };
}

describe("Live usage fixtures", () => {
  it("has the corpus the metering rule is checked against", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
  });

  for (const [file, fixture] of fixtures) {
    it(`${file}: ${fixture.name}`, async () => {
      const r = rig({}, fixture.attaches);
      await r.meter.start();
      for (const step of fixture.timeline) await r.step(step);
      await r.advanceTo(fixture.timeline.at(-1)!.at + 3_600_000);

      expect(r.meter.state.done).toBe(true);
      expect(r.pending).toEqual([]);
      expect(Math.abs(r.meter.state.seconds - fixture.finalSeconds) / fixture.finalSeconds).toBeLessThanOrEqual(0.02);
      expect(Math.abs(r.liveSeconds() - fixture.finalSeconds) / fixture.finalSeconds).toBeLessThanOrEqual(0.02);
      expect(r.liveSeconds()).toBeCloseTo(r.meter.state.billed.weighted, 6);
      expect(r.reports.every((seconds) => seconds > 0)).toBe(true);
      const cents = (fixture.finalSeconds * 5) / 60;
      expect(Math.abs(r.cents() - cents) / cents).toBeLessThanOrEqual(0.02);
      expect(r.sent).toEqual([]);
    });
  }
});

describe("the cap", () => {
  it("lets the turn finish and closes only at the next session.paused", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny" });
    await r.meter.start();
    await r.event(0, "session.resumed", "r1");
    await r.usage(20_000, 20);
    await r.event(25_000, "session.paused", "p1");
    await r.event(30_000, "session.resumed", "r2");
    for (let s = 35; s <= 60; s += 5) await r.usage(s * 1000, s);
    expect(r.meter.state.cap).toEqual({ at: START + 60_000, seconds: 60, paused: false });
    expect(r.sent).toEqual([]);
    await r.usage(65_000, 65);
    await r.event(66_000, "session.paused", "p1");
    await r.usage(70_000, 70);
    expect(r.sent).toEqual([]);
    await r.event(72_000, "session.paused", "p2");
    expect(r.sent).toEqual([{ type: "session.close" }]);
    await r.step({ at: 73_000, event: { type: "session.closed", event_id: "c1", reason: "close_requested", usage: { seconds: 73 } } });
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(73);
    expect(r.sent).toHaveLength(1);
  });

  it("closes a session with maxSeconds once it has run that long by the clock", async () => {
    const r = rig({}, ["ok"], { maxSeconds: 120 });
    await r.meter.start();
    await r.event(0, "session.resumed", "r1");
    await r.usage(30_000, 30);
    expect(r.wake()).toBe(120_000);
    await r.advanceTo(119_999);
    expect(r.sent).toEqual([]);
    await r.advanceTo(120_000);
    expect(r.sent).toEqual([{ type: "session.close" }]);
    await r.advanceTo(200_000);
    expect(r.sent).toHaveLength(1);
  });

  it("closes a session with maxSeconds at once when its billed seconds reach the limit", async () => {
    const r = rig({}, ["ok"], { maxSeconds: 120 });
    await r.meter.start();
    await r.usage(10_000, 119);
    expect(r.sent).toEqual([]);
    await r.usage(11_000, 120);
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });

  it("closes once the grace period of session time has passed by snapshot", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny", CAP_GRACE_SECONDS: "60" });
    await r.meter.start();
    await r.usage(60_000, 60);
    expect(r.meter.state.cap).not.toBeNull();
    await r.usage(61_000, 115);
    expect(r.sent).toEqual([]);
    await r.usage(62_000, 120);
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });

  it("closes once the grace period has passed by the clock when no pause or snapshot comes", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny", CAP_GRACE_SECONDS: "60" });
    await r.meter.start();
    await r.usage(60_000, 60);
    expect(r.wake()).toBe(120_000);
    await r.advanceTo(119_999);
    expect(r.sent).toEqual([]);
    await r.advanceTo(120_000);
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });

  it("closes at once when the cap arrives while Live is already in Standby", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny" });
    await r.meter.start();
    await r.usage(40_000, 40);
    await r.event(45_000, "session.paused", "p1");
    expect(r.sent).toEqual([]);
    await r.usage(60_000, 60);
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });

  it("waits for the next reattach, not a past alarm, when the grace runs out while detached", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny", CAP_GRACE_SECONDS: "60" },
      ["ok", "failed", "failed", "failed", "failed", "failed", "failed", "ok"]);
    await r.meter.start();
    await r.usage(60_000, 60);
    expect(r.wake()).toBe(120_000);
    await r.step({ at: 70_000, drop: true });
    await r.advanceTo(125_000);
    expect(r.wake()).toBe(131_000);
    expect(r.sent).toEqual([]);
    await r.advanceTo(131_000);
    expect(r.attachedAt).toEqual([0, 70_000, 71_000, 73_000, 77_000, 85_000, 101_000, 131_000]);
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });
});

describe("the global daily cap (KAR-107)", () => {
  it("hangs up like a capped month once the day's spend reaches GLOBAL_DAILY_CENTS", async () => {
    const r = rig({ GLOBAL_DAILY_CENTS: "1" });
    await r.meter.start();
    await r.usage(6_000, 6);
    expect(r.meter.state.cap).toBeNull();
    await r.usage(12_000, 12);
    expect(r.meter.state.cap).toEqual({ at: START + 12_000, seconds: 12, paused: false });
    expect(r.liveSeconds()).toBe(12);
    await r.event(15_000, "session.paused", "p1");
    expect(r.sent).toEqual([{ type: "session.close" }]);
  });

  it("stops the hangup when a new UTC day lifts the cap before it lands", async () => {
    const r = rig({ GLOBAL_DAILY_CENTS: "1", CAP_GRACE_SECONDS: "86400" });
    await r.meter.start();
    await r.usage(12_000, 12);
    expect(r.meter.state.cap).not.toBeNull();
    await r.usage(12 * 3_600_000 + 1_000, 13);
    expect(r.meter.state.cap).toBeNull();
    await r.event(12 * 3_600_000 + 2_000, "session.paused", "p1");
    expect(r.sent).toEqual([]);
  });
});

interface BenchSession {
  scenario: string;
  finalSeconds: number;
  snapshots: { t: number; active_seconds: number; paused_seconds: number; seconds: number; final?: true }[];
}

/** Real GPT-Live sessions from JARA-47's cost bench: every usage snapshot OpenAI sent, and the seconds it billed. */
const bench: BenchSession[] = JSON.parse(readFileSync(new URL("./fixtures/live-bench-jara47.json", import.meta.url), "utf8"));

describe("billing", () => {
  it("bills OpenAI's billed seconds at the active rate, whatever the active/paused split says", async () => {
    const r = rig();
    await r.meter.start();
    await r.step({ at: 15_000, event: {
      type: "session.usage.updated", event_id: "u1", usage: { seconds: 15, active_seconds: 14, paused_seconds: 1 },
    } });
    await r.step({ at: 30_000, event: {
      type: "session.usage.updated", event_id: "u2", usage: { seconds: 18, active_seconds: 11, paused_seconds: 7 },
    } });
    expect(r.liveSeconds()).toBe(18);
    expect(r.cents()).toBeCloseTo(1.5, 6);
    await r.step({ at: 98_000, event: {
      type: "session.closed", event_id: "c1", usage: { seconds: 45, active_seconds: 11, paused_seconds: 34 },
    } });
    expect(r.liveSeconds()).toBe(45);
    expect(r.cents()).toBeCloseTo(3.75, 6);
  });

  it("meters every real bench session at what OpenAI billed it", async () => {
    expect(bench.length).toBeGreaterThanOrEqual(20);
    let real = 0;
    let metered = 0;
    for (const session of bench) {
      const r = rig();
      await r.meter.start();
      for (const [i, { t, final, ...usage }] of session.snapshots.entries()) {
        await r.step({ at: Math.round(t * 1000), event: {
          type: final ? "session.closed" : "session.usage.updated", event_id: `${session.scenario}-${i}`, usage,
        } });
      }
      expect(r.liveSeconds(), session.scenario).toBe(session.finalSeconds);
      expect(r.cents(), session.scenario).toBeCloseTo((session.finalSeconds * 5) / 60, 6);
      real += (session.finalSeconds * 5) / 60;
      metered += r.cents();
    }
    expect(metered / real).toBeCloseTo(1, 6);
  });
});

describe("reattaching", () => {
  it("keeps a capped close pending through a dropped socket and a restart, then bills the final usage", async () => {
    const r = rig({ TIERS: TINY, DEFAULT_TIER: "tiny" }, ["ok", "failed", "ok", "ok"]);
    await r.meter.start();
    await r.event(59_000, "session.paused", "p1");
    await r.usage(60_000, 60);
    expect(r.sent).toHaveLength(1);
    await r.step({ at: 61_000, drop: true });
    expect(r.meter.state.done).toBe(false);
    await r.advanceTo(62_000);
    expect(r.sent).toHaveLength(2);
    await r.usage(63_000, 63);
    expect(r.sent).toHaveLength(2);
    await r.restart();
    expect(r.sent).toHaveLength(3);
    await r.step({ at: 64_000, event: { type: "session.closed", usage: { seconds: 64 } } });
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(64);
    expect(r.wake()).toBeNull();
  });

  it("keeps the hold after sending a duration close and settles it when a reattach confirms the session is gone", async () => {
    const r = rig({}, ["ok", "ok", "gone"], { maxSeconds: 30 });
    r.openWithHold();
    await r.meter.start();
    await r.advanceTo(30_000);
    expect(r.sent).toHaveLength(1);
    expect(r.cents()).toBe(10);
    await r.step({ at: 31_000, drop: true });
    expect(r.sent).toHaveLength(2);
    expect(r.cents()).toBe(10);
    await r.step({ at: 32_000, drop: true });
    expect(r.meter.state.done).toBe(false);
    await r.advanceTo(33_000);
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(32);
    expect(r.cents()).toBeCloseTo(32 * 5 / 60);
    expect(r.unresolved()).toEqual([]);
    expect(r.wake()).toBeNull();
  });

  it("backs off and bounds reconnects even when a close stays pending", async () => {
    const r = rig({}, ["ok"], { maxSeconds: 30 });
    r.openWithHold();
    await r.meter.start();
    await r.step({ at: 31_000, drop: true });
    await r.advanceTo(30_000 + 86_400_000 - 1);
    expect(r.meter.state.done).toBe(false);
    expect(r.meter.state.closePending).toBe(true);
    await r.advanceTo(30_000 + 86_400_000);
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(31);
    expect(r.openSlots()).toBe(0);
    expect(r.unresolved()).toEqual([{ session_id: "live_fixture", observed_at: START + 31_000, seconds: 31 }]);
    expect(r.wake()).toBeNull();
  });

  it("latches a duration deadline while detached and backs off on repeated socket flaps", async () => {
    const r = rig({}, ["ok", "failed", "ok", "ok", "ok", "gone"], { maxSeconds: 30 });
    await r.meter.start();
    await r.step({ at: 29_500, drop: true });
    expect(r.wake()).toBe(30_000);
    await r.advanceTo(30_000);
    expect(r.meter.state.closePending).toBe(true);
    expect(r.sent).toHaveLength(0);
    await r.step({ at: 30_600, drop: true });
    expect(r.wake()).toBe(32_600);
    await r.step({ at: 32_700, drop: true });
    expect(r.wake()).toBe(36_700);
    await r.step({ at: 36_800, drop: true });
    expect(r.wake()).toBe(44_800);
    await r.advanceTo(44_800);
    expect(r.sent).toHaveLength(3);
    expect(r.attachedAt).toEqual([0, 29_500, 30_500, 32_600, 36_700, 44_800]);
    expect(r.meter.state.done).toBe(true);
  });

  it("retries a close on a silent sideband and stops at the close deadline without guessing usage", async () => {
    const r = rig({}, ["ok"], { maxSeconds: 30 });
    r.openWithHold();
    await r.meter.start();
    await r.usage(15_000, 15);
    await r.advanceTo(30_000);
    expect(r.sent).toHaveLength(1);
    await r.advanceTo(330_000);
    expect(r.sent).toHaveLength(2);
    await r.advanceTo(30_000 + 86_400_000);
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(15);
    expect(r.openSlots()).toBe(0);
    expect(r.unresolved()).toEqual([{ session_id: "live_fixture", observed_at: START + 15_000, seconds: 15 }]);
  });

  it.each(["before", "after"] as const)("books final usage at its cutoff with a UTC rollover after failure %s commit", async (when) => {
    const start = Date.UTC(2026, 10, 30, 23, 59, 0);
    const r = rig({}, ["ok"], {}, start);
    r.openWithHold();
    await r.meter.start();
    await r.usage(30_000, 30);
    r.failReport(when);
    await r.step({ at: 59_000, event: { type: "session.closed", usage: { seconds: 59 } } });
    await r.advanceTo(89_000);
    expect(r.ledger.usage(start).globalCents).toBeCloseTo(59 * 5 / 60);
    expect(r.ledger.usage(start + 89_000).globalCents).toBe(0);
    expect(r.ledger.liveStatus(INSTALL, start).liveSeconds).toBe(59);
    expect(r.ledger.liveStatus(INSTALL, start + 89_000).liveSeconds).toBe(0);
  });

  it("keeps an unresolved session's replay watermark after the age sweep when a ledger acknowledgement was lost", async () => {
    const r = rig();
    r.openWithHold();
    await r.meter.start();
    r.failReport("after");
    await r.step({ at: 30_000, event: { type: "session.closed", usage: { seconds: 30 } } });
    expect(r.cents()).toBe(2.5);
    const later = 8 * 86_400_000;
    r.elapseWithoutWake(later);
    r.openWithHold("live_next");
    r.ledger.addLiveUsage({ installID: INSTALL, sessionID: "live_next", weightedSeconds: 1, cents: 1, now: START + later });
    expect(r.unresolved()).toEqual([{ session_id: "live_fixture", observed_at: START + 30_000, seconds: 30 }]);
    await r.meter.alarm();
    expect(r.reports).toEqual([30, 30]);
    expect(r.cents()).toBe(2.5);
    expect(r.liveSeconds()).toBe(31);
    expect(r.unresolved()).toEqual([]);
  });

  it("surfaces an alarm-write failure and handles a subsequent invocation on the same queue", async () => {
    const r = rig({}, ["ok"], { maxSeconds: 30 });
    await r.meter.start();
    r.failWake();
    await expect(r.advanceTo(30_000)).rejects.toThrow("alarm write failed");
    expect(r.wake()).toBeNull();
    expect(r.meter.state.closePending).toBe(true);
    await r.meter.alarm();
    expect(r.wake()).toBe(330_000);
    await r.event(31_000, "session.closed", "final");
    expect(r.meter.state.done).toBe(true);
    expect(r.wake()).toBeNull();
  });

  it.each(["before", "after"] as const)("retries persisted final usage after a ledger error %s report commit", async (when) => {
    const r = rig();
    r.openWithHold();
    await r.meter.start();
    r.failReport(when);
    await r.step({ at: 30_000, event: { type: "session.closed", event_id: "final", usage: { seconds: 30 } } });
    expect(r.meter.state.done).toBe(false);
    expect(r.wake()).toBe(60_000);
    expect(r.openSlots()).toBe(1);
    if (when === "before") await r.advanceTo(60_000);
    else await r.restart();
    expect(r.reports).toEqual([30, 30]);
    expect(r.liveSeconds()).toBe(30);
    expect(r.cents()).toBe(2.5);
    expect(r.openSlots()).toBe(0);
    expect(r.wake()).toBeNull();
  });

  it.each(["before", "after"] as const)("retries hold cleanup after a ledger error %s close commit", async (when) => {
    const r = rig();
    r.openWithHold();
    await r.meter.start();
    r.failEnd(when);
    await r.event(1_000, "session.closed", "final");
    expect(r.wake()).toBe(31_000);
    expect(r.openSlots()).toBe(when === "before" ? 1 : 0);
    if (when === "before") await r.advanceTo(31_000);
    else await r.restart();
    expect(r.openSlots()).toBe(0);
    expect(r.cents()).toBe(0);
    expect(r.wake()).toBeNull();
  });

  it("backs off on the injected clock and keeps trying until OpenAI says the session is gone", async () => {
    const r = rig({}, ["ok", ...Array<Attach>(9).fill("failed"), "gone"]);
    await r.meter.start();
    await r.usage(10_000, 10);
    await r.step({ at: 12_000, drop: true });
    await r.advanceTo(600_000);
    expect(r.attachedAt).toEqual([0, 12_000, 13_000, 15_000, 19_000, 27_000, 43_000, 73_000, 103_000, 133_000, 163_000]);
    expect(r.meter.state.done).toBe(true);
    expect(r.meter.state.seconds).toBe(12);
    expect(r.liveSeconds()).toBe(12);
    expect(r.wake()).toBeNull();
  });

  it("charges only LIVE_SESSION_CENTS, and no minutes, for a session gone before its sideband ever attached", async () => {
    for (const attaches of [["gone"], ["failed", "failed", "gone"]] as Attach[][]) {
      const r = rig({}, attaches, { unattachedCents: 8 });
      await r.meter.start();
      await r.advanceTo(600_000);
      expect(r.meter.state.done).toBe(true);
      expect(r.liveSeconds()).toBe(0);
      expect(r.cents()).toBe(8);
      expect(r.reports).toEqual([0]);
    }
  });

  it("gives up a day after the drop when the sideband never comes back, billing to the drop", async () => {
    const r = rig({}, ["ok"]);
    await r.meter.start();
    await r.usage(10_000, 10);
    await r.step({ at: 12_000, drop: true });
    await r.advanceTo(12_000 + 86_400_000 - 1);
    expect(r.meter.state.done).toBe(false);
    await r.advanceTo(12_000 + 86_400_000 + 60_000);
    expect(r.meter.state.done).toBe(true);
    expect(r.liveSeconds()).toBe(12);
    expect(r.wake()).toBeNull();
  });

  it("ignores a stale socket's events after a reattach", async () => {
    const r = rig({}, ["ok", "ok"]);
    await r.meter.start();
    await r.usage(5_000, 5);
    const first = r.socket()!;
    await r.step({ at: 6_000, drop: true });
    await r.usage(8_000, 8);
    first.message(JSON.stringify({ type: "session.usage.updated", event_id: "stale", usage: { seconds: 500 } }));
    first.closed();
    await r.meter.idle();
    expect(r.attachedAt).toEqual([0, 6_000]);
    expect(r.liveSeconds()).toBe(8);
  });
});
