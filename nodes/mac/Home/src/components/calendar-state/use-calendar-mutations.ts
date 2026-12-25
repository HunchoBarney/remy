import * as React from "react";
import type { Locale } from "date-fns";
import { describeEventChange, describeEventTime } from "@/lib/event-utils";
import {
  describeEventAction,
  describeEventNotice,
  getPastedEventTimes,
  resolvePasteTarget,
} from "@/lib/event-history";
import {
  describeGroupAction,
  describeGroupNotice,
  getEventRemovalChanges,
  getPastedGroupTimes,
  isEventMove,
} from "@/lib/event-selection";
import {
  applyRecurringEdit,
  createStandaloneCopy,
  findEventOrOccurrence,
  findEventSeries,
  getSeriesDeleteScopes,
  getSeriesEditScopes,
} from "@/lib/recurrence";
import {
  fromDisplayEvent,
  getZonedNow,
  toDisplayEvent,
} from "@/lib/time-zones";
import type {
  CalendarEvent,
  CalendarNoticeInput,
  DetailedCalendarEvent,
  EventHistoryAction,
  EventHistoryChange,
  EventHistoryEntry,
  EventPasteTarget,
  HourCycle,
  SeriesEditScope,
  ViewType,
  VisibleRange,
} from "../calendar-types";
import {
  buildGroupMoveChanges,
  buildRemoveEventsChanges,
  resolveSeriesScope,
} from "./helpers";
import type {
  CalendarEventActionsValue,
  EventDraftState,
  PendingSeriesChange,
} from "./types";

function handleSeriesUpdate(
  events: CalendarEvent[],
  drawn: DetailedCalendarEvent,
  edited: DetailedCalendarEvent,
  scope: SeriesEditScope | undefined,
  pending: PendingSeriesChange | null,
  canAsk: boolean,
  setPending: (next: PendingSeriesChange | null) => void,
  applySeriesEdit: (
    before: DetailedCalendarEvent,
    after: DetailedCalendarEvent,
    scope: SeriesEditScope,
  ) => void,
  holdSeriesChange: (after: DetailedCalendarEvent, isAsking: boolean) => void,
): boolean {
  if (!findEventSeries(events, drawn)) return false;
  const scopes = getSeriesEditScopes(events, drawn, edited);
  if (scopes.length === 0) {
    if (pending?.before.id === edited.id) setPending(null);
    return true;
  }
  const chosen = resolveSeriesScope(scope, scopes, canAsk);
  if (chosen) {
    setPending(null);
    applySeriesEdit(drawn, edited, chosen);
    return true;
  }
  holdSeriesChange(edited, true);
  return true;
}

function commitSingleEventUpdate(
  current: CalendarEvent[],
  updatedEvent: CalendarEvent,
  setEvents: React.Dispatch<React.SetStateAction<CalendarEvent[]>>,
  commitChanges: (changes: EventHistoryChange[]) => void,
  onEventUpdate: ((event: CalendarEvent) => void) | undefined,
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry,
): { previous?: CalendarEvent; next: CalendarEvent } {
  const index = current.findIndex((e) => e.id === updatedEvent.id);
  const stored = index === -1 ? undefined : current[index];
  const generated = stored
    ? null
    : findEventOrOccurrence(current, updatedEvent.id);
  const previous = stored ?? generated ?? undefined;
  const next = previous
    ? applyRecurringEdit(current, previous, updatedEvent)
    : updatedEvent;
  if (generated) {
    const changes: EventHistoryChange[] = [
      { before: null, after: next, index: current.length },
    ];
    commitChanges(changes);
    recordHistory("create", changes);
  } else {
    setEvents((prev) => prev.map((e) => (e.id === next.id ? next : e)));
    onEventUpdate?.(next);
    if (previous) {
      recordHistory("edit", [{ before: previous, after: next, index }]);
    }
  }
  return { previous, next };
}

