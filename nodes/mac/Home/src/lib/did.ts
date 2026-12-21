import type { ActivityItem, Did } from "@/bridge/types"

export type DoneRow = { id: string; at: number; did: Did } | { id: string; at: number; item: ActivityItem }

/** The brain's record with what only this Mac knows it did, newest first and each thing once. One the record may still list on an earlier page waits for that page. */
export function doneRows(did: { items: Did[]; more: boolean } | null, activity: ActivityItem[]): DoneRow[] {
  const known = new Set(did?.items.map(({ id }) => id))
  const from = did?.more ? did.items.at(-1)?.at ?? 0 : 0
  const mac = did ? activity.filter((item) => !known.has(item.id) && !item.existing && item.at >= from) : activity
  return [...(did?.items ?? []).map((did) => ({ id: did.id, at: did.at, did })), ...mac.map((item) => ({ id: item.id, at: item.at, item }))].sort((a, b) => b.at - a.at)
}
