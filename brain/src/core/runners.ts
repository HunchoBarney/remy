import { z } from "zod";
import type { CoreOutbound, PullRequest, ReviewView, Run, Runner, RunnerCommand, RunnerInbound, RunnerOutbound, RunnerReport, Workspace } from "../core-contract.ts";
import { type Changed, CoreError, type CoreStore } from "./store.ts";
import type { Agents } from "./agents.ts";
import { completedCheckout, pairChanged, unavailable } from "./plan-checkout.ts";
import { ACTIVE, BRAIN_RUNNER, isActive, type Work, wordsOf } from "./work.ts";
import { pendingFolders } from "./projects.ts";

export const RUNNER = "runner.v1";
/** How deep runs may start runs: a lead, its helpers and theirs. */
export const MAX_DEPTH = 3;
const MAX_REPORTS = 200;
const FETCH_MS = 15_000;
const ASKED = "Waiting for your OK.";

const key = z.string().regex(/^[\w.-]{1,36}$/);
const name = z.string().min(1).max(80);
const line = z.string().trim().min(1).max(500);
const count = z.number().nonnegative();
const on = z.literal(true);
const reports = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("state"), state: z.enum(["running", "done", "failed", "stopped"]), reason: line.optional(), cut: on.optional(), pin_refused: on.optional(), held: on.optional(),
    checkout: z.object({ folder: line, workspace: name, head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable() }).optional().catch(undefined),
  }),
  z.object({ type: z.literal("waiting"), reason: line.optional() }),
  z.object({ type: z.literal("message"), text: z.string().min(1).max(64_000), from: z.literal("me").optional() }),
  z.object({ type: z.literal("step"), key, title: line, state: z.enum(["started", "done", "failed"]), tool: line.optional(), detail: z.string().max(4000).optional(), ms: count.optional(), exit: z.number().int().optional(), full: on.optional() }),
  z.object({
    type: z.literal("request"), key, kind: z.enum(["approval", "question"]), title: line, expires_at: count.optional(),
    details: z.array(z.object({ label: line, value: z.string().max(8000) })).max(20).optional(), yes: z.string().trim().min(1).max(24).optional(),
    questions: z.array(z.object({ id: key, text: line, options: z.array(line).min(1).max(20).optional(), several: on.optional(), open: on.optional() })).min(1).max(10).optional(),
  }),
  z.object({ type: z.literal("request.closed"), key }),
  z.object({ type: z.literal("verification"), text: line }),
  z.object({
    type: z.literal("result"), key, result: z.object({
      kind: z.enum(["draft", "diff", "pull_request", "file", "call", "note"]), title: line, summary: z.string().max(8000).optional(), full: on.optional(), unavailable: on.optional(),
      url: z.url({ protocol: /^https$/ }).max(2000).optional(), stats: z.object({ files: count, added: count, removed: count }).optional(),
      pull_request: z.object({
        state: z.enum(["draft", "open", "merged", "closed"]).optional(), checks: z.enum(["pending", "passing", "failing"]).optional(), head: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
      }).optional(),
    }),
  }),
  z.object({ type: z.literal("workspace"), id: line, repo: line.optional(), branch: line.optional(), base: line.optional() }),
  z.object({ type: z.literal("usage"), usage: z.object({ input: count, output: count, cached: count.optional(), cents: count.optional(), session: name.optional() }) }),
]) satisfies z.ZodType<RunnerReport>;

const inbound = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("runner.hello"), name: line, engines: z.array(line).max(20), parallel: z.number().int().min(1).max(64),
    folders: z.array(z.object({ folder: line, name: line, repo: line.optional(), branch: line.optional() })).max(200),
    merges: on.optional(), pins: on.optional(), plan_pairs: on.optional(), receipts: on.optional(), queue_review: on.optional(), queue_continues: on.optional(),
    codex: z.enum(["managed", "refused", "limited"]).optional(),
    files: on.optional(), review_epoch: z.uuid().optional(),
    runs: z.array(z.object({ run: name, active: z.boolean(), begun: name.optional(), launched: on.optional(), in_flight: on.or(z.literal("checking")).optional() })).max(1000),
  }),
  z.object({ type: z.literal("runner.accept"), command: name, waiting: line.optional(), error: line.optional(), missed: on.optional() }),
  z.object({
    type: z.literal("runner.begin"), run: z.string().regex(/^run_[0-9a-f-]{36}$/), thread: z.string().regex(/^thr_[0-9a-f-]{36}$/), parent: name.optional(), title: line, reason: line.optional(),
    by: z.enum(["me", "agent"]).optional(), text: z.string().min(1).max(64_000).optional(), folder: line.optional(), access: z.enum(["read", "write"]).optional(),
    model: name.optional(), effort: z.enum(["low", "medium", "high"]).optional(),
  }),
  z.object({ type: z.literal("runner.report"), run: name, seq: z.number().int().positive(), reports: z.array(z.unknown()).min(1).max(MAX_REPORTS) }),
  z.object({ type: z.literal("runner.live"), run: name, step: line.optional(), text: z.string().max(16_000).optional(), from: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal("runner.review"), run: name, stamp: z.number().int().positive() }),
  z.object({ type: z.literal("runner.part"), fetch: name, text: z.string().optional(), next: count.optional(), error: line.optional(), gone: on.optional() }),
  z.object({ type: z.literal("runner.read"), read: name, run: name, file: name, offset: z.number().int().nonnegative() }),
]);
const passRevision = /^Configured test passed \(exit 0\) on ([0-9a-f]{40}|[0-9a-f]{64})\.$/;
const reviewObservation = z.object({ run: name, seq: z.number().int().nonnegative(), stamp: z.number().int().positive(), text: line });