interface CalendarEditsInput {
  eventsRef: React.RefObject<CalendarEvent[]>;
  displayTimeZone: string | undefined;
  hourCycle: HourCycle;
  locale: Locale;
  setEvents: React.Dispatch<React.SetStateAction<CalendarEvent[]>>;
  commitChanges: (changes: EventHistoryChange[]) => void;
  onEventUpdate?: (event: CalendarEvent) => void;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  groupStepsRef: React.RefObject<WeakMap<EventHistoryEntry, string[]>>;
  announce: (text: string) => void;
  draftStateRef: React.RefObject<EventDraftState | null>;
  saveEventDraft: (event: CalendarEvent) => void;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  seriesDialogCountRef: React.RefObject<number>;
  setPending: (next: PendingSeriesChange | null) => void;
  resolveDrawn: (eventId: string) => DetailedCalendarEvent | null;
  holdSeriesChange: (after: DetailedCalendarEvent, isAsking: boolean) => void;
  afterSeriesChange: (action: () => void) => void;
  isWaitingDate: (eventId: string) => boolean;
  toStoredEvent: (shownEvent: CalendarEvent) => CalendarEvent;
  applySeriesEdit: (
    before: DetailedCalendarEvent,
    after: DetailedCalendarEvent,
    scope: SeriesEditScope,
  ) => void;
  editSeriesEvent: (
    event: CalendarEvent,
    apply: (event: CalendarEvent) => void,
  ) => void;
  getActionGroup: (eventId: string) => string[] | null;
}

export function useCalendarEdits(input: CalendarEditsInput) {
  const {
    eventsRef, displayTimeZone, hourCycle, locale, setEvents, commitChanges,
    onEventUpdate, recordHistory, groupStepsRef, announce, draftStateRef,
    saveEventDraft, pendingSeriesChangeRef, seriesDialogCountRef, setPending,
    resolveDrawn, holdSeriesChange, afterSeriesChange, isWaitingDate,
    toStoredEvent, applySeriesEdit, editSeriesEvent, getActionGroup,
  } = input;
  const moveEventGroup = React.useCallback(
    (
      eventIds: string[],
      previous: CalendarEvent,
      shownMoved: CalendarEvent,
    ) => {
      const moved = toStoredEvent(shownMoved);
      const merged = buildGroupMoveChanges(
        eventsRef.current,
        eventIds,
        previous,
        moved,
        shownMoved,
        displayTimeZone,
      );
      commitChanges(merged);
      const step = recordHistory("edit", merged);
      groupStepsRef.current.set(step, eventIds);
      announce(describeGroupAction("move", merged.length));
    },
    [
      eventsRef,
      toStoredEvent,
      displayTimeZone,
      commitChanges,
      recordHistory,
      groupStepsRef,
      announce,
    ],
  );

  const applyEventUpdate = React.useCallback(
    (shownEvent: CalendarEvent, scope?: SeriesEditScope) => {
      const group = getActionGroup(shownEvent.id);
      const grouped = group ? resolveDrawn(shownEvent.id) : null;
      if (
        group &&
        grouped &&
        isEventMove(toDisplayEvent(grouped, displayTimeZone), shownEvent)
      ) {
        moveEventGroup(group, grouped, shownEvent);
        return;
      }
      const updatedEvent = toStoredEvent(shownEvent);
      const pending = pendingSeriesChangeRef.current;
      const drawn =
        pending?.action === "update" && pending.before.id === updatedEvent.id
          ? pending.before
          : resolveDrawn(updatedEvent.id);
      if (
        drawn &&
        handleSeriesUpdate(
          eventsRef.current,
          drawn,
          updatedEvent as DetailedCalendarEvent,
          scope,
          pending,
          seriesDialogCountRef.current > 0,
          setPending,
          applySeriesEdit,
          holdSeriesChange,
        )
      ) {
        return;
      }
      const { previous, next } = commitSingleEventUpdate(
        eventsRef.current,
        updatedEvent,
        setEvents,
        commitChanges,
        onEventUpdate,
        recordHistory,
      );
      if (!previous) return;
      const message = describeEventChange(
        toDisplayEvent(previous, displayTimeZone),
        toDisplayEvent(next, displayTimeZone),
        hourCycle,
        locale,
      );
      if (message) announce(message);
    },
    [
      eventsRef,
      pendingSeriesChangeRef,
      seriesDialogCountRef,
      setEvents,
      commitChanges,
      onEventUpdate,
      hourCycle,
      locale,
      announce,
      recordHistory,
      displayTimeZone,
      toStoredEvent,
      resolveDrawn,
      setPending,
      applySeriesEdit,
      holdSeriesChange,
      getActionGroup,
      moveEventGroup,
    ],
  );

  const updateEvent = React.useCallback(
    (updatedEvent: CalendarEvent, scope?: SeriesEditScope) => {
      const draft = draftStateRef.current;
      if (draft?.event.id === updatedEvent.id) {
        saveEventDraft(
          fromDisplayEvent(updatedEvent, displayTimeZone, draft.event),
        );
        return;
      }
      if (pendingSeriesChangeRef.current && !isWaitingDate(updatedEvent.id)) {
        afterSeriesChange(() => applyEventUpdate(updatedEvent, scope));
        return;
      }
      applyEventUpdate(updatedEvent, scope);
    },
    [
      draftStateRef,
      pendingSeriesChangeRef,
      isWaitingDate,
      afterSeriesChange,
      applyEventUpdate,
      saveEventDraft,
      displayTimeZone,
    ],
  );

  const editEvent = React.useCallback(
    (event: CalendarEvent) => editSeriesEvent(event, updateEvent),
    [editSeriesEvent, updateEvent],
  );

  return { updateEvent, editEvent };
}

