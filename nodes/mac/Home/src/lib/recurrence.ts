import { addDays, differenceInCalendarDays, format } from "date-fns";

import {
  fromDisplayEvent,
  fromDisplayRange,
  fromZonedDayTime,
  getEventTimeZone,
  getZonedDay,
  getZonedTimeOfDay,
  toDisplayEvent,
} from "@/lib/time-zones";
import type {
  CalendarEvent,
  DetailedCalendarEvent,
  EventHistoryChange,
  RecurrenceRule,
  SeriesDeleteOptions,
  SeriesEditOptions,
  SeriesEditResult,
  SeriesEditScope,
  SeriesOccurrence,
  VisibleRange,
} from "@/components/calendar-types";
import {
  DAY_MS,
  countOccurrencesBefore,
  getAdjacentOccurrenceDay,
  isOccurrenceDay,
  isRRule,
  isSameRecurrenceRule,
  moveRecurrenceRule,
  parseRecurrence,
  toDayNumber,
  walkOccurrenceDays,
} from "@/lib/recurrence-rule";

export {
  RECURRENCE_UNITS,
  RECURRENCE_END_DEFAULTS,
  normalizeRecurrenceRule,
  isSameRecurrenceRule,
  describeRecurrenceRule,
  formatRecurrenceRule,
  getRecurrencePresets,
  getDefaultRecurrenceEnd,
  formatRRule,
  isRRule,
  parseRecurrence,
  getAdjacentOccurrence,
  moveRecurrenceRule,
} from "@/lib/recurrence-rule";

/**
 * Most occurrences of one series `expandRecurringEvents` returns for one
 * range: a daily series over the event search's two years, with room to
 * spare
 */
export const MAX_OCCURRENCES_PER_RANGE = 1000;

/** An occurrence's id: its series' id, then its day (`launch-2026-06-20`) */
const OCCURRENCE_ID_PATTERN = /^(.+)-(\d{4})-(\d{2})-(\d{2})$/;

/** Event fields the series helpers read */
type SeriesEvent = CalendarEvent &
  Pick<
    DetailedCalendarEvent,
    | "calendarId"
    | "recurrenceRule"
    | "recurrence"
    | "timeZone"
    | "timezone"
    | "excludedDates"
    | "seriesId"
    | "originalStart"
  >;

/**
 * An event's repeat rule: its `recurrenceRule`, else its `recurrence` text
 * read as one. `null` when it doesn't repeat (or the text can't be read).
 */
export function getEventRecurrenceRule(
  event: SeriesEvent,
): RecurrenceRule | null {
  if (event.recurrenceRule) return event.recurrenceRule;
  if (!event.recurrence) return null;
  return parseRecurrence(
    event.recurrence,
    event.start,
    getEventTimeZone(event),
  );
}

/**
 * Id of a series' occurrence on `day` (a local midnight of a day in the
 * series' zone): the series event's id and the date, e.g.
 * "launch-2026-06-20". Generated occurrences, edited ones and the copies
 * ADR-004's arrows stored all carry it.
 */
export function getOccurrenceId(seriesId: string, day: Date): string {
  return `${seriesId}-${format(day, "yyyy-MM-dd")}`;
}

/**
 * The day a copy made by `createSeriesOccurrence` stands for, read from its
 * id, so a copy moved to another day still counts as that day's
 * occurrence. `null` for any other event.
 */
