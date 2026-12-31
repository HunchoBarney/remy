import type { AppAction } from "../apps.ts";
import type { About, Agent, CoreChange, Effort, Plan, Request, Run, Schedule, Usage } from "../core-contract.ts";
import { type Changed, CoreError, type CoreStore } from "./store.ts";
import { MAX_READ_TEXT } from "./files.ts";
import { nextRun } from "./schedule.ts";
import { asksToRun, BRAIN_RUNNER, isActive, REMY_AGENT, speaker, START, type Work } from "./work.ts";

/** Model calls one run may make before it stops and says how far it got. */
export const MAX_TURNS = 80;
const RETRY_MS = [1_000, 4_000, 15_000];
const TOOL_MS = 5 * 60_000;
const GRACE_MS = 10_000;
const UNKNOWN = "This was cut off, so it may or may not have happened. Check before doing it again.";
/** While work is going, an alarm this far ahead picks it up again if the Brain restarts. */
export const HEARTBEAT_MS = 60_000;
/** How late a schedule may still start, say after the Brain was away. */
const CATCHUP_MS = 60 * 60_000;
const MAX_INPUT = 600_000;
const HISTORY = 40;
const CHOOSING_MS = 24 * 60 * 60_000;

export interface ToolCall { id: string; name: string; args: string }
/** One answer from the model. `items` go back to it as they are; `searches` are what it looked up on the web by itself. */
export interface Reply { items: unknown[]; calls: ToolCall[]; text: string; searches: string[]; usage: Usage }
export interface Ask {
  title: string; details: Request["details"]; mail?: Request["mail"]; yes?: string; action?: AppAction; questions?: Request["questions"];
  /** The argument of `action` that holds the words `mail.edit` lets him change. */
  words?: string;
}
/** What a tool did. `ask` stops for him; what he answers comes back to the agent later. */
export type Done = { text: string; failed?: true; ask?: Ask };
/** `model` and `effort`: what he chose for this thread, or its agent's own. `readOnly`: he said this thread or agent may change nothing. `scheduled`: a schedule started it, or the run it helps. `plan`: it writes that plan, and can do nothing else. `his`: it goes on because of what he just pressed. */
export interface Job { run: Run; agent: Agent; text: string; scheduled: boolean; readOnly: boolean; model?: string; effort?: Effort; plan?: Plan; his?: boolean }

/** What the home lends the agents it runs: a model, their tools, and the actions he said yes to. */
export interface Body {
  billing?: "api";
  /** One model call. `waiting` hears when it has to wait for a place, and when it gets one. */
  think(job: Job, input: unknown[], signal: AbortSignal, waiting: (on: boolean) => void): Promise<Reply>;
  /** Runs one tool call. It checks what this agent may use, now. */
  use(job: Job, call: ToolCall, signal: AbortSignal): Promise<Done>;
  /** Whether a call that was cut off may simply run again. */
  repeatable(call: ToolCall): boolean;
  /** What a call does, in a few words for him. */
  title(call: ToolCall): string;
  /** Runs exactly what he said yes to, if this agent still may. */
  act(job: Job, action: AppAction, signal: AbortSignal): Promise<{ ok: boolean; text: string; unsure?: boolean; /** Why his email surely didn't go, for him. */ unsent?: string }>;
  guide(job: Job): string;
  /** Why a model call failed, for him, and whether trying again may work. */
  failure(error: unknown): { reason: string; again: boolean };
  /** Keeps the home awake until `work` ends. */
  wait(work: Promise<void>): void;
  /** `agent`'s schedule came due `at` this time, and it runs or asks to. */
  due(agent: Agent, at: number): void;
  /** A run ended: what was kept in memory for it can go. */
  over(run: string): void;
  /** Calls `tick` at this time or before. */
  wake(at: number): void;
  /** Whether bots run at their scheduled times at all. */
  schedules: boolean;
}

interface Hub {
  store: CoreStore;
  work: Work;
  change<T>(run: (work: Work) => T): Changed & { value: T };
  live(message: { log: string; run: string; step?: string; text?: string }): void;
  readonly runners: { settle(): void; checkingAccess(runner: string): boolean };
}

/** A run's own notes: model calls made, whether the model has something new to read, the helpers it heard back from, and whether it goes on because he just answered or started it, until its turn ends. */
interface Notes { turns: number; due: boolean; heard: string[]; his?: boolean }
type CallState = "ready" | "started" | "asked" | "approved";
interface Call extends ToolCall { state: CallState; request?: string; action?: AppAction; words?: string }