interface DeletionsInput {
  eventsRef: React.RefObject<CalendarEvent[]>;
  commitChanges: (changes: EventHistoryChange[]) => void;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  groupStepsRef: React.RefObject<WeakMap<EventHistoryEntry, string[]>>;
  announce: (text: string) => void;
  openNotice: (
    content: CalendarNoticeInput,
    step: EventHistoryEntry | null,
  ) => void;
  draftStateRef: React.RefObject<EventDraftState | null>;
  closeEventDraft: () => void;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  setGroupSelection: React.Dispatch<React.SetStateAction<string[] | null>>;
  getActionGroup: (eventId: string) => string[] | null;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  seriesDialogCountRef: React.RefObject<number>;
  setPending: (next: PendingSeriesChange | null) => void;
  resolveDrawn: (eventId: string) => DetailedCalendarEvent | null;
  afterSeriesChange: (action: () => void) => void;
  isWaitingDate: (eventId: string) => boolean;
  applySeriesDelete: (
    event: DetailedCalendarEvent,
    scope: SeriesEditScope,
  ) => void;
}

export function useCalendarDeletions({
  eventsRef,
  commitChanges, recordHistory, groupStepsRef,
  announce, openNotice,
  draftStateRef, closeEventDraft,
  setSelectedEventId, setGroupSelection, getActionGroup,
  pendingSeriesChangeRef, seriesDialogCountRef, setPending,
  resolveDrawn,
  afterSeriesChange,
  isWaitingDate,
  applySeriesDelete,
}: DeletionsInput) {
  const removeEvent = React.useCallback(
    (eventId: string, action: "delete" | "cut") => {
      if (draftStateRef.current?.event.id === eventId) {
        closeEventDraft();
        setSelectedEventId(null);
        return null;
      }
      const current = eventsRef.current;
      const index = current.findIndex((e) => e.id === eventId);
      const event = current[index] ?? findEventOrOccurrence(current, eventId);
      if (!event) return null;
      const changes = getEventRemovalChanges(current, event);
      commitChanges(changes);
      const step = recordHistory(action, changes);
      setSelectedEventId((prev) => (prev === eventId ? null : prev));
      return { event, step };
    },
    [
      draftStateRef,
      eventsRef,
      commitChanges,
      recordHistory,
      closeEventDraft,
      setSelectedEventId,
    ],
  );

  const removeEvents = React.useCallback(
    (eventIds: string[], action: "delete" | "cut") => {
      const { changes, removed } = buildRemoveEventsChanges(
        eventsRef.current,
        eventIds,
      );
      if (removed.length === 0) return null;
      commitChanges(changes);
      const step = recordHistory(action, changes);
      groupStepsRef.current.set(
        step,
        removed.map((event) => event.id),
      );
      setGroupSelection(null);
      setSelectedEventId(null);
      return { events: removed, step };
    },
    [
      eventsRef,
      commitChanges,
      recordHistory,
      groupStepsRef,
      setGroupSelection,
      setSelectedEventId,
    ],
  );

  const applyEventDelete = React.useCallback(
    (eventId: string, scope?: SeriesEditScope) => {
      const event = resolveDrawn(eventId);
      const scopes = event
        ? getSeriesDeleteScopes(eventsRef.current, event)
        : [];
      if (event && scopes.length > 0) {
        const chosen = resolveSeriesScope(
          scope,
          scopes,
          seriesDialogCountRef.current > 0,
        );
        if (chosen) {
          setPending(null);
          applySeriesDelete(event, chosen);
          return;
        }
        setPending({
          action: "delete",
          before: event,
          after: event,
          isAsking: true,
          onLeave: null,
        });
        return;
      }
      const removed = removeEvent(eventId, "delete");
      if (!removed) return;
      announce(describeEventAction("delete", removed.event));
      openNotice(describeEventNotice("delete", removed.event), removed.step);
    },
    [
      eventsRef,
      seriesDialogCountRef,
      resolveDrawn,
      setPending,
      applySeriesDelete,
      removeEvent,
      announce,
      openNotice,
    ],
  );

  const deleteEvent = React.useCallback(
    (eventId: string, scope?: SeriesEditScope) => {
      const group = getActionGroup(eventId);
      if (group) {
        afterSeriesChange(() => {
          const removedGroup = removeEvents(group, "delete");
          if (!removedGroup) return;
          const count = removedGroup.events.length;
          announce(describeGroupAction("delete", count));
          openNotice(describeGroupNotice("delete", count), removedGroup.step);
        });
        return;
      }
      if (pendingSeriesChangeRef.current && !isWaitingDate(eventId)) {
        afterSeriesChange(() => applyEventDelete(eventId, scope));
        return;
      }
      applyEventDelete(eventId, scope);
    },
    [
      pendingSeriesChangeRef,
      getActionGroup,
      removeEvents,
      announce,
      openNotice,
      isWaitingDate,
      afterSeriesChange,
      applyEventDelete,
    ],
  );

  return { removeEvent, removeEvents, deleteEvent };
}