function getOccurrenceDayFromId(
  seriesId: string,
  eventId: string,
): Date | null {
  if (!eventId.startsWith(`${seriesId}-`)) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(
    eventId.slice(seriesId.length + 1),
  );
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** Whether two events repeat the same way, so they belong to one series */
function isSameSeries(a: SeriesEvent, b: SeriesEvent): boolean {
  if (a.title !== b.title || a.calendarId !== b.calendarId) return false;
  if (a.recurrenceRule && b.recurrenceRule) {
    const day = getZonedDay(a.start, getEventTimeZone(a));
    return isSameRecurrenceRule(a.recurrenceRule, b.recurrenceRule, day);
  }
  if (a.recurrenceRule || b.recurrenceRule) return false;
  return Boolean(a.recurrence) && a.recurrence === b.recurrence;
}

/** An occurrence that has its event */
function toOccurrence<TEvent extends SeriesEvent>(
  event: TEvent,
): SeriesOccurrence<TEvent> {
  return { id: event.id, start: event.start, event };
}

/**
 * The zone a series counts its days in: its `timeZone` when timed. An
 * all-day series counts the viewer's calendar days, since all-day dates
 * float, as `.ics` DATE values do.
 */
function getRuleTimeZone(event: SeriesEvent): string | undefined {
  return event.isAllDay ? undefined : getEventTimeZone(event);
}

/**
 * The rule the views expand: `recurrenceRule`, or `recurrence` when it is
 * an RRULE a rule can hold. Display text ("Every week on Thu") is only a
 * label: an app that sets it lays out the occurrences itself.
 */
function getExpandableRule(event: SeriesEvent): RecurrenceRule | null {
  if (event.recurrenceRule) return event.recurrenceRule;
  if (!event.recurrence || !isRRule(event.recurrence)) return null;
  return getEventRecurrenceRule(event);
}

/** Whether two events repeat the same way; two that don't repeat do */
function hasSameRecurrence(a: SeriesEvent, b: SeriesEvent): boolean {
  if (a.recurrenceRule && b.recurrenceRule) {
    const day = getZonedDay(a.start, getRuleTimeZone(a));
    return isSameRecurrenceRule(a.recurrenceRule, b.recurrenceRule, day);
  }
  if (a.recurrenceRule || b.recurrenceRule) return false;
  return (a.recurrence ?? "") === (b.recurrence ?? "");
}

/**
 * The series a copy stored by ADR-004's arrows belongs to: the event whose
 * id its own extends with a date (`launch-2026-06-20`), when both repeat
 * the same way. `null` for any other event.
 */
function getCopiedSeries<TEvent extends SeriesEvent>(
  byId: Map<string, TEvent>,
  event: TEvent,
): TEvent | null {
  if (event.seriesId) return null;
  const match = OCCURRENCE_ID_PATTERN.exec(event.id);
  const series = match ? byId.get(match[1]) : undefined;
  if (!series || series.seriesId || !getExpandableRule(series)) return null;
  return hasSameRecurrence(series, event) ? series : null;
}

/** Whether `event` is a series: it repeats and is no other series' occurrence */
function isSeriesEvent<TEvent extends SeriesEvent>(
  byId: Map<string, TEvent>,
  event: TEvent,
): boolean {
  if (event.seriesId || !getExpandableRule(event)) return false;
  return getCopiedSeries(byId, event) === null;
}

/**
 * The series `event` belongs to: the event its `seriesId` names, the series
 * an ADR-004 copy was made from, else `event` itself when it repeats.
 * `null` when it doesn't repeat or only carries display text.
 */
function getSeries<TEvent extends SeriesEvent>(
  byId: Map<string, TEvent>,
  event: TEvent,
): TEvent | null {
  if (event.seriesId) {
    const series = byId.get(event.seriesId);
    return series && isSeriesEvent(byId, series) ? series : null;
  }
  const copied = getCopiedSeries(byId, event);
  if (copied) return copied;
  return isSeriesEvent(byId, event) ? event : null;
}

/** The days `excludedDates` removes from a series, as day numbers in its zone */
function getExcludedDays(
  series: SeriesEvent,
  timeZone: string | undefined,
): Set<number> {
  return new Set(
    (series.excludedDates ?? []).map((date) =>
      toDayNumber(getZonedDay(date, timeZone)),
    ),
  );
}

/**
 * A series' occurrence on `day` (a local midnight of a day in its zone) as
 * the rule gives it: the start's clock time in its zone, the same length
 * (whole days when all-day), `seriesId` and `originalStart`. The series'
 * `excludedDates` stay on the series.
 */
function createOccurrence<TEvent extends SeriesEvent>(
  series: TEvent,
  day: Date,
  timeZone: string | undefined,
): TEvent {
  const start = fromZonedDayTime(
    day,
    getZonedTimeOfDay(series.start, timeZone),
    timeZone,
  );
  const end = series.isAllDay
    ? addDays(start, differenceInCalendarDays(series.end, series.start))
    : new Date(start.getTime() + series.end.getTime() - series.start.getTime());
  return {
    ...series,
    id: getOccurrenceId(series.id, day),
    start,
    end,
    seriesId: series.id,
    originalStart: start,
    excludedDates: undefined,
  };
}

/**
 * The day of its series `event` stands for: the series' first day for the
 * series' event, else its original start's day, the day in its id, or its
 * own day
 */
function getOccurrenceDay(
  series: SeriesEvent,
  event: SeriesEvent,
  timeZone: string | undefined,
): Date {
  if (event.id === series.id) return getZonedDay(series.start, timeZone);
  if (event.originalStart) return getZonedDay(event.originalStart, timeZone);
  return (
    getOccurrenceDayFromId(series.id, event.id) ??
    getZonedDay(event.start, timeZone)
  );
}

/**
 * A series' occurrence on `day`: the event stored for it (with that day's
 * occurrence id, or naming the series and that day through `seriesId` and
 * `originalStart`), the series' event on its first day, else the generated
 * one
 */
function getOccurrenceOnDay<TEvent extends SeriesEvent>(
  events: TEvent[],
  series: TEvent,
  day: Date,
  timeZone: string | undefined,
): TEvent {
  const dayNumber = toDayNumber(day);
  const id = getOccurrenceId(series.id, day);
  const stored = events.find(
    (other) =>
      other.id === id ||
      (other.seriesId === series.id &&
        other.originalStart !== undefined &&
        toDayNumber(getZonedDay(other.originalStart, timeZone)) === dayNumber),
  );
  if (stored) return stored;
  if (dayNumber === toDayNumber(getZonedDay(series.start, timeZone))) {
    return series;
  }
  return createOccurrence(series, day, timeZone);
}

/**
 * Days on a calendar drawn in `timeZone` as a range of stored events: wide
 * enough for both the instants those days span (timed events) and the
 * local midnights that name them (all-day events, which are dates)
 */
function toStoredRange(range: VisibleRange, timeZone: string): VisibleRange {
  const instants = fromDisplayRange(range, timeZone);
  return {
    start: instants.start < range.start ? instants.start : range.start,
    end: instants.end > range.end ? instants.end : range.end,
  };
}

/** Whether an event covers part of `range`; an all-day event covers its last day */
function overlapsRange(event: CalendarEvent, range: VisibleRange): boolean {
  if (event.start >= range.end) return false;
  const end = event.isAllDay ? addDays(event.end, 1) : event.end;
  if (end > range.start) return true;
  // An event with no length counts when it starts in the range
  return end.getTime() === event.start.getTime() && event.start >= range.start;
}

/**
 * The previous or next occurrence of `event`'s series, or `null` when it
 * doesn't repeat or that end of the series is reached.
 *
 * A repeating event (one `expandRecurringEvents` expands) is a series of
 * every occurrence its rule gives, counted from its start in its time zone;
 * `event` can be it, one of its generated occurrences, an edited one
 * (`seriesId`), or a copy ADR-004's arrows stored. Excluded dates are
 * skipped. The occurrence returned is the event stored for that date (an
 * edited occurrence, even moved to another day or renamed), the series'
 * event on its first day, else the one generated for it, so `event` is
 * always set. Occurrences compare by day, so one moved within its day keeps
 * its place.
 *
 * A series known only by display text (`recurrence: "Every week on Mon"`)
 * steps between the events with the same title, calendar and text.
 */
export function findSeriesOccurrence<TEvent extends SeriesEvent>(
  events: TEvent[],
  event: TEvent,
  direction: "previous" | "next",
): SeriesOccurrence<TEvent> | null {
  const byId = new Map(events.map((other) => [other.id, other]));
  const series = getSeries(byId, event);
  if (series) {
    const rule = getExpandableRule(series);
    if (!rule) return null;
    const timeZone = getRuleTimeZone(series);
    const firstDay = getZonedDay(series.start, timeZone);
    const excluded = getExcludedDays(series, timeZone);
    let day = getAdjacentOccurrenceDay(
      rule,
      firstDay,
      getOccurrenceDay(series, event, timeZone),
      direction,
    );
    while (day && excluded.has(toDayNumber(day))) {
      day = getAdjacentOccurrenceDay(rule, firstDay, day, direction);
    }
    if (!day) return null;
    return toOccurrence(getOccurrenceOnDay(events, series, day, timeZone));
  }

  if (!event.recurrence) return null;
  const textSeries = events
    .filter((other) => other.id === event.id || isSameSeries(other, event))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const index = textSeries.findIndex((other) => other.id === event.id);
  const neighbor = textSeries[direction === "next" ? index + 1 : index - 1];
  return neighbor ? toOccurrence(neighbor) : null;
}

/**
 * A stored copy of `event` for one of its series' occurrences: the
 * occurrence's id and start, with the event's duration. The provider no
 * longer stores copies (ADR-007); it is kept for apps that store their
 * occurrences themselves.
 */
export function createSeriesOccurrence<TEvent extends CalendarEvent>(
  event: TEvent,
  occurrence: Pick<SeriesOccurrence, "id" | "start">,
): TEvent {
  const duration = event.end.getTime() - event.start.getTime();
  return {
    ...event,
    id: occurrence.id,
    start: occurrence.start,
    end: new Date(occurrence.start.getTime() + duration),
  };
}

/** The occurrences of `series` that cover part of `range`, see `expandRecurringEvents` */
function getOccurrencesInRange<TEvent extends SeriesEvent>(
  series: TEvent,
  range: VisibleRange,
  storedIds: Set<string>,
): TEvent[] {
  const rule = getExpandableRule(series);
  if (!rule) return [];
  const timeZone = getRuleTimeZone(series);
  const firstDay = getZonedDay(series.start, timeZone);
  const firstDayNumber = toDayNumber(firstDay);
  const excluded = getExcludedDays(series, timeZone);
  // Days too early to reach the range: before it by more than the event
  // lasts, plus a day for the zone's offset
  const lengthDays = Math.ceil(
    (series.end.getTime() - series.start.getTime()) / DAY_MS,
  );
  const earliest = toDayNumber(range.start) - lengthDays - 1;

  const occurrences: TEvent[] = [];
  walkOccurrenceDays(rule, firstDay, (day) => {
    const dayNumber = toDayNumber(day);
    if (dayNumber < earliest) return true;
    const occurrence =
      dayNumber === firstDayNumber
        ? series
        : createOccurrence(series, day, timeZone);
    if (occurrence.start >= range.end) return false;
    if (excluded.has(dayNumber)) return true;
    if (storedIds.has(getOccurrenceId(series.id, day))) return true;
    if (!overlapsRange(occurrence, range)) return true;
    occurrences.push(occurrence);
    return occurrences.length < MAX_OCCURRENCES_PER_RANGE;
  });
  return occurrences;
}

/**
 * What to draw for the dates in `range` (end exclusive): each event that
 * doesn't repeat as it is, in range or not, and in place of each
 * repeating event its occurrences that cover part of the range, in date
 * order.
 *
 * A repeating event has a `recurrenceRule` (or an RRULE in `recurrence`)
 * and no `seriesId`. It stands for its first occurrence; the others are
 * generated, never stored: the event's fields, the start's clock time in
 * its `timeZone` on each day the rule gives (daylight saving changes don't
 * move it; an all-day series keeps whole days), the id
 * `<series id>-<yyyy-MM-dd>`, `seriesId` and `originalStart`. A day is left
 * out when `excludedDates` names it, when a stored event has that day's
 * occurrence id (an edited occurrence, or a copy ADR-004's arrows stored),
 * or when a stored event names the series and that day with `seriesId` and
 * `originalStart`. One series returns at most `MAX_OCCURRENCES_PER_RANGE`.
 *
 * `timeZone` is the calendar's (`useCalendarConfig().timeZone`): with it,
 * `events` and `range` read on that zone's clock, as `useCalendar()` hands
 * them out, and so do the events returned. Each series still repeats in
 * its own zone.
 */
export function expandRecurringEvents<TEvent extends SeriesEvent>(
  events: TEvent[],
  range: VisibleRange,
  timeZone?: string,
): TEvent[] {
  if (timeZone) {
    return expandRecurringEvents(
      events.map((event) => fromDisplayEvent(event, timeZone)),
      toStoredRange(range, timeZone),
    ).map((event) => toDisplayEvent(event, timeZone));
  }
  const byId = new Map(events.map((event) => [event.id, event]));
  // Occurrence ids that stored events stand for: their own ids, and the
  // day an edited occurrence names through `originalStart`
  const storedIds = new Set(byId.keys());
  for (const event of events) {
    const series = event.seriesId ? byId.get(event.seriesId) : undefined;
    if (!series || !event.originalStart) continue;
    const day = getZonedDay(event.originalStart, getRuleTimeZone(series));
    storedIds.add(getOccurrenceId(series.id, day));
  }

  const expanded: TEvent[] = [];
  for (const event of events) {
    if (!isSeriesEvent(byId, event)) {
      expanded.push(event);
      continue;
    }
    expanded.push(...getOccurrencesInRange(event, range, storedIds));
  }
  return expanded;
}

/**
 * The event with this id: a stored one, or the occurrence of a repeating
 * event it names (`<series id>-<yyyy-MM-dd>`), generated as the views draw
 * it. `null` when there is neither: an unknown id, or a day its series
 * skips, excludes or stores under another id. With the calendar's
 * `timeZone`, `events` and the event returned read on its clock.
 */
export function findEventOrOccurrence<TEvent extends SeriesEvent>(
  events: TEvent[],
  id: string,
  timeZone?: string,
): TEvent | null {
  if (timeZone) {
    const found = findEventOrOccurrence(
      events.map((event) => fromDisplayEvent(event, timeZone)),
      id,
    );
    return found && toDisplayEvent(found, timeZone);
  }
  const stored = events.find((event) => event.id === id);
  if (stored) return stored;
  const match = OCCURRENCE_ID_PATTERN.exec(id);
  if (!match) return null;
  const day = new Date(
    Number(match[2]),
    Number(match[3]) - 1,
    Number(match[4]),
  );
  // A day either side covers the series' zone offset
  const range = { start: addDays(day, -1), end: addDays(day, 2) };
  return (
    expandRecurringEvents(events, range).find((event) => event.id === id) ??
    null
  );
}

/**
 * The event to store for an edit of `previous` (a stored event, or an
 * occurrence `findEventOrOccurrence` generated), until edits ask "this
 * event or all events":
 *
 * - An occurrence changes alone and keeps `seriesId` and `originalStart`,
 *   so it replaces its date's generated occurrence. A new repeat rule
 *   takes it out of its series instead: it repeats on its own from its
 *   date, and its id still names that date, so the series doesn't draw it
 *   twice.
 * - The series' own event stands for the series, so every occurrence
 *   follows it. Moved to another day, it takes its rule along
 *   (`moveRecurrenceRule`).
 * - Any other event is stored as edited.
 */
export function applyRecurringEdit<TEvent extends SeriesEvent>(
  events: TEvent[],
  previous: TEvent,
  edited: TEvent,
): TEvent {
  const byId = new Map(events.map((event) => [event.id, event]));
  const series = getSeries(byId, previous);
  if (!series) return edited;

  if (series.id !== previous.id) {
    if (hasSameRecurrence(previous, edited)) return edited;
    return { ...edited, seriesId: undefined, originalStart: undefined };
  }

  // A rule changed in the details is the new rule, as set
  const rule = edited.recurrenceRule;
  if (!rule || rule !== previous.recurrenceRule) return edited;
  const moved = moveRecurrenceRule(
    rule,
    getZonedDay(previous.start, getRuleTimeZone(previous)),
    getZonedDay(edited.start, getRuleTimeZone(edited)),
  );
  if (moved === rule) return edited;
  return { ...edited, recurrenceRule: moved };
}

/**
 * Event fields a series change handles on its own (identity, timing, rule)
 * rather than copying them field by field
 */
const SERIES_OWN_FIELDS = new Set([
  "id",
  "start",
  "end",
  "isAllDay",
  "timeZone",
  "timezone",
  "recurrenceRule",
  "recurrence",
  "excludedDates",
  "seriesId",
  "originalStart",
]);

/** An event's fields by name, to compare and copy them one by one */
function getFieldRecord(event: CalendarEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

/** Whether two field values are equal: dates by time, the rest by their JSON */
function isSameFieldValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Whether two events hold the same value in every field */
function isSameFields(a: CalendarEvent, b: CalendarEvent): boolean {
  const left = getFieldRecord(a);
  const right = getFieldRecord(b);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => isSameFieldValue(left[key], right[key]));
}

/** Whether two events repeat by the same rule, or both don't repeat */
function isSameEventRule(a: SeriesEvent, b: SeriesEvent): boolean {
  const left = getExpandableRule(a);
  const right = getExpandableRule(b);
  if (!left || !right) return !left && !right && a.recurrence === b.recurrence;
  return isSameRecurrenceRule(
    left,
    right,
    getZonedDay(a.start, getRuleTimeZone(a)),
  );
}

/** The fields `after` changed from `before`, other than a series' own ones */
function getChangedFields<TEvent extends SeriesEvent>(
  before: TEvent,
  after: TEvent,
): Record<string, unknown> {
  const left = getFieldRecord(before);
  const right = getFieldRecord(after);
  const changed: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (SERIES_OWN_FIELDS.has(key)) continue;
    if (isSameFieldValue(left[key], right[key])) continue;
    changed[key] = right[key];
  }
  return changed;
}

