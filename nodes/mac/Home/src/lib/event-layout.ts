import {
  addMinutes,
  isSameDay,
  startOfDay,
  addDays,
  isWithinInterval,
  areIntervalsOverlapping,
  startOfMonth,
  endOfDay,
  endOfMonth,
  startOfWeek,
  endOfWeek,
  eachWeekOfInterval,
  eachDayOfInterval,
  getWeek,
  format,
  isToday,
  max,
  parse,
  differenceInCalendarDays,
} from "date-fns";
import type { Locale } from "date-fns";
import type {
  CalendarConfig,
  CalendarEvent,
  NewEventRange,
  PositionedEvent,
  VisibleRange,
  WeekDay,
  WeekStartsOn,
} from "@/components/week-view-types";

/** Length in minutes of the slot `getNewEventRange` returns for a point on a day column */
export const NEW_EVENT_DURATION_MINUTES = 60;

/**
 * Length in minutes of an event created by double-clicking an empty slot
 * when the provider's `defaultEventDuration` is not set: Notion Calendar's
 * default
 */
export const DEFAULT_EVENT_DURATION_MINUTES = 30;

/** Minutes in a full day: the bottom edge of the time grid, on the clock */
export const MINUTES_PER_DAY = 24 * 60;

/** Days in a week: the week view's default column count and prev/next step */
export const DAYS_PER_WEEK = 7;

/** Monday to Friday: the columns a full week shows with weekends hidden */
export const WEEKDAYS_PER_WEEK = 5;

/** Days the agenda lists, from its first day; also its prev/next step */
export const AGENDA_DAYS = 30;

/** Day counts the week view offers: the view switcher's and the command menu's choices */
export const NUMBER_OF_DAYS_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9];

/**
 * Hour heights in pixels that zooming the day and week views steps through,
 * from the most hours on screen to the fewest
 */
export const HOUR_HEIGHT_STEPS = [24, 32, 40, 48, 64, 80, 96, 128, 160];

/** Pixels two hour heights may differ by and still count as the same step */
const HOUR_HEIGHT_TOLERANCE = 0.5;

/**
 * The hour height one zoom step from `current`: the next of
 * `HOUR_HEIGHT_STEPS` above it (`"in"`, taller hours) or below it (`"out"`).
 * A height between two steps goes to the nearer one in that direction, and
 * the smallest and largest steps are the limits.
 */
export function getZoomedHourHeight(
  current: number,
  direction: "in" | "out",
): number {
  if (direction === "in") {
    const taller = HOUR_HEIGHT_STEPS.find(
      (step) => step > current + HOUR_HEIGHT_TOLERANCE,
    );
    return taller ?? HOUR_HEIGHT_STEPS[HOUR_HEIGHT_STEPS.length - 1];
  }
  // Not `findLast`: installed projects may not have ES2023's lib
  const shorter = HOUR_HEIGHT_STEPS.filter(
    (step) => step < current - HOUR_HEIGHT_TOLERANCE,
  );
  return shorter[shorter.length - 1] ?? HOUR_HEIGHT_STEPS[0];
}

/**
 * Format of a month cell's `data-date` attribute. A calendar date with no
 * time or offset, so it reads the same in every timezone and server-rendered
 * markup matches the client's.
 */
const CELL_DATE_FORMAT = "yyyy-MM-dd";

/** Formats a day as a month cell's `data-date` value ("2026-10-01"). */
export function formatCellDate(date: Date): string {
  return format(date, CELL_DATE_FORMAT);
}

/** Parses a month cell's `data-date` value into local midnight of that day. */
export function parseCellDate(value: string): Date {
  return parse(value, CELL_DATE_FORMAT, new Date());
}

/** Rounds a minute offset to the nearest `snapMinutes` increment. */
export function snapToGrid(minutes: number, snapMinutes: number): number {
  return Math.round(minutes / snapMinutes) * snapMinutes;
}

/**
 * Where a time dragged by `moved` minutes lands: on the nearest `snapMinutes`
 * step, or exactly where it was until it has gone half a step, so a press that
 * hardly moves changes nothing.
 */
export function snapMoved(
  minutes: number,
  moved: number,
  snapMinutes: number,
): number {
  if (Math.abs(moved) < snapMinutes / 2) return minutes;
  return snapToGrid(minutes + moved, snapMinutes);
}

/**
 * How far (px) a drag goes sideways before it can change the day, so one that
 * goes straight up or down keeps it however near the next column it started.
 */
export const SIDEWAYS_THRESHOLD_PX = 12;

const AUTO_SCROLL_ZONE_PX = 60;
const AUTO_SCROLL_MAX_SPEED = 12;
/** How far (px) a drag goes towards an edge before the grid can scroll */
const AUTO_SCROLL_THRESHOLD_PX = 12;

