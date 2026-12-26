"use client";

import { isSameDay } from "date-fns";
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
  usePointerGesture,
  suppressNextClick,
} from "@/hooks/use-pointer-gesture";
import {
  getAutoScrollSpeed,
  SIDEWAYS_THRESHOLD_PX,
  snapMoved,
  type TimeGridPoint,
} from "@/lib/event-utils";
import type {
  CalendarEvent,
  EventDragState,
  PointerGestureStart,
} from "@/components/week-view-types";

interface UseEventDragOptions {
  hourHeight: number;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  events: CalendarEvent[];
  days: Date[];
  dayColumnWidth: number;
  timeAxisWidth: number;
  /** Minute step the dragged start snaps to */
  snapMinutes: number;
  /** First visible hour: the top of the grid, and the earliest start */
  dayStartHour: number;
  /** Hour the grid ends at: the latest end */
  dayEndHour: number;
  /** Days `onDragNavigate` moves when the cursor is held at a side edge */
  edgeNavigationDays: number;
  onEventChange?: (event: CalendarEvent) => void;
  onEventClick?: (event: CalendarEvent) => void;
  onDragNavigate?: (daysDelta: number) => void;
}

interface UseEventDragReturn {
  dragState: EventDragState | null;
  handleEventPointerDown: (
    e: React.PointerEvent<HTMLElement>,
    event: CalendarEvent,
  ) => void;
}

const DRAG_THRESHOLD_PX = 4;

interface DragInfo {
  eventId: string;
  event: CalendarEvent;
  /** Pointer driving the drag; moves from other pointers are ignored */
  pointerId: number;
  /** "mouse", "pen" or "touch" */
  pointerType: string;
  startClientY: number;
  startClientX: number;
  offsetWithinEvent: number;
  offsetWithinEventX: number;
  /** Where on the clock the press was */
  pressedMinutes: number;
  /** Height of the piece pressed: the dragging copy's */
  pressedHeight: number;
  isDragging: boolean;
  /** Start on its day's clock */
  startMinutes: number;
  durationMinutes: number;
  /** Latest snapped start, committed to the parent on pointerup */
  currentStart: Date;
  /** Latest snapped end, committed to the parent on pointerup */
  currentEnd: Date;
}

function beginDragInfo(
  { clientX, clientY, pointerId, pointerType, element }: PointerGestureStart,
  event: CalendarEvent,
  pressedMinutes: number,
): DragInfo {
  // Compute offset within the event element
  const targetRect = element.getBoundingClientRect();
  const offsetWithinEvent = clientY - targetRect.top;
  const offsetWithinEventX = clientX - targetRect.left;

  const startMinutes = event.start.getHours() * 60 + event.start.getMinutes();
  // An end at the next midnight is minute 1440 of the event's day, not 0
  const endMinutes = isSameDay(event.start, event.end)
    ? event.end.getHours() * 60 + event.end.getMinutes()
    : 1440;
  const durationMinutes = endMinutes - startMinutes;

  return {
    eventId: event.id,
    event,
    pointerId,
    pointerType,
    startClientY: clientY,
    startClientX: clientX,
    offsetWithinEvent,
    offsetWithinEventX,
    pressedMinutes,
    pressedHeight: targetRect.height,
    isDragging: false,
    startMinutes,
    durationMinutes,
    currentStart: event.start,
    currentEnd: event.end,
  };
}

