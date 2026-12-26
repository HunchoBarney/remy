"use client";

import { addDays, format, isSameDay } from "date-fns";
import type { Locale } from "date-fns";
import * as React from "react";

import { cn } from "@/lib/utils";
import {
  WEEKDAYS_PER_WEEK,
  addShownDays,
  countShownDaysBetween,
  filterDeclinedEvents,
  formatHourLabel,
  formatTimeOfDayLabel,
  getPeriodStart,
  getShownDays,
  getVisibleDayCount,
  getWeekViewStepDays,
  isMultiDayEvent,
} from "@/lib/event-utils";
import {
  getSecondaryTimeAxisInstant,
  getTimeZoneOffsetDifference,
  getViewerTimeZone,
} from "@/lib/time-zones";
import { getTimeZoneLabel } from "@/lib/timezone-label";
import { expandRecurringEvents } from "@/lib/recurrence";
import { useHorizontalScroll } from "@/hooks/use-horizontal-scroll";
import { useEventKeyboard } from "@/hooks/use-event-keyboard";
import { useEventDrag } from "@/hooks/use-event-drag";
import { useEventDraw } from "@/hooks/use-event-draw";
import { useEventResize } from "@/hooks/use-event-resize";
import { useAllDayResize } from "@/hooks/use-all-day-resize";
import { useDayRangeDraw } from "@/hooks/use-day-range-draw";
import { useToday } from "@/hooks/use-now";
import { useTimeZoneLabel } from "@/hooks/use-timezone-label";
import type {
  CalendarConfig,
  CalendarContextValue,
  CalendarEvent,
  HourCycle,
  HourSlot,
  NewEventRange,
  TimeGridProps,
  TimeGridView,
  TimeZoneAxisColumn,
  WeekDay,
} from "./week-view-types";
import {
  useCalendar,
  useCalendarConfig,
  useCalendarSeriesScope,
  useCalendarViewSync,
} from "./calendar-provider";
import { EventSeriesScopeDialog } from "./event-series-scope-dialog";
import { WeekViewAllDayRow } from "./week-view-all-day-row";
import { CalendarDayHeaders } from "./calendar-day-headers";
import { WeekViewGrid } from "./week-view-grid";
import { TIME_AXIS_WIDTH, WeekViewTimeAxis } from "./week-view-time-axis";
import { WeekViewTimeIndicator } from "./week-view-time-indicator";
import { usePeopleInTimeGrid } from "./week-view-people";
import {
  CalendarPopoverBoundaryProvider,
  isEventInsideCalendarPopover,
} from "./calendar-popover-context";
import { CalendarLoadingBar } from "./calendar-loading-bar";
import { EventDraftPopover } from "./event-draft";
import { AvailabilityLayer } from "./availability-layer";
import { useScheduling } from "./scheduling-provider";
import { AddTimeZoneButton, TimeZoneAxisLabel } from "./time-zone-axis-label";

/**
 * Smallest hour height the default size fills the screen with, in pixels.
 * Zooming out (the provider's `hourHeight`) goes below it.
 */
const MIN_HOUR_HEIGHT = 48;

/** Hour labels of an additional time zone column before they're known (on the server and during hydration) */
const NO_LABELS: string[] = [];

/** One additional column of the time axis, left of the calendar's own */
interface ExtraAxisColumn extends TimeZoneAxisColumn {
  /** The time its zone's clock shows at each hour row, in order */
  hourLabels: string[];
}

/** Buffer days per view mode (each side, for horizontal scroll) */
const BUFFER_DAYS_BY_VIEW: Record<TimeGridView, number> = {
  day: 1,
  week: 7,
};

/** Buffer extension step size per view mode */
const BUFFER_STEP_BY_VIEW: Record<TimeGridView, number> = {
  day: 1,
  week: 7,
};

/** Days the day view moves when a drag or resize is held at its side edge */
const DAY_VIEW_EDGE_NAV_DAYS = 7;

/** Days in a week: a drag held at the edge of a full week moves this far */
const DAYS_PER_WEEK = 7;

/**
 * Generates `count` WeekDay objects from the given date: consecutive days,
 * or weekdays only while weekends are hidden.
 * Note: isToday is added separately from the shared `useToday` clock, so it
 * stays correct across midnight and is never computed on the server
 */
function generateWeekDays(
  startDate: Date,
  count: number,
  showWeekends: boolean,
  locale: Locale,
): Omit<WeekDay, "isToday">[] {
  return getShownDays(startDate, count, showWeekends).map((date) => ({
    date,
    dayName: format(date, "EEE", { locale }),
    dayNumber: date.getDate(),
  }));
}

/**
 * Generates an extended array of days including buffer days on both sides
 * for smooth horizontal scroll transitions. While weekends are hidden, the
 * buffer holds weekdays too, so scrolling steps over the weekend.
 */