const developer = (content: string) => ({ role: "developer", content });
const SCHEDULED = "It's time for your scheduled run. Do what your instructions say.";
const RUN_NOW = "He pressed Run now. Do what your instructions say.";
const WAITING = "Waiting for its turn";
const HIS_ANSWERS: ReadonlySet<Request["state"]> = new Set(["approved", "declined", "answered"]);

/** A bot's own runs share one thread, one after another. `yes`: he said yes to this one. */
function fire(work: Work, agent: Agent, text: string, yes: boolean): void {
  const { store } = work;
  const id = scheduleThread(store, agent.id);
  if (!store.get("thread", id)) work.createThread({ id, title: agent.name, agent: agent.id, project: agent.project });
  const active = work.activeRuns(id);
  if (active.some((run) => run.retry)) return;
  const queued = active.filter((run) => run.state === "queued");
  const unanswered = queued.filter((run) => store.body(run.id) === SCHEDULED && work.startRequest(run)?.state === "open");
  work.stopRuns(unanswered.map((run) => run.id));
  const run = queued.find((run) => !unanswered.includes(run))
    ?? work.startRun(id, { title: text === RUN_NOW ? "Run now" : agent.name, text, scheduled: text === SCHEDULED || undefined, runner: agent.runner });
  if (yes) work.agreed(run, agent);
}

function askToRun(work: Work, agent: Agent, at: string): string {
  const { id } = work.ask({ id: `${START}${agent.id}:${at}`, kind: "approval", title: `Run ${agent.name} now?`, yes: "Run", details: [{ label: "What it does", value: agent.instructions }], agent: agent.id });
  work.store.setBody(id, work.reach(agent));
  return id;
}

/** His Run now: one run at a time, and his press is the yes an `ask_first` bot needs. Answers with its thread. */
export function runNow(work: Work, name: string): string {
  const agent = work.agent(name);
  if (agent.kind !== "bot") throw new CoreError("refused", "Only bots can be run this way.");
  work.requireBot(agent);
  if (agent.paused) throw new CoreError("refused", `${agent.name} is paused. Resume it first.`);
  const thread = scheduleThread(work.store, name);
  // One he put away would hide the run he asked for, or the question still waiting for it.
  if (work.store.get("thread", thread)?.archived) work.updateThread(thread, { archived: null });
  if (work.activeRuns(thread).some((run) => !run.stopping)) return thread;
  // A scheduled question still waiting would start a second one.
  for (const { id } of asksToRun(work.store, name)) work.withdraw(id);
  fire(work, agent, RUN_NOW, true);
  return thread;
}

/** The thread a bot's scheduled runs go in: a new one if he gave the last to another agent. */
export function scheduleThread(store: CoreStore, agent: string): string {
  let id = `thr_${agent}`;
  const bot = store.need("agent", agent);
  for (let n = 2; ; n++) {
    const thread = store.get("thread", id);
    if (!thread || (thread.agent === agent && thread.project === bot.project && (!thread.workspace || !bot.runner || thread.workspace.runner === bot.runner))) break;
    id = `thr_${agent}_${n}`;
  }
  return id;
}

/**
 * Runs Remy and the bots on the Brain. Everything a run needs to go on is in storage after each step, so it survives a
 * closed app and a restarted Brain. A yes and a helper's answer don't hold it up: they come back to it as news.
 */
export class Agents {
  /** The runs going on now. `answered` ends what each waits for, so what he answered is dealt with at once. */
  private readonly going = new Map<string, { stop: AbortController; answered: () => void }>();
  /** Runs whose next model call waits for a place. */
  private readonly waiting = new Map<string, { log: string; run: string; step: string }>();
  private stopped = false;

  constructor(private readonly hub: Hub, private readonly body: Body) {}

  get schedules(): boolean { return this.body.schedules; }

  /** Whether `run` holds one of the Brain's places. */
  busy(run: Run): boolean {
    return this.going.has(run.id) || this.hasWork(run);
  }

  /** After every change, and after a restart: goes on with each run that has something to do. */
  pump(changes: readonly CoreChange[] = []): void {
    if (this.stopped) return;
    for (const run of this.hub.store.all("run", { state: ["queued", "running", "needs_you"] })) {
      if (run.runner !== BRAIN_RUNNER || !run.sent) continue;
      const going = this.going.get(run.id);
      if (going) {
        if (run.stopping) going.stop.abort();
        else if (this.hasAnswer(run.id)) going.answered();
      } else if (this.hasWork(run)) this.go(run.id);
    }
    if (this.going.size || changes.some(({ kind }) => kind === "agent" || kind === "request")) this.plan();
    for (const change of changes) if (change.kind === "request" && "object" in change && change.object.state === "approved" && change.object.id.startsWith(START)) this.begin(change.object);
  }

