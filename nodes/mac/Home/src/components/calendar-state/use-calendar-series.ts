import * as React from "react";
import { isSameDay, isSameMonth, isSameYear } from "date-fns";
import type { Locale } from "date-fns";
import {
  describeEventChange,
  getEventChangeSummary,
  getSpokenTitle,
} from "@/lib/event-utils";
import {
  EVENT_HISTORY_MERGE_MS,
  applyEventChanges,
  describeEventAction,
  recordEventHistory,
} from "@/lib/event-history";
import {
  findEventOrOccurrence,
  findEventSeries,
  findSeriesOccurrence,
  getSeriesDeleteChanges,
  getSeriesDeleteScopes,
  getSeriesEditChanges,
  getSeriesEditScopes,
} from "@/lib/recurrence";
import { fromDisplayEvent, toDisplayEvent } from "@/lib/time-zones";
import type {
  CalendarEvent,
  CalendarInfo,
  CalendarNoticeInput,
  DetailedCalendarEvent,
  EventHistory,
  EventHistoryAction,
  EventHistoryChange,
  EventHistoryEntry,
  HourCycle,
  SeriesEditScope,
  SeriesOccurrence,
  SeriesScopeAnswer,
  SeriesScopeQuestion,
  ViewType,
} from "../calendar-types";
import { toDisplayOccurrence } from "./helpers";
import type {
  CalendarSeriesScopeValue,
  CalendarSeriesValue,
  PendingSeriesChange,
} from "./types";

export function useSeriesPending(eventsRef: React.RefObject<CalendarEvent[]>) {
  const [pendingSeriesChange, setPendingSeriesChange] =
    React.useState<PendingSeriesChange | null>(null);
  const pendingSeriesChangeRef = React.useRef<PendingSeriesChange | null>(null);
  const seriesDialogCountRef = React.useRef(0);

  const setPending = React.useCallback((next: PendingSeriesChange | null) => {
    pendingSeriesChangeRef.current = next;
    setPendingSeriesChange(next);
  }, []);

  const registerSeriesDialog = React.useCallback(() => {
    seriesDialogCountRef.current += 1;
    return () => {
      seriesDialogCountRef.current -= 1;
    };
  }, []);

  const resolveDrawn = React.useCallback(
    (eventId: string): DetailedCalendarEvent | null =>
      findEventOrOccurrence(eventsRef.current, eventId),
    [eventsRef],
  );

  const holdSeriesChange = React.useCallback(
    (after: DetailedCalendarEvent, isAsking: boolean) => {
      const pending = pendingSeriesChangeRef.current;
      const before =
        pending?.action === "update" && pending.before.id === after.id
          ? pending.before
          : resolveDrawn(after.id);
      if (!before) return;
      if (getSeriesEditScopes(eventsRef.current, before, after).length === 0) {
        setPending(null);
        return;
      }
      setPending({ action: "update", before, after, isAsking, onLeave: null });
    },
    [eventsRef, resolveDrawn, setPending],
  );

  const afterSeriesChange = React.useCallback(
    (action: () => void) => {
      const pending = pendingSeriesChangeRef.current;
      if (!pending) {
        action();
        return;
      }
      if (pending.isAsking) return;
      setPending({ ...pending, isAsking: true, onLeave: action });
    },
    [setPending],
  );

  const isWaitingDate = React.useCallback(
    (eventId: string) => pendingSeriesChangeRef.current?.before.id === eventId,
    [],
  );

  return {
    pendingSeriesChange,
    pendingSeriesChangeRef,
    seriesDialogCountRef,
    setPending,
    registerSeriesDialog,
    resolveDrawn,
    holdSeriesChange,
    afterSeriesChange,
    isWaitingDate,
  };
}