/**
 * How fast (px a frame, negative is up) the grid scrolls under a drag at `y`
 * of a view `height` tall. Near an edge, or past it, but only once the drag
 * went towards it from `pressedY`: a press on an event already there doesn't.
 */
export function getAutoScrollSpeed(
  y: number,
  pressedY: number,
  height: number,
): number {
  const up =
    Math.min(AUTO_SCROLL_ZONE_PX, pressedY - AUTO_SCROLL_THRESHOLD_PX) - y;
  const down =
    y -
    Math.max(height - AUTO_SCROLL_ZONE_PX, pressedY + AUTO_SCROLL_THRESHOLD_PX);
  if (up > 0) return (-AUTO_SCROLL_MAX_SPEED * up) / AUTO_SCROLL_ZONE_PX;
  if (down > 0) return (AUTO_SCROLL_MAX_SPEED * down) / AUTO_SCROLL_ZONE_PX;
  return 0;
}

/**
 * Where `date` falls on `day`'s clock, in minutes since midnight: 0 when it
 * is before that day, 1440 when it is after. On a day the clocks change this
 * is not the minutes elapsed since midnight. The hour labels, drag and resize
 * all go by the clock.
 */
export function getMinutesOnDay(date: Date, day: Date): number {
  const days = differenceInCalendarDays(date, day);
  if (days < 0) return 0;
  if (days > 0) return MINUTES_PER_DAY;
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * The time `minutes` after midnight on `day`, by the clock: 540 is 9:00 AM
 * even on a day the clocks change, and 1440 is the next midnight. A time the
 * clocks skip lands an hour later.
 */
export function atMinutesOfDay(day: Date, minutes: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes);
}

/**
 * Returns the start/end of the slot at `minutesFromMidnight` on a day
 * column: where a paste lands. The start snaps down to the `snapMinutes`
 * slot that contains the point, so the slot always covers it.
 * Near the end of the visible hours the start is clamped to the last full
 * event length, and near midnight the end is capped at the end of the day,
 * so the new event's end stays on the day that was clicked.
 */
export function getNewEventRange(
  day: Date,
  minutesFromMidnight: number,
  {
    snapMinutes,
    dayStartHour,
    dayEndHour,
  }: Pick<CalendarConfig, "snapMinutes" | "dayStartHour" | "dayEndHour">,
): { start: Date; end: Date } {
  const slotStart = Math.floor(minutesFromMidnight / snapMinutes) * snapMinutes;
  const startMinutes = Math.max(
    dayStartHour * 60,
    Math.min(slotStart, dayEndHour * 60 - NEW_EVENT_DURATION_MINUTES),
  );
  const start = atMinutesOfDay(day, startMinutes);
  const clockEnd = atMinutesOfDay(
    day,
    startMinutes + NEW_EVENT_DURATION_MINUTES,
  );
  // Inside the hour the clocks skip, both land on the same time
  const end =
    clockEnd > start ? clockEnd : addMinutes(start, NEW_EVENT_DURATION_MINUTES);
  if (isSameDay(start, end)) return { start, end };
  return { start, end: endOfDay(start) };
}

/** A point on the time grid: a day column and the minutes since its midnight */
export interface TimeGridPoint {
  /** The column's day */
  day: Date;
  /** Minutes since that day's midnight, by the clock; not snapped */
  minutes: number;
}

/** The config a new event's range is worked out from */
type NewEventRangeConfig = Pick<
  CalendarConfig,
  "snapMinutes" | "dayStartHour" | "dayEndHour" | "defaultEventDuration"
>;

/**
 * Returns the start/end of an event created by double-clicking a day column
 * at `minutesFromMidnight`. As in Notion Calendar, the start snaps to the
 * nearest `snapMinutes` step and the event is `defaultEventDuration` long.
 * Near the end of the visible hours the start is pulled back so the whole
 * event fits, and the end never leaves the day that was clicked.
 */
export function getClickedEventRange(
  day: Date,
  minutesFromMidnight: number,
  {
    snapMinutes,
    dayStartHour,
    dayEndHour,
    defaultEventDuration,
  }: NewEventRangeConfig,
): NewEventRange {
  const visibleStart = dayStartHour * 60;
  const visibleEnd = dayEndHour * 60;
  // Never longer than the visible hours, never shorter than one step
  const duration = Math.max(
    snapMinutes,
    Math.min(defaultEventDuration, visibleEnd - visibleStart),
  );
  const startMinutes = Math.max(
    visibleStart,
    Math.min(
      snapToGrid(minutesFromMidnight, snapMinutes),
      visibleEnd - duration,
    ),
  );
  const start = atMinutesOfDay(day, startMinutes);
  const clockEnd = atMinutesOfDay(day, startMinutes + duration);
  // Inside the hour the clocks skip, both land on the same time
  const end = clockEnd > start ? clockEnd : addMinutes(start, duration);
  return { start, end };
}

