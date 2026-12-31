import { createHash, randomUUID } from "node:crypto";
import type { Sent, State } from "../harness/state.ts";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { ProtocolError } from "../protocol.ts";
import type { Used } from "../t3results.ts";
import { Brought, type SentFiles } from "./files.ts";
import { matchesRecovery, type Changes, type Host } from "./host.ts";
import { saidCommand, type Journal } from "./journal.ts";
import { stepOf } from "./steps.ts";
import { Writing } from "./writing.ts";
import { CUT, HELPED, askedOf, waitsFor } from "./words.ts";

/** T3 takes 120,000 characters in one message. */
const MESSAGE_CHARS = 115_000;
const COMMAND_CHARS = 4_000;
const missing = "Both finished tasks and their commits must be available on this Mac.";

export interface Found {
  readonly changes: Changes | undefined;
  readonly used: Used | undefined;
  /** The changes couldn't be read. */
  readonly unread: boolean;
}

interface Asked {
  readonly params: Record<string, unknown>;
  readonly parts: readonly string[];
  answered?: boolean;
}

interface Context {
  readonly host: Host;
  readonly files: SentFiles;
  readonly report: (run: Run) => void;
  readonly live: (part: { readonly from: number; readonly text: string }) => void;
  readonly closing: () => boolean;
  readonly mayGo: (run: Run) => boolean;
}

export const ATTEMPTS = 5;

export class Run {
  readonly journal: Journal;
  readonly work: string;
  threadId?: string;
  /** What goes on now, one step after another. */
  going?: Promise<void> | undefined;
  again?: boolean;
  refusal?: unknown;
  halting?: Promise<boolean> | undefined;
  /** It takes no more words. */
  ending?: boolean;
  /** What it changed and used is being looked up. */
  counting?: Promise<Found> | undefined;
  /** Goes on without that, for his Stop or his words. */
  letGo?: (() => void) | undefined;
  /** Stops what is being published, for his Stop or once that isn't allowed any more. */
  hold?: (() => void) | undefined;
  readonly brought: Brought;
  /** What to ask him about publishing is being looked up. */
  proposing?: boolean;
  /** What he is asked to publish may not be what is there by now. */
  recheck?: boolean;
  /** Its turn ended, or its helper did, and nobody has looked how yet. */
  fresh = false;
  inFlight: boolean | "checking" = false;
  held = false;
  review?: string | undefined;
  resumePiece?: string | undefined;
  /** Why its folder couldn't be made. */
  why?: string;
  /** What the agent is being told ahead of his words. */
  telling?: string;
  readonly writing: Writing;
  /** Its open requests, by their event's number. */
  private readonly asked = new Map<number, Asked>();
  private readonly context: Context;

  constructor(journal: Journal, context: Context) {
    this.context = context;
    this.journal = journal;
    this.work = journal.saved.merge?.work ?? journal.saved.spec?.workspace ?? journal.runId;
    this.writing = new Writing(journal, context.live, (work) => this.guard(work));
    this.brought = new Brought(context.files, journal.runId, this.work);
  }

  note(runs: ReadonlyMap<string, Run>, taken: number) {
    const { spec, cut } = this.journal.saved;
    const first = runs.get(this.work)?.journal.saved.spec;
    const combined = first?.pair && first.base ? `The combined starting commit is ${first.base}.` : "";
    const ahead = [combined, spec?.instructions && `How to work:\n${spec.instructions}`, spec?.context && `What this work is about:\n${spec.context}`].filter(Boolean).join("\n\n");
    this.telling = ahead;
    const before = [...runs.values()].filter((other) => other.work === this.work).findLast(({ journal }) => journal.saved.gave !== undefined)?.journal.saved.gave;
    const room = MESSAGE_CHARS - taken - CUT.length;
    const fits = ahead.length <= room ? ahead : `${ahead.slice(0, Math.max(0, room))}\n[The rest didn't fit.]`;
    return [ahead !== "" && ahead !== before ? fits : "", cut ? CUT : ""].filter(Boolean).join("\n\n") || undefined;
  }