function generateBufferedDays(
  startDate: Date,
  bufferDays: number,
  visibleDays: number,
  showWeekends: boolean,
  locale: Locale,
): Omit<WeekDay, "isToday">[] {
  return generateWeekDays(
    addShownDays(startDate, -bufferDays, showWeekends),
    visibleDays + bufferDays * 2,
    showWeekends,
    locale,
  );
}

/**
 * Generates an HourSlot for each visible hour, from `dayStartHour` up to
 * (not including) `dayEndHour`
 */
function generateHours(
  dayStartHour: number,
  dayEndHour: number,
  hourCycle: HourCycle,
  locale: Locale,
): HourSlot[] {
  return Array.from({ length: dayEndHour - dayStartHour }, (_, i) => {
    const hour = dayStartHour + i;
    return { hour, label: formatHourLabel(hour, hourCycle, locale) };
  });
}

/** Marks the day matching `today` (none while `today` is unknown). */
function withIsToday(
  days: Omit<WeekDay, "isToday">[],
  today: Date | null,
): WeekDay[] {
  return days.map((day) => ({
    ...day,
    isToday: today !== null && isSameDay(day.date, today),
  }));
}

function useTimeAxis(
  { timeZones, travelTimeZone }: CalendarContextValue,
  {
    dayStartHour,
    dayEndHour,
    hourCycle,
    locale,
    secondaryTimeZones,
    timeZone,
  }: CalendarConfig,
  baseDays: Omit<WeekDay, "isToday">[],
  today: Date | null,
) {
  /**
   * Zones of the columns left of the calendar's own: the additional ones,
   * then the home zone while travelling (`null`: the viewer's, unknown
   * until hydration)
   */
  const extraZones = React.useMemo(
    () =>
      travelTimeZone
        ? [
            // The zone travelled to has its own column
            ...secondaryTimeZones.filter((zone) => zone !== travelTimeZone),
            timeZones.primary ?? null,
          ]
        : secondaryTimeZones,
    [secondaryTimeZones, travelTimeZone, timeZones.primary],
  );
  /** Width of the time axis: one column per zone */
  const timeAxisWidth = TIME_AXIS_WIDTH * (extraZones.length + 1);

  const hours = React.useMemo(
    () => generateHours(dayStartHour, dayEndHour, hourCycle, locale),
    [dayStartHour, dayEndHour, hourCycle, locale],
  );

  // Each additional column: its zone's short label, and the time its clock
  // shows at each hour row. Both depend on the hour rows' zone (the
  // calendar's, else the viewer's), so like that zone's own label they stay
  // blank on the server and during hydration (`today` is null until then).
  // The offset is read at noon on today, or on the first day shown when
  // today isn't on screen.
  const extraColumns = React.useMemo<ExtraAxisColumn[]>(() => {
    const kind = (index: number) =>
      travelTimeZone && index === extraZones.length - 1 ? "home" : "secondary";
    if (today === null) {
      return extraZones.map((zone, index) => ({
        timeZone: zone ?? "",
        kind: kind(index),
        label: "",
        hourLabels: NO_LABELS,
      }));
    }
    const viewerTimeZone = getViewerTimeZone();
    const primaryTimeZone = timeZone ?? viewerTimeZone;
    const instant = getSecondaryTimeAxisInstant(
      baseDays.map((day) => day.date),
      today,
      primaryTimeZone,
    );
    return extraZones.map((zone, index) => {
      const columnZone = zone ?? viewerTimeZone;
      const offsetMinutes = getTimeZoneOffsetDifference(
        instant,
        primaryTimeZone,
        columnZone,
      );
      return {
        timeZone: columnZone,
        kind: kind(index),
        label: getTimeZoneLabel(instant, columnZone),
        hourLabels: hours.map((slot) =>
          formatTimeOfDayLabel(
            slot.hour * 60 + offsetMinutes,
            hourCycle,
            locale,
          ),
        ),
      };
    });
  }, [
    extraZones,
    travelTimeZone,
    timeZone,
    today,
    baseDays,
    hours,
    hourCycle,
    locale,
  ]);

  // Empty on the server and during hydration, the calendar's zone afterwards
  const timeZoneLabel = useTimeZoneLabel(timeZone);
  /** The calendar's own column, next to the days */
  const mainColumn: TimeZoneAxisColumn = {
    // Read only once the label is known, after hydration
    timeZone: timeZoneLabel ? (timeZone ?? getViewerTimeZone()) : "",
    kind: travelTimeZone ? "travel" : "primary",
    label: timeZoneLabel,
  };

  return { hours, timeAxisWidth, extraColumns, mainColumn };
}

