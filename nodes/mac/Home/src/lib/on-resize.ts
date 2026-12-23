import { flushSync } from "react-dom"

/** Runs `measure` now and whenever `el` changes size, with what it sets on screen in the same frame: a layout chosen from a width is never drawn a frame late. */
export function onResize(el: Element, measure: () => void) {
  measure()
  const size = new ResizeObserver(() => flushSync(measure))
  size.observe(el)
  return () => size.disconnect()
}
