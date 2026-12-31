import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { test } from "./harness.ts";

type Json = Record<string, any>;
const RUNNER = "dev_test";
const brain = process.env.REMY_BRAIN ?? fileURLToPath(new URL("../../brain", import.meta.url));
const core = join(brain, "src", "core", "core.ts");
/** The Brain's core and its own packages are here. */
export const hasCore = existsSync(join(brain, "src", "core", "runners.ts")) && existsSync(join(brain, "node_modules", "zod"));

/** The Brain's real core (brain/src/core) with SQLite in memory, and a WebSocket where a device would connect. `from` is a bundle of it, for a Node that can't run its TypeScript. */
export async function coreBrain(from = core, kind: "pc" | "mac" = "pc", subscription = false, clock?: () => number) {
  const { Core } = await import(pathToFileURL(from).href);
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings); return { toArray: () => rows }; } };
  const transaction = (work: () => unknown) => {
    db.exec("BEGIN");
    try { const value = work(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  let socket: WebSocket | undefined;
  let pc: { id: string; heard: Json[] } | undefined;
  const heard: Json[] = [], reviewUpdates: Json[] = [];
  let holdRead: ((message: Json, respond: () => void) => boolean) | undefined;
  const open = () => new Core(sql, transaction, () => [{
    logs: [], send(message: Json) { if (message.type === "core.review") reviewUpdates.push(message); },
  }], {
    online: () => [...(socket ? [RUNNER] : []), ...(pc ? [pc.id] : [])],
    send: (runner: string, message: object) => {
      if (pc?.id === runner) { pc.heard.push(message); return true; }
      if (runner !== RUNNER || !socket) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
  }, clock, subscription ? { billing: "api", schedules: !!clock, due() {}, wake() {}, over() {}, wait() { throw new Error("Unexpected server work"); } } : undefined);
  let it = open();
  let server: Server;
  const listen = async (port = 0) => {
    server = createServer();
    new WebSocketServer({ server }).on("connection", (ws) => {
      socket = ws;
      brainEnd.connections++;
      ws.on("message", (raw) => {
        if (raw.toString() === "ping") return ws.send("pong");
        if (brainEnd.deaf) return;
        const message = JSON.parse(raw.toString());
        if (brainEnd.loseFailure && message.type === "runner.accept" && message.error) {
          brainEnd.loseFailure = false;
          return;
        }
        heard.push(message);
        if (message.type === "runner.read" && holdRead?.(message, () => {
          if (socket === ws) it.runners.handle(RUNNER, kind, message);
        })) return;
        it.runners.handle(RUNNER, kind, message);
      });
      ws.on("close", () => { if (socket === ws) { socket = undefined; it.runners.gone(RUNNER); } });
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  };
  await listen();
  const { port } = server!.address() as AddressInfo;
  const change = (command: Json): Json => {
    const reply = it.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command }, "app");
    if (reply.type !== "core") throw new Error(JSON.stringify(reply));
    return reply;
  };
  const wait = async <T>(what: string, find: () => T | undefined | false): Promise<T> => {
    for (const until = Date.now() + 30_000; Date.now() < until; await sleep(20)) {
      const found = find();
      if (found) return found;
    }
    throw new Error(`Never: ${what}. ${JSON.stringify(it.store.all("run"))}`);
  };
  const brainEnd = {
    /** Hears nothing a runner says, and doesn't know it. */
    deaf: false,
    connections: 0,
    loseFailure: false,
    reopenHome() { it = open(); },
    url: `ws://127.0.0.1:${port}`, heard, reviewUpdates, change, wait, listen: () => listen(port),
    readyPlan: (project: string, agent: string) => it.store.change(() => it.store.add("plan", {
      id: "pln_" + crypto.randomUUID(), project, title: "Three tasks", goal: "Repair the sample project.", state: "ready",
      pieces: ["A", "B", "C"].map((id, i) => ({ id, title: "Task " + id, text: "Do " + id + ".", agent: i === 1 ? agent : "remy", runner: RUNNER, after: i ? [i === 1 ? "A" : "B"] : [] })),
    })).value,
    tick: () => it.agents.tick(),
    online: () => wait("online", () => it.store.get("runner", RUNNER)?.online),
    standInPC(id: string, folders: { folder: string; name: string; repo: string }[]): Json[] {
      const heard: Json[] = [];
      pc = { id, heard };
      it.runners.handle(id, "pc", { type: "runner.hello", name: "Stand-in PC", engines: ["codex"], parallel: 1, folders, runs: [] });
      return heard;
    },
    offline: () => wait("offline", () => it.store.get("runner", RUNNER)?.online === false),
    holdFileRead(file: string, offset: number) {
      const arrived = new EventEmitter();
      let pending: { read: string; respond: () => void } | undefined;
      holdRead = (message, respond) => {
        if (message.file !== file || message.offset !== offset) return false;
        pending = { read: message.read, respond };
        arrived.emit("read", pending.read);
        return true;
      };
      return {
        async reached(): Promise<string> {
          return pending?.read ?? (await once(arrived, "read", { signal: AbortSignal.timeout(30_000) }))[0];
        },
        release() {
          holdRead = undefined;
          pending?.respond();
        },
      };
    },
    async down() {
      const gone = once(server, "close");
      server.close();
      socket?.terminate();
      await gone;
    },
    /** The Brain goes, and one that knows only what was stored comes back. */
    async restart() {
      await brainEnd.down();
      it = open();
      await listen(port);
    },
    get: (kind: string, id: string): Json => it.store.need(kind, id),
    review: (run: string): string | undefined => {
      const reply = it.handle({ type: "core.get", id: "review", query: { op: "sync", revision: it.store.revision } }, "app");
      return reply.type === "core" ? reply.reviews?.find(([id]: [string, unknown]) => id === run)?.[1][1] : undefined;
    },
    /** What the runner hasn't answered yet. */
    orders: (): Json[] => it.store.orders(RUNNER),
    all: (kind: string): Json[] => it.store.all(kind),
    runs: (thread: string): Json[] => it.store.all("run", { thread }).reverse(),
    results: (thread: string): Json[] => it.store.all("result", { thread }),
    requests: (): Json[] => it.store.all("request", { state: ["open"] }),
    log: (thread: string): Json[] => it.store.events(thread, { limit: 200 }).events.map((event: Json) => event.body),
    ended: (run: string): Promise<Json> => wait(`${run} ended`, () => { const now = it.store.get("run", run); return ["done", "failed", "stopped"].includes(now.state) && now; }),
    fetch: (result: string, offset = 0): Promise<Json> => it.fetch({ type: "core.fetch", id: "f", result, offset }),
    /** What a step of a run printed or changed. Without `step`, what all of its commands printed. */
    read: (run: string, step?: string, offset = 0): Promise<Json> => it.fetch({ type: "core.fetch", id: "f", run, ...(step && { step }), offset }),
    project: (repo: Json = {}): string => change({ op: "project.create", project: { name: "App", repos: [{ repo: "owner/app", default_branch: "main", checks: [test], ...repo }] } }).made,
    thread: (project: string, text: string, more: Json = {}): string => change({ op: "thread.create", project, runner: RUNNER, title: "Fix the sum", text, ...more }).made,
  };
  return brainEnd;
}
