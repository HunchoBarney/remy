import {
  addDays,
  addYears,
  getYear,
  isSameMonth,
  isSameYear,
  startOfDay,
  startOfMonth,
} from "date-fns";
import {
  AGENDA_DAYS,
  addShownDays,
  getFirstShownDay,
  getMostShownMonth,
  getPeriodStart,
  getVisibleDays,
  getWeekViewStepDays,
  stepsByDay,
} from "@/lib/event-utils";
import { applyEventChanges } from "@/lib/event-history";
import {
  getEventRemovalChanges,
  getGroupMoveTimes,
  mergeEventChanges,
} from "@/lib/event-selection";
import { addMeetingParticipants, findContact } from "@/lib/people";
import { applyRecurringEdit, findEventOrOccurrence } from "@/lib/recurrence";
import {
  fromDisplayEvent,
  isKnownTimeZone,
  toDisplayEvent,
  toZonedWallClock,
} from "@/lib/time-zones";
import type {
  CalendarConfig,
  CalendarEvent,
  DetailedCalendarEvent,
  EventContact,
  EventHistoryChange,
  NewEventRange,
  SeriesEditScope,
  SeriesOccurrence,
  ViewType,
  WeekStartsOn,
} from "../calendar-types";
import {
  DEFAULT_NEW_EVENT_TITLE,
  type AdoptedViewDateOptions,
  type HeaderDates,
  type LeftForMonth,
} from "./types";

/** Whether a press with Shift, Cmd, or Ctrl outside a Mac, adds to the selection */
export function isSelectionModifierPress(e: PointerEvent): boolean {
  if (e.shiftKey || e.metaKey) return true;
  return e.ctrlKey && !/Mac|iPhone|iPad/.test(navigator.userAgent);
}

/** Default `createEvent`: an untitled event covering the range */
export function createDefaultEvent(range: NewEventRange): CalendarEvent {
  return {
    id: crypto.randomUUID(),
    title: DEFAULT_NEW_EVENT_TITLE,
    start: range.start,
    end: range.end,
    ...(range.isAllDay ? { isAllDay: true } : null),
  };
}

/** Whether two values of an event field are the same (dates by their time) */
export function isSameFieldValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (typeof a === "string" && typeof b === "string") {
    return a.trim() === b.trim();
  }
  return Object.is(a, b);
}

/** Whether a draft was edited since it was drawn */
export function isEventDraftEdited(
  draft: CalendarEvent,
  base: CalendarEvent,
): boolean {
  const draftFields: Record<string, unknown> = { ...draft };
  const baseFields: Record<string, unknown> = { ...base };
  const keys = new Set([
    ...Object.keys(draftFields),
    ...Object.keys(baseFields),
  ]);
  for (const key of keys) {
    if (!isSameFieldValue(draftFields[key], baseFields[key])) return true;
  }
  return false;
}

/** Invites the "Meet with..." people onto a newly built event or draft */
export function withMeetingParticipants(
  event: CalendarEvent,
  meetWith: string[],
  contacts: EventContact[],
): CalendarEvent {
  if (meetWith.length === 0) return event;
  const detailed: DetailedCalendarEvent = event;
  const invited: DetailedCalendarEvent = {
    ...detailed,
    participants: addMeetingParticipants(
      detailed.participants ?? [],
      meetWith.map((email) => findContact(contacts, email)),
      detailed.calendarEmail,
    ),
  };
  return invited;
}

export function resolveSeriesScope(
  scope: SeriesEditScope | undefined,
  scopes: SeriesEditScope[],
  canAsk: boolean,
): SeriesEditScope | null {
  if (scope) return scopes.includes(scope) ? scope : scopes[0];
  if (!canAsk) return scopes[0];
  return null;
}

export function shiftPeriod(
  date: Date,
  view: Exclude<ViewType, "month">,
  amount: number,
  numberOfDays: number,
  showWeekends: boolean,
): Date {
  if (view === "day") return addShownDays(date, amount, showWeekends);
  if (view === "year") return addYears(date, amount);
  if (view === "agenda") return addDays(date, amount * AGENDA_DAYS);
  const step = getWeekViewStepDays(numberOfDays);
  if (stepsByDay(view, numberOfDays)) {
    return addShownDays(date, amount * step, showWeekends);
  }
  return addDays(date, amount * step);
}

export function getAgendaStartFrom(
  date: Date,
  view: Exclude<ViewType, "month">,
  numberOfDays: number,
  now: Date,
  showWeekends: boolean,
): Date {
  const periodEnd = shiftPeriod(date, view, 1, numberOfDays, showWeekends);
  if (now >= date && now < periodEnd) return startOfDay(now);
  return startOfDay(date);
}