interface SeriesMutationsInput {
  eventsRef: React.RefObject<CalendarEvent[]>;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  seriesDialogCountRef: React.RefObject<number>;
  resolveDrawn: (eventId: string) => DetailedCalendarEvent | null;
  holdSeriesChange: (after: DetailedCalendarEvent, isAsking: boolean) => void;
  isWaitingDate: (eventId: string) => boolean;
  selectedEventId: string | null;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  commitChanges: (changes: EventHistoryChange[]) => void;
  setHistory: React.Dispatch<React.SetStateAction<EventHistory>>;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  announce: (text: string) => void;
  openNotice: (
    content: CalendarNoticeInput,
    step: EventHistoryEntry | null,
  ) => void;
  displayTimeZone: string | undefined;
  hourCycle: HourCycle;
  locale: Locale;
}

export function useSeriesMutations({
  eventsRef,
  pendingSeriesChangeRef,
  seriesDialogCountRef,
  resolveDrawn,
  holdSeriesChange,
  isWaitingDate,
  selectedEventId,
  setSelectedEventId,
  commitChanges,
  setHistory,
  recordHistory,
  announce,
  openNotice,
  displayTimeZone,
  hourCycle,
  locale,
}: SeriesMutationsInput) {
  const toStoredEvent = React.useCallback(
    (shownEvent: CalendarEvent): CalendarEvent => {
      const pending = pendingSeriesChangeRef.current;
      const previous =
        pending?.action === "update" && pending.before.id === shownEvent.id
          ? pending.after
          : (eventsRef.current.find((e) => e.id === shownEvent.id) ??
            findEventOrOccurrence(eventsRef.current, shownEvent.id) ??
            undefined);
      return fromDisplayEvent(shownEvent, displayTimeZone, previous);
    },
    [displayTimeZone, eventsRef, pendingSeriesChangeRef],
  );

  const applySeriesEdit = React.useCallback(
    (
      before: DetailedCalendarEvent,
      after: DetailedCalendarEvent,
      scope: SeriesEditScope,
    ) => {
      const { changes, occurrenceId } = getSeriesEditChanges({
        events: eventsRef.current,
        before,
        after,
        scope,
        newSeriesId: crypto.randomUUID(),
      });
      if (changes.length === 0) return;
      commitChanges(changes);
      eventsRef.current = applyEventChanges(eventsRef.current, changes);
      setHistory((prev) => {
        const top = prev.past[prev.past.length - 1];
        const time = Math.max(
          Date.now(),
          (top?.time ?? 0) + EVENT_HISTORY_MERGE_MS,
        );
        return recordEventHistory(prev, { action: "edit", changes, time });
      });
      setSelectedEventId((prev) => (prev === before.id ? occurrenceId : prev));
      const message = describeEventChange(
        toDisplayEvent(before, displayTimeZone),
        toDisplayEvent(after, displayTimeZone),
        hourCycle,
        locale,
      );
      if (message) announce(message);
      openNotice({ message: "Event updated" }, null);
    },
    [
      eventsRef,
      commitChanges,
      setHistory,
      setSelectedEventId,
      hourCycle,
      locale,
      announce,
      openNotice,
      displayTimeZone,
    ],
  );

  const applySeriesDelete = React.useCallback(
    (event: DetailedCalendarEvent, scope: SeriesEditScope) => {
      const changes = getSeriesDeleteChanges({
        events: eventsRef.current,
        event,
        scope,
      });
      if (changes.length === 0) return;
      commitChanges(changes);
      eventsRef.current = applyEventChanges(eventsRef.current, changes);
      const step = recordHistory("delete", changes);
      setSelectedEventId((prev) => (prev === event.id ? null : prev));
      announce(describeEventAction("delete", event));
      openNotice(
        {
          message: scope === "all" ? "All events deleted" : "Event deleted",
          title: getSpokenTitle(event),
        },
        step,
      );
    },
    [
      eventsRef,
      commitChanges,
      recordHistory,
      setSelectedEventId,
      announce,
      openNotice,
    ],
  );

  const editSeriesEvent = React.useCallback(
    (event: CalendarEvent, apply: (event: CalendarEvent) => void) => {
      const isWaiting = isWaitingDate(event.id);
      const drawn = isWaiting
        ? (pendingSeriesChangeRef.current?.before ?? null)
        : resolveDrawn(event.id);
      const repeats =
        drawn !== null && findEventSeries(eventsRef.current, drawn) !== null;
      if (
        repeats &&
        (isWaiting || selectedEventId === event.id) &&
        seriesDialogCountRef.current > 0
      ) {
        holdSeriesChange(toStoredEvent(event) as DetailedCalendarEvent, false);
        return;
      }
      apply(event);
    },
    [
      isWaitingDate,
      pendingSeriesChangeRef,
      resolveDrawn,
      eventsRef,
      selectedEventId,
      seriesDialogCountRef,
      holdSeriesChange,
      toStoredEvent,
    ],
  );

  return { toStoredEvent, applySeriesEdit, applySeriesDelete, editSeriesEvent };
}

