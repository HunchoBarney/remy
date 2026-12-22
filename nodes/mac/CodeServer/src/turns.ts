import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { truncateUtf8 } from "./jsonl.ts";
import { MAX_OUTPUT_BYTES, type ApprovalKind, type TurnOutcome } from "./protocol.ts";

export type Emit = (event: string, params: Record<string, unknown>) => void;

type Message = OrchestrationV2ThreadProjection["messages"][number];

const STEP_CHARS = 120;
const TERMINAL: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const KINDS: Record<string, ApprovalKind> = {
  command: "command",
  "file-read": "fileRead",
  "file-change": "fileChange",
  permission: "permission",
  "mcp-elicitation": "mcpElicitation",
  user_input: "question",
};

export interface Approval {
  readonly approvalId: string;
  readonly requestId: OrchestrationV2RuntimeRequest["id"];
  readonly kind: ApprovalKind;
  resolved: boolean;
  answered: boolean;
}

interface Details {
  readonly command?: string;
  readonly changes?: string;
  readonly reason?: string;
}

const step = (text: string) => {
  const line = text.replaceAll("**", "").split("\n").find((part) => part.trim())?.trim() ?? "";
  return line.length > STEP_CHARS ? `${line.slice(0, STEP_CHARS - 1)}…` : line;
};

/** The command an approval asks about, without the trailing cwd line T3 appends to its prompt. */
const commandOf = (prompt: string) => prompt.replace(/\ncwd [^\n]*$/, "");

const outcomeOf = (run: OrchestrationV2Run, failure: OrchestrationV2TurnItem | undefined): TurnOutcome => {
  switch (run.status) {
    case "completed":
      return "completed";
    case "interrupted":
    case "cancelled":
      return "stopped";
    default: {
      if (failure?.type !== "error") return "failed";
      const { class: kind, message, code } = failure.failure;
      if (kind === "usage_limit") return "limitReached";
      if (/sign in|signed out|authenticat|unauthori[sz]ed|401/i.test(`${message} ${code ?? ""}`)) {
        return "authenticationRequired";
      }
      if (kind === "transport_error") return "crashed";
      if (kind === "validation_error") return "unsupported";
      return "failed";
    }
  }
};

/**
 * One Remy turn: T3's run for the user message this adapter sent, translated from
 * T3's thread stream into the helper's turn events, in the order T3 reports them.
 */
export class Turn {
  readonly turnId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly cwd: string;
  runId: OrchestrationV2Run["id"] | undefined;
  ordinal: number | undefined;
  outcome: TurnOutcome | undefined;
  readonly approvals = new Map<string, Approval>();
  readonly finished: Promise<TurnOutcome>;
  stopping = false;
  /** Set while a task's worktree is being made. `settled` ends once the engine has the turn, or never will. */
  preparing: { readonly abort: AbortController; readonly settled: Promise<void> } | undefined;
  /** Set once Swift's Stop is accepted: no answer for this turn reaches T3 after that. */
  stopRequested = false;

  private readonly emit: Emit;
  private readonly onComplete: (turn: Turn) => Promise<void>;
  private readonly nextApprovalId: () => string;
  private readonly readOnly: boolean;
  private readonly decline: (requestId: OrchestrationV2RuntimeRequest["id"]) => void;
  private resolveFinished!: (outcome: TurnOutcome) => void;
  private readonly byRequest = new Map<string, Approval>();
  private readonly details = new Map<string, Details>();
  private readonly spoken = new Map<string, { readonly id: string; readonly text: string }>();
  private readonly stepped = new Set<string>();
  private readonly outputs = new Set<string>();
  private failure: OrchestrationV2TurnItem | undefined;
  private completing = false;
  private checkpointSeen = false;
  private checkpointWaiter: (() => void) | undefined;

