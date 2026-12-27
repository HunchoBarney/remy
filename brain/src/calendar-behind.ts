import type { CalendarSource } from "./calendar.ts";
import { type PlanCache, Refusal } from "./calendar-store.ts";
import { type ReadCheck, ReadFailure } from "./feed-core.ts";

type Page = { rows: { id: string; start?: number; end?: number }[]; incomplete?: boolean };
/** A read as the cache keeps it; ones from before it was timed are only their rows. `outdated`: a later one showed something else, so the next asks the app again. */
type Kept<T = unknown> = T[] | Timed<T>;
export type Timed<T> = { rows: T[]; incomplete?: boolean; checked_at?: number; oldest_at?: number; read_at?: number; rows_at?: number; row_origins?: number[]; pruned?: true; confirmed_from?: number; confirmed_at?: number[]; outdated?: true };
/** `true` asks the app again. "just_read" may take the days, or the list, from a read of a moment ago, and "days" only the list. */
export type Check = boolean | "just_read" | "days";
const JUST_READ_MS = 30_000;

type EvidenceRead = Pick<Timed<unknown>, "checked_at" | "oldest_at" | "read_at"> & { error?: unknown };

type CalendarPermission = { id: string; source: "googlecalendar"; connection_key: string; writable: boolean; list_at: number };

export class CalendarReadFailure extends ReadFailure {
  constructor(cause: unknown, checks: ReadCheck[], readonly permissions: CalendarPermission[]) {
    super(cause, checks);
  }
}

export function calendarReadFailure(cause: unknown, checks: ReadCheck[], key: string | undefined,
  list: (EvidenceRead & { incomplete?: boolean }) | undefined, calendars: CalendarSource[], results: { check: EvidenceRead }[]) {
  const at = list?.oldest_at ?? list?.checked_at;
  if (!key || !list || "error" in list || list.incomplete || at === undefined || !Number.isFinite(at) ||
    cause instanceof Refusal || results.some(({ check }) => check.error instanceof Refusal) ||
    !checks.some(c => c.slug === "googlecalendar" && c.key === key && c.status === "failed")) return new ReadFailure(cause, checks);
  const permissions = calendars.flatMap(({ id, source, writable }): CalendarPermission[] =>
    source === "googlecalendar" ? [{ id, source, connection_key: key, writable, list_at: at }] : []);
  return new CalendarReadFailure(cause, checks, permissions);
}

export function googleCalendarEvidence(list: EvidenceRead | undefined, calendars: { id: string; source: string }[],
  read: { id: string }[], results: { check: EvidenceRead }[]) {
  if (!list || "error" in list) return {};
  const pages = new Map(read.map((calendar, i) => [calendar.id, results[i].check]));
  return { calendar_evidence: Object.fromEntries(calendars.filter(c => c.source === "googlecalendar").map(c => {
    const page = pages.get(c.id);
    return [c.id, { list_at: list.oldest_at ?? list.checked_at,
      ...(page && !("error" in page) ? { events_from: page.oldest_at ?? page.read_at ?? page.checked_at, events_at: page.checked_at } : {}) }];
  })) };
}

/** Where a check of a range or of the list is kept, next to what the window was shown, which later saves are compared with. */
const checkOf = (key: string) => key.endsWith(":calendars") ? `${key}:today` : key.replace(/(\d+):(\d+)$/, "today:$1-$2");
const daysOf = (key: string) => {
  const [suffix, , from, to] = /(today:)?(\d+)[:-](\d+)$/.exec(key) ?? [];
  return suffix ? { suffix, from: Number(from), to: Number(to) } : undefined;
};
const timeOf = (page: Kept | undefined) => (page && !Array.isArray(page) && page.checked_at) || 0;
const oldest = (page: Kept) => Array.isArray(page) ? 0 : page.oldest_at ?? page.read_at ?? timeOf(page);
const within = <T>(rows: T[], from: number, to: number) => (rows as (T & { start: number; end: number })[]).filter((row) => row.end > from && row.start < to);

const savedRowTimes = (saved: Kept, cut: Timed<unknown>) =>
  !Array.isArray(saved) && (cut.confirmed_from === undefined || cut.confirmed_from === oldest(saved)) && cut.confirmed_at?.length === saved.rows.length ? cut.confirmed_at : undefined;