function useGridDimensions(
  { dayStartHour, dayEndHour }: CalendarConfig,
  zoomedHourHeight: number | null,
  visibleCount: number,
  timeAxisWidth: number,
  scrollToHour: number | undefined,
  reportHourHeight: (height: number) => void,
) {
  const visibleHourCount = dayEndHour - dayStartHour;
  const scrollContainerRef = React.useRef<HTMLDivElement>(null);
  // Compute day column width and dynamic hour height from container
  const [dayColumnWidth, setDayColumnWidth] = React.useState(0);
  /** Hour height that fills the container: the default size */
  const [fillHourHeight, setFillHourHeight] = React.useState(MIN_HOUR_HEIGHT);
  /** Hour height drawn: the provider's zoomed one, else the default */
  const hourHeight = zoomedHourHeight ?? fillHourHeight;

  React.useEffect(() => {
    const updateDimensions = () => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const availableWidth = container.clientWidth - timeAxisWidth;
      setDayColumnWidth(availableWidth / visibleCount);
      setFillHourHeight(
        Math.max(MIN_HOUR_HEIGHT, container.clientHeight / visibleHourCount),
      );
    };

    updateDimensions();

    const observer = new ResizeObserver(updateDimensions);
    if (scrollContainerRef.current) {
      observer.observe(scrollContainerRef.current);
    }
    return () => observer.disconnect();
  }, [visibleCount, visibleHourCount, timeAxisWidth]);

  /** Whether `scrollToHour` has been applied; it only applies once */
  const hasScrolledToHourRef = React.useRef(false);

  // Scroll to `scrollToHour` before the first paint. A grid mounted hidden
  // (e.g. in an inactive tab) has no height yet, so wait until it has one.
  React.useLayoutEffect(() => {
    if (scrollToHour === undefined || hasScrolledToHourRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const applyScroll = () => {
      if (hasScrolledToHourRef.current || container.clientHeight === 0) return;
      hasScrolledToHourRef.current = true;
      // Same row height the grid settles on (see updateDimensions above)
      const rowHeight =
        zoomedHourHeight ??
        Math.max(MIN_HOUR_HEIGHT, container.clientHeight / visibleHourCount);
      const hour = Math.min(Math.max(scrollToHour, dayStartHour), dayEndHour);
      container.scrollTop = (hour - dayStartHour) * rowHeight;
    };

    applyScroll();
    if (hasScrolledToHourRef.current) return;

    const observer = new ResizeObserver(applyScroll);
    observer.observe(container);
    return () => observer.disconnect();
  }, [
    scrollToHour,
    dayStartHour,
    dayEndHour,
    visibleHourCount,
    zoomedHourHeight,
  ]);

  // Zooming keeps the time in the middle of the screen where it was. Only
  // a zoom: the default height settling on mount or a resize scrolls nothing.
  const lastHourHeightRef = React.useRef(hourHeight);
  const lastZoomedHourHeightRef = React.useRef(zoomedHourHeight);
  React.useLayoutEffect(() => {
    const previous = lastHourHeightRef.current;
    const zoomChanged = lastZoomedHourHeightRef.current !== zoomedHourHeight;
    lastHourHeightRef.current = hourHeight;
    lastZoomedHourHeightRef.current = zoomedHourHeight;
    const container = scrollContainerRef.current;
    if (!zoomChanged || previous === hourHeight || !container) return;
    const middle = container.scrollTop + container.clientHeight / 2;
    container.scrollTop =
      (middle / previous) * hourHeight - container.clientHeight / 2;
  }, [hourHeight, zoomedHourHeight]);

  // The provider zooms from the height on screen while it fills the screen
  React.useEffect(() => {
    reportHourHeight(hourHeight);
  }, [hourHeight, reportHourHeight]);

  return { scrollContainerRef, dayColumnWidth, hourHeight };
}

function useGridLayout({
  view,
  numberOfDays: numberOfDaysProp,
  scrollToHour,
}: TimeGridProps) {
  const calendar = useCalendar();
  const config = useCalendarConfig();
  const sync = useCalendarViewSync();
  const {
    view: providerView,
    numberOfDays: providerNumberOfDays,
    currentDate,
  } = calendar;
  const { showWeekends } = calendar.viewSettings;
  const { locale, timeZone } = config;
  const { reportView } = sync;
  // Outside a SchedulingProvider, `null`: no open times to mark
  const scheduling = useScheduling();
  // While open times are marked, a press on empty space marks one: no
  // event is drawn, in the all-day row either
  const isMarkingTimes = scheduling?.isPicking ?? false;
  const numberOfDays = numberOfDaysProp ?? providerNumberOfDays;
  /** Day columns this grid pins the provider to (none in day view) */
  const fixedNumberOfDays = view === "week" ? numberOfDaysProp : undefined;
  /**
   * Whether the provider navigates by this grid's type and day count. False
   * for the commit before it adopts them (on mount, or right after a switch
   * this grid doesn't follow).
   */
  const isProviderInSync =
    providerView === view &&
    (fixedNumberOfDays === undefined ||
      providerNumberOfDays === fixedNumberOfDays);
  // `null` on the server and during hydration. On the calendar's clock
  const today = useToday(timeZone);
  const visibleCount = getVisibleDayCount(view, numberOfDays, showWeekends);

  // Visible days starting from currentDate
  const baseDays = React.useMemo(
    () => generateWeekDays(currentDate, visibleCount, showWeekends, locale),
    [currentDate, visibleCount, showWeekends, locale],
  );

  const days = withIsToday(baseDays, today);

  const axis = useTimeAxis(calendar, config, baseDays, today);
  const dimensions = useGridDimensions(
    config,
    calendar.hourHeight,
    visibleCount,
    axis.timeAxisWidth,
    scrollToHour,
    sync.reportHourHeight,
  );

  // Tell the provider which view is on screen. `reportView` changes with the
  // provider's state, so this also re-checks after every switch. A layout
  // effect: the provider adopts this grid before the first paint.
  React.useLayoutEffect(() => {
    reportView({ view, numberOfDays: fixedNumberOfDays });
  }, [view, fixedNumberOfDays, reportView]);

  return {
    calendar,
    config,
    sync,
    view,
    numberOfDays,
    visibleCount,
    isProviderInSync,
    isMarkingTimes,
    today,
    days,
    ...axis,
    ...dimensions,
  };
}

