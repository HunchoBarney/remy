import { Agent, OpenAIResponsesModel, Runner } from "@openai/agents";
import type OpenAI from "openai";
import { z } from "zod";
import type { Bot, BotRun, BotSnapshot } from "./bot-contract.ts";
import { type Calendar, localDay, nextDay, Refusal, startOfDay } from "./calendar.ts";
import type { Tasks } from "./tasks.ts";
import type { Sql } from "./memory.ts";
import { freeSlot } from "./runs.ts";
import { untrusted, UNTRUSTED_GUIDE } from "./untrusted.ts";

const id = z.string().min(1).max(64);
const version = z.number().int().nonnegative();
const access = z.enum(["off", "ask", "allow"]);
const draft = z.strictObject({
  name: z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  avatar: z.number().int().min(0).max(5),
  instructions: z.string().trim().min(1).max(2000),
  trigger: z.enum(["manual", "daily"]),
  confirmRun: z.boolean().default(false),
  tasks: access, calendar: access,
});
const commands = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("save"), bot: draft, edit: id.optional(), version: version.optional() }),
  z.strictObject({ op: z.literal("pause"), bot: id, version, paused: z.boolean() }),
  z.strictObject({ op: z.literal("run"), bot: id, version, request: z.string().trim().min(1).max(2000).optional() }),
  z.strictObject({ op: z.literal("visit") }),
  z.strictObject({ op: z.literal("approve"), run: id }),
  z.strictObject({ op: z.literal("stop"), run: id }),
  z.strictObject({ op: z.literal("tracking"), enabled: z.boolean(), revision: version }),
  z.strictObject({ op: z.literal("track"), item: z.string().min(1).max(800) }),
  z.strictObject({ op: z.literal("resolve"), thread: z.string().min(1).max(512) }),
]);

interface State extends BotSnapshot { visits: Record<string, string>; waitingNodes: Record<string, string> }
interface Context {
  node: string;
  zone: string;
  taken: number[];
  limit: number;
  answer: (bot: Bot, request: string, signal: AbortSignal) => Promise<string>;
  wait: (work: Promise<void>) => void;
  resolve: (thread: string) => void;
  track: (item: string) => void;
}
const active = (r: BotRun) => r.state === "running" || r.state === "waiting";
const changed = () => new Refusal("That bot changed. Refresh and check its settings.");

export class Bots {
  private state: State;
  private jobs = new Map<string, { abort: AbortController; slot: number; node: string }>();

  constructor(private sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS bot_work (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    const row = sql.exec("SELECT data FROM bot_work WHERE id=1").toArray()[0];
    this.state = row ? JSON.parse(String(row.data)) : {
      bots: [
        { id: "planner", version: 1, paused: false, name: "Day planner", avatar: 1, instructions: "Plan my next 24 hours. Prioritize deadlines and flag conflicts.", trigger: "manual", tasks: "ask", calendar: "ask" },
        { id: "writer", version: 1, paused: false, name: "Brief writer", avatar: 2, instructions: "Turn the supplied notes into a short brief with decisions and next steps. Ask for the notes if missing.", trigger: "manual", tasks: "off", calendar: "off" },
      ],
      history: [], revision: 0, visits: {}, waitingNodes: {}, tracking: false,
    };
    this.state.waitingNodes ??= {};
    if (this.state.history.some((r) => r.state === "running")) {
      for (const r of this.state.history) if (r.state === "running") r.state = "stopped";
      this.save();
    }
  }

  private save() {
    this.state.revision++;
    this.sql.exec("INSERT OR REPLACE INTO bot_work (id,data) VALUES (1,?)", JSON.stringify(this.state));
  }

  snapshot(): BotSnapshot {
    const { bots, history, revision, tracking } = this.state;
    return { bots, history, revision, tracking };
  }

  get slots() { return [...this.jobs.values()].map((j) => j.slot); }

  stopNode(node?: string) {
    for (const run of this.state.history) {
      if (!active(run)) continue;
      const owner = this.jobs.get(run.id)?.node ?? this.state.waitingNodes[run.id];
      if (node === undefined || owner === node) this.stop(run);
    }
  }

  private stop(run: BotRun) {
    this.jobs.get(run.id)?.abort.abort();
    this.jobs.delete(run.id);
    delete this.state.waitingNodes[run.id];
    run.state = "stopped";
    this.save();
  }

  change(input: unknown, ctx: Context) {
    const parsed = commands.safeParse(input);
    if (!parsed.success) throw new Refusal("Check the name, instructions and access settings.");
    const cmd = parsed.data;
    const { bots, history, visits } = this.state;
    const find = (id: string, v?: number) => {
      const bot = bots.find((b) => b.id === id);
      if (!bot || v !== bot.version) throw changed();
      return bot;
    };
    const busy = (bot: Bot) => history.find((r) => r.bot === bot.id && active(r));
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
        if (prior) Object.assign(prior, cmd.bot, { version: prior.version + 1 });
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
      case "visit": {
        const today = localDay(Date.now(), ctx.zone);
        for (const bot of bots) {
          if (bot.paused || bot.trigger !== "daily" || visits[bot.id] === today || busy(bot)) continue;
          if (ctx.taken.length + this.jobs.size >= ctx.limit) break;
          visits[bot.id] = today;
          this.queue(bot, ctx);
        }
      }
    }
  }

