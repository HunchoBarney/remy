import * as React from "react";
import { addDays, addMonths, startOfDay, startOfMonth } from "date-fns";
import type { Locale } from "date-fns";
import { useControllableState } from "@/hooks/use-controllable-state";
import {
  getAllDayEventRange,
  getCalendarHeaderInfo,
  getFirstShownDay,
  getNextSlotDay,
  getNextSlotEventRange,
  getPeriodStart,
  getVisibleDays,
  getVisibleRange,
  getZoomedHourHeight,
  isDeclinedByViewer,
  stepsByDay,
} from "@/lib/event-utils";
import {
  fromDisplayRange,
  getViewerTimeZone,
  getZonedNow,
  isKnownTimeZone,
} from "@/lib/time-zones";
import type {
  CalendarEvent,
  CalendarTimeZones,
  NewEventRange,
  ViewSettings,
  ViewType,
  VisibleRange,
  WeekStartsOn,
} from "../calendar-types";
import {
  computeSwitchViewTarget,
  getAdoptedViewDate,
  getHeaderDates,
  getHeaderYear,
  hasNoVisibleDays,
  resolveDayHours,
  resolveTimeZone,
  shiftPeriod,
} from "./helpers";
import {
  DEFAULT_VIEW_SETTINGS,
  FALLBACK_HOUR_HEIGHT,
  HIGHLIGHT_DURATION_MS,
  WEEK_MIDDLE_OFFSET,
  type LeftForMonth,
  type ReportedView,
  type ViewSwitchSnapshot,
} from "./types";

declare const process: { env: { NODE_ENV?: string } };

interface TimeZonesInput {
  timeZoneProp: string | undefined;
  defaultTimeZone: string | undefined;
  onTimeZoneChange?: (timeZone: string) => void;
  secondaryTimeZone: string | undefined;
  secondaryTimeZonesProp: string[] | undefined;
  defaultSecondaryTimeZones: string[];
  onSecondaryTimeZonesChange?: (timeZones: string[]) => void;
}

export function useCalendarTimeZones({
  timeZoneProp,
  defaultTimeZone,
  onTimeZoneChange,
  secondaryTimeZone,
  secondaryTimeZonesProp,
  defaultSecondaryTimeZones,
  onSecondaryTimeZonesChange,
}: TimeZonesInput) {
  const [primaryTimeZone, setPrimaryTimeZone] = useControllableState<
    string | undefined
  >({
    prop: timeZoneProp,
    defaultProp: defaultTimeZone,
    onChange: (zone) => {
      if (zone) onTimeZoneChange?.(zone);
    },
  });
  const legacySecondaryTimeZones = React.useMemo(
    () => (secondaryTimeZone ? [secondaryTimeZone] : undefined),
    [secondaryTimeZone],
  );
  const [secondaryTimeZoneList, setSecondaryTimeZoneList] =
    useControllableState({
      prop: secondaryTimeZonesProp ?? legacySecondaryTimeZones,
      defaultProp: defaultSecondaryTimeZones,
      onChange: onSecondaryTimeZonesChange,
    });
  const [travelTimeZone, setTravelTimeZone] = React.useState<string | null>(
    null,
  );
  const displayTimeZone = resolveTimeZone(travelTimeZone ?? primaryTimeZone);
  const knownSecondaryTimeZones = React.useMemo(
    () =>
      secondaryTimeZoneList.filter(
        (zone, index) =>
          isKnownTimeZone(zone) &&
          secondaryTimeZoneList.indexOf(zone) === index,
      ),
    [secondaryTimeZoneList],
  );
  const timeZones = React.useMemo<CalendarTimeZones>(
    () => ({ primary: primaryTimeZone, secondary: knownSecondaryTimeZones }),
    [primaryTimeZone, knownSecondaryTimeZones],
  );

  const changeTimeZones = React.useCallback(
    (change: (zones: CalendarTimeZones) => CalendarTimeZones) => {
      const current: CalendarTimeZones = {
        primary: primaryTimeZone ?? getViewerTimeZone(),
        secondary: knownSecondaryTimeZones,
      };
      const next = change(current);
      if (next.primary && next.primary !== current.primary) {
        setPrimaryTimeZone(next.primary);
      }
      const secondaryChanged =
        next.secondary.length !== current.secondary.length ||
        next.secondary.some((zone, index) => zone !== current.secondary[index]);
      if (secondaryChanged) setSecondaryTimeZoneList(next.secondary);
    },
    [
      primaryTimeZone,
      knownSecondaryTimeZones,
      setPrimaryTimeZone,
      setSecondaryTimeZoneList,
    ],
  );

  const travelToTimeZone = React.useCallback(
    (zone: string | null) => {
      const isHome =
        !zone ||
        !isKnownTimeZone(zone) ||
        zone === (primaryTimeZone ?? getViewerTimeZone());
      setTravelTimeZone(isHome ? null : zone);
    },
    [primaryTimeZone],
  );

  return {
    knownSecondaryTimeZones,
    timeZones,
    travelTimeZone,
    displayTimeZone,
    changeTimeZones,
    travelToTimeZone,
  };
}

