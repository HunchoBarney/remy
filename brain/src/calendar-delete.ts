import { createHash } from "node:crypto";
import type { EventPress } from "./calendar-store.ts";
import { type ActivityItem, activity, type Ask, CALENDAR_APPS, type Calendar, type CalEvent, Refusal, REMY_DELETE_EVENT } from "./calendar.ts";
import type { Execute } from "./feed.ts";

/** The delete he pressed: the event as he saw it, and the addresses of everyone his window showed on it. */
export interface PressedDelete { event: { id: string; calendar: string; title: string; start: number; end: number; all_day?: boolean }; seen: string[] }

const CHANGED = "That event has changed or gone since you saw it, so nothing was deleted. Check it, then try again.";

const people = (list: (string | undefined)[]) => createHash("sha256")
  .update(JSON.stringify(list.flatMap((one) => one?.toLowerCase() ?? []).sort())).digest("hex");

export function deleteReview(calendar: Calendar, ask: Ask, { event, seen }: PressedDelete, press?: EventPress) {
  const current = calendar.deleteCheck(ask.action, event, press);
  const digest = people(seen);
  const matches = (copy: Pick<CalEvent, "attendees"> & { incompleteGuests?: boolean }) =>
    !copy.incompleteGuests && people((copy.attendees ?? []).map(({ email }) => email)) === digest;
  return { current, matches, canDispatch: (read?: boolean) => current(undefined, read ? undefined : matches) };
}

/**
 * Deletes one of Remy's own events, or an Outlook one, on his press alone. Outlook tells an event's guests by itself, so
 * it is read again first and stays unless it is just as he saw it. Any other delete comes back as the question it was.
 */
export async function deletePressed(calendar: Calendar, ask: Ask, pressed: PressedDelete, run: Execute | undefined, timeZone: string, stopped: () => boolean, bound?: ReturnType<typeof deleteReview>): Promise<ActivityItem | Ask> {
  const { event } = pressed;
  const { afterYes: _, ...receipt } = ask.receipt;
  if (ask.action.tool === REMY_DELETE_EVENT) {
    calendar.deleteOwn(event.id);
    return activity(receipt);
  }
  if (!event.id.startsWith("outlook:") || !run) return ask;
  const review = bound ?? deleteReview(calendar, ask, pressed);
  if (!review.current()) throw new Refusal(CHANGED);
  const now = (await CALENDAR_APPS.outlook.events(run, event.calendar.slice("outlook:".length), event.start, Math.max(event.end, event.start + 1), timeZone)).find(({ id }) => id === event.id);
  if (!now || now.title !== event.title || now.start !== event.start || now.end !== event.end || Boolean(now.all_day) !== Boolean(event.all_day)
    || !review.matches(now)) {
    calendar.invalidate("outlook");
    throw new Refusal(CHANGED);
  }
  if (!review.current(now, bound ? undefined : review.matches)) throw new Refusal(CHANGED);
  if (stopped()) throw new Refusal("Stopped before deleting the event.");
  try { await run(ask.action.tool, ask.action.arguments); } finally { calendar.invalidate("outlook"); }
  console.log(JSON.stringify({ event: "calendar_write", app: "outlook", op: "delete" }));
  return activity(receipt);
}