/** An answer to `runner.fetch`. `gone`: its runner never has that again. */
type Part = { text?: string; next?: number; error?: string; gone?: true };
/** What a runner may send, with each report still unread: one bad report must not hold up the rest. */
type Sent = Exclude<RunnerInbound, { type: "runner.report" }> | { type: "runner.report"; run: string; seq: number; reports: unknown[] };

/** The devices that run things, by runner id. */
export interface Devices {
  online(): Iterable<string>;
  /** False when it couldn't be sent. */
  send(runner: string, message: RunnerOutbound): boolean;
  /** A run said where it works. */
  placed?(run: Run, workspace: Omit<Workspace, "runner">): void;
}
export type Live = Omit<Extract<CoreOutbound, { type: "core.live" }>, "type">;
interface Hub {
  store: CoreStore;
  work: Work;
  devices: Devices;
  agents?: Agents;
  change<T>(run: (work: Work) => T): Changed & { value: T };
  live(message: Live): void;
  review?(runner: string, review?: [run: string, text: string | null]): void;
  shown(log: string): boolean;
  /** The message a run was writing when it was last heard of. */
  unfinished(run: string): string | undefined;
}

/**
 * The brain's end of the runner protocol (docs/core-protocol.md). A command stays in storage until its device accepts
 * it and a report counts once, by its number, so either side can disappear at any moment and pick up where it was.
 */
export class Runners {
  /** The last command sent to each device on its present connection. */
  private readonly sent = new Map<string, number>();
  private readonly checking = new Set<string>();
  /** Runs each device began while it was away and hasn't told us about yet, with their threads: nothing else starts there. */
  private readonly began = new Map<string, Map<string, string>>();
  private readonly fetches = new Map<string, { runner: string; done(part: Part): void }>();
  private readonly reviewing = new Map<string, { id: string; runner: string; after: number; again?: true }>();
  private readonly reviewEpochs = new Map<string, string>();
  private readonly views = new Map<string, ReviewView>();

  constructor(private readonly hub: Hub) {}

  checkingAccess(runner: string): boolean {
    return this.checking.has(runner);
  }

  /** After a restart: a device whose socket is gone is offline, and one still connected says what it holds. */
  restore(): void {
    const online = new Set(this.hub.devices.online());
    const remembered = this.devices().filter((runner) => runner.codex);
    for (const runner of remembered) if (online.has(runner.id)) this.checking.add(runner.id);
    if (remembered.length) this.hub.change(() => {
      for (const runner of remembered) this.hub.store.set("runner", runner, { codex: undefined });
    });
    for (const { id } of this.devices()) if (online.has(id)) this.hub.devices.send(id, { type: "runner.ask" }); else this.gone(id);
  }

  private devices(): Runner[] {
    return this.hub.store.all("runner").filter((runner) => runner.id !== BRAIN_RUNNER && runner.online);
  }

