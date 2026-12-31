import type { CoreFile, Plan, PlanDraftPiece, PlanPiece, Run, Thread } from "../core-contract.ts";
import { untrusted } from "../untrusted.ts";
import { may } from "./grants.ts";
import { planInput, unavailable } from "./plan-checkout.ts";
import { CoreError } from "./store.ts";
import { firstLine } from "./line.ts";
import { BRAIN_RUNNER } from "./states.ts";
import { DEVICE_ONLY, codingProblem } from "./subscription.ts";
import type { Work } from "./work.ts";

export const MAX_GOAL = 4000;
export const MAX_PIECES = 12;
export const MAX_PIECE_WORDS = 4000;
/** The most of what an earlier piece said that a later one starts with. */
const MAX_SAID = 6000;
const DRAFT = "Plan this goal:";
/** What the thread a plan is written in is called. */
const writing = (title: string) => firstLine(`Plan: ${title}`, 80);
const UNCHANGED = "Remy didn't change the plan.";

/** `pieces` with each one after all it waits for. */
export function inOrder<P extends PlanDraftPiece>(pieces: readonly P[]): P[] {
  const placed: P[] = [];
  for (let left = [...pieces]; left.length;) {
    const next = left.find(({ after }) => !left.some(({ id }) => after.includes(id))) ?? left[0];
    placed.push(next);
    left = left.filter((piece) => piece !== next);
  }
  return placed;
}

/** Whether two plans are the same but for the ids and the order they're listed in. */
function alike(a: readonly PlanDraftPiece[], b: readonly PlanDraftPiece[]): boolean {
  const plain = (pieces: readonly PlanDraftPiece[]) => {
    const placed = inOrder(pieces);
    return JSON.stringify(placed.map(({ title, text, agent, runner, after, files = [] }) => [title, text, agent, runner, [...files].sort(), after.map((id) => placed.findIndex((piece) => piece.id === id)).sort((x, y) => x - y)]));
  };
  return plain(a) === plain(b);
}

/** What may happen to a goal's plan. Each method belongs inside `store.change`, like those of `Work`. */
export class Plans {
  constructor(private readonly work: Work) {}

  private get store() { return this.work.store; }

  manual(project: string, goal: string, pieces: PlanDraftPiece[]): Plan {
    if (!this.work.billing) throw new CoreError("refused", DEVICE_ONLY);
    if (this.store.need("project", project).archived) throw new CoreError("refused", "This project is archived. Bring it back first.");
    const plan = this.store.add("plan", { id: `pln_${crypto.randomUUID()}`, title: firstLine(goal, 160), goal, project, state: "ready", pieces });
    this.check(plan, pieces);
    return plan;
  }

  create(project: string, goal: string, files?: readonly string[]): Plan {
    const { store } = this;
    const plan = store.add("plan", { id: `pln_${crypto.randomUUID()}`, title: firstLine(goal, 160), goal, project, state: "drafting", pieces: [] });
    return this.ask(plan, `${DRAFT}\n${goal}`, this.work.files.claim(files, plan.id));
  }

  draft(name: string, text?: string, expect?: number): Plan {
    const plan = this.open(name, expect);
    if (plan.state === "drafting") throw new CoreError("refused", "Remy is still writing this plan.");
    return this.ask(plan, text ?? `${DRAFT}\n${plan.goal}`);
  }

  /** Has Remy write it. Whatever runs in this thread gets only the tools for that (tools/plan.ts). */
  private ask(plan: Plan, text: string, files?: readonly CoreFile[]): Plan {
    const { store, work } = this;
    if (work.billing) throw new CoreError("refused", DEVICE_ONLY);
    if (store.need("project", plan.project).archived) throw new CoreError("refused", "This project is archived. Bring it back first.");
    const thread = plan.thread ?? work.createThread({ title: writing(plan.title), project: plan.project, runner: BRAIN_RUNNER, read_only: true }).id;
    const asked = store.set("plan", plan, { state: "drafting", reason: undefined, thread });
    work.startRun(thread, { text, said: work.say(thread, text, "me", undefined, undefined, false, undefined, files) });
    return asked;
  }