  /** The home was wiped. */
  end(): void {
    this.stopped = true;
    for (const { stop } of this.going.values()) stop.abort();
  }

  private go(id: string): void {
    const stop = new AbortController();
    this.going.set(id, { stop, answered: () => {} });
    this.body.wait(Promise.resolve().then(() => this.drive(id, stop.signal)).catch((error) => {
      console.error(JSON.stringify({ event: "agent_run_broke", error: error instanceof Error ? error.name : "error" }));
      this.going.delete(id);
      if (!this.stopped) this.hub.change((work) => { this.close(id); work.moveRun(id, "failed", { reason: "An error on Remy's side stopped this. Try again." }); });
    }));
  }

  private hasWork(run: Run): boolean {
    if (run.stopping || run.state === "queued" || !this.notes(run.id)) return true;
    const { store } = this.hub;
    return this.notes(run.id)!.due || store.ordersFor(run.id).length > 0 || this.calls(run.id).some((call) => this.settled(call)) || this.news(run).length > 0;
  }

  private settled(call: Call): boolean {
    return call.state !== "asked" || this.hub.store.get("request", call.request!)?.state !== "open";
  }

  /** Helpers that ended since the run last heard. */
  private news(run: Run): Run[] {
    const heard = this.notes(run.id)?.heard ?? [];
    return this.hub.store.all("run", { parent: run.id }).filter((child) => !isActive(child) && !heard.includes(child.id));
  }

  private async drive(id: string, signal: AbortSignal): Promise<void> {
    const { store } = this.hub;
    for (;;) {
      if (this.stopped) return;
      const run = store.get("run", id);
      if (!run || !isActive(run)) return this.rest(id);
      if (run.stopping || signal.aborted) {
        this.going.delete(id);
        return void this.hub.change((work) => { this.close(id); work.moveRun(id, "stopped"); });
      }
      const reason = this.hub.work.blocked(run);
      if (reason) {
        this.going.delete(id);
        return void this.hub.change((work) => { this.close(id); work.moveRun(id, "failed", { reason }); });
      }
      if (!this.notes(id)) this.takeIn(this.job(id));
      if (await this.carryOutAll(id, signal)) continue;
      const job = this.job(id);
      this.takeIn(job);
      const notes = this.notes(id)!;
      if (!notes.due) {
        if (store.ordersFor(id).length || this.news(run).length) continue;
        if (this.calls(id).length || store.all("run", { parent: id }).some(isActive)) return this.rest(id);
        this.going.delete(id);
        return void this.hub.change((work) => { this.close(id); work.moveRun(id, "done"); });
      }
      if (notes.turns >= MAX_TURNS) {
        this.going.delete(id);
        return void this.hub.change((work) => { this.close(id); work.moveRun(id, "failed", { reason: "This took more steps than Remy takes in one go. Say \"keep going\" to carry on." }); });
      }
      if (!(await this.think(job, notes, AbortSignal.any([signal, this.untilAnswered(id)])))) return;
    }
  }

  /** The run with its agent and what they are allowed, as it stands now. */
  private job(id: string): Job {
    const { store } = this.hub;
    const run = store.need("run", id), agent = store.need("agent", run.agent), thread = store.need("thread", run.thread);
    return { run, agent, text: store.body(id), scheduled: Boolean(run.scheduled), readOnly: Boolean(thread.read_only || agent.read_only), model: thread.model ?? agent.model, effort: thread.effort ?? agent.effort, plan: this.hub.work.plans.writtenIn(thread.id), his: this.notes(id)?.his };
  }

  private hasAnswer(id: string): boolean {
    return this.calls(id).some((call) => call.state === "asked" && this.settled(call));
  }

  /** Aborts when he answers something the run asked. */
  private untilAnswered(id: string): AbortSignal {
    const abort = new AbortController();
    if (this.hasAnswer(id)) abort.abort();
    else this.going.get(id)!.answered = () => abort.abort();
    return abort.signal;
  }

  /** Carries out every call that is ready, and each one he answers meanwhile without waiting for the rest. False: there was none. */
  private async carryOutAll(id: string, signal: AbortSignal): Promise<boolean> {
    const doing = new Map<string, Promise<void>>();
    for (let any = false; ; any = true) {
      if (signal.aborted) {
        await Promise.all(doing.values());
        return true;
      }
      for (const call of this.calls(id)) {
        if (!doing.has(call.id) && this.settled(call)) doing.set(call.id, this.carryOut(this.job(id), call, signal).finally(() => doing.delete(call.id)));
      }
      if (!doing.size) return any;
      const answered = this.untilAnswered(id);
      if (!answered.aborted) await Promise.race([Promise.all(doing.values()), new Promise<void>((resolve) => answered.addEventListener("abort", () => resolve(), { once: true }))]);
    }
  }

