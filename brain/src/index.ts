import { DurableObject } from "cloudflare:workers";
import { type AgentInputItem, assistant, Runner, setTracingDisabled, system, user } from "@openai/agents";
import { type BrainEnv, buildAgent, type NodeLink, type NodeResult, type NodeTool, type Status, trimScreenshots, Turn } from "./agent.ts";
import { keysClient, type KeysEnv } from "./keys.ts";
import { factsNote, itemText, type Memory, mentionsForgotten, SqlMemory } from "./memory.ts";
import { spoken } from "./tools/web-search.ts";

setTracingDisabled(true);

interface Env extends KeysEnv, BrainEnv {
  HOME: DurableObjectNamespace<Home>;
  MODEL: string;
  PAIR_CODE?: string;
}

/** Node → brain. */
type Inbound =
  | { type: "hello"; device: string; tools: NodeTool[]; time_zone?: string; screen?: boolean }
  | { type: "request"; id: string; text: string; apps?: string[] }
  | { type: "result"; id: string } & NodeResult
  | { type: "stop" };

interface Attachment { device: string; tools: NodeTool[]; timeZone: string; screen: boolean }

const HISTORY_ITEMS = 30;
const HISTORY_IDLE_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 30_000;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    // One home for now: the owner's. Accounts and more homes come with sign-in.
    const home = env.HOME.get(env.HOME.idFromName("owner"));
    if (pathname === "/v1/pair" && request.method === "POST") return home.fetch(request);
    if (pathname === "/v1/node") return home.fetch(request);
    if (pathname === "/") return new Response("Remy brain\n");
    return new Response("Not found\n", { status: 404 });
  },
};

/**
 * One home: its conversation, its connected devices and the one agent run
 * at a time. A new request stops the run in progress, so "no, not that
 * one" lands at once.
 */
export class Home extends DurableObject<Env> {
  private calls = new Map<string, (result: NodeResult) => void>();
  private turn?: Turn;
  private pending?: string;
  private readonly memory: Memory = new SqlMemory(this.ctx.storage.sql);

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/pair") return this.pair(request);
    const hash = await this.ctx.storage.get<string>("nodeTokenHash");
    if (!hash || hash !== (await sha256(bearer(request)))) return new Response("Unknown node\n", { status: 401 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
    for (const old of this.ctx.getWebSockets()) old.close(4000, "replaced by a new connection");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Trades the one-time PAIR_CODE secret for this home's node token. A code works once. */
  private async pair(request: Request): Promise<Response> {
    const { code } = (await request.json().catch(() => ({}))) as { code?: string };
    const expected = this.env.PAIR_CODE;
    if (!expected || typeof code !== "string" || code !== expected) return new Response("Wrong code\n", { status: 403 });
    const used = await sha256(code);
    if ((await this.ctx.storage.get<string>("pairCodeUsed")) === used) return new Response("Code already used\n", { status: 409 });
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await this.ctx.storage.put({ nodeTokenHash: await sha256(token), pairCodeUsed: used });
    return Response.json({ token });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let message: Inbound;
    try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
    switch (message.type) {
      case "hello":
        ws.serializeAttachment({
          device: message.device, tools: message.tools ?? [], timeZone: message.time_zone ?? "America/Los_Angeles",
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

  private link(ws: WebSocket): NodeLink {
    const attachment = (ws.deserializeAttachment() ?? { device: "mac", tools: [], timeZone: "America/Los_Angeles", screen: true }) as Attachment;
    return {
      device: attachment.device,
      tools: attachment.tools,
      screen: attachment.screen,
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
    if (Date.now() - at > HISTORY_IDLE_MS) return [];
    return (await this.ctx.storage.get<AgentInputItem[]>("history")) ?? [];
  }

  private async answer(ws: WebSocket, id: string, text: string, apps: string[]): Promise<void> {
    const started = Date.now();
    this.turn?.abort.abort();
    const link = this.link(ws);
    const turn = new Turn(link, text);
    turn.pending = this.pending;
    this.pending = undefined;
    this.turn = turn;
    const history = await this.history();
    const timeZone = ((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).timeZone ?? "America/Los_Angeles";
    const agent = buildAgent(keysClient(this.env), this.env.MODEL, turn, this.env, timeZone, this.memory);
    const facts = factsNote(await this.memory.recall(text, 15));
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
      } else if (turn.abort.signal.aborted) {
        if (this.turn !== turn) return;
        reply = "Okay, I stopped.";
      } else {
        console.error("run failed", error);
        reply = "Sorry, that didn't work.";
        state = "error";
      }
    }
    if (this.turn === turn) this.turn = undefined;
    const items: AgentInputItem[] = [user(text)];
    if (turn.actions.length) items.push(system(`What Remy did on the ${link.device}: ${turn.actions.join("; ")}`));
    items.push(assistant(reply));
    const kept = [...history, ...items].filter((item) => !mentionsForgotten(itemText(item), turn.forgotten));
    await this.ctx.storage.put({ history: kept.slice(-HISTORY_ITEMS), historyAt: Date.now() });
    const ms = Date.now() - started;
    console.log(JSON.stringify({ event: "answered", ms, state, steps: turn.actions.length }));
    ws.send(JSON.stringify({ type: "reply", id, text: reply, state, ms, actions: turn.actions }));
  }
}