/**
 * Returns the start/end of an event drawn by pressing the time grid at
 * `anchor` and dragging to `pointer`. Both ends snap to the nearest
 * `snapMinutes` step and stay inside the visible hours. The anchor stays
 * put: dragging up, or back to an earlier day, moves the start instead of
 * the end. A drag onto another day column spans the days between. On one
 * day the range is at least one step long, on the side the pointer is on.
 */
export function getDrawnEventRange(
  anchor: TimeGridPoint,
  pointer: TimeGridPoint,
  {
    snapMinutes,
    dayStartHour,
    dayEndHour,
  }: Pick<CalendarConfig, "snapMinutes" | "dayStartHour" | "dayEndHour">,
): NewEventRange {
  const visibleStart = dayStartHour * 60;
  const visibleEnd = dayEndHour * 60;
  const snap = (minutes: number) =>
    Math.max(
      visibleStart,
      Math.min(snapToGrid(minutes, snapMinutes), visibleEnd),
    );
  const anchorMinutes = snap(anchor.minutes);
  const pointerMinutes = snap(pointer.minutes);
  const dayDelta = differenceInCalendarDays(pointer.day, anchor.day);

  if (dayDelta > 0) {
    return {
      start: atMinutesOfDay(anchor.day, anchorMinutes),
      end: atMinutesOfDay(pointer.day, pointerMinutes),
    };
  }
  if (dayDelta < 0) {
    return {
      start: atMinutesOfDay(pointer.day, pointerMinutes),
      end: atMinutesOfDay(anchor.day, anchorMinutes),
    };
  }

  // One day: keep at least one step, without leaving the visible hours
  const step = Math.min(snapMinutes, visibleEnd - visibleStart);
  const isForward = pointer.minutes >= anchor.minutes;
  let startMinutes = Math.min(anchorMinutes, pointerMinutes);
  let endMinutes = Math.max(anchorMinutes, pointerMinutes);
  if (endMinutes - startMinutes < step) {
    if (isForward) endMinutes = startMinutes + step;
    else startMinutes = endMinutes - step;
  }
  if (endMinutes > visibleEnd) {
    endMinutes = visibleEnd;
    startMinutes = visibleEnd - step;
  }
  if (startMinutes < visibleStart) {
    startMinutes = visibleStart;
    endMinutes = visibleStart + step;
  }
  const start = atMinutesOfDay(anchor.day, startMinutes);
  const clockEnd = atMinutesOfDay(anchor.day, endMinutes);
  // Inside the hour the clocks skip, both land on the same time
  const end = clockEnd > start ? clockEnd : addMinutes(start, step);
  return { start, end };
}

/**
 * Where a timed range falls in a day column: `top` and `height` as
 * percentages of the visible hours (`dayStartHour` to `dayEndHour`), clipped
 * to them. `null` when the range doesn't reach that day's visible hours.
 */
export function getDaySegmentPosition(
  range: Pick<CalendarEvent, "start" | "end">,
  day: Date,
  {
    dayStartHour,
    dayEndHour,
  }: Pick<CalendarConfig, "dayStartHour" | "dayEndHour">,
): { top: number; height: number } | null {
  const visibleStart = dayStartHour * 60;
  const visibleEnd = dayEndHour * 60;
  const startMinutes = Math.max(
    getMinutesOnDay(range.start, day),
    visibleStart,
  );
  const endMinutes = Math.min(getMinutesOnDay(range.end, day), visibleEnd);
  if (endMinutes <= startMinutes) return null;
  const visibleMinutes = visibleEnd - visibleStart;
  return {
    top: ((startMinutes - visibleStart) / visibleMinutes) * 100,
    height: ((endMinutes - startMinutes) / visibleMinutes) * 100,
  };
}

/**
 * Returns the whole-day range of an all-day event created on `anchorDay`,
 * or drawn from it to `day` in either direction: midnight of the first day
 * to midnight of the last, as all-day events are stored.
 */
export function getAllDayEventRange(
  anchorDay: Date,
  day: Date = anchorDay,
): NewEventRange {
  const first = startOfDay(anchorDay <= day ? anchorDay : day);
  const last = startOfDay(anchorDay <= day ? day : anchorDay);
  return { start: first, end: last, isAllDay: true };
}

/**
 * The day an event created from the keyboard (C, or "Create event...") goes
 * on, as in Notion Calendar: the day Go to date just highlighted, else today,
 * when on screen (`range`, end exclusive), else `firstDay`
 */
export function getNextSlotDay({
  range,
  today,
  highlightedDate,
  firstDay,
}: {
  range: VisibleRange;
  today: Date;
  highlightedDate: Date | null;
  firstDay: Date;
}): Date {
  const isOnScreen = (day: Date) => day >= range.start && day < range.end;
  if (highlightedDate && isOnScreen(highlightedDate)) return highlightedDate;
  if (isOnScreen(today)) return today;
  return firstDay;
}