  constructor(input: {
    turnId: string;
    threadId: string;
    messageId: string;
    cwd: string;
    emit: Emit;
    nextApprovalId: () => string;
    onComplete: (turn: Turn) => Promise<void>;
    /** Read-only never asks: an approval request is declined here, and Swift never sees it. */
    readOnly: boolean;
    decline: (requestId: OrchestrationV2RuntimeRequest["id"]) => void;
  }) {
    this.turnId = input.turnId;
    this.threadId = input.threadId;
    this.messageId = input.messageId;
    this.cwd = input.cwd;
    this.emit = input.emit;
    this.nextApprovalId = input.nextApprovalId;
    this.onComplete = input.onComplete;
    this.readOnly = input.readOnly;
    this.decline = input.decline;
    this.finished = new Promise((resolve) => (this.resolveFinished = resolve));
  }

  get running() {
    return this.outcome === undefined;
  }

  get pendingApprovals() {
    return [...this.approvals.values()].filter((approval) => !approval.resolved).length;
  }

  /** Events about getting the turn ready, before the engine has any. */
  prepare(event: "turn.setup" | "turn.workspace", params: Record<string, unknown>) {
    this.send(event, params);
  }

  private send(event: string, params: Record<string, unknown>) {
    if (this.outcome !== undefined) return;
    this.emit(event, { turnId: this.turnId, ...params });
  }

  /** Ends the turn once: `turn.finished` is always its last event. */
  finish(outcome: TurnOutcome) {
    if (this.outcome !== undefined) return;
    this.send("turn.finished", { outcome });
    this.outcome = outcome;
    for (const approval of this.approvals.values()) approval.resolved = true;
    this.checkpointWaiter?.();
    this.resolveFinished(outcome);
  }