  handle(runner: string, kind: Runner["kind"], raw: unknown): void {
    const parsed = inbound.safeParse(raw);
    if (!parsed.success) return void console.warn(JSON.stringify({ event: "runner_message_invalid", type: String((raw as { type?: unknown } | null)?.type).slice(0, 40) }));
    const message = parsed.data as Sent;
    switch (message.type) {
      case "runner.hello": return this.hello(runner, kind, message);
      case "runner.accept": return this.accept(runner, message);
      case "runner.begin": return this.begin(runner, message);
      case "runner.report": return this.report(runner, message);
      case "runner.live": {
        const run = this.hub.store.get("run", message.run);
        if (run && run.runner === runner && isActive(run)) this.hub.live({ log: run.thread, run: run.id, step: message.step, text: message.text, from: message.from });
        return;
      }
      case "runner.review": {
        const run = this.hub.store.get("run", message.run);
        if (kind === "mac" && run?.runner === runner && !run.merge) this.askReview(run, message.stamp);
        return;
      }
      case "runner.part": {
        const fetch = this.fetches.get(message.fetch);
        if (fetch?.runner === runner) fetch.done({ text: message.text, next: message.next, error: message.error, gone: message.gone });
        return;
      }
      case "runner.read": return this.read(runner, message);
    }
  }

  private read(runner: string, { read, run, file, offset }: Extract<Sent, { type: "runner.read" }>): void {
    const { store, work, devices } = this.hub;
    try {
      devices.send(runner, { type: "runner.file", read, ...store.change(() => work.files.readFor(runner, run, file, offset)).value });
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      devices.send(runner, { type: "runner.file", read, error: error.message });
    }
  }

  private delivery(command: RunnerCommand): RunnerCommand {
    const { work, store } = this.hub;
    if (command.op !== "start" || !store.get("run", command.run)?.retry) return command;
    const reviewed = work.reviews.get(command.run);
    work.reviews.delete(command.run);
    return { ...command, review: reviewed?.review ?? "expired", ...(reviewed?.model && { model: reviewed.model }), ...(reviewed?.piece && { resume_piece: true }) };
  }

  private expireReviews(runner: string): void {
    const { reviews, reviewers } = this.hub.work;
    reviewers.delete(runner);
    for (const [run, pending] of reviews) if (pending.runner === runner) reviews.delete(run);
  }

  private hello(runner: string, kind: Runner["kind"], { name, engines, parallel, folders, pins, plan_pairs, merges, files, runs, codex, receipts, queue_review, queue_continues, review_epoch }: Extract<Sent, { type: "runner.hello" }>): void {
    const { store, devices } = this.hub;
    if (kind === "mac" && this.reviewEpochs.get(runner) !== review_epoch) {
      this.clearReviewConnection(runner);
      if (review_epoch) this.reviewEpochs.set(runner, review_epoch);
      else this.reviewEpochs.delete(runner);
    }
    if (!queue_continues || !queue_review || kind !== "mac" || codex !== "managed" || !engines.includes("codex") || !this.sent.has(runner)) this.expireReviews(runner);
    const rechecking = this.checking.delete(runner);
    if (kind === "mac" && queue_review) this.hub.work.reviewers.add(runner);
    const resolving = new Set(runs.filter((one) => one.active && (one.launched || one.in_flight)).map((one) => one.run));
    const held = new Map(runs.map(({ run, active, begun }) => [run, active && !(begun && !store.get("run", run))]));
    this.began.set(runner, new Map(runs.flatMap(({ run, active, begun }): [string, string][] => active && begun && !store.get("run", run) ? [[run, begun]] : [])));
    const { value: reconnected } = this.hub.change((work) => {
      const about = { kind, name, engines, parallel, folders, pins: kind === "mac" ? pins : undefined, plan_pairs: kind === "mac" && pins ? plan_pairs : undefined, merges: kind === "mac" ? merges : undefined, files, online: true, seen_at: store.now, codex: kind === "mac" && engines.includes("codex") ? codex : undefined };
      const known = store.get("runner", runner);
      const check = known && kind === "mac" && JSON.stringify(known.folders) !== JSON.stringify(folders) ? pendingFolders(work, runner) : undefined;
      if (known) store.set("runner", known, about);
      else store.add("runner", { id: runner, ...about });
      for (const folder of folders) if (store.firstSeen(runner, folder.folder)) work.placeFolder(runner, folder);
      check?.();
      for (const run of work.activeRuns()) {
        if (run.runner !== runner || !run.sent) continue;
        const start = held.has(run.id) ? undefined : work.unanswered(run);
        if (!run.stopping && !run.merge && (held.get(run.id) || start)) {
          const thread = store.need("thread", run.thread);
          const preparing = !run.started_at && !resolving.has(run.id);
          const blocked = thread.pin && (unavailable(store, thread.pin, runner, thread.project) ?? (preparing && pairChanged(store, thread, run)));
          if (blocked) {
            work.moveRun(run.id, "failed", { reason: blocked });
            continue;
          }
        }
        if (!run.merge && !run.stopping && work.blocked(run)) {
          const check = receipts && kind === "mac" && held.has(run.id);
          const orders = store.ordersFor(run.id);
          if (orders.some((order) =>
            order.op === "start" || order.op === "message" && !check || order.op === "answer" && ("answers" in order || order.yes))) {
            work.stopRuns([run.id]);
            continue;
          }
          if (check) for (const order of orders) if (order.op === "message") store.receiptOnly(order);
        }
        if (held.has(run.id)) {
          if (run.lost) store.set("run", run, { lost: undefined });
          continue;
        }
        if (start && run.retry && !queue_review) {
          work.moveRun(run.id, "failed", { reason: "Update Remy on the Mac and review the waiting messages again." });
          continue;
        }
        if (start) {
          // It goes out again below, as it was, unless that may not start any more.
          if (this.barred(run) || work.outdated(run, start)) work.again(run);
        // A merge order goes out again only while nothing came of it: a computer that lost one could ask about something else by now.
        } else if (!store.ordersFor(run.id).some(({ op }) => op === "merge")) {
          work.unconfirmed(({ id }) => id === run.id, `${name} no longer has this work.`);
          if (!store.ordersFor(run.id).some((command) => command.op === "stop")) this.lost(work, run, run.stopping ? "stopped" : "failed", { reason: run.stopping ? undefined : `${name} no longer has this work.` });
        }
      }
      work.forgotten(runner, held, `${name} no longer has this work.`);
      for (const [id, active] of held) {
        const run = store.get("run", id);
        const wanted = run && run.runner === runner && isActive(run) && !run.stopping;
        if (active && !wanted && !store.ordersFor(id).some((command) => command.op === "stop")) store.order(runner, { command: crypto.randomUUID(), run: id, op: "stop" });
      }
      return known?.kind === "mac" && !known.online;
    });
    const orders = store.orders(runner);
    this.sent.set(runner, orders.at(-1)?.n ?? 0);
    const questions: { run: string; command: string }[] = [];
    const commands = orders.flatMap(({ command }) => {
      if (command.op !== "receipt") return [this.delivery(command)];
      if (receipts && kind === "mac") questions.push({ run: command.run, command: command.command });
      return [];
    });
    devices.send(runner, { type: "runner.ready", runner, commands, ...(questions.length && { receipts: questions }), acked: Object.fromEntries([...held.keys()].map((id) => [id, store.reported(id)])), live: true });
    if (rechecking) this.hub.agents?.tick();
    else if (this.hub.work.billing && reconnected) this.hub.agents?.tick(runner);
  }

