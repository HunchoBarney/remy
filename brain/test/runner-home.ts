import { DatabaseSync } from "node:sqlite";
import type { RunnerOutbound } from "../src/core-contract.ts";

export const HOME = "acct_a", RUNNER = `rnr_${"1".repeat(32)}`;

/** A home whose memory can be lost, and a gate that is only what the home may ask of it. */
export function runnerHome(Home: any, env: object = {}, name = HOME) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings); return { toArray: () => rows }; } };
  const kept = new Map<string, unknown>([["homeName", name]]), kv = new Map<string, unknown>();
  const heard: RunnerOutbound[] = [], work: Promise<unknown>[] = [], sent: any[] = [];
  let up = true;
  let attachment: Record<string, unknown> = { home: name, node: "a".repeat(64), conn: "1", keyed: true };
  const ws = { readyState: 1, close() {}, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next: any) => { attachment = structuredClone(next); }, send: (text: string) => sent.push(JSON.parse(text)) };
  const gate = {
    send: async (_: string, message: RunnerOutbound) => { if (up) heard.push(message); return up; },
    invite: async () => ({ code: "AAAA-BBBB-CCCC", expires: 1 }), remove: async () => {}, clear: async (name: string) => void cleared.push(name),
  };
  const cleared: string[] = [];
  const ctx = {
    id: { equals: (other: unknown) => other === name },
    getWebSockets: () => [ws], waitUntil: (p: Promise<unknown>) => work.push(p.catch(() => {})),
    storage: {
      sql, setAlarm: async () => {}, delete: async () => true, get: async (key: string) => kept.get(key), put: async (key: string, value: unknown) => void kept.set(key, value),
      kv: { get: (key: string) => structuredClone(kv.get(key)), put: (key: string, value: unknown) => void kv.set(key, structuredClone(value)) },
      transactionSync: (run: () => unknown) => { db.exec("BEGIN"); try { const value = run(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; } },
    },
  };
  const all = { CORE: "on", RUNNERS: "on", RUNNER_GATE: { idFromName: String, get: () => gate }, DIRECTORY: { idFromName: String, get: () => ({ milestone: async () => {}, homeInstalls: async () => [] }) }, ...env };
  const make = () => new Home(ctx, all);
  const it = {
    home: make(), heard, sent, sql, cleared,
    restart() { it.home = make(); },
    link(on: boolean) { up = on; },
    /** Its runner does one thing in a thread, and is told to start it. */
    async busy(): Promise<string> {
      await it.home.runnerAdded(RUNNER, "His PC", "pc");
      await it.hello();
      it.core().change((work: any) => work.createThread({ id: "thr_1", title: "Fix it", runner: RUNNER }));
      return it.core().change((work: any) => work.startRun("thr_1", { text: "Fix it", runner: RUNNER })).value.id;
    },
    set keyed(on: boolean) { attachment = { ...attachment, keyed: on }; },
    async settle() { while (work.length) await work.shift(); },
    core: () => it.home.core(),
    say: async (message: object) => { await it.home.webSocketMessage(ws, JSON.stringify(message)); await it.settle(); return sent.at(-1); },
    hello: (runs: object[] = []) => it.home.runnerSays(RUNNER, "pc", { type: "runner.hello", name: "His PC", engines: ["codex"], parallel: 2, folders: [], runs }),
  };
  return it;
}
