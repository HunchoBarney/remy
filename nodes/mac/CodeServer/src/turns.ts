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
  /** Ids of a question's parts, each of which takes its own answer. */
  readonly questionIds: readonly string[];
}

interface Details {
  readonly questionIds?: readonly string[];
  readonly questions?: readonly Question[];
  readonly command?: string;
  readonly changes?: string;
  readonly reason?: string;
}

interface Question {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiple: boolean;
  readonly freeText: boolean;
}

const step = (text: string) => {
  const line = text.replaceAll("**", "").split("\n").find((part) => part.trim())?.trim() ?? "";
  return line.length > STEP_CHARS ? `${line.slice(0, STEP_CHARS - 1)}…` : line;
};

const questionsOf = ({ questions }: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>): Question[] =>
  questions.map(({ id, header, question, options, multiSelect, allowCustomAnswer }) => ({
    id,
    header,
    question,
    options: options.map(({ label, description }) => ({ label, description })),
    multiple: multiSelect === true,
    freeText: allowCustomAnswer !== false,
  }));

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
  /** The engine has been given its message, or is about to be. */
  sent = false;
  /** Resolves once Codex works on it and takes more messages, or it ended. */
  readonly begun: Promise<void>;
  /** Whether it is a harness task's, whose person can answer questions and follow each step. */
  readonly harness: boolean;
  /** It is in line for a place to run. */
  waiting = false;

  private readonly emit: Emit;
  private readonly onComplete: (turn: Turn) => Promise<void>;
  private readonly nextApprovalId: () => string;
  private readonly readOnly: boolean;
  private readonly decline: (requestId: OrchestrationV2RuntimeRequest["id"]) => void;
  private resolveBegun!: () => void;
  private resolveFinished!: (outcome: TurnOutcome) => void;
  private readonly byRequest = new Map<string, Approval>();
  private readonly details = new Map<string, Details>();
  private readonly spoken = new Map<string, number>();
  private readonly stepped = new Set<string>();
  private readonly outputs = new Set<string>();
  private attemptId: OrchestrationV2Run["activeAttemptId"] | undefined;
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
    harness: boolean;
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
    this.harness = input.harness;
    this.decline = input.decline;
    this.finished = new Promise((resolve) => (this.resolveFinished = resolve));
    this.begun = new Promise((resolve) => (this.resolveBegun = resolve));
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

  wait(position: number, why?: "memory" | "limit") {
    this.waiting = position > 0;
    this.send("turn.queued", { position, ...(why === undefined ? {} : { why }) });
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
    this.resolveBegun();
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
    if (this.harness) for (const turn of projection.providerTurns) this.onProviderTurn(turn);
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
      case "provider-turn.updated":
        this.onProviderTurn(event.payload);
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
    this.attemptId = run.activeAttemptId;
  }

  private onProviderTurn({ runAttemptId, status }: OrchestrationV2ThreadProjection["providerTurns"][number]) {
    if (status === "running" && runAttemptId !== null && runAttemptId === this.attemptId) this.resolveBegun();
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
    if (message.role !== "assistant") return;
    const sent = this.spoken.get(message.id) ?? 0;
    if (message.text.length <= sent) return;
    this.spoken.set(message.id, message.text.length);
    this.send("turn.delta", { text: message.text.slice(sent) });
  }

  private stepOnce(key: string, text: string) {
    const label = step(text);
    if (!label || this.stepped.has(key)) return;
    this.stepped.add(key);
    this.send("turn.step", { ...(this.harness ? { id: key } : {}), text: label });
  }

  private onTurnItem(item: OrchestrationV2TurnItem) {
    switch (item.type) {
      case "reasoning":
        if (item.status === "completed") this.stepOnce(item.id, item.text);
        return;
      case "command_execution":
        if (item.nativeItemRef === null) return;
        this.stepOnce(item.id, `Running ${item.input}`);
        if (item.status !== "running" && item.output && !this.outputs.has(item.id)) {
          this.outputs.add(item.id);
          const tail = item.output.length > MAX_OUTPUT_BYTES ? item.output.slice(-MAX_OUTPUT_BYTES) : item.output;
          this.send("turn.output", {
            ...(this.harness ? { id: `${item.id}:output` } : {}),
            text: tail,
            ...(tail === item.output ? {} : { truncated: true }),
          });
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
          questionIds: item.questions.map(({ id }) => id),
          ...(this.harness ? { questions: questionsOf(item) } : {}),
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
      questionIds: this.details.get(request.id)?.questionIds ?? [],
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
      ...(details.questions ? { questions: details.questions } : {}),
    });
  }
}

export const isTerminalRun = (status: OrchestrationV2Run["status"]) => TERMINAL.has(status);
