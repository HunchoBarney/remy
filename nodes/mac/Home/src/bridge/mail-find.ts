import type { MailRow } from "@/lib/mail"
import { joinRows, mailKey, newestFirst } from "@/lib/mail-rows"

export interface MailDeadline {
  expired: boolean
  stop?: () => void
}

export function firstPage(live: () => string[] | undefined, interrupted: (key: string) => boolean) {
  const initial = live()
  let missing = initial && new Set(initial)

  function note(account: string, left: number) {
    if (missing && (!missing.delete(account) || missing.size !== left)) missing = undefined
  }

  function onlyStopped() {
    if (!initial || !missing || missing.size === initial.length) return false
    return [...missing].every(interrupted) && live()?.every(key => initial.includes(key)) === true
  }

  return { note, onlyStopped }
}

export function mergeFound(rows: MailRow[]) {
  const byKey = new Map<string, MailRow>()
  for (const row of rows) byKey.set(mailKey(row), byKey.has(mailKey(row)) ? joinRows(byKey.get(mailKey(row))!, row, true) : row)
  return [...byKey.values()].sort(newestFirst)
}