/** Minutes the C key's new event rounds the time of day up to: the next half hour, as in Notion Calendar */
export const NEXT_SLOT_MINUTES = 30;

/**
 * Returns the start/end of an event created from the keyboard (C, or
 * "Create event..."): on `day`, at `now`'s time of day rounded up to the
 * next half hour, `defaultEventDuration` long, kept inside the visible hours
 * and the day like a double-clicked slot (`getClickedEventRange`)
 */
export function getNextSlotEventRange(
  day: Date,
  now: Date,
  config: NewEventRangeConfig,
): NewEventRange {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const nextSlot = Math.ceil(minutes / NEXT_SLOT_MINUTES) * NEXT_SLOT_MINUTES;
  return getClickedEventRange(day, nextSlot, config);
}

/**
 * Returns true when a timed event reaches into a day after the one it starts
 * on. An end at midnight is the end of the day before: 11 PM to 12 AM is one
 * day.
 */
export function isMultiDayEvent(event: CalendarEvent): boolean {
  if (event.isAllDay) {
    return false;
  }
  const { first, last } = getEventDayRange(event);
  return first.getTime() !== last.getTime();
}

/**
 * Filters events for a specific day (excluding all-day and multi-day events)
 */
export function getEventsForDay(
  events: CalendarEvent[],
  day: WeekDay,
): CalendarEvent[] {
  const dayStart = startOfDay(day.date);
  const dayEnd = addDays(dayStart, 1);

  return events.filter((event) => {
    if (event.isAllDay || isMultiDayEvent(event)) {
      return false;
    }
    // Event spans this day if it starts before day end AND ends after day start
    return event.start < dayEnd && event.end > dayStart;
  });
}

/**
 * Gets all-day events that span a specific day
 */
export function getAllDayEventsForDay(
  events: CalendarEvent[],
  day: WeekDay,
): CalendarEvent[] {
  return events.filter((event) => {
    if (!event.isAllDay) {
      return false;
    }
    const dayStart = startOfDay(day.date);
    const dayEnd = new Date(dayStart);
    dayEnd.setHours(23, 59, 59, 999);

    return (
      isWithinInterval(dayStart, { start: event.start, end: event.end }) ||
      isSameDay(event.start, day.date) ||
      isSameDay(event.end, day.date)
    );
  });
}

/** How much of the day's width an event reaches under the one beside it, in percent */
export const EVENT_OVERLAP_PERCENT = 8;

/** Minutes the shortest block on the time grid is tall: its 20px, at 48px an hour */
const SHORTEST_BLOCK_MINUTES = 25;

/** The time an event's block covers, which for a short one is longer than the event */
const blockInterval = ({ start, end }: CalendarEvent) => ({
  start,
  end: max([end, addMinutes(start, SHORTEST_BLOCK_MINUTES)]),
});

/**
 * Checks if the blocks of two events would cover each other
 */
function eventsOverlap(a: CalendarEvent, b: CalendarEvent): boolean {
  return areIntervalsOverlapping(blockInterval(a), blockInterval(b));
}

/**
 * Groups overlapping events into columns
 */
function assignColumns(
  events: CalendarEvent[],
): Map<string, { column: number; totalColumns: number }> {
  const columnAssignments = new Map<
    string,
    { column: number; totalColumns: number }
  >();

  if (events.length === 0) {
    return columnAssignments;
  }

  // Sort events by start time, then by duration (longer first)
  const sortedEvents = [...events].sort((a, b) => {
    const startDiff = a.start.getTime() - b.start.getTime();
    if (startDiff !== 0) {
      return startDiff;
    }
    // Longer events first
    const durationA = a.end.getTime() - a.start.getTime();
    const durationB = b.end.getTime() - b.start.getTime();
    return durationB - durationA;
  });

  // Find groups of overlapping events
  const groups: CalendarEvent[][] = [];
  const processed = new Set<string>();

  for (const event of sortedEvents) {
    if (processed.has(event.id)) {
      continue;
    }

    const group: CalendarEvent[] = [event];
    processed.add(event.id);

    // Find all events that overlap with any event in the group
    let foundNew = true;
    while (foundNew) {
      foundNew = false;
      for (const otherEvent of sortedEvents) {
        if (processed.has(otherEvent.id)) {
          continue;
        }
        const overlapsWithGroup = group.some((groupEvent) =>
          eventsOverlap(groupEvent, otherEvent),
        );
        if (!overlapsWithGroup) {
          continue;
        }
        group.push(otherEvent);
        processed.add(otherEvent.id);
        foundNew = true;
      }
    }

    groups.push(group);
  }

  // Assign columns within each group
  for (const group of groups) {
    const columns: CalendarEvent[][] = [];

    // Sort group by start time
    group.sort((a, b) => a.start.getTime() - b.start.getTime());

    for (const event of group) {
      // Find the first column where this event doesn't overlap with existing events
      let placed = false;
      for (let colIndex = 0; colIndex < columns.length; colIndex++) {
        const column = columns[colIndex];
        const overlapsWithColumn = column.some((colEvent) =>
          eventsOverlap(colEvent, event),
        );
        if (overlapsWithColumn) {
          continue;
        }
        column.push(event);
        columnAssignments.set(event.id, { column: colIndex, totalColumns: 0 });
        placed = true;
        break;
      }

      if (placed) {
        continue;
      }

      // Create new column
      columns.push([event]);
      columnAssignments.set(event.id, {
        column: columns.length - 1,
        totalColumns: 0,
      });
    }

    // Update total columns for all events in group
    const totalColumns = columns.length;
    for (const event of group) {
      const assignment = columnAssignments.get(event.id);
      if (!assignment) {
        continue;
      }
      assignment.totalColumns = totalColumns;
    }
  }

  return columnAssignments;
}

