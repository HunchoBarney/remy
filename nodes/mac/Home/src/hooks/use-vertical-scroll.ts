"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/use-media-query";

interface UseVerticalScrollOptions {
  /** Ref to the scrollable container element */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Height of a single row in pixels */
  rowHeight: number;
  /** Called when scroll settles — receives the number of rows scrolled */
  onNavigate: (rowsDelta: number) => void;
  /** Disable scroll handling (e.g., during drag) */
  disabled?: boolean;
}

interface UseVerticalScrollReturn {
  /** Current scroll offset in pixels (for translateY) */
  scrollOffset: number;
  /** Slide animation offset in pixels (for button/keyboard nav) */
  slideOffset: number;
  /** Whether the user is actively scrolling */
  isScrolling: boolean;
  /** Whether a snap/slide animation is in progress */
  isAnimating: boolean;
  /** Trigger a slide animation for programmatic navigation */
  triggerSlideAnimation: (rowsDelta: number) => void;
  /** Drop a scroll that hasn't settled, so it can't move the date again */
  cancelScroll: () => void;
}

/** Debounce time after last wheel event before snapping */
const SCROLL_END_DEBOUNCE_MS = 150;

/** Duration of snap/slide CSS transition */
const SNAP_ANIMATION_MS = 200;

export function useVerticalScroll({
  containerRef,
  rowHeight,
  onNavigate,
  disabled,
}: UseVerticalScrollOptions): UseVerticalScrollReturn {
  const [scrollOffset, setScrollOffset] = useState(0);
  const [slideOffset, setSlideOffset] = useState(0);
  const [isScrolling, setIsScrolling] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  // Snaps and slides jump straight to their end instead of animating
  const prefersReducedMotion = usePrefersReducedMotion();

  const scrollEndTimer = useRef<ReturnType<typeof setTimeout>>(null);
  const snapTimer = useRef<ReturnType<typeof setTimeout>>(null);
  const accumulatedDelta = useRef(0);
  const onNavigateRef = useRef(onNavigate);
  useEffect(() => {
    onNavigateRef.current = onNavigate;
  }, [onNavigate]);

  const snapAndNavigate = useCallback(
    (offset: number) => {
      if (rowHeight <= 0) {
        accumulatedDelta.current = 0;
        return;
      }

      const rowsDelta = Math.round(offset / rowHeight);

      if (prefersReducedMotion) {
        if (rowsDelta !== 0) onNavigateRef.current(-rowsDelta);
        setScrollOffset(0);
        setIsScrolling(false);
        accumulatedDelta.current = 0;
        return;
      }

      // If scroll distance < half a row, snap back
      if (rowsDelta === 0) {
        setIsAnimating(true);
        setScrollOffset(0);
        accumulatedDelta.current = 0;
        snapTimer.current = setTimeout(() => {
          snapTimer.current = null;
          setIsAnimating(false);
          setIsScrolling(false);
        }, SNAP_ANIMATION_MS);
        return;
      }

      // Snap to exact row boundary then navigate
      const targetOffset = rowsDelta * rowHeight;
      setIsAnimating(true);
      setScrollOffset(targetOffset);
      accumulatedDelta.current = targetOffset;

      snapTimer.current = setTimeout(() => {
        snapTimer.current = null;
        onNavigateRef.current(-rowsDelta);
        setScrollOffset(0);
        setIsAnimating(false);
        setIsScrolling(false);
        accumulatedDelta.current = 0;
      }, SNAP_ANIMATION_MS);
    },
    [rowHeight, prefersReducedMotion],
  );

  const cancelScroll = useCallback(() => {
    if (scrollEndTimer.current) clearTimeout(scrollEndTimer.current);
    if (snapTimer.current) clearTimeout(snapTimer.current);
    scrollEndTimer.current = null;
    snapTimer.current = null;
    accumulatedDelta.current = 0;
    setScrollOffset(0);
    setIsScrolling(false);
    setIsAnimating(false);
  }, []);

  // Programmatic slide animation for button/keyboard navigation
  const triggerSlideAnimation = useCallback(
    (rowsDelta: number) => {
      if (rowHeight <= 0 || isAnimating || isScrolling) return;
      if (prefersReducedMotion) return;

      const startOffset = rowsDelta * rowHeight;
      setSlideOffset(startOffset);

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setIsAnimating(true);
          setSlideOffset(0);
          setTimeout(() => {
            setIsAnimating(false);
          }, SNAP_ANIMATION_MS);
        });
      });
    },
    [rowHeight, isAnimating, isScrolling, prefersReducedMotion],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      if (disabled) return;

      // Only handle vertical-dominant scrolls
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;

      e.preventDefault();

      setIsScrolling(true);

      // A second flick goes on from the row the first one is settling on
      if (snapTimer.current) {
        clearTimeout(snapTimer.current);
        snapTimer.current = null;
        setIsAnimating(false);
      }

      // Negate deltaY: scroll down (positive deltaY) = move calendar up = navigate forward
      accumulatedDelta.current += -e.deltaY;
      setScrollOffset(accumulatedDelta.current);

      // Reset debounce timer
      if (scrollEndTimer.current) {
        clearTimeout(scrollEndTimer.current);
      }

      scrollEndTimer.current = setTimeout(() => {
        scrollEndTimer.current = null;
        snapAndNavigate(accumulatedDelta.current);
      }, SCROLL_END_DEBOUNCE_MS);
    };

    container.addEventListener("wheel", handleWheel, { passive: false });

    // The cleanup below stopped a scroll before it settled, as when he leaves
    // Calendar just after it: settle it now that the view is back
    if (rowHeight > 0 && (scrollEndTimer.current || snapTimer.current)) {
      scrollEndTimer.current = null;
      snapTimer.current = null;
      snapAndNavigate(accumulatedDelta.current);
    }

    // A view that is hidden or closed must not move the date. The timers stay
    // set, to show that the scroll hasn't settled.
    return () => {
      container.removeEventListener("wheel", handleWheel);
      if (scrollEndTimer.current) clearTimeout(scrollEndTimer.current);
      if (snapTimer.current) clearTimeout(snapTimer.current);
    };
  }, [containerRef, rowHeight, snapAndNavigate, disabled]);

  return {
    scrollOffset,
    slideOffset,
    isScrolling,
    isAnimating,
    triggerSlideAnimation,
    cancelScroll,
  };
}
