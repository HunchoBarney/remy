import { createHash } from "node:crypto";
import { type PlanCache, Refusal } from "./plan-cache.ts";
import type { Attendee, CalEvent, InviteAnswer } from "./calendar.ts";
import type { Feed, Kept as Invite } from "./feed.ts";

type Page = { rows: { id: string; start?: number; end?: number }[]; incomplete?: boolean };
/** A read as the cache keeps it; ones from before it was timed are only their rows. `outdated`: a later one showed something else, so the next asks the app again. */
type Kept<T = unknown> = T[] | Timed<T>;
type Timed<T> = { rows: T[]; incomplete?: boolean; checked_at?: number; started_at?: number; oldest_at?: number; rows_at?: number; carried_at?: number[]; matched_at?: number[]; moved?: number[]; pruned?: true; outdated?: true };
/** `true` asks the app again. "just_read" may take the days, or the list, from a read of a moment ago, and "days" only the list. */
export type Check = boolean | "just_read" | "days";
const JUST_READ_MS = 30_000;

const inviteTitles = new WeakMap<InviteAnswer, string>();
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function rememberTitle(answer: InviteAnswer | undefined, title: string, feedTitle: string) {
  if (answer) inviteTitles.set(answer, digest(JSON.stringify([title, feedTitle])));
  return answer;
}

function evidence(row: object) {
  const { answer } = row as Partial<CalEvent>;
  return JSON.stringify([row, answer && inviteTitles.get(answer)]);
}

const fingerprint = (source: string, event: Omit<CalEvent, "calendar">) => digest(JSON.stringify([source, evidence(event)]));

const inviteStamp = (item: Invite) => digest(JSON.stringify([item.id, item.kind, item.title, item.due_at, item.end_at,
  !!item.all_day, item.series, item.from?.id ?? item.from?.name, item.ref?.calendar, item.ref?.event]));

export function feedCheck(feed: Feed, shown: Invite) {
  const id = shown.id, expected = inviteStamp(shown);
  let valid = true;
  return () => {
    if (!valid) return false;
    const latest = feed.item(id, true);
    valid = !!latest && inviteStamp(latest) === expected;
    return valid;
  };
}

const MAX_ATTENDEES = 50;

/** An event's guest list, at most MAX_ATTENDEES besides him and its organizer, or nothing when it has none. */
export function guestList(all: Attendee[], outlook = false) {
  if (!all.length) return {};
  const attendees = all.filter((one, n) => n < MAX_ATTENDEES || one.you || one.organizer);
  const incomplete = outlook && (attendees.length < all.length || attendees.some((one) => !one.email));
  return { attendees, ...(incomplete ? { guests_incomplete: true as const } : {}) };
}

export function noGuests(cache: PlanCache, now: () => number, id: string, calendar: string) {
  return () => !cachedCopies(cache, now, id, "cal:outlook:events:", calendar).copies.some((copy) => copy.guests);
}

export function inviteCheck(cache: PlanCache, now: () => number, id: string, shown: Invite | undefined, midnight: (day: string) => number) {
  const [app, account] = id.split(":");
  const prefix = app === "googlecalendar" ? `cal:googlecalendar:${account}:events:` : `cal:${app}:events:`;
  const { current } = cachedCopies(cache, now, id, prefix);
  if (!current || (shown && !matchesInvite(current.cached, shown, midnight))) return;
  return current.check;
}

export function matchesInvite(event: Omit<CalEvent, "calendar">, shown: Invite, midnight: (day: string) => number) {
  const at = (ms: number) => shown.all_day ? midnight(new Date(ms).toISOString().slice(0, 10)) : ms;
  const title = event.answer && inviteTitles.get(event.answer);
  return event.answer?.status === "pending" && event.answer.series === shown.series
    && shown.title !== undefined && digest(JSON.stringify([event.title, shown.title])) === title
    && !!event.all_day === !!shown.all_day && shown.due_at !== undefined && event.start === at(shown.due_at)
    && (shown.end_at === undefined || event.end === at(shown.end_at));
}