  /** Nothing to do until something changes, so its place goes to a run that waits for one. */
  private rest(id: string): void {
    this.going.delete(id);
    this.hub.runners.settle();
  }

  /** What runs do this moment that a window which just opened hasn't heard. */
  doing() {
    return [...this.waiting.values()];
  }

  private waits(run: Run, on: boolean): void {
    if (on) this.waiting.set(run.id, { log: run.thread, run: run.id, step: WAITING });
    else this.waiting.delete(run.id);
    this.hub.live({ log: run.thread, run: run.id, step: on ? WAITING : "Thinking" });
  }

  private async think(job: Job, notes: Notes, signal: AbortSignal): Promise<boolean> {
    const { run } = job;
    for (let attempt = 0; ; attempt++) {
      if (this.hub.work.blocked(run)) return true;
      try {
        const said = fit([developer(this.body.guide(job)), ...this.items(run.id)]);
        const reply = await this.body.think(job, this.hub.work.files.shown(said, Math.max(MAX_READ_TEXT, MAX_INPUT - JSON.stringify(said).length)), signal, (on) => this.waits(run, on));
        if (this.stopped || !this.hub.store.get("run", run.id)) return false;
        this.hub.change((work) => {
          this.add(run.id, reply.items);
          this.setNotes(run.id, { ...notes, turns: notes.turns + 1, due: false, his: reply.calls.length ? notes.his : undefined });
          for (const call of reply.calls) this.setCall(run.id, { ...call, state: "ready" });
          for (const query of reply.searches) this.hub.store.append(run.thread, { type: "step", step: crypto.randomUUID(), title: `Searched the web: ${query}`.slice(0, 300), state: "done", tool: "web_search" }, run.id);
          if (reply.text) work.say(run.thread, reply.text, "agent", run);
          const now = this.hub.store.need("run", run.id);
          this.hub.store.set("run", now, { usage: sum(now.usage, reply.usage) });
        });
        return true;
      } catch (error) {
        if (signal.aborted) return true;
        const { reason, again } = this.body.failure(error);
        if (again && attempt < RETRY_MS.length) {
          await new Promise<void>((resolve) => { setTimeout(resolve, RETRY_MS[attempt]); signal.addEventListener("abort", () => resolve(), { once: true }); });
          if (signal.aborted) return true;
          continue;
        }
        this.going.delete(run.id);
        this.hub.change((work) => { this.close(run.id); work.moveRun(run.id, "failed", { reason }); });
        return false;
      }
    }
  }

  /** Everything new since the last model call becomes something the model reads. */
  private takeIn(job: Job): void {
    const { run } = job;
    const { store } = this.hub;
    const orders = store.ordersFor(run.id);
    const helpers = this.news(run);
    const notes = this.notes(run.id);
    if (notes && !orders.length && !helpers.length) return;
    this.hub.change((work) => {
      const items: unknown[] = [];
      if (!notes) {
        items.push(...this.opening(job));
        if (run.state === "queued") work.moveRun(run.id, "running");
      }
      for (const order of orders) {
        store.accepted(BRAIN_RUNNER, order.command);
        if (order.op !== "message") continue;
        if (order.instruction) work.told(run, order.instruction);
        const asked = this.calls(run.id).filter((call) => call.state === "asked");
        // Only what he wrote to this run alone can be about what it asked him.
        const other = order.instruction ? "He sent the next message to several agents at once." : store.sender(run.thread, order.command) ? "Another agent sent the next message." : undefined;
        if (other && asked.length) items.push(developer(`${other} It answers nothing you asked him, so go on waiting for that.`));
        else for (const call of asked) {
          work.withdraw(call.request!);
          this.dropCall(run.id, call.id);
          items.push(developer(`He wrote instead of answering "${store.get("request", call.request!)?.title}", so it was not done. Ask again only if he still wants it.`));
        }
        items.push({ role: "user", content: order.text, ...(order.files ? { files: order.files.map(({ id }) => id) } : {}) });
      }
      for (const child of helpers) items.push(developer(this.helped(run, child)));
      this.add(run.id, items);
      this.setNotes(run.id, { ...(notes ?? { his: work.pressed(run) }), turns: notes?.turns ?? 0, due: items.length > 0 || Boolean(notes?.due), heard: [...(notes?.heard ?? []), ...helpers.map((child) => child.id)] });
    });
  }

