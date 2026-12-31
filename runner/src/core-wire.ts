import type { RunnerCommand, RunnerOutbound } from "../../brain/src/core-contract.ts";
import type { Command, Commands, Down, Folder, FolderSpec, QuestionPart, RunEvent, RunnerInfo, RunSpec, Up } from "./protocol.ts";

/**
 * The runner's messages as the Brain's core speaks them: `runner.v1`, in docs/core-protocol.md and the end of
 * brain/src/core-contract.ts. Only the messages change. Each event becomes exactly one report, so the two number a run
 * the same way and either side can pick up where it was.
 */
type Json = Record<string, unknown>;
type Start = Extract<RunnerCommand, { op: "start" }>;
const isApproval = (answer: Extract<RunnerCommand, { op: "answer" }>): answer is Extract<RunnerCommand, { yes: boolean }> =>
  "yes" in answer && typeof answer.yes === "boolean";

export interface CoreWireOptions {
  /** The engine for a run, which the Brain doesn't name. */
  engine: string;
  planPairs?: boolean;
  inFlight?(runId: string): true | "checking" | undefined;
  /** The run as this runner has it. */
  spec(runId: string): RunSpec | FolderSpec | undefined;
}

const PART = 200_000;
const HELD = 1_000;
const FOLDERS = 200;
/** The longest message. */
const WORDS = 64_000;
const LINE = 500;
const line = (value: unknown) => String(value ?? "").trim().slice(0, LINE);
const same = (one: string | undefined, other: string | undefined) => one?.toLowerCase() === other?.toLowerCase();

export class CoreWire {
  private readonly options: CoreWireOptions;
  private failedRemovals: Set<string> | undefined;
  /** How a reply to each command goes back. */
  private readonly replies = new Map<string, (reply: Extract<Up, { type: "reply" }>) => Json[]>();
  /** Runs too old to list, with the last event the Brain said it has. */
  private unlisted: Record<string, number> = {};
  /** What he has on this computer, if it is his own. */
  private folders: Folder[] | undefined;

  constructor(options: CoreWireOptions) { this.options = options; }

  opened(): void { this.failedRemovals = undefined; }

  up(message: Up): Json[] {
    if (message.type === "event") return [{ type: "runner.report", run: message.event.runId, seq: message.event.seq, reports: [this.report(message.event)] }];
    if (message.type === "reply") {
      const reply = this.replies.get(message.key)?.(message) ?? [];
      this.replies.delete(message.key);
      return reply;
    }
    if (message.type === "begin") return [this.begin(message)];
    if (message.type === "file") return [{ type: "runner.read", read: message.read, run: message.runId, file: message.file, offset: message.offset }];
    const flight = (id: string) => {
      const in_flight = this.options.inFlight?.(id);
      return in_flight && { in_flight };
    };
    const active = (run: { state: string }) => !["done", "failed", "stopped"].includes(run.state);
    const owed = (run: (typeof message.runs)[number]) => active(run) || run.begun !== undefined || run.seen < run.seq;
    const runs = [...message.runs].sort((a, b) => Number(owed(a)) - Number(owed(b)));
    this.unlisted = Object.fromEntries(runs.splice(0, Math.max(0, runs.length - HELD)).map(({ runId, seen }) => [runId, seen]));
    const { name, engines, parallel }: RunnerInfo = message.runner;
    if (message.runner.kind === "pc" && message.files) this.failedRemovals ??= new Set();
    this.folders = message.folders?.slice(0, FOLDERS).map(({ folder, name, repo, branch }) => ({ folder, name: line(name) || folder, ...(repo && { repo }), ...(branch && { branch: line(branch) }) }));
    return [{ type: "runner.hello", name, engines, parallel, folders: this.folders ?? [], ...(this.folders && { pins: true }), ...(message.runner.kind === "mac" && this.folders && this.options.planPairs && { plan_pairs: true }), ...(message.merges && { merges: true }), ...(message.files && { files: true }), ...(message.runner.kind === "pc" && message.files && { checkedRemoval: true }), runs: runs.map((run) => ({ run: run.runId, active: active(run),
      ...(this.options.planPairs && message.runner.kind === "mac" && run.state === "queued" && flight(run.runId)),
      ...(this.options.planPairs && message.runner.kind === "mac" && (run.state === "running" || run.state === "needs_you") && { launched: true }),
      ...(run.begun !== undefined && { begun: run.begun }) })) }];
  }