interface CopiesInput {
  eventsRef: React.RefObject<CalendarEvent[]>;
  displayTimeZone: string | undefined;
  hourCycle: HourCycle;
  locale: Locale;
  commitChanges: (changes: EventHistoryChange[]) => void;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  groupStepsRef: React.RefObject<WeakMap<EventHistoryEntry, string[]>>;
  announce: (text: string) => void;
  setSelectedEventIds: (eventIds: string[]) => void;
  selectEvent: (eventId: string) => void;
  getActionGroup: (eventId: string) => string[] | null;
}

export function useCalendarCopies({
  eventsRef,
  displayTimeZone,
  hourCycle,
  locale,
  commitChanges,
  recordHistory,
  groupStepsRef,
  announce,
  setSelectedEventIds,
  selectEvent,
  getActionGroup,
}: CopiesInput) {
  const findEvents = React.useCallback(
    (eventIds: string[]) =>
      eventIds.flatMap((eventId) => {
        const event = findEventOrOccurrence(eventsRef.current, eventId);
        return event ? [event] : [];
      }),
    [eventsRef],
  );

  const addEventCopy = React.useCallback(
    (copy: CalendarEvent, action: "duplicate" | "paste") => {
      const changes: EventHistoryChange[] = [
        { before: null, after: copy, index: eventsRef.current.length },
      ];
      commitChanges(changes);
      recordHistory(action, changes);
      selectEvent(copy.id);
      announce(
        `${describeEventAction(action, copy)}, ${describeEventTime(toDisplayEvent(copy, displayTimeZone), hourCycle, locale)}`,
      );
    },
    [
      eventsRef,
      commitChanges,
      recordHistory,
      selectEvent,
      announce,
      hourCycle,
      locale,
      displayTimeZone,
    ],
  );

  const addEventCopies = React.useCallback(
    (copies: CalendarEvent[], action: "duplicate" | "paste") => {
      const start = eventsRef.current.length;
      const changes: EventHistoryChange[] = copies.map((copy, offset) => ({
        before: null,
        after: copy,
        index: start + offset,
      }));
      commitChanges(changes);
      const step = recordHistory(action, changes);
      const copyIds = copies.map((copy) => copy.id);
      groupStepsRef.current.set(step, copyIds);
      setSelectedEventIds(copyIds);
      announce(describeGroupAction(action, copies.length));
    },
    [
      eventsRef,
      commitChanges,
      recordHistory,
      groupStepsRef,
      setSelectedEventIds,
      announce,
    ],
  );

  const duplicateEvent = React.useCallback(
    (eventId: string) => {
      const group = getActionGroup(eventId);
      if (group) {
        const sources = findEvents(group);
        if (sources.length === 0) return;
        addEventCopies(
          sources.map((source) =>
            createStandaloneCopy(source, crypto.randomUUID()),
          ),
          "duplicate",
        );
        return;
      }
      const source = findEventOrOccurrence(eventsRef.current, eventId);
      if (!source) return;
      addEventCopy(
        createStandaloneCopy(source, crypto.randomUUID()),
        "duplicate",
      );
    },
    [eventsRef, getActionGroup, findEvents, addEventCopies, addEventCopy],
  );

  return { findEvents, addEventCopy, addEventCopies, duplicateEvent };
}