  /** Remy's draft. */
  drafted(name: string, pieces: PlanDraftPiece[]): Plan {
    const plan = this.open(name);
    this.check(plan, pieces);
    const same = plan.state === "drafting" && alike(plan.pieces, pieces);
    return this.store.set("plan", plan, { state: "ready", reason: same ? UNCHANGED : undefined, pieces: same ? plan.pieces : pieces });
  }

  update(name: string, pieces: PlanDraftPiece[], expect?: number): Plan {
    const plan = this.open(name, expect);
    if (plan.state === "drafting") throw new CoreError("refused", "Remy is still writing this plan.");
    this.check(plan, pieces);
    // What still runs there could write over this.
    this.quiet(plan);
    return this.store.set("plan", plan, { state: "ready", reason: undefined, pieces });
  }

  start(name: string, expect: number): Plan {
    const { store } = this;
    const now = store.need("plan", name);
    if (now.state === "started" || now.state === "done") return now;
    const plan = this.open(name, expect);
    if (plan.state !== "ready") throw new CoreError("refused", plan.state === "drafting" ? "Remy is still writing this plan." : "This plan has no pieces yet.");
    if (store.need("project", plan.project).archived) throw new CoreError("refused", "This project is archived. Bring it back first.");
    this.check(plan, plan.pieces);
    return this.advance({ ...plan, state: "started" }, plan.pieces.map((piece) => ({ ...piece, state: "waiting" })));
  }

  go(name: string, id: string): Plan {
    const plan = this.store.need("plan", name);
    const piece = plan.pieces.find((piece) => piece.id === id);
    if (!piece) throw new CoreError("not_found", "That piece is gone.");
    if (piece.state !== "blocked") return plan;
    const why = this.held(plan, piece);
    if (why) throw new CoreError("refused", why);
    const next = this.begin(plan, piece, true);
    if (next.state === "blocked") throw new CoreError("refused", next.reason!);
    return this.again(plan, id, next);
  }

  /** He goes on in `thread` with work that was cut off, so its piece goes on too, and what waits for it waits again. */
  resumed(thread: string): void {
    const { plan: name } = this.store.need("thread", thread);
    const plan = name ? this.store.get("plan", name) : undefined;
    const piece = plan?.pieces.find((piece) => piece.thread === thread);
    if (plan && piece?.state === "stopped") this.continuePiece(plan, piece);
  }

  retryPiece(thread: Thread, folder: string): { plan: Plan; piece: PlanPiece } | string | undefined {
    const { store } = this;
    const first = thread.workspace && store.get("run", thread.workspace.id);
    if (!first || first.started_at || first.state !== "failed" || (!thread.plan && !thread.pin && !first.planPlace)) return;
    if (store.all("run", { thread: thread.id }).some((other) => !other.merge && other.started_at)) return;
    const plan = thread.plan && store.get("plan", thread.plan);
    const piece = plan && plan.pieces.find((one) => one.thread === thread.id);
    const stale = "The original plan or its checkout changed. Check the plan before starting new work.";
    if (!plan || !piece || plan.state !== "started" || plan.project !== thread.project || !first.sent ||
        (piece.state !== "failed" && piece.state !== "stopped") || piece.finished || piece.agent !== thread.agent ||
        piece.agent !== first.agent || piece.runner !== first.runner || thread.runner !== piece.runner ||
        (!thread.pin?.partial && !piece.after.every((id) => plan.pieces.some((prior) => prior.id === id && prior.state === "done")))) return stale;
    const pin = planInput(store, plan, piece, !!thread.pin?.partial);
    if (typeof pin === "string") return pin;
    if (pin ? pin.head !== thread.pin?.head || pin.head !== thread.base || pin.folder !== folder || pin.repo !== thread.pin?.repo ||
        JSON.stringify(pin.partial) !== JSON.stringify(thread.pin?.partial) || JSON.stringify(pin.pair) !== JSON.stringify(thread.pin?.pair) || (pin.pair && !thread.workspace?.base) : thread.pin) return stale;
    const reports = plan.pieces.some((next) => next.runner !== BRAIN_RUNNER && next.after.includes(piece.id));
    if (reports && (first.planPlace?.workspace !== first.id || first.planPlace?.folder !== folder)) return stale;
    return this.held(plan, piece) ?? { plan, piece };
  }