interface SeriesScopeDialogInput {
  events: CalendarEvent[];
  pendingSeriesChange: PendingSeriesChange | null;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  setPending: (next: PendingSeriesChange | null) => void;
  registerSeriesDialog: () => () => void;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  setGroupSelection: React.Dispatch<React.SetStateAction<string[] | null>>;
  onEventSelect?: (eventId: string) => void;
  applySeriesEdit: (
    before: DetailedCalendarEvent,
    after: DetailedCalendarEvent,
    scope: SeriesEditScope,
  ) => void;
  applySeriesDelete: (
    event: DetailedCalendarEvent,
    scope: SeriesEditScope,
  ) => void;
  editSeriesEvent: (
    event: CalendarEvent,
    apply: (event: CalendarEvent) => void,
  ) => void;
  displayTimeZone: string | undefined;
  hourCycle: HourCycle;
  locale: Locale;
  calendars: CalendarInfo[];
}

export function useSeriesScopeDialog({
  events,
  pendingSeriesChange,
  pendingSeriesChangeRef,
  setPending,
  registerSeriesDialog,
  setSelectedEventId,
  setGroupSelection,
  onEventSelect,
  applySeriesEdit,
  applySeriesDelete,
  editSeriesEvent,
  displayTimeZone,
  hourCycle,
  locale,
  calendars,
}: SeriesScopeDialogInput): CalendarSeriesScopeValue {
  const answerSeriesScope = React.useCallback(
    (answer: SeriesScopeAnswer) => {
      const pending = pendingSeriesChangeRef.current;
      if (!pending) return;
      if (answer.action === "continue") {
        setPending({ ...pending, isAsking: false, onLeave: null });
        setGroupSelection(null);
        setSelectedEventId(pending.before.id);
        onEventSelect?.(pending.before.id);
        return;
      }
      setPending(null);
      if (answer.action === "delete") {
        applySeriesDelete(pending.before, answer.scope);
        return;
      }
      if (answer.action === "cancel") return;
      if (answer.action === "save") {
        applySeriesEdit(pending.before, pending.after, answer.scope);
      }
      pending.onLeave?.();
    },
    [
      pendingSeriesChangeRef,
      setPending,
      setGroupSelection,
      setSelectedEventId,
      onEventSelect,
      applySeriesEdit,
      applySeriesDelete,
    ],
  );

  const previewSeriesChange = React.useCallback(
    <TEvent extends CalendarEvent>(drawn: TEvent[]): TEvent[] => {
      if (pendingSeriesChange?.action !== "update") return drawn;
      const shown = toDisplayEvent(pendingSeriesChange.after, displayTimeZone);
      return drawn.map((event) =>
        event.id === pendingSeriesChange.before.id ? (shown as TEvent) : event,
      );
    },
    [pendingSeriesChange, displayTimeZone],
  );

  const seriesQuestion = React.useMemo<SeriesScopeQuestion | null>(() => {
    const pending = pendingSeriesChange;
    if (!pending?.isAsking) return null;
    if (pending.action === "delete") {
      return {
        action: "delete",
        title: pending.before.title,
        scopes: getSeriesDeleteScopes(events, pending.before),
        summary: [],
      };
    }
    return {
      action: "update",
      title: pending.before.title,
      scopes: getSeriesEditScopes(events, pending.before, pending.after),
      summary: getEventChangeSummary(
        toDisplayEvent(pending.before, displayTimeZone),
        toDisplayEvent(pending.after, displayTimeZone),
        { hourCycle, locale, calendars },
      ),
    };
  }, [
    pendingSeriesChange,
    events,
    hourCycle,
    locale,
    calendars,
    displayTimeZone,
  ]);

  return React.useMemo<CalendarSeriesScopeValue>(
    () => ({
      question: seriesQuestion,
      answer: answerSeriesScope,
      registerDialog: registerSeriesDialog,
      pendingEventId:
        pendingSeriesChange?.action === "update"
          ? pendingSeriesChange.before.id
          : null,
      previewEvents: previewSeriesChange,
      editEvent: editSeriesEvent,
    }),
    [
      seriesQuestion,
      answerSeriesScope,
      registerSeriesDialog,
      pendingSeriesChange,
      previewSeriesChange,
      editSeriesEvent,
    ],
  );
}

