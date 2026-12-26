"use client";

import { useCallback, useRef } from "react";
import {
  type GestureHandlers,
  useGestureValue,
} from "@/hooks/use-gesture-listeners";
import { SIDEWAYS_THRESHOLD_PX } from "@/lib/event-utils";

const EDGE_ZONE_PX = 40;
const EDGE_NAV_DELAY_MS = 500;
const EDGE_NAV_REPEAT_MS = 800;

export function addMinutesToDate(date: Date, minutes: number): Date {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  result.setMinutes(minutes);
  return result;
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function useGridAutoScroll(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  handlers?: React.RefObject<GestureHandlers>,
) {
  const autoScrollRAFRef = useRef<number | null>(null);
  const autoScrollSpeedRef = useRef(0);
  const lastMoveRef = useRef<PointerEvent | null>(null);

  const cancelAutoScroll = useCallback(() => {
    if (autoScrollRAFRef.current !== null) {
      cancelAnimationFrame(autoScrollRAFRef.current);
      autoScrollRAFRef.current = null;
    }
    autoScrollSpeedRef.current = 0;
  }, []);

  const startAutoScroll = useCallback(
    (speed: number) => {
      autoScrollSpeedRef.current = speed;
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
          handlers?.current.move?.(lastMoveRef.current);
        }
        autoScrollRAFRef.current = requestAnimationFrame(tick);
      };

      autoScrollRAFRef.current = requestAnimationFrame(tick);
    },
    [scrollContainerRef, handlers],
  );

  return { lastMoveRef, startAutoScroll, cancelAutoScroll };
}

export function useEdgeNavigation(
  onNavigateRef: React.RefObject<((daysDelta: number) => void) | undefined>,
  edgeNavigationDays: number,
) {
  const edgeNavigationDaysRef = useGestureValue(edgeNavigationDays);
  const edgeNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const edgeNavDirectionRef = useRef<number | null>(null);

  const cancelEdgeNav = useCallback(() => {
    if (edgeNavTimerRef.current !== null) {
      clearTimeout(edgeNavTimerRef.current);
      edgeNavTimerRef.current = null;
    }
    edgeNavDirectionRef.current = null;
  }, []);

  const updateEdgeNav = useCallback(
    (sideways: number, cursorXInGrid: number, gridWidth: number) => {
      // Trigger when cursor went sideways to within EDGE_ZONE_PX of the grid
      // boundary OR past it: a drag straight down beside it stays on its day
      const isSideways = Math.abs(sideways) >= SIDEWAYS_THRESHOLD_PX;
      let direction: number;
      if (isSideways && sideways < 0 && cursorXInGrid < EDGE_ZONE_PX) {
        direction = -edgeNavigationDaysRef.current;
      } else if (
        isSideways &&
        sideways > 0 &&
        cursorXInGrid > gridWidth - EDGE_ZONE_PX
      ) {
        direction = edgeNavigationDaysRef.current;
      } else {
        cancelEdgeNav();
        return;
      }
      if (edgeNavDirectionRef.current === direction) return;

      cancelEdgeNav();
      edgeNavDirectionRef.current = direction;

      const fireNav = () => {
        onNavigateRef.current?.(direction);
        edgeNavTimerRef.current = setTimeout(fireNav, EDGE_NAV_REPEAT_MS);
      };

      edgeNavTimerRef.current = setTimeout(fireNav, EDGE_NAV_DELAY_MS);
    },
    [cancelEdgeNav, edgeNavigationDaysRef, onNavigateRef],
  );

  return { updateEdgeNav, cancelEdgeNav };
}
