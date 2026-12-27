import { Agent, type OpenAIClient, OpenAIResponsesModel, Runner } from "@openai/agents";
import type OpenAI from "openai";
import { z } from "zod";
import type { Bot, BotDraft, BotRun, BotSnapshot } from "./bot-contract.ts";
import { type Calendar, instant, localDay, nextDay, Refusal, startOfDay } from "./calendar.ts";
import type { Tasks } from "./tasks.ts";
import type { Sql } from "./memory.ts";
import { freeSlot } from "./runs.ts";
import { DEVICE_ONLY } from "./core/subscription.ts";
import { untrusted, UNTRUSTED_GUIDE } from "./untrusted.ts";

/** How late the schedule may still start a timed bot, say after the Mac wakes; later than that it waits for a visit to Bots. */
export const BOT_CATCHUP_MS = 60 * 60 * 1000;
const id = z.string().min(1).max(64);
const version = z.number().int().nonnegative();
const access = z.enum(["off", "ask", "allow"]);
const draft = z.strictObject({
  name: z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  avatar: z.number().int().min(0).max(5),
  instructions: z.string().trim().min(1).max(2000),
  trigger: z.enum(["manual", "daily"]),
  time: z.number().int().min(0).max(1439).optional(),
  confirmRun: z.boolean().default(false),
  tasks: access, calendar: access,
});
const commands = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("save"), bot: draft, edit: id.optional(), version: version.optional(), consent: z.literal(true).optional() }),
  z.strictObject({ op: z.literal("pause"), bot: id, version, paused: z.boolean() }),
  z.strictObject({ op: z.literal("run"), bot: id, version, request: z.string().trim().min(1).max(2000).optional() }),
  z.strictObject({ op: z.literal("visit") }),
  z.strictObject({ op: z.literal("approve"), run: id }),
  z.strictObject({ op: z.literal("stop"), run: id }),
  z.strictObject({ op: z.literal("tracking"), enabled: z.boolean(), revision: version }),
  z.strictObject({ op: z.literal("track"), item: z.string().min(1).max(800) }),
  z.strictObject({ op: z.literal("resolve"), thread: z.string().min(1).max(512) }),
]);

