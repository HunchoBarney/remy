"use client";

import { isSameDay, startOfDay, subDays } from "date-fns";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type GestureHandlers,
  useGestureListeners,
  useGestureValue,
} from "@/hooks/use-gesture-listeners";
import {
  addMinutesToDate,
  clamp,
  useEdgeNavigation,
  useGridAutoScroll,
} from "@/hooks/use-grid-gesture";
import {
  isPrimaryPress,
  suppressNextClick,
  usePointerGesture,
} from "@/hooks/use-pointer-gesture";
import {
  getAutoScrollSpeed,
  SIDEWAYS_THRESHOLD_PX,
  snapMoved,
} from "@/lib/event-utils";
import { toWholeDays } from "@/lib/whole-days";
import type {
  CalendarEvent,
  EventResizeState,
  PointerGestureStart,
} from "@/components/week-view-types";

interface UseEventResizeOptions {
  hourHeight: number;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  events: CalendarEvent[];
  days: Date[];
  dayColumnWidth: number;
  timeAxisWidth: number;
  /** Minute step the dragged edge snaps to, and the shortest duration */
  snapMinutes: number;
  /** First visible hour: the top of the grid, and the earliest start */
  dayStartHour: number;
  /** Hour the grid ends at: the latest end */
  dayEndHour: number;
  /** Days `onResizeNavigate` moves when the cursor is held at a side edge */
  edgeNavigationDays: number;
  onEventChange?: (event: CalendarEvent) => void;
  onEventClick?: (event: CalendarEvent) => void;
  onResizeNavigate?: (daysDelta: number) => void;
}

interface UseEventResizeReturn {
  resizeState: EventResizeState | null;
  handleResizePointerDown: (
    e: React.PointerEvent<HTMLElement>,
    event: CalendarEvent,
    edge: "top" | "bottom",
  ) => void;
}

const DRAG_THRESHOLD_PX = 4;

interface ResizeInfo {
  eventId: string;
  event: CalendarEvent;
  /** Pointer driving the resize; moves from other pointers are ignored */
  pointerId: number;
  /** "mouse", "pen" or "touch" */
  pointerType: string;
  edge: "top" | "bottom";
  startClientX: number;
  startClientY: number;
  /** How far down the grid the press was, in px */
  startY: number;
  isResizing: boolean;
  originalStartMinutes: number;
  originalEndMinutes: number;
  originalStartDate: Date;
  originalEndDate: Date;
  /** Latest snapped start, committed to the parent on pointerup */
  currentStart: Date;
  /** Latest snapped end, committed to the parent on pointerup */
  currentEnd: Date;
}

function beginResizeInfo(
  { clientX, clientY, pointerId, pointerType }: PointerGestureStart,
  event: CalendarEvent,
  edge: ResizeInfo["edge"],
  container: HTMLDivElement,
): ResizeInfo {
  const originalStartMinutes =
    event.start.getHours() * 60 + event.start.getMinutes();
  let originalEndMinutes = event.end.getHours() * 60 + event.end.getMinutes();

  const originalStartDate = startOfDay(event.start);
  let originalEndDate = startOfDay(event.end);

  // An end at the next midnight is minute 1440 of the day before, so the
  // resize starts within one day
  if (originalEndMinutes === 0 && !isSameDay(event.start, event.end)) {
    originalEndMinutes = 1440;
    originalEndDate = subDays(originalEndDate, 1);
  }

  return {
    eventId: event.id,
    event,
    pointerId,
    pointerType,
    edge,
    startClientX: clientX,
    startClientY: clientY,
    startY:
      clientY - container.getBoundingClientRect().top + container.scrollTop,
    isResizing: false,
    originalStartMinutes,
    originalEndMinutes,
    originalStartDate,
    originalEndDate,
    currentStart: event.start,
    currentEnd: event.end,
  };
}

