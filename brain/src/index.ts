import { DurableObject } from "cloudflare:workers";
import { type AgentInputItem, assistant, Runner, setTracingDisabled, system, user } from "@openai/agents";
import { type BrainEnv, buildAgent, type NodeLink, type NodeResult, type NodeTool, type Status, trimScreenshots, Turn } from "./agent.ts";
import { type AppAction, ComposioApps, ComposioError } from "./apps.ts";
import { OWNER, route, sha256 } from "./homes.ts";
import { keysClient, keysFetch, type KeysEnv, limitReply } from "./keys.ts";
import { itemText, type Memory, mentionsForgotten, SqlMemory } from "./memory.ts";
import { SupermemoryMemory } from "./supermemory.ts";
import { spoken } from "./tools/web-search.ts";

setTracingDisabled(true);

interface Env extends KeysEnv, BrainEnv {
  HOME: DurableObjectNamespace<Home>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  MODEL: string;
  /** Composio's project key; without it there are no cloud apps. */
  COMPOSIO_API_KEY?: string;
  /** Supermemory's key; without it memory is the home's SQLite facts alone. */
  SUPERMEMORY_API_KEY?: string;
}

/** Node → brain. */
type Inbound =
  | { type: "hello"; device: string; tools: NodeTool[]; time_zone?: string; screen?: boolean }
  | { type: "request"; id: string; text: string; apps?: string[] }
  | { type: "result"; id: string } & NodeResult
  | { type: "stop" };

/** The connection's device, from its hello, its home's name, and the install token its model calls bill to (none: the brain's own). Its tool list is too big for an attachment, so it lives in storage. */
interface Attachment { device: string; timeZone: string; screen: boolean; home?: string; install?: string }

const HISTORY_ITEMS = 30;
/** The conversation is dropped an hour after the last request. */
const HISTORY_TTL_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 30_000;
const NODE_TOOLS = "nodeTools";
/** Set only by the Worker on a connection it routed: the install token to bill, and the home's name. */
const BILLING = "x-remy-billing";
const HOME = "x-remy-home";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return new Response("Remy brain\n");
    if (pathname !== "/v1/node") return new Response("Not found\n", { status: 404 });
    const home = (name: string) => env.HOME.get(env.HOME.idFromName(name));
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
    const found = await route(request, {
      checkInstall: async (token) => {
        const reply = await keysFetch(env)(new Request(`${env.KEYS_URL}/v1/usage`, { headers: { authorization: `Bearer ${token}` } }));
        await reply.body?.cancel();
        return reply.status;
      },
      directory: { home: (install) => directory.home(install), bind: (install, name) => directory.bind(install, name) },
      ownsNode: (token) => home(OWNER).ownsNode(token),
    });
    if ("refused" in found) return new Response(`${found.reason}\n`, { status: found.refused });
    const headers = new Headers(request.headers);
    headers.delete(BILLING);
    if (found.install) headers.set(BILLING, found.install);
    headers.set(HOME, found.home);
    return home(found.home).fetch(new Request(request, { headers }));
  },
};

/** Which home each install belongs to, by the SHA-256 of its token. */
export class Directory extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS homes (install TEXT PRIMARY KEY, home TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  home(install: string): string | null {
    const row = this.sql.exec<{ home: string }>("SELECT home FROM homes WHERE install = ?", install).toArray()[0];
    return row?.home ?? null;
  }

  bind(install: string, home: string): string {
    this.sql.exec("INSERT OR IGNORE INTO homes (install, home, at) VALUES (?, ?, ?)", install, home, Date.now());
    return this.home(install) ?? home;
  }
}

/**
 * One home: its conversation, its connected devices and the one agent run
 * at a time. A new request stops the run in progress, so "no, not that
 * one" lands at once.
 */
export class Home extends DurableObject<Env> {
  private calls = new Map<string, (result: NodeResult) => void>();
  private turn?: Turn;
  private pending?: string;
  private pendingAction?: AppAction;
  private readonly facts = new SqlMemory(this.ctx.storage.sql);
  private memory?: { home: string; store: Memory };

  /** The home's memory: Supermemory over the SQLite facts when there's a key, the facts alone otherwise. */
  private memoryFor(home: string | undefined): Memory {
    if (!this.env.SUPERMEMORY_API_KEY || !home) return this.facts;
    if (this.memory?.home !== home) {
      this.memory = { home, store: new SupermemoryMemory(this.facts, this.env.SUPERMEMORY_API_KEY, home, (work) => this.ctx.waitUntil(work)) };
    }
    return this.memory.store;
  }

  /** Only the Worker reaches a home, after it has checked the connection. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
    for (const old of this.ctx.getWebSockets()) old.close(4000, "replaced by a new connection");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ install: request.headers.get(BILLING) ?? undefined, home: request.headers.get(HOME) ?? undefined } satisfies Partial<Attachment>);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Whether `token` is this home's node token, from the pairing before installs had homes. */
  async ownsNode(token: string): Promise<boolean> {
    const hash = await this.ctx.storage.get<string>("nodeTokenHash");
    return hash !== undefined && hash === (await sha256(token));
  }