export function matchedCopy(cache: PlanCache, id: string, prefix: string): boolean {
  return cache.entries<Kept<CalEvent>>(prefix).some(([key, page]) => {
    if (Array.isArray(page) || !page.outdated) return false;
    const check = cache.saved<Timed<CalEvent>>(checkOf(key));
    const matches = check?.matched_at;
    return !!matches && !check?.outdated && matches.length === page.rows.length && page.rows.some((row, i) => row.id === id && !!matches[i]);
  });
}

export function cachedCopies(cache: PlanCache, now: () => number, id: string, prefix: string, calendar?: string, liveDelete = false) {
  const atRead = now();
  const copies: CalEvent[] = [];
  let best: { cached: CalEvent; calendar: string; until: number } | undefined;
  let conflict = false, reread: string | undefined = "cold";
  for (const [key, page] of cache.entries<Kept<CalEvent>>(prefix)) {
    const source = key.slice(prefix.length).split(":").slice(0, -2).join(":");
    if (calendar !== undefined && source !== calendar) continue;
    const rows = Array.isArray(page) ? page : page.rows;
    for (const [index, cached] of rows.entries()) {
      if (cached.id !== id) continue;
      copies.push(cached);
      if (Array.isArray(page) || page.checked_at === undefined || page.checked_at > atRead) {
        reread = undefined;
        continue;
      }
      const direct = page.carried_at && index < rows.length - page.carried_at.length;
      const started = page.started_at ?? page.checked_at;
      const at = direct ? started : Math.min(started, page.oldest_at ?? Infinity, page.rows_at ?? Infinity);
      const until = at + cache.keeps;
      if ((page.outdated && until > atRead) || (liveDelete && until <= atRead)) {
        const key = fingerprint(source, cached);
        reread = reread === "cold" || reread === key ? key : undefined;
      } else reread = undefined;
      if (page.outdated || !(until > atRead)) continue;
      if (best && (source !== best.calendar || evidence(cached) !== evidence(best.cached))) conflict = true;
      if (!best || best.until < until) best = { cached, calendar: source, until };
    }
  }
  if (!best || conflict) return { copies: liveDelete && reread !== undefined ? [] : copies, current: undefined, reread };
  const check = reviewCheck(cache, now, id, prefix, calendar, fingerprint(best.calendar, best.cached), best.until);
  return { copies, current: { ...best, check }, reread: undefined };
}

export function liveCheck(cache: PlanCache, now: () => number, id: string, prefix: string, calendar: string, reread: string, source = cache.providerCurrent(prefix)) {
  let expected: string | undefined, matched: (() => boolean) | undefined;
  const check = () => {
    if (!source() || matched?.() === false) return false;
    const next = cachedCopies(cache, now, id, prefix, calendar, prefix === "cal:outlook:events:");
    if (!next.current) return next.reread === reread;
    if (expected && fingerprint(calendar, next.current.cached) !== expected) return false;
    if (!next.current.cached.guests && next.copies.some((copy) => copy.guests)) return false;
    matched ??= next.current.check;
    return true;
  };
  return Object.assign(check, { read(row: Omit<CalEvent, "calendar">) { expected = fingerprint(calendar, row); } });
}

function reviewCheck(cache: PlanCache, now: () => number, id: string, prefix: string, calendar: string | undefined,
  expected: string, until: number) {
  const current = cache.providerCurrent(prefix);
  let valid = true;
  const check = (): boolean => {
    if (!valid || !current() || now() >= until) return false;
    const next = cachedCopies(cache, now, id, prefix, calendar).current;
    valid = now() < until && !!next && fingerprint(next.calendar, next.cached) === expected;
    return valid;
  };
  return Object.assign(check, { until });
}

/** Where a check of a range or of the list is kept, next to what the window was shown, which later saves are compared with. */
const checkOf = (key: string) => key.endsWith(":calendars") ? `${key}:today` : key.replace(/(\d+):(\d+)$/, "today:$1-$2");
const daysOf = (key: string) => {
  const [suffix, , from, to] = /(today:)?(\d+)[:-](\d+)$/.exec(key) ?? [];
  return suffix ? { suffix, from: Number(from), to: Number(to) } : undefined;
};
const timeOf = (page: Kept | undefined) => (page && !Array.isArray(page) && page.checked_at) || 0;
const oldestOf = (page: Kept) => !Array.isArray(page) && page.oldest_at !== undefined ? page.oldest_at : timeOf(page);
const within = <T>(rows: T[], from: number, to: number) => (rows as (T & { start: number; end: number })[]).filter((row) => row.end > from && row.start < to);