function resizePreview(
  resize: ResizeInfo,
  targetDay: Date,
  snappedMinutes: number,
  visibleStartMinutes: number,
  visibleEndMinutes: number,
  minDurationMinutes: number,
): EventResizeState {
  let newStartMinutes = resize.originalStartMinutes;
  let newEndMinutes = resize.originalEndMinutes;
  let startDate = resize.originalStartDate;
  let endDate = resize.originalEndDate;

  // Unified anchor model: anchor is the opposite end of the grabbed edge
  const anchorDate =
    resize.edge === "bottom"
      ? resize.originalStartDate
      : resize.originalEndDate;
  const anchorMinutes =
    resize.edge === "bottom"
      ? resize.originalStartMinutes
      : resize.originalEndMinutes;

  const cursorTimestamp = targetDay.getTime() + snappedMinutes * 60000;
  const anchorTimestamp = anchorDate.getTime() + anchorMinutes * 60000;

  let effectiveEdge: "top" | "bottom";

  if (cursorTimestamp > anchorTimestamp) {
    // Cursor is after anchor → effective bottom
    effectiveEdge = "bottom";
    startDate = anchorDate;
    newStartMinutes = anchorMinutes;
    endDate = targetDay;
    newEndMinutes = clamp(
      snappedMinutes,
      visibleStartMinutes,
      visibleEndMinutes,
    );

    // Cross-day edge case: cursor at minute 0 on day right after anchor → treat as end-of-anchor-day
    if (!isSameDay(targetDay, anchorDate)) {
      const dayAfterAnchor = new Date(anchorDate);
      dayAfterAnchor.setDate(dayAfterAnchor.getDate() + 1);
      dayAfterAnchor.setHours(0, 0, 0, 0);

      if (isSameDay(targetDay, dayAfterAnchor) && snappedMinutes === 0) {
        newEndMinutes = 1440;
        endDate = anchorDate;
      }
    }

    // Same-day: enforce min duration
    if (isSameDay(startDate, endDate)) {
      newEndMinutes = clamp(
        newEndMinutes,
        anchorMinutes + minDurationMinutes,
        1440,
      );
    }
  } else if (cursorTimestamp < anchorTimestamp) {
    // Cursor is before anchor → effective top
    effectiveEdge = "top";
    endDate = anchorDate;
    newEndMinutes = anchorMinutes;
    startDate = targetDay;
    newStartMinutes = clamp(
      snappedMinutes,
      visibleStartMinutes,
      visibleEndMinutes,
    );

    // Cross-day edge case: cursor at minute 1440 on day right before anchor → treat as start-of-anchor-day
    if (!isSameDay(targetDay, anchorDate)) {
      const dayBeforeAnchor = new Date(anchorDate);
      dayBeforeAnchor.setDate(dayBeforeAnchor.getDate() - 1);
      dayBeforeAnchor.setHours(0, 0, 0, 0);

      if (isSameDay(targetDay, dayBeforeAnchor) && snappedMinutes >= 1440) {
        newStartMinutes = 0;
        startDate = anchorDate;
      }
    }

    // Same-day: enforce min duration
    if (isSameDay(startDate, endDate)) {
      newStartMinutes = clamp(
        newStartMinutes,
        0,
        anchorMinutes - minDurationMinutes,
      );
    }
  } else {
    // Cursor at anchor → keep minimum duration in original edge direction (no flip)
    effectiveEdge = resize.edge;
    if (resize.edge === "bottom") {
      startDate = anchorDate;
      newStartMinutes = anchorMinutes;
      endDate = anchorDate;
      newEndMinutes = anchorMinutes + minDurationMinutes;
    } else {
      endDate = anchorDate;
      newEndMinutes = anchorMinutes;
      startDate = anchorDate;
      newStartMinutes = anchorMinutes - minDurationMinutes;
    }
  }

  const isSameStart =
    isSameDay(startDate, resize.originalStartDate) &&
    newStartMinutes === resize.originalStartMinutes;
  const isSameEnd =
    isSameDay(endDate, resize.originalEndDate) &&
    newEndMinutes === resize.originalEndMinutes;
  const currentStart = isSameStart
    ? resize.event.start
    : addMinutesToDate(startDate, newStartMinutes);
  const currentEnd = isSameEnd
    ? resize.event.end
    : addMinutesToDate(endDate, newEndMinutes);

  return {
    eventId: resize.eventId,
    event: resize.event,
    originalStart: resize.event.start,
    originalEnd: resize.event.end,
    currentStart,
    currentEnd,
    edge: resize.edge,
    effectiveEdge,
    isResizing: true,
    currentEndDate: endDate,
    currentStartDate: startDate,
  };
}