/** `target` with each changed field copied on, where it still had the series' old value */
function copyChangedFields<TEvent extends SeriesEvent>(
  target: TEvent,
  oldSeries: TEvent,
  changed: Record<string, unknown>,
): TEvent {
  const own = getFieldRecord(target);
  const old = getFieldRecord(oldSeries);
  const result: Record<string, unknown> = { ...own };
  for (const [key, value] of Object.entries(changed)) {
    if (isSameFieldValue(own[key], old[key])) result[key] = value;
  }
  return result as unknown as TEvent;
}

/** The id the views draw a series' date on `day` under: the series' own on its first day */
function getDrawnId(seriesId: string, firstDay: Date, day: Date): string {
  if (toDayNumber(day) === toDayNumber(firstDay)) return seriesId;
  return getOccurrenceId(seriesId, day);
}

/**
 * The same changes with each `index` set to the event's place in `events`
 * as the changes before it leave the list: where a removed or changed
 * event is, and the end for an added one, as `applyEventChanges` and
 * `invertEventChanges` read them
 */
function withIndexes<TEvent extends CalendarEvent>(
  events: TEvent[],
  changes: EventHistoryChange<TEvent>[],
): EventHistoryChange<TEvent>[] {
  let list = events;
  return changes.map((change) => {
    const { before, after } = change;
    if (!before && after) {
      const index = list.length;
      list = [...list, after];
      return { before, after, index };
    }
    const id = before?.id ?? "";
    const index = list.findIndex((event) => event.id === id);
    list = after
      ? list.map((event) => (event.id === id ? after : event))
      : list.filter((event) => event.id !== id);
    return { before, after, index };
  });
}