  recoveryTurn(attempt = this.journal.saved.attempts, last = this.journal.saved.said.findLast(({ given }) => given)) {
    const { runId } = this.journal;
    const identity = [runId, attempt, last && saidCommand(last)];
    return "turn-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  replayTurn(state: State, message: Sent) {
    const { runId, saved } = this.journal;
    if (!saved.spec?.reportCheckout || saved.stopping || message.over || !this.threadId) return;
    const task = state.task(this.threadId);
    const first = state.command("core:" + runId);
    if (!task || task.commandId !== "core:" + this.work || !first || first.threadId !== this.threadId || first.revoked || typeof first.turnId !== "string") return;
    const pending = new Map<string, Sent>();
    for (const one of task.sent ?? []) if (one.commandId && !one.over) pending.set(one.commandId, one);
    const last = saved.said.findLast((word) => word.given || pending.has(saidCommand(word)));
    const receipt = last ? state.command(saidCommand(last)) : first;
    const lineage = [message.turnId, ...(message.from ?? [])];
    if (!receipt) {
      const joined = last && pending.get(saidCommand(last));
      const key = message.commandId;
      const own = key && pending.get(key)?.messageId === message.messageId && saved.said.some((word) => saidCommand(word) === key);
      if (!joined || (!lineage.includes(joined.turnId) && !own)) return;
    } else if (receipt.revoked || receipt.threadId !== this.threadId || typeof receipt.turnId !== "string") {
      return;
    } else if (!lineage.includes(receipt.turnId)) {
      let continuation = false;
      for (let attempt = 0; attempt <= Math.min(saved.attempts, ATTEMPTS); attempt++) {
        const key = this.recoveryTurn(attempt, last);
        if (lineage.some((turn) => matchesRecovery(turn, key))) {
          continuation = true;
          break;
        }
      }
      if (!continuation) return;
    }
    return this.recoveryTurn(saved.attempts, last) + "-" + randomUUID();
  }

  builders(runs: ReadonlyMap<string, Run>) {
    const spec = this.journal.saved.spec!;
    const { pair, partial, folder, base } = spec;
    const sources = partial && base && !pair ? [{ run: partial.run, head: base }, { run: partial.failed, head: null }] : pair;
    if (!spec.pinned || !folder || sources?.length !== 2 || spec.workspace || spec.includeUncommitted)
      throw new ProtocolError("stale", missing, { pinRefused: true });
    const inputs = sources.map(({ run, head }) => {
      const source = runs.get(run);
      const receipt = source?.journal.checkout;
      const saved = source?.journal.saved;
      const first = source && runs.get(source.work)?.journal.saved.spec;
      const last = saved?.said.at(-1);
      if (!source || !first || !saved?.spec?.reportCheckout || saved.stopping || !saved.started ||
          saved.spec.runId !== run || (last && !last.given) || first.thread !== saved.spec.thread || first.folder !== folder ||
          [...runs.values()].some((other) => other.work === source.work && !other.journal.saved.merge && !other.journal.ended) ||
          (head === null ? saved.state !== "failed" : saved.state !== "done" || receipt?.workspace !== source.work ||
            receipt.folder !== folder || !receipt.head || receipt.head !== head))
        throw new ProtocolError("stale", missing, { pinRefused: true });
      return { run, head, workspace: source.work, finalCommand: last ? saidCommand(last) : "core:" + run, recoveryTurn: source.recoveryTurn() };
    });
    return { folder, inputs };
  }

  async integrated(runs: ReadonlyMap<string, Run>): Promise<string> {
    const { host } = this.context;
    const { folder, inputs } = this.builders(runs);
    if (!host.combine || !this.journal.saved.spec?.pair || this.journal.saved.spec.partial) throw new ProtocolError("stale", missing, { pinRefused: true });
    try {
      return await host.combine(folder, inputs);
    } catch (error) {
      throw new ProtocolError("stale", error instanceof ProtocolError ? error.message : missing, { pinRefused: true });
    }
  }

  /** The agent has read what it was told. What it still says while this helper closes doesn't mean that it got to its end, unless its turn is `over`. */
  private told(over = false) {
    const { journal, telling, ending } = this;
    if (ending) return;
    const { cut, gave } = journal.saved;
    const news = { ...(cut && (over || !this.context.closing()) && { cut: false }), ...(telling !== undefined && telling !== gave && { gave: telling }) };
    if (Object.keys(news).length > 0) journal.save(news);
  }

  /** How an agent is doing that the task's agent started. */
  helped({ threadId, title, status }: Record<string, unknown>) {
    const what = HELPED[String(status)];
    const id = `${String(threadId)}:${what}`;
    if (!what || this.journal.told.has(id)) return;
    this.guard(() => {
      this.journal.add("step", { id, title: `${what}: ${String(title)}` });
      this.context.report(this);
    });
  }

  guard(note: () => void) {
    try {
      note();
    } catch (error) {
      this.context.host.log(`core: ${messageOf(error)}`);
    }
  }

  /** A whole message of the agent's. */
  spoke(id: string, text: string) {
    if (this.journal.told.has(id)) return;
    this.guard(() => {
      if (text.trim() !== "") {
        this.told();
        this.journal.add("text", { id, text });
        this.context.report(this);
      }
      this.writing.finish(id, text);
    });
  }