interface NavigationStateInput {
  initialDate: Date;
  viewProp: ViewType | undefined;
  defaultView: ViewType;
  onViewChange?: (view: ViewType) => void;
  dateProp: Date | undefined;
  onDateChange?: (date: Date) => void;
  numberOfDaysProp: number | undefined;
  defaultNumberOfDays: number;
  onNumberOfDaysChange?: (count: number) => void;
  weekStartsOnProp: WeekStartsOn | undefined;
  defaultWeekStartsOn: WeekStartsOn;
  onWeekStartsOnChange?: (day: WeekStartsOn) => void;
  hourHeightProp: number | null | undefined;
  defaultHourHeight: number | null;
  onHourHeightChange?: (hourHeight: number | null) => void;
  defaultViewSettings?: Partial<ViewSettings>;
  locale: Locale;
}

export function useCalendarNavigationState({
  initialDate,
  viewProp,
  defaultView,
  onViewChange,
  dateProp,
  onDateChange,
  numberOfDaysProp,
  defaultNumberOfDays,
  onNumberOfDaysChange,
  weekStartsOnProp,
  defaultWeekStartsOn,
  onWeekStartsOnChange,
  hourHeightProp,
  defaultHourHeight,
  onHourHeightChange,
  defaultViewSettings,
  locale,
}: NavigationStateInput) {
  const [view, setView] = useControllableState({
    prop: viewProp,
    defaultProp: defaultView,
    onChange: onViewChange,
  });
  const [currentDate, setCurrentDate] = useControllableState({
    prop: dateProp,
    defaultProp: initialDate,
    onChange: onDateChange,
  });
  const [numberOfDays, setNumberOfDays] = useControllableState({
    prop: numberOfDaysProp,
    defaultProp: defaultNumberOfDays,
    onChange: onNumberOfDaysChange,
  });
  const [weekStartsOn, setWeekStartsOnState] = useControllableState({
    prop: weekStartsOnProp,
    defaultProp: defaultWeekStartsOn,
    onChange: onWeekStartsOnChange,
  });
  const [hourHeight, setHourHeight] = useControllableState<number | null>({
    prop: hourHeightProp,
    defaultProp: defaultHourHeight,
    onChange: onHourHeightChange,
  });
  const [viewSettings, setViewSettings] = React.useState<ViewSettings>(() => ({
    ...DEFAULT_VIEW_SETTINGS,
    ...defaultViewSettings,
  }));
  const [highlightedDate, setHighlightedDate] = React.useState<Date | null>(
    null,
  );
  const [displayMonth, setDisplayMonth] = React.useState<Date | null>(null);
  const [visibleDays, setVisibleDays] = React.useState<Date[]>(() =>
    hasNoVisibleDays(view)
      ? []
      : getVisibleDays(
          currentDate,
          view,
          numberOfDays,
          viewSettings.showWeekends,
        ),
  );

  React.useEffect(() => {
    if (!highlightedDate) return;
    const timer = setTimeout(
      () => setHighlightedDate(null),
      HIGHLIGHT_DURATION_MS,
    );
    return () => clearTimeout(timer);
  }, [highlightedDate]);

  React.useEffect(() => {
    if (!hasNoVisibleDays(view)) return;
    setVisibleDays([]);
  }, [view]);

  const { headerDate, headerMonth } = React.useMemo(
    () => getHeaderDates(view, currentDate, visibleDays, displayMonth),
    [view, currentDate, visibleDays, displayMonth],
  );
  const headerYear = getHeaderYear(
    view,
    currentDate,
    visibleDays,
    displayMonth,
  );
  const {
    monthName: headerMonthName,
    year,
    weekNumber,
  } = getCalendarHeaderInfo(headerDate, weekStartsOn, locale, headerMonth);
  const monthName = view === "year" ? "" : headerMonthName;

  const range = getVisibleRange(
    currentDate,
    view,
    numberOfDays,
    weekStartsOn,
    viewSettings.showWeekends,
  );
  const rangeStartTime = range.start.getTime();
  const rangeEndTime = range.end.getTime();
  const visibleRange = React.useMemo<VisibleRange>(
    () => ({ start: new Date(rangeStartTime), end: new Date(rangeEndTime) }),
    [rangeStartTime, rangeEndTime],
  );

  return {
    view,
    setView,
    currentDate,
    setCurrentDate,
    numberOfDays,
    setNumberOfDays,
    weekStartsOn,
    setWeekStartsOnState,
    hourHeight,
    setHourHeight,
    viewSettings,
    setViewSettings,
    highlightedDate,
    setHighlightedDate,
    displayMonth,
    setDisplayMonth,
    visibleDays,
    setVisibleDays,
    headerDate,
    headerMonth,
    headerYear,
    monthName,
    year,
    weekNumber,
    visibleRange,
  };
}