  continuePiece(plan: Plan, piece: PlanPiece): void {
    this.again(plan, piece.id, { ...piece, state: "going", reason: undefined });
  }

  /** Puts `now` in the place of the piece `id`, and has what waits for that one wait again. */
  private again(plan: Plan, id: string, now: PlanPiece): Plan {
    const later = new Set([id]);
    for (let size = 0; size < later.size;) {
      size = later.size;
      for (const other of plan.pieces) if (other.after.some((before) => later.has(before))) later.add(other.id);
    }
    return this.advance(plan, plan.pieces.map((other) => other.id === id ? now : later.has(other.id) && other.state === "blocked" ? { ...other, state: "waiting", reason: undefined } : other));
  }

  rename(name: string, title: string, expect?: number): Plan {
    const plan = this.work.current("plan", name, expect);
    const thread = plan.thread && this.store.get("thread", plan.thread);
    if (thread && thread.title === writing(plan.title)) this.store.set("thread", thread, { title: writing(title) });
    return this.store.set("plan", plan, { title });
  }

  /** `everything`: the thread it was written in and those of its pieces go too, with the threads their agents started. */
  remove(name: string, everything?: true): void {
    const { store, work } = this;
    const plan = store.need("plan", name);
    if (plan.pieces.some(({ state }) => state === "going")) throw new CoreError("refused", "Stop its work before removing this plan.");
    this.drop(plan);
    if (everything) for (const { thread } of [plan, ...plan.pieces]) if (thread && store.get("thread", thread)) work.deleteThread(thread, true);
  }

  /** Stops whatever still writes `plan`. */
  private quiet({ thread }: Plan): void {
    if (thread) this.work.stopRuns(this.work.activeRuns(thread).map(({ id }) => id));
  }

  drop(plan: Plan): void {
    // Without its plan, what still runs there would be ordinary work.
    this.quiet(plan);
    this.work.files.dropAll(plan.id);
    for (const { thread } of plan.pieces) {
      const its = thread && this.store.get("thread", thread);
      if (its && its.plan === plan.id) this.store.set("thread", its, { plan: undefined });
    }
    this.store.remove("plan", plan.id);
  }

  /** The plan that is written in `thread`. */
  writtenIn(thread: string): Plan | undefined {
    return this.store.all("plan", { thread })[0];
  }

  /** `thread` was deleted. */
  forget(thread: string): void {
    for (const plan of this.store.all("plan")) {
      if (plan.thread === thread) this.store.set("plan", plan, { thread: undefined });
      else if (plan.pieces.some((piece) => piece.thread === thread)) this.store.set("plan", plan, { pieces: plan.pieces.map((piece) => (piece.thread === thread ? { ...piece, thread: undefined } : piece)) });
    }
  }

  /** `run` ended. A piece is over once nothing else is going in its thread, such as what he added while it finished. */
  ended(run: Run, { id, state, reason }: Pick<Run, "id" | "state" | "reason">): void {
    const { store, work } = this;
    const thread = store.need("thread", run.thread);
    const { plan: name, pin, workspace } = thread;
    const busy = work.activeRuns(run.thread).some((other) => !other.merge);
    if (!name) {
      if (busy) return;
      const plan = this.writtenIn(run.thread);
      if (plan?.state !== "drafting") return;
      return void store.set("plan", plan, plan.pieces.length ? { state: "ready", reason: state === "failed" ? reason : state === "done" ? UNCHANGED : undefined }
        : { state: "failed", reason: state === "stopped" ? "You stopped this before the plan was written." : state === "failed" && reason ? reason : "Remy didn't come up with a plan." });
    }
    const plan = store.get("plan", name);
    const piece = plan?.pieces.find((piece) => piece.thread === run.thread);
    if (!plan || piece?.state !== "going") return;
    // It may finish after he pressed Stop, and then nothing goes on from there by itself.
    const blocked = pin && state === "failed" && (!workspace || store.get("run", id)?.pin_refused || unavailable(store, pin, run.runner, plan.project));
    if (blocked) store.set("thread", thread, { pin: { ...pin!, refused: true } });
    else if (busy) return;
    const how = run.stopping ? "stopped" : blocked ? "blocked" : state as "done" | "failed" | "stopped";
    if (how === "blocked") reason = `${reason ?? "This couldn't start."} Check the original folder and ${pin!.pair ? "both task commits" : "commit " + pin!.head!.slice(0, 12)}, then try again.`;
    this.advance(plan, plan.pieces.map((other) => (other === piece ? { ...piece, state: how, reason: how === "done" ? undefined : reason, finished: how === "done" ? id : undefined } : other)));
  }

