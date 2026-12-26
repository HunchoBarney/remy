"use client";

import { useCallback, useEffect, useRef } from "react";

export function useGestureValue<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

export interface GestureHandlers {
  move?: (e: PointerEvent) => void;
  up?: (e: PointerEvent) => void;
  cancel?: (e: PointerEvent) => void;
  keyDown?: (e: KeyboardEvent) => void;
}

export function useGestureListeners() {
  const handlers = useRef<GestureHandlers>({});

  const listen = useCallback(() => {
    const { move, up, cancel, keyDown } = handlers.current;
    if (move) window.addEventListener("pointermove", move);
    if (up) window.addEventListener("pointerup", up);
    if (cancel) window.addEventListener("pointercancel", cancel);
    if (keyDown) window.addEventListener("keydown", keyDown, true);
  }, []);

  const stopListening = useCallback(() => {
    const { move, up, cancel, keyDown } = handlers.current;
    if (move) window.removeEventListener("pointermove", move);
    if (up) window.removeEventListener("pointerup", up);
    if (cancel) window.removeEventListener("pointercancel", cancel);
    if (keyDown) window.removeEventListener("keydown", keyDown, true);
  }, []);

  return { handlers, listen, stopListening };
}