interface DateNavigationInput {
  view: ViewType;
  setView: React.Dispatch<React.SetStateAction<ViewType>>;
  currentDate: Date;
  setCurrentDate: React.Dispatch<React.SetStateAction<Date>>;
  numberOfDays: number;
  weekStartsOn: WeekStartsOn;
  showWeekends: boolean;
  displayMonth: Date | null;
  headerDate: Date;
  headerMonth?: Date;
  headerYear: number;
  displayTimeZone: string | undefined;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  setHighlightedDate: React.Dispatch<React.SetStateAction<Date | null>>;
  pendingSwitchRef: React.RefObject<ViewSwitchSnapshot | null>;
}

export function useCalendarDateNavigation({
  view, setView,
  currentDate, setCurrentDate,
  numberOfDays, weekStartsOn, showWeekends,
  displayMonth,
  headerDate, headerMonth, headerYear,
  displayTimeZone,
  setSelectedEventId,
  setHighlightedDate,
  pendingSwitchRef,
}: DateNavigationInput) {
  const leftForMonthRef = React.useRef<LeftForMonth | null>(null);

  const goToToday = React.useCallback(() => {
    leftForMonthRef.current = null;
    setCurrentDate(
      getPeriodStart(
        getZonedNow(displayTimeZone),
        view,
        weekStartsOn,
        numberOfDays,
        showWeekends,
      ),
    );
  }, [
    view,
    weekStartsOn,
    numberOfDays,
    showWeekends,
    setCurrentDate,
    displayTimeZone,
  ]);

  const goToPeriod = React.useCallback(
    (amount: number) => {
      setCurrentDate((prev) => {
        if (view !== "month") {
          return shiftPeriod(prev, view, amount, numberOfDays, showWeekends);
        }
        return getPeriodStart(
          addMonths(displayMonth ?? startOfMonth(prev), amount),
          view,
          weekStartsOn,
          numberOfDays,
        );
      });
    },
    [
      view,
      displayMonth,
      weekStartsOn,
      numberOfDays,
      showWeekends,
      setCurrentDate,
    ],
  );
  const goToPrev = React.useCallback(() => goToPeriod(-1), [goToPeriod]);
  const goToNext = React.useCallback(() => goToPeriod(1), [goToPeriod]);

  const goToDate = React.useCallback(
    (date: Date) =>
      setCurrentDate(
        stepsByDay(view, numberOfDays)
          ? getFirstShownDay(date, showWeekends)
          : date,
      ),
    [view, numberOfDays, showWeekends, setCurrentDate],
  );

  const goToPeriodOf = React.useCallback(
    (date: Date) => {
      const start = getPeriodStart(
        date,
        view,
        weekStartsOn,
        numberOfDays,
        showWeekends,
      );
      if (view === "month") {
        leftForMonthRef.current = { month: date, date };
      }
      setCurrentDate(start);
    },
    [view, weekStartsOn, numberOfDays, showWeekends, setCurrentDate],
  );

  const switchView = React.useCallback(
    (newView: ViewType) => {
      if (newView === view) return;
      pendingSwitchRef.current = { view, numberOfDays, date: currentDate };
      setView(newView);
      const result = computeSwitchViewTarget({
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
        now: getZonedNow(displayTimeZone),
        leftForMonth: leftForMonthRef.current,
      });
      if (result.clearSelection) setSelectedEventId(null);
      if (result.nextLeftForMonth !== undefined) {
        leftForMonthRef.current = result.nextLeftForMonth;
      }
      setCurrentDate(result.nextDate);
    },
    [
      view,
      currentDate,
      displayMonth,
      headerDate,
      headerMonth,
      headerYear,
      weekStartsOn,
      numberOfDays,
      showWeekends,
      pendingSwitchRef,
      setView,
      setSelectedEventId,
      setCurrentDate,
      displayTimeZone,
    ],
  );

  const navigateToDate = React.useCallback(
    (date: Date) => {
      goToPeriodOf(date);
      setHighlightedDate(startOfDay(date));
    },
    [goToPeriodOf, setHighlightedDate],
  );

  return {
    goToToday,
    goToPrev,
    goToNext,
    goToDate,
    goToPeriodOf,
    switchView,
    navigateToDate,
  };
}