/** A cut-short read with what the read before it had. */
const together = <T extends { id: string }>(saved: Kept<T>, cut: Timed<T>): Timed<T> => {
  const before = Array.isArray(saved) ? saved : saved.rows;
  const newer = new Map(cut.rows.map((row) => [row.id, row]));
  const both = before.map((row) => newer.get(row.id) ?? row), had = new Set(before.map((row) => row.id));
  const rows = [...both, ...cut.rows.filter((row) => !had.has(row.id))];
  let { rows_at, oldest_at } = cut;
  before.forEach((row, index) => {
    if (newer.has(row.id)) return;
    const matched = cut.matched_at?.length === before.length && cut.matched_at[index];
    rows_at = Math.min(rows_at ?? timeOf(cut), matched || timeOf(saved));
    oldest_at = Math.min(oldest_at ?? oldestOf(cut), oldestOf(saved));
  });
  return rows_at === undefined ? { ...cut, rows } : { ...cut, rows, rows_at, oldest_at };
};

function keepChecked<T extends { id: string }>(cache: PlanCache, key: string, cut: Timed<T>) {
  const saved = cache.saved<Kept<T>>(key);
  if (!saved || Array.isArray(saved) || timeOf(cut) - timeOf(saved) >= cache.keeps) return cut;
  const checked = cache.saved<Kept<T>>(checkOf(key));
  if (!checked || Array.isArray(checked) || checked.outdated || checked.pruned || timeOf(checked) < timeOf(saved)) return cut;
  const missed = new Map(saved.rows.map((row, index) => [row.id, index]));
  const present = new Set(cut.rows.map((row) => row.id));
  for (const id of present) missed.delete(id);
  const matched_at = saved.rows.map((row, index) =>
    missed.has(row.id) && checked.matched_at?.length === saved.rows.length ? checked.matched_at[index] : 0);
  const keep: T[] = [], carried_at: number[] = [];
  const start = checked.rows.length - (checked.carried_at?.length ?? 0);
  const readAt = checked.carried_at ? timeOf(checked) : checked.rows_at ?? timeOf(checked);
  checked.rows.forEach((row, index) => {
    const slot = missed.get(row.id);
    if (slot === undefined && (present.has(row.id) || (index < start && !checked.moved?.includes(index)))) return;
    const at = checked.carried_at?.[index - start] ?? readAt;
    if (slot !== undefined && evidence(row) === evidence(saved.rows[slot])) matched_at[slot] = at;
    else if (saved.outdated) {
      keep.push(row);
      carried_at.push(at);
    }
  });
  if (matched_at.some(Boolean)) cut = { ...cut, matched_at };
  return keep.length ? { ...cut, rows: [...cut.rows, ...keep], carried_at, oldest_at: Math.min(oldestOf(saved), oldestOf(cut), oldestOf(checked)), rows_at: Math.min(...carried_at) } : cut;
}