  /** The Brain drops one with a field that doesn't fit, and with it everything the run reports, so each is made to fit. */
  private begin({ runId, thread, title, parentRunId, reason, by, prompt, folder, access, model, effort }: Extract<Up, { type: "begin" }>): Json {
    return {
      type: "runner.begin", run: runId, thread, title: line(title) || "Work on this computer",
      ...(parentRunId && { parent: parentRunId }), ...(line(reason) && { reason: line(reason) }), ...(by && { by }),
      ...(prompt && { text: prompt.slice(0, WORDS) }), ...(folder && { folder }), ...(access && { access }),
      ...(model && model.length <= 80 && { model }), ...(["low", "medium", "high"].includes(effort!) && { effort }),
    };
  }

  /** What the runner should do, and what to say at once. */
  down(frame: Json): { down: Down[]; up: Json[] } {
    const message = frame as RunnerOutbound;
    const down: Down[] = [];
    const up: Json[] = [];
    const take = (command: RunnerCommand): Command[] => {
      if (command.op === "forget" && this.failedRemovals?.has(command.command)) return [];
      const { made, error } = this.command(command);
      if (!made) up.push({ type: "runner.accept", command: command.command, error });
      return made ? [made] : [];
    };
    if (message.type === "runner.ready") down.push({ type: "welcome", protocol: 1, seen: { ...this.unlisted, ...message.acked }, commands: message.commands.flatMap(take), ...(message.live === true && { live: true as const }) });
    else if (message.type === "runner.command") down.push(...take(message.command));
    else if (message.type === "runner.ack") down.push({ type: "seen", runId: message.run, seq: message.seq });
    else if (message.type === "runner.ask") down.push({ type: "again" });
    else if (message.type === "runner.file") down.push({ type: "file", read: message.read, data: message.data, next: message.next, error: message.error });
    else if (message.type === "runner.fetch") {
      const { fetch, run, offset } = message;
      const step = /^e(\d+)$/.exec(message.key)?.[1];
      const read = step ? { what: "step" as const, step: Number(step) } : message.key === "printed" ? { what: "printed" as const } : message.key === "changes" ? { what: "diff" as const } : message.key === "review" ? { what: "review" as const } : undefined;
      if (!read) up.push({ type: "runner.part", fetch, error: "This runner doesn't have that." });
      else {
        this.replies.set(fetch, (reply) => {
          if ("error" in reply) return [{ type: "runner.part", fetch, error: reply.error.message.slice(0, 500), ...(reply.error.code === "unknown" && { gone: true }) }];
          const { text, truncated, next = offset + PART } = reply.result as { text: string; truncated: boolean; next?: number };
          return [{ type: "runner.part", fetch, text: text.slice(0, PART), ...((truncated || text.length > PART) && { next }) }];
        });
        down.push({ type: "command", key: fetch, method: "run.read", params: { runId: run, ...read, offset } });
      }
    }
    return { down, up };
  }