/**
 * Calculates positioned events for rendering in the grid. `top` and
 * `height` are percentages of the visible hours (`dayStartHour` to
 * `dayEndHour`): events reaching past them are clipped to the edges, and
 * events entirely outside them are left out.
 * @param rightGapPercent - right gap in percentage. Defaults to 8.
 *   Pass 0 for day view so events fill the full column width.
 */
export function calculatePositionedEvents(
  events: CalendarEvent[],
  day: WeekDay,
  {
    dayStartHour,
    dayEndHour,
  }: Pick<CalendarConfig, "dayStartHour" | "dayEndHour">,
  rightGapPercent = 8,
): PositionedEvent[] {
  const dayStart = startOfDay(day.date);
  const nextDayMidnight = addDays(dayStart, 1);
  const visibleStartMinutes = dayStartHour * 60;
  const visibleEndMinutes = dayEndHour * 60;
  const visibleMinutes = visibleEndMinutes - visibleStartMinutes;
  const visibleStart = atMinutesOfDay(dayStart, visibleStartMinutes);
  const visibleEnd = atMinutesOfDay(dayStart, visibleEndMinutes);

  const dayEvents = getEventsForDay(events, day).filter(
    (event) => event.start < visibleEnd && event.end > visibleStart,
  );

  if (dayEvents.length === 0) {
    return [];
  }

  const columnAssignments = assignColumns(dayEvents);

  return dayEvents.map((event) => {
    const assignment = columnAssignments.get(event.id) ?? {
      column: 0,
      totalColumns: 1,
    };

    // Clock times of the start and end on this day, clamped to the visible hours
    const startMinutes = Math.max(
      getMinutesOnDay(event.start, dayStart),
      visibleStartMinutes,
    );
    const endMinutes = Math.min(
      getMinutesOnDay(event.end, dayStart),
      visibleEndMinutes,
    );

    // Calculate top position (percentage from the first visible hour)
    const top = ((startMinutes - visibleStartMinutes) / visibleMinutes) * 100;

    // Calculate height (percentage of the visible hours). Inside the hour the
    // clocks repeat, an event can end before it starts on the clock.
    const height =
      (Math.max(endMinutes - startMinutes, 0) / visibleMinutes) * 100;

    // Determine segment position for multi-day events
    const startsOnDay = isSameDay(event.start, dayStart);
    const endsOnDay = event.end <= nextDayMidnight;
    let segmentPosition: "start" | "middle" | "end" | "full" = "full";
    if (startsOnDay && !endsOnDay) {
      segmentPosition = "start";
    } else if (!startsOnDay && endsOnDay) {
      segmentPosition = "end";
    } else if (!startsOnDay && !endsOnDay) {
      segmentPosition = "middle";
    }

    // Calculate left and width based on column assignment
    // Events cascade with overlap - leftmost event has no gap, rightmost has gap
    const rightGap = rightGapPercent;
    const overlapAmount = EVENT_OVERLAP_PERCENT;
    const { column, totalColumns } = assignment;

    let left: number;
    let width: number;

    if (totalColumns === 1) {
      // Single event: full width with right gap
      left = 0;
      width = 100 - rightGap;
    } else {
      // Multiple overlapping events
      // Formula: n * eventWidth - (n-1) * overlap = availableWidth
      // So: eventWidth = (availableWidth + (n-1) * overlap) / n
      const eventWidth =
        (100 - rightGap + overlapAmount * (totalColumns - 1)) / totalColumns;

      left = column * (eventWidth - overlapAmount);

      if (column === totalColumns - 1) {
        // Last event: fill to end (has the right gap)
        width = 100 - rightGap - left;
      } else {
        // Other events extend under the next one (no gap)
        width = eventWidth;
      }
    }

    return {
      event,
      top,
      height,
      left,
      width,
      column: assignment.column,
      totalColumns: assignment.totalColumns,
      segmentPosition,
    };
  });
}