  /** Nothing more comes of a run, so he keeps what it had written of its last message. */
  private lost(work: Work, run: Run, state: "failed" | "stopped", why: { reason?: string }): void {
    const words = this.hub.unfinished(run.id) ?? (run.lost && this.hub.store.body(wordsOf(run.id)));
    if (words) work.say(run.thread, words, "agent", run);
    work.moveRun(run.id, state, why);
  }

  /** A device's connection ended. Its work goes on there, so its runs keep their state and are marked `lost`. */
  gone(runner: string): void {
    const { store } = this.hub;
    this.expireReviews(runner);
    this.clearReviewConnection(runner);
    this.reviewEpochs.delete(runner);
    const rechecking = this.checking.delete(runner);
    this.sent.delete(runner);
    this.began.delete(runner);
    for (const fetch of this.fetches.values()) if (fetch.runner === runner) fetch.done({ error: "That device went offline." });
    const known = store.get("runner", runner);
    if (!known?.online) return;
    this.hub.change((work) => {
      store.set("runner", known, { online: false, seen_at: store.now, codex: undefined });
      for (const run of work.activeRuns()) if (run.runner === runner && run.sent && !run.lost) {
        store.setBody(wordsOf(run.id), this.hub.unfinished(run.id) ?? "");
        store.set("run", run, { lost: true });
      }
    });
    if (rechecking) this.hub.agents?.tick();
  }

  /** A computer joined that only runs work. False when it was known already. */
  added(runner: string, name: string, kind: Runner["kind"]): boolean {
    const { store } = this.hub;
    if (store.get("runner", runner)) return false;
    this.hub.change(() => store.add("runner", { id: runner, name, kind, engines: [], parallel: 1, online: false }));
    return true;
  }

  /** He took it away for good, so nothing will come back from it. */
  removed(runner: string): void {
    const { store } = this.hub;
    const known = store.get("runner", runner);
    if (!known) return;
    this.hub.change((work) => {
      work.unconfirmed((run) => run.runner === runner, `${known.name} was removed.`);
      // What he said last is in the thread. Nothing is left to start it on.
      store.dropOrdersTo(runner);
      for (const run of work.activeRuns()) if (run.runner === runner) this.lost(work, run, "failed", { reason: run.stopping ? `${known.name} was removed before it said that this had stopped.` : `${known.name} was removed.` });
      store.dropOrdersTo(runner);
      work.dropFolders(runner);
      store.remove("runner", runner);
    });
  }