export function getYearViewExitDate(yearStart: Date, now: Date): Date {
  if (isSameYear(yearStart, now)) return startOfDay(now);
  return yearStart;
}

export function getMonthViewExitDate(
  month: Date,
  now: Date,
  showWeekends: boolean,
): Date {
  if (isSameMonth(month, now)) return startOfDay(now);
  return getFirstShownDay(startOfMonth(month), showWeekends);
}

export function getFirstWeekOf(
  first: Date,
  weekStartsOn: WeekStartsOn,
  numberOfDays: number,
  showWeekends: boolean,
): Date {
  const start = getPeriodStart(
    first,
    "week",
    weekStartsOn,
    numberOfDays,
    showWeekends,
  );
  const shown = getMostShownMonth(
    getVisibleDays(start, "week", numberOfDays, showWeekends),
  );
  if (isSameMonth(shown, first)) return start;
  return shiftPeriod(start, "week", 1, numberOfDays, showWeekends);
}

export function hasNoVisibleDays(view: ViewType): boolean {
  return view === "month" || view === "year";
}

export function getHeaderDates(
  view: ViewType,
  currentDate: Date,
  visibleDays: Date[],
  displayMonth: Date | null,
): HeaderDates {
  if (view === "month") return { headerDate: displayMonth ?? currentDate };
  if (view === "year") return { headerDate: currentDate };
  const headerDate = visibleDays[0] ?? currentDate;
  if (view === "agenda") return { headerDate };
  return {
    headerDate,
    headerMonth: getMostShownMonth(
      visibleDays.length > 0 ? visibleDays : [currentDate],
    ),
  };
}

export function getHeaderYear(
  view: ViewType,
  currentDate: Date,
  visibleDays: Date[],
  displayMonth: Date | null,
): number {
  const { headerDate, headerMonth } = getHeaderDates(
    view,
    currentDate,
    visibleDays,
    displayMonth,
  );
  return getYear(headerMonth ?? headerDate);
}

export function getAdoptedViewDate({
  currentDate,
  view,
  numberOfDays,
  weekStartsOn,
  pendingSwitch,
  isOnStartingToday,
  showWeekends,
  now,
}: AdoptedViewDateOptions): Date {
  if (
    pendingSwitch?.view === view &&
    pendingSwitch.numberOfDays === numberOfDays
  ) {
    return pendingSwitch.date;
  }
  if (isOnStartingToday) {
    return getPeriodStart(now, view, weekStartsOn, numberOfDays, showWeekends);
  }
  if (view === "day") return getFirstShownDay(startOfDay(now), showWeekends);
  return getPeriodStart(
    currentDate,
    view,
    weekStartsOn,
    numberOfDays,
    showWeekends,
  );
}

export function resolveDayHours(
  dayStartHour: number,
  dayEndHour: number,
): Pick<CalendarConfig, "dayStartHour" | "dayEndHour"> {
  const start = Math.min(Math.max(Math.floor(dayStartHour), 0), 23);
  const end = Math.min(Math.max(Math.ceil(dayEndHour), start + 1), 24);
  return { dayStartHour: start, dayEndHour: end };
}

export function resolveTimeZone(
  timeZone: string | undefined,
): string | undefined {
  if (!timeZone || !isKnownTimeZone(timeZone)) return undefined;
  return timeZone;
}

export function toDisplayOccurrence(
  occurrence: SeriesOccurrence | null,
  isAllDay: boolean,
  timeZone: string | undefined,
): SeriesOccurrence | null {
  if (!occurrence || !timeZone) return occurrence;
  return {
    ...occurrence,
    start: isAllDay
      ? occurrence.start
      : toZonedWallClock(occurrence.start, timeZone),
    event: occurrence.event && toDisplayEvent(occurrence.event, timeZone),
  };
}

export interface SwitchViewDateParams {
  view: ViewType;
  newView: ViewType;
  currentDate: Date;
  displayMonth: Date | null;
  headerDate: Date;
  headerMonth?: Date;
  headerYear: number;
  weekStartsOn: WeekStartsOn;
  numberOfDays: number;
  showWeekends: boolean;
  now: Date;
  leftForMonth: LeftForMonth | null;
}

