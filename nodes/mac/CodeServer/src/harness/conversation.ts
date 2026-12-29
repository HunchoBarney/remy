import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { fail } from "../protocol.ts";

type Kind = "user" | "assistant" | "step" | "output" | "notice";

export interface Item {
  readonly id: string;
  readonly at: string;
  readonly kind: Kind;
  readonly text: string;
  readonly truncated?: true;
  readonly reportedModel?: string;
}

const NOTE = /^<remy_note>\n[\s\S]*?\n<\/remy_note>\n\n/;

/** Puts something the agent should know ahead of the person's words. It is never shown as his. */
export const withNote = (note: string | undefined, text: string) => (note === undefined ? text : `<remy_note>\n${note.replaceAll("</remy_note", "< /remy_note")}\n</remy_note>\n\n${text}`);

const ITEM_CHARS = 16 * 1024;
const PAGE_CHARS = 256 * 1024;

const shown = (item: OrchestrationV2TurnItem): ReadonlyArray<readonly [Kind, string]> => {
  switch (item.type) {
    case "user_message":
      return [["user", item.text.replace(NOTE, "")]];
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

type ReadItem = OrchestrationV2TurnItem & { readonly reportedModel?: string };

const itemsOf = (turnItems: readonly ReadItem[], hidden: readonly string[], before: string | undefined): Item[] =>
  turnItems
    .filter((item) => item.type !== "user_message" || item.id === before || !hidden.includes(item.messageId))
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
          ...(kind === "assistant" && item.reportedModel !== undefined && { reportedModel: item.reportedModel }),
        };
      }),
    )
    .filter((item) => item.text !== "");

export type ReadPart = (cursor: string | undefined) => Promise<{ items: readonly ReadItem[]; older: string | undefined } | undefined>;

/**
 * One page of a saved conversation, oldest first, ending just before `before`. The engine keeps it in parts, read from the
 * newest back. `hidden` are messages shown elsewhere, of which one may still be `before`.
 */
export const page = async (read: ReadPart, before: string | undefined, limit: number, hidden: readonly string[] = []): Promise<{ items: Item[]; more: boolean }> => {
  let items: Item[] = [];
  let found = before === undefined;
  let cursor: string | undefined;
  do {
    const part = await read(cursor);
    if (!part) break;
    let older = itemsOf(part.items, hidden, before);
    if (!found) {
      const end = older.findIndex(({ id }) => id === before);
      found = end !== -1;
      older = found ? older.slice(0, end) : [];
    }
    items = [...older, ...items];
    cursor = part.older;
  } while (cursor !== undefined && items.length < limit);
  if (!found) return fail("invalid", "Unknown item.");
  let start = items.length;
  let size = 0;
  while (start > 0 && items.length - start < limit) {
    size += items[start - 1]!.text.length;
    if (size > PAGE_CHARS && start < items.length) break;
    start--;
  }
  return { items: items.slice(start), more: start > 0 || cursor !== undefined };
};
