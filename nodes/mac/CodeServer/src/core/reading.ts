import { ThreadId, TurnItemId } from "@t3tools/contracts";
import type { T3Client } from "../t3client.ts";
import { lacksEnd, shownOf } from "./steps.ts";

/** Reads one step from the engine, so far if it still goes on. Undefined when the engine doesn't have it. */
export const readStep = async (client: T3Client, threadId: string, id: string, hide: (text: string) => string): Promise<string | undefined> => {
  const target = { threadId: ThreadId.make(threadId), itemId: TurnItemId.make(id) };
  const { item } = await client.call(client.rpc["orchestration.getTurnItem"](target));
  if (!item) return undefined;
  return shownOf(item, lacksEnd(item) ? await client.first(client.rpc["orchestration.subscribeCommandOutput"](target)) : undefined, hide);
};