/** What a run's model call tells its bot. `queued` hears each time it goes in line for a place, and when it leaves it. */
export interface BotUsage { dispatch(again: boolean): void; settled(): void; queued(on: boolean): void }
interface State extends BotSnapshot { visits: Record<string, string>; waitingNodes: Record<string, string>; waitingConnections: Record<string, string> }
/** `queued`: its model call is in line for a place, so stopping it costs nothing. */
interface Job { run: BotRun; abort: AbortController; slot: number; node: string; conn?: string; queued?: boolean }
interface Context {
  node: string;
  conn?: string;
  zone: string;
  taken: number[];
  limit: number;
  answer: (bot: Bot, request: string, signal: AbortSignal, usage: BotUsage) => Promise<string>;
  wait: (work: Promise<void>) => void;
  resolve: (thread: string) => void;
  track: (item: string) => void;
}
/** How long a run may take, not counting its wait for a place. */
const RUN_MS = 90_000;
const active = (r: BotRun) => r.state === "running" || r.state === "waiting";
const wallClock = (at: number, zone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(at).map((part) => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
};
/** `bot`'s time on `day` in `zone`. A time the clocks skip (2:30 on the spring-forward day) comes as late as the skip, never early. */
export const dueOn = (bot: Pick<Bot, "time">, day: string, zone: string) => {
  const minutes = bot.time ?? 0;
  const local = `${day}T${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;
  const at = instant(local, zone);
  const skipped = Date.parse(`${local}Z`) - wallClock(at, zone);
  return skipped > 0 ? at + skipped : at;
};
const changed = () => new Refusal("That bot changed. Refresh and check its settings.");

export class Bots {
  private state: State;
  /** Every run whose model call hasn't settled. A stopped one stays here only so its usage is still recorded; it holds no slot. */
  private jobs = new Map<string, Job>();
  private wiped = false;

  /** `moved`: whether the core runs these bots' schedules now. They stay here for when it's switched off. `ended` hears of each run that finished, failed, or was cut short by something other than him. */
  constructor(private sql: Sql, private moved: () => boolean = () => false, private ended: (bot: Bot | undefined, run: BotRun, cut?: string) => void = () => {}, readonly billing?: "api") {
    sql.exec("CREATE TABLE IF NOT EXISTS bot_work (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    const row = sql.exec("SELECT data FROM bot_work WHERE id=1").toArray()[0];
    this.state = row ? JSON.parse(String(row.data)) : {
      bots: [
        { id: "planner", version: 1, paused: false, name: "Day planner", avatar: 1, instructions: "Plan my next 24 hours. Prioritize deadlines and flag conflicts.", trigger: "manual", tasks: "ask", calendar: "ask" },
        { id: "writer", version: 1, paused: false, name: "Brief writer", avatar: 2, instructions: "Turn the supplied notes into a short brief with decisions and next steps. Ask for the notes if missing.", trigger: "manual", tasks: "off", calendar: "off" },
      ],
      history: [], revision: 0, visits: {}, waitingNodes: {}, waitingConnections: {}, tracking: false,
    };
    this.state.waitingNodes ??= {};
    this.state.waitingConnections ??= {};
    if (this.state.history.some((r) => r.state === "running" || r.usage === "pending")) {
      for (const r of this.state.history) {
        if (r.usage === "pending") r.usage = "unknown";
        if (r.state !== "running") continue;
        r.state = "stopped";
        this.report(r, "Remy restarted while it was working.");
      }
      this.save();
    }
  }

  private report(run: BotRun, cut?: string) {
    if (!this.wiped) this.ended(this.state.bots.find((bot) => bot.id === run.bot), run, cut);
  }

  private save() {
    if (this.wiped) return;
    this.state.revision++;
    this.sql.exec("INSERT OR REPLACE INTO bot_work (id,data) VALUES (1,?)", JSON.stringify(this.state));
  }

  /** With `node`, a run waiting for a yes that only another Mac can give says so. */
  snapshot(node?: string): BotSnapshot {
    const { bots, history, revision, tracking, waitingNodes } = this.state;
    const elsewhere = (run: BotRun) => node !== undefined && waitingNodes[run.id] !== undefined && waitingNodes[run.id] !== node;
    return { bots, history: history.some(elsewhere) ? history.map((run) => elsewhere(run) ? { ...run, elsewhere: true as const } : run) : history, revision, tracking };
  }

  get slots() { return [...this.jobs.values()].filter((j) => j.run.state === "running").map((j) => j.slot); }

  private busy(bot: Bot) {
    return this.state.history.find((r) => r.bot === bot.id && (active(r) || this.jobs.has(r.id)));
  }

  /**
   * The daily bots that haven't started today, aren't paused or working, and whose local time has come. One without a
   * time is due all day, but only on a visit to Bots; `scheduled` asks for the timed ones the alarm may start.
   */
  due(now: number, zone: string, scheduled = false): Bot[] {
    if (this.billing || this.moved()) return [];
    const today = localDay(now, zone);
    return this.state.bots.filter((bot) => !bot.paused && bot.trigger === "daily" && this.state.visits[bot.id] !== today
      && (!scheduled || bot.time !== undefined) && dueOn(bot, today, zone) <= now
      && (!scheduled || now - dueOn(bot, today, zone) <= BOT_CATCHUP_MS) && !this.busy(bot));
  }

  /**
   * When the next timed daily bot comes due: today's time for one that hasn't started today (possibly already past), else
   * tomorrow's. A bot whose run waits for approval has none until someone approves or stops it.
   */
  nextDue(now: number, zone: string): number | undefined {
    if (this.billing || this.moved()) return undefined;
    const today = localDay(now, zone);
    let next: number | undefined;
    for (const bot of this.state.bots) {
      if (bot.paused || bot.trigger !== "daily" || bot.time === undefined || this.busy(bot)?.state === "waiting") continue;
      const due = dueOn(bot, today, zone);
      const at = this.state.visits[bot.id] === today || now - due > BOT_CATCHUP_MS ? dueOn(bot, nextDay(today), zone) : due;
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  /** The core ran what `bot` had to do on `day`, so it isn't due here again that day. Answers with the last day it ran. */
  ran(bot: string, day: string): string {
    const last = this.state.visits[bot];
    if (last === undefined || last < day) this.state.visits[bot] = day;
    this.save();
    return this.state.visits[bot];
  }

  /** The day each daily bot last started by itself. */
  get visits(): Readonly<Record<string, string>> { return this.state.visits; }

  wipe() {
    this.wiped = true;
    this.stopNode();
  }

  /** `his`: he pressed Stop, so the runs are not cut short by something else. Otherwise their Mac lost its sign-in. */
  stopNode(node?: string, conn?: string, his = false) {
    for (const run of this.state.history) {
      if (!active(run)) continue;
      const owner = this.jobs.get(run.id)?.node ?? this.state.waitingNodes[run.id];
      const origin = this.jobs.get(run.id)?.conn ?? this.state.waitingConnections[run.id];
      if ((node === undefined || owner === node) && (conn === undefined || origin === undefined || origin === conn)) {
        if (run.state === "running" && !his) this.report(run, "Your Mac was signed out of Remy while it was working.");
        this.stop(run);
      }
    }
  }

  /**
   * Connections went away without a Stop. Runs waiting for approval keep waiting and running ones finish into history;
   * both now belong to their Mac alone, so its next connection can approve them, and its Stop everything reaches them.
   */
  release(gone: (conn: string) => boolean) {
    for (const job of this.jobs.values()) if (job.conn !== undefined && gone(job.conn)) job.conn = undefined;
    const waiting = Object.keys(this.state.waitingConnections).filter((run) => gone(this.state.waitingConnections[run]));
    if (!waiting.length) return;
    for (const run of waiting) delete this.state.waitingConnections[run];
    this.save();
  }

  private stop(run: BotRun) {
    const job = this.jobs.get(run.id);
    if (run.usage !== "pending" || job?.queued) job?.abort.abort();
    delete this.state.waitingNodes[run.id];
    delete this.state.waitingConnections[run.id];
    run.state = "stopped";
    this.save();
  }

  change(input: unknown, ctx: Context) {
    const parsed = commands.safeParse(input);
    if (!parsed.success) throw new Refusal("Check the name, instructions and access settings.");
    const cmd = parsed.data;
    if (this.billing && (cmd.op === "save" || cmd.op === "run" || cmd.op === "approve" || (cmd.op === "pause" && !cmd.paused))) throw new Refusal(DEVICE_ONLY);
    const { bots, history } = this.state;
    const find = (id: string, v?: number) => {
      const bot = bots.find((b) => b.id === id);
      if (!bot || v !== bot.version) throw changed();
      return bot;
    };
    const busy = (bot: Bot) => this.busy(bot);
    switch (cmd.op) {
      case "tracking":
        if (cmd.revision !== this.state.revision) throw changed();
        this.state.tracking = cmd.enabled;
        return this.save();
      case "resolve":
        if (!this.state.tracking) throw changed();
        ctx.resolve(cmd.thread);
        return this.save();
      case "track":
        if (!this.state.tracking) throw changed();
        ctx.track(cmd.item);
        return this.save();
      case "save": {
        const prior = cmd.edit ? find(cmd.edit, cmd.version) : undefined;
        if (prior && busy(prior)) throw new Refusal("Stop the current run before editing.");
        if (!prior && bots.length >= 18) throw new Refusal("You can have up to 16 custom bots.");
        const names = ["Remy", "Follow-ups", "Code", ...bots.filter((b) => b !== prior).map((b) => b.name)];
        if (names.some((name) => name.toLowerCase() === cmd.bot.name.toLowerCase())) throw new Refusal("Choose a different bot name.");
        const scheduled = (bot?: BotDraft) => bot?.trigger === "daily" ? bot.time : undefined;
        if (scheduled(cmd.bot) !== undefined && scheduled(cmd.bot) !== scheduled(prior) && !cmd.consent) throw new Refusal("Confirm the daily time first.");
        if (prior) {
          Object.assign(prior, cmd.bot, { version: prior.version + 1 });
          if (cmd.bot.time === undefined) delete prior.time;
        }
        else bots.push({ ...cmd.bot, id: crypto.randomUUID(), version: 1, paused: false });
        return this.save();
      }
      case "pause": {
        const bot = find(cmd.bot, cmd.version);
        const run = busy(bot);
        if (cmd.paused && run) this.stop(run);
        bot.paused = cmd.paused;
        bot.version++;
        return this.save();
      }
      case "stop":
      case "approve": {
        const run = history.find((r) => r.id === cmd.run && active(r));
        if (!run) throw new Refusal("That run has ended.");
        if (cmd.op === "stop") return this.stop(run);
        if (this.state.waitingNodes[run.id] !== ctx.node || (this.state.waitingConnections[run.id] ?? ctx.conn) !== ctx.conn) throw changed();
        const bot = bots.find((b) => b.id === run.bot);
        if (!bot || bot.paused || run.state !== "waiting") throw changed();
        return this.start(bot, run, ctx);
      }
      case "run": {
        const bot = find(cmd.bot, cmd.version);
        if (bot.paused) throw new Refusal("Resume this bot first.");
        if (busy(bot)) throw new Refusal("This bot is already working.");
        return this.queue(bot, ctx, cmd.request);
      }
      case "visit":
        return this.startDue(ctx, false);
    }
  }

  /** The alarm's turn: each timed daily bot whose time has come starts on `ctx`'s Mac, or waits there for approval. */
  scheduled(ctx: Context) {
    this.startDue(ctx, true);
  }

  private startDue(ctx: Context, scheduled: boolean) {
    const now = Date.now();
    const today = localDay(now, ctx.zone);
    for (const bot of this.due(now, ctx.zone, scheduled)) {
      const ask = bot.confirmRun || bot.tasks === "ask" || bot.calendar === "ask";
      if (!ask && ctx.taken.length + this.slots.length >= ctx.limit) continue;
      this.state.visits[bot.id] = today;
      this.queue(bot, ctx);
    }
  }

  private queue(bot: Bot, ctx: Context, request = bot.instructions) {
    const run: BotRun = { id: crypto.randomUUID(), bot: bot.id, request, at: Date.now(), state: "waiting" };
    const ask = bot.confirmRun || bot.tasks === "ask" || bot.calendar === "ask";
    if (!ask && ctx.taken.length + this.slots.length >= ctx.limit) throw new Refusal("All agents are busy. Stop one to run this bot.");
    const history = this.state.history;
    history.unshift(run);
    if (history.length > 40) {
      let oldest = history.length - 1;
      while (active(history[oldest]) || this.jobs.has(history[oldest].id)) oldest--;
      history.splice(oldest, 1);
    }
    if (ask) {
      this.state.waitingNodes[run.id] = ctx.node;
      if (ctx.conn) this.state.waitingConnections[run.id] = ctx.conn;
      return this.save();
    }
    this.start(bot, run, ctx);
  }

  private start(bot: Bot, run: BotRun, ctx: Context) {
    if (this.billing) throw new Refusal(DEVICE_ONLY);
    const slot = freeSlot([...ctx.taken, ...this.slots], ctx.limit);
    if (slot === undefined) throw new Refusal("All agents are busy. Stop one to run this bot.");
    const abort = new AbortController();
    delete this.state.waitingNodes[run.id];
    delete this.state.waitingConnections[run.id];
    const job: Job = { run, slot, node: ctx.node, conn: ctx.conn, abort };
    this.jobs.set(run.id, job);
    run.state = "running";
    this.save();
    ctx.wait((async () => {
      let timer: ReturnType<typeof setTimeout>;
      let cut: string | undefined;
      let late: () => void;
      const timeout = new Promise<never>((_, reject) => {
        late = () => {
          if (run.state === "running") cut = "It ran out of time.";
          abort.abort();
          reject(new Error("Bot timed out"));
        };
        timer = setTimeout(late, RUN_MS);
      });
      const live = () => !this.wiped && !abort.signal.aborted && run.state === "running";
      try {
        const reply = ctx.answer(bot, run.request, abort.signal, {
          dispatch: (again) => {
            if (!live() || (run.usage && !again)) throw changed();
            if (again) return;
            run.usage = "pending";
            this.save();
          },
          queued: (on) => {
            job.queued = on;
            clearTimeout(timer);
            // Stopped while its last call was out, which jarvis-keys then turned away: there is nothing left to wait for.
            if (on && !live()) abort.abort();
            else if (!on && live()) timer = setTimeout(late, RUN_MS);
          },
          settled: () => {
            if (!run.usage || this.wiped || !this.state.history.includes(run)) return;
            run.usage = "recorded";
            if (!this.jobs.has(run.id)) this.save();
          },
        });
        const result = await Promise.race([reply, timeout]);
        if (!live()) return;
        if (!result.trim()) throw new Error("Empty answer");
        run.result = result.slice(0, 4000);
        run.state = "done";
      } catch {
        if (live()) run.state = "failed";
      } finally {
        clearTimeout(timer!);
        if (run.state === "running") run.state = "stopped";
        if (run.usage === "pending") run.usage = "unknown";
        if (this.jobs.delete(run.id)) this.save();
        if (cut || run.state === "done" || run.state === "failed") this.report(run, cut);
      }
    })());
  }
}

export async function botInput(bot: Bot, request: string, tasks: Tasks, calendar: Calendar, zone: string, now = Date.now(), live = () => true) {
  const data: Record<string, unknown> = { now: new Date(now).toISOString(), timeZone: zone };
  if (bot.tasks !== "off") {
    if (!live()) throw changed();
    const list = await tasks.get([], undefined, zone);
    data.openRemyTasks = list.tasks.filter((t) => !t.done).slice(0, 25).map(({ title, due }) => ({ title, due }));
  }
  if (bot.calendar !== "off") {
    if (!live()) throw changed();
    const until = startOfDay(nextDay(localDay(now, zone), 2), zone);
    const list = await calendar.get([], undefined, now, until, zone);
    data.remyEvents = list.events.slice(0, 25).map(({ title, start, end }) => ({ title, start, end }));
  }
  return `${bot.instructions}\n${request === bot.instructions ? "" : request}\n${untrusted("Remy", JSON.stringify(data))}`;
}

type ResponsesRequest = Parameters<OpenAI["responses"]["create"]>[0] & Parameters<OpenAIClient["responses"]["create"]>[0];

export async function botAnswer(client: OpenAI, model: string, input: string, signal: AbortSignal) {
  const responsesClient: { baseURL: string; responses: { create(body: ResponsesRequest): PromiseLike<unknown> } } = client;
  signal.throwIfAborted();
  const agent = new Agent({
    name: "Remy specialist",
    instructions: "Answer briefly using only the supplied material. Times are epoch milliseconds. You cannot take actions or use tools. Never claim you changed anything or sent a message.\n" + UNTRUSTED_GUIDE,
    model: new OpenAIResponsesModel(responsesClient as OpenAIClient, model),
    modelSettings: { store: false, maxTokens: 1500, reasoning: { effort: "low" } },
    tools: [],
  });
  const result = await new Runner({ tracingDisabled: true }).run(agent, input, { signal, maxTurns: 1 });
  return result.finalOutput ?? "";
}