/**
 * One set of changes, in the order they are reported: the removals, then
 * the changes, then the additions. Each `before` is the stored object
 */
function toChanges<TEvent extends CalendarEvent>(
  events: TEvent[],
  deleted: TEvent[],
  updated: { before: TEvent; after: TEvent }[],
  created: TEvent[],
): EventHistoryChange<TEvent>[] {
  return withIndexes(events, [
    ...deleted.map((before) => ({ before, after: null, index: 0 })),
    ...updated.map(({ before, after }) => ({ before, after, index: 0 })),
    ...created.map((after) => ({ before: null, after, index: 0 })),
  ]);
}

/** The stored event `event` is a date of, by id, from a map of the stored events */
function findStoredSeries<TEvent extends SeriesEvent>(
  byId: Map<string, TEvent>,
  event: TEvent,
): TEvent | null {
  const series = getSeries(byId, event);
  return series ? (byId.get(series.id) ?? null) : null;
}

/**
 * The stored series event `event` is a date of: the event its `seriesId`
 * names, the series an ADR-004 copy was made from, or for the series'
 * first date the series event itself. `null` for an event that doesn't
 * repeat.
 */
export function findEventSeries<TEvent extends DetailedCalendarEvent>(
  events: TEvent[],
  event: TEvent,
): TEvent | null {
  return findStoredSeries(
    new Map(events.map((other) => [other.id, other])),
    event,
  );
}

