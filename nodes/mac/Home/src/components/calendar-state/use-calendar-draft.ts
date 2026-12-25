import * as React from "react";
import type { Locale } from "date-fns";
import { describeEventCreated, describeEventDraft } from "@/lib/event-utils";
import {
  fromDisplayEvent,
  fromDisplayRange,
  toDisplayEvent,
} from "@/lib/time-zones";
import type {
  CalendarEvent,
  EventContact,
  EventDrawPhase,
  EventHistoryAction,
  EventHistoryChange,
  EventHistoryEntry,
  HourCycle,
  NewEventRange,
} from "../calendar-types";
import {
  createDefaultEvent,
  isEventDraftEdited,
  withMeetingParticipants,
} from "./helpers";
import type { EventDraftState, PendingSeriesChange } from "./types";

interface DraftCoreInput {
  selectedEventId: string | null;
  displayTimeZone: string | undefined;
  setEvents: React.Dispatch<React.SetStateAction<CalendarEvent[]>>;
  eventsRef: React.RefObject<CalendarEvent[]>;
  onEventCreate?: (event: CalendarEvent) => void;
  onDraftEdit?: (draft: CalendarEvent | null) => void;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  announce: (text: string) => void;
  hourCycle: HourCycle;
  locale: Locale;
}

export function useDraftCore({
  selectedEventId,
  displayTimeZone,
  setEvents,
  eventsRef,
  onEventCreate,
  onDraftEdit,
  recordHistory,
  announce,
  hourCycle,
  locale,
}: DraftCoreInput) {
  const [titleFocusEventId, setTitleFocusEventId] = React.useState<
    string | null
  >(null);
  const [draftState, setDraftState] = React.useState<EventDraftState | null>(
    null,
  );
  const [draftOriginId, setDraftOriginId] = React.useState<string | null>(null);
  if (draftOriginId !== null && draftOriginId !== selectedEventId) {
    setDraftOriginId(null);
  }

  const activeDraftState =
    draftState !== null && draftState.event.id === selectedEventId
      ? draftState
      : null;
  const storedDraft = activeDraftState?.event ?? null;
  const isDraftAnEvent =
    activeDraftState !== null &&
    (activeDraftState.isEvent ||
      isEventDraftEdited(activeDraftState.event, activeDraftState.base));
  const draftStateRef = React.useRef<EventDraftState | null>(activeDraftState);

  React.useEffect(() => {
    draftStateRef.current = activeDraftState;
  }, [activeDraftState]);

  const hasTypedDraftRef = React.useRef(false);
  const typedDraft =
    activeDraftState &&
    isEventDraftEdited(activeDraftState.event, activeDraftState.base)
      ? activeDraftState.event
      : null;
  const reportDraftEdit = React.useEffectEvent(
    (draft: CalendarEvent | null) => onDraftEdit?.(draft),
  );
  React.useEffect(() => {
    if (!typedDraft && !hasTypedDraftRef.current) return;
    hasTypedDraftRef.current = typedDraft !== null;
    reportDraftEdit(typedDraft);
  }, [typedDraft]);

  const activeDraft = React.useMemo(
    () => storedDraft && toDisplayEvent(storedDraft, displayTimeZone),
    [storedDraft, displayTimeZone],
  );

  const pendingTitleFocusId =
    titleFocusEventId === selectedEventId ? titleFocusEventId : null;
  const clearTitleFocus = React.useCallback(() => {
    setTitleFocusEventId(null);
  }, []);

  const closeEventDraft = React.useCallback(() => {
    draftStateRef.current = null;
    setDraftState(null);
  }, []);

  const saveEventDraft = React.useCallback(
    (event: CalendarEvent) => {
      closeEventDraft();
      setEvents((prev) => [...prev, event]);
      onEventCreate?.(event);
      recordHistory("create", [
        { before: null, after: event, index: eventsRef.current.length },
      ]);
      announce(
        describeEventCreated(
          toDisplayEvent(event, displayTimeZone),
          hourCycle,
          locale,
        ),
      );
    },
    [
      closeEventDraft,
      setEvents,
      eventsRef,
      onEventCreate,
      recordHistory,
      announce,
      hourCycle,
      locale,
      displayTimeZone,
    ],
  );

  const settleEventDraft = React.useCallback((): boolean => {
    const draft = draftStateRef.current;
    if (!draft) return false;
    if (isEventDraftEdited(draft.event, draft.base)) {
      saveEventDraft({ ...draft.event, title: draft.event.title.trim() });
      return true;
    }
    closeEventDraft();
    return false;
  }, [saveEventDraft, closeEventDraft]);

  return {
    draftStateRef,
    setDraftState,
    draftOriginId,
    setDraftOriginId,
    setTitleFocusEventId,
    activeDraftState,
    storedDraft,
    isDraftAnEvent,
    activeDraft,
    pendingTitleFocusId,
    clearTitleFocus,
    closeEventDraft,
    saveEventDraft,
    settleEventDraft,
  };
}