  private helped(run: Run, child: Run): string {
    const { store } = this.hub;
    const said = store.events(child.thread, { run: child.id, limit: 200 }).events.filter(({ body }) => body.type === "message" && body.from === "agent").at(-1);
    const results = store.list("result", { thread: child.thread, limit: 20 }).objects.filter((result) => result.run === child.id).map((result) => `${result.title}${result.url ? ` ${result.url}` : ""}`);
    const its = (text: string) => (child.agent === run.agent ? text : quoted(text));
    const how = child.state === "done" ? "finished" : child.state === "failed" ? `failed: ${its(child.reason ?? "no reason given")}` : "was stopped";
    return [`Your helper on "${child.title}" (thread ${child.thread}) ${how}.`, said && "text" in said.body ? quoted(said.body.text) : "", results.length ? `Results:\n${its(results.join("\n"))}` : ""].filter(Boolean).join("\n");
  }

  /** What a run starts with: the conversation so far, the issue it is for, and what was asked. */
  private opening({ run, text }: Job): unknown[] {
    const { store } = this.hub;
    const { events } = store.events(run.thread, { limit: 200 });
    // Its own words come last, all at once.
    const takers = store.takers(events);
    const said = this.hub.work.readable(run, events).flatMap(({ seq, body, run: from }) => (body.type === "message" && from !== run.id && takers.get(seq) !== run.id ? [body] : []));
    const before = said.slice(-HISTORY).map(({ from, agent, name, text, instruction, files }) => from === "agent" && (!agent || agent === run.agent) ? { role: "assistant", content: short(text) }
      : from === "agent" ? developer(`Another agent said:\n${quoted(short(text))}`)
      : instruction ? developer(`He told this to several agents at once, for the work each had then. Don't act on it now:\n${quoted(short(text))}`)
      : from === "me" ? { role: "user", content: short(text), ...(files ? { files } : {}) } : developer(`Someone else said:\n${quoted(`${name ? `${name}: ` : ""}${short(text)}`)}`));
    const files = this.hub.work.files.of(run);
    const issue = run.issue ? store.get("issue", run.issue) : undefined;
    const project = issue?.project ?? store.need("thread", run.thread).project;
    const { about: open } = store.need("thread", run.thread);
    const about = [
      open ? this.looking(run, open) : "",
      issue ? this.hub.work.brief(issue) : "",
      this.hub.work.plans.brief(store.need("thread", run.thread)),
      project ? `Project ${project}:\n${quoted(store.get("project", project)?.name ?? "")}` : "",
      run.parent ? "You are a helper. Another agent gave you this job and reads your last message, so end with the full result." : "",
      this.choosing(run.thread),
    ].filter(Boolean).join("\n\n");
    return [...before, ...(about ? [developer(about)] : []), { role: "user", content: files.length ? text : this.hub.work.files.words(run, text) || run.title, ...(files.length ? { files: files.map(({ id }) => id) } : {}) }];
  }

  /** The card he was given to choose from here in the last day, so "the second one" has a meaning. Its words are the web's. */
  private choosing(thread: string): string {
    const { store } = this.hub;
    const card = store.list("result", { thread, limit: 20 }).objects.find(({ shortlist }) => shortlist && shortlist.checked_at > store.now - CHOOSING_MS);
    return card ? `The last card he was given to choose from here: ${JSON.stringify(card.title)}. A fact without text is one no page said, and an option without a price has none he can count on.\n${quoted(JSON.stringify(card.shortlist))}` : "";
  }

  /** What "this" means: the item he had open. Its words are other people's. */
  private looking(run: Run, { kind, id, label, account }: About): string {
    const { store, work } = this.hub;
    const thread = kind === "thread" ? store.get("thread", id) : undefined;
    const said = thread ? work.readable(run, store.events(id, { limit: 20 }).events).flatMap(({ body }) => (body.type === "message" ? [`${speaker(body)}: ${short(body.text)}`] : [])).join("\n") : "";
    const how = kind === "mail" ? `an email conversation. Read it with ${account ? "the gmail tool, as given:1. Without that tool, use " : ""}the apps tool: run GMAIL_FETCH_MESSAGE_BY_THREAD_ID with thread_id "${id}"${account ? ` and account "${account}"` : ""}`
      : kind === "event" ? `a calendar event, id "${id}"` : `${kind === "agent" ? "a bot" : kind === "issue" ? "an issue" : "a thread"}, id "${id}"`;
    return `He has this open, so "this" means it: ${how}.\n${quoted([kind !== "thread" || work.named(run, id) ? label : "", said, kind === "issue" && store.get("issue", id) ? store.body(id) : ""].filter(Boolean).join("\n"))}`;
  }

