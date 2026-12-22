import type {
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const SANDBOX_OPTION = "remySandbox";
const WORKSPACE_WRITE = "workspaceWrite";

const mayWrite = (selection: ModelSelection) =>
  getModelSelectionStringOptionValue(selection, SANDBOX_OPTION) === WORKSPACE_WRITE;

interface RunOrigin {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "lineage" | "delegatedFrom">;
  readonly run: OrchestrationV2Run;
  /** The message that asked for the run. */
  readonly message: OrchestrationV2ConversationMessage | undefined;
}

/** The run `parentThreadId` was in at `at`, with what it takes to judge that run in turn. */
type LoadRunAt<E, R> = (
  parentThreadId: ThreadId,
  at: DateTime.Utc,
) => Effect.Effect<RunOrigin | undefined, E, R>;

/** The thread whose agent asked for a run, `"person"`, or undefined when neither is on record. */
const askedBy = ({ thread, message }: RunOrigin): ThreadId | "person" | undefined => {
  if (thread.lineage.relationshipToParent === "subagent") {
    return thread.lineage.parentThreadId ?? undefined;
  }
  if (thread.delegatedFrom != null) return undefined;
  return message?.createdBy === "user" ? "person" : message?.senderThreadId;
};

/** The latest run that had started by `at`. */
export const runStartedBy = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  at: DateTime.Utc,
): OrchestrationV2Run | undefined =>
  runs
    .filter((run) => run.startedAt !== null && DateTime.isLessThanOrEqualTo(run.startedAt, at))
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];

/**
 * A run's model selection, whose sandbox is never wider than the sandbox of the run whose agent
 * asked for it. Only a person can ask for more, so a run that asks to write its working copy reads
 * only unless every run back to the person's own request could write too.
 */
export const withinParentSandbox = Effect.fn("remy.withinParentSandbox")(function* <E, R>(
  origin: RunOrigin,
  loadRunAt: LoadRunAt<E, R>,
) {
  const { modelSelection } = origin.run;
  if (!mayWrite(modelSelection)) return modelSelection;
  const seen = new Set<RunId>();
  let current: RunOrigin | undefined = origin;
  while (current !== undefined && mayWrite(current.run.modelSelection)) {
    if (seen.has(current.run.id)) break;
    seen.add(current.run.id);
    const asker = askedBy(current);
    if (asker === "person") return modelSelection;
    if (asker === undefined || current.message === undefined) break;
    current = yield* loadRunAt(asker, current.message.createdAt);
  }
  return {
    ...modelSelection,
    options: [
      ...(modelSelection.options ?? []).filter((option) => option.id !== SANDBOX_OPTION),
      { id: SANDBOX_OPTION, value: "readOnly" },
    ],
  };
});
