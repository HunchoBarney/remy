import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { T3Server } from "../t3server.ts";
import type { ReadPart } from "./conversation.ts";

const decodeNewest = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot));
const decodeOlder = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));

function withReportedModels(projection: OrchestrationV2ThreadProjection, threadId: string) {
  const { providerThreads, providerTurns, visibleTurnItems } = projection;
  const localCodex = new Set(providerThreads.filter((thread) => thread.appThreadId === threadId && thread.driver === "codex").map(({ id }) => id));
  const turns = new Map<string, OrchestrationV2ThreadProjection["providerTurns"][number] | undefined>();
  for (const turn of providerTurns) turns.set(turn.id, turns.has(turn.id) ? undefined : turn);
  return visibleTurnItems.map(({ visibility, sourceThreadId, sourceItemId, item }) => {
    if (visibility !== "local" || sourceThreadId !== threadId || item.threadId !== threadId || item.id !== sourceItemId ||
        item.type !== "assistant_message" || item.phase !== "final_answer" || item.delivery === "async" ||
        item.status !== "completed" || item.streaming || item.nativeItemRef?.driver !== "codex" ||
        item.nativeItemRef.strength !== "strong" || !item.nativeItemRef.nativeId ||
        !item.providerTurnId || !item.providerThreadId || !localCodex.has(item.providerThreadId)) return item;
    const turn = turns.get(item.providerTurnId);
    if (!turn || turn.providerThreadId !== item.providerThreadId || turn.status !== "completed" || !turn.startedAt || !turn.completedAt ||
        turn.promptDropped || turn.nativeTurnRef?.driver !== "codex" || turn.nativeTurnRef.strength !== "strong" || !turn.nativeTurnRef.nativeId ||
        !turn.model || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(turn.model)) return item;
    return { ...item, reportedModel: turn.model };
  });
}

/**
 * A thread's saved conversation in parts: the newest without a cursor, and `older` leads to the part
 * before it. Undefined for a thread T3 doesn't have.
 */
export const history = (server: T3Server, threadId: string, showModel: boolean): ReadPart => async (cursor) => {
  const part = cursor === undefined ? "bounded" : `history?cursor=${encodeURIComponent(cursor)}`;
  const response = await server.get(`/api/orchestration/threads/${encodeURIComponent(threadId)}/${part}`, {
    [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`T3 refused the conversation (${response.status})`);
  const body = await response.json();
  if (cursor === undefined) {
    const { projection, historyCursor, hasMoreHistory } = await Effect.runPromise(decodeNewest(body));
    const items = showModel && projection.thread.id === threadId
      ? withReportedModels(projection, threadId) : projection.visibleTurnItems.map(({ item }) => item);
    return { items, older: hasMoreHistory ? (historyCursor ?? undefined) : undefined };
  }
  const { items, nextCursor, hasMoreHistory } = await Effect.runPromise(decodeOlder(body));
  return { items: items.map(({ item }) => item), older: hasMoreHistory ? (nextCursor ?? undefined) : undefined };
};