type GridLayout = ReturnType<typeof useGridLayout>;

function useEventRows(events: CalendarEvent[]) {
  const allDayEvents = React.useMemo(
    () => events.filter((e) => e.isAllDay || isMultiDayEvent(e)),
    [events],
  );
  const timedEvents = React.useMemo(
    () => events.filter((e) => !e.isAllDay && !isMultiDayEvent(e)),
    [events],
  );
  return { allDayEvents, timedEvents };
}

function useGridGestures({
  calendar,
  config,
  sync,
  view,
  numberOfDays,
  days,
  scrollContainerRef,
  dayColumnWidth,
  timeAxisWidth,
  hourHeight,
}: GridLayout) {
  const { currentDate, goToDate, selectEvent, clearSelection, updateEvent } =
    calendar;
  const { showWeekends } = calendar.viewSettings;
  const { snapMinutes, defaultEventDuration, dayStartHour, dayEndHour } =
    config;
  const { drawnEvents, drawEventDraft } = sync;
  const allDayScrollRef = React.useRef<HTMLDivElement>(null);
  const [contextMenuOpen, setContextMenuOpen] = React.useState(false);

  // A drag held at the grid's side edge moves by one prev/next step, in
  // columns: a week is its five weekdays while weekends are hidden
  const edgeNavigationStep =
    view === "day" ? DAY_VIEW_EDGE_NAV_DAYS : getWeekViewStepDays(numberOfDays);
  const edgeNavigationDays =
    !showWeekends && edgeNavigationStep === DAYS_PER_WEEK
      ? WEEKDAYS_PER_WEEK
      : edgeNavigationStep;

  // The stored events, for the drag and resize hooks to commit from, and
  // the draft once it is drawn as an event: moving or resizing it saves it
  const { allDayEvents, timedEvents } = useEventRows(drawnEvents);

  const handleDragNavigate = React.useCallback(
    (daysDelta: number) => {
      goToDate(addShownDays(currentDate, daysDelta, showWeekends));
    },
    [currentDate, showWeekends, goToDate],
  );

  const handleEventClick = React.useCallback(
    (event: CalendarEvent) => selectEvent(event.id),
    [selectEvent],
  );

  const visibleDayDates = React.useMemo(() => days.map((d) => d.date), [days]);

  const grid = {
    hourHeight,
    scrollContainerRef,
    days: visibleDayDates,
    dayColumnWidth,
    timeAxisWidth,
    snapMinutes,
    dayStartHour,
    dayEndHour,
  };
  const editing = {
    ...grid,
    events: timedEvents,
    edgeNavigationDays,
    onEventChange: updateEvent,
    onEventClick: handleEventClick,
  };
  const { resizeState, handleResizePointerDown } = useEventResize({
    ...editing,
    onResizeNavigate: handleDragNavigate,
  });
  const { dragState, handleEventPointerDown } = useEventDrag({
    ...editing,
    onDragNavigate: handleDragNavigate,
  });

  // A press on empty grid space that drags draws a new event, as in Notion
  // Calendar. Escape mid-drag drops it.
  const { isDrawing, handleDrawPointerDown } = useEventDraw({
    ...grid,
    defaultEventDuration,
    onDraw: drawEventDraft,
    onCancel: clearSelection,
  });

  /** The on-screen day of the all-day row under a viewport X position */
  const getAllDayAtPoint = React.useCallback(
    (clientX: number) => {
      const container = allDayScrollRef.current;
      if (!container || dayColumnWidth <= 0) return null;
      const index = Math.floor(
        (clientX - container.getBoundingClientRect().left - timeAxisWidth) /
          dayColumnWidth,
      );
      const clamped = Math.min(Math.max(index, 0), visibleDayDates.length - 1);
      return visibleDayDates[clamped] ?? null;
    },
    [dayColumnWidth, timeAxisWidth, visibleDayDates],
  );

  // The same in the all-day row, over whole days
  const {
    isDrawing: isDrawingAllDay,
    handleDrawPointerDown: handleAllDayDrawPointerDown,
  } = useDayRangeDraw({
    containerRef: allDayScrollRef,
    getDayAtPoint: getAllDayAtPoint,
    onDraw: drawEventDraft,
    onCancel: clearSelection,
  });

  /** A double-click on empty space: a draft for that slot or day, its title focused */
  const handleEventCreate = React.useCallback(
    (range: NewEventRange) => {
      drawEventDraft(range, "start");
      drawEventDraft(range, "end");
    },
    [drawEventDraft],
  );

  return {
    visibleDayDates,
    allDayScrollRef,
    allDayEvents,
    setContextMenuOpen,
    handleEventClick,
    handleEventCreate,
    handleAllDayDrawPointerDown,
    handleDrawPointerDown,
    handleEventPointerDown,
    handleResizePointerDown,
    dragState,
    resizeState,
    scrollDisabled:
      dragState?.isDragging ||
      resizeState?.isResizing ||
      isDrawing ||
      isDrawingAllDay ||
      contextMenuOpen,
  };
}