  private command(command: RunnerCommand): { made?: Command; error?: string } {
    const { command: key, run: runId, op } = command;
    const accept = (error?: string) => [{ type: "runner.accept", command: key, ...(error && { error: error.slice(0, 500) }) }];
    /** Accepts it when it was done, and says `no` when the runner couldn't. */
    const send = (made: Command, no: (result: Json) => string | undefined) => {
      this.replies.set(key, (reply) => accept("error" in reply ? reply.error.message : no(reply.result as Json)));
      return { made };
    };
    switch (op) {
      case "start": {
        const params = this.spec(command);
        return typeof params === "string" ? { error: params } : send({ type: "command", key, method: "run.start", params }, () => undefined);
      }
      case "merge": return send({ type: "command", key, method: "run.merge", params: { runId, workspace: command.workspace.id, url: command.url } }, () => undefined);
      case "message": return send({ type: "command", key, method: "run.say", params: { runId, text: command.text, ...(command.files?.length && { files: command.files }) } }, ({ accepted }) => (accepted ? undefined : "That work already ended."));
      case "answer": {
        // The parts went out numbered from 1.
        const said = isApproval(command)
          ? { allow: command.yes }
          : { answers: Object.keys(command.answers).sort((a, b) => Number(a) - Number(b)).map((part) => command.answers[part]!) };
        // One that is no longer asked changes nothing, and its run has already said so.
        return send({ type: "command", key, method: "run.answer", params: { runId, requestId: `${runId}.${String(command.request).slice(1)}`, ...said } }, () => undefined);
      }
      case "stop": {
        this.replies.set(key, (reply) => {
          if ("error" in reply) return reply.error.code === "unknown" ? [...accept(), { type: "runner.report", run: runId, seq: 1, reports: [{ type: "state", state: "stopped" }] }] : accept(reply.error.message);
          return accept((reply.result as Json).stopped ? undefined : "Something it started may still be running.");
        });
        return { made: { type: "command", key, method: "run.stop", params: { runId } } };
      }
      case "forget": {
        this.replies.set(key, (reply) => {
          if (!("error" in reply)) return accept();
          this.failedRemovals?.add(key);
          return accept(reply.error.message);
        });
        return { made: { type: "command", key, method: "files.forget", params: { files: command.files } } };
      }
      // A thread was deleted, and with it the need for its copy, which has the name of the first run in it.
      case "close": {
        this.replies.set(key, (reply) => {
          if ("error" in reply) return accept(reply.error.code === "unknown" ? undefined : reply.error.message);
          const { closed, reason } = reply.result as Commands["run.close"]["result"];
          return accept(closed ? undefined : reason);
        });
        return { made: { type: "command", key, method: "run.close", params: { runId: command.workspace.id, place: true } } };
      }
      default: return { error: "Update this runner to do that." };
    }
  }