interface DraftBuilderInput {
  draftStateRef: React.RefObject<EventDraftState | null>;
  setDraftState: React.Dispatch<React.SetStateAction<EventDraftState | null>>;
  setDraftOriginId: React.Dispatch<React.SetStateAction<string | null>>;
  setTitleFocusEventId: React.Dispatch<React.SetStateAction<string | null>>;
  closeEventDraft: () => void;
  settleEventDraft: () => boolean;
  createEvent?: (range: NewEventRange) => CalendarEvent | null;
  meetWith: string[];
  contacts: EventContact[];
  displayTimeZone: string | undefined;
  takeDraft?: (draft: CalendarEvent) => boolean;
  onEventSelect?: (eventId: string) => void;
  announce: (text: string) => void;
  hourCycle: HourCycle;
  locale: Locale;
  setGroupSelection: React.Dispatch<React.SetStateAction<string[] | null>>;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
}

export function useDraftBuilder({
  draftStateRef,
  setDraftState,
  setDraftOriginId,
  setTitleFocusEventId,
  closeEventDraft,
  settleEventDraft,
  createEvent,
  meetWith,
  contacts,
  displayTimeZone,
  takeDraft,
  onEventSelect,
  announce,
  hourCycle,
  locale,
  setGroupSelection,
  setSelectedEventId,
}: DraftBuilderInput) {
  const toStoredRange = React.useCallback(
    (range: NewEventRange): NewEventRange =>
      range.isAllDay ? range : fromDisplayRange(range, displayTimeZone),
    [displayTimeZone],
  );

  const buildEventDraft = React.useCallback(
    (range: NewEventRange): CalendarEvent | null => {
      const created = (createEvent ?? createDefaultEvent)(toStoredRange(range));
      if (!created) return null;
      const draft = withMeetingParticipants(created, meetWith, contacts);
      if (range.isAllDay && !draft.isAllDay) {
        return { ...draft, isAllDay: true };
      }
      return draft;
    },
    [createEvent, toStoredRange, meetWith, contacts],
  );

  const openEventDraft = React.useCallback(
    (draft: CalendarEvent | null, isEvent: boolean, isDrawing: boolean) => {
      settleEventDraft();
      const next = draft
        ? { event: draft, base: draft, isEvent, isDrawing }
        : null;
      draftStateRef.current = next;
      setDraftState(next);
      setDraftOriginId(draft ? draft.id : null);
      setGroupSelection(null);
      setSelectedEventId(draft ? draft.id : null);
    },
    [
      settleEventDraft,
      draftStateRef,
      setDraftState,
      setDraftOriginId,
      setGroupSelection,
      setSelectedEventId,
    ],
  );

  const discardEventDraft = React.useCallback(() => {
    closeEventDraft();
    setDraftOriginId(null);
    setSelectedEventId(null);
  }, [closeEventDraft, setDraftOriginId, setSelectedEventId]);

  const presentEventDraft = React.useCallback(
    (draft: CalendarEvent) => {
      if (takeDraft?.(draft)) {
        discardEventDraft();
        return;
      }
      setTitleFocusEventId(draft.id);
      onEventSelect?.(draft.id);
      announce(
        describeEventDraft(
          toDisplayEvent(draft, displayTimeZone),
          hourCycle,
          locale,
        ),
      );
    },
    [
      takeDraft,
      discardEventDraft,
      setTitleFocusEventId,
      onEventSelect,
      announce,
      hourCycle,
      locale,
      displayTimeZone,
    ],
  );

  return {
    toStoredRange,
    buildEventDraft,
    openEventDraft,
    discardEventDraft,
    presentEventDraft,
  };
}

interface DraftActionsInput {
  draftStateRef: React.RefObject<EventDraftState | null>;
  setDraftState: React.Dispatch<React.SetStateAction<EventDraftState | null>>;
  setTitleFocusEventId: React.Dispatch<React.SetStateAction<string | null>>;
  settleEventDraft: () => boolean;
  toStoredRange: (range: NewEventRange) => NewEventRange;
  buildEventDraft: (range: NewEventRange) => CalendarEvent | null;
  openEventDraft: (
    draft: CalendarEvent | null,
    isEvent: boolean,
    isDrawing: boolean,
  ) => void;
  presentEventDraft: (draft: CalendarEvent) => void;
  createEvent?: (range: NewEventRange) => CalendarEvent | null;
  meetWith: string[];
  contacts: EventContact[];
  displayTimeZone: string | undefined;
  announce: (text: string) => void;
  hourCycle: HourCycle;
  locale: Locale;
  afterSeriesChange: (action: () => void) => void;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  isWaitingDate: (eventId: string) => boolean;
  setEvents: React.Dispatch<React.SetStateAction<CalendarEvent[]>>;
  eventsRef: React.RefObject<CalendarEvent[]>;
  onEventCreate?: (event: CalendarEvent) => void;
  recordHistory: (
    action: EventHistoryAction,
    changes: EventHistoryChange[],
  ) => EventHistoryEntry;
  selectEvent: (eventId: string) => void;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
}