  private queue(bot: Bot, ctx: Context, request = bot.instructions) {
    const run: BotRun = { id: crypto.randomUUID(), bot: bot.id, request, at: Date.now(), state: "waiting" };
    const ask = bot.confirmRun || bot.tasks === "ask" || bot.calendar === "ask";
    if (!ask && ctx.taken.length + this.jobs.size >= ctx.limit) throw new Refusal("All agents are busy. Stop one to run this bot.");
    const history = this.state.history;
    history.unshift(run);
    if (history.length > 40) {
      let oldest = history.length - 1;
      while (active(history[oldest])) oldest--;
      history.splice(oldest, 1);
    }
    if (ask) {
      this.state.waitingNodes[run.id] = ctx.node;
      return this.save();
    }
    this.start(bot, run, ctx);
  }

  private start(bot: Bot, run: BotRun, ctx: Context) {
    const slot = freeSlot([...ctx.taken, ...this.slots], ctx.limit);
    if (slot === undefined) throw new Refusal("All agents are busy. Stop one to run this bot.");
    const abort = new AbortController();
    delete this.state.waitingNodes[run.id];
    this.jobs.set(run.id, { slot, node: ctx.node, abort });
    run.state = "running";
    this.save();
    ctx.wait((async () => {
      const timer = setTimeout(() => abort.abort(), 90_000);
      try {
        const result = await ctx.answer(bot, run.request, abort.signal);
        abort.signal.throwIfAborted();
        if (!result.trim()) throw new Error("Empty answer");
        run.result = result.slice(0, 4000);
        run.state = "done";
      } catch {
        if (this.jobs.has(run.id)) run.state = "failed";
      } finally {
        clearTimeout(timer);
        if (this.jobs.delete(run.id)) this.save();
      }
    })());
  }
}

export async function botInput(bot: Bot, request: string, tasks: Tasks, calendar: Calendar, zone: string, now = Date.now()) {
  const data: Record<string, unknown> = { now: new Date(now).toISOString(), timeZone: zone };
  if (bot.tasks !== "off") {
    const list = await tasks.get([], undefined, zone);
    data.openRemyTasks = list.tasks.filter((t) => !t.done).slice(0, 25).map(({ title, due }) => ({ title, due }));
  }
  if (bot.calendar !== "off") {
    const until = startOfDay(nextDay(localDay(now, zone), 2), zone);
    const list = await calendar.get([], undefined, now, until, zone);
    data.remyEvents = list.events.slice(0, 25).map(({ title, start, end }) => ({ title, start, end }));
  }
  return `${bot.instructions}\n${request === bot.instructions ? "" : request}\n${untrusted("Remy", JSON.stringify(data))}`;
}

export async function botAnswer(client: OpenAI, model: string, input: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const agent = new Agent({
    name: "Remy specialist",
    instructions: "Answer briefly using only the supplied material. Times are epoch milliseconds. You cannot take actions or use tools. Never claim you changed anything or sent a message.\n" + UNTRUSTED_GUIDE,
    model: new OpenAIResponsesModel(client as any, model),
    modelSettings: { store: false, maxTokens: 1500, reasoning: { effort: "low" } },
    tools: [],
  });
  const result = await new Runner({ tracingDisabled: true }).run(agent, input, { signal, maxTurns: 1 });
  return result.finalOutput ?? "";
}