  /** Starts each piece whose earlier ones are done, and blocks each that waits for one that won't be. */
  private advance(plan: Plan, pieces: PlanPiece[]): Plan {
    for (let moved = true; moved;) {
      moved = false;
      pieces = pieces.map((piece) => {
        if (piece.state !== "waiting") return piece;
        const before = piece.after.flatMap((id) => pieces.find((other) => other.id === id) ?? []);
        const lost = before.find(({ state }) => state === "failed" || state === "stopped" || state === "blocked");
        if (!lost && !before.every(({ state }) => state === "done")) return piece;
        moved = true;
        const why = lost ? `“${lost.title}” ${lost.state === "failed" ? "failed" : lost.state === "stopped" ? "was stopped" : "is blocked"}.` : this.held(plan, piece);
        return why ? { ...piece, state: "blocked" as const, reason: why } : this.begin({ ...plan, pieces }, piece);
      });
    }
    return this.store.set("plan", this.store.need("plan", plan.id), { state: pieces.every(({ state }) => state === "done") ? "done" : "started", pieces });
  }

  /** Queues the work of one piece like any other, so what limits other work limits it. */
  private begin(plan: Plan, piece: PlanPiece, manual = false): PlanPiece {
    const { work } = this;
    const { title, text, agent, runner } = piece;
    const pin = planInput(this.store, plan, piece, manual);
    const reason = typeof pin === "string" ? pin : pin && unavailable(this.store, pin, runner, plan.project);
    if (reason) return { ...piece, state: "blocked", reason };
    const old = piece.thread && this.store.get("thread", piece.thread);
    if (old && old.plan === plan.id) this.store.set("thread", old, { plan: undefined });
    const made = work.createThread({ title, agent, runner, project: plan.project, plan: plan.id });
    if (pin && typeof pin !== "string") this.store.set("thread", made, { pin, base: pin.head });
    const thread = made.id;
    work.startRun(thread, { title, text, said: work.say(thread, text, "me", undefined, undefined, false, undefined, work.files.all(piece.files)) });
    return { ...piece, state: "going", reason: undefined, thread };
  }

  private open(name: string, expect?: number): Plan {
    const plan = this.work.current("plan", name, expect);
    if (plan.state === "started" || plan.state === "done") throw new CoreError("refused", "This plan already started.");
    return plan;
  }

  /** Why `piece` of a started plan can't start now. */
  private held({ project }: Plan, piece: PlanDraftPiece): string | undefined {
    return this.store.need("project", project).archived ? "This project is archived." : this.unable(project, piece);
  }

  /** Why `piece` can't start as it is. */
  private unable(project: string, { agent, runner, files }: PlanDraftPiece): string | undefined {
    const who = this.store.get("agent", agent), where = this.store.get("runner", runner);
    if (!who || who.deleted) return `${who?.name ?? "Its agent"} was deleted.`;
    if (who.paused) return `${who.name} is paused.`;
    if (!where) return "Its computer isn't connected to Remy any more.";
    if (this.work.billing) {
      const why = runner === BRAIN_RUNNER ? DEVICE_ONLY : codingProblem(this.store, { project }, { agent, runner });
      if (why) return why;
    }
    if (runner !== BRAIN_RUNNER && !may(who, "code")) return `${who.name} can't work on code, so it can't use ${where.name}.`;
    // Remy is told of one it can't open, because he may have meant it for the others.
    if (runner !== BRAIN_RUNNER) return this.work.files.unfit(runner, this.work.files.all(files));
  }