/** A series' stored dates other than its own event, in list order */
function getSeriesExceptions<TEvent extends SeriesEvent>(
  events: TEvent[],
  series: TEvent,
): TEvent[] {
  const byId = new Map(events.map((event) => [event.id, event]));
  return events.filter(
    (event) =>
      event.id !== series.id && findStoredSeries(byId, event) === series,
  );
}

/** Whether `event` stands for its series' first date */
function isFirstSeriesDate(series: SeriesEvent, event: SeriesEvent): boolean {
  const timeZone = getRuleTimeZone(series);
  return (
    toDayNumber(getOccurrenceDay(series, event, timeZone)) ===
    toDayNumber(getZonedDay(series.start, timeZone))
  );
}

/**
 * Which events a change to a date of a repeating series can apply to, in
 * order, as Notion Calendar offers them: "this", "following" and "all".
 * The first date leaves out "following", which would be "all", and a
 * change to the repeat rule leaves out "this". Empty when nothing changed
 * or `before` doesn't repeat.
 */
export function getSeriesEditScopes<TEvent extends DetailedCalendarEvent>(
  events: TEvent[],
  before: TEvent,
  after: TEvent,
): SeriesEditScope[] {
  const series = findEventSeries(events, before);
  if (!series) return [];
  const ruleChanged = !isSameEventRule(before, after);
  if (!ruleChanged) {
    const left = {
      ...before,
      recurrenceRule: undefined,
      recurrence: undefined,
    };
    const right = {
      ...after,
      recurrenceRule: undefined,
      recurrence: undefined,
    };
    if (isSameFields(left, right)) return [];
  }
  const scopes: SeriesEditScope[] = [];
  if (!ruleChanged) scopes.push("this");
  if (!isFirstSeriesDate(series, before)) scopes.push("following");
  scopes.push("all");
  return scopes;
}

