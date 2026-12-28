import { DurableObject } from "cloudflare:workers";
import type { Runner, RunnerCommand, RunnerInbound, RunnerOutbound } from "./core-contract.ts";
import { bearer, sha256 } from "./homes.ts";
import { LINK_ALPHABET } from "./links.ts";
import type { Sql } from "./memory.ts";

/**
 * How a computer that only runs work gets in (docs/core-protocol.md, "Adding a computer"). It has a sign-in of its own
 * that opens this socket and nothing else: its messages reach its home only as `runner.*`, and none of the home's other
 * messages ever pass here. The gateway that does Git for it has a second one, good only for asking about a run's Git.
 */

type Kind = Extract<Runner["kind"], "pc" | "cloud">;
export interface RunnerHome {
  runnerAdded(runner: string, name: string, kind: Kind): Promise<void>;
  /** False when the message wasn't taken, so the runner has to connect and say it again. */
  runnerSays(runner: string, kind: Kind, message: RunnerInbound): Promise<boolean>;
  runnerDropped(runner: string): Promise<void>;
  runnerGit(runner: string, run: string, refused: boolean): Promise<RunnerGrant>;
}
/** What one run may do with Git, or why not. 503 is worth asking again. */
export type RunnerGrant = { repo: string; branch: string; access: "read" | "write"; token: string; expiresAt: number } | RunnerRefusal;
export type RunnerRefusal = { status: 403 | 404 | 503; detail: string };
interface Env { HOME: DurableObjectNamespace<DurableObject & RunnerHome> }