function useAddEventFromRange({
  afterSeriesChange,
  displayTimeZone,
  toStoredRange,
  createEvent,
  meetWith,
  contacts,
  setEvents,
  eventsRef,
  onEventCreate,
  selectEvent,
  setTitleFocusEventId,
  hourCycle,
  locale,
  announce,
  recordHistory,
}: Pick<
  DraftActionsInput,
  | "afterSeriesChange"
  | "displayTimeZone"
  | "toStoredRange"
  | "createEvent"
  | "meetWith"
  | "contacts"
  | "setEvents"
  | "eventsRef"
  | "onEventCreate"
  | "selectEvent"
  | "setTitleFocusEventId"
  | "hourCycle"
  | "locale"
  | "announce"
  | "recordHistory"
>) {
  return React.useCallback(
    (range: NewEventRange) => {
      afterSeriesChange(() => {
        const created = (createEvent ?? createDefaultEvent)(
          toStoredRange(range),
        );
        if (!created) return;
        const newEvent = withMeetingParticipants(created, meetWith, contacts);
        setEvents((prev) => [...prev, newEvent]);
        onEventCreate?.(newEvent);
        recordHistory("create", [
          { before: null, after: newEvent, index: eventsRef.current.length },
        ]);
        selectEvent(newEvent.id);
        setTitleFocusEventId(newEvent.id);
        announce(
          describeEventCreated(
            toDisplayEvent(newEvent, displayTimeZone),
            hourCycle,
            locale,
          ),
        );
      });
    },
    [
      afterSeriesChange,
      displayTimeZone,
      toStoredRange,
      createEvent,
      meetWith,
      contacts,
      setEvents,
      eventsRef,
      onEventCreate,
      selectEvent,
      setTitleFocusEventId,
      hourCycle,
      locale,
      announce,
      recordHistory,
    ],
  );
}

export function useDraftActions({
  draftStateRef,
  setDraftState,
  setTitleFocusEventId,
  settleEventDraft,
  toStoredRange,
  buildEventDraft,
  openEventDraft,
  presentEventDraft,
  createEvent,
  meetWith,
  contacts,
  displayTimeZone,
  announce,
  hourCycle,
  locale,
  afterSeriesChange,
  pendingSeriesChangeRef,
  isWaitingDate,
  setEvents,
  eventsRef,
  onEventCreate,
  recordHistory,
  selectEvent,
  setSelectedEventId,
}: DraftActionsInput) {
  const startEventDraft = React.useCallback(
    (range: NewEventRange) => {
      afterSeriesChange(() => {
        const draft = buildEventDraft(range);
        openEventDraft(draft, true, false);
        if (draft) presentEventDraft(draft);
      });
    },
    [afterSeriesChange, buildEventDraft, openEventDraft, presentEventDraft],
  );

  const updateEventDraft = React.useCallback(
    (shownDraft: CalendarEvent) => {
      const current = draftStateRef.current;
      if (current?.event.id !== shownDraft.id) return;
      const draft = fromDisplayEvent(
        shownDraft,
        displayTimeZone,
        current.event,
      );
      const next = { ...current, event: draft };
      draftStateRef.current = next;
      setDraftState(next);
    },
    [displayTimeZone, draftStateRef, setDraftState],
  );

  const drawEventDraft = React.useCallback(
    (range: NewEventRange, phase: EventDrawPhase) => {
      if (phase === "start") {
        if (pendingSeriesChangeRef.current) {
          afterSeriesChange(() => {});
          return;
        }
        openEventDraft(buildEventDraft(range), false, true);
        return;
      }
      const current = draftStateRef.current;
      if (!current) return;
      const { start, end } = toStoredRange(range);
      const draft = { ...current.event, start, end };
      const next = {
        ...current,
        event: draft,
        base: draft,
        isDrawing: phase !== "end",
      };
      draftStateRef.current = next;
      setDraftState(next);
      if (phase === "end") presentEventDraft(draft);
    },
    [
      pendingSeriesChangeRef,
      afterSeriesChange,
      buildEventDraft,
      openEventDraft,
      draftStateRef,
      setDraftState,
      presentEventDraft,
      toStoredRange,
    ],
  );

  const addEventFromRange = useAddEventFromRange({
    afterSeriesChange,
    displayTimeZone,
    toStoredRange,
    createEvent,
    meetWith,
    contacts,
    setEvents,
    eventsRef,
    onEventCreate,
    selectEvent,
    setTitleFocusEventId,
    hourCycle,
    locale,
    announce,
    recordHistory,
  });

  const closeEventPopover = React.useCallback(
    (eventId: string) => {
      const close = () => {
        if (draftStateRef.current?.event.id === eventId) settleEventDraft();
        setSelectedEventId((prev) => (prev === eventId ? null : prev));
      };
      if (isWaitingDate(eventId)) {
        afterSeriesChange(close);
        return;
      }
      close();
    },
    [
      draftStateRef,
      settleEventDraft,
      setSelectedEventId,
      isWaitingDate,
      afterSeriesChange,
    ],
  );

  return {
    startEventDraft,
    updateEventDraft,
    drawEventDraft,
    addEventFromRange,
    closeEventPopover,
  };
}