interface ViewSyncInput {
  view: ViewType;
  setView: React.Dispatch<React.SetStateAction<ViewType>>;
  currentDate: Date;
  setCurrentDate: React.Dispatch<React.SetStateAction<Date>>;
  numberOfDays: number;
  setNumberOfDays: React.Dispatch<React.SetStateAction<number>>;
  weekStartsOn: WeekStartsOn;
  showWeekends: boolean;
  setHighlightedDate: React.Dispatch<React.SetStateAction<Date | null>>;
  setVisibleDays: React.Dispatch<React.SetStateAction<Date[]>>;
  visibleRange: VisibleRange;
  displayTimeZone: string | undefined;
  viewProp: ViewType | undefined;
  numberOfDaysProp: number | undefined;
  dateProp: Date | undefined;
  startsOnToday: boolean;
  initialTime: number;
  onVisibleRangeChange?: (range: VisibleRange) => void;
  pendingSwitchRef: React.RefObject<ViewSwitchSnapshot | null>;
}

function useReportVisibleRange(
  mountedViewRef: React.RefObject<ReportedView | null>,
  visibleRange: VisibleRange,
  view: ViewType,
  numberOfDays: number,
  viewProp: ViewType | undefined,
  numberOfDaysProp: number | undefined,
  displayTimeZone: string | undefined,
  onVisibleRangeChange?: (range: VisibleRange) => void,
) {
  const onVisibleRangeChangeRef = React.useRef(onVisibleRangeChange);
  const reportedRangeKeyRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    onVisibleRangeChangeRef.current = onVisibleRangeChange;
  }, [onVisibleRangeChange]);

  React.useEffect(() => {
    const mounted = mountedViewRef.current;
    if (mounted) {
      const adoptedView = viewProp ?? mounted.view;
      const adoptedNumberOfDays =
        numberOfDaysProp ?? mounted.numberOfDays ?? numberOfDays;
      if (adoptedView !== view || adoptedNumberOfDays !== numberOfDays) return;
    }
    const key = `${visibleRange.start.getTime()}-${visibleRange.end.getTime()}-${displayTimeZone ?? ""}`;
    if (reportedRangeKeyRef.current === key) return;
    reportedRangeKeyRef.current = key;
    onVisibleRangeChangeRef.current?.(
      fromDisplayRange(visibleRange, displayTimeZone),
    );
  }, [
    mountedViewRef,
    visibleRange,
    view,
    numberOfDays,
    viewProp,
    numberOfDaysProp,
    displayTimeZone,
  ]);
}

