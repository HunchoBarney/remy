const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
const idOf = (value: unknown) => (plain(value) && typeof value.id === "string" ? value.id : undefined)

/**
 * `now`, made of the same objects as `was` wherever they say the same, so what didn't change is the very thing it was
 * and nothing that shows it redraws. Rows with an id are matched by it, so one that moved up a list is still itself.
 */
export function share<T>(was: unknown, now: T): T {
  if (Object.is(was, now)) return now
  if (Array.isArray(now) && Array.isArray(was)) {
    const byId = new Map(was.map((row) => [idOf(row), row]))
    const rows = now.map((row, i) => { const id = idOf(row); return share(id === undefined ? was[i] : byId.get(id), row) })
    return (rows.length === was.length && rows.every((row, i) => Object.is(row, was[i])) ? was : rows) as T
  }
  if (!plain(now) || !plain(was)) return now
  const keys = Object.keys(now)
  const next = Object.fromEntries(keys.map((key) => [key, share(was[key], now[key])]))
  return (keys.length === Object.keys(was).length && keys.every((key) => key in was && Object.is(next[key], was[key])) ? was : next) as T
}
