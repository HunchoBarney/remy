import {
  isSameDay,
  startOfDay,
  addDays,
  differenceInMinutes,
  startOfMonth,
  endOfDay,
  startOfWeek,
  eachDayOfInterval,
  getWeek,
  format,
  isWeekend,
  differenceInCalendarDays,
  addYears,
  startOfYear,
} from "date-fns";
import type { Locale } from "date-fns";
import type { CSSProperties } from "react";
import type {
  AgendaDay,
  AgendaEntry,
  BuiltInEventColor,
  CalendarConfig,
  CalendarEvent,
  CalendarGroup,
  CalendarInfo,
  DetailedCalendarEvent,
  EventChangeSummaryRow,
  EventColor,
  EventParticipant,
  EventReminder,
  HourCycle,
  ViewType,
  VisibleRange,
  WeekStartsOn,
} from "@/components/week-view-types";
import {
  describeRecurrenceRule,
  getEventRecurrenceRule,
} from "@/lib/recurrence";
import { getTimeZoneRowLabel, isKnownTimeZone } from "@/lib/time-zones";
import {
  AGENDA_DAYS,
  DAYS_PER_WEEK,
  MINUTES_PER_DAY,
  MONTH_VIEW_ROWS,
  WEEKDAYS_PER_WEEK,
  atMinutesOfDay,
  formatCellDate,
  getEventDayRange,
  getMinutesOnDay,
  isMultiDayEvent,
} from "@/lib/event-layout";

export {
  NEW_EVENT_DURATION_MINUTES,
  DEFAULT_EVENT_DURATION_MINUTES,
  WEEKDAYS_PER_WEEK,
  AGENDA_DAYS,
  NUMBER_OF_DAYS_OPTIONS,
  HOUR_HEIGHT_STEPS,
  getZoomedHourHeight,
  formatCellDate,
  parseCellDate,
  snapToGrid,
  snapMoved,
  SIDEWAYS_THRESHOLD_PX,
  getAutoScrollSpeed,
  getNewEventRange,
  type TimeGridPoint,
  getClickedEventRange,
  getDrawnEventRange,
  getDaySegmentPosition,
  getAllDayEventRange,
  getNextSlotDay,
  NEXT_SLOT_MINUTES,
  getNextSlotEventRange,
  isMultiDayEvent,
  getEventsForDay,
  getAllDayEventsForDay,
  EVENT_OVERLAP_PERCENT,
  calculatePositionedEvents,
  type AllDayEventRow,
  calculateAllDayEventRows,
  MONTH_VIEW_ROWS,
  MONTH_EVENT_HEIGHT,
  MONTH_EVENT_GAP,
  MONTH_DAY_HEADER_HEIGHT,
  MONTH_CELL_PADDING_BOTTOM,
  type MonthWeekRow,
  type MonthCellSlot,
  type MonthDayCellLayout,
  generateMonthGrid,
  generateConsecutiveWeeks,
  generateWeekRow,
  getMonthSlotCount,
  calculateMonthCellLayout,
  getEventDayRange,
} from "@/lib/event-layout";

/**
 * The seven event colors that ship, in the order the color pickers list
 * them. The pickers show the provider's `eventColors`, which defaults to these
 */
export const EVENT_COLORS: readonly BuiltInEventColor[] = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "gray",
];

/**
 * Picks a random event color. When `previous` is given it is excluded, so
 * two picks in a row always differ (each click-created event looks new).
 */
export function pickRandomEventColor(
  previous: EventColor | null = null,
): EventColor {
  const choices = EVENT_COLORS.filter((color) => color !== previous);
  return choices[Math.floor(Math.random() * choices.length)];
}

/** Color of an event that sets none and whose calendar isn't listed */
export const DEFAULT_EVENT_COLOR: EventColor = "blue";

/**
 * The color an event is drawn in: its own `color`, else the color of the
 * calendar its `calendarId` names, else blue
 */
export function resolveEventColor(
  event: Pick<DetailedCalendarEvent, "color" | "calendarId">,
  calendars: readonly CalendarInfo[],
): EventColor {
  if (event.color) return event.color;
  const calendar = calendars.find((c) => c.id === event.calendarId);
  return calendar?.color ?? DEFAULT_EVENT_COLOR;
}

/** A color name that can be part of a CSS variable's name (`--event-<name>`) */
const EVENT_COLOR_NAME = /^[a-zA-Z][\w-]*$/;

/**
 * The variables the `event-*` color classes read, and the suffix of the
 * color's own variable each one takes its value from (`--event-teal-bg`)
 */
const EVENT_COLOR_VARIABLES = [
  ["--event", ""],
  ["--event-bg", "-bg"],
  ["--event-border", "-border"],
] as const;

/**
 * The two text shades of a timed event in month view. A color that doesn't
 * define them uses its own text color for both
 */
const EVENT_COLOR_SHADES = [
  ["--event-strong", "-strong"],
  ["--event-muted", "-muted"],
] as const;

/** Whether a color is one of the seven that ship, whose variables always exist */
function isBuiltInEventColor(color: EventColor): color is BuiltInEventColor {
  return EVENT_COLORS.some((builtIn) => builtIn === color);
}

/**
 * `var()` for one of a color's variables. A name your CSS doesn't define
 * resolves to `fallback`, which only a custom color needs.
 */
function eventColorVar(color: EventColor, suffix: string, fallback: string) {
  if (isBuiltInEventColor(color)) return `var(--event-${color}${suffix})`;
  if (!EVENT_COLOR_NAME.test(color)) return fallback;
  return `var(--event-${color}${suffix}, ${fallback})`;
}

