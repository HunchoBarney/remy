import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import type { CoreCommand, CoreKind, CoreObjects, Request as Asked } from "../src/core-contract.ts";
import type { Sql } from "../src/memory.ts";
import type { RunnerStandIn } from "./runner-standin.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");
const { UnbilledHome } = await import("./unbilled-home.ts");

export const scriptedLab = (t: Parameters<typeof lab>[0], answer: Parameters<typeof lab>[1], env?: Record<string, unknown>) => lab(t, answer, env, UnbilledHome);

export type Item = Record<string, any>;
export const say = (text: string): Item => ({ type: "message", id: `msg_${crypto.randomUUID()}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
export const use = (name: string, args: object): Item => ({ type: "function_call", id: `fc_${crypto.randomUUID()}`, call_id: `call_${crypto.randomUUID()}`, name, arguments: JSON.stringify(args), status: "completed" });
export const words = (input: Item[]) => input.map((item) => item.output ?? (typeof item.content === "string" ? item.content : item.content?.map((part: any) => part.text).join("")) ?? "").join("\n---\n");
export const last = (input: Item[]) => words(input.slice(-1));
export interface Ask { model: string; input: Item[]; tools: Item[]; reasoning: { effort: string }; all: string }

const ACCOUNTS = [
  { id: "ca_home", status: "ACTIVE", user_id: "owner", toolkit: { slug: "gmail" }, state: { val: { displayName: "me@home.com" } } },
  { id: "ca_work", status: "ACTIVE", user_id: "owner", toolkit: { slug: "gmail" }, state: { val: { displayName: "me@work.com" } } },
  { id: "ca_cal", status: "ACTIVE", user_id: "owner", toolkit: { slug: "googlecalendar" } },
];

/** Node drops an abort for a request nothing holds, and then the client's four-minute timer keeps the test file open. */
const waiting = new Set<globalThis.Request>();

/** A home with a scripted model and Composio at the far end of its real clients. It can restart, losing everything but storage. */
export function lab(t: { after(run: () => void): void }, answer: (ask: Ask) => Item | Item[] | Response | Promise<Item | Item[] | Response>, env: Record<string, unknown> = {}, House: typeof Home = Home) {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = { exec: (query, ...bindings) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const asks: Ask[] = [];
  const ran: { tool: string; args: any; account?: string }[] = [];
  const work = new Set<Promise<unknown>>();
  const alarms: number[] = [];
  let respond: ((tool: string, signal?: AbortSignal | null) => Promise<Response> | undefined) | undefined;
  let sockets: any[] = [];
  const real = globalThis.fetch;
  const sessions = new Map<string, string>();
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const path = String(input).replace("https://backend.composio.dev/api/v3.1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path.startsWith("/connected_accounts?")) return Response.json({ items: ACCOUNTS });
    if (path === "/tool_router/session") {
      const id = `trs_${sessions.size}`;
      sessions.set(id, Object.values(body.connected_accounts ?? {}).flat()[0] as string);
      return Response.json({ session_id: id }, { status: 201 });
    }
    if (/\/toolkits\?/.test(path)) return Response.json({ items: [{ slug: "gmail", name: "Gmail", connected_account: { id: "ca_home" } }, { slug: "googlecalendar", name: "Google Calendar", connected_account: { id: "ca_cal" } }] });
    if (path.startsWith("/tools/")) return Response.json({ toolkit: { slug: path.split("/")[2].split("_")[0].toLowerCase(), name: path.includes("GMAIL") ? "Gmail" : "Google Calendar" } });
    if (path.endsWith("/execute")) {
      ran.push({ tool: body.tool_slug, args: body.arguments, account: sessions.get(path.split("/")[3]) });
      return await respond?.(body.tool_slug, init.signal) ?? Response.json({ result_type: "completed", data: { data: { messages: [{ subject: "Invoice due Friday" }] }, successful: true } });
    }
    return Response.json({ error: { message: `unexpected ${path}` } }, { status: 500 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const keys = async (request: globalThis.Request) => {
    const body = await request.json() as Ask;
    const ask = { ...body, all: words(body.input) };
    asks.push(ask);
    waiting.add(request);
    const reply = await Promise.race([answer(ask), new Promise<never>((_, reject) => { const stop = () => reject(request.signal.reason); request.signal.aborted ? stop() : request.signal.addEventListener("abort", stop); })]).finally(() => waiting.delete(request));
    if (reply instanceof Response) return reply;
    return Response.json({ id: "r", object: "response", status: "completed", output: [reply].flat(), usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 50 } } });
  };
  const directory = { spendCheck: async () => ({ held: 0 }), spendCharge: async () => {}, callsTake: async (_: string, __: string, count: number) => ({ granted: count }), milestone: async () => {}, homeInstalls: async () => [] };
  const make = () => new House({
    getWebSockets: () => sockets, waitUntil: (p: Promise<unknown>) => { const done = p.catch(() => {}).finally(() => work.delete(done)); work.add(done); },
    storage: {
      sql, setAlarm: async (at: number) => void alarms.push(at), getAlarm: async () => alarms.at(-1) ?? null, delete: async (key: string | string[]) => Array.isArray(key) ? key.filter((name) => stored.delete(name)).length : stored.delete(key), get: async (key: string) => stored.get(key),
      transactionSync: <T>(run: () => T): T => { db.exec("BEGIN"); try { const value = run(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; } },
      kv: { get: (key: string) => structuredClone(stored.get(key)), put: (key: string, value: unknown) => void stored.set(key, structuredClone(value)) },
      put: async (key: string | object, value?: unknown) => { typeof key === "string" ? stored.set(key, value) : Object.entries(key).forEach(([k, v]) => stored.set(k, v)); },
    },
  } as never, { CORE: "on", MODEL: "gpt-6.2-sol", KEYS: { fetch: keys }, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", COMPOSIO_API_KEY: "c", DIRECTORY: { idFromName: String, get: () => directory }, ...env } as never);
  let home: any;
  const it = {
    asks, ran, alarms,
    get core() { return home.core(); },
    get home() { return home; },
    onApp(next: typeof respond) { respond = next; },
    /** The window: opens, and closes with the app. */
    async open(capabilities = ["core.v1"]) {
      let attachment: Record<string, unknown> = { home: "owner", node: "a".repeat(64), conn: crypto.randomUUID() };
      const sent: any[] = [];
      const ws = { readyState: 1, sent, close: () => {}, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next: Record<string, unknown>) => { attachment = structuredClone(next); }, send: (message: string) => sent.push(JSON.parse(message)) };
      sockets = [ws];
      await home.webSocketMessage(ws, JSON.stringify({ type: "hello", device: "mac", tools: [], appOnly: true, runs: true, capabilities, timeZone: "UTC" }));
      return ws;
    },
    close() { sockets = []; },
    /** His Mac, which runs code. */
    async mac(standIn: RunnerStandIn, node = "b".repeat(64)) {
      let attachment: Record<string, unknown> = { home: "owner", node, conn: crypto.randomUUID() };
      const ws = { readyState: 1, close: () => {}, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next: Record<string, unknown>) => { attachment = structuredClone(next); },
        send: (message: string) => { const heard = JSON.parse(message); if (String(heard.type).startsWith("runner.")) queueMicrotask(() => standIn.hear(heard)); } };
      sockets.push(ws);
      await home.webSocketMessage(ws, JSON.stringify({ type: "hello", device: "mac", tools: [], appOnly: true, capabilities: ["runner.v1"], timeZone: "UTC" }));
      standIn.link = (message) => void home.webSocketMessage(ws, JSON.stringify(message));
      standIn.hello();
      await it.until(() => it.list("runner").some((runner) => runner.kind === "mac" && runner.online && runner.name === standIn.name), "the Mac");
      return it.list("runner").find((runner) => runner.kind === "mac" && runner.name === standIn.name)!.id;
    },
    restart() { home?.shared?.agents.end(); home = make(); },
    async change(command: CoreCommand) {
      const ws = sockets[0];
      const id = crypto.randomUUID();
      await home.webSocketMessage(ws, JSON.stringify({ type: "core.change", id, key: crypto.randomUUID(), command }));
      const reply = ws.sent.find((message: any) => message.id === id);
      assert.equal(reply.type, "core", JSON.stringify(reply));
      return reply;
    },
    object: <K extends CoreKind>(kind: K, id: string): CoreObjects[K] => home.core().store.need(kind, id),
    list: <K extends CoreKind>(kind: K, filter: object = {}): CoreObjects[K][] => home.core().store.all(kind, filter),
    log: (thread: string): any[] => home.core().store.events(thread, { limit: 200 }).events.map((event: any) => event.body),
    said: (thread: string): string[] => it.log(thread).flatMap((body) => (body.type === "message" && body.from === "agent" ? [body.text] : [])),
    async until(ready: () => unknown, what = "it") {
      for (let i = 0; i < 1000; i++) {
        if (ready()) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail(`waited too long for ${what}`);
    },
    ended: (thread: string) => it.until(() => !it.list("run", { thread }).some((run) => ["queued", "running", "needs_you"].includes(run.state)), "the run to end"),
    asked: async (n = 1): Promise<Asked[]> => { await it.until(() => it.list("request", { state: ["open"] }).length >= n, "a request"); return it.list("request", { state: ["open"] }); },
  };
  t.after(() => home?.shared?.agents.end());
  it.restart();
  return it;
}
export const tools = (ask: Ask) => ask.tools.map((tool) => tool.name ?? tool.type).sort();
