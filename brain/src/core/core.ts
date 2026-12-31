import type { Agent, CoreAlert, CoreChange, CoreEvent, CoreInbound, CoreKind, CoreObjects, CoreOutbound, CoreQuery, CoreReminder, Request, Run } from "../core-contract.ts";
import type { Sql } from "../memory.ts";
import { Agents, type Body } from "./agents.ts";
import { apply, inbound } from "./commands.ts";
import { hostedReplyRun, hostedRunUsage, personalHostedChat } from "./hosted-usage.ts";
import { type Changed, CoreError, CoreStore } from "./store.ts";
import { type Devices, type Live, Runners } from "./runners.ts";
import { ACTIVE, isActive, OPEN_ISSUE, Work } from "./work.ts";

export const CORE = "core.v1";
/** The home keeps the contacts he saves in Remy. */
export const CORE_CONTACTS = "core.contacts";
/** Deleting a thread or a project can take what is in it along. */
export const CORE_DELETE = "core.delete";
/** A device that notifies him of what waits for him. */
export const CORE_ALERTS = "core.alerts.v1";
/** What a brain that keeps reminders says, and a device that takes them with its alerts. */
export const CORE_REMINDERS = "core.reminders.v1";
/** Changes that come faster than this travel together, so many runs at once cost one frame per window, not one per step. */
export const FLUSH_MS = 50;
const OPEN_THREADS = 60;
/** The last things he told several at once, so a window that opens again still shows who got them. */
const RECENT_TOLD = 10;
/** The last plans he is done with. */
const RECENT_PLANS = 10;

/** One client that negotiated `core.v1`: the logs it shows, and a way to reach it. */
export interface Window { logs: readonly string[]; send(message: CoreOutbound): void }
export type CoreAnswer = Omit<Extract<CoreOutbound, { type: "core" }>, "type" | "id">;

/** A part of the brain that runs or asks things, told after a change is saved. */
export interface Listener {
  /** A request left `open`: answered, expired or withdrawn. Once for each. */
  settled?(request: Request): void;
  /** What waits for him changed: a request was made, answered, withdrawn, or expired. */
  waiting?(): void;
  /** Stop was pressed on a run that had started. May come again before it ends. Confirm with `moveRun(run, "stopped")` once it really has. */
  stopping?(run: Run): void;
  /** He wrote something more to a run that is going. */
  added?(run: Run): void;
  /** Anything changed. */
  changed?(): void;
}

const as = <K extends CoreKind>(kind: K, objects: CoreObjects[K][]) => objects.map((object) => ({ kind, object }) as unknown as CoreChange);

/** The home's shared work behind the `core.*` messages (docs/core-protocol.md). */
export class Core {
  readonly store: CoreStore;
  readonly work: Work;
  readonly runners: Runners;
  readonly listeners = new Set<Listener>();
  /** Runs Remy and the bots here. Without it, their runs wait. */
  readonly agents?: Agents;
  private settling = false;
  private readonly waiting = { changes: new Map<string, CoreChange>(), events: [] as CoreEvent[], removals: false };
  private timer?: ReturnType<typeof setTimeout>;
  private flushed = 0;
  /** The message each run on a device is writing. Never stored: after a restart the device tells it again. */
  private readonly writing = new Map<string, Live & { text: string }>();
  /** Hears each change once it is saved, for the record of what was done (src/did.ts). */
  heard?: (changed: Changed) => void;
  /** An agent made a bot (tools/work.ts). */
  made?: (by: Agent, bot: string, run?: Run) => void;

  /** `before`: what to bring up to date before anything runs. */
  constructor(sql: Sql, transaction: <T>(work: () => T) => T, private readonly windows: () => Iterable<Window>, readonly devices: Devices, clock?: () => number, body?: Body, before?: (work: Work) => void) {
    this.store = new CoreStore(sql, transaction, clock);
    this.work = new Work(this.store, body?.billing);
    this.store.change(() => this.work.seed());
    this.runners = new Runners(this);
    this.runners.restore();
    if (before) this.change(before);
    if (body) {
      this.agents = new Agents(this, body);
      this.agents.tick();
      this.runners.settle();
    }
  }

