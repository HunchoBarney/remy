import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { runStartedBy, withinParentSandbox } from "./runSandbox.ts";

const at = (second: number) => DateTime.makeUnsafe(second * 1_000);

const makeRun = (
  thread: string,
  ordinal: number,
  sandbox: string | undefined,
  startedAt = ordinal,
) =>
  ({
    id: RunId.make(`${thread}:${ordinal}`),
    threadId: ThreadId.make(thread),
    ordinal,
    userMessageId: MessageId.make(`${thread}:${ordinal}`),
    startedAt: at(startedAt),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        ...(sandbox === undefined ? [] : [{ id: "remySandbox", value: sandbox }]),
      ],
    },
  }) as unknown as OrchestrationV2Run;

const makeThread = (parent?: string) =>
  ({
    lineage: {
      parentThreadId: parent === undefined ? null : ThreadId.make(parent),
      relationshipToParent: parent === undefined ? null : "subagent",
    },
  }) as unknown as OrchestrationV2ThreadProjection["thread"];

const makeMessage = (createdBy: "user" | "agent", createdAt: number, sender?: string) =>
  ({
    createdBy,
    createdAt: at(createdAt),
    ...(sender === undefined ? {} : { senderThreadId: ThreadId.make(sender) }),
  }) as unknown as OrchestrationV2ConversationMessage;

type Origin = Parameters<typeof withinParentSandbox>[0];

const sandboxOf = (origin: Origin, parents: Record<string, ReadonlyArray<Origin>> = {}) =>
  withinParentSandbox(origin, (threadId, when) =>
    Effect.sync(() => {
      const runs = parents[threadId] ?? [];
      const started = runStartedBy(
        runs.map(({ run }) => run),
        when,
      );
      return runs.find(({ run }) => run === started);
    }),
  ).pipe(
    Effect.map(({ options }) => {
      assert.isTrue(options?.some(({ id }) => id === "reasoningEffort"));
      return options?.find(({ id }) => id === "remySandbox")?.value;
    }),
  );

const person = makeMessage("user", 0);
const readOnlyParent = {
  thread: makeThread(),
  run: makeRun("parent", 1, "readOnly"),
  message: person,
};
const editParent = {
  thread: makeThread(),
  run: makeRun("parent", 1, "workspaceWrite"),
  message: person,
};

it.effect("a person's own run keeps the sandbox they chose", () =>
  Effect.gen(function* () {
    assert.equal(yield* sandboxOf(editParent), "workspaceWrite");
    assert.equal(yield* sandboxOf(readOnlyParent), "readOnly");
  }),
);

it.effect("a child run never gets a wider sandbox than the run that started it", () =>
  Effect.gen(function* () {
    const subagent = {
      thread: makeThread("parent"),
      run: makeRun("child", 1, "workspaceWrite", 5),
      message: makeMessage("agent", 5, "parent"),
    };
    const sibling = { ...subagent, thread: makeThread() };
    for (const child of [subagent, sibling]) {
      assert.equal(yield* sandboxOf(child, { parent: [readOnlyParent] }), "readOnly");
      assert.equal(yield* sandboxOf(child, { parent: [editParent] }), "workspaceWrite");
      assert.equal(yield* sandboxOf(child), "readOnly");
    }
    assert.equal(
      yield* sandboxOf(
        { ...subagent, run: makeRun("child", 1, "readOnly", 5) },
        { parent: [editParent] },
      ),
      "readOnly",
    );
  }),
);

it.effect("the parent is judged by the run that asked, not by a later one", () =>
  Effect.gen(function* () {
    const child = {
      thread: makeThread("parent"),
      run: makeRun("child", 1, "workspaceWrite", 20),
      message: makeMessage("agent", 5, "parent"),
    };
    const laterEdit = {
      ...editParent,
      run: makeRun("parent", 2, "workspaceWrite", 10),
    };
    assert.equal(yield* sandboxOf(child, { parent: [readOnlyParent, laterEdit] }), "readOnly");
  }),
);

it.effect("a grandchild is held to every run above it, whatever its parent asked for", () =>
  Effect.gen(function* () {
    const child = {
      thread: makeThread("parent"),
      run: makeRun("child", 1, "workspaceWrite", 5),
      message: makeMessage("agent", 5, "parent"),
    };
    const grandchild = {
      thread: makeThread("child"),
      run: makeRun("grandchild", 1, "workspaceWrite", 9),
      message: makeMessage("agent", 9, "child"),
    };
    assert.equal(
      yield* sandboxOf(grandchild, { child: [child], parent: [readOnlyParent] }),
      "readOnly",
    );
    assert.equal(
      yield* sandboxOf(grandchild, { child: [child], parent: [editParent] }),
      "workspaceWrite",
    );
  }),
);

it.effect("a run nobody on record asked for is read-only, and a loop of askers ends", () =>
  Effect.gen(function* () {
    const orphan = {
      thread: makeThread(),
      run: makeRun("orphan", 1, "workspaceWrite"),
      message: makeMessage("agent", 5),
    };
    assert.equal(yield* sandboxOf(orphan), "readOnly");
    const looped = { ...orphan, message: makeMessage("agent", 5, "orphan") };
    assert.equal(yield* sandboxOf(looped, { orphan: [looped] }), "readOnly");
  }),
);
