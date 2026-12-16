import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { sha256 } from "../src/homes.ts";
import { RequestReceipts } from "../src/request-receipts.ts";
import { memorySql } from "./sqlite.ts";

const worker = "export class DurableObject { constructor(ctx, env) { this.ctx=ctx; this.env=env; } } export class WorkerEntrypoint extends DurableObject {}";
registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(worker)}`, shortCircuit: true }
    : next(name, context),
});
const { Home } = await import("../src/index.ts");

type Frame = Record<string, any>;
type Model = (input: Frame, signal: AbortSignal) => Frame | Frame[] | Promise<Frame | Frame[]>;

export const say = (text: string) => ({
  type: "message", role: "assistant", id: randomUUID(), status: "completed", content: [{ type: "output_text", text }],
});

export const computer = (action: Frame | Frame[]) => ({
  type: "computer_call", id: randomUUID(), call_id: randomUUID(), status: "completed", pending_safety_checks: [],
  ...(Array.isArray(action) ? { actions: action } : { action }),
});

export const verdict = (achieved: boolean, settling = false) => say(JSON.stringify({
  achieved, settling, evidence: achieved ? "Selection visible" : settling ? "Visible loading indicator" : "Wrong selection",
}));

export function laboratory(model: Model) {
  const stored = new Map<string, unknown>();
  const work: Promise<unknown>[] = [];
  const sockets: Socket[] = [];
  const bodies: Frame[] = [];
  const sql = memorySql();
  const storage = {
    sql,
    get: async (k: string) => structuredClone(stored.get(k)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) stored.set(k as string, structuredClone(v));
    },
    delete: async (keys: string | string[]) => { for (const k of [keys].flat()) stored.delete(k); },
    setAlarm: async () => {},
  };
  const ctx = {
    storage, getWebSockets: () => sockets.filter((s) => s.readyState === 1),
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); void promise.catch(() => {}); },
  };
  const directory = {
    home: async () => "laboratory", deviceKey: async () => "registered", devices: async () => [],
    kindOf: async (_node: string, kind: string) => kind, runStarted: async () => {}, runWorking: async () => {},
    requestRecorded: async () => {}, milestone: async () => {}, spendCheck: async () => ({ held: 0 }),
    spendCharge: async () => {}, callsTake: async (_h: string, _s: string, n: number) => ({ granted: n }),
  };
  const KEYS = {
    fetch: async (request: Request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/usage") return Response.json({});
      if (pathname !== "/v1/responses") throw new Error(`Unexpected path: ${pathname}`);
      const body = await request.json() as Frame;
      bodies.push(body);
      const output = await model(body, request.signal);
      return Response.json({
        id: randomUUID(), object: "response", status: "completed", output: [output].flat(),
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      });
    },
  };
  const home = new Home(ctx as never, {
    KEYS, KEYS_URL: "https://keys.test", MODEL: "gpt-test", REQUEST_RECEIPTS: "on",
    DIRECTORY: { idFromName: () => "directory", get: () => directory },
  } as never);
  class Socket {
    attachment: Frame = {};
    sent: Frame[] = [];
    readyState = 1;
    outgoing?: (frame: Frame) => void;
    serializeAttachment(value: Frame) { this.attachment = structuredClone(value); }
    deserializeAttachment() { return structuredClone(this.attachment); }
    close() { this.readyState = 3; }
    send(raw: string) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      this.outgoing?.(frame);
    }
    last(type: string) { return this.sent.findLast((f) => f.type === type); }
    receive(frame: Frame) { return home.webSocketMessage(this as never, JSON.stringify(frame)); }
    request(id: string, text: string, fields: Frame = {}) {
      return this.receive({ type: "request", id, text, via: "voice", final: true, quiet: true, ...fields });
    }
  }
  async function connect(install = "synthetic-device") {
    const ws = new Socket();
    const node = await sha256(install);
    ws.attachment = {
      home: "laboratory", install, conn: randomUUID(), node, at: Date.now(),
      checked: Date.now(), keyed: true, registeredKey: "registered", receiptGeneration: new RequestReceipts(sql).open(node),
    };
    sockets.push(ws);
    return ws;
  }
  async function drain() {
    while (work.length) await Promise.all(work.splice(0));
  }
  return { home, bodies, stored, storage, sql, connect, drain };
}