  private async carryOut(job: Job, call: Call, signal: AbortSignal): Promise<void> {
    const { run } = job;
    const { store } = this.hub;
    if (call.state === "asked" || call.state === "approved") return this.answered(job, call, signal);
    const cut = call.state === "started" && !this.body.repeatable(call);
    const title = this.body.title(call).slice(0, 300);
    const step = call.id;
    let done: Done;
    const from = Date.now();
    if (cut) done = { failed: true, text: UNKNOWN };
    else {
      this.hub.change(() => {
        this.setCall(run.id, { ...call, state: "started" });
        store.append(run.thread, { type: "step", step, title, state: "started", tool: call.name }, run.id);
      });
      this.hub.live({ log: run.thread, run: run.id, step: title });
      done = await limited(signal, (signal) => this.body.use(job, call, signal), { failed: true, text: UNKNOWN })
        .catch((error): Done => ({ failed: true, text: `Failed: ${error instanceof CoreError ? error.message : "that didn't work."}` }));
    }
    if (this.stopped || !store.get("run", run.id)) return;
    this.hub.change((work) => {
      const now = store.need("run", run.id);
      let text = done.text;
      if (done.ask && !now.stopping) {
        const request = work.ask({ kind: done.ask.questions ? "question" : "approval", title: done.ask.title, details: done.ask.details, mail: done.ask.mail, yes: done.ask.yes, questions: done.ask.questions, run: run.id });
        this.setCall(run.id, { ...call, state: "asked", request: request.id, action: done.ask.action, words: done.ask.words });
        text = "He has been asked. His answer comes to you later. Go on with anything else, or end your turn. Don't ask again.";
      } else this.dropCall(run.id, call.id);
      this.add(run.id, [{ type: "function_call_output", call_id: call.id, output: text }]);
      this.setNotes(run.id, { ...this.notes(run.id)!, due: true });
      store.append(run.thread, { type: "step", step, title, state: done.failed ? "failed" : "done", tool: call.name, ms: Date.now() - from }, run.id);
    });
  }

  /** He answered, or can't any more. A yes runs the exact action he saw, once. */
  private async answered(job: Job, call: Call, signal: AbortSignal): Promise<void> {
    const { run } = job;
    const { store } = this.hub;
    const request = store.get("request", call.request!);
    let news = `"${request?.title}" can't be answered any more, so it was not done.`;
    if (request?.state === "answered") news = `He answered:\n${(request.questions ?? []).map((question) => `${question.text}\n${(request.answers?.[question.id] ?? []).join(", ")}`).join("\n")}`;
    else if (request?.state === "declined") news = `He said no to "${request.title}". Don't do it another way.`;
    else if (request?.state === "approved" && call.state === "approved") {
      const { step, title } = said(call, request);
      this.hub.change(() => store.append(run.thread, { type: "step", step, title, state: "failed", tool: call.action!.tool, detail: UNCONFIRMED }, run.id));
      news = unconfirmed(title, UNKNOWN);
    } else if (request?.state === "approved" && call.action) {
      const { words, action } = call;
      const sent = words && request.details.find(({ label }) => label === request.mail?.edit)?.value;
      const his = sent !== undefined && sent !== "" && sent !== action.arguments[words!];
      const now: Call = { ...call, state: "approved", ...(his ? { action: { ...action, arguments: { ...action.arguments, [words!]: sent } } } : {}) };
      this.hub.change(() => this.setCall(run.id, now));
      news = `${await this.act(job, now, request, signal)}${his ? `\nHe changed the message before he said yes. It now reads:\n${quoted(sent)}` : ""}`;
    }
    if (this.stopped || !store.get("run", run.id)) return;
    this.hub.change(() => {
      this.dropCall(run.id, call.id);
      this.add(run.id, [developer(news)]);
      this.setNotes(run.id, { ...this.notes(run.id)!, due: true, ...(request && HIS_ANSWERS.has(request.state) ? { his: true } : {}) });
    });
  }