/** A cut-short read with what the read before it had. */
const together = <T extends { id: string }>(saved: Kept<T>, cut: Timed<T>) => {
  const before = Array.isArray(saved) ? saved : saved.rows;
  const newer = new Map(cut.rows.map((row) => [row.id, row]));
  const both = before.map((row) => newer.get(row.id) ?? row), had = new Set(before.map((row) => row.id));
  const rows = [...both, ...cut.rows.filter((row) => !had.has(row.id))];
  const times = savedRowTimes(saved, cut);
  const borrowed = before.some((row) => !newer.has(row.id));
  if (!borrowed && cut.oldest_at === undefined && cut.rows_at === undefined) return { ...cut, rows };
  const rows_at = times?.length ? Math.min(...times) : borrowed ? oldest(saved) : cut.rows_at ?? cut.oldest_at;
  return { ...cut, rows, rows_at, oldest_at: Math.min(oldest(saved), oldest(cut)) };
};

function keepChecked<T extends { id: string }>(cache: PlanCache, key: string, cut: Timed<T>) {
  const saved = cache.saved<Kept<T>>(key);
  if (!saved || Array.isArray(saved) || timeOf(cut) - oldest(saved) >= cache.keeps) return cut;
  const checked = cache.saved<Kept<T>>(checkOf(key));
  if (!checked || Array.isArray(checked) || checked.outdated || checked.pruned || timeOf(checked) < timeOf(saved)) return cut;
  const missed = new Map(saved.rows.map((row) => [row.id, row]));
  for (const row of cut.rows) missed.delete(row.id);
  if (!missed.size) return cut;
  const keep = saved.outdated ? checked.rows.flatMap((row, i) => missed.has(row.id) && JSON.stringify(row) !== JSON.stringify(missed.get(row.id))
    ? [{ row, origin: checked.row_origins?.[i] ?? oldest(checked) }] : []) : [];
  const times = savedRowTimes(saved, checked);
  const seen = new Set(checked.rows.map((row) => row.id));
  const readAt = checked.rows_at ?? checked.oldest_at ?? timeOf(checked);
  const confirmed_at = saved.rows.map((row, index) => {
    if (!missed.has(row.id)) return timeOf(cut);
    return times?.[index] ?? (seen.has(row.id) ? readAt : timeOf(saved));
  });
  const confirmed = { ...cut, confirmed_at, confirmed_from: oldest(saved) };
  if (!keep.length) return confirmed;
  const row_origins = [...cut.rows.map(() => oldest(cut)), ...keep.map(({ origin }) => Math.min(origin, oldest(saved)))];
  return { ...confirmed, rows: [...cut.rows, ...keep.map(({ row }) => row)], row_origins,
    oldest_at: Math.min(oldest(saved), oldest(cut), ...row_origins) };
}

/** Reads one range or the list, `key`, from what was saved or from the app. A read of the app marks the other saved ranges it proves out of date. */
export async function readPage<T extends { id: string }>(cache: PlanCache, now: () => number, key: string, read: (partial: () => void) => Promise<T[]>,
  { check, retry, onSaved }: { check: Check; retry: boolean; onSaved?: () => void }): Promise<Timed<T> & { behind?: true }> {
  const saved = cache.saved<Kept<T>>(key), checked = cache.saved<Kept<T>>(checkOf(key));
  const old = saved && !Array.isArray(saved) && saved.outdated;
  const newer = checked && (old ? timeOf(checked) >= timeOf(saved) : timeOf(checked) > timeOf(saved)) ? checked as Timed<T> : undefined;
  // One cut short adds to what was saved and takes nothing away; with nothing saved, the app is asked again
  const last = !newer?.incomplete ? newer : saved && now() - oldest(saved) < cache.keeps ? together(saved, newer) : undefined;
  const days = daysOf(key), prefix = days && key.slice(0, -days.suffix.length);
  if (check === "just_read") {
    const recent = (page?: Kept<T>) => page && !Array.isArray(page) && !page.outdated && !page.incomplete && now() - timeOf(page) < JUST_READ_MS;
    const wide = days ? cache.entries<Kept<T>>(prefix!).find(([name, page]) => {
      const kept = daysOf(name);
      return kept && kept.from <= days.from && kept.to >= days.to && recent(page);
    })?.[1] : last ?? saved;
    if (recent(wide)) return { rows: days ? within((wide as Timed<T>).rows, days.from, days.to) : (wide as Timed<T>).rows, checked_at: timeOf(wide),
      ...(days && !Array.isArray(wide) ? { read_at: wide?.read_at, oldest_at: wide?.oldest_at, rows_at: wide?.rows_at } : {}) };
  }
  const again = (page: Kept<T>) => !Array.isArray(page) && (page.outdated === true || page.pruned === true || (retry && page.incomplete === true));
  if (!check && last && !again(last) && now() - timeOf(last) < cache.keeps) return last;
  const current = days ? cache.guard() : undefined;
  let fresh: Timed<T> | undefined, result: Timed<T> | undefined;
  const name = check ? checkOf(key) : key;
  const page = await cache.read<Kept<T>>(name, async () => {
    const observe = prefix ? cache.outlookView(name, prefix) : undefined;
    let incomplete = false;
    const readAt = now();
    const rows = await read(() => { incomplete = true; });
    observe?.(rows);
    fresh = { rows, incomplete, checked_at: now(), ...(days ? { read_at: readAt } : {}) };
    result = days && check && incomplete ? keepChecked(cache, key, fresh) : fresh;
    return result;
  }, check ? 0 : cache.keeps, onSaved, check ? undefined : (kept) => last !== undefined || again(kept));
  current?.();
  if (!fresh) return Array.isArray(page) ? { rows: page } : page;
  if (page !== result) {
    if (Array.isArray(page)) throw new Refusal("Refresh the calendar first.");
    let behind = false;
    if (days && page.incomplete) {
      const seen = new Set(page.rows.filter((_, i) => !page.row_origins || page.row_origins[i] === page.read_at).map((row) => row.id));
      const rows = fresh.rows.filter((row) => !seen.has(row.id));
      if (rows.length) behind = dropBehind(cache, prefix!, days, { rows, incomplete: true });
    }
    if (page.outdated || page.pruned || page.row_origins) throw new Refusal("Refresh the calendar first.");
    return behind && check ? { ...page, behind: true } : page;
  }
  if (days) return { ...fresh, ...(dropBehind(cache, prefix!, days, fresh) && check ? { behind: true as const } : {}) };
  const before = last ?? saved;
  if (!check || !before || !differ(whole(before), whole(fresh))) return fresh;
  cache.forget(key);
  return { ...fresh, behind: true };
}