function useBufferedDays(
  { calendar, config, view, visibleCount, today, dayColumnWidth }: GridLayout,
  {
    scrollOffset,
    slideOffset,
    isAnimating,
  }: ReturnType<typeof useHorizontalScroll>,
) {
  const {
    currentDate,
    viewSettings: { showWeekends },
  } = calendar;
  const { locale } = config;
  const BUFFER_DAYS = BUFFER_DAYS_BY_VIEW[view];
  const BUFFER_STEP = BUFFER_STEP_BY_VIEW[view];

  // Dynamic buffer: extends in BUFFER_STEP chunks based on scroll distance
  const extraScrollDays =
    dayColumnWidth > 0 && BUFFER_STEP > 0
      ? Math.ceil(Math.abs(scrollOffset) / dayColumnWidth / BUFFER_STEP) *
        BUFFER_STEP
      : 0;
  const dynamicBuffer = BUFFER_DAYS + extraScrollDays;
  const totalDays = dynamicBuffer + visibleCount + dynamicBuffer;

  // Extended buffered days for scroll (grows dynamically with scroll distance)
  const bufferedBaseDays = React.useMemo(
    () =>
      generateBufferedDays(
        currentDate,
        dynamicBuffer,
        visibleCount,
        showWeekends,
        locale,
      ),
    [currentDate, dynamicBuffer, visibleCount, showWeekends, locale],
  );

  const bufferedDays = withIsToday(bufferedBaseDays, today);

  const bufferedDayDates = React.useMemo(
    () => bufferedBaseDays.map((d) => d.date),
    [bufferedBaseDays],
  );

  // The base translateX centers on the visible days (skip dynamicBuffer columns)
  const baseTranslateX = -(dynamicBuffer * dayColumnWidth);
  const transformX = baseTranslateX + scrollOffset + slideOffset;

  const scrollStyle: React.CSSProperties = {
    width: `${(totalDays / visibleCount) * 100}%`,
    transform: `translateX(${transformX}px)`,
    transition: isAnimating ? `transform ${200}ms ease-out` : "none",
  };

  return { bufferedDays, bufferedDayDates, dynamicBuffer, scrollStyle };
}

function useDisplayedEvents(
  { calendar, config, sync }: GridLayout,
  bufferedDayDates: Date[],
) {
  const {
    events,
    viewSettings: { showDeclinedEvents },
  } = calendar;
  const { timeZone } = config;
  const { drawnEvents } = sync;
  // What the grid draws: repeating events on each of their dates in the
  // buffered days, generated for them and never stored (ADR-007)
  const bufferStartTime = bufferedDayDates[0].getTime();
  const bufferEndTime = addDays(
    bufferedDayDates[bufferedDayDates.length - 1],
    1,
  ).getTime();
  const { previewEvents } = useCalendarSeriesScope();
  // A change to a repeating event's date that waits shows on that date, and
  // the events the viewer declined only while they're shown
  const displayedEvents = React.useMemo(
    () =>
      filterDeclinedEvents(
        previewEvents(
          expandRecurringEvents(
            drawnEvents,
            { start: new Date(bufferStartTime), end: new Date(bufferEndTime) },
            timeZone,
          ),
        ),
        showDeclinedEvents,
      ),
    [
      drawnEvents,
      bufferStartTime,
      bufferEndTime,
      timeZone,
      previewEvents,
      showDeclinedEvents,
    ],
  );
  const { allDayEvents, timedEvents } = useEventRows(displayedEvents);
  // Other people's events beside yours, and the free time you all share.
  // The stored events decide it: a draft takes no free time until it is saved
  const bufferRange = React.useMemo(
    () => ({ start: new Date(bufferStartTime), end: new Date(bufferEndTime) }),
    [bufferStartTime, bufferEndTime],
  );
  const { personEvents, freeTimes } = usePeopleInTimeGrid(
    events,
    bufferRange,
    bufferedDayDates,
  );

  return { allDayEvents, timedEvents, personEvents, freeTimes };
}