export function useCalendarViewSyncActions(input: ViewSyncInput) {
  const {
    view, setView, currentDate, setCurrentDate, numberOfDays, setNumberOfDays,
    weekStartsOn, showWeekends, setHighlightedDate, setVisibleDays,
    visibleRange, displayTimeZone, viewProp, numberOfDaysProp, dateProp,
    startsOnToday, initialTime, onVisibleRangeChange, pendingSwitchRef,
  } = input;
  const hasWarnedViewConflictRef = React.useRef(false);
  const mountedViewRef = React.useRef<ReportedView | null>(null);
  useReportVisibleRange(
    mountedViewRef,
    visibleRange,
    view,
    numberOfDays,
    viewProp,
    numberOfDaysProp,
    displayTimeZone,
    onVisibleRangeChange,
  );

  const changeNumberOfDays = React.useCallback(
    (count: number) => {
      if (count !== numberOfDays) {
        pendingSwitchRef.current = { view, numberOfDays, date: currentDate };
      }
      setNumberOfDays(count);
      if (view !== "week") return;
      setCurrentDate((prev) => {
        const next = getPeriodStart(
          prev,
          "week",
          weekStartsOn,
          count,
          showWeekends,
        );
        return next.getTime() === prev.getTime() ? prev : next;
      });
    },
    [
      view,
      numberOfDays,
      currentDate,
      weekStartsOn,
      showWeekends,
      pendingSwitchRef,
      setNumberOfDays,
      setCurrentDate,
    ],
  );

  const showDay = React.useCallback(
    (date: Date) => {
      if (view !== "week") {
        pendingSwitchRef.current = { view, numberOfDays, date: currentDate };
      }
      setView("week");
      setCurrentDate(
        getPeriodStart(date, "week", weekStartsOn, numberOfDays, showWeekends),
      );
      setHighlightedDate(date);
    },
    [
      view,
      currentDate,
      weekStartsOn,
      numberOfDays,
      showWeekends,
      pendingSwitchRef,
      setView,
      setCurrentDate,
      setHighlightedDate,
    ],
  );

  const reportView = React.useCallback(
    (reported: ReportedView) => {
      mountedViewRef.current = reported;
      const pendingSwitch = pendingSwitchRef.current;
      pendingSwitchRef.current = null;
      const nextView = viewProp ?? reported.view;
      const nextNumberOfDays =
        numberOfDaysProp ?? reported.numberOfDays ?? numberOfDays;
      const conflictsWithControlled =
        reported.view !== nextView ||
        (reported.numberOfDays !== undefined &&
          reported.numberOfDays !== nextNumberOfDays);
      if (
        conflictsWithControlled &&
        process.env.NODE_ENV !== "production" &&
        !hasWarnedViewConflictRef.current
      ) {
        hasWarnedViewConflictRef.current = true;
        console.warn(
          `CalendarProvider: the mounted ${reported.view} view doesn't match the controlled \`view\` / \`numberOfDays\` props, which navigation follows. Render the view they name, e.g. <TimeGrid view={view} />.`,
        );
      }
      if (nextView === view && nextNumberOfDays === numberOfDays) return;

      const nextDate = getAdoptedViewDate({
        currentDate,
        view: nextView,
        numberOfDays: nextNumberOfDays,
        weekStartsOn,
        pendingSwitch,
        isOnStartingToday:
          startsOnToday && currentDate.getTime() === initialTime,
        showWeekends,
        now: getZonedNow(displayTimeZone),
      });
      setView(nextView);
      setNumberOfDays(nextNumberOfDays);
      setCurrentDate(nextDate);
      if (dateProp !== undefined) return;
      setVisibleDays(
        hasNoVisibleDays(nextView)
          ? []
          : getVisibleDays(nextDate, nextView, nextNumberOfDays, showWeekends),
      );
    },
    [
      viewProp,
      numberOfDaysProp,
      dateProp,
      view,
      numberOfDays,
      currentDate,
      startsOnToday,
      initialTime,
      weekStartsOn,
      showWeekends,
      pendingSwitchRef,
      setView,
      setNumberOfDays,
      setCurrentDate,
      setVisibleDays,
      displayTimeZone,
    ],
  );

  return { changeNumberOfDays, showDay, reportView };
}

interface ViewControlsInput {
  view: ViewType;
  numberOfDays: number;
  weekStartsOn: WeekStartsOn;
  setWeekStartsOnState: React.Dispatch<React.SetStateAction<WeekStartsOn>>;
  setCurrentDate: React.Dispatch<React.SetStateAction<Date>>;
  setHourHeight: React.Dispatch<React.SetStateAction<number | null>>;
  viewSettings: ViewSettings;
  setViewSettings: React.Dispatch<React.SetStateAction<ViewSettings>>;
  displayMonth: Date | null;
  highlightedDate: Date | null;
  visibleRange: VisibleRange;
  displayTimeZone: string | undefined;
  selectedEvent: CalendarEvent | null;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  startEventDraft: (range: NewEventRange) => void;
  snapMinutes: number;
  defaultEventDuration: number;
  dayStartHour: number;
  dayEndHour: number;
}