  private accept(runner: string, { command: id, waiting, error, missed }: Extract<Sent, { type: "runner.accept" }>): void {
    const { store } = this.hub;
    this.hub.change((work) => {
      const kind = store.get("runner", runner)?.kind;
      const retryRemoval = error !== undefined && (kind === "mac" || kind === "pc");
      const command = store.accepted(runner, id, retryRemoval);
      const run = command && store.get("run", command.run);
      if (!run) return;
      const told = (command.op === "message" || command.op === "receipt") && command.instruction;
      if (error === undefined) {
        if (command.op === "start" && waiting && run.state === "queued") store.set("run", run, { reason: waiting });
        if (told) work.told(run, told);
        return;
      }
      if (told) work.missed(run, told, error);
      else if (command.op === "start" || command.op === "merge") work.moveRun(run.id, "failed", { reason: error });
      else if (command.op === "stop") store.set("run", run, { reason: error });
      else if (command.op === "message" && !missed && !run.stopping && run.state !== "stopped") work.startRun(run.thread, { agent: run.agent, text: command.text, runner, owed: [id] });
      else store.append(run.thread, { type: "step", step: id, title: "That didn't reach the work in progress.", state: "failed", detail: error }, run.id);
    });
  }

  private begin(runner: string, message: Extract<Sent, { type: "runner.begin" }>): void {
    const { run: id, thread, parent, title, reason, text } = message;
    const his = message.by === "me" && !parent;
    const { store, devices } = this.hub;
    this.began.get(runner)?.delete(id);
    const known = store.get("run", id);
    if (known?.runner === runner) return void devices.send(runner, { type: "runner.ack", run: id, seq: store.reported(id) });
    try {
      this.hub.change((work) => {
        const above = parent ? store.need("run", parent) : undefined;
        const refuse = () => { throw new CoreError("refused", "That work may not start."); };
        if (known || (above && (above.runner !== runner || !isActive(above) || above.stopping || above.depth + 1 > MAX_DEPTH))) refuse();
        const place = store.get("thread", thread);
        if (his) {
          if (place && ![place.runner, place.workspace?.runner].includes(runner)) refuse();
          const { model, effort, access } = message;
          if (place?.archived) store.set("thread", place, { archived: undefined });
          else if (!place) {
            const project = store.all("project").find(({ folders }) => folders.some((folder) => folder.runner === runner && folder.folder === message.folder));
            work.createThread({ id: thread, title, project: project?.id, runner, model, effort, read_only: access === "read" || undefined });
          }
          const said = text ? work.say(thread, text, "me") : undefined;
          work.startRun(thread, { title, text, runner, begun: id, access, said });
          return;
        }
        if (!place) {
          if (!above) refuse();
          const from = store.need("thread", above!.thread);
          work.createThread({ id: thread, title, agent: above!.agent, project: from.project, parent: from.id, runner, read_only: from.read_only });
        } else if (above ? place.id !== above.thread && place.parent !== above.thread : place.workspace?.runner !== runner || place.state === "stopped" || place.archived) refuse();
        if (work.activeRuns(thread).some((other) => other.sent && other.runner !== runner)) refuse();
        const run = work.startRun(thread, { title, parent, runner, begun: id, agent: above?.agent, issue: above?.issue });
        if (reason) store.set("run", run, { reason });
      });
      devices.send(runner, { type: "runner.ack", run: id, seq: 0 });
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      this.hub.change(() => store.order(runner, { command: crypto.randomUUID(), run: id, op: "stop" }));
      this.settle();
    }
  }

  private report(runner: string, { run: id, seq, reports: sent }: Extract<Sent, { type: "runner.report" }>): void {
    const { store, devices } = this.hub;
    const run = store.get("run", id);
    const ack = (seq: number) => void devices.send(runner, { type: "runner.ack", run: id, seq });
    if (run?.runner !== runner) return ack(seq + sent.length - 1);
    const last = store.reported(id);
    const fresh = seq > last + 1 ? [] : sent.slice(last + 1 - seq);
    if (!fresh.length) return ack(last);
    this.hub.change((work) => {
      for (const raw of fresh) {
        const parsed = reports.safeParse(raw);
        if (parsed.success) this.apply(work, store.need("run", id), parsed.data);
        else this.unread(work, run, raw);
      }
      store.setReported(id, last + fresh.length);
      // It has that order, whether or not it could say so.
      for (const { command, op } of store.ordersFor(id)) if (op === "merge") store.accepted(runner, command);
    });
    ack(last + fresh.length);
  }

