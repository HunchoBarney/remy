import type { MailRow } from "@/lib/mail"
import { joinRows, mailKey, newestFirst } from "@/lib/mail-rows"

export interface MailDeadline {
  expired: boolean
  stop?: () => void
}

export function findPage(cursors: Record<string, string> | undefined, live: () => string[] | undefined, current: (key: string) => boolean) {
  const waiting = cursors && new Set(Object.keys(cursors))
  const initial = !waiting ? live() : undefined
  let missing = initial && new Set(initial)

  function accept(account: string, left: number) {
    if (waiting) return waiting.delete(account)
    if (missing && (!missing.delete(account) || missing.size !== left)) missing = undefined
    return true
  }

  function finished(stopped?: string) {
    if (waiting) {
      if (stopped !== undefined) waiting.delete(stopped)
      return !waiting.size
    }
    if (!initial || !missing || missing.size === initial.length) return false
    return [...missing].every(key => !current(key)) && live()?.every(key => initial.includes(key)) === true
  }

  return { waiting, accept, finished }
}

export function mergeFound(rows: MailRow[]) {
  const byKey = new Map<string, MailRow>()
  for (const row of rows) byKey.set(mailKey(row), byKey.has(mailKey(row)) ? joinRows(byKey.get(mailKey(row))!, row, true) : row)
  return [...byKey.values()].sort(newestFirst)
}