/** Reads one range or the list, `key`, from what was saved or from the app. A read of the app marks the other saved ranges it proves out of date. */
export async function readPage<T extends { id: string }>(cache: PlanCache, now: () => number, key: string, read: (partial: () => void) => Promise<T[]>,
  { check, retry, onSaved, current = cache.guard() }: { check: Check; retry: boolean; onSaved?: (started_at: number) => void; current?: () => void }): Promise<Timed<T> & { behind?: true }> {
  const saved = cache.saved<Kept<T>>(key), checked = cache.saved<Kept<T>>(checkOf(key));
  const old = saved && !Array.isArray(saved) && saved.outdated;
  const newer = checked && (old ? timeOf(checked) >= timeOf(saved) : timeOf(checked) > timeOf(saved)) ? checked as Timed<T> : undefined;
  // One cut short adds to what was saved and takes nothing away; with nothing saved, the app is asked again
  const last = !newer?.incomplete ? newer : saved && now() - timeOf(saved) < cache.keeps ? together(saved, newer) : undefined;
  const days = daysOf(key), prefix = days && key.slice(0, -days.suffix.length);
  if (check === "just_read") {
    const recent = (page?: Kept<T>) => page && !Array.isArray(page) && !page.outdated && !page.incomplete && now() - timeOf(page) < JUST_READ_MS;
    const wide = days ? cache.entries<Kept<T>>(prefix!).find(([name, page]) => {
      const kept = daysOf(name);
      return kept && kept.from <= days.from && kept.to >= days.to && recent(page);
    })?.[1] : last ?? saved;
    if (recent(wide)) {
      const page = wide as Timed<T>;
      return days ? { ...page, rows: within(page.rows, days.from, days.to) } : { rows: page.rows, checked_at: timeOf(page) };
    }
  }
  const again = (page: Kept<T>) => !Array.isArray(page) && (page.outdated === true || page.pruned === true || (retry && page.incomplete === true));
  if (!check && last && !again(last) && now() - oldestOf(last) < cache.keeps) return last;
  let fresh: Timed<T> | undefined;
  let savedHere = false, behind = false;
  const page = await cache.read<Kept<T>>(check ? checkOf(key) : key, async (observed) => {
    let incomplete = false;
    const started_at = now();
    const rows = await read(() => { incomplete = true; });
    const checked_at = now();
    if (days && checked_at - started_at >= cache.keeps) throw new Refusal("Calendar reads expired. Refresh and try again.");
    if (days) observed(rows);
    current();
    fresh = { rows, incomplete, checked_at, ...(days ? { started_at, oldest_at: started_at } : {}) };
    return days && check && incomplete ? keepChecked(cache, key, fresh) : fresh;
  }, check ? 0 : cache.keeps, () => {
    savedHere = true;
    onSaved?.(fresh!.started_at ?? timeOf(fresh));
    if (days) behind = dropBehind(cache, prefix!, days, fresh!) && Boolean(check);
  }, check ? undefined : (kept) => last !== undefined || again(kept));
  current();
  if (days && fresh && now() - oldestOf(fresh) >= cache.keeps) throw new Refusal("Calendar reads expired. Refresh and try again.");
  if (!fresh || !savedHere) return Array.isArray(page) ? { rows: page } : page;
  if (days) return behind ? { ...fresh, behind: true } : fresh;
  const before = last ?? saved;
  if (!check || !before || !differ(whole(before), whole(fresh))) return fresh;
  cache.forget(key);
  return { ...fresh, behind: true };
}

const whole = (read: Kept) => (Array.isArray(read) ? { rows: read } : read) as Page;

/** Whether two reads of the same days, or of the same list, differ. What a cut-short read leaves out says nothing. */
function differ(saved: Page, fresh: Page): boolean {
  const was = new Map(saved.rows.map((row) => [row.id, evidence(row)]));
  const is = new Map(fresh.rows.map((row) => [row.id, evidence(row)]));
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
  const pruned = new Map<string, { removed: boolean[]; ids: Set<string> }>();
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
    const page = whole(saved);
    const key = prefix + kept.suffix;
    const next: Timed<Page["rows"][number]> = { ...page, rows: page.rows.filter((row) => !gone.has(row)), outdated: true };
    if (gone.size && !kept.suffix.startsWith("today:")) {
      pruned.set(checkOf(key), { removed: page.rows.map((row) => gone.has(row)), ids: new Set([...gone].map((row) => row.id)) });
    }
    if (gone.size && next.carried_at) {
      const start = page.rows.length - next.carried_at.length;
      next.carried_at = next.carried_at.filter((_, index) => !gone.has(page.rows[start + index]));
    }
    cache.rewrite(key, next);
    dropped ||= !old;
  }
  for (const [key, { removed, ids }] of pruned) {
    const checked = cache.saved<Kept<{ id: string }>>(key);
    if (!checked || Array.isArray(checked) || checked.outdated) continue;
    const matched_at = checked.matched_at?.length === removed.length ? checked.matched_at.filter((_, index) => !removed[index]) : undefined;
    const moved = checked.rows.flatMap((row, index) => ids.has(row.id) || checked.moved?.includes(index) ? [index] : []);
    if (checked.matched_at || moved.length) cache.rewrite(key, { ...checked, matched_at, moved: moved.length ? moved : undefined });
  }
  return dropped;
}
