import { type ActivityItem, activity, type Ask, type CalEvent, CALENDAR_APPS, type Calendar, Refusal, REMY_DELETE_EVENT } from "./calendar.ts";
import { cachedCopies, liveCheck } from "./calendar-behind.ts";
import type { Execute } from "./feed.ts";

/** The delete he pressed: the event as he saw it, and the addresses of everyone his window showed on it. */
export interface PressedDelete { event: { id: string; calendar: string; title: string; start: number; end: number; all_day?: boolean }; seen: string[] }

const CHANGED = "That event has changed or gone since you saw it, so nothing was deleted. Check it, then try again.";

const people = (list: (string | undefined)[]) => JSON.stringify(list.flatMap((one) => one?.toLowerCase() ?? []).sort());

type PressCheck = (() => boolean) & { read?: (row: Omit<CalEvent, "calendar">) => void };

export function outlookPressCheck(calendar: Calendar, ask: Ask, { event, seen }: PressedDelete): PressCheck {
  const review = calendar.reviewed.get(ask.action);
  const prefix = "cal:outlook:events:", source = event.calendar.slice("outlook:".length);
  const { current, reread } = cachedCopies(calendar.cache, calendar.now, event.id, prefix, source, true);
  if (review?.until !== undefined) {
    const cached = current?.cached;
    if (!cached || (cached.guests && !seen.length) || (cached.attendees && people(cached.attendees.map(({ email }) => email)) !== people(seen))) return () => false;
    return review;
  }
  return reread ? liveCheck(calendar.cache, calendar.now, event.id, prefix, source, reread) : () => false;
}

/**
 * Deletes one of Remy's own events, or an Outlook one, on his press alone. Outlook tells an event's guests by itself, so
 * it is read again first and stays unless it is just as he saw it. Any other delete comes back as the question it was.
 */
export async function deletePressed(calendar: Calendar, ask: Ask, { event, seen }: PressedDelete, run: Execute | undefined, timeZone: string, stopped: () => boolean, check?: PressCheck): Promise<ActivityItem | Ask> {
  const { afterYes: _, ...receipt } = ask.receipt;
  if (ask.action.tool === REMY_DELETE_EVENT) {
    calendar.deleteOwn(event.id);
    return activity(receipt);
  }
  if (!event.id.startsWith("outlook:") || !run) return ask;
  const current = check ?? outlookPressCheck(calendar, ask, { event, seen });
  if (!current()) throw new Refusal(CHANGED);
  const now = (await CALENDAR_APPS.outlook.events(run, event.calendar.slice("outlook:".length), event.start, Math.max(event.end, event.start + 1), timeZone)).find(({ id }) => id === event.id);
  if (!current()) throw new Refusal(CHANGED);
  if (!now || now.title !== event.title || now.start !== event.start || now.end !== event.end || Boolean(now.all_day) !== Boolean(event.all_day)
    || people((now.attendees ?? []).map(({ email }) => email)) !== people(seen)) {
    calendar.invalidate("outlook");
    throw new Refusal(CHANGED);
  }
  current.read?.(now);
  if (!current()) throw new Refusal(CHANGED);
  if (stopped()) throw new Refusal("Stopped before deleting the event.");
  try { await run(ask.action.tool, ask.action.arguments); } finally { calendar.invalidate("outlook"); }
  console.log(JSON.stringify({ event: "calendar_write", app: "outlook", op: "delete" }));
  return activity(receipt);
}