/** Computes the next period date and month-return memory when switching views */
export function computeSwitchViewTarget({
  view,
  newView,
  currentDate,
  displayMonth,
  headerDate,
  headerMonth,
  headerYear,
  weekStartsOn,
  numberOfDays,
  showWeekends,
  now,
  leftForMonth,
}: SwitchViewDateParams): {
  nextDate: Date;
  clearSelection?: boolean;
  nextLeftForMonth?: LeftForMonth | null;
} {
  const layoutOf = (shown: ViewType) =>
    [shown, numberOfDays, weekStartsOn, showWeekends].join();
  if (newView === "day") {
    return { nextDate: getFirstShownDay(startOfDay(now), showWeekends) };
  }
  if (newView === "agenda") {
    return {
      nextDate:
        view === "month"
          ? getMonthViewExitDate(
              displayMonth ?? currentDate,
              now,
              showWeekends,
            )
          : getAgendaStartFrom(
              currentDate,
              view,
              numberOfDays,
              now,
              showWeekends,
            ),
    };
  }
  if (newView === "year") {
    return { nextDate: new Date(headerYear, 0, 1), clearSelection: true };
  }
  let date = currentDate;
  if (view === "year") {
    date = getYearViewExitDate(currentDate, now);
    if (newView === "week" && !isSameYear(currentDate, now)) {
      date = getFirstWeekOf(date, weekStartsOn, numberOfDays, showWeekends);
    }
  } else if (view === "month") {
    const month = displayMonth ?? currentDate;
    if (leftForMonth && isSameMonth(leftForMonth.month, month)) {
      if (leftForMonth.layout === layoutOf(newView)) {
        return { nextDate: leftForMonth.date };
      }
      date = leftForMonth.date;
    } else if (isSameMonth(month, now)) {
      date = now;
    } else {
      date = getFirstWeekOf(
        startOfMonth(month),
        weekStartsOn,
        numberOfDays,
        showWeekends,
      );
    }
  } else if (newView === "month") {
    const isOnToday =
      (now >= currentDate &&
        now < shiftPeriod(currentDate, view, 1, numberOfDays, showWeekends)) ||
      getPeriodStart(
        now,
        view,
        weekStartsOn,
        numberOfDays,
        showWeekends,
      ).getTime() === currentDate.getTime();
    date = isOnToday ? now : (headerMonth ?? headerDate);
  }
  const start = getPeriodStart(
    date,
    newView,
    weekStartsOn,
    numberOfDays,
    showWeekends,
  );
  return {
    nextDate: start,
    ...(newView === "month"
      ? {
          nextLeftForMonth:
            view === "year"
              ? null
              : { month: date, date: currentDate, layout: layoutOf(view) },
        }
      : null),
  };
}

/** Pure helper computing merged history changes for moving a group of selected events */
export function buildGroupMoveChanges(
  events: CalendarEvent[],
  eventIds: string[],
  previous: CalendarEvent,
  moved: CalendarEvent,
  shownMoved: CalendarEvent,
  displayTimeZone: string | undefined,
): EventHistoryChange[] {
  const shownPrevious = toDisplayEvent(previous, displayTimeZone);
  const moveWithGroup = (event: CalendarEvent): CalendarEvent => {
    if (!event.isAllDay && !previous.isAllDay) {
      return { ...event, ...getGroupMoveTimes(event, previous, moved) };
    }
    const shown = toDisplayEvent(event, displayTimeZone);
    return fromDisplayEvent(
      { ...shown, ...getGroupMoveTimes(shown, shownPrevious, shownMoved) },
      displayTimeZone,
      event,
    );
  };
  let working = events;
  const changes: EventHistoryChange[] = [];
  for (const eventId of eventIds) {
    const event =
      eventId === moved.id ? previous : findEventOrOccurrence(working, eventId);
    if (!event) continue;
    const edited = eventId === moved.id ? moved : moveWithGroup(event);
    const index = working.findIndex((e) => e.id === eventId);
    const next = applyRecurringEdit(working, event, edited);
    const change: EventHistoryChange =
      index === -1
        ? { before: null, after: next, index: working.length }
        : { before: working[index], after: next, index };
    working = applyEventChanges(working, [change]);
    changes.push(change);
  }
  return mergeEventChanges(changes);
}

/** Pure helper computing merged removal changes for deleting or cutting several events */
export function buildRemoveEventsChanges(
  events: CalendarEvent[],
  eventIds: string[],
): { changes: EventHistoryChange[]; removed: CalendarEvent[] } {
  let working = events;
  const changes: EventHistoryChange[] = [];
  const removed: CalendarEvent[] = [];
  for (const eventId of eventIds) {
    const event =
      working.find((e) => e.id === eventId) ??
      findEventOrOccurrence(working, eventId);
    if (!event) continue;
    const eventChanges = getEventRemovalChanges(working, event);
    working = applyEventChanges(working, eventChanges);
    changes.push(...eventChanges);
    removed.push(event);
  }
  return { changes: mergeEventChanges(changes), removed };
}