  private spec(start: Start): RunSpec | FolderSpec | string {
    const { workspace } = start;
    if (start.review !== undefined && (!workspace || !this.folders || start.parent || start.files?.length || start.text)) return "Review the waiting messages on their original Mac.";
    if (start.review !== undefined && workspace) {
      const first = this.options.spec(workspace.id);
      if (!first || !("thread" in first) || first.thread !== start.thread || first.workspace || !first.folder || first.folder !== start.folder)
        return "Review the waiting messages in their original project folder on this Mac.";
      if (start.resume_piece && (!first.context || first.context !== start.context || first.reportCheckout !== start.report_checkout ||
          (first.pinned && (!start.base || first.base !== start.base))))
        return "The original plan or its exact checkout changed. Check the plan before starting new work.";
      const why = this.misplaced(start, this.folders?.find((one) => one.folder === first.folder));
      if (why) return why;
    }
    if (start.partial !== undefined) {
      const partial = start.partial;
      const first = workspace && this.options.spec(workspace.id);
      if (!this.options.planPairs || !this.folders || !start.context || !start.base || start.include_uncommitted || start.pair !== undefined ||
          !partial?.run || !partial.failed || partial.run === partial.failed ||
          (workspace ? !first || !("thread" in first) || !first.pinned || first.base !== start.base ||
            first.partial?.run !== partial.run || first.partial.failed !== partial.failed : !start.pinned || !start.folder))
        return "Check the original tasks before starting a partial run.";
    }
    if (start.pair !== undefined) {
      const pair = start.pair;
      if (!this.options.planPairs || !this.folders || !start.pinned || !start.folder || workspace || start.base !== undefined ||
          start.include_uncommitted || !start.context || !Array.isArray(pair) || pair.length !== 2 ||
          !pair.every((one) => one?.run && /^[0-9a-f]{40}$/.test(one.head)) || pair[0].run === pair[1].run || pair[0].head === pair[1].head)
        return "This task needs both finished commits in the original folder on their Mac.";
    } else if (start.pinned && (!this.folders || workspace || start.include_uncommitted || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(start.base ?? ""))) return "This task needs the exact commit in its original folder.";
    const repos = start.project?.repos ?? [];
    const folder = workspace ? undefined : this.folders?.find((one) => one.folder === start.folder);
    // The project's list may have changed since he sent it, so on his own computer it never says what the work is for.
    const repo: string | undefined = workspace?.repo ?? (this.folders ? (workspace ? undefined : start.repo ?? folder?.repo) : repos[0]?.repo);
    const known = repos.find((one) => same(one.repo, repo));
    const run = {
      runId: start.run, engine: this.options.engine, prompt: start.text || (start.files?.length ? "" : start.title), access: start.access,
      ...(start.files?.length && { files: start.files }),
      ...(start.context && { context: start.context }),
      ...(workspace && { workspace: workspace.id }),
      ...(start.parent && { parentRunId: start.parent }),
      ...(start.model && { model: start.model }), ...(start.effort && { effort: start.effort }),
      ...(start.agent?.instructions && { instructions: start.agent.instructions }),
      ...(known?.setup && { setup: known.setup }), ...(known?.checks?.length && { checks: known.checks }),
    };
    if (this.folders) {
      const why = !workspace && this.misplaced(start, folder);
      // One it has already goes on, whatever became of the folder since.
      if (why && !this.options.spec(start.run)) return why;
      const base = workspace?.base ?? start.base;
      return {
        ...run, thread: start.thread, title: start.title,
        ...(start.review !== undefined && { review: start.review, prompt: "", ...(start.resume_piece && { resumePiece: start.base ?? "" }) }),
        ...(!workspace && { folder: start.folder }), ...(repo && { repo }), ...(base && { base }), ...(workspace?.branch && { branch: workspace.branch }),
        ...(start.include_uncommitted && { includeUncommitted: true }),
        ...(start.pinned && { pinned: true }), ...(start.pair && { pair: start.pair }), ...(!workspace && start.partial && { partial: start.partial }), ...(start.report_checkout && { reportCheckout: true }),
      };
    }
    if (!repo) return "This work has no repository.";
    if (start.include_uncommitted) return "Uncommitted changes are only on his own computer.";
    const words = String(start.title).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "") || "work";
    return {
      ...run, repo,
      base: workspace?.base ?? start.base ?? known?.default_branch ?? "main",
      branch: workspace?.branch ?? `remy/${words}-${String(start.thread).slice(-6)}`,
    };
  }

  /** Why new work can't start in that folder. It never starts in a folder of another repository than the one he sent it for. */
  private misplaced({ folder: id, repo }: Start, folder?: Folder): string | undefined {
    if (repo === undefined) return "Remy's server needs an update before it can start work on this computer.";
    if (!id) return repo ? `${repo} isn't one of the projects on this computer.` : "This work has no folder on this computer.";
    if (!folder) return "That folder isn't in Remy on this computer any more.";
    if (repo && folder.repo && !same(folder.repo, repo)) return `This work is for ${repo}, but ${folder.name} is ${folder.repo}.`;
  }

  private report({ runId, seq, kind, data }: RunEvent): Json {
    // What ends a step has the key it began with.
    const step = (title: string, ok = true, more: Json = {}) => ({
      type: "step", key: `e${data.of ?? seq}`, title: line(title) || "Working", state: data.started ? "started" : ok ? "done" : "failed",
      ...(typeof data.ms === "number" && { ms: data.ms }), ...(typeof data.code === "number" && { exit: data.code }), ...(Boolean(data.started || data.files) && { full: true }), ...more,
    });
    switch (kind) {
      case "state": {
        const { state, reason, summary } = data;
        // Queued is the Brain's own word. What it lacks at that point is where the work happens.
        if (state === "queued") {
          const spec = this.options.spec(runId)!;
          return { type: "workspace", id: spec.workspace ?? runId, repo: spec.repo, branch: spec.branch, base: spec.base };
        }
        const why = line(reason ?? summary);
        // A request is what makes a run wait for him, so the run itself just carries on.
        return {
          type: "state", state: state === "needs_you" ? "running" : state, ...(why && { reason: why }), ...(data.cut === true && { cut: true }),
          ...(state === "failed" && data.pinRefused === true && this.folders && { pin_refused: true }),
          ...(state === "done" && data.checkout !== undefined && this.folders && { checkout: data.checkout }),
        };
      }
      case "waiting": return { type: "waiting", ...(line(data.reason) && { reason: line(data.reason) }) };
      case "text": return String(data.text).trim() ? { type: "message", text: String(data.text).slice(0, WORDS), ...(data.from === "me" && { from: "me" }) } : step("Thinking");
      case "step": return step(String(data.title), data.ok !== false, {
        ...(data.command !== undefined && { tool: "command", detail: String(data.command).slice(0, 4_000) }),
        ...(typeof data.tool === "string" && { tool: data.tool }),
        ...(Array.isArray(data.files) && { tool: "edit", detail: data.files.join("\n").slice(0, 4_000) }),
      });
      case "request": {
        const parts = data.questions as QuestionPart[] | undefined;
        const details = data.detail === undefined ? [] : [{ label: "What", value: String(data.detail).slice(0, 8_000) }];
        for (const { label, value } of (data.details ?? []) as { label: string; value: string }[]) details.push({ label: line(label), value: value.slice(0, 8_000) });
        // The Brain says no by itself to a question it can't show, such as one with too many parts. A long one is there in full.
        const questions = parts?.map(({ text, options, several, open }, at) => {
          const id = String(at + 1);
          if (text.trim().length > LINE) details.push({ label: `Question ${id}`, value: text.slice(0, 8_000) });
          return { id, text: text.trim().length > LINE ? `${line(text).slice(0, -1)}…` : line(text), ...(options?.length && { options, ...(several && { several }), ...(open && { open }) }) };
        });
        return {
          type: "request", key: `q${seq}`, kind: questions ? "question" : "approval", title: line(data.title) || (questions ? "Codex has a question" : "Codex needs a yes"),
          ...(details.length > 0 && { details }), ...(data.yes !== undefined && { yes: String(data.yes) }), ...(questions && { questions }),
        };
      }
      case "answered": return { type: "request.closed", key: `q${String(data.requestId).split(".").at(-1)}` };
      case "check": return step(`Check: ${data.name}`, data.ok === true);
      case "verification": return { type: "verification", text: line(data.verification) };
      case "commit": {
        if (data.unavailable === true) return { type: "result", key: "changes", result: { kind: "diff", title: "Changes unavailable", full: true, unavailable: true } };
        const { files, added, removed, tests } = data as Record<"files" | "added" | "removed", number> & { tests?: string };
        return { type: "result", key: "changes", result: { kind: "diff", title: `${files} ${files === 1 ? "file" : "files"} changed${tests ? ` · ${tests}` : ""}`, stats: { files, added, removed }, full: true } };
      }
      case "push": return data.ok ? step(`Pushed to ${data.branch}`) : step(`Couldn't push to ${data.branch}`, false);
      case "pull": {
        const { url, title, state, head } = data;
        return { type: "result", key: "pull", result: { kind: "pull_request", title: line(title) || "Pull request", url, pull_request: { state, head } } };
      }
      case "usage": return { type: "usage", usage: { input: data.input, output: data.output, ...(typeof data.cached === "number" && { cached: data.cached }), ...(typeof data.session === "string" && { session: data.session }) } };
    }
  }
}