function useResizeMovement(
  {
    scrollContainerRef,
    hourHeight,
    days,
    dayColumnWidth,
    timeAxisWidth,
    snapMinutes,
    dayStartHour,
    dayEndHour,
    edgeNavigationDays,
  }: UseEventResizeOptions,
  resizeRef: React.RefObject<ResizeInfo | null>,
  handlers: React.RefObject<GestureHandlers>,
  setResizeState: (state: EventResizeState) => void,
  onNavigateRef: React.RefObject<UseEventResizeOptions["onResizeNavigate"]>,
) {
  const hourHeightRef = useGestureValue(hourHeight);
  const daysRef = useGestureValue(days);
  const dayColumnWidthRef = useGestureValue(dayColumnWidth);
  const timeAxisWidthRef = useGestureValue(timeAxisWidth);
  const snapMinutesRef = useGestureValue(snapMinutes);
  const dayStartHourRef = useGestureValue(dayStartHour);
  const dayEndHourRef = useGestureValue(dayEndHour);
  const { updateEdgeNav, cancelEdgeNav } = useEdgeNavigation(
    onNavigateRef,
    edgeNavigationDays,
  );
  const { lastMoveRef, startAutoScroll, cancelAutoScroll } = useGridAutoScroll(
    scrollContainerRef,
    handlers,
  );

  const move = useCallback(
    (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;
      lastMoveRef.current = e;

      const deltaY = Math.abs(e.clientY - resize.startClientY);
      if (!resize.isResizing && deltaY < DRAG_THRESHOLD_PX) return;

      if (!resize.isResizing) {
        resize.isResizing = true;
      }

      const container = scrollContainerRef.current;
      if (!container) return;

      const containerRect = container.getBoundingClientRect();
      const scrollTop = container.scrollTop;
      const absoluteY = e.clientY - containerRect.top + scrollTop;
      // The grid's top edge is `dayStartHour`, not midnight
      const visibleStartMinutes = dayStartHourRef.current * 60;
      const visibleEndMinutes = dayEndHourRef.current * 60;
      const snapStep = snapMinutesRef.current;
      // The edge goes as far as the pointer has, from where it was
      const snappedMinutes = snapMoved(
        resize.edge === "bottom"
          ? resize.originalEndMinutes
          : resize.originalStartMinutes,
        ((absoluteY - resize.startY) / hourHeightRef.current) * 60,
        snapStep,
      );

      // Column detection (shared for both edges)
      const colWidth = dayColumnWidthRef.current;
      const visibleDays = daysRef.current;
      const gridLeftEdge = containerRect.left + timeAxisWidthRef.current;
      const sideways = e.clientX - resize.startClientX;
      const isSideways = Math.abs(sideways) >= SIDEWAYS_THRESHOLD_PX;
      const cursorInGrid =
        (isSideways ? e.clientX : resize.startClientX) - gridLeftEdge;
      const columnIndex = clamp(
        Math.floor(cursorInGrid / colWidth),
        0,
        visibleDays.length - 1,
      );
      // The day shown can carry a time of day, which would count as time moved
      const targetDay = startOfDay(visibleDays[columnIndex]);

      const preview = resizePreview(
        resize,
        targetDay,
        snappedMinutes,
        visibleStartMinutes,
        visibleEndMinutes,
        snapStep,
      );
      resize.currentStart = preview.currentStart;
      resize.currentEnd = preview.currentEnd;
      setResizeState(preview);

      // Auto-scroll at top/bottom edges
      const autoScrollSpeed = getAutoScrollSpeed(
        e.clientY - containerRect.top,
        resize.startClientY - containerRect.top,
        containerRect.height,
      );
      if (autoScrollSpeed !== 0) startAutoScroll(autoScrollSpeed);
      else cancelAutoScroll();

      updateEdgeNav(
        sideways,
        e.clientX - gridLeftEdge,
        colWidth * visibleDays.length,
      );
    },
    [
      resizeRef,
      lastMoveRef,
      scrollContainerRef,
      dayStartHourRef,
      dayEndHourRef,
      snapMinutesRef,
      hourHeightRef,
      dayColumnWidthRef,
      daysRef,
      timeAxisWidthRef,
      setResizeState,
      startAutoScroll,
      cancelAutoScroll,
      updateEdgeNav,
    ],
  );

  return { move, cancelAutoScroll, cancelEdgeNav };
}