  private check(plan: Plan, pieces: readonly PlanDraftPiece[]): void {
    const left = new Map(pieces.map((piece) => [piece.id, piece]));
    if (left.size < pieces.length || pieces.some(({ id, after }) => after.includes(id) || after.some((before) => !left.has(before)))) throw new CoreError("invalid", "A piece can only wait for another piece of this plan.");
    if (pieces.some(({ files }) => this.work.files.all(files).some(({ parent }) => parent !== plan.id))) throw new CoreError("invalid", "A piece can only have files of its own goal.");
    for (const piece of pieces) {
      const why = this.unable(plan.project, piece);
      if (why) throw new CoreError("refused", `“${piece.title}” can't start. ${why}`);
    }
    for (let size = -1; size !== left.size;) {
      size = left.size;
      for (const { id, after } of [...left.values()]) if (!after.some((before) => left.has(before))) left.delete(id);
    }
    if (left.size) throw new CoreError("invalid", "Those pieces would wait for each other.");
  }

  partial(thread: Thread): string {
    const pin = thread.pin;
    if (!pin?.partial) return "";
    const plan = this.store.need("plan", thread.plan!);
    const task = (id: string) => {
      const run = this.store.need("run", id);
      return plan.pieces.find((piece) => piece.thread === run.thread)?.title ?? run.title;
    };
    return `Partial run: “${task(pin.partial.failed)}” failed. Only “${task(pin.partial.run)}” is included at ${pin.head}.`;
  }

  /** What whoever does the piece in `thread` needs to know of the rest. What earlier agents said is data. */
  brief(thread: Thread): string {
    const { store } = this;
    const plan = thread.plan ? store.get("plan", thread.plan) : undefined;
    const piece = plan?.pieces.find((piece) => piece.thread === thread.id);
    if (!plan || piece?.state !== "going") return "";
    const others = plan.pieces.filter((other) => other !== piece);
    const before = piece.after.flatMap((id) => plan.pieces.find((other) => other.id === id && other.state === "done") ?? []);
    return [
      `This work is one piece of a plan. The goal of the whole plan:\n${plan.goal}`,
      thread.pin?.partial ? this.partial(thread) + " This is not a combined test. Use only this revision. Automatic package installation was skipped."
        : thread.pin?.pair ? "Your copy starts at a local integration of the following two commits, in order. Use that checkout, not a branch from the notes. Automatic package installation was skipped."
        : thread.pin ? `Your own copy starts at the earlier work's commit ${thread.pin.head}. Use that revision, not a branch from the notes. Automatic package installation was skipped.` : "",
      others.length ? `Other agents do the other pieces, so do only yours:\n${others.map(({ title }) => `- ${title}`).join("\n")}` : "",
      ...before.map((earlier, i) => this.outcome(earlier, earlier.runner === BRAIN_RUNNER ? undefined : thread.pin?.pair?.[i]?.head ?? thread.pin?.head)),
    ].filter(Boolean).join("\n\n");
  }

  private outcome({ title, thread: name, finished }: PlanPiece, head?: string): string {
    const { store } = this;
    const thread = name ? store.get("thread", name) : undefined;
    const said = thread && store.events(thread.id, { limit: 200, run: head ? finished : undefined }).events.flatMap(({ body }) => (body.type === "message" && body.from === "agent" ? [body.text] : [])).at(-1);
    const results = thread ? store.list("result", { thread: thread.id, limit: 20 }).objects.flatMap(({ title, url, run }) => (url && (!head || run === finished) ? [`${title} ${url}`] : [])) : [];
    const { repo, branch } = thread?.workspace ?? {};
    if (head) return `The piece “${title}” is done. Commit: ${head}.\n` + untrusted("an agent", [said?.slice(0, MAX_SAID) ?? "It said nothing.", ...results].join("\n"));
    return [
      `The piece “${title}” is done. ${branch ? "Its changes may not be merged yet, so check for what you need from them." : ""}`.trim(),
      untrusted("an agent", [said?.slice(0, MAX_SAID) ?? "It said nothing.", ...results, branch ? `Branch: ${branch}${repo ? ` of ${repo}` : ""}` : ""].filter(Boolean).join("\n")),
    ].join("\n");
  }
}
