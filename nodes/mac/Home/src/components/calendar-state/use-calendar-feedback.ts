import * as React from "react";
import {
  EMPTY_EVENT_HISTORY,
  applyEventChanges,
  canApplyEventChanges,
  describeHistoryStep,
  getChangedEventId,
  invertEventChanges,
  recordEventHistory,
} from "@/lib/event-history";
import type {
  CalendarEvent,
  CalendarNotice,
  CalendarNoticeInput,
  EventHistory,
  EventHistoryAction,
  EventHistoryChange,
  EventHistoryEntry,
} from "../calendar-types";
import {
  NO_SELECTED_IDS,
  type Announcement,
  type PendingSeriesChange,
  type ShownNotice,
} from "./types";

interface FeedbackInput {
  events: CalendarEvent[];
  setEvents: React.Dispatch<React.SetStateAction<CalendarEvent[]>>;
  onEventCreate?: (event: CalendarEvent) => void;
  onEventUpdate?: (event: CalendarEvent) => void;
  onEventDelete?: (event: CalendarEvent) => void;
}

export function useCalendarFeedback({
  events,
  setEvents,
  onEventCreate,
  onEventUpdate,
  onEventDelete,
}: FeedbackInput) {
  const [announcement, setAnnouncement] = React.useState<Announcement | null>(
    null,
  );
  const [history, setHistory] =
    React.useState<EventHistory>(EMPTY_EVENT_HISTORY);
  const [shownNotice, setShownNotice] = React.useState<ShownNotice | null>(
    null,
  );
  const latestStep = history.past[history.past.length - 1];
  if (shownNotice?.step && shownNotice.step !== latestStep) {
    setShownNotice(null);
  }

  const groupStepsRef = React.useRef(
    new WeakMap<EventHistoryEntry, string[]>(),
  );
  const noticeIdRef = React.useRef(0);

  const announce = React.useCallback((text: string) => {
    setAnnouncement((prev) => ({ id: (prev?.id ?? 0) + 1, text }));
  }, []);

  const openNotice = React.useCallback(
    (content: CalendarNoticeInput, step: EventHistoryEntry | null) => {
      noticeIdRef.current += 1;
      setShownNotice({ notice: { ...content, id: noticeIdRef.current }, step });
    },
    [],
  );

  const showNotice = React.useCallback(
    (content: CalendarNoticeInput) => {
      openNotice(content, null);
      announce(
        content.title
          ? `${content.message}, ${content.title}`
          : content.message,
      );
    },
    [openNotice, announce],
  );

  const dismissNotice = React.useCallback((id: number) => {
    setShownNotice((prev) => (prev?.notice.id === id ? null : prev));
  }, []);

  const recordHistory = React.useCallback(
    (action: EventHistoryAction, changes: EventHistoryChange[]) => {
      const entry: EventHistoryEntry = { action, changes, time: Date.now() };
      setHistory((prev) => recordEventHistory(prev, entry));
      return entry;
    },
    [],
  );

  const commitChanges = React.useCallback(
    (changes: EventHistoryChange[]) => {
      setEvents((prev) => applyEventChanges(prev, changes));
      for (const { before, after } of changes) {
        if (!after) {
          if (before) onEventDelete?.(before);
          continue;
        }
        if (before) {
          onEventUpdate?.(after);
          continue;
        }
        onEventCreate?.(after);
      }
    },
    [setEvents, onEventCreate, onEventUpdate, onEventDelete],
  );

  const canUndo = React.useMemo(() => {
    const entry = history.past[history.past.length - 1];
    if (!entry) return false;
    return canApplyEventChanges(events, invertEventChanges(entry.changes));
  }, [history, events]);

  const canRedo = React.useMemo(() => {
    const entry = history.future[history.future.length - 1];
    if (!entry) return false;
    return canApplyEventChanges(events, entry.changes);
  }, [history, events]);

  return {
    announcement,
    announce,
    shownNotice,
    openNotice,
    showNotice,
    dismissNotice,
    history,
    setHistory,
    recordHistory,
    commitChanges,
    groupStepsRef,
    canUndo,
    canRedo,
  };
}

