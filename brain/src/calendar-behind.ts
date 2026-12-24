import type { PlanCache } from "./calendar.ts";

type Page = { rows: { id: string; start?: number; end?: number }[]; incomplete?: boolean };
/** A read as the cache keeps it; ones from before it was timed are only their rows. */
type Kept = unknown[] | { rows: unknown[]; incomplete?: boolean; outdated?: true };

/** Whether two reads of the same days, or of the same list, differ. What a cut-short read leaves out says nothing. */
function differ(saved: Page, fresh: Page): boolean {
  const was = new Map(saved.rows.map((row) => [row.id, JSON.stringify(row)]));
  const is = new Map(fresh.rows.map((row) => [row.id, JSON.stringify(row)]));
  for (const [id, row] of is) if (was.has(id) ? was.get(id) !== row : !saved.incomplete) return true;
  return !fresh.incomplete && [...was.keys()].some((id) => !is.has(id));
}

/**
 * Finds the saved calendar reads that a fresh one, kept as `key`, shows are out of date, so the week can't stay behind the left
 * column. The next read of those days asks the app again; until then what was saved still says what the window shows. The answer
 * says whether there were any, and the window then loads its days again.
 */
export function dropBehind(cache: PlanCache, key: string, page: Kept): boolean {
  const whole = (read: Kept) => (Array.isArray(read) ? { rows: read } : read) as Page;
  const fresh = whole(page);
  const list = /^(.*:calendars):today$/s.exec(key)?.[1];
  if (list) {
    const saved = cache.entries<Kept>(list).find(([name]) => name.endsWith(":calendars"))?.[1];
    if (!saved || !differ(whole(saved), fresh)) return false;
    cache.forget(list);
    return true;
  }
  const [, prefix, from, to] = /^(.*:)today:(\d+)-(\d+)$/s.exec(key) ?? [];
  if (!prefix) return false;
  let dropped = false;
  for (const [name, saved] of cache.entries<Kept>(prefix)) {
    const days = /:(\d+):(\d+)$/.exec(name);
    if (!days || (!Array.isArray(saved) && saved.outdated)) continue;
    const [start, end] = [Math.max(Number(from), Number(days[1])), Math.min(Number(to), Number(days[2]))];
    if (start >= end) continue;
    const shared = (read: Page): Page => ({ ...read, rows: read.rows.filter((row) => row.end! > start && row.start! < end) });
    if (!differ(shared(whole(saved)), shared(fresh))) continue;
    cache.rewrite(`${prefix}${days[1]}:${days[2]}`, { ...whole(saved), outdated: true });
    dropped = true;
  }
  return dropped;
}