  /** A report the brain can't read is passed over, but its run is never left waiting for an answer nobody will be asked for. */
  private unread(work: Work, run: Run, raw: unknown): void {
    const { type, key: asked } = (raw ?? {}) as { type?: unknown; key?: unknown };
    console.warn(JSON.stringify({ event: "runner_report_invalid", type: String(type).slice(0, 40) }));
    if (type === "state") work.moveRun(run.id, "failed", { reason: "Remy couldn't read how this ended. Update Remy on that device." });
    else if (type === "request" && key.safeParse(asked).success && isActive(run)) this.decline(work, run, String(asked), "Remy couldn't read what it asked, so the answer was no.");
  }

  private decline(work: Work, run: Run, asked: string, why: string): void {
    work.decline(run, asked);
    this.hub.store.append(run.thread, { type: "step", step: asked, title: why, state: "failed" }, run.id);
  }

  private apply(work: Work, run: Run, report: RunnerReport): void {
    const { store } = this.hub;
    /** What a finished run may still say: how its pull request is doing, and what it used. */
    if (!isActive(run) && !["result", "workspace", "usage", "verification"].includes(report.type)) return;
    switch (report.type) {
      case "state":
        if (run.state === "queued" && report.state !== "stopped" && !(report.state === "failed" && report.held)) work.moveRun(run.id, "running", { reason: report.state === "running" ? report.reason : undefined });
        if (report.state === "failed" && report.pin_refused && !run.merge && store.need("thread", run.thread).pin?.runner === run.runner) {
          store.set("run", store.need("run", run.id), { pin_refused: true });
        }
        if (report.state === "failed" && run.planPlace && run.started_at !== undefined && !run.stopping && !report.held && !report.pin_refused) {
          store.set("run", run, { reportedFailure: true });
        }
        if (report.state === "done" && !run.merge) {
          const thread = store.need("thread", run.thread);
          if (thread.pin && !thread.pin.refused && thread.pin.runner === run.runner && thread.workspace?.runner === run.runner) store.set("thread", thread, { pin: undefined });
        }
        if (report.state === "done" && report.checkout && completedCheckout(store, run, report.checkout)) {
          store.set("run", store.need("run", run.id), { checkout: report.checkout });
        }
        // He stopped it on that device, so what he queued behind it doesn't start either.
        if (report.state === "stopped" && !run.stopping && !report.cut && !run.merge) work.stopRuns(work.activeRuns(run.thread).flatMap((next) => (next.state === "queued" && !next.sent ? [next.id] : [])));
        if (report.state !== "running") work.moveRun(run.id, report.state, { reason: report.reason, held: report.held, cut: report.state === "stopped" && !run.stopping ? report.cut : undefined });
        return;
      case "waiting":
        if (run.state === "queued" && run.reason !== report.reason) store.set("run", run, { reason: report.reason });
        return;
      case "message": return void work.say(run.thread, report.text, report.from ?? "agent", run);
      case "step": {
        const { type, key, ...step } = report;
        return void store.append(run.thread, { type, step: key, ...step }, run.id);
      }
      case "request": {
        const { type: _, key, ...request } = report;
        const id = `${run.id}:${key}`;
        if (run.stopping || store.get("request", id)) return;
        if ((request.kind === "question") !== Boolean(request.questions)) return this.decline(work, run, key, "It asked nothing Remy could show, so the answer was no.");
        if (run.state === "queued") work.moveRun(run.id, "running");
        return void work.ask({ ...request, id, run: run.id });
      }
      case "request.closed": return work.withdraw(`${run.id}:${report.key}`);
      case "verification":
        if (!run.merge && run.runner && store.get("runner", run.runner)?.kind === "mac") {
          this.showReview(run.id, run.runner);
          const test_pass = passRevision.exec(report.text)?.[1], verification = test_pass ? undefined : report.text;
          if (run.test_pass !== test_pass || run.verification !== verification) store.set("run", run, { test_pass, verification });
        }
        return;
      case "result": {
        const id = `${run.id}:${report.key}`;
        const { url, title, pull_request } = report.result;
        const own = store.get("result", id);
        // What a merge says is about a pull request the thread has already.
        const known = own ? [own] : run.merge ? store.all("result", { thread: run.thread }).filter((result) => result.kind === "pull_request" && result.url === url) : [];
        for (const result of known) store.set("result", result, { ...report.result, ...(report.result.kind === "diff" && { stats: report.result.stats, unavailable: report.result.unavailable }), pull_request: pull_request && { ...result.pull_request, ...pull_request } });
        if (!known.length) {
          store.add("result", { ...report.result, id, run: run.id, thread: run.thread });
          store.append(run.thread, { type: "result", result: id }, run.id);
        }
        if (report.result.kind !== "pull_request" || !url) return;
        // A merge is news to the issues that have this pull request, whatever the thread is about by now.
        const issues = run.merge
          ? new Set(known.flatMap(({ run }) => (run && store.get("run", run)?.issue) || []).filter((issue) => store.get("issue", issue)?.links.some((link) => link.kind === "pull_request" && link.url === url)))
          : [run.issue];
        for (const issue of issues) {
          if (!issue || !store.get("issue", issue)) continue;
          work.link(issue, { kind: "pull_request", url, title, ...(pull_request as PullRequest | undefined) });
          work.follow(issue);
        }
        return;
      }
      case "workspace": {
        const { type: _, ...workspace } = report;
        this.hub.devices.placed?.(run, workspace);
        const thread = store.need("thread", run.thread);
        if (store.all("run", { thread: thread.id }).some((other) => other.runner !== run.runner && other.created_at > run.created_at && (other.started_at || (other.sent && other.runner === thread.workspace?.runner)))) return;
        return void store.set("thread", thread, { workspace: { runner: run.runner!, ...workspace } });
      }
      case "usage": return void store.set("run", run, { usage: report.usage });
    }
  }

