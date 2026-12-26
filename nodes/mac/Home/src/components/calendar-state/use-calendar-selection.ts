import * as React from "react";
import {
  getVisibleEventIds,
  toggleSelectedEventId,
} from "@/lib/event-selection";
import { toDisplayEvent } from "@/lib/time-zones";
import type { CalendarEvent, ViewType, VisibleRange } from "../calendar-types";
import { isSelectionModifierPress } from "./helpers";
import {
  NO_SELECTED_IDS,
  SELECTION_DRAG_THRESHOLD_PX,
  type EventDraftState,
  type SelectionPress,
} from "./types";

function useSelectionPointerListener(
  selectedEventIdsRef: React.RefObject<string[]>,
  selectionPressRef: React.RefObject<SelectionPress | null>,
  setSelectedEventIds: (eventIds: string[]) => void,
) {
  React.useEffect(() => {
    const getEventId = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest("[data-event-id]")?.getAttribute("data-event-id")
        : undefined;
    const handlePointerDown = (e: PointerEvent) => {
      const eventId = getEventId(e.target);
      const modifier = isSelectionModifierPress(e);
      const inGroup =
        selectedEventIdsRef.current.length > 1 &&
        eventId !== undefined &&
        eventId !== null &&
        selectedEventIdsRef.current.includes(eventId);
      selectionPressRef.current =
        eventId && (modifier || inGroup)
          ? {
              eventId,
              modifier,
              inGroup,
              handled: false,
              startX: e.clientX,
              startY: e.clientY,
              dragged: false,
            }
          : null;
    };
    const handlePointerMove = (e: PointerEvent) => {
      const press = selectionPressRef.current;
      if (!press || press.dragged || e.buttons === 0) return;
      const distance = Math.hypot(
        e.clientX - press.startX,
        e.clientY - press.startY,
      );
      if (distance > SELECTION_DRAG_THRESHOLD_PX) press.dragged = true;
    };
    const handleClick = (e: MouseEvent) => {
      const press = selectionPressRef.current;
      if (!press || press.modifier || !press.inGroup || press.dragged) return;
      if (getEventId(e.target) !== press.eventId) return;
      selectionPressRef.current = null;
      setSelectedEventIds([press.eventId]);
    };
    const forgetPress = () => {
      selectionPressRef.current = null;
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("click", handleClick, true);
    window.addEventListener("keydown", forgetPress, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("click", handleClick, true);
      window.removeEventListener("keydown", forgetPress, true);
    };
  }, [selectedEventIdsRef, selectionPressRef, setSelectedEventIds]);
}

interface SelectionActionsInput {
  setSelectedEventId: React.Dispatch<React.SetStateAction<string | null>>;
  groupSelection: string[] | null;
  setGroupSelection: React.Dispatch<React.SetStateAction<string[] | null>>;
  selectedEventIdsRef: React.RefObject<string[]>;
  draftStateRef: React.RefObject<EventDraftState | null>;
  settleEventDraft: () => boolean;
  isWaitingDate: (eventId: string) => boolean;
  afterSeriesChange: (action: () => void) => void;
  onEventSelect?: (eventId: string) => void;
  eventsRef: React.RefObject<CalendarEvent[]>;
  view: ViewType;
  visibleRange: VisibleRange;
  displayTimeZone: string | undefined;
}

export function useCalendarSelectionActions({
  setSelectedEventId,
  groupSelection,
  setGroupSelection,
  selectedEventIdsRef,
  draftStateRef,
  settleEventDraft,
  isWaitingDate,
  afterSeriesChange,
  onEventSelect,
  eventsRef,
  view,
  visibleRange,
  displayTimeZone,
}: SelectionActionsInput) {
  const selectionPressRef = React.useRef<SelectionPress | null>(null);

  const setSelectedEventIds = React.useCallback(
    (eventIds: string[]) => {
      const unique = [...new Set(eventIds)];
      const [only] = unique;
      const apply = () => {
        let nextIds = unique;
        const draft = draftStateRef.current;
        const isDraftSelectedAlone =
          nextIds.length === 1 && nextIds[0] === draft?.event.id;
        if (draft && !isDraftSelectedAlone && !settleEventDraft()) {
          nextIds = nextIds.filter((id) => id !== draft.event.id);
        }
        const [selected] = nextIds;
        if (nextIds.length > 1) {
          setGroupSelection(nextIds);
          setSelectedEventId(null);
          return;
        }
        setGroupSelection(null);
        setSelectedEventId(selected ?? null);
        if (selected !== undefined) onEventSelect?.(selected);
      };
      if (unique.length === 1 && isWaitingDate(only)) {
        apply();
        return;
      }
      afterSeriesChange(apply);
    },
    [
      draftStateRef,
      settleEventDraft,
      setGroupSelection,
      setSelectedEventId,
      onEventSelect,
      isWaitingDate,
      afterSeriesChange,
    ],
  );

  const toggleEventSelection = React.useCallback(
    (eventId: string) => {
      setSelectedEventIds(
        toggleSelectedEventId(selectedEventIdsRef.current, eventId),
      );
    },
    [selectedEventIdsRef, setSelectedEventIds],
  );

  useSelectionPointerListener(
    selectedEventIdsRef,
    selectionPressRef,
    setSelectedEventIds,
  );

  const selectEvent = React.useCallback(
    (eventId: string) => {
      const press = selectionPressRef.current;
      if (press?.eventId === eventId) {
        if (!press.modifier || press.handled) return;
        press.handled = true;
        toggleEventSelection(eventId);
        return;
      }
      setSelectedEventIds([eventId]);
    },
    [toggleEventSelection, setSelectedEventIds],
  );

  const clearSelection = React.useCallback(() => {
    afterSeriesChange(() => {
      settleEventDraft();
      setGroupSelection(null);
      setSelectedEventId(null);
    });
  }, [
    afterSeriesChange,
    settleEventDraft,
    setGroupSelection,
    setSelectedEventId,
  ]);

  const getActionGroup = React.useCallback(
    (eventId: string) =>
      groupSelection?.includes(eventId) ? groupSelection : null,
    [groupSelection],
  );

  const selectAllVisible = React.useCallback(() => {
    if (view === "year") return;
    const shownEvents = eventsRef.current.map((event) =>
      toDisplayEvent(event, displayTimeZone),
    );
    setSelectedEventIds(
      getVisibleEventIds(shownEvents, visibleRange, displayTimeZone),
    );
  }, [view, eventsRef, visibleRange, displayTimeZone, setSelectedEventIds]);

  return {
    setSelectedEventIds,
    toggleEventSelection,
    selectEvent,
    clearSelection,
    getActionGroup,
    selectAllVisible,
  };
}

export function useCalendarSelectionState() {
  const [selectedEventId, setSelectedEventId] = React.useState<string | null>(
    null,
  );
  const [groupSelection, setGroupSelection] = React.useState<string[] | null>(
    null,
  );
  const selectedEventIds = React.useMemo(() => {
    if (groupSelection) return groupSelection;
    return selectedEventId === null ? NO_SELECTED_IDS : [selectedEventId];
  }, [groupSelection, selectedEventId]);
  const selectedEventIdsRef = React.useRef(selectedEventIds);
  React.useEffect(() => {
    selectedEventIdsRef.current = selectedEventIds;
  }, [selectedEventIds]);
  return {
    selectedEventId,
    setSelectedEventId,
    groupSelection,
    setGroupSelection,
    selectedEventIds,
    selectedEventIdsRef,
  };
}