interface UndoRedoInput {
  history: EventHistory;
  setHistory: React.Dispatch<React.SetStateAction<EventHistory>>;
  eventsRef: React.RefObject<CalendarEvent[]>;
  commitChanges: (changes: EventHistoryChange[]) => void;
  groupStepsRef: React.RefObject<WeakMap<EventHistoryEntry, string[]>>;
  pendingSeriesChangeRef: React.RefObject<PendingSeriesChange | null>;
  afterSeriesChange: (action: () => void) => void;
  setSelectedEventIds: (eventIds: string[]) => void;
  selectEvent: (eventId: string) => void;
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  announce: (text: string) => void;
  shownNotice: ShownNotice | null;
  canUndo: boolean;
}

export function useCalendarUndoRedo({
  history,
  setHistory,
  eventsRef,
  commitChanges,
  groupStepsRef,
  pendingSeriesChangeRef,
  afterSeriesChange,
  setSelectedEventIds,
  selectEvent,
  setSelectedEventId,
  announce,
  shownNotice,
  canUndo,
}: UndoRedoInput) {
  const selectGroupStep = React.useCallback(
    (entry: EventHistoryEntry, direction: "undo" | "redo") => {
      const eventIds = groupStepsRef.current.get(entry);
      if (!eventIds) return false;
      const removesOnUndo =
        entry.action === "paste" || entry.action === "duplicate";
      const removesOnRedo = entry.action === "delete" || entry.action === "cut";
      const removes = direction === "undo" ? removesOnUndo : removesOnRedo;
      setSelectedEventIds(removes ? NO_SELECTED_IDS : eventIds);
      return true;
    },
    [groupStepsRef, setSelectedEventIds],
  );

  const selectChangedEvent = React.useCallback(
    (changes: EventHistoryChange[]) => {
      const last = changes[changes.length - 1];
      if (!last) return;
      if (last.after) {
        selectEvent(last.after.id);
        return;
      }
      const removedId = getChangedEventId(last);
      setSelectedEventId((prev) => (prev === removedId ? null : prev));
    },
    [selectEvent, setSelectedEventId],
  );

  const undo = React.useCallback(() => {
    if (pendingSeriesChangeRef.current) {
      afterSeriesChange(() => {});
      return;
    }
    const entry = history.past[history.past.length - 1];
    if (!entry) return;
    const changes = invertEventChanges(entry.changes);
    if (!canApplyEventChanges(eventsRef.current, changes)) return;
    commitChanges(changes);
    setHistory({
      past: history.past.slice(0, -1),
      future: [...history.future, entry],
    });
    if (!selectGroupStep(entry, "undo")) selectChangedEvent(changes);
    announce(describeHistoryStep(entry, "undo"));
  }, [
    history,
    eventsRef,
    pendingSeriesChangeRef,
    commitChanges,
    setHistory,
    selectGroupStep,
    selectChangedEvent,
    announce,
    afterSeriesChange,
  ]);

  const redo = React.useCallback(() => {
    if (pendingSeriesChangeRef.current) {
      afterSeriesChange(() => {});
      return;
    }
    const entry = history.future[history.future.length - 1];
    if (!entry) return;
    if (!canApplyEventChanges(eventsRef.current, entry.changes)) return;
    commitChanges(entry.changes);
    setHistory({
      past: [...history.past, entry],
      future: history.future.slice(0, -1),
    });
    if (!selectGroupStep(entry, "redo")) selectChangedEvent(entry.changes);
    announce(describeHistoryStep(entry, "redo"));
  }, [
    history,
    eventsRef,
    pendingSeriesChangeRef,
    commitChanges,
    setHistory,
    selectGroupStep,
    selectChangedEvent,
    announce,
    afterSeriesChange,
  ]);

  const notice = React.useMemo<CalendarNotice | null>(() => {
    if (!shownNotice) return null;
    if (!shownNotice.step || !canUndo) return shownNotice.notice;
    return { ...shownNotice.notice, onUndo: undo };
  }, [shownNotice, canUndo, undo]);

  return { undo, redo, notice };
}
