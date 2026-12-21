import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { T3Server } from "../t3server.ts";
import type { ReadPart } from "./conversation.ts";

const decodeNewest = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot));
const decodeOlder = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));

/**
 * A thread's saved conversation in parts: the newest without a cursor, and `older` leads to the part
 * before it. Undefined for a thread T3 doesn't have.
 */
export const history = (server: T3Server, threadId: string): ReadPart => async (cursor) => {
  const part = cursor === undefined ? "bounded" : `history?cursor=${encodeURIComponent(cursor)}`;
  const response = await server.get(`/api/orchestration/threads/${encodeURIComponent(threadId)}/${part}`, {
    [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`T3 refused the conversation (${response.status})`);
  const body = await response.json();
  if (cursor === undefined) {
    const { projection, historyCursor, hasMoreHistory } = await Effect.runPromise(decodeNewest(body));
    return { items: projection.visibleTurnItems.map(({ item }) => item), older: hasMoreHistory ? (historyCursor ?? undefined) : undefined };
  }
  const { items, nextCursor, hasMoreHistory } = await Effect.runPromise(decodeOlder(body));
  return { items: items.map(({ item }) => item), older: hasMoreHistory ? (nextCursor ?? undefined) : undefined };
};