  /** Runs one change and tells every window. */
  change<T>(run: (work: Work) => T): Changed & { value: T } {
    const changed = this.store.change(() => run(this.work));
    for (const { run, body } of changed.events) if (run && body.type === "message" && body.from !== "me") this.writing.delete(run);
    for (const change of changed.changes) if (change.kind === "run" && ("gone" in change || !isActive(change.object))) this.writing.delete("gone" in change ? change.gone : change.object.id);
    this.push(changed);
    this.heard?.(changed);
    if ((changed.changes.length || changed.ordered) && !this.settling) {
      this.settling = true;
      try { this.runners.settle(); } finally { this.settling = false; }
    }
    if (changed.ordered || changed.changes.some(({ kind }) => kind === "run" || kind === "request" || kind === "agent")) this.agents?.pump(changed.changes);
    this.tell(changed);
    return changed;
  }

  /** Everything that waits for him, for `core.alerts`. */
  alerts(): CoreAlert[] {
    const { store } = this;
    return store.all("request", { state: ["open"] }).filter(({ expires_at = Infinity }) => expires_at > store.now).map(({ id, kind, thread, agent, created_at }) => {
      const name = store.get("agent", agent ?? "")?.name ?? "Remy";
      return { id, thread, agent, text: kind === "question" ? `${name} has a question` : `${name} needs your OK`, at: created_at };
    }).sort((a, b) => a.at - b.at);
  }

  /** Every reminder of an open issue, past and to come, for `core.alerts`. */
  reminders(): CoreReminder[] {
    return this.store.all("issue", { remind: true, state: OPEN_ISSUE })
      .map(({ id: issue, title: text, remind_at: at }) => ({ id: `remind:${issue}:${at}`, issue, text, at: at! })).sort((a, b) => a.at - b.at);
  }

  private reminded?: string;
  private remindersMoved(): boolean {
    const was = this.reminded;
    return (this.reminded = JSON.stringify(this.reminders())) !== was;
  }

  private tell({ changes, events }: Changed): void {
    if (changes.length) for (const listener of this.listeners) listener.changed?.();
    const reminded = changes.some(({ kind }) => kind === "issue") && this.remindersMoved();
    if (reminded || changes.some(({ kind }) => kind === "request")) for (const listener of this.listeners) listener.waiting?.();
    for (const { run: id, body } of events) {
      const run = id && body.type === "message" && body.from === "me" ? this.store.get("run", id) : undefined;
      if (run) for (const listener of this.listeners) listener.added?.(run);
    }
    for (const change of changes) {
      if ("gone" in change) continue;
      for (const listener of this.listeners) {
        if (change.kind === "request" && change.object.state !== "open") listener.settled?.(change.object);
        else if (change.kind === "run" && change.object.stopping) listener.stopping?.(change.object);
      }
    }
  }

  /** Answers one message from `from`, the install that sent it. */
  handle(message: unknown, from: string): CoreOutbound {
    const id = String((message as { id?: unknown } | null)?.id ?? "").slice(0, 80);
    const parsed = inbound.safeParse(message);
    if (!parsed.success) return { type: "error", id, code: "invalid", error: "Remy didn't understand that. Update Remy and try again." };
    try {
      return { type: "core", id, ...this.answer(parsed.data, from) };
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      return { type: "error", id, code: error.code, error: error.message, ...(error.current ? { current: error.current } : {}) };
    }
  }

  /** Answers `core.fetch` once the runner has. */
  async fetch(message: Extract<CoreInbound, { type: "core.fetch" }>): Promise<CoreOutbound> {
    const { store } = this;
    const { id, offset = 0 } = message;
    const gone: CoreOutbound = { type: "error", id, code: "not_found", error: "result" in message ? "That result is gone." : "That step is gone." };
    if (!Number.isSafeInteger(offset)) return gone;
    if ("file" in message) {
      try {
        return { type: "core", id, revision: store.revision, ...this.work.files.read(String(message.file), offset) };
      } catch (error) {
        if (!(error instanceof CoreError)) throw error;
        return { type: "error", id, code: error.code, error: error.message };
      }
    }
    let run: Run | undefined, key: string;
    if ("result" in message) {
      const result = typeof message.result === "string" ? store.get("result", message.result) : undefined;
      if (!result) return gone;
      run = store.get("run", result.run ?? "");
      key = result.id.slice((result.run?.length ?? 0) + 1);
    } else {
      const { step = "printed" } = message;
      run = typeof message.run === "string" ? store.get("run", message.run) : undefined;
      if (!run || !/^(?:e\d{1,15}|printed|review)$/.test(step)) return gone;
      key = step;
    }
    const { error, gone: lost, ...part } = await this.runners.fetch(run, key, offset);
    return error === undefined ? { type: "core", id, revision: this.store.revision, ...part } : { type: "error", id, code: lost ? "not_found" : "refused", error };
  }