/**
 * Which events deleting a date of a repeating series can remove: "this",
 * "following" (not on the series' first date) and "all". Empty for an
 * event that doesn't repeat.
 */
export function getSeriesDeleteScopes<TEvent extends DetailedCalendarEvent>(
  events: TEvent[],
  event: TEvent,
): SeriesEditScope[] {
  const series = findEventSeries(events, event);
  if (!series) return [];
  if (isFirstSeriesDate(series, event)) return ["this", "all"];
  return ["this", "following", "all"];
}

function getSeriesUpdate<TEvent extends DetailedCalendarEvent>(
  series: TEvent,
  before: TEvent,
  after: TEvent,
  day: Date,
  zone: string | undefined,
) {
  const ruleChanged = !isSameEventRule(before, after);
  const dayDelta =
    toDayNumber(getZonedDay(after.start, zone)) -
    toDayNumber(getZonedDay(before.start, zone));
  const timingChanged =
    before.start.getTime() !== after.start.getTime() ||
    before.end.getTime() !== after.end.getTime();
  const timeOfDay = getZonedTimeOfDay(after.start, zone);
  const duration = after.end.getTime() - after.start.getTime();
  const allDayDays = differenceInCalendarDays(after.end, after.start);
  const seriesDuration = series.end.getTime() - series.start.getTime();
  const isStructural =
    ruleChanged ||
    dayDelta !== 0 ||
    Boolean(before.isAllDay) !== Boolean(after.isAllDay) ||
    getRuleTimeZone(before) !== getRuleTimeZone(after);
  const changed = getChangedFields(before, after);

  // The rule the changed dates repeat by
  const seriesRule = getExpandableRule(series);
  const rule = ruleChanged
    ? getExpandableRule(after)
    : seriesRule && moveRecurrenceRule(seriesRule, day, addDays(day, dayDelta));
  const ruleFields: Pick<
    DetailedCalendarEvent,
    "recurrenceRule" | "recurrence"
  > =
    ruleChanged || dayDelta !== 0
      ? { recurrenceRule: rule ?? undefined, recurrence: undefined }
      : {
          recurrenceRule: series.recurrenceRule,
          recurrence: series.recurrence,
        };

  /** A date's start moved as the edited date moved: same day shift, new time */
  const moveStart = (date: Date): Date =>
    timingChanged
      ? fromZonedDayTime(
          addDays(getZonedDay(date, zone), dayDelta),
          timeOfDay,
          zone,
        )
      : date;
  /** The end of a date starting at `start`, with the edited date's length */
  const endFrom = (start: Date): Date => {
    if (after.isAllDay) return addDays(start, allDayDays);
    return new Date(
      start.getTime() + (timingChanged ? duration : seriesDuration),
    );
  };
  /** An excluded date or original start on its day, at the new time of day */
  const rebaseDate = (date: Date): Date =>
    timingChanged
      ? fromZonedDayTime(getZonedDay(date, zone), timeOfDay, zone)
      : date;
  /** A kept exception under `seriesId` and `id`, with the change applied */
  const rebaseException = (
    exception: TEvent,
    seriesId: string,
    id: string,
  ): TEvent => {
    const exceptionStart = exception.originalStart ?? exception.start;
    const nextOriginalStart = rebaseDate(exceptionStart);
    const rebased: TEvent = {
      ...copyChangedFields(exception, series, changed),
      id,
      seriesId,
      originalStart: nextOriginalStart,
    };
    if (exception.id === before.id) {
      return { ...rebased, start: after.start, end: after.end };
    }
    const keptSeriesTiming =
      exception.start.getTime() === exceptionStart.getTime() &&
      exception.end.getTime() - exception.start.getTime() === seriesDuration;
    if (!keptSeriesTiming) return rebased;
    return {
      ...rebased,
      start: nextOriginalStart,
      end: new Date(nextOriginalStart.getTime() + duration),
    };
  };
  const fields = {
    ...changed,
    isAllDay: after.isAllDay,
    timeZone: after.timeZone,
    timezone: after.timezone,
  };
  return {
    fields,
    ruleFields,
    seriesRule,
    rule,
    ruleChanged,
    dayDelta,
    isStructural,
    moveStart,
    endFrom,
    rebaseDate,
    rebaseException,
  };
}

