"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useGestureListeners,
  useGestureValue,
} from "@/hooks/use-gesture-listeners";
import { startOfDay } from "date-fns";

import {
  isPrimaryPress,
  suppressNextClick,
  usePointerGesture,
} from "@/hooks/use-pointer-gesture";
import { parseCellDate } from "@/lib/event-utils";
import type {
  CalendarEvent,
  PointerGestureStart,
} from "@/components/calendar-types";

/** Minimum cursor movement before entering resize mode */
const DRAG_THRESHOLD_PX = 4;

export interface MonthResizeState {
  eventId: string;
  event: CalendarEvent;
  edge: "left" | "right";
  /** Whether the drag threshold has been met */
  isResizing: boolean;
  /** The new start date during resize */
  currentStart: Date;
  /** The new end date during resize */
  currentEnd: Date;
}

interface ResizeInfo {
  eventId: string;
  event: CalendarEvent;
  /** Pointer driving the resize; moves from other pointers are ignored */
  pointerId: number;
  /** "mouse", "pen" or "touch" */
  pointerType: string;
  edge: "left" | "right";
  startClientX: number;
  isResizing: boolean;
  /** Latest start date, committed to the parent on pointerup */
  currentStart: Date;
  /** Latest end date, committed to the parent on pointerup */
  currentEnd: Date;
}

interface UseMonthEventResizeOptions {
  /** Ref to the grid container (used for hit-testing cells via data-date) */
  gridRef: React.RefObject<HTMLDivElement | null>;
  events: CalendarEvent[];
  onEventChange?: (event: CalendarEvent) => void;
}

interface UseMonthEventResizeReturn {
  resizeState: MonthResizeState | null;
  handleResizePointerDown: (
    e: React.PointerEvent<HTMLElement>,
    event: CalendarEvent,
    edge: "left" | "right",
  ) => void;
}

/**
 * Finds the date of the grid cell under the given viewport coordinates.
 * Uses data-date attributes on day cells via elementFromPoint.
 */
function getDateAtPoint(
  gridEl: HTMLElement,
  clientX: number,
  clientY: number,
): Date | null {
  // Use elementsFromPoint to find the cell under the cursor
  const elements = document.elementsFromPoint(clientX, clientY);
  for (const el of elements) {
    const dateAttr = el.getAttribute("data-date");
    if (dateAttr && gridEl.contains(el)) {
      return parseCellDate(dateAttr);
    }
  }
  return null;
}

function resizePreview(resize: ResizeInfo, targetDate: Date): MonthResizeState {
  const event = resize.event;
  let newStart = event.start;
  let newEnd = event.end;

  const targetDay = startOfDay(targetDate);

  if (resize.edge === "right") {
    // Right edge: extend/shrink the end. An all-day event's end is its
    // last day (inclusive); a timed event keeps its end's time of day.
    const candidate = event.isAllDay
      ? targetDay
      : new Date(
          targetDay.getTime() +
            (event.end.getTime() - startOfDay(event.end).getTime()),
        );
    // All-day: the last day can't come before the first. Timed: the end
    // must stay after the start.
    const isValid = event.isAllDay
      ? targetDay >= startOfDay(event.start)
      : candidate > event.start;
    if (isValid) newEnd = candidate;
  } else {
    // Left edge: extend/shrink the start, keeping its time of day
    const candidate = new Date(
      targetDay.getTime() +
        (event.start.getTime() - startOfDay(event.start).getTime()),
    );
    const isValid = event.isAllDay
      ? targetDay <= startOfDay(event.end)
      : candidate < event.end;
    if (isValid) newStart = candidate;
  }

  return {
    eventId: resize.eventId,
    event: resize.event,
    edge: resize.edge,
    isResizing: true,
    currentStart: newStart,
    currentEnd: newEnd,
  };
}

export function useMonthEventResize({
  gridRef,
  events,
  onEventChange,
}: UseMonthEventResizeOptions): UseMonthEventResizeReturn {
  const [resizeState, setResizeState] = useState<MonthResizeState | null>(null);
  const { startGesture } = usePointerGesture({ containerRef: gridRef });

  const resizeRef = useRef<ResizeInfo | null>(null);
  const onEventChangeRef = useGestureValue(onEventChange);
  const eventsRef = useGestureValue(events);

  const { handlers, listen, stopListening } = useGestureListeners();

  const cleanup = useCallback(() => {
    stopListening();
    document.body.style.removeProperty("--cursor");
  }, [stopListening]);

  useEffect(() => {
    handlers.current.move = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      const deltaX = Math.abs(e.clientX - resize.startClientX);
      if (!resize.isResizing && deltaX < DRAG_THRESHOLD_PX) return;

      if (!resize.isResizing) {
        resize.isResizing = true;
        document.body.style.setProperty("--cursor", "col-resize");
      }

      const grid = gridRef.current;
      if (!grid) return;

      const targetDate = getDateAtPoint(grid, e.clientX, e.clientY);
      if (!targetDate) return;

      const preview = resizePreview(resize, targetDate);
      resize.currentStart = preview.currentStart;
      resize.currentEnd = preview.currentEnd;
      setResizeState(preview);
    };

    handlers.current.up = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      cleanup();
      resizeRef.current = null;
      setResizeState(null);

      if (!resize.isResizing) return;
      suppressNextClick(resize.pointerType);

      // Commit from the handler, never from inside a state updater:
      // updaters run during render, and calling the parent's setState
      // there triggers "Cannot update a component while rendering".
      // A repeating event's generated occurrence isn't in `events`: commit
      // the copy the gesture started with
      const event =
        eventsRef.current.find((e) => e.id === resize.eventId) ?? resize.event;

      onEventChangeRef.current?.({
        ...event,
        start: resize.currentStart,
        end: resize.currentEnd,
      });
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
  }, [gridRef, cleanup, handlers, eventsRef, onEventChangeRef]);

  const beginResize = useCallback(
    (
      { clientX, pointerId, pointerType }: PointerGestureStart,
      event: CalendarEvent,
      edge: "left" | "right",
    ) => {
      resizeRef.current = {
        eventId: event.id,
        event,
        pointerId,
        pointerType,
        edge,
        startClientX: clientX,
        isResizing: false,
        currentStart: event.start,
        currentEnd: event.end,
      };

      setResizeState({
        eventId: event.id,
        event,
        edge,
        isResizing: false,
        currentStart: event.start,
        currentEnd: event.end,
      });

      listen();
    },
    [listen],
  );

  const handleResizePointerDown = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      event: CalendarEvent,
      edge: "left" | "right",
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