function useGridScroll(
  layout: GridLayout,
  {
    allDayEvents,
    handleEventClick,
    scrollDisabled,
  }: ReturnType<typeof useGridGestures>,
) {
  const {
    calendar,
    sync,
    scrollContainerRef,
    dayColumnWidth,
    visibleCount,
    isProviderInSync,
  } = layout;
  const {
    currentDate,
    goToDate,
    updateEvent,
    viewSettings: { showWeekends },
  } = calendar;
  const { reportVisibleDays } = sync;
  const allDayScrollContentRef = React.useRef<HTMLDivElement>(null);
  const [isAllDayResizing, setIsAllDayResizing] = React.useState(false);

  // Track whether navigation was initiated by scroll (to avoid double-animation)
  const scrollNavigatedRef = React.useRef(false);
  const prevDateRef = React.useRef(currentDate);
  const wasProviderInSyncRef = React.useRef(isProviderInSync);

  // Move by columns: over the weekend while it is hidden
  const handleNavigate = React.useCallback(
    (daysDelta: number) => {
      scrollNavigatedRef.current = true;
      goToDate(addShownDays(currentDate, daysDelta, showWeekends));
    },
    [currentDate, showWeekends, goToDate],
  );

  const scroll = useHorizontalScroll({
    containerRef: scrollContainerRef,
    dayColumnWidth,
    onNavigate: handleNavigate,
    disabled: scrollDisabled || isAllDayResizing,
  });
  const { scrollOffset, triggerSlideAnimation } = scroll;

  // Compute how many days the scroll has shifted from center
  const scrollDaysDelta =
    dayColumnWidth > 0 ? Math.round(-scrollOffset / dayColumnWidth) : 0;

  // Report visible days to the provider in real-time as scroll crosses day
  // boundaries. Not while it is adopting this grid: it sets them itself, and
  // these would be the days of the date it is moving away from.
  React.useEffect(() => {
    if (!isProviderInSync) return;
    const start = addShownDays(currentDate, scrollDaysDelta, showWeekends);
    reportVisibleDays(getShownDays(start, visibleCount, showWeekends));
  }, [
    isProviderInSync,
    currentDate,
    scrollDaysDelta,
    showWeekends,
    reportVisibleDays,
    visibleCount,
  ]);

  const buffer = useBufferedDays(layout, scroll);
  const { bufferedDayDates } = buffer;
  const events = useDisplayedEvents(layout, bufferedDayDates);
  const { allDayResizeState, handleAllDayResizePointerDown } = useAllDayResize({
    days: bufferedDayDates,
    dayColumnWidth,
    allDayContainerRef: allDayScrollContentRef,
    events: allDayEvents,
    onEventChange: updateEvent,
    onEventClick: handleEventClick,
  });

  React.useEffect(() => {
    setIsAllDayResizing(allDayResizeState?.isResizing ?? false);
  }, [allDayResizeState?.isResizing]);

  // Trigger slide animation when currentDate changes externally (not from scroll)
  React.useEffect(() => {
    const wasProviderInSync = wasProviderInSyncRef.current;
    wasProviderInSyncRef.current = isProviderInSync;

    if (scrollNavigatedRef.current) {
      scrollNavigatedRef.current = false;
      prevDateRef.current = currentDate;
      return;
    }

    const prevDate = prevDateRef.current;
    // In columns: Friday to Monday is one while weekends are hidden
    const daysDiff = countShownDaysBetween(prevDate, currentDate, showWeekends);
    prevDateRef.current = currentDate;

    if (daysDiff === 0) return;
    // Dates set while the provider adopts this grid (its starting date, or an
    // undone switch) are not navigation
    if (!wasProviderInSync || !isProviderInSync) return;

    triggerSlideAnimation(daysDiff);
  }, [currentDate, isProviderInSync, showWeekends, triggerSlideAnimation]);

  return {
    ...buffer,
    ...events,
    allDayScrollContentRef,
    allDayResizeState,
    handleAllDayResizePointerDown,
  };
}

type GridScroll = ReturnType<typeof useGridScroll>;