function endSeriesBefore<TEvent extends DetailedCalendarEvent>(
  series: TEvent,
  oldRule: RecurrenceRule,
  day: Date,
  isFromDay: (date: Date) => boolean,
): TEvent {
  const keptExcluded = (series.excludedDates ?? []).filter(
    (date) => !isFromDay(date),
  );
  return {
    ...series,
    recurrenceRule: {
      ...oldRule,
      end: { type: "on", date: addDays(day, -1) },
    },
    recurrence: undefined,
    excludedDates: keptExcluded.length > 0 ? keptExcluded : undefined,
  };
}

function saveSingleEvent<TEvent extends DetailedCalendarEvent>(
  events: TEvent[],
  stored: TEvent | undefined,
  after: TEvent,
): SeriesEditResult<TEvent> {
  return {
    changes: stored
      ? toChanges(events, [], [{ before: stored, after }], [])
      : toChanges(events, [], [], [after]),
    occurrenceId: after.id,
  };
}

/**
 * The changes an edit of one date of a repeating series makes, for the
 * option picked: "this" stores the date as an exception, "following" ends
 * the series the day before and starts a new one with the change, and
 * "all" changes the series (and the exceptions that kept its values).
 * Moving dates to another day, or changing the rule, all-day or zone,
 * drops the affected exceptions and excluded dates. Days are counted in
 * the series' zone. The changes come in report order: removals, changes,
 * additions.
 */
export function getSeriesEditChanges<TEvent extends DetailedCalendarEvent>({
  events,
  before,
  after,
  scope,
  newSeriesId,
}: SeriesEditOptions<TEvent>): SeriesEditResult<TEvent> {
  const series = findEventSeries(events, before);
  if (!series) {
    const stored = events.find((event) => event.id === after.id);
    return saveSingleEvent(events, stored, after);
  }

  const zone = getRuleTimeZone(series);
  const day = getOccurrenceDay(series, before, zone);
  const firstDay = getZonedDay(series.start, zone);
  const isFirst = toDayNumber(day) === toDayNumber(firstDay);
  const originalStart = isFirst
    ? series.start
    : (before.originalStart ??
      fromZonedDayTime(day, getZonedTimeOfDay(series.start, zone), zone));
  const exceptions = getSeriesExceptions(events, series);
  const stored = exceptions.find((event) => event.id === before.id);

  if (scope === "this") {
    const exception: TEvent = {
      ...after,
      id: stored?.id ?? getOccurrenceId(series.id, day),
      seriesId: series.id,
      originalStart,
      excludedDates: undefined,
    };
    return saveSingleEvent(events, stored, exception);
  }

  // "This and following" from the first date is every date
  const isAll = scope === "all" || isFirst;

  const update = getSeriesUpdate(series, before, after, day, zone);
  const { rule, dayDelta, isStructural, moveStart, endFrom, rebaseDate, rebaseException } = update;

  if (isAll) {
    const start = moveStart(series.start);
    const nextSeries: TEvent = {
      ...series,
      ...update.fields,
      ...update.ruleFields,
      start,
      end: endFrom(start),
      excludedDates: isStructural
        ? undefined
        : series.excludedDates?.map(rebaseDate),
    };
    const updated = [{ before: series, after: nextSeries }];
    const deleted: TEvent[] = [];
    for (const exception of exceptions) {
      if (isStructural) {
        deleted.push(exception);
        continue;
      }
      const rebased = rebaseException(
        exception,
        exception.seriesId ?? series.id,
        exception.id,
      );
      if (!isSameFields(rebased, exception)) {
        updated.push({ before: exception, after: rebased });
      }
    }
    let occurrenceId: string | null = null;
    if (!rule) {
      occurrenceId = isFirst ? series.id : null;
    } else {
      const newDay = addDays(day, dayDelta);
      const newFirstDay = addDays(firstDay, dayDelta);
      if (isOccurrenceDay(rule, newFirstDay, newDay)) {
        occurrenceId = getDrawnId(series.id, newFirstDay, newDay);
      }
    }
    return {
      changes: toChanges(events, deleted, updated, []),
      occurrenceId,
    };
  }

  // This and following: the old series ends the day before
  const dayNumber = toDayNumber(day);
  const isFromDay = (date: Date) =>
    toDayNumber(getZonedDay(date, zone)) >= dayNumber;
  const oldRule = update.seriesRule ?? { frequency: "daily" as const };
  const endedSeries = endSeriesBefore(series, oldRule, day, isFromDay);

  let nextRule = rule;
  if (!update.ruleChanged && rule && oldRule.end?.type === "after") {
    nextRule = {
      ...rule,
      end: {
        type: "after",
        count:
          oldRule.end.count - countOccurrencesBefore(oldRule, firstDay, day),
      },
    };
  }
  const newStart = moveStart(originalStart);
  const newExcluded = isStructural
    ? undefined
    : (series.excludedDates ?? []).filter(isFromDay).map(rebaseDate);
  const newSeries: TEvent = {
    ...series,
    ...update.fields,
    id: newSeriesId,
    seriesId: undefined,
    originalStart: undefined,
    start: newStart,
    end: endFrom(newStart),
    recurrenceRule: nextRule ?? undefined,
    recurrence: undefined,
    excludedDates:
      newExcluded && newExcluded.length > 0 ? newExcluded : undefined,
  };

  const following = exceptions.filter((exception) =>
    isFromDay(exception.originalStart ?? exception.start),
  );
  const moved = isStructural
    ? []
    : following.map((exception) =>
        rebaseException(
          exception,
          newSeriesId,
          getOccurrenceId(
            newSeriesId,
            getZonedDay(exception.originalStart ?? exception.start, zone),
          ),
        ),
      );
  return {
    changes: toChanges(
      events,
      following,
      [{ before: series, after: endedSeries }],
      [newSeries, ...moved],
    ),
    occurrenceId: newSeriesId,
  };
}