function dragPreview(
  drag: DragInfo,
  e: PointerEvent,
  point: TimeGridPoint,
  absoluteX: number,
  absoluteY: number,
  snapMinutes: number,
  dayStartHour: number,
  dayEndHour: number,
): EventDragState {
  let startMinutes = snapMoved(
    drag.startMinutes,
    point.minutes - drag.pressedMinutes,
    snapMinutes,
  );
  if (startMinutes !== drag.startMinutes) {
    startMinutes = Math.max(
      dayStartHour * 60,
      Math.min(startMinutes, dayEndHour * 60 - drag.durationMinutes),
    );
  }

  const hasMoved =
    !isSameDay(point.day, drag.event.start) ||
    startMinutes !== drag.startMinutes;
  const currentStart = hasMoved
    ? addMinutesToDate(point.day, startMinutes)
    : drag.event.start;
  const currentEnd = hasMoved
    ? addMinutesToDate(point.day, startMinutes + drag.durationMinutes)
    : drag.event.end;

  return {
    eventId: drag.eventId,
    event: drag.event,
    originalStart: drag.event.start,
    originalEnd: drag.event.end,
    currentStart,
    currentEnd,
    currentDate: point.day,
    pressedHeight: drag.pressedHeight,
    isDragging: true,
    cursorY: absoluteY,
    cursorX: absoluteX,
    clientX: e.clientX - drag.offsetWithinEventX,
    clientY: e.clientY - drag.offsetWithinEvent,
  };
}

function useDragMovement(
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
  }: UseEventDragOptions,
  dragRef: React.RefObject<DragInfo | null>,
  handlers: React.RefObject<GestureHandlers>,
  setDragState: (state: EventDragState) => void,
  onNavigateRef: React.RefObject<UseEventDragOptions["onDragNavigate"]>,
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

  /** The day and the clock time under a point of the screen */
  const getPointAt = useCallback(
    (clientX: number, clientY: number) => {
      const container = scrollContainerRef.current;
      const visibleDays = daysRef.current;
      if (!container || !visibleDays.length) return null;
      const rect = container.getBoundingClientRect();
      const columnIndex = clamp(
        Math.floor(
          (clientX - rect.left - timeAxisWidthRef.current) /
            dayColumnWidthRef.current,
        ),
        0,
        visibleDays.length - 1,
      );
      // The grid's top edge is `dayStartHour`, not midnight
      const minutes =
        dayStartHourRef.current * 60 +
        ((clientY - rect.top + container.scrollTop) / hourHeightRef.current) *
          60;
      return { day: visibleDays[columnIndex], minutes };
    },
    [
      scrollContainerRef,
      daysRef,
      timeAxisWidthRef,
      dayColumnWidthRef,
      dayStartHourRef,
      hourHeightRef,
    ],
  );

  const move = useCallback(
    (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      lastMoveRef.current = e;

      const deltaY = Math.abs(e.clientY - drag.startClientY);
      const deltaX = Math.abs(e.clientX - drag.startClientX);
      if (
        !drag.isDragging &&
        deltaY < DRAG_THRESHOLD_PX &&
        deltaX < DRAG_THRESHOLD_PX
      )
        return;

      if (!drag.isDragging) {
        drag.isDragging = true;
      }

      const container = scrollContainerRef.current;
      if (!container) return;

      const containerRect = container.getBoundingClientRect();
      const scrollTop = container.scrollTop;
      const absoluteY =
        e.clientY - containerRect.top + scrollTop - drag.offsetWithinEvent;
      const absoluteX =
        e.clientX - containerRect.left - drag.offsetWithinEventX;
      const sideways = e.clientX - drag.startClientX;
      const isSideways = Math.abs(sideways) >= SIDEWAYS_THRESHOLD_PX;
      const point = getPointAt(
        isSideways ? e.clientX : drag.startClientX,
        e.clientY,
      );
      if (!point) return;

      const preview = dragPreview(
        drag,
        e,
        point,
        absoluteX,
        absoluteY,
        snapMinutesRef.current,
        dayStartHourRef.current,
        dayEndHourRef.current,
      );
      drag.currentStart = preview.currentStart;
      drag.currentEnd = preview.currentEnd;
      setDragState(preview);

      const cursorXInGrid =
        e.clientX - containerRect.left - timeAxisWidthRef.current;
      const gridWidth = dayColumnWidthRef.current * daysRef.current.length;
      updateEdgeNav(sideways, cursorXInGrid, gridWidth);

      // Auto-scroll at top/bottom edges
      const autoScrollSpeed = getAutoScrollSpeed(
        e.clientY - containerRect.top,
        drag.startClientY - containerRect.top,
        containerRect.height,
      );
      if (autoScrollSpeed !== 0) startAutoScroll(autoScrollSpeed);
      else cancelAutoScroll();
    },
    [
      dragRef,
      lastMoveRef,
      scrollContainerRef,
      getPointAt,
      snapMinutesRef,
      dayStartHourRef,
      dayEndHourRef,
      setDragState,
      timeAxisWidthRef,
      dayColumnWidthRef,
      daysRef,
      updateEdgeNav,
      startAutoScroll,
      cancelAutoScroll,
    ],
  );

  return { move, getPointAt, cancelAutoScroll, cancelEdgeNav };
}