/**
 * Inline style that sets an element's event color: `--event`, `--event-bg`,
 * `--event-border`, `--event-strong` and `--event-muted`, from the
 * `--event-<color>*` variables in your CSS. The `event-*` classes
 * (`bg-event-bg`, `text-event`, `EVENT_COLOR_CLASSES`) on the element and
 * inside it then paint with that color. A name without variables takes
 * `fallback`'s (an event's calendar color), then blue's.
 */
export function getEventColorStyle(
  color: EventColor,
  fallback: EventColor = DEFAULT_EVENT_COLOR,
): CSSProperties {
  // A calendar's own color has only blue behind it
  const backup = fallback === color ? DEFAULT_EVENT_COLOR : fallback;
  const style: Record<string, string> = {};
  for (const [variable, suffix] of EVENT_COLOR_VARIABLES) {
    const last = `var(--event-${DEFAULT_EVENT_COLOR}${suffix})`;
    style[variable] = eventColorVar(
      color,
      suffix,
      eventColorVar(backup, suffix, last),
    );
  }
  for (const [variable, suffix] of EVENT_COLOR_SHADES) {
    const last = `var(--event-${DEFAULT_EVENT_COLOR}${suffix})`;
    const fallbackShade = eventColorVar(
      backup,
      suffix,
      eventColorVar(backup, "", last),
    );
    style[variable] = eventColorVar(
      color,
      suffix,
      eventColorVar(color, "", fallbackShade),
    );
  }
  return style;
}

/**
 * `getEventColorStyle()` for an event: its own `color` with its calendar's
 * as the fallback, else its calendar's color, else blue
 */
export function resolveEventColorStyle(
  event: Pick<DetailedCalendarEvent, "color" | "calendarId">,
  calendars: readonly CalendarInfo[],
): CSSProperties {
  const calendar = calendars.find((c) => c.id === event.calendarId);
  const calendarColor = calendar?.color ?? DEFAULT_EVENT_COLOR;
  return getEventColorStyle(event.color ?? calendarColor, calendarColor);
}