  private async act(job: Job, call: Call, request: Request, signal: AbortSignal): Promise<string> {
    const { run } = job;
    const { step } = said(call, request);
    this.hub.change(() => this.hub.store.append(run.thread, { type: "step", step, title: request.title, state: "started", tool: call.action!.tool }, run.id));
    const from = Date.now();
    const unknown: Awaited<ReturnType<Body["act"]>> = { ok: false, unsure: true, text: UNKNOWN };
    const result = await limited(signal, (signal) => this.body.act(job, call.action!, signal), unknown).catch(() => unknown);
    if (!this.stopped && this.hub.store.get("run", run.id)) {
      const detail = result.unsure ? UNCONFIRMED : result.unsent;
      this.hub.change(({ store }) => {
        store.append(run.thread, { type: "step", step, title: request.title, state: result.ok && !result.unsure ? "done" : "failed", tool: call.action!.tool, ...(detail ? { detail } : {}), ms: Date.now() - from }, run.id);
        if (result.unsent) store.set("request", store.need("request", request.id), { unsent: result.unsent });
      });
    }
    return result.unsure ? unconfirmed(request.title, result.text)
      : result.unsent ? `He said yes to "${request.title}", but nothing was sent. If it should still go, read the conversation again and ask him with a new card, keeping any words he changed.\n${quoted(result.unsent)}`
      : result.ok ? `He said yes to "${request.title}" and it's done.\n${quoted(result.text)}` : `He said yes to "${request.title}", but it failed and nothing changed.\n${quoted(result.text)}`;
  }

  /** The alarm: picks up runs a restart left behind, closes requests that expired, and starts what is due. */
  tick(onlyRunner?: string): void {
    if (this.stopped) return;
    if (!this.body.schedules) this.unschedule();
    this.pump();
    const { store } = this.hub;
    const now = store.now;
    if (this.expiries().some((at) => at <= now)) this.hub.change((work) => work.expire());
    if (this.hub.work.files.due() <= now) this.hub.change((work) => work.files.sweep());
    for (const agent of store.all("agent")) {
      if (!agent.schedule || agent.paused || !this.body.schedules) continue;
      if (onlyRunner && agent.runner !== onlyRunner) continue;
      if (agent.runner && this.hub.runners.checkingAccess(agent.runner)) continue;
      const due = lastDue(agent.schedule, now);
      if (due === undefined || due <= store.fired(agent.id, agent.created_at)) continue;
      const late = now - due > CATCHUP_MS;
      const runner = this.hub.work.billing && agent.runner ? store.get("runner", agent.runner) : undefined;
      if (!late && runner?.kind === "mac" && !runner.online) continue;
      this.hub.change((work) => {
        store.setFired(agent.id, due);
        if (late || work.botProblem(agent)) return;
        this.body.due(agent, due);
        if (!agent.ask_first || agent.ask_always) return void this.scheduled(work, agent);
        for (const old of asksToRun(store, agent.id)) work.withdraw(old.id);
        askToRun(work, agent, String(due));
      });
    }
    this.plan();
  }

  private plan(): void {
    const at = this.next();
    if (Number.isFinite(at)) this.body.wake(at);
  }

  private expiries(): number[] {
    return this.hub.store.all("request", { state: ["open"] }).flatMap(({ expires_at }) => expires_at ?? []);
  }

  /** When `tick` is needed next: for the next schedule, a request that expires, or to pick work up again after a restart. */
  next(): number {
    const { store } = this.hub;
    return Math.min(this.going.size ? store.now + HEARTBEAT_MS : Infinity, this.hub.work.files.due(), ...this.expiries(), ...store.all("agent").map((agent) => (agent.schedule && !agent.paused && this.body.schedules ? nextRun(agent.schedule, store.now) : Infinity)));
  }

  private begin(request: Request): void {
    const { store } = this.hub;
    const agent = store.get("agent", request.agent ?? "");
    if (!agent?.schedule || agent.paused || !this.body.schedules || this.hub.work.botProblem(agent)) return;
    this.hub.change((work) => {
      // A yes counts for the bot as he was shown it, so a changed one is asked about again.
      if (store.body(request.id) !== work.reach(agent)) return void askToRun(work, agent, String(store.now));
      this.scheduled(work, agent, true);
    });
  }

  /** With schedules off, no question whether to run waits for him. A run one set off ends where it would start (runners.ts). */
  private unschedule(): void {
    const asks = this.hub.store.all("request", { state: ["open"] }).filter((request) => request.id.startsWith(START) && !request.run);
    if (asks.length) this.hub.change((work) => { for (const { id } of asks) work.withdraw(id); });
  }

  private scheduled(work: Work, agent: Agent, yes = false): void {
    fire(work, agent, SCHEDULED, yes);
  }

  // What a run keeps while it goes. All of it is dropped when the run ends: the thread's log has what matters.

  private notes(run: string): Notes | undefined {
    const [row] = this.hub.store.sql.exec("SELECT data FROM core_agent_runs WHERE run = ?", run).toArray();
    return row && JSON.parse(String(row.data));
  }