  private answer(message: Exclude<CoreInbound, { type: "core.fetch" }>, from: string): CoreAnswer {
    const { store } = this;
    switch (message.type) {
      case "core.get": return { revision: store.revision, ...this.read(message.query) };
      case "core.watch": return { revision: store.revision, heads: Object.fromEntries(message.logs.map((log) => [log, store.head(log)])), removals: this.work.files.removals(message.logs) };
      case "core.change": {
        const { command } = message;
        // It says itself how far it got, so it can come again without a record of each part.
        if (command.op === "file.put") {
          const { value } = this.store.change(() => apply(this.work, command));
          if (command.at === 0) this.agents?.tick();
          return { revision: store.revision, ...value };
        }
        const key = `${from}:${message.key}`;
        const before = store.answered<ReturnType<typeof apply>>(key);
        if (before) {
          if (before.op !== command.op) throw new CoreError("invalid", "That was already used for something else.");
          return { revision: store.revision, ...before.answer };
        }
        if (command.op === "request.answer") this.change((work) => work.expire());
        const { value, revision, changes, events } = this.change((work) => {
          const outcome = apply(work, command);
          store.keep(key, command.op, outcome);
          return outcome;
        });
        return { revision, changes, events, ...value };
      }
    }
  }

  private read(query: CoreQuery): Partial<CoreAnswer> {
    const { store } = this;
    switch (query.op) {
      case "open": {
        store.prune();
        const threads = store.list("thread", { archived: false, limit: OPEN_THREADS });
        const issues = store.list("issue", { state: ["backlog", "todo", "in_progress", "in_review"], limit: 200 });
        const listed = new Set(issues.objects.map((issue) => issue.id));
        const reminding = store.all("issue", { remind: true, state: OPEN_ISSUE }).filter((issue) => !listed.has(issue.id));
        const runs = store.all("run", { state: ACTIVE });
        const shown = new Set(threads.objects.map((thread) => thread.id));
        const pinned = store.all("thread", { pinned: true, archived: false }).map((thread) => thread.id);
        const done = [...store.list("plan", { state: ["done"], limit: RECENT_PLANS }).objects, ...pinned.flatMap((thread) => store.all("plan", { state: ["done"], thread }))];
        const plans = [...store.all("plan", { state: ["drafting", "ready", "failed", "started"] }), ...new Map(done.map((plan) => [plan.id, plan])).values()];
        const planned = plans.flatMap(({ state, pieces }) => (state === "started" ? pieces.flatMap(({ thread }) => thread ?? []) : []));
        const kept = [...new Set([...runs.map((run) => run.thread), ...planned, ...pinned])].filter((id) => !shown.has(id)).map((id) => store.need("thread", id));
        return {
          changes: [
            ...as("agent", store.all("agent")), ...as("project", store.all("project")), ...as("runner", store.all("runner")),
            ...as("request", store.all("request", { state: ["open"] })), ...as("run", runs), ...as("thread", [...threads.objects, ...kept]), ...as("issue", [...issues.objects, ...reminding]),
            ...as("instruction", store.list("instruction", { limit: RECENT_TOLD }).objects),
            ...as("plan", plans),
            ...as("file", plans.flatMap(({ id }) => this.work.files.sentTo(id))),
          ],
          more: Boolean(threads.cursor || issues.cursor),
          reviews: this.runners.reviewViews(),
        };
      }
      case "sync": {
        const changes = store.since(query.revision);
        return changes ? { changes, reviews: this.runners.reviewViews() } : { reset: true };
      }
      case "list": {
        const { op: _, kind, ...filter } = query;
        const { objects, cursor } = store.list(kind, kind === "thread" || kind === "project" ? { ...filter, archived: filter.archived ?? false } : filter);
        return { changes: as(kind, objects), ...(cursor ? { cursor } : {}) };
      }
      case "events": {
        const { log } = query, page = store.events(log, query);
        if (query.before === undefined || query.run || !personalHostedChat(store.get("thread", log))) return page;
        const runs = new Set(page.events.flatMap((event) => hostedReplyRun(event) ?? []));
        const hosted_usage: NonNullable<CoreAnswer["hosted_usage"]> = [];
        for (const run of runs) {
          const usage = hostedRunUsage(store.get("run", run), log);
          if (usage) hosted_usage.push([run, usage]);
        }
        return { ...page, ...(hosted_usage.length && { hosted_usage }) };
      }
      case "read": {
        const object = store.need(query.kind, query.id);
        const found = as(query.kind, [object]);
        if (query.kind === "thread") {
          const plan = (object as CoreObjects["thread"]).plan ?? this.work.plans.writtenIn(query.id)?.id;
          found.push(...as("run", store.list("run", { thread: query.id }).objects), ...as("request", store.all("request", { state: ["open"], thread: query.id })),
            ...as("result", store.list("result", { thread: query.id }).objects),
            ...as("file", [query.id, plan ?? []].flat().flatMap((parent) => this.work.files.sentTo(parent))));
        } else if (query.kind === "issue") {
          const { blocked_by, links } = object as CoreObjects["issue"];
          found.push(...as("thread", links.flatMap((link) => (link.kind === "thread" ? store.get("thread", link.id) ?? [] : []))));
          found.push(...as("issue", [...blocked_by.map((id) => store.need("issue", id)), ...store.list("issue", { parent: query.id }).objects]), ...as("run", store.list("run", { issue: query.id }).objects));
          return { changes: found, body: store.body(query.id), ...store.events(query.id) };
        } else if (query.kind === "contact") {
          return { changes: found, body: store.body(query.id) };
        } else if (query.kind === "agent" || query.kind === "run") {
          found.push(...as("run", store.list("run", query.kind === "agent" ? { agent: query.id } : { parent: query.id }).objects));
        }
        return query.kind === "thread" ? { changes: found, ...store.events(query.id) } : { changes: found };
      }
    }
  }

