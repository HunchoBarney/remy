import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { fail } from "../protocol.ts";

type Kind = "user" | "assistant" | "step" | "output" | "notice";

export interface Item {
  readonly id: string;
  readonly at: string;
  readonly kind: Kind;
  readonly text: string;
  readonly truncated?: true;
}

const ITEM_CHARS = 16 * 1024;
const PAGE_CHARS = 256 * 1024;

const shown = (item: OrchestrationV2TurnItem): ReadonlyArray<readonly [Kind, string]> => {
  switch (item.type) {
    case "user_message":
      return [["user", item.text]];
    case "assistant_message":
      return [["assistant", item.text]];
    case "command_execution":
      if (item.nativeItemRef === null) return [];
      return [["step", `Running ${item.input}`], ...(item.output ? [["output", item.output] as const] : [])];
    case "file_change":
      return [["step", `Editing ${item.fileName}`]];
    case "error":
      return [["notice", item.failure.message]];
    default:
      return [];
  }
};

/** One page of a saved conversation, oldest first, ending just before `before`. */
export const page = (turnItems: readonly OrchestrationV2TurnItem[], before: string | undefined, limit: number): { items: Item[]; more: boolean } => {
  const all = [...turnItems]
    .sort((a, b) => a.ordinal - b.ordinal)
    .flatMap((item) =>
      shown(item).map(([kind, whole]): Item => {
        const text = whole.length <= ITEM_CHARS ? whole : kind === "output" ? whole.slice(-ITEM_CHARS) : whole.slice(0, ITEM_CHARS);
        return {
          id: kind === "output" ? `${item.id}:output` : item.id,
          at: new Date(Number((item.startedAt ?? item.updatedAt).epochMilliseconds)).toISOString(),
          kind,
          text,
          ...(text === whole ? {} : { truncated: true }),
        };
      }),
    )
    .filter((item) => item.text !== "");
  const end = before === undefined ? all.length : all.findIndex((item) => item.id === before);
  if (end === -1) return fail("invalid", "Unknown item.");
  let start = end;
  let size = 0;
  while (start > 0 && end - start < limit) {
    size += all[start - 1]!.text.length;
    if (size > PAGE_CHARS && start < end) break;
    start--;
  }
  return { items: all.slice(start, end), more: start > 0 };
};