export function useEventDrag(options: UseEventDragOptions): UseEventDragReturn {
  const {
    scrollContainerRef,
    events,
    onEventChange,
    onEventClick,
    onDragNavigate,
  } = options;
  const [dragState, setDragState] = useState<EventDragState | null>(null);
  const { startGesture } = usePointerGesture({
    containerRef: scrollContainerRef,
  });

  const dragRef = useRef<DragInfo | null>(null);
  const onEventChangeRef = useGestureValue(onEventChange);
  const onEventClickRef = useGestureValue(onEventClick);
  const onDragNavigateRef = useGestureValue(onDragNavigate);
  const eventsRef = useGestureValue(events);
  const { handlers, listen, stopListening } = useGestureListeners();
  const { move, getPointAt, cancelAutoScroll, cancelEdgeNav } = useDragMovement(
    options,
    dragRef,
    handlers,
    setDragState,
    onDragNavigateRef,
  );

  const cleanup = useCallback(() => {
    stopListening();
    cancelEdgeNav();
    cancelAutoScroll();
  }, [stopListening, cancelAutoScroll, cancelEdgeNav]);

  useEffect(() => {
    handlers.current.move = move;

    handlers.current.up = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;

      cleanup();
      dragRef.current = null;
      setDragState(null);

      // Touch selects on release, after the drag, rather than on press
      if (drag.pointerType === "touch") onEventClickRef.current?.(drag.event);
      if (!drag.isDragging) return;
      suppressNextClick(drag.pointerType);
      if (
        drag.currentStart.getTime() === drag.event.start.getTime() &&
        drag.currentEnd.getTime() === drag.event.end.getTime()
      )
        return;

      // Commit from the handler, never from inside a state updater:
      // updaters run during render, and calling the parent's setState
      // there triggers "Cannot update a component while rendering".
      // A repeating event's generated occurrence isn't in `events`: commit
      // the copy the gesture started with
      const event =
        eventsRef.current.find((e) => e.id === drag.eventId) ?? drag.event;

      onEventChangeRef.current?.({
        ...event,
        start: drag.currentStart,
        end: drag.currentEnd,
      });
    };

    // The browser took the pointer over (e.g. for a system gesture): drop
    // the drag without committing it
    handlers.current.cancel = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;

      cleanup();
      dragRef.current = null;
      setDragState(null);
    };
  }, [handlers, move, cleanup, onEventClickRef, eventsRef, onEventChangeRef]);

  const beginDrag = useCallback(
    (start: PointerGestureStart, event: CalendarEvent) => {
      // Mouse and pen select the event immediately
      if (start.pointerType !== "touch") onEventClickRef.current?.(event);

      const point = getPointAt(start.clientX, start.clientY);
      if (!point) return;

      const drag = beginDragInfo(start, event, point.minutes);
      dragRef.current = drag;

      setDragState({
        eventId: event.id,
        event,
        originalStart: event.start,
        originalEnd: event.end,
        currentStart: event.start,
        currentEnd: event.end,
        currentDate: event.start,
        pressedHeight: drag.pressedHeight,
        isDragging: false,
        cursorY: 0,
        cursorX: 0,
        clientX: 0,
        clientY: 0,
      });

      listen();
    },
    [getPointAt, onEventClickRef, listen],
  );

  const handleEventPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, event: CalendarEvent) => {
      startGesture(e, (start) => beginDrag(start, event));
    },
    [startGesture, beginDrag],
  );

  // Cleanup on unmount
  useEffect(() => {
    return cleanup;
  }, [cleanup]);

  return { dragState, handleEventPointerDown };
}