  async alarm(): Promise<void> {
    const at = (await this.ctx.storage.get<number>("historyAt")) ?? 0;
    if (Date.now() - at >= HISTORY_TTL_MS) await this.ctx.storage.delete(["history", "historyAt"]);
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let message: Inbound;
    try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
    switch (message.type) {
      case "hello":
        await this.ctx.storage.put(NODE_TOOLS, message.tools ?? []);
        ws.serializeAttachment({
          ...(ws.deserializeAttachment() as Partial<Attachment> | null),
          device: message.device, timeZone: message.time_zone ?? "America/Los_Angeles",
          screen: message.screen !== false,
        } satisfies Attachment);
        ws.send(JSON.stringify({ type: "ready" }));
        break;
      case "result": {
        const resolve = this.calls.get(message.id);
        this.calls.delete(message.id);
        resolve?.(message);
        break;
      }
      case "stop":
        this.turn?.abort.abort();
        break;
      case "request":
        this.ctx.waitUntil(this.answer(ws, message.id, message.text, message.apps ?? []));
        break;
    }
  }

  async webSocketClose(): Promise<void> {
    for (const resolve of this.calls.values()) resolve({ ok: false, error: "The Mac disconnected." });
    this.calls.clear();
    this.turn?.abort.abort();
  }

  private async link(ws: WebSocket): Promise<NodeLink> {
    const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    return {
      device: attachment.device ?? "mac",
      tools: (await this.ctx.storage.get<NodeTool[]>(NODE_TOOLS)) ?? [],
      screen: attachment.screen ?? true,
      call: (tool, args) => new Promise<NodeResult>((resolve) => {
        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
          this.calls.delete(id);
          resolve({ ok: false, error: `${tool} took too long` });
        }, CALL_TIMEOUT_MS);
        this.calls.set(id, (result) => { clearTimeout(timer); resolve(result); });
        ws.send(JSON.stringify({ type: "call", id, tool, args }));
      }),
      status: (status: Status) => ws.send(JSON.stringify({ type: "status", ...status })),
    };
  }

  private async history(): Promise<AgentInputItem[]> {
    const at = (await this.ctx.storage.get<number>("historyAt")) ?? 0;
    if (Date.now() - at <= HISTORY_TTL_MS) return (await this.ctx.storage.get<AgentInputItem[]>("history")) ?? [];
    await this.ctx.storage.delete(["history", "historyAt"]);
    return [];
  }

  private async answer(ws: WebSocket, id: string, text: string, apps: string[]): Promise<void> {
    const started = Date.now();
    this.turn?.abort.abort();
    const link = await this.link(ws);
    const turn = new Turn(link, text);
    turn.pending = this.pending;
    turn.pendingAction = this.pendingAction;
    this.pending = undefined;
    this.pendingAction = undefined;
    this.turn = turn;
    const history = await this.history();
    const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    const timeZone = attachment.timeZone ?? "America/Los_Angeles";
    const memory = this.memoryFor(attachment.home);
    const cloud = this.env.COMPOSIO_API_KEY && attachment.home
      ? new ComposioApps(this.env.COMPOSIO_API_KEY, attachment.home, {
        get: () => this.ctx.storage.get<string>("composioSessionAll"),
        put: (id) => (id ? this.ctx.storage.put("composioSessionAll", id) : this.ctx.storage.delete("composioSessionAll").then(() => {})),
      })
      : undefined;
    const agent = buildAgent(keysClient(this.env, attachment.install), this.env.MODEL, turn, this.env, timeZone, memory, cloud);
    const facts = await memory.context(text);
    const runner = new Runner({
      tracingDisabled: true,
      callModelInputFilter: ({ modelData }) => ({ ...modelData, input: trimScreenshots(modelData.input) }),
    });
    link.status({ state: "thinking" });
    let reply: string;
    let state: "done" | "confirm" | "error" = "done";
    try {
      const notes = [facts, apps.length ? `Open apps on the Mac: ${apps.join(", ")}.` : ""].filter(Boolean).join("\n\n");
      const result = await runner.run(agent, [...history, ...(notes ? [system(notes)] : []), user(text)], { signal: turn.abort.signal, maxTurns: 40 });
      reply = spoken(String(result.finalOutput ?? "")) || "Done.";
    } catch (error) {
      if (turn.consent) {
        reply = turn.consent;
        state = "confirm";
        this.pending = turn.consent;
        this.pendingAction = turn.consentAction;
      } else if (turn.abort.signal.aborted) {
        if (this.turn !== turn) return;
        reply = "Okay, I stopped.";
      } else {
        const status = (error as { status?: unknown } | null | undefined)?.status;
        console.error(JSON.stringify({
          event: "run_failed",
          error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error",
          ...(typeof status === "number" ? { status } : {}),
        }));
        reply = limitReply(error) ?? "Sorry, that didn't work.";
        state = "error";
      }
    }
    if (this.turn === turn) this.turn = undefined;
    const items: AgentInputItem[] = [user(text)];
    if (turn.actions.length) items.push(system(`What Remy did on the ${link.device}: ${turn.actions.join("; ")}`));
    items.push(assistant(reply));
    const kept = turn.forgotAll ? [] : [...history, ...items].filter((item) => !mentionsForgotten(itemText(item), turn.forgotten));
    if (state === "done" && !turn.forgotAll && !turn.forgotten.length) memory.learn(`user: ${text}\nassistant: ${reply}`, timeZone, turn.remembered);
    await this.ctx.storage.put({ history: kept.slice(-HISTORY_ITEMS), historyAt: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + HISTORY_TTL_MS);
    const ms = Date.now() - started;
    console.log(JSON.stringify({ event: "answered", ms, state, steps: turn.actions.length }));
    ws.send(JSON.stringify({ type: "reply", id, text: reply, state, ms, actions: turn.actions }));
  }
}
