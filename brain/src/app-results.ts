export const MAX_RESULT = 8000;
/** Fields that say how big a result is and how to get the next page, in the shapes the common apps use. */
const PAGING = /^(next|next_?page_?token|nextPageToken|next_?cursor|nextCursor|end_?cursor|endCursor|has_?next_?page|hasNextPage|has_?more|hasMore|total|total_?count|totalCount|result_?size_?estimate|resultSizeEstimate|messages_?total|messagesTotal|page|pages|page_?count|offset|limit)$/;

/** The longest list in a result, at the top or one level down, as the key it sits under and its items. */
export function longestList(data: unknown): { key: string; items: unknown[] } | undefined {
  if (!data || typeof data !== "object") return undefined;
  let best: { key: string; items: unknown[] } | undefined;
  const look = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (Array.isArray(inner) && inner.length > (best?.items.length ?? 0)) best = { key, items: inner };
      else if (depth < 2) look(inner, depth + 1);
    }
  };
  look(data, 0);
  return best;
}

/** A result's size and paging fields, up to two levels down (Composio's data wrapper, then response_metadata, page_info, pagination). */
export function pagingOf(data: unknown): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  const look = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (PAGING.test(key) && (typeof inner === "number" || typeof inner === "boolean" || (typeof inner === "string" && inner))) found[key] = typeof inner === "string" ? inner.slice(0, 300) : inner;
      else if (depth < 2) look(inner, depth + 1);
    }
  };
  look(data, 0);
  return found;
}

/**
 * A tool's result as the model reads it: whole, or cut at MAX_RESULT with a note that says it was cut, how many of
 * its items got through, and the paging fields the cut may have dropped, so a part is never taken for the whole.
 */
export function shown(data: unknown): string {
  const text = JSON.stringify(data ?? {});
  if (text.length <= MAX_RESULT) return text;
  const notes = [`cut at ${MAX_RESULT} of ${text.length} characters, so this is only part of what the app returned`];
  const list = longestList(data);
  if (list) {
    let at = text.indexOf(`"${list.key}":[`) + list.key.length + 4;
    let whole = 0;
    for (const item of list.items) {
      at += JSON.stringify(item ?? null).length + (whole ? 1 : 0);
      if (at > MAX_RESULT) break;
      whole++;
    }
    notes.push(`${whole} of the ${list.items.length} ${list.key} it returned are shown whole`);
  }
  const paging = pagingOf(data);
  if (Object.keys(paging).length) notes.push(`its paging fields: ${JSON.stringify(paging)}`);
  return `${text.slice(0, MAX_RESULT)}\n[${notes.join("; ")}. Ask for fewer items per page, or count with the app's own totals.]`;
}