export const CODE_MS = 10 * 60 * 1000;
const CODE_CHARS = 12;
const CODES_PER_HOUR = 10;
const MAX_RUNNERS = 20;
const MAX_MESSAGE = 4 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;
/** The start of the id of every runner that got in here, and of no other. */
export const GATED = "rnr_";
export const RUNNER_TOKEN = /^(rnr_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const HASH = /^[0-9a-f]{64}$/;

export interface Known { id: string; home: string; name: string; kind: Kind }
export type Invited = { code: string; expires: number } | { error: "rate_limited" | "too_many" };
export type Joined = { runner: Known; fresh: boolean } | { error: "invalid" | "unknown_code" | "used_up" };

/** The codes and the runners' sign-ins. Neither is kept as itself, only its SHA-256. */
export class RunnerSignIns {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS runner_codes (code TEXT PRIMARY KEY, home TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL, runner TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS runners (id TEXT PRIMARY KEY, home TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, git TEXT, at INTEGER NOT NULL)");
  }

  /** A code he types on the computer. It takes the place of the home's last unused one. */
  async invite(home: string, now = Date.now()): Promise<Invited> {
    const code = [...crypto.getRandomValues(new Uint8Array(CODE_CHARS))].map((byte) => LINK_ALPHABET[byte % LINK_ALPHABET.length]).join("");
    const hash = await sha256(code);
    this.sql.exec("DELETE FROM runner_codes WHERE at < ?", now - HOUR);
    const count = (query: string, ...values: unknown[]) => Number(this.sql.exec(query, ...values as string[]).toArray()[0]?.n);
    if (count("SELECT COUNT(*) AS n FROM runner_codes WHERE home = ?", home) >= CODES_PER_HOUR) return { error: "rate_limited" };
    if (count("SELECT COUNT(*) AS n FROM runners WHERE home = ?", home) >= MAX_RUNNERS) return { error: "too_many" };
    this.sql.exec("UPDATE runner_codes SET expires = 0 WHERE home = ? AND runner IS NULL", home);
    this.sql.exec("INSERT INTO runner_codes (code, home, at, expires) VALUES (?, ?, ?, ?)", hash, home, now, now + CODE_MS);
    return { code: code.replace(/.{4}(?=.)/g, "$&-"), expires: now + CODE_MS };
  }

  /**
   * The computer makes its own sign-in and sends only the SHA-256 of its secrets, so nothing that comes back is worth
   * stealing, and asking again after a lost answer gets the same one.
   */
  async join(asked: unknown, now = Date.now()): Promise<Joined> {
    const { code, name, kind, key, git } = (asked ?? {}) as Record<string, unknown>;
    const typed = typeof code === "string" ? code.toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
    const called = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
    if (!called || (kind !== "pc" && kind !== "cloud") || typeof key !== "string" || !HASH.test(key) || (git !== undefined && (typeof git !== "string" || !HASH.test(git) || git === key))) return { error: "invalid" };
    if (typed.length !== CODE_CHARS) return { error: "unknown_code" };
    const hash = await sha256(typed);
    const row = this.sql.exec("SELECT home, expires, runner FROM runner_codes WHERE code = ?", hash).toArray()[0];
    if (!row) return { error: "unknown_code" };
    if (Number(row.expires) < now) return { error: "used_up" };
    if (row.runner !== null) {
      const known = this.check(row.runner as string, key);
      return known ? { runner: known, fresh: false } : { error: "used_up" };
    }
    const runner: Known = { id: `${GATED}${crypto.randomUUID().replaceAll("-", "")}`, home: row.home as string, name: called, kind };
    this.sql.exec("INSERT INTO runners (id, home, name, kind, key, git, at) VALUES (?, ?, ?, ?, ?, ?, ?)", runner.id, runner.home, runner.name, runner.kind, key, git ?? null, now);
    this.sql.exec("UPDATE runner_codes SET runner = ? WHERE code = ?", runner.id, hash);
    return { runner, fresh: true };
  }

  /** The runner `id`, if `key` is the SHA-256 of its secret, or of its gateway's. */
  check(id: string, key: string, secret: "key" | "git" = "key"): Known | undefined {
    const [row] = this.sql.exec(`SELECT id, home, name, kind FROM runners WHERE id = ? AND ${secret} = ?`, id, key).toArray();
    return row as unknown as Known | undefined;
  }

  remove(home: string, id: string): boolean {
    return this.sql.exec("DELETE FROM runners WHERE id = ? AND home = ? RETURNING id", id, home).toArray().length > 0;
  }

  /** Everything of a home that was deleted. Returns its runners. */
  clear(home: string): string[] {
    this.sql.exec("DELETE FROM runner_codes WHERE home = ?", home);
    return this.sql.exec("DELETE FROM runners WHERE home = ? RETURNING id", home).toArray().map(({ id }) => id as string);
  }
}

const respond = (body: object, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const REPLACED = 4000;
export const REMOVED = 4001;
const AGAIN = 1013;
const cleanup = ({ op }: RunnerCommand) => op === "forget" || op === "close";
const STATUS = { invalid: 400, unknown_code: 404, used_up: 410 };

/** One object for every home's runners, so nothing from an unknown computer reaches a home. */
export class RunnerGate extends DurableObject<Env> {
  private readonly signIns = new RunnerSignIns(this.ctx.storage.sql as unknown as Sql);
  private readonly checkedRemoval = new WeakMap<WebSocket, boolean | "asked">();
  private readonly homes = new Map<string, RunnerHome>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** One stub for each home: messages sent through the same one arrive in order. One that failed isn't used again. */
  private async tell<T>(name: string, call: (home: RunnerHome) => Promise<T>): Promise<T> {
    let home = this.homes.get(name);
    if (!home) this.homes.set(name, home = this.env.HOME.get(this.env.HOME.idFromName(name)));
    try { return await call(home); } catch (error) {
      if (this.homes.get(name) === home) this.homes.delete(name);
      throw error;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/runner/join") return this.join(request);
    if (pathname === "/v1/runner/git") return this.git(request);
    const [, id, secret] = RUNNER_TOKEN.exec(bearer(request)) ?? [];
    const runner = id && this.signIns.check(id, await sha256(secret));
    if (!runner) return new Response("Unknown runner\n", { status: 401 });
    // Asked without a socket, this tells a computer whether its sign-in still counts.
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
    for (const old of this.ctx.getWebSockets(id)) old.close(REPLACED, "replaced by a new connection");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment(runner);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async git(request: Request): Promise<Response> {
    const [, id, secret] = RUNNER_TOKEN.exec(bearer(request)) ?? [];
    const runner = id && this.signIns.check(id, await sha256(secret), "git");
    if (!runner) return respond({ detail: "Unknown runner." }, 401);
    const text = request.method === "POST" ? await request.text() : "";
    let asked: { run?: unknown; refused?: unknown } | null;
    try { asked = text.length > 1_000 ? null : JSON.parse(text); } catch { asked = null; }
    if (typeof asked?.run !== "string" || !asked.run) return respond({ detail: "Which run?" }, 400);
    const grant = await this.tell(runner.home, (it) => it.runnerGit(id, asked.run as string, asked.refused === true));
    return "status" in grant ? respond({ detail: grant.detail }, grant.status) : respond(grant, 200);
  }

  private async join(request: Request): Promise<Response> {
    if (request.method !== "POST") return respond({ error: "invalid" }, 405);
    const text = await request.text();
    let asked: unknown;
    try { asked = text.length > 2_000 ? undefined : JSON.parse(text); } catch { asked = undefined; }
    const joined = await this.signIns.join(asked);
    if ("error" in joined) return respond(joined, STATUS[joined.error]);
    const { id, home, name, kind } = joined.runner;
    // Asked again after this failed, it has the same sign-in and tells the home then.
    await this.tell(home, (it) => it.runnerAdded(id, name, kind));
    if (joined.fresh) console.log(JSON.stringify({ event: "runner_added", runner: id.slice(0, 12), kind }));
    return respond({ runner: id }, 201);
  }

  // Called by a home

  invite(home: string): Promise<Invited> { return this.signIns.invite(home); }

  /** False when it isn't connected. */
  async send(runner: string, message: RunnerOutbound): Promise<boolean> {
    const socket = this.open(runner);
    if (!socket) return false;
    try {
      if ((message.type === "runner.ready" && message.commands.some(cleanup)) ||
          (message.type === "runner.command" && cleanup(message.command))) {
        if ((socket.deserializeAttachment() as Known).kind === "pc" && this.checkedRemoval.get(socket) !== true) {
          if (!this.checkedRemoval.has(socket)) {
            this.checkedRemoval.set(socket, "asked");
            socket.send(JSON.stringify({ type: "runner.ask" }));
          }
          if (message.type === "runner.command") return true;
          message = { ...message, commands: message.commands.filter((c) => !cleanup(c)) };
        }
      }
      socket.send(JSON.stringify(message));
      return true;
    } catch { return false; }
  }

  async remove(home: string, runner: string): Promise<void> { if (this.signIns.remove(home, runner)) this.close(runner); }

  async clear(home: string): Promise<void> { for (const runner of this.signIns.clear(home)) this.close(runner); }

  private close(runner: string): void { for (const socket of this.ctx.getWebSockets(runner)) socket.close(REMOVED, "removed"); }
  private open(runner: string): WebSocket | undefined { return this.ctx.getWebSockets(runner).find((socket) => socket.readyState === WebSocket.OPEN); }

  // The runner's side

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN) return;
    const { id, home, kind } = socket.deserializeAttachment() as Known;
    if (typeof data !== "string" || data.length > MAX_MESSAGE) return socket.close(1009, "too big");
    let message: { type?: unknown; checkedRemoval?: unknown } | null;
    try { message = JSON.parse(data); } catch { return; }
    if (typeof message?.type !== "string" || !message.type.startsWith("runner.")) return;
    if (kind === "pc" && message.type === "runner.hello" && this.checkedRemoval.get(socket) !== false) {
      this.checkedRemoval.set(socket, message.checkedRemoval === true);
    }
    const taken = await this.tell(home, (it) => it.runnerSays(id, kind, message as RunnerInbound)).catch(() => false);
    // It keeps what nobody confirmed and says it again on its next connection.
    if (!taken) socket.close(AGAIN, "try again");
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    const { id, home } = socket.deserializeAttachment() as Known;
    if (!this.open(id)) await this.tell(home, (it) => it.runnerDropped(id));
  }

  webSocketError(socket: WebSocket): Promise<void> { return this.webSocketClose(socket); }
}