function renderHeader(
  { calendar, extraColumns, mainColumn, timeAxisWidth }: GridLayout,
  { bufferedDays, scrollStyle }: GridScroll,
  calendarHeaderRef: React.RefObject<HTMLDivElement | null>,
  allDayScrollRef: React.RefObject<HTMLDivElement | null>,
  allDayRow: React.ReactNode,
) {
  const { highlightedDate, loading } = calendar;
  return (
    <div className="relative flex-shrink-0">
      <div ref={calendarHeaderRef} className="overflow-hidden">
        <div className="flex">
          {/* Time zone labels, one per time axis column - rendered outside scroll container */}
          {[...extraColumns, mainColumn].map((column, index) => (
            <TimeZoneAxisLabel
              key={`${column.kind}-${index}`}
              column={column}
              hasOtherZones={extraColumns.length > 0}
            />
          ))}
          <div className="min-w-0 flex-1 overflow-clip">
            <div style={scrollStyle}>
              <CalendarDayHeaders
                days={bufferedDays}
                standalone
                highlightedDate={highlightedDate}
              />
            </div>
          </div>
        </div>
      </div>
      <div className="relative overflow-hidden" ref={allDayScrollRef}>
        {/* Adds a time zone, left of the "All-day" label */}
        <AddTimeZoneButton />
        {allDayRow}
      </div>
      {/* Under the day columns, along the header's bottom border */}
      {loading && (
        <div
          className="absolute right-0 bottom-0"
          style={{ left: timeAxisWidth }}
        >
          <CalendarLoadingBar />
        </div>
      )}
    </div>
  );
}

function renderHours(
  {
    calendar,
    hours,
    hourHeight,
    days,
    scrollContainerRef,
    extraColumns,
    timeAxisWidth,
    visibleCount,
    isMarkingTimes,
  }: GridLayout,
  { bufferedDays, dynamicBuffer, scrollStyle }: GridScroll,
  timedGrid: React.ReactNode,
) {
  const { travelTimeZone, selectedEvent } = calendar;
  return (
    <div
      ref={scrollContainerRef}
      className="flex-1 overflow-auto scrollbar-hide"
    >
      <div
        className="relative flex"
        style={{ height: hours.length * hourHeight }}
      >
        {extraColumns.map((column, index) => (
          <WeekViewTimeAxis
            key={`${column.kind}-${index}`}
            hours={hours}
            hourHeight={hourHeight}
            labels={column.hourLabels}
          />
        ))}
        <WeekViewTimeAxis
          hours={hours}
          hourHeight={hourHeight}
          highlighted={travelTimeZone !== null}
        />
        {/* Buffer wrappers clip rather than hide: a hidden box can still be
            scrolled by script or the browser (e.g. scrollIntoView before
            an automated click), which would slide the grid out of line
            with the day headers. The buffer only moves by scrollStyle. */}
        <div className="relative min-w-0 flex-1 overflow-clip">
          <div style={scrollStyle}>
            {timedGrid}
            {/* Marking open times while scheduling, over the events */}
            {isMarkingTimes && (
              <AvailabilityLayer
                days={bufferedDays}
                hourHeight={hourHeight}
                visibleStartIndex={dynamicBuffer}
                visibleCount={visibleCount}
              />
            )}
          </div>
        </div>
        <WeekViewTimeIndicator
          days={days}
          hourHeight={hourHeight}
          scrollDays={bufferedDays}
          scrollStyle={scrollStyle}
          behindSelection={!!selectedEvent?.id}
          timeAxisWidth={timeAxisWidth}
        />
      </div>
    </div>
  );
}

/**
 * Hourly time grid behind DayView and WeekView: day headers, the all-day
 * row, the time axis and the timed-event columns, with horizontal scroll
 * navigation. `view` sets the column count (one day, or `numberOfDays`);
 * date, events and selection come from the surrounding CalendarProvider,
 * which adopts `view` and `numberOfDays` while it doesn't control them.
 *
 * Changing `view` re-lays out the same grid instead of remounting it, so
 * driving it from the provider (`<TimeGrid view={view} />`) keeps the
 * vertical scroll position across day/week switches.
 *
 * With the provider's `secondaryTimeZones` (or `secondaryTimeZone`), the
 * time axis gets a column per zone on its left: that zone's hours on the
 * same lines, its short label above them. While the calendar travels
 * (`travelToTimeZone`), the home zone gets a column too, and the zone
 * travelled to is filled in the primary color. The now line keeps its one
 * badge, in the calendar's column. Each label opens Notion Calendar's time
 * zone menu, and the "+" left of them adds a zone.
 *
 * With the provider's `timeZone`, the hours, today and the now line are
 * that zone's, and the time axis is labeled with it.
 *
 * Renders the same markup on the server and during hydration: everything that
 * depends on the viewer's clock (today, the current-time line, past events)
 * reads the shared `useNow` clock, which is unknown until hydration finishes.
 */