  /** Why `run` may not be handed over, going by the schedules switch, its bot and his yes as they are now. */
  private barred(run: Run): { off?: true; wait: string; ask?: boolean } | undefined {
    if (this.hub.store.need("thread", run.thread).pin?.refused) return { off: true, wait: "This wasn't sent. Retry the task in the plan, then resend this message in the new thread." };
    if (run.runner && this.checking.has(run.runner)) return { wait: "Checking ChatGPT access on your Mac." };
    const device = run.runner && this.hub.store.get("runner", run.runner);
    if (this.hub.work.billing && device && device.kind === "mac" && !device.online) return { wait: `Waiting for ${device.name} to come online.` };
    const problem = this.hub.work.blocked(run);
    if (problem) return { off: true, wait: problem };
    if (run.scheduled && !this.hub.agents!.schedules) return { off: true, wait: "Bot schedules are off, so this didn't start." };
    const agent = this.hub.store.need("agent", run.agent);
    if (agent.paused) return { wait: `${agent.name} is paused.` };
    const start = this.hub.work.start(run);
    return start === "yes" ? undefined : { wait: ASKED, ask: start === "ask" };
  }

  /** After a change: starts what can start and sends each device what it hasn't been sent. */
  settle(): void {
    const { store, devices } = this.hub;
    const queued = store.all("run", { state: ["queued"] }).filter((run) => !run.sent && ((run.runner !== BRAIN_RUNNER && !run.scheduled) || this.hub.agents)).reverse();
    if (queued.length) {
      const active = store.all("run", { state: ACTIVE });
      const busy = new Map<string, number>();
      const threads = new Set<string>();
      for (const run of active) if (run.sent) {
        threads.add(run.thread);
        if (run.runner === BRAIN_RUNNER ? !this.hub.agents?.busy(run) : run.state === "needs_you" && !run.stopping) continue;
        busy.set(run.runner!, (busy.get(run.runner!) ?? 0) + 1);
      }
      for (const [runner, began] of this.began) {
        busy.set(runner, (busy.get(runner) ?? 0) + began.size);
        for (const thread of began.values()) threads.add(thread);
      }
      const plans = queued.map((run): { run: Run; off?: true; wait?: string; ask?: boolean } => {
        const no = this.barred(run);
        if (no?.off) return { run, ...no };
        const runner = store.get("runner", run.runner!);
        const taken = busy.get(run.runner!) ?? 0;
        const wait = threads.has(run.thread) ? "Waiting for the work before it in this thread." : no ? no.wait : !runner ? "Waiting for a device to run it."
          : !runner.online ? `Waiting for ${runner.name} to come online.` : taken >= runner.parallel && !(run.runner === BRAIN_RUNNER && (this.hub.work.pressed(run) || this.hub.shown(run.thread))) ? `Waiting for other work on ${runner.name} to finish.` : undefined;
        threads.add(run.thread);
        if (!wait) busy.set(run.runner!, taken + 1);
        return { run, wait, ask: wait === ASKED && no?.ask };
      }).filter(({ run, off, wait, ask }) => off || !wait || ask || wait !== run.reason);
      if (plans.length) this.hub.change((work) => {
        for (const { run, off, wait, ask } of plans) {
          if (off) { work.moveRun(run.id, "stopped", { reason: wait }); continue; }
          if (!wait) { work.dropStart(run); work.dispatch(run); continue; }
          if (ask) work.askToStart(run);
          store.set("run", run, { reason: wait });
        }
      });
      // One that couldn't start leaves its place to the next.
      if (plans.some(({ run, off, wait }) => off || (!wait && store.get("run", run.id)?.state === "failed"))) return this.settle();
    }
    for (const [runner, last] of this.sent) {
      for (const { n, command } of store.orders(runner, last)) {
        // Its next connection starts with a hello, which says again what it needs.
        if (!devices.send(runner, command.op === "receipt" ? { type: "runner.ask" } : { type: "runner.command", command: this.delivery(command) })) { this.sent.delete(runner); break; }
        this.sent.set(runner, n);
      }
    }
  }