  /** An event of one of the task's turns, as Code gets it. */
  heard(event: string, params: Record<string, unknown>) {
    this.guard(() => {
      switch (event) {
        case "turn.setup":
          // Packages that couldn't be installed don't end it.
          if (params.status === "failed" && params.stage !== "install" && typeof params.detail === "string") this.why = params.detail;
          return;
        case "turn.queued":
          // A run that works already has more to show than its next turn's place in line.
          if (this.journal.saved.state !== "queued") return;
          this.journal.add("waiting", waitsFor(Number(params.position), params.why));
          return this.context.report(this);
        case "turn.delta":
          return this.writing.add(String(params.id), String(params.text), String(params.turnId));
        case "turn.step":
          this.told();
          if (this.journal.told.has(params.id)) return;
          this.journal.add("step", { id: params.id, title: params.text });
          return this.context.report(this);
        case "turn.approval":
          this.told();
          return this.ask(params);
        case "turn.resolved": {
          const seq = [...this.asked].find(([, { params: { approvalId } }]) => approvalId === params.approvalId)?.[0];
          return seq === undefined ? undefined : this.close(seq);
        }
        case "turn.finished": {
          const { outcome } = params;
          // The engine may still be at work on it, and then the task takes that up again.
          if (outcome !== "crashed") {
            this.writing.keep();
            this.journal.endSteps(outcome === "completed");
          }
          if (outcome === "completed") this.told(true);
          else if (this.journal.saved.cut && outcome !== "crashed" && !this.context.closing() && !this.ending) this.journal.save({ cut: false });
          return this.close();
        }
      }
    });
  }

  /** Something the agent does began, goes on or ended. The Brain hears what it is and how it ended, never what it printed. */
  did(item: OrchestrationV2TurnItem, cwd: string) {
    const step = stepOf(item, cwd, (text) => this.context.host.hide(text));
    if (!step) return;
    const { id, doing, done, command, files, tool, ended } = step;
    const { journal } = this;
    const news = !journal.told.has(id);
    if (!news && !(ended && journal.begun.has(id))) return;
    this.guard(() => {
      this.told();
      if (news) journal.add("step", { id, title: doing, started: true, ...(command !== undefined && { command: command.slice(0, COMMAND_CHARS) }), ...(files && { files }), ...(tool && { tool }) });
      const begun = ended && journal.begun.get(id);
      if (begun) journal.add("step", { of: begun.seq, title: done, ...ended });
      this.context.report(this);
    });
  }

  /** Asks him, unless he couldn't see all of what a yes would allow. */
  private ask(params: Record<string, unknown>) {
    const asked = askedOf(params);
    if (!asked) {
      this.journal.add("step", { title: "Remy said no to something that Codex asked, because it couldn't show you all of it" });
      this.context.report(this);
      return void this.context.host.answer({ turnId: String(params.turnId), approvalId: String(params.approvalId), allow: false }).catch((error) => this.context.host.log(`core: ${messageOf(error)}`));
    }
    const { seq } = this.journal.add("request", asked.data);
    this.asked.set(seq, { params, parts: asked.parts });
    this.context.report(this);
  }

  /** Closes one request, or all that are open but the one to publish or merge: nobody waits for the answer any more. */
  close(only?: number) {
    const { publish, merge } = this.journal.saved;
    const asked = publish?.state === "asked" ? publish.seq : merge?.state === "asked" ? merge.seq : undefined;
    for (const seq of only === undefined ? [...this.journal.open].filter((one) => one !== asked) : [only]) {
      this.asked.delete(seq);
      if (this.journal.open.has(seq)) this.journal.add("answered", { requestId: `${this.journal.runId}.${seq}` });
    }
    this.context.report(this);
  }

  async answer(seq: number, given: { allow: boolean } | { answers: string[][] }): Promise<{ accepted: boolean }> {
    const asked = this.asked.get(seq);
    if (!asked || asked.answered) return { accepted: false };
    asked.answered = true;
    const { turnId, approvalId } = asked.params as { turnId: string; approvalId: string };
    const said = "answers" in given ? { answers: Object.fromEntries(asked.parts.map((id, at) => [id, given.answers[at] ?? []])) } : { allow: given.allow };
    const accepted = await this.context.host.answer({ turnId, approvalId, ...said }).catch((error) => {
      this.context.host.log(`core: ${messageOf(error)}`);
      return false;
    });
    // It never arrived, and the Brain won't send it again, so he is asked again.
    if (!accepted && this.asked.get(seq) === asked && this.context.mayGo(this)) {
      this.close(seq);
      this.ask(asked.params);
    }
    return { accepted };
  }
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : "");