const whole = (read: Kept) => (Array.isArray(read) ? { rows: read } : read) as Page;

/** Whether two reads of the same days, or of the same list, differ. What a cut-short read leaves out says nothing. */
function differ(saved: Page, fresh: Page): boolean {
  const was = new Map(saved.rows.map((row) => [row.id, JSON.stringify(row)]));
  const is = new Map(fresh.rows.map((row) => [row.id, JSON.stringify(row)]));
  for (const [id, row] of is) if (was.has(id) ? was.get(id) !== row : !saved.incomplete) return true;
  return !fresh.incomplete && [...was.keys()].some((id) => !is.has(id));
}

/**
 * Finds the saved ranges that a fresh read of `days` shows are out of date, so no two views of a day keep disagreeing. The next
 * read of those asks the app again; until then what was saved still says what the window shows, except that events a whole read
 * no longer has are gone from it. The answer says whether there were any, and the window then loads its days again.
 */
function dropBehind(cache: PlanCache, prefix: string, days: { suffix: string; from: number; to: number }, fresh: Kept): boolean {
  let dropped = false;
  for (const [name, saved] of cache.entries<Kept>(prefix)) {
    const kept = daysOf(name);
    if (!kept) continue;
    const [start, end] = [Math.max(days.from, kept.from), Math.min(days.to, kept.to)];
    if (start >= end) continue;
    const shared = (read: Kept): Page => ({ ...whole(read), rows: within(whole(read).rows, start, end) });
    const here = new Set(shared(fresh).rows.map((row) => row.id));
    const gone = new Set(whole(fresh).incomplete ? [] : shared(saved).rows.filter((row) => !here.has(row.id)));
    const old = !Array.isArray(saved) && saved.outdated === true;
    if (old ? !gone.size : !differ(shared(saved), shared(fresh))) continue;
    const key = prefix + kept.suffix, rows = whole(saved).rows;
    if (gone.size && !kept.suffix.startsWith("today:")) {
      const checked = cache.saved<Kept>(checkOf(key));
      if (checked && !Array.isArray(checked) && !checked.outdated) {
        const times = savedRowTimes(saved, checked);
        if (times) cache.rewrite(checkOf(key), { ...checked, confirmed_at: times.filter((_, i) => !gone.has(rows[i])) });
      }
    }
    const origins = Array.isArray(saved) ? undefined : saved.row_origins;
    cache.rewrite(key, { ...whole(saved), rows: rows.filter((row) => !gone.has(row)),
      ...(origins ? { row_origins: origins.filter((_, i) => !gone.has(rows[i])) } : {}), outdated: true });
    dropped ||= !old;
  }
  return dropped;
}
