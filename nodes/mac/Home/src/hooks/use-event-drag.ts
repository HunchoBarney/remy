"use client";

import { isSameDay } from "date-fns";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  usePointerGesture,
  suppressNextClick,
} from "@/hooks/use-pointer-gesture";
import {
  getAutoScrollSpeed,
  SIDEWAYS_THRESHOLD_PX,
  snapMoved,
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
const EDGE_ZONE_PX = 40;
const EDGE_NAV_DELAY_MS = 500;
const EDGE_NAV_REPEAT_MS = 800;

function addMinutesToDate(date: Date, minutes: number): Date {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  result.setMinutes(minutes);
  return result;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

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

export function useEventDrag({
  hourHeight,
  scrollContainerRef,
  events,
  days,
  dayColumnWidth,
  timeAxisWidth,
  snapMinutes,
  dayStartHour,
  dayEndHour,
  edgeNavigationDays,
  onEventChange,
  onEventClick,
  onDragNavigate,
}: UseEventDragOptions): UseEventDragReturn {
  const [dragState, setDragState] = useState<EventDragState | null>(null);
  const { startGesture } = usePointerGesture({
    containerRef: scrollContainerRef,
  });

  const dragRef = useRef<DragInfo | null>(null);
  const onEventChangeRef = useRef(onEventChange);
  const onEventClickRef = useRef(onEventClick);
  const onDragNavigateRef = useRef(onDragNavigate);
  const eventsRef = useRef(events);
  const hourHeightRef = useRef(hourHeight);
  const daysRef = useRef(days);
  const dayColumnWidthRef = useRef(dayColumnWidth);
  const timeAxisWidthRef = useRef(timeAxisWidth);
  const snapMinutesRef = useRef(snapMinutes);
  const dayStartHourRef = useRef(dayStartHour);
  const dayEndHourRef = useRef(dayEndHour);
  const edgeNavigationDaysRef = useRef(edgeNavigationDays);

  useEffect(() => {
    onEventChangeRef.current = onEventChange;
  }, [onEventChange]);
  useEffect(() => {
    onEventClickRef.current = onEventClick;
  }, [onEventClick]);
  useEffect(() => {
    onDragNavigateRef.current = onDragNavigate;
  }, [onDragNavigate]);
  useEffect(() => {
    eventsRef.current = events;
  }, [events]);
  useEffect(() => {
    hourHeightRef.current = hourHeight;
  }, [hourHeight]);
  useEffect(() => {
    daysRef.current = days;
  }, [days]);
  useEffect(() => {
    dayColumnWidthRef.current = dayColumnWidth;
  }, [dayColumnWidth]);
  useEffect(() => {
    timeAxisWidthRef.current = timeAxisWidth;
  }, [timeAxisWidth]);
  useEffect(() => {
    snapMinutesRef.current = snapMinutes;
  }, [snapMinutes]);
  useEffect(() => {
    dayStartHourRef.current = dayStartHour;
  }, [dayStartHour]);
  useEffect(() => {
    dayEndHourRef.current = dayEndHour;
  }, [dayEndHour]);
  useEffect(() => {
    edgeNavigationDaysRef.current = edgeNavigationDays;
  }, [edgeNavigationDays]);

  // Edge navigation timer refs
  const edgeNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const edgeNavDirectionRef = useRef<number | null>(null);

  // Auto-scroll RAF ref
  const autoScrollRAFRef = useRef<number | null>(null);
  const autoScrollSpeedRef = useRef(0);
  const lastMoveRef = useRef<PointerEvent | null>(null);

  // Store handlers in refs to break the circular dependency
  const handlePointerMoveRef = useRef<((e: PointerEvent) => void) | null>(null);
  const handlePointerUpRef = useRef<((e: PointerEvent) => void) | null>(null);
  const handlePointerCancelRef = useRef<((e: PointerEvent) => void) | null>(
    null,
  );

  const cancelEdgeNav = useCallback(() => {
    if (edgeNavTimerRef.current !== null) {
      clearTimeout(edgeNavTimerRef.current);
      edgeNavTimerRef.current = null;
    }
    edgeNavDirectionRef.current = null;
  }, []);

  const cancelAutoScroll = useCallback(() => {
    if (autoScrollRAFRef.current !== null) {
      cancelAnimationFrame(autoScrollRAFRef.current);
      autoScrollRAFRef.current = null;
    }
    autoScrollSpeedRef.current = 0;
  }, []);

  const cleanup = useCallback(() => {
    if (handlePointerMoveRef.current) {
      window.removeEventListener("pointermove", handlePointerMoveRef.current);
    }
    if (handlePointerUpRef.current) {
      window.removeEventListener("pointerup", handlePointerUpRef.current);
    }
    if (handlePointerCancelRef.current) {
      window.removeEventListener(
        "pointercancel",
        handlePointerCancelRef.current,
      );
    }
    cancelEdgeNav();
    cancelAutoScroll();
  }, [cancelEdgeNav, cancelAutoScroll]);

  // Auto-scroll loop
  const startAutoScrollLoop = useCallback(() => {
    if (autoScrollRAFRef.current !== null) return;

    const tick = () => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const speed = autoScrollSpeedRef.current;
      if (speed === 0) {
        autoScrollRAFRef.current = null;
        return;
      }

      container.scrollTop += speed;
      // The grid moved under a pointer that may be held still
      if (lastMoveRef.current) {
        handlePointerMoveRef.current?.(lastMoveRef.current);
      }
      autoScrollRAFRef.current = requestAnimationFrame(tick);
    };

    autoScrollRAFRef.current = requestAnimationFrame(tick);
  }, [scrollContainerRef]);

  const scheduleEdgeNav = useCallback(
    (direction: number) => {
      if (edgeNavDirectionRef.current === direction) return;

      cancelEdgeNav();
      edgeNavDirectionRef.current = direction;

      const fireNav = () => {
        onDragNavigateRef.current?.(direction);
        edgeNavTimerRef.current = setTimeout(fireNav, EDGE_NAV_REPEAT_MS);
      };

      edgeNavTimerRef.current = setTimeout(fireNav, EDGE_NAV_DELAY_MS);
    },
    [cancelEdgeNav],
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
    [scrollContainerRef],
  );

  // Initialize the handlers once (stable references via refs)
  useEffect(() => {
    handlePointerMoveRef.current = (e: PointerEvent) => {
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

      let startMinutes = snapMoved(
        drag.startMinutes,
        point.minutes - drag.pressedMinutes,
        snapMinutesRef.current,
      );
      if (startMinutes !== drag.startMinutes) {
        startMinutes = Math.max(
          dayStartHourRef.current * 60,
          Math.min(
            startMinutes,
            dayEndHourRef.current * 60 - drag.durationMinutes,
          ),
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

      drag.currentStart = currentStart;
      drag.currentEnd = currentEnd;

      setDragState({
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
      });

      // Edge-of-view week navigation
      // Trigger when cursor went sideways to within EDGE_ZONE_PX of the grid
      // boundary OR past it: a drag straight down beside it stays on its day
      const cursorXInGrid =
        e.clientX - containerRect.left - timeAxisWidthRef.current;
      const gridWidth = dayColumnWidthRef.current * daysRef.current.length;

      if (isSideways && sideways < 0 && cursorXInGrid < EDGE_ZONE_PX) {
        scheduleEdgeNav(-edgeNavigationDaysRef.current);
      } else if (
        isSideways &&
        sideways > 0 &&
        cursorXInGrid > gridWidth - EDGE_ZONE_PX
      ) {
        scheduleEdgeNav(edgeNavigationDaysRef.current);
      } else {
        cancelEdgeNav();
      }

      // Auto-scroll at top/bottom edges
      const autoScrollSpeed = getAutoScrollSpeed(
        e.clientY - containerRect.top,
        drag.startClientY - containerRect.top,
        containerRect.height,
      );
      autoScrollSpeedRef.current = autoScrollSpeed;
      if (autoScrollSpeed !== 0) startAutoScrollLoop();
      else cancelAutoScroll();
    };

    handlePointerUpRef.current = (e: PointerEvent) => {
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
    handlePointerCancelRef.current = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;

      cleanup();
      dragRef.current = null;
      setDragState(null);
    };
  }, [
    scrollContainerRef,
    getPointAt,
    cleanup,
    scheduleEdgeNav,
    cancelEdgeNav,
    cancelAutoScroll,
    startAutoScrollLoop,
  ]);

  const beginDrag = useCallback(
    (
      {
        clientX,
        clientY,
        pointerId,
        pointerType,
        element,
      }: PointerGestureStart,
      event: CalendarEvent,
    ) => {
      // Mouse and pen select the event immediately
      if (pointerType !== "touch") onEventClickRef.current?.(event);

      const point = getPointAt(clientX, clientY);
      if (!point) return;

      // Compute offset within the event element
      const targetRect = element.getBoundingClientRect();
      const offsetWithinEvent = clientY - targetRect.top;
      const offsetWithinEventX = clientX - targetRect.left;

      const startMinutes =
        event.start.getHours() * 60 + event.start.getMinutes();
      // An end at the next midnight is minute 1440 of the event's day, not 0
      const endMinutes = isSameDay(event.start, event.end)
        ? event.end.getHours() * 60 + event.end.getMinutes()
        : 1440;
      const durationMinutes = endMinutes - startMinutes;

      dragRef.current = {
        eventId: event.id,
        event,
        pointerId,
        pointerType,
        startClientY: clientY,
        startClientX: clientX,
        offsetWithinEvent,
        offsetWithinEventX,
        pressedMinutes: point.minutes,
        pressedHeight: targetRect.height,
        isDragging: false,
        startMinutes,
        durationMinutes,
        currentStart: event.start,
        currentEnd: event.end,
      };

      setDragState({
        eventId: event.id,
        event,
        originalStart: event.start,
        originalEnd: event.end,
        currentStart: event.start,
        currentEnd: event.end,
        currentDate: event.start,
        pressedHeight: targetRect.height,
        isDragging: false,
        cursorY: 0,
        cursorX: 0,
        clientX: 0,
        clientY: 0,
      });

      if (handlePointerMoveRef.current) {
        window.addEventListener("pointermove", handlePointerMoveRef.current);
      }
      if (handlePointerUpRef.current) {
        window.addEventListener("pointerup", handlePointerUpRef.current);
      }
      if (handlePointerCancelRef.current) {
        window.addEventListener(
          "pointercancel",
          handlePointerCancelRef.current,
        );
      }
    },
    [getPointAt],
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