interface ClipboardInput {
  eventsRef: React.RefObject<CalendarEvent[]>;
  displayTimeZone: string | undefined;
  view: ViewType;
  visibleRange: VisibleRange;
  currentDate: Date;
  announce: (text: string) => void;
  openNotice: (
    content: CalendarNoticeInput,
    step: EventHistoryEntry | null,
  ) => void;
  getActionGroup: (eventId: string) => string[] | null;
  afterSeriesChange: (action: () => void) => void;
  removeEvent: (
    eventId: string,
    action: "delete" | "cut",
  ) => { event: CalendarEvent; step: EventHistoryEntry } | null;
  removeEvents: (
    eventIds: string[],
    action: "delete" | "cut",
  ) => { events: CalendarEvent[]; step: EventHistoryEntry } | null;
  deleteEvent: (eventId: string, scope?: SeriesEditScope) => void;
  findEvents: (eventIds: string[]) => CalendarEvent[];
  addEventCopy: (copy: CalendarEvent, action: "duplicate" | "paste") => void;
  addEventCopies: (
    copies: CalendarEvent[],
    action: "duplicate" | "paste",
  ) => void;
  duplicateEvent: (eventId: string) => void;
}

export function useCalendarClipboard({
  eventsRef,
  displayTimeZone,
  view,
  visibleRange,
  currentDate,
  announce,
  openNotice,
  getActionGroup,
  afterSeriesChange,
  removeEvent,
  removeEvents,
  deleteEvent,
  findEvents,
  addEventCopy,
  addEventCopies,
  duplicateEvent,
}: ClipboardInput) {
  const [copiedEvent, setCopiedEvent] = React.useState<CalendarEvent | null>(
    null,
  );
  const [copiedGroup, setCopiedGroup] = React.useState<CalendarEvent[] | null>(
    null,
  );
  const pasteTargetRef = React.useRef<EventPasteTarget | null>(null);

  const reportPasteTarget = React.useCallback((target: EventPasteTarget) => {
    pasteTargetRef.current = target;
  }, []);

  const cutEvent = React.useCallback(
    (eventId: string) => {
      afterSeriesChange(() => {
        const group = getActionGroup(eventId);
        if (group) {
          const removedGroup = removeEvents(group, "cut");
          if (!removedGroup) return;
          const count = removedGroup.events.length;
          setCopiedEvent(removedGroup.events[0]);
          setCopiedGroup(removedGroup.events);
          announce(describeGroupAction("cut", count));
          openNotice(describeGroupNotice("cut", count), removedGroup.step);
          return;
        }
        const removed = removeEvent(eventId, "cut");
        if (!removed) return;
        setCopiedEvent(removed.event);
        setCopiedGroup(null);
        announce(describeEventAction("cut", removed.event));
        openNotice(describeEventNotice("cut", removed.event), removed.step);
      });
    },
    [
      afterSeriesChange,
      getActionGroup,
      removeEvents,
      removeEvent,
      announce,
      openNotice,
    ],
  );

  const copyEvent = React.useCallback(
    (eventId: string) => {
      const group = getActionGroup(eventId);
      if (group) {
        const copied = findEvents(group);
        if (copied.length === 0) return;
        setCopiedEvent(copied[0]);
        setCopiedGroup(copied);
        announce(describeGroupAction("copy", copied.length));
        openNotice(describeGroupNotice("copy", copied.length), null);
        return;
      }
      const event = findEventOrOccurrence(eventsRef.current, eventId);
      if (!event) return;
      setCopiedEvent(event);
      setCopiedGroup(null);
      announce(describeEventAction("copy", event));
      openNotice(describeEventNotice("copy", event), null);
    },
    [eventsRef, getActionGroup, findEvents, announce, openNotice],
  );

  const pasteEvent = React.useCallback(() => {
    if (!copiedEvent || view === "year") return;
    const target = resolvePasteTarget(
      pasteTargetRef.current,
      visibleRange,
      getZonedNow(displayTimeZone),
      currentDate,
    );
    if (copiedGroup && copiedGroup.length > 1) {
      const shownSources = copiedGroup.map((source) =>
        toDisplayEvent(source, displayTimeZone),
      );
      const times = getPastedGroupTimes(shownSources, target);
      addEventCopies(
        copiedGroup.map((source, index) =>
          fromDisplayEvent(
            {
              ...createStandaloneCopy(source, crypto.randomUUID()),
              ...times[index],
            },
            displayTimeZone,
          ),
        ),
        "paste",
      );
      return;
    }
    const copy = {
      ...createStandaloneCopy(copiedEvent, crypto.randomUUID()),
      ...getPastedEventTimes(
        toDisplayEvent(copiedEvent, displayTimeZone),
        target,
      ),
    };
    addEventCopy(fromDisplayEvent(copy, displayTimeZone), "paste");
  }, [
    copiedEvent,
    copiedGroup,
    view,
    visibleRange,
    currentDate,
    addEventCopies,
    addEventCopy,
    displayTimeZone,
  ]);

  const eventActions = React.useMemo<CalendarEventActionsValue>(
    () => ({
      cutEvent,
      copyEvent,
      duplicateEvent,
      deleteEvent,
      hasCopiedEvent: copiedEvent !== null,
    }),
    [cutEvent, copyEvent, duplicateEvent, deleteEvent, copiedEvent],
  );

  return { reportPasteTarget, cutEvent, copyEvent, pasteEvent, eventActions };
}