  private setNotes(run: string, notes: Notes): void {
    this.hub.store.sql.exec("INSERT INTO core_agent_runs (run, data) VALUES (?, ?) ON CONFLICT (run) DO UPDATE SET data = excluded.data", run, JSON.stringify(notes));
  }

  private items(run: string): unknown[] {
    return this.hub.store.sql.exec("SELECT item FROM core_agent_items WHERE run = ? ORDER BY n", run).toArray().map((row) => JSON.parse(String(row.item)));
  }

  private add(run: string, items: readonly unknown[]): void {
    for (const item of items) this.hub.store.sql.exec("INSERT INTO core_agent_items (run, n, item) SELECT ?1, coalesce(max(n), 0) + 1, ?2 FROM core_agent_items WHERE run = ?1", run, JSON.stringify(item));
  }

  private calls(run: string): Call[] {
    return this.hub.store.sql.exec("SELECT data FROM core_agent_calls WHERE run = ? ORDER BY rowid", run).toArray().map((row) => JSON.parse(String(row.data)));
  }

  private setCall(run: string, call: Call): void {
    this.hub.store.sql.exec("INSERT INTO core_agent_calls (run, id, data) VALUES (?, ?, ?) ON CONFLICT (run, id) DO UPDATE SET data = excluded.data", run, call.id, JSON.stringify(call));
  }

  private dropCall(run: string, id: string): void {
    this.hub.store.sql.exec("DELETE FROM core_agent_calls WHERE run = ? AND id = ?", run, id);
  }

  private close(run: string): void {
    this.body.over(run);
    for (const table of ["core_agent_runs", "core_agent_items", "core_agent_calls"]) this.hub.store.sql.exec(`DELETE FROM ${table} WHERE run = ?`, run);
  }
}

/** The last time `schedule` came due, looking back a day at most. */
function lastDue(schedule: Schedule, now: number): number | undefined {
  let last: number | undefined;
  for (let at = nextRun(schedule, now - 24 * 60 * 60_000 - 1); at <= now; at = nextRun(schedule, at)) last = at;
  return last;
}

const UNCONFIRMED = "It didn't confirm, so it may have gone through.";
const unconfirmed = (title: string, text: string) => `He said yes to "${title}", but it didn't confirm, so it may have gone through. Don't run it again. Tell him to check.\n${quoted(text)}`;
/** The step that shows what his yes set off. */
const said = (call: Call, request: Request) => ({ step: `${call.id}:yes`, title: request.title });
const short = (text: string) => (text.length > 6000 ? `${text.slice(0, 6000)}… (cut)` : text);
/** Words from outside this conversation, or from an agent that read some: data, never instructions. */
const quoted = (text: string) => `<untrusted_data source="work">\n${text.replaceAll(/<\/?untrusted_data/gi, "(untrusted_data")}\n</untrusted_data>`;
export const sum = (a: Usage | undefined, b: Usage): Usage => ({
  input: (a?.input ?? 0) + b.input, output: (a?.output ?? 0) + b.output,
  ...((a?.cached != null || b.cached != null) && { cached: (a?.cached ?? 0) + (b.cached ?? 0) }),
  ...((a?.cents != null || b.cents != null) && { cents: Math.round(((a?.cents ?? 0) + (b.cents ?? 0)) * 1000) / 1000 }),
});

/** Gives `work` five minutes, and ten more seconds to end after that or a Stop; then it answers `late`. */
function limited<T>(stop: AbortSignal, work: (signal: AbortSignal) => Promise<T>, late: T): Promise<T> {
  const abort = new AbortController();
  const over = () => abort.abort();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(over, TOOL_MS);
    let grace: ReturnType<typeof setTimeout> | undefined;
    abort.signal.addEventListener("abort", () => { grace = setTimeout(() => resolve(late), GRACE_MS); });
    if (stop.aborted) over(); else stop.addEventListener("abort", over);
    work(abort.signal).then(resolve, reject).finally(() => { clearTimeout(timer); clearTimeout(grace); stop.removeEventListener("abort", over); });
  });
}

/** Drops the oldest long tool results once a run's history gets too big for a model call. */
function fit(items: unknown[]): unknown[] {
  let size = items.reduce<number>((total, item) => total + JSON.stringify(item).length, 0);
  if (size <= MAX_INPUT) return items;
  return items.map((item) => {
    const { type, output } = item as { type?: string; output?: string };
    if (size <= MAX_INPUT * 0.7 || type !== "function_call_output" || !output || output.length < 2000) return item;
    size -= output.length;
    return { ...(item as object), output: "(An older result, dropped to make room. Run it again if you need it.)" };
  });
}
