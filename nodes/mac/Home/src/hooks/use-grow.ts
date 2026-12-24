import { useLayoutEffect, useRef, type RefObject } from "react"

/** Safari 26.2 and later size a box by its words themselves (`field-sizing-content` on it). Measuring makes the page lay itself out for each letter. */
const sizes = typeof CSS !== "undefined" && Boolean(CSS.supports?.("field-sizing", "content"))

/** Grows a text box with its words, up to `max` pixels. The box needs `field-sizing-content` and the same max height. */
export function useGrow(area: RefObject<HTMLTextAreaElement | null>, text: string, max: number) {
  const was = useRef({ text: "", width: 0 })
  useLayoutEffect(() => {
    const el = area.current
    if (!el || sizes) return
    const width = el.clientWidth
    // Words added at the end never make it shorter, unless it is wider now.
    if (!was.current.text || !text.startsWith(was.current.text) || width !== was.current.width) el.style.height = "auto"
    was.current = { text, width }
    el.style.height = Math.min(el.scrollHeight, max) + "px"
  }, [area, text, max])
}
