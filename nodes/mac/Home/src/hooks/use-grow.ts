import { useLayoutEffect, useRef, type RefObject } from "react"

/** Safari 26.2 and later size a box by its words themselves (`field-sizing-content` on it). Measuring makes the page lay itself out for each letter. */
const sizes = typeof CSS !== "undefined" && Boolean(CSS.supports?.("field-sizing", "content"))

/** Grows a text box with its words, up to `max` pixels. The box needs `field-sizing-content` and the same max height. */
export function useGrow(area: RefObject<HTMLTextAreaElement | null>, text: string, max: number) {
  const was = useRef("")
  useLayoutEffect(() => {
    const el = area.current
    if (!el || sizes) return
    // Words added at the end never make it shorter.
    if (!was.current || !text.startsWith(was.current)) el.style.height = "auto"
    was.current = text
    el.style.height = Math.min(el.scrollHeight, max) + "px"
  }, [area, text, max])
}
