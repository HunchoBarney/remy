"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useGestureListeners,
  useGestureValue,
} from "@/hooks/use-gesture-listeners";
import { addDays, differenceInCalendarDays } from "date-fns";

import {
  isPrimaryPress,
  suppressNextClick,
  usePointerGesture,
} from "@/hooks/use-pointer-gesture";
import type {
  AllDayResizeState,
  CalendarEvent,
  PointerGestureStart,
} from "@/components/week-view-types";

interface UseAllDayResizeOptions {
  days: Date[];
  dayColumnWidth: number;
  allDayContainerRef: React.RefObject<HTMLDivElement | null>;
  events: CalendarEvent[];
  onEventChange?: (event: CalendarEvent) => void;
  onEventClick?: (event: CalendarEvent) => void;
}

interface UseAllDayResizeReturn {
  allDayResizeState: AllDayResizeState | null;
  handleAllDayResizePointerDown: (
    e: React.PointerEvent<HTMLElement>,
    event: CalendarEvent,
    edge: "left" | "right" | "move",
    startColumn: number,
    endColumn: number,
  ) => void;
}

const DRAG_THRESHOLD_PX = 4;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** `day` at the time of day of `time` */
function atTimeOf(day: Date, time: Date): Date {
  const result = new Date(day);
  result.setHours(
    time.getHours(),
    time.getMinutes(),
    time.getSeconds(),
    time.getMilliseconds(),
  );
  return result;
}

interface ResizeInfo {
  eventId: string;
  event: CalendarEvent;
  /** Pointer driving the gesture; moves from other pointers are ignored */
  pointerId: number;
  /** "mouse", "pen" or "touch" */
  pointerType: string;
  edge: "left" | "right" | "move";
  startClientX: number;
  isResizing: boolean;
  originalStartColumn: number;
  originalEndColumn: number;
  /** Column index where the gesture started (used for move delta) */
  startColumnIndex: number;
  /** Offset from cursor to event left edge when the gesture started (px) */
  cursorOffsetX: number;
  /** Offset from cursor to event top edge when the gesture started (px) */
  cursorOffsetY: number;
  /** Latest start column, committed to the parent on pointerup */
  currentStartColumn: number;
  /** Latest end column, committed to the parent on pointerup */
  currentEndColumn: number;
}

function beginResizeInfo(
  { clientX, pointerId, pointerType }: PointerGestureStart,
  event: CalendarEvent,
  edge: ResizeInfo["edge"],
  startColumn: number,
  endColumn: number,
  container: HTMLDivElement | null,
  colWidth: number,
  dayCount: number,
): ResizeInfo {
  // Compute the column under the cursor at the start for move delta
  let startColumnIndex = startColumn;
  let cursorOffsetX = 0;
  const cursorOffsetY = 0;
  if (container) {
    const rect = container.getBoundingClientRect();
    startColumnIndex = clamp(
      Math.floor((clientX - rect.left) / colWidth),
      0,
      dayCount - 1,
    );
    // Compute offset from cursor to the event element's top-left
    const eventLeft = rect.left + startColumn * colWidth;
    cursorOffsetX = clientX - eventLeft;
  }

  return {
    eventId: event.id,
    event,
    pointerId,
    pointerType,
    edge,
    startClientX: clientX,
    isResizing: false,
    originalStartColumn: startColumn,
    originalEndColumn: endColumn,
    startColumnIndex,
    cursorOffsetX,
    cursorOffsetY,
    currentStartColumn: startColumn,
    currentEndColumn: endColumn,
  };
}

function resizePreview(
  resize: ResizeInfo,
  e: PointerEvent,
  container: HTMLDivElement,
  colWidth: number,
  currentDays: Date[],
): AllDayResizeState {
  const rect = container.getBoundingClientRect();
  const columnIndex = clamp(
    Math.floor((e.clientX - rect.left) / colWidth),
    0,
    currentDays.length - 1,
  );

  let newStartColumn = resize.originalStartColumn;
  let newEndColumn = resize.originalEndColumn;

  if (resize.edge === "move") {
    const span = resize.originalEndColumn - resize.originalStartColumn;
    const delta = columnIndex - resize.startColumnIndex;
    newStartColumn = clamp(
      resize.originalStartColumn + delta,
      0,
      currentDays.length - 1 - span,
    );
    newEndColumn = newStartColumn + span;
  } else if (resize.edge === "right") {
    newEndColumn = Math.max(columnIndex, resize.originalStartColumn);
  } else {
    newStartColumn = Math.min(columnIndex, resize.originalEndColumn);
  }

  return {
    eventId: resize.eventId,
    event: resize.event,
    originalStartColumn: resize.originalStartColumn,
    originalEndColumn: resize.originalEndColumn,
    currentStartColumn: newStartColumn,
    currentEndColumn: newEndColumn,
    edge: resize.edge,
    isResizing: true,
    ...(resize.edge === "move"
      ? {
          clientX: e.clientX,
          clientY: e.clientY,
          cursorOffsetX: resize.cursorOffsetX,
          cursorOffsetY: resize.cursorOffsetY,
        }
      : {}),
  };
}

