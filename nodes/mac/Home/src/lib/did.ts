import type { ActivityItem, Did } from "@/bridge/types"

export type DoneRow = { id: string; at: number; did: Did } | { id: string; at: number; item: ActivityItem }

/** The receipts the brain never records, by how their ids start: what this Mac did in Calendar and Reminders, and notices about his devices. Any other stands for a row of the record, which may have lost its words or gone since. */
const UNRECORDED = /^(?:mac-|notice:|joined:|screen-pair:|remote:)/

/** Whether the brain he's connected to is one that keeps no record. Before it has said what it can do, nobody knows. */
export const keepsNone = (features: string[]) => features.length > 0 && !features.includes("did.get")

/** The brain's record with what it never hears of or keeps, newest first. A receipt older than what's shown waits for its page. `every` receipt is for today's Activity with a brain that keeps no record: they can hold what a message says. */
export function doneRows(did: { items: Did[]; more: boolean } | null, activity: ActivityItem[], features: string[], every = keepsNone(features)): DoneRow[] {
  const receipts = (items: ActivityItem[]) => items.map((item) => ({ id: item.id, at: item.at, item }))
  if (every) return receipts(activity)
  const from = did?.more ? did.items.at(-1)?.at ?? 0 : 0
  return [...(did?.items ?? []).map((did) => ({ id: did.id, at: did.at, did })), ...receipts(activity.filter((item) => UNRECORDED.test(item.id) && !item.existing && item.at >= from))].sort((a, b) => b.at - a.at)
}
