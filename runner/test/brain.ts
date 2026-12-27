import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { Grant } from "../src/gateway.ts";
import type { Commands, Method, RunEvent, Up } from "../src/protocol.ts";

type Hello = Extract<Up, { type: "hello" }>;

/** Stands in for the Brain's Home object: stores events once and in order, and repeats a command until it's answered. */
export class Brain extends EventEmitter {
  readonly events = new Map<string, RunEvent[]>();
  readonly hellos: Hello[] = [];
  /** What is in the files that came with a run, by id. */
  readonly files = new Map<string, Buffer>();
  /** Every event frame that arrived, repeats included. */
  frames = 0;
  tokens = new Set(["ticket"]);
  /** A code that adds a computer, and what each one's gateway shows to ask about Git. */
  code = "AAAA-BBBB-CCCC";
  readonly joined: { name: string; kind: string; runner: string }[] = [];
  /** How many more answers to a join break off halfway. */
  broken = 0;
  /** What a join is answered instead, once for each. */
  readonly garbled: string[] = [];
  /** Closes each connection instead of taking its hello, as the real one does when a message wasn't taken. */
  busy = false;
  commandsInWelcome = false;
  /** Welcomes it first, and closes at the next message. */
  picky = false;
  private readonly secrets = new Map<string, string>();
  grant: (runId: string, refused: boolean) => Promise<Grant | string> = async () => "Remy isn't running that.";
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
    const server = createServer((request, response) => void this.serve(request, response));
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      if (!this.knows(request, "key")) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
    });
    server.listen(port, host);
    await once(server, "listening");
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
    return this;
  }

  /** Whether it shows a sign-in's secret: the runner's `key`, or its gateway's `git`. */
  private knows(request: IncomingMessage, which: "key" | "git"): boolean {
    const token = String(request.headers.authorization).replace("Bearer ", "");
    if (which === "key" && this.tokens.has(token)) return true;
    const [runner, secret = ""] = token.split(".");
    return this.secrets.get(`${runner} ${which}`) === createHash("sha256").update(secret).digest("hex");
  }

  /** A computer he took away in Remy. */
  remove(runner: string): void {
    for (const which of ["key", "git"]) this.secrets.delete(`${runner} ${which}`);
    for (const ws of this.sockets) ws.close(4001, "removed");
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text = "";
    for await (const chunk of request) text += chunk;
    const say = (status: number, body: unknown) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/v1/runner") return say(this.knows(request, "key") ? 426 : 401, {});
    const asked = JSON.parse(text);
    if (request.url === "/v1/runner/join") {
      if (asked.code !== this.code) return say(404, { error: "unknown_code" });
      const again = this.joined.find(({ runner }) => this.secrets.get(`${runner} key`) === asked.key);
      const runner = again?.runner ?? `rnr_${String(this.joined.length + 1).padStart(32, "0")}`;
      if (!again) this.joined.push({ name: asked.name, kind: asked.kind, runner });
      for (const which of ["key", "git"]) this.secrets.set(`${runner} ${which}`, asked[which]);
      if (this.broken-- > 0) {
        response.writeHead(201, { "content-type": "application/json", "content-length": 100 });
        response.write('{"runner":', () => response.destroy());
        return;
      }
      const wrong = this.garbled.shift();
      if (wrong !== undefined) return void response.writeHead(201).end(wrong);
      return say(201, { runner });
    }
    if (request.url !== "/v1/runner/git") return say(404, {});
    if (!this.knows(request, "git")) return say(401, { detail: "Unknown runner." });
    try {
      const grant = await this.grant(asked.run, asked.refused === true);
      return typeof grant === "string" ? say(404, { detail: grant }) : say(200, grant);
    } catch { return say(503, { detail: "Later." }); }
  }

  get url(): string { return `ws://127.0.0.1:${this.port}/v1/runner`; }
  get connected(): boolean { return this.sockets.size > 0; }

  /** Cuts every connection without a goodbye, as a lost network does. */
  cut(): void { for (const ws of this.sockets) ws.terminate(); }

  /** What a second copy of the runner does to the first. */
  replace(): void { for (const ws of this.sockets) ws.close(4000, "replaced"); }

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
      if (this.picky && message.type !== "hello") return ws.close(1013, "not taken");
      if (message.type === "hello") {
        this.hellos.push(message);
        if (this.busy) return ws.close(1013, "busy");
        const commands = this.commandsInWelcome ? [...this.waiting.values()].map(({ frame }) => JSON.parse(frame)) : undefined;
        ws.send(JSON.stringify({ type: "welcome", protocol: 1, seen: Object.fromEntries(message.runs.map(({ runId }) => [runId, this.of(runId).length])), commands }));
        if (!commands) for (const { frame } of this.waiting.values()) ws.send(frame);
      } else if (message.type === "event") {
        const { event } = message;
        this.frames++;
        const stored = this.events.get(event.runId) ?? [];
        this.events.set(event.runId, stored);
        if (event.seq > stored.length + 1) throw new Error(`Gap in ${event.runId}: ${event.seq} after ${stored.length}`);
        if (event.seq === stored.length + 1) stored.push(event);
        ws.send(JSON.stringify({ type: "seen", runId: event.runId, seq: stored.length }));
        this.emit("event");
      } else if (message.type === "file") {
        ws.send(JSON.stringify({ type: "file", read: message.read, data: this.files.get(message.file)!.subarray(message.offset).toString("base64") }));
      } else if (message.type === "reply") {
        this.waiting.get(message.key)?.settle(message);
        this.waiting.delete(message.key);
      }
    });
  }
}