/**
 * Groups all-day events by their visual row (for stacking)
 */
export interface AllDayEventRow {
  event: CalendarEvent;
  startColumn: number;
  endColumn: number;
  row: number;
}

export function calculateAllDayEventRows(
  events: CalendarEvent[],
  days: WeekDay[],
): AllDayEventRow[] {
  const allDayEvents = events.filter((e) => e.isAllDay || isMultiDayEvent(e));

  if (allDayEvents.length === 0) {
    return [];
  }

  // Sort by start date, then by duration (longer first)
  const sortedEvents = [...allDayEvents].sort((a, b) => {
    const startDiff = a.start.getTime() - b.start.getTime();
    if (startDiff !== 0) {
      return startDiff;
    }
    const durationA = a.end.getTime() - a.start.getTime();
    const durationB = b.end.getTime() - b.start.getTime();
    return durationB - durationA;
  });

  const rows: AllDayEventRow[] = [];
  const occupiedRows: Map<number, { start: number; end: number }[]> = new Map();

  for (const event of sortedEvents) {
    // Find start and end columns
    let startColumn = -1;
    let endColumn = -1;

    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      const dayStart = startOfDay(day.date);

      if (
        isSameDay(event.start, day.date) ||
        (event.start <= dayStart && event.end >= dayStart)
      ) {
        if (startColumn === -1) {
          startColumn = i;
        }
        endColumn = i;
      }
    }

    if (startColumn === -1) {
      continue;
    }

    // Find the first row where this event fits
    let targetRow = 0;
    let foundRow = false;

    while (!foundRow) {
      const rowOccupied = occupiedRows.get(targetRow) ?? [];
      const hasConflict = rowOccupied.some(
        (occupied) =>
          !(endColumn < occupied.start || startColumn > occupied.end),
      );

      if (!hasConflict) {
        foundRow = true;
        break;
      }

      targetRow++;
    }

    // Mark the row as occupied
    const rowOccupied = occupiedRows.get(targetRow) ?? [];
    rowOccupied.push({ start: startColumn, end: endColumn });
    occupiedRows.set(targetRow, rowOccupied);

    rows.push({
      event,
      startColumn,
      endColumn,
      row: targetRow,
    });
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Month-view utilities
// ---------------------------------------------------------------------------

/** Week rows the month view shows at once */
export const MONTH_VIEW_ROWS = 6;

/** Height of an event, a bar and "N more" in the month grid (px), drawn and laid out */
export const MONTH_EVENT_HEIGHT = 16;

/** Space between two rows in a month cell (px) */
export const MONTH_EVENT_GAP = 1;

/** Height of the day number's line in a month cell (px) */
export const MONTH_DAY_HEADER_HEIGHT = 23;

/** Space under a month cell's last row (px) */
export const MONTH_CELL_PADDING_BOTTOM = 2;

/** Bottom border of a month cell (px) */
const MONTH_CELL_BORDER = 1;

/** Minimum visible event slots per month cell (just "+N more" at smallest) */
const MIN_MONTH_SLOTS = 1;

/**
 * One week row inside the month grid.
 */
export interface MonthWeekRow {
  weekNumber: number;
  days: WeekDay[];
}

/**
 * A single slot inside a month day cell.
 *
 * - `event-bar`  — a multi-day/all-day event bar that may span multiple columns
 * - `event-item` — a single-day timed event (dot + title)
 * - `more`       — the "+N more" overflow indicator
 * - `spacer`     — an empty placeholder to keep slot indices aligned
 */
export type MonthCellSlot =
  | {
      type: "event-bar";
      event: CalendarEvent;
      colSpan: number;
      /** The first bar drawn of an event, where its details open */
      isFirst: boolean;
      roundedLeft: boolean;
      roundedRight: boolean;
    }
  | { type: "event-item"; event: CalendarEvent }
  | { type: "more"; count: number }
  | { type: "spacer" };

/**
 * Fully resolved layout for a single day cell in the month grid.
 *
 * `barSlots` — spanning (multi-day/all-day) event bars, alignment spacers, and
 *              what `eventSlots` has no room for in the gaps between bars.
 *              Rendered in a non-clipping container so bars can overflow
 *              horizontally to span adjacent columns.
 * `eventSlots` — timed single-day events and the "+N more" indicator.
 *               Rendered in an overflow-hidden container.
 */
export interface MonthDayCellLayout {
  date: Date;
  barSlots: MonthCellSlot[];
  eventSlots: MonthCellSlot[];
}

/**
 * Generates the month grid rows for a given date.
 *
 * Returns 4-6 week rows, each containing 7 `WeekDay` objects.
 * The grid always starts on `weekStartsOn` and includes leading/trailing
 * days from adjacent months so every row is complete.
 */
export function generateMonthGrid(
  currentDate: Date,
  weekStartsOn: WeekStartsOn,
  locale: Locale,
): MonthWeekRow[] {
  const monthStart = startOfMonth(currentDate);
  const monthEnd = endOfMonth(currentDate);

  const gridStart = startOfWeek(monthStart, { weekStartsOn });
  const gridEnd = endOfWeek(monthEnd, { weekStartsOn });

  const weekStarts = eachWeekOfInterval(
    { start: gridStart, end: gridEnd },
    { weekStartsOn },
  );

  return weekStarts.map((weekStart) => {
    const weekEnd = endOfWeek(weekStart, { weekStartsOn });
    const daysInWeek = eachDayOfInterval({ start: weekStart, end: weekEnd });

    const days: WeekDay[] = daysInWeek.map((day) => ({
      date: day,
      dayName: format(day, "EEE", { locale }),
      dayNumber: day.getDate(),
      isToday: isToday(day),
    }));

    return {
      weekNumber: getWeek(weekStart, { weekStartsOn, locale }),
      days,
    };
  });
}

/**
 * Generates `count` consecutive MonthWeekRows starting from the week
 * containing `startDate`. Used as the base grid for the month view
 * so it can scroll row-by-row without anchoring to a calendar month.
 */
export function generateConsecutiveWeeks(
  startDate: Date,
  count: number,
  weekStartsOn: WeekStartsOn,
  locale: Locale,
): MonthWeekRow[] {
  const firstWeekStart = startOfWeek(startDate, { weekStartsOn });
  return Array.from({ length: count }, (_, i) =>
    generateWeekRow(addDays(firstWeekStart, i * 7), weekStartsOn, locale),
  );
}

/**
 * Generates a single MonthWeekRow for the week containing the given date.
 * Used by vertical scroll to extend the buffer one row at a time.
 */
export function generateWeekRow(
  date: Date,
  weekStartsOn: WeekStartsOn,
  locale: Locale,
): MonthWeekRow {
  const weekStart = startOfWeek(date, { weekStartsOn });
  const weekEnd = endOfWeek(weekStart, { weekStartsOn });
  const daysInWeek = eachDayOfInterval({ start: weekStart, end: weekEnd });

  const days: WeekDay[] = daysInWeek.map((day) => ({
    date: day,
    dayName: format(day, "EEE", { locale }),
    dayNumber: day.getDate(),
    isToday: isToday(day),
  }));

  return {
    weekNumber: getWeek(weekStart, { weekStartsOn, locale }),
    days,
  };
}

/**
 * Returns how many rows fit in a month cell of the given pixel height, at
 * least `MIN_MONTH_SLOTS`.
 */
export function getMonthSlotCount(cellHeight: number): number {
  const usable = cellHeight - MONTH_DAY_HEADER_HEIGHT - MONTH_CELL_PADDING_BOTTOM - MONTH_CELL_BORDER;
  // The last row has no gap after it
  const rows = Math.floor((usable + MONTH_EVENT_GAP) / (MONTH_EVENT_HEIGHT + MONTH_EVENT_GAP));
  return Math.max(MIN_MONTH_SLOTS, rows);
}

/**
 * Computes the full layout (slot arrays) for every day cell in the month grid.
 *
 * The algorithm processes one week row at a time so that spanning events keep
 * a stable slot index across columns.  Timed (single-day) events fill the
 * remaining slots.  On a day with more events than `maxSlots`, "N more" takes
 * a slot and counts the events not drawn; a bar stops there and goes on after.
 *
 * The returned Map is keyed by `startOfDay(date).toISOString()`.
 */
export function calculateMonthCellLayout(
  weekRows: MonthWeekRow[],
  events: CalendarEvent[],
  maxSlots: number,
): Map<string, MonthDayCellLayout> {
  const result = new Map<string, MonthDayCellLayout>();
  const drawn = new Set<string>();

  for (const row of weekRows) {
    const rowStart = startOfDay(row.days[0].date);
    const rowEnd = addDays(startOfDay(row.days[row.days.length - 1].date), 1);

    // ---- 1. Identify spanning events (all-day OR multi-day) that overlap this week row ----
    const spanningEvents = events.filter((ev) => {
      if (!ev.isAllDay && !isMultiDayEvent(ev)) {
        return false;
      }
      const evStart = startOfDay(ev.start);
      const evEnd = ev.isAllDay ? addDays(startOfDay(ev.end), 1) : ev.end;
      return evStart < rowEnd && evEnd > rowStart;
    });

    // Sort: longest first, then alphabetically by title
    spanningEvents.sort((a, b) => {
      const durA = a.end.getTime() - a.start.getTime();
      const durB = b.end.getTime() - b.start.getTime();
      if (durB !== durA) {
        return durB - durA;
      }
      return a.title.localeCompare(b.title);
    });

    // ---- 2. Collect timed (single-day) events per column ----
    const timedByCol: CalendarEvent[][] = row.days.map(() => []);
    for (const ev of events) {
      if (ev.isAllDay || isMultiDayEvent(ev)) {
        continue;
      }
      for (let col = 0; col < row.days.length; col++) {
        const dayStart = startOfDay(row.days[col].date);
        const dayEnd = addDays(dayStart, 1);
        if (ev.start < dayEnd && ev.end > dayStart) {
          timedByCol[col].push(ev);
        }
      }
    }
    // Sort each column's timed events by start time
    for (const colEvents of timedByCol) {
      colEvents.sort((a, b) => a.start.getTime() - b.start.getTime());
    }

    // ---- 3. Give each spanning event one row for the whole week ----
    const spans = spanningEvents.map((event) => {
      const evStart = startOfDay(event.start);
      const evEnd = event.isAllDay ? addDays(startOfDay(event.end), 1) : event.end;
      const cols = row.days.flatMap(({ date }, col) =>
        evStart < addDays(startOfDay(date), 1) && evEnd > startOfDay(date) ? [col] : [],
      );
      return { event, evEnd, cols };
    });
    const totals = row.days.map(
      (_, col) => timedByCol[col].length + spans.filter(({ cols }) => cols.includes(col)).length,
    );
    // bars[col][slot]: the spanning event drawn there. A day with too many
    // events keeps its last slot for "more".
    const bars = totals.map((total) =>
      new Array<(typeof spans)[number] | undefined>(total > maxSlots ? maxSlots - 1 : maxSlots).fill(undefined),
    );
    for (const span of spans) {
      // The first slot free on all its days, or else on most of them. The
      // days where that slot is taken count the event in "more".
      let shownCols: number[] = [];
      let slot = 0;
      for (let i = 0; i < maxSlots && shownCols.length < span.cols.length; i++) {
        const free = span.cols.filter((col) => i < bars[col].length && !bars[col][i]);
        if (free.length > shownCols.length) {
          shownCols = free;
          slot = i;
        }
      }
      for (const col of shownCols) bars[col][slot] = span;
    }

    // ---- 4. Build slots for each day cell ----
    for (let col = 0; col < row.days.length; col++) {
      const day = row.days[col];
      const timedEvents = timedByCol[col];
      const taken = bars[col].flatMap((span, slot) => (span ? [slot] : []));
      const free = maxSlots - taken.length;
      // Fewer slots than events, or a bar that found no slot
      const hides = totals[col] > maxSlots || totals[col] > taken.length + timedEvents.length;
      const timedToShow = hides ? timedEvents.slice(0, free - 1) : timedEvents;
      const items: MonthCellSlot[] = timedToShow.map((event) => ({ type: "event-item", event }));
      if (hides) items.push({ type: "more", count: totals[col] - taken.length - timedToShow.length });

      // They go under the bars, and into the gaps between bars only when there
      // is no room left below
      const barCount = (taken.at(-1) ?? -1) + 1;
      const gapItems = items.splice(0, Math.max(0, items.length - (maxSlots - barCount)));
      const firstGapFilled = barCount - taken.length - gapItems.length;
      let gap = 0;

      const barSlots = Array.from({ length: barCount }, (_, slot): MonthCellSlot => {
        const span = bars[col][slot];
        if (!span) return gapItems[gap++ - firstGapFilled] ?? { type: "spacer" };
        // The bar is drawn from its first day, over the days after it
        if (bars[col - 1]?.[slot] === span) return { type: "spacer" };
        let endCol = col;
        while (bars[endCol + 1]?.[slot] === span) endCol++;
        const isFirst = !drawn.has(span.event.id);
        drawn.add(span.event.id);
        return {
          type: "event-bar",
          event: span.event,
          colSpan: endCol - col + 1,
          isFirst,
          roundedLeft: isSameDay(span.event.start, day.date) || col === 0,
          roundedRight:
            span.evEnd <= addDays(startOfDay(row.days[endCol].date), 1) || endCol === row.days.length - 1,
        };
      });

      result.set(startOfDay(day.date).toISOString(), { date: day.date, barSlots, eventSlots: items });
    }
  }

  return result;
}

/** First and last day an event covers, at the start of each day */
export function getEventDayRange(event: CalendarEvent): {
  first: Date;
  last: Date;
} {
  const first = startOfDay(event.start);
  // All-day events end on the start of their last day. A timed event that
  // ends at midnight doesn't reach into the day that starts then.
  if (event.isAllDay || event.end <= event.start) {
    return { first, last: startOfDay(event.end) };
  }
  return { first, last: startOfDay(new Date(event.end.getTime() - 1)) };
}