  review(runner: string, review?: [run: string, text: string | null]): void {
    for (const window of this.windows()) window.send({ type: "core.review", runner, ...(review && { review }) });
  }

  /** Whether he has this log open in a window, so he waits on what happens in it. */
  shown(log: string): boolean {
    return [...this.windows()].some(({ logs }) => logs.includes(log));
  }

  /** What a run is doing this moment: its step for every window, its words for those that show it. */
  live({ log, run, step, text, from }: Live): void {
    const news = text === undefined ? undefined : this.write(log, run, text, from);
    // What a window hasn't heard yet can end the message before this one.
    if (news && this.waiting.events.length) this.flush();
    for (const window of this.windows()) {
      const words = window.logs.includes(log) ? news : undefined;
      if (step !== undefined || words) window.send({ type: "core.live", log, run, ...(step === undefined ? {} : { step }), ...words });
    }
  }

  /** Adds to the message a run is writing. What is new in it, if anything is: a device tells all of it again after each hello. */
  private write(log: string, run: string, text: string, from?: number): { text: string; from: number } | undefined {
    const had = this.writing.get(run)?.text ?? "";
    const at = from ?? had.length;
    if (at > had.length) return undefined;
    const now = had.slice(0, at) + text;
    if (now && had.startsWith(now)) return undefined;
    if (now) this.writing.set(run, { log, run, text: now }); else this.writing.delete(run);
    return now.startsWith(had) ? { text: now.slice(had.length), from: had.length } : { text, from: at };
  }

  unfinished(run: string): string | undefined { return this.writing.get(run)?.text; }

  /** What is being written in these logs, for a window that begins to show them. */
  written(logs: readonly string[]): Live[] {
    if (this.waiting.events.length) this.flush();
    return [...this.writing.values()].filter(({ log }) => logs.includes(log)).map((live) => ({ ...live, from: 0 }));
  }

  private push({ changes, events, forgotten }: Changed): void {
    if (!changes.length && !events.length && !forgotten) return;
    this.waiting.removals ||= forgotten || changes.some((c) => "gone" in c && (c.kind === "file" || c.kind === "runner"));
    for (const change of changes) this.waiting.changes.set(`${change.kind}:${"gone" in change ? change.gone : change.object.id}`, change);
    this.waiting.events.push(...events);
    const removed = new Set(changes.flatMap((change) => change.kind === "thread" && "gone" in change ? [change.gone] : []));
    if (removed.size) this.waiting.events = this.waiting.events.filter(({ log }) => !removed.has(log));
    if (this.timer) return;
    const wait = this.flushed + FLUSH_MS - Date.now();
    if (wait <= 0) return this.flush();
    this.timer = setTimeout(() => this.flush(), wait);
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flushed = Date.now();
    const changes = [...this.waiting.changes.values()];
    const events = this.waiting.events;
    const refresh = this.waiting.removals;
    this.waiting.removals = false;
    this.waiting.changes.clear();
    this.waiting.events = [];
    for (const window of this.windows()) {
      const shown = events.filter((event) => window.logs.includes(event.log));
      const removals = refresh && window.logs.length ? this.work.files.removals(window.logs) : undefined;
      if (changes.length || shown.length || removals) window.send({ type: "core.changed", revision: this.store.revision, changes, events: shown, ...(removals && { removals }) });
    }
  }
}