export function useCalendarViewControls({
  view, numberOfDays,
  weekStartsOn, setWeekStartsOnState,
  setCurrentDate,
  setHourHeight,
  viewSettings, setViewSettings,
  displayMonth,
  highlightedDate,
  visibleRange,
  displayTimeZone,
  selectedEvent, setSelectedEventId,
  startEventDraft,
  snapMinutes, defaultEventDuration,
  dayStartHour, dayEndHour,
}: ViewControlsInput) {
  const { showWeekends, showDeclinedEvents } = viewSettings;
  const renderedHourHeightRef = React.useRef<number | null>(null);

  const changeWeekStartsOn = React.useCallback(
    (day: WeekStartsOn) => {
      if (day === weekStartsOn) return;
      setWeekStartsOnState(day);
      if (view !== "week" && view !== "month") return;
      setCurrentDate((prev) => {
        const next = getPeriodStart(
          view === "month" && displayMonth
            ? displayMonth
            : addDays(prev, WEEK_MIDDLE_OFFSET),
          view,
          day,
          numberOfDays,
          showWeekends,
        );
        return next.getTime() === prev.getTime() ? prev : next;
      });
    },
    [
      weekStartsOn,
      view,
      displayMonth,
      numberOfDays,
      showWeekends,
      setWeekStartsOnState,
      setCurrentDate,
    ],
  );

  const zoomHours = React.useCallback(
    (direction: "in" | "out") => {
      setHourHeight((prev) =>
        getZoomedHourHeight(
          prev ?? renderedHourHeightRef.current ?? FALLBACK_HOUR_HEIGHT,
          direction,
        ),
      );
    },
    [setHourHeight],
  );
  const zoomHoursIn = React.useCallback(() => zoomHours("in"), [zoomHours]);
  const zoomHoursOut = React.useCallback(() => zoomHours("out"), [zoomHours]);
  const resetHourHeight = React.useCallback(
    () => setHourHeight(null),
    [setHourHeight],
  );

  const toggleWeekends = React.useCallback(() => {
    setViewSettings((prev) => ({ ...prev, showWeekends: !prev.showWeekends }));
    if (!showWeekends || !stepsByDay(view, numberOfDays)) return;
    setCurrentDate((prev) => {
      const next = getFirstShownDay(prev, false);
      return next.getTime() === prev.getTime() ? prev : next;
    });
  }, [showWeekends, view, numberOfDays, setViewSettings, setCurrentDate]);

  const toggleDeclinedEvents = React.useCallback(() => {
    setViewSettings((prev) => ({
      ...prev,
      showDeclinedEvents: !prev.showDeclinedEvents,
    }));
    if (
      showDeclinedEvents &&
      selectedEvent &&
      isDeclinedByViewer(selectedEvent)
    ) {
      setSelectedEventId(null);
    }
  }, [showDeclinedEvents, selectedEvent, setViewSettings, setSelectedEventId]);

  const toggleWeekNumbers = React.useCallback(() => {
    setViewSettings((prev) => ({
      ...prev,
      showWeekNumbers: !prev.showWeekNumbers,
    }));
  }, [setViewSettings]);

  const addEventAtNextSlot = React.useCallback(() => {
    const now = getZonedNow(displayTimeZone);
    const day = getNextSlotDay({
      range: visibleRange,
      today: startOfDay(now),
      highlightedDate,
      firstDay:
        view === "month" && displayMonth ? displayMonth : visibleRange.start,
    });
    if (view === "month") {
      startEventDraft(getAllDayEventRange(day));
      return;
    }
    startEventDraft(
      getNextSlotEventRange(day, now, {
        snapMinutes: Math.max(1, Math.round(snapMinutes)),
        defaultEventDuration: Math.max(1, Math.round(defaultEventDuration)),
        ...resolveDayHours(dayStartHour, dayEndHour),
      }),
    );
  }, [
    visibleRange,
    view,
    displayMonth,
    highlightedDate,
    startEventDraft,
    snapMinutes,
    defaultEventDuration,
    dayStartHour,
    dayEndHour,
    displayTimeZone,
  ]);

  const reportHourHeight = React.useCallback((height: number) => {
    renderedHourHeightRef.current = height;
  }, []);

  return {
    changeWeekStartsOn,
    zoomHoursIn,
    zoomHoursOut,
    resetHourHeight,
    toggleWeekends,
    toggleDeclinedEvents,
    toggleWeekNumbers,
    addEventAtNextSlot,
    reportHourHeight,
  };
}