/**
 * The changes deleting a date of a repeating series makes, for the option
 * picked: "this" adds its start to the series' `excludedDates` (and deletes
 * its stored exception), "following" ends the series the day before and
 * deletes the later exceptions, and "all" deletes the exceptions, then the
 * series. An event that doesn't repeat is deleted as it is.
 */
export function getSeriesDeleteChanges<TEvent extends DetailedCalendarEvent>({
  events,
  event,
  scope,
}: SeriesDeleteOptions<TEvent>): EventHistoryChange<TEvent>[] {
  const series = findEventSeries(events, event);
  if (!series) {
    const stored = events.find((other) => other.id === event.id);
    return stored ? toChanges(events, [stored], [], []) : [];
  }
  const exceptions = getSeriesExceptions(events, series);
  const zone = getRuleTimeZone(series);
  const day = getOccurrenceDay(series, event, zone);
  const isFirst =
    toDayNumber(day) === toDayNumber(getZonedDay(series.start, zone));

  if (scope === "all" || (scope === "following" && isFirst)) {
    return toChanges(events, [...exceptions, series], [], []);
  }

  const dayNumber = toDayNumber(day);
  if (scope === "this") {
    const originalStart = isFirst
      ? series.start
      : (event.originalStart ??
        fromZonedDayTime(day, getZonedTimeOfDay(series.start, zone), zone));
    const isExcluded = (series.excludedDates ?? []).some(
      (date) => toDayNumber(getZonedDay(date, zone)) === dayNumber,
    );
    const excluded: TEvent = isExcluded
      ? series
      : {
          ...series,
          excludedDates: [...(series.excludedDates ?? []), originalStart],
        };
    const stored = exceptions.find((other) => other.id === event.id);
    return toChanges(
      events,
      stored ? [stored] : [],
      isExcluded ? [] : [{ before: series, after: excluded }],
      [],
    );
  }

  // This and following
  const isFromDay = (date: Date) =>
    toDayNumber(getZonedDay(date, zone)) >= dayNumber;
  const oldRule = getExpandableRule(series) ?? { frequency: "daily" as const };
  const endedSeries = endSeriesBefore(series, oldRule, day, isFromDay);
  const following = exceptions.filter((exception) =>
    isFromDay(exception.originalStart ?? exception.start),
  );
  return toChanges(
    events,
    following,
    [{ before: series, after: endedSeries }],
    [],
  );
}

/**
 * What deleting one date of a repeating series changes: `event` is an
 * occurrence of a series (generated, edited and stored, or a copy ADR-004's
 * arrows stored) and `removed` is the stored event that goes (`event`
 * itself when it is stored, else `null`). `series` is the series' event as
 * stored and `excluded` the same event with the date added to its
 * `excludedDates`, so the date is no longer drawn. `null` when `event` is
 * the series' own event or doesn't belong to a series: deleting those
 * removes the event.
 */
export function getOccurrenceRemoval<TEvent extends SeriesEvent>(
  events: TEvent[],
  event: TEvent,
): { series: TEvent; excluded: TEvent; removed: TEvent | null } | null {
  const byId = new Map(events.map((other) => [other.id, other]));
  const series = getSeries(byId, event);
  if (!series || series.id === event.id) return null;
  const stored = byId.get(event.id) ?? null;
  const timeZone = getRuleTimeZone(series);
  const day = getOccurrenceDay(series, event, timeZone);
  const date =
    event.originalStart ??
    fromZonedDayTime(day, getZonedTimeOfDay(series.start, timeZone), timeZone);
  const dayNumber = toDayNumber(day);
  const isExcluded = getExcludedDays(series, timeZone).has(dayNumber);
  const excluded = isExcluded
    ? series
    : { ...series, excludedDates: [...(series.excludedDates ?? []), date] };
  return { series, excluded, removed: stored };
}

/**
 * A copy of `event` under a new id that is a single event: no occurrence
 * of any series and no series of its own. It drops `seriesId`,
 * `originalStart`, `recurrenceRule`, `recurrence` and `excludedDates`, so
 * duplicating or pasting one date of a repeating event adds one event on
 * that date. An event that doesn't repeat is copied as it is.
 */
export function createStandaloneCopy<TEvent extends SeriesEvent>(
  event: TEvent,
  id: string,
): TEvent {
  const copy: TEvent = { ...event, id };
  delete copy.seriesId;
  delete copy.originalStart;
  delete copy.recurrenceRule;
  delete copy.recurrence;
  delete copy.excludedDates;
  return copy;
}