  reviewViews(): [string, ReviewView][] { return [...this.views]; }

  private showReview(id: string, runner: string, text?: string): void {
    const was = this.views.get(id);
    if (was?.[0] === runner && was[1] === text || !was && text === undefined) return;
    if (text === undefined) this.views.delete(id);
    else this.views.set(id, [runner, text]);
    this.hub.review?.(runner, [id, text ?? null]);
  }

  private clearReviewConnection(runner: string): void {
    for (const [id, view] of this.views) if (view[0] === runner) this.views.delete(id);
    this.hub.review?.(runner);
    for (const [id, pending] of this.reviewing) if (pending.runner === runner) {
      this.reviewing.delete(id);
      this.fetches.get(pending.id)?.done({ error: "That device went offline." });
    }
  }

  private askReview(run: Run, after: number): void {
    const current = this.reviewing.get(run.id);
    if (!current) void this.fetch(run, "review", 0, after);
    else if (current.after < after) {
      current.after = after;
      current.again = true;
    }
  }

  private finishReview(id: string, fetch: string, part: Part): Part {
    const current = this.reviewing.get(id);
    if (current?.id !== fetch) return part.error ? part : { error: "A newer checkout review replaced this one." };
    this.reviewing.delete(id);
    const { store } = this.hub, run = store.get("run", id);
    if (!part.error && run?.runner === current.runner) {
      let report: unknown;
      try { report = JSON.parse(part.text ?? ""); } catch { report = undefined; }
      const observed = reviewObservation.safeParse(report);
      if (observed.success && observed.data.run === id && observed.data.seq === store.reported(id) && observed.data.stamp >= current.after) {
        const { text } = observed.data, saved = run.verification;
        const keep = text === "Checkout evidence unavailable. Tests not verified." && saved && !saved.startsWith("Configured test passed ");
        const receipt = text === saved && !passRevision.test(text);
        this.showReview(id, current.runner, keep || receipt ? undefined : text);
        return { text: "" };
      }
    }
    this.showReview(id, current.runner);
    if (current.again) queueMicrotask(() => {
      const latest = store.get("run", id);
      if (latest?.runner && store.get("runner", latest.runner)?.online) this.askReview(latest, current.after);
    });
    return part.error ? part : { error: "This checkout could not be verified. Open Changes to try again." };
  }

  /** One part of what the runner of `run` keeps under `key`. None of it is stored here. */
  fetch(run: Run | undefined, key: string, offset: number, after = 0): Promise<Part> {
    const { store, devices } = this.hub;
    const runner = run?.runner && store.get("runner", run.runner);
    if (!run || !runner || !runner.online) {
      if (run?.runner && key === "review") this.showReview(run.id, run.runner);
      return Promise.resolve({ error: `${runner ? runner.name : "The device that has this"} is offline. Open it there to see this.` });
    }
    const id = crypto.randomUUID();
    if (key === "review") this.reviewing.set(run.id, { id, runner: runner.id, after: Math.max(after, this.reviewing.get(run.id)?.after ?? 0) });
    return new Promise((resolve) => {
      const timer = setTimeout(() => done({ error: `${runner.name} didn't answer. Try again.` }), FETCH_MS);
      const done = (part: Part) => {
        clearTimeout(timer);
        this.fetches.delete(id);
        resolve(key === "review" ? this.finishReview(run.id, id, part) : part);
      };
      this.fetches.set(id, { runner: runner.id, done });
      if (!devices.send(runner.id, { type: "runner.fetch", fetch: id, run: run.id, key, offset })) done({ error: `${runner.name} is offline.` });
    });
  }
}