export function useEventResize(
  options: UseEventResizeOptions,
): UseEventResizeReturn {
  const {
    scrollContainerRef,
    events,
    onEventChange,
    onEventClick,
    onResizeNavigate,
  } = options;
  const [resizeState, setResizeState] = useState<EventResizeState | null>(null);
  const { startGesture } = usePointerGesture({
    containerRef: scrollContainerRef,
  });

  const resizeRef = useRef<ResizeInfo | null>(null);
  const onEventChangeRef = useGestureValue(onEventChange);
  const onEventClickRef = useGestureValue(onEventClick);
  const onResizeNavigateRef = useGestureValue(onResizeNavigate);
  const eventsRef = useGestureValue(events);
  const { handlers, listen, stopListening } = useGestureListeners();
  const { move, cancelAutoScroll, cancelEdgeNav } = useResizeMovement(
    options,
    resizeRef,
    handlers,
    setResizeState,
    onResizeNavigateRef,
  );

  const cleanup = useCallback(() => {
    stopListening();
    cancelAutoScroll();
    cancelEdgeNav();
  }, [stopListening, cancelAutoScroll, cancelEdgeNav]);

  useEffect(() => {
    handlers.current.move = move;

    handlers.current.up = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      cleanup();
      resizeRef.current = null;
      setResizeState(null);

      // Touch selects on release, after the resize, rather than on press
      if (resize.pointerType === "touch") {
        onEventClickRef.current?.(resize.event);
      }
      if (!resize.isResizing) return;
      suppressNextClick(resize.pointerType);
      if (
        resize.currentStart.getTime() === resize.event.start.getTime() &&
        resize.currentEnd.getTime() === resize.event.end.getTime()
      )
        return;

      // Commit from the handler, never from inside a state updater:
      // updaters run during render, and calling the parent's setState
      // there triggers "Cannot update a component while rendering".
      // A repeating event's generated occurrence isn't in `events`: commit
      // the copy the gesture started with
      const event =
        eventsRef.current.find((e) => e.id === resize.eventId) ?? resize.event;

      const MS_IN_24H = 24 * 60 * 60 * 1000;
      const isLongerThan24h =
        resize.currentEnd.getTime() - resize.currentStart.getTime() > MS_IN_24H;

      const resized = {
        ...event,
        start: resize.currentStart,
        end: resize.currentEnd,
      };
      onEventChangeRef.current?.(
        isLongerThan24h
          ? toWholeDays(resized)
          : { ...resized, isAllDay: false },
      );
    };

    // The browser took the pointer over (e.g. for a system gesture): drop
    // the resize without committing it
    handlers.current.cancel = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      cleanup();
      resizeRef.current = null;
      setResizeState(null);
    };
  }, [handlers, move, cleanup, onEventClickRef, eventsRef, onEventChangeRef]);

  const beginResize = useCallback(
    (
      start: PointerGestureStart,
      event: CalendarEvent,
      edge: "top" | "bottom",
    ) => {
      // Mouse and pen select the event immediately
      if (start.pointerType !== "touch") onEventClickRef.current?.(event);

      const container = scrollContainerRef.current;
      if (!container) return;

      const resize = beginResizeInfo(start, event, edge, container);
      resizeRef.current = resize;

      setResizeState({
        eventId: event.id,
        event,
        originalStart: event.start,
        originalEnd: event.end,
        currentStart: event.start,
        currentEnd: event.end,
        edge,
        effectiveEdge: edge,
        isResizing: false,
        currentEndDate: resize.originalEndDate,
        currentStartDate: resize.originalStartDate,
      });

      listen();
    },
    [scrollContainerRef, onEventClickRef, listen],
  );

  const handleResizePointerDown = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      event: CalendarEvent,
      edge: "top" | "bottom",
    ) => {
      if (!isPrimaryPress(e)) return;
      e.stopPropagation();
      startGesture(e, (start) => beginResize(start, event, edge));
    },
    [startGesture, beginResize],
  );

  useEffect(() => {
    return cleanup;
  }, [cleanup]);

  return { resizeState, handleResizePointerDown };
}
