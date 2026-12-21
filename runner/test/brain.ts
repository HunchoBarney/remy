import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { Commands, Method, RunEvent, Up } from "../src/protocol.ts";

type Hello = Extract<Up, { type: "hello" }>;

/** Stands in for the Brain's Home object: stores events once and in order, and repeats a command until it's answered. */
export class Brain extends EventEmitter {
  readonly events = new Map<string, RunEvent[]>();
  readonly hellos: Hello[] = [];
  /** Every event frame that arrived, repeats included. */
  frames = 0;
  tokens = new Set(["ticket"]);
  private readonly waiting = new Map<string, { frame: string; settle: (reply: Extract<Up, { type: "reply" }>) => void }>();
  private server: Server | undefined;
  private sockets = new Set<WebSocket>();
  port = 0;
  private keys = 0;

  constructor() {
    super();
    this.setMaxListeners(0);
  }

  async listen(port = this.port, host = "127.0.0.1"): Promise<this> {
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      if (!this.tokens.has(String(request.headers.authorization).replace("Bearer ", ""))) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
    });
    server.listen(port, host);
    await once(server, "listening");
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
    return this;
  }

  get url(): string { return `ws://127.0.0.1:${this.port}/v1/runner`; }
  get connected(): boolean { return this.sockets.size > 0; }

  /** Cuts every connection without a goodbye, as a lost network does. */
  cut(): void { for (const ws of this.sockets) ws.terminate(); }

  /** Goes away: connections drop and new ones are refused until `listen`. */
  async down(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    const gone = server && once(server, "close");
    server?.close();
    this.cut();
    await gone;
  }

  async command<M extends Method>(method: M, params: Commands[M]["params"], key = `k${++this.keys}`): Promise<Commands[M]["result"]> {
    const frame = JSON.stringify({ type: "command", key, method, params });
    const reply = await new Promise<Extract<Up, { type: "reply" }>>((settle) => {
      this.waiting.set(key, { frame, settle });
      for (const ws of this.sockets) ws.send(frame);
    });
    if ("error" in reply) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.result as Commands[M]["result"];
  }

  of(runId: string): RunEvent[] { return this.events.get(runId) ?? []; }
  states(runId: string): unknown[] { return this.of(runId).filter((event) => event.kind === "state").map((event) => event.data.state); }

  /** The first stored event that fits, now or later. */
  async event(runId: string, fits: (event: RunEvent) => boolean, ms = 30_000): Promise<RunEvent> {
    const deadline = AbortSignal.timeout(ms);
    for (;;) {
      const found = this.of(runId).find(fits);
      if (found) return found;
      try { await once(this, "event", { signal: deadline }); }
      catch { throw new Error(`No such event for ${runId}. It has: ${JSON.stringify(this.of(runId).map((event) => [event.seq, event.kind, event.data]))}`); }
    }
  }
  state(runId: string, state: string, ms?: number): Promise<RunEvent> {
    return this.event(runId, (event) => event.kind === "state" && event.data.state === state, ms);
  }
  /** Waits for the run to end, however it ends. */
  async ended(runId: string, ms?: number): Promise<RunEvent["data"]> {
    return (await this.event(runId, (event) => event.kind === "state" && ["done", "failed", "stopped"].includes(String(event.data.state)), ms)).data;
  }

  private accept(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.on("close", () => this.sockets.delete(ws));
    ws.on("error", () => {});
    ws.on("message", (raw) => {
      const text = raw.toString();
      if (text === "ping") return ws.send("pong");
      const message = JSON.parse(text) as Up;
      if (message.type === "hello") {
        this.hellos.push(message);
        ws.send(JSON.stringify({ type: "welcome", protocol: 1, seen: Object.fromEntries(message.runs.map(({ runId }) => [runId, this.of(runId).length])) }));
        for (const { frame } of this.waiting.values()) ws.send(frame);
      } else if (message.type === "event") {
        const { event } = message;
        this.frames++;
        const stored = this.events.get(event.runId) ?? [];
        this.events.set(event.runId, stored);
        if (event.seq > stored.length + 1) throw new Error(`Gap in ${event.runId}: ${event.seq} after ${stored.length}`);
        if (event.seq === stored.length + 1) stored.push(event);
        ws.send(JSON.stringify({ type: "seen", runId: event.runId, seq: stored.length }));
        this.emit("event");
      } else {
        this.waiting.get(message.key)?.settle(message);
        this.waiting.delete(message.key);
      }
    });
  }
}