  /** Resolves when T3 has captured this run's checkpoint, or after `ms`. */
  checkpoint(ms: number): Promise<void> {
    if (this.checkpointSeen) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.checkpointWaiter = done;
    });
  }

  emitDiff(diff: string) {
    if (!diff) return;
    const cut = truncateUtf8(diff, 512 * 1024);
    this.send("turn.diff", cut === diff ? { diff } : { diff: cut, truncated: true });
  }

  /** A snapshot is the projection as T3 has it now; replay what concerns this run. */
  applySnapshot(projection: OrchestrationV2ThreadProjection) {
    const run = projection.runs.find((candidate) => candidate.userMessageId === this.messageId);
    if (!run) return;
    this.adoptRun(run);
    const items = projection.turnItems.filter((item) => item.runId === run.id);
    for (const item of items) this.onTurnItem(item);
    const requestIds = new Set(items.flatMap((item) => ("requestId" in item ? [item.requestId] : [])));
    for (const request of projection.runtimeRequests) if (requestIds.has(request.id)) this.onRequest(request);
    for (const message of projection.messages) if (message.runId === run.id) this.onMessage(message);
    if (projection.checkpoints.some((checkpoint) => checkpoint.runId === run.id)) this.markCheckpoint();
    this.onRun(run);
  }

  applyEvent(event: OrchestrationV2DomainEvent) {
    switch (event.type) {
      case "run.updated":
        if (event.payload.userMessageId === this.messageId) {
          this.adoptRun(event.payload);
          this.onRun(event.payload);
        }
        return;
      case "message.updated":
        if (this.mine(event.payload.runId)) this.onMessage(event.payload);
        return;
      case "turn-item.updated":
        if (this.mine(event.payload.runId)) this.onTurnItem(event.payload);
        return;
      case "runtime-request.updated":
        if (this.mine(event.runId) || this.details.has(event.payload.id)) this.onRequest(event.payload);
        return;
      case "checkpoint.captured":
        if (this.mine(event.payload.runId)) this.markCheckpoint();
        return;
      default:
        return;
    }
  }

  private mine(runId: string | null | undefined) {
    return runId !== undefined && runId !== null && runId === this.runId;
  }

  private adoptRun(run: OrchestrationV2Run) {
    this.runId ??= run.id;
    this.ordinal = run.ordinal;
  }

  private markCheckpoint() {
    this.checkpointSeen = true;
    this.checkpointWaiter?.();
  }

  private onRun(run: OrchestrationV2Run) {
    if (!TERMINAL.has(run.status) || this.completing || this.outcome !== undefined) return;
    const outcome = outcomeOf(run, this.failure);
    if (outcome !== "completed") return this.finish(outcome);
    this.completing = true;
    void this.onComplete(this).finally(() => this.finish("completed"));
  }

  private onMessage(message: Message) {
    if (message.role === "assistant") this.speak(message.id, undefined, message.text, !message.streaming);
  }

  /**
   * Passes on what a message has beyond what was already passed on. A finished one can differ from
   * what was streamed, and one that Codex wrote anew ends empty: then its whole text goes again.
   */
  private speak(messageId: string, itemId: string | undefined, text: string, whole: boolean) {
    const said = this.spoken.get(messageId) ?? { id: itemId ?? messageId, text: "" };
    if (text === said.text) return;
    if (text.startsWith(said.text)) this.send("turn.delta", { id: said.id, text: text.slice(said.text.length) });
    else if (whole) this.send("turn.correction", { id: said.id, text });
    else return;
    this.spoken.set(messageId, { id: said.id, text });
  }

  private stepOnce(key: string, text: string) {
    const label = step(text);
    if (!label || this.stepped.has(key)) return;
    this.stepped.add(key);
    this.send("turn.step", { text: label });
  }

  private onTurnItem(item: OrchestrationV2TurnItem) {
    switch (item.type) {
      case "assistant_message":
        // While Codex still writes, only this has the text; the message comes once it is whole.
        if (item.textOmitted !== true) this.speak(item.messageId, item.id, item.text, !item.streaming);
        return;
      case "reasoning":
        if (item.status === "completed") this.stepOnce(item.id, item.text);
        return;
      case "command_execution":
        if (item.nativeItemRef === null) return;
        this.stepOnce(item.id, `Running ${item.input}`);
        if (item.status !== "running" && item.output && !this.outputs.has(item.id)) {
          this.outputs.add(item.id);
          const tail = item.output.length > MAX_OUTPUT_BYTES ? item.output.slice(-MAX_OUTPUT_BYTES) : item.output;
          this.send("turn.output", tail === item.output ? { text: tail } : { text: tail, truncated: true });
        }
        return;
      case "file_change":
        this.stepOnce(item.id, `Editing ${item.fileName}`);
        return;
      case "approval_request":
        this.details.set(item.requestId, {
          ...(item.prompt === undefined
            ? {}
            : item.requestKind === "file-change"
              ? { changes: item.prompt }
              : { command: commandOf(item.prompt) }),
          ...(item.reason === undefined ? {} : { reason: item.reason }),
        });
        return;
      case "user_input_request":
        this.details.set(item.requestId, {
          reason: item.questions.map((question) => question.question).join("\n"),
        });
        return;
      case "error":
        this.failure = item;
        return;
      default:
        return;
    }
  }

  private onRequest(request: OrchestrationV2RuntimeRequest) {
    const known = this.byRequest.get(request.id);
    if (request.status !== "pending") {
      if (known && !known.resolved) {
        known.resolved = true;
        this.send("turn.resolved", { approvalId: known.approvalId });
      }
      return;
    }
    if (known) return;
    const approval: Approval = {
      approvalId: this.nextApprovalId(),
      requestId: request.id,
      kind: KINDS[request.kind] ?? "other",
      resolved: false,
      answered: false,
    };
    this.byRequest.set(request.id, approval);
    if (this.readOnly && approval.kind !== "question") {
      approval.resolved = true;
      approval.answered = true;
      this.decline(request.id);
      return;
    }
    this.approvals.set(approval.approvalId, approval);
    const details = this.details.get(request.id) ?? {};
    this.send("turn.approval", {
      approvalId: approval.approvalId,
      kind: approval.kind,
      command: details.command ?? null,
      changes: details.changes ?? null,
      cwd: this.cwd,
      reason: details.reason ?? null,
    });
  }
}

export const isTerminalRun = (status: OrchestrationV2Run["status"]) => TERMINAL.has(status);