/** A color's name as a picker reads it out: "Red", "Teal", "Light blue" */
export function getEventColorName(color: EventColor): string {
  const words = color.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Returns how many days a view shows: one in day view, `numberOfDays` (at
 * least one) in week view, a full week in month view, `AGENDA_DAYS` in the
 * agenda. With weekends hidden, a full week shows its five weekdays, and any
 * other day count that many weekdays, as Notion Calendar does.
 */
export function getVisibleDayCount(
  view: ViewType,
  numberOfDays: number,
  showWeekends = true,
): number {
  if (view === "day") return 1;
  if (view === "month") return DAYS_PER_WEEK;
  if (view === "agenda") return AGENDA_DAYS;
  const count = Math.max(1, Math.round(numberOfDays));
  if (!showWeekends && count === DAYS_PER_WEEK) return WEEKDAYS_PER_WEEK;
  return count;
}

/**
 * Returns `date` when the time grid draws it, else the Monday after it: with
 * weekends hidden, a Saturday or Sunday shows as the next weekday.
 */
export function getFirstShownDay(date: Date, showWeekends: boolean): Date {
  if (showWeekends || !isWeekend(date)) return date;
  return addDays(date, date.getDay() === 6 ? 2 : 1);
}

/**
 * Moves `date` by `amount` days the time grid draws: calendar days, or
 * weekdays while weekends are hidden, counted from the day it shows first
 * (`getFirstShownDay`). Friday plus one is Monday then.
 */
export function addShownDays(
  date: Date,
  amount: number,
  showWeekends: boolean,
): Date {
  if (showWeekends) return addDays(date, amount);
  const step = amount < 0 ? -1 : 1;
  const weeks = Math.trunc(amount / WEEKDAYS_PER_WEEK);
  let day = addDays(getFirstShownDay(date, false), weeks * DAYS_PER_WEEK);
  let remaining = amount - weeks * WEEKDAYS_PER_WEEK;
  while (remaining !== 0) {
    day = addDays(day, step);
    if (!isWeekend(day)) remaining -= step;
  }
  return day;
}

/**
 * How many days the time grid draws from `from` to `to`, negative when `to`
 * comes first: calendar days, or weekdays while weekends are hidden. It
 * undoes `addShownDays`.
 */
export function countShownDaysBetween(
  from: Date,
  to: Date,
  showWeekends: boolean,
): number {
  if (showWeekends) return differenceInCalendarDays(to, from);
  const start = getFirstShownDay(from, false);
  const end = getFirstShownDay(to, false);
  const step = end < start ? -1 : 1;
  const weeks = Math.trunc(
    differenceInCalendarDays(end, start) / DAYS_PER_WEEK,
  );
  let count = weeks * WEEKDAYS_PER_WEEK;
  let day = addDays(start, weeks * DAYS_PER_WEEK);
  while (!isSameDay(day, end)) {
    day = addDays(day, step);
    if (!isWeekend(day)) count += step;
  }
  return count;
}

/**
 * The `count` days the time grid draws from `start` on: consecutive days, or
 * weekdays from the first one on or after `start` while weekends are hidden
 */
export function getShownDays(
  start: Date,
  count: number,
  showWeekends: boolean,
): Date[] {
  const days = [getFirstShownDay(start, showWeekends)];
  while (days.length < count) {
    days.push(addShownDays(days[days.length - 1], 1, showWeekends));
  }
  return days;
}

/**
 * Returns how many days the week view moves per prev/next: its column count
 * when that is shorter than a week, a full week otherwise.
 */
export function getWeekViewStepDays(numberOfDays: number): number {
  return Math.min(getVisibleDayCount("week", numberOfDays), DAYS_PER_WEEK);
}

/**
 * Whether the view starts its period on any day and steps by days: day view,
 * and a week view shorter than a week
 */
export function stepsByDay(view: ViewType, numberOfDays: number): boolean {
  if (view === "day") return true;
  return view === "week" && getWeekViewStepDays(numberOfDays) < DAYS_PER_WEEK;
}

/**
 * Returns the first day of the period that contains `date`: the day itself
 * in day view, the agenda and a week view shorter than a week, the start of
 * its week otherwise, the start of the month's first week in month view, and
 * January 1 in year view. With weekends hidden, day
 * view and a week view shorter than a week start on the next weekday
 * instead of a Saturday or Sunday.
 */
export function getPeriodStart(
  date: Date,
  view: ViewType,
  weekStartsOn: WeekStartsOn,
  numberOfDays: number,
  showWeekends = true,
): Date {
  if (view === "year") return startOfYear(date);
  if (view === "agenda") return startOfDay(date);
  if (stepsByDay(view, numberOfDays)) {
    return getFirstShownDay(startOfDay(date), showWeekends);
  }
  const first = view === "month" ? startOfMonth(date) : date;
  return startOfWeek(first, { weekStartsOn });
}

/** The month most of `days` are in, the later of two with as many */
export function getMostShownMonth(days: Date[]): Date {
  const counts = new Map<number, number>();
  for (const day of days) {
    const month = startOfMonth(day).getTime();
    counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  const [shown] = [...counts].reduce((most, month) =>
    month[1] >= most[1] ? month : most,
  );
  return new Date(shown);
}

/** The month that fills most of a month view starting on the week of `date` */
export function getMonthShown(
  date: Date,
  weekStartsOn: WeekStartsOn,
  showWeekends: boolean,
): Date {
  const start = startOfWeek(date, { weekStartsOn });
  const days = Array.from({ length: MONTH_VIEW_ROWS * DAYS_PER_WEEK }, (_, i) =>
    addDays(start, i),
  ).filter((day) => showWeekends || !isWeekend(day));
  return getMostShownMonth(days);
}

/**
 * Returns the visible days starting from the given date (used for sidebar
 * highlighting). Day and week view leave the weekend out while it is hidden.
 */
export function getVisibleDays(
  currentDate: Date,
  view: ViewType,
  numberOfDays: number,
  showWeekends = true,
): Date[] {
  const count = getVisibleDayCount(view, numberOfDays, showWeekends);
  if (view === "day" || view === "week") {
    return getShownDays(currentDate, count, showWeekends);
  }
  const end = addDays(currentDate, count - 1);
  return eachDayOfInterval({ start: currentDate, end });
}

/**
 * Returns the dates a view draws, from the first visible day's midnight to
 * the midnight after the last (end exclusive). Day and week views start on
 * `currentDate` and span their columns; with weekends hidden they start on
 * the first weekday and end after their last weekday column. The agenda
 * spans its `AGENDA_DAYS` days, weekends included (it lists none of their
 * events while they are hidden). Month view spans its whole grid,
 * `MONTH_VIEW_ROWS` weeks from the week containing `currentDate`, days of
 * other months included; with weekends hidden, the weekend columns at the
 * grid's edges are left out. Year view spans its year, January 1 to the
 * next January 1.
 */
export function getVisibleRange(
  currentDate: Date,
  view: ViewType,
  numberOfDays: number,
  weekStartsOn: WeekStartsOn,
  showWeekends: boolean,
): VisibleRange {
  if (view === "year") {
    const start = startOfYear(currentDate);
    return { start, end: addYears(start, 1) };
  }
  if (view === "day" || view === "week") {
    const days = getShownDays(
      startOfDay(currentDate),
      getVisibleDayCount(view, numberOfDays, showWeekends),
      showWeekends,
    );
    return { start: days[0], end: addDays(days[days.length - 1], 1) };
  }
  if (view === "agenda") {
    const start = startOfDay(currentDate);
    return { start, end: addDays(start, AGENDA_DAYS) };
  }

  let start = startOfWeek(currentDate, { weekStartsOn });
  let end = addDays(start, MONTH_VIEW_ROWS * DAYS_PER_WEEK);
  if (showWeekends) return { start, end };

  while (isWeekend(start)) start = addDays(start, 1);
  while (isWeekend(addDays(end, -1))) end = addDays(end, -1);
  return { start, end };
}

/**
 * Returns the month name, year, and week number for the visible range.
 *
 * `month` is what names the month and year: for a week crossing into the next
 * month, the one most of its days are in ("September 2026" for Sep 27 - Oct 3,
 * "October 2026" for Sep 28 - Oct 4). Omitting it labels `currentDate` alone, which is what month view wants.
 *
 * The week number stays derived from `currentDate` (the week's first day).
 */
export function getCalendarHeaderInfo(
  currentDate: Date,
  weekStartsOn: WeekStartsOn,
  locale: Locale,
  month?: Date,
) {
  const labelDate = month ?? currentDate;

  return {
    monthName: format(labelDate, "MMMM", { locale }),
    year: format(labelDate, "yyyy", { locale }),
    weekNumber: getWeek(currentDate, { weekStartsOn, locale }),
  };
}

// ---------------------------------------------------------------------------
// Agenda
// ---------------------------------------------------------------------------

/**
 * Minutes into `day` an entry starts, for sorting: 0 when it was already
 * going on when the day began
 */
function getEntryStartMinutes(entry: AgendaEntry, day: Date): number {
  if (entry.dayIndex > 1) return 0;
  return differenceInMinutes(entry.event.start, day);
}

/** Orders a day's entries: whole-day ones first (longest first), then by start */
function compareAgendaEntries(
  a: AgendaEntry,
  b: AgendaEntry,
  day: Date,
): number {
  if (a.isAllDayOnThisDay !== b.isAllDayOnThisDay) {
    return a.isAllDayOnThisDay ? -1 : 1;
  }
  if (a.isAllDayOnThisDay && a.dayCount !== b.dayCount) {
    return b.dayCount - a.dayCount;
  }
  const startDifference =
    getEntryStartMinutes(a, day) - getEntryStartMinutes(b, day);
  if (startDifference !== 0) return startDifference;
  const endDifference = a.event.end.getTime() - b.event.end.getTime();
  if (endDifference !== 0) return endDifference;
  return a.event.title.localeCompare(b.event.title);
}

/**
 * Lists the events of `dayCount` days from `firstDay`, one `AgendaDay` per
 * day (including days without events). An event spanning several days is
 * listed under each of them, with its position (`dayIndex` of `dayCount`).
 * All-day events use the calendar's convention: `end` is the start of their
 * last day.
 */
export function getAgendaDays(
  events: CalendarEvent[],
  firstDay: Date,
  dayCount: number,
): AgendaDay[] {
  const rangeStart = startOfDay(firstDay);
  const rangeEnd = addDays(rangeStart, Math.max(1, dayCount) - 1);
  const ranges = events
    .map((event) => ({ event, ...getEventDayRange(event) }))
    .filter(({ first, last }) => first <= rangeEnd && last >= rangeStart);

  return eachDayOfInterval({ start: rangeStart, end: rangeEnd }).map((date) => {
    const entries = ranges
      .filter(({ first, last }) => first <= date && last >= date)
      .map(({ event, first, last }): AgendaEntry => {
        const dayIndex = differenceInCalendarDays(date, first) + 1;
        const dayCount = differenceInCalendarDays(last, first) + 1;
        const isAllDayOnThisDay =
          Boolean(event.isAllDay) || (dayIndex > 1 && dayIndex < dayCount);
        return { event, dayIndex, dayCount, isAllDayOnThisDay };
      })
      .sort((a, b) => compareAgendaEntries(a, b, date));
    return { date, entries };
  });
}

/**
 * When an agenda entry happens on its day: "All day", the time range
 * ("10–11 AM"), or for a multi-day timed event "From 4 PM" on its first day
 * and "Until 1 PM" on its last
 */
export function formatAgendaTime(
  entry: AgendaEntry,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  const { event, dayIndex, dayCount, isAllDayOnThisDay } = entry;
  if (isAllDayOnThisDay) return "All day";
  if (dayCount === 1) {
    return formatTimeRange(event.start, event.end, hourCycle, locale);
  }
  if (dayIndex === 1)
    return `From ${formatTime(event.start, hourCycle, locale)}`;
  return `Until ${formatTime(event.end, hourCycle, locale)}`;
}

/** Which day of a multi-day event an entry is ("Day 2 of 3"), or `null` */
export function formatAgendaDayOfSpan(entry: AgendaEntry): string | null {
  if (entry.dayCount === 1) return null;
  return `Day ${entry.dayIndex} of ${entry.dayCount}`;
}

// ---------------------------------------------------------------------------
// Year view
// ---------------------------------------------------------------------------

/**
 * How many events fall on each day of `range` (end exclusive), keyed by
 * `formatCellDate` ("2026-06-04"). An event counts on every day it covers,
 * as the agenda lists it: an all-day event through the start of its last
 * day, a timed event that ends at midnight not on the day that starts then.
 * Days without events are left out. Year view marks days with it.
 */
export function countEventsByDay(
  events: CalendarEvent[],
  range: VisibleRange,
): Map<string, number> {
  const counts = new Map<string, number>();
  const rangeFirst = startOfDay(range.start);
  const rangeLast = addDays(startOfDay(range.end), -1);
  for (const event of events) {
    const { first, last } = getEventDayRange(event);
    if (last < rangeFirst || first > rangeLast) continue;
    const end = last > rangeLast ? rangeLast : last;
    for (
      let day = first < rangeFirst ? rangeFirst : first;
      day <= end;
      day = addDays(day, 1)
    ) {
      const key = formatCellDate(day);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Time labels
// ---------------------------------------------------------------------------

/**
 * Formats a time of day: "3 PM" / "3:30 PM" on a 12-hour clock, "15:00" /
 * "15:30" on a 24-hour clock.
 */
export function formatTime(
  date: Date,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  if (hourCycle === 24) return format(date, "HH:mm", { locale });
  if (date.getMinutes() === 0) return format(date, "h a", { locale });
  return format(date, "h:mm a", { locale });
}

/**
 * Formats a time range compactly: "10–11 AM" or "11 AM–2 PM" (the period
 * is shown once when both ends share it) on a 12-hour clock, "10:00–11:00"
 * on a 24-hour clock.
 */
export function formatTimeRange(
  start: Date,
  end: Date,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  if (hourCycle === 24) {
    return `${format(start, "HH:mm", { locale })}\u2013${format(end, "HH:mm", { locale })}`;
  }

  const startTime = formatHourAndMinutes(start, locale);
  const endTime = formatHourAndMinutes(end, locale);
  const startPeriod = format(start, "a", { locale });
  const endPeriod = format(end, "a", { locale });

  if (startPeriod === endPeriod) {
    return `${startTime}\u2013${endTime} ${endPeriod}`;
  }
  return `${startTime} ${startPeriod}\u2013${endTime} ${endPeriod}`;
}

/** 12-hour clock without the period, minutes only when set: "10", "2:45" */
function formatHourAndMinutes(date: Date, locale: Locale): string {
  if (date.getMinutes() === 0) return format(date, "h", { locale });
  return format(date, "h:mm", { locale });
}

/**
 * Formats an hour of the day (0-23) for the time axis: "12 AM", "1 AM", ...
 * "11 PM" on a 12-hour clock, "00:00" ... "23:00" on a 24-hour clock.
 *
 * Computed from the number alone, not from a Date on today's date: on a
 * daylight-saving transition day, setting the hour that is skipped would
 * yield the next hour, so the labels would depend on the runtime's timezone
 * and date and could differ between server and client.
 */
export function formatHourLabel(
  hour: number,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  if (hourCycle === 24) return `${String(hour).padStart(2, "0")}:00`;
  const hourOnClock = hour % 12 === 0 ? 12 : hour % 12;
  // Same period text as `format(date, "a")`
  const period = locale.localize.dayPeriod(hour < 12 ? "am" : "pm", {
    width: "abbreviated",
    context: "formatting",
  });
  return `${hourOnClock} ${period}`;
}

/** A time of day in minutes, wrapped into one day (0 to 1439): -180 becomes 1260, 9 PM */
function wrapMinutesOfDay(minutes: number): number {
  const whole = Math.floor(minutes);
  return ((whole % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/** The period `format(date, "a")` writes for `hour` (0-23), "AM" or "PM" in English */
function getDayPeriod(hour: number, locale: Locale): string {
  return locale.localize.dayPeriod(hour < 12 ? "am" : "pm", {
    width: "abbreviated",
    context: "formatting",
  });
}

/**
 * Formats a time of day, given in minutes since midnight and wrapped into
 * one day, for the second time zone's column of the time axis: "7 PM" or
 * "7:30 PM" on a 12-hour clock, "19:00" or "19:30" on a 24-hour clock.
 * Whole hours read exactly like `formatHourLabel`. Like it, this reads the
 * number alone, so it doesn't depend on the runtime's time zone.
 */
export function formatTimeOfDayLabel(
  minutes: number,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  const time = wrapMinutesOfDay(minutes);
  const hour = Math.floor(time / 60);
  const minute = time % 60;
  if (minute === 0) return formatHourLabel(hour, hourCycle, locale);

  const paddedMinute = String(minute).padStart(2, "0");
  if (hourCycle === 24) {
    return `${String(hour).padStart(2, "0")}:${paddedMinute}`;
  }
  const hourOnClock = hour % 12 === 0 ? 12 : hour % 12;
  return `${hourOnClock}:${paddedMinute} ${getDayPeriod(hour, locale)}`;
}

/**
 * Formats the time in a badge of the current-time line, from minutes since
 * midnight wrapped into one day: "5:48PM" on a 12-hour clock, "17:48" on a
 * 24-hour clock. Reads the number alone, so a second time zone's badge
 * reads like the viewer's.
 */
export function formatNowLineTime(
  minutes: number,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  const time = wrapMinutesOfDay(minutes);
  const hour = Math.floor(time / 60);
  const paddedMinute = String(time % 60).padStart(2, "0");
  if (hourCycle === 24) {
    return `${String(hour).padStart(2, "0")}:${paddedMinute}`;
  }
  const hourOnClock = hour % 12 === 0 ? 12 : hour % 12;
  return `${hourOnClock}:${paddedMinute}${getDayPeriod(hour, locale)}`.toUpperCase();
}

// ---------------------------------------------------------------------------
// Accessibility: labels, announcements and keyboard editing
// ---------------------------------------------------------------------------

/** Name read for an event whose title is empty */
const UNTITLED_EVENT_LABEL = "Untitled event";

/** Days a month-view event moves per Alt+ArrowUp/Down (one row) */
const MONTH_KEYBOARD_STEP_DAYS = 7;

/** Day a date falls on, read in full: "Tuesday, October 31" in the calendar's locale */
export function formatFullDate(date: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(locale.code, {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(date);
}

/** Time with minutes, as read aloud: "3:00 PM", or "15:00" on a 24-hour clock */
function formatSpokenTime(
  date: Date,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  return format(date, hourCycle === 24 ? "HH:mm" : "h:mm a", { locale });
}

/** An event's title, or a stand-in when it has none */
export function getSpokenTitle(event: CalendarEvent): string {
  return event.title.trim() || UNTITLED_EVENT_LABEL;
}

/**
 * When an event happens, as read aloud: "3:00 PM to 4:00 PM, Tuesday,
 * October 31", "all day, Tuesday, October 31", or a range across days.
 */
export function describeEventTime(
  event: CalendarEvent,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  const startDate = formatFullDate(event.start, locale);
  const endDate = formatFullDate(event.end, locale);
  if (event.isAllDay) {
    if (isSameDay(event.start, event.end)) return `all day, ${startDate}`;
    return `all day, ${startDate} to ${endDate}`;
  }

  const startTime = formatSpokenTime(event.start, hourCycle, locale);
  const endTime = formatSpokenTime(event.end, hourCycle, locale);
  if (!isMultiDayEvent(event)) {
    return `${startTime} to ${endTime}, ${startDate}`;
  }
  return `${startDate}, ${startTime} to ${endDate}, ${endTime}`;
}

/**
 * Accessible name of an event: its title, then when it happens
 * ("Team sync, 3:00 PM to 4:00 PM, Tuesday, October 31")
 */
export function getEventLabel(
  event: CalendarEvent,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  const label = `${getSpokenTitle(event)}, ${describeEventTime(event, hourCycle, locale)}`;
  return isDeclinedByViewer(event) ? `${label}, declined` : label;
}

/**
 * The participant who is the viewer: the one marked `self` (Google
 * Calendar's flag), else the one whose email is the event calendar's
 * `calendarEmail`, the account the event shows in
 */
function getViewerParticipant(
  event: DetailedCalendarEvent,
): EventParticipant | undefined {
  const { participants, calendarEmail } = event;
  if (!participants) return undefined;
  const self = participants.find((participant) => participant.self);
  if (self || !calendarEmail) return self;
  const viewerEmail = calendarEmail.toLowerCase();
  return participants.find(
    (participant) => participant.email.toLowerCase() === viewerEmail,
  );
}

/**
 * Whether the viewer declined the event: their participant's `response` is
 * "declined". The views hide these events while `showDeclinedEvents` is off
 * and draw them struck through otherwise.
 */
export function isDeclinedByViewer(event: DetailedCalendarEvent): boolean {
  return getViewerParticipant(event)?.response === "declined";
}

/**
 * The events a view draws with the "Declined events" setting: all of them,
 * or all but the ones the viewer declined
 */
export function filterDeclinedEvents<TEvent extends CalendarEvent>(
  events: TEvent[],
  showDeclinedEvents: boolean,
): TEvent[] {
  if (showDeclinedEvents) return events;
  return events.filter((event) => !isDeclinedByViewer(event));
}

/**
 * What to announce after an event changed: "Moved Team sync to Wednesday,
 * November 4, 3:00 PM", or "Resized Team sync, now ..." when its length
 * changed. Returns `null` when its time didn't change (e.g. a title edit).
 */
export function describeEventChange(
  previous: CalendarEvent,
  next: CalendarEvent,
  hourCycle: HourCycle,
  locale: Locale,
): string | null {
  const isSameTime =
    previous.start.getTime() === next.start.getTime() &&
    previous.end.getTime() === next.end.getTime() &&
    Boolean(previous.isAllDay) === Boolean(next.isAllDay);
  if (isSameTime) return null;

  const title = getSpokenTitle(next);
  const previousLength = previous.end.getTime() - previous.start.getTime();
  const nextLength = next.end.getTime() - next.start.getTime();
  if (previousLength !== nextLength) {
    return `Resized ${title}, now ${describeEventTime(next, hourCycle, locale)}`;
  }

  const startDate = formatFullDate(next.start, locale);
  if (next.isAllDay) return `Moved ${title} to ${startDate}`;
  return `Moved ${title} to ${startDate}, ${formatSpokenTime(next.start, hourCycle, locale)}`;
}

/**
 * What to announce when a draft is drawn: "New event, 2:00 PM to 2:30 PM,
 * Friday, June 5". It isn't created until its first edit saves it.
 */
export function describeEventDraft(
  event: CalendarEvent,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  return `New event, ${describeEventTime(event, hourCycle, locale)}`;
}

/** What to announce after an event was created ("Created Team sync, ...") */
export function describeEventCreated(
  event: CalendarEvent,
  hourCycle: HourCycle,
  locale: Locale,
): string {
  return `Created ${getSpokenTitle(event)}, ${describeEventTime(event, hourCycle, locale)}`;
}

/**
 * Returns the event after an Alt+Arrow key press on it, or `null` when the
 * key doesn't apply (or the event can't move further):
 *
 * - Alt+ArrowLeft/Right: one day earlier/later, over the weekend while
 *   it is hidden (`showWeekends` false): Friday to Monday
 * - Alt+ArrowUp/Down: one `snapMinutes` step earlier/later in the day and
 *   week views (single-day timed events only, kept inside the visible
 *   hours), one week earlier/later in month view
 * - Alt+Shift+ArrowUp/Down: the end one step earlier/later (day and week
 *   views, single-day timed events, at least one step long)
 */
export function getKeyboardEventChange(
  event: CalendarEvent,
  key: string,
  shiftKey: boolean,
  view: ViewType,
  {
    snapMinutes,
    dayStartHour,
    dayEndHour,
  }: Pick<CalendarConfig, "snapMinutes" | "dayStartHour" | "dayEndHour">,
  showWeekends = true,
): CalendarEvent | null {
  const direction = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;

  if (key === "ArrowLeft" || key === "ArrowRight") {
    if (shiftKey) return null;
    const days = differenceInCalendarDays(
      addShownDays(event.start, direction, showWeekends),
      event.start,
    );
    return {
      ...event,
      start: addDays(event.start, days),
      end: addDays(event.end, days),
    };
  }
  if (key !== "ArrowUp" && key !== "ArrowDown") return null;

  // Month view has no time axis: up and down move by a row (a week)
  if (view === "month") {
    if (shiftKey) return null;
    const days = direction * MONTH_KEYBOARD_STEP_DAYS;
    return {
      ...event,
      start: addDays(event.start, days),
      end: addDays(event.end, days),
    };
  }

  // Only single-day timed events have a time of day to change
  if (event.isAllDay || isMultiDayEvent(event)) return null;

  const dayStart = startOfDay(event.start);
  const startMinutes = getMinutesOnDay(event.start, dayStart);
  const endMinutes = getMinutesOnDay(event.end, dayStart);
  const visibleStart = dayStartHour * 60;
  const visibleEnd = dayEndHour * 60;
  // Next grid line in the key's direction, so an off-grid time lands on it
  const step = (minutes: number) =>
    direction > 0
      ? Math.floor(minutes / snapMinutes) * snapMinutes + snapMinutes
      : Math.ceil(minutes / snapMinutes) * snapMinutes - snapMinutes;
  const clampMinutes = (minutes: number, min: number, max: number) =>
    Math.min(Math.max(minutes, min), max);
  // An end past the last minute of the day is capped at the end of the day
  const toDate = (minutes: number) => {
    if (minutes >= MINUTES_PER_DAY) return endOfDay(dayStart);
    const date = atMinutesOfDay(dayStart, minutes);
    // A time the clocks skip lands an hour later, which is the next real time
    // going down. Going up, the next real time is the hour before.
    const skipped = getMinutesOnDay(date, dayStart) - minutes;
    if (direction > 0 || skipped <= 0) return date;
    return atMinutesOfDay(dayStart, minutes - skipped);
  };

  if (shiftKey) {
    const nextEnd = clampMinutes(
      step(endMinutes),
      startMinutes + snapMinutes,
      visibleEnd,
    );
    if (nextEnd === endMinutes) return null;
    return { ...event, end: toDate(nextEnd) };
  }

  const length = endMinutes - startMinutes;
  // Inside the hour the clocks repeat, the end can come first on the clock
  if (length < 0) return null;
  const nextStart = clampMinutes(
    step(startMinutes),
    visibleStart,
    visibleEnd - length,
  );
  if (nextStart === startMinutes) return null;
  return {
    ...event,
    start: toDate(nextStart),
    end: toDate(nextStart + length),
  };
}

// ---------------------------------------------------------------------------
// Calendars and reminders
// ---------------------------------------------------------------------------

/** Minutes in one of each reminder unit */
const MINUTES_PER_REMINDER_UNIT: Record<EventReminder["unit"], number> = {
  minutes: 1,
  hours: 60,
  days: 24 * 60,
  weeks: 7 * 24 * 60,
};

/** Groups calendars by account email, keeping the order they were given in */
export function groupCalendarsByEmail(
  calendars: readonly CalendarInfo[],
): CalendarGroup[] {
  const groups: CalendarGroup[] = [];
  for (const calendar of calendars) {
    const group = groups.find((g) => g.email === calendar.email);
    if (group) {
      group.calendars.push(calendar);
      continue;
    }
    groups.push({ email: calendar.email, calendars: [calendar] });
  }
  return groups;
}

/**
 * How many minutes before the event's start a reminder fires. An all-day
 * reminder's `time` moves it later in its day: "1 day before at 9 AM" fires
 * 15 hours before the event's midnight start.
 */
export function getReminderMinutes(reminder: EventReminder): number {
  const minutes = reminder.amount * MINUTES_PER_REMINDER_UNIT[reminder.unit];
  if (!reminder.time) return minutes;
  return minutes - (reminder.time.hours * 60 + reminder.time.minutes);
}

/** Whether two reminders fire at the same moment, as "60min" and "1hour" do */
export function isSameReminder(a: EventReminder, b: EventReminder): boolean {
  return getReminderMinutes(a) === getReminderMinutes(b);
}

/**
 * Adds a reminder, keeping the list sorted from the one closest to the start
 * to the earliest. Returns `reminders` itself when one firing at the same
 * moment is already set.
 */
export function addReminder(
  reminders: EventReminder[],
  reminder: EventReminder,
): EventReminder[] {
  if (reminders.some((r) => isSameReminder(r, reminder))) return reminders;
  return [...reminders, reminder].sort(
    (a, b) => getReminderMinutes(a) - getReminderMinutes(b),
  );
}

/** Whether two reminder lists fire at the same moments, in any order */
function isSameReminderList(
  a: readonly EventReminder[],
  b: readonly EventReminder[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((reminder) =>
    b.some((other) => isSameReminder(reminder, other)),
  );
}

/**
 * Moves an event to another calendar, as Notion Calendar does: an event
 * drawn in its calendar's color takes the new calendar's, and one that kept
 * its calendar's default reminders takes the new calendar's defaults. A
 * color or reminders set by hand stay. `calendarEmail` becomes the new
 * calendar's account.
 */
export function moveEventToCalendar<TEvent extends DetailedCalendarEvent>(
  event: TEvent,
  to: CalendarInfo,
  calendars: readonly CalendarInfo[],
): TEvent {
  const from = calendars.find((c) => c.id === event.calendarId);
  const moved: TEvent = {
    ...event,
    calendarId: to.id,
    calendarEmail: to.email,
  };
  if (event.color !== undefined && event.color === from?.color) {
    moved.color = to.color;
  }
  if (
    to.defaultReminders &&
    from?.defaultReminders &&
    isSameReminderList(event.reminders ?? [], from.defaultReminders)
  ) {
    moved.reminders = [...to.defaultReminders];
  }
  return moved;
}

/** Whether an event is on one of the hidden calendars. An event without a calendar always shows */
function isOnHiddenCalendar(
  event: DetailedCalendarEvent,
  hiddenCalendarIds: readonly string[],
): boolean {
  return (
    event.calendarId !== undefined &&
    hiddenCalendarIds.includes(event.calendarId)
  );
}

/**
 * The events left when some calendars are hidden: what to give
 * `CalendarProvider` so a hidden calendar's events leave every view. Gives
 * back the same array when nothing is hidden.
 */
export function filterShownEvents<TEvent extends DetailedCalendarEvent>(
  events: TEvent[],
  hiddenCalendarIds: readonly string[],
): TEvent[] {
  if (hiddenCalendarIds.length === 0) return events;
  return events.filter(
    (event) => !isOnHiddenCalendar(event, hiddenCalendarIds),
  );
}

/**
 * Every event again, after the provider changed the shown ones (its
 * `onEventsChange` only knows about those). Hidden events stay where they
 * are, a shown event takes its new value in place, one the provider dropped
 * is dropped, and new events go last. Keeping the order keeps events that
 * start together in the same columns after a calendar is hidden and shown
 * again.
 */
export function mergeShownEvents<TEvent extends DetailedCalendarEvent>(
  allEvents: TEvent[],
  shownEvents: TEvent[],
  hiddenCalendarIds: readonly string[],
): TEvent[] {
  if (hiddenCalendarIds.length === 0) return shownEvents;

  const pending = new Map(shownEvents.map((event) => [event.id, event]));
  const merged: TEvent[] = [];
  for (const event of allEvents) {
    if (isOnHiddenCalendar(event, hiddenCalendarIds)) {
      merged.push(event);
      continue;
    }
    const next = pending.get(event.id);
    if (!next) continue;
    merged.push(next);
    pending.delete(event.id);
  }
  return [...merged, ...pending.values()];
}

/** The summary's label of each field it shows without values, in the details' order */
const EVENT_FIELD_LABELS: Record<string, string> = {
  kind: "Type",
  participants: "Participants",
  rooms: "Rooms",
  conference: "Conferencing",
  aiMeetingNotes: "AI meeting notes",
  links: "Links",
  attachments: "Attachments",
  reminders: "Reminders",
  status: "Availability",
  visibility: "Visibility",
};

/** What the summary shows for a field that is empty */
const NO_VALUE_LABEL = "None";

/** Options of `getEventChangeSummary` */
interface EventChangeSummaryOptions {
  hourCycle: HourCycle;
  locale: Locale;
  calendars: CalendarInfo[];
}

/** Whether two field values are equal: dates by time, the rest by their JSON */
function isSameSummaryValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** An event's time for the summary: "2–3:30 PM", or "All day", after its date when asked */
function formatSummaryTime(
  event: DetailedCalendarEvent,
  withDate: boolean,
  { hourCycle, locale }: EventChangeSummaryOptions,
): string {
  const time = event.isAllDay
    ? "All day"
    : formatTimeRange(event.start, event.end, hourCycle, locale);
  if (!withDate) return time;
  return `${format(event.start, "EEE MMM d", { locale })}, ${time}`;
}

/** An event's repeat rule for the summary: "Every week on Thu", or "Does not repeat" */
function formatSummaryRepeat(
  event: DetailedCalendarEvent,
  locale: Locale,
): string {
  const rule = getEventRecurrenceRule(event);
  if (!rule) return "Does not repeat";
  const { main, detail } = describeRecurrenceRule(rule, event.start, locale);
  return `${main} ${detail}`.trim();
}

/** An event's time zone for the summary: "GMT−3 Sao Paulo", or "None" */
function formatSummaryTimeZone(event: DetailedCalendarEvent): string {
  if (!event.timeZone || !isKnownTimeZone(event.timeZone)) {
    return NO_VALUE_LABEL;
  }
  const { offset, city } = getTimeZoneRowLabel(event.start, event.timeZone);
  return `${offset} ${city}`;
}

/**
 * What changed between two versions of an event, for the edit question of
 * a repeating event: "Title", "Time", "Time zone", "Repeat", "Location",
 * "Description", "Calendar" and "Color" with their new and old values,
 * then the other changed fields by label alone. Empty when nothing
 * changed.
 */
export function getEventChangeSummary(
  before: DetailedCalendarEvent,
  after: DetailedCalendarEvent,
  options: EventChangeSummaryOptions,
): EventChangeSummaryRow[] {
  const rows: EventChangeSummaryRow[] = [];
  const add = (label: string, next: string, previous: string) => {
    if (next !== previous) rows.push({ label, after: next, before: previous });
  };
  const calendarName = (event: DetailedCalendarEvent) =>
    options.calendars.find((calendar) => calendar.id === event.calendarId)
      ?.name ??
    event.calendarId ??
    NO_VALUE_LABEL;
  const colorName = (event: DetailedCalendarEvent) =>
    event.color
      ? `${event.color.charAt(0).toUpperCase()}${event.color.slice(1)}`
      : "Default";

  add("Title", after.title, before.title);
  const timeChanged =
    after.start.getTime() !== before.start.getTime() ||
    after.end.getTime() !== before.end.getTime() ||
    Boolean(after.isAllDay) !== Boolean(before.isAllDay);
  if (timeChanged) {
    const withDate = !isSameDay(after.start, before.start);
    rows.push({
      label: "Time",
      after: formatSummaryTime(after, withDate, options),
      before: formatSummaryTime(before, withDate, options),
    });
  }
  add("Time zone", formatSummaryTimeZone(after), formatSummaryTimeZone(before));
  add(
    "Repeat",
    formatSummaryRepeat(after, options.locale),
    formatSummaryRepeat(before, options.locale),
  );
  add(
    "Location",
    after.location || NO_VALUE_LABEL,
    before.location || NO_VALUE_LABEL,
  );
  add(
    "Description",
    after.description || NO_VALUE_LABEL,
    before.description || NO_VALUE_LABEL,
  );
  add("Calendar", calendarName(after), calendarName(before));
  add("Color", colorName(after), colorName(before));

  const left = before as unknown as Record<string, unknown>;
  const right = after as unknown as Record<string, unknown>;
  for (const [key, label] of Object.entries(EVENT_FIELD_LABELS)) {
    if (isSameSummaryValue(left[key], right[key])) continue;
    rows.push({ label, after: null, before: null });
  }
  return rows;
}