interface SeriesNeighborsInput {
  events: CalendarEvent[];
  storedSelectedEvent: CalendarEvent | null;
  selectedEvent: CalendarEvent | null;
  displayTimeZone: string | undefined;
  selectEvent: (eventId: string) => void;
  view: ViewType;
  currentDate: Date;
  displayMonth: Date | null;
  visibleDays: Date[];
  goToPeriodOf: (date: Date) => void;
}

export function useSeriesNeighbors({
  events,
  storedSelectedEvent,
  selectedEvent,
  displayTimeZone,
  selectEvent,
  view,
  currentDate,
  displayMonth,
  visibleDays,
  goToPeriodOf,
}: SeriesNeighborsInput) {
  const isSelectedAllDay = Boolean(storedSelectedEvent?.isAllDay);
  const previousInSeries = React.useMemo(
    () =>
      storedSelectedEvent
        ? toDisplayOccurrence(
            findSeriesOccurrence(events, storedSelectedEvent, "previous"),
            isSelectedAllDay,
            displayTimeZone,
          )
        : null,
    [events, storedSelectedEvent, isSelectedAllDay, displayTimeZone],
  );
  const nextInSeries = React.useMemo(
    () =>
      storedSelectedEvent
        ? toDisplayOccurrence(
            findSeriesOccurrence(events, storedSelectedEvent, "next"),
            isSelectedAllDay,
            displayTimeZone,
          )
        : null,
    [events, storedSelectedEvent, isSelectedAllDay, displayTimeZone],
  );

  const showSeriesOccurrence = React.useCallback(
    (occurrence: SeriesOccurrence) => {
      selectEvent(occurrence.id);
      const start = occurrence.start;
      if (view === "year" && isSameYear(start, currentDate)) return;
      const isOnScreen =
        view === "month"
          ? isSameMonth(start, displayMonth ?? currentDate)
          : visibleDays.some((day) => isSameDay(day, start));
      if (isOnScreen) return;
      goToPeriodOf(start);
    },
    [selectEvent, view, displayMonth, currentDate, visibleDays, goToPeriodOf],
  );

  const series = React.useMemo<CalendarSeriesValue>(
    () => ({
      eventId: selectedEvent?.id ?? null,
      previousInSeries,
      nextInSeries,
      showSeriesOccurrence,
    }),
    [selectedEvent, previousInSeries, nextInSeries, showSeriesOccurrence],
  );

  return { previousInSeries, nextInSeries, showSeriesOccurrence, series };
}