function resizedDates(
  resize: ResizeInfo,
  event: CalendarEvent,
  currentDays: Date[],
) {
  // The columns are clipped to the rendered days, so they only say
  // which edge moved and how far. An edge that did not move keeps the
  // event's own date.
  const startMoved = resize.currentStartColumn !== resize.originalStartColumn;
  const endMoved = resize.currentEndColumn !== resize.originalEndColumn;
  if (!startMoved && !endMoved) return;

  let newStart = event.start;
  let newEnd = event.end;

  if (resize.edge === "move") {
    // The columns' own dates: a hidden weekend between them counts
    const fromDay = currentDays[resize.originalStartColumn];
    const toDay = currentDays[resize.currentStartColumn];
    if (!fromDay || !toDay) return;
    const daysMoved = differenceInCalendarDays(toDay, fromDay);
    newStart = addDays(event.start, daysMoved);
    newEnd = addDays(event.end, daysMoved);
  } else {
    const startDay = currentDays[resize.currentStartColumn];
    const endDay = currentDays[resize.currentEndColumn];
    if (!startDay || !endDay) return;
    if (startMoved) newStart = atTimeOf(startDay, event.start);
    if (endMoved) newEnd = atTimeOf(endDay, event.end);
  }

  // A timed event keeps its times of day, so an edge can land on a day
  // where the end would not be after the start
  if (!event.isAllDay && newEnd.getTime() <= newStart.getTime()) return;
  return { start: newStart, end: newEnd };
}

export function useAllDayResize({
  days,
  dayColumnWidth,
  allDayContainerRef,
  events,
  onEventChange,
  onEventClick,
}: UseAllDayResizeOptions): UseAllDayResizeReturn {
  const [allDayResizeState, setAllDayResizeState] =
    useState<AllDayResizeState | null>(null);
  const { startGesture } = usePointerGesture({
    containerRef: allDayContainerRef,
  });

  const resizeRef = useRef<ResizeInfo | null>(null);
  const onEventChangeRef = useGestureValue(onEventChange);
  const onEventClickRef = useGestureValue(onEventClick);
  const eventsRef = useGestureValue(events);
  const daysRef = useGestureValue(days);
  const dayColumnWidthRef = useGestureValue(dayColumnWidth);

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
        document.body.style.setProperty(
          "--cursor",
          resize.edge === "move" ? "grabbing" : "col-resize",
        );
      }

      const container = allDayContainerRef.current;
      if (!container) return;

      const preview = resizePreview(
        resize,
        e,
        container,
        dayColumnWidthRef.current,
        daysRef.current,
      );
      resize.currentStartColumn = preview.currentStartColumn;
      resize.currentEndColumn = preview.currentEndColumn;
      setAllDayResizeState(preview);
    };

    handlers.current.up = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      cleanup();
      resizeRef.current = null;
      setAllDayResizeState(null);

      // Touch selects on release, after the gesture, rather than on press
      if (resize.pointerType === "touch") {
        onEventClickRef.current?.(resize.event);
      }
      if (!resize.isResizing) return;
      // A move swaps the pressed bar for a ghost, so the browser's click
      // lands on the row and would clear the selection
      suppressNextClick(resize.pointerType);

      // Commit from the handler, never from inside a state updater:
      // updaters run during render, and calling the parent's setState
      // there triggers "Cannot update a component while rendering".
      // A repeating event's generated occurrence isn't in `events`: commit
      // the copy the gesture started with
      const event =
        eventsRef.current.find((e) => e.id === resize.eventId) ?? resize.event;

      const dates = resizedDates(resize, event, daysRef.current);
      // The event keeps its own isAllDay: its length never decides it
      if (dates) onEventChangeRef.current?.({ ...event, ...dates });
    };

    // The browser took the pointer over (e.g. for a system gesture): drop
    // the gesture without committing it
    handlers.current.cancel = (e: PointerEvent) => {
      const resize = resizeRef.current;
      if (!resize || e.pointerId !== resize.pointerId) return;

      cleanup();
      resizeRef.current = null;
      setAllDayResizeState(null);
    };
  }, [
    allDayContainerRef,
    cleanup,
    handlers,
    dayColumnWidthRef,
    daysRef,
    onEventClickRef,
    eventsRef,
    onEventChangeRef,
  ]);

  const beginResize = useCallback(
    (
      start: PointerGestureStart,
      event: CalendarEvent,
      edge: "left" | "right" | "move",
      startColumn: number,
      endColumn: number,
    ) => {
      // Mouse and pen select the event immediately
      if (start.pointerType !== "touch") onEventClickRef.current?.(event);

      resizeRef.current = beginResizeInfo(
        start,
        event,
        edge,
        startColumn,
        endColumn,
        allDayContainerRef.current,
        dayColumnWidthRef.current,
        daysRef.current.length,
      );

      setAllDayResizeState({
        eventId: event.id,
        event,
        originalStartColumn: startColumn,
        originalEndColumn: endColumn,
        currentStartColumn: startColumn,
        currentEndColumn: endColumn,
        edge,
        isResizing: false,
      });

      listen();
    },
    [allDayContainerRef, onEventClickRef, dayColumnWidthRef, daysRef, listen],
  );

  const handleAllDayResizePointerDown = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      event: CalendarEvent,
      edge: "left" | "right" | "move",
      startColumn: number,
      endColumn: number,
    ) => {
      if (!isPrimaryPress(e)) return;
      e.stopPropagation();
      startGesture(e, (start) =>
        beginResize(start, event, edge, startColumn, endColumn),
      );
    },
    [startGesture, beginResize],
  );

  useEffect(() => {
    return cleanup;
  }, [cleanup]);

  return { allDayResizeState, handleAllDayResizePointerDown };
}