export function TimeGrid(props: TimeGridProps) {
  const {
    view,
    showEventPopover = true,
    onEventPopoverExpand,
    className,
  } = props;
  const layout = useGridLayout(props);
  const {
    calendar,
    sync,
    numberOfDays,
    scrollContainerRef,
    dayColumnWidth,
    timeAxisWidth,
    visibleCount,
    isMarkingTimes,
    hours,
    hourHeight,
  } = layout;
  const { goToDate, weekStartsOn, clearSelection, loading } = calendar;
  const { showWeekends } = calendar.viewSettings;
  const { reportPasteTarget } = sync;
  const gestures = useGridGestures(layout);
  const { visibleDayDates } = gestures;
  const scroll = useGridScroll(layout, gestures);

  // Ref for the popover collision boundary (constrains popovers within the calendar area)
  const calendarBoundaryRef = React.useRef<HTMLDivElement>(null);
  // Ref for the header (weekday columns + all-day row) to measure its height for popover top inset
  const calendarHeaderRef = React.useRef<HTMLDivElement>(null);

  const isDayVisible = React.useCallback(
    (date: Date) => visibleDayDates.some((day) => isSameDay(day, date)),
    [visibleDayDates],
  );

  const revealDay = React.useCallback(
    (date: Date) =>
      goToDate(
        getPeriodStart(date, view, weekStartsOn, numberOfDays, showWeekends),
      ),
    [goToDate, view, weekStartsOn, numberOfDays, showWeekends],
  );

  /** The slot under the mouse: where the next paste goes */
  const handleSlotHover = React.useCallback(
    (range: NewEventRange) =>
      reportPasteTarget({ date: range.start, hasTime: true }),
    [reportPasteTarget],
  );

  const handleEventKeyDown = useEventKeyboard({
    containerRef: calendarBoundaryRef,
    scrollContainerRef,
    isDayVisible,
    revealDay,
  });

  const shared = {
    days: scroll.bufferedDays,
    visibleStartIndex: scroll.dynamicBuffer,
    visibleCount,
    highlightedDate: calendar.highlightedDate,
    selectedEventId: calendar.selectedEvent?.id,
    onEventClick: gestures.handleEventClick,
    onEventCreate: isMarkingTimes ? undefined : gestures.handleEventCreate,
    onEventChange: calendar.updateEvent,
    onContextMenuOpenChange: gestures.setContextMenuOpen,
    showEventPopover,
    onEventPopoverExpand,
    onEventPopoverClose: sync.closeEventPopover,
  };
  const allDayRow = (
    <WeekViewAllDayRow
      {...shared}
      allDayEvents={scroll.allDayEvents}
      onEventDrawPointerDown={
        isMarkingTimes ? undefined : gestures.handleAllDayDrawPointerDown
      }
      scrollStyle={scroll.scrollStyle}
      allDayResizeState={scroll.allDayResizeState ?? undefined}
      onAllDayResizePointerDown={scroll.handleAllDayResizePointerDown}
      allDayScrollContentRef={scroll.allDayScrollContentRef}
      dayColumnWidth={dayColumnWidth}
      timeAxisWidth={timeAxisWidth}
    />
  );
  const timedGrid = (
    <WeekViewGrid
      {...shared}
      hours={hours}
      hourHeight={hourHeight}
      events={scroll.timedEvents}
      onEventDrawPointerDown={
        isMarkingTimes ? undefined : gestures.handleDrawPointerDown
      }
      onSlotHover={handleSlotHover}
      dragState={gestures.dragState ?? undefined}
      onEventDragPointerDown={gestures.handleEventPointerDown}
      resizeState={gestures.resizeState ?? undefined}
      onEventResizePointerDown={gestures.handleResizePointerDown}
      personEvents={scroll.personEvents}
      freeTimes={scroll.freeTimes}
    />
  );

  return (
    <CalendarPopoverBoundaryProvider
      boundaryRef={calendarBoundaryRef}
      headerRef={calendarHeaderRef}
      view={view}
    >
      <div
        ref={calendarBoundaryRef}
        className={cn("flex h-full flex-col", className)}
        aria-busy={loading || undefined}
        onKeyDown={handleEventKeyDown}
        onClick={(e) => {
          if (isEventInsideCalendarPopover(e)) return;
          clearSelection();
        }}
      >
        {/* Header - day columns and all-day row with synchronized scroll */}
        {renderHeader(
          layout,
          scroll,
          calendarHeaderRef,
          gestures.allDayScrollRef,
          allDayRow,
        )}
        {/* Scrollable grid area \u2014 also serves as the collision boundary for popovers */}
        {renderHours(layout, scroll, timedGrid)}
        {/* The details of the event being created, when they open in a popover */}
        {showEventPopover && (
          <EventDraftPopover onExpand={onEventPopoverExpand} />
        )}
      </div>
      {/* Asks "This event / This and following / All events" for a change to a repeating event's date */}
      <EventSeriesScopeDialog />
    </CalendarPopoverBoundaryProvider>
  );
}
